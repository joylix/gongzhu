/**
 * 个人范例学习库。
 *
 * 设计边界：
 * - 只记录“操作者本人”的亮牌/出牌决策，不记录同伴或其他座位的操作；
 * - 亮牌范例以分数临界状态 + 手牌结构为核心特征；
 * - 出牌范例以分数状态 + 当前墩各家出牌顺序 + 手牌/合法牌结构为核心特征；
 * - 匹配是“相似局面”而不是“完全相同牌”，通过牌型、牌点分布和角色映射复用决策；
 * - 数据只保存在本机 localStorage，不上传、不参与其他座位的 AI 决策。
 */

import {
  HEART_A,
  KEY_CARDS,
  PIG,
  SHEEP,
  TRANSFORMER,
  cardLabel,
  getRank,
  getSuit,
  isKeyCard,
  isScoringCard,
  type SuitIndex,
} from '../models/card';
import {
  ALL_POSITIONS,
  otherTeam,
  teamOf,
  type CardPlay,
  type GameConfig,
  type MatchState,
  type Position,
  type RoundState,
  type SuitStatus,
  type Team,
} from '../models/game';
import type { PlayObservation } from '../core/aiObservation';

export const PERSONAL_LIBRARY_STORAGE_KEY = 'gongzhu.personal-exemplars.v1';
export const PERSONAL_LIBRARY_VERSION = 1;

/* ------------------------------------------------------------------ *
 * 基础类型
 * ------------------------------------------------------------------ */

export type ScoreBucket = 'danger' | 'behind' | 'even' | 'ahead' | 'finish';

export interface ScoreSituation {
  team: Team;
  opponentTeam: Team;
  teamSmallScore: number;
  opponentSmallScore: number;
  diff: number;
  absTeam: number;
  bucket: ScoreBucket;
  totalPigHeads: Record<Team, number>;
  pigHeadDiff: number;
  roundNumber: number;
  dealIndex: number;
  isExtra: boolean;
  dealsPlayed: number;
  dealLimit: number;
  format: 5 | 8;
}

export interface HandShape {
  suitLengths: Record<SuitIndex, number>;
  highCounts: Record<SuitIndex, number>;
  lowCounts: Record<SuitIndex, number>;
  keyCards: number[];
  scoringCount: number;
  exactCards: number[];
  hearts: {
    count: number;
    hasA: boolean;
    hasK: boolean;
    hasQ: boolean;
    big: number;
    low: number;
  };
  spades: {
    count: number;
    hasPig: boolean;
    pigPen: number;
  };
}

export interface ExemplarSource {
  seed: number;
  index: number;
  roundNumber: number;
  isExtra: boolean;
}

export interface ExemplarOutcome {
  teamScores: Record<Team, number>;
  finalScores?: Record<Position, number>;
  official?: boolean;
  slam?: boolean;
  roundResult?: string;
}

export interface LightExemplar {
  id: string;
  ownerId: string;
  ownerSeat: Position;
  dealKey: string;
  createdAt: string;
  source: ExemplarSource;
  score: ScoreSituation;
  hand: number[];
  shape: HandShape;
  litCards: number[];
  autoLitCards: number[];
  ruleRecommended: number[];
  ruleVersion: string | null;
  outcome?: ExemplarOutcome;
  note?: string;
}

export interface PlayExemplar {
  id: string;
  ownerId: string;
  ownerSeat: Position;
  dealKey: string;
  createdAt: string;
  decisionIndex: number;
  trickNumber: number;
  playIndex: number;
  source: ExemplarSource;
  score: ScoreSituation;
  hand: number[];
  shape: HandShape;
  legalCards: number[];
  chosenCard: number;
  aiRecommendedCard: number | null;
  currentTrick: {
    leader: Position;
    plays: CardPlay[];
    leadSuit: SuitIndex | null;
    isFirstLed: boolean;
    isLastToPlay: boolean;
  };
  collected: Record<Position, number[]>;
  litCards: number[];
  litBy: Record<number, Position>;
  firstLedSuitStatus: Record<SuitIndex, SuitStatus>;
  handSizes: Record<Position, number>;
  outcome?: ExemplarOutcome;
  note?: string;
}

export interface PlayDecisionDraft {
  decisionIndex: number;
  trickNumber: number;
  playIndex: number;
  score: ScoreSituation;
  hand: number[];
  shape: HandShape;
  legalCards: number[];
  chosenCard: number;
  aiRecommendedCard: number | null;
  currentTrick: PlayExemplar['currentTrick'];
  collected: Record<Position, number[]>;
  litCards: number[];
  litBy: Record<number, Position>;
  firstLedSuitStatus: Record<SuitIndex, SuitStatus>;
  handSizes: Record<Position, number>;
}

export interface PersonalLibrarySettings {
  /** 总开关：关闭后个人范例不参与推荐，也不影响托管 AI。 */
  enabled: boolean;
  /** 亮牌风格影响强度（0~1）。 */
  lightInfluence: number;
  /** 出牌风格影响强度（0~1）。 */
  playInfluence: number;
  /** 低于该相似度的范例不参与投票。 */
  minSimilarity: number;
  /** 每次最多参考的范例数量。 */
  topK: number;
}

export interface PersonalLibraryState {
  version: number;
  ownerId: string;
  ownerSeat: Position;
  settings: PersonalLibrarySettings;
  lights: LightExemplar[];
  plays: PlayExemplar[];
  updatedAt: string;
}

export const DEFAULT_PERSONAL_LIBRARY_SETTINGS: PersonalLibrarySettings = {
  enabled: true,
  lightInfluence: 0.6,
  playInfluence: 0.55,
  minSimilarity: 0.35,
  topK: 5,
};

/* ------------------------------------------------------------------ *
 * 构造工具
 * ------------------------------------------------------------------ */

