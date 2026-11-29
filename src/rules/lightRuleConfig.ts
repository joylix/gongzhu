/**
 * 亮牌规则 V2.0 配置模型。
 *
 * 字段与 `docs/拱猪亮牌规则_V2.0.md` 保持一致（snake_case），并兼容
 * V1.0 第 10 节的模块 A→D 字段；便于管理员直接编辑 JSON、导入/导出与审计。
 */

export type LightFlag = 'normal' | 'gamble' | 'desperate' | 'rush';
export type LightKey = 'pig' | 'hA' | 'sheep' | 'trans';
export type LightInfoMode = 'open' | 'hidden';
export type SamplingMode = 'random' | 'threshold';

export const LIGHT_FLAGS: LightFlag[] = ['normal', 'gamble', 'desperate', 'rush'];
export const LIGHT_KEYS: LightKey[] = ['pig', 'hA', 'sheep', 'trans'];

export type LightKeyValues = Record<LightKey, number>;
export type FlagValues = Record<LightFlag, number>;

export interface LightRuleMeta {
  version: string;
  s_ref: number;
  name?: string;
  updated_at?: string;
  description?: string;
}

export interface LightRuleBranches {
  desperate_threshold: number;
  gamble_threshold: number;
  rush_threshold: number;
  sheep_veto_threshold: number;
}

export interface ModuleAConfig {
  pig: { k: number; b: number };
  hA: { k: number; b: number };
  sheep: { k: number; b: number };
  trans: { k: number; b: number };
  targets: Record<LightFlag, Partial<LightKeyValues>>;
}

export interface ShapeBonusConfig {
  enabled: boolean;
  /** 红桃中达到该点数即视为“大红桃”（9=J）。 */
  big_heart_min_rank: number;
  /** 黑桃中达到该点数即视为“猪圈”（11=K，即 A/K）。 */
  pig_pen_min_rank: number;
  /** 其他花色不超过该张数即视为“单缺”（1=缺门或单张）。 */
  short_suit_max_cards: number;
  trans_two_clubs_floor: number;
  trans_three_clubs_floor: number;
  sheep_three_diamonds_floor: number;
  pig_four_spades_floor: number;
  hA_four_hearts_floor: number;
}

export interface ModuleBConfig {
  count_factor: {
    pig: Record<string, number>;
    trans: Record<string, number>;
    sheep: Record<string, number>;
  };
  hA: { lambda1: number; lambda2: number; lambda3: number };
  points: { gamma: number; delta: number; kappa: number; theta: number };
  control: { mu1: number; mu2: number; mu3: number; eta: number; nu1: number; nu2: number };
  single_spade_pig_factor: number;
  zero_risk_trans_floor: number;
  shape_bonus: ShapeBonusConfig;
  card_factor_range: [number, number];
}

export interface ModuleCConfig {
  enabled: boolean;
  weights: Record<LightFlag, Record<LightKey, [number, number]>>;
}

export interface PostAdjustConfig {
  /**
   * 是否在模块 A→D 采样之后应用反事实规则修正。
   *
   * 默认关闭，保证 V1.0 行为不变；需要时可显式开启。
   */
  enabled: boolean;
  /** 方块至少多少张时补亮羊。 */
  sheep_min_suit: number;
  /** 梅花至少多少张时撤销已亮出的变压器。 */
  trans_remove_min_suit: number;
  /** 红桃至少多少张时补亮 ♥A。 */
  hA_min_suit: number;
  /** 修正后最多保留几张亮牌。 */
  max_lights: number;
}

/* ------------------------------------------------------------------ *
 * 模块 E：绝对分与手牌结构实战规则（V2.0）
 * ------------------------------------------------------------------ */

