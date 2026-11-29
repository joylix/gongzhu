import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  HEART_A,
  PIG,
  SHEEP,
  TRANSFORMER,
  getCard,
  getSuit,
} from '../models/card';
import {
  DEFAULT_LIGHT_RULE,
  cloneDefaultLightRule,
  normalizeLightRule,
  parseLightRuleJson,
  type LightRuleConfig,
} from '../rules/lightRuleConfig';
import { decideLights } from '../rules/lightRuleEngine';
import {
  activateLightRule,
  getActiveLightRule,
  resetLightRuleRegistry,
} from '../rules/lightRuleRegistry';

function thresholdRule(mutator?: (rule: LightRuleConfig) => void): LightRuleConfig {
  const rule = cloneDefaultLightRule();
  rule.sampling.mode = 'threshold';
  // V1.0 兼容测试显式关闭模块 E，确保原有 A→D 行为可单独回归。
  rule.module_e.enabled = false;
  mutator?.(rule);
  return rule;
}

function v2Rule(mutator?: (rule: LightRuleConfig) => void): LightRuleConfig {
  const rule = cloneDefaultLightRule();
  rule.sampling.mode = 'threshold';
  rule.module_e.enabled = true;
  mutator?.(rule);
  return rule;
}

function decide(hand: number[], options: {
  team?: number;
  opponent?: number;
  rule?: LightRuleConfig;
  seed?: number;
  litCards?: number[];
  position?: 'S' | 'E' | 'N' | 'W';
} = {}) {
  return decideLights({
    hand,
    position: options.position ?? 'S',
    teamSmallScore: options.team ?? 0,
    opponentSmallScore: options.opponent ?? 0,
    dealIndex: 1,
    dealSeed: options.seed ?? 123,
    litCards: options.litCards ?? [],
    rule: options.rule ?? thresholdRule(),
  });
}

describe('亮牌规则 V1.0：模块 A 分支与硬否决', () => {
  it('按相对分差分类，阈值处连续', () => {
    expect(decide([], { team: -600, opponent: 0 }).debug.flag).toBe('desperate');
    expect(decide([], { team: -599, opponent: 0 }).debug.flag).toBe('gamble');
    expect(decide([], { team: -300, opponent: 0 }).debug.flag).toBe('gamble');
    expect(decide([], { team: 0, opponent: 0 }).debug.flag).toBe('normal');
    expect(decide([], { team: 600, opponent: 0 }).debug.flag).toBe('rush');
    expect(decide([], { team: 1000, opponent: 0 }).debug.flag).toBe('rush');
  });

  it('双方同分时相对分差为 0，不触发冲锋或殉爆', () => {
    const result = decide([], { team: 900, opponent: 900 });
    expect(result.debug.x).toBe(0);
    expect(result.debug.flag).toBe('normal');
  });

  it('落后 800 分以上时羊概率归零，任何因子都不能复活', () => {
    const result = decide([SHEEP], { team: -800, opponent: 0 });
    expect(result.debug.flag).toBe('desperate');
    expect(result.debug.P_base.sheep).toBe(0);
    expect(result.debug.candidates).not.toContain('sheep');
  });

  it('冲锋到顶时猪与红桃 A 概率只减不增', () => {
    const result = decide([], { team: 1000, opponent: 0 });
    expect(result.debug.P_base.pig ?? 1).toBeLessThan(0.001);
    expect(result.debug.P_base.hA ?? 1).toBeLessThan(0.001);
  });

  it('绝境分支向目标概率插值', () => {
    const result = decide([], { team: -599, opponent: 0 });
    expect(result.debug.flag).toBe('gamble');
    expect(result.debug.P_base.pig ?? 0).toBeGreaterThan(0.6);
    expect(result.debug.P_base.hA ?? 0).toBeGreaterThan(0.55);
  });
});

