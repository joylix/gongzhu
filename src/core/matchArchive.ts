/**
 * 牌例归档：原始数据采集、推导数据重建、导入导出与训练样本展开。
 *
 * 核心原则：raw 与 derived 分离。
 * - `buildRawMatchArchive()` 只读取实际发生的发牌、亮牌、出牌、收牌与结算；
 * - `deriveMatchArchive()` 用指定的分析模型从 raw 重建每张出牌前的牌情、
 *   关键张位置、缺分临界信息、推荐概率和理由；
 * - `regenerateDerived()` 可在不改 raw 的情况下替换概率/推荐模型重新生成。
 *
 * 推导过程只构造每个座位自己的 `PlayObservation`（公开信息 + 自己的手牌），
 * 不会把其他三家的隐藏手牌写入该座位的特征。
 */

import { ALL_CARDS } from './aiKnowledge';
import { buildPublicKnowledge, inferSuitCounts } from './aiKnowledge';
import {
  estimateCollectionProbabilities,
  estimateHolderProbabilities,
  estimateThreats,
} from './aiThreat';
import { buildPlayObservation } from './aiObservation';
import { buildSeatInsight } from './aiInsight';
import { analyzePlayDecision } from './aiExplain';
import { readEndgame } from './aiPolicy';
import type { PlayObservation } from './aiObservation';
import type { PublicKnowledge } from './aiKnowledge';
import type { ThreatModel } from './aiThreat';
import type { SeatInsight } from './aiInsight';
import type { CandidateBreakdown } from './aiPolicy';
import {
  ALL_POSITIONS,
  DEFAULT_CONFIG,
  teamOf,
  type CardPlay,
  type DealRecord,
  type DealState,
  type DealScore,
  type DecisionSource,
  type GameConfig,
  type MatchFormat,
  type Position,
  type RoundRecord,
  type RoundState,
  type Team,
  type TeamOrNone,
  type Trick,
} from '../models/game';
import {
  PIG,
  cardBasePoints,
  cardLabel,
  getRank,
  getSuit,
  isScoringCard,
  type SuitIndex,
} from '../models/card';
import {
  determineTrickWinner,
  evaluateDealLimit,
  evaluatePigHeads,
  getLegalCards,
  trickBasePoints,
} from './rules';
import { scoreDeal } from './scoring';
import { PLAY_POLICY_VERSION } from './playParams';
import {
  MATCH_ARCHIVE_FEATURE_VERSION,
  MATCH_ARCHIVE_SCHEMA,
  MATCH_ARCHIVE_VERSION,
  type ArchiveAfterPlay,
  type ArchiveCandidateExplanation,
  type ArchiveCaptureLevel,
  type ArchiveCardLocation,
  type ArchiveDecisionAnalysis,
  type ArchiveDecisionAnalysisBundle,
  type ArchiveDecisionSample,
  type ArchiveDeal,
  type ArchiveDealSummary,
  type ArchiveDecisionHighlight,
  type ArchiveDerivedModel,
  type ArchiveLightRecord,
  type ArchiveMatchInfo,
  type ArchiveRecommendation,
  type ArchiveRound,
  type ArchiveScope,
  type ArchiveSelectionInfo,
  type ArchiveSeatSummary,
  type ArchiveSuitSeatView,
  type ArchiveSuitView,
  type ArchiveTrick,
  type DerivedArchiveDeal,
  type DerivedArchiveDecision,
  type DerivedMatchArchive,
  type MatchArchive,
  type MatchArchiveSummary,
  type RawMatchArchive,
  type ScoreCriticalInfo,
  type TeamThresholdState,
} from '../models/archive';

const SUIT_SYMBOLS = ['♣', '♦', '♥', '♠'] as const;
const SUIT_NAMES = ['梅花', '方块', '红桃', '黑桃'] as const;
const SUIT_INDEXES: SuitIndex[] = [0, 1, 2, 3];

/** 最后几张读牌默认阈值。 */
export const DEFAULT_LAST_CARDS_THRESHOLD = 3;

/* ------------------------------------------------------------------ *
 * 公共输入 / 选项
 * ------------------------------------------------------------------ */

export interface CurrentRoundArchiveInput {
  number: number;
  isExtra: boolean;
  smallScores: Record<Team, number>;
  newPigHeads?: Record<Team, number>;
  dealsPlayed: number;
  lastPigCollector: Position | null;
  result?: {
    newPigHeads: Record<Team, number>;
    winner: TeamOrNone;
    loser: TeamOrNone;
    result: ArchiveRound['result'];
    reason: string;
    endReason: ArchiveRound['endReason'];
    slam?: ArchiveRound['slam'];
  } | null;
}

export interface BuildRawMatchArchiveInput {
  deals: DealRecord[];
  format: MatchFormat;
  seed: number;
  config: GameConfig;
  rounds?: RoundRecord[];
  currentRound?: CurrentRoundArchiveInput | null;
  match?: {
    totalPigHeads: Record<Team, number>;
    winner: TeamOrNone | null;
    reason: string;
    finished: boolean;
  };
  events?: MatchArchive['events'];
}

export interface DeriveMatchArchiveOptions {
  /** core 不生成任何分析；analysis 生成出牌者视角；full 额外生成四家视角。 */
  capture?: ArchiveCaptureLevel;
  includeRecommendations?: boolean;
  lastCardsThreshold?: number;
  policyVersion?: string;
  lightRuleVersion?: string;
  analyzer?: string;
  probabilityTemperature?: number;
  /** 模型参数快照，随 derived.model 一起保存。 */
  modelParams?: Record<string, unknown>;
  /** 可选：把原始事件里的候选评分挂到推导决策上。 */
  events?: MatchArchive['events'];
}

export interface BuildMatchArchiveInput
  extends BuildRawMatchArchiveInput,
    DeriveMatchArchiveOptions,
    ArchiveSliceOptions {
  includeDerived?: boolean;
  includeEvents?: boolean;
}

export interface SerializeMatchArchiveOptions {
  includeDerived?: boolean;
  pretty?: boolean;
}

/** 归档切片选项：用于只导出某一副、某一局或指定局/副。 */
export interface ArchiveSliceOptions {
  /** 默认 all。current-deal / current-round 以归档中最后一副/最后一局为当前。 */
  scope?: ArchiveScope;
  roundNumber?: number;
  dealIndex?: number;
}

export interface SliceMatchArchiveOptions extends ArchiveSliceOptions {
  /** 默认沿用源归档是否带 derived。 */
  includeDerived?: boolean;
  /** 源归档没有 derived 且要求包含时，用这些选项现场推导。 */
  deriveOptions?: DeriveMatchArchiveOptions;
}

/* ------------------------------------------------------------------ *
 * 基础工具
 * ------------------------------------------------------------------ */

function cloneHands(hands: Record<Position, number[]>): Record<Position, number[]> {
  return { S: [...hands.S], E: [...hands.E], N: [...hands.N], W: [...hands.W] };
}