function clamp(value: number, min = 0, max = 1): number {
  return Math.max(min, Math.min(max, value));
}

function newId(prefix: string): string {
  try {
    if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
      return `${prefix}_${crypto.randomUUID()}`;
    }
  } catch {
    // 忽略不可用的 crypto。
  }
  return `${prefix}_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 10)}`;
}

export function dealKeyOf(seed: number, roundNumber: number, dealIndex: number): string {
  return `${seed >>> 0}-${roundNumber}-${dealIndex}`;
}

export function scoreBucketOf(diff: number, ownScore: number): ScoreBucket {
  if (ownScore <= -700) return 'danger';
  if (ownScore >= 700) return 'finish';
  if (diff <= -300) return 'behind';
  if (diff >= 300) return 'ahead';
  return 'even';
}

export function scoreBucketLabel(bucket: ScoreBucket): string {
  return {
    danger: '危险区',
    behind: '落后',
    even: '均势',
    ahead: '领先',
    finish: '冲线区',
  }[bucket];
}

export interface BuildScoreSituationInput {
  team: Team;
  round: Pick<
    RoundState,
    'number' | 'isExtra' | 'smallScores' | 'dealsPlayed'
  >;
  match: Pick<MatchState, 'format' | 'totalPigHeads'>;
  deal: { index: number };
  config: Pick<GameConfig, 'dealLimit'>;
}

export function buildScoreSituation(input: BuildScoreSituationInput): ScoreSituation {
  const { team, round, match, deal, config } = input;
  const opponent = otherTeam(team);
  const teamSmallScore = round.smallScores[team] ?? 0;
  const opponentSmallScore = round.smallScores[opponent] ?? 0;
  const diff = teamSmallScore - opponentSmallScore;
  const totalPigHeads = {
    A: match.totalPigHeads.A ?? 0,
    B: match.totalPigHeads.B ?? 0,
  };
  return {
    team,
    opponentTeam: opponent,
    teamSmallScore,
    opponentSmallScore,
    diff,
    absTeam: teamSmallScore,
    bucket: scoreBucketOf(diff, teamSmallScore),
    totalPigHeads,
    pigHeadDiff: totalPigHeads[team] - totalPigHeads[opponent],
    roundNumber: round.number,
    dealIndex: deal.index,
    isExtra: round.isExtra,
    dealsPlayed: round.dealsPlayed,
    dealLimit: config.dealLimit,
    format: match.format,
  };
}

function emptySuitRecord(): Record<SuitIndex, number> {
  return { 0: 0, 1: 0, 2: 0, 3: 0 };
}

export function buildHandShape(hand: number[]): HandShape {
  const suitLengths = emptySuitRecord();
  const highCounts = emptySuitRecord();
  const lowCounts = emptySuitRecord();
  let scoringCount = 0;

  for (const card of hand) {
    const suit = getSuit(card);
    const rank = getRank(card);
    suitLengths[suit] += 1;
    if (rank >= 10) highCounts[suit] += 1;
    if (rank <= 2) lowCounts[suit] += 1;
    if (isScoringCard(card)) scoringCount += 1;
  }

  const hearts = hand.filter((card) => getSuit(card) === 2);
  const spades = hand.filter((card) => getSuit(card) === 3);

  return {
    suitLengths,
    highCounts,
    lowCounts,
    keyCards: KEY_CARDS.filter((card) => hand.includes(card)),
    scoringCount,
    exactCards: [...hand].sort((a, b) => a - b),
    hearts: {
      count: hearts.length,
      hasA: hearts.includes(HEART_A),
      hasK: hearts.some((card) => getRank(card) === 11),
      hasQ: hearts.some((card) => getRank(card) === 10),
      big: hearts.filter((card) => getRank(card) >= 9).length,
      low: hearts.filter((card) => getRank(card) <= 2).length,
    },
    spades: {
      count: spades.length,
      hasPig: spades.includes(PIG),
      pigPen: spades.filter((card) => getRank(card) >= 11).length,
    },
  };
}

export function createPlayDecisionDraft(
  observation: PlayObservation,
  chosenCard: number,
  aiRecommendedCard: number | null,
  score: ScoreSituation,
): PlayDecisionDraft {
  const decisionIndex =
    observation.trickHistory.length * 4 + observation.currentTrick.plays.length;
  return {
    decisionIndex,
    trickNumber: observation.trickHistory.length + 1,
    playIndex: observation.currentTrick.plays.length,
    score,
    hand: [...observation.ownHand],
    shape: buildHandShape(observation.ownHand),
    legalCards: [...observation.legalCards],
    chosenCard,
    aiRecommendedCard,
    currentTrick: {
      leader: observation.currentTrick.leader,
      plays: observation.currentTrick.plays.map((play) => ({ ...play })),
      leadSuit: observation.currentTrick.leadSuit,
      isFirstLed: observation.currentTrick.isFirstLed,
      isLastToPlay: observation.currentTrick.isLastToPlay,
    },
    collected: {
      S: [...observation.collected.S],
      E: [...observation.collected.E],
      N: [...observation.collected.N],
      W: [...observation.collected.W],
    },
    litCards: [...observation.litCards],
    litBy: { ...observation.litBy },
    firstLedSuitStatus: { ...observation.firstLedSuitStatus },
    handSizes: { ...observation.handSizes },
  };
}

