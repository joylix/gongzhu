import { describe, expect, it } from 'vitest';
import {
  DEFAULT_ROUND_POTENTIAL_WEIGHTS,
  roundPotential,
} from '../core/roundPotential';

describe('局内势能 U_round_potential', () => {
  it('零分时为 0，且默认权重与规范一致', () => {
    expect(roundPotential({ A: 0, B: 0 }, 'A')).toBe(0);
    expect(DEFAULT_ROUND_POTENTIAL_WEIGHTS).toEqual({
      diff: 1.0,
      ownNeg: 2.0,
      oppAttack: 2.0,
      ownAttack: 1.2,
      oppNeg: 1.2,
    });
  });

  it('己方正分同时计入分差与进攻收益', () => {
    expect(roundPotential({ A: 500, B: 0 }, 'A')).toBeCloseTo(1.1, 10);
    expect(roundPotential({ A: 0, B: 500 }, 'B')).toBeCloseTo(1.1, 10);
  });

  it('己方负分同时计入分差与临界风险', () => {
    expect(roundPotential({ A: -500, B: 0 }, 'A')).toBeCloseTo(-1.5, 10);
    expect(roundPotential({ A: 0, B: -500 }, 'B')).toBeCloseTo(-1.5, 10);
  });

  it('对方正分与负分从己方视角分别计为风险与收益', () => {
    expect(roundPotential({ A: 0, B: 500 }, 'A')).toBeCloseTo(-1.5, 10);
    expect(roundPotential({ A: 0, B: -500 }, 'A')).toBeCloseTo(1.1, 10);
  });

  it('支持自定义权重，非法分数回退为 0', () => {
    expect(
      roundPotential({ A: 1000, B: -1000 }, 'A', {
        diff: 0,
        ownNeg: 0,
        oppAttack: 0,
        ownAttack: 0,
        oppNeg: 3,
      }),
    ).toBeCloseTo(3, 10);
    expect(roundPotential({ A: Number.NaN, B: 0 }, 'A')).toBe(0);
  });
});
