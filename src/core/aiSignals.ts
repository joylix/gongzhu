import { PIG, SHEEP, TRANSFORMER, getCard, getRank, getSuit } from '../models/card';
import type { CardPlay } from '../models/game';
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

/** ♦A 是否已经公开确定归属（自己手牌、已收牌、当前墩或历史墩）。 */
function diamondAceKnownElsewhere(obs: PlayObservation): boolean {
  const diamondAce = getCard(1, 12);
  if (obs.ownHand.includes(diamondAce)) return true;
  if (Object.values(obs.collected).some((cards) => cards.includes(diamondAce))) return true;
  if (obs.currentTrick.plays.some((play) => play.card === diamondAce)) return true;
  return obs.trickHistory.some((trick) =>
    trick.plays.some((play) => play.card === diamondAce),
  );
}

export function readTeamSignals(obs: PlayObservation): TeamSignalRead {
  const partnerFirst = firstLeadPlay(obs, obs.partner);
  const selfFirst = firstLeadPlay(obs, obs.self);
  const partnerFirstClub = firstSuitLeadPlay(obs, obs.partner, 0);
  const selfFirstClub = firstSuitLeadPlay(obs, obs.self, 0);

  const partnerNoPigSpadeSignal =
    partnerFirst !== null &&
    getSuit(partnerFirst.card) === 3 &&
    partnerFirst.card !== PIG;
  const partnerDiamondAceSignal =
    partnerFirst !== null &&
    getSuit(partnerFirst.card) === 1 &&
    getRank(partnerFirst.card) !== 12 &&
    !diamondAceKnownElsewhere(obs);
  // 约定方向：亮羊者是自己，同伴第一次领小方块表示仍持 ♦A。
  // 此时自己应在第二轮方块主动出 ♦J，把羊交给同伴的 ♦A。
  const partnerLitSheepDiamondSignal =
    partnerDiamondAceSignal && obs.litBy[SHEEP] === obs.self;
  const selfNoPigSpadeSignal =
    selfFirst !== null && getSuit(selfFirst.card) === 3 && selfFirst.card !== PIG;
  const partnerClubControlSignal =
    partnerFirstClub !== null &&
    (getRank(partnerFirstClub.card) === 12 || getRank(partnerFirstClub.card) === 11);
  const selfClubControlSignal =
    selfFirstClub !== null &&
    (getRank(selfFirstClub.card) === 12 || getRank(selfFirstClub.card) === 11);
  const partnerTransformerGiveawaySignal =
    partnerFirstClub !== null && partnerFirstClub.card === TRANSFORMER;
  const selfTransformerGiveawaySignal =
    selfFirstClub !== null && selfFirstClub.card === TRANSFORMER;

  return {
    partnerNoPigSpadeSignal,
    partnerDiamondAceSignal,
    partnerLitSheepDiamondSignal,
    selfNoPigSpadeSignal,
    partnerClubControlSignal,
    selfClubControlSignal,
    partnerTransformerGiveawaySignal,
    selfTransformerGiveawaySignal,
  };
}
