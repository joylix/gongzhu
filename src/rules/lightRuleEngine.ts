/**
 * 亮牌决策引擎：实现 `docs/拱猪亮牌规则_V2.0.md` 的模块 A→E。
 *
 * 模块 A→D 是 V1.0 的概率基线；模块 E 在此基础上叠加绝对分与手牌结构
 * 实战规则（安全否决 > 结构强制 > 牌型下限 > 概率/互斥/采样）。
 *
 * 该引擎是纯函数；规则由调用方注入（默认读取当前热插拔规则注册表），
 * 因此管理员更新规则后，下一次推荐/提交亮牌会立即使用新参数。
 */

import {
  HEART_A,
  PIG,
  SHEEP,
  TRANSFORMER,
  getRank,
  getSuit,
  type SuitIndex,
} from '../models/card';
import { ORDER, type Position } from '../models/game';
import { makeRng } from '../core/rng';
import {
  LIGHT_KEYS,
  type LightFlag,
  type LightKey,
  type LightKeyValues,
  type LightRuleConfig,
  type ShapeBonusConfig,
} from './lightRuleConfig';
import {
  evaluatePracticalRules,
  type HandProfile,
  type PracticalEvaluation,
} from './lightPracticalRules';
import { getActiveLightRule } from './lightRuleRegistry';

export interface SlamProbabilityInput {
  /** 本队达成“猪满贯”（猪 + 羊 + 变压器 + 全红）的概率估算 */
  selfDragon: number;
  /** 本队达成全红的概率估算 */
  selfAllRed: number;
  /** 对方达成猪满贯的概率估算 */
  oppDragon: number;
  /** 对方达成全红的概率估算 */
  oppAllRed: number;
}

export interface LightDecisionInput {
  hand: number[];
  position: Position;
  teamSmallScore: number;
  opponentSmallScore: number;
  dealIndex: number;
  /** 发牌种子，用于可复现采样 */
  dealSeed?: number;
  /** 已公开的亮牌（open 模式）；hidden 模式应传空数组 */
  litCards?: number[];
  /** 已提交亮牌数量（hidden 模式唯一可用信息） */
  litCount?: number;
  /** 显式注入规则；缺省使用当前激活规则 */
  rule?: LightRuleConfig;
  /** 模块 C 启用时由外部估算器提供；缺省时 F_slam=1 */
  slam?: SlamProbabilityInput;
}

export interface LightDecisionDebug {
  flag: LightFlag;
  x: number;
  sMe: number;
  sOp: number;
  P_base: Partial<LightKeyValues>;
  F_card: Partial<LightKeyValues>;
  F_slam: Partial<LightKeyValues>;
  P_raw: Partial<LightKeyValues>;
  F_mutex: number;
  P_eff: Partial<LightKeyValues>;
  threshold: Partial<LightKeyValues>;
  candidates: LightKey[];
  final: LightKey[];
  practical: {
    profile: HandProfile;
    vetoed: LightKey[];
    allowed: LightKey[];
    forced: LightKey[];
    floors: Partial<LightKeyValues>;
    notes: string[];
  };
}

export interface LightDecision {
  cards: number[];
  keys: LightKey[];
  debug: LightDecisionDebug;
}

const KEY_TO_CARD: Record<LightKey, number> = {
  pig: PIG,
  hA: HEART_A,
  sheep: SHEEP,
  trans: TRANSFORMER,
};

const KEY_SUIT: Record<Exclude<LightKey, 'hA'>, SuitIndex> = {
  pig: 3,
  sheep: 1,
  trans: 0,
};

const KIND_INDEX: Record<LightKey, number> = { pig: 0, hA: 1, sheep: 2, trans: 3 };

const MUTEX_PAIRS: Array<[LightKey, LightKey]> = [
  ['pig', 'hA'],
  ['pig', 'sheep'],
  ['pig', 'trans'],
  ['hA', 'sheep'],
  ['hA', 'trans'],
  ['sheep', 'trans'],
];

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

function sigma(value: number): number {
  return 1 / (1 + Math.exp(-value));
}

function round(value: number): number {
  return Math.round(value * 1e6) / 1e6;
}

function classifyBranch(x: number, rule: LightRuleConfig): LightFlag {
  if (x <= rule.branches.desperate_threshold) return 'desperate';
  if (x <= rule.branches.gamble_threshold) return 'gamble';
  if (x >= rule.branches.rush_threshold) return 'rush';
  return 'normal';
}