/** 绝对分阈值，全部按 S_ref 归一化到 [-1,1]。 */
export interface ModuleEScoreConfig {
  /** 我方“分数无忧”阈值，默认 +0.5。 */
  me_comfortable: number;
  /** 我方“尚未接近负分极限”阈值，默认 -0.7。 */
  me_not_near_negative: number;
  /** 亮猪谨慎阈值，默认 -0.75。 */
  me_pig_caution: number;
  /** 我方接近负分极限阈值，默认 -0.8。 */
  me_near_negative: number;
  /** 敌方深度负分阈值，默认 -0.85。 */
  op_deep_negative: number;
  /** 敌方接近负分极限阈值，默认 -0.8。 */
  op_near_negative: number;
  /** 敌方接近正分极限阈值，默认 +0.8。 */
  op_near_positive: number;
  /** 敌方正分攻击窗口阈值，默认 +0.9。 */
  op_positive: number;
}

/** 手牌结构口径：控牌张 / 脱手张 / 中间张。 */
export interface ModuleEProfileConfig {
  /** 控牌张下限点数（9=J，即 J/Q/K/A）。 */
  control_min_rank: number;
  /** 脱手张上限点数（3=5，即 2/3/4/5）。 */
  loose_max_rank: number;
  /** 中间张下限点数（4=6）。 */
  middle_min_rank: number;
  /** 中间张上限点数（8=10）。 */
  middle_max_rank: number;
  /** “大牌很少”：控牌张不超过该值。 */
  weak_control_max: number;
  /** “很多脱手张”：脱手张不少于该值。 */
  weak_loose_min: number;
  /** “中间张不多”：中间张不超过该值，避免弱手与强手重叠。 */
  weak_middle_max: number;
  /** “大牌较多”：控牌张不少于该值。 */
  strong_control_min: number;
  /** “中间牌较多”：中间张不少于该值。 */
  strong_middle_min: number;
  /** 其他花色不超过该张数时，允许“短门无控制张”。 */
  short_suit_max_cards: number;
}

export interface ModuleEHAConfig {
  /** 单张 ♥A 且我方无忧时的牌型因子下限。 */
  single_comfortable_floor: number;
  /** 单张 ♥A 且同时持羊时的牌型因子下限。 */
  single_with_sheep_floor: number;
  /** HAxx/HAx 在敌方深度负分窗口的牌型因子下限。 */
  short_kill_floor: number;
  /** HAKQ 且其他门有大控制张时的牌型因子下限。 */
  akq_floor: number;
  /** HAxxx 在允许窗口的牌型因子下限。 */
  four_hearts_floor: number;
  /** 5 张及以上红桃的牌型因子下限。 */
  five_plus_floor: number;
  /** 单张 ♥A 同时持羊时是否直接推荐亮。 */
  single_with_sheep_force: boolean;
  /** HAxx/HAx 命中敌方深度负分窗口时是否直接亮。 */
  short_kill_force: boolean;
  /** HAKQJ 是否直接亮。 */
  akqj_force: boolean;
  /** HAKQ 是否要求其他门均为大控制张（短门可无控制）。 */
  akq_control_gate: boolean;
  /** 是否启用 HAxxx（4 张红桃含 A）规则。 */
  four_hearts_enabled: boolean;
  /** 5 张及以上红桃是否直接亮。 */
  five_plus_force: boolean;
  /** 我方接近负分极限时，5 张及以上红桃是否否决。 */
  five_plus_caution_veto: boolean;
}

export interface ModuleESheepConfig {
  /** 我方接近负分极限时，是否无论方块几张都亮羊。 */
  our_negative_force: boolean;
  /** 持 ♦AKQJ 时是否绝对亮羊。 */
  akqj_force: boolean;
  /** 5 张及以上方块时是否亮羊。 */
  five_diamonds_force: boolean;
  /** 敌方接近负分极限时是否否决羊。 */
  op_negative_veto: boolean;
  /** 敌方接近正分极限时是否否决羊。 */
  op_positive_veto: boolean;
  /** 4 张方块且另有单缺花色时，是否直接亮羊。 */
  four_diamonds_short_force: boolean;
  /** 3 张方块且另有单缺花色，或含任意两张 A/K/Q 时的牌型因子下限。 */
  three_diamonds_short_floor: number;
  /** 4 张方块（无论牌点）时的牌型因子下限。 */
  four_diamonds_floor: number;
  /** 4 张方块且含任意两张 A/K/Q 时的牌型因子下限。 */
  four_diamonds_top_floor: number;
  /** 我方接近负分极限时的牌型因子下限。 */
  our_negative_floor: number;
  /** 含任意两张 A/K/Q 时的牌型因子下限。 */
  two_top_floor: number;
}

