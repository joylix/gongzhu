import {
  PIG,
  SHEEP,
  TRANSFORMER,
  cardLabel,
  getRank,
  getSuit,
  type SuitIndex,
} from '../models/card';
import {
  ALL_POSITIONS,
  getPartner,
  seatName,
  teamOf,
  type Position,
  type Team,
} from '../models/game';
import type { PlayObservation } from './aiObservation';
import {
  buildPublicKnowledge,
  type PublicKnowledge,
} from './aiKnowledge';
import { estimateThreats, type ThreatModel } from './aiThreat';
import { readTableSignals } from './aiSignals';

/**
 * 三家出牌意图的公开推断层。
 *
 * 设计边界：
 * - 只读取公开出牌、公开亮牌、收牌区和观察者自己的手牌；
 * - 每条意图都是启发式假设，不是隐藏手牌，也不是校准概率；
 * - 区分 `convention`（可约定的明确信号）、`inference`（理性推测）和
 *   `forced`（被规则/牌型迫使），让 UI 和训练数据知道可信度来源；
 * - 单张牌证据很弱时保留 `normal`，不强行给三家“读心”。
 *
 * 当前覆盖的高价值意图：
 * - 卖猪 / 帮搭档卖猪；
 * - 争羊 / 给搭档喂羊；
 * - 接变压器 / 把变压器交给搭档 / 避开变压器；
 * - 收全红 / 破对手全红；
 * - 已形成缺门的控局准备。
 */

export type IntentKind =
  | 'dump-pig'
  | 'help-partner-dump-pig'
  | 'collect-sheep'
  | 'feed-partner-sheep'
  | 'take-transformer'
  | 'give-partner-transformer'
  | 'avoid-transformer'
  | 'collect-all-red'
  | 'break-opponent-all-red'
  | 'create-void'
  | 'normal';

export interface SeatIntent {
  kind: IntentKind;
  seat: Position;
  team: Team;
  /** 同座位所有意图的启发式相对概率（合计约 1），不是校准概率。 */
  probability: number;
  /** 证据强度 0..1：约定/被迫信号高，纯推测低。 */
  confidence: number;
  source: 'convention' | 'inference' | 'forced';
  /** 卖猪/喂羊/破全红的目标座位。 */
  targetSeat: Position | null;
  evidence: string[];
  firstSeenTrick: number | null;
  lastUpdatedTrick: number;
  summary: string;
}

export interface TableIntentRead {
  seats: Record<Position, SeatIntent[]>;
  /** 每个座位概率最高的意图；没有特殊信号时为 `normal`。 */
  primary: Record<Position, SeatIntent>;
  headline: string;
  note: string;
}

interface LeadRecord {
  card: number;
  trickNumber: number;
}

interface RawIntent {
  kind: Exclude<IntentKind, 'normal'>;
  score: number;
  confidence: number;
  source: SeatIntent['source'];
  targetSeat: Position | null;
  evidence: string[];
  firstSeenTrick: number | null;
}

const INTENT_LABELS: Record<Exclude<IntentKind, 'normal'>, string> = {
  'dump-pig': '想卖猪',
  'help-partner-dump-pig': '在帮搭档卖猪',
  'collect-sheep': '想争收羊',
  'feed-partner-sheep': '在给搭档喂羊',
  'take-transformer': '愿意接变压器',
  'give-partner-transformer': '想把变压器交给搭档',
  'avoid-transformer': '想避开变压器',
  'collect-all-red': '在走全红路线',
  'break-opponent-all-red': '想破对手全红',
  'create-void': '在做缺门控局',
};

const SUIT_SYMBOLS = ['♣', '♦', '♥', '♠'] as const;

function clamp01(value: number): number {
  return Math.max(0, Math.min(1, value));
}

function percent(value: number): string {
  return `${Math.round(clamp01(value) * 100)}%`;
}

