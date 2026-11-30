import { getRank, getSuit } from '../models/card';
import { ALL_POSITIONS, type Position } from '../models/game';
import type { PublicKnowledge } from './aiKnowledge';

/**
 * 全红牌型概率。
 *
 * 这里只回答一个受限但重要的问题：
 * “在只看红桃、且其他三家手牌按容量均匀随机的前提下，本家把 13 张红桃
 * 全部收进自己收牌区的概率是多少？”
 *
 * 之所以不能简单把每张红桃的边际收牌概率相乘：全红要求本家赢下每一个
 * 红桃墩，其他三家会保存大牌来打本家最后的小红桃。把问题投影成红桃
 * 单花色博弈后，可以证明（并用完整 minimax 对拍验证）：
 *
 * - 本家必须领红桃，否则别人可以垫掉红桃，全红立即失败；
 * - 本家手牌按从大到小出，队友按从大到小跟（把大牌放在本家的大牌墩上），
 *   对手按从小到大跟（把大牌留到本家的小牌墩上），是双方各自的最优策略；
 * - 因此给定三家红桃分布，全红成立当且仅当：
 *   1. 其他每家红桃数都不超过本家红桃数（否则本家先出完，无法再收）；
 *   2. 本家第 t 张（从大到小）大于队友第 t 张（从大到小）；
 *   3. 本家第 t 张大于每个对手第 t 张（从小到大）。
 *
 * 对剩余红桃做三元枚举，并按“三家各拿 13 张”的容量权重加权，就能得到
 * 无公开信息时的精确概率。剩余红桃最多 9 张（本家至少 4 张才可能全红），
 * 枚举量 3^9 = 19683，足够在 fast 层按需计算。
 */

export interface AllRedShapeEstimate {
  /** 0..1，全红概率。 */
  probability: number;
  /** 本家当前红桃数。 */
  ownHeartCount: number;
  /** 当前尚未见到的红桃（不含本家手牌）。 */
  missingHearts: number[];
  /** 缺口上方最高的未见红桃；没有缺口时为 null。 */
  topMissing: number | null;
  /** 缺口正下方、本家最高的红桃，适合作为“先中间张探路”的牌。 */
  probe: number | null;
  /** 本家红桃从大到小。 */
  ownHeartsDescending: number[];
}

export interface AllRedProbabilityInput {
  /** 本家当前手牌中的红桃。 */
  ownHearts: number[];
  /** 尚未进入任何收牌区的红桃（包含本家手牌）。 */
  pendingHearts: number[];
  /** 队友当前剩余手牌数。 */
  partnerCapacity: number;
  /** 两个对手当前剩余手牌数。 */
  opponentCapacities: [number, number];
}

function heartRankMask(cards: number[]): number {
  let mask = 0;
  for (const card of cards) {
    if (getSuit(card) === 2) mask |= 1 << getRank(card);
  }
  return mask;
}

/** 给定三家红桃分布时的全红判定；见文件头注释。 */
export function canCollectAllHearts(
  ownHearts: number[],
  partnerHearts: number[],
  opponentHearts: [number[], number[]],
): boolean {
  return canCollectAllHeartRanks(
    ownHearts.map(getRank),
    partnerHearts.map(getRank),
    [opponentHearts[0].map(getRank), opponentHearts[1].map(getRank)],
  );
}

function canCollectAllHeartRanks(
  ownRanks: number[],
  partnerRanks: number[],
  opponentRanks: [number[], number[]],
): boolean {
  const own = [...ownRanks].sort((a, b) => b - a);
  const n = own.length;
  if (partnerRanks.length > n) return false;
  const partner = [...partnerRanks].sort((a, b) => b - a);
  for (let i = 0; i < partner.length; i++) {
    if (own[i] <= partner[i]) return false;
  }

  for (const ranks of opponentRanks) {
    if (ranks.length > n) return false;
    // 对手会把大牌留到本家的小牌墩上，所以按从小到大配对。
    const ascending = [...ranks].sort((a, b) => a - b);
    for (let i = 0; i < ascending.length; i++) {
      if (own[i] <= ascending[i]) return false;
    }
  }
  return true;
}

/**
 * 精确概率缓存。
 *
 * 同一牌型（本家红桃 + 未见红桃 + 三家剩余手牌数）会在 Arena、重复对局和
 * 同一局的前几墩反复出现。精确枚举一次约数毫秒，缓存后重复调用为 O(1)。
 */
const PROBABILITY_CACHE = new Map<string, number>();
const MAX_CACHE_ENTRIES = 8192;

