import { choosePlayWithTrace } from './src/core/ai';
import type { PlayObservation } from './src/core/aiObservation';
import { cardLabel } from './src/models/card';

const NOT_LED = { 0: 'NOT_LED', 1: 'NOT_LED', 2: 'NOT_LED', 3: 'NOT_LED' } as const;

const hand = [
  50, // SK
  45, // S8
  38, // HA
  37, // HK
  34, // HT
  31, // H7
  27, // H3
  12, // CA
  11, // CK
  10, // CQ
  4, // C6
  25, // DA
  24, // DK
];

const obs: PlayObservation = {
  self: 'N',
  partner: 'S',
  team: 'A',
  opponentTeam: 'B',
  ownHand: hand,
  ownOriginalHand: hand,
  handSizes: { S: 13, E: 13, N: 13, W: 13 },
  currentTrick: {
    leader: 'N',
    plays: [],
    leadSuit: null,
    isFirstLed: false,
    isLastToPlay: false,
  },
  trickHistory: [],
  collected: { S: [], E: [], N: [], W: [] },
  litCards: [38, 22],
  litBy: { 38: 'N', 22: 'S' },
  autoLitCards: [],
  firstLedSuitStatus: { ...NOT_LED },
  legalCards: hand.filter((card) => card !== 38),
  round: {
    number: 1,
    isExtra: false,
    smallScores: { A: 0, B: 0 },
    dealsPlayed: 0,
    dealLimit: 20,
    lastPigCollector: null,
  },
  match: { format: 5, totalPigHeads: { A: 0, B: 0 }, rounds: [] },
  deal: { index: 0, leader: 'N', openingDeal: true },
  samplingSeed: 12345,
};

const trace = choosePlayWithTrace(obs);
console.log('modes', trace.threat.modes);
console.log('own', trace.threat.seat.N.pAllRed, trace.threat.seat.N.pGrandSlam, trace.threat.seat.N.subtotalEstimate);
console.log('opp', trace.threat.opp.pAllRedAny, trace.threat.opp.pGrandSlamAny);
console.log('choice', cardLabel(trace.card), trace.card);
console.log(
  trace.candidates
    .slice(0, 13)
    .map((c) => ({
      card: cardLabel(c.card),
      total: +c.total.toFixed(2),
      trick: +c.trickValue.toFixed(2),
      threat: +c.threatValue.toFixed(2),
      partner: +c.partnerValue.toFixed(2),
      context: +c.contextValue.toFixed(2),
      retention: +c.retentionValue.toFixed(2),
      safety: +c.safetyValue.toFixed(2),
      future: +c.futureValue.toFixed(2),
      win: +c.winProbability.toFixed(2),
      teamWin: +c.ownTeamWinProbability.toFixed(2),
    })),
);
