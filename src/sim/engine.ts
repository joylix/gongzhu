/**
 * 无头对局引擎。
 *
 * 不依赖 Vue / Pinia / 计时器，直接复用规则、亮牌引擎与出牌 AI，
 * 供 Arena、离线评测与回归测试使用。固定输入必须得到固定输出。
 */

import { KEY_CARDS, PIG, SHEEP, SPADE_3, TRANSFORMER, getSuit, type SuitIndex } from '../models/card';
import {
  ALL_POSITIONS,
  ORDER,
  otherTeam,
  teamOf,
  type CardPlay,
  type DealScore,
  type DealState,
  type MatchFormat,
  type Position,
  type PigHeadResult,
  type RoundResultCode,
  type RoundEndReason,
  type SuitStatus,
  type Team,
  type TeamOrNone,
  type Trick,
} from '../models/game';
import { dealWithSeed, findCardHolder } from '../core/deck';
import { chooseLights, choosePlay, choosePlayWithTrace, lightSamplingSalt } from '../core/ai';
import {
  normalizePlayParams,
  type PlayModeThresholds,
  type PlayParams,
  type PlayScoreWeights,
} from '../core/playParams';
import { buildPlayObservation } from '../core/aiObservation';
import {
  cloneDefaultLightRule,
  type LightRuleConfig,
} from '../rules/lightRuleConfig';
import {
  determineTrickWinner,
  evaluateDealLimit,
  evaluatePigHeads,
  getLegalCards,
  trickBasePoints,
} from '../core/rules';
import { scoreDeal } from '../core/scoring';
import {
  CALIBRATION_TARGETS,
  emptyCalibratorSet,
  type CalibrationSample,
  type CalibrationTarget,
  type CalibratorSet,
} from '../core/probabilityCalibration';

export { CALIBRATION_TARGETS };
export type { CalibrationTarget, CalibrationSample };

export const SIM_ENGINE_VERSION = 'sim-engine-v1';

/* ------------------------------------------------------------------ *
 * 概率校准
 * ------------------------------------------------------------------ */

/** 每个目标的充分统计量；Brier = (Σp² − 2Σpy + Σy) / n。 */
export interface CalibrationStat {
  count: number;
  sumP: number;
  sumP2: number;
  sumY: number;
  sumPY: number;
  /** Σ [y·log p + (1−y)·log(1−p)]，概率裁剪后累加；log loss = −sumLogLikelihood / count。 */
  sumLogLikelihood: number;
}

export type CalibrationStats = Record<CalibrationTarget, CalibrationStat>;

export interface BrierMetric {
  count: number;
  brier: number;
  /** 自然对数损失；样本为 0 时为 0。 */
  logLoss: number;
}

export type CalibrationReport = Record<CalibrationTarget, BrierMetric>;

export type CalibrationTrickBucket = 'early' | 'middle' | 'late';

export const CALIBRATION_TRICK_BUCKETS: readonly CalibrationTrickBucket[] = [
  'early',
  'middle',
  'late',
];

/** 1–3 墩、4–7 墩、8–13 墩。 */
export function calibrationTrickBucket(trickNumber: number): CalibrationTrickBucket {
  if (trickNumber <= 3) return 'early';
  if (trickNumber <= 7) return 'middle';
  return 'late';
}

export const CALIBRATION_BIN_COUNT = 10;

export interface ReliabilityBin {
  count: number;
  sumP: number;
  positives: number;
}

export type ReliabilityBins = Record<CalibrationTarget, ReliabilityBin[]>;

export interface CalibrationDetail {
  byTrickBucket: Record<CalibrationTrickBucket, CalibrationStats>;
  reliability: ReliabilityBins;
}

export interface ReliabilityBinReport {
  count: number;
  meanPrediction: number;
  observedRate: number;
}

export interface CalibrationDetailReport {
  byTrickBucket: Record<CalibrationTrickBucket, CalibrationReport>;
  reliability: Record<CalibrationTarget, ReliabilityBinReport[]>;
}

function emptyReliabilityBins(): ReliabilityBins {
  const bins = (): ReliabilityBin[] =>
    Array.from({ length: CALIBRATION_BIN_COUNT }, () => ({
      count: 0,
      sumP: 0,
      positives: 0,
    }));
  return {
    allRed: bins(),
    slam: bins(),
    pig: bins(),
    sheep: bins(),
    transformer: bins(),
  };
}

