/**
 * 模块 E：绝对分与手牌结构实战规则（V2.0）。
 *
 * 该模块只回答三件事：
 * 1. 哪些牌在绝对分/手牌结构上应被硬否决（即使概率高也不亮）；
 * 2. 哪些结构应直接推荐亮（结构强制），或在冲锋分支降级为概率加成；
 * 3. 哪些结构应给牌型因子一个下限（软加成）。
 *
 * 它不替代模块 A→D 的概率基线：安全否决优先，结构强制次之，其余仍由
 * 相对分差概率、互斥与采样决定。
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
import type { LightFlag, LightKey, ModuleEConfig } from './lightRuleConfig';

export interface HandProfile {
  /** 控牌张：J/Q/K/A 的数量。 */
  control: number;
  /** 脱手张：2/3/4/5 的数量。 */
  loose: number;
  /** 中间张：6/7/8/9/10 的数量。 */
  middle: number;
  /** 大牌很少且脱手张很多。 */
  weak: boolean;
  /** 大牌或中间牌较多，容易吃负分或被投入。 */
  strong: boolean;
}

export interface ForcedLight {
  key: LightKey;
  priority: number;
  reason: string;
}

export interface PracticalEvaluation {
  profile: HandProfile;
  /** 硬否决：不进入候选，也不能被后续修正复活。 */
  vetoed: Set<LightKey>;
  /** 允许绕过 V1.0 的结构性禁亮（例如单张 ♥A、HAKQ 等）。 */
  allowed: Set<LightKey>;
  /** 牌型因子下限。 */
  factorFloors: Partial<Record<LightKey, number>>;
  /** 结构强制亮牌，按 priority 从高到低。 */
  forced: ForcedLight[];
  /** 可读的判定说明，供调试与复盘。 */
  notes: string[];
}

export interface PracticalContext {
  hand: number[];
  /** 我方绝对小分，已按 S_ref 归一化并截断到 [-1,1]。 */
  sMe: number;
  /** 敌方绝对小分，已按 S_ref 归一化并截断到 [-1,1]。 */
  sOp: number;
  /** 相对分差 x = sMe - sOp（截断后）。 */
  x: number;
  flag: LightFlag;
}

function cardsOfSuit(hand: number[], suit: SuitIndex): number[] {
  return hand.filter((card) => getSuit(card) === suit);
}

/** 除目标花色外，是否存在 0~maxCards 张的单缺花色。 */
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

function hasRank(cards: number[], rank: number): boolean {
  return cards.some((card) => getRank(card) === rank);
}

function countRankAtLeast(cards: number[], minimum: number): number {
  return cards.filter((card) => getRank(card) >= minimum).length;
}

function buildProfile(hand: number[], config: ModuleEConfig): HandProfile {
  const p = config.profile;
  let control = 0;
  let loose = 0;
  let middle = 0;
  for (const card of hand) {
    const rank = getRank(card);
    if (rank >= p.control_min_rank) control += 1;
    else if (rank <= p.loose_max_rank) loose += 1;
    else if (rank >= p.middle_min_rank && rank <= p.middle_max_rank) middle += 1;
  }
  return {
    control,
    loose,
    middle,
    weak:
      control <= p.weak_control_max &&
      loose >= p.weak_loose_min &&
      middle <= p.weak_middle_max,
    strong:
      control >= p.strong_control_min || middle >= p.strong_middle_min,
  };
}

/**
 * “其他门均为大控制张”：
 * - 该门至少有一张 J 及以上；或
 * - 该门长度不超过 short_suit_max_cards（允许短门无控制张）。
 */
function otherSuitsControlled(
  hand: number[],
  config: ModuleEConfig,
  excludeSuit: SuitIndex,
): boolean {
  for (const suit of [0, 1, 2, 3] as SuitIndex[]) {
    if (suit === excludeSuit) continue;
    const cards = cardsOfSuit(hand, suit);
    const controlled = cards.some(
      (card) => getRank(card) >= config.profile.control_min_rank,
    );
    if (!controlled && cards.length > config.profile.short_suit_max_cards) {
      return false;
    }
  }
  return true;
}

function emptyEvaluation(profile: HandProfile): PracticalEvaluation {
  return {
    profile,
    vetoed: new Set(),
    allowed: new Set(),
    factorFloors: {},
    forced: [],
    notes: [],
  };
}

function addFloor(
  result: PracticalEvaluation,
  key: LightKey,
  value: number,
  note: string,
): void {
  if (!(value > 0)) return;
  result.factorFloors[key] = Math.max(result.factorFloors[key] ?? 0, value);
  result.allowed.add(key);
  result.notes.push(note);
}

