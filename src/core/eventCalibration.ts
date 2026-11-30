/**
 * 稀有目标的事件级校准评估（P1 D1.6）。
 *
 * 样本级 Brier / log loss 会把同一副牌内十余手高度相关的预测当成独立样本，
 * 置信区间因此偏窄。稀有事件（满贯、全红）尤其明显：一副牌里可能只有
 * 1~2 个正例座位，却贡献 13 倍负例样本。
 *
 * 本模块把同一 `(牌副, 座位, 目标)` 的所有决策聚合为一个“事件”：
 * - 事件标签是最终事实（该座位是否满贯 / 全红）；
 * - 事件概率是该事件内全部决策概率的均值；
 * - Brier / log loss 按事件等权计算，bootstrap 重采样也以事件为单位。
 *
 * 这样得到的区间反映“换一批牌副”的波动，而不是“同一副牌里多打几手”。
 * 只做评估，不参与训练，也不改变运行时概率。
 */

import { makeRng } from './rng';
import {
  applyCalibrator,
  applyTemperatureToDistribution,
  type CalibrationSample,
  type CalibrationTarget,
  type Calibrator,
} from './probabilityCalibration';

const LOG_LOSS_EPSILON = 1e-15;

export interface EventCalibrationPoint {
  /** 事件键，通常为 `seed * 4 + seatIndex` 或 `seed:seat`。 */
  key: number | string;
  target: CalibrationTarget;
  /** 事件最终标签 0/1。 */
  label: number;
  /** 该事件包含的决策样本数。 */
  sampleCount: number;
  /** 事件内原始概率均值。 */
  rawProbability: number;
  /** 事件内校准后概率均值。 */
  calibratedProbability: number;
}

export interface EventCalibrationMetrics {
  target: CalibrationTarget;
  /** 独立事件数（牌副 × 座位）。 */
  events: number;
  /** 标签为 1 的事件数。 */
  positiveEvents: number;
  /** 参与聚合的决策样本数。 */
  samples: number;
  rawBrier: number;
  calibratedBrier: number;
  /** 用训练集事件正例率作常数预测的 Brier；未提供常数时为 0。 */
  constantBrier: number;
  rawLogLoss: number;
  calibratedLogLoss: number;
  constantLogLoss: number;
  /** calibrated − raw；负数表示校准更好。 */
  brierDelta: number;
  /** 以事件为单位的 bootstrap 95% CI。 */
  brierDeltaCi95: [number, number];
  logLossDelta: number;
  logLossDeltaCi95: [number, number];
}

export interface EventCalibrationOptions {
  target: CalibrationTarget;
  /** 单目标校准器；温度缩放会按 decision 分组后应用。 */
  calibrator?: Calibrator;
  /** 常数基线概率，通常取训练集事件正例率。 */
  constantProbability?: number;
  bootstrapIterations?: number;
  bootstrapSeed?: number;
}

export interface EventCalibrationGateThresholds {
  /** 事件级 Brier 允许的最大退化；默认 0。 */
  maxBrierDelta: number;
  /**
   * Brier 差 95% CI 的下界允许值；默认 0。
   * 下界大于 0 表示以事件为单位也显著退化，必须拒绝。
   */
  maxBrierDeltaCiLow: number;
  /** 事件级 log loss 允许的最大退化；默认 0。 */
  maxLogLossDelta: number;
  /**
   * log loss 差 95% CI 的下界允许值；默认 0。
   * 下界大于 0 表示以事件为单位也显著退化，必须拒绝。
   */
  maxLogLossDeltaCiLow: number;
  /** 最少事件数；不足时不给晋升结论。 */
  minEvents: number;
  /** 最少正例事件数；稀有目标需要足够事件才可判定。 */
  minPositiveEvents: number;
}

export const DEFAULT_EVENT_GATE_THRESHOLDS: EventCalibrationGateThresholds = {
  maxBrierDelta: 0,
  maxBrierDeltaCiLow: 0,
  maxLogLossDelta: 0,
  maxLogLossDeltaCiLow: 0,
  minEvents: 20,
  minPositiveEvents: 8,
};

export interface EventCalibrationGateDecision {
  target: CalibrationTarget;
  passed: boolean;
  reasons: string[];
  warnings: string[];
}

