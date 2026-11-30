/**
 * 概率校准器训练 CLI。
 *
 * 用法：
 *   npm run calibrate -- --pairs 300 --seed 1 --out /tmp/opencode/calibrator.json
 *   npm run calibrate -- --pairs 600 --seed 1 --validation-pairs 150 \
 *     --method auto --out calibrator.json
 *
 * 训练与验证使用互不重叠的种子段；验证段默认从 seed + 1,000,000 开始。
 * 只做自对弈采样，不读取真实牌局，也不修改任何运行时默认值。
 */

import { execSync } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import {
  CALIBRATION_TARGETS,
  IDENTITY_CALIBRATOR,
  fitCalibrator,
  fitTemperature,
  groupJointSamples,
  jointBrierScore,
  jointLogLossScore,
  serializeCalibratorSet,
  emptyCalibratorSet,
  type CalibrationFitReport,
  type CalibrationObjective,
  type CalibrationSample,
  type CalibrationTarget,
  type Calibrator,
  type FitMethod,
} from '../core/probabilityCalibration';
import {
  DEFAULT_EVENT_GATE_THRESHOLDS,
  evaluateEventCalibration,
  evaluateEventCalibrationGate,
  eventPositiveRate,
  type EventCalibrationGateDecision,
  type EventCalibrationMetrics,
} from '../core/eventCalibration';
import { createPolicyPack, simulateDeal } from './engine';
import { collectRareEventSamples } from '../learning/rareEventSampler';

interface CliOptions {
  pairs: number;
  maxPairs: number;
  validationPairs: number;
  validationMaxPairs: number;
  rarePositives: number;
  seed: number;
  validationSeed: number;
  method: FitMethod;
  objective: CalibrationObjective;
  minSamples: number;
  minPositives: number;
  l2: number;
  eventBootstrap: number;
  eventMinEvents: number;
  eventMinPositives: number;
  eventBrierTolerance: number;
  eventLogLossTolerance: number;
  eventTargets: CalibrationTarget[];
  requireEventPass: boolean;
  outPath?: string;
  reportPath?: string;
}

