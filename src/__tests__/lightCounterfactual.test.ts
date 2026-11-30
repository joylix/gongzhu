import { beforeAll, describe, expect, it } from 'vitest';
import {
  HEART_A,
  PIG,
  SHEEP,
  TRANSFORMER,
  getCard,
} from '../models/card';
import { createPolicyPack, simulateDeal } from '../sim/engine';
import {
  cloneDefaultLightRule,
  normalizeLightRule,
  type LightRuleConfig,
} from '../rules/lightRuleConfig';
import {
  classifyLightBranch,
  decideLights,
  enumerateLightSubsets,
  lightKeyOfCard,
} from '../rules/lightRuleEngine';
import {
  buildLightCounterfactualTable,
  DEFAULT_LIGHT_SCORE_CONTEXTS,
  diffLightRules,
  evaluateLightRule,
  type LightCounterfactualState,
  type LightCounterfactualTable,
} from '../learning/lightCounterfactual';
import {
  applyLightParameterVector,
  defaultLightParameterSpecs,
  optimizeLightRule,
  selectLightParameterSpecs,
} from '../learning/lightOptimizer';

const HAND = [
  PIG,
  SHEEP,
  HEART_A,
  TRANSFORMER,
  getCard(0, 0),
  getCard(0, 1),
  getCard(0, 2),
  getCard(1, 0),
  getCard(1, 1),
  getCard(2, 5),
  getCard(2, 6),
  getCard(3, 0),
  getCard(3, 1),
];

function lightInput(overrides: Partial<Parameters<typeof decideLights>[0]> = {}) {
  return {
    hand: [...HAND],
    position: 'S' as const,
    teamSmallScore: 0,
    opponentSmallScore: 0,
    dealIndex: 1,
    dealSeed: 12345,
    litCards: [],
    litCount: 0,
    rule: cloneDefaultLightRule(),
    ...overrides,
  };
}

describe('亮牌子集概率枚举', () => {
  it('random 模式的概率之和为 1，且只包含本人持有的关键牌', () => {
    const input = lightInput();
    const outcomes = enumerateLightSubsets(input);
    expect(outcomes.length).toBeGreaterThan(0);
    const total = outcomes.reduce((sum, item) => sum + item.probability, 0);
    expect(total).toBeCloseTo(1, 10);

    const held = new Set(HAND);
    for (const item of outcomes) {
      expect(item.keys.length).toBe(item.cards.length);
      for (const card of item.cards) {
        expect(held.has(card)).toBe(true);
        expect(lightKeyOfCard(card)).toBeDefined();
      }
    }
  });

  it('概率枚举包含 decideLights 在固定种子下的实际结果', () => {
    const input = lightInput();
    const decision = decideLights(input);
    const outcomes = enumerateLightSubsets(input);
    const key = [...decision.keys].sort().join('+');
    const match = outcomes.find(
      (item) => [...item.keys].sort().join('+') === key,
    );
    expect(match).toBeDefined();
    expect(match!.probability).toBeGreaterThan(0);
  });

  it('threshold 模式只有一个确定结果，且与 decideLights 一致', () => {
    const rule = cloneDefaultLightRule();
    rule.sampling.mode = 'threshold';
    const input = lightInput({ rule });
    const outcomes = enumerateLightSubsets(input);
    expect(outcomes).toHaveLength(1);
    expect(outcomes[0].probability).toBe(1);
    const decision = decideLights(input);
    expect([...outcomes[0].keys].sort()).toEqual([...decision.keys].sort());
  });

  it('合法输入下概率质量始终为 1（多种子）', () => {
    for (let seed = 1; seed <= 20; seed++) {
      const outcomes = enumerateLightSubsets(lightInput({ dealSeed: seed }));
      const total = outcomes.reduce((sum, item) => sum + item.probability, 0);
      expect(total).toBeCloseTo(1, 9);
    }
  });
});

