/**
 * D1.4 分层晋升门禁 CLI。
 *
 * 用法：
 *   npm run gate -- --candidate candidate.json --pairs 300 --seed 9000001
 *   npm run gate -- --candidate candidate.json --require-pass --out gate.json
 */

import { writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import {
  DEFAULT_GATE_THRESHOLDS,
  defaultGateStrata,
  runGate,
  type GateReport,
  type GateSegmentSummary,
  type GateStratum,
} from './gate';
import { currentGitSha, loadPolicyPackFile } from './policyPackIo';

interface CliOptions {
  pairs: number;
  seed: number;
  bootstrap: number;
  roundPairs?: number;
  candidatePath?: string;
  baselinePath?: string;
  outPath?: string;
  requirePass: boolean;
  skipRound: boolean;
  strata?: string[];
  maxLatency: number;
}

function parseArgs(argv: string[]): CliOptions {
  const options: CliOptions = {
    pairs: 300,
    seed: 9_000_001,
    bootstrap: 2000,
    requirePass: false,
    skipRound: false,
    maxLatency: DEFAULT_GATE_THRESHOLDS.maxLatencyP95,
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
      case 'bootstrap':
        options.bootstrap = Number(consume());
        break;
      case 'round-pairs':
        options.roundPairs = Number(consume());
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
      case 'max-latency':
        options.maxLatency = Number(consume());
        break;
      case 'strata':
        options.strata = consume()
          .split(',')
          .map((item) => item.trim())
          .filter(Boolean);
        break;
      case 'skip-round':
        options.skipRound = true;
        break;
      case 'require-pass':
        options.requirePass = true;
        break;
      case 'help':
        printUsage();
        process.exit(0);
        break;
      default:
        throw new Error(`未知参数：--${flag}`);
    }
  }

  if (!Number.isFinite(options.pairs) || options.pairs < 1) {
    throw new Error('--pairs 必须是正整数');
  }
  if (!Number.isFinite(options.seed)) {
    throw new Error('--seed 必须是数字');
  }
  return options;
}

function printUsage(): void {
  console.log(`拱猪 D1.4 分层晋升门禁

  --pairs <n>          每个分层配对数（默认 300）
  --seed <n>           测试种子起点（默认 9000001，应与训练种子分离）
  --bootstrap <n>      bootstrap 次数（默认 2000）
  --round-pairs <n>    整局效用分层配对数（默认 pairs/5，夹在 20–60）
  --candidate <file>   候选策略包 JSON
  --baseline <file>    基线策略包 JSON
  --out <file>         写出完整门禁报告 JSON
  --strata <ids>       只跑指定分层，逗号分隔：overall,danger-zone,finish-zone,final-deal-5,final-deal-8,round
  --skip-round         跳过整局效用分层
  --max-latency <ms>   决策 P95 上限（默认 20）
  --require-pass       门禁未通过时退出码 1
`);
}

function selectStrata(options: CliOptions): GateStratum[] {
  let strata = defaultGateStrata(
    options.pairs,
    options.roundPairs ??
      Math.max(20, Math.min(60, Math.ceil(options.pairs / 5))),
  );
  if (options.skipRound) {
    strata = strata.filter((stratum) => stratum.id !== 'round');
  }
  if (options.strata && options.strata.length > 0) {
    const allowed = new Set(options.strata);
    const unknown = [...allowed].filter(
      (id) => !strata.some((stratum) => stratum.id === id),
    );
    if (unknown.length > 0) {
      throw new Error(`未知分层：${unknown.join(', ')}`);
    }
    strata = strata.filter((stratum) => allowed.has(stratum.id));
  }
  return strata;
}

function format(value: number, digits = 2): string {
  return Number.isFinite(value) ? value.toFixed(digits) : String(value);
}

function printSegment(segment: GateSegmentSummary): void {
  const { stratum, metrics, decision } = segment;
  const status = decision.passed ? 'PASS' : 'FAIL';
  console.log(
    `${stratum.id.padEnd(14)} ${stratum.kind === 'improvement' ? '提升' : '护栏'}  ${String(
      metrics.completedPairs,
    ).padStart(4)}/${String(metrics.requestedPairs).padEnd(4)}  ${format(
      metrics.meanDelta,
    ).padStart(9)}  [${format(metrics.ci95[0])}, ${format(metrics.ci95[1])}]`.padEnd(
      74,
    ) +
      `  σ ${format(metrics.stdDev)}  胜率 ${format(
        metrics.winRate * 100,
        1,
      )}%  P95 ${format(metrics.latencyP95, 3)}ms  错误 ${metrics.errors.length}  ${status}`,
  );
  for (const reason of decision.reasons) console.log(`  ✗ ${reason}`);
  for (const warning of decision.warnings) console.log(`  ! ${warning}`);
}

function printReport(report: GateReport): void {
  const { manifest } = report;
  console.log('');
  console.log(`拱猪 D1.4 门禁 · ${manifest.engineVersion}`);
  console.log(
    `候选 ${manifest.candidate.id} (${manifest.candidate.hash}) vs 基线 ${manifest.baseline.id} (${manifest.baseline.hash})`,
  );
  console.log(
    `测试种子 ${manifest.seedBase} 起，分层 ${report.segments.length} 个，bootstrap ${manifest.bootstrap}`,
  );
  console.log(
    `阈值：总分 CI 下界 > ${manifest.thresholds.improvementCiLow}；分层 CI 上界 > ${manifest.thresholds.guardCiHigh}；决策 P95 ≤ ${manifest.thresholds.maxLatencyP95}ms`,
  );
  console.log('');
  console.log('变更清单：' + (report.changes.length === 0 ? '无参数差异' : `${report.changes.length} 项`));
  for (const change of report.changes.slice(0, 20)) {
    console.log(
      `  ${change.path}: ${JSON.stringify(change.before)} -> ${JSON.stringify(change.after)}`,
    );
  }
  if (report.changes.length > 20) {
    console.log(`  … 其余 ${report.changes.length - 20} 项见 JSON`);
  }
  console.log('');
  for (const segment of report.segments) printSegment(segment);
  console.log('');
  if (report.decision.passed) {
    console.log('门禁结论：PASS，可以进入影子/灰度。');
  } else {
    console.log('门禁结论：FAIL');
    for (const reason of report.decision.reasons) console.log(`  - ${reason}`);
  }
  if (report.decision.warnings.length > 0) {
    console.log('警告：');
    for (const warning of report.decision.warnings) console.log(`  - ${warning}`);
  }
}

function main(): void {
  const options = parseArgs(process.argv.slice(2));
  const candidate = loadPolicyPackFile(options.candidatePath, 'candidate');
  const baseline = loadPolicyPackFile(options.baselinePath, 'baseline');
  const strata = selectStrata(options);
  if (strata.length === 0) throw new Error('没有可运行的分层');

  const report = runGate({
    seedBase: options.seed,
    pairs: options.pairs,
    candidate,
    baseline,
    bootstrap: options.bootstrap,
    roundPairs: options.roundPairs,
    strata,
    thresholds: { maxLatencyP95: options.maxLatency },
    gitSha: currentGitSha(),
  });

  printReport(report);

  if (options.outPath) {
    writeFileSync(resolve(options.outPath), `${JSON.stringify(report, null, 2)}\n`);
    console.log(`门禁报告已写入 ${resolve(options.outPath)}`);
  }

  if (!report.decision.passed && options.requirePass) {
    process.exitCode = 1;
  }
}

main();
