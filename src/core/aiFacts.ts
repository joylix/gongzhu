import {
  PIG,
  SHEEP,
  cardLabel,
  getRank,
  getSuit,
  type SuitIndex,
} from '../models/card';
import {
  ALL_POSITIONS,
  seatName,
  teamOf,
  type Position,
} from '../models/game';
import type { PlayObservation } from './aiObservation';
import {
  buildPublicKnowledge,
  collectedBy,
  type PublicKnowledge,
} from './aiKnowledge';
import { estimateHolderProbabilities } from './aiThreat';
import { completedSuitTricks } from './aiSignals';

/**
 * 关键张事实层。
 *
 * 这一层只回答“公开信息已经能确定什么”，不输出模糊概率：
 * - 某门花色谁是当前最大张；
 * - 自己是否持有该门最大张；
 * - 同伴的明羊是否已经可以被自己用最大方块领下；
 * - 自己的羊是否已经成为该门最大张，可以直接落羊；
 * - 猪是否已经可以“投入”给敌方唯一更大的牌。
 *
 * 所有判断只使用自己的手牌 + 已出牌 + 已亮牌 + 公开缺门，不读取隐藏手牌。
 * 当某个条件仍需要概率推断时，会同时给出置信度，避免把猜测写成事实。
 */

export type KeyFactKind =
  | 'partner-sheep-collect'
  | 'own-sheep-drop'
  | 'pig-throw-in'
  | 'own-suit-master'
  | 'partner-suit-master'
  | 'opponent-suit-master';

export interface SuitMasterFact {
  suit: SuitIndex;
  symbol: string;
  name: string;
  /** 仍在场上的牌：自己手牌 + 未见牌，按点数从大到小。 */
  remaining: number[];
  /** 自己手中该花色，按点数从大到小。 */
  ownCards: number[];
  /** 该花色当前最大剩余张。 */
  topCard: number | null;
  /** 最大剩余张的最可能持有者。 */
  topHolder: Position | null;
  /** 最大剩余张是否已经确定归属（自己/亮牌/已出）。 */
  topHolderKnown: boolean;
  /** 最大剩余张属于该持有者的概率。 */
  topHolderProbability: number;
  /** 自己手中该花色最大张；没有则为 null。 */
  ownTop: number | null;
  /** 自己的最大张是否就是场上最大剩余张。 */
  ownMaster: boolean;
  /** 比自己最大张更大的未见牌。 */
  higherUnseen: number[];
  summary: string;
}

export interface KeyFact {
  key: KeyFactKind;
  active: boolean;
  /** 0..1。硬事实为 1；需要位置推断时按概率给出。 */
  confidence: number;
  /** 相关牌，第一张通常是“建议主动打出的牌”。 */
  cards: number[];
  /** 相关座位。 */
  seats: Position[];
  /** 投入/喂牌的目标座位。 */
  targetSeat: Position | null;
  summary: string;
  evidence: string;
  /** 粗略价值提示（正数对己方有利），仅用于排序，不替代正式计分。 */
  valueHint: number;
}

export interface KeyCardFacts {
  seat: Position;
  team: ReturnType<typeof teamOf>;
  /** 四门花色的最大张事实。 */
  suits: SuitMasterFact[];
  /** 带有行动含义的关键张事实。 */
  facts: KeyFact[];
  /** 当前最值得在推荐/复盘里展示的 1-3 条事实。 */
  highlights: KeyFact[];
  summary: string;
}

const SUIT_SYMBOLS = ['♣', '♦', '♥', '♠'] as const;
const SUIT_NAMES = ['梅花', '方块', '红桃', '黑桃'] as const;
const SUIT_INDEXES: SuitIndex[] = [0, 1, 2, 3];

const factsCache = new WeakMap<
  PublicKnowledge,
  { obs: PlayObservation; facts: KeyCardFacts }
>();

function percent(value: number): string {
  return `${Math.round(Math.max(0, Math.min(1, value)) * 100)}%`;
}

function emptyPositionRecord(): Record<Position, number> {
  return { S: 0, E: 0, N: 0, W: 0 };
}

