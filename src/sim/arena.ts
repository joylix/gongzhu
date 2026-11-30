/**
 * 配对 Arena。
 *
 * 同一个种子打两遍：候选方先坐南北、基线坐东西，再交换。
 * 每对取候选方两次团队效用的平均与基线方平均之差，抵消发牌运气。
 */

import {
  ALL_POSITIONS,
  teamOf,
  type MatchFormat,
  type Position,
  type Team,
} from '../models/game';
import { makeRng } from '../core/rng';
import { roundPotential } from '../core/roundPotential';
import {
  SIM_ENGINE_VERSION,
  createPolicyPack,
  emptyCalibrationDetail,
  emptyCalibrationStats,
  mergeCalibrationDetail,
  mergeCalibrationStats,
  simulateDeal,
  simulateRound,
  stableHash,
  summarizeCalibration,
  summarizeCalibrationDetail,
  type CalibrationDetail,
  type CalibrationDetailReport,
  type CalibrationReport,
  type CalibrationStats,
  type DealSimulationResult,
  type PolicyPack,
  type SimulatedRound,
} from './engine';

export type ArenaMode = 'deal' | 'round';

export interface ArenaOptions {
  seedBase: number;
  /** 配对数（每对使用一个种子，打两遍）。 */
  pairs: number;
  candidate: PolicyPack;
  baseline: PolicyPack;
  mode?: ArenaMode;
  dealIndex?: number;
  matchFormat?: MatchFormat;
  dealLimit?: number;
  autoLightLastOne?: boolean;
  /** 本副/本局的起始小分；缺省 0:0。用于覆盖 normal / gamble / desperate / rush。 */
  smallScores?: Record<Team, number>;
  /**
   * 把 `smallScores` 解释为候选方视角（A=候选方，B=对手）。
   * 为 true 时，候选坐 B 的半场会自动交换双方分数，保证两次配对都处在同一分数情境。
   */
  candidateRelativeSmallScores?: boolean;
  /** 收集四方概率预测并输出 Brier / log loss 校准报告。 */
  collectCalibration?: boolean;
  /** round 模式中每画 1 头的效用权重，默认 200。 */
  pigHeadWeight?: number;
  bootstrap?: number;
  bootstrapSeed?: number;
  gitSha?: string;
}

export interface PairedSeedResult {
  seed: number;
  candidateAsA: number;
  candidateAsB: number;
  baselineAsA: number;
  baselineAsB: number;
  /** 候选方相对基线的平均团队效用差。 */
  delta: number;
  candidateAHash: string;
  candidateBHash: string;
  elapsedMs: number;
}

export interface ArenaMetrics {
  requestedPairs: number;
  completedPairs: number;
  meanDelta: number;
  stdDev: number;
  ci95: [number, number];
  /** delta > 0 的配对占比。 */
  winRate: number;
  candidateAsA: number;
  candidateAsB: number;
  baselineAsA: number;
  baselineAsB: number;
  /** round 模式：候选方终局局内势能均值；deal 模式为 0。 */
  candidateRoundPotential: number;
  baselineRoundPotential: number;
  /** 候选方与基线方的局内势能差均值。 */
  roundPotentialDelta: number;
  latencyP50: number;
  latencyP95: number;
  dealLatencyP50: number;
  dealLatencyP95: number;
  slamRate: number;
  allRedRate: number;
  /** 仅 collectCalibration 时存在。 */
  calibration?: CalibrationReport;
  /** 仅 collectCalibration 时存在：按墩序分层与可靠性分箱。 */
  calibrationDetail?: CalibrationDetailReport;
  errors: string[];
  resultHash: string;
}

export interface ArenaManifest {
  engineVersion: string;
  mode: ArenaMode;
  seedBase: number;
  pairs: number;
  dealIndex: number;
  matchFormat: MatchFormat;
  dealLimit: number;
  collectCalibration: boolean;
  bootstrap: number;
  bootstrapSeed: number;
  smallScores: Record<Team, number>;
  candidateRelativeSmallScores: boolean;
  candidate: { id: string; hash: string };
  baseline: { id: string; hash: string };
  gitSha: string;
  createdAt: string;
}

