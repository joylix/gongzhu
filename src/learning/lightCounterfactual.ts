/**
 * 亮牌反事实表。
 *
 * 对每个“发牌 + 座位 + 起始小分”状态，枚举该座位所有可提交的关键牌子集，
 * 固定其他三家的亮牌，然后用 champion 出牌打完整副，记录本队本副小分。
 * 表与亮牌参数 θ 无关，因此优化器只需反复计算各子集的概率，不必重放牌局。
 *
 * 使用边界：只能在离线环境运行，会读取四家完整手牌；运行时禁止导入本模块。
 */

import {
  cardLabel,
  HEART_A,
  PIG,
  SHEEP,
  TRANSFORMER,
} from '../models/card';
import {
  ALL_POSITIONS,
  teamOf,
  type MatchFormat,
  type Position,
  type Team,
} from '../models/game';
import {
  LIGHT_KEYS,
  type LightFlag,
  type LightKey,
  type LightRuleConfig,
} from '../rules/lightRuleConfig';
import {
  classifyLightBranch,
  enumerateLightSubsets,
  lightKeyOfCard,
} from '../rules/lightRuleEngine';
import {
  SIM_ENGINE_VERSION,
  simulateDeal,
  type PolicyPack,
} from '../sim/engine';
import { lightSamplingSalt } from '../core/ai';

const KEY_CARD: Record<LightKey, number> = {
  pig: PIG,
  hA: HEART_A,
  sheep: SHEEP,
  trans: TRANSFORMER,
};

/**
 * 默认起始小分情境：覆盖常规、搏杀、绝境与绝对分极端窗口。
 * x = (A − B) / 1000，模块 E 另看各自绝对分。
 */
export const DEFAULT_LIGHT_SCORE_CONTEXTS: Array<Record<Team, number>> = [
  { A: 0, B: 0 },
  { A: -175, B: 175 },
  { A: 175, B: -175 },
  { A: -425, B: 425 },
  { A: 425, B: -425 },
  { A: -900, B: -500 },
  { A: -500, B: -900 },
  { A: 900, B: 500 },
  { A: 500, B: 900 },
];

export interface LightCounterfactualOutcome {
  /** 该座位在本状态下的提交子集掩码（按 state.heldKeys 的位序）。 */
  mask: number;
  keys: LightKey[];
  cards: number[];
  /** 该座位所在队伍的本副小分。 */
  utility: number;
}

export interface LightCounterfactualState {
  id: string;
  seed: number;
  dealIndex: number;
  position: Position;
  team: Team;
  teamSmallScore: number;
  opponentSmallScore: number;
  /** 与引擎一致的亮牌采样盐（不是原始发牌种子）。 */
  samplingSeed: number;
  /** 该座位发牌后的完整手牌；仅供离线反事实表使用。 */
  hand: number[];
  /** 该座位实际持有的关键牌，决定掩码位序。 */
  heldKeys: LightKey[];
  /** champion 规则在该状态下的实际提交。 */
  actualMask: number;
  outcomes: LightCounterfactualOutcome[];
}

export interface LightCounterfactualTable {
  engineVersion: string;
  seedBase: number;
  deals: number;
  dealIndex: number;
  /** 第一组起始小分，保留兼容；逐状态分值见 `state.teamSmallScore`。 */
  smallScores: Record<Team, number>;
  /** 本表使用的全部起始小分情境。 */
  scoreContexts: Array<Record<Team, number>>;
  states: LightCounterfactualState[];
  /** 建表耗时（毫秒）。 */
  elapsedMs: number;
}

export interface BuildLightCounterfactualTableOptions {
  seedBase: number;
  deals: number;
  /** 四家共用的 champion 策略包；用其亮牌规则生成实际提交。 */
  policy: PolicyPack;
  dealIndex?: number;
  smallScores?: Record<Team, number>;
  /**
   * 起始小分情境；每副牌会在这些情境下分别建状态，用于覆盖
   * normal / gamble / desperate / rush 分支。缺省只用 0:0。
   */
  scoreContexts?: Array<Record<Team, number>>;
  matchFormat?: MatchFormat;
  dealLimit?: number;
  autoLightLastOne?: boolean;
  /** 最多保留多少个状态，用于快速试跑。 */
  maxStates?: number;
}

function now(): number {
  return typeof performance !== 'undefined' && typeof performance.now === 'function'
    ? performance.now()
    : Date.now();
}

function heldKeysOf(hand: number[]): LightKey[] {
  return LIGHT_KEYS.filter((key) => hand.includes(KEY_CARD[key]));
}

function keysOfMask(mask: number, heldKeys: LightKey[]): LightKey[] {
  return heldKeys.filter((key, index) => (mask & (1 << index)) !== 0);
}

function maskOfKeys(keys: LightKey[], heldKeys: LightKey[]): number {
  let mask = 0;
  for (const key of keys) {
    const index = heldKeys.indexOf(key);
    if (index >= 0) mask |= 1 << index;
  }
  return mask;
}

function cardsOfKeys(keys: LightKey[]): number[] {
  return keys.map((key) => KEY_CARD[key]);
}