/** 某张牌当前的持有概率；已收/自己手牌/亮牌/本墩已出都视为确定。 */
function holderProbabilities(
  card: number,
  knowledge: PublicKnowledge,
): Record<Position, number> {
  const result = emptyPositionRecord();
  const collected = collectedBy(knowledge, card);
  if (collected) {
    result[collected] = 1;
    return result;
  }
  if (knowledge.ownHand.includes(card)) {
    result[knowledge.self] = 1;
    return result;
  }
  const known = knowledge.knownHolders.get(card);
  if (known) {
    result[known] = 1;
    return result;
  }
  const trickPlay = knowledge.currentTrick.plays.find((play) => play.card === card);
  if (trickPlay) {
    result[trickPlay.position] = 1;
    return result;
  }
  return estimateHolderProbabilities(card, knowledge);
}

function topOf(probabilities: Record<Position, number>): {
  holder: Position | null;
  probability: number;
} {
  let holder: Position | null = null;
  let probability = 0;
  for (const pos of ALL_POSITIONS) {
    if (probabilities[pos] > probability) {
      probability = probabilities[pos];
      holder = pos;
    }
  }
  return { holder, probability };
}

function isCollectedCard(knowledge: PublicKnowledge, card: number): boolean {
  return ALL_POSITIONS.some((pos) => knowledge.collected[pos].includes(card));
}

function remainingOfSuit(knowledge: PublicKnowledge, suit: SuitIndex): number[] {
  return [
    ...knowledge.ownHand.filter((card) => getSuit(card) === suit),
    ...knowledge.unseen.filter(
      (card) => getSuit(card) === suit && !isCollectedCard(knowledge, card),
    ),
  ].sort((a, b) => getRank(b) - getRank(a));
}

function buildSuitMasterFact(
  suit: SuitIndex,
  knowledge: PublicKnowledge,
): SuitMasterFact {
  const remaining = remainingOfSuit(knowledge, suit);
  const ownCards = knowledge.ownHand
    .filter((card) => getSuit(card) === suit)
    .sort((a, b) => getRank(b) - getRank(a));
  const ownTop = ownCards[0] ?? null;
  const topCard = remaining[0] ?? null;
  const probabilities = topCard !== null ? holderProbabilities(topCard, knowledge) : emptyPositionRecord();
  const top = topOf(probabilities);
  const higherUnseen =
    ownTop === null
      ? []
      : knowledge.unseen.filter(
          (card) =>
            getSuit(card) === suit &&
            getRank(card) > getRank(ownTop) &&
            !isCollectedCard(knowledge, card),
        );
  const ownMaster = ownTop !== null && higherUnseen.length === 0;
  const topHolderKnown =
    top.holder !== null &&
    (top.probability >= 0.999 || knowledge.ownHand.includes(topCard as number));

  let summary: string;
  if (topCard === null) {
    summary = `${SUIT_SYMBOLS[suit]} 已全部现身`;
  } else if (ownMaster && ownTop !== null) {
    summary = `${SUIT_SYMBOLS[suit]} 你持当前最大张 ${cardLabel(ownTop)}，该门剩余 ${remaining.length} 张`;
  } else if (top.holder !== null) {
    summary = `${SUIT_SYMBOLS[suit]} 最大剩余张 ${cardLabel(topCard)} 最可能在${seatName(
      top.holder,
    )}（${percent(top.probability)}），该门剩余 ${remaining.length} 张`;
  } else {
    summary = `${SUIT_SYMBOLS[suit]} 最大剩余张 ${cardLabel(topCard)} 位置未知`;
  }

  return {
    suit,
    symbol: SUIT_SYMBOLS[suit],
    name: SUIT_NAMES[suit],
    remaining,
    ownCards,
    topCard,
    topHolder: top.holder,
    topHolderKnown,
    topHolderProbability: top.probability,
    ownTop,
    ownMaster,
    higherUnseen,
    summary,
  };
}

/** 方块是否已经领过一圈（明羊在首引方块时仍受亮牌限制）。 */
function diamondAlreadyLed(obs: PlayObservation): boolean {
  if (completedSuitTricks(obs, 1) > 0) return true;
  return (
    obs.currentTrick.plays.length > 0 &&
    getSuit(obs.currentTrick.plays[0].card) === 1
  );
}

