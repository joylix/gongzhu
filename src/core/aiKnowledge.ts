import {
  HEART_A,
  PIG,
  SHEEP,
  TRANSFORMER,
  baseHeartValue,
  getRank,
  getSuit,
  type SuitIndex,
} from '../models/card';
import {
  ALL_POSITIONS,
  getPartner,
  otherTeam,
  teamOf,
  type CardPlay,
  type Position,
  type Team,
} from '../models/game';
import type { PlayObservation } from './aiObservation';

export const ALL_CARDS: number[] = Array.from({ length: 52 }, (_, card) => card);

export type SuitVoidMap = Record<Position, Record<SuitIndex, boolean>>;

export interface ConfirmedSeatState {
  pig: boolean;
  sheep: boolean;
  transformer: boolean;
  heartA: boolean;
  hearts: number;
  keyCards: number;
  heartsBase: number;
  /** 已收牌的粗略小计（变压器之前） */
  subtotal: number;
}

export interface KeyCardState {
  card: number;
  /** 已经进入某家收牌区 */
  collectedBy: Position | null;
  /** 正在当前墩中，尚未结算 */
  inCurrentTrick: boolean;
  /** 公开已知持有者（自己或已亮且未打出） */
  knownHolder: Position | null;
  /** 尚未打出（包括当前墩中尚未结算的牌） */
  remaining: boolean;
}

export interface PublicKnowledge {
  self: Position;
  partner: Position;
  ownTeam: Team;
  opponentTeam: Team;

  played: Set<number>;
  playedBy: Record<Position, number[]>;
  collected: Record<Position, number[]>;
  ownHand: number[];
  unseen: number[];

  handSizes: Record<Position, number>;
  voids: SuitVoidMap;

  /**
   * 软缺门推断：某家跟出某门最小的 2 后，一般说明该门已经打完。
   * 与 `voids` 不同，这不是硬事实，只以置信度参与概率推断；
   * 如果该家之后又跟出同一门，软缺门会被自动撤销。
   */
  softVoids: SuitVoidMap;
  /** 软缺门置信度（0..1）。 */
  softVoidConfidence: Record<Position, Record<SuitIndex, number>>;

  knownHolders: Map<number, Position>;

  currentTrick: PlayObservation['currentTrick'];
  currentWinner: Position | null;
  currentBestCard: number | null;
  currentLeadSuit: SuitIndex | null;
  tricksPlayed: number;
  tricksRemaining: number;

  suitRemaining: Record<SuitIndex, number[]>;
  heartRemaining: number[];

  keyCards: {
    pig: KeyCardState;
    sheep: KeyCardState;
    transformer: KeyCardState;
    heartA: KeyCardState;
  };

  confirmed: Record<Position, ConfirmedSeatState>;
  litCards: number[];
  litBy: Record<number, Position>;
  autoLitCards: number[];

  smallScores: Record<Team, number>;
  totalPigHeads: Record<Team, number>;
  dealLimit: number;
  dealsPlayed: number;
  matchFormat: 5 | 8;
}

function emptySuitMap(): Record<SuitIndex, boolean> {
  return { 0: false, 1: false, 2: false, 3: false };
}

function emptyVoids(): SuitVoidMap {
  return {
    S: emptySuitMap(),
    E: emptySuitMap(),
    N: emptySuitMap(),
    W: emptySuitMap(),
  };
}

function emptySoftVoidConfidence(): Record<Position, Record<SuitIndex, number>> {
  const zero = (): Record<SuitIndex, number> => ({ 0: 0, 1: 0, 2: 0, 3: 0 });
  return { S: zero(), E: zero(), N: zero(), W: zero() };
}

function addPlayed(
  knowledge: PublicKnowledge,
  play: CardPlay,
  leadSuit: SuitIndex | null,
): void {
  knowledge.played.add(play.card);
  knowledge.playedBy[play.position].push(play.card);
  if (leadSuit !== null && getSuit(play.card) !== leadSuit) {
    knowledge.voids[play.position][leadSuit] = true;
  }
}

/**
 * 该家是否已经有明显的满贯/全红收集路线。
 *
 * 跟出 2 通常意味着“这门只剩最后一张”，但如果该家正在收满贯，先出 2
 * 很可能只是保留大牌，不能据此认定缺门。
 */
function isGrandSlamChase(pos: Position, knowledge: PublicKnowledge): boolean {
  const confirmed = knowledge.confirmed[pos];
  return confirmed.keyCards >= 2 || confirmed.hearts >= 8;
}

