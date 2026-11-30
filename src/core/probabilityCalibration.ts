/**
 * 概率校准器。
 *
 * `aiThreat` 输出的是解析近似概率，未经过真实结果校准。本模块提供
 * 两种轻量校准器（Platt / 等渗）以及训练、序列化、应用工具。
 *
 * 约束：
 * - 只校准 0 < p < 1 的软概率；0/1 硬事实原样保留。
 * - 样本不足或验证集上没有改善时返回 identity，宁可不校准。
 * - 训练数据必须按副分组切分，避免同一副牌同时进入训练与验证。
 */

export type CalibrationTarget = 'allRed' | 'slam' | 'pig' | 'sheep' | 'transformer';

export const CALIBRATION_TARGETS: readonly CalibrationTarget[] = [
  'allRed',
  'slam',
  'pig',
  'sheep',
  'transformer',
];

export const CALIBRATION_VERSION = 'calibrator-v1';

export interface CalibrationSample {
  target: CalibrationTarget;
  probability: number;
  label: number;
  /** 分组键（通常是一副牌或一对种子），切分时必须整组进入同一侧。 */
  group?: number | string;
  /**
   * 事件键，通常为 `seed:seat`。同一事件内标签相同，用于事件级校准评估。
   * 未提供时评估器回落到 `group`。
   */
  event?: number | string;
  /** 同一次决策内四家样本共享的键；用于联合校准（温度缩放）。 */
  decision?: number | string;
}

export interface IdentityCalibrator {
  kind: 'identity';
  samples: 0;
}

export interface PlattCalibrator {
  kind: 'platt';
  /** logit(p) 的斜率。 */
  a: number;
  /** logit(p) 的截距。 */
  b: number;
  samples: number;
}

export interface IsotonicKnot {
  /** 原始概率。 */
  p: number;
  /** 校准后的经验频率。 */
  value: number;
}

export interface IsotonicCalibrator {
  kind: 'isotonic';
  /** 按 p 升序的折点；区间内线性插值，区间外取端点值。 */
  knots: IsotonicKnot[];
  samples: number;
}

export type Calibrator =
  | IdentityCalibrator
  | PlattCalibrator
  | IsotonicCalibrator
  | TemperatureCalibrator;

/**
 * 四家互斥事件的联合校准：p' = softmax(log(p) / T)。
 *
 * 单独校准四家的边际概率后再归一化会互相抵消，温度缩放能同时
 * 降低过度自信并保持 Σp=1。只适用于猪/羊/变压器这类“必有一家收到”的事件。
 */
export interface TemperatureCalibrator {
  kind: 'temperature';
  temperature: number;
  samples: number;
}

export interface JointCalibrationGroup {
  probabilities: number[];
  labels: number[];
}

export type CalibratorSet = Record<CalibrationTarget, Calibrator>;

export type FitMethod = 'auto' | 'platt' | 'isotonic';

/**
 * 拟合与模型选择的口径。
 *
 * - `sample`：每个决策样本等权，沿用历史行为；
 * - `event`：同一 `(牌副, 座位, 目标)` 只算一个事件，先把事件内样本折叠成
 *   一个概率均值观测，再拟合与选择；Brier / log loss 同样按事件等权。
 *
 * 稀有事件的样本高度相关，样本级口径会被“同一副牌多打几手”放大。
 */
export type CalibrationObjective = 'sample' | 'event';

export interface FitOptions {
  method?: FitMethod;
  /** 拟合与选择口径；默认 `sample`，保持既有行为。 */
  objective?: CalibrationObjective;
  /** 少于该训练样本数时保持 identity。 */
  minSamples?: number;
  /** 正负样本各自的最少数量，避免退化校准。 */
  minPositives?: number;
  minNegatives?: number;
  /** 验证集比例；0 表示不切分、直接用训练集选择方法。 */
  validationFraction?: number;
  /** Platt 回归的 L2 正则，防止极端斜率。 */
  l2?: number;
}