function firstLeadOfSeat(
  obs: PlayObservation,
  seat: Position,
): LeadRecord | null {
  for (let index = 0; index < obs.trickHistory.length; index += 1) {
    const trick = obs.trickHistory[index];
    if (trick.leader === seat && trick.plays.length > 0) {
      return { card: trick.plays[0].card, trickNumber: index + 1 };
    }
  }
  if (obs.currentTrick.leader === seat && obs.currentTrick.plays.length > 0) {
    return {
      card: obs.currentTrick.plays[0].card,
      trickNumber: obs.trickHistory.length + 1,
    };
  }
  return null;
}

function firstSuitLeadOfSeat(
  obs: PlayObservation,
  seat: Position,
  suit: SuitIndex,
): LeadRecord | null {
  for (let index = 0; index < obs.trickHistory.length; index += 1) {
    const trick = obs.trickHistory[index];
    if (trick.leader !== seat || trick.plays.length === 0) continue;
    if (getSuit(trick.plays[0].card) === suit) {
      return { card: trick.plays[0].card, trickNumber: index + 1 };
    }
  }
  if (obs.currentTrick.leader === seat && obs.currentTrick.plays.length > 0) {
    const lead = obs.currentTrick.plays[0];
    if (getSuit(lead.card) === suit) {
      return { card: lead.card, trickNumber: obs.trickHistory.length + 1 };
    }
  }
  return null;
}

function lastPlayTrick(obs: PlayObservation, seat: Position): number {
  let last = 0;
  for (let index = 0; index < obs.trickHistory.length; index += 1) {
    if (obs.trickHistory[index].plays.some((play) => play.position === seat)) {
      last = index + 1;
    }
  }
  if (obs.currentTrick.plays.some((play) => play.position === seat)) {
    last = Math.max(last, obs.trickHistory.length + 1);
  }
  return last;
}

function stillHeld(knowledge: PublicKnowledge, card: number): boolean {
  const state =
    card === PIG
      ? knowledge.keyCards.pig
      : card === SHEEP
        ? knowledge.keyCards.sheep
        : card === TRANSFORMER
          ? knowledge.keyCards.transformer
          : knowledge.keyCards.heartA;
  return state.remaining && !knowledge.played.has(card);
}

function highestOpponentAllRed(
  seat: Position,
  threat: ThreatModel,
): { pos: Position | null; probability: number } {
  let pos: Position | null = null;
  let probability = 0;
  for (const candidate of ALL_POSITIONS) {
    if (teamOf(candidate) === teamOf(seat)) continue;
    const value = threat.seat[candidate].pAllRed;
    if (value > probability) {
      probability = value;
      pos = candidate;
    }
  }
  return { pos, probability };
}