export interface ModuleETransConfig {
  /** 大牌很少且脱手张很多时，是否直接亮变压器。 */
  weak_hand_force: boolean;
  /** 敌方接近负分极限且我方未接近时，是否直接亮变压器。 */
  op_negative_force: boolean;
  /** 我方接近负分极限时是否否决变压器。 */
  our_negative_veto: boolean;
  /** 敌方接近正分极限时是否否决变压器。 */
  op_positive_veto: boolean;
  /** 大牌或中间牌较多时是否否决变压器。 */
  strong_hand_veto: boolean;
  /** 弱手牌型因子下限。 */
  weak_hand_floor: number;
  /** 敌方深度负分窗口的牌型因子下限。 */
  op_negative_floor: number;
}

export interface ModuleEPigConfig {
  /** 大牌很少、脱手张很多且黑桃不少于 5 张时，是否直接亮猪。 */
  weak_hand_five_force: boolean;
  /** 敌方接近负分极限且我方未接近时，是否直接亮猪。 */
  op_negative_force: boolean;
  /** 我方接近负分极限时是否否决猪。 */
  our_negative_veto: boolean;
  /** 大牌或中间牌较多时是否否决猪。 */
  strong_hand_veto: boolean;
  /** 单张黑桃免窝猪是否豁免“我方负分谨慎”否决。 */
  single_spade_exception: boolean;
  /** 弱手牌型因子下限。 */
  weak_hand_floor: number;
  /** 敌方深度负分窗口的牌型因子下限。 */
  op_negative_floor: number;
}

export interface ModuleEConfig {
  enabled: boolean;
  score: ModuleEScoreConfig;
  profile: ModuleEProfileConfig;
  hA: ModuleEHAConfig;
  sheep: ModuleESheepConfig;
  trans: ModuleETransConfig;
  pig: ModuleEPigConfig;
}

export interface ModuleDConfig {
  threshold: Record<LightFlag, LightKeyValues>;
  n_max: FlagValues;
  mutex: Record<string, FlagValues>;
  post_adjust: PostAdjustConfig;
}

export interface SamplingConfig {
  mode: SamplingMode;
  seed_source: string;
}

export interface LightGameConfig {
  auto_light_last_one: boolean;
  light_info_mode: LightInfoMode;
  light_seconds: number;
  play_seconds: number;
}

export interface LightRuleConfig {
  meta: LightRuleMeta;
  branches: LightRuleBranches;
  module_a: ModuleAConfig;
  module_b: ModuleBConfig;
  module_c: ModuleCConfig;
  module_d: ModuleDConfig;
  module_e: ModuleEConfig;
  sampling: SamplingConfig;
  game: LightGameConfig;
}