function branchStrength(x: number, flag: LightFlag, rule: LightRuleConfig): number {
  if (flag === 'desperate') {
    const span = Math.max(1e-9, 1 + rule.branches.desperate_threshold);
    return clamp((-x + rule.branches.desperate_threshold) / span, 0, 1);
  }
  if (flag === 'gamble') {
    const span = Math.max(1e-9, rule.branches.gamble_threshold - rule.branches.desperate_threshold);
    return clamp(
      (-x + rule.branches.gamble_threshold) / span,
      0,
      1,
    );
  }
  if (flag === 'rush') {
    const span = Math.max(1e-9, 1 - rule.branches.rush_threshold);
    return clamp((x - rule.branches.rush_threshold) / span, 0, 1);
  }
  return 0;
}

function moduleA(x: number, flag: LightFlag, rule: LightRuleConfig): LightKeyValues {
  const a = rule.module_a;
  const base: LightKeyValues = {
    pig: sigma(a.pig.k * x - a.pig.b),
    hA: sigma(a.hA.k * x - a.hA.b),
    sheep: sigma(-a.sheep.k * x + a.sheep.b),
    trans: sigma(a.trans.k * x - a.trans.b),
  };

  const strength = branchStrength(x, flag, rule);
  if (strength <= 0) return base;

  const targets = a.targets[flag] ?? {};
  const result: LightKeyValues = { ...base };
  for (const key of LIGHT_KEYS) {
    const target = targets[key];
    if (flag === 'rush' && (key === 'pig' || key === 'hA')) {
      // 冲锋阶段猪与红桃 A 只减不增，避免临界点自伤。
      result[key] = base[key] * (1 - strength);
      continue;
    }
    if (target === undefined) continue;
    result[key] = base[key] + strength * (target - base[key]);
  }
  for (const key of LIGHT_KEYS) result[key] = clamp(result[key], 0, 1);
  return result;
}

function cardsOfSuit(hand: number[], suit: SuitIndex): number[] {
  return hand.filter((card) => getSuit(card) === suit);
}

function topCount(cards: number[]): number {
  let count = 0;
  for (const card of cards) {
    const rank = getRank(card);
    if (rank === 12) count += 1;
    else if (rank === 11 || rank === 10) count += 0.5;
  }
  return count;
}

function lowCount(cards: number[]): number {
  return cards.filter((card) => getRank(card) <= 9).length;
}

function countFactor(table: Record<string, number>, length: number): number {
  const direct = table[String(length)];
  if (direct !== undefined) return direct;
  const plus = Object.entries(table)
    .filter(([key]) => key.endsWith('+'))
    .map(([key, value]) => [Number.parseInt(key, 10), value] as const)
    .filter(([minimum]) => Number.isFinite(minimum))
    .sort((a, b) => b[0] - a[0]);
  for (const [minimum, value] of plus) {
    if (length >= minimum) return value;
  }
  const numericKeys = Object.keys(table)
    .map(Number)
    .filter((value) => Number.isFinite(value))
    .sort((a, b) => a - b);
  const fallback = numericKeys.length > 0 ? table[String(numericKeys[numericKeys.length - 1])] : 1;
  return fallback ?? 1;
}

function pointWeight(card: number): number {
  const rank = getRank(card);
  if (rank === 12) return 1.0;
  if (rank === 11) return 0.85;
  if (rank === 10) return 0.65;
  if (rank === 9) return 0.45;
  if (rank === 8) return 0.3;
  return 0.15;
}

function pointsFactor(cards: number[], rule: LightRuleConfig): number {
  if (cards.length === 0) return 1;
  const weights = cards.map(pointWeight);
  const top = Math.max(...weights);
  const average = weights.reduce((sum, value) => sum + value, 0) / weights.length;
  const p = rule.module_b.points;
  const raw = 1 + p.gamma * Math.tanh(p.delta * (p.kappa * top + (1 - p.kappa) * average - p.theta));
  return clamp(raw, 0.2, 1.8);
}

function controlFactor(cards: number[], rule: LightRuleConfig): number {
  const c = rule.module_b.control;
  const gate = sigma(c.mu1 * (cards.length - 5) + c.mu2 * (topCount(cards) - 1) + c.mu3 * lowCount(cards));
  return sigma(c.eta * (gate - 0.5));
}