export function makeLightExemplar(input: {
  ownerId: string;
  ownerSeat: Position;
  source: ExemplarSource;
  score: ScoreSituation;
  hand: number[];
  litCards: number[];
  autoLitCards: number[];
  ruleRecommended: number[];
  ruleVersion?: string | null;
  outcome?: ExemplarOutcome;
  note?: string;
  createdAt?: string;
}): LightExemplar {
  return {
    id: newId('light'),
    ownerId: input.ownerId,
    ownerSeat: input.ownerSeat,
    dealKey: dealKeyOf(input.source.seed, input.source.roundNumber, input.source.index),
    createdAt: input.createdAt ?? new Date().toISOString(),
    source: { ...input.source },
    score: { ...input.score, totalPigHeads: { ...input.score.totalPigHeads } },
    hand: [...input.hand],
    shape: buildHandShape(input.hand),
    litCards: [...new Set(input.litCards)],
    autoLitCards: [...new Set(input.autoLitCards)],
    ruleRecommended: [...new Set(input.ruleRecommended)],
    ruleVersion: input.ruleVersion ?? null,
    outcome: input.outcome,
    note: input.note,
  };
}

export function makePlayExemplar(input: {
  ownerId: string;
  ownerSeat: Position;
  source: ExemplarSource;
  draft: PlayDecisionDraft;
  outcome?: ExemplarOutcome;
  note?: string;
  createdAt?: string;
}): PlayExemplar {
  return {
    id: newId('play'),
    ownerId: input.ownerId,
    ownerSeat: input.ownerSeat,
    dealKey: dealKeyOf(input.source.seed, input.source.roundNumber, input.source.index),
    createdAt: input.createdAt ?? new Date().toISOString(),
    decisionIndex: input.draft.decisionIndex,
    trickNumber: input.draft.trickNumber,
    playIndex: input.draft.playIndex,
    source: { ...input.source },
    score: { ...input.draft.score, totalPigHeads: { ...input.draft.score.totalPigHeads } },
    hand: [...input.draft.hand],
    shape: buildHandShape(input.draft.hand),
    legalCards: [...input.draft.legalCards],
    chosenCard: input.draft.chosenCard,
    aiRecommendedCard: input.draft.aiRecommendedCard,
    currentTrick: {
      leader: input.draft.currentTrick.leader,
      plays: input.draft.currentTrick.plays.map((play) => ({ ...play })),
      leadSuit: input.draft.currentTrick.leadSuit,
      isFirstLed: input.draft.currentTrick.isFirstLed,
      isLastToPlay: input.draft.currentTrick.isLastToPlay,
    },
    collected: {
      S: [...input.draft.collected.S],
      E: [...input.draft.collected.E],
      N: [...input.draft.collected.N],
      W: [...input.draft.collected.W],
    },
    litCards: [...input.draft.litCards],
    litBy: { ...input.draft.litBy },
    firstLedSuitStatus: { ...input.draft.firstLedSuitStatus },
    handSizes: { ...input.draft.handSizes },
    outcome: input.outcome,
    note: input.note,
  };
}

export function buildExemplarOutcome(input: {
  teamScores: Record<Team, number>;
  finalScores?: Record<Position, number>;
  official?: boolean;
  slam?: boolean;
  roundResult?: string;
}): ExemplarOutcome {
  return {
    teamScores: { ...input.teamScores },
    finalScores: input.finalScores ? { ...input.finalScores } : undefined,
    official: input.official,
    slam: input.slam,
    roundResult: input.roundResult,
  };
}

/* ------------------------------------------------------------------ *
 * 相似度
 * ------------------------------------------------------------------ */

function jaccard(a: number[], b: number[]): number {
  if (a.length === 0 && b.length === 0) return 1;
  const setA = new Set(a);
  const setB = new Set(b);
  let intersection = 0;
  for (const value of setA) if (setB.has(value)) intersection += 1;
  const union = setA.size + setB.size - intersection;
  return union > 0 ? intersection / union : 1;
}

function suitRecordDistance(
  a: Record<SuitIndex, number>,
  b: Record<SuitIndex, number>,
): number {
  let sum = 0;
  for (const suit of [0, 1, 2, 3] as SuitIndex[]) {
    sum += Math.abs((a[suit] ?? 0) - (b[suit] ?? 0));
  }
  return sum;
}

export function scoreSituationSimilarity(a: ScoreSituation, b: ScoreSituation): number {
  const diffSim = 1 - Math.min(1, Math.abs(a.diff - b.diff) / 900);
  const ownSim = 1 - Math.min(1, Math.abs(a.teamSmallScore - b.teamSmallScore) / 1200);
  const oppSim = 1 - Math.min(1, Math.abs(a.opponentSmallScore - b.opponentSmallScore) / 1200);
  const pigSim = 1 - Math.min(1, Math.abs(a.pigHeadDiff - b.pigHeadDiff) / 4);
  const bucketSim = a.bucket === b.bucket ? 1 : 0.35;
  const dealSim = 1 - Math.min(1, Math.abs(a.dealIndex - b.dealIndex) / 20);
  return clamp(
    0.4 * diffSim +
      0.15 * ownSim +
      0.15 * oppSim +
      0.1 * pigSim +
      0.15 * bucketSim +
      0.05 * dealSim,
  );
}

export function handShapeSimilarity(a: HandShape, b: HandShape): number {
  const suitLengthSim = 1 - suitRecordDistance(a.suitLengths, b.suitLengths) / 26;
  const highSim = 1 - suitRecordDistance(a.highCounts, b.highCounts) / 26;
  const lowSim = 1 - suitRecordDistance(a.lowCounts, b.lowCounts) / 26;
  const keySim = jaccard(a.keyCards, b.keyCards);
  const exactSim = jaccard(a.exactCards, b.exactCards);
  const heartSim =
    1 -
    (Math.abs(a.hearts.count - b.hearts.count) / 13 +
      Math.abs(a.hearts.big - b.hearts.big) / 13 +
      Math.abs(a.hearts.low - b.hearts.low) / 13 +
      (a.hearts.hasA === b.hearts.hasA ? 0 : 1) +
      (a.hearts.hasK === b.hearts.hasK ? 0 : 1) +
      (a.hearts.hasQ === b.hearts.hasQ ? 0 : 1)) /
      6;
  const spadeSim =
    1 -
    (Math.abs(a.spades.count - b.spades.count) / 13 +
      Math.abs(a.spades.pigPen - b.spades.pigPen) / 13 +
      (a.spades.hasPig === b.spades.hasPig ? 0 : 1)) /
      3;
  return clamp(
    0.3 * suitLengthSim +
      0.15 * highSim +
      0.1 * lowSim +
      0.2 * keySim +
      0.1 * exactSim +
      0.1 * heartSim +
      0.05 * spadeSim,
  );
}