/** 已知仍持有该门未打出的牌（例如亮牌）时，软缺门不成立。 */
function hasKnownUnplayedSuitCard(
  pos: Position,
  suit: SuitIndex,
  knowledge: PublicKnowledge,
): boolean {
  for (const [card, holder] of knowledge.knownHolders) {
    if (holder !== pos) continue;
    if (getSuit(card) !== suit) continue;
    if (!knowledge.played.has(card)) return true;
  }
  return false;
}

/**
 * 从“跟出 2”推断软缺门。
 *
 * 一般判断：某家跟出某门最小的 2，说明这可能是他该门的最后一张，
 * 或者还有恰好一组 3 张结构可保留；此处只做软推断，不升级为硬缺门；
 * 否则通常会先出中间张或大牌。例外：
 * - 该家正在收满贯/全红，先出 2 可能只是保留大牌；
 * - 己方同伴主动跟 2 帮对家卖猪时，2 可能只是配合信号。
 *
 * 之后若该家又跟出同一门，说明“最后一张”的判断不成立，软缺门自动撤销。
 */
function applyFollowTwoInference(
  knowledge: PublicKnowledge,
  obs: PlayObservation,
): void {
  const tricks = [...obs.trickHistory, obs.currentTrick];
  for (const trick of tricks) {
    if (trick.plays.length === 0) continue;
    const leadSuit = getSuit(trick.plays[0].card);
    const winner = bestCurrentPlay(trick.plays);

    for (let index = 0; index < trick.plays.length; index++) {
      const played = trick.plays[index];
      const pos = played.position;
      if (pos === knowledge.self) continue;
      // 垫掉旁门 2 不说明该门剩余张数；只有领出/跟出本门才有信息。
      if (getSuit(played.card) !== leadSuit) continue;

      if (index === 0) {
        // 之后又领出同一门，说明此前“2 是最后一张”的判断不成立。
        knowledge.softVoids[pos][leadSuit] = false;
        knowledge.softVoidConfidence[pos][leadSuit] = 0;
        continue;
      }

      if (hasKnownUnplayedSuitCard(pos, leadSuit, knowledge)) {
        // 已知仍持有该门未打出的牌（例如亮牌），软缺门不成立。
        knowledge.softVoids[pos][leadSuit] = false;
        knowledge.softVoidConfidence[pos][leadSuit] = 0;
        continue;
      }

      if (getRank(played.card) === 0) {
        if (isGrandSlamChase(pos, knowledge)) {
          knowledge.softVoids[pos][leadSuit] = false;
          knowledge.softVoidConfidence[pos][leadSuit] = 0;
          continue;
        }
        const pigSellAssist =
          pos === knowledge.partner &&
          knowledge.keyCards.pig.remaining &&
          winner !== null &&
          teamOf(winner.position) === knowledge.ownTeam;
        knowledge.softVoids[pos][leadSuit] = true;
        knowledge.softVoidConfidence[pos][leadSuit] = pigSellAssist ? 0.25 : 0.8;
      } else {
        // 又跟出同一门，撤销此前“2 是最后一张”的软判断。
        knowledge.softVoids[pos][leadSuit] = false;
        knowledge.softVoidConfidence[pos][leadSuit] = 0;
      }
    }
  }
}

function bestCurrentPlay(plays: CardPlay[]): CardPlay | null {
  if (plays.length === 0) return null;
  const leadSuit = getSuit(plays[0].card);
  let best = plays[0];
  for (const play of plays.slice(1)) {
    if (getSuit(play.card) !== leadSuit) continue;
    if (play.card % 13 > best.card % 13) best = play;
  }
  return best;
}

function buildConfirmed(collected: Record<Position, number[]>, litCards: number[]): Record<Position, ConfirmedSeatState> {
  const lit = new Set(litCards);
  const result = {} as Record<Position, ConfirmedSeatState>;
  for (const pos of ALL_POSITIONS) {
    const cards = collected[pos];
    const hearts = cards.filter((card) => getSuit(card) === 2);
    const heartsBase = hearts.reduce((sum, card) => sum + baseHeartValue(card), 0);
    const pig = cards.includes(PIG);
    const sheep = cards.includes(SHEEP);
    const transformer = cards.includes(TRANSFORMER);
    const heartA = cards.includes(HEART_A);

    let heartsTotal = heartsBase;
    if (lit.has(HEART_A) && hearts.length > 0) heartsTotal = heartsBase * 2;
    if (hearts.length === 13) {
      heartsTotal = -(lit.has(HEART_A) ? heartsBase * 2 : heartsBase);
    }

    let subtotal = heartsTotal;
    if (pig) subtotal += lit.has(PIG) ? -200 : -100;
    if (sheep) subtotal += lit.has(SHEEP) ? 200 : 100;

    result[pos] = {
      pig,
      sheep,
      transformer,
      heartA,
      hearts: hearts.length,
      keyCards: (pig ? 1 : 0) + (sheep ? 1 : 0) + (transformer ? 1 : 0),
      heartsBase,
      subtotal,
    };
  }
  return result;
}