function heartAStructure(hand: number[]): { hearts: number[]; banned: boolean } {
  const hearts = cardsOfSuit(hand, 2);
  const hasK = hearts.some((card) => getRank(card) === 11);
  const hasQ = hearts.some((card) => getRank(card) === 10);
  // “红桃仅 A（或 A + ≤2 小牌），且无 K、Q”：常规/冲锋分支禁亮。
  const banned = hearts.includes(HEART_A) && hearts.length <= 3 && !hasK && !hasQ;
  return { hearts, banned };
}

/** 零风险变压器：红桃门/猪门持 A 或 K，或任一门的顶尖牌且该门长度 ≤2。 */
export function isZeroRiskTransformer(hand: number[]): boolean {
  const suits: SuitIndex[] = [0, 1, 2, 3];
  for (const suit of suits) {
    const cards = cardsOfSuit(hand, suit);
    const hasTop = cards.some((card) => {
      const rank = getRank(card);
      return rank === 12 || rank === 11;
    });
    if (!hasTop) continue;
    // 红桃门 / 猪门持 A 或 K：无论长度都是风险张。
    if (suit === 2 || suit === 3) return false;
    // 任一门的顶尖牌且该门长度 ≤2：也是风险张。
    if (cards.length <= 2) return false;
  }
  return true;
}

/** 除目标关键牌外，是否还存在大红桃（默认 J 及以上）。 */
function hasBigHeart(
  hand: number[],
  config: ShapeBonusConfig,
  exclude?: number,
): boolean {
  return cardsOfSuit(hand, 2).some(
    (card) => card !== exclude && getRank(card) >= config.big_heart_min_rank,
  );
}

/** 是否持有猪圈（默认黑桃 A/K）。 */
function hasPigPen(hand: number[], config: ShapeBonusConfig): boolean {
  return cardsOfSuit(hand, 3).some(
    (card) => getRank(card) >= config.pig_pen_min_rank,
  );
}

/**
 * 短套结构例外的“安全结构”前提：
 * - 无大红桃；亮 ♥A 时把 ♥A 本身排除，避免目标牌自我否决；
 * - 无猪圈（默认 ♠A/K）。
 */
function isSafeShapeHand(
  hand: number[],
  kind: LightKey,
  config: ShapeBonusConfig,
): boolean {
  if (!config.enabled) return false;
  if (hasBigHeart(hand, config, kind === 'hA' ? HEART_A : undefined)) return false;
  if (hasPigPen(hand, config)) return false;
  return true;
}

/** 其他花色中是否存在 0～N 张的短套（默认包含缺门与单张）。 */
function hasShortOtherSuit(
  hand: number[],
  targetSuit: SuitIndex,
  maxCards: number,
): boolean {
  for (const suit of [0, 1, 2, 3] as SuitIndex[]) {
    if (suit === targetSuit) continue;
    if (cardsOfSuit(hand, suit).length <= maxCards) return true;
  }
  return false;
}

/**
 * 短套结构奖励：在“安全结构”下，对特定短套关键牌给出牌型因子下限。
 * 只影响概率，不构成硬性亮牌；仍受模块 A 否决、下游 5.4 约束和模块 D 阈值控制。
 */
function shapeBonusFactor(
  kind: LightKey,
  hand: number[],
  config: ShapeBonusConfig,
): number {
  if (!isSafeShapeHand(hand, kind, config)) return 0;

  if (kind === 'trans') {
    const clubs = cardsOfSuit(hand, 0);
    if (!clubs.includes(TRANSFORMER)) return 0;
    if (clubs.length === 2) return config.trans_two_clubs_floor;
    if (
      clubs.length === 3 &&
      clubs.some((card) => getRank(card) <= 1)
    ) {
      return config.trans_three_clubs_floor;
    }
    return 0;
  }

  if (kind === 'sheep') {
    const diamonds = cardsOfSuit(hand, 1);
    return diamonds.length === 3 && diamonds.includes(SHEEP)
      ? config.sheep_three_diamonds_floor
      : 0;
  }

  if (kind === 'pig') {
    const spades = cardsOfSuit(hand, 3);
    return spades.length === 4 &&
      spades.includes(PIG) &&
      hasShortOtherSuit(hand, 3, config.short_suit_max_cards)
      ? config.pig_four_spades_floor
      : 0;
  }

  if (kind === 'hA') {
    const hearts = cardsOfSuit(hand, 2);
    return hearts.length === 4 &&
      hearts.includes(HEART_A) &&
      hasShortOtherSuit(hand, 2, config.short_suit_max_cards)
      ? config.hA_four_hearts_floor
      : 0;
  }

  return 0;
}