export function emptyCalibrationDetail(): CalibrationDetail {
  return {
    byTrickBucket: {
      early: emptyCalibrationStats(),
      middle: emptyCalibrationStats(),
      late: emptyCalibrationStats(),
    },
    reliability: emptyReliabilityBins(),
  };
}

export function mergeCalibrationDetail(
  target: CalibrationDetail,
  source: CalibrationDetail,
): void {
  for (const bucket of CALIBRATION_TRICK_BUCKETS) {
    mergeCalibrationStats(target.byTrickBucket[bucket], source.byTrickBucket[bucket]);
  }
  for (const name of CALIBRATION_TARGETS) {
    for (let index = 0; index < CALIBRATION_BIN_COUNT; index++) {
      const to = target.reliability[name][index];
      const from = source.reliability[name][index];
      to.count += from.count;
      to.sumP += from.sumP;
      to.positives += from.positives;
    }
  }
}

export function summarizeCalibrationDetail(
  detail: CalibrationDetail,
): CalibrationDetailReport {
  const byTrickBucket = {} as Record<CalibrationTrickBucket, CalibrationReport>;
  for (const bucket of CALIBRATION_TRICK_BUCKETS) {
    byTrickBucket[bucket] = summarizeCalibration(detail.byTrickBucket[bucket]);
  }
  const reliability = {} as Record<CalibrationTarget, ReliabilityBinReport[]>;
  for (const name of CALIBRATION_TARGETS) {
    reliability[name] = detail.reliability[name].map((bin) => ({
      count: bin.count,
      meanPrediction: bin.count === 0 ? 0 : bin.sumP / bin.count,
      observedRate: bin.count === 0 ? 0 : bin.positives / bin.count,
    }));
  }
  return { byTrickBucket, reliability };
}

const LOG_LOSS_EPSILON = 1e-15;

function addCalibrationStat(
  stat: CalibrationStat,
  probability: number,
  label: number,
): void {
  stat.count += 1;
  stat.sumP += probability;
  stat.sumP2 += probability * probability;
  stat.sumY += label;
  stat.sumPY += probability * label;
  const p = Math.min(
    1 - LOG_LOSS_EPSILON,
    Math.max(LOG_LOSS_EPSILON, probability),
  );
  stat.sumLogLikelihood += label === 1 ? Math.log(p) : Math.log(1 - p);
}

interface PredictionSample {
  seat: Position;
  target: CalibrationTarget;
  probability: number;
  bucket: CalibrationTrickBucket;
  /** 一次决策内四家共享的数值键；不含字符串，避免大样本训练时内存膨胀。 */
  decision: number;
  /** 事件键：牌副 + 座位。 */
  event: number;
  /** 牌副键，用于按副切分。 */
  group: number;
  /** 先置 0，收牌后统一按最终事实回填。 */
  label: number;
}

export function emptyCalibrationStats(): CalibrationStats {
  const target = (): CalibrationStat => ({
    count: 0,
    sumP: 0,
    sumP2: 0,
    sumY: 0,
    sumPY: 0,
    sumLogLikelihood: 0,
  });
  return {
    allRed: target(),
    slam: target(),
    pig: target(),
    sheep: target(),
    transformer: target(),
  };
}

/** 把一副牌的校准统计并入累计统计。 */
export function mergeCalibrationStats(
  target: CalibrationStats,
  source: CalibrationStats,
): void {
  for (const name of CALIBRATION_TARGETS) {
    target[name].count += source[name].count;
    target[name].sumP += source[name].sumP;
    target[name].sumP2 += source[name].sumP2;
    target[name].sumY += source[name].sumY;
    target[name].sumPY += source[name].sumPY;
    target[name].sumLogLikelihood += source[name].sumLogLikelihood;
  }
}

/** 汇总为 Brier 与 log loss；样本为 0 时返回 count=0、两项均为 0。 */
export function summarizeCalibration(stats: CalibrationStats): CalibrationReport {
  const report = {} as CalibrationReport;
  for (const name of CALIBRATION_TARGETS) {
    const item = stats[name];
    report[name] = {
      count: item.count,
      brier:
        item.count === 0
          ? 0
          : (item.sumP2 - 2 * item.sumPY + item.sumY) / item.count,
      logLoss:
        item.count === 0 ? 0 : -item.sumLogLikelihood / item.count,
    };
  }
  return report;
}

