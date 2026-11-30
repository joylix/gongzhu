/**
 * 从当前公开局面出发，按“默认出牌策略”推演到本副结束。
 *
 * 这是 PIMC / 反事实重放共用的 rollout 内核：
 * - 输入是根座位的公开观察，以及一个满足公开约束的隐藏手牌世界；
 * - 之后每一步都重新构造该座位的公开观察，再调用 `choosePlay`；
 * - 因此推演过程中任何座位都只能看到自己的手牌与公开信息；
 * - 固定输入 → 固定输出（`choosePlay` 的采样种子来自公开局内进度）。
 *
 * 该模块不修改默认出牌行为，只服务于搜索、推荐与离线评测。
 */

import { PIG, getSuit } from '../models/card';
import {
  ORDER,
  type CardPlay,
  type DealScore,
  type DealState,
  type Position,
  type Trick,
} from '../models/game';
import { choosePlay } from '../core/ai';
import { buildPlayObservation, type PlayObservation } from '../core/aiObservation';
import { getLegalCards, determineTrickWinner, trickBasePoints } from '../core/rules';
import { scoreDeal } from '../core/scoring';
import type { PlayParams } from '../core/playParams';

export interface RolloutOptions {
  /** 所有座位默认使用的出牌参数。 */
  params?: PlayParams;
  /** 按座位覆盖参数（例如只让强档座位更强）。 */
  policies?: Partial<Record<Position, PlayParams>>;
  /**
   * 根座位第一步强制打出的牌，用于评估候选。
   * 若不在合法牌内则忽略，并在结果中标记 `forcedCardUsed = false`。
   */
  forcedCard?: number;
}

export interface RolloutOutcome {
  collected: Record<Position, number[]>;
  tricks: Trick[];
  score: DealScore;
  /** 根座位所在队的本副小分；搜索按该值最大化。 */
  teamScore: number;
  /** 强制牌是否实际打出。 */
  forcedCardUsed: boolean;
}