function moduleB(
  kind: LightKey,
  hand: number[],
  rule: LightRuleConfig,
): number {
  const b = rule.module_b;
  const [minFactor, maxFactor] = b.card_factor_range;

  if (kind === 'hA') {
    const { hearts, banned } = heartAStructure(hand);
    const h = b.hA;
    const feasibility = sigma(
      h.lambda1 * (hearts.length - 4) + h.lambda2 * (topCount(hearts) - 1) - h.lambda3 * lowCount(hearts),
    );
    const fHA = banned ? Math.min(feasibility, 0.1) : feasibility;
    const control = Math.max(
      controlFactor(hearts, rule),
      sigma(b.control.nu1 * (2 - hearts.length) + b.control.nu2 * (topCount(hearts) - 1.5)),
    );
    const factor = clamp(fHA * pointsFactor(hearts, rule) * control, minFactor, maxFactor);
    return Math.max(factor, shapeBonusFactor('hA', hand, b.shape_bonus));
  }

  const suit = KEY_SUIT[kind];
  const cards = cardsOfSuit(hand, suit);
  let cnt = countFactor(b.count_factor[kind], cards.length);

  if (kind === 'pig') {
    if (cards.length === 1) cnt = Math.max(cnt, b.single_spade_pig_factor);
    if (cards.length === 3) cnt = clamp(cnt, 0.55, 0.6);
  }

  if (kind === 'trans') {
    const zeroRisk = isZeroRiskTransformer(hand);
    if (zeroRisk) cnt = Math.max(cnt, b.zero_risk_trans_floor);
    else if (cards.length === 3) cnt = Math.min(cnt, 0.9);
  }

  const factor = clamp(cnt * pointsFactor(cards, rule) * controlFactor(cards, rule), minFactor, maxFactor);
  const shapeFloor = shapeBonusFactor(kind, hand, b.shape_bonus);
  if (kind === 'trans' && isZeroRiskTransformer(hand)) {
    return Math.max(factor, b.zero_risk_trans_floor, shapeFloor);
  }
  return Math.max(factor, shapeFloor);
}

function moduleC(
  kind: LightKey,
  flag: LightFlag,
  rule: LightRuleConfig,
  slam?: SlamProbabilityInput,
): number {
  if (!rule.module_c.enabled || !slam) return 1;
  const [oppWeight, selfWeight] = rule.module_c.weights[flag][kind];
  const oppRisk =
    kind === 'pig' || kind === 'sheep'
      ? slam.oppDragon
      : Math.max(slam.oppAllRed, slam.oppDragon);
  const selfChance =
    kind === 'pig' || kind === 'sheep'
      ? slam.selfDragon
      : Math.max(slam.selfAllRed, slam.selfDragon);
  const raw = (1 - oppWeight * clamp(oppRisk, 0, 1)) * (1 + selfWeight * clamp(selfChance, 0, 1));
  const ranges: Record<LightKey, [number, number]> = {
    pig: [0.2, 1.6],
    hA: [0.15, 1.7],
    sheep: [0.3, 1.8],
    trans: [0.2, 2.0],
  };
  const [min, max] = ranges[kind];
  return clamp(raw, min, max);
}

function mutexFactor(set: LightKey[], flag: LightFlag, rule: LightRuleConfig): number {
  if (set.length <= 1) return 1;
  const mutex = rule.module_d.mutex;
  let factor = 1;
  for (let i = 0; i < set.length; i++) {
    for (let j = i + 1; j < set.length; j++) {
      const pair = MUTEX_PAIRS.find(
        ([a, b]) =>
          (a === set[i] && b === set[j]) || (a === set[j] && b === set[i]),
      );
      if (!pair) continue;
      const value = mutex[`${pair[0]}+${pair[1]}`]?.[flag] ?? 1;
      factor = Math.min(factor, value);
    }
  }
  if (set.length >= 3) factor = Math.min(factor, mutex.three_plus?.[flag] ?? 1);
  return factor;
}

