/**
 * 稀有事件自适应采样。
 *
 * 全红、满贯在自然自对弈中发生频率很低（满贯约 0.5% 副），固定跑几百副
 * 经常得到 0 个正例，导致校准器只能保持 identity。这里不改变发牌分布，
 * 而是按需延长同一自然种子段，直到每个稀有目标累计到足够正例或达到预算
 * 上限；因此样本仍然来自真实分布，不需要重要性权重或先验修正。
 *
 * 使用边界：只服务离线校准 CLI，运行时不会导入本模块。
 */

export interface RareEventTargetProgress {
  /** 已经累计的正例数。 */
  positives: number;
  /** 是否已达到目标。 */
  satisfied: boolean;
}

export interface RareEventSamplingPlan {
  /** 至少采样的批次数。 */
  minBatches: number;
  /** 预算上限；即使正例不足也在这里停止。 */
  maxBatches: number;
  /** 每个稀有目标希望累计的正例数。 */
  minPositives: number;
  /** 需要观察的稀有目标；未列出的目标不参与停止判定。 */
  targets: readonly string[];
}

export interface RareEventSamplingResult<T> {
  batches: T[];
  /** 实际采样批次数。 */
  batchCount: number;
  /** 每个目标的累计正例。 */
  positives: Record<string, number>;
  /** 因预算上限提前停止时为 true。 */
  budgetExhausted: boolean;
  /** 未达到正例目标的目标。 */
  unsatisfied: string[];
}

export interface RareEventSamplingOptions<T> {
  plan: RareEventSamplingPlan;
  /** 采样第 index 批（从 0 开始）。 */
  sample: (index: number) => T;
  /** 从一批样本中统计各目标的正例数。 */
  countPositives: (batch: T) => Record<string, number>;
}

/**
 * 逐批采样，直到满足 minBatches 且所有稀有目标达到 minPositives，
 * 或达到 maxBatches。批次顺序固定，结果可复现。
 */
export function collectRareEventSamples<T>(
  options: RareEventSamplingOptions<T>,
): RareEventSamplingResult<T> {
  const { plan } = options;
  const minBatches = Math.max(1, Math.floor(plan.minBatches));
  const maxBatches = Math.max(minBatches, Math.floor(plan.maxBatches));
  const minPositives = Math.max(1, Math.floor(plan.minPositives));
  const targets = [...new Set(plan.targets)];

  const batches: T[] = [];
  const positives: Record<string, number> = Object.fromEntries(
    targets.map((target) => [target, 0]),
  );

  for (let index = 0; index < maxBatches; index += 1) {
    const batch = options.sample(index);
    batches.push(batch);
    const observed = options.countPositives(batch);
    for (const [key, value] of Object.entries(observed)) {
      positives[key] = (positives[key] ?? 0) + value;
    }
    if (batches.length >= minBatches && targets.every((target) => positives[target] >= minPositives)) {
      return {
        batches,
        batchCount: batches.length,
        positives,
        budgetExhausted: false,
        unsatisfied: [],
      };
    }
  }

  const unsatisfied = targets.filter((target) => positives[target] < minPositives);
  return {
    batches,
    batchCount: batches.length,
    positives,
    budgetExhausted: unsatisfied.length > 0,
    unsatisfied,
  };
}

export function progressOf(
  positives: Record<string, number>,
  targets: readonly string[],
  minPositives: number,
): Record<string, RareEventTargetProgress> {
  const result: Record<string, RareEventTargetProgress> = {};
  for (const target of targets) {
    result[target] = {
      positives: positives[target] ?? 0,
      satisfied: (positives[target] ?? 0) >= minPositives,
    };
  }
  return result;
}