export interface LightQuery {
  ownerSeat: Position;
  hand: number[];
  score: ScoreSituation;
  ruleRecommended?: number[];
  ruleVersion?: string | null;
}

export interface LightMatch {
  exemplar: LightExemplar;
  similarity: number;
}

export function lightSimilarity(exemplar: LightExemplar, query: LightQuery): number {
  const scoreSim = scoreSituationSimilarity(exemplar.score, query.score);
  const shapeSim = handShapeSimilarity(exemplar.shape, buildHandShape(query.hand));
  const seatSim = exemplar.ownerSeat === query.ownerSeat ? 1 : 0.5;
  const ruleSim =
    query.ruleRecommended && query.ruleRecommended.length > 0
      ? jaccard(exemplar.ruleRecommended, query.ruleRecommended)
      : 0.5;
  return clamp(0.45 * scoreSim + 0.45 * shapeSim + 0.05 * seatSim + 0.05 * ruleSim);
}

export interface PlayQuery {
  ownerSeat: Position;
  observation: PlayObservation;
  score: ScoreSituation;
}

export interface PlayMatch {
  exemplar: PlayExemplar;
  similarity: number;
}

function relativeSeatOrder(play: CardPlay, self: Position): number {
  return (ALL_POSITIONS.indexOf(play.position) - ALL_POSITIONS.indexOf(self) + 4) % 4;
}

function currentTrickSimilarity(
  exemplar: PlayExemplar,
  observation: PlayObservation,
): number {
  const a = exemplar.currentTrick;
  const b = observation.currentTrick;
  if (a.plays.length === 0 && b.plays.length === 0) {
    return 0.75;
  }
  const leadSim = a.leadSuit === b.leadSuit ? 1 : 0;
  const countSim = 1 - Math.abs(a.plays.length - b.plays.length) / 4;

  const orderA = a.plays.map((play) => relativeSeatOrder(play, exemplar.ownerSeat));
  const orderB = b.plays.map((play) => relativeSeatOrder(play, observation.self));
  const orderLength = Math.min(orderA.length, orderB.length);
  let orderMatches = 0;
  for (let i = 0; i < orderLength; i++) {
    if (orderA[i] === orderB[i]) orderMatches += 1;
  }
  const orderSim = orderLength > 0 ? orderMatches / Math.max(orderA.length, orderB.length) : 0.5;

  const ranksA = a.plays.map((play) => getRank(play.card));
  const ranksB = b.plays.map((play) => getRank(play.card));
  const rankLength = Math.min(ranksA.length, ranksB.length);
  let rankDiff = 0;
  for (let i = 0; i < rankLength; i++) rankDiff += Math.abs(ranksA[i] - ranksB[i]);
  const rankSim = rankLength > 0 ? 1 - rankDiff / (rankLength * 12) : 0.5;

  const keyA = a.plays.filter((play) => isKeyCard(play.card)).length;
  const keyB = b.plays.filter((play) => isKeyCard(play.card)).length;
  const keySim = 1 - Math.abs(keyA - keyB) / 4;

  return clamp(0.3 * leadSim + 0.15 * countSim + 0.25 * orderSim + 0.2 * rankSim + 0.1 * keySim);
}

function collectedSimilarity(a: PlayExemplar, b: PlayObservation): number {
  const heartsA = ALL_POSITIONS.reduce(
    (sum, pos) => sum + a.collected[pos].filter((card) => getSuit(card) === 2).length,
    0,
  );
  const heartsB = ALL_POSITIONS.reduce(
    (sum, pos) => sum + b.collected[pos].filter((card) => getSuit(card) === 2).length,
    0,
  );
  const keyA = ALL_POSITIONS.reduce(
    (sum, pos) => sum + a.collected[pos].filter((card) => isKeyCard(card)).length,
    0,
  );
  const keyB = ALL_POSITIONS.reduce(
    (sum, pos) => sum + b.collected[pos].filter((card) => isKeyCard(card)).length,
    0,
  );
  return clamp(
    0.5 * (1 - Math.abs(heartsA - heartsB) / 13) +
      0.3 * (1 - Math.abs(keyA - keyB) / 4) +
      0.2 * jaccard(a.litCards, b.litCards),
  );
}

export function playSimilarity(exemplar: PlayExemplar, query: PlayQuery): number {
  const scoreSim = scoreSituationSimilarity(exemplar.score, query.score);
  const shapeSim = handShapeSimilarity(exemplar.shape, buildHandShape(query.observation.ownHand));
  const trickSim = currentTrickSimilarity(exemplar, query.observation);
  const legalSim = jaccard(exemplar.legalCards, query.observation.legalCards);
  const collectedSim = collectedSimilarity(exemplar, query.observation);
  const seatSim = exemplar.ownerSeat === query.ownerSeat ? 1 : 0.5;
  return clamp(
    0.3 * scoreSim +
      0.2 * shapeSim +
      0.28 * trickSim +
      0.1 * legalSim +
      0.1 * collectedSim +
      0.02 * seatSim,
  );
}