export const DEFAULT_LIGHT_RULE: LightRuleConfig = {
  meta: {
    version: '2.0',
    s_ref: 1000,
    name: '拱猪亮牌规则 V2.0',
    description:
      'A→B→C→D 概率基线 + E 绝对分与手牌结构实战规则：安全否决优先，结构强制次之，其余仍按相对分差概率采样。',
  },
  branches: {
    desperate_threshold: -0.6,
    gamble_threshold: -0.3,
    rush_threshold: 0.6,
    sheep_veto_threshold: -0.8,
  },
  module_a: {
    pig: { k: 3.0, b: 0.8 },
    hA: { k: 4.0, b: 1.2 },
    sheep: { k: 3.0, b: 0.2 },
    trans: { k: 2.5, b: 0.8 },
    targets: {
      desperate: { pig: 0.75, hA: 0.85, trans: 0.95 },
      gamble: { pig: 0.65, hA: 0.6, trans: 0.7 },
      rush: { trans: 0.95, sheep: 0.7 },
      normal: {},
    },
  },
  module_b: {
    count_factor: {
      pig: { '1': 0.3, '2': 0.42, '3': 0.55, '4': 1.0, '5+': 1.6 },
      trans: { '1': 0.3, '2': 0.5, '3': 0.85, '4': 1.25, '5+': 1.45 },
      sheep: { '1': 0.6, '2': 0.8, '3': 1.0, '4': 1.2, '5': 1.4, '6+': 1.55 },
    },
    hA: { lambda1: 0.9, lambda2: 1.5, lambda3: 0.3 },
    points: { gamma: 0.8, delta: 6, kappa: 0.7, theta: 0.5 },
    control: { mu1: 0.8, mu2: 1.2, mu3: 0.4, eta: 3.0, nu1: 1.0, nu2: 2.0 },
    single_spade_pig_factor: 0.45,
    zero_risk_trans_floor: 1.3,
    shape_bonus: {
      enabled: true,
      big_heart_min_rank: 9,
      pig_pen_min_rank: 11,
      short_suit_max_cards: 1,
      trans_two_clubs_floor: 1.8,
      trans_three_clubs_floor: 1.8,
      sheep_three_diamonds_floor: 1.0,
      pig_four_spades_floor: 2.2,
      hA_four_hearts_floor: 3.0,
    },
    card_factor_range: [0.05, 2.5],
  },
  module_c: {
    enabled: false,
    weights: {
      normal: {
        pig: [0.75, 0.25],
        hA: [0.85, 0.35],
        sheep: [0.5, 0.4],
        trans: [0.8, 0.5],
      },
      gamble: {
        pig: [0.4, 0.3],
        hA: [0.5, 0.4],
        sheep: [0.3, 0.45],
        trans: [0.4, 0.55],
      },
      desperate: {
        pig: [0.15, 0.4],
        hA: [0.2, 0.45],
        sheep: [0.1, 0.45],
        trans: [0.05, 0.7],
      },
      rush: {
        pig: [0.6, 0.4],
        hA: [0.7, 0.5],
        sheep: [0.4, 0.6],
        trans: [0.5, 0.8],
      },
    },
  },
  module_d: {
    threshold: {
      normal: { pig: 0.6, hA: 0.65, sheep: 0.45, trans: 0.55 },
      gamble: { pig: 0.45, hA: 0.5, sheep: 0.4, trans: 0.45 },
      desperate: { pig: 0.25, hA: 0.25, sheep: 0.3, trans: 0.2 },
      rush: { pig: 0.7, hA: 0.75, sheep: 0.35, trans: 0.3 },
    },
    n_max: { normal: 2, gamble: 2, desperate: 3, rush: 2 },
    mutex: {
      'pig+hA': { normal: 0.5, gamble: 0.65, desperate: 0.85, rush: 0.4 },
      'pig+sheep': { normal: 0.75, gamble: 0.82, desperate: 0.9, rush: 0.8 },
      'pig+trans': { normal: 0.6, gamble: 0.7, desperate: 0.88, rush: 0.5 },
      'hA+sheep': { normal: 0.7, gamble: 0.78, desperate: 0.9, rush: 0.75 },
      'hA+trans': { normal: 0.55, gamble: 0.68, desperate: 0.88, rush: 0.45 },
      'sheep+trans': { normal: 0.85, gamble: 0.88, desperate: 0.92, rush: 0.95 },
      three_plus: { normal: 0.35, gamble: 0.5, desperate: 0.75, rush: 0.3 },
    },
    post_adjust: {
      enabled: false,
      sheep_min_suit: 2,
      trans_remove_min_suit: 2,
      hA_min_suit: 4,
      max_lights: 3,
    },
  },
  module_e: {
    enabled: true,
    score: {
      me_comfortable: 0.5,
      me_not_near_negative: -0.7,
      me_pig_caution: -0.75,
      me_near_negative: -0.8,
      op_deep_negative: -0.85,
      op_near_negative: -0.8,
      op_near_positive: 0.8,
      op_positive: 0.9,
    },
    profile: {
      control_min_rank: 9,
      loose_max_rank: 3,
      middle_min_rank: 4,
      middle_max_rank: 8,
      weak_control_max: 2,
      weak_loose_min: 5,
      weak_middle_max: 4,
      strong_control_min: 4,
      strong_middle_min: 5,
      short_suit_max_cards: 2,
    },
    hA: {
      single_comfortable_floor: 1.2,
      single_with_sheep_floor: 2.0,
      short_kill_floor: 2.0,
      akq_floor: 1.8,
      four_hearts_floor: 3.0,
      five_plus_floor: 2.2,
      single_with_sheep_force: true,
      short_kill_force: true,
      akqj_force: true,
      akq_control_gate: true,
      four_hearts_enabled: true,
      five_plus_force: true,
      five_plus_caution_veto: true,
    },
    sheep: {
      our_negative_force: true,
      akqj_force: true,
      five_diamonds_force: true,
      op_negative_veto: true,
      op_positive_veto: true,
      four_diamonds_short_force: true,
      three_diamonds_short_floor: 1.3,
      four_diamonds_floor: 1.2,
      four_diamonds_top_floor: 1.6,
      our_negative_floor: 2.2,
      two_top_floor: 1.2,
    },
    trans: {
      weak_hand_force: true,
      op_negative_force: false,
      our_negative_veto: true,
      op_positive_veto: true,
      strong_hand_veto: true,
      weak_hand_floor: 2.2,
      op_negative_floor: 1.8,
    },
    pig: {
      weak_hand_five_force: true,
      op_negative_force: false,
      our_negative_veto: true,
      strong_hand_veto: true,
      single_spade_exception: true,
      weak_hand_floor: 2.2,
      op_negative_floor: 1.8,
    },
  },
  sampling: {
    mode: 'random',
    seed_source: 'deal_seed + seat + deal_index + card_type',
  },
  game: {
    auto_light_last_one: true,
    light_info_mode: 'open',
    light_seconds: 30,
    play_seconds: 30,
  },
};

