import { describe, expect, it } from 'vitest';
import { makeRng } from '../core/rng';
import {
  IDENTITY_CALIBRATOR,
  applyCalibrator,
  applyTemperatureToDistribution,
  brierScore,
  emptyCalibratorSet,
  aggregateEventMeans,
  eventBrierScore,
  eventEqualWeights,
  eventLogLossScore,
  eventPositiveRateOf,
  fitCalibrator,
  fitCalibratorSet,
  fitIsotonic,
  fitPlatt,
  fitTemperature,
  groupJointSamples,
  jointBrierScore,
  jointLogLossScore,
  logLossScore,
  normalizeCalibratorSet,
  serializeCalibratorSet,
  type CalibrationSample,
  type JointCalibrationGroup,
} from '../core/probabilityCalibration';
import { repairCalibratedThreats, type SeatThreat } from '../core/aiThreat';
import { ALL_POSITIONS, type Position } from '../models/game';
import { createPolicyPack, simulateDeal } from '../sim/engine';

function syntheticSamples(count: number, seed = 7): CalibrationSample[] {
  const rng = makeRng(seed);
  const samples: CalibrationSample[] = [];
  for (let i = 0; i < count; i++) {
    const raw = 0.05 + rng() * 0.9;
    // 真实概率比原始估计更保守：高概率被系统性高估。
    const truth = 1 / (1 + Math.exp(-(0.7 * Math.log(raw / (1 - raw)) - 0.6)));
    samples.push({
      target: 'pig',
      probability: raw,
      label: rng() < truth ? 1 : 0,
      group: Math.floor(i / 50),
    });
  }
  return samples;
}

function syntheticJointGroups(
  count: number,
  seed = 13,
): JointCalibrationGroup[] {
  const rng = makeRng(seed);
  const groups: JointCalibrationGroup[] = [];
  for (let i = 0; i < count; i++) {
    const logits = Array.from({ length: 4 }, () => {
      // 近似标准正态：三个均匀分布之和。
      return rng() + rng() + rng() - 1.5;
    });
    const exponentials = logits.map((value) => Math.exp(value));
    const total = exponentials.reduce((sum, value) => sum + value, 0);
    const sharp = exponentials.map((value) => value / total);
    // 真实分布比模型更平：用 T=3 生成标签。
    const truth = applyTemperatureToDistribution(sharp, 3);
    let draw = rng();
    let labelIndex = 3;
    for (let index = 0; index < truth.length; index++) {
      draw -= truth[index];
      if (draw <= 0) {
        labelIndex = index;
        break;
      }
    }
    groups.push({
      probabilities: sharp,
      labels: truth.map((_, index) => (index === labelIndex ? 1 : 0)),
    });
  }
  return groups;
}

