/**
 * D1.4 分层晋升门禁。
 *
 * 在配对 Arena 之上增加固定分层：总分、危险分数桶、接近画头分数桶、
 * 5/8 局制末局与整局效用。总分要求显著变强；分层只要求不显著退步。
 * 门禁报告同时给出候选相对基线的参数变更清单，便于人工审阅。
 */

import type { MatchFormat, Team } from '../models/game';
import { runArena, type ArenaMode, type ArenaMetrics, type ArenaReport } from './arena';
import { policyPackHash } from './arena';
import { SIM_ENGINE_VERSION, type PolicyPack } from './engine';

export type GateSegmentKind = 'improvement' | 'guard';

export interface GateStratum {
  id: string;
  label: string;
  kind: GateSegmentKind;
  arena: {
    mode?: ArenaMode;
    /** 候选方视角的起始小分；A=候选方，B=对手。 */
    smallScores?: Record<Team, number>;
    dealIndex?: number;
    matchFormat?: MatchFormat;
    dealLimit?: number;
    /** 覆盖该分层的配对数。 */
    pairs?: number;
  };
}

export interface GateThresholds {
  /** 总分门禁：95% CI 下界必须大于该值。 */
  improvementCiLow: number;
  /** 分层门禁：95% CI 上界必须大于该值，即不能显著退步。 */
  guardCiHigh: number;
  /** 决策时延 P95 上限（毫秒）。 */
  maxLatencyP95: number;
  /** 允许的运行错误数。 */
  maxErrors: number;
}

export const DEFAULT_GATE_THRESHOLDS: GateThresholds = {
  improvementCiLow: 0,
  guardCiHigh: 0,
  maxLatencyP95: 20,
  maxErrors: 0,
};

export interface GateSegmentDecision {
  passed: boolean;
  reasons: string[];
  warnings: string[];
}

export interface PolicyChange {
  path: string;
  before: unknown;
  after: unknown;
}

export interface GateSegmentSummary {
  stratum: GateStratum;
  metrics: ArenaMetrics;
  decision: GateSegmentDecision;
}

export interface GateReport {
  manifest: {
    engineVersion: string;
    candidate: { id: string; hash: string };
    baseline: { id: string; hash: string };
    seedBase: number;
    pairs: number;
    bootstrap: number;
    thresholds: GateThresholds;
    gitSha: string;
    createdAt: string;
  };
  changes: PolicyChange[];
  segments: GateSegmentSummary[];
  decision: {
    passed: boolean;
    reasons: string[];
    warnings: string[];
  };
}

export interface RunGateOptions {
  seedBase: number;
  pairs: number;
  candidate: PolicyPack;
  baseline: PolicyPack;
  bootstrap?: number;
  roundPairs?: number;
  strata?: GateStratum[];
  thresholds?: Partial<GateThresholds>;
  gitSha?: string;
}

const DEFAULT_ROUND_LIMIT = 5;