export function cloneDefaultLightRule(): LightRuleConfig {
  return JSON.parse(JSON.stringify(DEFAULT_LIGHT_RULE)) as LightRuleConfig;
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** 深合并：以默认配置为骨架，管理员可只提交需要变更的字段。 */
function mergeWithDefaults(defaults: unknown, input: unknown, path: string): unknown {
  if (input === undefined) {
    return Array.isArray(defaults) ? [...defaults] : isObject(defaults) ? { ...defaults } : defaults;
  }
  if (Array.isArray(defaults)) {
    if (!Array.isArray(input)) throw new Error(`${path} 必须是数组`);
    return [...input];
  }
  if (isObject(defaults)) {
    if (!isObject(input)) throw new Error(`${path} 必须是对象`);
    const output: Record<string, unknown> = { ...defaults };
    for (const [key, value] of Object.entries(input)) {
      output[key] = key in defaults ? mergeWithDefaults(defaults[key], value, `${path}.${key}`) : value;
    }
    return output;
  }
  return input;
}

function numberAt(value: unknown, path: string, options: { min?: number; max?: number; integer?: boolean } = {}): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    throw new Error(`${path} 必须是有限数字`);
  }
  if (options.integer && !Number.isInteger(value)) throw new Error(`${path} 必须是整数`);
  if (options.min !== undefined && value < options.min) throw new Error(`${path} 不能小于 ${options.min}`);
  if (options.max !== undefined && value > options.max) throw new Error(`${path} 不能大于 ${options.max}`);
  return value;
}

function booleanAt(value: unknown, path: string): boolean {
  if (typeof value !== 'boolean') throw new Error(`${path} 必须是布尔值`);
  return value;
}