export interface CalibrationFitReport {
  target: CalibrationTarget;
  method: Calibrator['kind'];
  /** 本次拟合与选择使用的口径。 */
  objective: CalibrationObjective;
  trainCount: number;
  validationCount: number;
  /** 事件目标下的训练事件数；样本目标下省略。 */
  trainEvents?: number;
  /** 事件目标下的正例事件数。 */
  positiveEvents?: number;
  positives: number;
  /** 未校准概率在验证集上的 Brier；无验证集时为训练集。 */
  rawBrier: number;
  /** 用训练集正例率作为常数预测时的 Brier，作为最低基线。 */
  constantBrier: number;
  /** 选中校准器在同一集合上的 Brier。 */
  calibratedBrier: number;
  /** 未校准概率在同一集合上的 log loss。 */
  rawLogLoss: number;
  /** 用训练集正例率作为常数预测时的 log loss。 */
  constantLogLoss: number;
  /** 选中校准器在同一集合上的 log loss。 */
  calibratedLogLoss: number;
  /** 各候选方法在验证集（无验证集时训练集）上的 Brier，用于诊断目标错配。 */
  candidateBrier?: Record<string, number>;
  /** 各候选方法在训练集上的 Brier。 */
  trainCandidateBrier?: Record<string, number>;
  improved: boolean;
  /** 因样本不足或退化而未启用校准的原因。 */
  skipped?: string;
}

export interface CalibrationFitResult {
  calibrators: CalibratorSet;
  reports: Record<CalibrationTarget, CalibrationFitReport>;
}

export const IDENTITY_CALIBRATOR: IdentityCalibrator = Object.freeze({
  kind: 'identity',
  samples: 0,
});

export function emptyCalibratorSet(): CalibratorSet {
  return {
    allRed: IDENTITY_CALIBRATOR,
    slam: IDENTITY_CALIBRATOR,
    pig: IDENTITY_CALIBRATOR,
    sheep: IDENTITY_CALIBRATOR,
    transformer: IDENTITY_CALIBRATOR,
  };
}

function clamp01(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return Math.max(0, Math.min(1, value));
}

function logit(probability: number, epsilon = 1e-3): number {
  const p = Math.max(epsilon, Math.min(1 - epsilon, probability));
  return Math.log(p / (1 - p));
}

function sigmoid(value: number): number {
  if (value >= 0) {
    const z = Math.exp(-value);
    return 1 / (1 + z);
  }
  const z = Math.exp(value);
  return z / (1 + z);
}

/** 应用单个校准器；0/1 硬事实不参与校准。 */
export function applyCalibrator(calibrator: Calibrator, probability: number): number {
  const p = clamp01(probability);
  if (p <= 0 || p >= 1) return p;
  if (calibrator.kind === 'identity') return p;
  if (calibrator.kind === 'platt') {
    return clamp01(sigmoid(calibrator.a * logit(p) + calibrator.b));
  }
  if (calibrator.kind === 'temperature') {
    // 联合校准必须一次处理四家概率，单点调用保持原值。
    return p;
  }
  const knots = calibrator.knots;
  if (knots.length === 0) return p;
  if (p <= knots[0].p) return clamp01(knots[0].value);
  const last = knots[knots.length - 1];
  if (p >= last.p) return clamp01(last.value);
  for (let i = 1; i < knots.length; i++) {
    const right = knots[i];
    if (p > right.p) continue;
    const left = knots[i - 1];
    const span = right.p - left.p;
    if (span <= 0) return clamp01(right.value);
    const ratio = (p - left.p) / span;
    return clamp01(left.value + (right.value - left.value) * ratio);
  }
  return clamp01(last.value);
}

/** 应用整套校准器；未列出的目标保持原值。 */
export function applyCalibratorSet(
  calibrators: Partial<Record<CalibrationTarget, Calibrator>> | undefined,
  target: CalibrationTarget,
  probability: number,
): number {
  const calibrator = calibrators?.[target];
  return calibrator ? applyCalibrator(calibrator, probability) : probability;
}

export function hasActiveCalibrators(
  calibrators: Partial<Record<CalibrationTarget, Calibrator>> | undefined,
): boolean {
  if (!calibrators) return false;
  return CALIBRATION_TARGETS.some((target) => calibrators[target]?.kind !== undefined
    && calibrators[target]?.kind !== 'identity');
}

/** 对一次决策的四家互斥概率做温度缩放；含 0/1 硬事实时原样返回。 */
export function applyTemperatureToDistribution(
  values: number[],
  temperature: number,
): number[] {
  const probabilities = values.map(clamp01);
  if (!(temperature > 0)) return probabilities;
  if (probabilities.some((value) => value <= 0 || value >= 1)) return probabilities;
  const exponent = 1 / temperature;
  const powered = probabilities.map((value) => Math.pow(value, exponent));
  const total = powered.reduce((sum, value) => sum + value, 0);
  if (!(total > 0)) return probabilities;
  return powered.map((value) => clamp01(value / total));
}