function parseArgs(argv: string[]): CliOptions {
  const options: CliOptions = {
    pairs: 300,
    maxPairs: 20_000,
    validationPairs: 100,
    validationMaxPairs: 10_000,
    rarePositives: 12,
    seed: 1,
    validationSeed: 1_000_001,
    method: 'auto',
    objective: 'sample',
    minSamples: 500,
    minPositives: 20,
    l2: 1e-6,
    eventBootstrap: 2000,
    eventMinEvents: DEFAULT_EVENT_GATE_THRESHOLDS.minEvents,
    eventMinPositives: DEFAULT_EVENT_GATE_THRESHOLDS.minPositiveEvents,
    eventBrierTolerance: DEFAULT_EVENT_GATE_THRESHOLDS.maxBrierDelta,
    eventLogLossTolerance: DEFAULT_EVENT_GATE_THRESHOLDS.maxLogLossDelta,
    eventTargets: ['slam', 'allRed'],
    requireEventPass: false,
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
      case 'pairs':
        options.pairs = Number(consume());
        break;
      case 'max-pairs':
        options.maxPairs = Number(consume());
        break;
      case 'validation-pairs':
        options.validationPairs = Number(consume());
        break;
      case 'validation-max-pairs':
        options.validationMaxPairs = Number(consume());
        break;
      case 'rare-positives':
        options.rarePositives = Number(consume());
        break;
      case 'seed':
        options.seed = Number(consume());
        break;
      case 'validation-seed':
        options.validationSeed = Number(consume());
        break;
      case 'method': {
        const method = consume();
        if (method !== 'auto' && method !== 'platt' && method !== 'isotonic') {
          throw new Error('--method 只能是 auto / platt / isotonic');
        }
        options.method = method;
        break;
      }
      case 'objective': {
        const objective = consume();
        if (objective !== 'sample' && objective !== 'event') {
          throw new Error('--objective 只能是 sample / event');
        }
        options.objective = objective;
        break;
      }
      case 'min-samples':
        options.minSamples = Number(consume());
        break;
      case 'min-positives':
        options.minPositives = Number(consume());
        break;
      case 'l2':
        options.l2 = Number(consume());
        break;
      case 'event-bootstrap':
        options.eventBootstrap = Number(consume());
        break;
      case 'event-min-events':
        options.eventMinEvents = Number(consume());
        break;
      case 'event-min-positives':
        options.eventMinPositives = Number(consume());
        break;
      case 'event-brier-tolerance':
        options.eventBrierTolerance = Number(consume());
        break;
      case 'event-logloss-tolerance':
        options.eventLogLossTolerance = Number(consume());
        break;
      case 'event-targets':
        options.eventTargets = consume()
          .split(',')
          .map((item) => item.trim())
          .filter(Boolean) as CalibrationTarget[];
        break;
      case 'require-event-pass':
        options.requireEventPass = true;
        break;
      case 'out':
        options.outPath = consume();
        break;
      case 'report':
        options.reportPath = consume();
        break;
      case 'help':
        printUsage();
        process.exit(0);
        break;
      default:
        throw new Error(`未知参数：--${flag}`);
    }
  }

  for (const key of ['pairs', 'validationPairs'] as const) {
    if (!Number.isFinite(options[key]) || options[key] < 1) {
      throw new Error(`--${key === 'pairs' ? 'pairs' : 'validation-pairs'} 必须是正整数`);
    }
  }
  for (const key of ['maxPairs', 'validationMaxPairs'] as const) {
    if (!Number.isFinite(options[key]) || options[key] < 1) {
      throw new Error(`--${key === 'maxPairs' ? 'max-pairs' : 'validation-max-pairs'} 必须是正整数`);
    }
  }
  if (options.maxPairs < options.pairs) {
    throw new Error('--max-pairs 不能小于 --pairs');
  }
  if (options.validationMaxPairs < options.validationPairs) {
    throw new Error('--validation-max-pairs 不能小于 --validation-pairs');
  }
  if (!Number.isFinite(options.rarePositives) || options.rarePositives < 1) {
    throw new Error('--rare-positives 必须是正整数');
  }
  if (!Number.isFinite(options.eventBootstrap) || options.eventBootstrap < 1) {
    throw new Error('--event-bootstrap 必须是正整数');
  }
  if (!Number.isFinite(options.eventMinEvents) || options.eventMinEvents < 1) {
    throw new Error('--event-min-events 必须是正整数');
  }
  if (
    !Number.isFinite(options.eventMinPositives) ||
    options.eventMinPositives < 1
  ) {
    throw new Error('--event-min-positives 必须是正整数');
  }
  if (
    !Number.isFinite(options.eventBrierTolerance) ||
    options.eventBrierTolerance < 0
  ) {
    throw new Error('--event-brier-tolerance 必须是非负数');
  }
  if (
    !Number.isFinite(options.eventLogLossTolerance) ||
    options.eventLogLossTolerance < 0
  ) {
    throw new Error('--event-logloss-tolerance 必须是非负数');
  }
  const unknownEventTargets = options.eventTargets.filter(
    (target) => !CALIBRATION_TARGETS.includes(target),
  );
  if (unknownEventTargets.length > 0 || options.eventTargets.length === 0) {
    throw new Error(
      `--event-targets 只能是 ${CALIBRATION_TARGETS.join(' / ')} 的非空子集`,
    );
  }
  return options;
}

function printUsage(): void {
  console.log(`拱猪概率校准器训练

  --pairs <n>             训练种子下限（默认 300）
  --max-pairs <n>         训练种子预算上限；稀有目标正例不足时自动延长（默认 20000）
  --validation-pairs <n>  验证种子下限（默认 100）
  --validation-max-pairs <n> 验证种子预算上限（默认 10000）
  --rare-positives <n>    每个稀有目标希望累计的正例牌副数（默认 12）
  --seed <n>              训练起始种子（默认 1）
  --validation-seed <n>   验证起始种子（默认 1000001）
  --method <auto|platt|isotonic>  校准方法（默认 auto）
  --objective <sample|event> 拟合与选择口径（默认 sample；event 按同副同座位等权）
  --min-samples <n>       训练样本下限（默认 500）
  --min-positives <n>     正样本下限（默认 20）
  --l2 <n>                Platt 正则（默认 1e-6）
  --event-bootstrap <n>   事件级 bootstrap 次数（默认 2000）
  --event-min-events <n>  事件级门禁最少事件数（默认 20）
  --event-min-positives <n> 事件级门禁最少正例事件数（默认 8）
  --event-brier-tolerance <n> 事件级 Brier 允许退化（默认 0）
  --event-logloss-tolerance <n> 事件级 log loss 允许退化（默认 0）
  --event-targets <list>  需要门禁的稀有目标，逗号分隔（默认 slam,allRed）
  --require-event-pass    事件级门禁未通过时退出码 1
  --out <file>            写出校准器 JSON
  --report <file>         写出训练报告 JSON
`);
}

