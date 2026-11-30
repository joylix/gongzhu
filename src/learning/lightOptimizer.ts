/**
 * 亮牌参数优化器（sep-CMA-ES）。
 *
 * 目标函数直接使用反事实表：
 *   J(θ) = mean_state Σ_subset π_θ(subset | state) · Q(state, subset)
 *        − l2 · utilityScale · mean((θ − θ0)²)
 *
 * 只优化模块 A 的 k/b、分支阈值与模块 D 采样阈值；模块 E 的安全否决类
 * 布尔参数和全部结构强制规则保持冻结，避免优化器为了均值拆掉安全阀。
 */

import { LIGHT_FLAGS, LIGHT_KEYS, type LightRuleConfig } from '../rules/lightRuleConfig';
import { makeRng } from '../core/rng';
import {
  evaluateLightRule,
  type LightCounterfactualTable,
  type LightRuleEvaluation,
} from './lightCounterfactual';

export interface LightParameterSpec {
  /** 规则内路径，用于报告与筛选。 */
  path: string;
  label: string;
  min: number;
  max: number;
  get: (rule: LightRuleConfig) => number;
  set: (rule: LightRuleConfig, value: number) => void;
}

function branchSpec(
  key: 'desperate_threshold' | 'gamble_threshold' | 'rush_threshold',
  label: string,
  min: number,
  max: number,
): LightParameterSpec {
  return {
    path: `branches.${key}`,
    label,
    min,
    max,
    get: (rule) => rule.branches[key],
    set: (rule, value) => {
      rule.branches[key] = value;
    },
  };
}

/**
 * 默认搜索维度（27 维）：
 * - 3 个分支阈值；
 * - 模块 A 四个牌种的 k/b；
 * - 模块 D 四个分支 × 四个牌种的采样阈值。
 */
export function defaultLightParameterSpecs(): LightParameterSpec[] {
  const specs: LightParameterSpec[] = [
    branchSpec('desperate_threshold', '绝境阈值', -0.95, -0.05),
    branchSpec('gamble_threshold', '搏杀阈值', -0.9, 0),
    branchSpec('rush_threshold', '冲锋阈值', 0.1, 0.95),
  ];

  for (const key of LIGHT_KEYS) {
    specs.push({
      path: `module_a.${key}.k`,
      label: `模块A ${key} 斜率 k`,
      min: 0.05,
      max: 8,
      get: (rule) => rule.module_a[key].k,
      set: (rule, value) => {
        rule.module_a[key].k = value;
      },
    });
    specs.push({
      path: `module_a.${key}.b`,
      label: `模块A ${key} 截距 b`,
      min: -4,
      max: 4,
      get: (rule) => rule.module_a[key].b,
      set: (rule, value) => {
        rule.module_a[key].b = value;
      },
    });
  }

  for (const flag of LIGHT_FLAGS) {
    for (const key of LIGHT_KEYS) {
      specs.push({
        path: `module_d.threshold.${flag}.${key}`,
        label: `模块D ${flag}/${key} 阈值`,
        min: 0,
        max: 1,
        get: (rule) => rule.module_d.threshold[flag][key],
        set: (rule, value) => {
          rule.module_d.threshold[flag][key] = value;
        },
      });
    }
  }

  return specs;
}

export function selectLightParameterSpecs(paths: string[]): LightParameterSpec[] {
  const all = defaultLightParameterSpecs();
  const wanted = new Set(paths);
  const selected = all.filter((spec) => wanted.has(spec.path));
  const missing = paths.filter((path) => !all.some((spec) => spec.path === path));
  if (missing.length > 0) {
    throw new Error(`未知亮牌参数：${missing.join(', ')}`);
  }
  if (selected.length === 0) throw new Error('至少需要选择一个亮牌参数');
  return selected;
}

function cloneRule(rule: LightRuleConfig): LightRuleConfig {
  return JSON.parse(JSON.stringify(rule)) as LightRuleConfig;
}