function emptyHands(): Record<Position, number[]> {
  return { S: [], E: [], N: [], W: [] };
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

function emptySuitStatus(): Record<SuitIndex, 'NOT_LED' | 'LED'> {
  return { 0: 'NOT_LED', 1: 'NOT_LED', 2: 'NOT_LED', 3: 'NOT_LED' };
}

function relativeScore(raw: number): number {
  return Math.round((raw / 1000) * 10000) / 10000;
}

function relativeRecord(scores: Record<Team, number>): Record<Team, { raw: number; relative: number }> {
  return {
    A: { raw: scores.A, relative: relativeScore(scores.A) },
    B: { raw: scores.B, relative: relativeScore(scores.B) },
  };
}

function thresholdOf(team: Team, raw: number): TeamThresholdState {
  const toPositive = 1000 - raw;
  const toNegative = raw + 1000;
  return {
    team,
    raw,
    relative: relativeScore(raw),
    toPositiveThreshold: toPositive,
    toNegativeThreshold: toNegative,
    atPositiveThreshold: raw >= 1000,
    atNegativeThreshold: raw <= -1000,
    positiveDrawsOpponentPigHeads: raw >= 1000,
    negativeDrawsOwnPigHeads: raw <= -1000,
  };
}

function thresholdsOf(scores: Record<Team, number>): Record<Team, TeamThresholdState> {
  return {
    A: thresholdOf('A', scores.A),
    B: thresholdOf('B', scores.B),
  };
}

function clamp01(value: number): number {
  return Math.max(0, Math.min(1, value));
}

function round4(value: number): number {
  return Math.round(value * 10000) / 10000;
}

function percent(value: number): string {
  return `${Math.round(clamp01(value) * 100)}%`;
}

function bestPlayOf(plays: CardPlay[]): CardPlay | null {
  if (plays.length === 0) return null;
  const leadSuit = getSuit(plays[0].card);
  let best = plays[0];
  for (const play of plays.slice(1)) {
    if (getSuit(play.card) !== leadSuit) continue;
    if (getRank(play.card) > getRank(best.card)) best = play;
  }
  return best;
}

function sourceOf(play: CardPlay): DecisionSource {
  if (play.auto) return 'timeout';
  if (play.single) return 'auto-unique';
  if (play.fast) return 'fast-finish';
  if (play.ai) return 'ai';
  return 'human';
}

function fnv1a(parts: number[]): string {
  let hash = 2166136261 >>> 0;
  for (const part of parts) {
    let value = part >>> 0;
    for (let i = 0; i < 4; i++) {
      hash ^= value & 0xff;
      hash = Math.imul(hash, 16777619) >>> 0;
      value >>>= 8;
    }
  }
  return hash.toString(16).padStart(8, '0');
}

/* ------------------------------------------------------------------ *
 * 分值临界信息
 * ------------------------------------------------------------------ */

interface ScoreInfoInput {
  roundNumber: number;
  dealIndex: number;
  dealsPlayed: number;
  dealLimit: number;
  isExtra: boolean;
  roundScores: Record<Team, number>;
  currentDealScores: Record<Team, number>;
  projectedScores?: Record<Team, number>;
  totalPigHeads: Record<Team, number>;
  lastDealOfRound: boolean;
  note: string;
}

function buildScoreCriticalInfo(input: ScoreInfoInput): ScoreCriticalInfo {
  const projected = input.projectedScores ?? {
    A: input.roundScores.A + input.currentDealScores.A,
    B: input.roundScores.B + input.currentDealScores.B,
  };
  return {
    roundNumber: input.roundNumber,
    dealIndex: input.dealIndex,
    dealsPlayed: input.dealsPlayed,
    dealLimit: input.dealLimit,
    isExtra: input.isExtra,
    round: relativeRecord(input.roundScores),
    currentDeal: { ...input.currentDealScores },
    projectedRound: relativeRecord(projected),
    totalPigHeads: { ...input.totalPigHeads },
    pigHeadDiff: input.totalPigHeads.A - input.totalPigHeads.B,
    threshold: thresholdsOf(projected),
    roundThreshold: thresholdsOf(input.roundScores),
    lastDealOfRound: input.lastDealOfRound,
    note: input.note,
  };
}

function estimateDealTeamScores(
  collected: Record<Position, number[]>,
  litCards: number[],
  litBy: Record<number, Position>,
  autoLitCards: number[],
  originalHands: Record<Position, number[]>,
): DealScore {
  // 只用于“当前收牌区”估算；亮猪者单张黑桃豁免按原始手牌计算。
  const pigLighter = litBy[PIG];
  const pigLighterSpadeCount = pigLighter
    ? originalHands[pigLighter].filter((card) => getSuit(card) === 3).length
    : undefined;
  return scoreDeal({
    collected,
    litCards,
    litBy,
    autoLitCards,
    pigLighterSpadeCount,
  });
}

function currentDealScores(
  deal: ArchiveDeal,
  collected: Record<Position, number[]>,
): Record<Team, number> {
  return estimateDealTeamScores(
    collected,
    deal.light.litCards,
    deal.light.litBy,
    deal.light.autoLitCards,
    deal.originalHands,
  ).teamScores;
}

/* ------------------------------------------------------------------ *
 * raw：原始数据
 * ------------------------------------------------------------------ */

function buildLightRecord(record: DealRecord): ArchiveLightRecord {
  const submissions = {
    S: [...(record.submissions?.S ?? [])],
    E: [...(record.submissions?.E ?? [])],
    N: [...(record.submissions?.N ?? [])],
    W: [...(record.submissions?.W ?? [])],
  };
  const seats = {} as ArchiveLightRecord['seats'];
  for (const seat of ALL_POSITIONS) {
    const revealedCards = record.litCards.filter((card) => record.litBy[card] === seat);
    const autoCards = revealedCards.filter((card) => record.autoLitCards.includes(card));
    seats[seat] = {
      seat,
      submitted: true,
      submittedCards: [...submissions[seat]],
      revealedCards,
      autoCards,
      note:
        revealedCards.length === 0
          ? '本副未亮牌'
          : `亮出 ${revealedCards.map((card) => cardLabel(card)).join('、')}${
              autoCards.length > 0 ? `；自动亮 ${autoCards.length} 张` : ''
            }`,
    };
  }
  const summary =
    record.litCards.length === 0
      ? '四家均未亮牌'
      : record.litCards
          .map(
            (card) =>
              `${cardLabel(card)}${record.autoLitCards.includes(card) ? '（自动亮）' : ''} · ${record.litBy[card]}`,
          )
          .join('；');
  return {
    litCards: [...record.litCards],
    litBy: { ...record.litBy },
    autoLitCards: [...record.autoLitCards],
    allKeyCardsLit: record.allKeyCardsLit,
    submissions,
    seats,
    summary,
  };
}

function buildRawTricks(record: DealRecord): ArchiveTrick[] {
  return record.tricks.map((trick, index) => {
    const leads = trick.plays[0]?.card;
    return {
      number: index + 1,
      leader: trick.leader,
      plays: trick.plays.map((play) => ({ ...play })),
      winner: trick.winner,
      points: trick.points,
      firstLedSuit: trick.firstLedSuit ?? (leads !== undefined ? getSuit(leads) : null),
      isFirstLed: trick.isFirstLed,
      collector: trick.winner,
      collectedCards: trick.winner ? trick.plays.map((play) => play.card) : [],
      summary:
        trick.winner === null
          ? `第 ${index + 1} 墩尚未结算`
          : `第 ${index + 1} 墩：${trick.leader} 领出，${trick.winner} 收牌${
              trick.points !== 0 ? `，本墩基础分 ${trick.points}` : ''
            }`,
    };
  });
}

function buildDealSummary(
  score: DealScore | null,
  roundScoresAfter: Record<Team, number>,
): ArchiveDealSummary {
  const teamScores = score?.teamScores ?? { A: 0, B: 0 };
  return {
    teamScores: { ...teamScores },
    teamScoresRelative: {
      A: relativeScore(teamScores.A),
      B: relativeScore(teamScores.B),
    },
    official: score ? score.official : false,
    slam: score?.slam ?? {
      triggered: false,
      allKeyCardsLit: false,
      pigHeads: 0,
    },
    roundScoresAfter: relativeRecord(roundScoresAfter),
    note: score
      ? `本副 A ${teamScores.A} / B ${teamScores.B}${
          score.slam.triggered ? '（满贯，模拟展示分）' : ''
        }`
      : '本副尚未结算',
  };
}

interface RoundRuntime {
  number: number;
  isExtra: boolean;
  record?: RoundRecord;
  current?: CurrentRoundArchiveInput;
  totalPigHeadsBefore: Record<Team, number>;
  smallScores: Record<Team, number>;
  dealsPlayed: number;
  lastPigCollector: Position | null;
  dealIds: string[];
}

function buildRawMatchArchive(input: BuildRawMatchArchiveInput): RawMatchArchive {
  const config = { ...DEFAULT_CONFIG, ...input.config };
  const sortedDeals = [...input.deals].sort(
    (a, b) => a.roundNumber - b.roundNumber || a.index - b.index,
  );
  const roundNumbers = [...new Set(sortedDeals.map((deal) => deal.roundNumber))].sort(
    (a, b) => a - b,
  );
  const roundsByNumber = new Map<number, DealRecord[]>();
  for (const deal of sortedDeals) {
    const list = roundsByNumber.get(deal.roundNumber) ?? [];
    list.push(deal);
    roundsByNumber.set(deal.roundNumber, list);
  }

  // 先按已完成的局累计猪头；当前局在结算前不计入。
  const runtimes: RoundRuntime[] = [];
  let pigTotal: Record<Team, number> = { A: 0, B: 0 };
  for (const roundNumber of roundNumbers) {
    const record = input.rounds?.find((round) => round.roundNumber === roundNumber);
    const current =
      input.currentRound && input.currentRound.number === roundNumber
        ? input.currentRound
        : undefined;
    runtimes.push({
      number: roundNumber,
      isExtra: record?.isExtra ?? current?.isExtra ?? false,
      record,
      current,
      totalPigHeadsBefore: { ...pigTotal },
      smallScores: { A: 0, B: 0 },
      dealsPlayed: 0,
      lastPigCollector: null,
      dealIds: [],
    });
    if (record) {
      pigTotal = {
        A: pigTotal.A + record.newPigHeads.A,
        B: pigTotal.B + record.newPigHeads.B,
      };
    }
  }

  const archiveDeals: ArchiveDeal[] = [];
  let order = 0;
  for (const runtime of runtimes) {
    const deals = roundsByNumber.get(runtime.number) ?? [];
    for (const record of deals) {
      order += 1;
      const dealId = `R${runtime.number}-D${record.index}`;
      const startLastDeal = runtime.dealsPlayed + 1 >= config.dealLimit;
      const startScores = buildScoreCriticalInfo({
        roundNumber: runtime.number,
        dealIndex: record.index,
        dealsPlayed: runtime.dealsPlayed,
        dealLimit: config.dealLimit,
        isExtra: runtime.isExtra,
        roundScores: runtime.smallScores,
        currentDealScores: { A: 0, B: 0 },
        projectedScores: runtime.smallScores,
        totalPigHeads: runtime.totalPigHeadsBefore,
        lastDealOfRound: startLastDeal,
        note: '本副开始前的累计小分与临界距离',
      });

      const score = record.score;
      const teamScores = score?.teamScores ?? { A: 0, B: 0 };
      const official = score?.official ?? false;
      const roundScoresAfter = official
        ? {
            A: runtime.smallScores.A + teamScores.A,
            B: runtime.smallScores.B + teamScores.B,
          }
        : { ...runtime.smallScores };
      const slam = score?.slam.triggered ?? false;
      const pig = evaluatePigHeads(roundScoresAfter.A, roundScoresAfter.B);
      const lastDeal = slam || pig !== null || runtime.dealsPlayed + 1 >= config.dealLimit;
      const endScores = buildScoreCriticalInfo({
        roundNumber: runtime.number,
        dealIndex: record.index,
        dealsPlayed: runtime.dealsPlayed + 1,
        dealLimit: config.dealLimit,
        isExtra: runtime.isExtra,
        roundScores: roundScoresAfter,
        currentDealScores: { ...teamScores },
        projectedScores: roundScoresAfter,
        totalPigHeads: runtime.totalPigHeadsBefore,
        lastDealOfRound: lastDeal,
        note: '本副结束后的累计小分与临界距离',
      });

      const archiveDeal: ArchiveDeal = {
        id: dealId,
        order,
        index: record.index,
        roundNumber: runtime.number,
        seed: record.seed,
        leader: record.leader,
        openingDeal: record.openingDeal,
        startScores,
        endScores,
        ruleVersions: {
          lightRuleVersion: record.lightRuleVersion ?? '',
          playPolicyVersion: record.playPolicyVersion ?? '',
        },
        originalHands: cloneHands(record.originalHands),
        light: buildLightRecord(record),
        tricks: buildRawTricks(record),
        collected: cloneHands(record.collected),
        score,
        pigCollector: record.pigCollector,
        summary: buildDealSummary(score, roundScoresAfter),
      };
      archiveDeals.push(archiveDeal);
      runtime.dealIds.push(dealId);
      if (official) runtime.smallScores = roundScoresAfter;
      runtime.dealsPlayed += 1;
      runtime.lastPigCollector = record.pigCollector;
    }
  }

  const archiveRounds: ArchiveRound[] = runtimes.map((runtime) => {
    const record = runtime.record;
    const current = runtime.current;
    const fallbackPig = evaluatePigHeads(runtime.smallScores.A, runtime.smallScores.B);
    const fallbackLimit =
      runtime.dealsPlayed >= config.dealLimit
        ? evaluateDealLimit(runtime.smallScores.A, runtime.smallScores.B)
        : null;
    const result = record ?? current?.result ?? fallbackPig ?? fallbackLimit ?? null;
    const newPigHeads =
      record?.newPigHeads ??
      current?.newPigHeads ??
      fallbackPig?.newPigHeads ??
      fallbackLimit?.newPigHeads ?? { A: 0, B: 0 };
    const totalPigHeadsAfter = {
      A: runtime.totalPigHeadsBefore.A + newPigHeads.A,
      B: runtime.totalPigHeadsBefore.B + newPigHeads.B,
    };
    return {
      number: runtime.number,
      isExtra: runtime.isExtra,
      smallScores: { ...runtime.smallScores },
      smallScoresRelative: relativeRecord(runtime.smallScores),
      newPigHeads: { ...newPigHeads },
      totalPigHeadsAfter,
      winner: record?.winner ?? current?.result?.winner ?? fallbackPig?.winner ?? fallbackLimit?.winner ?? 'NONE',
      loser: record?.loser ?? current?.result?.loser ?? fallbackPig?.loser ?? fallbackLimit?.loser ?? 'NONE',
      result: record?.result ?? current?.result?.result ?? fallbackPig?.result ?? fallbackLimit?.result ?? 'DRAW',
      endReason: record?.endReason ?? current?.result?.endReason ?? fallbackPig?.endReason ?? fallbackLimit?.endReason ?? 'DEAL_LIMIT',
      slam: record?.slam ?? current?.result?.slam,
      note:
        record?.note ??
        current?.result?.reason ??
        fallbackPig?.reason ??
        fallbackLimit?.reason ??
        `第 ${runtime.number} 局进行中：已打 ${runtime.dealsPlayed} 副`,
      dealIds: [...runtime.dealIds],
    };
  });

  const matchTotal =
    input.match?.totalPigHeads ??
    (archiveRounds.length > 0
      ? archiveRounds[archiveRounds.length - 1].totalPigHeadsAfter
      : { A: 0, B: 0 });
  const match: ArchiveMatchInfo = {
    seed: input.seed,
    format: input.format,
    config,
    totalPigHeads: { ...matchTotal },
    winner: input.match?.winner ?? null,
    reason: input.match?.reason ?? '',
    finished: input.match?.finished ?? false,
    dealCount: archiveDeals.length,
    roundCount: archiveRounds.length,
  };

  const checksum = fnv1a([
    input.seed,
    input.format,
    ...archiveDeals.flatMap((deal) => [
      deal.seed,
      ...deal.light.litCards,
      ...deal.tricks.flatMap((trick) => trick.plays.map((play) => (play.position.charCodeAt(0) << 8) | play.card)),
    ]),
  ]);

  return {
    match,
    rounds: archiveRounds,
    deals: archiveDeals,
    integrity: {
      dealSeeds: archiveDeals.map((deal) => deal.seed),
      checksum,
      playCount: archiveDeals.reduce(
        (sum, deal) => sum + deal.tricks.reduce((trickSum, trick) => trickSum + trick.plays.length, 0),
        0,
      ),
      notes: [
        'raw 只包含实际发生的发牌、亮牌、出牌、收牌和结算。',
        '所有概率/推荐/关键张推断均属于 derived，可由 raw 重新生成。',
      ],
    },
  };
}

/* ------------------------------------------------------------------ *
 * 子集切片
 * ------------------------------------------------------------------ */

function sortDeals(deals: ArchiveDeal[]): ArchiveDeal[] {
  return [...deals].sort(
    (a, b) => a.order - b.order || a.roundNumber - b.roundNumber || a.index - b.index,
  );
}

function selectionLabel(scope: ArchiveScope, deals: ArchiveDeal[]): string {
  const first = deals[0];
  if (!first) return '空范围';
  if (scope === 'all') return '全部局';
  if (scope === 'current-deal') {
    return `第 ${first.roundNumber} 局第 ${first.index} 副（当前这副）`;
  }
  if (scope === 'current-round') return `第 ${first.roundNumber} 局（当前整局）`;
  if (scope === 'specific-deal') return `第 ${first.roundNumber} 局第 ${first.index} 副`;
  return `第 ${first.roundNumber} 局（指定整局）`;
}

/** 按范围从 raw 中挑选实际导出的副。 */
function resolveScopeDeals(
  raw: RawMatchArchive,
  options: ArchiveSliceOptions,
): ArchiveDeal[] {
  const scope = options.scope ?? 'all';
  const deals = sortDeals(raw.deals);
  if (scope === 'all') return deals;
  if (deals.length === 0) return [];
  if (scope === 'current-deal') return [deals[deals.length - 1]];
  if (scope === 'current-round') {
    const roundNumber = deals[deals.length - 1].roundNumber;
    return deals.filter((deal) => deal.roundNumber === roundNumber);
  }
  if (scope === 'specific-deal') {
    if (options.roundNumber === undefined && options.dealIndex === undefined) return [];
    return deals.filter(
      (deal) =>
        (options.roundNumber === undefined || deal.roundNumber === options.roundNumber) &&
        (options.dealIndex === undefined || deal.index === options.dealIndex),
    );
  }
  if (scope === 'specific-round') {
    return options.roundNumber === undefined
      ? []
      : deals.filter((deal) => deal.roundNumber === options.roundNumber);
  }
  return deals;
}

function sliceRawArchive(
  raw: RawMatchArchive,
  deals: ArchiveDeal[],
  scope: ArchiveScope,
): RawMatchArchive {
  const selected = sortDeals(deals);
  const selectedIds = new Set(selected.map((deal) => deal.id));
  const roundNumbers = [...new Set(selected.map((deal) => deal.roundNumber))].sort(
    (a, b) => a - b,
  );
  const rounds: ArchiveRound[] = raw.rounds
    .filter((round) => roundNumbers.includes(round.number))
    .map((round) => ({
      ...round,
      dealIds: round.dealIds.filter((id) => selectedIds.has(id)),
    }));
  const playCount = selected.reduce(
    (sum, deal) =>
      sum + deal.tricks.reduce((trickSum, trick) => trickSum + trick.plays.length, 0),
    0,
  );
  const checksum = fnv1a([
    raw.match.seed,
    raw.match.format,
    ...selected.flatMap((deal) => [
      deal.seed,
      ...deal.light.litCards,
      ...deal.tricks.flatMap((trick) =>
        trick.plays.map((play) => (play.position.charCodeAt(0) << 8) | play.card),
      ),
    ]),
  ]);
  const label = selectionLabel(scope, selected);
  return {
    match: {
      ...raw.match,
      dealCount: selected.length,
      roundCount: rounds.length,
    },
    rounds,
    deals: selected,
    integrity: {
      dealSeeds: selected.map((deal) => deal.seed),
      checksum,
      playCount,
      notes: [...raw.integrity.notes, `子集导出：${label}。`],
    },
  };
}

function filterArchiveEvents(
  events: MatchArchive['events'],
  deals: ArchiveDeal[],
  scope: ArchiveScope,
): MatchArchive['events'] {
  if (!events) return undefined;
  if (scope === 'all') return events;
  const roundNumbers = new Set(deals.map((deal) => deal.roundNumber));
  const dealKeys = new Set(deals.map((deal) => `${deal.roundNumber}|${deal.index}`));
  const wholeRound = scope === 'current-round' || scope === 'specific-round';
  return events.filter((event) => {
    if (!roundNumbers.has(event.roundNumber)) return false;
    if (event.dealIndex === null) return wholeRound;
    return dealKeys.has(`${event.roundNumber}|${event.dealIndex}`);
  });
}

function selectionInfo(scope: ArchiveScope, deals: ArchiveDeal[]): ArchiveSelectionInfo | undefined {
  if (scope === 'all') return undefined;
  return {
    scope,
    roundNumbers: [...new Set(deals.map((deal) => deal.roundNumber))].sort((a, b) => a - b),
    dealIds: sortDeals(deals).map((deal) => deal.id),
    label: selectionLabel(scope, sortDeals(deals)),
  };
}

/* ------------------------------------------------------------------ *
 * derived：座位视角与推荐
 * ------------------------------------------------------------------ */

interface SeatAnalysisContext {
  obs: PlayObservation;
  knowledge: PublicKnowledge;
  threat: ThreatModel;
  insight: SeatInsight;
  endgame: ReturnType<typeof readEndgame>;
}

function buildSeatAnalysisContext(obs: PlayObservation): SeatAnalysisContext {
  const knowledge = buildPublicKnowledge(obs);
  const threat = estimateThreats(obs, knowledge);
  const insight = buildSeatInsight(obs, knowledge, threat);
  const endgame = readEndgame(obs, knowledge, threat);
  return { obs, knowledge, threat, insight, endgame };
}

function toArchiveCardLocation(
  item: SeatInsight['keyCards'][number],
  rank: number,
): ArchiveCardLocation {
  return {
    card: item.card,
    label: item.label,
    rank,
    confirmedHolder: item.confirmedHolder,
    status: item.status,
    holderProbabilities: { ...item.holderProbabilities },
    collectionProbabilities: { ...item.collectionProbabilities },
    topHolder: item.topHolder,
    topProbability: item.topProbability,
    remaining: item.remaining,
    summary: item.summary,
  };
}

function buildSuitViews(
  ctx: SeatAnalysisContext,
  threshold: number,
): ArchiveSuitView[] {
  const { obs, knowledge } = ctx;
  const suitShape = inferSuitCounts(knowledge);
  const unseenBySuit: Record<SuitIndex, number[]> = { 0: [], 1: [], 2: [], 3: [] };
  const playedBySuit: Record<SuitIndex, number[]> = { 0: [], 1: [], 2: [], 3: [] };
  const collectedBySuit: Record<SuitIndex, number[]> = { 0: [], 1: [], 2: [], 3: [] };
  const knownBySeatSuit: Record<Position, Record<SuitIndex, number[]>> = {
    S: { 0: [], 1: [], 2: [], 3: [] },
    E: { 0: [], 1: [], 2: [], 3: [] },
    N: { 0: [], 1: [], 2: [], 3: [] },
    W: { 0: [], 1: [], 2: [], 3: [] },
  };

  for (const suit of SUIT_INDEXES) {
    unseenBySuit[suit] = knowledge.unseen.filter((card) => getSuit(card) === suit);
    playedBySuit[suit] = ALL_CARDS.filter(
      (card) => getSuit(card) === suit && knowledge.played.has(card),
    );
    collectedBySuit[suit] = ALL_CARDS.filter(
      (card) =>
        getSuit(card) === suit &&
        ALL_POSITIONS.some((pos) => knowledge.collected[pos].includes(card)),
    );
  }
  for (const card of [...obs.ownHand, ...knowledge.unseen]) {
    const holder = knowledge.knownHolders.get(card);
    if (holder) knownBySeatSuit[holder][getSuit(card)].push(card);
  }
  const freeBySuit: Record<SuitIndex, number> = { 0: 0, 1: 0, 2: 0, 3: 0 };
  for (const suit of SUIT_INDEXES) {
    freeBySuit[suit] = knowledge.unseen.filter(
      (card) => getSuit(card) === suit && !knowledge.knownHolders.has(card),
    ).length;
  }

  const views: ArchiveSuitView[] = [];
  for (const suit of SUIT_INDEXES) {
    const ownCards = obs.ownHand.filter((card) => getSuit(card) === suit).sort((a, b) => getRank(a) - getRank(b));
    const unseenCards = [...unseenBySuit[suit]].sort((a, b) => getRank(a) - getRank(b));
    const remainingCards = [...ownCards, ...unseenCards].sort((a, b) => getRank(a) - getRank(b));
    const playedCards = [...playedBySuit[suit]].sort((a, b) => getRank(b) - getRank(a));
    const collectedCards = [...collectedBySuit[suit]].sort((a, b) => getRank(b) - getRank(a));
    const seats = {} as Record<Position, ArchiveSuitSeatView>;

    for (const seat of ALL_POSITIONS) {
      const handSize = knowledge.handSizes[seat];
      const knownCards = [...knownBySeatSuit[seat][suit]].sort((a, b) => getRank(a) - getRank(b));
      const exact = seat === obs.self;
      const hardVoid =
        handSize <= 0 || knowledge.voids[seat][suit] || (exact && ownCards.length === 0);
      const fixedTotal = SUIT_INDEXES.reduce<number>(
        (sum, other) => sum + knownBySeatSuit[seat][other].length,
        0,
      );
      const unknownCount = Math.max(0, handSize - fixedTotal);
      let minCount = 0;
      let maxCount = 0;
      if (exact) {
        minCount = ownCards.length;
        maxCount = ownCards.length;
      } else if (!hardVoid) {
        const otherFree = SUIT_INDEXES.reduce<number>(
          (sum, other) => (other === suit ? sum : sum + freeBySuit[other]),
          0,
        );
        const maxOtherThatSeatCanHold = Math.min(unknownCount, otherFree);
        minCount = knownCards.length + Math.max(0, unknownCount - maxOtherThatSeatCanHold);
        maxCount = knownCards.length + Math.min(unknownCount, freeBySuit[suit]);
      }
      const guaranteed = !hardVoid && (exact ? ownCards.length > 0 : minCount > 0);
      const highestKnown =
        knownCards.length > 0 ? Math.max(...knownCards.map((card) => getRank(card))) : null;
      const highestPossible =
        hardVoid
          ? null
          : exact
            ? highestKnown
            : remainingCards.length > 0
              ? Math.max(...remainingCards.map((card) => getRank(card)))
              : null;
      const notes: string[] = [];
      if (hardVoid) notes.push(handSize <= 0 ? '手牌为空' : '硬缺门（已垫过该花色）');
      else if (guaranteed) notes.push(`必有：至少 ${minCount} 张`);
      if (knownCards.length > 0) {
        notes.push(`公开已知 ${knownCards.map((card) => cardLabel(card)).join('、')}`);
      }
      if (knowledge.softVoidConfidence[seat][suit] > 0) {
        notes.push(`软缺门 ${percent(knowledge.softVoidConfidence[seat][suit])}`);
      }
      seats[seat] = {
        seat,
        team: teamOf(seat),
        handSize,
        exact,
        knownCards,
        expectedCount: exact ? ownCards.length : round4(suitShape.expected[seat][suit]),
        minCount,
        maxCount,
        share: round4(suitShape.share[seat][suit]),
        void: hardVoid,
        softVoidConfidence: round4(knowledge.softVoidConfidence[seat][suit]),
        voidProbability: round4(suitShape.voidProbability[seat][suit]),
        guaranteed,
        highestKnown,
        highestPossible,
        notes,
      };
    }

    const lastCardsActive = remainingCards.length > 0 && remainingCards.length <= threshold;
    const lastCards: ArchiveCardLocation[] = lastCardsActive
      ? [...remainingCards]
          .sort((a, b) => getRank(b) - getRank(a))
          .map((card) => {
            const knownHolder = knowledge.knownHolders.get(card) ?? null;
            const holderProbabilities: Record<Position, number> = knownHolder
              ? { S: 0, E: 0, N: 0, W: 0 }
              : estimateHolderProbabilities(card, knowledge);
            if (knownHolder) holderProbabilities[knownHolder] = 1;
            let topHolder: Position | null = knownHolder;
            let topProbability = knownHolder ? 1 : 0;
            if (!knownHolder) {
              for (const pos of ALL_POSITIONS) {
                if (holderProbabilities[pos] > topProbability) {
                  topProbability = holderProbabilities[pos];
                  topHolder = pos;
                }
              }
            }
            const collectionProbabilities = estimateCollectionProbabilities(card, knowledge);
            return {
              card,
              label: cardLabel(card),
              rank: getRank(card),
              confirmedHolder: knownHolder,
              status: knownHolder ? 'known' : 'remaining',
              holderProbabilities,
              collectionProbabilities,
              topHolder,
              topProbability: round4(topProbability),
              remaining: true,
              summary: knownHolder
                ? `${cardLabel(card)} 确定在 ${knownHolder} 手中`
                : `${cardLabel(card)} 未定；${
                    topHolder ? `${topHolder} 最可能（${percent(topProbability)}）` : '位置未知'
                  }`,
            };
          })
      : [];

    const voidSeats = ALL_POSITIONS.filter((pos) => seats[pos].void).map((pos) => pos);
    const guaranteedSeats = ALL_POSITIONS.filter((pos) => seats[pos].guaranteed).map((pos) => pos);
    const summaryParts = [
      `${SUIT_SYMBOLS[suit]} 仍在手 ${remainingCards.length} 张（自己 ${ownCards.length}，未见 ${unseenCards.length}）`,
    ];
    if (voidSeats.length > 0) summaryParts.push(`缺门：${voidSeats.join('、')}`);
    if (guaranteedSeats.length > 0) summaryParts.push(`必有：${guaranteedSeats.join('、')}`);
    if (lastCardsActive) {
      summaryParts.push(
        `最后 ${remainingCards.length} 张：${lastCards
          .map((item) =>
            item.confirmedHolder
              ? `${item.label}→${item.confirmedHolder}`
              : `${item.label}→${item.topHolder ?? '未知'}${percent(item.topProbability)}`,
          )
          .join('，')}`,
      );
    }
    views.push({
      suit,
      symbol: SUIT_SYMBOLS[suit],
      name: SUIT_NAMES[suit],
      ownCards,
      unseenCards,
      remainingCards,
      playedCards,
      collectedCards,
      highestRemaining:
        remainingCards.length > 0 ? Math.max(...remainingCards.map((card) => getRank(card))) : null,
      seats,
      lastCards: {
        active: lastCardsActive,
        threshold,
        remainingCount: remainingCards.length,
        cards: lastCards,
        summary: lastCardsActive
          ? `该花色只剩 ${remainingCards.length} 张，已给出逐张大小与位置判断。`
          : `该花色仍有 ${remainingCards.length} 张，未进入最后 ${threshold} 张读牌。`,
      },
      summary: summaryParts.join('；'),
    });
  }
  return views;
}

function buildDecisionAnalysisView(
  ctx: SeatAnalysisContext,
  threshold: number,
): ArchiveDecisionAnalysis {
  const { obs, knowledge, insight, threat, endgame } = ctx;
  return {
    seat: obs.self,
    team: obs.team,
    partner: obs.partner,
    opponentTeam: obs.opponentTeam,
    ownHand: [...obs.ownHand],
    ownOriginalHand: [...obs.ownOriginalHand],
    handSizes: { ...obs.handSizes },
    legalCards: [...obs.legalCards],
    currentTrick: {
      leader: obs.currentTrick.leader,
      plays: obs.currentTrick.plays.map((play) => ({ ...play })),
      leadSuit: obs.currentTrick.leadSuit,
      isFirstLed: obs.currentTrick.isFirstLed,
      isLastToPlay: obs.currentTrick.isLastToPlay,
      currentWinner: knowledge.currentWinner,
      currentBestCard: knowledge.currentBestCard,
    },
    trickHistoryCount: obs.trickHistory.length,
    collected: cloneHands(obs.collected),
    litCards: [...obs.litCards],
    litBy: { ...obs.litBy },
    autoLitCards: [...obs.autoLitCards],
    firstLedSuitStatus: { ...obs.firstLedSuitStatus },
    keyCards: insight.keyCards.map((item) => toArchiveCardLocation(item, getRank(item.card))),
    keyCardGroups: insight.groups.map((group) => ({
      key: group.key,
      label: group.label,
      cards: [...group.cards],
      items: group.items.map((item) => toArchiveCardLocation(item, getRank(item.card))),
      remainingCount: group.remainingCount,
      expectedHeld: { ...group.expectedHeld },
      expectedCollected: { ...group.expectedCollected },
      atLeastOneCollection: { ...group.atLeastOneCollection },
      summary: group.summary,
    })),
    contradictions: insight.contradictions.map((item) => ({ ...item, seats: [...item.seats] })),
    principalConcern: insight.principalConcern,
    modes: [...threat.modes],
    suits: buildSuitViews(ctx, threshold),
    facts: {
      ...insight.facts,
      suits: insight.facts.suits.map((suit) => ({
        ...suit,
        remaining: [...suit.remaining],
        ownCards: [...suit.ownCards],
        higherUnseen: [...suit.higherUnseen],
      })),
      facts: insight.facts.facts.map((fact) => ({
        ...fact,
        cards: [...fact.cards],
        seats: [...fact.seats],
      })),
      highlights: insight.facts.highlights.map((fact) => ({
        ...fact,
        cards: [...fact.cards],
        seats: [...fact.seats],
      })),
    },
    intents: {
      ...insight.intents,
      seats: {
        S: insight.intents.seats.S.map((intent) => ({
          ...intent,
          evidence: [...intent.evidence],
        })),
        E: insight.intents.seats.E.map((intent) => ({
          ...intent,
          evidence: [...intent.evidence],
        })),
        N: insight.intents.seats.N.map((intent) => ({
          ...intent,
          evidence: [...intent.evidence],
        })),
        W: insight.intents.seats.W.map((intent) => ({
          ...intent,
          evidence: [...intent.evidence],
        })),
      },
      primary: {
        S: { ...insight.intents.primary.S, evidence: [...insight.intents.primary.S.evidence] },
        E: { ...insight.intents.primary.E, evidence: [...insight.intents.primary.E.evidence] },
        N: { ...insight.intents.primary.N, evidence: [...insight.intents.primary.N.evidence] },
        W: { ...insight.intents.primary.W, evidence: [...insight.intents.primary.W.evidence] },
      },
    },
    endgame: {
      lateGame: endgame.lateGame,
      intent: endgame.intent,
      positiveOnly: endgame.positiveOnly,
      negativeOnly: endgame.negativeOnly,
    },
    headline: insight.headline,
    inference: insight.inference,
  };
}

function buildRecommendation(
  ctx: SeatAnalysisContext,
  deal: ArchiveDeal,
  options: DeriveMatchArchiveOptions,
): ArchiveRecommendation {
  const analysis = analyzePlayDecision(ctx.obs, {
    knowledge: ctx.knowledge,
    threat: ctx.threat,
    insight: ctx.insight,
    temperature: options.probabilityTemperature,
  });
  return {
    policyVersion:
      options.policyVersion ??
      deal.ruleVersions.playPolicyVersion ??
      PLAY_POLICY_VERSION,
    topCard: analysis.topCard,
    topLabel: analysis.topLabel,
    candidates: analysis.candidates.map((candidate) => ({
      rank: candidate.rank,
      card: candidate.card,
      label: candidate.label,
      score: candidate.score,
      gap: candidate.gap,
      selectionProbability: candidate.selectionProbability,
      chosen: candidate.chosen,
      reasons: [...candidate.reasons],
      breakdown: candidate.breakdown,
    })),
    temperature: analysis.temperature,
    probabilityMethod: analysis.probabilityMethod,
    principalConcern: analysis.principalConcern,
    inference: analysis.inference,
    modes: [...analysis.modes],
  };
}

function buildLoggedCandidateMap(
  events: MatchArchive['events'],
): Map<string, Array<{ card: number; score: number; gap: number }>> {
  const map = new Map<string, Array<{ card: number; score: number; gap: number }>>();
  for (const event of events ?? []) {
    if (event.type !== 'CARD_PLAYED' && event.type !== 'TIMEOUT_AUTO_PLAY') continue;
    if (!event.candidates || event.candidates.length === 0) continue;
    if (event.card === undefined || !event.position) continue;
    const key = `${event.roundNumber}|${event.dealIndex ?? ''}|${event.position}|${event.card}`;
    map.set(
      key,
      event.candidates.map((item) => ({ card: item.card, score: item.score, gap: item.gap })),
    );
  }
  return map;
}

function deriveDeal(
  deal: ArchiveDeal,
  match: ArchiveMatchInfo,
  previousRounds: RoundRecord[],
  previousPigCollector: Position | null,
  options: DeriveMatchArchiveOptions,
  loggedCandidates: Map<string, Array<{ card: number; score: number; gap: number }>>,
): DerivedArchiveDeal {
  const capture = options.capture ?? 'analysis';
  const includeRecommendations =
    capture !== 'core' && (options.includeRecommendations ?? true);
  const threshold = options.lastCardsThreshold ?? DEFAULT_LAST_CARDS_THRESHOLD;
  const hands = cloneHands(deal.originalHands);
  const state: DealState = {
    index: deal.index,
    seed: deal.seed,
    hands,
    originalHands: cloneHands(deal.originalHands),
    leader: deal.leader,
    openingDeal: deal.openingDeal,
    litCards: [...deal.light.litCards],
    litBy: { ...deal.light.litBy },
    autoLitCards: [...deal.light.autoLitCards],
    submissions: cloneHands(deal.light.submissions),
    submitted: { S: true, E: true, N: true, W: true },
    allKeyCardsLit: deal.light.allKeyCardsLit,
    firstLedSuitStatus: emptySuitStatus(),
    tricks: [],
    currentTrick: emptyTrick(deal.leader),
    nextPlayer: deal.leader,
    collected: emptyHands(),
    pigCollector: null,
    phase: 'playing',
    score: null,
    lastAction: null,
  };

  const round: Pick<
    RoundState,
    'number' | 'isExtra' | 'smallScores' | 'dealsPlayed' | 'lastPigCollector'
  > = {
    number: deal.roundNumber,
    isExtra: deal.startScores.isExtra,
    smallScores: {
      A: deal.startScores.round.A.raw,
      B: deal.startScores.round.B.raw,
    },
    dealsPlayed: deal.startScores.dealsPlayed,
    lastPigCollector: previousPigCollector,
  };
  const matchContext = {
    format: match.format,
    totalPigHeads: { ...deal.startScores.totalPigHeads },
    rounds: previousRounds,
  };
  const configContext = { dealLimit: match.config.dealLimit };
  const decisions: DerivedArchiveDecision[] = [];
  let order = 0;

  for (const rawTrick of deal.tricks) {
    state.currentTrick = emptyTrick(rawTrick.leader);
    const trickNumber = rawTrick.number;
    for (let playIndex = 0; playIndex < rawTrick.plays.length; playIndex += 1) {
      const play = rawTrick.plays[playIndex];
      const hand = state.hands[play.position];
      const leadSuit =
        state.currentTrick.plays.length > 0 ? getSuit(state.currentTrick.plays[0].card) : null;
      const legal = getLegalCards({
        hand,
        leadSuit,
        isFirstLedSuit: state.currentTrick.isFirstLed,
        litCards: state.litCards,
        suitStatus: state.firstLedSuitStatus,
      });
      const legalCards = legal.includes(play.card) ? legal : [...legal, play.card];
      const observation = buildPlayObservation({
        deal: state,
        self: play.position,
        round,
        match: matchContext,
        config: configContext,
        legalCards,
      });
      const ctx = buildSeatAnalysisContext(observation);
      const dealEstimated = currentDealScores(deal, state.collected);
      const before = buildScoreCriticalInfo({
        roundNumber: deal.roundNumber,
        dealIndex: deal.index,
        dealsPlayed: deal.startScores.dealsPlayed,
        dealLimit: match.config.dealLimit,
        isExtra: deal.startScores.isExtra,
        roundScores: round.smallScores,
        currentDealScores: dealEstimated,
        totalPigHeads: deal.startScores.totalPigHeads,
        lastDealOfRound: deal.startScores.lastDealOfRound,
        note: `第 ${deal.index} 副第 ${trickNumber} 墩第 ${playIndex + 1} 张出牌前`,
      });

      // 应用实际出牌。
      const cardIndex = state.hands[play.position].indexOf(play.card);
      if (cardIndex >= 0) state.hands[play.position].splice(cardIndex, 1);
      state.currentTrick.plays.push({ ...play });
      state.currentTrick.points = trickBasePoints(state.currentTrick.plays);
      state.lastAction = { ...play };
      if (playIndex === 0) {
        state.currentTrick.firstLedSuit = getSuit(play.card);
        state.currentTrick.isFirstLed = rawTrick.isFirstLed;
        state.firstLedSuitStatus[getSuit(play.card)] = 'LED';
      }

      const completed = state.currentTrick.plays.length === 4;
      const provisional = bestPlayOf(state.currentTrick.plays);
      const collector = completed
        ? rawTrick.winner ?? determineTrickWinner(state.currentTrick.plays)
        : provisional?.position ?? null;
      if (completed) {
        state.currentTrick.winner = collector;
        state.currentTrick.points = trickBasePoints(state.currentTrick.plays);
        if (collector) {
          state.collected[collector].push(
            ...state.currentTrick.plays.map((item) => item.card),
          );
        }
        state.tricks.push({
          ...state.currentTrick,
          plays: state.currentTrick.plays.map((item) => ({ ...item })),
        });
      }
      const afterEstimated = currentDealScores(deal, state.collected);
      const after = buildScoreCriticalInfo({
        roundNumber: deal.roundNumber,
        dealIndex: deal.index,
        dealsPlayed: deal.startScores.dealsPlayed,
        dealLimit: match.config.dealLimit,
        isExtra: deal.startScores.isExtra,
        roundScores: round.smallScores,
        currentDealScores: afterEstimated,
        totalPigHeads: deal.startScores.totalPigHeads,
        lastDealOfRound: deal.startScores.lastDealOfRound,
        note: completed
          ? `第 ${deal.index} 副第 ${trickNumber} 墩结算：${collector ?? '无'} 收牌`
          : `第 ${deal.index} 副第 ${trickNumber} 墩第 ${playIndex + 1} 张出牌后`,
      });
      const collectorTeam = collector ? teamOf(collector) : null;
      const dealBasePoints = collector
        ? state.collected[collector]
            .filter((item) => isScoringCard(item))
            .reduce((sum, item) => sum + cardBasePoints(item), 0)
        : 0;
      const collectorInfo: ArchiveAfterPlay['collectorInfo'] = {
        seat: collector,
        team: collectorTeam,
        trickPoints: state.currentTrick.points,
        dealBasePoints,
        projectedRoundScore:
          collectorTeam === null ? null : after.projectedRound[collectorTeam],
      };

      order += 1;
      const decisionId = `${deal.id}-T${trickNumber}-P${playIndex + 1}`;
      const loggedKey = `${deal.roundNumber}|${deal.index}|${play.position}|${play.card}`;
      const loggedCandidateScores = loggedCandidates.get(loggedKey);

      let analysis: ArchiveDecisionAnalysisBundle | undefined;
      if (capture !== 'core') {
        const view = buildDecisionAnalysisView(ctx, threshold);
        let recommendation: ArchiveRecommendation | undefined;
        if (includeRecommendations && observation.legalCards.length > 0) {
          recommendation = buildRecommendation(ctx, deal, options);
        }
        let seatViews: Partial<Record<Position, ArchiveDecisionAnalysis>> | undefined;
        if (capture === 'full') {
          seatViews = {};
          for (const seat of ALL_POSITIONS) {
            if (seat === play.position) {
              seatViews[seat] = view;
              continue;
            }
            // 实际出牌可能刚刚成为本墩领出牌，因此按出牌后的墩面重新取引牌花色。
            const currentLeadSuit =
              state.currentTrick.plays.length > 0
                ? getSuit(state.currentTrick.plays[0].card)
                : null;
            const seatLegal = getLegalCards({
              hand: state.hands[seat],
              leadSuit: currentLeadSuit,
              isFirstLedSuit: state.currentTrick.isFirstLed,
              litCards: state.litCards,
              suitStatus: state.firstLedSuitStatus,
            });
            const seatObservation = buildPlayObservation({
              deal: state,
              self: seat,
              round,
              match: matchContext,
              config: configContext,
              legalCards: seatLegal,
            });
            seatViews[seat] = buildDecisionAnalysisView(
              buildSeatAnalysisContext(seatObservation),
              threshold,
            );
          }
        }
        analysis = { view, recommendation, seatViews };
      }

      decisions.push({
        id: decisionId,
        dealId: deal.id,
        order,
        roundNumber: deal.roundNumber,
        dealIndex: deal.index,
        trickNumber,
        playIndex: playIndex + 1,
        seat: play.position,
        team: teamOf(play.position),
        partner: play.position === 'S' ? 'N' : play.position === 'N' ? 'S' : play.position === 'E' ? 'W' : 'E',
        card: play.card,
        cardLabel: cardLabel(play.card),
        legalCards,
        source: sourceOf(play),
        loggedCandidates: loggedCandidateScores,
        before,
        after: {
          trickNumber,
          playIndex: playIndex + 1,
          trickCompleted: completed,
          provisionalWinner: provisional?.position ?? null,
          collector,
          collectorInfo,
          scores: after,
          summary: completed
            ? `${play.position} 出 ${cardLabel(play.card)}；${collector ?? '无'} 收下本墩${
                state.currentTrick.points !== 0 ? `（基础分 ${state.currentTrick.points}）` : ''
              }`
            : `${play.position} 出 ${cardLabel(play.card)}；本墩临时领先 ${provisional?.position ?? '无'}${
                provisional ? `，若现在收牌为 ${provisional.position}` : ''
              }`,
        },
        analysis,
        note: '',
      });
    }
  }

  return { dealId: deal.id, decisions };
}

/* ------------------------------------------------------------------ *
 * 汇总
 * ------------------------------------------------------------------ */

function emptySourceCounts(): Record<DecisionSource, number> {
  return {
    ai: 0,
    human: 0,
    hosted: 0,
    timeout: 0,
    'auto-unique': 0,
    'fast-finish': 0,
  };
}

function summarizeDecisions(
  raw: RawMatchArchive,
  deals: DerivedArchiveDeal[],
  featureVersion: string,
): MatchArchiveSummary {
  const decisionCount = deals.reduce((sum, deal) => sum + deal.decisions.length, 0);
  const sources = emptySourceCounts();
  const seatStats = {} as Record<Position, ArchiveSeatSummary>;
  for (const seat of ALL_POSITIONS) {
    seatStats[seat] = {
      seat,
      team: teamOf(seat),
      decisions: 0,
      humanDecisions: 0,
      aiDecisions: 0,
      autoDecisions: 0,
      followedRecommendation: null,
      averageChosenRank: null,
      averageLegalCards: null,
      tricksWon: 0,
    };
  }
  const highlights: ArchiveDecisionHighlight[] = [];

  for (const deal of deals) {
    for (const decision of deal.decisions) {
      sources[decision.source] += 1;
      const stats = seatStats[decision.seat];
      stats.decisions += 1;
      if (decision.source === 'human') stats.humanDecisions += 1;
      else if (decision.source === 'ai' || decision.source === 'hosted') stats.aiDecisions += 1;
      else stats.autoDecisions += 1;

      const candidates = decision.analysis?.recommendation?.candidates;
      if (candidates && candidates.length > 0) {
        const chosen = candidates.find((item) => item.card === decision.card);
        const chosenRank = chosen?.rank ?? null;
        if (chosenRank !== null) {
          if (chosenRank > 1) {
            const top = candidates[0];
            highlights.push({
              decisionId: decision.id,
              dealId: decision.dealId,
              roundNumber: decision.roundNumber,
              dealIndex: decision.dealIndex,
              trickNumber: decision.trickNumber,
              seat: decision.seat,
              chosenCard: decision.card,
              chosenLabel: decision.cardLabel,
              recommendedCard: top.card,
              recommendedLabel: top.label,
              chosenRank,
              scoreGap: chosen?.gap ?? 0,
              summary: `${decision.seat} 选择 ${decision.cardLabel}（第 ${chosenRank} 推荐），首选 ${top.label}，评分差 ${Math.round(chosen?.gap ?? 0)}`,
            });
          }
        }
      }
    }
  }

  for (const seat of ALL_POSITIONS) {
    const stats = seatStats[seat];
    stats.averageLegalCards = stats.decisions > 0 ? round4(legalSumForSeat(deals, seat) / stats.decisions) : null;
    stats.followedRecommendation = null;
    stats.averageChosenRank = null;
    stats.tricksWon = raw.deals.reduce(
      (sum, deal) => sum + deal.tricks.filter((trick) => trick.winner === seat).length,
      0,
    );
  }

  // 按座位统计推荐跟随率与平均排名，避免把不同座位的分母混在一起。
  for (const seat of ALL_POSITIONS) {
    let seatFollow = 0;
    let seatRecommendations = 0;
    let seatRankSum = 0;
    let seatRankCount = 0;
    for (const deal of deals) {
      for (const decision of deal.decisions) {
        if (decision.seat !== seat) continue;
        const candidates = decision.analysis?.recommendation?.candidates;
        if (!candidates || candidates.length === 0) continue;
        const chosen = candidates.find((item) => item.card === decision.card);
        if (!chosen) continue;
        seatRecommendations += 1;
        seatRankSum += chosen.rank;
        seatRankCount += 1;
        if (chosen.rank === 1) seatFollow += 1;
      }
    }
    seatStats[seat].followedRecommendation =
      seatRecommendations > 0 ? round4(seatFollow / seatRecommendations) : null;
    seatStats[seat].averageChosenRank =
      seatRankCount > 0 ? round4(seatRankSum / seatRankCount) : null;
  }

  const lights = {} as MatchArchiveSummary['lights'];
  for (const seat of ALL_POSITIONS) {
    let submittedDeals = 0;
    let revealedCards = 0;
    let autoCards = 0;
    const cards: number[] = [];
    for (const deal of raw.deals) {
      const seatLight = deal.light.seats[seat];
      if (seatLight.submitted) submittedDeals += 1;
      revealedCards += seatLight.revealedCards.length;
      autoCards += seatLight.autoCards.length;
      cards.push(...seatLight.revealedCards);
    }
    lights[seat] = { submittedDeals, revealedCards, autoCards, cards };
  }

  highlights.sort((a, b) => b.scoreGap - a.scoreGap || b.chosenRank - a.chosenRank);

  return {
    dealCount: raw.deals.length,
    roundCount: raw.rounds.length,
    trickCount: raw.deals.reduce((sum, deal) => sum + deal.tricks.length, 0),
    decisionCount,
    deals: raw.deals.map((deal) => ({
      dealId: deal.id,
      roundNumber: deal.roundNumber,
      dealIndex: deal.index,
      teamScores: { ...deal.summary.teamScores },
      roundScoresAfter: deal.summary.roundScoresAfter,
      slam: deal.summary.slam.triggered,
    })),
    rounds: raw.rounds.map((round) => ({
      roundNumber: round.number,
      smallScores: { ...round.smallScores },
      smallScoresRelative: round.smallScoresRelative,
      totalPigHeadsAfter: { ...round.totalPigHeadsAfter },
      winner: round.winner,
      result: round.result,
      endReason: round.endReason,
    })),
    sources,
    seats: seatStats,
    lights,
    highlights: highlights.slice(0, 30),
    training: {
      featureVersion,
      decisionSamples: decisionCount,
      hiddenInfoExcluded: true,
      note: '每个样本只包含该座位当时可见的公开信息与自己的手牌；其他三家的隐藏手牌不在 features 中。',
    },
  };
}

function legalSumForSeat(deals: DerivedArchiveDeal[], seat: Position): number {
  let sum = 0;
  for (const deal of deals) {
    for (const decision of deal.decisions) {
      if (decision.seat === seat) sum += decision.legalCards.length;
    }
  }
  return sum;
}

function toRoundRecords(raw: RawMatchArchive): RoundRecord[] {
  return raw.rounds.map((round) => ({
    roundNumber: round.number,
    isExtra: round.isExtra,
    dealsPlayed: round.dealIds.length,
    smallScores: { ...round.smallScores },
    newPigHeads: { ...round.newPigHeads },
    winner: round.winner,
    loser: round.loser,
    result: round.result,
    endReason: round.endReason,
    slam: round.slam,
    totalPigHeadsAfter: { ...round.totalPigHeadsAfter },
    note: round.note,
  }));
}

function buildPreviousPigCollectorMap(
  raw: RawMatchArchive,
  context: RawMatchArchive,
): Map<string, Position | null> {
  const byRound = new Map<number, ArchiveDeal[]>();
  for (const deal of sortDeals(context.deals)) {
    const list = byRound.get(deal.roundNumber) ?? [];
    list.push(deal);
    byRound.set(deal.roundNumber, list);
  }
  const map = new Map<string, Position | null>();
  for (const deal of raw.deals) {
    const list = byRound.get(deal.roundNumber) ?? [];
    const index = list.findIndex((item) => item.id === deal.id);
    map.set(deal.id, index > 0 ? list[index - 1].pigCollector : null);
  }
  return map;
}

function deriveMatchArchive(
  raw: RawMatchArchive,
  options: DeriveMatchArchiveOptions = {},
  /** 完整的原始归档，用于给子集切片提供同一局之前副的上下文。 */
  contextRaw: RawMatchArchive = raw,
): DerivedMatchArchive {
  const capture = options.capture ?? 'analysis';
  const previousPigCollectorByDeal = buildPreviousPigCollectorMap(raw, contextRaw);
  const roundRecords = toRoundRecords(contextRaw);
  const loggedCandidates = buildLoggedCandidateMap(options.events);
  const derivedDeals: DerivedArchiveDeal[] = [];
  for (const deal of sortDeals(raw.deals)) {
    const previousPigCollector = previousPigCollectorByDeal.get(deal.id) ?? null;
    const derived = deriveDeal(
      deal,
      raw.match,
      roundRecords.filter((round) => round.roundNumber < deal.roundNumber),
      previousPigCollector,
      { ...options, capture },
      loggedCandidates,
    );
    derivedDeals.push(derived);
  }

  const featureVersion = MATCH_ARCHIVE_FEATURE_VERSION;
  const summary = summarizeDecisions(raw, derivedDeals, featureVersion);
  const policyVersion =
    options.policyVersion ??
    raw.deals[raw.deals.length - 1]?.ruleVersions.playPolicyVersion ??
    PLAY_POLICY_VERSION;
  const lightRuleVersion =
    options.lightRuleVersion ??
    raw.deals[raw.deals.length - 1]?.ruleVersions.lightRuleVersion ??
    '';
  const temperature = options.probabilityTemperature ?? 25;
  const model: ArchiveDerivedModel = {
    analyzer: options.analyzer ?? 'builtin-public-probability',
    featureVersion,
    policyVersion,
    lightRuleVersion,
    capture,
    probabilityMethod: `softmax(score/${temperature})`,
    temperature,
    params: options.modelParams,
  };
  return {
    model,
    generatedAt: new Date().toISOString(),
    summary,
    deals: derivedDeals,
  };
}

/* ------------------------------------------------------------------ *
 * 导入 / 导出 / 训练样本
 * ------------------------------------------------------------------ */

function assertArchiveShape(value: unknown): asserts value is MatchArchive {
  if (!value || typeof value !== 'object') {
    throw new Error('归档不是有效对象');
  }
  const candidate = value as Partial<MatchArchive>;
  if (candidate.schema !== MATCH_ARCHIVE_SCHEMA) {
    throw new Error(`归档 schema 不匹配：期望 ${MATCH_ARCHIVE_SCHEMA}`);
  }
  if (candidate.version !== MATCH_ARCHIVE_VERSION) {
    throw new Error(`不支持的归档版本：${String(candidate.version)}`);
  }
  if (!candidate.raw || typeof candidate.raw !== 'object') {
    throw new Error('归档缺少 raw 原始数据');
  }
  if (!Array.isArray(candidate.raw.deals)) {
    throw new Error('归档 raw.deals 不是数组');
  }
  if (!candidate.raw.match || typeof candidate.raw.match !== 'object') {
    throw new Error('归档缺少 raw.match');
  }
}

/** 解析新格式归档；若传入旧审计导出，则自动升级为 raw 归档。 */
export function parseMatchArchive(source: string | unknown): MatchArchive {
  const value = typeof source === 'string' ? JSON.parse(source) : source;
  if (value && typeof value === 'object' && (value as Partial<MatchArchive>).schema === MATCH_ARCHIVE_SCHEMA) {
    assertArchiveShape(value);
    return value;
  }
  // 兼容 RecordDialog 旧版“审计 JSON”：{ match, deals, events }。
  if (value && typeof value === 'object' && Array.isArray((value as { deals?: unknown[] }).deals)) {
    return upgradeLegacyAuditExport(value as Parameters<typeof upgradeLegacyAuditExport>[0]);
  }
  throw new Error('无法识别的归档格式：缺少 schema 或 deals');
}

/** 把旧审计导出的 DealRecord[] 包装成 raw 归档，便于首次迁移。 */
export function upgradeLegacyAuditExport(source: {
  exportedAt?: string;
  match?: {
    seed?: number;
    format?: MatchFormat;
    rounds?: RoundRecord[];
    totalPigHeads?: Record<Team, number>;
    winner?: TeamOrNone;
    reason?: string;
    finished?: boolean;
  };
  events?: MatchArchive['events'];
  deals?: DealRecord[];
}): MatchArchive {
  const deals = (source.deals ?? []).filter((deal): deal is DealRecord => Boolean(deal && deal.originalHands && deal.tricks));
  if (deals.length === 0) throw new Error('旧审计归档中没有可用的 DealRecord');
  const raw = buildRawMatchArchive({
    deals,
    format: source.match?.format ?? 5,
    seed: source.match?.seed ?? deals[0].seed,
    config: DEFAULT_CONFIG,
    rounds: source.match?.rounds ?? [],
    match: {
      totalPigHeads: source.match?.totalPigHeads ?? { A: 0, B: 0 },
      winner: source.match?.winner ?? null,
      reason: source.match?.reason ?? '',
      finished: source.match?.finished ?? false,
    },
  });
  return {
    schema: MATCH_ARCHIVE_SCHEMA,
    version: MATCH_ARCHIVE_VERSION,
    exportedAt: source.exportedAt ?? new Date().toISOString(),
    source: { app: 'gongzhu', derivedModel: null },
    raw,
    events: source.events,
  };
}

export function exportMatchArchiveJson(
  archive: MatchArchive,
  options: SerializeMatchArchiveOptions = {},
): string {
  const includeDerived = options.includeDerived ?? true;
  const pretty = options.pretty ?? true;
  const payload = includeDerived
    ? archive
    : {
        ...archive,
        derived: undefined,
        source: { ...archive.source, derivedModel: null },
      };
  return JSON.stringify(payload, null, pretty ? 2 : undefined);
}

/** 从 raw 重新生成 derived；不改动 raw，因此可以替换任意概率/推荐模型。 */
export function regenerateDerived(
  archive: MatchArchive,
  options: DeriveMatchArchiveOptions = {},
): MatchArchive {
  const derived = deriveMatchArchive(archive.raw, {
    ...options,
    events: options.events ?? archive.events,
  });
  return {
    ...archive,
    exportedAt: new Date().toISOString(),
    source: { ...archive.source, derivedModel: derived.model.analyzer },
    derived,
  };
}

/**
 * 把已有归档裁剪成子集：当前这副、当前整局、指定局/副或指定整局。
 *
 * - 原始数据只保留被选中的副，并重算 integrity；
 * - `includeDerived` 为 false 时丢弃推导数据；
 * - 源归档没有 derived 但要求包含时，只对选中的副现场推导；
 * - `scope` 为 all 时保持整盘归档不变。
 */
export function sliceMatchArchive(
  archive: MatchArchive,
  options: SliceMatchArchiveOptions = {},
): MatchArchive {
  const scope = options.scope ?? 'all';
  const deals = resolveScopeDeals(archive.raw, options);
  if (deals.length === 0) {
    throw new Error(
      scope === 'specific-deal' || scope === 'specific-round'
        ? `归档中没有第 ${options.roundNumber ?? '?'} 局${scope === 'specific-deal' ? `第 ${options.dealIndex ?? '?'} 副` : ''}`
        : '归档中没有可导出的副',
    );
  }
  const raw = scope === 'all' ? archive.raw : sliceRawArchive(archive.raw, deals, scope);
  const includeDerived = options.includeDerived ?? Boolean(archive.derived);
  let derived: DerivedMatchArchive | undefined;
  if (includeDerived) {
    if (archive.derived) {
      const selectedIds = new Set(deals.map((deal) => deal.id));
      const derivedDeals = archive.derived.deals.filter((deal) =>
        selectedIds.has(deal.dealId),
      );
      derived = {
        ...archive.derived,
        summary: summarizeDecisions(
          raw,
          derivedDeals,
          archive.derived.model.featureVersion,
        ),
        deals: derivedDeals,
      };
    } else {
      derived = deriveMatchArchive(
        raw,
        { ...options.deriveOptions, events: options.deriveOptions?.events ?? archive.events },
        archive.raw,
      );
    }
  }
  return {
    ...archive,
    exportedAt: new Date().toISOString(),
    source: {
      ...archive.source,
      derivedModel: derived?.model.analyzer ?? null,
    },
    raw,
    derived,
    events: filterArchiveEvents(archive.events, deals, scope),
    selection: scope === 'all' ? archive.selection : selectionInfo(scope, deals),
  };
}

export function buildMatchArchive(input: BuildMatchArchiveInput): MatchArchive {
  const fullRaw = buildRawMatchArchive(input);
  const scope = input.scope ?? 'all';
  const selectedDeals = resolveScopeDeals(fullRaw, input);
  const raw =
    scope === 'all' ? fullRaw : sliceRawArchive(fullRaw, selectedDeals, scope);
  const includeDerived = input.includeDerived ?? true;
  const derived = includeDerived
    ? deriveMatchArchive(raw, { ...input, events: input.events }, fullRaw)
    : undefined;
  return {
    schema: MATCH_ARCHIVE_SCHEMA,
    version: MATCH_ARCHIVE_VERSION,
    exportedAt: new Date().toISOString(),
    source: {
      app: 'gongzhu',
      derivedModel: derived?.model.analyzer ?? null,
    },
    raw,
    derived,
    events: input.includeEvents
      ? filterArchiveEvents(input.events, selectedDeals, scope)
      : undefined,
    selection: selectionInfo(scope, selectedDeals),
  };
}

/** 展开为训练/评估用的一行一个决策样本。 */
export function buildDecisionDataset(archive: MatchArchive): ArchiveDecisionSample[] {
  const rows: ArchiveDecisionSample[] = [];
  for (const deal of archive.derived?.deals ?? []) {
    for (const decision of deal.decisions) {
      const candidates = decision.analysis?.recommendation?.candidates ?? [];
      const chosen = candidates.find((item) => item.card === decision.card);
      rows.push({
        sampleId: decision.id,
        matchSeed: archive.raw.match.seed,
        dealId: decision.dealId,
        decisionId: decision.id,
        roundNumber: decision.roundNumber,
        dealIndex: decision.dealIndex,
        trickNumber: decision.trickNumber,
        playIndex: decision.playIndex,
        seat: decision.seat,
        team: decision.team,
        source: decision.source,
        chosenCard: decision.card,
        legalCards: [...decision.legalCards],
        recommendedCard: decision.analysis?.recommendation?.topCard ?? null,
        chosenRank: chosen?.rank ?? null,
        followedRecommendation: chosen ? chosen.rank === 1 : null,
        features: decision.analysis?.view ?? null,
        candidates: candidates.map((item) => ({ ...item, reasons: [...item.reasons] })),
        scoresBefore: decision.before,
        collectorAfter: decision.after.collector,
        trickCompleted: decision.after.trickCompleted,
      });
    }
  }
  return rows;
}

/** 便捷入口：重新生成后直接导出，用于“换模型跑同一批原始牌谱”。 */
export function reanalyzeAndExport(
  archive: MatchArchive,
  options: DeriveMatchArchiveOptions & SerializeMatchArchiveOptions = {},
): string {
  const regenerated = regenerateDerived(archive, options);
  return exportMatchArchiveJson(regenerated, options);
}
