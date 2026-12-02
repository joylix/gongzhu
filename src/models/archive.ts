/**
 * 牌例归档（Match Archive）数据模型。
 *
 * 数据分层：
 *
 * 1. **raw 原始数据**：发牌种子/四家手牌、亮牌提交与亮出、每一墩每一张出牌、
 *    收牌结果、每副开始/结束时的分值临界信息和正式结算。raw 只记录“实际发生了什么”，
 *    不包含任何概率、推荐、关键张推断。
 * 2. **derived 推导数据**：基于 raw + 指定分析模型，事后可完全复现。包括每张出牌
 *    前该座席视角的关键张位置、缺门/必有花色、主要矛盾、推荐概率排序与理由，
 *    以及每张出牌后的临时收牌方和分值快照。
 *
 * 因此：
 * - 导入旧 raw 后，可以换一套概率模型/推荐模型重新生成 derived；
 * - 改变模型不会影响原始牌谱；
 * - 归档可以只导出 raw，体积小且长期稳定；需要复盘/训练时再生成 derived。
 *
 * 版本策略：schema 固定为 `gongzhu.match-archive`，`version` 变化时由导入器做兼容
 * 或拒绝。新增可选字段不提升主版本。
 */

import type { SuitIndex } from './card';
import type {
  CandidateScore,
  CardPlay,
  DealScore,
  DecisionSource,
  GameConfig,
  GameEvent,
  MatchFormat,
  Position,
  RoundEndReason,
  RoundResultCode,
  SlamInfo,
  Team,
  TeamOrNone,
} from './game';
import type {
  Contradiction,
  InsightCardGroup,
  InsightCardLocation,
} from '../core/aiInsight';
import type { CandidateBreakdown, EndgameIntent } from '../core/aiPolicy';
import type { PrincipalConcern, ThreatMode } from '../core/aiThreat';
import type { KeyCardFacts } from '../core/aiFacts';
import type { TableIntentRead } from '../core/aiIntent';

export const MATCH_ARCHIVE_SCHEMA = 'gongzhu.match-archive' as const;
export const MATCH_ARCHIVE_VERSION = 1 as const;
export const MATCH_ARCHIVE_FEATURE_VERSION = 'archive-features-v2';

/** 归档采集级别：core 只保留原始数据，analysis 增加当前座位视图，full 再增加四家视图。 */
export type ArchiveCaptureLevel = 'core' | 'analysis' | 'full';

/**
 * 导出内容层级。
 * - raw：只导出实际发生的发牌、亮牌、出牌、收牌与结算；
 * - full：raw + derived（概率、推荐理由、意图、信号理解等）。
 */
export type ArchiveContentLevel = 'raw' | 'full';

/**
 * 导出范围。`current-deal` / `current-round` 以归档中最后一副/最后一局为“当前”。
 * 指定范围时用 `roundNumber` + `dealIndex` 精确定位。
 */
export type ArchiveScope =
  | 'all'
  | 'current-deal'
  | 'current-round'
  | 'specific-deal'
  | 'specific-round';

/** 子集导出时写入归档，便于下游确认这份文件只包含哪一部分。 */
export interface ArchiveSelectionInfo {
  scope: ArchiveScope;
  roundNumbers: number[];
  dealIds: string[];
  label: string;
}

export interface RelativeScore {
  /** 原始小分，例如 -850。 */
  raw: number;
  /** 相对分数，raw / 1000，例如 -0.85。 */
  relative: number;
}

export type TeamRelativeScores = Record<Team, RelativeScore>;

/** 分值临界信息：不仅记录“现在多少分”，还记录距离 ±1000 画头阈值有多远。 */
export interface TeamThresholdState {
  team: Team;
  raw: number;
  relative: number;
  /** 距离 +1000 还差多少（已超过时为负数）。 */
  toPositiveThreshold: number;
  /** 距离 -1000 还有多少（已低于时为负数）。 */
  toNegativeThreshold: number;
  atPositiveThreshold: boolean;
  atNegativeThreshold: boolean;
  /** 本队正分达到阈值会让对方被画头。 */
  positiveDrawsOpponentPigHeads: boolean;
  /** 本队负分达到阈值会让本队被画头。 */
  negativeDrawsOwnPigHeads: boolean;
}