describe('亮牌规则 V1.0：模块 B 牌型修正', () => {
  it('单张黑桃亮猪不再被结构性禁亮', () => {
    const result = decide([PIG], { rule: thresholdRule((rule) => {
      rule.module_d.threshold.normal.pig = 0;
      rule.module_d.n_max.normal = 2;
    }) });
    expect(result.debug.candidates).toContain('pig');
    expect(result.debug.P_raw.pig ?? 0).toBeGreaterThan(0);
  });

  it('猪门恰好 3 张时常规分支硬性不推荐亮猪，绝境分支仍可赌博性亮猪', () => {
    const hand = [PIG, getCard(3, 0), getCard(3, 1)];
    const normal = decide(hand, { rule: thresholdRule((rule) => {
      rule.module_d.threshold.normal.pig = 0;
      rule.module_d.n_max.normal = 2;
    }) });
    expect(normal.debug.candidates).not.toContain('pig');
    expect(normal.keys).not.toContain('pig');

    const desperate = decide(hand, { team: -700, opponent: 0 });
    expect(desperate.debug.flag).toBe('desperate');
    expect(desperate.debug.candidates).toContain('pig');
  });

  it('红桃仅 A（或 A+≤2 小牌）时常规分支禁亮红桃 A', () => {
    const hand = [HEART_A, getCard(2, 0), getCard(2, 1)];
    const normal = decide(hand, { rule: thresholdRule((rule) => {
      rule.module_d.threshold.normal.hA = 0;
      rule.module_d.n_max.normal = 2;
    }) });
    expect(normal.debug.candidates).not.toContain('hA');

    const desperate = decide(hand, { team: -700, opponent: 0 });
    expect(desperate.debug.flag).toBe('desperate');
    expect(desperate.debug.candidates).toContain('hA');
  });

  it('零风险变压器获得 1.30 的牌型因子下限', () => {
    const zeroRisk = [TRANSFORMER, getCard(0, 1), getCard(0, 2)];
    const risky = [...zeroRisk, HEART_A];

    const zero = decide(zeroRisk, { rule: thresholdRule((rule) => {
      rule.module_d.threshold.normal.trans = 0;
    }) });
    const risk = decide(risky, { rule: thresholdRule((rule) => {
      rule.module_d.threshold.normal.trans = 0;
    }) });

    expect(zero.debug.F_card.trans ?? 0).toBeGreaterThanOrEqual(1.3);
    expect(risk.debug.F_card.trans ?? 0).toBeLessThan(1.3);
  });
});

describe('亮牌规则 V1.0：短套结构奖励（低负分风险搏杀）', () => {
  // 以下牌型都满足“无大红桃（J 及以上）、无猪圈（♠A/K）”，并留出单缺花色。
  const lowHearts = [getCard(2, 0), getCard(2, 1), getCard(2, 2), getCard(2, 3)];
  const lowSpades = [getCard(3, 0), getCard(3, 1), getCard(3, 2), getCard(3, 3)];
  const lowDiamonds = [getCard(1, 0), getCard(1, 1), getCard(1, 2), getCard(1, 3)];
  const lowClubs = [getCard(0, 0), getCard(0, 1), getCard(0, 2), getCard(0, 3)];

  const trans2 = [TRANSFORMER, getCard(0, 0), ...lowSpades, ...lowDiamonds, ...lowHearts.slice(0, 3)];
  const trans3 = [TRANSFORMER, getCard(0, 0), getCard(0, 1), ...lowSpades, ...lowDiamonds, ...lowHearts.slice(0, 2)];
  const sheep3 = [SHEEP, getCard(1, 0), getCard(1, 1), ...lowSpades, ...lowClubs.slice(0, 3), ...lowHearts.slice(0, 3)];
  const pig4 = [PIG, getCard(3, 0), getCard(3, 1), getCard(3, 2), ...lowDiamonds, ...lowHearts, getCard(0, 0)];
  const hA4 = [HEART_A, getCard(2, 0), getCard(2, 1), getCard(2, 2), ...lowDiamonds, ...lowSpades, getCard(0, 0)];

  it('2 张草花含 ♣10 时给出 1.80 下限并在常规分支推荐亮变压器', () => {
    const result = decide(trans2);
    expect(result.debug.flag).toBe('normal');
    expect(result.debug.F_card.trans ?? 0).toBeGreaterThanOrEqual(1.8);
    expect(result.keys).toContain('trans');
  });

  it('3 张草花含 ♣10 + ♣2/♣3 时给出 1.80 下限并推荐亮变压器', () => {
    const result = decide(trans3);
    expect(result.debug.F_card.trans ?? 0).toBeGreaterThanOrEqual(1.8);
    expect(result.keys).toContain('trans');
  });

  it('恰好 3 张方片含 ♦J 时给出 1.00 下限并推荐亮羊', () => {
    const result = decide(sheep3);
    expect(result.debug.F_card.sheep ?? 0).toBeGreaterThanOrEqual(1.0);
    expect(result.keys).toContain('sheep');
  });

  it('4 张黑桃含 ♠Q 且另有单缺花色时给出 2.20 下限并推荐亮猪', () => {
    const result = decide(pig4);
    expect(result.debug.F_card.pig ?? 0).toBeGreaterThanOrEqual(2.2);
    expect(result.keys).toContain('pig');
  });

  it('4 张红桃含 ♥A 且另有单缺花色时给出 3.00 下限并推荐亮红桃 A', () => {
    const result = decide(hA4);
    expect(result.debug.F_card.hA ?? 0).toBeGreaterThanOrEqual(3.0);
    expect(result.keys).toContain('hA');
  });

  it('存在大红桃或猪圈时不触发结构奖励', () => {
    const transBigHeart = decide([
      TRANSFORMER, getCard(0, 0), getCard(2, 9),
      ...lowSpades, ...lowDiamonds, ...lowHearts.slice(0, 2),
    ]);
    expect(transBigHeart.debug.F_card.trans ?? 0).toBeLessThan(1.8);

    const pigPen = decide([
      PIG, getCard(3, 12), getCard(3, 1), getCard(3, 2),
      ...lowDiamonds, ...lowHearts, getCard(0, 0),
    ]);
    expect(pigPen.debug.F_card.pig ?? 0).toBeLessThan(2.2);
  });

  it('张数或低牌不满足时不触发结构奖励', () => {
    const transNoLow = decide([
      TRANSFORMER, getCard(0, 5), getCard(0, 6),
      ...lowSpades, ...lowDiamonds, ...lowHearts.slice(0, 2),
    ]);
    expect(transNoLow.debug.F_card.trans ?? 0).toBeLessThan(1.8);

    const sheep4 = decide([
      SHEEP, getCard(1, 0), getCard(1, 1), getCard(1, 2),
      ...lowSpades, ...lowClubs.slice(0, 3), ...lowHearts.slice(0, 2),
    ]);
    expect(sheep4.debug.F_card.sheep ?? 0).toBeLessThan(1.0);
  });

  it('没有其他单缺花色时不触发 4 张猪/红桃 A 奖励', () => {
    const pigNoShort = decide([
      PIG, getCard(3, 0), getCard(3, 1), getCard(3, 2),
      ...lowDiamonds, ...lowHearts.slice(0, 3), ...lowClubs.slice(0, 2),
    ]);
    expect(pigNoShort.debug.F_card.pig ?? 0).toBeLessThan(2.2);

    const hANoShort = decide([
      HEART_A, getCard(2, 0), getCard(2, 1), getCard(2, 2),
      ...lowDiamonds, ...lowSpades.slice(0, 3), ...lowClubs.slice(0, 2),
    ]);
    expect(hANoShort.debug.F_card.hA ?? 0).toBeLessThan(3.0);
  });

  it('shape_bonus.enabled 关闭后不再应用结构奖励', () => {
    const result = decide(trans2, { rule: thresholdRule((rule) => {
      rule.module_b.shape_bonus.enabled = false;
    }) });
    expect(result.debug.F_card.trans ?? 0).toBeLessThan(1.8);
  });
});