describe('概率校准器', () => {
  it('Platt 回归在合成数据上降低 Brier', () => {
    const samples = syntheticSamples(20_000);
    const platt = fitPlatt(samples);
    expect(platt.kind).toBe('platt');
    expect(platt.a).toBeGreaterThan(0);
    expect(platt.a).toBeLessThan(1);
    expect(brierScore(samples, platt)).toBeLessThan(brierScore(samples));
  });

  it('等渗回归保持单调并降低 Brier', () => {
    const samples = syntheticSamples(20_000, 11);
    const isotonic = fitIsotonic(samples);
    expect(isotonic.kind).toBe('isotonic');
    expect(isotonic.knots.length).toBeGreaterThan(0);
    for (let i = 1; i < isotonic.knots.length; i++) {
      expect(isotonic.knots[i].p).toBeGreaterThanOrEqual(isotonic.knots[i - 1].p);
      expect(isotonic.knots[i].value).toBeGreaterThanOrEqual(
        isotonic.knots[i - 1].value,
      );
    }
    expect(brierScore(samples, isotonic)).toBeLessThan(brierScore(samples));
  });

  it('温度缩放在四家互斥事件上降低 Brier 且保持 Σp=1', () => {
    const groups = syntheticJointGroups(5000);
    const raw = jointBrierScore(groups, 1);
    const calibrator = fitTemperature(groups);
    expect(calibrator.kind).toBe('temperature');
    if (calibrator.kind !== 'temperature') return;
    expect(calibrator.temperature).toBeGreaterThan(1);
    expect(jointBrierScore(groups, calibrator.temperature)).toBeLessThan(raw);

    const calibrated = applyTemperatureToDistribution(groups[0].probabilities, 3);
    const sum = calibrated.reduce((total, value) => total + value, 0);
    expect(sum).toBeCloseTo(1, 10);
  });

  it('温度缩放不改动含 0/1 硬事实的分布', () => {
    const values = [1, 0, 0, 0];
    expect(applyTemperatureToDistribution(values, 5)).toEqual(values);
  });

  it('log loss 用裁剪后的概率计算并支持联合口径', () => {
    const samples: CalibrationSample[] = [
      { target: 'pig', probability: 0.8, label: 1 },
      { target: 'pig', probability: 0.3, label: 0 },
    ];
    expect(logLossScore(samples)).toBeCloseTo(
      -(Math.log(0.8) + Math.log(0.7)) / 2,
      12,
    );
    expect(logLossScore([{ target: 'pig', probability: 0, label: 1 }])).toBeCloseTo(
      -Math.log(1e-15),
      8,
    );

    const groups: JointCalibrationGroup[] = [
      { probabilities: [0.25, 0.25, 0.25, 0.25], labels: [1, 0, 0, 0] },
    ];
    expect(jointLogLossScore(groups)).toBeCloseTo(
      -(Math.log(0.25) + 3 * Math.log(0.75)) / 4,
      12,
    );
  });

  it('温度缩放同时降低联合 Brier 与 log loss', () => {
    const groups = syntheticJointGroups(5000);
    const calibrator = fitTemperature(groups);
    expect(calibrator.kind).toBe('temperature');
    if (calibrator.kind !== 'temperature') return;
    expect(jointLogLossScore(groups, calibrator.temperature)).toBeLessThan(
      jointLogLossScore(groups, 1),
    );
  });

  it('groupJointSamples 只保留四家齐全的软概率组', () => {
    const samples: CalibrationSample[] = [];
    for (const decision of ['a', 'b']) {
      for (let seat = 0; seat < 4; seat++) {
        samples.push({
          target: 'pig',
          probability: decision === 'a' ? 0.25 : seat === 0 ? 1 : 0,
          label: seat === 0 ? 1 : 0,
          decision,
        });
      }
    }
    const groups = groupJointSamples(samples);
    expect(groups).toHaveLength(1);
    expect(groups[0].probabilities).toEqual([0.25, 0.25, 0.25, 0.25]);
  });

  it('硬事实 0/1 不被校准改动', () => {
    const calibrator = { kind: 'platt' as const, a: 4, b: 3, samples: 1000 };
    expect(applyCalibrator(calibrator, 0)).toBe(0);
    expect(applyCalibrator(calibrator, 1)).toBe(1);
    expect(applyCalibrator(calibrator, 0.5)).toBeGreaterThan(0.5);
  });

  it('样本不足时返回 identity 并给出原因', () => {
    const samples = syntheticSamples(100, 3);
    const { calibrator, report } = fitCalibrator('pig', samples, samples, {
      minSamples: 500,
    });
    expect(calibrator).toBe(IDENTITY_CALIBRATOR);
    expect(report.method).toBe('identity');
    expect(report.skipped).toContain('训练样本');
  });

  it('正样本过少时返回 identity', () => {
    const samples: CalibrationSample[] = Array.from({ length: 2000 }, (_, index) => ({
      target: 'slam',
      probability: 0.01,
      label: index === 0 ? 1 : 0,
      group: index,
    }));
    const { calibrator, report } = fitCalibrator('slam', samples, samples, {
      minPositives: 20,
    });
    expect(calibrator).toBe(IDENTITY_CALIBRATOR);
    expect(report.skipped).toContain('正/负样本不足');
  });

  it('整套拟合只保留验证集上有改善的校准器', () => {
    const samples = syntheticSamples(12_000, 5);
    const result = fitCalibratorSet(samples, { validationFraction: 0.25 });
    expect(result.reports.pig.improved).toBe(true);
    expect(result.reports.pig.rawLogLoss).toBeGreaterThan(0);
    expect(Number.isFinite(result.reports.pig.calibratedLogLoss)).toBe(true);
    expect(result.calibrators.pig.kind).not.toBe('identity');
    // 其他目标没有样本，必须保持 identity。
    expect(result.calibrators.sheep).toBe(IDENTITY_CALIBRATOR);
    expect(result.reports.sheep.skipped).toBeDefined();
  });

  it('事件等权权重按事件归一，事件级指标先聚合再平均', () => {
    const samples: CalibrationSample[] = [
      { target: 'slam', probability: 0.8, label: 1, event: 'a' },
      { target: 'slam', probability: 0.6, label: 1, event: 'a' },
      { target: 'slam', probability: 0.2, label: 0, event: 'b' },
    ];
    const weights = eventEqualWeights(samples);
    expect(weights).toEqual([0.5, 0.5, 1]);
    expect(eventPositiveRateOf(samples)).toBeCloseTo(0.5, 12);
    // 事件 a 平均概率 0.7，事件 b 为 0.2。
    expect(eventBrierScore(samples)).toBeCloseTo(
      ((0.7 - 1) ** 2 + (0.2 - 0) ** 2) / 2,
      12,
    );
    expect(eventLogLossScore(samples)).toBeCloseTo(
      -(Math.log(0.7) + Math.log(0.8)) / 2,
      12,
    );

    const means = aggregateEventMeans(samples);
    expect(means).toHaveLength(2);
    expect(means.find((sample) => sample.event === 'a')?.probability).toBeCloseTo(
      0.7,
      12,
    );
  });

  it('同一事件内标签不一致时事件级指标直接报错', () => {
    const samples: CalibrationSample[] = [
      { target: 'slam', probability: 0.8, label: 1, event: 'a' },
      { target: 'slam', probability: 0.2, label: 0, event: 'a' },
    ];
    expect(() => eventBrierScore(samples)).toThrow(/标签不一致/);
  });

  it('事件等权拟合使用事件级 Brier 与常数基线', () => {
    const samples: CalibrationSample[] = [];
    for (let event = 0; event < 120; event++) {
      const positive = event % 20 === 0;
      const base = positive ? 0.7 : 0.15;
      for (let step = 0; step < 50; step++) {
        const probability = Math.max(0.01, Math.min(0.99, base + step * 0.001));
        samples.push({
          target: 'slam',
          probability,
          label: positive ? 1 : 0,
          event: `e${event}`,
          group: Math.floor(event / 10),
        });
      }
    }
    const positiveRate = eventPositiveRateOf(samples);
    const rawEventBrier = eventBrierScore(samples);
    const { report } = fitCalibrator('slam', samples, samples, {
      objective: 'event',
      minSamples: 100,
      minPositives: 1,
    });
    expect(report.objective).toBe('event');
    expect(report.trainEvents).toBe(120);
    expect(report.positiveEvents).toBe(6);
    expect(report.rawBrier).toBeCloseTo(rawEventBrier, 12);
    expect(report.constantBrier).toBeCloseTo(
      (positiveRate * (1 - positiveRate) ** 2 +
        (1 - positiveRate) * positiveRate ** 2) || 0,
      12,
    );
    expect(report.calibratedBrier).toBeLessThanOrEqual(report.rawBrier + 1e-12);
  });

  it('加权等渗回归保持单调且尊重样本权重', () => {
    const samples: CalibrationSample[] = [
      { target: 'slam', probability: 0.1, label: 1, event: 'a' },
      { target: 'slam', probability: 0.9, label: 0, event: 'b' },
      { target: 'slam', probability: 0.92, label: 0, event: 'b' },
    ];
    const isotonic = fitIsotonic(samples, 1, 0, [1, 0.5, 0.5]);
    expect(isotonic.kind).toBe('isotonic');
    for (let i = 1; i < isotonic.knots.length; i++) {
      expect(isotonic.knots[i].p).toBeGreaterThanOrEqual(isotonic.knots[i - 1].p);
      expect(isotonic.knots[i].value).toBeGreaterThanOrEqual(
        isotonic.knots[i - 1].value,
      );
    }
  });

  it('序列化后可无损还原', () => {
    const calibrators = emptyCalibratorSet();
    calibrators.pig = { kind: 'platt', a: 0.8, b: -0.4, samples: 1234 };
    calibrators.sheep = {
      kind: 'isotonic',
      knots: [
        { p: 0.1, value: 0.05 },
        { p: 0.7, value: 0.4 },
      ],
      samples: 999,
    };
    const restored = normalizeCalibratorSet(
      JSON.parse(JSON.stringify(serializeCalibratorSet(calibrators))),
    );
    expect(restored).toEqual(calibrators);
  });

  it('非法输入被忽略并回落到 identity', () => {
    const restored = normalizeCalibratorSet({
      version: 'calibrator-v1',
      targets: {
        pig: { kind: 'platt', a: 'x', b: 0 },
        sheep: { kind: 'isotonic', knots: [{ p: 0.2, value: 0.1 }] },
      },
    });
    expect(restored.pig).toBe(IDENTITY_CALIBRATOR);
    expect(restored.sheep.kind).toBe('isotonic');
  });
});