function clamp01(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return Math.max(0, Math.min(1, value));
}

function logLossTerm(probability: number, label: number): number {
  const p = Math.min(
    1 - LOG_LOSS_EPSILON,
    Math.max(LOG_LOSS_EPSILON, clamp01(probability)),
  );
  return label > 0 ? Math.log(p) : Math.log(1 - p);
}

/** 事件键：优先使用引擎写入的 event；否则回落到 group。 */
export function eventKeyOf(
  sample: CalibrationSample,
  index: number,
): number | string {
  if (sample.event !== undefined) return sample.event;
  if (sample.group !== undefined) return sample.group;
  return `#${index}`;
}

/**
 * 计算每个样本的校准概率。
 *
 * 温度缩放必须一次处理一次决策的四家概率；其余校准器可逐样本应用。
 * 含 0/1 硬事实或四家不齐时原样保留，与运行时一致。
 */
export function calibratedProbabilities(
  samples: CalibrationSample[],
  calibrator: Calibrator | undefined,
): number[] {
  const raw = samples.map((sample) => clamp01(sample.probability));
  if (!calibrator || calibrator.kind === 'identity') return raw;
  if (calibrator.kind !== 'temperature') {
    return raw.map((probability) => applyCalibrator(calibrator, probability));
  }

  const result = [...raw];
  const groups = new Map<string, number[]>();
  for (let index = 0; index < samples.length; index++) {
    const decision = samples[index].decision;
    if (decision === undefined) continue;
    const key = String(decision);
    const group = groups.get(key);
    if (group) group.push(index);
    else groups.set(key, [index]);
  }
  for (const indices of groups.values()) {
    if (indices.length !== 4) continue;
    const probabilities = indices.map((index) => raw[index]);
    if (probabilities.some((value) => value <= 0 || value >= 1)) continue;
    const calibrated = applyTemperatureToDistribution(
      probabilities,
      calibrator.temperature,
    );
    for (let i = 0; i < indices.length; i++) {
      result[indices[i]] = calibrated[i];
    }
  }
  return result;
}

/** 把样本聚合为事件级数据点；同一事件内标签必须一致。 */
export function collectEventPoints(
  samples: CalibrationSample[],
  options: Pick<EventCalibrationOptions, 'target' | 'calibrator'>,
): EventCalibrationPoint[] {
  const calibrated = calibratedProbabilities(samples, options.calibrator);
  const groups = new Map<
    number | string,
    {
      key: number | string;
      label: number;
      count: number;
      rawSum: number;
      calibratedSum: number;
    }
  >();

  for (let index = 0; index < samples.length; index++) {
    const sample = samples[index];
    if (sample.target !== options.target) continue;
    const key = eventKeyOf(sample, index);
    const label = sample.label > 0 ? 1 : 0;
    const group = groups.get(key);
    if (!group) {
      groups.set(key, {
        key,
        label,
        count: 1,
        rawSum: clamp01(sample.probability),
        calibratedSum: calibrated[index],
      });
      continue;
    }
    if (group.label !== label) {
      throw new Error(
        `事件级标签不一致：event=${key} target=${options.target}（同一牌副/座位/目标必须共享最终标签）`,
      );
    }
    group.count += 1;
    group.rawSum += clamp01(sample.probability);
    group.calibratedSum += calibrated[index];
  }

  const points: EventCalibrationPoint[] = [];
  for (const group of groups.values()) {
    points.push({
      key: group.key,
      target: options.target,
      label: group.label,
      sampleCount: group.count,
      rawProbability: group.rawSum / group.count,
      calibratedProbability: group.calibratedSum / group.count,
    });
  }
  points.sort((left, right) =>
    left.key < right.key ? -1 : left.key > right.key ? 1 : 0,
  );
  return points;
}

function mean(values: number[]): number {
  if (values.length === 0) return 0;
  return values.reduce((sum, value) => sum + value, 0) / values.length;
}