/** 从带 decision 键的样本中还原“一次决策四家概率”分组。 */
export function groupJointSamples(
  samples: CalibrationSample[],
): JointCalibrationGroup[] {
  const groups = new Map<string | number, { probabilities: number[]; labels: number[] }>();
  for (const sample of samples) {
    if (sample.decision === undefined) continue;
    const key = sample.decision;
    const group = groups.get(key) ?? { probabilities: [], labels: [] };
    group.probabilities.push(clamp01(sample.probability));
    group.labels.push(sample.label > 0 ? 1 : 0);
    groups.set(key, group);
  }

  const result: JointCalibrationGroup[] = [];
  for (const group of groups.values()) {
    if (group.probabilities.length !== 4) continue;
    const sum = group.probabilities.reduce((total, value) => total + value, 0);
    if (!(sum > 0)) continue;
    // 硬事实组不参与温度拟合；运行时也原样保留。
    if (group.probabilities.some((value) => value <= 0 || value >= 1)) continue;
    result.push(group);
  }
  return result;
}

/** 联合 Brier：T=1 时为原始概率。 */
export function jointBrierScore(
  groups: JointCalibrationGroup[],
  temperature = 1,
): number {
  if (groups.length === 0) return 0;
  let sum = 0;
  let count = 0;
  for (const group of groups) {
    const predicted = applyTemperatureToDistribution(group.probabilities, temperature);
    for (let i = 0; i < predicted.length; i++) {
      sum += (predicted[i] - group.labels[i]) ** 2;
      count += 1;
    }
  }
  return count === 0 ? 0 : sum / count;
}

const LOG_LOSS_EPSILON = 1e-15;

function logLossTerm(probability: number, label: number): number {
  const p = Math.min(
    1 - LOG_LOSS_EPSILON,
    Math.max(LOG_LOSS_EPSILON, clamp01(probability)),
  );
  return label > 0 ? Math.log(p) : Math.log(1 - p);
}

/** 联合 log loss：T=1 时为原始概率；与 Brier 使用同一批四家软概率分组。 */
export function jointLogLossScore(
  groups: JointCalibrationGroup[],
  temperature = 1,
): number {
  if (groups.length === 0) return 0;
  let sum = 0;
  let count = 0;
  for (const group of groups) {
    const predicted = applyTemperatureToDistribution(group.probabilities, temperature);
    for (let i = 0; i < predicted.length; i++) {
      sum += logLossTerm(predicted[i], group.labels[i]);
      count += 1;
    }
  }
  return count === 0 ? 0 : -sum / count;
}

/**
 * 在验证分组上搜索温度，降低联合 Brier。
 * 没有改善或样本不足时返回 identity。
 */
export function fitTemperature(
  groups: JointCalibrationGroup[],
  minGroups = 50,
): Calibrator {
  if (groups.length < minGroups) return IDENTITY_CALIBRATOR;
  const raw = jointBrierScore(groups, 1);
  let bestTemperature = 1;
  let bestBrier = raw;
  // 0.2–10 的对数网格，足够覆盖“过度自信”和“过度保守”两种情况。
  const steps = 240;
  const low = Math.log(0.2);
  const high = Math.log(10);
  for (let i = 0; i <= steps; i++) {
    const temperature = Math.exp(low + ((high - low) * i) / steps);
    const score = jointBrierScore(groups, temperature);
    if (score < bestBrier) {
      bestBrier = score;
      bestTemperature = temperature;
    }
  }
  if (bestBrier >= raw - 1e-12) return IDENTITY_CALIBRATOR;
  return {
    kind: 'temperature',
    temperature: bestTemperature,
    samples: groups.length * 4,
  };
}

export function brierScore(samples: CalibrationSample[], calibrator?: Calibrator): number {
  if (samples.length === 0) return 0;
  let sum = 0;
  for (const sample of samples) {
    const predicted = calibrator
      ? applyCalibrator(calibrator, sample.probability)
      : clamp01(sample.probability);
    sum += (predicted - sample.label) ** 2;
  }
  return sum / samples.length;
}

/** 单目标 log loss；概率先裁剪到 [1e-15, 1-1e-15]，避免 ln(0)。 */
export function logLossScore(
  samples: CalibrationSample[],
  calibrator?: Calibrator,
): number {
  if (samples.length === 0) return 0;
  let sum = 0;
  for (const sample of samples) {
    const predicted = calibrator
      ? applyCalibrator(calibrator, sample.probability)
      : clamp01(sample.probability);
    sum += logLossTerm(predicted, sample.label);
  }
  return -sum / samples.length;
}

function countLabels(samples: CalibrationSample[]): { positives: number; negatives: number } {
  let positives = 0;
  for (const sample of samples) if (sample.label > 0) positives += 1;
  return { positives, negatives: samples.length - positives };
}

function sampleEventKey(sample: CalibrationSample, index: number): number | string {
  if (sample.event !== undefined) return sample.event;
  if (sample.group !== undefined) return sample.group;
  return `#${index}`;
}