describe('无头引擎强制亮牌', () => {
  it('强制提交只影响指定座位，且不再调用亮牌 AI', () => {
    const pack = createPolicyPack({ id: 'forced-test' });
    const policies = { S: pack, E: pack, N: pack, W: pack };
    const baseline = simulateDeal({ seed: 42, policies });
    const forced = simulateDeal({
      seed: 42,
      policies,
      forcedSubmissions: baseline.submissions,
    });
    expect(forced.resultHash).toBe(baseline.resultHash);
    expect(forced.submissions).toEqual(baseline.submissions);
  });

  it('拒绝本人未持有的关键牌', () => {
    const pack = createPolicyPack({ id: 'forced-test' });
    const policies = { S: pack, E: pack, N: pack, W: pack };
    const baseline = simulateDeal({ seed: 42, policies });
    const holder = (['S', 'E', 'N', 'W'] as const).find(
      (position) => !baseline.hands[position].includes(PIG),
    )!;
    expect(() =>
      simulateDeal({
        seed: 42,
        policies,
        forcedSubmissions: { [holder]: [PIG] },
      }),
    ).toThrow(/强制亮牌非法/);
  });
});

describe('亮牌反事实表', () => {
  let table: LightCounterfactualTable;
  const pack = createPolicyPack({ id: 'cf-test' });

  beforeAll(() => {
    table = buildLightCounterfactualTable({
      seedBase: 1,
      deals: 3,
      policy: pack,
      maxStates: 24,
    });
  });

  it('每个状态枚举全部子集，并包含 champion 实际提交', () => {
    expect(table.states.length).toBeGreaterThan(0);
    for (const state of table.states) {
      expect(state.outcomes).toHaveLength(1 << state.heldKeys.length);
      expect(state.actualMask).toBeGreaterThanOrEqual(0);
      expect(state.actualMask).toBeLessThan(state.outcomes.length);
      for (const outcome of state.outcomes) {
        expect(Number.isFinite(outcome.utility)).toBe(true);
        expect(outcome.cards).toHaveLength(outcome.keys.length);
      }
    }
  });

  it('固定输入得到逐字节一致的视图', () => {
    const again = buildLightCounterfactualTable({
      seedBase: 1,
      deals: 3,
      policy: pack,
      maxStates: 24,
    });
    expect(JSON.stringify(again.states)).toBe(JSON.stringify(table.states));
  });

  it('默认规则在表上的期望等于按实际采样分布加权，概率质量为 1', () => {
    const rule = cloneDefaultLightRule();
    const evaluation = evaluateLightRule(table, rule);
    expect(evaluation.states).toBe(table.states.length);
    expect(evaluation.meanProbabilityMass).toBeCloseTo(1, 8);
    expect(Number.isFinite(evaluation.meanUtility)).toBe(true);
    expect(evaluation.oracleUtility).toBeGreaterThanOrEqual(evaluation.meanUtility - 1e-9);
    expect(evaluation.meanRegret).toBeGreaterThanOrEqual(-1e-9);
  });

  it('多种起始小分能覆盖多个亮牌分支', () => {
    const rule = cloneDefaultLightRule();
    const contexts = buildLightCounterfactualTable({
      seedBase: 1,
      deals: 1,
      policy: pack,
      scoreContexts: DEFAULT_LIGHT_SCORE_CONTEXTS,
      maxStates: 120,
    });
    const flags = new Set(
      contexts.states.map((state) => {
        const x = Math.min(
          1,
          Math.max(-1, (state.teamSmallScore - state.opponentSmallScore) / rule.meta.s_ref),
        );
        return classifyLightBranch(x, rule);
      }),
    );
    expect(flags.size).toBeGreaterThanOrEqual(3);
  }, 15_000);

  it('参数差异清单忽略 meta 元数据', () => {
    const before = cloneDefaultLightRule();
    const after = cloneDefaultLightRule();
    after.meta.updated_at = '2026-11-30T00:00:00.000Z';
    after.module_d.threshold.normal.pig += 0.1;
    const diffs = diffLightRules(before, after);
    expect(diffs).toHaveLength(1);
    expect(diffs[0].path).toBe('module_d.threshold.normal.pig');
  });
});

