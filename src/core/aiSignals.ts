import { PIG, SHEEP, TRANSFORMER, getCard, getRank, getSuit } from '../models/card';
import { getPartner, type CardPlay, type Position } from '../models/game';
import type { PlayObservation } from './aiObservation';

/**
 * 队内约定信号的公开推断层。
 *
 * 这里只读取“已经打出的牌”和“已经公开的亮牌”，不读取任何隐藏手牌。
 * 信号只作为软信息参与评分，不构成硬约束；对手同样能看到这些出牌，
 * 因此不会突破项目的公开信息边界。
 *
 * 当前支持：
 * 1. 首引/第一次上手领出黑桃：表示没有猪，也没有“短黑桃 + 猪圈”的结构；
 * 2. 首引/第一次上手领出小方块：表示手里还有 ♦A（同伴亮羊时尤其重要）；
 * 3. 自己首引黑桃：把同样的“无猪”信息传给同伴；
 * 4. 第一次领出 ♣A/♣K：表示自己没有困难、可以接变压器；第一次领出 ♣10：
 *    表示希望同伴接走变压器。
 */
export interface TeamSignalRead {
  /** 同伴第一次领出的是非猪黑桃：软推断其没有猪、也没有短黑桃猪圈。 */
  partnerNoPigSpadeSignal: boolean;
  /** 同伴第一次领出的是非 A 方块：软推断其仍持有 ♦A。 */
  partnerDiamondAceSignal: boolean;
  /** 同伴已亮羊，且第一次领出方块：按约定表示仍持有 ♦A。 */
  partnerLitSheepDiamondSignal: boolean;
  /** 自己第一次领出的是非猪黑桃。 */
  selfNoPigSpadeSignal: boolean;
  /** 同伴第一次领出 ♣A/♣K：表示没有困难，可以接变压器。 */
  partnerClubControlSignal: boolean;
  /** 自己第一次领出 ♣A/♣K：向同伴表示可以接变压器。 */
  selfClubControlSignal: boolean;
  /** 同伴第一次领出 ♣10：表示希望自己接走变压器。 */
  partnerTransformerGiveawaySignal: boolean;
  /** 自己第一次领出 ♣10：向同伴表示希望其接走变压器。 */
  selfTransformerGiveawaySignal: boolean;
  /** 同伴的梅花上手后改打其他花色：软推断梅花可能还有小牌或梅花已成单张。 */
  partnerClubOtherShapeSignal: boolean;
  /** 同伴连续主动领出两张梅花：软推断梅花已尽，并希望搭档再打小梅花。 */
  partnerClubExhaustionSignal: boolean;
  /** 自己主动领方块且持羊圈防守结构：至少 4 张方块且含 ♦Q/K/A。 */
  selfDiamondSheepCircleSignal: boolean;
}

function firstLeadPlay(obs: PlayObservation, position: CardPlay['position']): CardPlay | null {
  for (const trick of obs.trickHistory) {
    if (trick.leader === position && trick.plays.length > 0) return trick.plays[0];
  }
  if (
    obs.currentTrick.leader === position &&
    obs.currentTrick.plays.length > 0
  ) {
    return obs.currentTrick.plays[0];
  }
  return null;
}

/** 某座位第一次领出某门花色的牌；没有领出过则返回 null。 */
function firstSuitLeadPlay(
  obs: PlayObservation,
  position: CardPlay['position'],
  suit: number,
): CardPlay | null {
  for (const trick of obs.trickHistory) {
    if (trick.leader !== position || trick.plays.length === 0) continue;
    const lead = trick.plays[0];
    if (getSuit(lead.card) === suit) return lead;
  }
  if (obs.currentTrick.leader === position && obs.currentTrick.plays.length > 0) {
    const lead = obs.currentTrick.plays[0];
    if (getSuit(lead.card) === suit) return lead;
  }
  return null;
}

/** 该座位是否还没有领出过任何一墩（当前墩为空时才可能再次获得“第一次领出”）。 */
export function isFirstLeadOpportunity(
  obs: PlayObservation,
  position: CardPlay['position'] = obs.self,
): boolean {
  if (obs.currentTrick.plays.length > 0) return false;
  return !obs.trickHistory.some((trick) => trick.leader === position);
}

/** 该座位是否还没有领出过某门花色（用于“第一次领出该门”的约定信号）。 */
export function isFirstSuitLeadOpportunity(
  obs: PlayObservation,
  suit: number,
  position: CardPlay['position'] = obs.self,
): boolean {
  if (obs.currentTrick.plays.length > 0) return false;
  return !obs.trickHistory.some(
    (trick) =>
      trick.leader === position &&
      trick.plays.length > 0 &&
      getSuit(trick.plays[0].card) === suit,
  );
}

/** 某花色已经作为领出花色完成了几墩。 */
export function completedSuitTricks(obs: PlayObservation, suit: number): number {
  return obs.trickHistory.filter(
    (trick) => trick.plays.length > 0 && getSuit(trick.plays[0].card) === suit,
  ).length;
}

/**
 * 单个座位的公开信号。
 *
 * 与 `TeamSignalRead` 的区别：这里不再预设“自己/同伴”，任何座位都可以读。
 * 这样意图推断层就能用同一套约定信号观察三家，而不必复制一份逻辑。
 */