export function matchLightExemplars(
  query: LightQuery,
  exemplars: LightExemplar[],
  topK = 5,
): LightMatch[] {
  return exemplars
    .map((exemplar) => ({ exemplar, similarity: lightSimilarity(exemplar, query) }))
    .sort((a, b) => b.similarity - a.similarity)
    .slice(0, Math.max(1, topK));
}

export function matchPlayExemplars(
  query: PlayQuery,
  exemplars: PlayExemplar[],
  topK = 5,
): PlayMatch[] {
  return exemplars
    .map((exemplar) => ({ exemplar, similarity: playSimilarity(exemplar, query) }))
    .sort((a, b) => b.similarity - a.similarity)
    .slice(0, Math.max(1, topK));
}

/* ------------------------------------------------------------------ *
 * 建议与融合
 * ------------------------------------------------------------------ */

export interface PersonalLightAdvice {
  matches: LightMatch[];
  support: Record<number, number>;
  confidence: number;
  suggestedCards: number[];
  reason: string;
}

export function adviseLights(
  query: LightQuery,
  exemplars: LightExemplar[],
  settings: PersonalLibrarySettings,
): PersonalLightAdvice | null {
  if (!settings.enabled || exemplars.length === 0) return null;
  const matches = matchLightExemplars(query, exemplars, settings.topK).filter(
    (match) => match.similarity >= settings.minSimilarity,
  );
  if (matches.length === 0) return null;

  const heldKeys = KEY_CARDS.filter((card) => query.hand.includes(card));
  if (heldKeys.length === 0) return null;

  const support: Record<number, number> = {};
  let totalWeight = 0;
  let weightedSimilarity = 0;
  for (const match of matches) {
    const weight = Math.pow(match.similarity, 2);
    totalWeight += weight;
    weightedSimilarity += weight * match.similarity;
  }
  const averageSimilarity = totalWeight > 0 ? weightedSimilarity / totalWeight : 0;

  for (const card of heldKeys) {
    let opportunityWeight = 0;
    let litWeight = 0;
    for (const match of matches) {
      if (!match.exemplar.hand.includes(card)) continue;
      const weight = Math.pow(match.similarity, 2);
      opportunityWeight += weight;
      if (match.exemplar.litCards.includes(card)) litWeight += weight;
    }
    support[card] = opportunityWeight > 0 ? litWeight / opportunityWeight : 0;
  }

  const confidence = clamp(
    Math.min(1, totalWeight / 1.5) * (0.5 + 0.5 * averageSimilarity),
  );
  const suggestedCards = heldKeys.filter((card) => (support[card] ?? 0) >= 0.6);

  const litNames = suggestedCards.map((card) => cardLabel(card)).join('、');
  const reason =
    suggestedCards.length > 0
      ? `个人范例：${matches.length} 个相似亮牌范例（最高相似度 ${(matches[0].similarity * 100).toFixed(0)}%），倾向亮 ${litNames}。`
      : `个人范例：${matches.length} 个相似亮牌范例（最高相似度 ${(matches[0].similarity * 100).toFixed(0)}%），倾向不亮当前关键牌。`;

  return {
    matches,
    support,
    confidence,
    suggestedCards,
    reason,
  };
}

/**
 * 把个人亮牌风格与规则推荐融合。
 *
 * 采用“增删门槛”而不是简单加权，避免个人范例覆盖规则引擎的安全否决：
 * - 个人支持足够强时补亮；
 * - 规则亮牌被个人范例持续反对且置信度足够高时撤掉；
 * - 始终只处理自己手中的关键牌，最多 4 张。
 */
export function blendLightRecommendation(
  ruleCards: number[],
  advice: PersonalLightAdvice | null,
  hand: number[],
  influence: number,
): number[] {
  if (!advice || influence <= 0) return [...ruleCards];
  const held = new Set(KEY_CARDS.filter((card) => hand.includes(card)));
  const selected = new Set(ruleCards.filter((card) => held.has(card)));
  const addThreshold = 0.82 - 0.32 * clamp(influence);
  const removeThreshold = 0.08 + 0.18 * clamp(influence);
  const requiredConfidence = 0.25 + 0.2 * (1 - clamp(influence));

  for (const card of held) {
    const support = advice.support[card] ?? 0;
    if (selected.has(card)) {
      if (support <= removeThreshold && advice.confidence >= requiredConfidence) {
        selected.delete(card);
      }
      continue;
    }
    if (support >= addThreshold && advice.confidence >= requiredConfidence) {
      selected.add(card);
    }
  }

  const result = KEY_CARDS.filter((card) => selected.has(card));
  // 如果融合后一张都不亮，但规则本来有明确推荐，保留规则结果，避免单条弱范例
  // 把推荐完全抹平。
  if (result.length === 0 && ruleCards.length > 0 && advice.confidence < 0.5) {
    return [...ruleCards];
  }
  return result;
}

function rankBucket(card: number): number {
  const rank = getRank(card);
  if (rank <= 2) return 0;
  if (rank <= 8) return 1;
  if (rank <= 11) return 2;
  return 3;
}

function cardRole(card: number): string {
  if (card === PIG) return 'pig';
  if (card === SHEEP) return 'sheep';
  if (card === TRANSFORMER) return 'transformer';
  if (card === HEART_A) return 'heart-a';
  if (getSuit(card) === 2) return 'heart';
  if (isScoringCard(card)) return 'scoring';
  return `rank-${rankBucket(card)}`;
}

/**
 * 把范例中的出牌映射到当前合法牌。
 *
 * 不是要求完全相同的牌：同花色、相近点数、相同牌点档位、相同角色
 * （猪/羊/变压器/♥A/红桃/负分牌/高牌/中牌/低牌）都会提高映射分。
 */