/** 一个座位/一支队伍使用的策略包。 */
export interface PolicyPack {
  id: string;
  lightRule: LightRuleConfig;
  playParams: PlayParams;
  /** 概率校准器；默认全部 identity，保持历史行为。 */
  calibrators: CalibratorSet;
}

export interface PolicyPackOverrides {
  id?: string;
  lightRule?: LightRuleConfig;
  playWeights?: Partial<PlayScoreWeights>;
  playMode?: Partial<PlayModeThresholds>;
  playParams?: Partial<PlayParams>;
  calibrators?: Partial<CalibratorSet>;
}

function cloneJson<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}

/** 建立策略包；未指定字段时使用当前默认值，保证与现有行为一致。 */
export function createPolicyPack(overrides: PolicyPackOverrides = {}): PolicyPack {
  return {
    id: overrides.id ?? 'default',
    lightRule: overrides.lightRule
      ? cloneJson(overrides.lightRule)
      : cloneDefaultLightRule(),
    playParams: normalizePlayParams({
      weights: { ...overrides.playParams?.weights, ...overrides.playWeights },
      mode: { ...overrides.playParams?.mode, ...overrides.playMode },
    }),
    calibrators: {
      ...emptyCalibratorSet(),
      ...overrides.calibrators,
    },
  };
}

function cloneHands(hands: Record<Position, number[]>): Record<Position, number[]> {
  return {
    S: [...hands.S],
    E: [...hands.E],
    N: [...hands.N],
    W: [...hands.W],
  };
}

function emptyHands(): Record<Position, number[]> {
  return { S: [], E: [], N: [], W: [] };
}

function emptySuitStatus(): Record<SuitIndex, SuitStatus> {
  return { 0: 'NOT_LED', 1: 'NOT_LED', 2: 'NOT_LED', 3: 'NOT_LED' };
}

function emptyTrick(leader: Position): Trick {
  return {
    leader,
    plays: [],
    winner: null,
    points: 0,
    firstLedSuit: null,
    isFirstLed: false,
  };
}

function now(): number {
  return typeof performance !== 'undefined' && typeof performance.now === 'function'
    ? performance.now()
    : Date.now();
}

/** FNV-1a 32 位字符串哈希，用于结果指纹。 */
export function stableHash(text: string): string {
  let hash = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) {
    hash ^= text.charCodeAt(i) & 0xff;
    hash = Math.imul(hash, 0x01000193);
  }
  return (hash >>> 0).toString(16).padStart(8, '0');
}

export interface SimulateDealInput {
  seed: number;
  /** 本局第几副（1 起），影响亮牌采样与观察。 */
  dealIndex?: number;
  roundNumber?: number;
  smallScores?: Record<Team, number>;
  totalPigHeads?: Record<Team, number>;
  matchFormat?: MatchFormat;
  dealLimit?: number;
  /** 缺省：首副由持♠3者领出。 */
  leader?: Position;
  openingDeal?: boolean;
  autoLightLastOne?: boolean;
  /** 记录四方概率预测，用于 Brier 校准（会增加少量开销）。 */
  collectCalibration?: boolean;
  /** 额外输出逐条概率样本，用于离线拟合校准器；需同时开启 collectCalibration。 */
  collectCalibrationSamples?: boolean;
  /**
   * 强制指定某些座位的亮牌提交，仅用于离线反事实复盘。
   *
   * 未指定的座位仍按各自策略决策；指定座位必须只包含本人持有的关键牌。
   * 运行时（store）不会使用该字段。
   */
  forcedSubmissions?: Partial<Record<Position, number[]>>;
  policies: Record<Position, PolicyPack>;
}

export interface DealSimulationResult {
  seed: number;
  index: number;
  leader: Position;
  openingDeal: boolean;
  /** 发牌后的原始手牌（四家完整信息，仅供离线复盘）。 */
  hands: Record<Position, number[]>;
  submissions: Record<Position, number[]>;
  litCards: number[];
  litBy: Record<number, Position>;
  autoLitCards: number[];
  tricks: Trick[];
  collected: Record<Position, number[]>;
  score: DealScore;
  pigCollector: Position | null;
  decisionCount: number;
  /** 每次亮牌/出牌决策的耗时（毫秒），用于性能门禁。 */
  decisionLatenciesMs: number[];
  /** 四方概率预测的校准统计；仅在 collectCalibration 时存在。 */
  calibration?: CalibrationStats;
  /** 按墩序分层与可靠性分箱；仅在 collectCalibration 时存在。 */
  calibrationDetail?: CalibrationDetail;
  /** 逐条概率样本；仅在 collectCalibrationSamples 时存在。 */
  calibrationSamples?: CalibrationSample[];
  elapsedMs: number;
  /** 结果指纹：同输入必须同指纹。 */
  resultHash: string;
}

