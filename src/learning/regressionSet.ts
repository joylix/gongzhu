/**
 * 真实牌局回归集。
 *
 * 从审计 JSON（`RecordDialog` 导出的 `deals`）提取固定牌例，保留发牌种子、
 * 起始小分、亮牌提交、历史结果与标签，供离线回放、候选对比和分层门禁使用。
 *
 * 使用边界：
 * - 只在离线/复盘环境运行，会读取 `DealRecord.originalHands` 等完整信息；
 * - 不改变运行时的信息边界，也不会把历史出牌写进 AI；
 * - 历史出牌只用于生成 `history` 参考，回放时按当前策略重新决策。
 */

import {
  ALL_POSITIONS,
  type DealRecord,
  type MatchFormat,
  type Position,
  type RoundRecord,
  type Team,
} from '../models/game';
import { makeRng } from '../core/rng';
import {
  createPolicyPack,
  simulateDeal,
  stableHash,
  type DealSimulationResult,
  type PolicyPack,
} from '../sim/engine';

export const REGRESSION_SET_VERSION = 'regression-set-v1';

export type RegressionTag =
  | 'slam'
  | 'all-red'
  | 'pig'
  | 'negative-team'
  | 'close'
  | 'high-swing'
  | 'opening-deal';

export type RegressionBucket = 'normal' | 'danger' | 'finish' | 'slam' | 'all-red';

export interface RegressionCaseState {
  seed: number;
  dealIndex: number;
  roundNumber: number;
  leader: Position;
  openingDeal: boolean;
  smallScores: Record<Team, number>;
  totalPigHeads: Record<Team, number>;
  matchFormat: MatchFormat;
  dealLimit: number;
  autoLightLastOne: boolean;
}

export interface RegressionHistory {
  /** 当时四家的亮牌提交；回放时默认强制沿用，隔离亮牌差异。 */
  submissions: Record<Position, number[]>;
  litCards: number[];
  autoLitCards: number[];
  teamScores: Record<Team, number>;
  /** 四家本副个人分；负数表示失分。 */
  breakdowns: Record<Position, number>;
  slam: {
    triggered: boolean;
    position: Position | null;
    pigHeads: number;
  };
  pigCollector: Position | null;
  collected: Record<Position, number[]>;
  /** 历史牌例的稳定指纹，用于检测同键冲突。 */
  contentHash: string;
}

export interface RegressionCase extends RegressionCaseState {
  id: string;
  dedupeKey: string;
  /** 由 `originalHands` 计算的发牌指纹；与 seed 不一致时可用于告警。 */
  deckHash: string;
  history: RegressionHistory;
  tags: RegressionTag[];
  bucket: RegressionBucket;
  source: 'audit' | 'simulated';
  note?: string;
  importedAt: string;
}

export interface RegressionSetFile {
  version: typeof REGRESSION_SET_VERSION;
  createdAt: string;
  source: string;
  cases: RegressionCase[];
  summary: RegressionSummary;
}

export interface RegressionSummary {
  cases: number;
  byBucket: Record<RegressionBucket, number>;
  byTag: Record<RegressionTag, number>;
  seeds: number;
  decks: number;
}

export interface AuditExportLike {
  exportedAt?: string;
  match?: {
    format?: number;
    seed?: number;
    totalPigHeads?: Record<Team, number>;
    rounds?: RoundRecord[];
  };
  deals?: DealRecord[];
}

export interface ImportAuditResult {
  cases: RegressionCase[];
  skipped: Array<{ index: number; reason: string }>;
  auditSeed?: number;
  exportedAt?: string;
}

export interface MergeRegressionResult {
  cases: RegressionCase[];
  added: number;
  duplicates: number;
  conflicts: Array<{ dedupeKey: string; existing: string; incoming: string }>;
}

export interface RegressionReplayOutcome {
  id: string;
  ok: boolean;
  errors: string[];
  teamScores: Record<Team, number>;
  slam: RegressionHistory['slam'];
  pigCollector: Position | null;
  collectedCount: number;
  resultHash: string;
  elapsedMs: number;
  decisionCount: number;
}