describe('亮牌规则 V1.0：5 张红桃含 ♥A', () => {
  // 5 张红桃（♥A + 4 张小牌）、黑桃缺门、其余为方块/梅花小牌。
  // 该牌型不满足 6.9 的“恰好 4 张红桃”，但按实战规则应直接亮 ♥A。
  const fiveHeartHA = [
    HEART_A,
    getCard(2, 0), getCard(2, 1), getCard(2, 2), getCard(2, 3),
    getCard(1, 0), getCard(1, 1), getCard(1, 2), getCard(1, 3),
    getCard(0, 0), getCard(0, 1), getCard(0, 2), getCard(0, 3),
  ];

  it('常规局面下直接亮 ♥A，不受 6.9 的 4 张限制', () => {
    const result = decide(fiveHeartHA);
    expect(result.debug.flag).toBe('normal');
    expect(result.keys).toContain('hA');
  });

  it('己方小分 ≤ -800 时不亮 ♥A', () => {
    const result = decide(fiveHeartHA, { team: -800, opponent: 0 });
    expect(result.debug.flag).toBe('desperate');
    expect(result.keys).not.toContain('hA');
  });

  it('♥A 已被亮出时不会重复推荐', () => {
    const result = decide(fiveHeartHA, { litCards: [HEART_A] });
    expect(result.keys).not.toContain('hA');
  });
});