function buildRawIntents(
  obs: PlayObservation,
  knowledge: PublicKnowledge,
  threat: ThreatModel,
  seat: Position,
): RawIntent[] {
  const partner = getPartner(seat);
  const seatThreat = threat.seat[seat];
  const partnerThreat = threat.seat[partner];
  const signals = readTableSignals(obs)[seat];
  const first = firstLeadOfSeat(obs, seat);
  const firstSpade = firstSuitLeadOfSeat(obs, seat, 3);
  const firstDiamond = firstSuitLeadOfSeat(obs, seat, 1);
  const firstHeart = firstSuitLeadOfSeat(obs, seat, 2);
  const firstClub = firstSuitLeadOfSeat(obs, seat, 0);
  const lastTrick = lastPlayTrick(obs, seat);
  const played = knowledge.playedBy[seat];
  const playedSpade = played.some((card) => getSuit(card) === 3);
  const playedHeart = played.some((card) => getSuit(card) === 2);
  const pigHeld = stillHeld(knowledge, PIG);
  const sheepHeld = stillHeld(knowledge, SHEEP);
  const transformerHeld = stillHeld(knowledge, TRANSFORMER);
  const sheepLitBy = knowledge.litBy[SHEEP];
  const pigLitBy = knowledge.litBy[PIG];
  const transformerLitBy = knowledge.litBy[TRANSFORMER];
  const raw: RawIntent[] = [];

  const push = (intent: RawIntent): void => {
    if (intent.score > 0.02) raw.push(intent);
  };

  if (pigHeld) {
    let score = 0;
    let confidence = 0.35;
    const evidence: string[] = [];
    let firstSeenTrick: number | null = null;
    let source: SeatIntent['source'] = 'inference';

    if (pigLitBy === seat) {
      score += 0.55;
      confidence = Math.max(confidence, 0.8);
      source = 'convention';
      firstSeenTrick = 0;
      evidence.push(`${seatName(seat)}亮猪，猪♠Q 仍在手，需要尽快脱手`);
    }
    if (seatThreat.pPig >= 0.35) {
      score += 0.45 * seatThreat.pPig;
      confidence = Math.max(confidence, 0.35 + seatThreat.pPig * 0.4);
      evidence.push(
        `公开概率估计${seatName(seat)}最终收猪风险 ${percent(seatThreat.pPig)}`,
      );
    }
    if (firstSpade && firstSpade.card !== PIG && seatThreat.pPig >= 0.25) {
      score += 0.18;
      firstSeenTrick ??= firstSpade.trickNumber;
      evidence.push(`${seatName(seat)}主动领黑桃，可能在试探猪圈`);
    }
    if (playedSpade && seatThreat.pPig >= 0.25) {
      score += 0.08;
      firstSeenTrick ??= first?.trickNumber ?? null;
      evidence.push(`${seatName(seat)}已经打过黑桃，正在处理猪圈压力`);
    }
    push({
      kind: 'dump-pig',
      score,
      confidence: clamp01(confidence),
      source,
      targetSeat: null,
      evidence,
      firstSeenTrick,
    });

    // 帮搭档卖猪：搭档才是猪的风险方，自己主动打黑桃给对手制造赢墩。
    let helpScore = 0;
    let helpConfidence = 0.3;
    const helpEvidence: string[] = [];
    if (partnerThreat.pPig >= 0.4) {
      helpScore += 0.4 * partnerThreat.pPig;
      helpConfidence = Math.max(helpConfidence, 0.3 + partnerThreat.pPig * 0.4);
      helpEvidence.push(
        `搭档${seatName(partner)}收猪风险 ${percent(partnerThreat.pPig)}`,
      );
    }
    if (playedSpade || firstSpade) {
      helpScore += 0.25;
      helpEvidence.push(`${seatName(seat)}主动打黑桃，可能在帮搭档把猪逼给对手`);
    }
    if (knowledge.voids[seat][3]) {
      helpScore *= 0.5;
      helpEvidence.push(`${seatName(seat)}已缺黑桃，后续帮助有限`);
    }
    if (pigLitBy === seat) helpScore *= 0.25;
    push({
      kind: 'help-partner-dump-pig',
      score: helpScore,
      confidence: clamp01(helpConfidence),
      source: 'inference',
      targetSeat: partnerThreat.pPig >= partnerThreat.pSheep ? partner : null,
      evidence: helpEvidence,
      firstSeenTrick: firstSpade?.trickNumber ?? null,
    });
  }

  if (sheepHeld) {
    if (sheepLitBy === seat) {
      push({
        kind: 'collect-sheep',
        score: 0.6 + 0.2 * seatThreat.pSheep,
        confidence: 0.8,
        source: 'convention',
        targetSeat: seat,
        evidence: [
          `${seatName(seat)}亮羊，羊♦J 仍在手，按约定在争夺羊的归属`,
        ],
        firstSeenTrick: 0,
      });
    } else if (sheepLitBy !== partner) {
      let score = 0;
      const evidence: string[] = [];
      let firstSeenTrick: number | null = null;
      if (seatThreat.pSheep >= 0.4) {
        score += 0.5 * seatThreat.pSheep;
        evidence.push(
          `公开概率估计${seatName(seat)}最终收羊概率 ${percent(seatThreat.pSheep)}`,
        );
      }
      if (firstDiamond) {
        score += 0.2;
        firstSeenTrick = firstDiamond.trickNumber;
        evidence.push(`${seatName(seat)}首引方块，可能在争方块控制/羊`);
      }
      push({
        kind: 'collect-sheep',
        score,
        confidence: clamp01(0.3 + seatThreat.pSheep * 0.45),
        source: 'inference',
        targetSeat: seat,
        evidence,
        firstSeenTrick,
      });
    }

    if (sheepLitBy === partner || partnerThreat.pSheep >= 0.5) {
      let score = 0.4 * Math.max(partnerThreat.pSheep, sheepLitBy === partner ? 0.6 : 0);
      const evidence: string[] = [];
      if (sheepLitBy === partner) {
        score += 0.4;
        evidence.push(`搭档${seatName(partner)}亮羊，羊♦J 仍在搭档手中`);
      } else {
        evidence.push(
          `公开概率估计搭档${seatName(partner)}收羊概率 ${percent(partnerThreat.pSheep)}`,
        );
      }
      if (firstDiamond) {
        score += 0.25;
        evidence.push(`${seatName(seat)}首引方块，可能在给搭档的羊清路`);
      }
      if (signals.litSheepDiamondSignal) {
        score += 0.2;
        evidence.push(
          `${seatName(seat)}首引小方块且搭档亮羊，按约定可能仍持 ♦A，能领下明羊`,
        );
      }
      push({
        kind: 'feed-partner-sheep',
        score,
        confidence: clamp01(
          0.35 + (sheepLitBy === partner ? 0.35 : 0) + (firstDiamond ? 0.15 : 0),
        ),
        source: signals.litSheepDiamondSignal ? 'convention' : 'inference',
        targetSeat: partner,
        evidence,
        firstSeenTrick: firstDiamond?.trickNumber ?? null,
      });
    }
  }

  if (signals.transformerGiveawaySignal) {
    push({
      kind: 'give-partner-transformer',
      score: 0.75,
      confidence: 0.85,
      source: 'convention',
      targetSeat: partner,
      evidence: [
        `${seatName(seat)}首次领出 ♣10，按约定表示希望搭档接走变压器`,
      ],
      firstSeenTrick: firstClub?.trickNumber ?? null,
    });
  }
  if (signals.clubControlSignal) {
    push({
      kind: 'take-transformer',
      score: 0.55,
      confidence: 0.75,
      source: 'convention',
      targetSeat: seat,
      evidence: [
        `${seatName(seat)}首次领出 ♣A/♣K/♣Q，按约定表示没有困难、可以接变压器`,
      ],
      firstSeenTrick: firstClub?.trickNumber ?? null,
    });
  }

  if (transformerHeld) {
    const negative = seatThreat.pTransformerNegative;
    if (transformerLitBy === seat) {
      if (negative >= 0.45) {
        push({
          kind: 'avoid-transformer',
          score: 0.55,
          confidence: 0.7,
          source: 'convention',
          targetSeat: null,
          evidence: [
            `${seatName(seat)}亮变压器，且其小计偏负，可能想避开收变`,
          ],
          firstSeenTrick: 0,
        });
      } else {
        push({
          kind: 'take-transformer',
          score: 0.5,
          confidence: 0.7,
          source: 'convention',
          targetSeat: seat,
          evidence: [
            `${seatName(seat)}亮变压器，且其小计为正，可能愿意接变放大正分`,
          ],
          firstSeenTrick: 0,
        });
      }
    } else if (seatThreat.pTransformer >= 0.4) {
      if (negative >= 0.45) {
        push({
          kind: 'avoid-transformer',
          score: 0.5 * negative,
          confidence: clamp01(0.3 + negative * 0.5),
          source: 'inference',
          targetSeat: null,
          evidence: [
            `公开概率估计${seatName(seat)}收变负向风险 ${percent(negative)}`,
          ],
          firstSeenTrick: null,
        });
      } else {
        push({
          kind: 'take-transformer',
          score: 0.45 * seatThreat.pTransformer,
          confidence: clamp01(0.3 + seatThreat.pTransformer * 0.45),
          source: 'inference',
          targetSeat: seat,
          evidence: [
            `公开概率估计${seatName(seat)}接变概率 ${percent(seatThreat.pTransformer)}，且负向风险较低`,
          ],
          firstSeenTrick: null,
        });
      }
    }

    if (
      partnerThreat.pTransformer >= 0.4 &&
      negative >= 0.4 &&
      !signals.transformerGiveawaySignal
    ) {
      push({
        kind: 'give-partner-transformer',
        score: 0.35,
        confidence: 0.35,
        source: 'inference',
        targetSeat: partner,
        evidence: [
          `搭档接变概率 ${percent(partnerThreat.pTransformer)}，而${seatName(seat)}自身负向风险 ${percent(negative)}，可能想把变压器交给搭档`,
        ],
        firstSeenTrick: null,
      });
    }
  }

  if (seatThreat.pAllRed >= 0.25) {
    let score = seatThreat.pAllRed * 0.8;
    const evidence = [
      `公开概率估计${seatName(seat)}全红概率 ${percent(seatThreat.pAllRed)}，已收红桃 ${seatThreat.confirmed.hearts}/13`,
    ];
    if (firstHeart) {
      score += 0.2;
      evidence.push(`${seatName(seat)}主动领红桃，可能在推进全红`);
    }
    if (playedHeart) score += 0.08;
    push({
      kind: 'collect-all-red',
      score,
      confidence: clamp01(0.3 + seatThreat.pAllRed * 0.5),
      source: 'inference',
      targetSeat: seat,
      evidence,
      firstSeenTrick: firstHeart?.trickNumber ?? null,
    });
  }

  const breakTarget = highestOpponentAllRed(seat, threat);
  if (breakTarget.pos && breakTarget.probability >= 0.25) {
    let score = breakTarget.probability * 0.7;
    const evidence = [
      `对手${seatName(breakTarget.pos)}全红概率 ${percent(breakTarget.probability)}`,
    ];
    if (firstHeart) {
      score += 0.3;
      evidence.push(`${seatName(seat)}主动领红桃，可能在破对手全红`);
    }
    if (playedHeart) score += 0.08;
    if (seatThreat.pAllRed >= 0.4) score *= 0.4;
    push({
      kind: 'break-opponent-all-red',
      score,
      confidence: clamp01(0.3 + breakTarget.probability * 0.5),
      source: 'inference',
      targetSeat: breakTarget.pos,
      evidence,
      firstSeenTrick: firstHeart?.trickNumber ?? null,
    });
  }

  const voidSuits = ([0, 1, 2, 3] as SuitIndex[]).filter(
    (suit) => knowledge.voids[seat][suit],
  );
  if (voidSuits.length > 0 && played.length > 0) {
    push({
      kind: 'create-void',
      score: Math.min(0.3, 0.1 + voidSuits.length * 0.06),
      confidence: 0.55,
      source: 'inference',
      targetSeat: null,
      evidence: [
        `${seatName(seat)}已在${voidSuits
          .map((suit) => SUIT_SYMBOLS[suit])
          .join('')}形成公开缺门，可能在为垫牌/控局做准备`,
      ],
      firstSeenTrick: lastTrick || null,
    });
  }

  return raw;
}