function buildPartnerSheepFact(
  obs: PlayObservation,
  knowledge: PublicKnowledge,
  diamond: SuitMasterFact,
): KeyFact {
  const partnerHoldsLitSheep =
    knowledge.litBy[SHEEP] === obs.partner &&
    knowledge.keyCards.sheep.remaining &&
    knowledge.knownHolders.get(SHEEP) === obs.partner;
  const active =
    partnerHoldsLitSheep &&
    diamond.ownMaster &&
    diamond.ownTop !== null &&
    diamond.ownTop !== SHEEP &&
    diamondAlreadyLed(obs);

  const evidenceParts: string[] = [];
  if (partnerHoldsLitSheep) {
    evidenceParts.push(`同伴${seatName(obs.partner)}亮羊且羊尚未打出`);
  }
  if (diamond.ownMaster && diamond.ownTop !== null) {
    evidenceParts.push(`${cardLabel(diamond.ownTop)} 是当前方块最大剩余张`);
  }
  if (diamondAlreadyLed(obs)) evidenceParts.push('方块已经领过一圈，明羊可以跟出');

  return {
    key: 'partner-sheep-collect',
    active,
    confidence: active ? 0.95 : 0,
    cards: diamond.ownTop !== null ? [diamond.ownTop, SHEEP] : [SHEEP],
    seats: [obs.self, obs.partner],
    targetSeat: obs.partner,
    summary: active
      ? `关键张事实：${cardLabel(
          diamond.ownTop as number,
        )} 是当前方块最大张，可主动领方块收下同伴的明羊♦J。`
      : '同伴明羊暂时还不能由自己的方块最大张直接收下。',
    evidence: evidenceParts.join('；') || '条件不足',
    valueHint: active ? (knowledge.litCards.includes(SHEEP) ? 200 : 100) : 0,
  };
}

function buildOwnSheepDropFact(
  knowledge: PublicKnowledge,
  diamond: SuitMasterFact,
): KeyFact {
  const active =
    knowledge.ownHand.includes(SHEEP) &&
    knowledge.keyCards.sheep.remaining &&
    diamond.topCard === SHEEP;
  return {
    key: 'own-sheep-drop',
    active,
    confidence: active ? 1 : 0,
    cards: [SHEEP],
    seats: [knowledge.self],
    targetSeat: null,
    summary: active
      ? '关键张事实：♦A/K/Q 等更大的方块都已不在场上，羊♦J 已是最大剩余张，可以直接领羊收下。'
      : '自己的羊还不是方块最大剩余张，直接领出仍有被压风险。',
    evidence: active
      ? `方块剩余牌中最大的是 ${cardLabel(SHEEP)}`
      : diamond.topCard
        ? `方块仍有更大的 ${cardLabel(diamond.topCard)} 在场`
        : '方块已全部现身',
    valueHint: active ? (knowledge.litCards.includes(SHEEP) ? 200 : 100) : 0,
  };
}

function buildPigThrowInFact(
  obs: PlayObservation,
  knowledge: PublicKnowledge,
): KeyFact {
  const pigRemaining =
    knowledge.ownHand.includes(PIG) && knowledge.keyCards.pig.remaining;
  const higherSpades = knowledge.unseen
    .filter(
      (card) =>
        getSuit(card) === 3 &&
        getRank(card) > getRank(PIG) &&
        !isCollectedCard(knowledge, card),
    )
    .sort((a, b) => getRank(b) - getRank(a));

  if (!pigRemaining || higherSpades.length !== 1) {
    return {
      key: 'pig-throw-in',
      active: false,
      confidence: 0,
      cards: [PIG],
      seats: [obs.self],
      targetSeat: null,
      summary: '猪还不能确定投入给敌方唯一更大的黑桃。',
      evidence:
        higherSpades.length === 0
          ? '黑桃已没有比猪更大的未见牌'
          : `黑桃仍有 ${higherSpades.length} 张比猪更大的未见牌`,
      valueHint: 0,
    };
  }

  const targetCard = higherSpades[0];
  const probabilities = holderProbabilities(targetCard, knowledge);
  const opponents = ALL_POSITIONS.filter((pos) => teamOf(pos) !== obs.team);
  const opponentProbability = opponents.reduce(
    (sum, pos) => sum + probabilities[pos],
    0,
  );
  const opponentProbabilities = emptyPositionRecord();
  for (const pos of opponents) opponentProbabilities[pos] = probabilities[pos];
  const top = topOf(opponentProbabilities);
  const partnerVoid = knowledge.voids[obs.partner][3];
  const active = opponentProbability >= (partnerVoid ? 0.99 : 0.65);

  return {
    key: 'pig-throw-in',
    active,
    confidence: active ? opponentProbability : 0,
    cards: [PIG, targetCard],
    seats: top.holder ? [obs.self, top.holder] : [obs.self],
    targetSeat: top.holder,
    summary: active
      ? `关键张事实：黑桃除你之外只剩 ${cardLabel(
          targetCard,
        )}，且在${top.holder ? seatName(top.holder) : '敌方'}手中；主动领猪♠Q 可逼其收下 -100（亮猪 -200）。`
      : `猪♠Q 的投入条件还不成立：更大的 ${cardLabel(
          targetCard,
        )} 仍可能不在敌方手中。`,
    evidence: `黑桃只剩 1 张比猪更大的未见牌 ${cardLabel(
      targetCard,
    )}；在敌方手中的概率 ${percent(opponentProbability)}${
      partnerVoid ? '，同伴已缺黑桃' : ''
    }`,
    valueHint: active
      ? knowledge.litCards.includes(PIG)
        ? 200
        : 100
      : 0,
  };
}