describe('亮牌规则 V2.0：模块 E 绝对分与手牌结构', () => {
  const LOW_POOL = ([0, 1, 2, 3] as const).flatMap((suit) =>
    [0, 1, 2, 3].map((rank) => getCard(suit, rank)),
  );

  function withFill(cards: number[], avoidSuits: Array<0 | 1 | 2 | 3> = []): number[] {
    const used = new Set(cards);
    const result = [...cards];
    for (const card of LOW_POOL) {
      if (result.length >= 13) break;
      const suit = getSuit(card);
      if (avoidSuits.includes(suit)) continue;
      if (!used.has(card)) {
        result.push(card);
        used.add(card);
      }
    }
    return result;
  }

  describe('♥A：单张、短红桃、HAKQJ、HAKQ、HAxxx、长红桃', () => {
    it('单张 ♥A 且我方无忧时可亮；不满足无忧时不亮', () => {
      const hand = withFill([HEART_A], [2]);
      expect(decide(hand, { team: 500, opponent: 0, rule: v2Rule() }).keys).toContain('hA');
      expect(decide(hand, { team: 0, opponent: 0, rule: v2Rule() }).keys).not.toContain('hA');
    });

    it('单张 ♥A 同时持羊且我方无忧时推荐亮', () => {
      const hand = withFill([HEART_A, SHEEP], [2]);
      const result = decide(hand, { team: 500, opponent: 0, rule: v2Rule() });
      expect(result.keys).toContain('hA');
      expect(result.debug.practical.forced).toContain('hA');
    });

    it('HAxx/HAx 只在敌方深度负分且我方未接近时亮', () => {
      const hand = withFill([HEART_A, getCard(2, 0), getCard(2, 1)], [2]);
      const kill = decide(hand, { team: -600, opponent: -900, rule: v2Rule() });
      expect(kill.keys).toContain('hA');

      const noKill = decide(hand, { team: -600, opponent: 0, rule: v2Rule() });
      expect(noKill.debug.practical.vetoed).toContain('hA');
      expect(noKill.keys).not.toContain('hA');
    });

    it('HAKQJ 结构直接亮', () => {
      const hand = withFill(
        [HEART_A, getCard(2, 11), getCard(2, 10), getCard(2, 9)],
        [2],
      );
      expect(decide(hand, { team: 0, opponent: 0, rule: v2Rule() }).keys).toContain('hA');
    });

    it('HAKQx（4 张红桃含 A/K/Q 无 J，如 ♥A/K/Q/3）绝对不能亮 ♥A', () => {
      const hand = withFill(
        [HEART_A, getCard(2, 11), getCard(2, 10), getCard(2, 1)],
        [2],
      );
      const result = decide(hand, { team: 0, opponent: 0, rule: v2Rule() });
      expect(result.debug.practical.vetoed).toContain('hA');
      expect(result.keys).not.toContain('hA');
    });

    it('HAKQ + 有分红桃（♥A/K/Q/5）同样不亮 ♥A', () => {
      const hand = withFill(
        [HEART_A, getCard(2, 11), getCard(2, 10), getCard(2, 3)],
        [2],
      );
      const result = decide(hand, { team: 0, opponent: 0, rule: v2Rule() });
      expect(result.debug.practical.vetoed).toContain('hA');
      expect(result.keys).not.toContain('hA');
    });

    it('HAKQ 只在其他门均为大控制张或短门时亮', () => {
      const controlled = withFill(
        [
          HEART_A,
          getCard(2, 11),
          getCard(2, 10),
          getCard(0, 12),
          getCard(1, 12),
          getCard(3, 12),
        ],
        [2],
      );
      expect(decide(controlled, { team: 0, opponent: 0, rule: v2Rule() }).keys).toContain('hA');

      const uncontrolled = withFill(
        [
          HEART_A,
          getCard(2, 11),
          getCard(2, 10),
          getCard(0, 0),
          getCard(0, 1),
          getCard(0, 2),
          getCard(0, 3),
          getCard(1, 0),
          getCard(1, 1),
          getCard(1, 2),
          getCard(3, 0),
          getCard(3, 1),
          getCard(3, 2),
        ],
        [2],
      );
      const result = decide(uncontrolled, { team: 0, opponent: 0, rule: v2Rule() });
      expect(result.debug.practical.vetoed).toContain('hA');
      expect(result.keys).not.toContain('hA');
    });

    it('HAxxx 在我方未近负分极限时亮，接近 -0.8 时不亮', () => {
      const hand = withFill(
        [HEART_A, getCard(2, 0), getCard(2, 1), getCard(2, 2)],
        [2],
      );
      expect(decide(hand, { team: 0, opponent: 0, rule: v2Rule() }).keys).toContain('hA');
      expect(decide(hand, { team: -800, opponent: 0, rule: v2Rule() }).keys).not.toContain('hA');
    });

    it('HAxxx 在敌方接近正分极限时作为攻击窗口可亮', () => {
      const hand = withFill(
        [HEART_A, getCard(2, 0), getCard(2, 1), getCard(2, 2)],
        [2],
      );
      const result = decide(hand, { team: -600, opponent: 950, rule: v2Rule() });
      expect(result.keys).toContain('hA');
    });

    it('5 张及以上红桃一般亮；我方 ≤ -800 时不亮', () => {
      const hand = withFill(
        [
          HEART_A,
          getCard(2, 0),
          getCard(2, 1),
          getCard(2, 2),
          getCard(2, 3),
        ],
        [2],
      );
      expect(decide(hand, { team: 0, opponent: 0, rule: v2Rule() }).keys).toContain('hA');
      expect(decide(hand, { team: -800, opponent: 0, rule: v2Rule() }).keys).not.toContain('hA');
    });
  });

  describe('羊：我方负分追分、敌方正负极限否决、♦AKQJ/5 张/4 张', () => {
    it('我方接近负分极限时，无论方块几张都亮羊', () => {
      const hand = withFill([SHEEP], [1]);
      const result = decide(hand, { team: -850, opponent: 0, rule: v2Rule() });
      expect(result.keys).toContain('sheep');
    });

    it('敌方接近负分极限或正分极限时不亮羊', () => {
      const hand = withFill([SHEEP], [1]);
      expect(decide(hand, { team: 0, opponent: -850, rule: v2Rule() }).keys).not.toContain('sheep');
      expect(decide(hand, { team: 0, opponent: 850, rule: v2Rule() }).keys).not.toContain('sheep');
    });

    it('我方与敌方同时接近负分极限时，安全否决优先', () => {
      const hand = withFill([SHEEP], [1]);
      const result = decide(hand, { team: -850, opponent: -850, rule: v2Rule() });
      expect(result.keys).not.toContain('sheep');
    });

    it('♦AKQJ 绝对亮羊', () => {
      const hand = withFill(
        [SHEEP, getCard(1, 12), getCard(1, 11), getCard(1, 10)],
        [1],
      );
      expect(decide(hand, { team: 0, opponent: 0, rule: v2Rule() }).keys).toContain('sheep');
    });

    it('5 张方块亮羊；4 张含两张 A/K/Q 时获得加成', () => {
      const five = withFill(
        [
          SHEEP,
          getCard(1, 0),
          getCard(1, 1),
          getCard(1, 2),
          getCard(1, 3),
        ],
        [1],
      );
      expect(decide(five, { team: 0, opponent: 0, rule: v2Rule() }).keys).toContain('sheep');

      const four = withFill(
        [SHEEP, getCard(1, 12), getCard(1, 11), getCard(1, 0)],
        [1],
      );
      const result = decide(four, { team: 0, opponent: 0, rule: v2Rule() });
      expect(result.debug.practical.floors.sheep ?? 0).toBeGreaterThanOrEqual(1.6);
      expect(result.keys).toContain('sheep');
    });

    it('4 张方块即使没有两张 A/K/Q 也获得基础加成', () => {
      const hand = withFill(
        [SHEEP, getCard(1, 0), getCard(1, 1), getCard(1, 2)],
        [1],
      );
      const result = decide(hand, { team: 0, opponent: 0, rule: v2Rule() });
      expect(result.debug.practical.floors.sheep ?? 0).toBeGreaterThanOrEqual(1.2);
    });

    it('4 张方块且另有单缺花色时直接亮羊，即使没有两张 A/K/Q', () => {
      const hand = [
        SHEEP,
        getCard(1, 0),
        getCard(1, 1),
        getCard(1, 2),
        getCard(3, 0),
        getCard(3, 1),
        getCard(3, 2),
        getCard(3, 3),
        getCard(2, 0),
        getCard(2, 1),
        getCard(2, 2),
        getCard(2, 3),
        getCard(0, 0),
      ];
      const result = decide(hand, { team: 0, opponent: 0, rule: v2Rule() });
      expect(result.debug.practical.forced).toContain('sheep');
      expect(result.keys).toContain('sheep');
    });

    it('3 张方块且另有单缺花色时获得 1.3 下限', () => {
      const hand = [
        SHEEP,
        getCard(1, 0),
        getCard(1, 1),
        getCard(3, 0),
        getCard(3, 1),
        getCard(3, 2),
        getCard(3, 3),
        getCard(3, 4),
        getCard(2, 0),
        getCard(2, 1),
        getCard(2, 2),
        getCard(2, 3),
        getCard(0, 0),
      ];
      const result = decide(hand, { team: 0, opponent: 0, rule: v2Rule() });
      expect(result.debug.practical.floors.sheep ?? 0).toBeGreaterThanOrEqual(1.3);
    });
  });

  describe('变压器：弱手、强手、我方负分、敌方正负极限', () => {
    const weakHand = [
      TRANSFORMER,
      getCard(0, 0),
      getCard(0, 1),
      getCard(0, 2),
      getCard(3, 0),
      getCard(3, 1),
      getCard(3, 2),
      getCard(3, 3),
      getCard(1, 0),
      getCard(1, 1),
      getCard(1, 2),
      getCard(2, 0),
      getCard(2, 1),
    ];

    it('大牌很少且脱手张很多时亮变压器', () => {
      const result = decide(weakHand, { team: 0, opponent: 0, rule: v2Rule() });
      expect(result.debug.practical.profile.weak).toBe(true);
      expect(result.keys).toContain('trans');
    });

    it('大牌或中间牌较多时不亮变压器', () => {
      const strongHand = withFill([
        TRANSFORMER,
        getCard(0, 12),
        getCard(0, 11),
        getCard(0, 10),
        getCard(3, 12),
        getCard(3, 11),
        getCard(3, 10),
        getCard(3, 9),
        getCard(1, 12),
        getCard(1, 11),
        getCard(2, 12),
        getCard(2, 11),
      ]);
      const result = decide(strongHand, { team: 0, opponent: 0, rule: v2Rule() });
      expect(result.debug.practical.profile.strong).toBe(true);
      expect(result.debug.practical.vetoed).toContain('trans');
      expect(result.keys).not.toContain('trans');
    });

    it('我方 ≤ -0.8 或敌方 ≥ +0.8 时不亮变压器', () => {
      expect(decide(weakHand, { team: -850, opponent: 0, rule: v2Rule() }).keys).not.toContain('trans');
      expect(decide(weakHand, { team: 0, opponent: 850, rule: v2Rule() }).keys).not.toContain('trans');
    });

    it('敌方接近负分极限且我方未接近时，变压器获得终结加成', () => {
      const result = decide(weakHand, { team: -600, opponent: -850, rule: v2Rule() });
      expect(result.keys).toContain('trans');
    });
  });

  describe('猪：弱手 5 张黑桃、我方负分、强手、敌方负分窗口', () => {
    const pigWeak5 = [
      PIG,
      getCard(3, 0),
      getCard(3, 1),
      getCard(3, 2),
      getCard(3, 3),
      getCard(0, 0),
      getCard(0, 1),
      getCard(0, 2),
      getCard(1, 0),
      getCard(1, 1),
      getCard(1, 2),
      getCard(2, 0),
      getCard(2, 1),
    ];

    it('大牌很少、脱手张很多且 5 张黑桃时亮猪', () => {
      const result = decide(pigWeak5, { team: 0, opponent: 0, rule: v2Rule() });
      expect(result.debug.practical.profile.weak).toBe(true);
      expect(result.keys).toContain('pig');
    });

    it('我方 ≤ -0.75 时不亮猪；单张黑桃免窝猪例外不否决', () => {
      expect(decide(pigWeak5, { team: -800, opponent: 0, rule: v2Rule() }).keys).not.toContain('pig');

      const single = withFill([PIG], [3]);
      const result = decide(single, { team: -800, opponent: 0, rule: v2Rule() });
      expect(result.debug.practical.vetoed).not.toContain('pig');
    });

    it('大牌或中间牌较多时不亮猪', () => {
      const strongHand = withFill(
        [
          PIG,
          getCard(3, 12),
          getCard(3, 11),
          getCard(3, 9),
          getCard(0, 12),
          getCard(0, 11),
          getCard(0, 10),
          getCard(1, 12),
          getCard(1, 11),
          getCard(2, 12),
          getCard(2, 11),
        ],
        [3],
      );
      const result = decide(strongHand, { team: 0, opponent: 0, rule: v2Rule() });
      expect(result.debug.practical.profile.strong).toBe(true);
      expect(result.debug.practical.vetoed).toContain('pig');
      expect(result.keys).not.toContain('pig');
    });

    it('敌方接近负分极限且我方未接近时，4 张黑桃猪获得加成；3 张不获得', () => {
      const four = withFill([PIG, getCard(3, 0), getCard(3, 1), getCard(3, 2)], [3]);
      expect(decide(four, { team: -600, opponent: -850, rule: v2Rule() }).keys).toContain('pig');

      const three = withFill([PIG, getCard(3, 0), getCard(3, 1)], [3]);
      expect(decide(three, { team: -600, opponent: -850, rule: v2Rule() }).keys).not.toContain('pig');
    });
  });

  it('内置规则为 V2.0 且默认启用模块 E；可显式关闭', () => {
    expect(DEFAULT_LIGHT_RULE.meta.version).toBe('2.0');
    expect(DEFAULT_LIGHT_RULE.module_e.enabled).toBe(true);
    expect(normalizeLightRule({ module_e: { enabled: false } }).module_e.enabled).toBe(false);
  });
});

