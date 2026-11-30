/**
 * 局内中间态效用 `U_round_potential`（规范 8.5.2）。
 *
 * 用于 rollout 尚未结束时的平滑势能，避免只看当前本副小分。
 * 它只是中途近似：终局判断必须调用真实计分/盘终函数。
 */

import { otherTeam, type Team } from '../models/game';

export interface RoundPotentialWeights {
  /** 基础分差。 */
  diff: number;
  /** 己方负分临界风险。 */
  ownNeg: number;
  /** 对方正分进攻风险。 */
  oppAttack: number;
  /** 己方正分进攻收益。 */
  ownAttack: number;
  /** 对方负分收益。 */
  oppNeg: number;
}

export const DEFAULT_ROUND_POTENTIAL_WEIGHTS: Readonly<RoundPotentialWeights> =
  Object.freeze({
    diff: 1.0,
    ownNeg: 2.0,
    oppAttack: 2.0,
    ownAttack: 1.2,
    oppNeg: 1.2,
  });

function normalize(
  raw: Partial<RoundPotentialWeights> = {},
): RoundPotentialWeights {
  const weights = { ...DEFAULT_ROUND_POTENTIAL_WEIGHTS };
  for (const key of Object.keys(weights) as (keyof RoundPotentialWeights)[]) {
    const value = raw[key];
    if (typeof value === 'number' && Number.isFinite(value)) weights[key] = value;
  }
  return weights;
}

/**
 * 从 `team` 视角计算局内势能；分数单位为本局小分，内部除以 1000 归一。
 */
export function roundPotential(
  smallScores: Record<Team, number>,
  team: Team,
  rawWeights: Partial<RoundPotentialWeights> = {},
): number {
  const weights = normalize(rawWeights);
  const own = smallScores[team];
  const opp = smallScores[otherTeam(team)];
  if (!Number.isFinite(own) || !Number.isFinite(opp)) return 0;

  return (
    weights.diff * ((own - opp) / 1000) -
    weights.ownNeg * Math.max(0, -own / 1000) -
    weights.oppAttack * Math.max(0, opp / 1000) +
    weights.ownAttack * Math.max(0, own / 1000) +
    weights.oppNeg * Math.max(0, -opp / 1000)
  );
}