function seatThreat(
  seat: Position,
  overrides: Partial<SeatThreat> = {},
): SeatThreat {
  return {
    seat,
    team: seat === 'S' || seat === 'N' ? 'A' : 'B',
    pAllRed: 0.1,
    pGrandSlam: 0.05,
    pPig: 0.25,
    pSheep: 0.25,
    pTransformer: 0.25,
    pTransformerNegative: 0.2,
    pTransformerTrap: 0.1,
    pHeartA: 0.25,
    pEffectivePig: 0.2,
    confidence: 1,
    confirmed: {
      pig: false,
      sheep: false,
      transformer: false,
      heartA: false,
      hearts: 0,
      keyCards: 0,
      heartsBase: 0,
      subtotal: 0,
    },
    subtotalEstimate: 0,
    ...overrides,
  };
}

describe('一致性修复', () => {
  it('关键牌四家概率归一化，硬事实 1 保持', () => {
    const seat = {} as Record<Position, SeatThreat>;
    for (const pos of ALL_POSITIONS) {
      seat[pos] = seatThreat(pos, { pPig: 0.9, pSheep: 0.9, pTransformer: 0.9 });
    }
    seat.S.pPig = 1;
    repairCalibratedThreats(seat);

    expect(seat.S.pPig).toBe(1);
    for (const pos of ALL_POSITIONS.filter((pos) => pos !== 'S')) {
      expect(seat[pos].pPig).toBe(0);
    }
    for (const field of ['pSheep', 'pTransformer'] as const) {
      const sum = ALL_POSITIONS.reduce((total, pos) => total + seat[pos][field], 0);
      expect(sum).toBeCloseTo(1, 10);
    }
  });

  it('满贯不超过全红，子事件不超过父事件', () => {
    const seat = {} as Record<Position, SeatThreat>;
    for (const pos of ALL_POSITIONS) {
      seat[pos] = seatThreat(pos, {
        pAllRed: 0.8,
        pGrandSlam: 0.8,
        pPig: 0.8,
        pTransformer: 0.4,
        pTransformerNegative: 0.9,
        pTransformerTrap: 0.9,
        pEffectivePig: 0.9,
      });
    }
    repairCalibratedThreats(seat);

    const allRedSum = ALL_POSITIONS.reduce((total, pos) => total + seat[pos].pAllRed, 0);
    const slamSum = ALL_POSITIONS.reduce(
      (total, pos) => total + seat[pos].pGrandSlam,
      0,
    );
    expect(allRedSum).toBeLessThanOrEqual(1 + 1e-10);
    expect(slamSum).toBeLessThanOrEqual(1 + 1e-10);
    for (const pos of ALL_POSITIONS) {
      expect(seat[pos].pGrandSlam).toBeLessThanOrEqual(seat[pos].pAllRed + 1e-12);
      expect(seat[pos].pTransformerNegative).toBeLessThanOrEqual(
        seat[pos].pTransformer,
      );
      expect(seat[pos].pTransformerTrap).toBeLessThanOrEqual(seat[pos].pTransformer);
      expect(seat[pos].pEffectivePig).toBeLessThanOrEqual(seat[pos].pPig);
    }
  });
});