function resultSignature(
  input: SimulateDealInput,
  dealIndex: number,
  leader: Position,
  submissions: Record<Position, number[]>,
  litCards: number[],
  autoLitCards: number[],
  tricks: Trick[],
  collected: Record<Position, number[]>,
  score: DealScore,
): string {
  return JSON.stringify({
    seed: input.seed,
    dealIndex,
    leader,
    submissions: ALL_POSITIONS.map((pos) => submissions[pos]),
    litCards,
    autoLitCards,
    tricks: tricks.map((trick) => ({
      leader: trick.leader,
      winner: trick.winner,
      firstLedSuit: trick.firstLedSuit,
      isFirstLed: trick.isFirstLed,
      plays: trick.plays.map((play) => [play.position, play.card]),
    })),
    collected: ALL_POSITIONS.map((pos) => collected[pos]),
    teamScores: score.teamScores,
    slam: score.slam,
  });
}

/** 模拟一副牌：发牌 → 亮牌提交/揭晓 → 13 墩 → 计分。 */
export function simulateDeal(input: SimulateDealInput): DealSimulationResult {
  const startedAt = now();
  const dealIndex = input.dealIndex ?? 1;
  const roundNumber = input.roundNumber ?? 1;
  const smallScores = input.smallScores ?? { A: 0, B: 0 };
  const totalPigHeads = input.totalPigHeads ?? { A: 0, B: 0 };
  const matchFormat = input.matchFormat ?? 5;
  const dealLimit = input.dealLimit ?? 20;
  const autoLightLastOne = input.autoLightLastOne ?? true;

  const { hands } = dealWithSeed(input.seed);
  const originalHands = cloneHands(hands);
  const leader = input.leader ?? findCardHolder(hands, SPADE_3);
  const openingDeal = input.openingDeal ?? dealIndex === 1;

  const deal: DealState = {
    index: dealIndex,
    seed: input.seed,
    hands: cloneHands(hands),
    originalHands,
    leader,
    openingDeal,
    litCards: [],
    litBy: {},
    autoLitCards: [],
    submissions: { S: [], E: [], N: [], W: [] },
    submitted: { S: true, E: true, N: true, W: true },
    allKeyCardsLit: false,
    firstLedSuitStatus: emptySuitStatus(),
    tricks: [],
    currentTrick: emptyTrick(leader),
    nextPlayer: leader,
    collected: emptyHands(),
    pigCollector: null,
    phase: 'playing',
    score: null,
    lastAction: null,
  };

  /* ------------------------------ 亮牌 ------------------------------ */

  const submissions: Record<Position, number[]> = { S: [], E: [], N: [], W: [] };
  const decisionLatenciesMs: number[] = [];
  const collectCalibration = input.collectCalibration ?? false;
  const collectCalibrationSamples =
    collectCalibration && (input.collectCalibrationSamples ?? false);
  const calibrationSamples: PredictionSample[] = [];
  const seatEventId = {} as Record<Position, number>;
  for (let index = 0; index < ALL_POSITIONS.length; index++) {
    seatEventId[ALL_POSITIONS[index]] = input.seed * 4 + index;
  }
  for (const pos of ALL_POSITIONS) {
    const forced = input.forcedSubmissions?.[pos];
    if (forced !== undefined) {
      const requested = [...new Set(forced)];
      const invalid = requested.find(
        (card) =>
          !(KEY_CARDS as readonly number[]).includes(card) || !deal.hands[pos].includes(card),
      );
      if (invalid !== undefined) {
        throw new Error(
          `强制亮牌非法：seed=${input.seed} seat=${pos} card=${invalid}（必须是本人持有的关键牌）`,
        );
      }
      submissions[pos] = requested;
      decisionLatenciesMs.push(0);
      continue;
    }

    const policy = input.policies[pos];
    const lightStartedAt = now();
    const recommended = chooseLights({
      hand: deal.hands[pos],
      position: pos,
      teamSmallScore: smallScores[teamOf(pos)],
      opponentSmallScore: smallScores[otherTeam(teamOf(pos))],
      dealIndex,
      // 每个座位只提交一次，决策时只知道自己的提交内容。
      litCount: 0,
      // 提交期不公开任何已亮牌，与 store 的 publiclyLitCards 一致。
      litCards: [],
      // 只传入单向派生盐，AI 无法据此还原整副隐藏手牌。
      seed: lightSamplingSalt(input.seed, pos, dealIndex),
      rule: policy.lightRule,
    });
    decisionLatenciesMs.push(now() - lightStartedAt);
    const unique = [...new Set(recommended)].filter(
      (card) => (KEY_CARDS as readonly number[]).includes(card) && deal.hands[pos].includes(card),
    );
    submissions[pos] = unique;
  }
  deal.submissions = submissions;

  const litCards: number[] = [];
  const litBy: Record<number, Position> = {};
  for (const pos of ALL_POSITIONS) {
    for (const card of submissions[pos]) {
      if (!litCards.includes(card)) {
        litCards.push(card);
        litBy[card] = pos;
      }
    }
  }

  const autoLitCards: number[] = [];
  if (autoLightLastOne && litCards.length === 3) {
    const remaining = (KEY_CARDS as readonly number[]).find((card) => !litCards.includes(card));
    if (remaining !== undefined) {
      const holder = findCardHolder(deal.hands, remaining);
      litCards.push(remaining);
      litBy[remaining] = holder;
      autoLitCards.push(remaining);
    }
  }

  deal.litCards = litCards;
  deal.litBy = litBy;
  deal.autoLitCards = autoLitCards;
  deal.allKeyCardsLit = litCards.length === 4;

  /* ------------------------------ 出牌 ------------------------------ */

  let nextPlayer: Position = leader;
  let decisionCount = 4;

  for (let trickNo = 0; trickNo < 13; trickNo++) {
    const trick = emptyTrick(nextPlayer);
    deal.currentTrick = trick;

    for (let playNo = 0; playNo < 4; playNo++) {
      const pos = nextPlayer;
      const leadSuit = trick.plays.length > 0 ? getSuit(trick.plays[0].card) : null;
      const legal = getLegalCards({
        hand: deal.hands[pos],
        leadSuit,
        isFirstLedSuit: trick.isFirstLed,
        litCards: deal.litCards,
        suitStatus: deal.firstLedSuitStatus,
      });
      if (legal.length === 0) {
        throw new Error(
          `无合法出牌：seed=${input.seed} trick=${trickNo + 1} play=${playNo + 1} seat=${pos}`,
        );
      }

      const observation = buildPlayObservation({
        deal,
        self: pos,
        round: {
          number: roundNumber,
          isExtra: false,
          smallScores,
          dealsPlayed: dealIndex - 1,
          lastPigCollector: null,
        },
        match: {
          format: matchFormat,
          totalPigHeads,
          rounds: [],
        },
        config: { dealLimit },
        legalCards: legal,
      });
      const playStartedAt = now();
      let card: number;
      if (collectCalibration) {
        const trace = choosePlayWithTrace(observation, {
          params: input.policies[pos].playParams,
          calibrators: input.policies[pos].calibrators,
        });
        card = trace.card;
        const bucket = calibrationTrickBucket(trickNo + 1);
        const decisionBase =
          ((input.seed * 16 + trickNo) * 16 + playNo) *
          CALIBRATION_TARGETS.length;
        for (const seat of ALL_POSITIONS) {
          const seatThreat = trace.threat.seat[seat];
          const add = (name: CalibrationTarget, probability: number): void => {
            const p = Number.isFinite(probability)
              ? Math.max(0, Math.min(1, probability))
              : 0;
            calibrationSamples.push({
              seat,
              target: name,
              probability: p,
              bucket,
              decision:
                decisionBase + CALIBRATION_TARGETS.indexOf(name),
              event: seatEventId[seat],
              group: input.seed,
              label: 0,
            });
          };
          add('allRed', seatThreat.pAllRed);
          add('slam', seatThreat.pGrandSlam);
          add('pig', seatThreat.pPig);
          add('sheep', seatThreat.pSheep);
          add('transformer', seatThreat.pTransformer);
        }
      } else {
        card = choosePlay(observation, {
          params: input.policies[pos].playParams,
          calibrators: input.policies[pos].calibrators,
        });
      }
      decisionLatenciesMs.push(now() - playStartedAt);

      if (!legal.includes(card)) {
        throw new Error(
          `AI 返回非法牌：seed=${input.seed} trick=${trickNo + 1} play=${playNo + 1} seat=${pos} card=${card}`,
        );
      }
      const handIndex = deal.hands[pos].indexOf(card);
      if (handIndex < 0) {
        throw new Error(
          `AI 返回不存在的牌：seed=${input.seed} trick=${trickNo + 1} play=${playNo + 1} seat=${pos} card=${card}`,
        );
      }

      deal.hands[pos].splice(handIndex, 1);
      const play: CardPlay = { position: pos, card };
      trick.plays.push(play);
      trick.points = trickBasePoints(trick.plays);

      if (trick.plays.length === 1) {
        trick.firstLedSuit = getSuit(card);
        if (deal.firstLedSuitStatus[trick.firstLedSuit] === 'NOT_LED') {
          deal.firstLedSuitStatus[trick.firstLedSuit] = 'LED';
          trick.isFirstLed = true;
        }
      }

      nextPlayer = ORDER[(ORDER.indexOf(pos) + 1) % 4];
      decisionCount += 1;
    }

    const winner = determineTrickWinner(trick.plays);
    trick.winner = winner;
    trick.points = trickBasePoints(trick.plays);
    deal.collected[winner].push(...trick.plays.map((play) => play.card));
    deal.tricks.push({
      ...trick,
      plays: trick.plays.map((play) => ({ ...play })),
    });
    nextPlayer = winner;
  }

  /* ------------------------------ 结算 ------------------------------ */

  const pigLighter = litBy[PIG];
  const pigLighterSpadeCount = pigLighter
    ? originalHands[pigLighter].filter((card) => getSuit(card) === 3).length
    : undefined;
  const score = scoreDeal({
    collected: deal.collected,
    litCards,
    litBy,
    autoLitCards,
    pigLighterSpadeCount,
  });
  const pigCollector =
    ALL_POSITIONS.find((pos) => deal.collected[pos].includes(PIG)) ?? null;

  let calibration: CalibrationStats | undefined;
  let calibrationDetail: CalibrationDetail | undefined;
  let calibrationSamplesOut: CalibrationSample[] | undefined;
  if (collectCalibration) {
    calibration = emptyCalibrationStats();
    calibrationDetail = emptyCalibrationDetail();
    const outcomes = {} as Record<Position, Record<CalibrationTarget, number>>;
    for (const seat of ALL_POSITIONS) {
      outcomes[seat] = {
        allRed: score.breakdowns[seat].allRed ? 1 : 0,
        slam: score.slam.triggered && score.slam.position === seat ? 1 : 0,
        pig: deal.collected[seat].includes(PIG) ? 1 : 0,
        sheep: deal.collected[seat].includes(SHEEP) ? 1 : 0,
        transformer: deal.collected[seat].includes(TRANSFORMER) ? 1 : 0,
      };
    }
    for (const sample of calibrationSamples) {
      const label = outcomes[sample.seat][sample.target];
      sample.label = label;
      addCalibrationStat(calibration[sample.target], sample.probability, label);
      addCalibrationStat(
        calibrationDetail.byTrickBucket[sample.bucket][sample.target],
        sample.probability,
        label,
      );
      const binIndex = Math.min(
        CALIBRATION_BIN_COUNT - 1,
        Math.floor(sample.probability * CALIBRATION_BIN_COUNT),
      );
      const bin = calibrationDetail.reliability[sample.target][binIndex];
      bin.count += 1;
      bin.sumP += sample.probability;
      bin.positives += label;
    }
    if (collectCalibrationSamples) {
      // 直接在已收集的样本上补标签，避免为百万级样本再复制一份对象。
      calibrationSamplesOut = calibrationSamples;
    }
  }

  const elapsedMs = now() - startedAt;
  const resultHash = stableHash(
    resultSignature(
      input,
      dealIndex,
      leader,
      submissions,
      litCards,
      autoLitCards,
      deal.tricks,
      deal.collected,
      score,
    ),
  );

  return {
    seed: input.seed,
    index: dealIndex,
    leader,
    openingDeal,
    hands: originalHands,
    submissions,
    litCards,
    litBy,
    autoLitCards,
    tricks: deal.tricks,
    collected: deal.collected,
    score,
    pigCollector,
    decisionCount,
    decisionLatenciesMs,
    ...(calibration ? { calibration } : {}),
    ...(calibrationDetail ? { calibrationDetail } : {}),
    ...(calibrationSamplesOut ? { calibrationSamples: calibrationSamplesOut } : {}),
    elapsedMs,
    resultHash,
  };
}