/**
 * 事件等权权重：同一事件内每个样本分到 `1 / 事件内样本数`。
 * 没有 `event` 时回落到 `group`，再回落到逐样本，等价于样本等权。
 *
 * 需要保留事件内样本分布时使用；`fitCalibrator` 的 `event` 目标改为
 * 先折叠成事件均值，再在均值上拟合，以免同长度事件退化为样本等权。
 */
export function eventEqualWeights(samples: CalibrationSample[]): number[] {
  const counts = new Map<number | string, number>();
  for (let index = 0; index < samples.length; index++) {
    const key = sampleEventKey(samples[index], index);
    counts.set(key, (counts.get(key) ?? 0) + 1);
  }
  return samples.map((sample, index) => {
    const count = counts.get(sampleEventKey(sample, index)) ?? 1;
    return 1 / count;
  });
}

interface EventAggregate {
  label: number;
  count: number;
  probabilitySum: number;
}

function aggregateEvents(
  samples: CalibrationSample[],
  calibrator?: Calibrator,
): EventAggregate[] {
  const groups = new Map<number | string, EventAggregate>();
  for (let index = 0; index < samples.length; index++) {
    const sample = samples[index];
    const key = sampleEventKey(sample, index);
    const label = sample.label > 0 ? 1 : 0;
    const probability = calibrator
      ? applyCalibrator(calibrator, sample.probability)
      : clamp01(sample.probability);
    const group = groups.get(key);
    if (!group) {
      groups.set(key, { label, count: 1, probabilitySum: probability });
      continue;
    }
    if (group.label !== label) {
      throw new Error(`事件级标签不一致：event=${key}（同一事件必须共享最终标签）`);
    }
    group.count += 1;
    group.probabilitySum += probability;
  }
  return [...groups.values()];
}

/** 事件级 Brier：先对事件内概率取均值，再按事件等权计算平方误差。 */
export function eventBrierScore(
  samples: CalibrationSample[],
  calibrator?: Calibrator,
): number {
  const events = aggregateEvents(samples, calibrator);
  if (events.length === 0) return 0;
  const sum = events.reduce(
    (total, event) =>
      total + (event.probabilitySum / event.count - event.label) ** 2,
    0,
  );
  return sum / events.length;
}

/** 事件级 log loss，口径与事件级 Brier 相同。 */
export function eventLogLossScore(
  samples: CalibrationSample[],
  calibrator?: Calibrator,
): number {
  const events = aggregateEvents(samples, calibrator);
  if (events.length === 0) return 0;
  const sum = events.reduce(
    (total, event) =>
      total + logLossTerm(event.probabilitySum / event.count, event.label),
    0,
  );
  return -sum / events.length;
}

/** 训练集事件正例率，用于事件级常数基线。 */
export function eventPositiveRateOf(samples: CalibrationSample[]): number {
  const events = aggregateEvents(samples);
  if (events.length === 0) return 0;
  const positives = events.reduce((sum, event) => sum + event.label, 0);
  return positives / events.length;
}

/**
 * 把同一事件内的样本折叠为一个观测：概率取事件均值，标签取最终事实。
 *
 * 事件等权拟合直接在这些折叠后的观测上做，而不是只给原始样本加
 * `1 / 事件内样本数` 的权重。后者在事件长度相同（通常都是 13 手）
 * 时与样本等权完全等价，无法消除“同一事件内多个样本共同决定参数”的偏差。
 */
export function aggregateEventMeans(samples: CalibrationSample[]): CalibrationSample[] {
  const groups = new Map<
    number | string,
    {
      probabilitySum: number;
      count: number;
      label: number;
      target: CalibrationTarget;
      group?: number | string;
    }
  >();
  for (let index = 0; index < samples.length; index++) {
    const sample = samples[index];
    const key = sampleEventKey(sample, index);
    const label = sample.label > 0 ? 1 : 0;
    const group = groups.get(key);
    if (!group) {
      groups.set(key, {
        probabilitySum: clamp01(sample.probability),
        count: 1,
        label,
        target: sample.target,
        ...(sample.group === undefined ? {} : { group: sample.group }),
      });
      continue;
    }
    if (group.label !== label) {
      throw new Error(`事件级标签不一致：event=${key}（同一事件必须共享最终标签）`);
    }
    group.probabilitySum += clamp01(sample.probability);
    group.count += 1;
  }

  const result: CalibrationSample[] = [];
  for (const [key, group] of groups) {
    result.push({
      target: group.target,
      probability: group.probabilitySum / group.count,
      label: group.label,
      event: key,
      ...(group.group === undefined ? {} : { group: group.group }),
    });
  }
  return result;
}