function addForce(
  result: PracticalEvaluation,
  key: LightKey,
  priority: number,
  note: string,
): void {
  result.allowed.add(key);
  result.forced.push({ key, priority, reason: note });
  result.notes.push(note);
}

function addVeto(
  result: PracticalEvaluation,
  key: LightKey,
  note: string,
): void {
  result.vetoed.add(key);
  result.allowed.delete(key);
  result.notes.push(note);
}

/**
 * 负分牌（♥A、猪、变压器）在冲锋分支不做结构强制：
 * 只保留概率加成，避免在 +1000 附近因“牌型完美”自伤。
 */
function addNegativeForceOrFloor(
  result: PracticalEvaluation,
  ctx: PracticalContext,
  key: LightKey,
  forceEnabled: boolean,
  priority: number,
  floor: number,
  note: string,
): void {
  if (!forceEnabled || ctx.flag === 'rush') {
    addFloor(result, key, floor, ctx.flag === 'rush' ? `${note}（冲锋分支降级为加成）` : note);
    return;
  }
  addForce(result, key, priority, note);
}

function evaluateHA(
  ctx: PracticalContext,
  config: ModuleEConfig,
  result: PracticalEvaluation,
): void {
  if (!ctx.hand.includes(HEART_A)) return;
  const cfg = config.hA;
  const score = config.score;
  const hearts = cardsOfSuit(ctx.hand, 2);
  const length = hearts.length;
  const hasK = hasRank(hearts, 11);
  const hasQ = hasRank(hearts, 10);
  const hasJ = hasRank(hearts, 9);
  const killWindow =
    ctx.sOp <= score.op_deep_negative && ctx.sMe > score.me_not_near_negative;
  const fourHeartsWindow =
    ctx.sMe > score.me_not_near_negative || ctx.sOp >= score.op_positive;

  // 5 张及以上红桃：一般直接亮；我方接近负分极限时谨慎。
  if (length >= 5) {
    if (cfg.five_plus_caution_veto && ctx.sMe <= score.me_near_negative) {
      addVeto(result, 'hA', `红桃 ${length} 张且我方小分 ≤ ${score.me_near_negative}，不亮 ♥A`);
      return;
    }
    addNegativeForceOrFloor(
      result,
      ctx,
      'hA',
      cfg.five_plus_force,
      100,
      cfg.five_plus_floor,
      `红桃 ${length} 张，按长红桃规则亮 ♥A`,
    );
    return;
  }

  // HAKQJ：4 张或以上红桃含 A/K/Q/J，结构完整。
  if (length >= 4 && hasK && hasQ && hasJ) {
    addNegativeForceOrFloor(
      result,
      ctx,
      'hA',
      cfg.akqj_force,
      95,
      cfg.five_plus_floor,
      'HAKQJ 结构完整，亮 ♥A',
    );
    return;
  }

  // HAKQx：4 张红桃含 A/K/Q 但无 J，最后一张是小红桃。
  //
  // 这类牌既不足以冲全红（只有 4 张），又长期持有 A/K/Q 三张控牌，
  // 亮 ♥A 只会把本来就要自己收下的大红桃再翻一倍，属于典型的
  // “绝对不能亮 ♥A”结构。先大后小、用 A/K/Q 探清红桃分布才是正解。
  if (length >= 4 && hasK && hasQ) {
    addVeto(
      result,
      'hA',
      'HAKQx（4 张红桃含 A/K/Q 且无 J）不足以冲全红，亮 ♥A 只会放大自伤，不亮',
    );
    return;
  }

  // HAKQ：恰好 3 张红桃含 A/K/Q；只在其他门均为大控制张时亮。
  if (length === 3 && hasK && hasQ) {
    if (cfg.akq_control_gate && !otherSuitsControlled(ctx.hand, config, 2)) {
      addVeto(result, 'hA', 'HAKQ 但其他门缺少大控制张，不亮 ♥A');
      return;
    }
    addNegativeForceOrFloor(
      result,
      ctx,
      'hA',
      true,
      88,
      cfg.akq_floor,
      'HAKQ 且其他门受控，亮 ♥A',
    );
    return;
  }

  // HAxxx：恰好 4 张红桃含 A，且没有 K/Q/J。
  if (length === 4 && !hasK && !hasQ && !hasJ) {
    if (!cfg.four_hearts_enabled || !fourHeartsWindow) {
      addVeto(result, 'hA', 'HAxxx 不在允许窗口，不亮 ♥A');
      return;
    }
    addFloor(
      result,
      'hA',
      cfg.four_hearts_floor,
      'HAxxx 且我方未近负分极限或敌方接近正分极限，加成 ♥A',
    );
    return;
  }

  // HAxx / HAx：2~3 张红桃含 A，且没有 K/Q/J。
  if (length >= 2 && length <= 3 && !hasK && !hasQ && !hasJ) {
    if (!killWindow) {
      addVeto(result, 'hA', 'HAxx/HAx 未命中敌方深度负分窗口，不亮 ♥A');
      return;
    }
    addNegativeForceOrFloor(
      result,
      ctx,
      'hA',
      cfg.short_kill_force,
      85,
      cfg.short_kill_floor,
      'HAxx/HAx 且敌方接近负分极限，亮 ♥A',
    );
    return;
  }

  // 单张 ♥A：我方分数无忧时可亮；同时持羊时推荐亮。
  if (length === 1) {
    if (ctx.sMe < score.me_comfortable) return;
    const withSheep = ctx.hand.includes(SHEEP);
    if (withSheep) {
      addNegativeForceOrFloor(
        result,
        ctx,
        'hA',
        cfg.single_with_sheep_force,
        80,
        cfg.single_with_sheep_floor,
        '单张 ♥A 且持羊、我方无忧，推荐亮 ♥A',
      );
    } else {
      addFloor(
        result,
        'hA',
        cfg.single_comfortable_floor,
        '单张 ♥A 且我方无忧，允许亮 ♥A',
      );
    }
  }
}