/* ------------------------------------------------------------------ *
 * 整局模拟
 * ------------------------------------------------------------------ */

export interface SimulateRoundInput
  extends Omit<
    SimulateDealInput,
    'seed' | 'dealIndex' | 'leader' | 'openingDeal' | 'smallScores'
  > {
  roundSeed: number;
  roundNumber?: number;
  startSmallScores?: Record<Team, number>;
  /** 单局限副数，缺省使用 dealLimit / 20。 */
  maxDeals?: number;
}

export interface SimulatedRound {
  roundSeed: number;
  roundNumber: number;
  deals: DealSimulationResult[];
  smallScores: Record<Team, number>;
  newPigHeads: Record<Team, number>;
  winner: TeamOrNone;
  loser: TeamOrNone;
  result: RoundResultCode;
  endReason: RoundEndReason;
  reason: string;
  resultHash: string;
}

function dealSeedFor(roundSeed: number, roundNumber: number, dealIndex: number): number {
  // 与 store.startDeal 的种子派生保持一致。
  return (roundSeed + roundNumber * 7919 + dealIndex * 104729) >>> 0;
}

/** 模拟一整局：按 store 的种子派生与领出规则连续打多副，直到画头/满贯/副数上限。 */
export function simulateRound(input: SimulateRoundInput): SimulatedRound {
  const roundNumber = input.roundNumber ?? 1;
  const maxDeals = input.maxDeals ?? input.dealLimit ?? 20;
  let smallScores: Record<Team, number> = {
    A: input.startSmallScores?.A ?? 0,
    B: input.startSmallScores?.B ?? 0,
  };
  let lastPigCollector: Position | null = null;
  const deals: DealSimulationResult[] = [];
  let result: PigHeadResult | null = null;

  for (let dealIndex = 1; dealIndex <= maxDeals; dealIndex++) {
    const seed = dealSeedFor(input.roundSeed, roundNumber, dealIndex);
    const simulation = simulateDeal({
      ...input,
      seed,
      dealIndex,
      roundNumber,
      smallScores,
      leader: dealIndex === 1 ? undefined : (lastPigCollector ?? 'S'),
      openingDeal: dealIndex === 1,
    });
    deals.push(simulation);

    if (
      simulation.score.slam.triggered &&
      simulation.score.slam.team &&
      simulation.score.slam.position
    ) {
      const slamTeam = simulation.score.slam.team;
      const opponent = otherTeam(slamTeam);
      result = {
        newPigHeads: { A: 0, B: 0 },
        winner: slamTeam,
        loser: opponent,
        result: slamTeam === 'A' ? 'A_WIN' : 'B_WIN',
        reason: `满贯！${simulation.score.slam.position} 集齐关键牌与全部红桃，${slamTeam} 队赢下本局`,
        endReason: 'SLAM',
      };
      result.newPigHeads[opponent] = simulation.score.slam.pigHeads;
      break;
    }

    smallScores = {
      A: smallScores.A + simulation.score.teamScores.A,
      B: smallScores.B + simulation.score.teamScores.B,
    };
    lastPigCollector = simulation.pigCollector;

    const pig = evaluatePigHeads(smallScores.A, smallScores.B);
    if (pig) {
      result = pig;
      break;
    }
    if (dealIndex >= maxDeals) {
      result = evaluateDealLimit(smallScores.A, smallScores.B);
      break;
    }
  }

  if (!result) {
    result = evaluateDealLimit(smallScores.A, smallScores.B);
  }

  const resultHash = stableHash(
    JSON.stringify({
      roundSeed: input.roundSeed,
      roundNumber,
      deals: deals.map((deal) => deal.resultHash),
      smallScores,
      newPigHeads: result.newPigHeads,
      result: result.result,
      endReason: result.endReason,
    }),
  );

  return {
    roundSeed: input.roundSeed,
    roundNumber,
    deals,
    smallScores,
    newPigHeads: result.newPigHeads,
    winner: result.winner,
    loser: result.loser,
    result: result.result,
    endReason: result.endReason,
    reason: result.reason,
    resultHash,
  };
}
