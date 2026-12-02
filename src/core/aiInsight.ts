import {
  HEART_A,
  PIG,
  SHEEP,
  TRANSFORMER,
  cardLabel,
  getCard,
  getRank,
  getSuit,
} from '../models/card';
import { ALL_POSITIONS, seatName, teamOf, type Position, type Team } from '../models/game';
import type { PlayObservation } from './aiObservation';
import {
  buildPublicKnowledge,
  collectedBy,
  type PublicKnowledge,
} from './aiKnowledge';
import {
  estimateCollectionProbabilities,
  estimateHolderProbabilities,
  estimateThreats,
  estimateTrickWinnerProbabilities,
  principalConcern,
  type PrincipalConcern,
  type ThreatModel,
} from './aiThreat';
import { buildKeyCardFacts, type KeyCardFacts } from './aiFacts';
import { readTableIntents, type TableIntentRead } from './aiIntent';

/**
 * 牌情分析：只使用“该座位可见的公开信息”构造。
 *
 * 这里刻意不接收 DealState，也不读取任何其他座位的手牌。UI 展示南家视角时，
 * 与 AI 南家使用完全相同的观察边界；后台为其他座位计算时，也只使用该座位
 * 自己的手牌 + 公开出牌/亮牌/收牌信息。
 */

export type InsightCardStatus = 'collected' | 'in-trick' | 'known' | 'remaining';

export interface InsightCardLocation {
  card: number;
  label: string;
  status: InsightCardStatus;
  /** 已确定归属：已收、本墩已出、已亮未打出或自己手牌。 */
  confirmedHolder: Position | null;
  /** 当前持有概率（P(c ∈ p)），确定归属时为 1。 */
  holderProbabilities: Record<Position, number>;
  /** 最终收牌概率（P(p 收 c)）。 */
  collectionProbabilities: Record<Position, number>;
  topHolder: Position | null;
  topProbability: number;
  /** 尚未进入收牌区（包括本墩未结算）。 */
  remaining: boolean;
  summary: string;
}

export interface InsightCardGroup {
  key: string;
  label: string;
  cards: number[];
  items: InsightCardLocation[];
  /** 尚未确定位置的张数。 */
  remainingCount: number;
  /** 每家持有该组牌张数的期望。 */
  expectedHeld: Record<Position, number>;
  /** 每家最终收下该组牌张数的期望。 */
  expectedCollected: Record<Position, number>;
  /** 每家至少收下该组一张的概率。 */
  atLeastOneCollection: Record<Position, number>;
  summary: string;
}

export type ContradictionKey =
  | 'prevent-opp-slam'
  | 'cooperate-partner-slam'
  | 'dispose-key-cards'
  | 'protect-partner-transformer'
  | 'capture-sheep-transformer'
  | 'own-slam'
  | 'avoid-partner-trouble';

export interface Contradiction {
  key: ContradictionKey;
  rank: number;
  title: string;
  /** 0..1，当前局面的紧急程度。 */
  severity: number;
  /** 是否达到需要主动处理的阈值。 */
  active: boolean;
  /** 最坏后果的粗略分值；用于排序与 UI 提示，不替代正式计分。 */
  worstCasePoints: number;
  /** 最坏后果的文字说明。 */
  worstCase: string;
  /** 触发依据：概率、进度、关键牌位置等。 */
  evidence: string;
  /** 涉及的主要座位。 */
  seats: Position[];
}

export interface SeatInsight {
  seat: Position;
  team: Team;
  partner: Position;
  /** ♥A、♦J、♣10、♠Q 四张单张关键牌。 */
  keyCards: InsightCardLocation[];
  /** ♥KQJ、♣AKQJ、♦AKQ、♠AK 四组其他关键张。 */
  groups: InsightCardGroup[];
  /** 当前主要矛盾排序。 */
  contradictions: Contradiction[];
  /** 复用现有 AI 的唯一主线判断。 */
  principalConcern: PrincipalConcern;
  /** 当前可确定的“关键张事实”：最大张、可领同伴明羊、可直接落羊、猪可投入等。 */
  facts: KeyCardFacts;
  /** 其他三家的当前出牌意图（公开信息启发式推断）。 */
  intents: TableIntentRead;
  /** 一句话摘要。 */
  headline: string;
  /** 公开信息推断摘要。 */
  inference: string;
  tricksPlayed: number;
  tricksRemaining: number;
}

