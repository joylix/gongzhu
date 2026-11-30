/**
 * 真实牌局回归集 CLI。
 *
 * 用法：
 *   npm run regression -- --import audit.json --out corpus.json
 *   npm run regression -- --set corpus.json --candidate cand.json --baseline base.json
 *   npm run regression -- --set corpus.json --replay --out report.json
 */

import { readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import {
  buildRegressionSet,
  evaluateRegressionCorpus,
  importAuditExport,
  mergeRegressionCases,
  parseRegressionSet,
  replayRegressionCase,
  summarizeRegressionSet,
  type RegressionCase,
  type RegressionCorpusReport,
  type RegressionGroupSummary,
} from '../learning/regressionSet';
import { currentGitSha, loadPolicyPackFile } from './policyPackIo';
import type { PolicyPack } from './engine';

interface CliOptions {
  imports: string[];
  setPath?: string;
  outPath?: string;
  candidatePath?: string;
  baselinePath?: string;
  reportPath?: string;
  replay: boolean;
  bootstrap: number;
  bootstrapSeed: number;
  requirePass: boolean;
}

function parseArgs(argv: string[]): CliOptions {
  const options: CliOptions = {
    imports: [],
    replay: false,
    bootstrap: 2000,
    bootstrapSeed: 1,
    requirePass: false,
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
      case 'import':
        options.imports.push(consume());
        break;
      case 'set':
        options.setPath = consume();
        break;
      case 'out':
        options.outPath = consume();
        break;
      case 'candidate':
        options.candidatePath = consume();
        break;
      case 'baseline':
        options.baselinePath = consume();
        break;
      case 'report':
        options.reportPath = consume();
        break;
      case 'replay':
        options.replay = true;
        break;
      case 'bootstrap':
        options.bootstrap = Number(consume());
        break;
      case 'bootstrap-seed':
        options.bootstrapSeed = Number(consume());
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

  if (!Number.isFinite(options.bootstrap) || options.bootstrap < 1) {
    throw new Error('--bootstrap 必须是正整数');
  }
  if (!Number.isFinite(options.bootstrapSeed)) {
    throw new Error('--bootstrap-seed 必须是数字');
  }
  if (options.imports.length === 0 && !options.setPath) {
    throw new Error('需要 --import 或 --set');
  }
  return options;
}

function printUsage(): void {
  console.log(`拱猪真实牌局回归集

  --import <file>       导入审计 JSON，可重复
  --set <file>          读取已有回归集（导入时作为合并基础）
  --out <file>          写出回归集或报告 JSON
  --candidate <file>    候选策略包 JSON
  --baseline <file>     基线策略包 JSON
  --replay              用候选策略包回放每个牌例，只检查合法性
  --bootstrap <n>       bootstrap 次数（默认 2000）
  --bootstrap-seed <n>  bootstrap 种子（默认 1）
  --require-pass        有错误、未完成或 95% CI 下界 ≤ 0 时退出码 1
  --report <file>       单独写出对比/回放报告 JSON
`);
}

function readJson(path: string): unknown {
  return JSON.parse(readFileSync(resolve(path), 'utf8')) as unknown;
}

function format(value: number, digits = 2): string {
  return Number.isFinite(value) ? value.toFixed(digits) : String(value);
}

function printGroupTable(title: string, groups: Record<string, RegressionGroupSummary>): void {
  const rows = Object.entries(groups).filter(([, group]) => group.cases > 0);
  if (rows.length === 0) return;
  console.log('');
  console.log(title);
  for (const [name, group] of rows) {
    console.log(
      `  ${name.padEnd(14)} ${String(group.cases).padStart(5)} 例  ` +
        `均差 ${format(group.meanDelta).padStart(9)}  ` +
        `95% CI [${format(group.ci95[0])}, ${format(group.ci95[1])}]`,
    );
  }
}

function importCases(options: CliOptions): RegressionCase[] {
  let existing: RegressionCase[] = [];
  if (options.setPath) {
    existing = parseRegressionSet(readJson(options.setPath)).cases;
  }
  let merged = existing;
  let added = 0;
  let duplicates = 0;
  let conflicts = 0;
  let skipped = 0;

  for (const path of options.imports) {
    const imported = importAuditExport(readJson(path));
    skipped += imported.skipped.length;
    const result = mergeRegressionCases(merged, imported.cases);
    merged = result.cases;
    added += result.added;
    duplicates += result.duplicates;
    conflicts += result.conflicts.length;
    console.log(
      `导入 ${path}：${imported.cases.length} 例` +
        (imported.skipped.length > 0 ? `，跳过 ${imported.skipped.length} 例` : '') +
        (imported.auditSeed !== undefined ? `，审计种子 #${imported.auditSeed}` : ''),
    );
    for (const item of imported.skipped.slice(0, 5)) {
      console.log(`  跳过 #${item.index}：${item.reason}`);
    }
  }

  const summary = summarizeRegressionSet(merged);
  console.log('');
  console.log(
    `回归集：${summary.cases} 例（新增 ${added}，重复 ${duplicates}，冲突 ${conflicts}，跳过 ${skipped}）`,
  );
  console.log(
    `  种子 ${summary.seeds} 个，牌堆 ${summary.decks} 副；` +
      `分数桶 ${Object.entries(summary.byBucket)
        .filter(([, count]) => count > 0)
        .map(([name, count]) => `${name}=${count}`)
        .join(' ')}`,
  );
  console.log(
    `  标签 ${Object.entries(summary.byTag)
      .filter(([, count]) => count > 0)
      .map(([name, count]) => `${name}=${count}`)
      .join(' ')}`,
  );

  if (options.outPath) {
    writeFileSync(
      resolve(options.outPath),
      `${JSON.stringify(buildRegressionSet(merged), null, 2)}\n`,
    );
    console.log(`回归集已写入 ${resolve(options.outPath)}`);
  }
  return merged;
}

function replayCases(
  cases: RegressionCase[],
  pack: PolicyPack,
): { ok: number; total: number; errors: string[] } {
  let ok = 0;
  const errors: string[] = [];
  for (const item of cases) {
    const outcome = replayRegressionCase(item, pack);
    if (outcome.ok) {
      ok += 1;
    } else {
      errors.push(`${item.id}: ${outcome.errors.join('；')}`);
    }
  }
  return { ok, total: cases.length, errors };
}

function evaluate(
  options: CliOptions,
  cases: RegressionCase[],
  outPath: string | undefined,
): void {
  const candidate = loadPolicyPackFile(options.candidatePath, 'candidate');
  const baseline = loadPolicyPackFile(options.baselinePath, 'baseline');
  const report: RegressionCorpusReport = evaluateRegressionCorpus(cases, candidate, baseline, {
    bootstrap: options.bootstrap,
    bootstrapSeed: options.bootstrapSeed,
  });
  console.log('');
  console.log(
    `真实牌局配对：${report.completed}/${report.requested} 例，` +
      `均差 ${format(report.meanDelta)}，95% CI [${format(report.ci95[0])}, ${format(
        report.ci95[1],
      )}]，σ ${format(report.stdDev)}，胜率 ${format(report.winRate * 100, 1)}%`,
  );
  if (report.errors.length > 0) {
    console.log(`  运行错误 ${report.errors.length} 条`);
    for (const error of report.errors.slice(0, 5)) console.log(`    ${error}`);
  }
  printGroupTable('按分数桶：', report.byBucket);
  printGroupTable('按标签：', report.byTag);

  const payload = {
    gitSha: currentGitSha(),
    candidate: { id: candidate.id },
    baseline: { id: baseline.id },
    report,
  };
  if (outPath) {
    writeFileSync(resolve(outPath), `${JSON.stringify(payload, null, 2)}\n`);
    console.log(`报告已写入 ${resolve(outPath)}`);
  }
  if (options.reportPath) {
    writeFileSync(
      resolve(options.reportPath),
      `${JSON.stringify(payload, null, 2)}\n`,
    );
    console.log(`报告已写入 ${resolve(options.reportPath)}`);
  }

  const passed =
    report.completed === report.requested &&
    report.errors.length === 0 &&
    report.ci95[0] > 0;
  if (options.requirePass && !passed) {
    console.error('回归集门禁未通过');
    process.exit(1);
  }
}

function main(): void {
  const options = parseArgs(process.argv.slice(2));
  if (
    options.imports.length === 0 &&
    options.setPath &&
    options.outPath &&
    resolve(options.setPath) === resolve(options.outPath)
  ) {
    throw new Error('--set 与 --out 不能是同一文件；对比报告请用 --report');
  }
  if (options.imports.length > 0) {
    importCases(options);
  }

  const setPath = options.setPath ?? (options.imports.length > 0 ? options.outPath : undefined);
  if (!setPath) return;
  const regressionSet = parseRegressionSet(readJson(setPath));
  console.log(
    `读取回归集 ${setPath}：${regressionSet.cases.length} 例（版本 ${regressionSet.version}）`,
  );

  if (options.replay) {
    const pack = loadPolicyPackFile(options.candidatePath, 'candidate');
    const result = replayCases(regressionSet.cases, pack);
    console.log(`回放：${result.ok}/${result.total} 例通过`);
    for (const error of result.errors.slice(0, 10)) console.log(`  ${error}`);
    if (options.requirePass && result.ok !== result.total) process.exit(1);
    return;
  }

  if (
    options.imports.length > 0 &&
    !options.candidatePath &&
    !options.baselinePath &&
    !options.reportPath
  ) {
    return;
  }

  evaluate(
    options,
    regressionSet.cases,
    options.imports.length > 0 ? undefined : options.outPath,
  );
}

main();