export interface ArenaReport {
  manifest: ArenaManifest;
  metrics: ArenaMetrics;
  paired: PairedSeedResult[];
}

export function policyPackHash(pack: PolicyPack): string {
  return stableHash(
    JSON.stringify({
      id: pack.id,
      lightRule: pack.lightRule,
      playParams: pack.playParams,
      calibrators: pack.calibrators,
    }),
  );
}

function policiesFor(
  candidate: PolicyPack,
  baseline: PolicyPack,
  candidateTeam: Team,
): Record<Position, PolicyPack> {
  const policies = {} as Record<Position, PolicyPack>;
  for (const pos of ALL_POSITIONS) {
    policies[pos] = teamOf(pos) === candidateTeam ? candidate : baseline;
  }
  return policies;
}

/** 把候选方视角的起始小分旋转到实际 A/B 队伍。 */
export function orientSmallScores(
  scores: Record<Team, number>,
  candidateTeam: Team,
  candidateRelative: boolean,
): Record<Team, number> {
  if (!candidateRelative || candidateTeam === 'A') return scores;
  return { A: scores.B, B: scores.A };
}

function dealUtility(deal: DealSimulationResult, team: Team): number {
  return deal.score.teamScores[team];
}

function roundUtility(round: SimulatedRound, team: Team, pigHeadWeight: number): number {
  const smallDiff = round.smallScores.A - round.smallScores.B;
  // newPigHeads 是“被画头”的数量：对方被画得越多，本队效用越高。
  const pigDiff = round.newPigHeads.B - round.newPigHeads.A;
  const value = smallDiff + pigHeadWeight * pigDiff;
  return team === 'A' ? value : -value;
}

function percentile(sorted: number[], p: number): number {
  if (sorted.length === 0) return 0;
  const index = Math.min(
    sorted.length - 1,
    Math.max(0, Math.ceil((p / 100) * sorted.length) - 1),
  );
  return sorted[index];
}

export function bootstrapCi(
  values: number[],
  iterations: number,
  seed: number,
): [number, number] {
  if (values.length === 0) return [0, 0];
  if (values.length === 1) return [values[0], values[0]];
  const rng = makeRng(seed);
  const means: number[] = new Array(iterations);
  for (let i = 0; i < iterations; i++) {
    let sum = 0;
    for (let j = 0; j < values.length; j++) {
      sum += values[Math.floor(rng() * values.length)];
    }
    means[i] = sum / values.length;
  }
  means.sort((a, b) => a - b);
  const low = means[Math.floor(0.025 * iterations)] ?? means[0];
  const high = means[Math.max(0, Math.ceil(0.975 * iterations) - 1)] ?? means[means.length - 1];
  return [low, high];
}

function mean(values: number[]): number {
  if (values.length === 0) return 0;
  return values.reduce((sum, value) => sum + value, 0) / values.length;
}

function stdDev(values: number[]): number {
  if (values.length < 2) return 0;
  const average = mean(values);
  const variance =
    values.reduce((sum, value) => sum + (value - average) ** 2, 0) / values.length;
  return Math.sqrt(variance);
}

function countAllRed(deal: DealSimulationResult): number {
  return ALL_POSITIONS.filter((pos) => deal.score.breakdowns[pos].allRed).length;
}