export interface RegressionCaseDelta {
  id: string;
  bucket: RegressionBucket;
  tags: RegressionTag[];
  delta: number;
  candidateAsA: number;
  candidateAsB: number;
  baselineAsA: number;
  baselineAsB: number;
  errors: string[];
}

export interface RegressionGroupSummary {
  cases: number;
  meanDelta: number;
  ci95: [number, number];
}

export interface RegressionCorpusReport {
  requested: number;
  completed: number;
  meanDelta: number;
  stdDev: number;
  ci95: [number, number];
  winRate: number;
  candidateAsA: number;
  candidateAsB: number;
  baselineAsA: number;
  baselineAsB: number;
  byBucket: Record<RegressionBucket, RegressionGroupSummary>;
  byTag: Record<RegressionTag, RegressionGroupSummary>;
  errors: string[];
  cases: RegressionCaseDelta[];
  resultHash: string;
}

/* ------------------------------------------------------------------ *
 * 导入与校验
 * ------------------------------------------------------------------ */

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

function validHand(hand: unknown): hand is number[] {
  return (
    Array.isArray(hand) &&
    hand.length === 13 &&
    hand.every((card) => Number.isInteger(card) && card >= 0 && card < 52) &&
    new Set(hand).size === 13
  );
}

function normalizeHands(hands: unknown): Record<Position, number[]> | null {
  if (!isRecord(hands)) return null;
  const result = {} as Record<Position, number[]>;
  const seen = new Set<number>();
  for (const seat of ALL_POSITIONS) {
    const hand = hands[seat];
    if (!validHand(hand)) return null;
    for (const card of hand) {
      if (seen.has(card)) return null;
      seen.add(card);
    }
    result[seat] = [...hand];
  }
  return seen.size === 52 ? result : null;
}

function normalizeSubmissions(raw: unknown): Record<Position, number[]> {
  const result: Record<Position, number[]> = { S: [], E: [], N: [], W: [] };
  if (!isRecord(raw)) return result;
  for (const seat of ALL_POSITIONS) {
    const value = raw[seat];
    if (Array.isArray(value)) {
      result[seat] = value.filter((card): card is number => Number.isInteger(card));
    }
  }
  return result;
}

function sumHeadScores(
  rounds: RoundRecord[] | undefined,
  beforeRound: number,
): Record<Team, number> {
  const total: Record<Team, number> = { A: 0, B: 0 };
  for (const round of rounds ?? []) {
    if (round.roundNumber >= beforeRound) continue;
    total.A += round.newPigHeads?.A ?? 0;
    total.B += round.newPigHeads?.B ?? 0;
  }
  return total;
}

function scoreBucket(
  state: Pick<RegressionCaseState, 'smallScores'>,
  slamTriggered: boolean,
  allRed: boolean,
): RegressionBucket {
  if (slamTriggered) return 'slam';
  if (allRed) return 'all-red';
  const { A, B } = state.smallScores;
  if (A <= -700 || B <= -700) return 'danger';
  if (A >= 700 || B >= 700) return 'finish';
  return 'normal';
}

function tagsOf(
  state: RegressionCaseState,
  history: RegressionHistory,
  allRed: boolean,
): RegressionTag[] {
  const tags = new Set<RegressionTag>();
  if (history.slam.triggered) tags.add('slam');
  if (allRed) tags.add('all-red');
  if (history.pigCollector) tags.add('pig');
  if (history.teamScores.A < 0 || history.teamScores.B < 0) tags.add('negative-team');
  if (Math.abs(state.smallScores.A - state.smallScores.B) <= 100) tags.add('close');
  if (Math.abs(history.teamScores.A - history.teamScores.B) >= 500) tags.add('high-swing');
  if (state.openingDeal) tags.add('opening-deal');
  return [...tags];
}