export interface ScoreCriticalInfo {
  roundNumber: number;
  dealIndex: number;
  /** 本局已经完成的副数（不含当前副）。 */
  dealsPlayed: number;
  dealLimit: number;
  isExtra: boolean;
  /** 本局累计小分。 */
  round: TeamRelativeScores;
  /**
   * 本副目前已完成墩按正式规则模拟出的团队分。
   * 在原始副结束态中等于正式团队本副分；在推导的逐张出牌快照中为“当前收牌区估算”。
   */
  currentDeal: Record<Team, number>;
  /** 本局累计 + 本副当前估算。 */
  projectedRound: TeamRelativeScores;
  /** 已完成局的累计猪头（当前局结算前不包含当前局）。 */
  totalPigHeads: Record<Team, number>;
  pigHeadDiff: number;
  /** 基于“本局累计 + 本副当前估算”的临界距离。 */
  threshold: Record<Team, TeamThresholdState>;
  /** 只看本局已入账小分的临界距离。 */
  roundThreshold: Record<Team, TeamThresholdState>;
  /** 本副是否为当前局的最后一副（达到 dealLimit 或已触发结束条件时为 true）。 */
  lastDealOfRound: boolean;
  note: string;
}

/* ------------------------------------------------------------------ *
 * raw：原始数据
 * ------------------------------------------------------------------ */

export interface ArchiveLightSeat {
  seat: Position;
  /** 是否提交过亮牌选择（不亮也算提交）。 */
  submitted: boolean;
  /** 提交内容。仅在结算后写入，供离线复盘/训练。 */
  submittedCards: number[];
  /** 最终公开亮出的牌。 */
  revealedCards: number[];
  /** 其中由系统自动亮出的牌。 */
  autoCards: number[];
  note: string;
}

export interface ArchiveLightRecord {
  litCards: number[];
  litBy: Record<number, Position>;
  autoLitCards: number[];
  allKeyCardsLit: boolean;
  submissions: Record<Position, number[]>;
  seats: Record<Position, ArchiveLightSeat>;
  summary: string;
}

export interface ArchiveTrick {
  number: number;
  leader: Position;
  plays: CardPlay[];
  winner: Position | null;
  points: number;
  firstLedSuit: SuitIndex | null;
  isFirstLed: boolean;
  /** 本墩收牌方；未结算时为 null。 */
  collector: Position | null;
  collectedCards: number[];
  summary: string;
}

export interface ArchiveDealSummary {
  teamScores: Record<Team, number>;
  teamScoresRelative: Record<Team, number>;
  official: boolean;
  slam: SlamInfo;
  /** 该副结束后本局累计小分。满贯时不累加正式分。 */
  roundScoresAfter: TeamRelativeScores;
  note: string;
}

/** raw 层的一副牌：实际发生的发牌、亮牌、出牌、收牌与结算。 */
export interface ArchiveDeal {
  id: string;
  /** 整盘中的顺序，从 1 开始。 */
  order: number;
  /** 本局中的副序号，从 1 开始。 */
  index: number;
  roundNumber: number;
  seed: number;
  leader: Position;
  openingDeal: boolean;
  /** 本副开始时的分值临界信息（原始记录）。 */
  startScores: ScoreCriticalInfo;
  /** 本副结束时的分值临界信息（原始记录）。 */
  endScores: ScoreCriticalInfo;
  /** 本副实际使用的亮牌/出牌策略版本。 */
  ruleVersions: {
    lightRuleVersion: string;
    playPolicyVersion: string;
  };
  originalHands: Record<Position, number[]>;
  light: ArchiveLightRecord;
  tricks: ArchiveTrick[];
  collected: Record<Position, number[]>;
  score: DealScore | null;
  pigCollector: Position | null;
  summary: ArchiveDealSummary;
}

export interface ArchiveRound {
  number: number;
  isExtra: boolean;
  smallScores: Record<Team, number>;
  smallScoresRelative: TeamRelativeScores;
  newPigHeads: Record<Team, number>;
  totalPigHeadsAfter: Record<Team, number>;
  winner: TeamOrNone;
  loser: TeamOrNone;
  result: RoundResultCode;
  endReason: RoundEndReason;
  slam?: SlamInfo;
  note: string;
  dealIds: string[];
}