/** 运行配对 Arena。 */
export function runArena(options: ArenaOptions): ArenaReport {
  const mode = options.mode ?? 'deal';
  const dealIndex = options.dealIndex ?? 1;
  const matchFormat = options.matchFormat ?? 5;
  const dealLimit = options.dealLimit ?? 20;
  const pigHeadWeight = options.pigHeadWeight ?? 200;
  const bootstrap = options.bootstrap ?? 2000;
  const bootstrapSeed = options.bootstrapSeed ?? 1;
  const pairs = Math.max(0, Math.floor(options.pairs));
  const collectCalibration = options.collectCalibration ?? false;
  const calibrationStats: CalibrationStats = emptyCalibrationStats();
  const calibrationDetail: CalibrationDetail = emptyCalibrationDetail();

  const paired: PairedSeedResult[] = [];
  const errors: string[] = [];
  const decisionLatencies: number[] = [];
  const dealLatencies: number[] = [];
  let slamCount = 0;
  let allRedCount = 0;
  let runCount = 0;
  const candidatePotentials: number[] = [];
  const baselinePotentials: number[] = [];

  const runOne = (
    seed: number,
    candidateTeam: Team,
  ): DealSimulationResult | SimulatedRound => {
    const policies = policiesFor(options.candidate, options.baseline, candidateTeam);
    const smallScores = options.smallScores
      ? orientSmallScores(
          options.smallScores,
          candidateTeam,
          options.candidateRelativeSmallScores ?? false,
        )
      : undefined;
    if (mode === 'deal') {
      return simulateDeal({
        seed,
        dealIndex,
        matchFormat,
        dealLimit,
        autoLightLastOne: options.autoLightLastOne,
        smallScores,
        collectCalibration,
        policies,
      });
    }
    return simulateRound({
      roundSeed: seed,
      roundNumber: 1,
      maxDeals: dealLimit,
      matchFormat,
      dealLimit,
      autoLightLastOne: options.autoLightLastOne,
      startSmallScores: smallScores,
      collectCalibration,
      policies,
    });
  };

  const utility = (result: DealSimulationResult | SimulatedRound, team: Team): number =>
    mode === 'deal'
      ? dealUtility(result as DealSimulationResult, team)
      : roundUtility(result as SimulatedRound, team, pigHeadWeight);

  const elapsedOf = (result: DealSimulationResult | SimulatedRound): number =>
    mode === 'deal'
      ? (result as DealSimulationResult).elapsedMs
      : (result as SimulatedRound).deals.reduce((sum, deal) => sum + deal.elapsedMs, 0);

  const recordRuns = (result: DealSimulationResult | SimulatedRound): void => {
    runCount += 1;
    if (mode === 'deal') {
      const deal = result as DealSimulationResult;
      if (deal.score.slam.triggered) slamCount += 1;
      if (countAllRed(deal) > 0) allRedCount += 1;
      decisionLatencies.push(...deal.decisionLatenciesMs);
      dealLatencies.push(deal.elapsedMs);
      if (deal.calibration) mergeCalibrationStats(calibrationStats, deal.calibration);
      if (deal.calibrationDetail) {
        mergeCalibrationDetail(calibrationDetail, deal.calibrationDetail);
      }
    } else {
      const round = result as SimulatedRound;
      for (const deal of round.deals) {
        if (deal.score.slam.triggered) slamCount += 1;
        if (countAllRed(deal) > 0) allRedCount += 1;
        decisionLatencies.push(...deal.decisionLatenciesMs);
        dealLatencies.push(deal.elapsedMs);
        if (deal.calibration) mergeCalibrationStats(calibrationStats, deal.calibration);
        if (deal.calibrationDetail) {
          mergeCalibrationDetail(calibrationDetail, deal.calibrationDetail);
        }
      }
    }
  };

  for (let index = 0; index < pairs; index++) {
    const seed = (options.seedBase + index) >>> 0;
    try {
      const candidateRunA = runOne(seed, 'A');
      const candidateRunB = runOne(seed, 'B');
      recordRuns(candidateRunA);
      recordRuns(candidateRunB);

      const candidateAsA = utility(candidateRunA, 'A');
      const candidateAsB = utility(candidateRunB, 'B');
      const baselineAsA = utility(candidateRunB, 'A');
      const baselineAsB = utility(candidateRunA, 'B');
      const delta =
        (candidateAsA - baselineAsB + candidateAsB - baselineAsA) / 2;

      if (mode === 'round') {
        const roundA = candidateRunA as SimulatedRound;
        const roundB = candidateRunB as SimulatedRound;
        candidatePotentials.push(
          roundPotential(roundA.smallScores, 'A'),
          roundPotential(roundB.smallScores, 'B'),
        );
        baselinePotentials.push(
          roundPotential(roundB.smallScores, 'A'),
          roundPotential(roundA.smallScores, 'B'),
        );
      }

      paired.push({
        seed,
        candidateAsA,
        candidateAsB,
        baselineAsA,
        baselineAsB,
        delta,
        candidateAHash: candidateRunA.resultHash,
        candidateBHash: candidateRunB.resultHash,
        elapsedMs: elapsedOf(candidateRunA) + elapsedOf(candidateRunB),
      });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      errors.push(`seed=${seed}: ${message}`);
    }
  }

  const deltas = paired.map((item) => item.delta);
  const sortedDecisionLatencies = [...decisionLatencies].sort((a, b) => a - b);
  const sortedDealLatencies = [...dealLatencies].sort((a, b) => a - b);
  const meanDelta = mean(deltas);
  const metrics: ArenaMetrics = {
    requestedPairs: pairs,
    completedPairs: paired.length,
    meanDelta,
    stdDev: stdDev(deltas),
    ci95: bootstrapCi(deltas, bootstrap, bootstrapSeed),
    winRate:
      deltas.length === 0
        ? 0
        : deltas.filter((delta) => delta > 0).length / deltas.length,
    candidateAsA: mean(paired.map((item) => item.candidateAsA)),
    candidateAsB: mean(paired.map((item) => item.candidateAsB)),
    baselineAsA: mean(paired.map((item) => item.baselineAsA)),
    baselineAsB: mean(paired.map((item) => item.baselineAsB)),
    candidateRoundPotential: mean(candidatePotentials),
    baselineRoundPotential: mean(baselinePotentials),
    roundPotentialDelta:
      mean(candidatePotentials) - mean(baselinePotentials),
    latencyP50: percentile(sortedDecisionLatencies, 50),
    latencyP95: percentile(sortedDecisionLatencies, 95),
    dealLatencyP50: percentile(sortedDealLatencies, 50),
    dealLatencyP95: percentile(sortedDealLatencies, 95),
    slamRate: runCount === 0 ? 0 : slamCount / runCount,
    allRedRate: runCount === 0 ? 0 : allRedCount / runCount,
    ...(collectCalibration ? { calibration: summarizeCalibration(calibrationStats) } : {}),
    ...(collectCalibration
      ? { calibrationDetail: summarizeCalibrationDetail(calibrationDetail) }
      : {}),
    errors,
    resultHash: '',
  };

  metrics.resultHash = stableHash(
    JSON.stringify({
      engineVersion: SIM_ENGINE_VERSION,
      mode,
      seedBase: options.seedBase,
      dealIndex,
      candidate: policyPackHash(options.candidate),
      baseline: policyPackHash(options.baseline),
      pairs: paired.map((item) => [
        item.seed,
        item.delta,
        item.candidateAHash,
        item.candidateBHash,
      ]),
    }),
  );

  const manifest: ArenaManifest = {
    engineVersion: SIM_ENGINE_VERSION,
    mode,
    seedBase: options.seedBase,
    pairs,
    dealIndex,
    matchFormat,
    dealLimit,
    collectCalibration,
    bootstrap,
    bootstrapSeed,
    smallScores: options.smallScores ?? { A: 0, B: 0 },
    candidateRelativeSmallScores: options.candidateRelativeSmallScores ?? false,
    candidate: {
      id: options.candidate.id,
      hash: policyPackHash(options.candidate),
    },
    baseline: {
      id: options.baseline.id,
      hash: policyPackHash(options.baseline),
    },
    gitSha: options.gitSha ?? 'unknown',
    createdAt: new Date().toISOString(),
  };

  return { manifest, metrics, paired };
}

/** 自对弈基线：同一策略包，配对差值必须恒为 0。 */
export function runSelfPlayArena(
  pairs: number,
  seedBase = 1,
  mode: ArenaMode = 'deal',
): ArenaReport {
  const pack = createPolicyPack({ id: 'self-play' });
  return runArena({
    seedBase,
    pairs,
    candidate: pack,
    baseline: pack,
    mode,
    bootstrap: 200,
  });
}