function buildCase(
  record: DealRecord,
  state: RegressionCaseState,
  source: RegressionCase['source'],
  note?: string,
): RegressionCase | null {
  const hands = normalizeHands(record.originalHands);
  if (!hands) return null;
  if (!record.score) return null;
  if (!Number.isInteger(record.seed) || record.seed < 0) return null;
  if (!ALL_POSITIONS.includes(record.leader)) return null;

  const breakdowns = {} as Record<Position, number>;
  for (const seat of ALL_POSITIONS) {
    breakdowns[seat] = record.score.breakdowns[seat]?.final ?? 0;
  }
  const allRed = ALL_POSITIONS.some((seat) => record.score?.breakdowns[seat]?.allRed);
  const history: RegressionHistory = {
    submissions: normalizeSubmissions(record.submissions),
    litCards: [...(record.litCards ?? [])],
    autoLitCards: [...(record.autoLitCards ?? [])],
    teamScores: {
      A: record.score.teamScores.A,
      B: record.score.teamScores.B,
    },
    breakdowns,
    slam: {
      triggered: record.score.slam.triggered,
      position: record.score.slam.position ?? null,
      pigHeads: record.score.slam.pigHeads,
    },
    pigCollector: record.pigCollector ?? null,
    collected: {
      S: [...(record.collected?.S ?? [])],
      E: [...(record.collected?.E ?? [])],
      N: [...(record.collected?.N ?? [])],
      W: [...(record.collected?.W ?? [])],
    },
    contentHash: '',
  };
  history.contentHash = stableHash(
    JSON.stringify({
      seed: record.seed,
      dealIndex: record.index,
      roundNumber: record.roundNumber,
      leader: record.leader,
      submissions: history.submissions,
      litCards: history.litCards,
      autoLitCards: history.autoLitCards,
      teamScores: history.teamScores,
      breakdowns: history.breakdowns,
      slam: history.slam,
      pigCollector: history.pigCollector,
      collected: history.collected,
      tricks: (record.tricks ?? []).map((trick) => [
        trick.leader,
        trick.winner,
        trick.plays.map((play) => [play.position, play.card]),
      ]),
    }),
  );
  const deckHash = stableHash(JSON.stringify(ALL_POSITIONS.map((seat) => hands[seat])));
  const dedupeKey = `${record.seed}:${record.roundNumber}:${record.index}:${deckHash}`;
  const tags = tagsOf(state, history, allRed);
  return {
    id: `${record.seed}-${record.roundNumber}-${record.index}-${deckHash}`,
    dedupeKey,
    deckHash,
    ...state,
    history,
    tags,
    bucket: scoreBucket(state, history.slam.triggered, allRed),
    source,
    ...(note ? { note } : {}),
    importedAt: new Date().toISOString(),
  };
}

/** 把审计 JSON 转成固定回归牌例；无法还原的牌例跳过并给出原因。 */
export function importAuditExport(input: unknown): ImportAuditResult {
  if (!isRecord(input)) {
    throw new Error('审计 JSON 必须是对象');
  }
  const audit = input as AuditExportLike;
  if (!Array.isArray(audit.deals)) {
    throw new Error('审计 JSON 缺少 deals 数组');
  }
  const deals = [...audit.deals].sort(
    (left, right) => left.roundNumber - right.roundNumber || left.index - right.index,
  );
  const matchFormat: MatchFormat = audit.match?.format === 8 ? 8 : 5;
  const cases: RegressionCase[] = [];
  const skipped: Array<{ index: number; reason: string }> = [];

  let currentRound = Number.NaN;
  let smallScores: Record<Team, number> = { A: 0, B: 0 };
  let totalPigHeads: Record<Team, number> = { A: 0, B: 0 };

  for (let index = 0; index < deals.length; index += 1) {
    const record = deals[index];
    if (!isRecord(record)) {
      skipped.push({ index, reason: '牌例不是对象' });
      continue;
    }
    if (record.roundNumber !== currentRound) {
      currentRound = record.roundNumber;
      smallScores = { A: 0, B: 0 };
      totalPigHeads = sumHeadScores(audit.match?.rounds, record.roundNumber);
    }
    if (!record.score) {
      skipped.push({ index, reason: '牌例尚未结算' });
      continue;
    }
    const state: RegressionCaseState = {
      seed: record.seed,
      dealIndex: record.index,
      roundNumber: record.roundNumber,
      leader: record.leader,
      openingDeal: record.openingDeal,
      smallScores: { ...smallScores },
      totalPigHeads: { ...totalPigHeads },
      matchFormat,
      dealLimit: 20,
      autoLightLastOne: true,
    };
    const built = buildCase(record, state, 'audit', audit.exportedAt ? `导入自 ${audit.exportedAt}` : undefined);
    if (!built) {
      skipped.push({ index, reason: '缺少完整手牌、结算结果或发牌种子' });
    } else {
      cases.push(built);
    }
    // 即使该牌例因手牌缺失被跳过，只要它已结算，就仍然影响本局后续副的起始小分。
    smallScores = {
      A: smallScores.A + (record.score.teamScores.A ?? 0),
      B: smallScores.B + (record.score.teamScores.B ?? 0),
    };
  }

  return {
    cases,
    skipped,
    ...(typeof audit.match?.seed === 'number' ? { auditSeed: audit.match.seed } : {}),
    ...(audit.exportedAt ? { exportedAt: audit.exportedAt } : {}),
  };
}