export function mapAnalogousCard(reference: number, legalCards: number[]): number | null {
  if (legalCards.length === 0) return null;
  if (legalCards.includes(reference)) return reference;

  const refSuit = getSuit(reference);
  const refRank = getRank(reference);
  const refBucket = rankBucket(reference);
  const refRole = cardRole(reference);
  const refScoring = isScoringCard(reference);

  let bestCard = legalCards[0];
  let bestScore = -Infinity;
  for (const card of legalCards) {
    const suit = getSuit(card);
    const rank = getRank(card);
    let score = 0;
    if (suit === refSuit) score += 50;
    score += 25 * (1 - Math.abs(rank - refRank) / 12);
    if (rankBucket(card) === refBucket) score += 12;
    if (cardRole(card) === refRole) score += 18;
    if (isKeyCard(card) && isKeyCard(reference)) score += 10;
    if (isScoringCard(card) === refScoring) score += 5;
    if (suit === refSuit) {
      score += 8 * (1 - Math.abs(rank / 12 - refRank / 12));
    }
    if (score > bestScore) {
      bestScore = score;
      bestCard = card;
    }
  }
  return bestCard;
}

export interface PersonalPlayAdvice {
  card: number | null;
  confidence: number;
  matches: Array<{
    exemplar: PlayExemplar;
    similarity: number;
    mappedCard: number | null;
  }>;
  votes: Record<number, number>;
  reason: string;
}

function outcomeWeight(exemplar: PlayExemplar): number {
  const teamScore = exemplar.outcome?.teamScores[exemplar.score.team];
  if (teamScore === undefined || !Number.isFinite(teamScore)) return 1;
  return 1 + clamp(teamScore / 2000, -0.25, 0.25);
}

export function advisePlays(
  query: PlayQuery,
  exemplars: PlayExemplar[],
  settings: PersonalLibrarySettings,
): PersonalPlayAdvice | null {
  if (!settings.enabled || exemplars.length === 0) return null;
  const legal = query.observation.legalCards;
  if (legal.length <= 1) return null;

  const matches = matchPlayExemplars(query, exemplars, settings.topK)
    .filter((match) => match.similarity >= settings.minSimilarity)
    .map((match) => ({
      exemplar: match.exemplar,
      similarity: match.similarity,
      mappedCard: mapAnalogousCard(match.exemplar.chosenCard, legal),
    }))
    .filter((match): match is typeof match & { mappedCard: number } => match.mappedCard !== null);

  if (matches.length === 0) return null;

  const votes: Record<number, number> = {};
  let totalWeight = 0;
  let weightedSimilarity = 0;
  for (const match of matches) {
    const weight = Math.pow(match.similarity, 2) * outcomeWeight(match.exemplar);
    totalWeight += weight;
    weightedSimilarity += weight * match.similarity;
    votes[match.mappedCard] = (votes[match.mappedCard] ?? 0) + weight;
  }
  const averageSimilarity = totalWeight > 0 ? weightedSimilarity / totalWeight : 0;
  const ranked = Object.entries(votes)
    .map(([card, weight]) => ({ card: Number(card), weight }))
    .sort((a, b) => b.weight - a.weight);
  const top = ranked[0];
  if (!top) return null;
  const second = ranked[1]?.weight ?? 0;
  const share = totalWeight > 0 ? top.weight / totalWeight : 0;
  const margin = top.weight > 0 ? (top.weight - second) / top.weight : 0;
  const confidence = clamp(
    share * (0.55 + 0.45 * averageSimilarity) * (0.65 + 0.35 * margin) * Math.min(1, totalWeight / 1.3),
  );

  const reason = `个人范例：${matches.length} 个相似出牌范例（最高相似度 ${(matches[0].similarity * 100).toFixed(0)}%），按牌型/牌点类比倾向出 ${cardLabel(top.card)}。`;
  return {
    card: top.card,
    confidence,
    matches,
    votes,
    reason,
  };
}

export function personalPlayBonus(
  advice: PersonalPlayAdvice | null,
  influence: number,
): Record<number, number> | undefined {
  if (!advice || advice.card === null || influence <= 0 || advice.confidence <= 0) return undefined;
  // 与 AI 评分同一量纲：强范例可改变接近的候选排序，但不会压过巨大的局面差异。
  return {
    [advice.card]: 70 * clamp(influence) * advice.confidence,
  };
}

/* ------------------------------------------------------------------ *
 * 规律总结
 * ------------------------------------------------------------------ */

export interface PatternInsight {
  title: string;
  detail: string;
  sample: number;
}

export interface PersonalPatternSummary {
  light: PatternInsight[];
  play: PatternInsight[];
  stats: {
    lightCount: number;
    playCount: number;
    deals: number;
    averageLightSimilarity: number;
    averagePlaySimilarity: number;
  };
}

function percent(value: number): string {
  return `${Math.round(clamp(value) * 100)}%`;
}

function groupByBucket<T extends { score: ScoreSituation }>(items: T[]): Map<ScoreBucket, T[]> {
  const groups = new Map<ScoreBucket, T[]>();
  for (const item of items) {
    const list = groups.get(item.score.bucket) ?? [];
    list.push(item);
    groups.set(item.score.bucket, list);
  }
  return groups;
}