describe('亮牌规则 V1.0：模块 A 的下游约束（5.4）', () => {
  it('殉爆分支对变压器与红桃 A 的牌型因子设 1.0 下限', () => {
    const hand = [HEART_A, TRANSFORMER, getCard(0, 1), getCard(2, 1)];
    const result = decide(hand, { team: -700, opponent: 0 });

    expect(result.debug.flag).toBe('desperate');
    expect(result.debug.F_card.hA ?? 0).toBeGreaterThanOrEqual(1);
    expect(result.debug.F_card.trans ?? 0).toBeGreaterThanOrEqual(1);
  });

  it('冲锋分支对猪与红桃 A 的牌型因子设 1.0 上限', () => {
    const hand = [
      PIG,
      HEART_A,
      getCard(3, 12),
      getCard(3, 11),
      getCard(3, 9),
      getCard(2, 11),
      getCard(2, 10),
      getCard(2, 9),
      getCard(2, 8),
    ];
    const result = decide(hand, { team: 1000, opponent: 0 });

    expect(result.debug.flag).toBe('rush');
    expect(result.debug.F_card.pig ?? 0).toBeLessThanOrEqual(1);
    expect(result.debug.F_card.hA ?? 0).toBeLessThanOrEqual(1);
  });
});

describe('亮牌规则 V1.0：模块 D 互斥、上限与采样', () => {
  it('常规分支最多亮 2 张，并对最终集合统一应用互斥因子', () => {
    const result = decide([PIG, HEART_A, SHEEP, TRANSFORMER], {
      rule: thresholdRule((rule) => {
        for (const key of ['pig', 'hA', 'sheep', 'trans'] as const) {
          rule.module_d.threshold.normal[key] = 0;
        }
      }),
    });
    expect(result.keys).toHaveLength(2);
    expect(result.debug.F_mutex).toBeLessThanOrEqual(0.85);
  });

  it('threshold 模式达到阈值即亮，结果确定', () => {
    const rule = thresholdRule((rule) => {
      rule.module_d.threshold.normal.pig = 0;
      rule.module_d.n_max.normal = 1;
    });
    expect(decide([PIG], { rule }).keys).toEqual(['pig']);
    expect(decide([PIG], { rule }).keys).toEqual(['pig']);
  });

  it('random 模式由发牌种子派生，可复现且不读取他人信息', () => {
    const rule = thresholdRule((rule) => {
      rule.sampling.mode = 'random';
      rule.module_d.threshold.normal.sheep = 0;
      rule.module_d.n_max.normal = 1;
    });
    const hand = [SHEEP];
    const first = decide(hand, { rule, seed: 42 });
    const second = decide(hand, { rule, seed: 42 });
    expect(first.keys).toEqual(second.keys);
  });

  it('全局已亮的牌不会再次被推荐', () => {
    const result = decide([PIG, SHEEP], {
      litCards: [PIG],
      rule: thresholdRule((rule) => {
        rule.module_d.threshold.normal.pig = 0;
        rule.module_d.threshold.normal.sheep = 0;
      }),
    });
    expect(result.keys).not.toContain('pig');
  });
});