/** 以 group 为最小单位做确定性切分；无 group 时退化为逐样本哈希。 */
export function splitCalibrationSamples(
  samples: CalibrationSample[],
  validationFraction: number,
): { train: CalibrationSample[]; validation: CalibrationSample[] } {
  const fraction = Math.max(0, Math.min(1, validationFraction));
  if (fraction <= 0) return { train: samples, validation: [] };
  if (fraction >= 1) return { train: [], validation: samples };

  const cutoff = Math.round(fraction * 1000);
  const groupIsValidation = new Map<string, boolean>();
  const train: CalibrationSample[] = [];
  const validation: CalibrationSample[] = [];
  for (let index = 0; index < samples.length; index++) {
    const sample = samples[index];
    const key = sample.group === undefined ? `#${index}` : String(sample.group);
    let isValidation = groupIsValidation.get(key);
    if (isValidation === undefined) {
      // 简单稳定哈希：FNV-1a。
      let hash = 0x811c9dc5;
      for (let i = 0; i < key.length; i++) {
        hash ^= key.charCodeAt(i) & 0xff;
        hash = Math.imul(hash, 0x01000193);
      }
      isValidation = (hash >>> 0) % 1000 < cutoff;
      groupIsValidation.set(key, isValidation);
    }
    (isValidation ? validation : train).push(sample);
  }
  return { train, validation };
}

/**
 * Platt 回归：z = a * logit(p) + b，用 IRLS 拟合。
 *
 * `weights` 与 `samples` 等长；用于事件等权拟合。缺省时每个样本等权。
 */
export function fitPlatt(
  samples: CalibrationSample[],
  l2 = 1e-6,
  weights?: number[],
): PlattCalibrator {
  let a = 1;
  let b = 0;
  const epsilon = 1e-3;
  for (let iteration = 0; iteration < 60; iteration++) {
    let g0 = l2 * a;
    let g1 = l2 * b;
    let h00 = l2;
    let h01 = 0;
    let h11 = l2;
    for (let index = 0; index < samples.length; index++) {
      const sample = samples[index];
      const observationWeight = weights?.[index] ?? 1;
      if (observationWeight <= 0) continue;
      const x = logit(sample.probability, epsilon);
      const predicted = sigmoid(a * x + b);
      const residual = predicted - sample.label;
      const weight = Math.max(1e-9, predicted * (1 - predicted));
      g0 += observationWeight * residual * x;
      g1 += observationWeight * residual;
      h00 += observationWeight * weight * x * x;
      h01 += observationWeight * weight * x;
      h11 += observationWeight * weight;
    }
    const determinant = h00 * h11 - h01 * h01;
    if (!Number.isFinite(determinant) || Math.abs(determinant) < 1e-12) break;
    const deltaA = (h11 * g0 - h01 * g1) / determinant;
    const deltaB = (h00 * g1 - h01 * g0) / determinant;
    a -= deltaA;
    b -= deltaB;
    if (Math.abs(deltaA) + Math.abs(deltaB) < 1e-9) break;
  }
  if (!Number.isFinite(a) || !Number.isFinite(b)) {
    return { kind: 'platt', a: 1, b: 0, samples: samples.length };
  }
  // 限制极端斜率，避免小样本把软概率压成 0/1。
  a = Math.max(0.05, Math.min(8, a));
  b = Math.max(-8, Math.min(8, b));
  return { kind: 'platt', a, b, samples: samples.length };
}

interface IsotonicBlock {
  sumP: number;
  count: number;
  /** 已平滑的标签权重之和；PAV 用 rateSum / count 比较与合并。 */
  rateSum: number;
}

/**
 * 等渗回归（PAV），输出折点供运行时线性插值。
 *
 * 先按概率排序并切成至少 `minBinCount` 个样本的箱，再用全局频率做
 * Beta 平滑，最后对箱做 PAV。稀有事件（全红/满贯）如果逐样本做 PAV，
 * 少量偶然正例会形成高平台并严重高估；分箱加平滑是必要的。
 */
