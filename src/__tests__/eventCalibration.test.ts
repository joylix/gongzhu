import { describe, expect, it } from 'vitest';
import {
  DEFAULT_EVENT_GATE_THRESHOLDS,
  calibratedProbabilities,
  collectEventPoints,
  evaluateEventCalibration,
  evaluateEventCalibrationGate,
  eventPositiveRate,
  summarizeEventCalibration,
  type EventCalibrationMetrics,
  type EventCalibrationPoint,
} from '../core/eventCalibration';
import {
  emptyCalibratorSet,
  type CalibrationSample,
} from '../core/probabilityCalibration';
import { ALL_POSITIONS } from '../models/game';
import { createPolicyPack, simulateDeal } from '../sim/engine';

function metrics(
  overrides: Partial<EventCalibrationMetrics> = {},
): EventCalibrationMetrics {
  return {
    target: 'slam',
    events: 100,
    positiveEvents: 20,
    samples: 1300,
    rawBrier: 0.01,
    calibratedBrier: 0.009,
    constantBrier: 0.02,
    rawLogLoss: 0.05,
    calibratedLogLoss: 0.045,
    constantLogLoss: 0.08,
    brierDelta: -0.001,
    brierDeltaCi95: [-0.002, -0.0001],
    logLossDelta: -0.005,
    logLossDeltaCi95: [-0.01, -0.001],
    ...overrides,
  };
}

function sample(
  event: string,
  probability: number,
  label: number,
  extra: Partial<CalibrationSample> = {},
): CalibrationSample {
  return {
    target: 'slam',
    probability,
    label,
    group: event,
    event,
    ...extra,
  };
}

/** 构造 24 个事件：前 8 个正例，后 16 个负例。每个事件 13 个样本。 */
function syntheticEvents(seed = 1): CalibrationSample[] {
  const samples: CalibrationSample[] = [];
  for (let event = 0; event < 24; event++) {
    const label = event < 8 ? 1 : 0;
    for (let i = 0; i < 13; i++) {
      // 正例事件概率更高；加入少量噪声。
      const base = label ? 0.55 : 0.08;
      const noise = ((event * 13 + i + seed) % 7) * 0.005;
      samples.push(sample(`e${event}`, base + noise, label));
    }
  }
  return samples;
}