function cachedProbability(key: string): number | undefined {
  return PROBABILITY_CACHE.get(key);
}

function storeProbability(key: string, value: number): void {
  if (PROBABILITY_CACHE.size >= MAX_CACHE_ENTRIES) {
    PROBABILITY_CACHE.clear();
  }
  PROBABILITY_CACHE.set(key, value);
}

/**
 * 叶子节点判定：队友按降序、对手按升序与本家红桃逐位比较。
 *
 * 数组在枚举过程中始终有序，因此这里不再复制和排序。
 */
function isAssignmentWinning(
  ownRanks: number[],
  partnerDescending: number[],
  opponentOneAscending: number[],
  opponentTwoAscending: number[],
): boolean {
  for (let i = 0; i < partnerDescending.length; i++) {
    if (ownRanks[i] <= partnerDescending[i]) return false;
  }
  for (const ascending of [opponentOneAscending, opponentTwoAscending]) {
    for (let i = 0; i < ascending.length; i++) {
      if (ownRanks[i] <= ascending[i]) return false;
    }
  }
  return true;
}

function insertDescending(values: number[], rank: number): number {
  let index = 0;
  while (index < values.length && values[index] > rank) index++;
  values.splice(index, 0, rank);
  return index;
}

function insertAscending(values: number[], rank: number): number {
  let index = 0;
  while (index < values.length && values[index] < rank) index++;
  values.splice(index, 0, rank);
  return index;
}

/** 不限制单家红桃数时，按容量权重计算的分母。 */
function totalAssignmentWeight(
  count: number,
  capacities: [number, number, number],
): number {
  const [a, b, c] = capacities;
  let current = new Map<string, number>();
  current.set('0,0,0', 1);
  for (let step = 0; step < count; step++) {
    const next = new Map<string, number>();
    for (const [key, weight] of current) {
      const [p, o1, o2] = key.split(',').map(Number);
      if (p < a) {
        const nextKey = `${p + 1},${o1},${o2}`;
        next.set(nextKey, (next.get(nextKey) ?? 0) + weight * (a - p));
      }
      if (o1 < b) {
        const nextKey = `${p},${o1 + 1},${o2}`;
        next.set(nextKey, (next.get(nextKey) ?? 0) + weight * (b - o1));
      }
      if (o2 < c) {
        const nextKey = `${p},${o1},${o2 + 1}`;
        next.set(nextKey, (next.get(nextKey) ?? 0) + weight * (c - o2));
      }
    }
    current = next;
  }
  let total = 0;
  for (const weight of current.values()) total += weight;
  return total;
}

/**
 * 计算全红牌型的精确先验概率。
 *
 * `pendingHearts` 与 `ownHearts` 都使用当前状态；调用方负责保证没有“已亮
 * 且已知归属”的红桃混在未见牌里，否则应退回 `aiThreat` 的逐牌估计。
 */