export interface ArchiveMatchInfo {
  seed: number;
  format: MatchFormat;
  config: GameConfig;
  totalPigHeads: Record<Team, number>;
  winner: TeamOrNone | null;
  reason: string;
  finished: boolean;
  dealCount: number;
  roundCount: number;
}

export interface ArchiveIntegrity {
  dealSeeds: number[];
  checksum: string;
  playCount: number;
  notes: string[];
}

export interface RawMatchArchive {
  match: ArchiveMatchInfo;
  rounds: ArchiveRound[];
  deals: ArchiveDeal[];
  integrity: ArchiveIntegrity;
}

/* ------------------------------------------------------------------ *
 * derived：推导数据
 * ------------------------------------------------------------------ */

export interface ArchiveCollectorInfo {
  seat: Position | null;
  team: Team | null;
  /** 当前墩的基础分。 */
  trickPoints: number;
  /** 该收牌方本副已收计分牌的基础分（猪/羊/红桃，未含亮牌与变压器修正）。 */
  dealBasePoints: number;
  /** 该收牌方所在队在本局 + 本副估算后的相对分。 */
  projectedRoundScore: RelativeScore | null;
}

export interface ArchiveAfterPlay {
  trickNumber: number;
  playIndex: number;
  /** 四张出完并结算后为 true。 */
  trickCompleted: boolean;
  /** 本墩当前临时领先者（未结算时也能看到“如果现在收牌是谁”）。 */
  provisionalWinner: Position | null;
  /** 本墩最终收牌方；未结算时等于临时领先者。 */
  collector: Position | null;
  collectorInfo: ArchiveCollectorInfo;
  scores: ScoreCriticalInfo;
  summary: string;
}

export interface ArchiveCardLocation {
  card: number;
  label: string;
  rank: number;
  /** 已收、本墩已出、自己持有或已亮确定持有者。 */
  confirmedHolder: Position | null;
  status: 'collected' | 'in-trick' | 'known' | 'remaining';
  holderProbabilities: Record<Position, number>;
  collectionProbabilities: Record<Position, number>;
  topHolder: Position | null;
  topProbability: number;
  remaining: boolean;
  summary: string;
}

export interface ArchiveKeyCardGroup {
  key: string;
  label: string;
  cards: number[];
  items: ArchiveCardLocation[];
  remainingCount: number;
  expectedHeld: Record<Position, number>;
  expectedCollected: Record<Position, number>;
  atLeastOneCollection: Record<Position, number>;
  summary: string;
}

export interface ArchiveSuitSeatView {
  seat: Position;
  team: Team;
  handSize: number;
  /** 自己手牌为精确值。 */
  exact: boolean;
  /** 该座位在该花色上公开已知的牌（自己手牌、已亮未打出的牌）。 */
  knownCards: number[];
  expectedCount: number;
  /** 在公开约束下该座位该花色可能的最少/最多张数。 */
  minCount: number;
  maxCount: number;
  share: number;
  /** 硬缺门（已垫过该花色或手牌为空）。 */
  void: boolean;
  softVoidConfidence: number;
  voidProbability: number;
  /** 必有花色：按手牌容量与其他花色约束，该家必然至少持有 1 张。 */
  guaranteed: boolean;
  highestKnown: number | null;
  highestPossible: number | null;
  notes: string[];
}

export interface ArchiveLastCardsView {
  active: boolean;
  threshold: number;
  remainingCount: number;
  /** 按牌点从大到小排列，并给出四家持有概率。 */
  cards: ArchiveCardLocation[];
  summary: string;
}

export interface ArchiveSuitView {
  suit: SuitIndex;
  symbol: string;
  name: string;
  /** 自己手中该花色。 */
  ownCards: number[];
  /** 未见牌（不含自己手牌、不含已打出）。 */
  unseenCards: number[];
  /** 仍在四家手中的牌（自己手牌 + 未见牌）。 */
  remainingCards: number[];
  playedCards: number[];
  collectedCards: number[];
  highestRemaining: number | null;
  seats: Record<Position, ArchiveSuitSeatView>;
  lastCards: ArchiveLastCardsView;
  summary: string;
}

