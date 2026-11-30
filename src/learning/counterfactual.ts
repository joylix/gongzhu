/**
 * 反事实复盘：从已结算牌例中提取“当时如果换一张牌，最后会怎样”。
 *
 * 使用边界：
 * - 只在离线/复盘环境运行，允许使用 `DealRecord.originalHands` 的四家完整手牌；
 * - 结果只用于生成“教训样本”与人工复盘，不直接进入运行时 AI；
 * - 运行时若要参考，必须先把特征压缩成公开信息（主要矛盾、领出花色、手牌结构等），
 *   再经过相似度匹配和小幅修正，不能把具体隐藏牌写进运行时决策。
 *
 * 标签含义：在某个公开决策点，固定“现在这张牌”，之后四家都按当前默认策略打完，
 * 得到本队最终本副小分。`regret = 最优候选 - 实际选择`，越大说明当时越值得换牌。
 */

import { PIG, SHEEP, TRANSFORMER, cardLabel, getRank, getSuit } from '../models/card';
import {
  ORDER,
  type CardPlay,
  type DealRecord,
  type DealState,
  type Position,
  type SuitStatus,
  type Team,
  type Trick,
} from '../models/game';
import { buildPlayObservation, type PlayObservation } from '../core/aiObservation';
import { buildPublicKnowledge } from '../core/aiKnowledge';
import { estimateThreats, principalConcern } from '../core/aiThreat';
import { rankCandidates } from '../core/aiPolicy';
import type { PlayParams } from '../core/playParams';
import { getLegalCards, trickBasePoints } from '../core/rules';
import { rolloutFromObservation } from '../sim/rollout';

export interface CounterfactualChoice {
  card: number;
  teamScore: number;
  /** 相对实际选择的分差；正数表示更好。 */
  gain: number;
}

export interface CounterfactualSample {
  dealSeed: number;
  trickIndex: number;
  playIndex: number;
  seat: Position;
  team: Team;
  leadSuit: number | null;
  handSize: number;
  actualCard: number;
  bestCard: number;
  actualTeamScore: number;
  bestTeamScore: number;
  /** 最优候选比实际选择高出的本队小分，≥ 0。 */
  regret: number;
  choices: CounterfactualChoice[];
  /** 公开特征键，用于跨牌例聚合相似局面。 */
  featureKey: string;
}

export interface CounterfactualOptions {
  params?: PlayParams;
  /** 从第几墩开始分析，默认 0；复盘尾部时设为较大值可显著提速。 */
  fromTrick?: number;
  /** 最多分析多少个决策，默认不限制。 */
  maxSamples?: number;
  /** 只保留 regret ≥ 该值的样本，默认 0。 */
  minRegret?: number;
  /** 每个决策评估的候选数（实际牌始终包含），默认 6。 */
  candidateLimit?: number;
  smallScores?: Record<Team, number>;
  totalPigHeads?: Record<Team, number>;
  dealLimit?: number;
}

function cloneHands(hands: Record<Position, number[]>): Record<Position, number[]> {
  return { S: [...hands.S], E: [...hands.E], N: [...hands.N], W: [...hands.W] };
}