export interface SeatSignalRead {
  seat: Position;
  isSelf: boolean;
  isPartner: boolean;
  /** 第一次领出的是非猪黑桃：软推断其没有猪。 */
  noPigSpadeSignal: boolean;
  /** 第一次领出的是非 A 方块：软推断其仍持有 ♦A。 */
  diamondAceSignal: boolean;
  /** 该座位领方块、且其搭档是亮羊者：按约定表示仍持 ♦A，可领羊。 */
  litSheepDiamondSignal: boolean;
  /** 第一次领出 ♣A/♣K：表示没有困难，可以接变压器。 */
  clubControlSignal: boolean;
  /** 第一次领出 ♣10：表示希望搭档接走变压器。 */
  transformerGiveawaySignal: boolean;
  /** 首次领梅花后改出其他花色：梅花可能还有小牌或已成单张。 */
  clubOtherShapeSignal: boolean;
  /** 连续主动领出两张梅花：梅花已尽的软线索。 */
  clubExhaustionSignal: boolean;
  /** 首次主动领方块时，观察者持至少 4 张方块且含 ♦Q/K/A。 */
  diamondSheepCircleSignal: boolean;
}

/** ♦A 是否已经公开确定不在该座位手中（自己手牌/已收/已出）。 */
function diamondAceKnownNotHeldBy(
  obs: PlayObservation,
  seat: Position,
): boolean {
  const diamondAce = getCard(1, 12);
  if (
    Object.values(obs.collected).some((cards) => cards.includes(diamondAce))
  ) {
    return true;
  }
  if (obs.currentTrick.plays.some((play) => play.card === diamondAce)) return true;
  if (obs.trickHistory.some((trick) =>
    trick.plays.some((play) => play.card === diamondAce),
  )) {
    return true;
  }
  // 观察者自己持有 ♦A 时，其他座位当然不可能再持有。
  if (seat !== obs.self && obs.ownHand.includes(diamondAce)) return true;
  return false;
}

/** 读取某个座位的公开信号；只使用已出牌、已亮牌和观察者自己的手牌。 */
export function readSeatSignals(
  obs: PlayObservation,
  seat: Position,
): SeatSignalRead {
  const first = firstLeadPlay(obs, seat);
  const firstClub = firstSuitLeadPlay(obs, seat, 0);
  const noPigSpadeSignal =
    first !== null && getSuit(first.card) === 3 && first.card !== PIG;
  const diamondAceSignal =
    first !== null &&
    getSuit(first.card) === 1 &&
    getRank(first.card) !== 12 &&
    !diamondAceKnownNotHeldBy(obs, seat);
  const litSheepDiamondSignal =
    diamondAceSignal && obs.litBy[SHEEP] === getPartner(seat);
  const clubControlSignal =
    firstClub !== null &&
    getRank(firstClub.card) >= 10 &&
    getRank(firstClub.card) <= 12 &&
    firstClub.card !== TRANSFORMER;
  const transformerGiveawaySignal =
    firstClub !== null && firstClub.card === TRANSFORMER;

  const seatClubLeads: CardPlay[] = [];
  for (const trick of [...obs.trickHistory, obs.currentTrick]) {
    if (trick.leader === seat && trick.plays.length > 0 && getSuit(trick.plays[0].card) === 0) {
      seatClubLeads.push(trick.plays[0]);
    }
  }
  const clubExhaustionSignal =
    seatClubLeads.length >= 2 &&
    seatClubLeads[0].position === seat &&
    seatClubLeads[1].position === seat;
  const clubOtherShapeSignal =
    seatClubLeads.length === 1 &&
    firstClub !== null &&
    getRank(firstClub.card) >= 10 &&
    getRank(firstClub.card) <= 12 &&
    obs.trickHistory.some(
      (trick) => trick.leader === seat &&
        trick.plays.length > 0 &&
        getSuit(trick.plays[0].card) !== 0 &&
        trick.plays[0].card !== firstClub.card,
    );
  const diamondSheepCircleSignal =
    seat === obs.self &&
    isFirstSuitLeadOpportunity(obs, 1, seat) &&
    getSuit(first?.card ?? -1) === 1 &&
    (() => {
      const diamonds = obs.ownHand.filter((card) => getSuit(card) === 1);
      return diamonds.length >= 4 &&
        diamonds.some((card) => getRank(card) >= 10);
    })();

  return {
    seat,
    isSelf: seat === obs.self,
    isPartner: seat === obs.partner,
    noPigSpadeSignal,
    diamondAceSignal,
    litSheepDiamondSignal,
    clubControlSignal,
    transformerGiveawaySignal,
    clubOtherShapeSignal,
    clubExhaustionSignal,
    diamondSheepCircleSignal,
  };
}

/** 读取四家的公开信号。 */
export function readTableSignals(
  obs: PlayObservation,
): Record<Position, SeatSignalRead> {
  return {
    S: readSeatSignals(obs, 'S'),
    E: readSeatSignals(obs, 'E'),
    N: readSeatSignals(obs, 'N'),
    W: readSeatSignals(obs, 'W'),
  };
}

export function readTeamSignals(obs: PlayObservation): TeamSignalRead {
  const partner = readSeatSignals(obs, obs.partner);
  const self = readSeatSignals(obs, obs.self);

  return {
    partnerNoPigSpadeSignal: partner.noPigSpadeSignal,
    partnerDiamondAceSignal: partner.diamondAceSignal,
    partnerLitSheepDiamondSignal: partner.litSheepDiamondSignal,
    selfNoPigSpadeSignal: self.noPigSpadeSignal,
    partnerClubControlSignal: partner.clubControlSignal,
    selfClubControlSignal: self.clubControlSignal,
    partnerTransformerGiveawaySignal: partner.transformerGiveawaySignal,
    selfTransformerGiveawaySignal: self.transformerGiveawaySignal,
    partnerClubOtherShapeSignal: partner.clubOtherShapeSignal,
    partnerClubExhaustionSignal: partner.clubExhaustionSignal,
    selfDiamondSheepCircleSignal: self.diamondSheepCircleSignal,
  };
}
