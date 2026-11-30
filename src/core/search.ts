/**
 * 单步 PIMC 搜索：对候选牌采样多个隐藏手牌世界，按默认策略推演到本副结束，
 * 用根座位所在队的本副小分选择平均收益最高的牌。
 *
 * 定位：
 * - 默认出牌仍走 `choosePlay` 的 fast 概率启发式；
 * - 本模块面向“提示 / 复盘 / 离线教师 / strong 档”，只在显式调用时运行；
 * - 推演中的对手与同伴都使用当前默认策略，因此得到的是“针对现有策略的改进”，
 *   不是纳什意义下的完美博弈树；
 * - 只使用公开信息，隐藏手牌来自 `sampleWorlds`，绝不读取真实底牌。
 */

import type { PlayObservation } from './aiObservation';
import { buildPublicKnowledge } from './aiKnowledge';
import { estimateThreats } from './aiThreat';
import { rankCandidates } from './aiPolicy';
import type { PlayParams } from './playParams';
import type { Position } from '../models/game';
import { sampleWorlds, type SampledWorld } from './worldSampler';
import { rolloutFromObservation } from '../sim/rollout';

export interface SearchPlayOptions {
  /** 采样世界数，默认 8。 */
  worlds?: number;
  /** 参与搜索的快速策略前排候选数，默认 5。 */
  candidateLimit?: number;
  /** 所有座位默认的出牌参数。 */
  params?: PlayParams;
  /** 按座位覆盖的出牌参数。 */
  policies?: Partial<Record<Position, PlayParams>>;
  /** 采样盐，默认 0。 */
  salt?: number;
  /** 直接注入世界（离线评测 / 单元测试）。提供后不再采样。 */
  worldsInput?: SampledWorld[];
  /** 必须参与搜索的额外候选（例如玩家当前悬停的牌）。 */
  extraCandidates?: number[];
  /** 评估全部合法牌，而不是只取快速策略前排。 */
  includeAllLegal?: boolean;
}

export interface SearchCandidate {
  card: number;
  /** 各世界本队小分的平均值。 */
  mean: number;
  median: number;
  min: number;
  max: number;
  stdDev: number;
  /** 相对首选的平均分差（≥ 0）。 */
  gap: number;
  samples: number;
  /** 快速策略中的排序位置，0 为最高。 */
  fastRank: number;
  /** 该候选在多少个采样世界中取得最高收益（0..1）。 */
  winRate: number;
}

export interface SearchPlayResult {
  /** 搜索推荐牌。 */
  best: number;
  /** 按平均收益从高到低排序的候选。 */
  candidates: SearchCandidate[];
  worldCount: number;
  /** 未搜索时快速策略的首选，便于对比。 */
  fastCard: number;
  /** 搜索结果是否与快速策略不同。 */
  overridesFast: boolean;
  elapsedMs: number;
}

function now(): number {
  return typeof performance !== 'undefined' ? performance.now() : Date.now();
}

function mean(values: readonly number[]): number {
  if (values.length === 0) return 0;
  let sum = 0;
  for (const value of values) sum += value;
  return sum / values.length;
}

function median(values: readonly number[]): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 0 ? (sorted[mid - 1] + sorted[mid]) / 2 : sorted[mid];
}

function stdDev(values: readonly number[], average: number): number {
  if (values.length <= 1) return 0;
  let sum = 0;
  for (const value of values) sum += (value - average) ** 2;
  return Math.sqrt(sum / values.length);
}

/** 只计算快速策略首选，供搜索不可用或超时时的回退。 */
export function fastPreferredPlay(
  obs: PlayObservation,
  params?: PlayParams,
): number {
  const knowledge = buildPublicKnowledge(obs);
  const threat = estimateThreats(obs, knowledge, params?.mode);
  return rankCandidates(obs, knowledge, threat, params?.weights)[0]?.card ?? obs.legalCards[0];
}

/**
 * 搜索当前最佳出牌。
 *
 * 复杂度约为 `候选数 × 世界数 × 剩余出牌数`。默认 5 × 8 只适合提示/复盘；
 * 真实对局 AI 仍应使用 fast 档，避免每个回合数百毫秒的延迟。
 */
