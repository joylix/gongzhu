/**
 * Arena 命令行入口。
 *
 * 用法：
 *   npm run arena -- --pairs 200 --seed 1
 *   npm run arena -- --pairs 2000 --candidate candidate.json --baseline baseline.json --out report.json
 *
 * 策略包 JSON 格式：
 *   { "id": "candidate", "lightRule": { ... }, "playWeights": { ... } }
 * 也可以直接传入一份完整的亮牌规则 JSON（含 meta/module_a...）。
 */

import { writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { runArena, type ArenaMode, type ArenaReport } from './arena';
import { currentGitSha, loadPolicyPackFile } from './policyPackIo';

interface CliOptions {
  pairs: number;
  seed: number;
  mode: ArenaMode;
  bootstrap: number;
  dealLimit: number;
  matchFormat: 5 | 8;
  candidatePath?: string;
  baselinePath?: string;
  outPath?: string;
  requireImprovement: boolean;
  collectCalibration: boolean;
  candidateBoth: boolean;
}

function parseArgs(argv: string[]): CliOptions {
  const options: CliOptions = {
    pairs: 200,
    seed: 1,
    mode: 'deal',
    bootstrap: 2000,
    dealLimit: 20,
    matchFormat: 5,
    requireImprovement: false,
    collectCalibration: false,
    candidateBoth: false,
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
      case 'seed':
        options.seed = Number(consume());
        break;
      case 'mode':
        options.mode = consume() === 'round' ? 'round' : 'deal';
        break;
      case 'bootstrap':
        options.bootstrap = Number(consume());
        break;
      case 'deal-limit':
        options.dealLimit = Number(consume());
        break;
      case 'format':
        options.matchFormat = Number(consume()) === 8 ? 8 : 5;
        break;
      case 'candidate':
        options.candidatePath = consume();
        break;
      case 'baseline':
        options.baselinePath = consume();
        break;
      case 'out':
        options.outPath = consume();
        break;
      case 'require-improvement':
        options.requireImprovement = true;
        break;
      case 'calibration':
        options.collectCalibration = true;
        break;
      case 'candidate-both':
        options.candidateBoth = true;
        break;
      case 'help':
        printUsage();
        process.exit(0);
        break;
      default:
        throw new Error(`未知参数：--${flag}`);
    }
  }

  if (!Number.isFinite(options.pairs) || options.pairs < 0) {
    throw new Error('--pairs 必须是非负整数');
  }
  if (!Number.isFinite(options.seed)) {
    throw new Error('--seed 必须是数字');
  }
  return options;
}

function printUsage(): void {
  console.log(`拱猪 Arena

  --pairs <n>          配对数，每对同种子打两遍（默认 200）
  --seed <n>           起始种子（默认 1）
  --mode <deal|round>  评测模式（默认 deal）
  --bootstrap <n>      bootstrap 次数（默认 2000）
  --deal-limit <n>     单局限副数（默认 20）
  --format <5|8>       赛制（默认 5）
  --candidate <file>   候选策略包 JSON
  --baseline <file>    基线策略包 JSON
  --out <file>         写出完整报告 JSON
  --calibration        记录概率预测并输出 Brier / log loss 校准
  --candidate-both     两边都使用候选策略包，用于单独评估校准质量
  --require-improvement  CI 下界必须大于 0，否则退出码 1
`);
}

function format(value: number, digits = 2): string {
  return Number.isFinite(value) ? value.toFixed(digits) : String(value);
}