export function fitIsotonic(
  samples: CalibrationSample[],
  minBinCount = 200,
  priorStrength = 50,
  weights?: number[],
): IsotonicCalibrator {
  const sorted = samples
    .map((sample, index) => ({
      p: clamp01(sample.probability),
      y: sample.label > 0 ? 1 : 0,
      w: weights?.[index] ?? 1,
    }))
    .sort((left, right) => left.p - right.p);

  if (sorted.length === 0) {
    return { kind: 'isotonic', knots: [], samples: 0 };
  }

  // 未提供权重时沿用逐样本分箱，保证默认样本级行为逐位一致。
  if (!weights) {
    const globalRate =
      sorted.reduce((sum, point) => sum + point.y, 0) / sorted.length;
    const binCount = Math.max(1, Math.ceil(sorted.length / Math.max(1, minBinCount)));
    const blocks: IsotonicBlock[] = [];

    for (let bin = 0; bin < binCount; bin++) {
      const start = Math.floor((bin * sorted.length) / binCount);
      const end = Math.floor(((bin + 1) * sorted.length) / binCount);
      if (end <= start) continue;
      let sumP = 0;
      let positives = 0;
      for (let index = start; index < end; index++) {
        sumP += sorted[index].p;
        positives += sorted[index].y;
      }
      const count = end - start;
      const smoothed = (positives + priorStrength * globalRate) / (count + priorStrength);
      blocks.push({ sumP, count, rateSum: smoothed * count });
    }

    return finishIsotonic(blocks, sorted.length);
  }

  // 事件等权：按累计权重分箱，使样本很多的稀有事件不会独占箱体。
  let totalWeight = 0;
  let weightedPositives = 0;
  for (const point of sorted) {
    const weight = point.w > 0 ? point.w : 0;
    totalWeight += weight;
    weightedPositives += weight * point.y;
  }
  if (!(totalWeight > 0)) {
    return { kind: 'isotonic', knots: [], samples: samples.length };
  }
  const globalRate = weightedPositives / totalWeight;
  const binCount = Math.max(1, Math.ceil(totalWeight / Math.max(1, minBinCount)));
  const targetWeight = totalWeight / binCount;
  const blocks: IsotonicBlock[] = [];
  let current: IsotonicBlock | null = null;
  let assignedWeight = 0;

  const flush = (): void => {
    if (!current || current.count <= 0) return;
    const smoothed =
      (current.rateSum + priorStrength * globalRate) / (current.count + priorStrength);
    blocks.push({
      sumP: current.sumP,
      count: current.count,
      rateSum: smoothed * current.count,
    });
    current = null;
  };

  for (let index = 0; index < sorted.length; index++) {
    const point = sorted[index];
    const weight = point.w > 0 ? point.w : 0;
    if (weight <= 0) continue;
    if (!current) current = { sumP: 0, count: 0, rateSum: 0 };
    current.sumP += weight * point.p;
    // rateSum 在 flush 前暂存加权正例数；flush 时再平滑。
    current.rateSum += weight * point.y;
    current.count += weight;
    assignedWeight += weight;
    const isLast = index === sorted.length - 1;
    if (isLast || assignedWeight + 1e-12 >= targetWeight * (blocks.length + 1)) {
      flush();
    }
  }
  flush();

  return finishIsotonic(blocks, samples.length);
}

function finishIsotonic(blocks: IsotonicBlock[], sampleCount: number): IsotonicCalibrator {

  // PAV：后一块均值低于前一块时合并。
  const merged: IsotonicBlock[] = [];
  for (const block of blocks) {
    merged.push({ ...block });
    while (merged.length >= 2) {
      const right = merged[merged.length - 1];
      const left = merged[merged.length - 2];
      if (left.rateSum / left.count <= right.rateSum / right.count) break;
      merged.splice(merged.length - 2, 2, {
        sumP: left.sumP + right.sumP,
        count: left.count + right.count,
        rateSum: left.rateSum + right.rateSum,
      });
    }
  }

  const knots: IsotonicKnot[] = [];
  for (const block of merged) {
    const value = block.count === 0 ? 0 : block.rateSum / block.count;
    const p = block.count === 0 ? 0 : block.sumP / block.count;
    const previous = knots[knots.length - 1];
    if (previous && Math.abs(previous.value - value) < 1e-9) {
      // 合并同值相邻块，减少序列化体积。
      previous.p = (previous.p + p) / 2;
      continue;
    }
    knots.push({ p, value });
  }
  return { kind: 'isotonic', knots, samples: sampleCount };
}

function calibratorForMethod(
  method: Exclude<FitMethod, 'auto'>,
  samples: CalibrationSample[],
  l2: number,
  weights?: number[],
): Calibrator {
  return method === 'platt'
    ? fitPlatt(samples, l2, weights)
    : fitIsotonic(samples, undefined, undefined, weights);
}

/** 事件等权时的常数基线 Brier：每个事件内先取概率均值，再按事件等权。 */
function eventConstantBrier(samples: CalibrationSample[], probability: number): number {
  const events = aggregateEvents(samples);
  if (events.length === 0) return 0;
  const sum = events.reduce(
    (total, event) => total + (probability - event.label) ** 2,
    0,
  );
  return sum / events.length;
}