export function searchBestPlay(
  obs: PlayObservation,
  options: SearchPlayOptions = {},
): SearchPlayResult {
  const startedAt = now();
  if (obs.legalCards.length === 0) throw new Error('没有合法出牌');

  const knowledge = buildPublicKnowledge(obs);
  const threat = estimateThreats(obs, knowledge, options.params?.mode);
  const fastRanked = rankCandidates(obs, knowledge, threat, options.params?.weights);
  const fastOrder = fastRanked.map((item) => item.card);
  const fastCard = fastOrder[0] ?? obs.legalCards[0];

  if (obs.legalCards.length === 1) {
    return {
      best: obs.legalCards[0],
      candidates: [],
      worldCount: 0,
      fastCard,
      overridesFast: false,
      elapsedMs: now() - startedAt,
    };
  }

  const limit = Math.max(1, Math.floor(options.candidateLimit ?? 5));
  const selected: number[] = [];
  const pushCandidate = (card: number): void => {
    if (obs.legalCards.includes(card) && !selected.includes(card)) selected.push(card);
  };

  if (options.includeAllLegal) {
    for (const card of obs.legalCards) pushCandidate(card);
  } else {
    for (const card of fastOrder.slice(0, limit)) pushCandidate(card);
  }
  for (const card of options.extraCandidates ?? []) pushCandidate(card);

  const worlds =
    options.worldsInput ??
    sampleWorlds(obs, {
      count: Math.max(1, Math.floor(options.worlds ?? 8)),
      salt: options.salt ?? 0,
    });

  if (worlds.length === 0) {
    return {
      best: fastCard,
      candidates: [],
      worldCount: 0,
      fastCard,
      overridesFast: false,
      elapsedMs: now() - startedAt,
    };
  }

  const utilities = new Map<number, number[]>();
  for (const card of selected) utilities.set(card, []);

  for (const world of worlds) {
    for (const card of selected) {
      const outcome = rolloutFromObservation(obs, world.hands, {
        params: options.params,
        policies: options.policies,
        forcedCard: card,
      });
      utilities.get(card)?.push(outcome.teamScore);
      if (!outcome.forcedCardUsed) {
        // 候选来自 legalCards，正常不会失败；仍显式记录，避免静默错位。
        utilities.get(card)?.pop();
      }
    }
  }

  const worldWins = new Map<number, number>();
  for (const card of selected) worldWins.set(card, 0);
  for (let worldIndex = 0; worldIndex < worlds.length; worldIndex += 1) {
    let bestScore = -Infinity;
    let bestCards: number[] = [];
    for (const card of selected) {
      const value = utilities.get(card)?.[worldIndex];
      if (value === undefined) continue;
      if (value > bestScore) {
        bestScore = value;
        bestCards = [card];
      } else if (value === bestScore) {
        bestCards.push(card);
      }
    }
    if (bestCards.length === 1) {
      worldWins.set(bestCards[0], (worldWins.get(bestCards[0]) ?? 0) + 1);
    } else if (bestCards.length > 1) {
      // 平局世界按均分计入，保证每个世界的权重为 1。
      const share = 1 / bestCards.length;
      for (const card of bestCards) {
        worldWins.set(card, (worldWins.get(card) ?? 0) + share);
      }
    }
  }

  const summaries: SearchCandidate[] = selected.map((card) => {
    const values = utilities.get(card) ?? [];
    const average = mean(values);
    return {
      card,
      mean: average,
      median: median(values),
      min: values.length > 0 ? Math.min(...values) : 0,
      max: values.length > 0 ? Math.max(...values) : 0,
      stdDev: stdDev(values, average),
      gap: 0,
      samples: values.length,
      fastRank: fastOrder.indexOf(card),
      winRate: worlds.length > 0 ? (worldWins.get(card) ?? 0) / worlds.length : 0,
    };
  });

  summaries.sort(
    (a, b) => b.mean - a.mean || a.fastRank - b.fastRank || a.card - b.card,
  );
  const topMean = summaries[0]?.mean ?? 0;
  for (const item of summaries) item.gap = Math.max(0, topMean - item.mean);

  const best = summaries[0]?.card ?? fastCard;
  return {
    best,
    candidates: summaries,
    worldCount: worlds.length,
    fastCard,
    overridesFast: best !== fastCard,
    elapsedMs: now() - startedAt,
  };
}
