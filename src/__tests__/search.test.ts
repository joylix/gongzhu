import { describe, expect, it } from 'vitest';
import { PIG, getSuit } from '../models/card';
import {
  ALL_POSITIONS,
  type CardPlay,
  type DealState,
  type Position,
  type SuitStatus,
  type Trick,
} from '../models/game';
import { buildPlayObservation, type PlayObservation } from '../core/aiObservation';
import { buildPublicKnowledge, ALL_CARDS } from '../core/aiKnowledge';
import { getLegalCards } from '../core/rules';
import { sampleWorlds } from '../core/worldSampler';
import { fastPreferredPlay, searchBestPlay } from '../core/search';
import { rolloutFromObservation } from '../sim/rollout';
import { createPolicyPack, simulateDeal } from '../sim/engine';

function seatPolicies() {
  return {
    S: createPolicyPack({ id: 'default' }),
    E: createPolicyPack({ id: 'default' }),
    N: createPolicyPack({ id: 'default' }),
    W: createPolicyPack({ id: 'default' }),
  };
}

function emptyStatus(): Record<0 | 1 | 2 | 3, SuitStatus> {
  return { 0: 'NOT_LED', 1: 'NOT_LED', 2: 'NOT_LED', 3: 'NOT_LED' };
}

function cloneHands(hands: Record<Position, number[]>): Record<Position, number[]> {
  return { S: [...hands.S], E: [...hands.E], N: [...hands.N], W: [...hands.W] };
}

function emptyTrick(leader: Position): Trick {
  return {
    leader,
    plays: [],
    winner: null,
    points: 0,
    firstLedSuit: null,
    isFirstLed: false,
  };
}

interface CutObservation {
  obs: PlayObservation;
  hands: Record<Position, number[]>;
  expectedTeamScore: number;
  expectedTricks: Trick[];
}

/**
 * 从真实模拟牌局中截取“第 cut 墩开始前”的公开观察。
 * 这样隐藏世界与公开信息天然一致，可以严格验证 rollout 与引擎逐步一致。
 */
function cutObservation(seed: number, cut: number): CutObservation {
  const sim = simulateDeal({ seed, policies: seatPolicies() });
  const playedTricks = sim.tricks.slice(0, cut);
  const hands = cloneHands(sim.hands);
  const collected: Record<Position, number[]> = { S: [], E: [], N: [], W: [] };
  const status = emptyStatus();

  for (const trick of playedTricks) {
    for (const play of trick.plays) {
      const index = hands[play.position].indexOf(play.card);
      expect(index).toBeGreaterThanOrEqual(0);
      hands[play.position].splice(index, 1);
    }
    const winner = trick.winner as Position;
    for (const play of trick.plays) collected[winner].push(play.card);
    if (trick.firstLedSuit !== null) status[trick.firstLedSuit] = 'LED';
  }

  const nextLeader = sim.tricks[cut]?.leader ?? sim.leader;
  const deal: DealState = {
    index: 1,
    seed,
    hands,
    originalHands: cloneHands(sim.hands),
    leader: sim.leader,
    openingDeal: sim.openingDeal,
    litCards: [...sim.litCards],
    litBy: { ...sim.litBy },
    autoLitCards: [...sim.autoLitCards],
    submissions: sim.submissions,
    submitted: { S: true, E: true, N: true, W: true },
    allKeyCardsLit: sim.litCards.length === 4,
    firstLedSuitStatus: status,
    tricks: playedTricks,
    currentTrick: emptyTrick(nextLeader),
    nextPlayer: nextLeader,
    collected,
    pigCollector: null,
    phase: 'playing',
    score: null,
    lastAction: null,
  };

  const legalCards = getLegalCards({
    hand: hands[nextLeader],
    leadSuit: null,
    isFirstLedSuit: false,
    litCards: deal.litCards,
    suitStatus: status,
  });

  const obs = buildPlayObservation({
    deal,
    self: nextLeader,
    round: {
      number: 1,
      isExtra: false,
      smallScores: { A: 0, B: 0 },
      dealsPlayed: 0,
      lastPigCollector: null,
    },
    match: { format: 5, totalPigHeads: { A: 0, B: 0 }, rounds: [] },
    config: { dealLimit: 20 },
    legalCards,
  });

  return {
    obs,
    hands,
    expectedTeamScore: sim.score.teamScores[obs.team],
    expectedTricks: sim.tricks.slice(cut),
  };
}

function trickSignature(trick: Trick): string {
  return trick.plays.map((play) => `${play.position}:${play.card}`).join(',');
}