function buildMasterFacts(
  obs: PlayObservation,
  suits: SuitMasterFact[],
): KeyFact[] {
  return suits
    .filter((suit) => suit.topCard !== null && suit.topHolder !== null)
    .map((suit) => {
      const own = suit.topHolder === obs.self;
      const partner = suit.topHolder === obs.partner;
      const key: KeyFactKind = own
        ? 'own-suit-master'
        : partner
          ? 'partner-suit-master'
          : 'opponent-suit-master';
      return {
        key,
        active: true,
        confidence: suit.topHolderProbability,
        cards: [suit.topCard as number],
        seats: [suit.topHolder as Position],
        targetSeat: own || partner ? null : suit.topHolder,
        summary: suit.summary,
        evidence: `该门最大剩余张 ${cardLabel(
          suit.topCard as number,
        )} ${
          suit.topHolderKnown ? '已确定' : '最可能'
        }在${seatName(suit.topHolder as Position)}`,
        valueHint: own ? 6 : partner ? 4 : -4,
      };
    });
}

function buildKeyCardFactsUncached(
  obs: PlayObservation,
  knowledge: PublicKnowledge,
): KeyCardFacts {
  const suits = SUIT_INDEXES.map((suit) => buildSuitMasterFact(suit, knowledge));
  const diamond = suits[1];
  const tactical = [
    buildPartnerSheepFact(obs, knowledge, diamond),
    buildOwnSheepDropFact(knowledge, diamond),
    buildPigThrowInFact(obs, knowledge),
  ];
  const facts = [...tactical, ...buildMasterFacts(obs, suits)];
  const highlights = tactical.filter((fact) => fact.active);
  if (highlights.length === 0) {
    // 没有可执行战术事实时，最多展示两条“最大张归属”，帮助复盘理解局面。
    const masterHighlights = facts
      .filter((fact) => fact.key !== 'own-suit-master' || fact.valueHint > 0)
      .slice(0, 2);
    highlights.push(...masterHighlights);
  }
  const summary =
    highlights.length > 0
      ? highlights.map((fact) => fact.summary).join('；')
      : '当前没有可确定的关键张行动事实。';

  return {
    seat: obs.self,
    team: obs.team,
    suits,
    facts,
    highlights: highlights.slice(0, 3),
    summary,
  };
}

/** 构造当前座席视角的关键张事实。结果按知识对象缓存，便于逐张候选评分复用。 */
export function buildKeyCardFacts(
  obs: PlayObservation,
  knowledge: PublicKnowledge = buildPublicKnowledge(obs),
): KeyCardFacts {
  const cached = factsCache.get(knowledge);
  if (cached && cached.obs === obs) return cached.facts;
  const facts = buildKeyCardFactsUncached(obs, knowledge);
  factsCache.set(knowledge, { obs, facts });
  return facts;
}

/**
 * 关键张事实对候选牌的加分。
 *
 * 只在领出时生效：这些事实描述的是“主动领什么牌可以立刻兑现/投入”，
 * 跟牌阶段仍由本墩收益、威胁和搭档协同评分主导。
 */
export function keyCardFactValue(
  card: number,
  obs: PlayObservation,
  facts: KeyCardFacts,
): number {
  if (obs.currentTrick.plays.length > 0) return 0;

  let value = 0;
  for (const fact of facts.facts) {
    if (!fact.active) continue;
    if (fact.key === 'partner-sheep-collect' && fact.cards[0] === card) {
      value += 30 * fact.confidence;
    } else if (fact.key === 'own-sheep-drop' && card === SHEEP) {
      value += 38 * fact.confidence;
    } else if (fact.key === 'pig-throw-in' && card === PIG) {
      value += 46 * fact.confidence;
    }
  }
  return value;
}
