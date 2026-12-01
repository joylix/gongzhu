/**
 * 出牌策略的可调参数。
 *
 * 默认值与历史硬编码完全一致，因此任何调用方不传参数时行为不变。
 * 参数只重新组合已有评分与模式阈值，不修改规则、概率模型或计分。
 */

/** 出牌评分的线性组合权重。 */
export interface PlayScoreWeights {
  trickValue: number;
  threatValue: number;
  partnerValue: number;
  contextValue: number;
  retentionValue: number;
  heartAValue: number;
  safetyValue: number;
  futureValue: number;
  /** 关键张事实加分：可领同伴明羊、可直接落羊、猪可投入等。 */
  factValue: number;
  jitterValue: number;
}

export const DEFAULT_PLAY_SCORE_WEIGHTS: Readonly<PlayScoreWeights> = Object.freeze({
  trickValue: 1,
  threatValue: 1.35,
  partnerValue: 1,
  contextValue: 1,
  retentionValue: 1,
  heartAValue: 1,
  safetyValue: 1,
  futureValue: 1,
  factValue: 1,
  jitterValue: 1,
});

/**
 * 威胁模式阈值。
 *
 * 这些数值原先散落在 `aiThreat.detectModes` 中；外置后可在离线 Arena
 * 中做参数搜索，默认值保持原行为。
 */
export interface PlayModeThresholds {
  /** 满贯概率达到该值视为“接近满贯”。 */
  slamProbability: number;
  /** 已收关键牌张数达到该值，配合红桃进度视为接近满贯。 */
  slamConfirmedKeyCards: number;
  /** 已收红桃张数达到该值，配合关键牌进度视为接近满贯。 */
  slamConfirmedHearts: number;
  /** 全红概率达到该值视为“接近全红”。 */
  allRedProbability: number;
  /** 已收红桃达到该值且其他家无红桃时视为接近全红。 */
  allRedConfirmedHearts: number;
  /** 搭档变压器概率达到该值视为“已知在搭档手中”。 */
  partnerTransformerProbability: number;
  /** 搭档变压器负向概率达到该值时进入保护模式。 */
  protectTransformerNegative: number;
  /** 敌方变压器负向概率达到该值时进入利用模式。 */
  exploitTransformerNegative: number;
  /** 己方收猪概率超过该值时进入避猪模式。 */
  pigEvadeProbability: number;
  /** 敌方收猪概率超过该值时进入维持模式。 */
  pigMaintainProbability: number;
  /** 己方争羊概率低于该值且羊未落地时进入争羊模式。 */
  sheepContestProbability: number;
  /** 己方 -1000 概率超过该值时进入危险区。 */
  dangerZoneProbability: number;
  /** 己方 +1000 概率超过该值时进入收尾模式。 */
  finishProbability: number;
}

export const DEFAULT_PLAY_MODE_THRESHOLDS: Readonly<PlayModeThresholds> = Object.freeze({
  slamProbability: 0.25,
  slamConfirmedKeyCards: 3,
  slamConfirmedHearts: 6,
  allRedProbability: 0.4,
  allRedConfirmedHearts: 8,
  partnerTransformerProbability: 0.45,
  protectTransformerNegative: 0.4,
  exploitTransformerNegative: 0.4,
  pigEvadeProbability: 0.5,
  pigMaintainProbability: 0.6,
  sheepContestProbability: 0.4,
  dangerZoneProbability: 0.3,
  finishProbability: 0.5,
});

export interface PlayParams {
  weights: PlayScoreWeights;
  mode: PlayModeThresholds;
}

/** 当前 fast 层出牌策略版本；日志与 Arena manifest 共用。 */
export const PLAY_POLICY_VERSION = 'fast-v1';

export const DEFAULT_PLAY_PARAMS: Readonly<PlayParams> = Object.freeze({
  weights: DEFAULT_PLAY_SCORE_WEIGHTS,
  mode: DEFAULT_PLAY_MODE_THRESHOLDS,
});

/** 合并用户参数与默认值；只接受已知字段，避免拼写错误静默生效。 */
export function normalizePlayParams(
  raw: { weights?: Partial<PlayScoreWeights>; mode?: Partial<PlayModeThresholds> } = {},
): PlayParams {
  const weights = { ...DEFAULT_PLAY_SCORE_WEIGHTS };
  for (const key of Object.keys(weights) as (keyof PlayScoreWeights)[]) {
    const value = raw.weights?.[key];
    if (typeof value === 'number' && Number.isFinite(value)) weights[key] = value;
  }

  const mode = { ...DEFAULT_PLAY_MODE_THRESHOLDS };
  for (const key of Object.keys(mode) as (keyof PlayModeThresholds)[]) {
    const value = raw.mode?.[key];
    if (typeof value === 'number' && Number.isFinite(value)) mode[key] = value;
  }

  return { weights, mode };
}