function clip(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

/** 把 [-1,1] 归一化向量映射回规则，并强制阈值区间与分支顺序。 */
export function applyLightParameterVector(
  initial: LightRuleConfig,
  specs: LightParameterSpec[],
  vector: number[],
): LightRuleConfig {
  if (vector.length !== specs.length) {
    throw new Error(`参数向量维度不匹配：${vector.length} != ${specs.length}`);
  }
  const rule = cloneRule(initial);
  specs.forEach((spec, index) => {
    const z = clip(vector[index] ?? 0, -1, 1);
    const center = (spec.min + spec.max) / 2;
    const half = (spec.max - spec.min) / 2;
    spec.set(rule, clip(center + z * half, spec.min, spec.max));
  });

  // 约束：desperate ≤ gamble < rush，保持常规分支存在。
  if (rule.branches.desperate_threshold > rule.branches.gamble_threshold) {
    rule.branches.gamble_threshold = rule.branches.desperate_threshold;
  }
  if (rule.branches.rush_threshold <= rule.branches.gamble_threshold) {
    rule.branches.rush_threshold = Math.min(
      0.99,
      rule.branches.gamble_threshold + 0.01,
    );
  }
  return rule;
}

function normalizedVector(
  initial: LightRuleConfig,
  specs: LightParameterSpec[],
): number[] {
  return specs.map((spec) => {
    const center = (spec.min + spec.max) / 2;
    const half = (spec.max - spec.min) / 2;
    const z = (spec.get(initial) - center) / half;
    return clip(z, -1, 1);
  });
}

export interface OptimizeLightRuleOptions {
  generations?: number;
  population?: number;
  /** 归一化搜索空间中的初始步长。 */
  sigma?: number;
  seed?: number;
  /** 向初始参数的收缩强度。 */
  l2?: number;
  /** 只优化指定路径；缺省为 27 维默认集合。 */
  parameterPaths?: string[];
  maxEvaluations?: number;
  /**
   * 可选验证表：用于早停/选择。默认仍按训练集选择最优；
   * 设为 'validation' 时在每代最优个体中挑验证集最好的一份。
   */
  validationTable?: Pick<LightCounterfactualTable, 'states'>;
  selection?: 'train' | 'validation';
  onGeneration?: (info: LightGenerationInfo) => void;
}

export interface LightGenerationInfo {
  generation: number;
  bestFitness: number;
  meanFitness: number;
  sigma: number;
  evaluations: number;
}

export interface LightOptimizationResult {
  initialRule: LightRuleConfig;
  rule: LightRuleConfig;
  specs: LightParameterSpec[];
  initialEvaluation: LightRuleEvaluation;
  bestEvaluation: LightRuleEvaluation;
  initialFitness: number;
  bestFitness: number;
  generations: number;
  evaluations: number;
  vector: number[];
  history: LightGenerationInfo[];
  /** 使用验证集选择时，被选中个体所在代数（0 表示保留初始规则）。 */
  selectedGeneration?: number;
  /** 使用验证集选择时的验证集评估。 */
  validationEvaluation?: LightRuleEvaluation;
  initialValidationEvaluation?: LightRuleEvaluation;
}

function mean(values: number[]): number {
  if (values.length === 0) return 0;
  return values.reduce((sum, value) => sum + value, 0) / values.length;
}

function norm(values: number[]): number {
  return Math.sqrt(values.reduce((sum, value) => sum + value * value, 0));
}

/** Box–Muller，使用传入的可复现 RNG。 */
function gaussian(rng: () => number): number {
  let u = rng();
  let v = rng();
  if (u <= 0) u = Number.EPSILON;
  if (v <= 0) v = Number.EPSILON;
  return Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * v);
}

/**
 * 在反事实表上优化亮牌参数。
 *
 * 使用可分离协方差 CMA-ES：每个维度独立自适应步长，适合 27 维左右、
 * 目标函数无噪声且单次评估较便宜的场景。结果确定性由 `seed` 保证。
 */