/* ------------------------------------------------------------------ *
 * 合并、摘要与序列化
 * ------------------------------------------------------------------ */

export function mergeRegressionCases(
  existing: RegressionCase[],
  incoming: RegressionCase[],
): MergeRegressionResult {
  const byKey = new Map(existing.map((item) => [item.dedupeKey, item]));
  const conflicts: MergeRegressionResult['conflicts'] = [];
  let added = 0;
  let duplicates = 0;
  for (const item of incoming) {
    const current = byKey.get(item.dedupeKey);
    if (!current) {
      byKey.set(item.dedupeKey, item);
      added += 1;
      continue;
    }
    if (current.history.contentHash === item.history.contentHash) {
      duplicates += 1;
      continue;
    }
    conflicts.push({
      dedupeKey: item.dedupeKey,
      existing: current.history.contentHash,
      incoming: item.history.contentHash,
    });
  }
  const cases = [...byKey.values()].sort(
    (left, right) =>
      left.seed - right.seed ||
      left.roundNumber - right.roundNumber ||
      left.dealIndex - right.dealIndex,
  );
  return { cases, added, duplicates, conflicts };
}

const BUCKETS: readonly RegressionBucket[] = ['normal', 'danger', 'finish', 'slam', 'all-red'];
const TAGS: readonly RegressionTag[] = [
  'slam',
  'all-red',
  'pig',
  'negative-team',
  'close',
  'high-swing',
  'opening-deal',
];

export function summarizeRegressionSet(cases: RegressionCase[]): RegressionSummary {
  const byBucket = Object.fromEntries(BUCKETS.map((bucket) => [bucket, 0])) as Record<
    RegressionBucket,
    number
  >;
  const byTag = Object.fromEntries(TAGS.map((tag) => [tag, 0])) as Record<RegressionTag, number>;
  const seeds = new Set<number>();
  const decks = new Set<string>();
  for (const item of cases) {
    byBucket[item.bucket] += 1;
    for (const tag of item.tags) byTag[tag] += 1;
    seeds.add(item.seed);
    decks.add(item.deckHash);
  }
  return {
    cases: cases.length,
    byBucket,
    byTag,
    seeds: seeds.size,
    decks: decks.size,
  };
}

export function buildRegressionSet(
  cases: RegressionCase[],
  source = 'gongzhu-audit',
): RegressionSetFile {
  return {
    version: REGRESSION_SET_VERSION,
    createdAt: new Date().toISOString(),
    source,
    cases,
    summary: summarizeRegressionSet(cases),
  };
}

export function parseRegressionSet(input: unknown): RegressionSetFile {
  if (!isRecord(input)) throw new Error('回归集必须是对象');
  if (!Array.isArray(input.cases)) throw new Error('回归集缺少 cases 数组');
  const cases = input.cases as RegressionCase[];
  for (const item of cases) {
    if (!isRecord(item) || !isRecord(item.history) || !isRecord(item.smallScores)) {
      throw new Error('回归集包含损坏的牌例');
    }
  }
  return {
    version: REGRESSION_SET_VERSION,
    createdAt: typeof input.createdAt === 'string' ? input.createdAt : new Date().toISOString(),
    source: typeof input.source === 'string' ? input.source : 'unknown',
    cases,
    summary: summarizeRegressionSet(cases),
  };
}