function stringAt(value: unknown, path: string): string {
  if (typeof value !== 'string' || value.trim() === '') throw new Error(`${path} 必须是非空字符串`);
  return value;
}

function validateCountFactors(table: Record<string, number>, path: string): void {
  const entries = Object.entries(table);
  if (entries.length === 0) throw new Error(`${path} 不能为空`);
  for (const [key, value] of entries) {
    numberAt(value, `${path}.${key}`, { min: 0 });
  }
}

/**
 * 规范化并校验一份规则。缺省字段自动回退到内置 V2.0 默认值，
 * 因此管理员可以只提交需要覆盖的片段。
 */
export function normalizeLightRule(raw: unknown): LightRuleConfig {
  if (!isObject(raw)) throw new Error('规则必须是 JSON 对象');
  const merged = mergeWithDefaults(cloneDefaultLightRule(), raw, 'rule') as LightRuleConfig;

  stringAt(merged.meta.version, 'meta.version');
  numberAt(merged.meta.s_ref, 'meta.s_ref', { min: 1 });
  if (merged.meta.name !== undefined) stringAt(merged.meta.name, 'meta.name');
  if (merged.meta.updated_at !== undefined) stringAt(merged.meta.updated_at, 'meta.updated_at');

  numberAt(merged.branches.desperate_threshold, 'branches.desperate_threshold', { min: -1, max: 1 });
  numberAt(merged.branches.gamble_threshold, 'branches.gamble_threshold', { min: -1, max: 1 });
  numberAt(merged.branches.rush_threshold, 'branches.rush_threshold', { min: -1, max: 1 });
  numberAt(merged.branches.sheep_veto_threshold, 'branches.sheep_veto_threshold', { min: -1, max: 1 });
  if (!(merged.branches.desperate_threshold <= merged.branches.gamble_threshold)) {
    throw new Error('branches.desperate_threshold 必须不大于 gamble_threshold');
  }
  if (!(merged.branches.gamble_threshold < merged.branches.rush_threshold)) {
    throw new Error('branches.rush_threshold 必须大于 gamble_threshold，否则常规分支不存在');
  }

  for (const key of LIGHT_KEYS) {
    const params = merged.module_a[key];
    numberAt(params.k, `module_a.${key}.k`, { min: 0 });
    numberAt(params.b, `module_a.${key}.b`);
  }
  for (const flag of LIGHT_FLAGS) {
    for (const [key, value] of Object.entries(merged.module_a.targets[flag] ?? {})) {
      if (!(LIGHT_KEYS as string[]).includes(key)) throw new Error(`module_a.targets.${flag}.${key} 不是合法牌种`);
      numberAt(value, `module_a.targets.${flag}.${key}`, { min: 0, max: 1 });
    }
  }

  validateCountFactors(merged.module_b.count_factor.pig, 'module_b.count_factor.pig');
  validateCountFactors(merged.module_b.count_factor.trans, 'module_b.count_factor.trans');
  validateCountFactors(merged.module_b.count_factor.sheep, 'module_b.count_factor.sheep');
  for (const key of ['lambda1', 'lambda2', 'lambda3'] as const) {
    numberAt(merged.module_b.hA[key], `module_b.hA.${key}`, { min: 0 });
  }
  for (const key of ['gamma', 'delta', 'kappa', 'theta'] as const) {
    numberAt(merged.module_b.points[key], `module_b.points.${key}`, { min: 0 });
  }
  for (const key of ['mu1', 'mu2', 'mu3', 'eta', 'nu1', 'nu2'] as const) {
    numberAt(merged.module_b.control[key], `module_b.control.${key}`, { min: 0 });
  }
  numberAt(merged.module_b.single_spade_pig_factor, 'module_b.single_spade_pig_factor', { min: 0 });
  numberAt(merged.module_b.zero_risk_trans_floor, 'module_b.zero_risk_trans_floor', { min: 0 });
  booleanAt(merged.module_b.shape_bonus.enabled, 'module_b.shape_bonus.enabled');
  numberAt(merged.module_b.shape_bonus.big_heart_min_rank, 'module_b.shape_bonus.big_heart_min_rank', {
    min: 0,
    max: 12,
    integer: true,
  });
  numberAt(merged.module_b.shape_bonus.pig_pen_min_rank, 'module_b.shape_bonus.pig_pen_min_rank', {
    min: 0,
    max: 12,
    integer: true,
  });
  numberAt(merged.module_b.shape_bonus.short_suit_max_cards, 'module_b.shape_bonus.short_suit_max_cards', {
    min: 0,
    max: 3,
    integer: true,
  });
  for (const key of [
    'trans_two_clubs_floor',
    'trans_three_clubs_floor',
    'sheep_three_diamonds_floor',
    'pig_four_spades_floor',
    'hA_four_hearts_floor',
  ] as const) {
    numberAt(merged.module_b.shape_bonus[key], `module_b.shape_bonus.${key}`, { min: 0 });
  }
  if (!Array.isArray(merged.module_b.card_factor_range) || merged.module_b.card_factor_range.length !== 2) {
    throw new Error('module_b.card_factor_range 必须是 [下限, 上限]');
  }
  const [cardMin, cardMax] = merged.module_b.card_factor_range;
  numberAt(cardMin, 'module_b.card_factor_range[0]', { min: 0 });
  numberAt(cardMax, 'module_b.card_factor_range[1]', { min: 0 });
  if (cardMin > cardMax) throw new Error('module_b.card_factor_range 下限不能大于上限');

  booleanAt(merged.module_c.enabled, 'module_c.enabled');
  if (merged.module_c.enabled) {
    throw new Error('module_c.enabled 暂不能开启：当前尚未接入满贯概率估算器，开启后 F_slam 会恒为 1');
  }
  for (const flag of LIGHT_FLAGS) {
    for (const key of LIGHT_KEYS) {
      const weights = merged.module_c.weights[flag]?.[key];
      if (!Array.isArray(weights) || weights.length !== 2) {
        throw new Error(`module_c.weights.${flag}.${key} 必须是 [敌方权重, 己方权重]`);
      }
      numberAt(weights[0], `module_c.weights.${flag}.${key}[0]`, { min: 0 });
      numberAt(weights[1], `module_c.weights.${flag}.${key}[1]`, { min: 0 });
    }
  }

  for (const flag of LIGHT_FLAGS) {
    for (const key of LIGHT_KEYS) {
      numberAt(merged.module_d.threshold[flag][key], `module_d.threshold.${flag}.${key}`, { min: 0, max: 1 });
    }
    numberAt(merged.module_d.n_max[flag], `module_d.n_max.${flag}`, { min: 0, max: 4, integer: true });
  }
  for (const [pair, values] of Object.entries(merged.module_d.mutex)) {
    for (const flag of LIGHT_FLAGS) {
      numberAt(values[flag], `module_d.mutex.${pair}.${flag}`, { min: 0, max: 1 });
    }
  }

  const postAdjust = merged.module_d.post_adjust;
  booleanAt(postAdjust.enabled, 'module_d.post_adjust.enabled');
  for (const key of [
    'sheep_min_suit',
    'trans_remove_min_suit',
    'hA_min_suit',
  ] as const) {
    numberAt(postAdjust[key], `module_d.post_adjust.${key}`, {
      min: 0,
      max: 13,
      integer: true,
    });
  }
  numberAt(postAdjust.max_lights, 'module_d.post_adjust.max_lights', {
    min: 0,
    max: 4,
    integer: true,
  });

  const moduleE = merged.module_e;
  booleanAt(moduleE.enabled, 'module_e.enabled');
  for (const key of [
    'me_comfortable',
    'me_not_near_negative',
    'me_pig_caution',
    'me_near_negative',
    'op_deep_negative',
    'op_near_negative',
    'op_near_positive',
    'op_positive',
  ] as const) {
    numberAt(moduleE.score[key], `module_e.score.${key}`, { min: -1, max: 1 });
  }
  for (const key of [
    'control_min_rank',
    'loose_max_rank',
    'middle_min_rank',
    'middle_max_rank',
  ] as const) {
    numberAt(moduleE.profile[key], `module_e.profile.${key}`, {
      min: 0,
      max: 12,
      integer: true,
    });
  }
  for (const key of [
    'weak_control_max',
    'weak_loose_min',
    'weak_middle_max',
    'strong_control_min',
    'strong_middle_min',
    'short_suit_max_cards',
  ] as const) {
    numberAt(moduleE.profile[key], `module_e.profile.${key}`, {
      min: 0,
      max: 13,
      integer: true,
    });
  }
  for (const key of [
    'single_comfortable_floor',
    'single_with_sheep_floor',
    'short_kill_floor',
    'akq_floor',
    'four_hearts_floor',
    'five_plus_floor',
  ] as const) {
    numberAt(moduleE.hA[key], `module_e.hA.${key}`, { min: 0 });
  }
  for (const key of [
    'single_with_sheep_force',
    'short_kill_force',
    'akqj_force',
    'akq_control_gate',
    'four_hearts_enabled',
    'five_plus_force',
    'five_plus_caution_veto',
  ] as const) {
    booleanAt(moduleE.hA[key], `module_e.hA.${key}`);
  }
  for (const key of [
    'our_negative_force',
    'akqj_force',
    'five_diamonds_force',
    'op_negative_veto',
    'op_positive_veto',
    'four_diamonds_short_force',
  ] as const) {
    booleanAt(moduleE.sheep[key], `module_e.sheep.${key}`);
  }
  for (const key of [
    'three_diamonds_short_floor',
    'four_diamonds_floor',
    'four_diamonds_top_floor',
    'our_negative_floor',
    'two_top_floor',
  ] as const) {
    numberAt(moduleE.sheep[key], `module_e.sheep.${key}`, { min: 0 });
  }
  for (const key of [
    'weak_hand_force',
    'op_negative_force',
    'our_negative_veto',
    'op_positive_veto',
    'strong_hand_veto',
  ] as const) {
    booleanAt(moduleE.trans[key], `module_e.trans.${key}`);
  }
  for (const key of ['weak_hand_floor', 'op_negative_floor'] as const) {
    numberAt(moduleE.trans[key], `module_e.trans.${key}`, { min: 0 });
  }
  for (const key of [
    'weak_hand_five_force',
    'op_negative_force',
    'our_negative_veto',
    'strong_hand_veto',
    'single_spade_exception',
  ] as const) {
    booleanAt(moduleE.pig[key], `module_e.pig.${key}`);
  }
  for (const key of ['weak_hand_floor', 'op_negative_floor'] as const) {
    numberAt(moduleE.pig[key], `module_e.pig.${key}`, { min: 0 });
  }

  if (merged.sampling.mode !== 'random' && merged.sampling.mode !== 'threshold') {
    throw new Error('sampling.mode 必须是 random 或 threshold');
  }
  stringAt(merged.sampling.seed_source, 'sampling.seed_source');

  booleanAt(merged.game.auto_light_last_one, 'game.auto_light_last_one');
  if (merged.game.light_info_mode !== 'open' && merged.game.light_info_mode !== 'hidden') {
    throw new Error('game.light_info_mode 必须是 open 或 hidden');
  }
  for (const key of ['light_seconds', 'play_seconds'] as const) {
    const seconds = numberAt(merged.game[key], `game.${key}`, { min: 0 });
    if (seconds !== 0 && (seconds < 5 || seconds > 60)) {
      throw new Error(`game.${key} 必须为 0（无读秒）或 5~60 秒`);
    }
  }

  return merged;
}

/** 解析管理员提交的 JSON 文本。 */
export function parseLightRuleJson(text: string): LightRuleConfig {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch (error) {
    throw new Error(`JSON 解析失败：${error instanceof Error ? error.message : String(error)}`);
  }
  return normalizeLightRule(parsed);
}