function printReport(report: ArenaReport): void {
  const { manifest, metrics } = report;
  console.log('');
  console.log(`拱猪 Arena · ${manifest.mode} · ${manifest.engineVersion}`);
  console.log(
    `候选 ${manifest.candidate.id} (${manifest.candidate.hash}) vs 基线 ${manifest.baseline.id} (${manifest.baseline.hash})`,
  );
  console.log(
    `种子 ${manifest.seedBase} 起，配对 ${metrics.completedPairs}/${metrics.requestedPairs}，bootstrap ${manifest.bootstrap}`,
  );
  console.log('');
  console.log(
    `平均差 ${format(metrics.meanDelta)}  95% CI [${format(metrics.ci95[0])}, ${format(
      metrics.ci95[1],
    )}]  标准差 ${format(metrics.stdDev)}  胜率 ${format(metrics.winRate * 100, 1)}%`,
  );
  console.log(
    `候选：A ${format(metrics.candidateAsA)} / B ${format(metrics.candidateAsB)}   基线：A ${format(
      metrics.baselineAsA,
    )} / B ${format(metrics.baselineAsB)}`,
  );
  if (manifest.mode === 'round') {
    console.log(
      `局内势能 候选 ${format(metrics.candidateRoundPotential, 4)} / 基线 ${format(
        metrics.baselineRoundPotential,
        4,
      )}  差 ${format(metrics.roundPotentialDelta, 4)}`,
    );
  }
  console.log(
    `决策 P50 ${format(metrics.latencyP50, 3)}ms / P95 ${format(metrics.latencyP95, 3)}ms  单副 P50 ${format(
      metrics.dealLatencyP50,
    )}ms / P95 ${format(metrics.dealLatencyP95)}ms`,
  );
  console.log(
    `满贯 ${format(metrics.slamRate * 100, 2)}%  全红 ${format(metrics.allRedRate * 100, 2)}%`,
  );
  if (metrics.calibration) {
    const labels: Record<string, string> = {
      allRed: '全红',
      slam: '满贯',
      pig: '猪',
      sheep: '羊',
      transformer: '变压器',
    };
    const parts = Object.entries(metrics.calibration).map(
      ([name, item]) => `${labels[name] ?? name} ${format(item.brier, 4)} (${item.count})`,
    );
    console.log(`Brier ${parts.join('  ')}`);
    const lossParts = Object.entries(metrics.calibration).map(
      ([name, item]) => `${labels[name] ?? name} ${format(item.logLoss, 4)}`,
    );
    console.log(`LogLoss ${lossParts.join('  ')}`);

    if (metrics.calibrationDetail) {
      const bucketLabels = { early: '1-3墩', middle: '4-7墩', late: '8-13墩' };
      for (const name of Object.keys(metrics.calibration)) {
        const detail = metrics.calibrationDetail.byTrickBucket;
        const bucketParts = (['early', 'middle', 'late'] as const).map(
          (bucket) =>
            `${bucketLabels[bucket]} ${format(detail[bucket][name as keyof typeof detail.early].brier, 4)}`,
        );
        console.log(`分层 Brier ${labels[name] ?? name}  ${bucketParts.join('  ')}`);
      }
      for (const name of Object.keys(metrics.calibration)) {
        const detail = metrics.calibrationDetail.byTrickBucket;
        const bucketParts = (['early', 'middle', 'late'] as const).map(
          (bucket) =>
            `${bucketLabels[bucket]} ${format(detail[bucket][name as keyof typeof detail.early].logLoss, 4)}`,
        );
        console.log(`分层 LogLoss ${labels[name] ?? name}  ${bucketParts.join('  ')}`);
      }
      // 稀疏箱的“实际频率”几乎全是 0/1 噪声，必须设最小样本数再比较偏差。
      const minReliabilityCount = 100;
      for (const name of Object.keys(metrics.calibration)) {
        const bins = metrics.calibrationDetail.reliability[
          name as keyof typeof metrics.calibrationDetail.reliability
        ].filter((bin) => bin.count >= minReliabilityCount);
        if (bins.length === 0) {
          console.log(
            `可靠性 ${labels[name] ?? name} 样本不足（每箱至少 ${minReliabilityCount}）`,
          );
          continue;
        }
        let worst = bins[0];
        for (const bin of bins) {
          if (
            Math.abs(bin.observedRate - bin.meanPrediction) >
            Math.abs(worst.observedRate - worst.meanPrediction)
          ) {
            worst = bin;
          }
        }
        console.log(
          `可靠性最大偏差 ${labels[name] ?? name} ${format(
            Math.abs(worst.observedRate - worst.meanPrediction),
            3,
          )} @ 预测 ${format(worst.meanPrediction, 2)} / 实际 ${format(
            worst.observedRate,
            2,
          )} (n=${worst.count})`,
        );
      }
    }
  }
  console.log(`结果指纹 ${metrics.resultHash}`);
  if (metrics.errors.length > 0) {
    console.log(`错误 ${metrics.errors.length} 条：`);
    for (const error of metrics.errors.slice(0, 5)) console.log(`  - ${error}`);
  }
}

function main(): void {
  const options = parseArgs(process.argv.slice(2));
  const candidate = loadPolicyPackFile(options.candidatePath, 'candidate');
  const baseline = options.candidateBoth
    ? candidate
    : loadPolicyPackFile(options.baselinePath, 'baseline');

  const report = runArena({
    seedBase: options.seed,
    pairs: options.pairs,
    candidate,
    baseline,
    mode: options.mode,
    dealLimit: options.dealLimit,
    matchFormat: options.matchFormat,
    bootstrap: options.bootstrap,
    collectCalibration: options.collectCalibration,
    gitSha: currentGitSha(),
  });

  printReport(report);

  if (options.outPath) {
    writeFileSync(resolve(options.outPath), JSON.stringify(report, null, 2));
    console.log(`报告已写入 ${resolve(options.outPath)}`);
  }

  if (report.metrics.errors.length > 0) {
    process.exitCode = 2;
    return;
  }
  if (options.requireImprovement && report.metrics.ci95[0] <= 0) {
    console.error('门禁失败：候选版本的 95% CI 下界不大于 0');
    process.exitCode = 1;
  }
}

main();