function deriveRandom(
  seed: number,
  position: Position,
  dealIndex: number,
  kind: LightKey,
): number {
  let hash = seed >>> 0;
  hash = Math.imul(hash ^ (ORDER.indexOf(position) + 1), 0x9e3779b1) >>> 0;
  hash = Math.imul(hash ^ (dealIndex + 1), 0x85ebca6b) >>> 0;
  hash = Math.imul(hash ^ (KIND_INDEX[kind] + 1), 0xc2b2ae35) >>> 0;
  hash ^= hash >>> 16;
  hash = Math.imul(hash, 0x7feb352d) >>> 0;
  hash ^= hash >>> 15;
  return makeRng(hash >>> 0)();
}

/**
 * 模块 D 之后的反事实修正（默认关闭）。
 *
 * 历史评估显示：默认规则系统性少亮羊、多亮变压器，并在长红桃时少亮 ♥A。
 * 该修正只在显式启用 `module_d.post_adjust.enabled` 时生效，V1.0 行为不变。
 */
function applyPostAdjust(
  keys: LightKey[],
  hand: number[],
  rule: LightRuleConfig,
  x: number,
  nMax: number,
  candidates: LightKey[],
): LightKey[] {
  const config = rule.module_d.post_adjust;
  if (!config?.enabled) return keys;

  // 修正不能突破当前分支的 N_max，保持与 V1.0 上限一致。
  const limit = Math.min(config.max_lights, nMax);
  const allowed = new Set(candidates);

  const selected = new Set(keys);
  const suitLength = (suit: SuitIndex): number =>
    hand.filter((card) => getSuit(card) === suit).length;

  if (
    selected.has('trans') &&
    suitLength(0) >= config.trans_remove_min_suit
  ) {
    selected.delete('trans');
  }
  // 羊的硬否决优先于所有修正：对方领先 800 分以上时不补亮羊。
  if (
    allowed.has('sheep') &&
    x > rule.branches.sheep_veto_threshold &&
    hand.includes(SHEEP) &&
    !selected.has('sheep') &&
    suitLength(1) >= config.sheep_min_suit
  ) {
    selected.add('sheep');
  }
  if (
    allowed.has('hA') &&
    hand.includes(HEART_A) &&
    !selected.has('hA') &&
    suitLength(2) >= config.hA_min_suit
  ) {
    selected.add('hA');
  }

  if (selected.size > limit) {
    // 超限时优先丢弃变压器、猪，再丢 ♥A，最后才丢羊。
    for (const key of ['trans', 'pig', 'hA', 'sheep'] as LightKey[]) {
      if (selected.size <= limit) break;
      selected.delete(key);
    }
  }

  return LIGHT_KEYS.filter((key) => selected.has(key));
}

/**
 * 应用模块 E 的最终结果：
 * 1. 删除被绝对分/结构否决的牌；
 * 2. 按优先级加入结构强制牌，必要时替换概率最低的非强制牌；
 * 3. 保持 LIGHT_KEYS 的固定顺序，便于测试与展示。
 */
function applyPracticalOverrides(
  keys: LightKey[],
  practical: PracticalEvaluation,
  nMax: number,
  pEff: Partial<LightKeyValues>,
): LightKey[] {
  const selected = keys.filter((key) => !practical.vetoed.has(key));
  const forcedKeys = new Set(practical.forced.map((item) => item.key));

  for (const item of practical.forced) {
    if (selected.includes(item.key)) continue;
    if (selected.length < nMax) {
      selected.push(item.key);
      pEff[item.key] = 1;
      continue;
    }
    if (selected.length === 0) continue;

    // 已满：替换概率最低的非强制牌；若全是更高优先级的强制牌，则放弃。
    let dropIndex = -1;
    let dropScore = Number.POSITIVE_INFINITY;
    for (let i = 0; i < selected.length; i++) {
      const key = selected[i];
      if (forcedKeys.has(key)) continue;
      const score = pEff[key] ?? 0;
      if (score < dropScore) {
        dropScore = score;
        dropIndex = i;
      }
    }
    if (dropIndex < 0) continue;
    selected.splice(dropIndex, 1);
    selected.push(item.key);
    pEff[item.key] = 1;
  }

  for (const key of LIGHT_KEYS) {
    if (!selected.includes(key)) delete pEff[key];
  }
  return LIGHT_KEYS.filter((key) => selected.includes(key));
}