export interface ArchiveDecisionAnalysis {
  /** 该座席当时的公开观察 + 自己的手牌。 */
  seat: Position;
  team: Team;
  partner: Position;
  opponentTeam: Team;
  ownHand: number[];
  ownOriginalHand: number[];
  handSizes: Record<Position, number>;
  legalCards: number[];
  currentTrick: {
    leader: Position;
    plays: CardPlay[];
    leadSuit: SuitIndex | null;
    isFirstLed: boolean;
    isLastToPlay: boolean;
    currentWinner: Position | null;
    currentBestCard: number | null;
  };
  trickHistoryCount: number;
  collected: Record<Position, number[]>;
  litCards: number[];
  litBy: Record<number, Position>;
  autoLitCards: number[];
  firstLedSuitStatus: Record<SuitIndex, 'NOT_LED' | 'LED'>;
  /** 四张单张关键牌：猪、羊、变压器、♥A。 */
  keyCards: InsightCardLocation[];
  /** 其他关键张组：♥KQJ、♣AKQJ、♦AKQ、♠AK。 */
  keyCardGroups: InsightCardGroup[];
  /** 主要矛盾排序（rank 1 为最高）。 */
  contradictions: Contradiction[];
  principalConcern: PrincipalConcern;
  modes: ThreatMode[];
  suits: ArchiveSuitView[];
  /** 当前可确定的关键张事实。旧归档可能没有该字段，读取时需容忍。 */
  facts?: KeyCardFacts;
  /** 其他三家的出牌意图（公开信息启发式推断）。旧归档可能没有该字段。 */
  intents?: TableIntentRead;
  /** 残局读牌路线。 */
  endgame: {
    lateGame: boolean;
    intent: EndgameIntent;
    positiveOnly: boolean;
    negativeOnly: boolean;
  };
  headline: string;
  inference: string;
}

export interface ArchiveCandidateExplanation {
  rank: number;
  card: number;
  label: string;
  score: number;
  gap: number;
  /** 评分 softmax 相对概率，不是校准胜率。 */
  selectionProbability: number;
  chosen: boolean;
  reasons: string[];
  breakdown: CandidateBreakdown;
}

export interface ArchiveRecommendation {
  policyVersion: string;
  topCard: number;
  topLabel: string;
  candidates: ArchiveCandidateExplanation[];
  temperature: number;
  probabilityMethod: string;
  principalConcern: PrincipalConcern;
  inference: string;
  modes: ThreatMode[];
}

/** 一张出牌前的可选分析包。core 采集级别下为 undefined。 */
export interface ArchiveDecisionAnalysisBundle {
  view: ArchiveDecisionAnalysis;
  recommendation?: ArchiveRecommendation;
  /** full 级别下附带四家各自视角；analysis 级别只保存 `view`。 */
  seatViews?: Partial<Record<Position, ArchiveDecisionAnalysis>>;
}

/** 推导出的一张出牌决策记录。 */
export interface DerivedArchiveDecision {
  id: string;
  dealId: string;
  /** 全局顺序号，从 1 开始。 */
  order: number;
  roundNumber: number;
  dealIndex: number;
  trickNumber: number;
  playIndex: number;
  seat: Position;
  team: Team;
  partner: Position;
  card: number;
  cardLabel: string;
  legalCards: number[];
  source: DecisionSource;
  /** 系统/AI 在该决策点记录的候选评分（若有）。 */
  loggedCandidates?: CandidateScore[];
  before: ScoreCriticalInfo;
  after: ArchiveAfterPlay;
  analysis?: ArchiveDecisionAnalysisBundle;
  note: string;
}

export interface DerivedArchiveDeal {
  dealId: string;
  decisions: DerivedArchiveDecision[];
}

export interface ArchiveSeatSummary {
  seat: Position;
  team: Team;
  decisions: number;
  humanDecisions: number;
  aiDecisions: number;
  autoDecisions: number;
  followedRecommendation: number | null;
  averageChosenRank: number | null;
  averageLegalCards: number | null;
  /** 该座位作为收牌方赢下的墩数。 */
  tricksWon: number;
}