function buildKeyCardState(
  card: number,
  collected: Record<Position, number[]>,
  currentTrick: CardPlay[],
  ownHand: number[],
  self: Position,
  litCards: number[],
  litBy: Record<number, Position>,
): KeyCardState {
  const collectedBy = ALL_POSITIONS.find((pos) => collected[pos].includes(card)) ?? null;
  const inCurrentTrick = currentTrick.some((play) => play.card === card);
  let knownHolder: Position | null = null;
  if (ownHand.includes(card)) knownHolder = self;
  else if (litCards.includes(card) && litBy[card]) knownHolder = litBy[card];

  return {
    card,
    collectedBy,
    inCurrentTrick,
    knownHolder,
    remaining: collectedBy === null,
  };
}

/**
 * 从公开观察构造公共知识：缺门、未见牌、关键牌归属、已收关键牌。
 */
export function buildPublicKnowledge(obs: PlayObservation): PublicKnowledge {
  const knowledge: PublicKnowledge = {
    self: obs.self,
    partner: obs.partner,
    ownTeam: obs.team,
    opponentTeam: otherTeam(obs.team),
    played: new Set<number>(),
    playedBy: { S: [], E: [], N: [], W: [] },
    collected: {
      S: [...obs.collected.S],
      E: [...obs.collected.E],
      N: [...obs.collected.N],
      W: [...obs.collected.W],
    },
    ownHand: [...obs.ownHand],
    unseen: [],
    handSizes: { ...obs.handSizes },
    voids: emptyVoids(),
    softVoids: emptyVoids(),
    softVoidConfidence: emptySoftVoidConfidence(),
    knownHolders: new Map<number, Position>(),
    currentTrick: obs.currentTrick,
    currentWinner: null,
    currentBestCard: null,
    currentLeadSuit: obs.currentTrick.leadSuit,
    tricksPlayed: obs.trickHistory.length,
    tricksRemaining: 13 - obs.trickHistory.length,
    suitRemaining: { 0: [], 1: [], 2: [], 3: [] },
    heartRemaining: [],
    keyCards: {
      pig: buildKeyCardState(PIG, obs.collected, obs.currentTrick.plays, obs.ownHand, obs.self, obs.litCards, obs.litBy),
      sheep: buildKeyCardState(SHEEP, obs.collected, obs.currentTrick.plays, obs.ownHand, obs.self, obs.litCards, obs.litBy),
      transformer: buildKeyCardState(
        TRANSFORMER,
        obs.collected,
        obs.currentTrick.plays,
        obs.ownHand,
        obs.self,
        obs.litCards,
        obs.litBy,
      ),
      heartA: buildKeyCardState(HEART_A, obs.collected, obs.currentTrick.plays, obs.ownHand, obs.self, obs.litCards, obs.litBy),
    },
    confirmed: buildConfirmed(obs.collected, obs.litCards),
    litCards: [...obs.litCards],
    litBy: { ...obs.litBy },
    autoLitCards: [...obs.autoLitCards],
    smallScores: { ...obs.round.smallScores },
    totalPigHeads: { ...obs.match.totalPigHeads },
    dealLimit: obs.round.dealLimit,
    dealsPlayed: obs.round.dealsPlayed,
    matchFormat: obs.match.format,
  };

  for (const trick of obs.trickHistory) {
    const leadSuit = trick.plays.length > 0 ? getSuit(trick.plays[0].card) : null;
    for (const play of trick.plays) addPlayed(knowledge, play, leadSuit);
  }
  const currentLeadSuit =
    obs.currentTrick.plays.length > 0 ? getSuit(obs.currentTrick.plays[0].card) : null;
  for (const play of obs.currentTrick.plays) addPlayed(knowledge, play, currentLeadSuit);

  const ownSet = new Set(obs.ownHand);
  knowledge.unseen = ALL_CARDS.filter((card) => !ownSet.has(card) && !knowledge.played.has(card));

  for (const card of obs.ownHand) knowledge.knownHolders.set(card, obs.self);
  for (const card of obs.litCards) {
    const holder = obs.litBy[card];
    if (holder && !knowledge.played.has(card)) knowledge.knownHolders.set(card, holder);
  }

  for (const card of knowledge.unseen) {
    const suit = getSuit(card);
    knowledge.suitRemaining[suit].push(card);
  }
  // 红桃“仍在场上”的口径：尚未进入任何人的收牌区，包括自己手牌、未见牌和当前墩。
  knowledge.heartRemaining = ALL_CARDS.filter(
    (card) =>
      getSuit(card) === 2 &&
      !ALL_POSITIONS.some((pos) => knowledge.collected[pos].includes(card)),
  );

  const best = bestCurrentPlay(obs.currentTrick.plays);
  if (best) {
    knowledge.currentWinner = best.position;
    knowledge.currentBestCard = best.card;
  }

  // 手牌为 0 的玩家在所有花色上都已经没有牌。
  for (const pos of ALL_POSITIONS) {
    if (knowledge.handSizes[pos] <= 0) {
      for (const suit of [0, 1, 2, 3] as SuitIndex[]) knowledge.voids[pos][suit] = true;
    }
  }

  // “跟出 2 = 该门最后一张”的软推断。必须在硬缺门和已知持牌都建立之后再做。
  applyFollowTwoInference(knowledge, obs);

  return knowledge;
}