export function estimateAllRedProbability(input: AllRedProbabilityInput): AllRedShapeEstimate {
  const ownSet = new Set(input.ownHearts);
  const missingHearts = input.pendingHearts
    .filter((card) => getSuit(card) === 2 && !ownSet.has(card))
    .sort((a, b) => getRank(b) - getRank(a));
  const ownHeartsDescending = [...input.ownHearts].sort(
    (a, b) => getRank(b) - getRank(a),
  );
  const topMissing = missingHearts.length > 0 ? missingHearts[0] : null;
  const probe =
    topMissing === null
      ? null
      : ownHeartsDescending.find((card) => getRank(card) < getRank(topMissing)) ?? null;

  const n = ownHeartsDescending.length;
  const m = missingHearts.length;
  const emptyEstimate = (probability: number): AllRedShapeEstimate => ({
    probability,
    ownHeartCount: n,
    missingHearts,
    topMissing,
    probe,
    ownHeartsDescending,
  });

  if (m === 0) return emptyEstimate(n > 0 ? 1 : 0);
  if (n === 0) return emptyEstimate(0);
  // 本家每赢一墩只能出一张红桃，其他三家每人最多跟 n 张。
  if (m > 3 * n) return emptyEstimate(0);

  const capacities: [number, number, number] = [
    input.partnerCapacity,
    input.opponentCapacities[0],
    input.opponentCapacities[1],
  ];
  if (capacities.some((capacity) => capacity < 0)) return emptyEstimate(0);

  const ownMask = heartRankMask(ownHeartsDescending);
  const pendingMask = heartRankMask(input.pendingHearts);
  const cacheKey = `${ownMask}:${pendingMask}:${capacities[0]}:${capacities[1]}:${capacities[2]}`;
  const cached = cachedProbability(cacheKey);
  if (cached !== undefined) return emptyEstimate(cached);

  const ownRanks = ownHeartsDescending.map(getRank);
  const missingRanks = missingHearts.map(getRank);
  const totalWeight = totalAssignmentWeight(m, capacities);
  if (totalWeight <= 0) return emptyEstimate(0);

  // 失败分支（某一家的红桃数超过本家红桃数）不参与成功枚举；
  // 分母已由 `totalAssignmentWeight` 完整计算。
  const partnerDescending: number[] = [];
  const opponentOneAscending: number[] = [];
  const opponentTwoAscending: number[] = [];
  let successWeight = 0;

  const assign = (
    index: number,
    weight: number,
    partnerCount: number,
    oneCount: number,
    twoCount: number,
  ): void => {
    if (index === m) {
      if (
        isAssignmentWinning(
          ownRanks,
          partnerDescending,
          opponentOneAscending,
          opponentTwoAscending,
        )
      ) {
        successWeight += weight;
      }
      return;
    }
    const rank = missingRanks[index];
    if (partnerCount < capacities[0] && partnerCount < n) {
      const at = insertDescending(partnerDescending, rank);
      // 队友按从大到小配对；新插入元素在最终序列中的位置就是 at，
      // 该位置已经不满足就无需继续枚举。
      if (ownRanks[at] > rank) {
        assign(index + 1, weight * (capacities[0] - partnerCount), partnerCount + 1, oneCount, twoCount);
      }
      partnerDescending.splice(at, 1);
    }
    if (oneCount < capacities[1] && oneCount < n) {
      const at = insertAscending(opponentOneAscending, rank);
      // 对手按从小到大配对；后续更小的牌会插到它前面，所以最终下标只增不减，
      // 当前位置已经不满足则整条分支都失败。
      if (ownRanks[at] > rank) {
        assign(index + 1, weight * (capacities[1] - oneCount), partnerCount, oneCount + 1, twoCount);
      }
      opponentOneAscending.splice(at, 1);
    }
    if (twoCount < capacities[2] && twoCount < n) {
      const at = insertAscending(opponentTwoAscending, rank);
      if (ownRanks[at] > rank) {
        assign(index + 1, weight * (capacities[2] - twoCount), partnerCount, oneCount, twoCount + 1);
      }
      opponentTwoAscending.splice(at, 1);
    }
  };

  assign(0, 1, 0, 0, 0);
  const probability = successWeight / totalWeight;
  storeProbability(cacheKey, probability);
  return emptyEstimate(probability);
}

/**
 * 从公开观察中为本家计算全红先验。
 *
 * 只在“信息足够干净”时启用：
 * - 其他家还没有收过红桃；
 * - 当前墩没有红桃；
 * - 没有已亮且已知归属的未见红桃；
 * - 没有已知的红桃缺门。
 *
 * 其余情况返回 null，让 `aiThreat` 继续使用逐牌概率估计。
 */
export function estimateSelfAllRedFromKnowledge(
  knowledge: PublicKnowledge,
): AllRedShapeEstimate | null {
  if (knowledge.confirmed[knowledge.self].hearts === 13) {
    return {
      probability: 1,
      ownHeartCount: 0,
      missingHearts: [],
      topMissing: null,
      probe: null,
      ownHeartsDescending: [],
    };
  }

  const others = ALL_POSITIONS.filter((pos) => pos !== knowledge.self);
  if (others.some((pos) => knowledge.confirmed[pos].hearts > 0)) return null;
  if (knowledge.currentTrick.plays.some((play) => getSuit(play.card) === 2)) return null;

  const ownHearts = knowledge.ownHand.filter((card) => getSuit(card) === 2);
  const ownSet = new Set(ownHearts);
  for (const card of knowledge.heartRemaining) {
    if (ownSet.has(card)) continue;
    const holder = knowledge.knownHolders.get(card);
    if (holder && holder !== knowledge.self) return null;
  }
  if (others.some((pos) => knowledge.voids[pos][2])) return null;

  const opponents = others.filter((pos) => pos !== knowledge.partner);
  return estimateAllRedProbability({
    ownHearts,
    pendingHearts: knowledge.heartRemaining,
    partnerCapacity: knowledge.handSizes[knowledge.partner],
    opponentCapacities: [
      knowledge.handSizes[opponents[0]],
      knowledge.handSizes[opponents[1]],
    ],
  });
}