export interface ArchiveDecisionHighlight {
  decisionId: string;
  dealId: string;
  roundNumber: number;
  dealIndex: number;
  trickNumber: number;
  seat: Position;
  chosenCard: number;
  chosenLabel: string;
  recommendedCard: number;
  recommendedLabel: string;
  chosenRank: number;
  scoreGap: number;
  summary: string;
}

export interface MatchArchiveSummary {
  dealCount: number;
  roundCount: number;
  trickCount: number;
  decisionCount: number;
  /** 每个副的团队分与累计分。 */
  deals: Array<{
    dealId: string;
    roundNumber: number;
    dealIndex: number;
    teamScores: Record<Team, number>;
    roundScoresAfter: TeamRelativeScores;
    slam: boolean;
  }>;
  rounds: Array<{
    roundNumber: number;
    smallScores: Record<Team, number>;
    smallScoresRelative: TeamRelativeScores;
    totalPigHeadsAfter: Record<Team, number>;
    winner: TeamOrNone;
    result: RoundResultCode;
    endReason: RoundEndReason;
  }>;
  sources: Record<DecisionSource, number>;
  seats: Record<Position, ArchiveSeatSummary>;
  lights: Record<Position, {
    submittedDeals: number;
    revealedCards: number;
    autoCards: number;
    cards: number[];
  }>;
  /** 首选牌未被采纳的决策（用于复盘/教学，按分差从大到小）。 */
  highlights: ArchiveDecisionHighlight[];
  training: {
    featureVersion: string;
    decisionSamples: number;
    hiddenInfoExcluded: boolean;
    note: string;
  };
}

/** 推导模型标识。替换该模型即可在不改 raw 的情况下重新生成全部推导数据。 */
export interface ArchiveDerivedModel {
  analyzer: string;
  featureVersion: string;
  policyVersion: string;
  lightRuleVersion: string;
  capture: ArchiveCaptureLevel;
  probabilityMethod: string;
  temperature: number;
  /** 额外的模型参数快照，便于复现。 */
  params?: Record<string, unknown>;
}

export interface DerivedMatchArchive {
  model: ArchiveDerivedModel;
  generatedAt: string;
  summary: MatchArchiveSummary;
  deals: DerivedArchiveDeal[];
}

export interface MatchArchive {
  schema: typeof MATCH_ARCHIVE_SCHEMA;
  version: typeof MATCH_ARCHIVE_VERSION;
  exportedAt: string;
  source: {
    app: string;
    /** 导出时使用的推导模型；没有 derived 时为 null。 */
    derivedModel: string | null;
  };
  raw: RawMatchArchive;
  /** 可选：可以完全由 raw 重新生成的推导数据。 */
  derived?: DerivedMatchArchive;
  /** 可选：原始事件流，用于审计。默认不写入，避免归档过大。 */
  events?: GameEvent[];
  /** 可选：当导出的是子集时记录范围；整盘导出时省略。 */
  selection?: ArchiveSelectionInfo;
}

/** 训练/分析用的扁平化决策样本。 */
export interface ArchiveDecisionSample {
  sampleId: string;
  matchSeed: number;
  dealId: string;
  decisionId: string;
  roundNumber: number;
  dealIndex: number;
  trickNumber: number;
  playIndex: number;
  seat: Position;
  team: Team;
  source: DecisionSource;
  chosenCard: number;
  legalCards: number[];
  recommendedCard: number | null;
  chosenRank: number | null;
  followedRecommendation: boolean | null;
  /** 决策前该座位可见的特征；隐藏手牌不会写入这里。 */
  features: ArchiveDecisionAnalysis | null;
  candidates: ArchiveCandidateExplanation[];
  scoresBefore: ScoreCriticalInfo;
  collectorAfter: Position | null;
  trickCompleted: boolean;
}

/* ------------------------------------------------------------------ *
 * 兼容旧审计导出
 * ------------------------------------------------------------------ */

/** 旧版 RecordDialog 导出的审计 JSON 结构。 */
export interface LegacyAuditExport {
  exportedAt?: string;
  match?: {
    seed?: number;
    format?: MatchFormat;
    rounds?: unknown[];
    totalPigHeads?: Record<Team, number>;
    winner?: TeamOrNone;
    reason?: string;
    finished?: boolean;
  };
  currentAudit?: unknown;
  events?: GameEvent[];
  deals?: unknown[];
}