/* ------------------------------------------------------------------ *
 * 回放与候选对比
 * ------------------------------------------------------------------ */

function replayPolicies(pack: PolicyPack): Record<Position, PolicyPack> {
  return { S: pack, E: pack, N: pack, W: pack };
}

export interface RegressionReplayOptions {
  /** 是否沿用历史亮牌提交，默认 true。 */
  forceSubmissions?: boolean;
}

/** 用当前策略包回放一个固定牌例，检查合法性、52 张收完与结算一致性。 */
export function replayRegressionCase(
  item: RegressionCase,
  pack: PolicyPack = createPolicyPack(),
  options: RegressionReplayOptions = {},
): RegressionReplayOutcome {
  const errors: string[] = [];
  let result: DealSimulationResult | null = null;
  try {
    result = simulateDeal({
      seed: item.seed,
      dealIndex: item.dealIndex,
      roundNumber: item.roundNumber,
      leader: item.leader,
      openingDeal: item.openingDeal,
      smallScores: item.smallScores,
      totalPigHeads: item.totalPigHeads,
      matchFormat: item.matchFormat,
      dealLimit: item.dealLimit,
      autoLightLastOne: item.autoLightLastOne,
      forcedSubmissions:
        options.forceSubmissions === false ? undefined : item.history.submissions,
      policies: replayPolicies(pack),
    });
  } catch (error) {
    errors.push(error instanceof Error ? error.message : String(error));
  }

  if (!result) {
    return {
      id: item.id,
      ok: false,
      errors,
      teamScores: { A: 0, B: 0 },
      slam: { triggered: false, position: null, pigHeads: 0 },
      pigCollector: null,
      collectedCount: 0,
      resultHash: '',
      elapsedMs: 0,
      decisionCount: 0,
    };
  }

  const collectedCount = ALL_POSITIONS.reduce(
    (sum, seat) => sum + result.collected[seat].length,
    0,
  );
  if (collectedCount !== 52) errors.push(`收牌数 ${collectedCount} ≠ 52`);
  if (!Number.isFinite(result.score.teamScores.A) || !Number.isFinite(result.score.teamScores.B)) {
    errors.push('团队分不是有限数');
  }

  return {
    id: item.id,
    ok: errors.length === 0,
    errors,
    teamScores: result.score.teamScores,
    slam: {
      triggered: result.score.slam.triggered,
      position: result.score.slam.position ?? null,
      pigHeads: result.score.slam.pigHeads,
    },
    pigCollector: result.pigCollector,
    collectedCount,
    resultHash: result.resultHash,
    elapsedMs: result.elapsedMs,
    decisionCount: result.decisionCount,
  };
}

export interface EvaluateRegressionOptions {
  bootstrap?: number;
  bootstrapSeed?: number;
}

function mean(values: number[]): number {
  if (values.length === 0) return 0;
  return values.reduce((sum, value) => sum + value, 0) / values.length;
}

function stdDev(values: number[]): number {
  if (values.length === 0) return 0;
  const average = mean(values);
  return Math.sqrt(
    values.reduce((sum, value) => sum + (value - average) ** 2, 0) / values.length,
  );
}

function percentile(sorted: number[], p: number): number {
  if (sorted.length === 0) return 0;
  const index = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return sorted[index];
}

function bootstrapCi(
  values: number[],
  iterations: number,
  seed: number,
): [number, number] {
  if (values.length === 0) return [0, 0];
  if (values.length === 1) return [values[0], values[0]];
  const rng = makeRng(seed);
  const samples: number[] = [];
  for (let iteration = 0; iteration < iterations; iteration += 1) {
    let sum = 0;
    for (let index = 0; index < values.length; index += 1) {
      sum += values[Math.floor(rng() * values.length)];
    }
    samples.push(sum / values.length);
  }
  samples.sort((left, right) => left - right);
  return [percentile(samples, 2.5), percentile(samples, 97.5)];
}

