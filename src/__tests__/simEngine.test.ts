import { describe, expect, it } from 'vitest';
import { ALL_POSITIONS, type Position } from '../models/game';
import { KEY_CARDS, PIG, getSuit } from '../models/card';
import { lightSamplingSalt } from '../core/ai';
import {
  DEFAULT_PLAY_MODE_THRESHOLDS,
  DEFAULT_PLAY_SCORE_WEIGHTS,
  normalizePlayParams,
} from '../core/playParams';
import { scoreDeal } from '../core/scoring';
import {
  CALIBRATION_BIN_COUNT,
  CALIBRATION_TARGETS,
  CALIBRATION_TRICK_BUCKETS,
  calibrationTrickBucket,
  createPolicyPack,
  emptyCalibrationStats,
  mergeCalibrationStats,
  simulateDeal,
  simulateRound,
  summarizeCalibration,
  summarizeCalibrationDetail,
  type PolicyPack,
} from '../sim/engine';
import { policyPackHash, runArena, runSelfPlayArena } from '../sim/arena';

function seatPolicies(pack: PolicyPack = createPolicyPack({ id: 'test' })): Record<Position, PolicyPack> {
  return { S: pack, E: pack, N: pack, W: pack };
}

describe('无头对局引擎', () => {
  it('同一输入得到同一结果指纹与同一副牌', () => {
    const policies = seatPolicies(createPolicyPack({ id: 'deterministic' }));
    const first = simulateDeal({ seed: 12345, policies });
    const second = simulateDeal({ seed: 12345, policies });

    expect(second.resultHash).toBe(first.resultHash);
    expect(second.litCards).toEqual(first.litCards);
    expect(second.tricks.map((trick) => trick.plays.map((play) => play.card))).toEqual(
      first.tricks.map((trick) => trick.plays.map((play) => play.card)),
    );
  });

  it('13 墩打完 52 张牌，四家手牌全部清空', () => {
    const result = simulateDeal({ seed: 777, policies: seatPolicies() });

    expect(result.tricks).toHaveLength(13);
    expect(result.decisionCount).toBe(4 + 52);
    expect(result.decisionLatenciesMs).toHaveLength(56);
    for (const pos of ALL_POSITIONS) {
      expect(result.hands[pos]).toHaveLength(13);
    }

    const collected = ALL_POSITIONS.flatMap((pos) => result.collected[pos]);
    expect(collected).toHaveLength(52);
    expect(new Set(collected).size).toBe(52);
    expect(result.pigCollector).not.toBeNull();
    expect(ALL_POSITIONS.some((pos) => result.collected[pos].includes(PIG))).toBe(true);
  });

  it('亮牌只来自自己的手牌，自动亮只补最后一张', () => {
    for (const seed of [1, 2, 3, 11, 42, 999]) {
      const result = simulateDeal({ seed, policies: seatPolicies() });

      for (const pos of ALL_POSITIONS) {
        for (const card of result.submissions[pos]) {
          expect(KEY_CARDS).toContain(card);
          expect(result.hands[pos]).toContain(card);
          expect(result.litBy[card]).toBe(pos);
        }
      }

      expect(result.litCards.length).toBeLessThanOrEqual(4);
      expect(result.autoLitCards.length).toBeLessThanOrEqual(1);
      if (result.autoLitCards.length === 1) {
        expect(result.litCards).toHaveLength(4);
      }
    }
  });

  it('收集概率校准时样本数正确，且不改变对局结果', () => {
    const policies = seatPolicies(createPolicyPack({ id: 'calibration' }));
    const plain = simulateDeal({ seed: 31415, policies });
    const traced = simulateDeal({ seed: 31415, policies, collectCalibration: true });

    expect(traced.resultHash).toBe(plain.resultHash);
    expect(traced.calibration).toBeDefined();
    expect(traced.calibrationDetail).toBeDefined();
    const report = summarizeCalibration(traced.calibration!);
    const detail = summarizeCalibrationDetail(traced.calibrationDetail!);
    for (const target of CALIBRATION_TARGETS) {
      // 52 次出牌决策 × 4 家。
      expect(report[target].count).toBe(52 * 4);
      expect(report[target].brier).toBeGreaterThanOrEqual(0);
      expect(report[target].brier).toBeLessThanOrEqual(1);
      expect(Number.isFinite(report[target].logLoss)).toBe(true);
      expect(report[target].logLoss).toBeGreaterThanOrEqual(0);

      // 1–3 / 4–7 / 8–13 墩：3/4/6 墩 × 4 次出牌 × 4 家。
      expect(detail.byTrickBucket.early[target].count).toBe(3 * 4 * 4);
      expect(detail.byTrickBucket.middle[target].count).toBe(4 * 4 * 4);
      expect(detail.byTrickBucket.late[target].count).toBe(6 * 4 * 4);

      // 可靠性分箱必须覆盖全部样本，且每箱数值在合法范围。
      expect(detail.reliability[target]).toHaveLength(CALIBRATION_BIN_COUNT);
      const binCount = detail.reliability[target].reduce(
        (sum, bin) => sum + bin.count,
        0,
      );
      expect(binCount).toBe(report[target].count);
      for (const bin of detail.reliability[target]) {
        if (bin.count === 0) continue;
        expect(bin.meanPrediction).toBeGreaterThanOrEqual(0);
        expect(bin.meanPrediction).toBeLessThanOrEqual(1);
        expect(bin.observedRate).toBeGreaterThanOrEqual(0);
        expect(bin.observedRate).toBeLessThanOrEqual(1);
      }
    }
    expect(plain.calibration).toBeUndefined();
    expect(plain.calibrationDetail).toBeUndefined();
  });

  it('log loss 按概率裁剪后累加，合并统计不丢项', () => {
    const first = emptyCalibrationStats();
    const second = emptyCalibrationStats();
    const add = (
      stats: typeof first,
      probability: number,
      label: number,
    ): void => {
      const stat = stats.pig;
      stat.count += 1;
      stat.sumP += probability;
      stat.sumP2 += probability * probability;
      stat.sumY += label;
      stat.sumPY += probability * label;
      const p = Math.min(1 - 1e-15, Math.max(1e-15, probability));
      stat.sumLogLikelihood += label === 1 ? Math.log(p) : Math.log(1 - p);
    };

    add(first, 0.8, 1);
    add(first, 0.3, 0);
    const firstReport = summarizeCalibration(first);
    expect(firstReport.pig.logLoss).toBeCloseTo(
      -(Math.log(0.8) + Math.log(0.7)) / 2,
      12,
    );

    add(second, 0.6, 1);
    mergeCalibrationStats(first, second);
    const merged = summarizeCalibration(first);
    expect(merged.pig.count).toBe(3);
    expect(merged.pig.logLoss).toBeCloseTo(
      -(Math.log(0.8) + Math.log(0.7) + Math.log(0.6)) / 3,
      12,
    );

    // 样本为 0 的目标返回 0，避免空副产生 NaN。
    expect(merged.sheep.count).toBe(0);
    expect(merged.sheep.logLoss).toBe(0);
  });

  it('墩序分层边界为 1–3 / 4–7 / 8–13', () => {
    expect(calibrationTrickBucket(1)).toBe('early');
    expect(calibrationTrickBucket(3)).toBe('early');
    expect(calibrationTrickBucket(4)).toBe('middle');
    expect(calibrationTrickBucket(7)).toBe('middle');
    expect(calibrationTrickBucket(8)).toBe('late');
    expect(calibrationTrickBucket(13)).toBe('late');
    expect(CALIBRATION_TRICK_BUCKETS).toEqual(['early', 'middle', 'late']);
  });

  it('计分结果与 scoreDeal 重算一致', () => {
    const result = simulateDeal({ seed: 2026, policies: seatPolicies() });
    const pigLighter = result.litBy[PIG];
    const recomputed = scoreDeal({
      collected: result.collected,
      litCards: result.litCards,
      litBy: result.litBy,
      autoLitCards: result.autoLitCards,
      pigLighterSpadeCount: pigLighter
        ? result.hands[pigLighter].filter((card) => getSuit(card) === 3).length
        : undefined,
    });

    expect(recomputed.teamScores).toEqual(result.score.teamScores);
    expect(recomputed.slam).toEqual(result.score.slam);
  });

  it('整局模拟以画头、满贯或副数上限结束，且小分与逐副累加一致', () => {
    const round = simulateRound({
      roundSeed: 1,
      policies: seatPolicies(),
      maxDeals: 20,
    });

    expect(round.deals.length).toBeGreaterThan(0);
    expect(['PIG_HEAD', 'SLAM', 'DEAL_LIMIT']).toContain(round.endReason);
    expect(round.newPigHeads.A + round.newPigHeads.B).toBeGreaterThan(0);
    expect(round.smallScores.A).toBe(
      round.deals.reduce((sum, deal) => sum + deal.score.teamScores.A, 0),
    );
    expect(round.smallScores.B).toBe(
      round.deals.reduce((sum, deal) => sum + deal.score.teamScores.B, 0),
    );
  });
});

