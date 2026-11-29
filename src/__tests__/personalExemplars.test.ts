import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createPinia, setActivePinia } from 'pinia';
import { useGameStore } from '../store/game';
import { PIG, getCard, isKeyCard } from '../models/card';
import { observationFromLegacy } from '../core/ai';
import {
  DEFAULT_PERSONAL_LIBRARY_SETTINGS,
  PERSONAL_LIBRARY_STORAGE_KEY,
  adviseLights,
  advisePlays,
  buildScoreSituation,
  createEmptyLibrary,
  createPlayDecisionDraft,
  loadPersonalLibrary,
  makeLightExemplar,
  makePlayExemplar,
  mapAnalogousCard,
  savePersonalLibrary,
  type ScoreSituation,
} from '../learning/personalExemplars';

function scoreSituation(): ScoreSituation {
  return buildScoreSituation({
    team: 'A',
    round: {
      number: 1,
      isExtra: false,
      smallScores: { A: 0, B: 0 },
      dealsPlayed: 0,
    },
    match: { format: 5, totalPigHeads: { A: 0, B: 0 } },
    deal: { index: 1 },
    config: { dealLimit: 20 },
  });
}

describe('个人范例学习库', () => {
  beforeEach(() => {
    setActivePinia(createPinia());
    vi.useFakeTimers();
    vi.spyOn(Math, 'random').mockReturnValue(0.5);
    localStorage.clear();
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it('相似亮牌范例会给出关键牌倾向，而不是要求完全相同手牌', () => {
    const score = scoreSituation();
    const hand = [
      PIG,
      getCard(3, 11),
      getCard(3, 12),
      getCard(2, 12),
      getCard(2, 11),
      getCard(2, 10),
      getCard(0, 8),
      getCard(0, 7),
      getCard(0, 6),
      getCard(0, 5),
      getCard(1, 9),
      getCard(1, 4),
      getCard(1, 3),
    ];
    const exemplar = makeLightExemplar({
      ownerId: 'local-player',
      ownerSeat: 'S',
      source: { seed: 1, index: 1, roundNumber: 1, isExtra: false },
      score,
      hand,
      litCards: [PIG],
      autoLitCards: [],
      ruleRecommended: [PIG],
    });

    const queryHand = hand.map((card) => (card === getCard(1, 4) ? getCard(1, 2) : card));
    const advice = adviseLights(
      {
        ownerSeat: 'S',
        hand: queryHand,
        score,
        ruleRecommended: [PIG],
      },
      [exemplar],
      DEFAULT_PERSONAL_LIBRARY_SETTINGS,
    );

    expect(advice).not.toBeNull();
    expect(advice!.suggestedCards).toContain(PIG);
    expect(advice!.reason).toContain('相似亮牌范例');
  });

  it('出牌范例会按同花色/相近牌点映射到当前合法牌', () => {
    const score = scoreSituation();
    const hand = [PIG, getCard(3, 11), getCard(3, 5), getCard(0, 3)];
    const observation = observationFromLegacy({
      hand,
      position: 'S',
      currentTrick: [],
      legalCards: [...hand],
      litCards: [],
      isLastToPlay: false,
    });
    const exemplar = makePlayExemplar({
      ownerId: 'local-player',
      ownerSeat: 'S',
      source: { seed: 1, index: 1, roundNumber: 1, isExtra: false },
      draft: createPlayDecisionDraft(observation, PIG, getCard(3, 5), score),
    });

    const queryHand = [PIG, getCard(3, 12), getCard(3, 6), getCard(0, 4)];
    const query = observationFromLegacy({
      hand: queryHand,
      position: 'S',
      currentTrick: [],
      legalCards: [...queryHand],
      litCards: [],
      isLastToPlay: false,
    });
    const advice = advisePlays(
      { ownerSeat: 'S', observation: query, score },
      [exemplar],
      DEFAULT_PERSONAL_LIBRARY_SETTINGS,
    );

    expect(advice).not.toBeNull();
    expect(advice!.card).not.toBeNull();
    expect(query.legalCards).toContain(advice!.card!);
    expect(mapAnalogousCard(getCard(2, 5), [getCard(2, 7), getCard(1, 5)])).toBe(
      getCard(2, 7),
    );
  });

  it('个人库可以持久化、导出并重新载入', () => {
    const library = createEmptyLibrary();
    library.lights = [
      makeLightExemplar({
        ownerId: 'local-player',
        ownerSeat: 'S',
        source: { seed: 2, index: 1, roundNumber: 1, isExtra: false },
        score: scoreSituation(),
        hand: [PIG, getCard(2, 12)],
        litCards: [PIG],
        autoLitCards: [],
        ruleRecommended: [PIG],
      }),
    ];

    expect(savePersonalLibrary(library)).toBe(true);
    const raw = localStorage.getItem(PERSONAL_LIBRARY_STORAGE_KEY);
    expect(raw).toContain('"lights"');

    const loaded = loadPersonalLibrary();
    expect(loaded.lights).toHaveLength(1);
    expect(loaded.lights[0].litCards).toEqual([PIG]);
  });

  it('悔牌可以回到南家上一次主动出牌前，并回滚结算状态', () => {
    const store = useGameStore();
    store.startMatch(5, 4);
    reachPlaying(store);
    playOutDealAsHuman(store);

    expect(store.phase).toBe('scoring');
    const dealsPlayed = store.round.dealsPlayed;
    const historyLength = store.dealHistory.length;
    const steps = store.undoStepsRemaining;

    expect(steps).toBeGreaterThan(0);
    expect(store.undoHumanPlay()).toBe(true);
    expect(store.phase).toBe('playing');
    expect(store.deal?.score).toBeNull();
    expect(store.round.dealsPlayed).toBe(dealsPlayed - 1);
    expect(store.dealHistory.length).toBe(historyLength - 1);
    expect(store.undoStepsRemaining).toBe(steps - 1);
    expect(store.canUndoHumanPlay).toBe(steps - 1 > 0);
  });

  it('敌方全为 AI 时可以连续悔牌回到本副最初状态', () => {
    const store = useGameStore();
    store.startMatch(5, 4);
    reachPlaying(store);
    const dealsPlayedAtStart = store.round.dealsPlayed;
    playOutDealAsHuman(store);

    expect(store.phase).toBe('scoring');
    const steps = store.undoStepsRemaining;
    expect(steps).toBeGreaterThan(0);

    for (let i = 0; i < steps; i++) {
      expect(store.canUndoHumanPlay).toBe(true);
      expect(store.undoHumanPlay()).toBe(true);
    }

    expect(store.canUndoHumanPlay).toBe(false);
    expect(store.undoStepsRemaining).toBe(0);
    expect(store.phase).toBe('playing');
    expect(store.deal?.tricks.length).toBe(0);
    expect(store.deal?.currentTrick.plays.length).toBe(0);
    expect(store.deal?.score).toBeNull();
    expect(store.round.dealsPlayed).toBe(dealsPlayedAtStart);
    expect(store.dealHistory.length).toBe(0);
    expect(
      (['S', 'E', 'N', 'W'] as const).reduce(
        (sum, pos) => sum + (store.deal?.hands[pos].length ?? 0),
        0,
      ),
    ).toBe(52);
  });

  it('敌方任一为真人时整副不支持悔牌，同伴真人不受影响', () => {
    const store = useGameStore();
    store.startMatch(5, 4);
    reachPlaying(store);
    playOneHumanCard(store);
    expect(store.canUndoHumanPlay).toBe(true);

    store.setSeatHuman('E', true);
    expect(store.enemyHasHuman).toBe(true);
    expect(store.canUndoHumanPlay).toBe(false);
    expect(store.undoHumanPlay()).toBe(false);
    expect(store.message).toContain('真人');

    store.setSeatHuman('E', false);
    store.setSeatHuman('N', true);
    expect(store.enemyHasHuman).toBe(false);
    expect(store.canUndoHumanPlay).toBe(true);
    expect(store.undoHumanPlay()).toBe(true);
  });
});

/** 跳过发牌与亮牌阶段，进入出牌阶段；亮牌阶段提交南家手中所有关键牌。 */
function reachPlaying(store: ReturnType<typeof useGameStore>): void {
  vi.advanceTimersByTime(2000);
  if (store.phase === 'lighting' && !store.humanSubmittedLight) {
    store.submitHumanLight(store.deal!.hands.S.filter((card) => isKeyCard(card)));
  }
  for (let i = 0; i < 300 && store.phase !== 'playing'; i++) {
    vi.advanceTimersByTime(100);
  }
  expect(store.phase).toBe('playing');
}

/** 推进到南家回合并主动打出一张合法牌。 */
function playOneHumanCard(store: ReturnType<typeof useGameStore>): void {
  for (let i = 0; i < 300 && !store.isHumanTurn; i++) {
    vi.advanceTimersByTime(100);
  }
  expect(store.isHumanTurn).toBe(true);
  const legal = store.legalCards;
  expect(legal.length).toBeGreaterThan(0);
  expect(store.humanPlay(legal[0])).toBe(true);
}

/** 南家真人逐手出牌，其他座位用假定时器推进，直到本副结算。 */
function playOutDealAsHuman(store: ReturnType<typeof useGameStore>): void {
  for (let step = 0; step < 600 && store.phase === 'playing'; step++) {
    if (store.isHumanTurn) {
      const legal = store.legalCards;
      if (legal.length > 0) store.humanPlay(legal[0]);
    } else {
      vi.advanceTimersByTime(100);
    }
  }
  for (let step = 0; step < 600 && store.phase !== 'scoring'; step++) {
    vi.advanceTimersByTime(100);
  }
  expect(store.phase).toBe('scoring');
}
