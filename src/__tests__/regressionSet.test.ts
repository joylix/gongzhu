import { describe, expect, it } from 'vitest';
import type { DealRecord } from '../models/game';
import { createPolicyPack, simulateDeal } from '../sim/engine';
import {
  buildRegressionSet,
  evaluateRegressionCorpus,
  importAuditExport,
  mergeRegressionCases,
  parseRegressionSet,
  replayRegressionCase,
  summarizeRegressionSet,
} from '../learning/regressionSet';

function makeRecord(
  seed: number,
  index: number,
  roundNumber: number,
): DealRecord {
  const pack = createPolicyPack({ id: 'record-fixture' });
  const result = simulateDeal({
    seed,
    dealIndex: index,
    roundNumber,
    policies: { S: pack, E: pack, N: pack, W: pack },
  });
  return {
    index,
    seed,
    roundNumber,
    leader: result.leader,
    openingDeal: result.openingDeal,
    litCards: [...result.litCards],
    litBy: { ...result.litBy },
    autoLitCards: [...result.autoLitCards],
    allKeyCardsLit: result.litCards.length === 4,
    submissions: result.submissions,
    lightRuleVersion: 'test-light',
    playPolicyVersion: 'test-play',
    originalHands: result.hands,
    tricks: result.tricks,
    collected: result.collected,
    score: result.score,
    pigCollector: result.pigCollector,
  };
}

function auditOf(deals: DealRecord[]): unknown {
  return {
    exportedAt: '2026-11-30T00:00:00.000Z',
    match: { format: 5, seed: deals[0]?.seed ?? 0, rounds: [] },
    currentAudit: { seed: deals[0]?.seed ?? 0 },
    events: [],
    deals,
  };
}

describe('真实牌局回归集', () => {
  it('从审计 JSON 还原牌例、分数桶与标签', () => {
    const normal = makeRecord(1, 1, 1);
    // 种子 531 在当前策略下已不再打出满贯；126 在旧/新策略下都能稳定复现，
    // 继续用它保证本用例确实覆盖“满贯桶/标签”这一分支。
    const slam = makeRecord(126, 2, 1);
    const imported = importAuditExport(auditOf([normal, slam]));

    expect(imported.skipped).toHaveLength(0);
    expect(imported.cases).toHaveLength(2);
    expect(imported.cases[0].deckHash).toHaveLength(8);
    expect(imported.cases[0].history.submissions).toEqual(normal.submissions);
    expect(imported.cases[1].tags).toContain('slam');
    expect(imported.cases[1].bucket).toBe('slam');
    // 第二副的起始小分等于第一副的团队分。
    expect(imported.cases[1].smallScores).toEqual(normal.score?.teamScores);
  });

  it('同一牌例重复导入会去重，内容冲突会被记录', () => {
    const record = makeRecord(1, 1, 1);
    const imported = importAuditExport(auditOf([record]));
    const first = mergeRegressionCases([], imported.cases);
    const second = mergeRegressionCases(first.cases, imported.cases);
    expect(first.added).toBe(1);
    expect(second.added).toBe(0);
    expect(second.duplicates).toBe(1);
    expect(second.conflicts).toHaveLength(0);

    const tampered = {
      ...imported.cases[0],
      history: { ...imported.cases[0].history, contentHash: 'deadbeef' },
    };
    const conflict = mergeRegressionCases(first.cases, [tampered]);
    expect(conflict.conflicts).toHaveLength(1);
  });

  it('缺少手牌或结算结果的牌例会跳过而不是中断导入', () => {
    const record = makeRecord(1, 1, 1);
    const imported = importAuditExport(
      auditOf([
        record,
        { ...record, score: null },
        { ...record, originalHands: { S: [], E: [], N: [], W: [] } },
      ]),
    );
    expect(imported.cases).toHaveLength(1);
    expect(imported.skipped).toHaveLength(2);
  });

  it('被跳过的已结算牌例仍计入后续副起始小分', () => {
    const first = makeRecord(1, 1, 1);
    const lost = makeRecord(3, 2, 1);
    const third = makeRecord(5, 3, 1);
    const imported = importAuditExport(
      auditOf([
        first,
        { ...lost, originalHands: { S: [], E: [], N: [], W: [] } },
        third,
      ]),
    );
    expect(imported.cases).toHaveLength(2);
    expect(imported.skipped).toHaveLength(1);
    expect(imported.cases[1].smallScores).toEqual({
      A: (first.score?.teamScores.A ?? 0) + (lost.score?.teamScores.A ?? 0),
      B: (first.score?.teamScores.B ?? 0) + (lost.score?.teamScores.B ?? 0),
    });
  });

  it('回放固定牌例保持合法、收完 52 张并可复现', () => {
    const imported = importAuditExport(auditOf([makeRecord(531, 1, 1)]));
    const pack = createPolicyPack({ id: 'replay' });
    const first = replayRegressionCase(imported.cases[0], pack);
    const second = replayRegressionCase(imported.cases[0], pack);
    expect(first.ok).toBe(true);
    expect(first.errors).toEqual([]);
    expect(first.collectedCount).toBe(52);
    expect(first.resultHash).toBe(second.resultHash);
    expect(first.teamScores).toEqual(second.teamScores);
  });

  it('候选与基线相同则配对差为 0', () => {
    const imported = importAuditExport(
      auditOf([makeRecord(1, 1, 1), makeRecord(126, 2, 1)]),
    );
    const pack = createPolicyPack({ id: 'same' });
    const report = evaluateRegressionCorpus(imported.cases, pack, pack, {
      bootstrap: 200,
    });
    expect(report.completed).toBe(2);
    expect(report.meanDelta).toBe(0);
    expect(report.ci95).toEqual([0, 0]);
    expect(report.errors).toEqual([]);
  });

  it('候选与基线不同会产生逐桶与逐标签汇总', () => {
    const imported = importAuditExport(
      auditOf([makeRecord(1, 1, 1), makeRecord(126, 2, 1)]),
    );
    const candidate = createPolicyPack({ id: 'candidate', playWeights: { threatValue: 1 } });
    const baseline = createPolicyPack({ id: 'baseline' });
    const report = evaluateRegressionCorpus(imported.cases, candidate, baseline, {
      bootstrap: 100,
    });
    expect(report.completed).toBe(2);
    expect(report.cases).toHaveLength(2);
    expect(Number.isFinite(report.meanDelta)).toBe(true);
    expect(report.byBucket.slam.cases).toBe(1);
    expect(report.byTag.slam.cases).toBe(1);
    expect(report.resultHash).toHaveLength(8);
  });

  it('回归集可序列化、重新解析并给出摘要', () => {
    const imported = importAuditExport(auditOf([makeRecord(1, 1, 1)]));
    const file = buildRegressionSet(imported.cases, 'unit-test');
    const parsed = parseRegressionSet(JSON.parse(JSON.stringify(file)));
    expect(parsed.version).toBe('regression-set-v1');
    expect(parsed.cases).toHaveLength(1);
    expect(parsed.summary).toEqual(summarizeRegressionSet(imported.cases));
  });
});