/* ------------------------------------------------------------------ *
 * 动态花色分布推断
 * ------------------------------------------------------------------ */

const SUIT_INDEXES: SuitIndex[] = [0, 1, 2, 3];

/** 某座位在每门花色上的期望剩余张数 / 缺门概率 / 份额。 */
export type SeatSuitNumbers = Record<Position, Record<SuitIndex, number>>;

export interface SuitCountInference {
  /** 公开信息推断出的剩余张数期望（自己精确）。 */
  expected: SeatSuitNumbers;
  /** 该家已经缺这一门的概率（0..1）。 */
  voidProbability: SeatSuitNumbers;
  /** 在“尚未分配的该门牌”中，该家占的份额。 */
  share: SeatSuitNumbers;
}

const suitInferenceCache = new WeakMap<PublicKnowledge, SuitCountInference>();

function emptySeatSuitNumbers(): SeatSuitNumbers {
  return {
    S: { 0: 0, 1: 0, 2: 0, 3: 0 },
    E: { 0: 0, 1: 0, 2: 0, 3: 0 },
    N: { 0: 0, 1: 0, 2: 0, 3: 0 },
    W: { 0: 0, 1: 0, 2: 0, 3: 0 },
  };
}

/**
 * 亮牌带来的“这门较长”先验。
 *
 * 亮变压器（♣10）通常意味着亮牌者愿意用梅花控制局面，因此其梅花长度
 * 应比纯容量分配更高；亮其他关键牌同理，只是信号弱一些。只用公开亮牌
 * 信息，不读取隐藏手牌。
 */
function litSuitLengthPrior(
  pos: Position,
  suit: SuitIndex,
  knowledge: PublicKnowledge,
): number {
  let factor = 1;
  for (const card of knowledge.litCards) {
    if (knowledge.played.has(card)) continue;
    if (knowledge.litBy[card] !== pos) continue;
    if (getSuit(card) !== suit) continue;
    factor = Math.max(factor, card === TRANSFORMER ? 1.7 : 1.25);
  }
  return factor;
}

/**
 * 动态推断各家剩余花色张数与缺门概率。
 *
 * 只用公开信息：
 * - 自己手牌精确；
 * - 已亮且未打出的牌固定到亮牌者；
 * - 其余未见牌按“剩余手牌容量 × 亮牌花色先验”分配；
 * - 已经垫过某门（公开缺门）的座位不再参与该门分配。
 *
 * 这是“北家应该从南家亮变压器推断南家梅花较长”这类读牌的量化版本：
 * 亮牌者在其亮牌花色上的份额被抬高，对手在该门的缺门概率随之上升。
 */