/** 事件等权时的常数基线 log loss，口径与事件级 Brier 相同。 */
function eventConstantLogLoss(samples: CalibrationSample[], probability: number): number {
  const events = aggregateEvents(samples);
  if (events.length === 0) return 0;
  const sum = events.reduce(
    (total, event) => total + logLossTerm(probability, event.label),
    0,
  );
  return -sum / events.length;
}

/**
 * 在训练集上拟合候选校准器，并在验证集上选择 Brier 最低且优于原值的方法。
 * 样本不足、退化或没有改善时返回 identity。
 */
export function fitCalibrator(
  target: CalibrationTarget,
  trainSamples: CalibrationSample[],
  validationSamples: CalibrationSample[] = [],
  options: FitOptions = {},
): { calibrator: Calibrator; report: CalibrationFitReport } {
  const method = options.method ?? 'auto';
  const objective = options.objective ?? 'sample';
  const minSamples = options.minSamples ?? 500;
  const minPositives = options.minPositives ?? 20;
  const minNegatives = options.minNegatives ?? 20;
  const l2 = options.l2 ?? 1e-6;
  const evaluation = validationSamples.length > 0 ? validationSamples : trainSamples;
  const labels = countLabels(trainSamples);
  const eventObjective = objective === 'event';
  // 事件目标直接在“每事件一个观测”的折叠表上拟合；只给原始样本加
  // 1/事件内样本数 的权重，在事件长度相同时与样本等权等价。
  const fitSamples = eventObjective ? aggregateEventMeans(trainSamples) : trainSamples;
  const fitLabels = eventObjective ? countLabels(fitSamples) : labels;
  const rawBrier = eventObjective ? eventBrierScore(evaluation) : brierScore(evaluation);
  const rawLogLoss = eventObjective
    ? eventLogLossScore(evaluation)
    : logLossScore(evaluation);
  const baseRate = eventObjective
    ? eventPositiveRateOf(trainSamples)
    : trainSamples.length === 0
      ? 0
      : labels.positives / trainSamples.length;
  const constantBrier = eventObjective
    ? eventConstantBrier(evaluation, baseRate)
    : evaluation.length === 0
      ? 0
      : evaluation.reduce(
          (sum, sample) => sum + (baseRate - (sample.label > 0 ? 1 : 0)) ** 2,
          0,
        ) / evaluation.length;
  const constantLogLoss = eventObjective
    ? eventConstantLogLoss(evaluation, baseRate)
    : evaluation.length === 0
      ? 0
      : -evaluation.reduce(
          (sum, sample) => sum + logLossTerm(baseRate, sample.label),
          0,
        ) / evaluation.length;

  const baseReport: CalibrationFitReport = {
    target,
    method: 'identity',
    objective,
    trainCount: trainSamples.length,
    validationCount: validationSamples.length,
    ...(eventObjective
      ? { trainEvents: fitSamples.length, positiveEvents: fitLabels.positives }
      : {}),
    positives: labels.positives,
    rawBrier,
    constantBrier,
    calibratedBrier: rawBrier,
    rawLogLoss,
    constantLogLoss,
    calibratedLogLoss: rawLogLoss,
    improved: false,
  };

  if (fitSamples.length < minSamples) {
    return {
      calibrator: IDENTITY_CALIBRATOR,
      report: {
        ...baseReport,
        skipped: `训练${eventObjective ? '事件' : '样本'} ${fitSamples.length} < ${minSamples}`,
      },
    };
  }
  if (fitLabels.positives < minPositives || fitLabels.negatives < minNegatives) {
    return {
      calibrator: IDENTITY_CALIBRATOR,
      report: {
        ...baseReport,
        skipped: `正/负${eventObjective ? '事件' : '样本'}不足（${fitLabels.positives}/${fitLabels.negatives}）`,
      },
    };
  }

  const candidates: Calibrator[] =
    method === 'auto'
      ? [
          calibratorForMethod('platt', fitSamples, l2),
          calibratorForMethod('isotonic', fitSamples, l2),
        ]
      : [calibratorForMethod(method, fitSamples, l2)];

  const scoreWith = (calibrator: Calibrator, set: CalibrationSample[]): number =>
    eventObjective ? eventBrierScore(set, calibrator) : brierScore(set, calibrator);
  const scoreOn = (calibrator: Calibrator): number => scoreWith(calibrator, evaluation);
  const candidateBrier: Record<string, number> = {};
  const trainCandidateBrier: Record<string, number> = {};
  let best: Calibrator = IDENTITY_CALIBRATOR;
  let bestBrier = rawBrier;
  for (const candidate of candidates) {
    const score = scoreOn(candidate);
    candidateBrier[candidate.kind] = score;
    trainCandidateBrier[candidate.kind] = scoreWith(candidate, trainSamples);
    if (score < bestBrier) {
      best = candidate;
      bestBrier = score;
    }
  }

  if (best.kind === 'identity') {
    return {
      calibrator: IDENTITY_CALIBRATOR,
      report: {
        ...baseReport,
        candidateBrier,
        trainCandidateBrier,
        skipped: '验证集 Brier 未改善',
      },
    };
  }

  return {
    calibrator: best,
    report: {
      ...baseReport,
      method: best.kind,
      calibratedBrier: bestBrier,
      calibratedLogLoss: eventObjective
        ? eventLogLossScore(evaluation, best)
        : logLossScore(evaluation, best),
      candidateBrier,
      trainCandidateBrier,
      improved: bestBrier < rawBrier,
    },
  };
}

