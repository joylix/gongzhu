import { describe, expect, it } from 'vitest';
import {
  HEART_A,
  PIG,
  SHEEP,
  TRANSFORMER,
  cardLabel,
  getCard,
  getRank,
  getSuit,
  type SuitIndex,
} from '../models/card';
import {
  type CardPlay,
  type DealState,
  type Position,
  type SuitStatus,
  type Trick,
} from '../models/game';
import { choosePlay, choosePlayWithTrace, recommendPlay } from '../core/ai';
import {
  buildPlayObservation,
  type PlayObservation,
} from '../core/aiObservation';
import { buildPublicKnowledge, inferSuitCounts } from '../core/aiKnowledge';
import { readTeamSignals } from '../core/aiSignals';
import {
  analyzeRemainingCards,
  conditionalTransformerNegative,
  estimateCollectionProbabilities,
  estimateThreats,
  estimateTrickWinnerProbabilities,
  sideSuitGrandSlamFactor,
} from '../core/aiThreat';
import {
  breakAllRedValueFactor,
  cardThreatValue,
  endgamePrincipalValue,
  endgameRetentionScore,
  isSuitMaster,
  readEndgame,
  scoreCandidate,
  scoreCandidateBreakdown,
} from '../core/aiPolicy';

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

function threatFor(obs: PlayObservation) {
  const knowledge = buildPublicKnowledge(obs);
  return { knowledge, threat: estimateThreats(obs, knowledge) };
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

/** 构造同一公开局面、但隐藏手牌不同的两副牌。 */
function dealWithHiddenHands(
  ownHand: number[],
  hidden: Record<Exclude<Position, 'S'>, number[]>,
): DealState {
  const hands: Record<Position, number[]> = {
    S: [...ownHand],
    E: [...hidden.E],
    N: [...hidden.N],
    W: [...hidden.W],
  };
  return {
    index: 1,
    seed: 20261122,
    hands,
    originalHands: {
      S: [...ownHand],
      E: [...hidden.E],
      N: [...hidden.N],
      W: [...hidden.W],
    },
    leader: 'S',
    openingDeal: false,
    litCards: [],
    litBy: {},
    autoLitCards: [],
    submissions: { S: [], E: [], N: [], W: [] },
    submitted: { S: true, E: true, N: true, W: true },
    allKeyCardsLit: false,
    firstLedSuitStatus: { ...NOT_LED },
    tricks: [],
    currentTrick: emptyTrick('S'),
    nextPlayer: 'S',
    collected: { S: [], E: [], N: [], W: [] },
    pigCollector: null,
    phase: 'playing',
    score: null,
    lastAction: null,
  };
}

describe('出牌概率层：硬事实与结构约束', () => {
  it('其他家已收红桃时，该家全红概率立即归零', () => {
    const obs = observation({
      collected: { S: [], E: [getCard(2, 12), getCard(2, 11)], N: [], W: [] },
      ownHand: [getCard(2, 0)],
    });
    const { threat } = threatFor(obs);
    expect(threat.seat.E.pAllRed).toBeGreaterThan(0);
    expect(threat.seat.N.pAllRed).toBe(0);
    expect(threat.seat.W.pAllRed).toBe(0);
  });

  it('收齐 13 张红桃时全红为 1，且满贯不超过全红', () => {
    const hearts = Array.from({ length: 13 }, (_, rank) => getCard(2, rank));
    const obs = observation({
      collected: {
        S: [],
        E: [PIG, SHEEP, TRANSFORMER, ...hearts],
        N: [],
        W: [],
      },
    });
    const { threat } = threatFor(obs);
    expect(threat.seat.E.pAllRed).toBe(1);
    expect(threat.seat.E.pGrandSlam).toBeLessThanOrEqual(threat.seat.E.pAllRed);
    expect(threat.seat.E.pGrandSlam).toBeCloseTo(1, 5);
  });

  it('猪已收时归属概率变为 0/1', () => {
    const obs = observation({
      collected: { S: [], E: [PIG], N: [], W: [] },
    });
    const { threat } = threatFor(obs);
    expect(threat.seat.E.pPig).toBeCloseTo(1, 5);
    expect(threat.seat.S.pPig).toBe(0);
  });

  it('当前墩从北家领出时，后续玩家顺序按循环顺序推导，南家仍可能赢墩', () => {
    const spadeTwo = getCard(3, 0);
    const spadeThree = getCard(3, 1);
    const spadeAce = getCard(3, 12);
    const obs = observation({
      ownHand: [spadeAce],
      handSizes: { S: 1, E: 13, N: 13, W: 13 },
      currentTrick: {
        leader: 'N',
        plays: [play('N', spadeTwo), play('W', spadeThree)],
        leadSuit: 3,
        isFirstLed: false,
        isLastToPlay: false,
      },
    });

    const { knowledge } = threatFor(obs);
    const pWin = estimateTrickWinnerProbabilities(obs.currentTrick.plays, knowledge);

    // 西家已出牌，后面还应轮到南家、东家；不能因为 ORDER 截断而漏掉南家。
    expect(pWin.S).toBeGreaterThan(0);
    expect(pWin.W).toBeLessThan(1);
  });

  it('估计自己的赢墩概率时，不把自己的大牌重复抵扣对手的大牌', () => {
    const spadeAce = getCard(3, 12);
    const spadeKing = getCard(3, 11);
    const spadeJack = getCard(3, 9);
    const obs = observation({
      ownHand: [spadeAce, spadeKing, spadeJack],
      handSizes: { S: 3, E: 13, N: 13, W: 13 },
    });

    const { knowledge } = threatFor(obs);
    const probabilities = estimateCollectionProbabilities(spadeJack, knowledge);

    // 外面只剩 ♠Q 比 ♠J 大，胜率不应接近 1。
    expect(probabilities.S).toBeLessThan(0.9);
    expect(probabilities.S).toBeGreaterThan(0.5);
  });

  it('搭档收变且小计为负时，触发变压器保护模式', () => {
    const obs = observation({
      collected: {
        S: [],
        E: [],
        N: [TRANSFORMER, getCard(2, 11), getCard(2, 10)],
        W: [],
      },
      ownHand: [getCard(2, 0)],
    });
    const { threat } = threatFor(obs);
    expect(threat.seat.N.pTransformerNegative).toBeGreaterThan(0.4);
    expect(threat.modes).toContain('protect-transformer');
  });
});

describe('出牌概率层：团队配合与破坏', () => {
  it('搭档收变且本墩红桃为负时，自己用大红桃吃入保护搭档', () => {
    const heartTen = getCard(2, 8);
    const heartKing = getCard(2, 11);
    const heartThree = getCard(2, 1);
    const heartAce = getCard(2, 12);
    const heartTwo = getCard(2, 0);

    const obs = observation({
      collected: {
        S: [],
        E: [],
        N: [TRANSFORMER, getCard(2, 9), getCard(2, 10)],
        W: [],
      },
      ownHand: [heartAce, heartTwo],
      currentTrick: {
        leader: 'E',
        plays: [play('E', heartTen), play('N', heartKing), play('W', heartThree)],
        leadSuit: 2,
        isFirstLed: false,
        isLastToPlay: true,
      },
      legalCards: [heartAce, heartTwo],
      handSizes: { S: 2, E: 13, N: 13, W: 13 },
    });

    const { knowledge, threat } = threatFor(obs);
    expect(threat.modes).toContain('protect-transformer');
    expect(scoreCandidate(heartAce, obs, knowledge, threat)).toBeGreaterThan(
      scoreCandidate(heartTwo, obs, knowledge, threat),
    );
    expect(choosePlay(obs)).toBe(heartAce);
  });

  it('搭档小计为负、自己小计为正时，用更大梅花接走搭档的变压器', () => {
    // 复现：南家先收两轮红桃负分后打出 ♣10，北家持 ♣J 且自身小计为正，
    // 旧评分按固定 +62/-125 混合负向概率，把“自己收下正向变压器”也算成
    // 负价值，于是放任搭档收下负向变压器。这里要求用 ♣J 接手。
    const clubTen = getCard(0, 8);
    const clubSeven = getCard(0, 5);
    const clubJack = getCard(0, 9);
    const clubTwo = getCard(0, 0);
    const clubSix = getCard(0, 4);

    const obs = observation({
      self: 'E',
      partner: 'W',
      team: 'B',
      opponentTeam: 'A',
      ownHand: [
        getCard(0, 7),
        getCard(3, 7),
        clubJack,
        clubTwo,
        getCard(2, 4),
        clubSix,
        getCard(1, 11),
        getCard(3, 1),
        getCard(2, 5),
        getCard(2, 2),
      ],
      ownOriginalHand: [
        getCard(1, 4),
        getCard(0, 7),
        getCard(3, 7),
        clubJack,
        clubTwo,
        getCard(2, 4),
        clubSix,
        getCard(1, 11),
        getCard(3, 1),
        getCard(2, 1),
        getCard(3, 3),
        getCard(2, 5),
        getCard(2, 2),
      ],
      handSizes: { S: 9, E: 10, N: 10, W: 9 },
      currentTrick: {
        leader: 'W',
        plays: [play('W', clubTen), play('S', clubSeven)],
        leadSuit: 0,
        isFirstLed: true,
        isLastToPlay: false,
      },
      trickHistory: [
        {
          leader: 'E',
          plays: [
            play('E', getCard(3, 3)),
            play('N', getCard(3, 2)),
            play('W', getCard(3, 0)),
            play('S', getCard(3, 6)),
          ],
          winner: 'S',
          points: 0,
          firstLedSuit: 3,
          isFirstLed: true,
        },
        {
          leader: 'S',
          plays: [
            play('S', getCard(2, 5)),
            play('E', getCard(2, 1)),
            play('N', getCard(2, 6)),
            play('W', getCard(2, 2)),
          ],
          winner: 'N',
          points: -30,
          firstLedSuit: 2,
          isFirstLed: true,
        },
        {
          leader: 'N',
          plays: [
            play('N', getCard(1, 5)),
            play('W', getCard(1, 8)),
            play('S', getCard(1, 1)),
            play('E', getCard(1, 4)),
          ],
          winner: 'W',
          points: 0,
          firstLedSuit: 1,
          isFirstLed: true,
        },
      ],
      collected: {
        S: [getCard(3, 3), getCard(3, 2), getCard(3, 0), getCard(3, 6)],
        E: [],
        N: [getCard(2, 5), getCard(2, 1), getCard(2, 6), getCard(2, 2)],
        W: [getCard(1, 5), getCard(1, 8), getCard(1, 1), getCard(1, 4)],
      },
      legalCards: [getCard(0, 7), clubJack, clubTwo, clubSix],
    });

    const { knowledge, threat } = threatFor(obs);
    expect(threat.seat.W.subtotalEstimate).toBeLessThan(0);
    expect(threat.seat.E.subtotalEstimate).toBeGreaterThan(0);
    expect(choosePlay(obs)).toBe(clubJack);
    expect(scoreCandidate(clubJack, obs, knowledge, threat)).toBeGreaterThan(
      scoreCandidate(clubTwo, obs, knowledge, threat),
    );
    // 变压器本身按“收牌者期望小计 × 倍率”计价：正小计接手是收益，
    // 负小计接手是损失。
    expect(cardThreatValue(TRANSFORMER, 'E', obs, knowledge, threat)).toBeGreaterThan(0);
    expect(cardThreatValue(TRANSFORMER, 'W', obs, knowledge, threat)).toBeLessThan(0);
  });

  it('敌方任意一家接近满贯时，愿意用大红桃破红', () => {
    const heartTen = getCard(2, 8);
    const heartTwo = getCard(2, 0);
    const heartThree = getCard(2, 1);
    const heartAce = getCard(2, 12);
    const heartFour = getCard(2, 2);

    const obs = observation({
      ownHand: [heartAce, heartFour],
      currentTrick: {
        leader: 'E',
        plays: [play('E', heartTen), play('N', heartTwo), play('W', heartThree)],
        leadSuit: 2,
        isFirstLed: false,
        isLastToPlay: true,
      },
      legalCards: [heartAce, heartFour],
      handSizes: { S: 2, E: 1, N: 13, W: 13 },
    });

    const { knowledge, threat } = threatFor(obs);
    // 概率层已从公开信息给出估计；这里直接抬高敌方满贯威胁，
    // 验证“破满贯”模式下评分确实愿意用大红桃吃入。
    threat.seat.E.pAllRed = 0.6;
    threat.seat.E.pGrandSlam = 0.6;
    threat.opp.pAllRedAny = 0.6;
    threat.opp.pGrandSlamAny = 0.6;
    threat.modes = ['break-opp-slam', 'break-opp-allred'];

    expect(scoreCandidate(heartAce, obs, knowledge, threat)).toBeGreaterThan(
      scoreCandidate(heartFour, obs, knowledge, threat),
    );
  });

  it('搭档接近全红/满贯时，优先把大红桃喂给搭档而不是抢墩', () => {
    const partnerHearts = Array.from({ length: 8 }, (_, rank) => getCard(2, rank));
    const heartQueen = getCard(2, 10);
    const heartTen = getCard(2, 8);

    const obs = observation({
      collected: {
        S: [],
        E: [],
        N: [PIG, SHEEP, TRANSFORMER, ...partnerHearts],
        W: [],
      },
      ownHand: [heartQueen, heartTen],
      currentTrick: {
        leader: 'E',
        plays: [play('E', getCard(2, 11)), play('N', getCard(2, 12)), play('W', getCard(2, 9))],
        leadSuit: 2,
        isFirstLed: false,
        isLastToPlay: true,
      },
      legalCards: [heartQueen, heartTen],
      handSizes: { S: 2, E: 13, N: 1, W: 13 },
    });

    const { knowledge, threat } = threatFor(obs);
    expect(threat.modes).toContain('partner-allred');
    expect(threat.modes).toContain('partner-slam');
    expect(scoreCandidate(heartQueen, obs, knowledge, threat)).toBeGreaterThan(
      scoreCandidate(heartTen, obs, knowledge, threat),
    );
    expect(choosePlay(obs)).toBe(heartQueen);
  });

  it('搭档冲满贯时，同一花色后几轮不盖搭档的牌，避免敌方缺门垫来关键牌', () => {
    const clubAce = getCard(0, 12);
    const clubTwo = getCard(0, 0);
    const partnerClubKing = getCard(0, 11);
    const completedClubTrick: Trick = {
      leader: 'W',
      plays: [
        play('W', getCard(0, 3)),
        play('N', getCard(0, 4)),
        play('E', getCard(0, 5)),
        play('S', getCard(0, 6)),
      ],
      winner: 'N',
      points: 0,
      firstLedSuit: 0,
      isFirstLed: false,
    };

    const obs = observation({
      ownHand: [clubAce, clubTwo],
      ownOriginalHand: [clubAce, clubTwo],
      legalCards: [clubAce, clubTwo],
      handSizes: { S: 2, E: 8, N: 8, W: 8 },
      collected: {
        S: [],
        E: [],
        N: completedClubTrick.plays.map((item) => item.card),
        W: [],
      },
      trickHistory: [completedClubTrick],
      currentTrick: {
        leader: 'W',
        plays: [
          play('W', getCard(0, 7)),
          play('N', partnerClubKing),
          play('E', getCard(0, 8)),
        ],
        leadSuit: 0,
        isFirstLed: false,
        isLastToPlay: true,
      },
    });

    const { knowledge, threat } = threatFor(obs);
    threat.seat.N.pAllRed = 0.6;
    threat.seat.N.pGrandSlam = 0.6;
    threat.modes = ['partner-slam', 'partner-allred'];

    const overtake = scoreCandidateBreakdown(clubAce, obs, knowledge, threat);
    const defer = scoreCandidateBreakdown(clubTwo, obs, knowledge, threat);
    // ♣A 会盖过搭档的 ♣K；后几轮敌方可能已经缺门，正好把关键牌垫给自己。
    expect(overtake.partnerValue).toBeLessThan(defer.partnerValue);
  });

  it('已收两轮红桃且外面只剩大牌时，连续领红桃收尾而不是改领旁门', () => {
    // 北家亮过 ♥A 且已收下包含 ♥A 的两轮红桃；手里剩 ♥9/♥10/♥J，
    // 外面只剩 ♥Q/♥K。此时单张红桃的即时赢墩概率不高，但必须连续收。
    const collectedHearts = [
      HEART_A,
      ...Array.from({ length: 7 }, (_, rank) => getCard(2, rank)),
    ];
    const heartNine = getCard(2, 7);
    const heartTen = getCard(2, 8);
    const heartJack = getCard(2, 9);
    const spadeTwo = getCard(3, 0);
    const clubTwo = getCard(0, 0);
    const diamondTwo = getCard(1, 0);

    const obs = observation({
      self: 'N',
      partner: 'S',
      team: 'A',
      opponentTeam: 'B',
      ownHand: [heartNine, heartTen, heartJack, spadeTwo, clubTwo, diamondTwo],
      ownOriginalHand: [heartNine, heartTen, heartJack, spadeTwo, clubTwo, diamondTwo],
      handSizes: { N: 6, S: 12, E: 13, W: 13 },
      collected: { S: [], E: [], N: collectedHearts, W: [] },
      litCards: [HEART_A],
      litBy: { [HEART_A]: 'N' },
      currentTrick: {
        leader: 'N',
        plays: [],
        leadSuit: null,
        isFirstLed: false,
        isLastToPlay: false,
      },
      legalCards: [heartNine, heartTen, heartJack, spadeTwo, clubTwo, diamondTwo],
    });
    const { knowledge, threat } = threatFor(obs);

    // 外面只剩 ♥Q/♥K，单张 ♥9/♥10/♥J 的即时赢墩概率不高；
    // 但此时改领旁门会让外面的红桃被垫走，必须先连续领红桃。
    expect(threat.modes).toContain('own-allred');
    expect(getSuit(choosePlay(obs))).toBe(2);
  });

  it('两轮红桃中有一轮只有三张时，也按“两轮”继续领红桃收尾', () => {
    // 第一轮 4 张红桃、第二轮有人缺门只跟了 3 张，北共收 7 张红桃。
    // 此时 confirmed.hearts 不足 8，但北确实已经赢下两墩红桃领出，仍应继续收。
    const collectedHearts = [
      HEART_A,
      ...Array.from({ length: 6 }, (_, rank) => getCard(2, rank)),
    ];
    const heartEight = getCard(2, 6);
    const heartNine = getCard(2, 7);
    const heartTen = getCard(2, 8);
    const heartJack = getCard(2, 9);
    const spadeTwo = getCard(3, 0);
    const clubTwo = getCard(0, 0);
    const diamondTwo = getCard(1, 0);

    const firstHeartTrick: Trick = {
      leader: 'N',
      plays: [
        play('N', HEART_A),
        play('E', getCard(2, 0)),
        play('S', getCard(2, 1)),
        play('W', getCard(2, 2)),
      ],
      winner: 'N',
      points: 0,
      firstLedSuit: 2,
      isFirstLed: false,
    };
    const secondHeartTrick: Trick = {
      leader: 'N',
      plays: [
        play('N', getCard(2, 3)),
        play('E', getCard(2, 4)),
        play('S', getCard(2, 5)),
        play('W', getCard(0, 0)),
      ],
      winner: 'N',
      points: 0,
      firstLedSuit: 2,
      isFirstLed: false,
    };

    const obs = observation({
      self: 'N',
      partner: 'S',
      team: 'A',
      opponentTeam: 'B',
      ownHand: [heartEight, heartNine, heartTen, heartJack, spadeTwo, clubTwo, diamondTwo],
      ownOriginalHand: [
        heartEight,
        heartNine,
        heartTen,
        heartJack,
        spadeTwo,
        clubTwo,
        diamondTwo,
      ],
      handSizes: { N: 7, S: 11, E: 12, W: 11 },
      collected: { S: [], E: [], N: collectedHearts, W: [] },
      litCards: [HEART_A],
      litBy: { [HEART_A]: 'N' },
      trickHistory: [firstHeartTrick, secondHeartTrick],
      currentTrick: {
        leader: 'N',
        plays: [],
        leadSuit: null,
        isFirstLed: false,
        isLastToPlay: false,
      },
      legalCards: [
        heartEight,
        heartNine,
        heartTen,
        heartJack,
        spadeTwo,
        clubTwo,
        diamondTwo,
      ],
    });

    expect(buildPublicKnowledge(obs).confirmed.N.hearts).toBe(7);
    expect(getSuit(choosePlay(obs))).toBe(2);
  });

  it('南领 ♦Q、北持 ♦K872 时跟中间张，不先打 ♦2', () => {
    const diamondQueen = getCard(1, 10);
    const diamondKing = getCard(1, 11);
    const diamondEight = getCard(1, 6);
    const diamondSeven = getCard(1, 5);
    const diamondTwo = getCard(1, 0);
    const ownHand = [
      diamondKing,
      diamondEight,
      diamondSeven,
      diamondTwo,
      getCard(3, 0),
      getCard(3, 1),
      getCard(3, 2),
      getCard(0, 0),
      getCard(0, 1),
      getCard(0, 2),
      getCard(2, 0),
      getCard(2, 1),
      getCard(2, 2),
    ];
    const obs = observation({
      self: 'N',
      partner: 'S',
      ownHand,
      ownOriginalHand: [...ownHand],
      handSizes: { N: 13, S: 12, E: 13, W: 13 },
      currentTrick: {
        leader: 'S',
        plays: [play('S', diamondQueen)],
        leadSuit: 1,
        isFirstLed: false,
        isLastToPlay: false,
      },
      legalCards: [diamondKing, diamondEight, diamondSeven, diamondTwo],
    });
    const chosen = choosePlay(obs);
    expect([diamondEight, diamondSeven]).toContain(chosen);
    expect(chosen).not.toBe(diamondTwo);
    expect(recommendPlay(obs).reasons.join('；')).toContain('跟牌先出中间张');
  });

  it('敌方三张关键牌全收且红桃过半时，即使概率不高也按满贯/全红破坏处理', () => {
    const collectedHearts = Array.from({ length: 8 }, (_, rank) => getCard(2, rank));
    const heartTen = getCard(2, 8);
    const heartAce = getCard(2, 12);

    const obs = observation({
      collected: {
        S: [],
        E: [PIG, SHEEP, TRANSFORMER, ...collectedHearts],
        N: [],
        W: [],
      },
      ownHand: [heartAce, heartTen],
      currentTrick: {
        leader: 'E',
        plays: [play('E', getCard(2, 11)), play('N', getCard(2, 10)), play('W', getCard(2, 9))],
        leadSuit: 2,
        isFirstLed: false,
        isLastToPlay: true,
      },
      legalCards: [heartAce, heartTen],
      handSizes: { S: 2, E: 5, N: 13, W: 13 },
    });

    const { knowledge, threat } = threatFor(obs);
    expect(threat.opp.maxGrandSlamProgress).toBe(1);
    expect(threat.opp.maxAllRedProgress).toBeCloseTo(8 / 13, 5);
    expect(threat.modes).toContain('break-opp-slam');
    expect(threat.modes).toContain('break-opp-allred');
    expect(scoreCandidate(heartAce, obs, knowledge, threat)).toBeGreaterThan(
      scoreCandidate(heartTen, obs, knowledge, threat),
    );
    expect(choosePlay(obs)).toBe(heartAce);
  });
});

describe('猪的归属：保护持变压器的搭档', () => {
  const spadeAce = getCard(3, 12);
  const spadeNine = getCard(3, 7);
  const clubTwo = getCard(0, 0);
  const clubThree = getCard(0, 1);
  const partnerTransformers = {
    S: [] as number[],
    E: [TRANSFORMER, SHEEP, getCard(2, 11), getCard(2, 10)],
    N: [] as number[],
    W: [] as number[],
  };

  it('搭档小计为正、但一收猪就转负时，条件化负向概率仍然很高', () => {
    const obs = observation({
      self: 'W',
      partner: 'E',
      team: 'B',
      opponentTeam: 'A',
      ownHand: [spadeAce, spadeNine, clubTwo, clubThree],
      ownOriginalHand: [spadeAce, spadeNine, clubTwo, clubThree],
      handSizes: { S: 9, E: 9, N: 9, W: 4 },
      collected: partnerTransformers,
      litCards: [TRANSFORMER, SHEEP],
      litBy: { [TRANSFORMER]: 'E', [SHEEP]: 'E' },
    });
    const { knowledge, threat } = threatFor(obs);

    // 当前小计为正，普通负向概率不高；但猪一旦落到搭档手里就会压低小计。
    expect(threat.seat.E.pTransformerNegative).toBeLessThan(0.35);
    expect(
      conditionalTransformerNegative('E', PIG, knowledge, threat.seat),
    ).toBeGreaterThan(0.4);
  });

  it('搭档已收变压器且当前小计为正时，仍用 ♠A 接走亮猪', () => {
    const ownHand = [spadeAce, spadeNine, clubTwo, clubThree];
    const obs = observation({
      self: 'W',
      partner: 'E',
      team: 'B',
      opponentTeam: 'A',
      ownHand,
      ownOriginalHand: [...ownHand],
      handSizes: { S: 9, E: 9, N: 9, W: 4 },
      collected: partnerTransformers,
      litCards: [TRANSFORMER, PIG, SHEEP],
      litBy: { [TRANSFORMER]: 'E', [PIG]: 'E', [SHEEP]: 'E' },
      currentTrick: {
        leader: 'E',
        plays: [play('E', PIG), play('N', getCard(3, 1))],
        leadSuit: 3,
        isFirstLed: false,
        isLastToPlay: false,
      },
      legalCards: [spadeAce, spadeNine],
    });
    const { knowledge, threat } = threatFor(obs);

    expect(threat.seat.E.pTransformerNegative).toBeLessThan(0.35);
    // 条件化猪风险应让保护模式启动。
    expect(threat.modes).toContain('protect-transformer');
    expect(scoreCandidate(spadeAce, obs, knowledge, threat)).toBeGreaterThan(
      scoreCandidate(spadeNine, obs, knowledge, threat),
    );
    expect(choosePlay(obs)).toBe(spadeAce);
  });

  it('搭档持亮变且很可能持猪时，不在旁门垫掉最后一张 ♠K', () => {
    const spadeKing = getCard(3, 11);
    const ownHand = [
      spadeKing,
      getCard(2, 0),
      getCard(2, 1),
      getCard(2, 2),
      getCard(2, 3),
      getCard(2, 4),
    ];
    const obs = observation({
      self: 'N',
      partner: 'S',
      team: 'A',
      opponentTeam: 'B',
      ownHand,
      ownOriginalHand: [...ownHand],
      handSizes: { S: 6, E: 6, N: 6, W: 6 },
      collected: {
        S: [TRANSFORMER, HEART_A, getCard(2, 11), getCard(2, 10), getCard(2, 9)],
        E: [],
        N: [],
        W: [],
      },
      litCards: [TRANSFORMER, PIG, SHEEP],
      litBy: { [TRANSFORMER]: 'S', [PIG]: 'S', [SHEEP]: 'S' },
      currentTrick: {
        leader: 'E',
        plays: [play('E', getCard(0, 0)), play('S', getCard(0, 1))],
        leadSuit: 0,
        isFirstLed: false,
        isLastToPlay: false,
      },
      legalCards: [...ownHand],
    });

    expect(choosePlay(obs)).not.toBe(spadeKing);
  });

  it('搭档领黑桃时，先跟小黑桃保留 ♠K 等搭档的猪出现', () => {
    const spadeKing = getCard(3, 11);
    const spadeFour = getCard(3, 2);
    const partnerSpadeTwo = getCard(3, 0);
    const ownHand = [
      spadeKing,
      spadeFour,
      getCard(2, 0),
      getCard(2, 1),
      getCard(2, 2),
      getCard(2, 3),
    ];
    const obs = observation({
      self: 'N',
      partner: 'S',
      team: 'A',
      opponentTeam: 'B',
      ownHand,
      ownOriginalHand: [...ownHand],
      handSizes: { S: 6, E: 6, N: 6, W: 6 },
      collected: {
        S: [TRANSFORMER, HEART_A, getCard(2, 11), getCard(2, 10), getCard(2, 9)],
        E: [],
        N: [],
        W: [],
      },
      litCards: [TRANSFORMER, PIG, SHEEP],
      litBy: { [TRANSFORMER]: 'S', [PIG]: 'S', [SHEEP]: 'S' },
      currentTrick: {
        leader: 'S',
        plays: [play('S', partnerSpadeTwo)],
        leadSuit: 3,
        isFirstLed: false,
        isLastToPlay: false,
      },
      legalCards: [spadeKing, spadeFour],
    });
    const { knowledge, threat } = threatFor(obs);

    // 猪尚未出现：跟小黑桃，保留 ♠K 到搭档被迫出 ♠Q 的那一墩。
    expect(scoreCandidate(spadeFour, obs, knowledge, threat)).toBeGreaterThan(
      scoreCandidate(spadeKing, obs, knowledge, threat),
    );
    expect(choosePlay(obs)).toBe(spadeFour);
  });

  it('搭档持亮变且很可能持猪时，主动领 ♠K 给搭档制造垫猪机会', () => {
    const spadeKing = getCard(3, 11);
    const ownHand = [
      spadeKing,
      getCard(2, 0),
      getCard(2, 1),
      getCard(2, 2),
      getCard(2, 3),
      getCard(2, 4),
    ];
    const obs = observation({
      self: 'N',
      partner: 'S',
      team: 'A',
      opponentTeam: 'B',
      ownHand,
      ownOriginalHand: [...ownHand],
      handSizes: { S: 6, E: 6, N: 6, W: 6 },
      collected: {
        S: [TRANSFORMER, HEART_A, getCard(2, 11), getCard(2, 10), getCard(2, 9)],
        E: [],
        N: [],
        W: [],
      },
      litCards: [TRANSFORMER, PIG, SHEEP],
      litBy: { [TRANSFORMER]: 'S', [PIG]: 'S', [SHEEP]: 'S' },
      currentTrick: {
        leader: 'N',
        plays: [],
        leadSuit: null,
        isFirstLed: false,
        isLastToPlay: false,
      },
      legalCards: [...ownHand],
    });

    expect(choosePlay(obs)).toBe(spadeKing);
  });

  it('搭档已收负向变压器时，不主动把亮猪领给搭档', () => {
    const ownHand = [PIG, getCard(3, 12), clubTwo, clubThree];
    const obs = observation({
      self: 'N',
      partner: 'S',
      team: 'A',
      opponentTeam: 'B',
      ownHand,
      ownOriginalHand: [...ownHand],
      handSizes: { S: 9, E: 9, N: 4, W: 9 },
      collected: {
        S: [TRANSFORMER, getCard(2, 11), getCard(2, 10)],
        E: [],
        N: [],
        W: [],
      },
      litCards: [TRANSFORMER, PIG],
      litBy: { [TRANSFORMER]: 'S', [PIG]: 'N' },
      legalCards: [...ownHand],
    });
    const { knowledge, threat } = threatFor(obs);

    expect(threat.seat.S.pTransformerNegative).toBeGreaterThan(0.4);
    expect(scoreCandidate(PIG, obs, knowledge, threat)).toBeLessThan(
      scoreCandidate(clubTwo, obs, knowledge, threat),
    );
    expect(choosePlay(obs)).not.toBe(PIG);
  });
});

describe('出牌概率层：残局留牌原则', () => {
  const bigHearts = [getCard(2, 12), getCard(2, 11), getCard(2, 10), getCard(2, 9)];

  it('只剩羊和变压器时，尽量保留大牌，先出小牌', () => {
    const diamondAce = getCard(1, 12);
    const clubTwo = getCard(0, 0);
    const obs = observation({
      collected: {
        S: [],
        E: [PIG, ...bigHearts],
        N: [],
        W: [],
      },
      ownHand: [diamondAce, clubTwo],
      legalCards: [diamondAce, clubTwo],
      handSizes: { S: 2, E: 0, N: 13, W: 13 },
      litCards: [SHEEP, TRANSFORMER],
      litBy: { [SHEEP]: 'W', [TRANSFORMER]: 'N' },
    });

    const { knowledge, threat } = threatFor(obs);
    expect(threat.remaining.highValueEndgame).toBe(true);
    expect(endgameRetentionScore(diamondAce, knowledge, threat, 0, true)).toBeLessThan(
      endgameRetentionScore(clubTwo, knowledge, threat, 0, true),
    );
    expect(choosePlay(obs)).toBe(clubTwo);
  });

  it('只剩亮猪和负向变压器时，尽量留小牌，优先脱手大牌', () => {
    const spadeAce = getCard(3, 12);
    const heartTwo = getCard(2, 0);
    const obs = observation({
      collected: {
        S: [],
        E: [...bigHearts],
        N: [],
        W: [],
      },
      ownHand: [spadeAce, heartTwo],
      legalCards: [spadeAce, heartTwo],
      handSizes: { S: 2, E: 0, N: 13, W: 13 },
      litCards: [PIG, TRANSFORMER],
      litBy: { [PIG]: 'W', [TRANSFORMER]: 'N' },
    });

    const { knowledge, threat } = threatFor(obs);
    expect(threat.remaining.highRiskEndgame).toBe(true);
    expect(endgameRetentionScore(spadeAce, knowledge, threat, 0, false)).toBeGreaterThan(
      endgameRetentionScore(heartTwo, knowledge, threat, 0, false),
    );
    expect(choosePlay(obs)).toBe(spadeAce);
  });

  it('残局分析能区分正分目标与负值风险', () => {
    const obs = observation({
      collected: {
        S: [],
        E: [PIG, ...bigHearts],
        N: [],
        W: [],
      },
      litCards: [SHEEP],
      litBy: { [SHEEP]: 'W' },
    });
    const { knowledge } = threatFor(obs);
    const remaining = analyzeRemainingCards(knowledge);
    expect(remaining.sheepRemaining).toBe(true);
    expect(remaining.pigRemaining).toBe(false);
    expect(remaining.positiveTargetsValue).toBeGreaterThan(0);
    expect(remaining.negativeRiskValue).toBe(0);
  });

  it('开局与中局不提前套用残局留牌原则', () => {
    const spadeAce = getCard(3, 12);
    const heartTwo = getCard(2, 0);
    const fillers = Array.from({ length: 11 }, (_, index) => getCard(0, index));
    const ownHand = [spadeAce, heartTwo, ...fillers];
    const obs = observation({
      collected: {
        S: [],
        E: [...bigHearts],
        N: [],
        W: [],
      },
      ownHand,
      ownOriginalHand: [...ownHand],
      legalCards: [...ownHand],
      handSizes: { S: 13, E: 9, N: 13, W: 13 },
      litCards: [PIG, TRANSFORMER],
      litBy: { [PIG]: 'W', [TRANSFORMER]: 'N' },
    });

    const { knowledge, threat } = threatFor(obs);
    expect(threat.remaining.highRiskEndgame).toBe(true);
    // 开局还有多墩，不应因为“高风险残局”就把大牌当成必须先脱手的牌。
    expect(endgameRetentionScore(spadeAce, knowledge, threat, 0, false)).toBe(0);
    expect(endgameRetentionScore(heartTwo, knowledge, threat, 0, false)).toBe(0);
  });
});

describe('残局垫牌：场上最大小牌也会收猪，应优先垫掉', () => {
  /**
   * 北家已收变压器，东家已收羊；猪仍在场（西家亮猪）。
   * 北家手里只剩 ♥2、♥3、♦5，且 ♦6~♦A 都已打出，♦5 是场上最大方块。
   *
   * 西家连打黑桃时，北家缺门必须垫牌。♦5 虽然点数小，但它是方块最大张：
   * 留在手里，之后一旦被迫领出方块，缺门的东/西就会把猪垫给北家。
   * ♥2、♥3 才是真正安全的输张，应该保留；♦5 必须优先垫掉。
   */
  function masterDiamondDiscardObservation(seed = 987654321): PlayObservation {
    const ownHand = [
      getCard(2, 0), // ♥2
      getCard(2, 1), // ♥3
      getCard(1, 3), // ♦5
    ];
    return observation({
      self: 'N',
      partner: 'S',
      team: 'A',
      opponentTeam: 'B',
      ownHand,
      ownOriginalHand: [...ownHand],
      legalCards: [...ownHand],
      handSizes: { S: 8, E: 8, N: 3, W: 8 },
      collected: {
        S: [getCard(1, 7), getCard(1, 8), getCard(1, 10), getCard(1, 11)],
        E: [
          getCard(1, 4),
          SHEEP,
          getCard(1, 5),
          getCard(1, 6),
          getCard(3, 2),
          getCard(3, 3),
          getCard(3, 4),
          getCard(1, 12),
        ],
        N: [getCard(0, 0), getCard(0, 1), getCard(0, 2), TRANSFORMER],
        W: [],
      },
      litCards: [PIG],
      litBy: { [PIG]: 'W' },
      trickHistory: [
        {
          leader: 'S',
          plays: [
            play('S', getCard(1, 4)), // ♦6
            play('E', SHEEP), // ♦J，羊
            play('N', getCard(1, 5)), // ♦7
            play('W', getCard(1, 6)), // ♦8
          ],
          winner: 'E',
          points: 0,
          firstLedSuit: 1,
          isFirstLed: false,
        },
        {
          leader: 'W',
          plays: [
            play('W', getCard(0, 0)), // ♣2
            play('S', getCard(0, 2)), // ♣4
            play('E', getCard(0, 1)), // ♣3
            play('N', TRANSFORMER), // ♣10，变压器
          ],
          winner: 'N',
          points: 0,
          firstLedSuit: 0,
          isFirstLed: false,
        },
        {
          leader: 'E',
          plays: [
            play('E', getCard(1, 7)), // ♦9
            play('N', getCard(1, 8)), // ♦10
            play('W', getCard(1, 10)), // ♦Q
            play('S', getCard(1, 11)), // ♦K
          ],
          winner: 'S',
          points: 0,
          firstLedSuit: 1,
          isFirstLed: false,
        },
        {
          leader: 'W',
          plays: [
            play('W', getCard(3, 2)), // ♠4
            play('S', getCard(3, 3)), // ♠5
            play('E', getCard(3, 4)), // ♠6
            play('N', getCard(1, 12)), // ♦A，北家缺黑桃垫牌
          ],
          winner: 'E',
          points: 0,
          firstLedSuit: 3,
          isFirstLed: false,
        },
      ],
      currentTrick: {
        leader: 'W',
        plays: [
          play('W', getCard(3, 11)), // ♠K
          play('S', getCard(3, 0)), // ♠2
          play('E', getCard(3, 1)), // ♠3
        ],
        leadSuit: 3,
        isFirstLed: false,
        isLastToPlay: true,
      },
      samplingSeed: seed,
    });
  }

  it('♦5 是场上最大方块且猪仍在场时，垫 ♦5 而不是安全的小红桃', () => {
    const obs = masterDiamondDiscardObservation();
    const { knowledge, threat } = threatFor(obs);
    const diamondFive = getCard(1, 3);

    expect(threat.remaining.highRiskEndgame).toBe(true);
    expect(threat.remaining.pigRemaining).toBe(true);
    expect(isSuitMaster(diamondFive, knowledge)).toBe(true);
    expect(isSuitMaster(getCard(2, 0), knowledge)).toBe(false);
    expect(isSuitMaster(getCard(2, 1), knowledge)).toBe(false);

    expect(
      endgameRetentionScore(diamondFive, knowledge, threat, 0, false),
    ).toBeGreaterThan(
      endgameRetentionScore(getCard(2, 0), knowledge, threat, 0, false),
    );
    expect(choosePlay(obs)).toBe(diamondFive);
  });

  it('固定种子之外也不会因为抖动改垫红桃', () => {
    const diamondFive = getCard(1, 3);
    for (let seed = 1; seed <= 20; seed += 1) {
      expect(choosePlay(masterDiamondDiscardObservation(seed))).toBe(diamondFive);
    }
  });

  it('小方块不是场上最大张时，不套用“必赢张优先脱手”', () => {
    const diamondFive = getCard(1, 3);
    const heartTwo = getCard(2, 0);
    const obs = observation({
      ownHand: [diamondFive, heartTwo],
      legalCards: [diamondFive, heartTwo],
      handSizes: { S: 2, E: 2, N: 2, W: 2 },
      collected: { S: [], E: [SHEEP, TRANSFORMER], N: [], W: [] },
      litCards: [PIG],
      litBy: { [PIG]: 'W' },
    });
    const { knowledge, threat } = threatFor(obs);

    expect(threat.remaining.highRiskEndgame).toBe(true);
    expect(isSuitMaster(diamondFive, knowledge)).toBe(false);
    expect(endgameRetentionScore(diamondFive, knowledge, threat, 0, false)).toBe(
      endgameRetentionScore(heartTwo, knowledge, threat, 0, false),
    );
  });
});

describe('残局读牌：关键张位置、花色与主要矛盾', () => {
  const bigHearts = [getCard(2, 12), getCard(2, 11), getCard(2, 10), getCard(2, 9)];

  it('正分残局：羊已知在对手手里并进入当前墩时，用同花色最大张压住', () => {
    const diamondAce = getCard(1, 12);
    const diamondTwo = getCard(1, 0);
    const obs = observation({
      collected: {
        S: [TRANSFORMER, ...bigHearts],
        E: [],
        N: [],
        W: [PIG],
      },
      ownHand: [diamondAce, diamondTwo],
      ownOriginalHand: [diamondAce, diamondTwo],
      legalCards: [diamondAce, diamondTwo],
      handSizes: { S: 2, E: 2, N: 2, W: 2 },
      litCards: [SHEEP],
      litBy: { [SHEEP]: 'E' },
      currentTrick: {
        leader: 'E',
        plays: [
          play('E', SHEEP),
          play('N', getCard(1, 3)),
          play('W', getCard(1, 2)),
        ],
        leadSuit: 1,
        isFirstLed: false,
        isLastToPlay: true,
      },
    });
    const { knowledge, threat } = threatFor(obs);
    const read = readEndgame(obs, knowledge, threat);

    expect(read.lateGame).toBe(true);
    expect(read.intent).toBe('collect-positive');
    const sheepLocation = read.keyLocations.find((item) => item.card === SHEEP);
    expect(sheepLocation?.knownHolder).toBe('E');
    expect(sheepLocation?.topHolder).toBe('E');
    expect(sheepLocation?.topProbability).toBe(1);
    expect(read.suitShape.voidProbability.E[1]).toBeGreaterThanOrEqual(0);

    const aceWin = estimateTrickWinnerProbabilities(
      [...obs.currentTrick.plays, play('S', diamondAce)],
      knowledge,
    );
    const twoWin = estimateTrickWinnerProbabilities(
      [...obs.currentTrick.plays, play('S', diamondTwo)],
      knowledge,
    );
    expect(
      endgamePrincipalValue(diamondAce, obs, knowledge, threat, aceWin, 200, true),
    ).toBeGreaterThan(
      endgamePrincipalValue(diamondTwo, obs, knowledge, threat, twoWin, 200, false),
    );
    expect(choosePlay(obs)).toBe(diamondAce);
    expect(recommendPlay(obs).reasons.join('；')).toContain('残局路线');
  });

  it('负分残局：猪在自己手里且对手更可能赢时，优先脱手而不是自己收', () => {
    const heartTwo = getCard(2, 0);
    const spadeKing = getCard(3, 11);
    const spadeAce = getCard(3, 12);
    const obs = observation({
      collected: {
        S: [TRANSFORMER, ...bigHearts],
        E: [SHEEP],
        N: [],
        W: [],
      },
      ownHand: [PIG, heartTwo],
      ownOriginalHand: [PIG, heartTwo],
      legalCards: [PIG, heartTwo],
      handSizes: { S: 2, E: 2, N: 0, W: 2 },
      litCards: [PIG, spadeKing, spadeAce],
      litBy: { [PIG]: 'S', [spadeKing]: 'E', [spadeAce]: 'W' },
    });
    const { knowledge, threat } = threatFor(obs);
    const read = readEndgame(obs, knowledge, threat);

    expect(read.intent).toBe('shed-negative');
    const pigWin = estimateTrickWinnerProbabilities([play('S', PIG)], knowledge);
    const heartWin = estimateTrickWinnerProbabilities([play('S', heartTwo)], knowledge);
    expect(endgamePrincipalValue(PIG, obs, knowledge, threat, pigWin, -200, false)).toBeGreaterThan(
      endgamePrincipalValue(heartTwo, obs, knowledge, threat, heartWin, -2, false),
    );
  });

  it('保护变压器搭档：搭档正收负分时，用更大的牌接手承担放大损失', () => {
    const heartAce = getCard(2, 12);
    const clubTwo = getCard(0, 0);
    const obs = observation({
      self: 'S',
      partner: 'N',
      team: 'A',
      opponentTeam: 'B',
      ownHand: [heartAce, clubTwo],
      ownOriginalHand: [heartAce, clubTwo],
      legalCards: [heartAce, clubTwo],
      handSizes: { S: 2, E: 2, N: 2, W: 2 },
      collected: {
        S: [],
        E: [getCard(2, 0)],
        N: [TRANSFORMER, PIG, getCard(2, 11)],
        W: [],
      },
      litCards: [TRANSFORMER],
      litBy: { [TRANSFORMER]: 'N' },
      currentTrick: {
        leader: 'E',
        plays: [
          play('E', getCard(2, 3)),
          play('N', getCard(2, 10)),
          play('W', getCard(2, 1)),
        ],
        leadSuit: 2,
        isFirstLed: false,
        isLastToPlay: true,
      },
    });
    const { knowledge, threat } = threatFor(obs);
    const read = readEndgame(obs, knowledge, threat);

    expect(read.intent).toBe('protect-partner');
    expect(read.partner.transformerProbability).toBe(1);
    expect(read.partner.transformerKnown).toBe(true);
    expect(read.partner.transformerPositive).toBe(false);
    expect(read.partner.subtotalEstimate).toBeLessThan(0);
    expect(threat.seat.N.pTransformerNegative).toBeGreaterThan(0.4);
    const aceWin = estimateTrickWinnerProbabilities(
      [...obs.currentTrick.plays, play('S', heartAce)],
      knowledge,
    );
    const clubWin = estimateTrickWinnerProbabilities(
      [...obs.currentTrick.plays, play('S', clubTwo)],
      knowledge,
    );
    expect(
      endgamePrincipalValue(heartAce, obs, knowledge, threat, aceWin, -40, true),
    ).toBeGreaterThan(
      endgamePrincipalValue(clubTwo, obs, knowledge, threat, clubWin, -40, false),
    );
    expect(choosePlay(obs)).toBe(heartAce);
  });

  it('破敌全红：吃掉最后一门红桃的牺牲优先于安全垫牌', () => {
    const heartAce = getCard(2, 12);
    const clubTwo = getCard(0, 0);
    const twelveHearts = Array.from({ length: 12 }, (_, rank) => getCard(2, rank));
    const obs = observation({
      collected: { S: [], E: twelveHearts, N: [], W: [] },
      ownHand: [heartAce, clubTwo],
      ownOriginalHand: [heartAce, clubTwo],
      legalCards: [heartAce, clubTwo],
      handSizes: { S: 2, E: 1, N: 2, W: 2 },
    });
    const { knowledge, threat } = threatFor(obs);
    const read = readEndgame(obs, knowledge, threat);

    expect(read.intent).toBe('break-opponent');
    const aceWin = estimateTrickWinnerProbabilities([play('S', heartAce)], knowledge);
    const clubWin = estimateTrickWinnerProbabilities([play('S', clubTwo)], knowledge);
    expect(
      endgamePrincipalValue(heartAce, obs, knowledge, threat, aceWin, -50, true),
    ).toBeGreaterThan(
      endgamePrincipalValue(clubTwo, obs, knowledge, threat, clubWin, 0, false),
    );
    expect(choosePlay(obs)).toBe(heartAce);
  });

  it('己方已收齐红心：先拔 ♣A 逼亮羊者垫牌，再领小 ♦ 让同伴擒羊', () => {
    const allHearts = Array.from({ length: 13 }, (_, rank) => getCard(2, rank));
    const clubA = getCard(0, 12);
    const diamondTwo = getCard(1, 0);
    const diamondSignal: Trick = {
      leader: 'S',
      plays: [
        play('S', getCard(1, 3)), // ♦5，第一次领方块，表示仍持 ♦A
        play('E', getCard(1, 4)),
        play('N', getCard(1, 6)),
        play('W', getCard(1, 7)),
      ],
      winner: 'W',
      points: 0,
      firstLedSuit: 1,
      isFirstLed: false,
    };
    const clubVoid: Trick = {
      leader: 'W',
      plays: [
        play('W', getCard(0, 6)),
        play('N', getCard(0, 3)),
        play('E', getCard(3, 3)), // 东家缺梅花
        play('S', getCard(3, 4)), // 南家也缺梅花
      ],
      winner: 'W',
      points: 0,
      firstLedSuit: 0,
      isFirstLed: false,
    };
    const obs = observation({
      self: 'N',
      partner: 'S',
      team: 'A',
      opponentTeam: 'B',
      ownHand: [clubA, diamondTwo],
      ownOriginalHand: [
        clubA,
        diamondTwo,
        getCard(0, 3),
        getCard(1, 6),
      ],
      legalCards: [clubA, diamondTwo],
      handSizes: { N: 2, E: 2, S: 2, W: 2 },
      collected: { N: [...allHearts], E: [], S: [], W: [PIG] },
      litCards: [SHEEP],
      litBy: { [SHEEP]: 'E' },
      trickHistory: [diamondSignal, clubVoid],
      currentTrick: {
        leader: 'N',
        plays: [],
        leadSuit: null,
        isFirstLed: false,
        isLastToPlay: false,
      },
      deal: { index: 1, leader: 'N', openingDeal: false },
    });
    const { knowledge, threat } = threatFor(obs);

    // 先领 ♦2 会让同伴提前交掉 ♦A，东家的羊反而留在手里白落；
    // 先拔 ♣A 才能逼东家把另一张 ♦ 垫掉（或直接把羊送给我们）。
    expect(scoreCandidate(clubA, obs, knowledge, threat)).toBeGreaterThan(
      scoreCandidate(diamondTwo, obs, knowledge, threat),
    );
    expect(choosePlay(obs)).toBe(clubA);
  });
});

describe('领出：本副首墩黑桃试探', () => {
  const spadeSix = getCard(3, 4);
  const spadeNine = getCard(3, 7);
  const spadeJack = getCard(3, 9);
  const clubTwo = getCard(0, 0);

  it('自己无猪、无猪圈且无亮牌时，首墩领小黑桃拱猪，而不是最低的 ♣2', () => {
    const ownHand = [
      spadeSix,
      spadeNine,
      spadeJack,
      clubTwo,
      getCard(0, 1),
      getCard(0, 2),
      getCard(1, 0),
      getCard(1, 1),
      getCard(1, 2),
      getCard(2, 0),
      getCard(2, 1),
      getCard(2, 2),
      getCard(2, 3),
    ];
    const obs = observation({
      self: 'W',
      partner: 'E',
      team: 'B',
      opponentTeam: 'A',
      ownHand,
      ownOriginalHand: [...ownHand],
      legalCards: [...ownHand],
      handSizes: { S: 13, E: 13, N: 13, W: 13 },
      currentTrick: {
        leader: 'W',
        plays: [],
        leadSuit: null,
        isFirstLed: false,
        isLastToPlay: false,
      },
      deal: { index: 0, leader: 'W', openingDeal: true },
    });

    expect(choosePlay(obs)).toBe(spadeSix);
  });
});

describe('领出：常规中间张与亮牌优先', () => {
  const clubSeven = getCard(0, 5);
  const diamondEight = getCard(1, 6);
  const clubNine = getCard(0, 7);
  const spadeKing = getCard(3, 11);
  const spadeJack = getCard(3, 9);
  const spadeEight = getCard(3, 6);
  const clubQueen = getCard(0, 10);
  const clubJack = getCard(0, 9);
  const clubEight = getCard(0, 6);

  const completedTrick: Trick = {
    leader: 'S',
    plays: [
      play('S', getCard(0, 0)),
      play('E', getCard(0, 1)),
      play('N', getCard(0, 2)),
      play('W', getCard(0, 3)),
    ],
    winner: 'S',
    points: 0,
    firstLedSuit: 0,
    isFirstLed: true,
  };

  it('常规局面优先领中间张，而不是最小牌或最大的控制张', () => {
    const ownHand = [
      getCard(1, 0),
      diamondEight,
      getCard(1, 11),
      getCard(0, 0),
      clubSeven,
      clubNine,
      getCard(3, 1),
      getCard(3, 7),
      spadeKing,
    ];
    const obs = observation({
      ownHand,
      ownOriginalHand: [...ownHand],
      legalCards: [...ownHand],
      handSizes: { S: 9, E: 9, N: 9, W: 9 },
      collected: {
        S: [...completedTrick.plays.map((item) => item.card)],
        E: [],
        N: [],
        W: [],
      },
      trickHistory: [completedTrick],
      deal: { index: 3, leader: 'S', openingDeal: false },
    });

    const chosen = choosePlay(obs);
    const rank = getRank(chosen);
    expect(chosen).not.toBe(getCard(0, 0));
    expect(chosen).not.toBe(getCard(1, 0));
    expect(chosen).not.toBe(spadeKing);
    expect(rank).toBeGreaterThanOrEqual(3);
    expect(rank).toBeLessThanOrEqual(8);
    expect([clubSeven, diamondEight, clubNine]).toContain(chosen);
    expect(recommendPlay(obs).reasons.join('；')).toContain('中间张');
  });

  it('敌方亮猪且自己有猪圈时，优先领 ♠K/♠A 跑猪圈', () => {
    const ownHand = [
      spadeKing,
      spadeJack,
      spadeEight,
      getCard(0, 0),
      getCard(1, 0),
      getCard(2, 0),
      getCard(0, 3),
      getCard(1, 3),
      getCard(2, 3),
    ];
    const obs = observation({
      ownHand,
      ownOriginalHand: [...ownHand],
      legalCards: [...ownHand],
      handSizes: { S: 9, E: 9, N: 9, W: 9 },
      litCards: [PIG],
      litBy: { [PIG]: 'W' },
      deal: { index: 3, leader: 'S', openingDeal: false },
    });

    const chosen = choosePlay(obs);
    expect(getSuit(chosen)).toBe(3);
    expect(getRank(chosen)).toBeGreaterThanOrEqual(11);
    expect(recommendPlay(obs).reasons.join('；')).toContain('跑猪圈');
  });

  function pigPenFollowObservation(
    spadeRanks: number[],
    partnerCard: number,
    opponentCard: number,
  ): PlayObservation {
    const spades = spadeRanks.map((rank) => getCard(3, rank));
    const fillers = [
      getCard(2, 0),
      getCard(1, 0),
      getCard(1, 1),
      getCard(1, 2),
      getCard(1, 3),
      getCard(1, 5),
      getCard(1, 11),
      getCard(0, 0),
      getCard(0, 1),
      getCard(2, 1),
    ];
    const ownHand = [...spades, ...fillers.slice(0, 10 - spades.length)];
    const history: Trick[] = [
      {
        leader: 'W',
        plays: [
          play('W', getCard(0, 12)),
          play('S', getCard(0, 7)),
          play('E', getCard(0, 5)),
          play('N', getCard(0, 8)),
        ],
        winner: 'W',
        points: 0,
        firstLedSuit: 0,
        isFirstLed: true,
      },
      {
        leader: 'W',
        plays: [
          play('W', getCard(0, 10)),
          play('S', getCard(0, 6)),
          play('E', getCard(3, 1)),
          play('N', getCard(0, 9)),
        ],
        winner: 'W',
        points: 0,
        firstLedSuit: 0,
        isFirstLed: false,
      },
      {
        leader: 'W',
        plays: [
          play('W', getCard(2, 7)),
          play('S', getCard(2, 8)),
          play('E', getCard(2, 5)),
          play('N', getCard(3, 0)),
        ],
        winner: 'W',
        points: 0,
        firstLedSuit: 2,
        isFirstLed: false,
      },
    ];
    return observation({
      self: 'W',
      partner: 'E',
      team: 'B',
      opponentTeam: 'A',
      ownHand,
      ownOriginalHand: [...ownHand],
      legalCards: [...spades],
      handSizes: { S: 10, E: 10, N: 10, W: 10 },
      collected: {
        S: [],
        E: [],
        N: [],
        W: history.flatMap((trick) => trick.plays.map((item) => item.card)),
      },
      litCards: [PIG, SHEEP, HEART_A, TRANSFORMER],
      litBy: { [PIG]: 'S', [SHEEP]: 'S', [HEART_A]: 'E', [TRANSFORMER]: 'N' },
      autoLitCards: [TRANSFORMER],
      trickHistory: history,
      currentTrick: {
        leader: 'S',
        plays: [
          play('S', getCard(3, 8)),
          play('E', partnerCard),
          play('N', opponentCard),
        ],
        leadSuit: 3,
        isFirstLed: false,
        isLastToPlay: false,
      },
      deal: { index: 3, leader: 'W', openingDeal: false },
    });
  }

  it('敌方亮猪且自己只有两张黑桃时，第一轮黑桃跟牌跑猪圈', () => {
    const spadeKing = getCard(3, 11);
    const obs = pigPenFollowObservation([11, 4], getCard(3, 9), getCard(3, 5));
    const { knowledge, threat } = threatFor(obs);

    expect(scoreCandidate(spadeKing, obs, knowledge, threat)).toBeGreaterThan(
      scoreCandidate(getCard(3, 4), obs, knowledge, threat),
    );
    expect(choosePlay(obs)).toBe(spadeKing);
    expect(recommendPlay(obs).reasons.join('；')).toContain('跑掉猪圈');
  });

  it('敌方亮猪且自己三张黑桃时，即使对手赢着本墩也要跑猪圈', () => {
    const spadeKing = getCard(3, 11);
    const obs = pigPenFollowObservation([11, 7, 4], getCard(3, 2), getCard(3, 9));
    const { knowledge, threat } = threatFor(obs);

    // 不依赖“搭档当前领先”：对手赢着黑桃墩时，留着 ♠K 一样会被迫收猪。
    expect(choosePlay(obs)).toBe(spadeKing);
    expect(recommendPlay(obs).reasons.join('；')).toContain('跑掉猪圈');
  });

  it('敌方亮猪且自己四张黑桃时，默认仍跑猪圈', () => {
    const spadeKing = getCard(3, 11);
    const obs = pigPenFollowObservation([11, 7, 5, 3], getCard(3, 9), getCard(3, 4));
    const { knowledge, threat } = threatFor(obs);

    expect(scoreCandidate(spadeKing, obs, knowledge, threat)).toBeGreaterThan(
      scoreCandidate(getCard(3, 5), obs, knowledge, threat),
    );
    expect(choosePlay(obs)).toBe(spadeKing);
  });

  it('敌方亮猪但自己有五张黑桃时，保留 ♠K 控局，不急着跑猪圈', () => {
    const spadeKing = getCard(3, 11);
    const obs = pigPenFollowObservation(
      [11, 9, 7, 5, 3],
      getCard(3, 12),
      getCard(3, 4),
    );
    const chosen = choosePlay(obs);

    expect(chosen).not.toBe(spadeKing);
    expect(getSuit(chosen)).toBe(3);
    expect(getRank(chosen)).toBeLessThan(11);
  });

  it('敌方亮猪且自己四张黑桃时，领出仍默认跑猪圈', () => {
    const spadeKing = getCard(3, 11);
    const ownHand = [
      spadeKing,
      getCard(3, 9),
      getCard(3, 5),
      getCard(3, 3),
      getCard(2, 0),
      getCard(2, 1),
      getCard(1, 0),
      getCard(1, 1),
      getCard(0, 0),
      getCard(0, 1),
    ];
    const obs = observation({
      ownHand,
      ownOriginalHand: [...ownHand],
      legalCards: [...ownHand],
      handSizes: { S: 10, E: 10, N: 10, W: 10 },
      litCards: [PIG],
      litBy: { [PIG]: 'W' },
      deal: { index: 3, leader: 'S', openingDeal: false },
    });

    expect(choosePlay(obs)).toBe(spadeKing);
  });

  it('敌方亮猪且自己五张黑桃时，领出保留 ♠K 控局', () => {
    const spadeKing = getCard(3, 11);
    const ownHand = [
      spadeKing,
      getCard(3, 9),
      getCard(3, 7),
      getCard(3, 5),
      getCard(3, 3),
      getCard(2, 0),
      getCard(2, 1),
      getCard(1, 0),
      getCard(1, 1),
      getCard(0, 0),
    ];
    const obs = observation({
      ownHand,
      ownOriginalHand: [...ownHand],
      legalCards: [...ownHand],
      handSizes: { S: 10, E: 10, N: 10, W: 10 },
      litCards: [PIG],
      litBy: { [PIG]: 'W' },
      deal: { index: 3, leader: 'S', openingDeal: false },
    });

    expect(choosePlay(obs)).not.toBe(spadeKing);
  });

  it('敌方亮变时，优先领大于 ♣10 的梅花把变压器逼出来', () => {
    const ownHand = [
      clubQueen,
      clubJack,
      clubEight,
      getCard(0, 0),
      getCard(0, 3),
      getCard(3, 0),
      getCard(3, 5),
      getCard(1, 0),
      getCard(1, 3),
    ];
    const obs = observation({
      ownHand,
      ownOriginalHand: [...ownHand],
      legalCards: [...ownHand],
      handSizes: { S: 9, E: 9, N: 9, W: 9 },
      litCards: [TRANSFORMER],
      litBy: { [TRANSFORMER]: 'W' },
      deal: { index: 3, leader: 'S', openingDeal: false },
    });

    const chosen = choosePlay(obs);
    expect(getSuit(chosen)).toBe(0);
    expect(getRank(chosen)).toBeGreaterThan(getRank(TRANSFORMER));
    expect([clubQueen, clubJack]).toContain(chosen);
    expect(recommendPlay(obs).reasons.join('；')).toContain('亮变');
  });
});

describe('领出：亮羊只在成为最大张后兑现', () => {
  const lowDiamond = getCard(1, 0);
  const fillers = [
    getCard(0, 1),
    getCard(0, 2),
    getCard(0, 3),
    getCard(0, 4),
  ];

  it('场上仍有更大方块时不主动领出亮羊', () => {
    const ownHand = [SHEEP, lowDiamond, ...fillers];
    const obs = observation({
      ownHand,
      ownOriginalHand: [...ownHand],
      legalCards: [...ownHand],
      handSizes: { S: 6, E: 8, N: 8, W: 8 },
      litCards: [SHEEP],
      litBy: { [SHEEP]: 'S' },
      deal: { index: 3, leader: 'S', openingDeal: false },
    });

    const { knowledge } = threatFor(obs);
    expect(isSuitMaster(SHEEP, knowledge)).toBe(false);
    expect(choosePlay(obs)).not.toBe(SHEEP);
  });

  it('手里还有多张方块、但羊仍不是最大张时，也不主动领羊', () => {
    const ownHand = [
      SHEEP,
      getCard(1, 0),
      getCard(1, 1),
      getCard(1, 2),
      ...fillers,
    ];
    const obs = observation({
      ownHand,
      ownOriginalHand: [...ownHand],
      legalCards: [...ownHand],
      handSizes: { S: 8, E: 8, N: 8, W: 8 },
      litCards: [SHEEP],
      litBy: { [SHEEP]: 'S' },
      deal: { index: 3, leader: 'S', openingDeal: false },
    });

    const { knowledge } = threatFor(obs);
    expect(isSuitMaster(SHEEP, knowledge)).toBe(false);
    expect(choosePlay(obs)).not.toBe(SHEEP);
  });

  it('持羊且外面仍有 ♦K/♦Q 时，先领 ♦A 清路，而不是直接领羊', () => {
    const diamondA = getCard(1, 12);
    const ownHand = [SHEEP, diamondA, ...fillers];
    const obs = observation({
      ownHand,
      ownOriginalHand: [...ownHand],
      legalCards: [...ownHand],
      handSizes: { S: 6, E: 8, N: 8, W: 8 },
      litCards: [SHEEP],
      litBy: { [SHEEP]: 'S' },
      deal: { index: 3, leader: 'S', openingDeal: false },
    });

    const { knowledge } = threatFor(obs);
    expect(isSuitMaster(SHEEP, knowledge)).toBe(false);
    expect(isSuitMaster(diamondA, knowledge)).toBe(true);
    expect(choosePlay(obs)).toBe(diamondA);
  });

  it('更大方块都已现出后，领出亮羊兑现正分', () => {
    const seenDiamonds = [getCard(1, 10), getCard(1, 11), getCard(1, 12)];
    const trickHistory: Trick[] = seenDiamonds.map((card, index) => ({
      leader: 'S',
      plays: [play(('S' as Position), card)],
      winner: 'S',
      points: 0,
      firstLedSuit: 1,
      isFirstLed: index === 0,
    }));
    const ownHand = [SHEEP, lowDiamond, ...fillers];
    const obs = observation({
      ownHand,
      ownOriginalHand: [...ownHand],
      legalCards: [...ownHand],
      handSizes: { S: 6, E: 9, N: 9, W: 9 },
      collected: { S: [], E: seenDiamonds, N: [], W: [] },
      trickHistory,
      litCards: [SHEEP],
      litBy: { [SHEEP]: 'S' },
      deal: { index: 3, leader: 'S', openingDeal: false },
    });

    const { knowledge } = threatFor(obs);
    expect(isSuitMaster(SHEEP, knowledge)).toBe(true);
    expect(choosePlay(obs)).toBe(SHEEP);
  });
});

describe('跟牌：未成为最大张的亮羊不主动送出', () => {
  const fillers = [
    getCard(0, 0),
    getCard(0, 1),
    getCard(0, 2),
    getCard(0, 3),
    getCard(0, 4),
    getCard(0, 5),
    getCard(0, 6),
    getCard(0, 7),
    getCard(3, 0),
  ];

  it('场上仍有 ♦K/♦Q 时，跟牌先垫小方块而不是落亮羊', () => {
    const diamondA = getCard(1, 12);
    const lowDiamond = getCard(1, 0);
    const ownHand = [SHEEP, diamondA, lowDiamond, getCard(1, 1), ...fillers];
    const obs = observation({
      self: 'N',
      partner: 'S',
      ownHand,
      ownOriginalHand: [...ownHand],
      legalCards: [SHEEP, diamondA, lowDiamond, getCard(1, 1)],
      handSizes: { S: 12, E: 12, N: 13, W: 13 },
      currentTrick: {
        leader: 'S',
        plays: [play('S', getCard(1, 7)), play('E', getCard(1, 8))],
        leadSuit: 1,
        isFirstLed: true,
        isLastToPlay: false,
      },
      litCards: [SHEEP],
      litBy: { [SHEEP]: 'N' },
      deal: { index: 1, leader: 'S', openingDeal: false },
    });

    const { knowledge } = threatFor(obs);
    expect(isSuitMaster(SHEEP, knowledge)).toBe(false);
    const chosen = choosePlay(obs);
    expect(chosen).not.toBe(SHEEP);
    expect(getSuit(chosen)).toBe(1);
  });

  it('羊已成为最大张时，跟牌直接兑现正分', () => {
    const ownHand = [
      SHEEP,
      getCard(1, 12),
      getCard(1, 11),
      getCard(1, 10),
      getCard(1, 0),
      ...fillers.slice(0, 8),
    ];
    const obs = observation({
      self: 'N',
      partner: 'S',
      ownHand,
      ownOriginalHand: [...ownHand],
      legalCards: [SHEEP, getCard(1, 12), getCard(1, 11), getCard(1, 10), getCard(1, 0)],
      handSizes: { S: 12, E: 12, N: 13, W: 13 },
      currentTrick: {
        leader: 'S',
        plays: [play('S', getCard(1, 7)), play('E', getCard(1, 8))],
        leadSuit: 1,
        isFirstLed: true,
        isLastToPlay: false,
      },
      litCards: [SHEEP],
      litBy: { [SHEEP]: 'N' },
      deal: { index: 1, leader: 'S', openingDeal: false },
    });

    const { knowledge } = threatFor(obs);
    expect(isSuitMaster(SHEEP, knowledge)).toBe(true);
    expect(choosePlay(obs)).toBe(SHEEP);
  });

  it('本门已缺且同伴未稳赢时，不把亮羊垫进对手的墩', () => {
    const ownHand = [
      SHEEP,
      getCard(1, 0),
      getCard(1, 1),
      getCard(1, 2),
      ...fillers,
    ];
    const obs = observation({
      self: 'W',
      partner: 'E',
      team: 'B',
      opponentTeam: 'A',
      ownHand,
      ownOriginalHand: [...ownHand],
      legalCards: [...ownHand],
      handSizes: { S: 12, E: 12, N: 13, W: 13 },
      currentTrick: {
        leader: 'N',
        plays: [play('N', getCard(0, 5)), play('E', getCard(0, 10))],
        leadSuit: 0,
        isFirstLed: true,
        isLastToPlay: false,
      },
      litCards: [SHEEP],
      litBy: { [SHEEP]: 'W' },
      deal: { index: 1, leader: 'N', openingDeal: false },
    });

    const { knowledge } = threatFor(obs);
    const pWin = estimateTrickWinnerProbabilities(
      [...obs.currentTrick.plays, play('W', SHEEP)],
      knowledge,
    );
    expect(pWin.E).toBeLessThan(0.92);
    expect(choosePlay(obs)).not.toBe(SHEEP);
  });

  it('同伴用 ♣A 稳赢时，可以把亮羊垫给同伴', () => {
    const ownHand = [
      SHEEP,
      getCard(1, 0),
      getCard(1, 1),
      getCard(1, 2),
      ...fillers,
    ];
    const obs = observation({
      self: 'W',
      partner: 'E',
      team: 'B',
      opponentTeam: 'A',
      ownHand,
      ownOriginalHand: [...ownHand],
      legalCards: [...ownHand],
      handSizes: { S: 12, E: 12, N: 13, W: 13 },
      currentTrick: {
        leader: 'N',
        plays: [play('N', getCard(0, 5)), play('E', getCard(0, 12))],
        leadSuit: 0,
        isFirstLed: true,
        isLastToPlay: false,
      },
      litCards: [SHEEP],
      litBy: { [SHEEP]: 'W' },
      deal: { index: 1, leader: 'N', openingDeal: false },
    });

    const { knowledge } = threatFor(obs);
    const pWin = estimateTrickWinnerProbabilities(
      [...obs.currentTrick.plays, play('W', SHEEP)],
      knowledge,
    );
    expect(pWin.E).toBeGreaterThan(0.92);
    expect(choosePlay(obs)).toBe(SHEEP);
  });

  it('敌方已亮 ♥A 但本墩已经出过牌，同伴 ♥K 仍是最大牌时，把亮羊垫给同伴', () => {
    // 东家亮过 ♥A，但本墩东家已经跟过小红桃，不可能再打出 ♥A。
    // 南家的 ♥K 是本墩实际最大牌，北家缺门时必须把亮羊喂给同伴。
    const ownHand = [SHEEP, ...fillers];
    const obs = observation({
      self: 'N',
      partner: 'S',
      team: 'A',
      opponentTeam: 'B',
      ownHand,
      ownOriginalHand: [...ownHand],
      legalCards: [...ownHand],
      handSizes: { S: 12, E: 12, N: ownHand.length, W: 12 },
      currentTrick: {
        leader: 'S',
        plays: [play('S', getCard(2, 11)), play('E', getCard(2, 2))],
        leadSuit: 2,
        isFirstLed: true,
        isLastToPlay: false,
      },
      litCards: [HEART_A, SHEEP],
      litBy: { [HEART_A]: 'E', [SHEEP]: 'N' },
      deal: { index: 1, leader: 'S', openingDeal: false },
    });

    const { knowledge } = threatFor(obs);
    const pWin = estimateTrickWinnerProbabilities(
      [...obs.currentTrick.plays, play('N', SHEEP)],
      knowledge,
    );
    expect(pWin.S).toBeGreaterThan(0.99);
    expect(choosePlay(obs)).toBe(SHEEP);
  });

  it('亮 ♥A 的东家仍在本墩后续出牌时，不把南家 ♥K 误判为必赢', () => {
    const ownHand = [SHEEP, ...fillers];
    const obs = observation({
      self: 'N',
      partner: 'S',
      team: 'A',
      opponentTeam: 'B',
      ownHand,
      ownOriginalHand: [...ownHand],
      legalCards: [...ownHand],
      handSizes: { S: 12, E: 13, N: ownHand.length, W: 13 },
      currentTrick: {
        leader: 'S',
        plays: [play('S', getCard(2, 11))],
        leadSuit: 2,
        isFirstLed: true,
        isLastToPlay: false,
      },
      litCards: [HEART_A, SHEEP],
      litBy: { [HEART_A]: 'E', [SHEEP]: 'N' },
      deal: { index: 1, leader: 'S', openingDeal: false },
    });

    const { knowledge } = threatFor(obs);
    const pWin = estimateTrickWinnerProbabilities([play('S', getCard(2, 11))], knowledge);
    // 东家还没出牌，且已知持有 ♥A，♥K 不是必赢。
    expect(pWin.S).toBeLessThan(0.92);
  });
});

describe('羊的处置：无法落羊时送给安全对手', () => {
  const spadeFillers = [0, 1, 2, 3, 4, 5, 6, 7, 8].map((rank) => getCard(3, rank));

  /** 自己持亮羊、同伴已缺方块，当前墩是干净的梅花墩。 */
  function disposalObservation(winner: 'E' | 'W'): PlayObservation {
    const ownHand = [
      SHEEP,
      getCard(1, 0),
      getCard(1, 1),
      getCard(1, 2),
      ...spadeFillers,
    ];
    return observation({
      self: 'N',
      partner: 'S',
      team: 'A',
      opponentTeam: 'B',
      ownHand,
      ownOriginalHand: [...ownHand],
      legalCards: [...ownHand],
      handSizes: { S: 12, E: 12, N: 13, W: 13 },
      trickHistory: [
        {
          leader: 'E',
          plays: [play('E', getCard(1, 5)), play('S', getCard(0, 9))],
          winner: 'E',
          points: 0,
          firstLedSuit: 1,
          isFirstLed: false,
        },
      ],
      currentTrick: {
        leader: 'E',
        plays:
          winner === 'W'
            ? [play('E', getCard(0, 5)), play('S', getCard(0, 6)), play('W', getCard(0, 11))]
            : [play('E', getCard(0, 12)), play('S', getCard(0, 6)), play('W', getCard(0, 7))],
        leadSuit: 0,
        isFirstLed: false,
        isLastToPlay: true,
      },
      litCards: [SHEEP],
      litBy: { [SHEEP]: 'N' },
      collected: { S: [], E: [TRANSFORMER], N: [], W: [] },
    });
  }

  it('己方已收不回羊时，安全对手赢墩就主动把亮羊送给他', () => {
    const obs = disposalObservation('W');
    const { knowledge, threat } = threatFor(obs);

    expect(knowledge.voids.S[1]).toBe(true);
    expect(isSuitMaster(SHEEP, knowledge)).toBe(false);
    expect(threat.own.pSheepAny).toBeLessThan(0.5);
    expect(threat.seat.E.pTransformer).toBe(1);
    expect(threat.seat.W.pTransformer).toBe(0);
    expect(choosePlay(obs)).toBe(SHEEP);
  });

  it('变压器持有者赢墩时，不把亮羊送给他', () => {
    const obs = disposalObservation('E');
    const { threat } = threatFor(obs);

    expect(threat.seat.E.pTransformer).toBe(1);
    expect(choosePlay(obs)).not.toBe(SHEEP);
  });

  it('同样由敌方收羊，变压器持有者的威胁值低于安全对手', () => {
    const obs = disposalObservation('W');
    const { knowledge, threat } = threatFor(obs);

    expect(cardThreatValue(SHEEP, 'E', obs, knowledge, threat)).toBeLessThan(
      cardThreatValue(SHEEP, 'W', obs, knowledge, threat),
    );
  });
});

describe('亮羊未落地时保留方片大牌', () => {
  const diamondAce = getCard(1, 12);
  const diamondFive = getCard(1, 3);

  function retentionHand(): number[] {
    return [
      diamondAce,
      diamondFive,
      getCard(0, 0),
      getCard(0, 1),
      getCard(2, 0),
      getCard(2, 1),
      getCard(3, 0),
      getCard(3, 1),
    ];
  }

  function followObservation(litBy: Position): PlayObservation {
    const ownHand = retentionHand();
    return observation({
      self: 'N',
      partner: 'S',
      team: 'A',
      opponentTeam: 'B',
      ownHand,
      ownOriginalHand: [...ownHand],
      legalCards: [diamondAce, diamondFive],
      handSizes: { S: 8, E: 8, N: 8, W: 8 },
      litCards: [SHEEP],
      litBy: { [SHEEP]: litBy },
      currentTrick: {
        leader: 'E',
        plays: [play('E', getCard(1, 8))],
        leadSuit: 1,
        isFirstLed: false,
        isLastToPlay: false,
      },
    });
  }

  it('同伴亮羊时，第二轮方片跟牌不急着用 ♦A 抢无分墩', () => {
    const obs = followObservation('S');
    const { knowledge, threat } = threatFor(obs);
    const ace = scoreCandidateBreakdown(diamondAce, obs, knowledge, threat);
    const low = scoreCandidateBreakdown(diamondFive, obs, knowledge, threat);

    expect(ace.safetyValue).toBeLessThan(low.safetyValue);
    expect(choosePlay(obs)).toBe(diamondFive);
  });

  it('同伴亮羊时，第一圈领出保留 ♦A，留到第二圈再领羊', () => {
    const ownHand = retentionHand();
    const obs = observation({
      self: 'N',
      partner: 'S',
      team: 'A',
      opponentTeam: 'B',
      ownHand,
      ownOriginalHand: [...ownHand],
      legalCards: [...ownHand],
      handSizes: { S: 8, E: 8, N: 8, W: 8 },
      litCards: [SHEEP],
      litBy: { [SHEEP]: 'S' },
    });

    expect(choosePlay(obs)).not.toBe(diamondAce);
  });

  it('同伴亮羊且只有单张 ♦A 时，第一圈也不提前领出', () => {
    const ownHand = [diamondAce, ...retentionHand().filter((card) => getSuit(card) !== 1)];
    const obs = observation({
      self: 'N',
      partner: 'S',
      team: 'A',
      opponentTeam: 'B',
      ownHand,
      ownOriginalHand: [...ownHand],
      legalCards: [...ownHand],
      handSizes: { S: 8, E: 8, N: 8, W: 8 },
      litCards: [SHEEP],
      litBy: { [SHEEP]: 'S' },
    });

    expect(choosePlay(obs)).not.toBe(diamondAce);
  });

  it('同伴亮羊且自己持 ♦A 时，第一圈领小方块发出真实信号', () => {
    const ownHand = retentionHand();
    const obs = observation({
      self: 'N',
      partner: 'S',
      team: 'A',
      opponentTeam: 'B',
      ownHand,
      ownOriginalHand: [...ownHand],
      legalCards: [...ownHand],
      handSizes: { S: 8, E: 8, N: 8, W: 8 },
      litCards: [SHEEP],
      litBy: { [SHEEP]: 'S' },
    });

    expect(choosePlay(obs)).toBe(diamondFive);
  });

  it('同伴亮羊且方块已打过一圈时，自己领出直接用 ♦A 收明羊', () => {
    const ownHand = [
      diamondAce,
      diamondFive,
      getCard(0, 0),
      getCard(0, 1),
      getCard(0, 2),
      getCard(2, 0),
      getCard(2, 1),
      getCard(2, 2),
      getCard(3, 0),
      getCard(3, 1),
      getCard(3, 2),
      getCard(3, 3),
    ];
    const obs = observation({
      self: 'N',
      partner: 'S',
      team: 'A',
      opponentTeam: 'B',
      ownHand,
      ownOriginalHand: [...ownHand, getCard(1, 1)],
      legalCards: [...ownHand],
      handSizes: { S: 12, E: 12, N: 12, W: 12 },
      litCards: [SHEEP],
      litBy: { [SHEEP]: 'S' },
      trickHistory: [
        {
          leader: 'S',
          plays: [
            play('S', getCard(1, 10)),
            play('E', getCard(1, 11)),
            play('N', getCard(1, 1)),
            play('W', getCard(1, 3)),
          ],
          winner: 'E',
          points: 0,
          firstLedSuit: 1,
          isFirstLed: false,
        },
      ],
    });

    expect(choosePlay(obs)).toBe(diamondAce);
  });

  it('同伴亮羊但自己无 ♦A 时，第一圈不领方块制造假信号', () => {
    const ownHand = [
      getCard(1, 11),
      getCard(1, 10),
      getCard(1, 9),
      getCard(1, 8),
      getCard(1, 7),
      getCard(1, 4),
      getCard(2, 0),
      getCard(2, 1),
      getCard(2, 2),
      getCard(0, 0),
      getCard(0, 1),
      getCard(0, 2),
      getCard(0, 3),
    ];
    const obs = observation({
      self: 'N',
      partner: 'S',
      team: 'A',
      opponentTeam: 'B',
      ownHand,
      ownOriginalHand: [...ownHand],
      legalCards: [...ownHand],
      handSizes: { S: 13, E: 13, N: 13, W: 13 },
      litCards: [SHEEP],
      litBy: { [SHEEP]: 'S' },
    });

    expect(getSuit(choosePlay(obs))).not.toBe(1);
  });

  it('♦A 已公开时，不把同伴首次方块领出解读为“仍有 ♦A”', () => {
    const obs = observation({
      self: 'S',
      partner: 'N',
      team: 'A',
      opponentTeam: 'B',
      ownHand: [SHEEP, getCard(0, 0)],
      ownOriginalHand: [SHEEP, getCard(0, 0)],
      legalCards: [SHEEP, getCard(0, 0)],
      litCards: [SHEEP],
      litBy: { [SHEEP]: 'S' },
      trickHistory: [
        {
          leader: 'N',
          plays: [play('N', getCard(1, 4)), play('E', getCard(0, 1))],
          winner: 'N',
          points: 0,
          firstLedSuit: 1,
          isFirstLed: false,
        },
        {
          leader: 'E',
          plays: [play('E', getCard(1, 12)), play('S', getCard(0, 2))],
          winner: 'E',
          points: 0,
          firstLedSuit: 1,
          isFirstLed: false,
        },
      ],
    });

    const signals = readTeamSignals(obs);
    expect(signals.partnerDiamondAceSignal).toBe(false);
    expect(signals.partnerLitSheepDiamondSignal).toBe(false);
  });

  it('敌方亮羊时，跟牌保留 ♦A 作为 stopper，而不是提前打掉', () => {
    const obs = followObservation('E');
    const { knowledge, threat } = threatFor(obs);
    const ace = scoreCandidateBreakdown(diamondAce, obs, knowledge, threat);
    const low = scoreCandidateBreakdown(diamondFive, obs, knowledge, threat);

    expect(ace.safetyValue).toBeLessThan(low.safetyValue);
    expect(choosePlay(obs)).toBe(diamondFive);
  });

  it('敌方亮羊时，领出也不主动交掉 ♦A', () => {
    const ownHand = retentionHand();
    const obs = observation({
      self: 'N',
      partner: 'S',
      team: 'A',
      opponentTeam: 'B',
      ownHand,
      ownOriginalHand: [...ownHand],
      legalCards: [...ownHand],
      handSizes: { S: 8, E: 8, N: 8, W: 8 },
      litCards: [SHEEP],
      litBy: { [SHEEP]: 'E' },
    });

    expect(choosePlay(obs)).not.toBe(diamondAce);
  });

  it('敌方亮羊进入当前墩且敌方赢着时，仍然用 ♦A 压住', () => {
    const ownHand = retentionHand();
    const obs = observation({
      self: 'N',
      partner: 'S',
      team: 'A',
      opponentTeam: 'B',
      ownHand,
      ownOriginalHand: [...ownHand],
      legalCards: [diamondAce, diamondFive],
      handSizes: { S: 8, E: 8, N: 8, W: 8 },
      litCards: [SHEEP],
      litBy: { [SHEEP]: 'E' },
      currentTrick: {
        leader: 'E',
        plays: [play('E', SHEEP), play('S', getCard(1, 7))],
        leadSuit: 1,
        isFirstLed: false,
        isLastToPlay: false,
      },
    });

    expect(choosePlay(obs)).toBe(diamondAce);
  });

  it('同伴亮羊进入当前墩且被敌方压住时，用 ♦A 救下这墩', () => {
    const ownHand = retentionHand();
    const obs = observation({
      self: 'N',
      partner: 'S',
      team: 'A',
      opponentTeam: 'B',
      ownHand,
      ownOriginalHand: [...ownHand],
      legalCards: [diamondAce, diamondFive],
      handSizes: { S: 8, E: 8, N: 8, W: 8 },
      litCards: [SHEEP],
      litBy: { [SHEEP]: 'S' },
      currentTrick: {
        leader: 'S',
        plays: [play('S', SHEEP), play('E', getCard(1, 10))],
        leadSuit: 1,
        isFirstLed: false,
        isLastToPlay: false,
      },
    });

    expect(choosePlay(obs)).toBe(diamondAce);
  });

  it('同伴领明羊且下家持变压器时，用 ♦A/K 压住防止下家落羊', () => {
    const ownHand = [
      getCard(1, 12), // ♦A
      getCard(1, 11), // ♦K
      getCard(1, 0), // ♦2
      getCard(0, 0),
      getCard(2, 0),
      getCard(3, 0),
    ];
    const obs = observation({
      self: 'N',
      partner: 'S',
      team: 'A',
      opponentTeam: 'B',
      ownHand,
      ownOriginalHand: [...ownHand],
      legalCards: [getCard(1, 12), getCard(1, 11), getCard(1, 0)],
      handSizes: { S: 5, E: 5, N: 6, W: 6 },
      litCards: [SHEEP],
      litBy: { [SHEEP]: 'S' },
      collected: { S: [], E: [], N: [], W: [TRANSFORMER] },
      currentTrick: {
        leader: 'S',
        plays: [play('S', SHEEP), play('E', getCard(1, 1))], // 东家跟 ♦3
        leadSuit: 1,
        isFirstLed: false,
        isLastToPlay: false,
      },
    });

    expect([getCard(1, 12), getCard(1, 11)]).toContain(choosePlay(obs));
  });

  it('南领小方片、东家甩明羊时，北家用 ♦A/K 截下防止西家落羊', () => {
    const ownHand = [
      getCard(1, 12), // ♦A
      getCard(1, 11), // ♦K
      getCard(1, 0), // ♦2
      getCard(0, 0),
      getCard(2, 0),
      getCard(3, 0),
    ];
    const obs = observation({
      self: 'N',
      partner: 'S',
      team: 'A',
      opponentTeam: 'B',
      ownHand,
      ownOriginalHand: [...ownHand],
      legalCards: [getCard(1, 12), getCard(1, 11), getCard(1, 0)],
      handSizes: { S: 5, E: 5, N: 6, W: 6 },
      litCards: [SHEEP],
      litBy: { [SHEEP]: 'S' },
      collected: { S: [], E: [], N: [], W: [TRANSFORMER] },
      currentTrick: {
        leader: 'S',
        plays: [play('S', getCard(1, 1)), play('E', SHEEP)], // 南 ♦3，东家甩明羊
        leadSuit: 1,
        isFirstLed: false,
        isLastToPlay: false,
      },
    });

    expect([getCard(1, 12), getCard(1, 11)]).toContain(choosePlay(obs));
  });

  it('下家已收变压器且羊未现身时，同伴领方块也要用 ♦A/K 先看住', () => {
    const ownHand = [
      getCard(1, 12), // ♦A
      getCard(1, 11), // ♦K
      getCard(1, 0), // ♦2
      getCard(0, 0),
      getCard(0, 1),
      getCard(2, 0),
      getCard(3, 0),
      getCard(3, 1),
    ];
    const obs = observation({
      self: 'N',
      partner: 'S',
      team: 'A',
      opponentTeam: 'B',
      ownHand,
      ownOriginalHand: [...ownHand],
      legalCards: [getCard(1, 12), getCard(1, 11), getCard(1, 0)],
      handSizes: { S: 8, E: 8, N: 8, W: 8 },
      // 羊未亮：没有证据表明它不在下家西家手里。
      collected: { S: [], E: [], N: [], W: [TRANSFORMER] },
      currentTrick: {
        leader: 'S',
        plays: [play('S', getCard(1, 3)), play('E', getCard(1, 4))], // 南 ♦5，东 ♦6
        leadSuit: 1,
        isFirstLed: false,
        isLastToPlay: false,
      },
    });

    // 抖动不应再把“看住”变成随机选择：多个采样种子都必须下 ♦A/K。
    for (let seed = 1; seed <= 20; seed++) {
      expect([getCard(1, 12), getCard(1, 11)]).toContain(
        choosePlay({ ...obs, samplingSeed: seed }),
      );
    }
  });

  it('下家亮羊且已收变压器、自己只有 ♦A 时，也优先看住而不是保留', () => {
    const ownHand = [
      getCard(1, 12), // ♦A
      getCard(1, 0), // ♦2
      getCard(0, 0),
      getCard(0, 1),
      getCard(2, 0),
      getCard(3, 0),
      getCard(3, 1),
      getCard(2, 1),
    ];
    const obs = observation({
      self: 'N',
      partner: 'S',
      team: 'A',
      opponentTeam: 'B',
      ownHand,
      ownOriginalHand: [...ownHand],
      legalCards: [getCard(1, 12), getCard(1, 0)],
      handSizes: { S: 8, E: 8, N: 8, W: 8 },
      litCards: [SHEEP],
      litBy: { [SHEEP]: 'W' },
      collected: { S: [], E: [], N: [], W: [TRANSFORMER] },
      currentTrick: {
        leader: 'S',
        plays: [play('S', getCard(1, 3)), play('E', getCard(1, 4))],
        leadSuit: 1,
        isFirstLed: false,
        isLastToPlay: false,
      },
    });

    expect(choosePlay(obs)).toBe(getCard(1, 12));
  });

  it('同伴领明羊、下家持变压器且只剩一张牌时，北家仍用最大方块 ♦K 盖住', () => {
    const ownHand = [
      getCard(1, 11), // ♦K
      getCard(1, 0), // ♦2
      getCard(0, 0),
      getCard(2, 0),
      getCard(3, 0),
    ];
    const obs = observation({
      self: 'N',
      partner: 'S',
      team: 'A',
      opponentTeam: 'B',
      ownHand,
      ownOriginalHand: [...ownHand],
      legalCards: [getCard(1, 11), getCard(1, 0)],
      handSizes: { S: 3, E: 3, N: 5, W: 1 },
      litCards: [SHEEP],
      litBy: { [SHEEP]: 'S' },
      collected: { S: [], E: [], N: [], W: [TRANSFORMER] },
      currentTrick: {
        leader: 'S',
        plays: [play('S', SHEEP), play('E', getCard(1, 1))], // 南明羊，东跟 ♦3
        leadSuit: 1,
        isFirstLed: false,
        isLastToPlay: false,
      },
    });

    expect(choosePlay(obs)).toBe(getCard(1, 11));
  });
});

describe('领出：羊归属不明时不轻易浪费同伴的方块大牌', () => {
  const completedTrick: Trick = {
    leader: 'S',
    plays: [
      play('S', getCard(0, 0)),
      play('E', getCard(0, 1)),
      play('N', getCard(0, 2)),
      play('W', getCard(0, 3)),
    ],
    winner: 'S',
    points: 0,
    firstLedSuit: 0,
    isFirstLed: true,
  };

  function leadObservation(ownHand: number[]): PlayObservation {
    return observation({
      ownHand,
      ownOriginalHand: [...ownHand],
      legalCards: [...ownHand],
      handSizes: { S: ownHand.length, E: ownHand.length, N: ownHand.length, W: ownHand.length },
      collected: {
        S: [...completedTrick.plays.map((item) => item.card)],
        E: [],
        N: [],
        W: [],
      },
      trickHistory: [completedTrick],
      deal: { index: 3, leader: 'S', openingDeal: false },
    });
  }

  it('羊未亮且归属不明时，不主动领小方块逼同伴交 ♦A/K/Q', () => {
    // 这手牌在没有该惩罚时会领 ♦7（中间张峰值），加惩罚后改为领小红桃；
    // 因此本用例能真正守住“不轻易浪费同伴方块大牌”的行为。
    const ownHand = [
      getCard(1, 3), // ♦5
      getCard(1, 4), // ♦6
      getCard(1, 5), // ♦7
      getCard(0, 0), // ♣2
      getCard(0, 1), // ♣3
      getCard(0, 11), // ♣K
      getCard(0, 12), // ♣A
      getCard(2, 0), // ♥2
      getCard(2, 1), // ♥3
    ];
    const obs = leadObservation(ownHand);

    // 抖动不应再把“不轻易领方块”变成随机选择。
    for (let seed = 1; seed <= 20; seed++) {
      expect(getSuit(choosePlay({ ...obs, samplingSeed: seed }))).not.toBe(1);
    }
  });

  it('亮猪急于卖出时，允许领小方块', () => {
    const ownHand = [
      getCard(1, 3), // ♦5
      getCard(1, 4), // ♦6
      getCard(1, 5), // ♦7
      getCard(0, 0), // ♣2
      getCard(0, 1), // ♣3
      getCard(0, 11), // ♣K
      getCard(0, 12), // ♣A
      getCard(2, 0), // ♥2
      PIG, // 自己亮猪
    ];
    const obs = observation({
      ...leadObservation(ownHand),
      litCards: [PIG],
      litBy: { [PIG]: 'S' },
    });

    expect(getSuit(choosePlay(obs))).toBe(1);
  });

  it('手里只剩方块可领时仍允许领方块', () => {
    const ownHand = [
      getCard(1, 0), // ♦2
      getCard(1, 3), // ♦5
      getCard(1, 6), // ♦8
      getCard(1, 8), // ♦10
    ];
    const obs = leadObservation(ownHand);

    expect(getSuit(choosePlay(obs))).toBe(1);
  });

  it('羊的位置已经明确时，不再额外惩罚方块领出', () => {
    // 东家亮羊：羊的归属已明确，不属于“羊未明”的惩罚范围。
    const ownHand = [
      getCard(1, 0), // ♦2
      getCard(1, 4), // ♦6
      getCard(0, 5), // ♣7
      getCard(0, 7), // ♣9
      getCard(3, 6), // ♠8
      getCard(3, 7), // ♠9
      getCard(2, 1), // ♥3
      getCard(2, 3), // ♥5
      getCard(2, 5), // ♥7
    ];
    const obs = observation({
      ...leadObservation(ownHand),
      litCards: [SHEEP],
      litBy: { [SHEEP]: 'E' },
    });
    const { knowledge, threat } = threatFor(obs);

    const diamondLead = scoreCandidateBreakdown(getCard(1, 0), obs, knowledge, threat);
    const unknownObs = leadObservation(ownHand);
    const unknown = threatFor(unknownObs);
    const unknownDiamondLead = scoreCandidateBreakdown(
      getCard(1, 0),
      unknownObs,
      unknown.knowledge,
      unknown.threat,
    );

    expect(diamondLead.safetyValue).toBeGreaterThan(unknownDiamondLead.safetyValue);
  });
});

describe('领出：缺门花色会逼出敌方负分牌', () => {
  /**
   * 敌方 E/W 已缺方块、同伴 S 仍持方块；自己手里有 ♦5/♦6 和两张小红桃。
   *
   * 领方块看似稳赢，但 E/W 只能垫牌，会把手里的大红桃（♥A/K/Q/J）送进
   * 本队收牌区；正确做法是直接领小红桃，把红桃负分送给敌方。
   */
  function opponentVoidObservation(): PlayObservation {
    const ownHand = [
      getCard(1, 3), // ♦5
      getCard(1, 4), // ♦6
      getCard(2, 1), // ♥3
      getCard(2, 2), // ♥4
      getCard(0, 0), // ♣2
      getCard(0, 1), // ♣3
      getCard(3, 0), // ♠2
      getCard(3, 1), // ♠3
    ];
    return observation({
      self: 'N',
      partner: 'S',
      team: 'A',
      opponentTeam: 'B',
      ownHand,
      ownOriginalHand: [...ownHand],
      legalCards: [...ownHand],
      handSizes: { S: 8, E: 7, N: 8, W: 7 },
      trickHistory: [
        {
          leader: 'S',
          plays: [
            play('S', getCard(1, 0)), // ♦2
            play('E', getCard(0, 11)), // ♣K，E 缺方块
            play('N', getCard(1, 2)), // ♦4
            play('W', getCard(0, 10)), // ♣Q，W 缺方块
          ],
          winner: 'S',
          points: 0,
          firstLedSuit: 1,
          isFirstLed: false,
        },
      ],
      currentTrick: {
        leader: 'N',
        plays: [],
        leadSuit: null,
        isFirstLed: false,
        isLastToPlay: false,
      },
    });
  }

  it('敌方缺方块时，不领方块逼他们垫大红桃，而是直接领小 h', () => {
    const obs = opponentVoidObservation();
    const { knowledge, threat } = threatFor(obs);

    expect(knowledge.voids.E[1]).toBe(true);
    expect(knowledge.voids.W[1]).toBe(true);
    expect(threat.remaining.bigHeartsRemaining.length).toBeGreaterThan(0);

    const chosen = choosePlay(obs);
    expect(getSuit(chosen)).toBe(2);
    expect(getRank(chosen)).toBeLessThan(9);
  });

  it('敌方缺门时，领缺门花色的安全值明显低于领小红桃', () => {
    const obs = opponentVoidObservation();
    const { knowledge, threat } = threatFor(obs);

    const voidLead = scoreCandidateBreakdown(getCard(1, 3), obs, knowledge, threat);
    const heartLead = scoreCandidateBreakdown(getCard(2, 1), obs, knowledge, threat);
    expect(voidLead.safetyValue).toBeLessThan(heartLead.safetyValue);
    expect(voidLead.ownTeamWinProbability).toBeGreaterThan(0.5);
  });

  it('绝张（三家均缺）时同样不领，改送小 h', () => {
    // 6 墩历史：S 领方块、N 跟方块、E/W 垫梅花，S 全赢；
    // 当前 N 只剩 ♦5 一张方块，E/W/S 都已缺方块（绝张）。
    const sDiamonds = [12, 10, 8, 6, 4, 1];
    const nDiamonds = [11, 9, 7, 5, 2, 0];
    const eClubs = [12, 11, 10, 9, 7, 6];
    const wClubs = [5, 4, 3, 2, 1, 0];
    const trickHistory: Trick[] = [];
    const collectedByS: number[] = [];
    for (let i = 0; i < 6; i++) {
      const plays = [
        play('S', getCard(1, sDiamonds[i])),
        play('E', getCard(0, eClubs[i])),
        play('N', getCard(1, nDiamonds[i])),
        play('W', getCard(0, wClubs[i])),
      ];
      collectedByS.push(...plays.map((item) => item.card));
      trickHistory.push({
        leader: 'S',
        plays,
        winner: 'S',
        points: 0,
        firstLedSuit: 1,
        isFirstLed: false,
      });
    }

    const ownHand = [
      getCard(1, 3), // ♦5
      getCard(2, 1), // ♥3
      getCard(2, 2), // ♥4
      getCard(3, 0), // ♠2
      getCard(3, 1), // ♠3
      getCard(3, 2), // ♠4
      getCard(3, 3), // ♠5
    ];
    const obs = observation({
      self: 'N',
      partner: 'S',
      team: 'A',
      opponentTeam: 'B',
      ownHand,
      ownOriginalHand: [...ownHand],
      legalCards: [...ownHand],
      handSizes: { S: 7, E: 7, N: 7, W: 7 },
      trickHistory,
      collected: { S: collectedByS, E: [], N: [], W: [] },
      currentTrick: {
        leader: 'N',
        plays: [],
        leadSuit: null,
        isFirstLed: false,
        isLastToPlay: false,
      },
    });
    const { knowledge } = threatFor(obs);

    expect(knowledge.suitRemaining[1]).toHaveLength(0);
    expect(knowledge.voids.E[1]).toBe(true);
    expect(knowledge.voids.W[1]).toBe(true);

    const chosen = choosePlay(obs);
    expect(getSuit(chosen)).toBe(2);
    expect(getRank(chosen)).toBeLessThan(9);
  });
});

describe('领出：破敌全红时也不能把猪垫进我方收牌区', () => {
  /**
   * 北家已收变压器和羊，东家已收 8 张红桃（触发破敌全红），
   * 西家持有猪且东/西都已缺方块；北家手里只剩方块和小黑桃。
   *
   * 领方块看似是在逼敌方垫红桃、破坏全红，但西家可以直接把猪垫给
   * 大概率赢墩的北家；猪不参与全红，这笔负分不会因为“正在破红”而消失。
   * 正确做法是改领对手仍有牌的安全花色（小黑桃）。
   */
  function breakingAllRedVoidObservation(
    pigCollectedByN = false,
    pigLit = true,
  ): PlayObservation {
    const ownHand = [
      getCard(1, 3), // ♦5
      getCard(1, 4), // ♦6
      getCard(3, 0), // ♠2
      getCard(3, 1), // ♠3
      getCard(3, 2), // ♠4
      getCard(3, 4), // ♠6
      getCard(3, 5), // ♠7
      getCard(3, 6), // ♠8
    ];
    const northCollected = [TRANSFORMER, SHEEP];
    if (pigCollectedByN) northCollected.push(PIG);
    return observation({
      self: 'N',
      partner: 'S',
      team: 'A',
      opponentTeam: 'B',
      ownHand,
      ownOriginalHand: [...ownHand],
      legalCards: [...ownHand],
      handSizes: { S: 8, E: 7, N: 8, W: 7 },
      collected: {
        S: [],
        // 东家已收 8 张红桃，其他家一张未收 → 破敌全红模式
        E: [0, 1, 2, 3, 4, 5, 6, 7].map((rank) => getCard(2, rank)),
        N: northCollected,
        W: [],
      },
      litCards: pigCollectedByN || !pigLit ? [] : [PIG],
      litBy: pigCollectedByN || !pigLit ? {} : { [PIG]: 'W' },
      trickHistory: [
        {
          leader: 'S',
          plays: [
            play('S', getCard(1, 0)), // ♦2
            play('E', getCard(0, 11)), // ♣K，E 缺方块
            play('N', getCard(1, 2)), // ♦4
            play('W', getCard(0, 10)), // ♣Q，W 缺方块
          ],
          winner: 'S',
          points: 0,
          firstLedSuit: 1,
          isFirstLed: false,
        },
      ],
      currentTrick: {
        leader: 'N',
        plays: [],
        leadSuit: null,
        isFirstLed: false,
        isLastToPlay: false,
      },
    });
  }

  it('猪仍在西家时，不领缺门方块，改领小黑桃', () => {
    const obs = breakingAllRedVoidObservation();
    const { knowledge, threat } = threatFor(obs);

    expect(threat.modes).toContain('break-opp-allred');
    expect(knowledge.voids.E[1]).toBe(true);
    expect(knowledge.voids.W[1]).toBe(true);
    expect(threat.remaining.pigRemaining).toBe(true);

    const diamondLead = scoreCandidateBreakdown(getCard(1, 3), obs, knowledge, threat);
    expect(diamondLead.safetyValue).toBeLessThan(-100);

    const chosen = choosePlay(obs);
    expect(getSuit(chosen)).toBe(3);
    expect(getRank(chosen)).toBeLessThan(9);
  });

  it('猪未亮但仍在场时，同样不领缺门方块', () => {
    const obs = breakingAllRedVoidObservation(false, false);
    const { knowledge, threat } = threatFor(obs);

    expect(threat.modes).toContain('break-opp-allred');
    expect(threat.remaining.pigRemaining).toBe(true);
    expect(knowledge.knownHolders.has(PIG)).toBe(false);

    const chosen = choosePlay(obs);
    expect(getSuit(chosen)).toBe(3);
  });

  it('猪已经落地时，破敌全红仍可领缺门方块逼其垫红桃', () => {
    const obs = breakingAllRedVoidObservation(true);
    const { knowledge, threat } = threatFor(obs);

    expect(threat.modes).toContain('break-opp-allred');
    expect(threat.remaining.pigRemaining).toBe(false);

    const diamondLead = scoreCandidateBreakdown(getCard(1, 3), obs, knowledge, threat);
    expect(diamondLead.safetyValue).toBeGreaterThan(-50);
  });
});

describe('全红概率的进度与容量约束', () => {
  it('已收一圈红桃但手中只剩 ♥A 时，剩余红桃超过单张红桃可收上限，不虚报全红', () => {
    const collectedHearts = [0, 1, 2, 3, 4, 7].map((rank) => getCard(2, rank));
    const obs = observation({
      ownHand: [getCard(2, 12), getCard(0, 0), getCard(1, 0), getCard(3, 0)],
      collected: { S: collectedHearts, E: [], N: [], W: [] },
      handSizes: { S: 4, E: 9, N: 9, W: 9 },
    });

    const { threat } = threatFor(obs);
    // 已收 6 张红桃、手里只剩 ♥A：外面还有 6 张红桃，而一张红桃最多只能
    // 在一墩里收下另外三家的 3 张。剩余红桃 > 3 × 手中红桃数，全红不可能。
    // 不能因为“收牌进度高 + 有 ♥A”就虚报全红，否则 ♥A 会被误当成控制张。
    expect(threat.seat.S.pAllRed).toBe(0);
    expect(threat.modes).not.toContain('own-allred');
    expect(threat.modes).toContain('heart-a-disposal');
  });

  it('已收红桃但手中没有高红桃控制时，不因收牌进度虚报全红', () => {
    const collectedHearts = [0, 1, 2, 3, 4, 5].map((rank) => getCard(2, rank));
    const obs = observation({
      ownHand: [getCard(2, 6), getCard(0, 0), getCard(1, 0), getCard(3, 0)],
      collected: { S: collectedHearts, E: [], N: [], W: [] },
      handSizes: { S: 4, E: 9, N: 9, W: 9 },
    });

    const { threat } = threatFor(obs);
    expect(threat.seat.S.pAllRed).toBeLessThan(0.2);
    expect(threat.modes).not.toContain('own-allred');
  });

  it('其他家已收红桃时，即使自己已收一圈且只剩 ♥A，全红仍为 0', () => {
    const collectedHearts = [0, 1, 2, 3, 4, 7].map((rank) => getCard(2, rank));
    const obs = observation({
      ownHand: [getCard(2, 12), getCard(0, 0), getCard(1, 0), getCard(3, 0)],
      collected: {
        S: collectedHearts,
        E: [getCard(2, 5)],
        N: [],
        W: [],
      },
      handSizes: { S: 4, E: 8, N: 9, W: 9 },
    });

    const { threat } = threatFor(obs);
    expect(threat.seat.S.pAllRed).toBe(0);
    expect(threat.modes).not.toContain('own-allred');
  });
});

describe('♥A 处置与满贯概率基础', () => {
  it('其他家已收红桃时，即使关键牌齐全也不再虚报满贯', () => {
    const eightHearts = Array.from({ length: 8 }, (_, rank) => getCard(2, rank));
    const obs = observation({
      collected: {
        S: [],
        E: [PIG, SHEEP, TRANSFORMER, ...eightHearts],
        N: [getCard(2, 8)],
        W: [],
      },
      ownHand: [getCard(2, 0)],
    });

    const { threat } = threatFor(obs);
    expect(threat.seat.E.pAllRed).toBe(0);
    expect(threat.seat.E.pGrandSlam).toBe(0);
    expect(threat.opp.maxGrandSlamProgress).toBe(0);
    expect(threat.modes).not.toContain('break-opp-slam');
  });

  it('♥A + 少量小牌时，前期主动领出 ♥A 而不是一直留在手里', () => {
    const heartAce = getCard(2, 12);
    const heartTwo = getCard(2, 0);
    const heartFive = getCard(2, 3);
    const clubTwo = getCard(0, 0);
    const obs = observation({
      ownHand: [heartAce, heartTwo, heartFive, clubTwo],
      legalCards: [heartAce, heartTwo, heartFive, clubTwo],
      handSizes: { S: 4, E: 13, N: 13, W: 13 },
    });

    const { threat } = threatFor(obs);
    expect(threat.modes).toContain('heart-a-disposal');
    expect(choosePlay(obs)).toBe(heartAce);
  });

  it('非红桃墩且同伴赢墩时，优先把 ♥A 垫给同伴', () => {
    const heartAce = getCard(2, 12);
    const clubTwo = getCard(0, 0);
    const obs = observation({
      ownHand: [heartAce, clubTwo],
      legalCards: [heartAce, clubTwo],
      handSizes: { S: 2, E: 13, N: 13, W: 13 },
      currentTrick: {
        leader: 'E',
        plays: [play('E', getCard(3, 0)), play('N', getCard(3, 12)), play('W', getCard(3, 1))],
        leadSuit: 3,
        isFirstLed: false,
        isLastToPlay: true,
      },
    });

    const { threat } = threatFor(obs);
    expect(threat.modes).toContain('heart-a-disposal');
    expect(choosePlay(obs)).toBe(heartAce);
  });

  it('同伴已有负向变压器时，不把 ♥A 垫给同伴', () => {
    const heartAce = getCard(2, 12);
    const clubTwo = getCard(0, 0);
    const obs = observation({
      ownHand: [heartAce, clubTwo],
      legalCards: [heartAce, clubTwo],
      handSizes: { S: 2, E: 13, N: 13, W: 13 },
      collected: {
        S: [],
        E: [],
        N: [TRANSFORMER, getCard(2, 11), getCard(2, 10)],
        W: [],
      },
      currentTrick: {
        leader: 'E',
        plays: [play('E', getCard(3, 0)), play('N', getCard(3, 12)), play('W', getCard(3, 1))],
        leadSuit: 3,
        isFirstLed: false,
        isLastToPlay: true,
      },
    });

    const { threat } = threatFor(obs);
    expect(threat.modes).toContain('protect-transformer');
    expect(choosePlay(obs)).toBe(clubTwo);
  });
});

describe('滞留大牌：♥A + 大红桃', () => {
  it('R3-D1：持 ♥A Q 6 跟红桃时，用 ♥Q 抢下领出权而不是跟 ♥6', () => {
    // 北家首墩 ♠3、次墩 ♣6 已打出，第三墩西家领 ♥8、南家 ♥5、东家 ♥T。
    // 北家若跟 ♥6，东家以 ♥T 收下 -40，北家仍留 ♥A Q，之后会被迫用大红桃
    // 吃进整圈红桃甚至猪；若用 ♥Q 抢下领出权，北家可改走梅花让同伴上手，
    // 再借同伴的黑桃墩把 ♥A 垫掉。
    const clubTwo = getCard(0, 0);
    const clubAce = getCard(0, 12);
    const diamondThree = getCard(1, 1);
    const diamondFive = getCard(1, 3);
    const diamondSix = getCard(1, 4);
    const diamondSeven = getCard(1, 5);
    const diamondEight = getCard(1, 6);
    const diamondQueen = getCard(1, 10);
    const heartSix = getCard(2, 4);
    const heartQueen = getCard(2, 10);
    const heartAce = getCard(2, 12);

    const ownHand = [
      clubTwo,
      clubAce,
      diamondThree,
      diamondFive,
      diamondSix,
      diamondSeven,
      diamondEight,
      diamondQueen,
      heartSix,
      heartQueen,
      heartAce,
    ];

    const obs = observation({
      self: 'N',
      partner: 'S',
      team: 'A',
      opponentTeam: 'B',
      ownHand,
      ownOriginalHand: [...ownHand],
      legalCards: [heartSix, heartQueen, heartAce],
      handSizes: { S: 10, E: 10, N: 11, W: 10 },
      currentTrick: {
        leader: 'W',
        plays: [
          play('W', getCard(2, 6)),
          play('S', getCard(2, 3)),
          play('E', getCard(2, 8)),
        ],
        leadSuit: 2,
        isFirstLed: true,
        isLastToPlay: true,
      },
      trickHistory: [
        {
          leader: 'N',
          plays: [
            play('N', getCard(3, 1)),
            play('W', getCard(3, 11)),
            play('S', getCard(3, 8)),
            play('E', getCard(3, 4)),
          ],
          winner: 'W',
          points: 0,
          firstLedSuit: 3,
          isFirstLed: true,
        },
        {
          leader: 'W',
          plays: [
            play('W', getCard(0, 8)),
            play('S', getCard(0, 6)),
            play('E', getCard(0, 5)),
            play('N', getCard(0, 4)),
          ],
          winner: 'W',
          points: 0,
          firstLedSuit: 0,
          isFirstLed: true,
        },
      ],
      collected: { S: [], E: [], N: [], W: [] },
      round: {
        number: 3,
        isExtra: false,
        smallScores: { A: 0, B: 0 },
        dealsPlayed: 0,
        dealLimit: 20,
        lastPigCollector: null,
      },
      match: { format: 5, totalPigHeads: { A: 0, B: 2 }, rounds: [] },
      deal: { index: 1, leader: 'N', openingDeal: true },
    });

    const { knowledge, threat } = threatFor(obs);
    expect(threat.seat.N.pAllRed).toBeLessThan(0.2);
    expect(threat.modes).not.toContain('heart-a-disposal');
    expect(choosePlay(obs)).toBe(heartQueen);
    expect(scoreCandidate(heartQueen, obs, knowledge, threat)).toBeGreaterThan(
      scoreCandidate(heartSix, obs, knowledge, threat),
    );

    // 用 ♥Q 赢下第 3 墩后，北家应领 ♣2 让同伴上手，再借同伴的赢墩垫掉 ♥A；
    // 直接兑现 ♥A 会再收进一圈红桃，把刚抢回来的主动权又变成负分。
    const thirdTrick: Trick = {
      leader: 'W',
      plays: [
        play('W', getCard(2, 6)),
        play('S', getCard(2, 3)),
        play('E', getCard(2, 8)),
        play('N', heartQueen),
      ],
      winner: 'N',
      points: -40,
      firstLedSuit: 2,
      isFirstLed: true,
    };
    const remainingHand = ownHand.filter((card) => card !== heartQueen);
    const followUp = observation({
      ...obs,
      ownHand: remainingHand,
      legalCards: remainingHand,
      handSizes: { S: 10, E: 10, N: 10, W: 10 },
      currentTrick: {
        leader: 'N',
        plays: [],
        leadSuit: null,
        isFirstLed: false,
        isLastToPlay: false,
      },
      trickHistory: [...obs.trickHistory, thirdTrick],
      collected: {
        ...obs.collected,
        N: [getCard(2, 6), getCard(2, 3), getCard(2, 8), heartQueen],
      },
    });
    expect(choosePlay(followUp)).toBe(clubTwo);
    expect(getSuit(choosePlay(followUp))).not.toBe(2);

    // 同伴用 ♣K 接走 ♣2 后继续领黑桃；北家已无黑桃，应把 ♥A 垫到这一墩上，
    // 而不是继续留在手里，等着之后被迫用 ♥A 收进一圈红桃。
    const fourthTrick: Trick = {
      leader: 'N',
      plays: [
        play('N', clubTwo),
        play('W', getCard(0, 1)),
        play('S', getCard(0, 11)),
        play('E', getCard(0, 2)),
      ],
      winner: 'S',
      points: 0,
      firstLedSuit: 0,
      isFirstLed: true,
    };
    const afterDumpLead = remainingHand.filter((card) => card !== clubTwo);
    const dumpObs = observation({
      ...followUp,
      ownHand: afterDumpLead,
      legalCards: afterDumpLead,
      handSizes: { S: 9, E: 9, N: 9, W: 9 },
      currentTrick: {
        leader: 'S',
        plays: [
          play('S', getCard(3, 3)),
          play('W', getCard(3, 5)),
          play('E', getCard(3, 6)),
        ],
        leadSuit: 3,
        isFirstLed: true,
        isLastToPlay: true,
      },
      trickHistory: [...followUp.trickHistory, fourthTrick],
      collected: {
        ...followUp.collected,
        S: [clubTwo, getCard(0, 1), getCard(0, 11), getCard(0, 2)],
      },
      firstLedSuitStatus: { 0: 'LED', 1: 'NOT_LED', 2: 'LED', 3: 'LED' },
    });
    expect(choosePlay(dumpObs)).toBe(heartAce);
  });
});

describe('全红保护与破红：红桃去向', () => {
  const partnerHearts = [0, 1, 2, 3].map((rank) => getCard(2, rank));
  const enemyHearts = [0, 1, 2, 3, 4, 5, 6, 7].map((rank) => getCard(2, rank));
  const heartAce = getCard(2, 12);
  const heartSix = getCard(2, 4);
  const clubTwo = getCard(0, 0);

  /** 东家领黑桃，南家缺门；返回当前墩，赢家由参数指定。 */
  function voidTrick(winner: 'E' | 'N' | 'W'): PlayObservation['currentTrick'] {
    const plays =
      winner === 'N'
        ? [play('E', getCard(3, 0)), play('N', getCard(3, 12)), play('W', getCard(3, 1))]
        : winner === 'W'
          ? [play('E', getCard(3, 0)), play('N', getCard(3, 1)), play('W', getCard(3, 12))]
          : [play('E', getCard(3, 12)), play('N', getCard(3, 1)), play('W', getCard(3, 2))];
    return {
      leader: 'E',
      plays,
      leadSuit: 3,
      isFirstLed: false,
      isLastToPlay: true,
    };
  }

  it('同伴已收红桃且全红未被破时，不把红桃垫给非同伴', () => {
    for (const heart of [heartAce, heartSix]) {
      const obs = observation({
        ownHand: [heart, clubTwo],
        legalCards: [heart, clubTwo],
        handSizes: { S: 2, E: 12, N: 12, W: 12 },
        collected: { S: [], E: [], N: partnerHearts, W: [] },
        currentTrick: voidTrick('W'),
      });

      const { knowledge, threat } = threatFor(obs);
      expect(choosePlay(obs)).toBe(clubTwo);
      expect(scoreCandidate(heart, obs, knowledge, threat)).toBeLessThan(
        scoreCandidate(clubTwo, obs, knowledge, threat),
      );
    }
  });

  it('同伴全红未被破且当前赢家是同伴时，继续把红桃喂给同伴', () => {
    const obs = observation({
      ownHand: [heartAce, clubTwo],
      legalCards: [heartAce, clubTwo],
      handSizes: { S: 2, E: 12, N: 12, W: 12 },
      collected: { S: [], E: [], N: partnerHearts, W: [] },
      currentTrick: voidTrick('N'),
    });

    expect(choosePlay(obs)).toBe(heartAce);
  });

  it('同伴已收一圈红桃且赢着红桃墩时，不用 ♥K 盖过同伴的 ♥J', () => {
    const heartJack = getCard(2, 9);
    const heartKing = getCard(2, 11);
    const heartTen = getCard(2, 8);
    const heartSeven = getCard(2, 5);
    const spadeJack = getCard(3, 9);

    // 南家（同伴）已收一圈红桃，当前用 ♥J 领跑；北家手里有 ♥K/♥10/♥7。
    // 威胁模型的 pAllRed 会因为北家握着 ♥K 而算成 0，但北家完全可以把
    // 小牌喂给南家。此时用 ♥K 盖过同伴会直接破坏南家的全红。
    const obs = observation({
      self: 'N',
      partner: 'S',
      ownHand: [heartKing, heartTen, heartSeven],
      legalCards: [heartKing, heartTen, heartSeven],
      handSizes: { S: 6, E: 6, N: 3, W: 7 },
      collected: { S: partnerHearts, E: [], N: [], W: [] },
      litCards: [HEART_A, TRANSFORMER, PIG, SHEEP],
      litBy: {
        [HEART_A]: 'S',
        [TRANSFORMER]: 'S',
        [PIG]: 'S',
        [SHEEP]: 'W',
      },
      currentTrick: {
        leader: 'S',
        plays: [play('S', heartJack), play('E', spadeJack)],
        leadSuit: 2,
        isFirstLed: false,
        isLastToPlay: false,
      },
    });

    const chosen = choosePlay(obs);
    expect(chosen).not.toBe(heartKing);
    expect([heartTen, heartSeven]).toContain(chosen);

    const recommendation = recommendPlay(obs);
    expect(recommendation.principalConcern).toBe('partner-allred');
    expect(recommendation.reasons.join(' ')).not.toContain('保护已拿到变压器的同伴');
    expect(recommendation.reasons.join(' ')).not.toContain('避免把红桃/猪送进搭档的收牌区');
    expect(recommendation.inference).toContain('配合同伴收全红');
    expect(recommendation.inference).not.toContain('负分放大');
  });

  it('同伴全红未被破时，不主动领出 ♥A', () => {
    const obs = observation({
      ownHand: [heartAce, clubTwo],
      legalCards: [heartAce, clubTwo],
      handSizes: { S: 2, E: 12, N: 12, W: 12 },
      collected: { S: [], E: [], N: partnerHearts, W: [] },
    });

    expect(choosePlay(obs)).toBe(clubTwo);
  });

  it('其他家已收红桃、同伴全红已被破时，恢复普通垫牌，不再过度保护', () => {
    const obs = observation({
      ownHand: [heartAce, clubTwo],
      legalCards: [heartAce, clubTwo],
      handSizes: { S: 2, E: 12, N: 12, W: 12 },
      collected: {
        S: [],
        E: [getCard(2, 5)],
        N: partnerHearts,
        W: [],
      },
      currentTrick: voidTrick('W'),
    });

    const { threat } = threatFor(obs);
    expect(threat.seat.N.pAllRed).toBe(0);
    expect(choosePlay(obs)).toBe(heartAce);
  });

  it('敌方全红压力高时，把红桃垫给非目标敌方以破红', () => {
    const obs = observation({
      ownHand: [heartAce, clubTwo],
      legalCards: [heartAce, clubTwo],
      handSizes: { S: 2, E: 5, N: 12, W: 12 },
      collected: { S: [], E: enemyHearts, N: [], W: [] },
      currentTrick: voidTrick('W'),
    });

    const { threat } = threatFor(obs);
    expect(threat.modes).toContain('break-opp-allred');
    expect(choosePlay(obs)).toBe(heartAce);
  });

  it('敌方全红压力高且当前赢家就是目标时，不把红桃喂给目标', () => {
    const obs = observation({
      ownHand: [heartAce, clubTwo],
      legalCards: [heartAce, clubTwo],
      handSizes: { S: 2, E: 5, N: 12, W: 12 },
      collected: { S: [], E: enemyHearts, N: [], W: [] },
      currentTrick: voidTrick('E'),
    });

    const { knowledge, threat } = threatFor(obs);
    expect(threat.modes).toContain('break-opp-allred');
    expect(scoreCandidate(heartAce, obs, knowledge, threat)).toBeLessThan(
      scoreCandidate(clubTwo, obs, knowledge, threat),
    );
    expect(choosePlay(obs)).toBe(clubTwo);
  });
});

describe('满贯概率：关键牌硬事实与难度', () => {
  const hearts12 = Array.from({ length: 12 }, (_, rank) => getCard(2, rank));

  const blockedCases = [
    ['羊', SHEEP],
    ['猪', PIG],
    ['变压器', TRANSFORMER],
  ] as const;

  for (const [name, blockedCard] of blockedCases) {
    it(`其他家收到${name}时，本家满贯概率为 0`, () => {
      const ownKeys = [PIG, SHEEP, TRANSFORMER].filter((card) => card !== blockedCard);
      const obs = observation({
        ownHand: [getCard(2, 12)],
        handSizes: { S: 1, E: 0, N: 0, W: 0 },
        collected: {
          S: [...ownKeys, ...hearts12],
          E: [blockedCard],
          N: [],
          W: [],
        },
      });

      const { threat } = threatFor(obs);
      // 自己已经 12 张红桃 + 两张关键牌，全红概率很高；
      // 但羊/猪/变压器之一已被其他家收走，满贯必须为 0。
      expect(threat.seat.S.pAllRed).toBeGreaterThan(0.5);
      expect(threat.seat.S.pGrandSlam).toBe(0);
      expect(threat.own.maxGrandSlamProgress).toBe(0);
      expect(threat.modes).not.toContain('own-slam');
    });
  }

  it('持羊且方片短小时，满贯概率低于方片长且有大牌', () => {
    const collected = { S: [PIG, TRANSFORMER, ...hearts12], E: [], N: [], W: [] };
    const shortLow = observation({
      ownHand: [getCard(2, 12), SHEEP],
      handSizes: { S: 2, E: 9, N: 9, W: 9 },
      collected,
    });
    const longHigh = observation({
      ownHand: [
        getCard(2, 12),
        SHEEP,
        getCard(1, 12),
        getCard(1, 11),
        getCard(1, 10),
      ],
      handSizes: { S: 5, E: 9, N: 9, W: 9 },
      collected,
    });

    const shortThreat = threatFor(shortLow).threat;
    const longThreat = threatFor(longHigh).threat;
    // 方片短且没有 Q/K/A 时，♦J 很容易被别人的大牌抢走；
    // 方片长且自己持有 Q/K/A 时，羊更稳，满贯概率应更高。
    expect(shortThreat.seat.S.pGrandSlam).toBeLessThan(longThreat.seat.S.pGrandSlam);
    expect(shortThreat.seat.S.pGrandSlam).toBeLessThan(0.85);
    expect(longThreat.seat.S.pGrandSlam).toBeGreaterThan(0.9);
  });

  it('其他花色持有硬控制张时，满贯完成度获得加成但不超过全红概率', () => {
    const weakObs = observation({
      ownHand: [HEART_A, getCard(0, 0)],
      handSizes: { S: 2, E: 11, N: 11, W: 11 },
    });
    const strongObs = observation({
      ownHand: [HEART_A, getCard(0, 12), getCard(1, 12), getCard(3, 12)],
      handSizes: { S: 4, E: 10, N: 10, W: 10 },
    });
    const weak = threatFor(weakObs);
    const strong = threatFor(strongObs);
    expect(sideSuitGrandSlamFactor('S', weak.knowledge)).toBe(1);
    expect(sideSuitGrandSlamFactor('S', strong.knowledge)).toBeGreaterThan(1.2);
    // 加成只作用于完成度，不能突破全红概率上限。
    expect(strong.threat.seat.S.pGrandSlam).toBeLessThanOrEqual(
      strong.threat.seat.S.pAllRed + 1e-12,
    );
  });

  it('持猪且黑桃短时，早期落猪仍可视为能收下，满贯概率高于后期', () => {
    const collected = { S: [SHEEP, TRANSFORMER, ...hearts12], E: [], N: [], W: [] };
    const base = {
      ownHand: [getCard(2, 12), PIG],
      handSizes: { S: 2, E: 9, N: 9, W: 9 },
      collected,
    };

    const early = threatFor(observation(base)).threat;
    const late = threatFor(
      observation({
        ...base,
        trickHistory: Array.from({ length: 10 }, () => emptyTrick('S')),
      }),
    ).threat;

    // 早期落猪通常无人抢，黑桃短不构成障碍；越到后期越可能被针对。
    expect(early.seat.S.pGrandSlam).toBeGreaterThan(late.seat.S.pGrandSlam);
    expect(early.seat.S.pGrandSlam).toBeGreaterThan(0.9);
  });
});

describe('出牌观察：信息边界', () => {
  it('观察对象不包含其他座位的手牌或原始手牌', () => {
    const deal = {
      index: 1,
      seed: 42,
      hands: {
        S: [getCard(2, 0)],
        E: [getCard(2, 1)],
        N: [getCard(2, 2)],
        W: [getCard(2, 3)],
      },
      originalHands: {
        S: [getCard(2, 0)],
        E: [getCard(2, 1)],
        N: [getCard(2, 2)],
        W: [getCard(2, 3)],
      },
      leader: 'S' as Position,
      openingDeal: false,
      litCards: [],
      litBy: {},
      autoLitCards: [],
      submissions: { S: [], E: [], N: [], W: [] },
      submitted: { S: true, E: true, N: true, W: true },
      allKeyCardsLit: false,
      firstLedSuitStatus: { ...NOT_LED },
      tricks: [],
      currentTrick: {
        leader: 'S' as Position,
        plays: [],
        winner: null,
        points: 0,
        firstLedSuit: null,
        isFirstLed: false,
      },
      nextPlayer: 'S' as Position,
      collected: { S: [], E: [], N: [], W: [] },
      pigCollector: null,
      phase: 'playing' as const,
      score: null,
      lastAction: null,
    };
    const obs = buildPlayObservation({
      deal,
      self: 'S',
      round: {
        number: 1,
        isExtra: false,
        smallScores: { A: 0, B: 0 },
        dealsPlayed: 1,
        lastPigCollector: null,
      },
      match: { format: 5, totalPigHeads: { A: 0, B: 0 }, rounds: [] },
      config: { dealLimit: 20 },
      legalCards: [getCard(2, 0)],
    });

    expect(Object.keys(obs)).not.toContain('hands');
    expect(Object.keys(obs)).not.toContain('originalHands');
    // 发牌种子不能进入观察，否则 AI 可以离线反推整副隐藏手牌。
    expect(Object.keys(obs.deal)).not.toContain('seed');
    expect(obs.ownHand).toEqual([getCard(2, 0)]);
    expect(obs.handSizes.E).toBe(13);
  });

  it('隐藏手牌不同但公开观察相同时，AI 出牌完全相同', () => {
    const allCards = Array.from({ length: 52 }, (_, card) => card);
    const ownHand = allCards.slice(0, 13);
    const rest = allCards.slice(13);
    const hiddenA = {
      E: rest.slice(0, 13),
      N: rest.slice(13, 26),
      W: rest.slice(26),
    };
    const shifted = [...rest.slice(7), ...rest.slice(0, 7)];
    const hiddenB = {
      E: shifted.slice(0, 13),
      N: shifted.slice(13, 26),
      W: shifted.slice(26),
    };

    const round = {
      number: 1,
      isExtra: false,
      smallScores: { A: 0, B: 0 },
      dealsPlayed: 1,
      lastPigCollector: null,
    };
    const match = { format: 5 as const, totalPigHeads: { A: 0, B: 0 }, rounds: [] };
    const config = { dealLimit: 20 };
    const obsA = buildPlayObservation({
      deal: dealWithHiddenHands(ownHand, hiddenA),
      self: 'S',
      round,
      match,
      config,
      legalCards: [...ownHand],
    });
    const obsB = buildPlayObservation({
      deal: dealWithHiddenHands(ownHand, hiddenB),
      self: 'S',
      round,
      match,
      config,
      legalCards: [...ownHand],
    });

    expect(obsA).toEqual(obsB);
    expect(choosePlay(obsA)).toBe(choosePlay(obsB));
  });

  it('采样种子只由公开局内进度派生，不随发牌种子或隐藏手牌变化', () => {
    const allCards = Array.from({ length: 52 }, (_, card) => card);
    const ownHand = allCards.slice(0, 13);
    const rest = allCards.slice(13);
    const hiddenA = {
      E: rest.slice(0, 13),
      N: rest.slice(13, 26),
      W: rest.slice(26),
    };
    const shifted = [...rest.slice(7), ...rest.slice(0, 7)];
    const hiddenB = {
      E: shifted.slice(0, 13),
      N: shifted.slice(13, 26),
      W: shifted.slice(26),
    };
    const round = {
      number: 1,
      isExtra: false,
      smallScores: { A: 0, B: 0 },
      dealsPlayed: 1,
      lastPigCollector: null,
    };
    const match = { format: 5 as const, totalPigHeads: { A: 0, B: 0 }, rounds: [] };
    const config = { dealLimit: 20 };
    const dealA = dealWithHiddenHands(ownHand, hiddenA);
    const dealB = { ...dealWithHiddenHands(ownHand, hiddenB), seed: 99 };

    const obsA = buildPlayObservation({
      deal: dealA,
      self: 'S',
      round,
      match,
      config,
      legalCards: [...ownHand],
    });
    const obsB = buildPlayObservation({
      deal: dealB,
      self: 'S',
      round,
      match,
      config,
      legalCards: [...ownHand],
    });

    // 发牌种子不同、隐藏手牌不同，但公开进度相同：采样种子必须相同。
    expect(obsA.samplingSeed).toBe(obsB.samplingSeed);
  });

  it('固定公开观察与固定种子下，出牌确定', () => {
    const obs = observation({
      ownHand: [getCard(1, 12), getCard(0, 0)],
      legalCards: [getCard(1, 12), getCard(0, 0)],
      handSizes: { S: 2, E: 13, N: 13, W: 13 },
    });
    expect(choosePlay(obs)).toBe(choosePlay(obs));
  });

  it('推荐解释返回合法牌、理由、公开推断与备选，且可强制解释指定合法牌', () => {
    const ownHand = [getCard(1, 12), getCard(0, 0), getCard(2, 5)];
    const obs = observation({
      ownHand,
      legalCards: [...ownHand],
      handSizes: { S: 3, E: 13, N: 13, W: 13 },
    });

    const rec = recommendPlay(obs);
    expect(obs.legalCards).toContain(rec.card);
    expect(rec.title).toBe(`推荐出 ${cardLabel(rec.card)}`);
    expect(rec.reasons.length).toBeGreaterThan(0);
    expect(rec.reasons[0]).toContain('当前主要矛盾');
    expect(rec.principalConcern).toBeTruthy();
    expect(rec.inference.length).toBeGreaterThan(0);
    expect(rec.breakdown.card).toBe(rec.card);
    expect(rec.alternatives.every((item) => item.card !== rec.card)).toBe(true);
    expect(rec.alternatives.length).toBeLessThanOrEqual(2);
    expect(recommendPlay(obs)).toEqual(rec);

    const forced = obs.legalCards[obs.legalCards.length - 1];
    const forcedRec = recommendPlay(obs, { preferredCard: forced });
    expect(forcedRec.card).toBe(forced);
    expect(forcedRec.title).toBe(`推荐出 ${cardLabel(forced)}`);
  });
});

describe('破敌全红的代价门槛', () => {
  function factorFor(
    ownSmall: number,
    oppOverrides: { pPositive1000?: number; pGrandSlamAny?: number; maxGrandSlamProgress?: number } = {},
    extra: { negativeRiskValue?: number; transformerLitBy?: Position } = {},
  ): number {
    const obs = observation({
      round: {
        number: 1,
        isExtra: false,
        smallScores: { A: ownSmall, B: 100 },
        dealsPlayed: 1,
        dealLimit: 20,
        lastPigCollector: null,
      },
      litCards: extra.transformerLitBy ? [TRANSFORMER] : [],
      litBy: extra.transformerLitBy ? { [TRANSFORMER]: extra.transformerLitBy } : {},
    });
    const { knowledge, threat } = threatFor(obs);
    const hopelessOpp = {
      ...threat.opp,
      pPositive1000: 0.05,
      pGrandSlamAny: 0.05,
      maxGrandSlamProgress: 0.3,
    };
    return breakAllRedValueFactor(obs, knowledge, {
      ...threat,
      opp: { ...hopelessOpp, ...oppOverrides },
      remaining: {
        ...threat.remaining,
        negativeRiskValue:
          extra.negativeRiskValue ?? threat.remaining.negativeRiskValue,
      },
    });
  }

  it('己方接近 -1000 且敌方无法 +1000/满贯时，不主动为破红付出额外代价', () => {
    expect(factorFor(-800)).toBeCloseTo(0.2, 5);
  });

  it('敌方仍有 +1000 路线时，保留破红价值', () => {
    expect(factorFor(-800, { pPositive1000: 0.6 })).toBe(1);
  });

  it('敌方仍有满贯路线时，保留破红价值', () => {
    expect(factorFor(-800, { pGrandSlamAny: 0.2 })).toBe(1);
    expect(factorFor(-800, { maxGrandSlamProgress: 0.7 })).toBe(1);
  });

  it('己方尚未接近 -1000 时，破红价值不受影响', () => {
    expect(factorFor(-600)).toBe(1);
  });

  it('破红本身会把己方推过 -1000、而敌方又无 +1000/满贯路线时，容忍敌方收齐', () => {
    expect(factorFor(-500, {}, { negativeRiskValue: 600 })).toBeCloseTo(0.2, 5);
  });

  it('敌方同伴亮变压器时，破红负分被放大 4 倍，不再保留主动破红溢价', () => {
    expect(
      factorFor(-500, {}, { negativeRiskValue: 600, transformerLitBy: 'E' }),
    ).toBe(0);
  });

  it('破红风险仍不足以越过 -1000 时，不提前放弃破红', () => {
    expect(factorFor(-500, {}, { negativeRiskValue: 200 })).toBe(1);
  });

  it('己方接近 -1000 且敌方无 +1000 路线时，不主动领 ♥A 破红；敌方仍可 +1000 时保留破红', () => {
    const heartA = getCard(2, 12);
    const ownHand = [heartA, getCard(3, 12), getCard(0, 0), getCard(0, 1)];
    const oppHearts = [12, 11, 10, 9, 8, 7, 6, 5, 4, 3].map((rank) => getCard(2, rank));
    const makeObs = (oppScore: number) =>
      observation({
        ownHand,
        ownOriginalHand: [...ownHand],
        legalCards: [...ownHand],
        handSizes: { S: 4, E: 3, N: 13, W: 13 },
        collected: { S: [], E: oppHearts, N: [], W: [] },
        round: {
          number: 1,
          isExtra: false,
          smallScores: { A: -800, B: oppScore },
          dealsPlayed: 1,
          dealLimit: 20,
          lastPigCollector: null,
        },
        litCards: [PIG, TRANSFORMER],
        litBy: { [PIG]: 'S', [TRANSFORMER]: 'N' },
      });

    expect(choosePlay(makeObs(100))).not.toBe(heartA);
    expect(choosePlay(makeObs(900))).toBe(heartA);
  });
});

describe('HAKJ + 无分小红桃：第一轮 ♥J，第二/三轮 ♥K/♥A', () => {
  const heartK = getCard(2, 11);
  const heartJ = getCard(2, 9);
  const heart4 = getCard(2, 2);
  const fillers = [
    getCard(0, 0), getCard(0, 1), getCard(0, 2),
    getCard(1, 0), getCard(1, 1), getCard(1, 2),
    getCard(3, 0), getCard(3, 1), getCard(3, 2),
  ];
  const originalHand = [HEART_A, heartK, heartJ, heart4, ...fillers];

  function heartFollowObservation(
    hand: number[],
    trickHistory: Trick[] = [],
    collected: Record<Position, number[]> = { S: [], E: [], N: [], W: [] },
    leadCard: number = getCard(2, 0),
  ): PlayObservation {
    return observation({
      self: 'N',
      partner: 'S',
      team: 'A',
      opponentTeam: 'B',
      ownHand: hand,
      ownOriginalHand: [...originalHand],
      legalCards: hand.filter((card) => getSuit(card) === 2),
      handSizes: { S: 13 - trickHistory.length, E: 13 - trickHistory.length, N: hand.length, W: 13 - trickHistory.length },
      trickHistory,
      collected,
      currentTrick: {
        leader: 'E',
        plays: [play('E', leadCard)],
        leadSuit: 2,
        isFirstLed: false,
        isLastToPlay: false,
      },
    });
  }

  function heartTrick(leader: Position, cards: number[], winner: Position): Trick {
    const order: Position[] = ['S', 'E', 'N', 'W'];
    const start = order.indexOf(leader);
    return {
      leader,
      plays: cards.map((card, index) => play(order[(start + index) % 4], card)),
      winner,
      points: cards.reduce((sum, card) => sum + (getSuit(card) === 2 ? -10 : 0), 0),
      firstLedSuit: 2,
      isFirstLed: false,
    };
  }

  it('第一轮跟敌方红桃时，优先用 ♥J 探路，不先放 ♥4', () => {
    // 敌方先出 ♥Q：J 会输掉这一墩，但正好把 Q 逼出来，K/A 仍保留在后面两轮。
    const chosen = choosePlay(heartFollowObservation([...originalHand], [], { S: [], E: [], N: [], W: [] }, getCard(2, 10)));
    expect(chosen).toBe(heartJ);
  });

  it('获得出牌权后，HAKJ4 主动领 ♥J 探路，而不是把大牌留到最后', () => {
    const other: Trick = {
      leader: 'S',
      plays: [play('S', getCard(0, 3)), play('E', getCard(0, 4)), play('N', getCard(0, 5)), play('W', getCard(0, 6))],
      winner: 'S',
      points: 0,
      firstLedSuit: 0,
      isFirstLed: false,
    };
    const obs = observation({
      self: 'N',
      partner: 'S',
      team: 'A',
      opponentTeam: 'B',
      ownHand: originalHand.filter((card) => card !== getCard(0, 5)),
      ownOriginalHand: [...originalHand],
      legalCards: originalHand.filter((card) => card !== getCard(0, 5)),
      handSizes: { S: 12, E: 12, N: 12, W: 12 },
      trickHistory: [other],
      collected: { S: [getCard(0, 3), getCard(0, 4), getCard(0, 5), getCard(0, 6)], E: [], N: [], W: [] },
      currentTrick: {
        leader: 'N',
        plays: [],
        leadSuit: null,
        isFirstLed: false,
        isLastToPlay: false,
      },
    });
    expect(choosePlay(obs)).toBe(heartJ);
  });

  it('第二轮跟红桃时，用 ♥K 吃住', () => {
    const first = heartTrick('E', [getCard(2, 0), getCard(2, 3), heartJ, getCard(2, 4)], 'N');
    const chosen = choosePlay(
      heartFollowObservation(
        [HEART_A, heartK, heart4, ...fillers],
        [first],
        { S: [], E: [], N: [getCard(2, 0), getCard(2, 3), heartJ, getCard(2, 4)], W: [] },
      ),
    );
    expect(chosen).toBe(heartK);
  });

  it('第三轮跟红桃时，用 ♥A 吃住', () => {
    const first = heartTrick('E', [getCard(2, 0), getCard(2, 3), heartJ, getCard(2, 4)], 'N');
    const second = heartTrick('E', [getCard(2, 1), getCard(2, 5), heartK, getCard(2, 6)], 'N');
    // 再插一墩非红桃，确保“前 3 墩保护小红桃”的惩罚已经关闭，
    // 此时仍然选择 ♥A 吃住，验证的是主动红桃顺序而不是小红桃惩罚。
    const other: Trick = {
      leader: 'S',
      plays: [play('S', getCard(0, 3)), play('E', getCard(0, 4)), play('N', getCard(0, 5)), play('W', getCard(0, 6))],
      winner: 'S',
      points: 0,
      firstLedSuit: 0,
      isFirstLed: false,
    };
    const chosen = choosePlay(
      heartFollowObservation(
        [HEART_A, heart4, ...fillers.filter((card) => card !== getCard(0, 5))],
        [first, second, other],
        {
          S: [getCard(0, 3), getCard(0, 4), getCard(0, 5), getCard(0, 6)],
          E: [],
          N: [getCard(2, 0), getCard(2, 3), heartJ, getCard(2, 4), getCard(2, 1), getCard(2, 5), heartK, getCard(2, 6)],
          W: [],
        },
      ),
    );
    expect(chosen).toBe(HEART_A);
  });
});

describe('HAKQ + 无分小红桃：前三墩先大后小', () => {
  // 北家持 ♥A/K/Q/3，前三墩不能先把 ♥3 放掉，应先用 A/K/Q 探红桃分布。
  const ownHand = [
    HEART_A,
    getCard(2, 11), // ♥K
    getCard(2, 10), // ♥Q
    getCard(2, 1), // ♥3
    getCard(0, 0), getCard(0, 1), getCard(0, 2),
    getCard(1, 0), getCard(1, 1), getCard(1, 2),
    getCard(3, 0), getCard(3, 1), getCard(3, 2),
  ];

  function heartFollowObservation(trickHistory: Trick[] = []): PlayObservation {
    return observation({
      self: 'N',
      partner: 'S',
      team: 'A',
      opponentTeam: 'B',
      ownHand,
      ownOriginalHand: [...ownHand],
      legalCards: [HEART_A, getCard(2, 11), getCard(2, 10), getCard(2, 1)],
      handSizes: { S: 13, E: 12, N: 13, W: 13 },
      trickHistory,
      currentTrick: {
        leader: 'E',
        plays: [play('E', getCard(2, 0))],
        leadSuit: 2,
        isFirstLed: false,
        isLastToPlay: false,
      },
    });
  }

  it('前三墩跟敌方红桃时，不先垫 ♥3，而是先打 A/K/Q', () => {
    const chosen = choosePlay(heartFollowObservation());
    expect(getSuit(chosen)).toBe(2);
    expect(getRank(chosen)).toBeGreaterThanOrEqual(9);
  });

  it('打完前三墩后，允许用 ♥3 安全跟牌', () => {
    const history: Trick[] = [
      {
        leader: 'S',
        plays: [play('S', getCard(0, 3)), play('E', getCard(0, 4)), play('N', getCard(0, 5)), play('W', getCard(0, 6))],
        winner: 'S',
        points: 0,
        firstLedSuit: 0,
        isFirstLed: false,
      },
      {
        leader: 'S',
        plays: [play('S', getCard(1, 3)), play('E', getCard(1, 4)), play('N', getCard(1, 5)), play('W', getCard(1, 6))],
        winner: 'S',
        points: 0,
        firstLedSuit: 1,
        isFirstLed: false,
      },
      {
        leader: 'S',
        plays: [play('S', getCard(3, 3)), play('E', getCard(3, 4)), play('N', getCard(3, 5)), play('W', getCard(3, 6))],
        winner: 'S',
        points: 0,
        firstLedSuit: 3,
        isFirstLed: false,
      },
    ];
    const chosen = choosePlay(heartFollowObservation(history));
    expect(chosen).toBe(getCard(2, 1));
  });
});

describe('高全红牌型：先探路或先拔控张，不先送小红桃', () => {
  const fillers = [
    getCard(0, 0), getCard(0, 1), getCard(0, 2), getCard(0, 3),
    getCard(1, 0), getCard(1, 1), getCard(1, 2),
    getCard(3, 0),
  ];

  function openingObservation(hearts: number[]): PlayObservation {
    const ownHand = [...hearts, ...fillers.slice(0, 13 - hearts.length)];
    return observation({
      self: 'N',
      partner: 'S',
      team: 'A',
      opponentTeam: 'B',
      ownHand,
      ownOriginalHand: [...ownHand],
      legalCards: [...ownHand],
      handSizes: { S: 13, E: 13, N: 13, W: 13 },
      currentTrick: {
        leader: 'N',
        plays: [],
        leadSuit: null,
        isFirstLed: false,
        isLastToPlay: false,
      },
    });
  }

  it('HAK1073：首引 ♥10 探缺口，而不是先拔 A/K 或先送 ♥3', () => {
    const obs = openingObservation([
      HEART_A,
      getCard(2, 11),
      getCard(2, 8),
      getCard(2, 5),
      getCard(2, 1),
    ]);
    const { threat } = threatFor(obs);
    expect(threat.seat.N.allRedShape?.probability ?? 0).toBeGreaterThan(0.15);
    expect(choosePlay(obs)).toBe(getCard(2, 8));
  });

  it('HAKQ9 / HAKJ43：缺口正下方有中张时，先引那张探路', () => {
    const nine = openingObservation([
      HEART_A,
      getCard(2, 11),
      getCard(2, 10),
      getCard(2, 7),
    ]);
    expect(choosePlay(nine)).toBe(getCard(2, 7));

    const jack = openingObservation([
      HEART_A,
      getCard(2, 11),
      getCard(2, 9),
      getCard(2, 2),
      getCard(2, 1),
    ]);
    expect(choosePlay(jack)).toBe(getCard(2, 9));
  });

  it('HAKQxx：缺口下方没有中张时，直接从 A/K/Q 开始拔', () => {
    const obs = openingObservation([
      HEART_A,
      getCard(2, 11),
      getCard(2, 10),
      getCard(2, 3),
      getCard(2, 2),
    ]);
    const chosen = choosePlay(obs);
    expect(getSuit(chosen)).toBe(2);
    expect(getRank(chosen)).toBeGreaterThanOrEqual(10);
  });

  it('HAKQJx：全红概率很高时按 A/K/Q/J 先拔，不先送 x', () => {
    const obs = openingObservation([
      HEART_A,
      getCard(2, 11),
      getCard(2, 10),
      getCard(2, 9),
      getCard(2, 0),
    ]);
    const { threat } = threatFor(obs);
    expect(threat.seat.N.allRedShape?.probability ?? 0).toBeGreaterThan(0.7);
    const chosen = choosePlay(obs);
    expect(getSuit(chosen)).toBe(2);
    expect(getRank(chosen)).toBeGreaterThanOrEqual(9);
  });

  it('防守方短红桃持 ♥Q 时，敌方接近全红则主动领 ♥Q 吃一圈', () => {
    const heartQueen = getCard(2, 10);
    const heartTwo = getCard(2, 0);
    const ownHand = [
      heartQueen,
      heartTwo,
      getCard(0, 3), getCard(0, 4), getCard(0, 5),
      getCard(1, 3), getCard(1, 4),
      getCard(3, 3), getCard(3, 4),
    ];
    const collectedHearts = Array.from({ length: 8 }, (_, rank) => getCard(2, rank));
    const obs = observation({
      self: 'N',
      partner: 'S',
      team: 'A',
      opponentTeam: 'B',
      ownHand,
      ownOriginalHand: [...ownHand],
      legalCards: [...ownHand],
      handSizes: { S: 9, E: 5, N: 9, W: 9 },
      collected: { S: [], E: collectedHearts, N: [], W: [] },
      currentTrick: {
        leader: 'N',
        plays: [],
        leadSuit: null,
        isFirstLed: false,
        isLastToPlay: false,
      },
    });
    const { threat } = threatFor(obs);
    expect(threat.modes).toContain('break-opp-allred');
    expect(choosePlay(obs)).toBe(heartQueen);
  });
});

describe('♥QJ106 跟红桃：先出中间张，保留小红桃', () => {
  const heartQ = getCard(2, 10);
  const heartJ = getCard(2, 9);
  const heart10 = getCard(2, 8);
  const heart6 = getCard(2, 4);
  const fillers = [
    getCard(0, 0), getCard(0, 1), getCard(0, 2),
    getCard(1, 0), getCard(1, 1), getCard(1, 2),
    getCard(3, 0), getCard(3, 1), getCard(3, 2),
  ];
  const ownHand = [heartQ, heartJ, heart10, heart6, ...fillers];

  function heartFollowObservation(): PlayObservation {
    return observation({
      self: 'N',
      partner: 'S',
      team: 'A',
      opponentTeam: 'B',
      ownHand: [...ownHand],
      ownOriginalHand: [...ownHand],
      legalCards: [heartQ, heartJ, heart10, heart6],
      handSizes: { S: 13, E: 12, N: 13, W: 13 },
      litCards: [HEART_A],
      litBy: { [HEART_A]: 'E' },
      currentTrick: {
        leader: 'E',
        plays: [play('E', getCard(2, 0))],
        leadSuit: 2,
        isFirstLed: false,
        isLastToPlay: false,
      },
      deal: { index: 3, leader: 'E', openingDeal: false },
    });
  }

  it('东亮♥A、东领小红桃时，北家先跟 ♥10，不先打掉 ♥6', () => {
    // 复现：北持 ♥QJ106，若第一轮先出 ♥6，手里只剩 QJ10，下一轮红桃
    // 只能用 ♥10 跟牌并吃进猪。先出中间张 ♥10，把 ♥6 留作后续安全脱手张。
    const obs = heartFollowObservation();
    const { knowledge, threat } = threatFor(obs);
    expect(scoreCandidate(heart10, obs, knowledge, threat)).toBeGreaterThan(
      scoreCandidate(heart6, obs, knowledge, threat),
    );
    expect(choosePlay(obs)).toBe(heart10);
  });
});

describe('队内约定信号与卖牌结构', () => {
  function leadObservation(ownHand: number[], overrides: Partial<PlayObservation> = {}) {
    return observation({
      ownHand: [...ownHand],
      ownOriginalHand: [...ownHand],
      legalCards: [...ownHand],
      handSizes: { S: ownHand.length, E: ownHand.length, N: ownHand.length, W: ownHand.length },
      ...overrides,
    });
  }

  it('需要卖猪且红桃只有两张时，第一次领出优先短门红桃', () => {
    const ownHand = [
      PIG,
      getCard(3, 0),
      getCard(3, 1),
      getCard(3, 2),
      getCard(2, 11), // ♥K
      getCard(2, 7), // ♥9
      getCard(1, 3),
      getCard(1, 4),
      getCard(1, 5),
      getCard(1, 6),
      getCard(0, 3),
      getCard(0, 4),
      getCard(0, 5),
    ];
    const obs = leadObservation(ownHand);
    const chosen = choosePlay(obs);
    expect(getSuit(chosen)).toBe(2);
    expect([getCard(2, 11), getCard(2, 7)]).toContain(chosen);
  });

  it('HAKx 跟红桃时先吃后不吃：先打 ♥A/♥K，不先放小红桃', () => {
    const heartA = getCard(2, 12);
    const heartK = getCard(2, 11);
    const heart4 = getCard(2, 2);
    const ownHand = [heartA, heartK, heart4];
    const obs = leadObservation(ownHand, {
      currentTrick: {
        leader: 'E',
        plays: [play('E', getCard(2, 0))],
        leadSuit: 2,
        isFirstLed: false,
        isLastToPlay: false,
      },
    });
    const chosen = choosePlay(obs);
    expect([heartA, heartK]).toContain(chosen);
  });

  it('HKQx 跟红桃时先吃后不吃：先打 ♥K/♥Q，不先放小红桃', () => {
    const heartK = getCard(2, 11);
    const heartQ = getCard(2, 10);
    const heart5 = getCard(2, 3);
    const ownHand = [heartK, heartQ, heart5];
    const obs = leadObservation(ownHand, {
      currentTrick: {
        leader: 'E',
        plays: [play('E', getCard(2, 0))],
        leadSuit: 2,
        isFirstLed: false,
        isLastToPlay: false,
      },
    });
    const chosen = choosePlay(obs);
    expect([heartK, heartQ]).toContain(chosen);
  });

  it('无猪且无短黑桃猪圈时，第一次领出小黑桃发无猪信号', () => {
    const ownHand = [
      getCard(3, 0),
      getCard(3, 1),
      getCard(3, 2),
      getCard(2, 0),
      getCard(2, 1),
      getCard(2, 2),
      getCard(1, 0),
      getCard(1, 1),
      getCard(1, 2),
      getCard(0, 0),
      getCard(0, 1),
      getCard(0, 2),
      getCard(0, 3),
    ];
    const obs = leadObservation(ownHand);
    expect(getSuit(choosePlay(obs))).toBe(3);
  });

  it('同伴未亮羊时，持 ♦AKxx 第一次领出 ♦A 表示还有 ♦K', () => {
    const diamondA = getCard(1, 12);
    const ownHand = [
      diamondA,
      getCard(1, 11),
      getCard(1, 3),
      getCard(1, 4),
      getCard(3, 0),
      getCard(3, 1),
      getCard(3, 2),
      getCard(2, 0),
      getCard(2, 1),
      getCard(2, 2),
      getCard(0, 0),
      getCard(0, 1),
      getCard(0, 2),
    ];
    const obs = leadObservation(ownHand);
    expect(choosePlay(obs)).toBe(diamondA);
  });

  it('自己亮羊且同伴首引小方块后，第二轮主动领 ♦J 交给同伴的 ♦A', () => {
    const ownHand = [
      SHEEP,
      getCard(0, 0),
      getCard(0, 1),
      getCard(3, 0),
      getCard(3, 1),
      getCard(2, 0),
      getCard(2, 1),
    ];
    const firstDiamondTrick: Trick = {
      leader: 'S',
      plays: [
        play('S', getCard(1, 3)), // ♦5，表示还有 ♦A
        play('E', getCard(0, 5)),
        play('N', getCard(0, 6)),
        play('W', getCard(0, 7)),
      ],
      winner: 'S',
      points: 0,
      firstLedSuit: 1,
      isFirstLed: false,
    };
    const obs = observation({
      self: 'N',
      partner: 'S',
      team: 'A',
      opponentTeam: 'B',
      ownHand,
      ownOriginalHand: [...ownHand],
      legalCards: [SHEEP, getCard(0, 0)],
      handSizes: { S: 7, E: 7, N: 7, W: 7 },
      litCards: [SHEEP],
      litBy: { [SHEEP]: 'N' },
      trickHistory: [firstDiamondTrick],
      currentTrick: {
        leader: 'N',
        plays: [],
        leadSuit: null,
        isFirstLed: false,
        isLastToPlay: false,
      },
    });
    expect(choosePlay(obs)).toBe(SHEEP);
  });

  it('同伴第二轮出 ♦A 时，亮羊者跟 ♦J 把羊交给同伴', () => {
    const ownHand = [SHEEP, getCard(0, 0), getCard(3, 0), getCard(2, 0)];
    const firstDiamondTrick: Trick = {
      leader: 'S',
      plays: [
        play('S', getCard(1, 3)),
        play('E', getCard(0, 5)),
        play('N', getCard(0, 6)),
        play('W', getCard(0, 7)),
      ],
      winner: 'S',
      points: 0,
      firstLedSuit: 1,
      isFirstLed: false,
    };
    const obs = observation({
      self: 'N',
      partner: 'S',
      team: 'A',
      opponentTeam: 'B',
      ownHand,
      ownOriginalHand: [...ownHand],
      legalCards: [SHEEP],
      handSizes: { S: 7, E: 7, N: 4, W: 7 },
      litCards: [SHEEP],
      litBy: { [SHEEP]: 'N' },
      trickHistory: [firstDiamondTrick],
      currentTrick: {
        leader: 'S',
        plays: [play('S', getCard(1, 12))], // 第二轮 ♦A
        leadSuit: 1,
        isFirstLed: false,
        isLastToPlay: false,
      },
    });
    expect(choosePlay(obs)).toBe(SHEEP);
  });
});

describe('领出：连张荣誉牌先大后小', () => {
  it('持 ♦KQ 时先领 ♦K，不先领 ♦Q 否认 ♦K', () => {
    const diamondK = getCard(1, 11);
    const diamondQ = getCard(1, 10);
    const ownHand = [
      diamondK,
      diamondQ,
      getCard(1, 2),
      getCard(1, 3),
      getCard(0, 1),
      getCard(0, 2),
      getCard(0, 3),
      getCard(3, 0),
      getCard(3, 1),
      getCard(3, 2),
      getCard(3, 3),
      getCard(2, 0),
    ];
    const prior: Trick = {
      leader: 'N',
      plays: [
        play('N', getCard(0, 0)),
        play('E', getCard(0, 5)),
        play('S', getCard(0, 6)),
        play('W', getCard(0, 7)),
      ],
      winner: 'W',
      points: 0,
      firstLedSuit: 0,
      isFirstLed: false,
    };
    const obs = observation({
      self: 'N',
      partner: 'S',
      team: 'A',
      opponentTeam: 'B',
      ownHand,
      ownOriginalHand: [...ownHand, getCard(0, 0)],
      legalCards: [...ownHand],
      handSizes: { N: 12, E: 12, S: 12, W: 12 },
      trickHistory: [prior],
      currentTrick: {
        leader: 'N',
        plays: [],
        leadSuit: null,
        isFirstLed: false,
        isLastToPlay: false,
      },
      deal: { index: 1, leader: 'N', openingDeal: false },
    });
    const { knowledge, threat } = threatFor(obs);

    expect(scoreCandidate(diamondK, obs, knowledge, threat)).toBeGreaterThan(
      scoreCandidate(diamondQ, obs, knowledge, threat),
    );
    expect(choosePlay(obs)).toBe(diamondK);
  });
});

describe('读牌：跟出 2 的软缺门推断', () => {
  // 不含猪/羊/变压器/♥A 的 12 张普通牌，避免测试手牌与关键牌归属冲突。
  const twelveNonKeyCards = [
    ...Array.from({ length: 8 }, (_, rank) => getCard(0, rank)), // ♣2~♣9
    getCard(1, 0),
    getCard(1, 1),
    getCard(1, 2),
    getCard(1, 3), // ♦2~♦5
  ];

  it('对手跟出某门 2 后，提高该门缺门概率并压低剩余张数', () => {
    const obs = observation({
      ownHand: twelveNonKeyCards,
      handSizes: { S: 12, E: 12, N: 13, W: 13 },
      currentTrick: {
        leader: 'S',
        plays: [play('S', getCard(2, 12)), play('E', getCard(2, 0))],
        leadSuit: 2,
        isFirstLed: false,
        isLastToPlay: false,
      },
    });
    const knowledge = buildPublicKnowledge(obs);
    expect(knowledge.softVoids.E[2]).toBe(true);
    expect(knowledge.softVoidConfidence.E[2]).toBeCloseTo(0.8);

    const inference = inferSuitCounts(knowledge);
    expect(inference.voidProbability.E[2]).toBeGreaterThanOrEqual(0.8);
    expect(inference.expected.E[2]).toBeLessThan(0.5);
  });

  it('软缺门会下调该家仍能压住当前墩的概率', () => {
    const knowledgeWithFollow = (follow: number) =>
      buildPublicKnowledge(
        observation({
          ownHand: twelveNonKeyCards.slice(0, 11),
          handSizes: { S: 11, E: 12, N: 13, W: 13 },
          trickHistory: [
            {
              leader: 'S',
              plays: [play('S', getCard(2, 12)), play('E', follow)],
              winner: 'S',
              points: 0,
              firstLedSuit: 2,
              isFirstLed: false,
            },
          ],
          currentTrick: {
            leader: 'S',
            plays: [play('S', getCard(2, 4))],
            leadSuit: 2,
            isFirstLed: false,
            isLastToPlay: false,
          },
        }),
      );

    const lead = [play('S', getCard(2, 4))];
    const baseline = estimateTrickWinnerProbabilities(
      lead,
      knowledgeWithFollow(getCard(2, 2)),
    );
    const softVoid = estimateTrickWinnerProbabilities(
      lead,
      knowledgeWithFollow(getCard(2, 0)),
    );

    expect(softVoid.E).toBeLessThan(baseline.E * 0.5);
  });

  it('领出 2 不触发软缺门', () => {
    const obs = observation({
      ownHand: [...twelveNonKeyCards, getCard(1, 4)],
      handSizes: { S: 13, E: 12, N: 13, W: 13 },
      currentTrick: {
        leader: 'E',
        plays: [play('E', getCard(2, 0))],
        leadSuit: 2,
        isFirstLed: false,
        isLastToPlay: false,
      },
    });
    const knowledge = buildPublicKnowledge(obs);
    expect(knowledge.softVoids.E[2]).toBe(false);
    expect(knowledge.softVoidConfidence.E[2]).toBe(0);
  });

  it('垫掉旁门 2 不触发软缺门', () => {
    const obs = observation({
      ownHand: twelveNonKeyCards,
      handSizes: { S: 12, E: 12, N: 13, W: 13 },
      currentTrick: {
        leader: 'S',
        plays: [play('S', getCard(3, 12)), play('E', getCard(2, 0))],
        leadSuit: 3,
        isFirstLed: false,
        isLastToPlay: false,
      },
    });
    const knowledge = buildPublicKnowledge(obs);
    expect(knowledge.softVoids.E[2]).toBe(false);
    expect(knowledge.softVoidConfidence.E[2]).toBe(0);
  });

  it('之后又跟出同一门，撤销此前的软缺门', () => {
    const firstTrick: Trick = {
      leader: 'S',
      plays: [play('S', getCard(2, 12)), play('E', getCard(2, 0))],
      winner: 'S',
      points: 0,
      firstLedSuit: 2,
      isFirstLed: false,
    };
    const obs = observation({
      ownHand: twelveNonKeyCards.slice(0, 11),
      handSizes: { S: 11, E: 11, N: 13, W: 13 },
      trickHistory: [firstTrick],
      currentTrick: {
        leader: 'S',
        plays: [play('S', getCard(2, 11)), play('E', getCard(2, 3))],
        leadSuit: 2,
        isFirstLed: false,
        isLastToPlay: false,
      },
    });
    const knowledge = buildPublicKnowledge(obs);
    expect(knowledge.softVoids.E[2]).toBe(false);
    expect(knowledge.softVoidConfidence.E[2]).toBe(0);
  });

  it('对手已有两张关键牌、明显在收满贯时，不把跟出 2 当成缺门', () => {
    const obs = observation({
      ownHand: twelveNonKeyCards,
      collected: { S: [], E: [PIG, SHEEP], N: [], W: [] },
      handSizes: { S: 12, E: 12, N: 13, W: 13 },
      currentTrick: {
        leader: 'S',
        plays: [play('S', getCard(2, 12)), play('E', getCard(2, 0))],
        leadSuit: 2,
        isFirstLed: false,
        isLastToPlay: false,
      },
    });
    const knowledge = buildPublicKnowledge(obs);
    expect(knowledge.softVoids.E[2]).toBe(false);
    expect(knowledge.softVoidConfidence.E[2]).toBe(0);
  });

  it('同伴主动跟 2 帮对家卖猪时，只保留较低置信度的软缺门', () => {
    const ownHand = [
      ...Array.from({ length: 8 }, (_, rank) => getCard(1, rank)), // ♦2~♦9
      ...Array.from({ length: 4 }, (_, rank) => getCard(0, rank + 1)), // ♣3~♣6
    ];
    const obs = observation({
      ownHand,
      handSizes: { S: 12, E: 12, N: 12, W: 13 },
      currentTrick: {
        leader: 'S',
        plays: [
          play('S', getCard(3, 11)),
          play('E', getCard(0, 0)),
          play('N', getCard(3, 0)),
        ],
        leadSuit: 3,
        isFirstLed: false,
        isLastToPlay: false,
      },
    });
    const knowledge = buildPublicKnowledge(obs);
    expect(knowledge.softVoids.N[3]).toBe(true);
    expect(knowledge.softVoidConfidence.N[3]).toBeCloseTo(0.25);
  });
});

describe('队内约定信号：变压器交给谁', () => {
  const negativeCollected = [PIG, HEART_A, getCard(2, 11), getCard(2, 10)];

  function safetyValue(card: number, obs: PlayObservation): number {
    const knowledge = buildPublicKnowledge(obs);
    const threat = estimateThreats(obs, knowledge);
    return scoreCandidateBreakdown(card, obs, knowledge, threat).safetyValue;
  }

  function clubTrick(leader: Position, leadCard: number, others: CardPlay[] = []): Trick {
    return {
      leader,
      plays: [play(leader, leadCard), ...others],
      winner: leader,
      points: 0,
      firstLedSuit: 0,
      isFirstLed: false,
    };
  }

  it('识别第一次领出 ♣A/♣K 与 ♣10', () => {
    const control = observation({
      trickHistory: [
        clubTrick('N', getCard(0, 12)),
        clubTrick('S', getCard(0, 11)),
      ],
    });
    const controlSignals = readTeamSignals(control);
    expect(controlSignals.partnerClubControlSignal).toBe(true);
    expect(controlSignals.selfClubControlSignal).toBe(true);
    expect(controlSignals.partnerTransformerGiveawaySignal).toBe(false);
    expect(controlSignals.selfTransformerGiveawaySignal).toBe(false);

    const partnerGiveaway = observation({
      trickHistory: [clubTrick('N', TRANSFORMER)],
    });
    expect(readTeamSignals(partnerGiveaway).partnerTransformerGiveawaySignal).toBe(true);

    const selfGiveaway = observation({
      trickHistory: [clubTrick('S', TRANSFORMER)],
    });
    expect(readTeamSignals(selfGiveaway).selfTransformerGiveawaySignal).toBe(true);
  });

  it('同伴领 ♣A/♣K 表示可以接变，自己更困难时跟 ♣10 的防守分更高', () => {
    const transformerFollow = (partnerLead: number) => {
      const ownHand = [
        TRANSFORMER,
        getCard(0, 3),
        ...Array.from({ length: 9 }, (_, rank) => getCard(3, rank)),
        getCard(1, 0),
        getCard(1, 1),
      ];
      return observation({
        ownHand,
        ownOriginalHand: [...ownHand],
        legalCards: [TRANSFORMER, getCard(0, 3)],
        handSizes: { S: 13, E: 13, N: 12, W: 12 },
        collected: { S: [...negativeCollected], E: [], N: [], W: [] },
        currentTrick: {
          leader: 'N',
          plays: [play('N', partnerLead), play('W', getCard(0, 0))],
          leadSuit: 0,
          isFirstLed: false,
          isLastToPlay: false,
        },
      });
    };

    const withSignal = transformerFollow(getCard(0, 12));
    const withoutSignal = transformerFollow(getCard(0, 7));
    expect(safetyValue(TRANSFORMER, withSignal)).toBeGreaterThan(
      safetyValue(TRANSFORMER, withoutSignal) + 10,
    );
  });

  it('同伴领 ♣10 表示希望我接走，自己更安全时用更大梅花接手的防守分更高', () => {
    const takeTransformer = (partnerLead: number) => {
      const ownHand = [
        getCard(0, 12),
        getCard(0, 3),
        ...Array.from({ length: 9 }, (_, rank) => getCard(3, rank)),
        getCard(1, 0),
        getCard(1, 1),
      ];
      return observation({
        ownHand,
        ownOriginalHand: [...ownHand],
        legalCards: [getCard(0, 12), getCard(0, 3)],
        handSizes: { S: 13, E: 13, N: 12, W: 12 },
        collected: { S: [], E: [], N: [...negativeCollected], W: [] },
        currentTrick: {
          leader: 'N',
          plays: [play('N', partnerLead), play('W', getCard(0, 0))],
          leadSuit: 0,
          isFirstLed: false,
          isLastToPlay: false,
        },
      });
    };

    const withSignal = takeTransformer(TRANSFORMER);
    const withoutSignal = takeTransformer(getCard(0, 7));
    expect(safetyValue(getCard(0, 12), withSignal)).toBeGreaterThan(
      safetyValue(getCard(0, 12), withoutSignal) + 10,
    );
  });

  it('自己第一次领 ♣10 且同伴已表示能接变时，发信号领出的防守分更高', () => {
    const giveawayLead = (partnerLead: number) => {
      const ownHand = [
        TRANSFORMER,
        ...Array.from({ length: 9 }, (_, rank) => getCard(3, rank)),
        getCard(1, 0),
        getCard(1, 1),
      ];
      const history: Trick = {
        leader: 'N',
        plays: [
          play('N', partnerLead),
          play('W', getCard(0, 0)),
          play('S', getCard(0, 3)),
          play('E', getCard(0, 4)),
        ],
        winner: 'N',
        points: 0,
        firstLedSuit: 0,
        isFirstLed: false,
      };
      return observation({
        ownHand,
        ownOriginalHand: [...ownHand],
        legalCards: [...ownHand],
        handSizes: { S: 12, E: 12, N: 12, W: 12 },
        collected: { S: [...negativeCollected], E: [], N: [], W: [] },
        trickHistory: [history],
        currentTrick: {
          leader: 'S',
          plays: [],
          leadSuit: null,
          isFirstLed: false,
          isLastToPlay: false,
        },
      });
    };

    const withSignal = giveawayLead(getCard(0, 12));
    const withoutSignal = giveawayLead(getCard(0, 7));
    expect(safetyValue(TRANSFORMER, withSignal)).toBeGreaterThan(
      safetyValue(TRANSFORMER, withoutSignal) + 10,
    );
  });

  it('首次领出 ♣A/♣K 在自己无困难、搭档更困难时得到信号加分', () => {
    const ownHand = [
      getCard(0, 12),
      getCard(0, 3),
      getCard(0, 4),
      getCard(0, 5),
      getCard(0, 6),
      getCard(0, 7),
      getCard(0, 9),
      getCard(0, 10),
      getCard(0, 11),
      getCard(3, 0),
      getCard(3, 1),
      getCard(1, 0),
      getCard(1, 1),
    ];
    const leadAce = (partnerCollected: number[]) =>
      observation({
        ownHand,
        ownOriginalHand: [...ownHand],
        legalCards: [...ownHand],
        handSizes: { S: 13, E: 13, N: 13, W: 13 },
        collected: { S: [], E: [], N: [...partnerCollected], W: [] },
      });

    const partnerNeeds = leadAce([PIG, HEART_A, getCard(2, 11), getCard(2, 10)]);
    const partnerSafe = leadAce([]);
    expect(safetyValue(getCard(0, 12), partnerNeeds)).toBeGreaterThan(
      safetyValue(getCard(0, 12), partnerSafe) + 1,
    );
  });

  it('只有第一次领出梅花才算变压器交接信号', () => {
    const obs = observation({
      trickHistory: [
        clubTrick('N', getCard(0, 3)),
        clubTrick('N', getCard(0, 12)),
      ],
    });
    const signals = readTeamSignals(obs);
    expect(signals.partnerClubControlSignal).toBe(false);
    expect(signals.partnerTransformerGiveawaySignal).toBe(false);
  });

  it('同伴领 ♣10 时，自己更安全才接手；自己更困难不硬接', () => {
    const takeTransformer = (selfCollected: number[], partnerCollected: number[]) => {
      const ownHand = [
        getCard(0, 12),
        getCard(0, 3),
        ...Array.from({ length: 9 }, (_, rank) => getCard(3, rank)),
        getCard(1, 0),
        getCard(1, 1),
      ];
      return observation({
        ownHand,
        ownOriginalHand: [...ownHand],
        legalCards: [getCard(0, 12), getCard(0, 3)],
        handSizes: { S: 13, E: 13, N: 12, W: 12 },
        collected: { S: [...selfCollected], E: [], N: [...partnerCollected], W: [] },
        currentTrick: {
          leader: 'N',
          plays: [play('N', TRANSFORMER), play('W', getCard(0, 0))],
          leadSuit: 0,
          isFirstLed: false,
          isLastToPlay: false,
        },
      });
    };

    const selfSafer = takeTransformer([], [...negativeCollected]);
    const selfWorse = takeTransformer([...negativeCollected], []);
    expect(safetyValue(getCard(0, 12), selfSafer)).toBeGreaterThan(
      safetyValue(getCard(0, 12), selfWorse) + 10,
    );
  });

  it('亮羊第二轮北家应领 ♦A（与敌方出过什么方片无关）', () => {
    const ownHand = [
      getCard(1, 12), // ♦A
      getCard(1, 4), // ♦6
      getCard(0, 2),
      getCard(0, 3),
      getCard(0, 4),
      getCard(2, 2),
      getCard(2, 3),
      getCard(3, 2),
      getCard(3, 3),
      getCard(3, 4),
      getCard(3, 5),
    ];
    const firstDiamond: Trick = {
      leader: 'S',
      plays: [
        play('S', getCard(1, 1)), // ♦3
        play('W', getCard(1, 10)), // ♦Q
        play('N', getCard(1, 6)), // ♦8
        play('E', getCard(1, 11)), // ♦K
      ],
      winner: 'E',
      points: 0,
      firstLedSuit: 1,
      isFirstLed: false,
    };
    // 北家随后用 ♣A 赢下一墩，重新获得领出权。
    const clubTrickWonByNorth: Trick = {
      leader: 'N',
      plays: [
        play('N', getCard(0, 12)), // ♣A
        play('W', getCard(0, 0)),
        play('S', getCard(0, 1)),
        play('E', getCard(0, 5)), // ♣7
      ],
      winner: 'N',
      points: 0,
      firstLedSuit: 0,
      isFirstLed: false,
    };
    const obs = observation({
      self: 'N',
      partner: 'S',
      team: 'A',
      opponentTeam: 'B',
      ownHand,
      ownOriginalHand: [
        ...ownHand,
        getCard(1, 6),
        getCard(0, 12),
      ],
      legalCards: [...ownHand],
      handSizes: { S: 11, E: 11, N: 11, W: 11 },
      litCards: [SHEEP],
      litBy: { [SHEEP]: 'S' },
      trickHistory: [firstDiamond, clubTrickWonByNorth],
      currentTrick: {
        leader: 'N',
        plays: [],
        leadSuit: null,
        isFirstLed: false,
        isLastToPlay: false,
      },
    });
    expect(choosePlay(obs)).toBe(getCard(1, 12));
  });

  it('推荐理由会说明首次 ♣A/♣K 与 ♣10 的变压器交接含义', () => {
    const ownHand = [
      getCard(0, 12),
      getCard(0, 3),
      ...Array.from({ length: 9 }, (_, rank) => getCard(3, rank)),
      getCard(1, 0),
      getCard(1, 1),
    ];
    const leadingAce = observation({
      ownHand,
      ownOriginalHand: [...ownHand],
      legalCards: [...ownHand],
      handSizes: { S: 13, E: 13, N: 13, W: 13 },
    });
    expect(
      recommendPlay(leadingAce, { preferredCard: getCard(0, 12) }).reasons.join(' '),
    ).toContain('可以接变压器');

    const partnerGiveaway = observation({
      ownHand,
      ownOriginalHand: [...ownHand],
      legalCards: [getCard(0, 12), getCard(0, 3)],
      handSizes: { S: 13, E: 13, N: 12, W: 12 },
      currentTrick: {
        leader: 'N',
        plays: [play('N', TRANSFORMER), play('W', getCard(0, 0))],
        leadSuit: 0,
        isFirstLed: false,
        isLastToPlay: false,
      },
    });
    expect(
      recommendPlay(partnerGiveaway, { preferredCard: getCard(0, 12) }).reasons.join(' '),
    ).toContain('请求接走变压器');
  });
});

describe('决策轨迹', () => {
  it('choosePlayWithTrace 与 choosePlay 选牌一致，候选按分数排序且带威胁概率', () => {
    const ownHand = [getCard(0, 12), getCard(0, 5), getCard(1, 7)];
    const obs = observation({
      ownHand,
      ownOriginalHand: [...ownHand],
      legalCards: [...ownHand],
      handSizes: { S: 3, E: 13, N: 13, W: 13 },
    });

    const trace = choosePlayWithTrace(obs);
    expect(trace.card).toBe(choosePlay(obs));
    expect(trace.candidates.map((item) => item.card).sort()).toEqual([...ownHand].sort());
    for (let i = 1; i < trace.candidates.length; i++) {
      expect(trace.candidates[i - 1].total).toBeGreaterThanOrEqual(trace.candidates[i].total);
    }
    expect(trace.threat.seat.S.pAllRed).toBeGreaterThanOrEqual(0);
    expect(trace.threat.seat.S.pAllRed).toBeLessThanOrEqual(1);
  });
});