function normalIntent(
  seat: Position,
  lastUpdatedTrick: number,
): SeatIntent {
  return {
    kind: 'normal',
    seat,
    team: teamOf(seat),
    probability: 1,
    confidence: 0.25,
    source: 'inference',
    targetSeat: null,
    evidence: ['没有足够强的公开信号支持某一特殊意图'],
    firstSeenTrick: null,
    lastUpdatedTrick,
    summary: `${seatName(seat)}暂无明确特殊意图，按常规领出/跟牌/垫牌推断`,
  };
}

function toSeatIntents(
  seat: Position,
  raw: RawIntent[],
  lastUpdatedTrick: number,
  probabilityTotal: number,
  normalProbability: number,
): SeatIntent[] {
  const sorted = [...raw]
    .filter((intent) => intent.score >= 0.12)
    .sort((a, b) => b.score - a.score)
    .slice(0, 2);
  const intents: SeatIntent[] = sorted.map((intent) => ({
    kind: intent.kind,
    seat,
    team: teamOf(seat),
    probability: intent.score / probabilityTotal,
    confidence: clamp01(intent.confidence),
    source: intent.source,
    targetSeat: intent.targetSeat,
    evidence: [...intent.evidence],
    firstSeenTrick: intent.firstSeenTrick,
    lastUpdatedTrick,
    summary: `${seatName(seat)}${INTENT_LABELS[intent.kind]}${
      intent.targetSeat ? `，目标 ${seatName(intent.targetSeat)}` : ''
    }`,
  }));
  intents.push({
    kind: 'normal',
    seat,
    team: teamOf(seat),
    probability: normalProbability,
    confidence: 0.25,
    source: 'inference',
    targetSeat: null,
    evidence: ['其余常规出牌/垫牌解释'],
    firstSeenTrick: null,
    lastUpdatedTrick,
    summary: `${seatName(seat)}也可能只是常规出牌`,
  });
  return intents;
}