/** 按目标分组、按副切分并拟合整套校准器。 */
export function fitCalibratorSet(
  samples: CalibrationSample[],
  options: FitOptions = {},
): CalibrationFitResult {
  const validationFraction = options.validationFraction ?? 0.2;
  const calibrators = emptyCalibratorSet();
  const reports = {} as Record<CalibrationTarget, CalibrationFitReport>;

  for (const target of CALIBRATION_TARGETS) {
    const targetSamples = samples.filter((sample) => sample.target === target);
    const { train, validation } = splitCalibrationSamples(targetSamples, validationFraction);
    const { calibrator, report } = fitCalibrator(target, train, validation, options);
    calibrators[target] = calibrator;
    reports[target] = report;
  }

  return { calibrators, reports };
}

/* ------------------------------------------------------------------ *
 * 序列化与校验
 * ------------------------------------------------------------------ */

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function finite(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

function normalizeCalibrator(raw: unknown): Calibrator {
  if (!isRecord(raw)) return IDENTITY_CALIBRATOR;
  const kind = raw.kind;
  if (kind === 'platt') {
    const a = finite(raw.a);
    const b = finite(raw.b);
    const samples = finite(raw.samples);
    if (a === null || b === null) return IDENTITY_CALIBRATOR;
    return { kind: 'platt', a, b, samples: samples === null ? 0 : Math.max(0, samples) };
  }
  if (kind === 'isotonic') {
    const rawKnots = Array.isArray(raw.knots) ? raw.knots : [];
    const knots: IsotonicKnot[] = [];
    for (const item of rawKnots) {
      if (!isRecord(item)) continue;
      const p = finite(item.p);
      const value = finite(item.value);
      if (p === null || value === null) continue;
      knots.push({ p: clamp01(p), value: clamp01(value) });
    }
    knots.sort((left, right) => left.p - right.p);
    if (knots.length === 0) return IDENTITY_CALIBRATOR;
    const samples = finite(raw.samples);
    return {
      kind: 'isotonic',
      knots,
      samples: samples === null ? 0 : Math.max(0, samples),
    };
  }
  if (kind === 'temperature') {
    const temperature = finite(raw.temperature);
    if (temperature === null || temperature <= 0) return IDENTITY_CALIBRATOR;
    const samples = finite(raw.samples);
    return {
      kind: 'temperature',
      temperature: Math.max(0.05, Math.min(20, temperature)),
      samples: samples === null ? 0 : Math.max(0, samples),
    };
  }
  return IDENTITY_CALIBRATOR;
}

/**
 * 接受三种输入：完整 `{ version, targets }`、直接的目标映射、
 * 或 `{ calibrators: ... }` 策略包片段。未知字段被忽略。
 */
export function normalizeCalibratorSet(raw: unknown): CalibratorSet {
  const result = emptyCalibratorSet();
  if (!isRecord(raw)) return result;
  const source =
    isRecord(raw.targets) ? raw.targets : isRecord(raw.calibrators) ? raw.calibrators : raw;
  for (const target of CALIBRATION_TARGETS) {
    if (source[target] !== undefined) result[target] = normalizeCalibrator(source[target]);
  }
  return result;
}

export interface CalibratorFile {
  version: typeof CALIBRATION_VERSION;
  targets: CalibratorSet;
  meta?: Record<string, unknown>;
}

export function serializeCalibratorSet(
  calibrators: CalibratorSet,
  meta?: Record<string, unknown>,
): CalibratorFile {
  return {
    version: CALIBRATION_VERSION,
    targets: calibrators,
    ...(meta ? { meta } : {}),
  };
}
