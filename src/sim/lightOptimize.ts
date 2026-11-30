/**
 * 亮牌反事实优化 CLI。
 *
 * 用法：
 *   npm run light-optimize -- --deals 120 --validation-deals 40 --seed 1 \
 *     --out /tmp/opencode/light-candidate.json
 *
 * 训练/验证种子段必须分离；输出的是完整 `lightRule` JSON，可直接交给
 * `npm run arena -- --candidate <file>` 做全流程复核。优化器只读取自对弈
 * 反事实表，不修改任何运行时默认值。
 */

import { execSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import type { Team } from '../models/game';
import {
  cloneDefaultLightRule,
  normalizeLightRule,
  type LightRuleConfig,
} from '../rules/lightRuleConfig';
import { createPolicyPack, type PolicyPack } from './engine';
import {
  buildLightCounterfactualTable,
  DEFAULT_LIGHT_SCORE_CONTEXTS,
  diffLightRules,
  evaluateLightRule,
  type LightCounterfactualTable,
  type LightRuleEvaluation,
} from '../learning/lightCounterfactual';
import {
  optimizeLightRule,
  type LightOptimizationResult,
} from '../learning/lightOptimizer';

interface CliOptions {
  deals: number;
  validationDeals: number;
  seed: number;
  validationSeed: number;
  generations: number;
  population?: number;
  sigma: number;
  l2: number;
  maxStates?: number;
  contexts: number;
  selection: 'train' | 'validation';
  params?: string[];
  outPath?: string;
  reportPath?: string;
  policyPath?: string;
}

function parseArgs(argv: string[]): CliOptions {
  const options: CliOptions = {
    deals: 120,
    validationDeals: 40,
    seed: 1,
    validationSeed: 1_000_001,
    generations: 120,
    sigma: 0.25,
    l2: 0.02,
    contexts: DEFAULT_LIGHT_SCORE_CONTEXTS.length,
    selection: 'train',
  };

  for (let i = 0; i < argv.length; i++) {
    const raw = argv[i];
    if (!raw.startsWith('--')) continue;
    const [flag, inline] = raw.slice(2).split('=', 2);
    const value = inline ?? argv[i + 1];
    const consume = (): string => {
      if (inline === undefined) i += 1;
      return value;
    };

    switch (flag) {
      case 'deals':
        options.deals = Number(consume());
        break;
      case 'validation-deals':
        options.validationDeals = Number(consume());
        break;
      case 'seed':
        options.seed = Number(consume());
        break;
      case 'validation-seed':
        options.validationSeed = Number(consume());
        break;
      case 'generations':
        options.generations = Number(consume());
        break;
      case 'population':
        options.population = Number(consume());
        break;
      case 'sigma':
        options.sigma = Number(consume());
        break;
      case 'l2':
        options.l2 = Number(consume());
        break;
      case 'max-states':
        options.maxStates = Number(consume());
        break;
      case 'contexts':
        options.contexts = Number(consume());
        break;
      case 'select': {
        const value = consume();
        if (value !== 'train' && value !== 'validation') {
          throw new Error('--select 只能是 train / validation');
        }
        options.selection = value;
        break;
      }
      case 'params':
        options.params = consume()
          .split(',')
          .map((item) => item.trim())
          .filter(Boolean);
        break;
      case 'out':
        options.outPath = consume();
        break;
      case 'report':
        options.reportPath = consume();
        break;
      case 'policy':
        options.policyPath = consume();
        break;
      case 'help':
        printUsage();
        process.exit(0);
        break;
      default:
        throw new Error(`未知参数：--${flag}`);
    }
  }

  for (const key of ['deals', 'validationDeals', 'generations', 'contexts'] as const) {
    if (!Number.isFinite(options[key]) || options[key] < 1) {
      throw new Error(`--${key} 必须是正整数`);
    }
  }
  if (options.contexts > DEFAULT_LIGHT_SCORE_CONTEXTS.length) {
    throw new Error(
      `--contexts 不能超过 ${DEFAULT_LIGHT_SCORE_CONTEXTS.length}`,
    );
  }
  if (!Number.isFinite(options.seed) || !Number.isFinite(options.validationSeed)) {
    throw new Error('--seed / --validation-seed 必须是数字');
  }
  return options;
}

function printUsage(): void {
  console.log(`拱猪亮牌反事实优化

  --deals <n>              训练种子数（默认 120）
  --validation-deals <n>   验证种子数（默认 40）
  --seed <n>               训练起始种子（默认 1）
  --validation-seed <n>    验证起始种子（默认 1000001）
  --generations <n>        CMA-ES 代数（默认 120）
  --population <n>         种群规模（默认自动）
  --sigma <n>              初始步长（默认 0.25）
  --l2 <n>                 向默认参数收缩的强度（默认 0.02）
  --max-states <n>         最多使用的状态数，用于快速试跑
  --contexts <n>           起始小分情境数（默认 9，1 表示只用 0:0）
  --select <train|validation>  用训练集或验证集选择最终个体（默认 train）
  --params <a,b,...>       只优化指定参数路径
  --policy <file>          用指定策略包生成反事实表（默认内置 V2.0）
  --out <file>             写出候选 lightRule JSON
  --report <file>          写出优化报告 JSON
`);
}

function gitSha(): string {
  try {
    return execSync('git rev-parse --short HEAD', { encoding: 'utf8' }).trim();
  } catch {
    return 'unknown';
  }
}

function format(value: number, digits = 2): string {
  return Number.isFinite(value) ? value.toFixed(digits) : String(value);
}

function loadPolicy(path: string | undefined): PolicyPack {
  if (!path) return createPolicyPack({ id: 'light-cf-champion' });
  const raw = JSON.parse(readFileSync(resolve(path), 'utf8')) as Record<string, unknown>;
  const lightRuleRaw =
    raw.lightRule ?? (raw.meta && raw.module_a ? raw : undefined);
  return createPolicyPack({
    id: typeof raw.id === 'string' ? raw.id : 'light-cf-champion',
    lightRule: lightRuleRaw ? normalizeLightRule(lightRuleRaw) : undefined,
  });
}

function evaluationLine(label: string, evaluation: LightRuleEvaluation): string {
  return `${label}: 状态 ${evaluation.states}  期望 ${format(
    evaluation.meanUtility,
  )}  实际 ${format(evaluation.actualUtility)}  上界 ${format(
    evaluation.oracleUtility,
  )}  后悔 ${format(evaluation.meanRegret)}  概率质量 ${format(
    evaluation.meanProbabilityMass,
    4,
  )}`;
}

function buildTable(
  label: string,
  policy: PolicyPack,
  seedBase: number,
  deals: number,
  maxStates: number | undefined,
  contexts: number,
): LightCounterfactualTable {
  const startedAt = Date.now();
  const scoreContexts = DEFAULT_LIGHT_SCORE_CONTEXTS.slice(0, contexts);
  console.log(
    `构建${label}反事实表：种子 ${seedBase} 起 ${deals} 副 × ${scoreContexts.length} 种起始小分…`,
  );
  const table = buildLightCounterfactualTable({
    seedBase,
    deals,
    policy,
    smallScores: { A: 0, B: 0 } as Record<Team, number>,
    scoreContexts,
    maxStates,
  });
  console.log(
    `${label}表：${table.deals} 个基准对局 / ${table.states.length} 个状态，耗时 ${format(
      Date.now() - startedAt,
    )}ms`,
  );
  return table;
}

function printBranches(evaluation: LightRuleEvaluation): void {
  for (const [flag, branch] of Object.entries(evaluation.byFlag)) {
    if (branch.states === 0) continue;
    console.log(
      `  分支 ${flag.padEnd(9)} 状态 ${String(branch.states).padStart(4)}  期望 ${format(
        branch.meanUtility,
      )}  实际 ${format(branch.actualUtility)}  上界 ${format(branch.oracleUtility)}  后悔 ${format(
        branch.meanRegret,
      )}`,
    );
  }
}

function candidateRule(
  optimized: LightOptimizationResult,
  options: CliOptions,
  git: string,
): LightRuleConfig {
  const rule = normalizeLightRule(optimized.rule);
  rule.meta = {
    ...rule.meta,
    version: `2.0-opt-${git}`,
    name: '拱猪亮牌规则 V2.0 · 反事实优化候选',
    updated_at: new Date().toISOString(),
    description: `反事实表 + sep-CMA-ES 候选：训练种子 ${options.seed}–${
      options.seed + options.deals - 1
    }，验证种子 ${options.validationSeed}–${
      options.validationSeed + options.validationDeals - 1
    }。仅作为候选，默认不启用。`,
  };
  return rule;
}

function main(): void {
  const options = parseArgs(process.argv.slice(2));
  const policy = loadPolicy(options.policyPath);
  const train = buildTable(
    '训练',
    policy,
    options.seed,
    options.deals,
    options.maxStates,
    options.contexts,
  );
  const validation = buildTable(
    '验证',
    policy,
    options.validationSeed,
    options.validationDeals,
    options.maxStates,
    options.contexts,
  );

  const initialRule = cloneDefaultLightRule();
  const initialTrain = evaluateLightRule(train, initialRule);
  const initialValidation = evaluateLightRule(validation, initialRule);
  console.log('');
  console.log(evaluationLine('默认规则 · 训练', initialTrain));
  printBranches(initialTrain);
  console.log(evaluationLine('默认规则 · 验证', initialValidation));
  console.log('');

  let lastGeneration = -1;
  const optimized = optimizeLightRule(train, initialRule, {
    generations: options.generations,
    population: options.population,
    sigma: options.sigma,
    l2: options.l2,
    seed: options.seed,
    parameterPaths: options.params,
    validationTable: validation,
    selection: options.selection,
    onGeneration: (info) => {
      if (
        info.generation === 1 ||
        info.generation === options.generations ||
        info.generation - lastGeneration >= 20
      ) {
        console.log(
          `第 ${String(info.generation).padStart(4)} 代  最优 ${format(
            info.bestFitness,
          )}  均值 ${format(info.meanFitness)}  σ ${format(info.sigma, 4)}  评估 ${info.evaluations}`,
        );
        lastGeneration = info.generation;
      }
    },
  });

  const candidate = candidateRule(optimized, options, gitSha());
  const candidateTrain = evaluateLightRule(train, candidate);
  const candidateValidation = evaluateLightRule(validation, candidate);
  const diffs = diffLightRules(initialRule, candidate);

  console.log('');
  console.log('=== 训练集 ===');
  console.log(evaluationLine('默认', initialTrain));
  console.log(evaluationLine('候选', candidateTrain));
  printBranches(candidateTrain);
  console.log('');
  console.log('=== 验证集 ===');
  console.log(evaluationLine('默认', initialValidation));
  console.log(evaluationLine('候选', candidateValidation));
  printBranches(candidateValidation);
  console.log('');
  console.log(
    `优化：${optimized.generations} 代，${optimized.evaluations} 次评估，${
      optimized.specs.length
    } 维参数，最优 fitness ${format(optimized.bestFitness)}（默认 ${format(
      optimized.initialFitness,
    )}）`,
  );
  if (optimized.selectedGeneration !== undefined) {
    console.log(`验证集选择：第 ${optimized.selectedGeneration} 代个体`);
  }
  console.log(`参数差异 ${diffs.length} 项：`);
  for (const diff of diffs) {
    console.log(
      `  ${diff.path}: ${String(diff.before)} → ${String(diff.after)}`,
    );
  }

  if (options.outPath) {
    writeFileSync(resolve(options.outPath), `${JSON.stringify(candidate, null, 2)}\n`);
    console.log(`候选亮牌规则已写入 ${resolve(options.outPath)}`);
  } else {
    console.log(JSON.stringify(candidate, null, 2));
  }

  if (options.reportPath) {
    const report = {
      manifest: {
        engineVersion: train.engineVersion,
        gitSha: gitSha(),
        seedBase: options.seed,
        deals: options.deals,
        validationSeedBase: options.validationSeed,
        validationDeals: options.validationDeals,
        contexts: options.contexts,
        selection: options.selection,
        selectedGeneration: optimized.selectedGeneration ?? null,
        generations: optimized.generations,
        population: options.population ?? null,
        sigma: options.sigma,
        l2: options.l2,
        parameterPaths: optimized.specs.map((spec) => spec.path),
      },
      tables: {
        train: { deals: train.deals, states: train.states.length, elapsedMs: train.elapsedMs },
        validation: {
          deals: validation.deals,
          states: validation.states.length,
          elapsedMs: validation.elapsedMs,
        },
      },
      evaluations: {
        train: { initial: initialTrain, candidate: candidateTrain },
        validation: { initial: initialValidation, candidate: candidateValidation },
      },
      optimization: {
        initialFitness: optimized.initialFitness,
        bestFitness: optimized.bestFitness,
        evaluations: optimized.evaluations,
        history: optimized.history,
      },
      diffs,
    };
    writeFileSync(resolve(options.reportPath), `${JSON.stringify(report, null, 2)}\n`);
    console.log(`优化报告已写入 ${resolve(options.reportPath)}`);
  }
}

main();