function bootstrapMeanCi(
  values: number[],
  iterations: number,
  seed: number,
): [number, number] {
  if (values.length === 0) return [0, 0];
  if (values.length === 1) return [values[0], values[0]];
  const rng = makeRng(seed);
  const means: number[] = new Array(iterations);
  for (let i = 0; i < iterations; i++) {
    let sum = 0;
    for (let j = 0; j < values.length; j++) {
      sum += values[Math.floor(rng() * values.length)];
    }
    means[i] = sum / values.length;
  }
  means.sort((a, b) => a - b);
  const low = means[Math.floor(0.025 * iterations)] ?? means[0];
  const high =
    means[Math.max(0, Math.ceil(0.975 * iterations) - 1)] ??
    means[means.length - 1];
  return [low, high];
}

/** 事件级 Brier / log loss 与 bootstrap CI；负差值表示校准更好。 */
export function summarizeEventCalibration(
  points: EventCalibrationPoint[],
  options: {
    target: CalibrationTarget;
    constantProbability?: number;
    bootstrapIterations?: number;
    bootstrapSeed?: number;
  },
): EventCalibrationMetrics {
  const events = points.length;
  const positives = points.filter((point) => point.label > 0).length;
  const samples = points.reduce((sum, point) => sum + point.sampleCount, 0);
  const constant = clamp01(options.constantProbability ?? 0);

  const rawBrierValues: number[] = [];
  const calibratedBrierValues: number[] = [];
  const constantBrierValues: number[] = [];
  const rawLogLossValues: number[] = [];
  const calibratedLogLossValues: number[] = [];
  const constantLogLossValues: number[] = [];
  const brierDeltas: number[] = [];
  const logLossDeltas: number[] = [];

  for (const point of points) {
    const label = point.label;
    const rawSquared = (point.rawProbability - label) ** 2;
    const calibratedSquared = (point.calibratedProbability - label) ** 2;
    const constantSquared = (constant - label) ** 2;
    rawBrierValues.push(rawSquared);
    calibratedBrierValues.push(calibratedSquared);
    constantBrierValues.push(constantSquared);
    brierDeltas.push(calibratedSquared - rawSquared);

    const rawLoss = -logLossTerm(point.rawProbability, label);
    const calibratedLoss = -logLossTerm(point.calibratedProbability, label);
    const constantLoss = -logLossTerm(constant, label);
    rawLogLossValues.push(rawLoss);
    calibratedLogLossValues.push(calibratedLoss);
    constantLogLossValues.push(constantLoss);
    logLossDeltas.push(calibratedLoss - rawLoss);
  }

  const rawBrier = mean(rawBrierValues);
  const calibratedBrier = mean(calibratedBrierValues);
  const rawLogLoss = mean(rawLogLossValues);
  const calibratedLogLoss = mean(calibratedLogLossValues);
  const bootstrapIterations = Math.max(1, options.bootstrapIterations ?? 2000);
  const bootstrapSeed = options.bootstrapSeed ?? 1;

  return {
    target: options.target,
    events,
    positiveEvents: positives,
    samples,
    rawBrier,
    calibratedBrier,
    constantBrier: mean(constantBrierValues),
    rawLogLoss,
    calibratedLogLoss,
    constantLogLoss: mean(constantLogLossValues),
    brierDelta: calibratedBrier - rawBrier,
    brierDeltaCi95: bootstrapMeanCi(
      brierDeltas,
      bootstrapIterations,
      bootstrapSeed,
    ),
    logLossDelta: calibratedLogLoss - rawLogLoss,
    logLossDeltaCi95: bootstrapMeanCi(
      logLossDeltas,
      bootstrapIterations,
      bootstrapSeed + 1,
    ),
  };
}

/** 训练集事件正例率；用于事件级常数基线。 */
export function eventPositiveRate(
  samples: CalibrationSample[],
  target: CalibrationTarget,
): number {
  const labels = new Map<number | string, number>();
  for (let index = 0; index < samples.length; index++) {
    const sample = samples[index];
    if (sample.target !== target) continue;
    labels.set(eventKeyOf(sample, index), sample.label > 0 ? 1 : 0);
  }
  if (labels.size === 0) return 0;
  let positives = 0;
  for (const label of labels.values()) positives += label;
  return positives / labels.size;
}