/**
 * 构造反事实表。
 *
 * 每个种子先按 champion 规则完整打一副，得到四家实际提交；随后对每个
 * 持有至少一张关键牌的座位枚举其全部子集。实际提交直接复用基准结果，
 * 其余子集只替换该座位的提交，其他三家保持不变。
 */
export function buildLightCounterfactualTable(
  options: BuildLightCounterfactualTableOptions,
): LightCounterfactualTable {
  const startedAt = now();
  const dealIndex = options.dealIndex ?? 1;
  const smallScores = options.smallScores ?? { A: 0, B: 0 };
  const scoreContexts = options.scoreContexts?.length
    ? options.scoreContexts.map((context) => ({
        A: Number.isFinite(context.A) ? context.A : 0,
        B: Number.isFinite(context.B) ? context.B : 0,
      }))
    : [{ ...smallScores }];
  const matchFormat = options.matchFormat ?? 5;
  const dealLimit = options.dealLimit ?? 20;
  const autoLightLastOne = options.autoLightLastOne ?? true;
  const maxStates = Math.max(
    0,
    Math.floor(options.maxStates ?? Number.POSITIVE_INFINITY),
  );
  const policies: Record<Position, PolicyPack> = {
    S: options.policy,
    E: options.policy,
    N: options.policy,
    W: options.policy,
  };

  const states: LightCounterfactualState[] = [];
  let deals = 0;

  const totalDeals = Math.max(0, Math.floor(options.deals));
  outer: for (let index = 0; index < totalDeals; index += 1) {
    const seed = (options.seedBase + index) >>> 0;
    for (const context of scoreContexts) {
      if (states.length >= maxStates) break outer;
      const baseline = simulateDeal({
        seed,
        dealIndex,
        smallScores: context,
        matchFormat,
        dealLimit,
        autoLightLastOne,
        policies,
      });
      deals += 1;

      for (const position of ALL_POSITIONS) {
        if (states.length >= maxStates) break outer;
        const hand = baseline.hands[position];
        const heldKeys = heldKeysOf(hand);
        if (heldKeys.length === 0) continue;

        const actualKeys = [
          ...new Set(
            baseline.submissions[position]
              .map((card) => lightKeyOfCard(card))
              .filter((key): key is LightKey => key !== undefined),
          ),
        ];
        const actualMask = maskOfKeys(actualKeys, heldKeys);
        const outcomes: LightCounterfactualOutcome[] = [];
        const subsetCount = 1 << heldKeys.length;

        for (let mask = 0; mask < subsetCount; mask += 1) {
          const keys = keysOfMask(mask, heldKeys);
          const cards = cardsOfKeys(keys);
          const result =
            mask === actualMask
              ? baseline
              : simulateDeal({
                  seed,
                  dealIndex,
                  smallScores: context,
                  matchFormat,
                  dealLimit,
                  autoLightLastOne,
                  policies,
                  forcedSubmissions: {
                    ...baseline.submissions,
                    [position]: cards,
                  },
                });
          outcomes.push({
            mask,
            keys,
            cards,
            utility: result.score.teamScores[teamOf(position)],
          });
        }

        states.push({
          id: `${seed}:${context.A}:${context.B}:${position}`,
          seed,
          dealIndex,
          position,
          team: teamOf(position),
          teamSmallScore: context[teamOf(position)],
          opponentSmallScore: context[teamOf(position) === 'A' ? 'B' : 'A'],
          samplingSeed: lightSamplingSalt(seed, position, dealIndex),
          hand: [...hand],
          heldKeys,
          actualMask,
          outcomes,
        });
      }
    }
  }

  return {
    engineVersion: SIM_ENGINE_VERSION,
    seedBase: options.seedBase,
    deals,
    dealIndex,
    smallScores,
    scoreContexts,
    states,
    elapsedMs: now() - startedAt,
  };
}

export interface LightBranchEvaluation {
  states: number;
  meanUtility: number;
  actualUtility: number;
  oracleUtility: number;
  meanRegret: number;
}

export interface LightRuleEvaluation {
  states: number;
  /** 规则期望效用（按 π_θ 加权）。 */
  meanUtility: number;
  /** 规则期望效用的标准差，用于正则化尺度。 */
  stdUtility: number;
  /** 直接采用 champion 实际提交时的平均效用。 */
  actualUtility: number;
  /** 总是选择事后最优子集的上界。 */
  oracleUtility: number;
  /** 规则相对事后最优的平均后悔。 */
  meanRegret: number;
  /** 各状态概率之和的均值，正常应为 1。 */
  meanProbabilityMass: number;
  byFlag: Record<LightFlag, LightBranchEvaluation>;
}

function emptyBranchEvaluation(): LightBranchEvaluation {
  return {
    states: 0,
    meanUtility: 0,
    actualUtility: 0,
    oracleUtility: 0,
    meanRegret: 0,
  };
}

function mean(values: number[]): number {
  if (values.length === 0) return 0;
  return values.reduce((sum, value) => sum + value, 0) / values.length;
}