function evaluateSheep(
  ctx: PracticalContext,
  config: ModuleEConfig,
  result: PracticalEvaluation,
): void {
  if (!ctx.hand.includes(SHEEP)) return;
  const cfg = config.sheep;
  const score = config.score;
  const diamonds = cardsOfSuit(ctx.hand, 1);
  const length = diamonds.length;
  const top = countRankAtLeast(diamonds, 10); // A/K/Q
  const hasA = hasRank(diamonds, 12);
  const hasK = hasRank(diamonds, 11);
  const hasQ = hasRank(diamonds, 10);
  // “单缺”按缺门或单张计；与 shape_bonus.short_suit_max_cards 的默认口径一致。
  const shortOther = hasShortOtherSuit(ctx.hand, 1, 1);

  // 安全否决优先：敌方接近负分极限时，不送 +200 帮其回血；
  // 敌方接近正分极限时，不送 +200 帮其冲线。
  if (cfg.op_negative_veto && ctx.sOp <= score.op_near_negative) {
    addVeto(result, 'sheep', `敌方小分 ≤ ${score.op_near_negative}，不亮羊`);
    return;
  }
  if (cfg.op_positive_veto && ctx.sOp >= score.op_near_positive) {
    addVeto(result, 'sheep', `敌方小分 ≥ ${score.op_near_positive}，不亮羊`);
    return;
  }

  if (cfg.akqj_force && length >= 4 && hasA && hasK && hasQ) {
    addForce(result, 'sheep', 98, '♦AKQJ 结构，绝对亮羊');
    return;
  }
  if (cfg.our_negative_force && ctx.sMe <= score.me_near_negative) {
    addForce(result, 'sheep', 96, `我方小分 ≤ ${score.me_near_negative}，亮羊追分`);
    return;
  }
  if (cfg.five_diamonds_force && length >= 5) {
    addForce(result, 'sheep', 94, `方块 ${length} 张，亮羊`);
    return;
  }
  if (length === 4) {
    if (cfg.four_diamonds_short_force && shortOther) {
      addForce(result, 'sheep', 93, '4 张方块且另有单缺花色，亮羊');
      // 保留牌型因子明细，便于解释层展示“为什么这张羊值得亮”。
      addFloor(
        result,
        'sheep',
        top >= 2 ? cfg.four_diamonds_top_floor : cfg.four_diamonds_floor,
        top >= 2 ? '4 张方块且含两张 A/K/Q' : '4 张方块',
      );
      return;
    }
    addFloor(
      result,
      'sheep',
      top >= 2 ? cfg.four_diamonds_top_floor : cfg.four_diamonds_floor,
      top >= 2
        ? '4 张方块且含两张 A/K/Q，加成羊'
        : '4 张方块，按高概率结构加成羊',
    );
    return;
  }
  if (length === 3 && (shortOther || top >= 2)) {
    addFloor(
      result,
      'sheep',
      cfg.three_diamonds_short_floor,
      shortOther
        ? '3 张方块且另有单缺花色，加成羊'
        : '3 张方块且含两张 A/K/Q，加成羊',
    );
  }
  if (top >= 2) {
    addFloor(result, 'sheep', cfg.two_top_floor, '方块含两张 A/K/Q，加成羊');
  }
}