/** 默认分层：总分 + 四个状态分层 + 5 局制整局效用。 */
export function defaultGateStrata(
  pairs: number,
  roundPairs = Math.max(20, Math.min(60, Math.ceil(pairs / 5))),
): GateStratum[] {
  return [
    {
      id: 'overall',
      label: '总分',
      kind: 'improvement',
      arena: { mode: 'deal', pairs },
    },
    {
      id: 'danger-zone',
      label: '危险分数桶 -700',
      kind: 'guard',
      arena: {
        mode: 'deal',
        pairs,
        smallScores: { A: -700, B: 0 },
      },
    },
    {
      id: 'finish-zone',
      label: '接近画头 +700',
      kind: 'guard',
      arena: {
        mode: 'deal',
        pairs,
        smallScores: { A: 700, B: 0 },
      },
    },
    {
      id: 'final-deal-5',
      label: '5 局制末局',
      kind: 'guard',
      arena: { mode: 'deal', pairs, dealIndex: 5, matchFormat: 5 },
    },
    {
      id: 'final-deal-8',
      label: '8 局制末局',
      kind: 'guard',
      arena: { mode: 'deal', pairs, dealIndex: 8, matchFormat: 8 },
    },
    {
      id: 'round',
      label: '5 副整局效用',
      kind: 'guard',
      arena: {
        mode: 'round',
        pairs: roundPairs,
        dealLimit: DEFAULT_ROUND_LIMIT,
        matchFormat: 5,
      },
    },
  ];
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function collectPolicyChanges(
  before: unknown,
  after: unknown,
  path: string,
  out: PolicyChange[],
  limit: number,
): void {
  if (out.length >= limit) return;
  if (Object.is(before, after)) return;

  const beforeObject = isPlainObject(before);
  const afterObject = isPlainObject(after);
  if (beforeObject && afterObject) {
    const keys = [...new Set([...Object.keys(before), ...Object.keys(after)])].sort();
    for (const key of keys) {
      collectPolicyChanges(
        before[key],
        after[key],
        path ? `${path}.${key}` : key,
        out,
        limit,
      );
      if (out.length >= limit) return;
    }
    return;
  }

  if (Array.isArray(before) && Array.isArray(after)) {
    const length = Math.max(before.length, after.length);
    for (let index = 0; index < length; index++) {
      collectPolicyChanges(
        before[index],
        after[index],
        `${path}[${index}]`,
        out,
        limit,
      );
      if (out.length >= limit) return;
    }
    return;
  }

  out.push({ path, before, after });
}

/** 比较两个规范化策略包；只输出实际变化的叶子参数。 */
export function diffPolicyPacks(
  candidate: PolicyPack,
  baseline: PolicyPack,
  limit = 200,
): PolicyChange[] {
  const before = {
    lightRule: baseline.lightRule,
    playParams: baseline.playParams,
    calibrators: baseline.calibrators,
  };
  const after = {
    lightRule: candidate.lightRule,
    playParams: candidate.playParams,
    calibrators: candidate.calibrators,
  };
  const changes: PolicyChange[] = [];
  collectPolicyChanges(before, after, '', changes, limit);
  return changes;
}

/** 对单个分层做门禁判定。 */
export function evaluateGateSegment(
  stratum: GateStratum,
  metrics: ArenaMetrics,
  thresholds: GateThresholds = DEFAULT_GATE_THRESHOLDS,
): GateSegmentDecision {
  const reasons: string[] = [];
  const warnings: string[] = [];

  if (metrics.completedPairs < metrics.requestedPairs) {
    reasons.push(
      `未完成全部配对：${metrics.completedPairs}/${metrics.requestedPairs}`,
    );
  }
  if (metrics.errors.length > thresholds.maxErrors) {
    reasons.push(`运行错误 ${metrics.errors.length} 个（上限 ${thresholds.maxErrors}）`);
  }
  if (metrics.latencyP95 > thresholds.maxLatencyP95) {
    reasons.push(
      `决策 P95 ${metrics.latencyP95.toFixed(3)}ms 超过上限 ${thresholds.maxLatencyP95}ms`,
    );
  }

  if (stratum.kind === 'improvement') {
    if (!(metrics.ci95[0] > thresholds.improvementCiLow)) {
      reasons.push(
        `95% CI 下界 ${metrics.ci95[0].toFixed(2)} 不大于 ${thresholds.improvementCiLow}`,
      );
    }
  } else if (!(metrics.ci95[1] > thresholds.guardCiHigh)) {
    reasons.push(
      `95% CI 上界 ${metrics.ci95[1].toFixed(2)} 不大于 ${thresholds.guardCiHigh}，显著退步`,
    );
  }

  if (metrics.meanDelta < 0) {
    warnings.push(`均值为负（${metrics.meanDelta.toFixed(2)}），虽未显著仍需关注`);
  }

  return { passed: reasons.length === 0, reasons, warnings };
}

function mergeThresholds(
  overrides: Partial<GateThresholds> | undefined,
): GateThresholds {
  return { ...DEFAULT_GATE_THRESHOLDS, ...overrides };
}

/** 运行全部默认分层并汇总门禁结论。 */
export function runGate(options: RunGateOptions): GateReport {
  const thresholds = mergeThresholds(options.thresholds);
  const roundPairs =
    options.roundPairs ??
    Math.max(20, Math.min(60, Math.ceil(options.pairs / 5)));
  const strata = options.strata ?? defaultGateStrata(options.pairs, roundPairs);
  const bootstrap = options.bootstrap ?? 2000;
  const segments: GateSegmentSummary[] = [];

  for (const stratum of strata) {
    const report: ArenaReport = runArena({
      seedBase: options.seedBase,
      pairs: stratum.arena.pairs ?? options.pairs,
      candidate: options.candidate,
      baseline: options.baseline,
      mode: stratum.arena.mode,
      smallScores: stratum.arena.smallScores,
      candidateRelativeSmallScores: stratum.arena.smallScores !== undefined,
      dealIndex: stratum.arena.dealIndex,
      matchFormat: stratum.arena.matchFormat,
      dealLimit: stratum.arena.dealLimit,
      bootstrap,
      gitSha: options.gitSha,
    });
    segments.push({
      stratum,
      metrics: report.metrics,
      decision: evaluateGateSegment(stratum, report.metrics, thresholds),
    });
  }

  const reasons: string[] = [];
  const warnings: string[] = [];
  for (const segment of segments) {
    if (!segment.decision.passed) {
      reasons.push(
        `${segment.stratum.label}：${segment.decision.reasons.join('；')}`,
      );
    }
    for (const warning of segment.decision.warnings) {
      warnings.push(`${segment.stratum.label}：${warning}`);
    }
  }

  const candidateHash = policyPackHash(options.candidate);
  const baselineHash = policyPackHash(options.baseline);
  if (candidateHash === baselineHash) {
    warnings.push('候选与基线策略包相同，总分门禁必然无法证明变强');
  }

  return {
    manifest: {
      engineVersion: SIM_ENGINE_VERSION,
      candidate: { id: options.candidate.id, hash: candidateHash },
      baseline: { id: options.baseline.id, hash: baselineHash },
      seedBase: options.seedBase,
      pairs: options.pairs,
      bootstrap,
      thresholds,
      gitSha: options.gitSha ?? 'unknown',
      createdAt: new Date().toISOString(),
    },
    changes: diffPolicyPacks(options.candidate, options.baseline),
    segments,
    decision: {
      passed: reasons.length === 0,
      reasons,
      warnings,
    },
  };
}
