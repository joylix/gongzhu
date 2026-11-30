import { describe, expect, it } from 'vitest';
import { createPolicyPack } from '../sim/engine';
import type { ArenaMetrics } from '../sim/arena';
import {
  DEFAULT_GATE_THRESHOLDS,
  diffPolicyPacks,
  evaluateGateSegment,
  runGate,
  type GateStratum,
} from '../sim/gate';

function metrics(overrides: Partial<ArenaMetrics> = {}): ArenaMetrics {
  return {
    requestedPairs: 10,
    completedPairs: 10,
    meanDelta: 3,
    stdDev: 50,
    ci95: [1, 5],
    winRate: 0.6,
    candidateAsA: 0,
    candidateAsB: 0,
    baselineAsA: 0,
    baselineAsB: 0,
    candidateRoundPotential: 0,
    baselineRoundPotential: 0,
    roundPotentialDelta: 0,
    latencyP50: 0.2,
    latencyP95: 1,
    dealLatencyP50: 10,
    dealLatencyP95: 15,
    slamRate: 0,
    allRedRate: 0.05,
    errors: [],
    resultHash: 'test',
    ...overrides,
  };
}

const overall: GateStratum = {
  id: 'overall',
  label: '总分',
  kind: 'improvement',
  arena: { mode: 'deal' },
};

const guard: GateStratum = {
  id: 'danger-zone',
  label: '危险分数桶',
  kind: 'guard',
  arena: { mode: 'deal', smallScores: { A: -700, B: 0 } },
};

describe('D1.4 分层门禁判定', () => {
  it('总分要求 95% CI 下界大于 0', () => {
    expect(
      evaluateGateSegment(overall, metrics({ ci95: [0.01, 5] })).passed,
    ).toBe(true);
    const failed = evaluateGateSegment(overall, metrics({ ci95: [-0.01, 5] }));
    expect(failed.passed).toBe(false);
    expect(failed.reasons.join('')).toContain('下界');
  });

  it('分层只要求不显著退步，并保留负均值警告', () => {
    const notSignificant = evaluateGateSegment(
      guard,
      metrics({ meanDelta: -2, ci95: [-8, 1] }),
    );
    expect(notSignificant.passed).toBe(true);
    expect(notSignificant.warnings.join('')).toContain('均值为负');

    const regression = evaluateGateSegment(
      guard,
      metrics({ meanDelta: -6, ci95: [-10, -0.5] }),
    );
    expect(regression.passed).toBe(false);
    expect(regression.reasons.join('')).toContain('显著退步');
  });

  it('错误、未完成配对与超时都会阻断', () => {
    expect(
      evaluateGateSegment(overall, metrics({ errors: ['boom'] })).passed,
    ).toBe(false);
    expect(
      evaluateGateSegment(
        overall,
        metrics({ completedPairs: 9, requestedPairs: 10 }),
      ).passed,
    ).toBe(false);
    expect(
      evaluateGateSegment(
        overall,
        metrics({ latencyP95: DEFAULT_GATE_THRESHOLDS.maxLatencyP95 + 1 }),
      ).passed,
    ).toBe(false);
  });

  it('变更清单只列出实际变化的叶子参数', () => {
    const baseline = createPolicyPack({ id: 'baseline' });
    const candidate = createPolicyPack({
      id: 'candidate',
      playWeights: { threatValue: 1 },
      playMode: { dangerZoneProbability: 0.4 },
    });
    const changes = diffPolicyPacks(candidate, baseline);
    const paths = changes.map((change) => change.path);
    expect(paths).toContain('playParams.weights.threatValue');
    expect(paths).toContain('playParams.mode.dangerZoneProbability');
    expect(paths).not.toContain('lightRule');
    expect(
      changes.find((change) => change.path === 'playParams.weights.threatValue')
        ?.after,
    ).toBe(1);
  });

  it('整条门禁可运行：自对弈总分必然不通过', () => {
    const pack = createPolicyPack({ id: 'self-play' });
    const report = runGate({
      seedBase: 1,
      pairs: 1,
      candidate: pack,
      baseline: pack,
      bootstrap: 20,
      strata: [overall],
    });

    expect(report.segments).toHaveLength(1);
    expect(report.segments[0].metrics.completedPairs).toBe(1);
    expect(report.segments[0].metrics.errors).toEqual([]);
    expect(report.decision.passed).toBe(false);
    expect(report.decision.reasons.join('')).toContain('总分');
    expect(report.decision.warnings.join('')).toContain('相同');
  });
});