/** 亮牌规划：采样前的全部确定性中间结果。 */
export interface LightPlan {
  flag: LightFlag;
  x: number;
  sMe: number;
  sOp: number;
  nMax: number;
  pBase: LightKeyValues;
  fCard: Partial<LightKeyValues>;
  fSlam: Partial<LightKeyValues>;
  pRaw: Partial<LightKeyValues>;
  fMutex: number;
  pEff: Partial<LightKeyValues>;
  /** 已通过模块 D 阈值、但仍需采样的候选集合。 */
  set: LightKey[];
  candidates: LightKey[];
  practical: PracticalEvaluation;
}

/** 反事实表需要的“某种采样结果 → 最终提交”的概率条目。 */
export interface LightSubsetProbability {
  keys: LightKey[];
  cards: number[];
  probability: number;
}

/** 公开分支分类，供离线评估按 normal/gamble/desperate/rush 分层。 */
export function classifyLightBranch(x: number, rule: LightRuleConfig): LightFlag {
  return classifyBranch(x, rule);
}

/** 关键牌到亮牌键的映射；非关键牌返回 undefined。 */
export function lightKeyOfCard(card: number): LightKey | undefined {
  return LIGHT_KEYS.find((key) => KEY_TO_CARD[key] === card);
}

function prepareLightPlan(input: LightDecisionInput, rule: LightRuleConfig): LightPlan {
  const sMe = clamp(input.teamSmallScore / rule.meta.s_ref, -1, 1);
  const sOp = clamp(input.opponentSmallScore / rule.meta.s_ref, -1, 1);
  const x = clamp(
    (input.teamSmallScore - input.opponentSmallScore) / rule.meta.s_ref,
    -1,
    1,
  );
  const flag = classifyBranch(x, rule);
  const pBase = moduleA(x, flag, rule);
  const practical = evaluatePracticalRules(
    { hand: input.hand, sMe, sOp, x, flag },
    rule.module_e,
  );

  // A 模块硬否决：对方领先 800 分以上时羊概率归零，任何因子不得复活。
  // V2.0 启用模块 E 后，改由绝对分否决统一处理（敌方正/负极限）。
  if (!rule.module_e.enabled && x <= rule.branches.sheep_veto_threshold) {
    pBase.sheep = 0;
  }
  for (const key of practical.vetoed) pBase[key] = 0;

  const alreadyLit = new Set(input.litCards ?? []);
  const heldKeys = LIGHT_KEYS.filter(
    (key) => input.hand.includes(KEY_TO_CARD[key]) && !alreadyLit.has(KEY_TO_CARD[key]),
  );

  const hearts = heartAStructure(input.hand);
  // 模块 E 已显式允许的 ♥A 结构（单张无忧、HAKQ、HAxxx、5+ 张等）不再套用
  // V1.0 的“短红桃无 K/Q 常规禁亮”；未允许时仍保留原结构性禁亮。
  const structuralBanHA =
    !practical.allowed.has('hA') &&
    hearts.banned &&
    (flag === 'normal' || flag === 'rush');
  // §6.2/§6.7：猪门恰好 3 张时，常规分支硬性不推荐亮猪。
  // 绝境/搏杀分支仍保留规则文档允许的赌博性亮猪。
  const structuralBanPig = flag === 'normal' && cardsOfSuit(input.hand, 3).length === 3;

  const fCard: Partial<LightKeyValues> = {};
  const fSlam: Partial<LightKeyValues> = {};
  const pRaw: Partial<LightKeyValues> = {};
  for (const key of heldKeys) {
    let cardFactor = moduleB(key, input.hand, rule);
    // 模块 E 的结构性牌型因子下限先于分支约束应用，确保冲锋分支的
    // “负分牌只减不增”仍然拥有最终否决权。
    const floor = practical.factorFloors[key];
    if (floor !== undefined) cardFactor = Math.max(cardFactor, floor);
    // 5.4 下游约束：防止后续牌型因子反向抵消模块 A 的分支意图。
    if (flag === 'desperate' && (key === 'trans' || key === 'hA')) {
      cardFactor = Math.max(cardFactor, 1);
    }
    if (flag === 'rush' && (key === 'pig' || key === 'hA')) {
      cardFactor = Math.min(cardFactor, 1);
    }
    fCard[key] = cardFactor;
    fSlam[key] = moduleC(key, flag, rule, input.slam);
    pRaw[key] = clamp((pBase[key] ?? 0) * (fCard[key] ?? 1) * (fSlam[key] ?? 1), 0, 1);
  }

  const candidates = heldKeys
    .filter((key) => {
      if (structuralBanHA && key === 'hA') return false;
      if (structuralBanPig && key === 'pig') return false;
      if (pBase[key] <= 0) return false;
      return true;
    })
    .sort((a, b) => {
      const diff = (pRaw[b] ?? 0) - (pRaw[a] ?? 0);
      return diff !== 0 ? diff : KIND_INDEX[a] - KIND_INDEX[b];
    });

  // 结构强制牌即使因分支压制导致 P_base=0，也要进入候选/调试列表。
  for (const item of practical.forced) {
    if (
      heldKeys.includes(item.key) &&
      !practical.vetoed.has(item.key) &&
      !candidates.includes(item.key)
    ) {
      candidates.push(item.key);
    }
  }

  const set: LightKey[] = [];
  const nMax = rule.module_d.n_max[flag];
  for (const key of candidates) {
    if (set.length >= nMax) break;
    if (flag === 'rush' && (key === 'pig' || key === 'hA')) {
      const hasOther = set.some((item) => item === 'pig' || item === 'hA');
      if (hasOther) continue;
    }
    const nextFactor = mutexFactor([...set, key], flag, rule);
    if ((pRaw[key] ?? 0) * nextFactor >= rule.module_d.threshold[flag][key]) {
      set.push(key);
    }
  }

  const fMutex = mutexFactor(set, flag, rule);
  const pEff: Partial<LightKeyValues> = {};
  for (const key of set) pEff[key] = clamp((pRaw[key] ?? 0) * fMutex, 0, 1);

  return {
    flag,
    x,
    sMe,
    sOp,
    nMax,
    pBase,
    fCard,
    fSlam,
    pRaw,
    fMutex,
    pEff,
    set,
    candidates,
    practical,
  };
}