describe('亮牌规则热插拔', () => {
  beforeEach(() => resetLightRuleRegistry());
  afterEach(() => resetLightRuleRegistry());

  it('应用新规则后无需重启，决策立即读取新参数', () => {
    const hand = [PIG];
    const initialRule = thresholdRule((rule) => {
      rule.module_d.threshold.normal.pig = 0;
    });
    expect(decide(hand, { rule: initialRule }).keys).toEqual(['pig']);

    const custom = cloneDefaultLightRule();
    custom.meta.version = 'hot-2.0';
    custom.sampling.mode = 'threshold';
    custom.module_d.n_max.normal = 0;
    activateLightRule(custom);

    expect(getActiveLightRule().meta.version).toBe('hot-2.0');
    expect(decideLights({
      hand,
      position: 'S',
      teamSmallScore: 0,
      opponentSmallScore: 0,
      dealIndex: 1,
    }).keys).toEqual([]);
  });

  it('支持只提交局部字段，其余自动沿用内置默认值', () => {
    const config = normalizeLightRule({ meta: { version: '2.1' }, sampling: { mode: 'threshold' } });
    expect(config.meta.version).toBe('2.1');
    expect(config.meta.s_ref).toBe(DEFAULT_LIGHT_RULE.meta.s_ref);
    expect(config.module_d.n_max.normal).toBe(DEFAULT_LIGHT_RULE.module_d.n_max.normal);
  });

  it('非法规则被拒绝，且不会破坏当前激活规则', () => {
    expect(() => parseLightRuleJson('{bad json')).toThrow(/JSON 解析失败/);
    expect(() => activateLightRule({ module_d: { n_max: { normal: -1 } } })).toThrow();
    expect(getActiveLightRule().meta.version).toBe(DEFAULT_LIGHT_RULE.meta.version);
  });

  it('模块 C 在未接入满贯概率估算器前禁止启用', () => {
    expect(() => normalizeLightRule({ module_c: { enabled: true } })).toThrow(/module_c\.enabled/);
  });

  it('恢复默认后重新使用内置 V2.0', () => {
    const custom = cloneDefaultLightRule();
    custom.meta.version = 'temporary';
    activateLightRule(custom);
    expect(getActiveLightRule().meta.version).toBe('temporary');

    resetLightRuleRegistry();
    expect(getActiveLightRule().meta.version).toBe(DEFAULT_LIGHT_RULE.meta.version);
  });
});