describe('事件级校准', () => {
  it('同一牌副/座位的多个决策只计为一个事件', () => {
    const samples = syntheticEvents();
    const points = collectEventPoints(samples, { target: 'slam' });
    expect(points).toHaveLength(24);
    expect(points.every((point) => point.sampleCount === 13)).toBe(true);
    expect(points.filter((point) => point.label === 1)).toHaveLength(8);
    // 事件概率是事件内样本概率的均值。
    const first = points.find((point) => point.key === 'e0');
    expect(first?.rawProbability).toBeGreaterThanOrEqual(0.55);
    expect(first?.rawProbability).toBeLessThan(0.6);
  });

  it('事件级 Brier 按事件等权，而不是按样本次数加权', () => {
    const points: EventCalibrationPoint[] = [
      {
        key: 'a',
        target: 'slam',
        label: 1,
        sampleCount: 100,
        rawProbability: 0.5,
        calibratedProbability: 0.5,
      },
      {
        key: 'b',
        target: 'slam',
        label: 0,
        sampleCount: 1,
        rawProbability: 0.5,
        calibratedProbability: 0.5,
      },
    ];
    const report = summarizeEventCalibration(points, {
      target: 'slam',
      bootstrapIterations: 50,
    });
    expect(report.events).toBe(2);
    expect(report.samples).toBe(101);
    expect(report.rawBrier).toBeCloseTo(0.25, 12);
    expect(report.brierDelta).toBe(0);
    expect(report.brierDeltaCi95).toEqual([0, 0]);
  });

  it('bootstrap 以事件为单位且结果可复现', () => {
    const samples = syntheticEvents(3);
    const first = evaluateEventCalibration(samples, {
      target: 'slam',
      bootstrapIterations: 500,
      bootstrapSeed: 7,
    });
    const second = evaluateEventCalibration(samples, {
      target: 'slam',
      bootstrapIterations: 500,
      bootstrapSeed: 7,
    });
    expect(first).toEqual(second);
    expect(first.brierDeltaCi95[0]).toBeLessThanOrEqual(first.brierDelta);
    expect(first.brierDeltaCi95[1]).toBeGreaterThanOrEqual(first.brierDelta);
    expect(first.logLossDeltaCi95[0]).toBeLessThanOrEqual(first.logLossDelta);
    expect(first.logLossDeltaCi95[1]).toBeGreaterThanOrEqual(first.logLossDelta);
  });

  it('温度缩放按一次决策的四家分组应用', () => {
    const samples: CalibrationSample[] = [];
    for (let seat = 0; seat < 4; seat++) {
      samples.push({
        target: 'pig',
        probability: 0.4,
        label: seat === 0 ? 1 : 0,
        event: `e${seat}`,
        decision: 'd1',
      });
    }
    const calibrated = calibratedProbabilities(samples, {
      kind: 'temperature',
      temperature: 2,
      samples: 4,
    });
    // 四家相同输入温度缩放后仍为 1/4。
    for (const value of calibrated) expect(value).toBeCloseTo(0.25, 12);
  });

  it('含 0/1 硬事实的决策组不被温度缩放改动', () => {
    const samples: CalibrationSample[] = [];
    for (let seat = 0; seat < 4; seat++) {
      samples.push({
        target: 'pig',
        probability: seat === 0 ? 1 : 0,
        label: seat === 0 ? 1 : 0,
        event: `e${seat}`,
        decision: 'd1',
      });
    }
    const calibrated = calibratedProbabilities(samples, {
      kind: 'temperature',
      temperature: 2,
      samples: 4,
    });
    expect(calibrated).toEqual([1, 0, 0, 0]);
  });

  it('同一事件内标签不一致时拒绝静默聚合', () => {
    const samples = [sample('e1', 0.2, 1), sample('e1', 0.2, 0)];
    expect(() => collectEventPoints(samples, { target: 'slam' })).toThrow(
      /标签不一致/,
    );
  });

  it('事件正例率按事件而不是样本统计', () => {
    expect(eventPositiveRate(syntheticEvents(), 'slam')).toBeCloseTo(8 / 24, 12);
    expect(eventPositiveRate([], 'slam')).toBe(0);
  });

  it('校准改善时门禁通过，退化或 identity 时失败', () => {
    const samples = syntheticEvents();
    const improving = evaluateEventCalibration(samples, {
      target: 'slam',
      calibrator: { kind: 'platt', a: 3, b: 0, samples: 1000 },
      constantProbability: 8 / 24,
      bootstrapIterations: 500,
    });
    const pass = evaluateEventCalibrationGate(improving, {
      calibratorApplied: true,
    });
    expect(pass.passed).toBe(true);

    const identity = evaluateEventCalibration(samples, {
      target: 'slam',
      constantProbability: 8 / 24,
      bootstrapIterations: 500,
    });
    const identityDecision = evaluateEventCalibrationGate(identity, {
      calibratorApplied: false,
    });
    expect(identityDecision.passed).toBe(false);
    expect(identityDecision.reasons.join(' ')).toContain('identity');

    const worsening = evaluateEventCalibration(samples, {
      target: 'slam',
      calibrator: { kind: 'platt', a: 0.5, b: 0, samples: 1000 },
      constantProbability: 8 / 24,
      bootstrapIterations: 500,
    });
    const fail = evaluateEventCalibrationGate(worsening, {
      calibratorApplied: true,
    });
    expect(fail.passed).toBe(false);
  });

  it('Brier 改善但 log loss 显著退化时门禁拒绝', () => {
    const decision = evaluateEventCalibrationGate(
      metrics({
        brierDelta: -0.0002029,
        brierDeltaCi95: [-0.0004021, -0.0000049],
        logLossDelta: 0.001942,
        logLossDeltaCi95: [0.001195, 0.002701],
        calibratedLogLoss: 0.018265,
        constantLogLoss: 0.073960,
      }),
      { calibratorApplied: true },
    );
    expect(decision.passed).toBe(false);
    expect(decision.reasons.join(' ')).toContain('log loss 退化');
    expect(decision.reasons.join(' ')).toContain('log loss 差的 95% CI 下界');
  });

  it('log loss 点估计改善但 CI 跨 0 时只警告', () => {
    const decision = evaluateEventCalibrationGate(
      metrics({
        logLossDelta: -0.000072,
        logLossDeltaCi95: [-0.000286, 0.000207],
        calibratedLogLoss: 0.004775,
        constantLogLoss: 0.016341,
      }),
      { calibratorApplied: true },
    );
    expect(decision.passed).toBe(true);
    expect(decision.warnings.join(' ')).toContain('log loss 点估计改善');
  });

  it('校准后 log loss 仍差于常数基线时门禁拒绝', () => {
    const decision = evaluateEventCalibrationGate(
      metrics({
        rawLogLoss: 0.3,
        calibratedLogLoss: 0.2,
        constantLogLoss: 0.1,
        logLossDelta: -0.1,
        logLossDeltaCi95: [-0.2, -0.01],
      }),
      { calibratorApplied: true },
    );
    expect(decision.passed).toBe(false);
    expect(decision.reasons.join(' ')).toContain('仍差于常数基线');
  });

  it('显式放宽 log loss 容忍度后允许小幅退化', () => {
    const strict = evaluateEventCalibrationGate(
      metrics({
        logLossDelta: 0.0005,
        logLossDeltaCi95: [-0.0001, 0.001],
      }),
      { calibratorApplied: true },
    );
    expect(strict.passed).toBe(false);

    const relaxed = evaluateEventCalibrationGate(
      metrics({
        logLossDelta: 0.0005,
        logLossDeltaCi95: [-0.0001, 0.001],
      }),
      {
        calibratorApplied: true,
        thresholds: { maxLogLossDelta: 0.001 },
      },
    );
    expect(relaxed.passed).toBe(true);
  });

  it('事件数或正例不足时门禁拒绝给结论', () => {
    const metrics = evaluateEventCalibration(syntheticEvents().slice(0, 13), {
      target: 'slam',
      bootstrapIterations: 100,
    });
    const decision = evaluateEventCalibrationGate(metrics, {
      calibratorApplied: true,
      thresholds: {
        ...DEFAULT_EVENT_GATE_THRESHOLDS,
        minEvents: 20,
        minPositiveEvents: 8,
      },
    });
    expect(decision.passed).toBe(false);
    expect(decision.reasons.join(' ')).toContain('事件数不足');
  });

  it('引擎输出的事件键覆盖四家且每事件 52 个样本', () => {
    const pack = createPolicyPack({ id: 'event-key' });
    const policies = { S: pack, E: pack, N: pack, W: pack };
    const result = simulateDeal({
      seed: 20261130,
      policies,
      collectCalibration: true,
      collectCalibrationSamples: true,
    });
    const samples = result.calibrationSamples ?? [];
    expect(samples.length).toBeGreaterThan(0);
    const expectedKeys = new Set(
      ALL_POSITIONS.map((_, index) => 20261130 * 4 + index),
    );
    for (const target of ['slam', 'allRed'] as const) {
      const points = collectEventPoints(samples, { target });
      expect(points).toHaveLength(4);
      expect(points.map((point) => point.sampleCount)).toEqual([52, 52, 52, 52]);
      for (const point of points) {
        expect(expectedKeys.has(point.key as number)).toBe(true);
      }
    }
    // 事件键必须唯一对应座位，不能把四家并成一个事件。
    for (const point of collectEventPoints(samples, { target: 'slam' })) {
      expect(expectedKeys.has(point.key as number)).toBe(true);
    }
  });

  it('整套 identity 校准器在引擎上不改变事件级概率', () => {
    const pack = createPolicyPack({
      id: 'identity-event',
      calibrators: emptyCalibratorSet(),
    });
    const policies = { S: pack, E: pack, N: pack, W: pack };
    const result = simulateDeal({
      seed: 314159,
      policies,
      collectCalibration: true,
      collectCalibrationSamples: true,
    });
    const samples = result.calibrationSamples ?? [];
    for (const target of ['slam', 'allRed'] as const) {
      const raw = collectEventPoints(samples, { target });
      const identity = collectEventPoints(samples, {
        target,
        calibrator: emptyCalibratorSet()[target],
      });
      expect(identity.map((point) => point.calibratedProbability)).toEqual(
        raw.map((point) => point.rawProbability),
      );
    }
  });
});