export function optimizeLightRule(
  table: Pick<LightCounterfactualTable, 'states'>,
  initialRule: LightRuleConfig,
  options: OptimizeLightRuleOptions = {},
): LightOptimizationResult {
  const specs =
    options.parameterPaths && options.parameterPaths.length > 0
      ? selectLightParameterSpecs(options.parameterPaths)
      : defaultLightParameterSpecs();
  const d = specs.length;
  const generations = Math.max(1, Math.floor(options.generations ?? 120));
  const lambda = Math.max(
    6,
    Math.floor(options.population ?? 4 + Math.floor(3 * Math.log(d))),
  );
  const mu = Math.floor(lambda / 2);
  const sigma0 = options.sigma ?? 0.25;
  const l2 = Math.max(0, options.l2 ?? 0.02);
  const maxEvaluations = Math.max(
    1,
    Math.floor(options.maxEvaluations ?? Number.POSITIVE_INFINITY),
  );
  const rng = makeRng((options.seed ?? 1) >>> 0);

  const z0 = normalizedVector(initialRule, specs);
  const initialEvaluation = evaluateLightRule(table, initialRule);
  const utilityScale = Math.max(1, initialEvaluation.stdUtility || 1);

  let evaluations = 0;
  const cache = new Map<string, number>();
  const fitnessOf = (vector: number[]): number => {
    const key = vector.map((value) => value.toFixed(6)).join(',');
    const cached = cache.get(key);
    if (cached !== undefined) return cached;
    const rule = applyLightParameterVector(initialRule, specs, vector);
    const evaluation = evaluateLightRule(table, rule);
    let deviation = 0;
    for (let i = 0; i < d; i += 1) {
      const delta = clip(vector[i] ?? 0, -1, 1) - z0[i];
      deviation += delta * delta;
    }
    const value = evaluation.meanUtility - l2 * utilityScale * (deviation / d);
    evaluations += 1;
    cache.set(key, value);
    return value;
  };

  const initialFitness = fitnessOf(z0);

  // 权重与学习率。
  const weights = Array.from({ length: mu }, (_, index) => {
    const value = Math.log(mu + 0.5) - Math.log(index + 1);
    return value;
  });
  const weightSum = weights.reduce((sum, value) => sum + value, 0);
  const normalizedWeights = weights.map((value) => value / weightSum);
  const muEff =
    1 /
    normalizedWeights.reduce((sum, value) => sum + value * value, 0);
  const cSigma = (muEff + 2) / (d + muEff + 5);
  const dSigma =
    1 +
    2 * Math.max(0, Math.sqrt((muEff - 1) / (d + 1)) - 1) +
    cSigma;
  const cC = (4 + muEff / d) / (d + 4 + 2 * muEff / d);
  const c1 = 2 / ((d + 1.3) ** 2 + muEff);
  const cMu = Math.min(
    1 - c1,
    (2 * (muEff - 2 + 1 / muEff)) / ((d + 2) ** 2 + muEff),
  );
  const chiN = Math.sqrt(d) * (1 - 1 / (4 * d) + 1 / (21 * d * d));

  let xmean = [...z0];
  let sigma = sigma0;
  let pc = new Array<number>(d).fill(0);
  let ps = new Array<number>(d).fill(0);
  const covariance = new Array<number>(d).fill(1);

  let bestVector = [...z0];
  let bestFitness = initialFitness;
  let bestEvaluation = initialEvaluation;
  const history: LightGenerationInfo[] = [];
  const selectionCandidates: Array<{ generation: number; vector: number[] }> = [
    { generation: 0, vector: [...z0] },
  ];

  const consider = (vector: number[], fitness: number): void => {
    if (fitness <= bestFitness) return;
    bestFitness = fitness;
    bestVector = [...vector];
    bestEvaluation = evaluateLightRule(
      table,
      applyLightParameterVector(initialRule, specs, vector),
    );
  };

  for (let generation = 0; generation < generations; generation += 1) {
    if (evaluations >= maxEvaluations) break;
    const population: Array<{ vector: number[]; fitness: number }> = [];
    for (let child = 0; child < lambda; child += 1) {
      if (evaluations >= maxEvaluations) break;
      const vector = new Array<number>(d);
      for (let i = 0; i < d; i += 1) {
        vector[i] = xmean[i] + sigma * Math.sqrt(covariance[i]) * gaussian(rng);
      }
      const fitness = fitnessOf(vector);
      population.push({ vector, fitness });
      consider(vector, fitness);
    }
    if (population.length === 0) break;
    population.sort((a, b) => b.fitness - a.fitness);
    selectionCandidates.push({
      generation: generation + 1,
      vector: [...population[0].vector],
    });

    const oldMean = [...xmean];
    const steps: number[][] = [];
    for (let i = 0; i < mu; i += 1) {
      const step = population[i].vector.map(
        (value, index) => (value - oldMean[index]) / sigma,
      );
      steps.push(step);
    }
    const yWeighted = new Array<number>(d).fill(0);
    for (let i = 0; i < mu; i += 1) {
      for (let j = 0; j < d; j += 1) {
        yWeighted[j] += normalizedWeights[i] * steps[i][j];
      }
    }
    for (let j = 0; j < d; j += 1) xmean[j] += sigma * yWeighted[j];

    const invSqrtC = covariance.map((value) => 1 / Math.sqrt(Math.max(1e-12, value)));
    const psStep = yWeighted.map((value, index) => value * invSqrtC[index]);
    ps = ps.map(
      (value, index) =>
        (1 - cSigma) * value +
        Math.sqrt(cSigma * (2 - cSigma) * muEff) * psStep[index],
    );

    const psNorm = norm(ps);
    const hSigma =
      psNorm /
        Math.sqrt(1 - (1 - cSigma) ** (2 * (generation + 1))) <
      (1.4 + 2 / (d + 1)) * chiN
        ? 1
        : 0;

    pc = pc.map(
      (value, index) =>
        (1 - cC) * value +
        hSigma * Math.sqrt(cC * (2 - cC) * muEff) * yWeighted[index],
    );

    const rankMu = new Array<number>(d).fill(0);
    for (let i = 0; i < mu; i += 1) {
      for (let j = 0; j < d; j += 1) {
        rankMu[j] += normalizedWeights[i] * steps[i][j] * steps[i][j];
      }
    }
    for (let j = 0; j < d; j += 1) {
      covariance[j] =
        (1 - c1 - cMu) * covariance[j] +
        c1 * (pc[j] * pc[j] + (1 - hSigma) * cC * (2 - cC) * covariance[j]) +
        cMu * rankMu[j];
      covariance[j] = Math.max(1e-12, covariance[j]);
    }

    sigma *= Math.exp((cSigma / dSigma) * (psNorm / chiN - 1));
    sigma = Math.max(1e-8, sigma);

    const meanFitness = mean(population.map((item) => item.fitness));
    const info: LightGenerationInfo = {
      generation: generation + 1,
      bestFitness,
      meanFitness,
      sigma,
      evaluations,
    };
    history.push(info);
    options.onGeneration?.(info);

    // 收敛保护：步长或协方差过小、且种群均值长期无提升时提前停止。
    if (sigma < 1e-6) break;
  }

  // 用最终均值再评估一次，避免最优个体停留在早期噪声上。
  consider(xmean, fitnessOf(xmean));

  let chosenVector = bestVector;
  let selectedGeneration: number | undefined;
  let validationEvaluation: LightRuleEvaluation | undefined;
  let initialValidationEvaluation: LightRuleEvaluation | undefined;

  if (options.validationTable) {
    const validationTable = options.validationTable;
    const penalized = (vector: number[]): number => {
      const evaluation = evaluateLightRule(
        validationTable,
        applyLightParameterVector(initialRule, specs, vector),
      );
      let deviation = 0;
      for (let i = 0; i < d; i += 1) {
        const delta = clip(vector[i] ?? 0, -1, 1) - z0[i];
        deviation += delta * delta;
      }
      return evaluation.meanUtility - l2 * utilityScale * (deviation / d);
    };

    initialValidationEvaluation = evaluateLightRule(validationTable, initialRule);
    let bestValidation = penalized(z0);
    selectedGeneration = 0;
    for (const candidate of selectionCandidates) {
      const value = penalized(candidate.vector);
      if (value > bestValidation) {
        bestValidation = value;
        selectedGeneration = candidate.generation;
        chosenVector = candidate.vector;
      }
    }
    if (options.selection !== 'validation') {
      chosenVector = bestVector;
      selectedGeneration = undefined;
    }
    validationEvaluation = evaluateLightRule(
      validationTable,
      applyLightParameterVector(initialRule, specs, chosenVector),
    );
  }

  const chosenRule = applyLightParameterVector(initialRule, specs, chosenVector);
  const chosenEvaluation =
    chosenVector === bestVector ? bestEvaluation : evaluateLightRule(table, chosenRule);

  return {
    initialRule: cloneRule(initialRule),
    rule: chosenRule,
    specs,
    initialEvaluation,
    bestEvaluation: chosenEvaluation,
    initialFitness,
    bestFitness,
    generations: history.length,
    evaluations,
    vector: chosenVector,
    history,
    ...(selectedGeneration !== undefined ? { selectedGeneration } : {}),
    ...(validationEvaluation ? { validationEvaluation } : {}),
    ...(initialValidationEvaluation ? { initialValidationEvaluation } : {}),
  };
}