describe('亮牌采样盐', () => {
  it('不等于原始发牌种子，且按座位/副序分离', () => {
    const seed = 123456;
    const salt = lightSamplingSalt(seed, 'S', 1);
    expect(salt).not.toBe(seed);
    expect(lightSamplingSalt(seed, 'E', 1)).not.toBe(salt);
    expect(lightSamplingSalt(seed, 'S', 2)).not.toBe(salt);
  });
});

describe('出牌参数外置', () => {
  it('默认参数与历史硬编码一致', () => {
    expect(DEFAULT_PLAY_SCORE_WEIGHTS.threatValue).toBe(1.35);
    expect(DEFAULT_PLAY_MODE_THRESHOLDS.slamProbability).toBe(0.25);
    expect(DEFAULT_PLAY_MODE_THRESHOLDS.allRedProbability).toBe(0.4);
  });

  it('normalizePlayParams 合并默认值并忽略未知字段', () => {
    const params = normalizePlayParams({
      weights: { threatValue: 2, unknown: 9 } as never,
      mode: { finishProbability: 0.9, unknown: 1 } as never,
    });

    expect(params.weights.threatValue).toBe(2);
    expect(params.weights.trickValue).toBe(1);
    expect(params.mode.finishProbability).toBe(0.9);
    expect(params.mode.slamProbability).toBe(0.25);
  });

  it('显式传入默认参数与不传参数得到同一副牌', () => {
    const implicit = createPolicyPack({ id: 'implicit' });
    const explicit = createPolicyPack({
      id: 'explicit',
      playWeights: { ...DEFAULT_PLAY_SCORE_WEIGHTS },
      playMode: { ...DEFAULT_PLAY_MODE_THRESHOLDS },
    });

    const first = simulateDeal({ seed: 123, policies: seatPolicies(implicit) });
    const second = simulateDeal({ seed: 123, policies: seatPolicies(explicit) });

    expect(second.resultHash).toBe(first.resultHash);
  });
});