describe('亮牌规则：反事实 post_adjust（默认关闭）', () => {
  function handWithSuitLengths(): number[] {
    return [
      SHEEP,
      getCard(1, 0),
      getCard(1, 1),
      getCard(0, 0),
      getCard(0, 1),
      getCard(0, 2),
      getCard(0, 3),
      getCard(3, 0),
      getCard(3, 1),
      getCard(3, 2),
      getCard(3, 3),
      getCard(2, 0),
      getCard(2, 1),
    ];
  }

  it('默认不启用，启用后补亮羊', () => {
    const hand = handWithSuitLengths();
    const base = decide(hand, { team: 500, opponent: 0 });
    expect(base.keys).not.toContain('sheep');

    const rule = thresholdRule((config) => {
      config.module_d.post_adjust.enabled = true;
      config.module_d.post_adjust.sheep_min_suit = 2;
    });
    const adjusted = decide(hand, { team: 500, opponent: 0, rule });
    expect(adjusted.keys).toContain('sheep');
  });

  it('梅花达到下限时撤销默认亮出的变压器', () => {
    const hand = [
      TRANSFORMER,
      getCard(0, 0),
      getCard(0, 1),
      getCard(1, 0),
      getCard(1, 1),
      getCard(2, 0),
      getCard(2, 1),
      getCard(3, 0),
      getCard(3, 1),
      getCard(3, 2),
      getCard(3, 3),
      getCard(3, 4),
      getCard(3, 5),
    ];
    const base = decide(hand, { team: 900, opponent: 0 });
    expect(base.keys).toContain('trans');

    const rule = thresholdRule((config) => {
      config.module_d.post_adjust.enabled = true;
      config.module_d.post_adjust.trans_remove_min_suit = 2;
    });
    const adjusted = decide(hand, { team: 900, opponent: 0, rule });
    expect(adjusted.keys).not.toContain('trans');
  });

  it('保留对方领先 800 分以上不亮羊的硬否决', () => {
    const rule = thresholdRule((config) => {
      config.module_d.post_adjust.enabled = true;
      config.module_d.post_adjust.sheep_min_suit = 2;
    });
    const result = decide(handWithSuitLengths(), {
      team: -900,
      opponent: 0,
      rule,
    });
    expect(result.keys).not.toContain('sheep');
  });

  it('局部 JSON 可以只开启 post_adjust，其余沿用默认值', () => {
    const config = normalizeLightRule({
      module_d: { post_adjust: { enabled: true, sheep_min_suit: 3 } },
    });
    expect(config.module_d.post_adjust.enabled).toBe(true);
    expect(config.module_d.post_adjust.sheep_min_suit).toBe(3);
    expect(config.module_d.post_adjust.trans_remove_min_suit).toBe(
      DEFAULT_LIGHT_RULE.module_d.post_adjust.trans_remove_min_suit,
    );
  });

  it('修正不会复活结构禁亮的 ♥A', () => {
    const hand = [
      HEART_A,
      getCard(2, 0),
      SHEEP,
      getCard(1, 0),
      getCard(1, 1),
      getCard(0, 0),
      getCard(0, 1),
      getCard(0, 2),
      getCard(3, 0),
      getCard(3, 1),
      getCard(3, 2),
      getCard(3, 3),
      getCard(3, 4),
    ];
    const rule = thresholdRule((config) => {
      config.module_d.post_adjust.enabled = true;
      config.module_d.post_adjust.hA_min_suit = 2;
    });
    const result = decide(hand, { team: 500, opponent: 0, rule });
    expect(result.keys).not.toContain('hA');
  });

  it('修正不会突破当前分支的 n_max', () => {
    const hand = [
      TRANSFORMER,
      getCard(0, 0),
      getCard(0, 1),
      SHEEP,
      getCard(1, 0),
      getCard(1, 1),
      HEART_A,
      getCard(2, 0),
      getCard(2, 1),
      getCard(2, 2),
      PIG,
      getCard(3, 0),
      getCard(3, 1),
    ];
    const rule = thresholdRule((config) => {
      config.module_d.n_max.normal = 1;
      config.module_d.threshold.normal = {
        pig: 0,
        hA: 0,
        sheep: 0,
        trans: 0,
      };
      config.module_d.post_adjust.enabled = true;
      config.module_d.post_adjust.sheep_min_suit = 2;
      config.module_d.post_adjust.hA_min_suit = 4;
      config.module_d.post_adjust.max_lights = 3;
    });
    const result = decide(hand, { team: 500, opponent: 0, rule });
    expect(result.keys.length).toBeLessThanOrEqual(1);
  });
});

describe('亮牌规则 V1.0：配置校验', () => {
  it('拒绝会让常规分支消失的阈值组合', () => {
    expect(() => normalizeLightRule({ branches: { rush_threshold: -0.4 } })).toThrow(/rush_threshold/);
  });

  it('读秒只允许 0（无读秒）或 5~60 秒', () => {
    expect(() => normalizeLightRule({ game: { light_seconds: 4 } })).toThrow(/5~60/);
    expect(normalizeLightRule({ game: { light_seconds: 0 } }).game.light_seconds).toBe(0);
    expect(normalizeLightRule({ game: { play_seconds: 60 } }).game.play_seconds).toBe(60);
  });
});