function collectSamples(
  seedBase: number,
  pairs: number,
  options: { maxPairs: number; rarePositives: number; label: string },
): {
  samples: CalibrationSample[];
  seedEnd: number;
  deals: number;
  positives: Record<string, number>;
  budgetExhausted: boolean;
  unsatisfied: string[];
} {
  const pack = createPolicyPack({ id: 'calibration-self-play' });
  const policies = { S: pack, E: pack, N: pack, W: pack };
  const collected = collectRareEventSamples<CalibrationSample[]>({
    plan: {
      minBatches: pairs,
      maxBatches: options.maxPairs,
      minPositives: options.rarePositives,
      targets: ['slamDeals', 'allRedDeals'],
    },
    sample: (index) => {
      const seed = seedBase + index;
      const result = simulateDeal({
        seed,
        policies,
        collectCalibration: true,
        collectCalibrationSamples: true,
      });
      return result.calibrationSamples ?? [];
    },
    countPositives: (samples) => {
      let slamDeals = 0;
      let allRedDeals = 0;
      let slamSamples = 0;
      let allRedSamples = 0;
      for (const sample of samples) {
        if (sample.label <= 0) continue;
        if (sample.target === 'slam') {
          slamSamples += 1;
          slamDeals = 1;
        } else if (sample.target === 'allRed') {
          allRedSamples += 1;
          allRedDeals = 1;
        }
      }
      return { slamDeals, allRedDeals, slamSamples, allRedSamples };
    },
  });

  console.log(
    `${options.label}：实际 ${collected.batchCount} 副（种子 ${seedBase}–${
      seedBase + collected.batchCount - 1
    }），满贯正例 ${collected.positives.slamDeals ?? 0} 副 / ${
      collected.positives.slamSamples ?? 0
    } 样本，全红正例 ${collected.positives.allRedDeals ?? 0} 副 / ${
      collected.positives.allRedSamples ?? 0
    } 样本`,
  );
  if (collected.budgetExhausted) {
    console.warn(
      `警告：${options.label}达到预算上限，仍有目标正例不足：${collected.unsatisfied.join(
        ', ',
      )}`,
    );
  }

  const samples = collected.batches.flat();
  return {
    samples,
    seedEnd: seedBase + collected.batchCount - 1,
    deals: collected.batchCount,
    positives: collected.positives,
    budgetExhausted: collected.budgetExhausted,
    unsatisfied: collected.unsatisfied,
  };
}

function groupByTarget(
  samples: CalibrationSample[],
): Record<CalibrationTarget, CalibrationSample[]> {
  const grouped = {} as Record<CalibrationTarget, CalibrationSample[]>;
  for (const target of CALIBRATION_TARGETS) grouped[target] = [];
  for (const sample of samples) grouped[sample.target].push(sample);
  return grouped;
}

function gitSha(): string {
  try {
    return execSync('git rev-parse --short HEAD', { encoding: 'utf8' }).trim();
  } catch {
    return 'unknown';
  }
}

function format(value: number, digits = 4): string {
  return Number.isFinite(value) ? value.toFixed(digits) : String(value);
}

function constantJointLogLoss(
  groups: { labels: number[] }[],
  probability: number,
): number {
  if (groups.length === 0) return 0;
  const p = Math.min(1 - 1e-15, Math.max(1e-15, probability));
  let sum = 0;
  let count = 0;
  for (const group of groups) {
    for (const label of group.labels) {
      sum += label > 0 ? Math.log(p) : Math.log(1 - p);
      count += 1;
    }
  }
  return count === 0 ? 0 : -sum / count;
}

const TARGET_LABELS: Record<CalibrationTarget, string> = {
  allRed: '全红',
  slam: '满贯',
  pig: '猪',
  sheep: '羊',
  transformer: '变压器',
};