describe('配对 Arena', () => {
  it('开启校准时按副累计四方预测样本', () => {
    const pack = createPolicyPack({ id: 'calibrated' });
    const report = runArena({
      seedBase: 1,
      pairs: 1,
      candidate: pack,
      baseline: pack,
      bootstrap: 50,
      collectCalibration: true,
    });

    expect(report.manifest.collectCalibration).toBe(true);
    expect(report.metrics.calibration).toBeDefined();
    expect(report.metrics.calibrationDetail).toBeDefined();
    for (const target of CALIBRATION_TARGETS) {
      // 1 对 = 2 副；每副 52 次出牌 × 4 家。
      expect(report.metrics.calibration![target].count).toBe(2 * 52 * 4);
      expect(report.metrics.calibration![target].brier).toBeGreaterThanOrEqual(0);

      const bucketTotal = CALIBRATION_TRICK_BUCKETS.reduce(
        (sum, bucket) =>
          sum + report.metrics.calibrationDetail!.byTrickBucket[bucket][target].count,
        0,
      );
      expect(bucketTotal).toBe(2 * 52 * 4);
      const binTotal = report.metrics.calibrationDetail!.reliability[target].reduce(
        (sum, bin) => sum + bin.count,
        0,
      );
      expect(binTotal).toBe(2 * 52 * 4);
    }
  });

  it('自对弈配对差恒为 0', () => {
    const report = runSelfPlayArena(3, 1);

    expect(report.metrics.completedPairs).toBe(3);
    expect(report.metrics.meanDelta).toBe(0);
    expect(report.metrics.ci95).toEqual([0, 0]);
    expect(report.metrics.errors).toEqual([]);
  });

  it('同参数重跑得到同一结果指纹与同一配对明细', () => {
    const pack = createPolicyPack({ id: 'stable' });
    const options = {
      seedBase: 5,
      pairs: 2,
      candidate: pack,
      baseline: pack,
      bootstrap: 100,
    };
    const first = runArena(options);
    const second = runArena(options);

    expect(second.metrics.resultHash).toBe(first.metrics.resultHash);
    expect(second.paired.map(({ elapsedMs: _elapsed, ...rest }) => rest)).toEqual(
      first.paired.map(({ elapsedMs: _elapsed, ...rest }) => rest),
    );
  });

  it('不同权重产生不同策略哈希，且每对都能完成', () => {
    const baseline = createPolicyPack({ id: 'baseline' });
    const candidate = createPolicyPack({
      id: 'candidate',
      playWeights: { threatValue: 0.5 },
    });

    expect(policyPackHash(candidate)).not.toBe(policyPackHash(baseline));

    const report = runArena({
      seedBase: 1,
      pairs: 2,
      candidate,
      baseline,
      bootstrap: 100,
    });

    expect(report.metrics.requestedPairs).toBe(2);
    expect(report.metrics.completedPairs).toBe(2);
    expect(report.metrics.errors).toEqual([]);
    expect(Number.isFinite(report.metrics.meanDelta)).toBe(true);
    expect(report.metrics.ci95[0]).toBeLessThanOrEqual(report.metrics.ci95[1]);
  });
});