export function inferSuitCounts(knowledge: PublicKnowledge): SuitCountInference {
  const cached = suitInferenceCache.get(knowledge);
  if (cached) return cached;

  const expected = emptySeatSuitNumbers();
  const voidProbability = emptySeatSuitNumbers();
  const share = emptySeatSuitNumbers();

  // 自己：精确。
  for (const suit of SUIT_INDEXES) {
    const own = knowledge.ownHand.filter((card) => getSuit(card) === suit).length;
    expected[knowledge.self][suit] = own;
    voidProbability[knowledge.self][suit] = own === 0 ? 1 : 0;
  }

  // 已亮未打的牌已知归属，先固定下来并占用对应座位的容量。
  const fixedCount: Record<Position, number> = { S: 0, E: 0, N: 0, W: 0 };
  const fixedBySuit = emptySeatSuitNumbers();
  for (const card of knowledge.unseen) {
    const holder = knowledge.knownHolders.get(card);
    if (!holder || holder === knowledge.self) continue;
    fixedCount[holder] += 1;
    fixedBySuit[holder][getSuit(card)] += 1;
  }

  for (const suit of SUIT_INDEXES) {
    const unseenSuit = knowledge.unseen.filter((card) => getSuit(card) === suit);
    const fixedTotal = ALL_POSITIONS.reduce(
      (sum, pos) => sum + (pos === knowledge.self ? 0 : fixedBySuit[pos][suit]),
      0,
    );
    const freeCards = Math.max(0, unseenSuit.length - fixedTotal);

    const eligible = ALL_POSITIONS.filter(
      (pos) =>
        pos !== knowledge.self &&
        knowledge.handSizes[pos] > 0 &&
        !knowledge.voids[pos][suit],
    );
    const weights = new Map<Position, number>();
    let weightSum = 0;
    for (const pos of eligible) {
      const residual = Math.max(0, knowledge.handSizes[pos] - fixedCount[pos]);
      // 软缺门不是硬约束，但会显著降低该家继续持有这一门的份额。
      const soft = 1 - knowledge.softVoidConfidence[pos][suit];
      const weight = residual * litSuitLengthPrior(pos, suit, knowledge) * soft;
      weights.set(pos, weight);
      weightSum += weight;
    }

    const ownTotal = expected[knowledge.self][suit] + unseenSuit.length;
    share[knowledge.self][suit] =
      ownTotal > 0 ? expected[knowledge.self][suit] / ownTotal : 0;

    for (const pos of ALL_POSITIONS) {
      if (pos === knowledge.self) continue;
      const fixed = fixedBySuit[pos][suit];
      if (knowledge.voids[pos][suit] || knowledge.handSizes[pos] <= 0) {
        expected[pos][suit] = 0;
        voidProbability[pos][suit] = 1;
        share[pos][suit] = 0;
        continue;
      }

      const weight = weights.get(pos) ?? 0;
      const p = weightSum > 0 ? weight / weightSum : 0;
      share[pos][suit] = p;
      expected[pos][suit] = fixed + freeCards * p;

      if (fixed > 0) {
        // 已知手里有这一门，当然不可能缺门。
        voidProbability[pos][suit] = 0;
      } else if (freeCards <= 0) {
        // 该门所有未见牌都有确定归属，其余家必然缺门。
        voidProbability[pos][suit] = 1;
      } else {
        // 近似：freeCards 张自由牌没有一张落到该家。
        voidProbability[pos][suit] = Math.max(
          0,
          Math.min(1, Math.pow(1 - p, freeCards)),
        );
      }

      // 把“跟出 2”的软缺门叠加到分布上：期望张数按置信度衰减，
      // 缺门概率至少达到软缺门置信度。
      const soft = knowledge.softVoidConfidence[pos][suit];
      if (soft > 0) {
        expected[pos][suit] *= 1 - soft;
        share[pos][suit] *= 1 - soft;
        voidProbability[pos][suit] = Math.max(
          soft,
          Math.min(1, soft + (1 - soft) * voidProbability[pos][suit]),
        );
      }
    }
  }

  const result: SuitCountInference = { expected, voidProbability, share };
  suitInferenceCache.set(knowledge, result);
  return result;
}

export function isCollected(knowledge: PublicKnowledge, card: number): boolean {
  return ALL_POSITIONS.some((pos) => knowledge.collected[pos].includes(card));
}

export function collectedBy(knowledge: PublicKnowledge, card: number): Position | null {
  return ALL_POSITIONS.find((pos) => knowledge.collected[pos].includes(card)) ?? null;
}

export function isSettled(knowledge: PublicKnowledge, card: number): boolean {
  return knowledge.played.has(card) && !knowledge.currentTrick.plays.some((play) => play.card === card);
}

export function canHoldSuit(knowledge: PublicKnowledge, pos: Position, suit: SuitIndex): boolean {
  return !knowledge.voids[pos][suit];
}

export function partnerOf(knowledge: PublicKnowledge, pos: Position): Position {
  return getPartner(pos);
}

export function teamOfSeat(knowledge: PublicKnowledge, pos: Position): Team {
  return teamOf(pos);
}