function emptyStatus(): Record<0 | 1 | 2 | 3, SuitStatus> {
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

function nextSeat(pos: Position): Position {
  return ORDER[(ORDER.indexOf(pos) + 1) % 4];
}

function copyTrick(trick: Trick): Trick {
  return {
    leader: trick.leader,
    plays: trick.plays.map((play) => ({ ...play })),
    winner: trick.winner,
    points: trick.points,
    firstLedSuit: trick.firstLedSuit,
    isFirstLed: trick.isFirstLed,
  };
}

export interface ReconstructedDecision {
  obs: PlayObservation;
  /** 四家在该决策点的剩余手牌（离线复盘允许使用）。 */
  hands: Record<Position, number[]>;
  /** 记录中该手实际打出的牌。 */
  actualCard: number;
}

/**
 * 从完整牌例重建某个决策点的公开观察。
 *
 * 当 `trickIndex/playIndex` 指向记录中真实存在的一手牌时，返回的观察与当时各家
 * 能看到的公开信息一致，只是额外带有离线才可见的四家剩余手牌。
 */
export function reconstructRecordDecision(
  record: DealRecord,
  trickIndex: number,
  playIndex: number,
  options: Pick<CounterfactualOptions, 'smallScores' | 'totalPigHeads' | 'dealLimit'> = {},
): ReconstructedDecision | null {
  const source = record.tricks[trickIndex];
  if (!source) return null;
  const recordedPlay = source.plays[playIndex];
  if (!recordedPlay) return null;

  const hands = cloneHands(record.originalHands);
  const collected: Record<Position, number[]> = { S: [], E: [], N: [], W: [] };
  const status = emptyStatus();

  for (let index = 0; index < trickIndex; index += 1) {
    const trick = record.tricks[index];
    for (const play of trick.plays) {
      const hand = hands[play.position];
      const at = hand.indexOf(play.card);
      if (at < 0) return null;
      hand.splice(at, 1);
    }
    if (trick.winner) {
      for (const play of trick.plays) collected[trick.winner].push(play.card);
    }
    if (trick.firstLedSuit !== null) status[trick.firstLedSuit] = 'LED';
  }

  const currentPlays: CardPlay[] = source.plays.slice(0, playIndex).map((play) => ({ ...play }));
  for (const play of currentPlays) {
    const hand = hands[play.position];
    const at = hand.indexOf(play.card);
    if (at < 0) return null;
    hand.splice(at, 1);
  }
  if (currentPlays.length > 0 && source.firstLedSuit !== null) {
    status[source.firstLedSuit] = 'LED';
  }

  const seat = recordedPlay.position;
  const deal: DealState = {
    index: record.index,
    seed: record.seed,
    hands,
    originalHands: cloneHands(record.originalHands),
    leader: record.leader,
    openingDeal: record.openingDeal,
    litCards: [...record.litCards],
    litBy: { ...record.litBy },
    autoLitCards: [...record.autoLitCards],
    submissions: record.submissions,
    submitted: { S: true, E: true, N: true, W: true },
    allKeyCardsLit: record.allKeyCardsLit,
    firstLedSuitStatus: status,
    tricks: record.tricks.slice(0, trickIndex).map(copyTrick),
    currentTrick: {
      ...emptyTrick(source.leader),
      plays: currentPlays,
      firstLedSuit: source.firstLedSuit,
      isFirstLed: source.isFirstLed,
      points: trickBasePoints(currentPlays),
    },
    nextPlayer: seat,
    collected,
    pigCollector: null,
    phase: 'playing',
    score: null,
    lastAction: null,
  };

  const leadSuit = currentPlays.length > 0 ? getSuit(currentPlays[0].card) : null;
  const legalCards = getLegalCards({
    hand: hands[seat],
    leadSuit,
    isFirstLedSuit: source.isFirstLed,
    litCards: deal.litCards,
    suitStatus: status,
  });
  if (!legalCards.includes(recordedPlay.card)) return null;

  const obs = buildPlayObservation({
    deal,
    self: seat,
    round: {
      number: record.roundNumber,
      isExtra: false,
      smallScores: options.smallScores ?? { A: 0, B: 0 },
      dealsPlayed: record.index - 1,
      lastPigCollector: null,
    },
    match: {
      format: 5,
      totalPigHeads: options.totalPigHeads ?? { A: 0, B: 0 },
      rounds: [],
    },
    config: { dealLimit: options.dealLimit ?? 20 },
    legalCards,
  });

  return { obs, hands, actualCard: recordedPlay.card };
}

function handSizeBucket(size: number): number {
  if (size <= 4) return 0;
  if (size <= 7) return 1;
  if (size <= 10) return 2;
  return 3;
}

/** 只含公开信息的局面指纹。 */
function featureKeyOf(obs: PlayObservation, concern: string): string {
  return [
    concern,
    obs.self,
    obs.currentTrick.leadSuit ?? 'lead',
    obs.currentTrick.plays.length,
    handSizeBucket(obs.ownHand.length),
    trickBasePoints(obs.currentTrick.plays) !== 0 ? 'pts' : 'clean',
  ].join('|');
}

/**
 * 从一副完整牌例提取反事实样本。
 *
 * 注意：早期决策的 rollout 会一直打到本副结束，开销较大；复盘整副时建议设置
 * `fromTrick` 或 `maxSamples`，或放到 Web Worker / 离线脚本中运行。
 */
export function extractCounterfactualSamples(
  record: DealRecord,
  options: CounterfactualOptions = {},
): CounterfactualSample[] {
  const fromTrick = Math.max(0, Math.floor(options.fromTrick ?? 0));
  const maxSamples = Math.max(0, Math.floor(options.maxSamples ?? Number.POSITIVE_INFINITY));
  const minRegret = options.minRegret ?? 0;
  const candidateLimit = Math.max(1, Math.floor(options.candidateLimit ?? 6));
  const samples: CounterfactualSample[] = [];

  for (let trickIndex = fromTrick; trickIndex < record.tricks.length; trickIndex += 1) {
    const trick = record.tricks[trickIndex];
    for (let playIndex = 0; playIndex < trick.plays.length; playIndex += 1) {
      if (samples.length >= maxSamples) return samples;

      const reconstructed = reconstructRecordDecision(record, trickIndex, playIndex, options);
      if (!reconstructed) continue;
      const { obs, hands, actualCard } = reconstructed;
      if (obs.legalCards.length <= 1) continue;

      const knowledge = buildPublicKnowledge(obs);
      const threat = estimateThreats(obs, knowledge, options.params?.mode);
      const ranked = rankCandidates(obs, knowledge, threat, options.params?.weights);
      const candidates: number[] = [];
      const push = (card: number): void => {
        if (obs.legalCards.includes(card) && !candidates.includes(card)) candidates.push(card);
      };
      push(actualCard);
      for (const item of ranked.slice(0, candidateLimit)) push(item.card);

      const choices: CounterfactualChoice[] = candidates.map((card) => {
        const outcome = rolloutFromObservation(obs, hands, {
          params: options.params,
          forcedCard: card,
        });
        return { card, teamScore: outcome.teamScore, gain: 0 };
      });
      choices.sort((a, b) => b.teamScore - a.teamScore || a.card - b.card);

      const actual = choices.find((item) => item.card === actualCard);
      if (!actual) continue;
      const topScore = choices[0].teamScore;
      // 实际选择与最优同分时，优先记为“无后悔”，避免无意义的换牌建议。
      const best =
        actual.teamScore === topScore
          ? actual
          : choices.find((item) => item.teamScore === topScore) ?? choices[0];
      for (const choice of choices) choice.gain = choice.teamScore - actual.teamScore;

      const regret = best.teamScore - actual.teamScore;
      if (regret < minRegret) continue;

      const concern = principalConcern(threat);
      samples.push({
        dealSeed: record.seed,
        trickIndex,
        playIndex,
        seat: obs.self,
        team: obs.team,
        leadSuit: obs.currentTrick.leadSuit,
        handSize: obs.ownHand.length,
        actualCard,
        bestCard: best.card,
        actualTeamScore: actual.teamScore,
        bestTeamScore: best.teamScore,
        regret,
        choices,
        featureKey: featureKeyOf(obs, concern),
      });
    }
  }
  return samples;
}

export interface CounterfactualSummary {
  samples: number;
  meanRegret: number;
  maxRegret: number;
  regretSamples: number;
  byConcern: Record<string, { samples: number; meanRegret: number; maxRegret: number }>;
  worst: CounterfactualSample[];
}

function meanOf(values: number[]): number {
  if (values.length === 0) return 0;
  return values.reduce((sum, value) => sum + value, 0) / values.length;
}

/** 汇总反事实样本，按主要矛盾分组并保留最严重的若干决策。 */
export function summarizeCounterfactual(
  samples: CounterfactualSample[],
  options: { worstLimit?: number } = {},
): CounterfactualSummary {
  const byConcern: CounterfactualSummary['byConcern'] = {};
  for (const sample of samples) {
    const concern = sample.featureKey.split('|')[0];
    const entry = byConcern[concern] ?? { samples: 0, meanRegret: 0, maxRegret: 0 };
    entry.samples += 1;
    entry.meanRegret += sample.regret;
    entry.maxRegret = Math.max(entry.maxRegret, sample.regret);
    byConcern[concern] = entry;
  }
  for (const entry of Object.values(byConcern)) {
    entry.meanRegret = entry.samples > 0 ? entry.meanRegret / entry.samples : 0;
  }

  return {
    samples: samples.length,
    meanRegret: meanOf(samples.map((sample) => sample.regret)),
    maxRegret: samples.reduce((max, sample) => Math.max(max, sample.regret), 0),
    regretSamples: samples.filter((sample) => sample.regret > 0).length,
    byConcern,
    worst: [...samples]
      .sort((a, b) => b.regret - a.regret)
      .slice(0, options.worstLimit ?? 5),
  };
}

/** 牌型角色：用于把不同牌例中的“同类牌”聚合起来。 */
export function cardRoleOf(card: number): string {
  if (card === PIG) return '猪';
  if (card === SHEEP) return '羊';
  if (card === TRANSFORMER) return '变压器';
  const suit = ['梅花', '方块', '红桃', '黑桃'][getSuit(card)];
  if (suit === '红桃' && getRank(card) === 12) return '♥A';
  const rank = getRank(card);
  const bucket = rank >= 10 ? '大' : rank >= 5 ? '中' : '小';
  return `${suit}${bucket}`;
}

export interface CounterfactualLesson {
  featureKey: string;
  samples: number;
  meanRegret: number;
  maxRegret: number;
  /** 在这些相似局面里，比实际选择平均更好的牌型。 */
  preferredRoles: Array<{ role: string; meanGain: number; count: number }>;
}

export interface LessonOptions {
  minSamples?: number;
  minMeanRegret?: number;
}

/**
 * 把反事实样本聚合成“经验条目”。
 *
 * 每条经验只描述公开局面类型与牌型角色，不包含具体隐藏牌；后续若要影响运行时，
 * 必须再经过相似度阈值、样本数与置信度上限的约束。
 */
export function buildCounterfactualLessons(
  samples: CounterfactualSample[],
  options: LessonOptions = {},
): CounterfactualLesson[] {
  const minSamples = Math.max(1, options.minSamples ?? 1);
  const minMeanRegret = options.minMeanRegret ?? 0;
  const groups = new Map<
    string,
    {
      samples: number;
      regrets: number[];
      roles: Map<string, { gain: number; count: number }>;
    }
  >();

  for (const sample of samples) {
    const group: {
      samples: number;
      regrets: number[];
      roles: Map<string, { gain: number; count: number }>;
    } = groups.get(sample.featureKey) ?? {
      samples: 0,
      regrets: [],
      roles: new Map(),
    };
    group.samples += 1;
    group.regrets.push(sample.regret);
    for (const choice of sample.choices) {
      const role = cardRoleOf(choice.card);
      const entry = group.roles.get(role) ?? { gain: 0, count: 0 };
      entry.gain += choice.gain;
      entry.count += 1;
      group.roles.set(role, entry);
    }
    groups.set(sample.featureKey, group);
  }

  const lessons: CounterfactualLesson[] = [];
  for (const [featureKey, group] of groups) {
    const meanRegret = meanOf(group.regrets);
    if (group.samples < minSamples || meanRegret < minMeanRegret) continue;
    const preferredRoles = [...group.roles.entries()]
      .filter(([, entry]) => entry.count > 0 && entry.gain > 0)
      .map(([role, entry]) => ({
        role,
        meanGain: entry.gain / entry.count,
        count: entry.count,
      }))
      .sort((a, b) => b.meanGain - a.meanGain || b.count - a.count)
      .slice(0, 3);
    lessons.push({
      featureKey,
      samples: group.samples,
      meanRegret,
      maxRegret: Math.max(...group.regrets),
      preferredRoles,
    });
  }

  return lessons.sort((a, b) => b.meanRegret - a.meanRegret);
}

/** 便于人工阅读的一条经验。 */
export function formatCounterfactualLesson(lesson: CounterfactualLesson): string {
  const roles = lesson.preferredRoles
    .map((item) => `${item.role}（平均 +${Math.round(item.meanGain)} 分）`)
    .join('、');
  return `${lesson.featureKey}：${lesson.samples} 个相似决策，平均后悔 ${Math.round(
    lesson.meanRegret,
  )} 分${roles ? `；可优先考虑 ${roles}` : ''}`;
}

/** 便于复盘展示：把最优候选渲染成“♦K / ♥A”形式。 */
export function describeSample(sample: CounterfactualSample): string {
  return `第 ${sample.trickIndex + 1} 墩第 ${sample.playIndex + 1} 手：实际 ${cardLabel(
    sample.actualCard,
  )}，更优 ${cardLabel(sample.bestCard)}，可多 ${Math.round(sample.regret)} 分`;
}