describe('隐藏世界采样', () => {
  it('只使用公开信息：手牌张数、已出牌与已知持牌都正确', () => {
    const { obs } = cutObservation(20260101, 6);
    const knowledge = buildPublicKnowledge(obs);
    const played = new Set<number>();
    for (const trick of obs.trickHistory) {
      for (const play of trick.plays) played.add(play.card);
    }
    for (const play of obs.currentTrick.plays) played.add(play.card);

    const worlds = sampleWorlds(obs, { count: 6, salt: 11 });
    expect(worlds.length).toBe(6);

    for (const world of worlds) {
      const seen = new Set<number>();
      for (const pos of ALL_POSITIONS) {
        for (const card of world.hands[pos]) {
          expect(seen.has(card)).toBe(false);
          seen.add(card);
        }
      }
      expect([...world.hands[obs.self]].sort((a, b) => a - b)).toEqual(
        [...obs.ownHand].sort((a, b) => a - b),
      );
      for (const pos of ALL_POSITIONS) {
        expect(world.hands[pos].length).toBe(obs.handSizes[pos]);
      }
      // 已打出的牌不能回到任何一家手中。
      for (const card of played) expect(seen.has(card)).toBe(false);
      // 尚未打出的牌必须全部落在四家手中（自己的手牌 + 隐藏手牌）。
      const remaining = ALL_CARDS.filter((card) => !played.has(card));
      expect(seen.size).toBe(remaining.length);
      // 除自己以外的未见牌张数应与隐藏手牌总数一致。
      const unseenHidden = remaining.filter((card) => !obs.ownHand.includes(card));
      expect(seen.size - obs.ownHand.length).toBe(unseenHidden.length);

      // 已亮且未打出的牌必须回到亮牌者手中。
      for (const [card, holder] of knowledge.knownHolders) {
        expect(world.hands[holder]).toContain(card);
      }
      // 正常局面不放宽缺门约束。
      expect(world.relaxed).toBe(false);
      if (!world.relaxed) {
        for (const pos of ALL_POSITIONS) {
          for (const card of world.hands[pos]) {
            expect(knowledge.voids[pos][getSuit(card)]).toBe(false);
          }
        }
      }
    }
  });

  it('相同观察 + 相同盐得到完全相同的世界（可复现）', () => {
    const { obs } = cutObservation(31415, 5);
    const a = sampleWorlds(obs, { count: 4, salt: 99 });
    const b = sampleWorlds(obs, { count: 4, salt: 99 });
    expect(a).toEqual(b);
  });

  it('不同盐产生不同世界，避免所有候选共用同一套隐藏牌型', () => {
    const { obs } = cutObservation(31415, 5);
    const a = sampleWorlds(obs, { count: 1, salt: 1 });
    const b = sampleWorlds(obs, { count: 1, salt: 2 });
    expect(a).not.toEqual(b);
  });
});

describe('rollout 推演', () => {
  it('用真实世界从第 8 墩推演，与引擎剩余墩和最终小分完全一致', () => {
    const { obs, hands, expectedTeamScore, expectedTricks } = cutObservation(20260101, 8);
    const outcome = rolloutFromObservation(obs, hands);

    // rollout 返回完整 13 墩；这里只比对切入之后新增的墩。
    expect(outcome.tricks.slice(obs.trickHistory.length).map(trickSignature)).toEqual(
      expectedTricks.map(trickSignature),
    );
    expect(outcome.teamScore).toBe(expectedTeamScore);
  });

  it('强制根座位先出指定合法牌，并保持余下推演确定', () => {
    const { obs, hands } = cutObservation(8888, 9);
    const card = [...obs.legalCards].sort((a, b) => a - b)[0];
    const first = rolloutFromObservation(obs, hands, { forcedCard: card });
    const second = rolloutFromObservation(obs, hands, { forcedCard: card });

    expect(first.forcedCardUsed).toBe(true);
    expect(first.tricks[obs.trickHistory.length].plays[0]).toEqual({
      position: obs.self,
      card,
    });
    expect(first.teamScore).toBe(second.teamScore);
    expect(first.tricks.map(trickSignature)).toEqual(second.tricks.map(trickSignature));
  });

  it('推演过程不修改传入的观察和世界手牌', () => {
    const { obs, hands } = cutObservation(777, 7);
    const obsSnapshot = JSON.stringify(obs);
    const handsSnapshot = JSON.stringify(hands);
    rolloutFromObservation(obs, hands);
    expect(JSON.stringify(obs)).toBe(obsSnapshot);
    expect(JSON.stringify(hands)).toBe(handsSnapshot);
  });
});

describe('PIMC 搜索推荐', () => {
  it('返回合法牌，候选按平均收益降序，且可复现', () => {
    const { obs } = cutObservation(20260101, 8);
    const worlds = sampleWorlds(obs, { count: 3, salt: 5 });
    const first = searchBestPlay(obs, { worldsInput: worlds, candidateLimit: 4 });
    const second = searchBestPlay(obs, { worldsInput: worlds, candidateLimit: 4 });

    expect(obs.legalCards).toContain(first.best);
    expect(first.worldCount).toBe(3);
    expect(first.candidates.length).toBeGreaterThan(0);
    expect(first.candidates[0].card).toBe(first.best);
    for (let i = 1; i < first.candidates.length; i += 1) {
      expect(first.candidates[i - 1].mean).toBeGreaterThanOrEqual(first.candidates[i].mean);
    }
    const { elapsedMs: firstElapsed, ...firstRest } = first;
    const { elapsedMs: secondElapsed, ...secondRest } = second;
    expect(firstElapsed).toBeGreaterThanOrEqual(0);
    expect(secondElapsed).toBeGreaterThanOrEqual(0);
    expect(firstRest).toEqual(secondRest);
  });

  it('每个候选的平均收益等于其在各世界强制 rollout 的平均小分', () => {
    const { obs } = cutObservation(20260101, 9);
    const worlds = sampleWorlds(obs, { count: 3, salt: 21 });
    const result = searchBestPlay(obs, { worldsInput: worlds, candidateLimit: 3 });

    for (const candidate of result.candidates) {
      const values = worlds.map(
        (world) => rolloutFromObservation(obs, world.hands, { forcedCard: candidate.card }).teamScore,
      );
      const expected = values.reduce((sum, value) => sum + value, 0) / values.length;
      expect(candidate.mean).toBeCloseTo(expected, 9);
      expect(candidate.samples).toBe(worlds.length);
    }
  });

  it('快速策略与搜索结果都只从合法牌中选择', () => {
    const { obs } = cutObservation(123456, 4);
    const fast = fastPreferredPlay(obs);
    const result = searchBestPlay(obs, { worlds: 2, candidateLimit: 3 });
    expect(obs.legalCards).toContain(fast);
    expect(obs.legalCards).toContain(result.best);
  });
});