export function summarizeLibrary(library: PersonalLibraryState): PersonalPatternSummary {
  const light: PatternInsight[] = [];
  const play: PatternInsight[] = [];
  const dealKeys = new Set<string>();

  for (const exemplar of library.lights) {
    dealKeys.add(exemplar.dealKey);
  }
  for (const exemplar of library.plays) {
    dealKeys.add(exemplar.dealKey);
  }

  const lightGroups = groupByBucket(library.lights);
  for (const [bucket, items] of lightGroups) {
    if (items.length === 0) continue;
    const opportunities = KEY_CARDS.map((card) => ({
      card,
      held: items.filter((item) => item.hand.includes(card)),
      lit: items.filter((item) => item.litCards.includes(card)),
    })).filter((item) => item.held.length > 0);
    for (const item of opportunities) {
      const rate = item.lit.length / item.held.length;
      if (item.held.length < 2 && rate !== 0 && rate !== 1) continue;
      if (rate >= 0.6 || rate <= 0.25) {
        light.push({
          title: `${scoreBucketLabel(bucket)} · ${cardLabel(item.card)}`,
          detail: `持有 ${item.held.length} 次，亮出 ${item.lit.length} 次（${percent(rate)}）。`,
          sample: item.held.length,
        });
      }
    }
  }
  if (light.length === 0 && library.lights.length > 0) {
    light.push({
      title: '亮牌风格样本',
      detail: `已记录 ${library.lights.length} 个亮牌决策，继续积累后可按分数区间给出更稳定的倾向。`,
      sample: library.lights.length,
    });
  }

  const playGroups = groupByBucket(library.plays);
  for (const [bucket, items] of playGroups) {
    const leadItems = items.filter((item) => item.currentTrick.plays.length === 0);
    const followItems = items.filter((item) => item.currentTrick.plays.length > 0);
    if (leadItems.length >= 2) {
      const counts = { low: 0, middle: 0, high: 0, key: 0 };
      for (const item of leadItems) {
        if (isKeyCard(item.chosenCard)) counts.key += 1;
        else if (getRank(item.chosenCard) <= 2) counts.low += 1;
        else if (getRank(item.chosenCard) >= 10) counts.high += 1;
        else counts.middle += 1;
      }
      const top = Object.entries(counts).sort((a, b) => b[1] - a[1])[0];
      const label = { low: '小牌', middle: '中间张', high: '大牌', key: '关键牌' }[
        top[0] as keyof typeof counts
      ];
      play.push({
        title: `${scoreBucketLabel(bucket)} · 领出倾向`,
        detail: `领出 ${leadItems.length} 次，其中 ${top[1]} 次选择${label}（${percent(top[1] / leadItems.length)}）。`,
        sample: leadItems.length,
      });
    }
    if (followItems.length >= 2) {
      const scoringDiscards = followItems.filter(
        (item) => isScoringCard(item.chosenCard) && getSuit(item.chosenCard) === 2,
      ).length;
      const lowFollows = followItems.filter((item) => getRank(item.chosenCard) <= 2).length;
      if (scoringDiscards / followItems.length >= 0.5) {
        play.push({
          title: `${scoreBucketLabel(bucket)} · 跟牌倾向`,
          detail: `跟牌/垫牌 ${followItems.length} 次，其中 ${scoringDiscards} 次主动处理红桃计分牌（${percent(
            scoringDiscards / followItems.length,
          )}）。`,
          sample: followItems.length,
        });
      } else if (lowFollows / followItems.length >= 0.5) {
        play.push({
          title: `${scoreBucketLabel(bucket)} · 跟牌倾向`,
          detail: `跟牌/垫牌 ${followItems.length} 次，其中 ${lowFollows} 次优先出小牌（${percent(
            lowFollows / followItems.length,
          )}）。`,
          sample: followItems.length,
        });
      }
    }
  }
  if (play.length === 0 && library.plays.length > 0) {
    play.push({
      title: '出牌风格样本',
      detail: `已记录 ${library.plays.length} 个出牌决策，继续积累后可按分数区间和牌型给出更稳定的倾向。`,
      sample: library.plays.length,
    });
  }

  return {
    light,
    play,
    stats: {
      lightCount: library.lights.length,
      playCount: library.plays.length,
      deals: dealKeys.size,
      averageLightSimilarity: 0,
      averagePlaySimilarity: 0,
    },
  };
}

/* ------------------------------------------------------------------ *
 * 持久化
 * ------------------------------------------------------------------ */

export function createEmptyLibrary(
  ownerId = 'local-player',
  ownerSeat: Position = 'S',
): PersonalLibraryState {
  return {
    version: PERSONAL_LIBRARY_VERSION,
    ownerId,
    ownerSeat,
    settings: { ...DEFAULT_PERSONAL_LIBRARY_SETTINGS },
    lights: [],
    plays: [],
    updatedAt: new Date().toISOString(),
  };
}

function storageOrNull(storage?: Storage): Storage | null {
  if (storage) return storage;
  try {
    return typeof localStorage !== 'undefined' ? localStorage : null;
  } catch {
    return null;
  }
}

function normalizeSettings(input: unknown): PersonalLibrarySettings {
  const source = (input ?? {}) as Partial<PersonalLibrarySettings>;
  const topK = Number(source.topK);
  const minSimilarity = Number(source.minSimilarity);
  return {
    enabled: source.enabled !== false,
    lightInfluence: Number.isFinite(Number(source.lightInfluence))
      ? clamp(Number(source.lightInfluence))
      : DEFAULT_PERSONAL_LIBRARY_SETTINGS.lightInfluence,
    playInfluence: Number.isFinite(Number(source.playInfluence))
      ? clamp(Number(source.playInfluence))
      : DEFAULT_PERSONAL_LIBRARY_SETTINGS.playInfluence,
    minSimilarity: Number.isFinite(minSimilarity)
      ? clamp(minSimilarity, 0, 0.95)
      : DEFAULT_PERSONAL_LIBRARY_SETTINGS.minSimilarity,
    topK:
      Number.isFinite(topK) && topK >= 1
        ? Math.min(20, Math.round(topK))
        : DEFAULT_PERSONAL_LIBRARY_SETTINGS.topK,
  };
}

function isLightExemplar(value: unknown): value is LightExemplar {
  const item = value as Partial<LightExemplar>;
  return (
    !!item &&
    typeof item.id === 'string' &&
    typeof item.dealKey === 'string' &&
    Array.isArray(item.hand) &&
    Array.isArray(item.litCards) &&
    !!item.score &&
    typeof item.score.teamSmallScore === 'number'
  );
}