function evaluateTrans(
  ctx: PracticalContext,
  config: ModuleEConfig,
  result: PracticalEvaluation,
): void {
  if (!ctx.hand.includes(TRANSFORMER)) return;
  const cfg = config.trans;
  const score = config.score;
  const comfortable = ctx.sMe > score.me_not_near_negative;
  const opNegative = ctx.sOp <= score.op_near_negative;

  // c2：我方接近负分极限，或敌方接近正分极限，不亮变压器。
  if (cfg.our_negative_veto && ctx.sMe <= score.me_near_negative) {
    addVeto(result, 'trans', `我方小分 ≤ ${score.me_near_negative}，不亮变压器`);
    return;
  }
  if (cfg.op_positive_veto && ctx.sOp >= score.op_near_positive) {
    addVeto(result, 'trans', `敌方小分 ≥ ${score.op_near_positive}，不亮变压器`);
    return;
  }

  // c3：大牌或中间牌较多，容易吃负分或被投入，不亮。
  // c4：若敌方接近负分极限且我方未接近，允许作为终结手段。
  if (cfg.strong_hand_veto && result.profile.strong && !(opNegative && comfortable)) {
    addVeto(result, 'trans', '大牌或中间牌较多，不亮变压器');
    return;
  }

  // c1：大牌很少、脱手张很多，无论梅花几张都可亮。
  if (result.profile.weak) {
    addNegativeForceOrFloor(
      result,
      ctx,
      'trans',
      cfg.weak_hand_force,
      75,
      cfg.weak_hand_floor,
      '大牌很少且脱手张很多，亮变压器',
    );
    return;
  }

  // c4：敌方接近负分极限且我方未接近，允许作为终结手段。
  if (opNegative && comfortable) {
    addNegativeForceOrFloor(
      result,
      ctx,
      'trans',
      cfg.op_negative_force,
      70,
      cfg.op_negative_floor,
      '敌方接近负分极限且我方未接近，加成变压器',
    );
  }
}

function evaluatePig(
  ctx: PracticalContext,
  config: ModuleEConfig,
  result: PracticalEvaluation,
): void {
  if (!ctx.hand.includes(PIG)) return;
  const cfg = config.pig;
  const score = config.score;
  const spades = cardsOfSuit(ctx.hand, 3);
  const length = spades.length;
  const comfortable = ctx.sMe > score.me_not_near_negative;
  const opNegative = ctx.sOp <= score.op_near_negative;
  const singleSpade = length === 1;

  // d2：我方负分接近极限，不亮猪；单张黑桃免窝猪例外。
  if (
    cfg.our_negative_veto &&
    ctx.sMe <= score.me_pig_caution &&
    !(singleSpade && cfg.single_spade_exception)
  ) {
    addVeto(result, 'pig', `我方小分 ≤ ${score.me_pig_caution}，不亮猪`);
    return;
  }

  // d3：大牌或中间牌较多，容易吃负分或被投入，不亮。
  // d4：敌方接近负分极限且我方未接近时，允许作为终结手段。
  if (cfg.strong_hand_veto && result.profile.strong && !(opNegative && comfortable)) {
    addVeto(result, 'pig', '大牌或中间牌较多，不亮猪');
    return;
  }

  // d1：大牌很少、脱手张很多，5 张黑桃可亮。
  if (result.profile.weak && length >= 5) {
    addNegativeForceOrFloor(
      result,
      ctx,
      'pig',
      cfg.weak_hand_five_force,
      72,
      cfg.weak_hand_floor,
      '大牌很少、脱手张很多且黑桃 ≥5 张，亮猪',
    );
    return;
  }

  if (opNegative && comfortable && (singleSpade || length >= 4)) {
    addNegativeForceOrFloor(
      result,
      ctx,
      'pig',
      cfg.op_negative_force,
      68,
      cfg.op_negative_floor,
      '敌方接近负分极限且我方未接近，加成猪',
    );
  }
}

/**
 * 计算模块 E 的全部硬否决、结构强制与牌型因子下限。
 *
 * 安全否决（敌方正/负极限、我方负极限）优先于结构强制；
 * 结构强制优先于模块 A→D 的概率采样；冲锋分支下负分牌降级为加成。
 */
export function evaluatePracticalRules(
  ctx: PracticalContext,
  config: ModuleEConfig,
): PracticalEvaluation {
  const profile = buildProfile(ctx.hand, config);
  const result = emptyEvaluation(profile);
  if (!config.enabled) return result;

  evaluateHA(ctx, config, result);
  evaluateSheep(ctx, config, result);
  evaluateTrans(ctx, config, result);
  evaluatePig(ctx, config, result);

  result.forced.sort((a, b) => {
    if (b.priority !== a.priority) return b.priority - a.priority;
    return a.key.localeCompare(b.key);
  });
  return result;
}