function summarizeGroup(
  items: RegressionCaseDelta[],
  bootstrap: number,
  bootstrapSeed: number,
): RegressionGroupSummary {
  const deltas = items.map((item) => item.delta);
  return {
    cases: items.length,
    meanDelta: mean(deltas),
    ci95: bootstrapCi(deltas, bootstrap, bootstrapSeed),
  };
}

/**
 * 在固定真实牌例上做交换座位的配对对比：候选先坐 A、再坐 B，
 * 每例取两次候选相对基线差值的平均。亮牌默认沿用历史提交，隔离亮牌差异。
 */
export function evaluateRegressionCorpus(
  cases: RegressionCase[],
  candidate: PolicyPack,
  baseline: PolicyPack,
  options: EvaluateRegressionOptions = {},
): RegressionCorpusReport {
  const bootstrap = Math.max(1, options.bootstrap ?? 2000);
  const bootstrapSeed = options.bootstrapSeed ?? 1;
  const candidatePolicies = { S: candidate, E: baseline, N: candidate, W: baseline };
  const baselinePolicies = { S: baseline, E: candidate, N: baseline, W: candidate };
  const deltas: RegressionCaseDelta[] = [];
  const errors: string[] = [];

  for (const item of cases) {
    const shared = {
      seed: item.seed,
      dealIndex: item.dealIndex,
      roundNumber: item.roundNumber,
      leader: item.leader,
      openingDeal: item.openingDeal,
      smallScores: item.smallScores,
      totalPigHeads: item.totalPigHeads,
      matchFormat: item.matchFormat,
      dealLimit: item.dealLimit,
      autoLightLastOne: item.autoLightLastOne,
      forcedSubmissions: item.history.submissions,
    } as const;
    try {
      const candidateAsA = simulateDeal({ ...shared, policies: candidatePolicies });
      const candidateAsB = simulateDeal({ ...shared, policies: baselinePolicies });
      const scoreA = candidateAsA.score.teamScores;
      const scoreB = candidateAsB.score.teamScores;
      const delta =
        ((scoreA.A - scoreA.B) + (scoreB.B - scoreB.A)) / 2;
      deltas.push({
        id: item.id,
        bucket: item.bucket,
        tags: item.tags,
        delta,
        candidateAsA: scoreA.A,
        candidateAsB: scoreB.B,
        baselineAsA: scoreB.A,
        baselineAsB: scoreA.B,
        errors: [],
      });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      errors.push(`${item.id}: ${message}`);
    }
  }

  const values = deltas.map((item) => item.delta);
  const byBucket = Object.fromEntries(
    BUCKETS.map((bucket) => [
      bucket,
      summarizeGroup(deltas.filter((item) => item.bucket === bucket), bootstrap, bootstrapSeed),
    ]),
  ) as Record<RegressionBucket, RegressionGroupSummary>;
  const byTag = Object.fromEntries(
    TAGS.map((tag) => [
      tag,
      summarizeGroup(deltas.filter((item) => item.tags.includes(tag)), bootstrap, bootstrapSeed),
    ]),
  ) as Record<RegressionTag, RegressionGroupSummary>;

  return {
    requested: cases.length,
    completed: deltas.length,
    meanDelta: mean(values),
    stdDev: stdDev(values),
    ci95: bootstrapCi(values, bootstrap, bootstrapSeed),
    winRate: values.length === 0 ? 0 : values.filter((value) => value > 0).length / values.length,
    candidateAsA: mean(deltas.map((item) => item.candidateAsA)),
    candidateAsB: mean(deltas.map((item) => item.candidateAsB)),
    baselineAsA: mean(deltas.map((item) => item.baselineAsA)),
    baselineAsB: mean(deltas.map((item) => item.baselineAsB)),
    byBucket,
    byTag,
    errors,
    cases: deltas,
    resultHash: stableHash(
      JSON.stringify({
        version: REGRESSION_SET_VERSION,
        ids: deltas.map((item) => [item.id, item.delta]),
      }),
    ),
  };
}
