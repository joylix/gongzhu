import { describe, expect, it } from 'vitest';
import {
  HEART_A,
  PIG,
  SHEEP,
  TRANSFORMER,
  getCard,
  type SuitIndex,
} from '../models/card';
import {
  type CardPlay,
  type Position,
  type SuitStatus,
  type Trick,
} from '../models/game';
import type { PlayObservation } from '../core/aiObservation';
import { buildPublicKnowledge } from '../core/aiKnowledge';
import { buildKeyCardFacts, keyCardFactValue } from '../core/aiFacts';
import { readTableIntents } from '../core/aiIntent';
import { readSeatSignals, readTeamSignals } from '../core/aiSignals';

const NOT_LED: Record<SuitIndex, SuitStatus> = {
  0: 'NOT_LED',
  1: 'NOT_LED',
  2: 'NOT_LED',
  3: 'NOT_LED',
};

function observation(overrides: Partial<PlayObservation> = {}): PlayObservation {
  const base: PlayObservation = {
    self: 'S',
    partner: 'N',
    team: 'A',
    opponentTeam: 'B',
    ownHand: [],
    ownOriginalHand: [],
    handSizes: { S: 13, E: 13, N: 13, W: 13 },
    currentTrick: {
      leader: 'S',
      plays: [],
      leadSuit: null,
      isFirstLed: false,
      isLastToPlay: false,
    },
    trickHistory: [],
    collected: { S: [], E: [], N: [], W: [] },
    litCards: [],
    litBy: {},
    autoLitCards: [],
    firstLedSuitStatus: { ...NOT_LED },
    legalCards: [],
    round: {
      number: 1,
      isExtra: false,
      smallScores: { A: 0, B: 0 },
      dealsPlayed: 1,
      dealLimit: 20,
      lastPigCollector: null,
    },
    match: {
      format: 5,
      totalPigHeads: { A: 0, B: 0 },
      rounds: [],
    },
    deal: {
      index: 1,
      leader: 'S',
      openingDeal: false,
    },
    samplingSeed: 987654321,
  };
  return {
    ...base,
    ...overrides,
    currentTrick: { ...base.currentTrick, ...(overrides.currentTrick ?? {}) },
    collected: { ...base.collected, ...(overrides.collected ?? {}) },
    round: { ...base.round, ...(overrides.round ?? {}) },
    match: { ...base.match, ...(overrides.match ?? {}) },
    deal: { ...base.deal, ...(overrides.deal ?? {}) },
  };
}

function play(position: Position, card: number): CardPlay {
  return { position, card };
}

function trick(
  leader: Position,
  plays: Array<[Position, number]>,
  winner: Position,
  leadSuit: SuitIndex,
): Trick {
  return {
    leader,
    plays: plays.map(([position, card]) => play(position, card)),
    winner,
    points: 0,
    firstLedSuit: leadSuit,
    isFirstLed: true,
  };
}