function cloneHands(hands: Record<Position, number[]>): Record<Position, number[]> {
  return {
    S: [...hands.S],
    E: [...hands.E],
    N: [...hands.N],
    W: [...hands.W],
  };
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

function copyPlays(plays: readonly CardPlay[]): CardPlay[] {
  return plays.map((play) => ({ ...play }));
}

function copyTrick(trick: Trick): Trick {
  return {
    leader: trick.leader,
    plays: copyPlays(trick.plays),
    winner: trick.winner,
    points: trick.points,
    firstLedSuit: trick.firstLedSuit,
    isFirstLed: trick.isFirstLed,
  };
}

function nextSeat(pos: Position): Position {
  return ORDER[(ORDER.indexOf(pos) + 1) % 4];
}

/**
 * 用给定世界推演到本副结束。
 *
 * `obs` 必须是“轮到 obs.self 出牌”的公开观察；`hands` 是该世界下四家的当前手牌，
 * 其中 hands[obs.self] 应与 obs.ownHand 一致（不一致时以传入世界为准）。
 */
export function rolloutFromObservation(
  obs: PlayObservation,
  hands: Record<Position, number[]>,
  options: RolloutOptions = {},
): RolloutOutcome {
  const ownHand = hands[obs.self] ?? obs.ownHand;
  const dealHands = cloneHands({ ...hands, [obs.self]: [...ownHand] });

  // 原始手牌 = 当前手牌 + 该座位自己已打出的牌，用于亮猪单黑桃豁免的精确计分。
  const originalHands = cloneHands(dealHands);
  for (const trick of obs.trickHistory) {
    for (const play of trick.plays) originalHands[play.position].push(play.card);
  }
  for (const play of obs.currentTrick.plays) {
    originalHands[play.position].push(play.card);
  }

  const currentTrick: Trick = {
    leader: obs.currentTrick.leader,
    plays: copyPlays(obs.currentTrick.plays),
    winner: null,
    points: trickBasePoints(obs.currentTrick.plays),
    firstLedSuit: obs.currentTrick.leadSuit,
    isFirstLed: obs.currentTrick.isFirstLed,
  };

  const deal: DealState = {
    index: obs.deal.index,
    seed: 0,
    hands: dealHands,
    originalHands,
    leader: obs.deal.leader,
    openingDeal: obs.deal.openingDeal,
    litCards: [...obs.litCards],
    litBy: { ...obs.litBy },
    autoLitCards: [...obs.autoLitCards],
    submissions: { S: [], E: [], N: [], W: [] },
    submitted: { S: true, E: true, N: true, W: true },
    allKeyCardsLit: obs.litCards.length === 4,
    firstLedSuitStatus: { ...obs.firstLedSuitStatus },
    tricks: obs.trickHistory.map(copyTrick),
    currentTrick,
    nextPlayer: obs.currentTrick.plays.length > 0
      ? nextSeat(obs.currentTrick.plays[obs.currentTrick.plays.length - 1].position)
      : obs.currentTrick.leader,
    collected: {
      S: [...obs.collected.S],
      E: [...obs.collected.E],
      N: [...obs.collected.N],
      W: [...obs.collected.W],
    },
    pigCollector: null,
    phase: 'playing',
    score: null,
    lastAction: null,
  };

  let trick = deal.currentTrick;
  let nextPlayer = deal.nextPlayer;
  let firstAction = true;
  let forcedCardUsed = false;
  let guard = 0;

  while (deal.tricks.length < 13) {
    if (trick.plays.length === 0) trick = emptyTrick(nextPlayer);

    while (trick.plays.length < 4) {
      guard += 1;
      if (guard > 64) {
        throw new Error('rollout 超过最大出牌数，局面可能不自洽');
      }
      const pos = nextPlayer;
      const leadSuit = trick.plays.length > 0 ? getSuit(trick.plays[0].card) : null;
      const legal = getLegalCards({
        hand: deal.hands[pos],
        leadSuit,
        isFirstLedSuit: trick.isFirstLed,
        litCards: deal.litCards,
        suitStatus: deal.firstLedSuitStatus,
      });
      if (legal.length === 0) {
        throw new Error(`rollout 无合法出牌：seat=${pos}`);
      }

      deal.currentTrick = trick;
      let card: number;
      if (
        firstAction &&
        pos === obs.self &&
        options.forcedCard !== undefined &&
        legal.includes(options.forcedCard)
      ) {
        card = options.forcedCard;
        forcedCardUsed = true;
      } else {
        const seatObservation = buildPlayObservation({
          deal,
          self: pos,
          round: {
            number: obs.round.number,
            isExtra: obs.round.isExtra,
            smallScores: obs.round.smallScores,
            dealsPlayed: obs.round.dealsPlayed,
            lastPigCollector: obs.round.lastPigCollector,
          },
          match: {
            format: obs.match.format,
            totalPigHeads: obs.match.totalPigHeads,
            rounds: [],
          },
          config: { dealLimit: obs.round.dealLimit },
          legalCards: legal,
        });
        card = choosePlay(seatObservation, {
          params: options.policies?.[pos] ?? options.params,
        });
      }
      firstAction = false;
      // 防御：策略层若返回非法牌（不应发生），回退到最小合法牌，保证推演可继续。
      if (!legal.includes(card)) card = legal[0];

      const handIndex = deal.hands[pos].indexOf(card);
      if (handIndex < 0) {
        throw new Error(`rollout 出牌不在手牌中：seat=${pos} card=${card}`);
      }
      deal.hands[pos].splice(handIndex, 1);

      const play: CardPlay = { position: pos, card };
      trick.plays.push(play);
      trick.points = trickBasePoints(trick.plays);

      if (trick.plays.length === 1) {
        trick.firstLedSuit = getSuit(card);
        if (deal.firstLedSuitStatus[trick.firstLedSuit] === 'NOT_LED') {
          deal.firstLedSuitStatus[trick.firstLedSuit] = 'LED';
          trick.isFirstLed = true;
        }
      }

      nextPlayer = nextSeat(pos);
    }

    const winner = determineTrickWinner(trick.plays);
    trick.winner = winner;
    trick.points = trickBasePoints(trick.plays);
    for (const play of trick.plays) deal.collected[winner].push(play.card);
    deal.tricks.push(copyTrick(trick));
    nextPlayer = winner;
    trick = emptyTrick(winner);
  }

  const pigLighter = deal.litBy[PIG];
  const pigLighterSpadeCount = pigLighter
    ? originalHands[pigLighter].filter((card) => getSuit(card) === 3).length
    : undefined;

  const score = scoreDeal({
    collected: deal.collected,
    litCards: deal.litCards,
    litBy: deal.litBy,
    autoLitCards: deal.autoLitCards,
    pigLighterSpadeCount,
  });

  return {
    collected: deal.collected,
    tricks: deal.tricks,
    score,
    teamScore: score.teamScores[obs.team],
    forcedCardUsed,
  };
}

/** 供测试与离线评测：从完整四家手牌直接推演到结束。 */
export function rolloutFromHands(
  obs: PlayObservation,
  hands: Record<Position, number[]>,
  options: RolloutOptions = {},
): RolloutOutcome {
  return rolloutFromObservation(obs, hands, options);
}