function printReport(reports: Record<CalibrationTarget, CalibrationFitReport>): void {
  console.log('');
  console.log(
    `拟合/选择口径：${
      reports[CALIBRATION_TARGETS[0]]?.objective === 'event' ? '事件等权' : '样本等权'
    }`,
  );
  console.log(
    '目标    方法        正例    训练/验证        原始Brier  常数Brier  校准Brier   原始LL   常数LL   校准LL  状态',
  );
  for (const target of CALIBRATION_TARGETS) {
    const report = reports[target];
    const status = report.skipped
      ? `跳过（${report.skipped}）`
      : report.improved
        ? report.calibratedBrier >= report.constantBrier
          ? '启用（未优于常数）'
          : '启用'
        : '未改善，保持原值';
    const shownPositives =
      report.objective === 'event'
        ? report.positiveEvents ?? report.positives
        : report.positives;
    console.log(
      `${TARGET_LABELS[target].padEnd(6)}  ${report.method.padEnd(11)}  ${String(
        shownPositives,
      ).padStart(5)}  ${String(report.trainCount).padStart(7)}/${String(
        report.validationCount,
      ).padEnd(7)}  ${format(report.rawBrier).padStart(10)}  ${format(
        report.constantBrier,
      ).padStart(10)}  ${format(report.calibratedBrier).padStart(10)}  ${format(
        report.rawLogLoss,
      ).padStart(9)}  ${format(report.constantLogLoss).padStart(9)}  ${format(
        report.calibratedLogLoss,
      ).padStart(9)}  ${status}`,
    );
  }
  console.log('');
}

function formatCi(ci: [number, number], digits = 6): string {
  return `[${format(ci[0], digits)}, ${format(ci[1], digits)}]`;
}

function printEventReport(
  reports: Record<CalibrationTarget, EventCalibrationMetrics>,
  gates: Partial<Record<CalibrationTarget, EventCalibrationGateDecision>>,
  gatedTargets: CalibrationTarget[],
): void {
  const gated = new Set(gatedTargets);
  console.log(
    '事件级校准（同牌副/座位聚合；bootstrap 以事件为单位，不是样本）',
  );
  console.log(
    '目标    事件   正例   样本     原始Brier  校准Brier  常数Brier   ΔBrier            95% CI                 状态',
  );
  for (const target of CALIBRATION_TARGETS) {
    const report = reports[target];
    const gate = gates[target];
    const status = gated.has(target)
      ? gate?.passed
        ? 'PASS'
        : 'FAIL'
      : '参考';
    console.log(
      `${TARGET_LABELS[target].padEnd(6)}  ${String(report.events).padStart(
        4,
      )}  ${String(report.positiveEvents).padStart(4)}  ${String(
        report.samples,
      ).padStart(7)}  ${format(report.rawBrier).padStart(10)}  ${format(
        report.calibratedBrier,
      ).padStart(10)}  ${format(report.constantBrier).padStart(10)}  ${format(
        report.brierDelta,
      ).padStart(9)}  ${formatCi(report.brierDeltaCi95).padEnd(22)}  ${status}`,
    );
  }
  console.log('');
  console.log(
    '目标    事件   正例   样本     原始LL     校准LL     常数LL     ΔLL               95% CI                 状态',
  );
  for (const target of CALIBRATION_TARGETS) {
    const report = reports[target];
    const gate = gates[target];
    const status = gated.has(target)
      ? gate?.passed
        ? 'PASS'
        : 'FAIL'
      : '参考';
    console.log(
      `${TARGET_LABELS[target].padEnd(6)}  ${String(report.events).padStart(
        4,
      )}  ${String(report.positiveEvents).padStart(4)}  ${String(
        report.samples,
      ).padStart(7)}  ${format(report.rawLogLoss).padStart(9)}  ${format(
        report.calibratedLogLoss,
      ).padStart(9)}  ${format(report.constantLogLoss).padStart(9)}  ${format(
        report.logLossDelta,
      ).padStart(9)}  ${formatCi(report.logLossDeltaCi95).padEnd(22)}  ${status}`,
    );
  }
  console.log('');
  for (const target of gatedTargets) {
    const gate = gates[target];
    if (!gate) continue;
    for (const reason of gate.reasons) {
      console.log(`  ✗ ${TARGET_LABELS[target]}：${reason}`);
    }
    for (const warning of gate.warnings) {
      console.log(`  ! ${TARGET_LABELS[target]}：${warning}`);
    }
  }
  console.log('');
}

