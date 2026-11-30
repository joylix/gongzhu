/**
 * 隐藏手牌世界采样（PIMC 的“世界”生成器）。
 *
 * 只使用 `PlayObservation` 中的公开信息：
 * - 自己的当前手牌；
 * - 已出牌与已收牌（已出牌即公开）；
 * - 各家剩余手牌数；
 * - 硬缺门（跟牌时垫了别的花色）；
 * - 已亮且尚未打出的关键牌归属。
 *
 * 不读取任何其他座位的真实手牌。相同观察 + 相同盐 + 相同序号必须得到同一世界，
 * 以保证推荐和测试可复现。
 */

import { getSuit } from '../models/card';
import { ALL_POSITIONS, type Position } from '../models/game';
import { ALL_CARDS, buildPublicKnowledge } from './aiKnowledge';
import { hashSeed, type PlayObservation } from './aiObservation';
import { makeRng } from './rng';

export interface SampledWorld {
  /** 四家“当前剩余手牌”。自己的手牌等于观察中的 ownHand。 */
  hands: Record<Position, number[]>;
  /** 为可解性放宽过缺门约束；正常牌局应恒为 false。 */
  relaxed: boolean;
}

export interface SampleWorldsOptions {
  /** 采样世界数量，默认 8。 */
  count?: number;
  /** 额外盐，默认 0；同一观察 + 盐必须得到同一世界序列。 */
  salt?: number;
  /** 每个世界随机分配的最大尝试次数，默认 60。 */
  maxAttempts?: number;
}

function cloneEmptyHands(): Record<Position, number[]> {
  return { S: [], E: [], N: [], W: [] };
}

function shuffle<T>(values: readonly T[], rng: () => number): T[] {
  const arr = [...values];
  for (let i = arr.length - 1; i > 0; i -= 1) {
    const j = Math.floor(rng() * (i + 1));
    [arr[i], arr[j]] = [arr[j], arr[i]];
  }
  return arr;
}

function sortHands(hands: Record<Position, number[]>): void {
  for (const pos of ALL_POSITIONS) hands[pos].sort((a, b) => a - b);
}

/**
 * 按公开信息采样若干“隐藏手牌世界”。
 *
 * 约束优先级：已知持牌（亮牌归属）> 手牌张数 > 硬缺门。
 * 若在尝试上限内仍找不到同时满足全部约束的分配，会放宽缺门约束并在结果中标记
 * `relaxed: true`，避免推荐路径因个别极端推断而抛错。
 */
export function sampleWorlds(
  obs: PlayObservation,
  options: SampleWorldsOptions = {},
): SampledWorld[] {
  const count = Math.max(0, Math.floor(options.count ?? 8));
  if (count === 0) return [];
  const salt = options.salt ?? 0;
  const maxAttempts = Math.max(1, Math.floor(options.maxAttempts ?? 60));

  const knowledge = buildPublicKnowledge(obs);
  const hiddenSeats = ALL_POSITIONS.filter((pos) => pos !== obs.self);
  const ownSet = new Set(obs.ownHand);

  const unseen = ALL_CARDS.filter(
    (card) => !ownSet.has(card) && !knowledge.played.has(card),
  );

  // 已亮且未打出的牌归属公开，必须放回亮牌者手中。
  const forced = new Map<number, Position>();
  const free: number[] = [];
  for (const card of unseen) {
    const holder = knowledge.knownHolders.get(card);
    if (holder && holder !== obs.self) forced.set(card, holder);
    else free.push(card);
  }

  const capacity = {} as Record<Position, number>;
  for (const pos of hiddenSeats) capacity[pos] = Math.max(0, obs.handSizes[pos]);

  // 每张自由牌在硬缺门下的可选座位。
  const candidates = new Map<number, Position[]>();
  for (const card of free) {
    const suit = getSuit(card);
    candidates.set(
      card,
      hiddenSeats.filter((pos) => !knowledge.voids[pos][suit]),
    );
  }

  const tryAssign = (seed: number, relaxVoids: boolean): SampledWorld | null => {
    const rng = makeRng(seed >>> 0);
    const hands = cloneEmptyHands();
    const remaining = { ...capacity };

    for (const [card, holder] of forced) {
      if (!(holder in hands)) continue;
      hands[holder].push(card);
      remaining[holder] -= 1;
    }
    for (const pos of hiddenSeats) {
      if (remaining[pos] < 0) return null;
    }

    // 先随机打乱，再按“可选座位数”稳定升序：最受限的牌先分配。
    const pool = shuffle(free, rng);
    pool.sort((a, b) => {
      const ca = candidates.get(a)?.length ?? 0;
      const cb = candidates.get(b)?.length ?? 0;
      return ca - cb;
    });

    for (const card of pool) {
      const suit = getSuit(card);
      const seats = hiddenSeats.filter(
        (pos) => remaining[pos] > 0 && (relaxVoids || !knowledge.voids[pos][suit]),
      );
      if (seats.length === 0) return null;
      const pos = seats[Math.floor(rng() * seats.length)];
      hands[pos].push(card);
      remaining[pos] -= 1;
    }

    for (const pos of hiddenSeats) {
      if (hands[pos].length !== capacity[pos]) return null;
    }

    hands[obs.self] = [...obs.ownHand];
    sortHands(hands);
    return { hands, relaxed: relaxVoids };
  };

  // 兜底：忽略缺门，按容量补齐。正常牌局不会走到这里。
  const fallback = (): SampledWorld => {
    const hands = cloneEmptyHands();
    const used = new Set<number>();
    for (const [card, holder] of forced) {
      hands[holder].push(card);
      used.add(card);
    }
    const leftover = free.filter((card) => !used.has(card));
    let cursor = 0;
    for (const pos of hiddenSeats) {
      while (hands[pos].length < capacity[pos] && cursor < leftover.length) {
        hands[pos].push(leftover[cursor]);
        cursor += 1;
      }
    }
    // 理论上不会剩余；若观察本身不自洽，把余牌放到手牌最少的隐藏座位。
    while (cursor < leftover.length) {
      let target: Position = hiddenSeats[0];
      for (const pos of hiddenSeats) {
        if (hands[pos].length < hands[target].length) target = pos;
      }
      hands[target].push(leftover[cursor]);
      cursor += 1;
    }
    hands[obs.self] = [...obs.ownHand];
    sortHands(hands);
    return { hands, relaxed: true };
  };

  const worlds: SampledWorld[] = [];
  for (let index = 0; index < count; index += 1) {
    let world: SampledWorld | null = null;
    for (let attempt = 0; attempt < maxAttempts && !world; attempt += 1) {
      const seed = hashSeed(obs.samplingSeed, salt, index, attempt, 0x9e3779b1);
      world = tryAssign(seed, false);
    }
    for (let attempt = 0; attempt < maxAttempts && !world; attempt += 1) {
      const seed = hashSeed(obs.samplingSeed, salt, index, attempt, 0x85ebca6b);
      world = tryAssign(seed, true);
    }
    worlds.push(world ?? fallback());
  }
  return worlds;
}