interface AppliedLightPlan {
  keys: LightKey[];
  cards: number[];
  pEff: Partial<LightKeyValues>;
}

/** 把某次采样结果套用模块 D 后置修正与模块 E 强制/否决。 */
function applyLightPlan(
  plan: LightPlan,
  sampled: LightKey[],
  input: LightDecisionInput,
  rule: LightRuleConfig,
): AppliedLightPlan {
  const pEff: Partial<LightKeyValues> = { ...plan.pEff };
  const alreadyLit = new Set(input.litCards ?? []);
  let adjusted = applyPostAdjust(
    sampled,
    input.hand,
    rule,
    plan.x,
    plan.nMax,
    plan.candidates,
  );

  if (rule.module_e.enabled) {
    adjusted = applyPracticalOverrides(adjusted, plan.practical, plan.nMax, pEff);
  } else {
    // V1.0 兼容：5 张红桃含 ♥A 时直接亮 ♥A（己方小分 ≤ -800 时除外）。
    const heartsInHand = cardsOfSuit(input.hand, 2);
    const fiveHeartHA = heartsInHand.length === 5 && heartsInHand.includes(HEART_A);
    if (fiveHeartHA && !alreadyLit.has(HEART_A)) {
      if (input.teamSmallScore <= -800) {
        for (let i = adjusted.length - 1; i >= 0; i--) {
          if (adjusted[i] === 'hA') {
            adjusted.splice(i, 1);
            delete pEff.hA;
          }
        }
      } else if (!adjusted.includes('hA') && adjusted.length < plan.nMax) {
        adjusted.push('hA');
        pEff.hA = 1;
      }
    }
  }

  return {
    keys: adjusted,
    cards: adjusted.map((key) => KEY_TO_CARD[key]),
    pEff,
  };
}

/**
 * 计算一次亮牌决策。
 * 返回的 cards 已经过滤“非本人持有/全局已亮/硬禁止”，可直接提交。
 */