/**
 * 读取四家当前出牌意图。
 *
 * 返回的 `probability` 是同一座位内的相对权重，便于 UI 展示“更像哪一种”；
 * 它不是校准概率，也不应单独用于硬规则或计分。
 */
export function readTableIntents(
  obs: PlayObservation,
  knowledge: PublicKnowledge = buildPublicKnowledge(obs),
  threat: ThreatModel = estimateThreats(obs, knowledge),
): TableIntentRead {
  const seats = {} as Record<Position, SeatIntent[]>;
  const primary = {} as Record<Position, SeatIntent>;

  for (const seat of ALL_POSITIONS) {
    const raw = buildRawIntents(obs, knowledge, threat, seat);
    const lastTrick = lastPlayTrick(obs, seat);
    const active = raw
      .filter((intent) => intent.score >= 0.12)
      .sort((a, b) => b.score - a.score)
      .slice(0, 2);
    if (active.length === 0) {
      const normal = normalIntent(seat, lastTrick);
      seats[seat] = [normal];
      primary[seat] = normal;
      continue;
    }

    const rawSum = active.reduce((sum, intent) => sum + intent.score, 0);
    const normalProbability = Math.max(0.18, 1 - rawSum * 0.65);
    const probabilityTotal = rawSum + normalProbability;
    const intents = toSeatIntents(
      seat,
      active,
      lastTrick,
      probabilityTotal,
      normalProbability / probabilityTotal,
    );
    intents.sort((a, b) => b.probability - a.probability);
    seats[seat] = intents;
    primary[seat] = intents[0];
  }

  const highlights = ALL_POSITIONS.map((seat) => primary[seat])
    .filter((intent) => intent.kind !== 'normal' && intent.probability >= 0.2)
    .sort((a, b) => b.probability - a.probability)
    .slice(0, 2)
    .map(
      (intent) =>
        `${seatName(intent.seat)}${INTENT_LABELS[
          intent.kind as Exclude<IntentKind, 'normal'>
        ]}（${percent(intent.probability)}）`,
    );

  return {
    seats,
    primary,
    headline:
      highlights.length > 0
        ? highlights.join('；')
        : '三家暂无明确特殊意图，按常规出牌推断',
    note:
      '意图来自公开出牌/亮牌/收牌的启发式推断，不是隐藏手牌或校准概率；对手可以伪装。',
  };
}

/** 把意图压成一句适合放进推荐理由/归档的短说明。 */
export function intentSummary(intent: SeatIntent): string {
  return `${intent.summary}（${percent(intent.probability)}，${intent.source}）`;
}

/** 只保留非普通意图；没有时返回空数组。 */
export function specialIntents(intents: SeatIntent[]): SeatIntent[] {
  return intents.filter((intent) => intent.kind !== 'normal');
}

export { INTENT_LABELS };