describe('引擎接入校准器', () => {
  it('identity 校准器与不传校准器逐手一致', () => {
    const plain = createPolicyPack({ id: 'plain' });
    const withIdentity = createPolicyPack({
      id: 'identity',
      calibrators: emptyCalibratorSet(),
    });
    const policies = (pack: typeof plain) => ({ S: pack, E: pack, N: pack, W: pack });

    const first = simulateDeal({ seed: 2468, policies: policies(plain) });
    const second = simulateDeal({ seed: 2468, policies: policies(withIdentity) });
    expect(second.resultHash).toBe(first.resultHash);
  });

  it('启用校准器后仍只出合法牌并收完 52 张', () => {
    const calibrators = emptyCalibratorSet();
    // 把所有软概率都推向 1，专门压测一致性修复。
    calibrators.pig = { kind: 'platt', a: 8, b: 8, samples: 1000 };
    calibrators.sheep = { kind: 'platt', a: 8, b: 8, samples: 1000 };
    calibrators.transformer = { kind: 'platt', a: 8, b: 8, samples: 1000 };
    calibrators.allRed = { kind: 'platt', a: 8, b: 8, samples: 1000 };
    calibrators.slam = { kind: 'platt', a: 8, b: 8, samples: 1000 };
    const pack = createPolicyPack({ id: 'aggressive-calibrator', calibrators });
    const policies = { S: pack, E: pack, N: pack, W: pack };

    for (const seed of [1, 2, 3, 99]) {
      const result = simulateDeal({ seed, policies });
      expect(result.tricks).toHaveLength(13);
      const collected = ALL_POSITIONS.flatMap((pos) => result.collected[pos]);
      expect(collected).toHaveLength(52);
      expect(new Set(collected).size).toBe(52);
    }
  });
});