export function decideLights(input: LightDecisionInput): LightDecision {
  const rule = input.rule ?? getActiveLightRule();
  const plan = prepareLightPlan(input, rule);
  const final: LightKey[] = [];
  for (const key of plan.set) {
    if (final.length >= plan.nMax) break;
    if (rule.sampling.mode === 'threshold') {
      if ((plan.pEff[key] ?? 0) >= rule.module_d.threshold[plan.flag][key]) final.push(key);
      continue;
    }
    const random = deriveRandom(input.dealSeed ?? 0, input.position, input.dealIndex, key);
    if (random <= (plan.pEff[key] ?? 0)) final.push(key);
  }

  const applied = applyLightPlan(plan, final, input, rule);

  return {
    cards: applied.cards,
    keys: applied.keys,
    debug: {
      flag: plan.flag,
      x: round(plan.x),
      sMe: round(plan.sMe),
      sOp: round(plan.sOp),
      P_base: mapValues(plan.pBase, round),
      F_card: mapValues(plan.fCard, round),
      F_slam: mapValues(plan.fSlam, round),
      P_raw: mapValues(plan.pRaw, round),
      F_mutex: round(plan.fMutex),
      P_eff: mapValues(applied.pEff, round),
      threshold: mapValues(rule.module_d.threshold[plan.flag], round),
      candidates: plan.candidates,
      final: applied.keys,
      practical: {
        profile: plan.practical.profile,
        vetoed: [...plan.practical.vetoed],
        allowed: [...plan.practical.allowed],
        forced: plan.practical.forced.map((item) => item.key),
        floors: mapValues(plan.practical.factorFloors, round),
        notes: plan.practical.notes,
      },
    },
  };
}

/**
 * 枚举亮牌规则在给定输入下所有可能提交的子集及其概率。
 *
 * 与 `decideLights` 使用同一套规划与后置修正；random 采样模式下按
 * 每个候选牌的独立伯努利事件精确展开，threshold 模式只有一个结果。
 * 返回结果按 LIGHT_KEYS 顺序规范化，概率之和为 1。
 */
export function enumerateLightSubsets(input: LightDecisionInput): LightSubsetProbability[] {
  const rule = input.rule ?? getActiveLightRule();
  const plan = prepareLightPlan(input, rule);
  const totals = new Map<string, LightSubsetProbability>();

  const addOutcome = (sampled: LightKey[], probability: number): void => {
    if (!(probability > 0)) return;
    const applied = applyLightPlan(plan, sampled, input, rule);
    const order = (key: LightKey): number => LIGHT_KEYS.indexOf(key);
    const keys = [...applied.keys].sort((a, b) => order(a) - order(b));
    const id = keys.join('+');
    const existing = totals.get(id);
    if (existing) {
      existing.probability += probability;
    } else {
      totals.set(id, {
        keys,
        cards: keys.map((key) => KEY_TO_CARD[key]),
        probability,
      });
    }
  };

  if (rule.sampling.mode === 'threshold') {
    const sampled: LightKey[] = [];
    for (const key of plan.set) {
      if (sampled.length >= plan.nMax) break;
      if ((plan.pEff[key] ?? 0) >= rule.module_d.threshold[plan.flag][key]) {
        sampled.push(key);
      }
    }
    addOutcome(sampled, 1);
  } else {
    const walk = (index: number, sampled: LightKey[], probability: number): void => {
      if (sampled.length >= plan.nMax || index >= plan.set.length) {
        addOutcome(sampled, probability);
        return;
      }
      const key = plan.set[index];
      const p = clamp(plan.pEff[key] ?? 0, 0, 1);
      if (p > 0) walk(index + 1, [...sampled, key], probability * p);
      if (p < 1) walk(index + 1, sampled, probability * (1 - p));
    };
    walk(0, [], 1);
  }

  return [...totals.values()].sort((a, b) => {
    if (a.keys.length !== b.keys.length) return a.keys.length - b.keys.length;
    return a.keys.join('+').localeCompare(b.keys.join('+'));
  });
}

function mapValues(
  values: Partial<LightKeyValues>,
  transform: (value: number) => number,
): Partial<LightKeyValues> {
  const output: Partial<LightKeyValues> = {};
  for (const key of LIGHT_KEYS) {
    const value = values[key];
    if (value !== undefined) output[key] = transform(value);
  }
  return output;
}