function syntheticState(
  utilityByMask: Record<number, number>,
): LightCounterfactualState {
  const heldKeys = ['pig', 'sheep'] as const;
  const outcomes = [0, 1, 2, 3].map((mask) => {
    const keys = heldKeys.filter((_, index) => (mask & (1 << index)) !== 0);
    return {
      mask,
      keys: [...keys],
      cards: keys.map((key) => (key === 'pig' ? PIG : SHEEP)),
      utility: utilityByMask[mask] ?? 0,
    };
  });
  return {
    id: 'synthetic:S',
    seed: 1,
    dealIndex: 1,
    position: 'S',
    team: 'A',
    teamSmallScore: 0,
    opponentSmallScore: 0,
    samplingSeed: 1,
    hand: HAND.filter((card) => card !== HEART_A && card !== TRANSFORMER),
    heldKeys: [...heldKeys],
    actualMask: 0,
    outcomes,
  };
}

describe('亮牌参数优化器', () => {
  it('参数向量映射后保持分支顺序与取值边界', () => {
    const specs = defaultLightParameterSpecs();
    const rule = applyLightParameterVector(cloneDefaultLightRule(), specs, new Array(specs.length).fill(0));
    const normalized = normalizeLightRule(rule);
    expect(normalized.branches.desperate_threshold).toBeLessThanOrEqual(
      normalized.branches.gamble_threshold,
    );
    expect(normalized.branches.gamble_threshold).toBeLessThan(
      normalized.branches.rush_threshold,
    );
    for (const spec of specs) {
      const value = spec.get(normalized);
      expect(value).toBeGreaterThanOrEqual(spec.min - 1e-9);
      expect(value).toBeLessThanOrEqual(spec.max + 1e-9);
    }
  });

  it('优化结果不劣于初始 fitness，并给出合法的 lightRule', () => {
    const table = {
      states: [
        syntheticState({ 0: -100, 1: 80, 2: 20, 3: 240 }),
        syntheticState({ 0: -60, 1: 40, 2: 30, 3: 180 }),
      ],
    };
    const result = optimizeLightRule(table, cloneDefaultLightRule(), {
      generations: 8,
      population: 8,
      sigma: 0.4,
      l2: 0,
      seed: 7,
      parameterPaths: [
        'module_a.pig.k',
        'module_a.pig.b',
        'module_a.sheep.k',
        'module_a.sheep.b',
        'module_d.threshold.normal.pig',
        'module_d.threshold.normal.sheep',
      ],
    });
    expect(result.bestFitness).toBeGreaterThanOrEqual(result.initialFitness - 1e-9);
    expect(result.evaluations).toBeGreaterThan(0);
    expect(() => normalizeLightRule(result.rule)).not.toThrow();
    expect(result.rule).not.toEqual(result.initialRule);
  });

  it('可选用验证集做个体选择并返回验证评估', () => {
    const train = {
      states: [syntheticState({ 0: -100, 1: 80, 2: 20, 3: 240 })],
    };
    const validation = {
      states: [syntheticState({ 0: -120, 1: 60, 2: 40, 3: 200 })],
    };
    const result = optimizeLightRule(train, cloneDefaultLightRule(), {
      generations: 5,
      population: 6,
      sigma: 0.3,
      l2: 0,
      seed: 11,
      parameterPaths: ['module_a.pig.k', 'module_a.sheep.k'],
      validationTable: validation,
      selection: 'validation',
    });
    expect(result.validationEvaluation).toBeDefined();
    expect(result.initialValidationEvaluation).toBeDefined();
    expect(result.selectedGeneration).toBeGreaterThanOrEqual(0);
  });

  it('未知参数路径会报错', () => {
    expect(() => selectLightParameterSpecs(['module_x.unknown'])).toThrow(/未知亮牌参数/);
  });
});