/**
 * 在反事实表上评估一份亮牌规则。
 *
 * 每个状态用 `enumerateLightSubsets` 得到精确的子集概率，再与 Q 值相乘。
 * 该函数不重放牌局，是优化器内层循环的唯一入口。
 */
export function evaluateLightRule(
  table: Pick<LightCounterfactualTable, 'states'>,
  rule: LightRuleConfig,
): LightRuleEvaluation {
  const utilities: number[] = [];
  const actualUtilities: number[] = [];
  const oracleUtilities: number[] = [];
  const massValues: number[] = [];
  const byFlag: Record<LightFlag, LightBranchEvaluation> = {
    normal: emptyBranchEvaluation(),
    gamble: emptyBranchEvaluation(),
    desperate: emptyBranchEvaluation(),
    rush: emptyBranchEvaluation(),
  };

  for (const state of table.states) {
    const outcomeByMask = new Map<number, number>();
    for (const outcome of state.outcomes) outcomeByMask.set(outcome.mask, outcome.utility);

    const probabilities = enumerateLightSubsets({
      hand: state.hand,
      position: state.position,
      teamSmallScore: state.teamSmallScore,
      opponentSmallScore: state.opponentSmallScore,
      dealIndex: state.dealIndex,
      dealSeed: state.samplingSeed,
      litCards: [],
      litCount: 0,
      rule,
    });

    let expected = 0;
    let mass = 0;
    for (const item of probabilities) {
      const mask = maskOfKeys(item.keys, state.heldKeys);
      const utility = outcomeByMask.get(mask);
      if (utility === undefined) continue;
      expected += item.probability * utility;
      mass += item.probability;
    }

    const actual = outcomeByMask.get(state.actualMask) ?? 0;
    const oracle = state.outcomes.reduce((best, item) => Math.max(best, item.utility), -Infinity);
    const x = Math.min(
      1,
      Math.max(-1, (state.teamSmallScore - state.opponentSmallScore) / rule.meta.s_ref),
    );
    const flag = classifyLightBranch(x, rule);
    const branch = byFlag[flag];
    branch.states += 1;
    branch.meanUtility += expected;
    branch.actualUtility += actual;
    branch.oracleUtility += oracle;
    branch.meanRegret += oracle - expected;

    utilities.push(expected);
    actualUtilities.push(actual);
    oracleUtilities.push(oracle);
    massValues.push(mass);
  }

  for (const branch of Object.values(byFlag)) {
    if (branch.states === 0) continue;
    branch.meanUtility /= branch.states;
    branch.actualUtility /= branch.states;
    branch.oracleUtility /= branch.states;
    branch.meanRegret /= branch.states;
  }

  const average = mean(utilities);
  const variance =
    utilities.length === 0
      ? 0
      : utilities.reduce((sum, value) => sum + (value - average) ** 2, 0) /
        utilities.length;

  return {
    states: utilities.length,
    meanUtility: average,
    stdUtility: Math.sqrt(variance),
    actualUtility: mean(actualUtilities),
    oracleUtility: mean(oracleUtilities),
    meanRegret: mean(oracleUtilities.map((value, index) => value - utilities[index])),
    meanProbabilityMass: mean(massValues),
    byFlag,
  };
}

/** 规则差异清单，便于审阅冻结项是否被改动。 */
export interface LightRuleDiff {
  path: string;
  before: number | string | boolean;
  after: number | string | boolean;
}

function flatten(value: unknown, prefix: string, output: Map<string, number | string | boolean>): void {
  if (typeof value === 'number' || typeof value === 'string' || typeof value === 'boolean') {
    output.set(prefix, value);
    return;
  }
  if (Array.isArray(value)) {
    value.forEach((item, index) => flatten(item, `${prefix}[${index}]`, output));
    return;
  }
  if (typeof value === 'object' && value !== null) {
    for (const [key, item] of Object.entries(value)) {
      flatten(item, prefix ? `${prefix}.${key}` : key, output);
    }
  }
}

export function diffLightRules(
  before: LightRuleConfig,
  after: LightRuleConfig,
): LightRuleDiff[] {
  const left = new Map<string, number | string | boolean>();
  const right = new Map<string, number | string | boolean>();
  flatten(before, '', left);
  flatten(after, '', right);
  const diffs: LightRuleDiff[] = [];
  for (const [path, beforeValue] of left) {
    if (path.startsWith('meta.')) continue;
    const afterValue = right.get(path);
    if (afterValue !== undefined && afterValue !== beforeValue) {
      diffs.push({ path, before: beforeValue, after: afterValue });
    }
  }
  return diffs.sort((a, b) => a.path.localeCompare(b.path));
}

/** 便于日志/报告：把子集渲染成“猪+羊”或“空”。 */
export function describeLightKeys(keys: LightKey[]): string {
  return keys.length === 0 ? '空' : keys.join('+');
}

/** 便于日志：把子集渲染成牌面。 */
export function describeLightCards(cards: number[]): string {
  return cards.length === 0 ? '空' : cards.map((card) => cardLabel(card)).join('/');
}