export interface SeatInsightSnapshot {
  dealIndex: number;
  roundNumber: number;
  trickNumber: number;
  playsInTrick: number;
  seat: Position;
  at: string;
  insight: SeatInsight;
}

export interface BuildSeatInsightOptions {
  /** 后台 AI 只需要主要矛盾时可关闭关键张组，减少重复计算。 */
  includeGroups?: boolean;
}

const SUIT_SYMBOLS = ['♣', '♦', '♥', '♠'] as const;

const KEY_SINGLES = [HEART_A, SHEEP, TRANSFORMER, PIG] as const;

const KEY_GROUPS: ReadonlyArray<{
  key: string;
  label: string;
  cards: readonly number[];
}> = [
  {
    key: 'HKQJ',
    label: '♥KQJ',
    cards: [getCard(2, 11), getCard(2, 10), getCard(2, 9)],
  },
  {
    key: 'CAKQJ',
    label: '♣AKQJ',
    cards: [getCard(0, 12), getCard(0, 11), getCard(0, 10), getCard(0, 9)],
  },
  {
    key: 'DAKQ',
    label: '♦AKQ',
    cards: [getCard(1, 12), getCard(1, 11), getCard(1, 10)],
  },
  {
    key: 'SAK',
    label: '♠AK',
    cards: [getCard(3, 12), getCard(3, 11)],
  },
];

const CONTRADICTION_ORDER: ContradictionKey[] = [
  'prevent-opp-slam',
  'cooperate-partner-slam',
  'dispose-key-cards',
  'protect-partner-transformer',
  'capture-sheep-transformer',
  'own-slam',
  'avoid-partner-trouble',
];

function clamp01(value: number): number {
  return Math.max(0, Math.min(1, value));
}

function percent(value: number): string {
  return `${Math.round(clamp01(value) * 100)}%`;
}

function emptyPositionRecord(): Record<Position, number> {
  return { S: 0, E: 0, N: 0, W: 0 };
}

