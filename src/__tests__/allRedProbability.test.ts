import { describe, expect, it } from 'vitest';
import { getCard } from '../models/card';
import {
  canCollectAllHearts,
  estimateAllRedProbability,
} from '../core/allRedProbability';

const ALL_HEARTS = Array.from({ length: 13 }, (_, rank) => getCard(2, rank));

function hearts(...ranks: number[]): number[] {
  return ranks.map((rank) => getCard(2, rank));
}

function probability(ranks: number[]): number {
  return estimateAllRedProbability({
    ownHearts: hearts(...ranks),
    pendingHearts: ALL_HEARTS,
    partnerCapacity: 13,
    opponentCapacities: [13, 13],
  }).probability;
}

/** 未剪枝的三元枚举，作为优化实现的独立参考。 */
function bruteForceProbability(
  ownRanks: number[],
  capacities: [number, number, number] = [13, 13, 13],
): number {
  const own = ownRanks.map((rank) => getCard(2, rank));
  const ownSet = new Set(own);
  const missing = ALL_HEARTS.filter((card) => !ownSet.has(card));
  const partner: number[] = [];
  const opponentOne: number[] = [];
  const opponentTwo: number[] = [];
  const falling = (capacity: number, count: number): number => {
    let value = 1;
    for (let i = 0; i < count; i++) value *= capacity - i;
    return value;
  };
  let total = 0;
  let success = 0;

  const assign = (index: number): void => {
    if (index === missing.length) {
      const weight =
        falling(capacities[0], partner.length) *
        falling(capacities[1], opponentOne.length) *
        falling(capacities[2], opponentTwo.length);
      if (weight <= 0) return;
      total += weight;
      if (
        canCollectAllHearts(own, partner, [opponentOne, opponentTwo])
      ) {
        success += weight;
      }
      return;
    }
    const card = missing[index];
    if (partner.length < capacities[0]) {
      partner.push(card);
      assign(index + 1);
      partner.pop();
    }
    if (opponentOne.length < capacities[1]) {
      opponentOne.push(card);
      assign(index + 1);
      opponentOne.pop();
    }
    if (opponentTwo.length < capacities[2]) {
      opponentTwo.push(card);
      assign(index + 1);
      opponentTwo.pop();
    }
  };

  assign(0);
  return total > 0 ? success / total : 0;
}

describe('全红牌型概率与探路张', () => {
  it('HAKQJ10 是完整的前 5 张，全红概率接近确定', () => {
    expect(probability([12, 11, 10, 9, 8])).toBeGreaterThan(0.95);
  });

  it('HAKQJx 的小 x 仍高于普通牌型，但低于 HAKQJ10', () => {
    const withTwo = probability([12, 11, 10, 9, 0]);
    const withTen = probability([12, 11, 10, 9, 8]);
    expect(withTwo).toBeGreaterThan(0.75);
    expect(withTwo).toBeLessThan(withTen);
  });

  it('缺口牌型按“上面有 A/K/Q、下面有中间张”排序 HAKQ10 > HAKJ10 > HAKJx', () => {
    expect(probability([12, 11, 10, 8])).toBeGreaterThan(0.4);
    expect(probability([12, 11, 9, 8])).toBeGreaterThan(0.25);
    expect(probability([12, 11, 9, 0])).toBeLessThan(0.1);
  });

  it('HAKQxx 高于 HAKJxx / HAK10xx，HAK1073 属于中等偏高', () => {
    expect(probability([12, 11, 10, 3, 0])).toBeGreaterThan(0.38);
    expect(probability([12, 11, 9, 3, 0])).toBeGreaterThan(0.2);
    expect(probability([12, 11, 8, 5, 1])).toBeGreaterThan(0.18);
    expect(probability([12, 11, 8, 5, 1])).toBeLessThan(0.35);
  });

  it('红桃太少或缺少控张时全红概率很低', () => {
    expect(probability([12, 11, 10])).toBe(0);
    expect(probability([12, 1, 0])).toBe(0);
    expect(probability([12, 0])).toBe(0);
  });

  it('探路张取缺口正下方的本家最高红桃', () => {
    const estimate = estimateAllRedProbability({
      ownHearts: hearts(12, 11, 8, 5, 1),
      pendingHearts: ALL_HEARTS,
      partnerCapacity: 13,
      opponentCapacities: [13, 13],
    });
    expect(estimate.topMissing).toBe(getCard(2, 10));
    expect(estimate.probe).toBe(getCard(2, 8));
  });

  it('优化枚举与未剪枝全量枚举逐值一致', () => {
    const cases = [
      [12, 11, 10, 8],
      [12, 11, 9, 8],
      [12, 11, 8, 5, 1],
    ];
    for (const ranks of cases) {
      expect(probability(ranks)).toBeCloseTo(bruteForceProbability(ranks), 12);
    }
  });

  it('给定分布判定：队友大牌放在本家大牌墩，对手大牌留到本家小牌墩', () => {
    // 本家 A/K/J/10，队友 Q，两个对手分剩下的低红桃：全红成立。
    expect(
      canCollectAllHearts(
        hearts(12, 11, 9, 8),
        hearts(10),
        [hearts(7, 5), hearts(6, 4)],
      ),
    ).toBe(true);
    // 对手持有比本家第 3 张更大的 Q，且能留到本家 J 的墩上：全红失败。
    expect(
      canCollectAllHearts(
        hearts(12, 11, 9, 8),
        hearts(),
        [hearts(10, 5, 4), hearts(6)],
      ),
    ).toBe(false);
  });
});
