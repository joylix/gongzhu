import { describe, expect, it } from 'vitest';
import { collectRareEventSamples, progressOf } from '../learning/rareEventSampler';

describe('稀有事件自适应采样', () => {
  it('至少跑满 minBatches 才可能停止', () => {
    const result = collectRareEventSamples({
      plan: { minBatches: 3, maxBatches: 10, minPositives: 1, targets: ['slam'] },
      sample: () => ({ slam: 1 }),
      countPositives: (batch) => ({ slam: batch.slam }),
    });
    expect(result.batchCount).toBe(3);
    expect(result.positives.slam).toBe(3);
    expect(result.budgetExhausted).toBe(false);
  });

  it('稀有目标不足时自动延长到正例达标', () => {
    const positives = [0, 0, 1, 0, 2];
    const result = collectRareEventSamples({
      plan: { minBatches: 1, maxBatches: 10, minPositives: 3, targets: ['slam'] },
      sample: (index) => ({ slam: positives[index] ?? 0 }),
      countPositives: (batch) => ({ slam: batch.slam }),
    });
    expect(result.batchCount).toBe(5);
    expect(result.positives.slam).toBe(3);
    expect(result.budgetExhausted).toBe(false);
  });

  it('预算耗尽时报告未达标目标，不无限延长', () => {
    const result = collectRareEventSamples({
      plan: { minBatches: 2, maxBatches: 4, minPositives: 5, targets: ['slam', 'allRed'] },
      sample: () => ({ slam: 0, allRed: 2 }),
      countPositives: (batch) => ({ slam: batch.slam, allRed: batch.allRed }),
    });
    expect(result.batchCount).toBe(4);
    expect(result.budgetExhausted).toBe(true);
    expect(result.unsatisfied).toEqual(['slam']);
  });

  it('批次顺序固定，正例统计可复现', () => {
    const run = () =>
      collectRareEventSamples({
        plan: { minBatches: 1, maxBatches: 6, minPositives: 2, targets: ['slam'] },
        sample: (index) => ({ index, slam: index % 2 }),
        countPositives: (batch) => ({ slam: batch.slam }),
      });
    const first = run();
    const second = run();
    expect(first).toEqual(second);
    expect(first.batches.map((batch) => batch.index)).toEqual([0, 1, 2, 3]);
  });

  it('progressOf 标记每个目标是否达标', () => {
    expect(progressOf({ slam: 2, allRed: 9 }, ['slam', 'allRed'], 5)).toEqual({
      slam: { positives: 2, satisfied: false },
      allRed: { positives: 9, satisfied: true },
    });
  });
});