describe('key card facts', () => {
  it('recognises a master diamond that can collect partner lit sheep', () => {
    const DA = getCard(1, 12);
    const DK = getCard(1, 11);
    const obs = observation({
      ownHand: [DK, getCard(0, 0), getCard(2, 0), getCard(3, 0)],
      ownOriginalHand: [DK, getCard(0, 0), getCard(2, 0), getCard(3, 0)],
      handSizes: { S: 4, E: 10, N: 10, W: 10 },
      collected: { S: [], E: [DA], N: [], W: [] },
      litCards: [SHEEP],
      litBy: { [SHEEP]: 'N' },
      trickHistory: [
        trick(
          'S',
          [
            ['S', getCard(1, 0)],
            ['E', getCard(1, 1)],
            ['N', getCard(1, 2)],
            ['W', getCard(1, 3)],
          ],
          'W',
          1,
        ),
      ],
      legalCards: [DK],
    });
    const knowledge = buildPublicKnowledge(obs);
    const facts = buildKeyCardFacts(obs, knowledge);
    const sheepFact = facts.facts.find((fact) => fact.key === 'partner-sheep-collect');

    expect(sheepFact?.active).toBe(true);
    expect(sheepFact?.cards[0]).toBe(DK);
    expect(facts.suits[1].ownMaster).toBe(true);
    expect(keyCardFactValue(DK, obs, facts)).toBeGreaterThan(25);
    expect(keyCardFactValue(SHEEP, obs, facts)).toBe(0);
  });

  it('recognises that an own sheep is already the highest diamond', () => {
    const obs = observation({
      ownHand: [SHEEP, getCard(0, 0), getCard(2, 0), getCard(3, 0)],
      ownOriginalHand: [SHEEP, getCard(0, 0), getCard(2, 0), getCard(3, 0)],
      handSizes: { S: 4, E: 10, N: 10, W: 10 },
      collected: {
        S: [],
        E: [getCard(1, 12), getCard(1, 11), getCard(1, 10)],
        N: [],
        W: [],
      },
      legalCards: [SHEEP],
    });
    const knowledge = buildPublicKnowledge(obs);
    const facts = buildKeyCardFacts(obs, knowledge);
    const sheepFact = facts.facts.find((fact) => fact.key === 'own-sheep-drop');

    expect(sheepFact?.active).toBe(true);
    expect(facts.suits[1].topCard).toBe(SHEEP);
    expect(keyCardFactValue(SHEEP, obs, facts)).toBeGreaterThan(30);
  });

  it('recognises a pig throw-in when only an opponent spade can beat the pig', () => {
    const SA = getCard(3, 12);
    const obs = observation({
      ownHand: [PIG, getCard(0, 2), getCard(2, 2), getCard(1, 4)],
      ownOriginalHand: [PIG, getCard(0, 2), getCard(2, 2), getCard(1, 4)],
      handSizes: { S: 4, E: 10, N: 10, W: 10 },
      collected: { S: [], E: [SA], N: [], W: [] },
      trickHistory: [
        trick(
          'E',
          [
            ['E', getCard(3, 0)],
            ['N', getCard(2, 5)],
            ['W', getCard(3, 1)],
            ['S', getCard(3, 2)],
          ],
          'E',
          3,
        ),
      ],
      legalCards: [PIG],
    });
    const knowledge = buildPublicKnowledge(obs);
    const facts = buildKeyCardFacts(obs, knowledge);
    const pigFact = facts.facts.find((fact) => fact.key === 'pig-throw-in');

    expect(knowledge.voids.N[3]).toBe(true);
    expect(pigFact?.active).toBe(true);
    expect(pigFact?.targetSeat === 'E' || pigFact?.targetSeat === 'W').toBe(true);
    expect(keyCardFactValue(PIG, obs, facts)).toBeGreaterThan(40);
  });

  it('does not claim partner sheep can be collected while ♦A is still unseen', () => {
    const DK = getCard(1, 11);
    const obs = observation({
      ownHand: [DK, getCard(0, 0), getCard(2, 0), getCard(3, 0)],
      ownOriginalHand: [DK, getCard(0, 0), getCard(2, 0), getCard(3, 0)],
      handSizes: { S: 4, E: 10, N: 10, W: 10 },
      litCards: [SHEEP],
      litBy: { [SHEEP]: 'N' },
      trickHistory: [
        trick(
          'S',
          [
            ['S', getCard(1, 0)],
            ['E', getCard(1, 1)],
            ['N', getCard(1, 2)],
            ['W', getCard(1, 3)],
          ],
          'W',
          1,
        ),
      ],
      legalCards: [DK],
    });
    const facts = buildKeyCardFacts(obs);
    const sheepFact = facts.facts.find((fact) => fact.key === 'partner-sheep-collect');

    expect(sheepFact?.active).toBe(false);
    expect(facts.suits[1].ownMaster).toBe(false);
    expect(keyCardFactValue(DK, obs, facts)).toBe(0);
  });
});