function main(): void {
  const options = parseArgs(process.argv.slice(2));
  console.log(
    `采样训练种子 ${options.seed} 起（下限 ${options.pairs} 副，上限 ${options.maxPairs} 副），验证种子 ${
      options.validationSeed
    } 起（下限 ${options.validationPairs} 副，上限 ${options.validationMaxPairs} 副）`,
  );
  const train = collectSamples(options.seed, options.pairs, {
    maxPairs: options.maxPairs,
    rarePositives: options.rarePositives,
    label: '训练',
  });
  const validation = collectSamples(options.validationSeed, options.validationPairs, {
    maxPairs: options.validationMaxPairs,
    rarePositives: options.rarePositives,
    label: '验证',
  });
  const trainSamples = train.samples;
  const validationSamples = validation.samples;
  console.log(`样本：训练 ${trainSamples.length} / 验证 ${validationSamples.length}`);

  const trainByTarget = groupByTarget(trainSamples);
  const validationByTarget = groupByTarget(validationSamples);
  const calibrators = emptyCalibratorSet();
  const reports = {} as Record<CalibrationTarget, CalibrationFitReport>;

  const keyTargets = new Set<CalibrationTarget>(['pig', 'sheep', 'transformer']);
  for (const target of CALIBRATION_TARGETS) {
    if (keyTargets.has(target)) {
      // 四家互斥事件用联合温度缩放，保持 Σp=1，避免逐家校准后被归一化抵消。
      const trainGroups = groupJointSamples(trainByTarget[target]);
      const validationGroups = groupJointSamples(validationByTarget[target]);
      const evaluationGroups =
        validationGroups.length > 0 ? validationGroups : trainGroups;
      const rawBrier = jointBrierScore(evaluationGroups, 1);
      const rawLogLoss = jointLogLossScore(evaluationGroups, 1);
      const positives = trainGroups.reduce(
        (sum, group) => sum + group.labels.reduce((total, label) => total + label, 0),
        0,
      );
      const trainCount = trainGroups.length * 4;
      const baseRate = trainCount === 0 ? 0 : positives / trainCount;
      const evaluationCount = evaluationGroups.length * 4;
      const constantBrier =
        evaluationCount === 0
          ? 0
          : evaluationGroups.reduce(
              (sum, group) =>
                sum +
                group.labels.reduce(
                  (total, label) => total + (baseRate - label) ** 2,
                  0,
                ),
              0,
            ) / evaluationCount;
      const constantLogLoss = constantJointLogLoss(evaluationGroups, baseRate);
      let calibrator: Calibrator = IDENTITY_CALIBRATOR;
      let skipped: string | undefined;
      if (positives < options.minPositives) {
        skipped = `正样本不足（${positives}）`;
      } else {
        calibrator = fitTemperature(
          trainGroups,
          Math.max(1, Math.ceil(options.minSamples / 4)),
        );
        if (calibrator.kind === 'identity') skipped = '训练集 Brier 未改善';
      }
      const calibratedBrier =
        calibrator.kind === 'temperature'
          ? jointBrierScore(evaluationGroups, calibrator.temperature)
          : rawBrier;
      if (calibrator.kind === 'temperature' && calibratedBrier >= rawBrier) {
        calibrator = IDENTITY_CALIBRATOR;
        skipped = '验证集 Brier 未改善';
      }
      const calibratedLogLoss =
        calibrator.kind === 'temperature'
          ? jointLogLossScore(evaluationGroups, calibrator.temperature)
          : rawLogLoss;
      calibrators[target] = calibrator;
      reports[target] = {
        target,
        method: calibrator.kind,
        objective: options.objective,
        trainCount,
        validationCount: validationGroups.length * 4,
        positives,
        rawBrier,
        constantBrier,
        calibratedBrier:
          calibrator.kind === 'temperature' ? calibratedBrier : rawBrier,
        rawLogLoss,
        constantLogLoss,
        calibratedLogLoss,
        improved: calibrator.kind === 'temperature',
        ...(skipped ? { skipped } : {}),
      };
      continue;
    }

    const fitted = fitCalibrator(
      target,
      trainByTarget[target],
      validationByTarget[target],
      {
        // 全红/满贯是稀有事件，分箱等渗在种子切换时不稳定；
        // auto 模式优先用更平滑的 Platt，显式指定 isotonic 时仍尊重用户选择。
        method:
          options.method === 'auto' && (target === 'allRed' || target === 'slam')
            ? 'platt'
            : options.method,
        minSamples: options.minSamples,
        minPositives: options.minPositives,
        l2: options.l2,
        objective: options.objective,
      },
    );
    calibrators[target] = fitted.calibrator;
    reports[target] = fitted.report;
  }

  printReport(reports);

  // 事件级校准评估：同一牌副/座位的全部决策聚合为一个事件，避免把
  // 高度相关的样本当成独立观测。门禁默认只覆盖稀有目标。
  const eventReports = {} as Record<CalibrationTarget, EventCalibrationMetrics>;
  for (let index = 0; index < CALIBRATION_TARGETS.length; index++) {
    const target = CALIBRATION_TARGETS[index];
    eventReports[target] = evaluateEventCalibration(validationByTarget[target], {
      target,
      calibrator: calibrators[target],
      constantProbability: eventPositiveRate(trainByTarget[target], target),
      bootstrapIterations: options.eventBootstrap,
      bootstrapSeed: 101 + index,
    });
  }
  const eventGate: Partial<
    Record<CalibrationTarget, EventCalibrationGateDecision>
  > = {};
  for (const target of options.eventTargets) {
    eventGate[target] = evaluateEventCalibrationGate(eventReports[target], {
      calibratorApplied: calibrators[target].kind !== 'identity',
      thresholds: {
        maxBrierDelta: options.eventBrierTolerance,
        maxLogLossDelta: options.eventLogLossTolerance,
        minEvents: options.eventMinEvents,
        minPositiveEvents: options.eventMinPositives,
      },
    });
  }
  const eventGatePassed = options.eventTargets.every(
    (target) => eventGate[target]?.passed ?? false,
  );
  printEventReport(eventReports, eventGate, options.eventTargets);

  const payload = serializeCalibratorSet(calibrators, {
    engineVersion: 'sim-engine-v1',
    gitSha: gitSha(),
    createdAt: new Date().toISOString(),
    seedBase: options.seed,
    trainPairs: train.deals,
    validationSeedBase: options.validationSeed,
    validationPairs: validation.deals,
    method: options.method,
    objective: options.objective,
    eventCalibration: {
      targets: options.eventTargets,
      thresholds: {
        ...DEFAULT_EVENT_GATE_THRESHOLDS,
        maxBrierDelta: options.eventBrierTolerance,
        maxLogLossDelta: options.eventLogLossTolerance,
        minEvents: options.eventMinEvents,
        minPositiveEvents: options.eventMinPositives,
      },
      bootstrap: options.eventBootstrap,
      passed: eventGatePassed,
      reports: eventReports,
      gate: eventGate,
    },
    rareEventSampling: {
      minPairs: options.pairs,
      maxPairs: options.maxPairs,
      validationMinPairs: options.validationPairs,
      validationMaxPairs: options.validationMaxPairs,
      rarePositives: options.rarePositives,
      train: {
        seedEnd: train.seedEnd,
        deals: train.deals,
        positives: train.positives,
        budgetExhausted: train.budgetExhausted,
        unsatisfied: train.unsatisfied,
      },
      validation: {
        seedEnd: validation.seedEnd,
        deals: validation.deals,
        positives: validation.positives,
        budgetExhausted: validation.budgetExhausted,
        unsatisfied: validation.unsatisfied,
      },
    },
    reports,
  });

  if (options.outPath) {
    writeFileSync(resolve(options.outPath), `${JSON.stringify(payload, null, 2)}\n`);
    console.log(`校准器已写入 ${resolve(options.outPath)}`);
  } else {
    console.log(JSON.stringify(payload, null, 2));
  }

  if (options.reportPath) {
    writeFileSync(
      resolve(options.reportPath),
      `${JSON.stringify(
        {
          options,
          reports,
          eventCalibration: {
            targets: options.eventTargets,
            passed: eventGatePassed,
            reports: eventReports,
            gate: eventGate,
          },
        },
        null,
        2,
      )}\n`,
    );
    console.log(`训练报告已写入 ${resolve(options.reportPath)}`);
  }

  if (!eventGatePassed) {
    console.log('事件级门禁：FAIL');
    if (options.requireEventPass) process.exitCode = 1;
  } else {
    console.log('事件级门禁：PASS');
  }
}

main();