function isPlayExemplar(value: unknown): value is PlayExemplar {
  const item = value as Partial<PlayExemplar>;
  return (
    !!item &&
    typeof item.id === 'string' &&
    typeof item.dealKey === 'string' &&
    Array.isArray(item.hand) &&
    Array.isArray(item.legalCards) &&
    typeof item.chosenCard === 'number' &&
    !!item.currentTrick &&
    Array.isArray(item.currentTrick.plays) &&
    !!item.score &&
    typeof item.score.teamSmallScore === 'number'
  );
}

export function normalizePersonalLibrary(input: unknown): PersonalLibraryState {
  const source = (input ?? {}) as Partial<PersonalLibraryState>;
  const fallback = createEmptyLibrary();
  return {
    version: PERSONAL_LIBRARY_VERSION,
    ownerId:
      typeof source.ownerId === 'string' && source.ownerId.length > 0
        ? source.ownerId
        : fallback.ownerId,
    ownerSeat:
      source.ownerSeat === 'S' ||
      source.ownerSeat === 'E' ||
      source.ownerSeat === 'N' ||
      source.ownerSeat === 'W'
        ? source.ownerSeat
        : 'S',
    settings: normalizeSettings(source.settings),
    lights: Array.isArray(source.lights) ? source.lights.filter(isLightExemplar) : [],
    plays: Array.isArray(source.plays) ? source.plays.filter(isPlayExemplar) : [],
    updatedAt:
      typeof source.updatedAt === 'string' ? source.updatedAt : new Date().toISOString(),
  };
}

export function loadPersonalLibrary(storage?: Storage): PersonalLibraryState {
  const target = storageOrNull(storage);
  if (!target) return createEmptyLibrary();
  try {
    const raw = target.getItem(PERSONAL_LIBRARY_STORAGE_KEY);
    if (!raw) return createEmptyLibrary();
    return normalizePersonalLibrary(JSON.parse(raw));
  } catch {
    return createEmptyLibrary();
  }
}

export function savePersonalLibrary(library: PersonalLibraryState, storage?: Storage): boolean {
  const target = storageOrNull(storage);
  if (!target) return false;
  try {
    target.setItem(
      PERSONAL_LIBRARY_STORAGE_KEY,
      JSON.stringify(normalizePersonalLibrary(library)),
    );
    return true;
  } catch {
    // localStorage 配额不足时保留内存数据，不阻断对局。
    return false;
  }
}

export function exportPersonalLibraryJson(library: PersonalLibraryState): string {
  return JSON.stringify(normalizePersonalLibrary(library), null, 2);
}

export function importPersonalLibraryJson(json: string): PersonalLibraryState {
  return normalizePersonalLibrary(JSON.parse(json));
}

/** 同一副牌重复入库时按 dealKey 覆盖，避免列表里出现重复条目。 */
export function upsertLightExemplars(
  existing: LightExemplar[],
  incoming: LightExemplar[],
  maxEntries = 1000,
): LightExemplar[] {
  const map = new Map<string, LightExemplar>();
  for (const item of existing) map.set(`${item.ownerId}:${item.dealKey}`, item);
  for (const item of incoming) map.set(`${item.ownerId}:${item.dealKey}`, item);
  return [...map.values()]
    .sort((a, b) => b.createdAt.localeCompare(a.createdAt))
    .slice(0, maxEntries);
}

export function upsertPlayExemplars(
  existing: PlayExemplar[],
  incoming: PlayExemplar[],
  maxEntries = 5000,
): PlayExemplar[] {
  const map = new Map<string, PlayExemplar>();
  const keyOf = (item: PlayExemplar) => `${item.ownerId}:${item.dealKey}:${item.decisionIndex}`;
  for (const item of existing) map.set(keyOf(item), item);
  for (const item of incoming) map.set(keyOf(item), item);
  return [...map.values()]
    .sort((a, b) => b.createdAt.localeCompare(a.createdAt))
    .slice(0, maxEntries);
}

export type ExemplarLibraryKind = 'lights' | 'plays' | 'both';

export function removeDealExemplars(
  library: PersonalLibraryState,
  ownerSeat: Position,
  dealKey: string,
  kind: ExemplarLibraryKind = 'both',
): PersonalLibraryState {
  return {
    ...library,
    lights:
      kind === 'plays'
        ? library.lights
        : library.lights.filter(
            (item) => !(item.ownerSeat === ownerSeat && item.dealKey === dealKey),
          ),
    plays:
      kind === 'lights'
        ? library.plays
        : library.plays.filter(
            (item) => !(item.ownerSeat === ownerSeat && item.dealKey === dealKey),
          ),
    updatedAt: new Date().toISOString(),
  };
}

/** 某副牌是否已经有对应座位的入库记录。 */
export function hasDealInLibrary(
  library: PersonalLibraryState,
  ownerSeat: Position,
  dealKey: string,
): { lights: boolean; plays: boolean } {
  return {
    lights: library.lights.some(
      (item) => item.ownerSeat === ownerSeat && item.dealKey === dealKey,
    ),
    plays: library.plays.some(
      (item) => item.ownerSeat === ownerSeat && item.dealKey === dealKey,
    ),
  };
}

/** 供 UI 展示的牌名列表。 */
export function cardLabels(cards: number[]): string {
  return cards.map((card) => cardLabel(card)).join('、');
}

/** 当前座位是否属于操作者一方（个人库只服务于操作者本人）。 */
export function isOwnerSeat(pos: Position, ownerSeat: Position): boolean {
  return pos === ownerSeat;
}

/** 当前座位所在队伍。 */
export function ownerTeam(ownerSeat: Position): Team {
  return teamOf(ownerSeat);
}