describe('table intent inference', () => {
  it('reads a small diamond lead as feeding partner lit sheep', () => {
    const obs = observation({
      ownHand: [getCard(1, 11), getCard(0, 1), getCard(2, 1), getCard(3, 1)],
      ownOriginalHand: [getCard(1, 11), getCard(0, 1), getCard(2, 1), getCard(3, 1)],
      handSizes: { S: 4, E: 10, N: 10, W: 10 },
      litCards: [SHEEP],
      litBy: { [SHEEP]: 'W' },
      trickHistory: [
        trick(
          'E',
          [
            ['E', getCard(1, 2)],
            ['S', getCard(1, 3)],
            ['W', getCard(1, 4)],
            ['N', getCard(1, 5)],
          ],
          'N',
          1,
        ),
      ],
    });
    const intents = readTableIntents(obs);
    const east = intents.seats.E;
    const feed = east.find((intent) => intent.kind === 'feed-partner-sheep');

    expect(feed).toBeDefined();
    expect(feed!.targetSeat).toBe('W');
    expect(feed!.probability).toBeGreaterThan(0.2);
    expect(feed!.evidence.join('；')).toContain('亮羊');
  });

  it('reads a first ♣10 lead as asking partner to take the transformer', () => {
    const obs = observation({
      ownHand: [getCard(0, 0), getCard(1, 0), getCard(2, 0), getCard(3, 0)],
      ownOriginalHand: [getCard(0, 0), getCard(1, 0), getCard(2, 0), getCard(3, 0)],
      handSizes: { S: 4, E: 10, N: 10, W: 10 },
      trickHistory: [
        trick(
          'E',
          [
            ['E', TRANSFORMER],
            ['S', getCard(0, 1)],
            ['W', getCard(0, 2)],
            ['N', getCard(0, 3)],
          ],
          'E',
          0,
        ),
      ],
    });
    const intents = readTableIntents(obs);
    const east = intents.seats.E;
    const give = east.find((intent) => intent.kind === 'give-partner-transformer');

    expect(give).toBeDefined();
    expect(give!.source).toBe('convention');
    expect(give!.targetSeat).toBe('W');
  });

  it('falls back to normal when there is no public signal', () => {
    const hand = Array.from({ length: 13 }, (_, index) => getCard(0, index));
    const obs = observation({
      ownHand: hand,
      ownOriginalHand: hand,
      legalCards: hand,
    });
    const intents = readTableIntents(obs);

    for (const seat of ['S', 'E', 'N', 'W'] as const) {
      expect(intents.primary[seat].kind).toBe('normal');
    }
    expect(intents.headline).toContain('暂无明确特殊意图');
  });

  it('keeps readTeamSignals compatible with per-seat signals', () => {
    const obs = observation({
      ownHand: [getCard(1, 11), getCard(0, 1), getCard(2, 1), getCard(3, 1)],
      ownOriginalHand: [getCard(1, 11), getCard(0, 1), getCard(2, 1), getCard(3, 1)],
      litCards: [SHEEP],
      litBy: { [SHEEP]: 'S' },
      trickHistory: [
        trick(
          'N',
          [
            ['N', getCard(1, 2)],
            ['E', getCard(1, 3)],
            ['S', getCard(1, 4)],
            ['W', getCard(1, 5)],
          ],
          'S',
          1,
        ),
      ],
    });
    const team = readTeamSignals(obs);
    const partner = readSeatSignals(obs, 'N');

    expect(team.partnerNoPigSpadeSignal).toBe(partner.noPigSpadeSignal);
    expect(team.partnerDiamondAceSignal).toBe(partner.diamondAceSignal);
    expect(team.partnerLitSheepDiamondSignal).toBe(partner.litSheepDiamondSignal);
    expect(team.partnerClubControlSignal).toBe(partner.clubControlSignal);
    expect(team.partnerTransformerGiveawaySignal).toBe(partner.transformerGiveawaySignal);
  });
});