export function evaluateEventCalibration(
  samples: CalibrationSample[],
  options: EventCalibrationOptions,
): EventCalibrationMetrics {
  const points = collectEventPoints(samples, {
    target: options.target,
    calibrator: options.calibrator,
  });
  return summarizeEventCalibration(points, {
    target: options.target,
    constantProbability: options.constantProbability,
    bootstrapIterations: options.bootstrapIterations,
    bootstrapSeed: options.bootstrapSeed,
  });
}

/**
 * 事件级门禁：要求稀有目标在留出事件上 Brier 与 log loss 同时不退化，
 * 且均不差于常数基线。只看 Brier 会允许“把极端概率向中间拉”的校准器：
 * 平方误差下降，但对正例事件的对数似然变差。
 *
 * 注意：显著性检验以事件为单位，不能用样本级 CI 代替。
 */
export function evaluateEventCalibrationGate(
  metrics: EventCalibrationMetrics,
  options: {
    calibratorApplied: boolean;
    thresholds?: Partial<EventCalibrationGateThresholds>;
  },
): EventCalibrationGateDecision {
  const thresholds = {
    ...DEFAULT_EVENT_GATE_THRESHOLDS,
    ...options.thresholds,
  };
  const reasons: string[] = [];
  const warnings: string[] = [];

  if (metrics.events < thresholds.minEvents) {
    reasons.push(
      `事件数不足：${metrics.events} < ${thresholds.minEvents}`,
    );
  }
  if (metrics.positiveEvents < thresholds.minPositiveEvents) {
    reasons.push(
      `正例事件不足：${metrics.positiveEvents} < ${thresholds.minPositiveEvents}`,
    );
  }
  if (!options.calibratorApplied) {
    reasons.push('校准器未启用（identity 或训练/验证未改善）');
  }
  if (metrics.brierDelta > thresholds.maxBrierDelta) {
    reasons.push(
      `事件级 Brier 退化：Δ ${metrics.brierDelta.toFixed(6)} > ${thresholds.maxBrierDelta}`,
    );
  }
  if (metrics.brierDeltaCi95[0] > thresholds.maxBrierDeltaCiLow) {
    reasons.push(
      `事件级 Brier 差的 95% CI 下界 ${metrics.brierDeltaCi95[0].toFixed(6)} > ${thresholds.maxBrierDeltaCiLow}，显著退化`,
    );
  }
  if (metrics.calibratedBrier > metrics.constantBrier + thresholds.maxBrierDelta) {
    reasons.push(
      `校准后事件级 Brier ${metrics.calibratedBrier.toFixed(6)} 仍差于常数基线 ${metrics.constantBrier.toFixed(6)}`,
    );
  }
  if (metrics.brierDelta < 0 && metrics.brierDeltaCi95[1] > 0) {
    warnings.push(
      `事件级 Brier 点估计改善，但 95% CI 上界 ${metrics.brierDeltaCi95[1].toFixed(6)} 仍跨 0，证据尚不充分`,
    );
  }
  if (metrics.logLossDelta > thresholds.maxLogLossDelta) {
    reasons.push(
      `事件级 log loss 退化：Δ ${metrics.logLossDelta.toFixed(6)} > ${thresholds.maxLogLossDelta}（Brier 改善不代表概率分布全面更准）`,
    );
  }
  if (metrics.logLossDeltaCi95[0] > thresholds.maxLogLossDeltaCiLow) {
    reasons.push(
      `事件级 log loss 差的 95% CI 下界 ${metrics.logLossDeltaCi95[0].toFixed(6)} > ${thresholds.maxLogLossDeltaCiLow}，显著退化`,
    );
  }
  if (
    metrics.calibratedLogLoss >
    metrics.constantLogLoss + thresholds.maxLogLossDelta
  ) {
    reasons.push(
      `校准后事件级 log loss ${metrics.calibratedLogLoss.toFixed(6)} 仍差于常数基线 ${metrics.constantLogLoss.toFixed(6)}`,
    );
  }
  if (metrics.logLossDelta < 0 && metrics.logLossDeltaCi95[1] > 0) {
    warnings.push(
      `事件级 log loss 点估计改善，但 95% CI 上界 ${metrics.logLossDeltaCi95[1].toFixed(6)} 仍跨 0，证据尚不充分`,
    );
  }

  return {
    target: metrics.target,
    passed: reasons.length === 0,
    reasons,
    warnings,
  };
}