function topHolderOf(probabilities: Record<Position, number>): {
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

function maxSeatValue(
  seats: Position[],
  valueOf: (pos: Position) => number,
): { pos: Position | null; value: number } {
  let pos: Position | null = null;
  let value = -Infinity;
  for (const seat of seats) {
    const candidate = valueOf(seat);
    if (candidate > value) {
      value = candidate;
      pos = seat;
    }
  }
  return { pos, value: Number.isFinite(value) ? value : 0 };
}

function seatText(pos: Position | null): string {
  return pos ? seatName(pos) : '无';
}

function buildCardLocation(card: number, knowledge: PublicKnowledge): InsightCardLocation {
  const collected = collectedBy(knowledge, card);
  const trickPlay = knowledge.currentTrick.plays.find((play) => play.card === card) ?? null;
  const knownHolder =
    collected ?? trickPlay?.position ?? knowledge.knownHolders.get(card) ?? null;
  const status: InsightCardStatus = collected
    ? 'collected'
    : trickPlay
      ? 'in-trick'
      : knownHolder
        ? 'known'
        : 'remaining';

  const holderProbabilities = emptyPositionRecord();
  if (knownHolder) {
    holderProbabilities[knownHolder] = 1;
  } else {
    Object.assign(holderProbabilities, estimateHolderProbabilities(card, knowledge));
  }

  let collectionProbabilities: Record<Position, number>;
  if (collected) {
    collectionProbabilities = emptyPositionRecord();
    collectionProbabilities[collected] = 1;
  } else if (trickPlay) {
    collectionProbabilities = estimateTrickWinnerProbabilities(
      knowledge.currentTrick.plays,
      knowledge,
    );
  } else {
    collectionProbabilities = estimateCollectionProbabilities(card, knowledge);
  }

  const top = topHolderOf(holderProbabilities);
  let summary: string;
  if (status === 'collected' && knownHolder) {
    summary = `${cardLabel(card)} 已由${seatName(knownHolder)}收下`;
  } else if (status === 'in-trick' && knownHolder) {
    summary = `${cardLabel(card)} 正在本墩，${seatName(knownHolder)}打出`;
  } else if (status === 'known' && knownHolder) {
    summary = `${cardLabel(card)} 已确定在${seatName(knownHolder)}手中`;
  } else {
    summary = `${cardLabel(card)} 未定；${
      top.holder ? `${seatName(top.holder)}最可能（${percent(top.probability)}）` : '位置未知'
    }`;
  }

  return {
    card,
    label: cardLabel(card),
    status,
    confirmedHolder: knownHolder,
    holderProbabilities,
    collectionProbabilities,
    topHolder: top.holder,
    topProbability: top.probability,
    remaining: status !== 'collected',
    summary,
  };
}

function buildCardGroup(
  group: (typeof KEY_GROUPS)[number],
  knowledge: PublicKnowledge,
): InsightCardGroup {
  const items = group.cards.map((card) => buildCardLocation(card, knowledge));
  const expectedHeld = emptyPositionRecord();
  const expectedCollected = emptyPositionRecord();
  const atLeastOneCollection = emptyPositionRecord();

  for (const item of items) {
    for (const pos of ALL_POSITIONS) {
      expectedHeld[pos] += item.holderProbabilities[pos];
      expectedCollected[pos] += item.collectionProbabilities[pos];
      atLeastOneCollection[pos] =
        1 - (1 - atLeastOneCollection[pos]) * (1 - item.collectionProbabilities[pos]);
    }
  }

  const remainingCount = items.filter((item) => item.status === 'remaining').length;
  const topHeld = maxSeatValue(ALL_POSITIONS, (pos) => expectedHeld[pos]);
  const topCollected = maxSeatValue(ALL_POSITIONS, (pos) => expectedCollected[pos]);
  const summary =
    remainingCount === 0
      ? `${group.label} 已全部现身`
      : `${group.label}：${remainingCount} 张未定；${
          topHeld.pos
            ? `${seatName(topHeld.pos)}期望持有 ${topHeld.value.toFixed(1)} 张`
            : '位置未知'
        }，${topCollected.pos ? `${seatName(topCollected.pos)}期望收下 ${topCollected.value.toFixed(1)} 张` : '收牌未知'}`;

  return {
    key: group.key,
    label: group.label,
    cards: [...group.cards],
    items,
    remainingCount,
    expectedHeld,
    expectedCollected,
    atLeastOneCollection,
    summary,
  };
}

interface ContradictionInput {
  obs: PlayObservation;
  knowledge: PublicKnowledge;
  threat: ThreatModel;
}

function buildContradictions(input: ContradictionInput): Contradiction[] {
  const { obs, knowledge, threat } = input;
  const ownSeats = ALL_POSITIONS.filter((pos) => teamOf(pos) === obs.team);
  const oppSeats = ALL_POSITIONS.filter((pos) => teamOf(pos) !== obs.team);
  const lit = new Set(knowledge.litCards);

  const allRedValue = 200 * (lit.has(HEART_A) ? 2 : 1);
  const allRedSwing = allRedValue * 2;
  const pigValue = 100 * (lit.has(PIG) ? 2 : 1);
  const sheepValue = 100 * (lit.has(SHEEP) ? 2 : 1);
  const transformerMultiplier = lit.has(TRANSFORMER) ? 4 : 2;
  const slamValue = 1000;
  const slamHeads = knowledge.litCards.length === 4 ? 2 : 1;

  const selfSeat = threat.seat[obs.self];
  const partnerSeat = threat.seat[obs.partner];
  // 搭档已收一圈以上红桃且其他家尚未收红桃时，按“正在冲全红”处理。
  // 这时红桃对搭档是正分材料，不能再把“收变后负分放大”当成主要矛盾。
  const partnerCollectingAllRed =
    partnerSeat.confirmed.hearts >= 4 &&
    !ALL_POSITIONS.some(
      (pos) => pos !== obs.partner && threat.seat[pos].confirmed.hearts > 0,
    );

  const maxOppSlam = maxSeatValue(oppSeats, (pos) => threat.seat[pos].pGrandSlam);
  const maxOppAllRed = maxSeatValue(oppSeats, (pos) => threat.seat[pos].pAllRed);
  const maxOppProgress = maxSeatValue(
    oppSeats,
    (pos) => threat.seat[pos].confirmed.hearts / 13,
  );
  const oppSlamProb = maxOppSlam.value;
  const oppAllRedProb = maxOppAllRed.value;
  const oppProgress = maxOppProgress.value;
  const preventSeverity = clamp01(
    Math.max(oppSlamProb * 1.1, oppAllRedProb * 0.95, oppProgress * 0.75) +
      (oppSlamProb > 0.15 ? 0.08 : 0),
  );
  const preventWorst =
    oppSlamProb > 0.05
      ? `对手满贯将直接赢下本局，我方被画 ${slamHeads} 头（约 ${slamValue} 分价值）`
      : `对手全红会使红桃由 -${allRedValue} 反转为 +${allRedValue}，相对摆动约 ${allRedSwing} 分`;
  const prevent: Contradiction = {
    key: 'prevent-opp-slam',
    rank: 0,
    title: '防止敌方收全红或满贯',
    severity: preventSeverity,
    active: preventSeverity >= 0.1,
    worstCasePoints: oppSlamProb > 0.05 ? slamValue : allRedSwing,
    worstCase: preventWorst,
    evidence: `敌方满贯最高 ${percent(oppSlamProb)}（${seatText(
      maxOppSlam.pos,
    )}），全红最高 ${percent(oppAllRedProb)}（${seatText(
      maxOppAllRed.pos,
    )}），已收红桃进度 ${percent(oppProgress)}`,
    seats: oppSeats,
  };

  const partnerSlamProb = partnerSeat.pGrandSlam;
  const partnerAllRedProb = partnerSeat.pAllRed;
  const partnerProgress = partnerSeat.confirmed.hearts / 13;
  const cooperateSeverity = clamp01(
    Math.max(
      partnerSlamProb * 1.05,
      partnerAllRedProb * 0.9,
      partnerProgress * (partnerCollectingAllRed ? 1.1 : 0.7),
    ) + (partnerCollectingAllRed ? 0.25 : 0),
  );
  const cooperate: Contradiction = {
    key: 'cooperate-partner-slam',
    rank: 0,
    title: '配合同伴收全红或满贯',
    severity: cooperateSeverity,
    active: cooperateSeverity >= 0.1,
    worstCasePoints: partnerSlamProb > 0.05 ? slamValue : allRedValue,
    worstCase:
      partnerSlamProb > 0.05
        ? `若配合失败，错失搭档满贯直接赢局（约 ${slamValue} 分价值）`
        : `若配合失败，错失搭档全红 +${allRedValue} 分`,
    evidence: `搭档满贯 ${percent(partnerSlamProb)}，全红 ${percent(
      partnerAllRedProb,
    )}，已收红桃 ${partnerSeat.confirmed.hearts}/13`,
    seats: [obs.partner],
  };

  const ownPigRisk = selfSeat.pPig;
  const ownHeartARisk = selfSeat.pHeartA;
  const partnerTransformerRisk = partnerCollectingAllRed
    ? 0
    : partnerSeat.pTransformerNegative;
  const throwIn = threat.remaining.highRiskEndgame ? 0.25 : 0;
  const disposeSeverity = clamp01(
    Math.max(
      ownPigRisk * 0.95,
      ownHeartARisk * 0.8,
      partnerTransformerRisk * 0.85,
    ) + throwIn,
  );
  const ownPigLoss =
    ownPigRisk * pigValue * (selfSeat.confirmed.transformer ? transformerMultiplier : 1);
  const heartALoss = ownHeartARisk * 50 * (lit.has(HEART_A) ? 2 : 1);
  const partnerExtra =
    Math.abs(partnerSeat.subtotalEstimate) * (transformerMultiplier - 1) * partnerTransformerRisk;
  let disposeWorst = '把猪/♥A 留在自己手里，可能在关键墩被迫收下并放大负分';
  if (ownPigRisk >= ownHeartARisk && ownPigRisk >= partnerTransformerRisk) {
    disposeWorst = `自己收猪约 ${pigValue} 分；若同时持变，负分再乘 ${transformerMultiplier}`;
  } else if (ownHeartARisk >= partnerTransformerRisk) {
    disposeWorst = `♥A 自身 ${50 * (lit.has(HEART_A) ? 2 : 1)} 分，并放大全场红桃`;
  } else {
    disposeWorst = `同伴收变且小计为负，变压器再放大 ${transformerMultiplier} 倍，额外损失约 ${Math.round(
      partnerExtra,
    )} 分`;
  }
  const dispose: Contradiction = {
    key: 'dispose-key-cards',
    rank: 0,
    title: '为同伴卖猪/变压器/♥A，或关键阶段投入敌方',
    severity: disposeSeverity,
    active: disposeSeverity >= 0.1,
    worstCasePoints: Math.max(ownPigLoss, heartALoss, partnerExtra),
    worstCase: disposeWorst,
    evidence: `自己收猪 ${percent(ownPigRisk)}、收♥A ${percent(
      ownHeartARisk,
    )}；同伴收变负向 ${percent(partnerTransformerRisk)}`,
    seats: [obs.self, obs.partner],
  };

  const partnerSubtotal = partnerSeat.subtotalEstimate;
  const partnerTrap = partnerCollectingAllRed ? 0 : partnerSeat.pTransformerTrap;
  const partnerNegative = partnerCollectingAllRed
    ? 0
    : partnerSeat.pTransformerNegative;
  const protectSeverity = clamp01(
    Math.max(partnerNegative, partnerTrap * 0.8) * (1 - partnerSeat.pAllRed * 0.5),
  );
  const partnerExtraLoss = Math.abs(partnerSubtotal) * (transformerMultiplier - 1);
  const protect: Contradiction = {
    key: 'protect-partner-transformer',
    rank: 0,
    title: '防止同伴负分后得变压器，或得变压器后收猪/大红桃',
    severity: protectSeverity,
    active: protectSeverity >= 0.1,
    worstCasePoints: Math.max(partnerExtraLoss, partnerTrap * sheepValue),
    worstCase:
      partnerSubtotal < 0
        ? `同伴小计 ${Math.round(
            partnerSubtotal,
          )} 若被变压器 ×${transformerMultiplier}，额外损失约 ${Math.round(
            partnerExtraLoss,
          )} 分`
        : `同伴收变后若再收猪/大红桃，负分会被放大；当前期望小计 ${Math.round(
            partnerSubtotal,
          )}`,
    evidence: `同伴收变负向 ${percent(partnerNegative)}，变压器陷阱 ${percent(
      partnerTrap,
    )}，期望小计 ${Math.round(partnerSubtotal)}`,
    seats: [obs.partner],
  };

  const sheepRemaining = threat.remaining.sheepRemaining;
  const transformerRemaining = threat.remaining.transformerRemaining;
  const ownSheep = Math.max(...ownSeats.map((pos) => threat.seat[pos].pSheep));
  const ownTransformer = Math.max(...ownSeats.map((pos) => threat.seat[pos].pTransformer));
  const sameSeat = Math.max(
    ...ownSeats.map((pos) => Math.min(threat.seat[pos].pSheep, threat.seat[pos].pTransformer)),
  );
  const captureSeverity =
    sheepRemaining && transformerRemaining
      ? clamp01(0.25 + 0.75 * Math.max(sameSeat, (ownSheep + ownTransformer) / 2))
      : 0;
  const capture: Contradiction = {
    key: 'capture-sheep-transformer',
    rank: 0,
    title: '与同伴配合擒住羊和变压器',
    severity: captureSeverity,
    active: captureSeverity >= 0.1,
    worstCasePoints: sheepValue + 100,
    worstCase:
      sheepRemaining && transformerRemaining
        ? `若敌方同时拿走羊和变压器，正分差至少 ${
            sheepValue + 100
          } 分；让同一家拿羊+变才能把变压器收益集中放大`
        : '羊或变压器已不在场上，争夺窗口关闭',
    evidence: `羊${sheepRemaining ? '仍在场' : '已落定'}、变压器${
      transformerRemaining ? '仍在场' : '已落定'
    }；己方同一家同时拿羊+变概率 ${percent(sameSeat)}`,
    seats: ownSeats,
  };

  const selfSlamProb = selfSeat.pGrandSlam;
  const selfAllRedProb = selfSeat.pAllRed;
  const selfProgress = selfSeat.confirmed.hearts / 13;
  const ownSlamSeverity = clamp01(
    Math.max(selfSlamProb, selfAllRedProb * 0.9, selfProgress * 0.65),
  );
  const ownSlam: Contradiction = {
    key: 'own-slam',
    rank: 0,
    title: '自己努力收全红或满贯',
    severity: ownSlamSeverity,
    active: ownSlamSeverity >= 0.1,
    worstCasePoints: selfSlamProb > 0.05 ? slamValue : allRedValue,
    worstCase:
      selfSlamProb > 0.05
        ? `若成功满贯可直接赢下本局（约 ${slamValue} 分价值）；失败则错失机会`
        : `若成功全红可把红桃从 -${allRedValue} 反转为 +${allRedValue}`,
    evidence: `自己满贯 ${percent(selfSlamProb)}，全红 ${percent(
      selfAllRedProb,
    )}，已收红桃 ${selfSeat.confirmed.hearts}/13`,
    seats: [obs.self],
  };

  const partnerNegativeScore =
    partnerCollectingAllRed || partnerSubtotal >= 0
      ? 0
      : clamp01(-partnerSubtotal / 400);
  const partnerTransformerKnown =
    partnerSeat.confirmed.transformer ||
    knowledge.knownHolders.get(TRANSFORMER) === obs.partner ||
    partnerSeat.pTransformer >= 0.45;
  const noCollectHope =
    !partnerCollectingAllRed &&
    partnerSeat.pAllRed < 0.2 &&
    partnerSeat.pGrandSlam < 0.15;
  const avoidSeverity = clamp01(
    partnerNegativeScore * 0.7 +
      (partnerTransformerKnown && noCollectHope ? 0.3 : 0) +
      threat.own.pNegative1000 * 0.2,
  );
  const avoid: Contradiction = {
    key: 'avoid-partner-trouble',
    rank: 0,
    title: '避免让同伴陷入困境（抢变压器/抢负分）',
    severity: avoidSeverity,
    active: avoidSeverity >= 0.1,
    worstCasePoints: Math.max(
      Math.abs(partnerSubtotal) * (transformerMultiplier - 1),
      partnerTransformerKnown && noCollectHope ? pigValue : 0,
    ),
    worstCase:
      partnerSubtotal < 0
        ? `同伴已有 ${Math.round(
            partnerSubtotal,
          )} 负分；若他再收变压器，负分放大到 ${Math.round(
            partnerSubtotal * transformerMultiplier,
          )}，应主动抢变/抢负分`
        : '同伴若在无收齐希望时持变，继续收负分会被放大；应由自己接手变压器或负分',
    evidence: `同伴期望小计 ${Math.round(
      partnerSubtotal,
    )}，收变负向 ${percent(partnerSeat.pTransformerNegative)}，全红 ${percent(
      partnerSeat.pAllRed,
    )}，满贯 ${percent(partnerSeat.pGrandSlam)}`,
    seats: [obs.partner, obs.self],
  };

  const items = [
    prevent,
    cooperate,
    dispose,
    protect,
    capture,
    ownSlam,
    avoid,
  ];
  items.sort((a, b) => {
    const aScore =
      a.severity + (CONTRADICTION_ORDER.length - CONTRADICTION_ORDER.indexOf(a.key)) * 0.004;
    const bScore =
      b.severity + (CONTRADICTION_ORDER.length - CONTRADICTION_ORDER.indexOf(b.key)) * 0.004;
    return bScore - aScore;
  });
  return items.map((item, index) => ({ ...item, rank: index + 1 }));
}

function buildInference(
  knowledge: PublicKnowledge,
  keyCards: InsightCardLocation[],
  groups: InsightCardGroup[],
  facts: KeyCardFacts,
  intents: TableIntentRead,
): string {
  const voidParts: string[] = [];
  for (const pos of ALL_POSITIONS) {
    if (pos === knowledge.self) continue;
    const suits = ([0, 1, 2, 3] as const).filter((suit) => knowledge.voids[pos][suit]);
    if (suits.length > 0) {
      voidParts.push(`${seatName(pos)}缺${suits.map((suit) => SUIT_SYMBOLS[suit]).join('')}`);
    }
  }

  const parts = [
    `已打 ${knowledge.tricksPlayed} 墩，剩 ${knowledge.tricksRemaining} 墩`,
  ];
  if (voidParts.length > 0) parts.push(voidParts.join('、'));
  parts.push(keyCards.map((item) => item.summary).join('；'));
  if (groups.length > 0) parts.push(groups.map((group) => group.summary).join('；'));
  if (facts.highlights.length > 0) {
    parts.push(`关键张事实：${facts.highlights.map((fact) => fact.summary).join('；')}`);
  }
  parts.push(`意图：${intents.headline}`);
  return parts.join('；');
}

/**
 * 构造某座位的牌情分析。默认会连同关键张组一起计算；AI 只做平局裁决时
 * 可传 `includeGroups: false` 降低开销。
 */
export function buildSeatInsight(
  obs: PlayObservation,
  knowledge: PublicKnowledge = buildPublicKnowledge(obs),
  threat: ThreatModel = estimateThreats(obs, knowledge),
  options: BuildSeatInsightOptions = {},
): SeatInsight {
  const includeGroups = options.includeGroups !== false;
  const keyCards = KEY_SINGLES.map((card) => buildCardLocation(card, knowledge));
  const groups = includeGroups
    ? KEY_GROUPS.map((group) => buildCardGroup(group, knowledge))
    : [];
  const facts = buildKeyCardFacts(obs, knowledge);
  const intents = readTableIntents(obs, knowledge, threat);
  const contradictions = buildContradictions({ obs, knowledge, threat });
  const top = contradictions.find((item) => item.active) ?? contradictions[0];
  const headline = top
    ? `当前主要矛盾：${top.title}（风险 ${percent(top.severity)}）`
    : '当前无明显主要矛盾';

  return {
    seat: obs.self,
    team: obs.team,
    partner: obs.partner,
    keyCards,
    groups,
    contradictions,
    principalConcern: principalConcern(threat),
    facts,
    intents,
    headline,
    inference: buildInference(knowledge, keyCards, groups, facts, intents),
    tricksPlayed: knowledge.tricksPlayed,
    tricksRemaining: knowledge.tricksRemaining,
  };
}

/**
 * 供 AI 评分的“主要矛盾对齐值”（-1..1）。
 *
 * 这是一个很小的平局裁决项：只在候选牌评分相同时决定优先出哪张，
 * 不替代现有的本墩收益、威胁价值、搭档配合等主评分。它让后台保存的
 * 主要矛盾排序真正参与出牌决策，同时避免改变既有策略的大方向。
 */
export function insightPriorityValue(
  card: number,
  obs: PlayObservation,
  knowledge: PublicKnowledge,
  threat: ThreatModel,
  insight: SeatInsight,
): number {
  const top = insight.contradictions.find((item) => item.active) ?? insight.contradictions[0];
  if (!top) return 0;

  const suit = getSuit(card);
  const rank = getRank(card);
  const isHeart = suit === 2;
  const isBigHeart = isHeart && rank >= 9;
  const isNegativeKey = card === PIG || isBigHeart;
  const isPositiveKey = card === SHEEP || card === TRANSFORMER;
  const currentWinner = knowledge.currentWinner;
  const partnerWinning = currentWinner === obs.partner;
  const opponentWinning =
    currentWinner !== null && currentWinner !== obs.self && currentWinner !== obs.partner;

  let value = 0;
  switch (top.key) {
    case 'prevent-opp-slam':
      if (isHeart) value += partnerWinning ? -0.5 : opponentWinning ? 0.3 : 0.1;
      if (isPositiveKey) value += 0.15;
      break;
    case 'cooperate-partner-slam':
      if (isHeart) value += partnerWinning ? 0.5 : 0.1;
      if (isPositiveKey) value += 0.3;
      if (card === PIG) value -= 0.2;
      break;
    case 'dispose-key-cards':
      if (isNegativeKey) {
        value += opponentWinning ? 0.5 : partnerWinning ? -0.6 : 0.05;
      }
      break;
    case 'protect-partner-transformer':
      if (isNegativeKey) value += partnerWinning ? -0.6 : opponentWinning ? 0.4 : 0;
      if (card === TRANSFORMER) value += partnerWinning ? -0.5 : 0.1;
      break;
    case 'capture-sheep-transformer':
      if (isPositiveKey) value += partnerWinning ? -0.2 : 0.4;
      break;
    case 'own-slam':
      if (isHeart) value += 0.35;
      if (isPositiveKey) value += 0.25;
      break;
    case 'avoid-partner-trouble':
      if (card === TRANSFORMER) value += 0.5;
      if (isNegativeKey && partnerWinning) value -= 0.4;
      break;
  }
  return Math.max(-1, Math.min(1, value));
}
