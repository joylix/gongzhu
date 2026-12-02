import {
  HEART_A,
  PIG,
  SHEEP,
  TRANSFORMER,
  baseHeartValue,
  getRank,
  getSuit,
  isScoringCard,
  type SuitIndex,
} from '../models/card';
import {
  ALL_POSITIONS,
  nextPosition,
  teamOf,
  type CardPlay,
  type Position,
} from '../models/game';
import { hashSeed, type PlayObservation } from './aiObservation';
import {
  collectedBy,
  inferSuitCounts,
  type PublicKnowledge,
  type SuitCountInference,
} from './aiKnowledge';
import {
  conditionalTransformerNegative,
  estimateHolderProbabilities,
  estimateTrickWinnerProbabilities,
  principalConcern,
  transformerNegativeLikelihood,
  type PrincipalConcern,
  type SeatThreat,
  type ThreatModel,
  hasMode,
} from './aiThreat';
import { buildSeatInsight, insightPriorityValue, type SeatInsight } from './aiInsight';
import { buildKeyCardFacts, keyCardFactValue } from './aiFacts';
import {
  completedSuitTricks,
  isFirstLeadOpportunity,
  isFirstSuitLeadOpportunity,
  readTeamSignals,
  type TeamSignalRead,
} from './aiSignals';
import {
  DEFAULT_PLAY_SCORE_WEIGHTS,
  type PlayScoreWeights,
} from './playParams';

function clamp(value: number, min = 0, max = 1): number {
  return Math.max(min, Math.min(max, value));
}

function effectiveHeartValue(card: number, knowledge: PublicKnowledge): number {
  const base = baseHeartValue(card);
  return knowledge.litCards.includes(HEART_A) ? base * 2 : base;
}

/** 牌进入收牌区时对团队的粗略价值（不含未来全红/满贯的结构性价值）。 */
export function effectiveCardPoints(card: number, knowledge: PublicKnowledge): number {
  if (card === PIG) return knowledge.litCards.includes(PIG) ? -200 : -100;
  if (card === SHEEP) return knowledge.litCards.includes(SHEEP) ? 200 : 100;
  if (card === TRANSFORMER) return 0;
  return effectiveHeartValue(card, knowledge);
}

function isOwnTeam(pos: Position, obs: PlayObservation): boolean {
  return teamOf(pos) === obs.team;
}

function bestAllRedTarget(
  seats: Position[],
  threat: ThreatModel,
  minProbability: number,
): Position | null {
  let target: Position | null = null;
  let best = minProbability;
  for (const pos of seats) {
    const probability = threat.seat[pos].pAllRed;
    if (probability > best) {
      best = probability;
      target = pos;
    }
  }
  return target;
}

/**
 * 概率可能仍低，但已收红桃进度已经很高时，找出最接近全红的一家。
 * 只在其他家尚未收红桃时成立（否则全红已不可能）。
 */
function bestAllRedProgressTarget(
  seats: Position[],
  threat: ThreatModel,
  minProgress: number,
): Position | null {
  let target: Position | null = null;
  let best = minProgress;
  for (const pos of seats) {
    const otherHasHearts = ALL_POSITIONS.some(
      (other) => other !== pos && threat.seat[other].confirmed.hearts > 0,
    );
    if (otherHasHearts) continue;
    const progress = threat.seat[pos].confirmed.hearts / 13;
    if (progress > best) {
      best = progress;
      target = pos;
    }
  }
  return target;
}

/**
 * 某个座位的全红压力。
 *
 * 全红是“个人收齐 13 张红桃”的结构性事件：只要其他任何一家已经收过红桃，
 * 该家的全红就已经不可能，不能再拿“已收红桃进度”当作威胁或保护对象。
 * 因此这里把“其他家已收红桃”的硬事实纳入压力计算。
 */
export function allRedPressure(threat: ThreatModel, pos: Position): number {
  const otherHasHearts = ALL_POSITIONS.some(
    (other) => other !== pos && threat.seat[other].confirmed.hearts > 0,
  );
  if (otherHasHearts) return 0;
  return Math.max(threat.seat[pos].pAllRed, threat.seat[pos].confirmed.hearts / 13);
}

/**
 * “破敌方全红”的价值系数。
 *
 * 己方已经接近 -1000 时，本局大概率已经输掉；如果敌方既不可能冲过 +1000，
 * 也没有满贯路线，再拿自己的负分去破敌全红并不能改变结果，只会继续放大
 * 己方损失。此时保留“不要主动喂给目标”的惩罚，但降低主动破红的溢价。
 *
 * 还要看“破坏本身会不会把己方推过 -1000”：即使当前小分还没到 -700，如果
 * 剩余负分风险（猪、大红桃、可能落地的负变压器）足以让己方越过 -1000，
 * 而敌方全红又拿不到 +1000/满贯，就不值得为破红再吃一笔放大损失。敌方同伴
 * 亮变压器时，剩余负分会被放大 4 倍，这种容忍更明显。
 */
export function breakAllRedValueFactor(
  obs: PlayObservation,
  knowledge: PublicKnowledge,
  threat: ThreatModel,
): number {
  const ownSmall = knowledge.smallScores[obs.team];
  const oppCanReach1000 = threat.opp.pPositive1000 > 0.3;
  const oppCanSlam =
    threat.opp.pGrandSlamAny > 0.15 || threat.opp.maxGrandSlamProgress >= 0.66;
  if (oppCanReach1000 || oppCanSlam) return 1;

  const transformerHolder = knowledge.litBy[TRANSFORMER];
  const opponentTransformerLit =
    knowledge.litCards.includes(TRANSFORMER) &&
    transformerHolder !== undefined &&
    !isOwnTeam(transformerHolder, obs);
  const transformerMultiplier = opponentTransformerLit
    ? 4
    : knowledge.litCards.includes(TRANSFORMER)
      ? 2
      : 1;
  const breakExposure =
    threat.remaining.negativeRiskValue * transformerMultiplier;
  const alreadyHopeless = ownSmall <= -700;
  const wouldCrossNegative1000 = ownSmall - breakExposure <= -1000;

  if (!alreadyHopeless && !wouldCrossNegative1000) return 1;
  // 敌方亮变时，破红吃进的负分会被放大 4 倍；此时连“主动破红的小溢价”
  // 也不应保留，只留下“不要把红桃喂给目标”的硬惩罚。
  return opponentTransformerLit ? 0 : 0.2;
}

/**
 * 缺门对手被逼垫牌时，最可能垫出的负分牌价值。
 *
 * 对手会优先垫掉手里最痛的负分牌（大红桃、猪）。这里只用公开信息估计：
 * 对每张仍在场上的负分牌，用 `estimateHolderProbabilities` 得到该对手的持有
 * 概率；再按“更痛的牌优先被垫出”做一次条件化，避免把对手手里的每张负分
 * 都重复计入。
 */
function expectedWorstDiscardValue(
  pos: Position,
  knowledge: PublicKnowledge,
  threat: ThreatModel,
): number {
  const candidates: number[] = [...threat.remaining.bigHeartsRemaining];
  if (threat.remaining.pigRemaining) candidates.push(PIG);
  candidates.sort(
    (a, b) =>
      Math.abs(effectiveCardPoints(b, knowledge)) -
      Math.abs(effectiveCardPoints(a, knowledge)),
  );

  let noBetterHeld = 1;
  let expected = 0;
  for (const card of candidates) {
    const held = estimateHolderProbabilities(card, knowledge)[pos];
    if (held <= 0) continue;
    expected += held * noBetterHeld * Math.abs(effectiveCardPoints(card, knowledge));
    noBetterHeld *= 1 - held;
  }
  return expected;
}

/**
 * 缺门对手被逼垫牌时，猪进入我方收牌区的期望损失。
 *
 * 与 `expectedWorstDiscardValue` 不同：破敌全红时，对手垫出大红桃会破坏其全红，
 * 对我方是收益；但猪不参与全红，垫给我们就只是实打实的负分。因此破红模式下
 * 只保留猪的风险，不能因为“正在破红”就把猪的损失一起忽略。
 */
function expectedPigDiscardValue(
  pos: Position,
  knowledge: PublicKnowledge,
  threat: ThreatModel,
): number {
  if (!threat.remaining.pigRemaining) return 0;
  const held = estimateHolderProbabilities(PIG, knowledge)[pos];
  if (held <= 0) return 0;
  return held * Math.abs(effectiveCardPoints(PIG, knowledge));
}

/**
 * 收墩者持有变压器时，负分牌被放大的倍数。
 *
 * 变压器会把收牌者的小计翻倍（亮变再翻倍）。这里只用公开信息估计：
 * 已确认/已亮在收墩者手里时取实际倍数，否则按持有概率折算。
 */
function collectorTransformerFactor(
  collector: Position,
  knowledge: PublicKnowledge,
  threat: ThreatModel,
): number {
  const st = threat.seat[collector];
  const confirmed =
    st.confirmed.transformer ||
    knowledge.knownHolders.get(TRANSFORMER) === collector;
  const multiplier = knowledge.litCards.includes(TRANSFORMER) ? 4 : 2;
  const p = confirmed ? 1 : clamp(st.pTransformer, 0, 1);
  return Math.min(3, 1 + p * (multiplier - 1));
}

/** 主要矛盾对“替对手收负分”惩罚的放大系数。 */
function forcedDiscardConcernMultiplier(threat: ThreatModel): number {
  switch (principalConcern(threat)) {
    case 'protect-transformer':
      return 1.25;
    case 'pig-evade':
      return 1.15;
    case 'heart-a-disposal':
      return 1.1;
    default:
      return 1;
  }
}

/**
 * 领出“缺门”的花色时，缺门者会被迫垫牌；如果我方大概率赢墩，
 * 他们垫出的负分牌（大红桃、猪）会全部进入我方收牌区。
 *
 * 这类“安全花色”并不安全：看似稳赢一墩，实际是在替对手接收负分。
 * 绝张（三家均缺）时同伴也会被迫垫牌，同样要计入。
 * 只有在我方并不赢墩（垫出的负分归敌方）时，才不惩罚；正在破敌方
 * 全红/满贯时，逼对手交出红桃或关键牌本身有价值，可以豁免；但猪不参与
 * 全红，破红只豁免红桃，不豁免猪。
 *
 * 这里不再只认“已经公开垫过这门”的确定缺门，而是用
 * `inferSuitCounts` 的动态分布：两轮过后对手很可能已经缺门，
 * 即使还没真正垫过，也要按缺门概率计入。这样“第三张大梅花”
 * 这类领出会在决策阶段就被识别为高风险。
 */
function forcedDiscardLeadValue(
  card: number,
  obs: PlayObservation,
  knowledge: PublicKnowledge,
  threat: ThreatModel,
  pWin: Record<Position, number>,
): number {
  if (obs.currentTrick.plays.length !== 0) return 0;
  const oppAllRedRisk = Math.max(
    threat.opp.pAllRedAny,
    threat.opp.maxAllRedProgress * 0.9,
  );
  const breakingAllRed =
    hasMode(threat, 'break-opp-allred') || oppAllRedRisk > 0.35;
  // 破满贯时，逼对手垫出任意关键牌（包括猪）都在破坏其满贯路线；
  // 保留旧行为，避免为了保猪而放走满贯。
  if (hasMode(threat, 'break-opp-slam')) return 0;

  const suit = getSuit(card);
  const inference = inferSuitCounts(knowledge);
  let diamondVoidPenalty = 0;
  if (suit === 1) {
    let opponentVoidCount = 0;
    for (const pos of ALL_POSITIONS) {
      if (pos === obs.self || pos === obs.partner) continue;
      if (knowledge.voids[pos][1]) opponentVoidCount += 1;
      else if (inference.voidProbability[pos][1] >= 0.5) opponentVoidCount += 1;
    }
    if (opponentVoidCount >= 1) {
      const oppWin = clamp(1 - (pWin[obs.self] + pWin[obs.partner]), 0, 1);
      if (!breakingAllRed && !hasMode(threat, 'break-opp-slam')) {
        diamondVoidPenalty = opponentVoidCount * 28 * (0.5 + oppWin);
      }
    }
  }
  const ownWin = clamp(pWin[obs.self] + pWin[obs.partner], 0, 1);
  // 敌方更可能收墩时，被逼垫出的负分会归敌方，反而对我方有利。
  if (ownWin < 0.45) return 0;

  const partnerAllRed = allRedPressure(threat, obs.partner);
  let dump = 0;
  for (const pos of ALL_POSITIONS) {
    if (pos === obs.self) continue;
    if (knowledge.handSizes[pos] <= 0) continue;
    const voidProb = knowledge.voids[pos][suit]
      ? 1
      : inference.voidProbability[pos][suit];
    if (voidProb < 0.2) continue;
    // 破敌全红时，逼对手垫出红桃反而是在破坏其全红，只计猪；
    // 同伴在冲全红时同理，不能逼他垫掉红桃，但猪仍会进入我方收牌区。
    if (breakingAllRed || (pos === obs.partner && partnerAllRed > 0.2)) {
      dump += voidProb * expectedPigDiscardValue(pos, knowledge, threat);
      continue;
    }
    dump += voidProb * expectedWorstDiscardValue(pos, knowledge, threat);
  }
  if (dump <= 0) return 0;

  const collector = pWin[obs.self] >= pWin[obs.partner] ? obs.self : obs.partner;
  const transformerFactor = collectorTransformerFactor(collector, knowledge, threat);
  return -(dump + diamondVoidPenalty) *
    ownWin *
    transformerFactor *
    forcedDiscardConcernMultiplier(threat);
}

/**
 * 跟牌时同样要防止“我方赢墩、替对手收负分”。
 *
 * 当前墩里已经垫出的负分牌、以及尚未出牌但很可能缺门的对手，
 * 都会在我方赢墩时进入我方收牌区。这里只在“自己赢墩”时计入，
 * 且搭档当前领先时交给 `partnerCoordination` 判断是否该接手。
 */
function forcedDiscardFollowValue(
  card: number,
  obs: PlayObservation,
  knowledge: PublicKnowledge,
  threat: ThreatModel,
  pWin: Record<Position, number>,
): number {
  if (obs.currentTrick.plays.length === 0) return 0;
  const oppAllRedRisk = Math.max(
    threat.opp.pAllRedAny,
    threat.opp.maxAllRedProgress * 0.9,
  );
  const breakingAllRed =
    hasMode(threat, 'break-opp-allred') || oppAllRedRisk > 0.35;
  // 破满贯时，逼对手垫出关键牌本身就在破坏其满贯路线；保留旧行为。
  if (hasMode(threat, 'break-opp-slam')) return 0;

  const leadSuit = knowledge.currentLeadSuit;
  if (leadSuit === null || getSuit(card) !== leadSuit) return 0;
  if (knowledge.currentWinner === obs.partner) return 0;

  const ownWin = clamp(pWin[obs.self], 0, 1);
  if (ownWin < 0.45) return 0;

  const partnerAllRed = allRedPressure(threat, obs.partner);
  const inference = inferSuitCounts(knowledge);
  let dump = 0;
  for (const pos of ALL_POSITIONS) {
    if (pos === obs.self) continue;
    if (knowledge.handSizes[pos] <= 0) continue;
    const pigOnly = breakingAllRed || (pos === obs.partner && partnerAllRed > 0.2);
    const played = obs.currentTrick.plays.find((item) => item.position === pos);
    if (played) {
      if (getSuit(played.card) === leadSuit) continue;
      // 破红时红桃归我方是收益，但已经垫出的猪仍是实打实的负分。
      if (pigOnly) {
        if (played.card === PIG) {
          dump += Math.abs(effectiveCardPoints(PIG, knowledge));
        }
        continue;
      }
      dump += Math.max(0, -effectiveCardPoints(played.card, knowledge));
      continue;
    }
    const voidProb = knowledge.voids[pos][leadSuit]
      ? 1
      : inference.voidProbability[pos][leadSuit];
    if (voidProb < 0.2) continue;
    dump += voidProb * (
      pigOnly
        ? expectedPigDiscardValue(pos, knowledge, threat)
        : expectedWorstDiscardValue(pos, knowledge, threat)
    );
  }
  if (dump <= 0) return 0;

  const transformerFactor = collectorTransformerFactor(obs.self, knowledge, threat);
  return -dump * ownWin * transformerFactor * forcedDiscardConcernMultiplier(threat);
}

/**
 * 安全地领小 h，把剩余红桃负分送给敌方。
 *
 * 条件（都只用公开信息）：
 * - 领的是小 h，不是 ♥A/K/Q/J/10 这种还能用来控分的牌；
 * - 敌方还没有收全红的路线，红桃对他们仍然是负分；
 * - 同伴不会因为收下红桃而陷入危险（不接近全红、没有负向变压器）；
 * - 敌方更可能赢下这墩，红桃才会落到他们手里；
 * - 场上仍有大红桃，送出去才有实际收益。
 */
function heartDumpLeadValue(
  card: number,
  obs: PlayObservation,
  knowledge: PublicKnowledge,
  threat: ThreatModel,
  pWin: Record<Position, number>,
): number {
  if (obs.currentTrick.plays.length !== 0) return 0;
  if (getSuit(card) !== 2) return 0;
  if (getRank(card) >= 9) return 0;
  if (hasMode(threat, 'break-opp-allred') || hasMode(threat, 'break-opp-slam')) return 0;

  const oppAllRedRisk = Math.max(
    threat.opp.pAllRedAny,
    threat.opp.maxAllRedProgress * 0.9,
  );
  if (oppAllRedRisk > 0.35) return 0;

  // 己方或同伴仍有全红路线时，任何一张小红桃落到其他家都会直接拆掉全红；
  // 尤其自己红桃少于 4 张时，全红只能靠旁门控牌，过程中不能先“送”红桃。
  const ownAllRedRisk = Math.max(
    allRedPressure(threat, obs.self),
    allRedPressure(threat, obs.partner),
  );
  if (ownAllRedRisk >= 0.2) return 0;

  const partner = threat.seat[obs.partner];
  const partnerAtRisk =
    partner.pAllRed > 0.35 ||
    partner.pTransformerNegative > 0.4 ||
    (partner.confirmed.transformer && partner.subtotalEstimate < 0);
  if (partnerAtRisk) return 0;

  const oppWin = clamp(1 - (pWin[obs.self] + pWin[obs.partner]), 0, 1);
  if (oppWin < 0.5) return 0;

  const bigHearts = threat.remaining.bigHeartsRemaining.length;
  if (bigHearts === 0) return 0;

  return 5 + 1.5 * Math.min(4, bigHearts) + 8 * oppWin;
}

/** 自己赢下的、以红桃领出的墩数。用于识别“已经收了两轮红桃”。 */
function selfWonHeartTricks(obs: PlayObservation): number {
  return obs.trickHistory.filter(
    (trick) =>
      trick.winner === obs.self &&
      trick.plays.length > 0 &&
      getSuit(trick.plays[0].card) === 2,
  ).length;
}

/**
 * 全红收尾：已经收下两轮红桃（8 张以上）且其他家一张未收时，
 * 只要手里还有红桃，就应连续领红桃把剩余红桃收干净。
 *
 * 单张红桃的赢墩概率可能不高（外面还有 Q/K/A），但此时改领旁门更危险：
 * 一旦旁门脱手，外面的红桃就可能被垫到其他家，直接破坏全红。用户实战
 * 要求“不是十足把握也要一鼓作气”，因此这里给领红桃一个足以压过普通
 * 旁门安全领出的强加成。只在“其他家未见红桃都已是 J 以上大牌”时生效，
 * 避免在明显收不齐时盲目送红桃。
 */
function allRedSweepLeadValue(
  card: number,
  obs: PlayObservation,
  knowledge: PublicKnowledge,
): number {
  if (obs.currentTrick.plays.length !== 0) return 0;
  if (getSuit(card) !== 2) return 0;
  // “两轮红桃”不一定正好 8 张：如果某一轮有人缺门垫牌，两轮可能只有 6~7 张。
  // 因此同时接受“已收 ≥8 张”和“自己已赢下两墩红桃领出”两种口径。
  if (
    knowledge.confirmed[obs.self].hearts < 8 &&
    selfWonHeartTricks(obs) < 2
  ) {
    return 0;
  }
  if (
    ALL_POSITIONS.some(
      (pos) => pos !== obs.self && knowledge.confirmed[pos].hearts > 0,
    )
  ) {
    return 0;
  }

  const ownHearts = new Set(
    knowledge.ownHand.filter((held) => getSuit(held) === 2),
  );
  if (ownHearts.size === 0) return 0;
  const unseenHearts = knowledge.heartRemaining.filter(
    (held) => !ownHearts.has(held),
  );
  // 其他家还有小 h 时，先按普通红桃控制/送负分逻辑处理；只有外面
  // 剩下的全是 J 以上大牌（或剩余红桃已全在自己手里）才强制连续收。
  if (unseenHearts.some((held) => getRank(held) < 9)) return 0;

  return 180;
}

/**
 * HAKQ/HAKJ + 无分小红桃的“先大后小”结构。
 *
 * 持 ♥A/K/Q（或 ♥A/K/J）+ 一张 ♥2/♥3/♥4 时，前几墩不要先把无分小红桃打出去：
 * 先用 A/K/Q（或 J）逼出各家红桃，观察红桃是否 4-3-3-3 平均分布；小红桃
 * 留到最后作为安全脱手张，或在均分时收齐全红。提前放掉小红桃，会让控牌
 * 大牌在后续红桃墩里无处安放，只能自己收下更多负分。
 *
 * 该结构下，前 3 墩对无分小红桃给出强惩罚；A/K/Q/J 由
 * `heartProbePlayValue` 按“第几轮红桃”主动引导。
 */
function heartProbePlan(obs: PlayObservation): {
  small: number;
  hasJ: boolean;
  hasQ: boolean;
} | null {
  // 结构按“原始手牌”识别：即使前两墩已经打掉 A/K，后续仍应保护小红桃。
  const originalHearts = obs.ownOriginalHand.filter((item) => getSuit(item) === 2);
  if (originalHearts.length !== 4) return null;
  const hasA = originalHearts.some((item) => getRank(item) === 12);
  const hasK = originalHearts.some((item) => getRank(item) === 11);
  if (!hasA || !hasK) return null;
  const hasJ = originalHearts.some((item) => getRank(item) === 9);
  const hasQ = originalHearts.some((item) => getRank(item) === 10);
  if (!hasJ && !hasQ) return null;

  // 第四张必须是无分红桃（♥2/♥3/♥4），才值得作为最后的安全脱手张保留。
  const small = originalHearts.find((item) => getRank(item) <= 2);
  if (small === undefined) return null;
  return { small, hasJ, hasQ };
}

/** 已经完成的“红桃墩”数量（以红桃领出的墩为准）。 */
function completedHeartTricks(obs: PlayObservation): number {
  return obs.trickHistory.filter(
    (trick) => trick.plays.length > 0 && getSuit(trick.plays[0].card) === 2,
  ).length;
}

function heartProbeRetentionValue(
  card: number,
  obs: PlayObservation,
  knowledge: PublicKnowledge,
): number {
  if (getSuit(card) !== 2) return 0;
  if (knowledge.tricksPlayed >= 3) return 0;

  const plan = heartProbePlan(obs);
  if (!plan) return 0;
  if (card !== plan.small) return 0;

  // A/K/Q/J 还有任何一张留在手里时，小红桃都不是最后的脱手张。
  const stillHasBig = knowledge.ownHand.some(
    (item) => getSuit(item) === 2 && getRank(item) >= 9,
  );
  return stillHasBig ? -120 : 0;
}

/**
 * HAKQ/HAKJ 结构的主动出牌顺序。
 *
 * 用户实战要求：持 ♥A/K/J/4 时，第一轮红桃不要躲，先用 ♥J 探路；第二轮、
 * 第三轮分别用 ♥K、♥A 吃住；♥4 留到最后。这样既能把三张控牌及时打出去，
 * 避免最后手里全是大牌被投入而包揽所有负分，也能在红桃 4-3-3-3 均分时
 * 用 ♥4 收齐全红。
 *
 * - 只在前 3 个红桃墩内生效；
 * - 同伴当前赢墩时不抢；
 * - 主动领出时降低权重，且敌方接近全红/满贯时不引导送红桃。
 */
function heartProbePlayValue(
  card: number,
  obs: PlayObservation,
  knowledge: PublicKnowledge,
  threat: ThreatModel,
): number {
  if (getSuit(card) !== 2) return 0;
  const plan = heartProbePlan(obs);
  if (!plan) return 0;
  if (card === plan.small) return 0;

  const heartRound = completedHeartTricks(obs);
  if (heartRound >= 3) return 0;
  if (knowledge.currentWinner === obs.partner) return 0;

  const leading = obs.currentTrick.plays.length === 0;
  // 只在该墩就是红桃墩时引导“J→K→A”；不要在别的花色上把红桃大牌
  // 当作普通垫牌提前丢掉，否则会破坏后续红桃控制计划。
  if (!leading && knowledge.currentLeadSuit !== 2) return 0;
  // 本墩已有猪/羊/变压器等非红桃计分牌时，先按即时得失处理，
  // 不能为了“探路”把羊或变压器送给对手，也不能为了吃住而收下猪。
  if (
    obs.currentTrick.plays.some(
      (item) => getSuit(item.card) !== 2 && isScoringCard(item.card),
    )
  ) {
    return 0;
  }
  if (leading) {
    if (hasMode(threat, 'break-opp-allred') || hasMode(threat, 'break-opp-slam')) {
      return 0;
    }
    const oppAllRedRisk = Math.max(
      threat.opp.pAllRedAny,
      threat.opp.maxAllRedProgress * 0.9,
    );
    if (oppAllRedRisk > 0.35) return 0;
  }

  const rank = getRank(card);
  let base = 0;
  if (heartRound === 0) {
    // 第一轮：优先 ♥J（HAKJ 结构）；HAKQ 结构优先 ♥Q。
    if (plan.hasJ && rank === 9) base = 55;
    else if (plan.hasQ && rank === 10) base = 30;
  } else if (heartRound === 1) {
    // 第二轮：用 ♥K 吃住。
    if (rank === 11) base = 55;
  } else if (heartRound === 2) {
    // 第三轮：用 ♥A 吃住。
    if (rank === 12) base = 55;
  }
  return leading ? base * 0.6 : base;
}

/**
 * 高全红牌型的首引顺序。
 *
 * 用户实战要求：
 * - HAK1073 / HAKQ10 / HAKJxx 这类“上面有缺口”的牌型，首张用缺口正下方
 *   的中间张探路（例如 ♥10）。若敌方用 Q/J 盖住，就放弃全红、以后把小 h
 *   垫掉；若没人盖，再继续用 A/K 控局。
 * - HAKQxx / HAKQJx 这类缺口下方没有可探的中张，或全红概率已经很高时，
 *   直接从 A/K/Q 往下拔，不要先送小红桃。
 *
 * 只在前 3 个红桃墩内生效，并让位给“敌方全红/满贯”的破局主线。
 */
function heartShapeLeadValue(
  card: number,
  obs: PlayObservation,
  knowledge: PublicKnowledge,
  threat: ThreatModel,
): number {
  if (obs.currentTrick.plays.length !== 0) return 0;
  if (getSuit(card) !== 2) return 0;
  if (knowledge.tricksPlayed > 6) return 0;
  if (completedHeartTricks(obs) >= 3) return 0;
  if (heartProbePlan(obs)) return 0;
  if (hasMode(threat, 'break-opp-allred') || hasMode(threat, 'break-opp-slam')) return 0;

  const shape = threat.seat[obs.self].allRedShape;
  if (!shape || shape.ownHeartCount < 4) return 0;
  if (shape.probability < 0.12) return 0;

  const rank = getRank(card);
  // 缺口正下方的“中张”才值得探路；♥5 以下去探路等于直接送红桃。
  const probe = shape.probe;
  const canProbe =
    probe !== null &&
    getRank(probe) >= 6 &&
    shape.probability < 0.65;

  if (canProbe) {
    if (card === probe) return 120;
    // 探路张上方的 A/K/Q 先留住：先拔它们不会逼出缺口大牌，
    // 反而浪费了本可以盖住缺口张的控制力。
    if (rank > getRank(probe)) return -95;
    return -100;
  }

  // 没有可探的中张：按 A/K/Q/J 从大到小拔；小红桃留到最后。
  if (rank >= 9) return 70;
  return -110;
}

/**
 * 防守方“及时吃一圈红桃”的破全红价值。
 *
 * 用户实战原则：自己红桃很短（少于 4 张）且手里有 ♥Q/♥J 时，如果敌方正在
 * 收全红，主动用这张红桃赢下一墩，看似吃进负分，实则拆掉敌方的全红，
 * 避免最坏结果（敌方全红后红桃反转，自己短红桃反而被记成“没帮忙”）。
 *
 * 只在敌方全红压力明显、己方/同伴没有全红路线时生效。
 */
function defensiveHeartBreakValue(
  card: number,
  obs: PlayObservation,
  knowledge: PublicKnowledge,
  threat: ThreatModel,
  pWin: Record<Position, number>,
): number {
  if (getSuit(card) !== 2) return 0;
  const originalHearts = obs.ownOriginalHand.filter((held) => getSuit(held) === 2);
  if (originalHearts.length >= 4) return 0;
  const rank = getRank(card);
  if (rank < 9) return 0;

  const oppAllRedRisk = Math.max(
    threat.opp.pAllRedAny,
    threat.opp.maxAllRedProgress * 0.9,
  );
  const breaking =
    hasMode(threat, 'break-opp-allred') ||
    hasMode(threat, 'break-opp-slam') ||
    oppAllRedRisk >= 0.2;
  if (!breaking) return 0;
  if (
    allRedPressure(threat, obs.self) > 0.3 ||
    allRedPressure(threat, obs.partner) > 0.3
  ) {
    return 0;
  }

  const leading = obs.currentTrick.plays.length === 0;
  if (leading) {
    // 主动领出时只鼓励 Q/J：A/K 还要留给后续控局，不能为了破全红提前打光。
    if (rank !== 9 && rank !== 10) return 0;
    return 45 + 35 * oppAllRedRisk;
  }

  // 跟牌时必须确实能吃到这一墩，否则只是把红桃送给敌方目标。
  const selfWin = pWin[obs.self] ?? 0;
  if (selfWin < 0.35 && knowledge.currentWinner !== obs.self) return 0;
  return (rank === 9 || rank === 10 ? 55 : 40) * (0.6 + 0.4 * oppAllRedRisk);
}

function bestSlamTarget(
  seats: Position[],
  threat: ThreatModel,
  minProbability: number,
): Position | null {
  let target: Position | null = null;
  let best = minProbability;
  for (const pos of seats) {
    const probability = threat.seat[pos].pGrandSlam;
    if (probability > best) {
      best = probability;
      target = pos;
    }
  }
  return target;
}

function seatThreat(threat: ThreatModel, pos: Position): SeatThreat {
  return threat.seat[pos];
}

/**
 * 己方是否已经基本收不回羊。
 *
 * 羊仍是场上最大方块，或模型给出的己方（自己 + 同伴）收羊概率仍不低于 50%
 * 时，不认为“已经丢了”。只有羊不是最大张、且己方概率明显偏低时，才把羊
 * 当作需要尽快处理掉的负资产，避免它最后落到变压器持有者或满贯路线手里。
 */
function ownTeamSheepLost(knowledge: PublicKnowledge, threat: ThreatModel): boolean {
  if (!threat.remaining.sheepRemaining) return false;
  if (isSuitMaster(SHEEP, knowledge)) return false;
  return threat.own.pSheepAny < 0.5;
}

/**
 * 对手收下羊的风险：变压器会把羊分一起放大，满贯会把羊当拼图，
 * 接近 +1000 时羊也会显著推高其正分。0 表示相对安全。
 */
function opponentSheepRisk(
  pos: Position,
  knowledge: PublicKnowledge,
  threat: ThreatModel,
): number {
  const st = threat.seat[pos];
  const transformerRisk = st.confirmed.transformer ? 1 : clamp(st.pTransformer, 0, 1);
  // 满贯概率通常很小，这里放大后作为“仍有满贯路线”的风险信号。
  const slamRisk = clamp(st.pGrandSlam * 4, 0, 1);
  const positiveRisk = clamp((st.subtotalEstimate - 600) / 400, 0, 1);
  return clamp(Math.max(transformerRisk, slamRisk, positiveRisk * 0.6), 0, 1);
}

/** 当前墩由“安全对手”或“高风险对手”赢下的概率。 */
function sheepTrickTargetRisk(
  pWin: Record<Position, number>,
  obs: PlayObservation,
  knowledge: PublicKnowledge,
  threat: ThreatModel,
): { safe: number; unsafe: number } {
  let safe = 0;
  let unsafe = 0;
  for (const pos of ALL_POSITIONS) {
    if (isOwnTeam(pos, obs)) continue;
    const probability = pWin[pos] ?? 0;
    if (probability <= 0) continue;
    const risk = opponentSheepRisk(pos, knowledge, threat);
    safe += probability * (1 - risk);
    unsafe += probability * risk;
  }
  return { safe: clamp(safe), unsafe: clamp(unsafe) };
}

/**
 * 羊已经收不回来时，把这张“热土豆”尽快交给安全对手的调整值。
 *
 * - 打出羊：安全对手赢墩时给奖励，高风险对手赢墩时给惩罚；
 * - 保留羊：安全对手赢墩时给机会成本，避免一直捏着羊，最后被迫送给
 *   变压器持有者或仍有满贯路线的对手。
 *
 * 只在羊不是最大张、且己方收羊概率 < 50% 时生效；己方仍有机会收羊时，
 * 继续按原来的“先清路、后落羊”逻辑处理。
 */
function lostSheepDisposalValue(
  card: number,
  pWin: Record<Position, number>,
  obs: PlayObservation,
  knowledge: PublicKnowledge,
  threat: ThreatModel,
): number {
  if (!ownTeamSheepLost(knowledge, threat)) return 0;
  if (!knowledge.ownHand.includes(SHEEP)) return 0;
  // 只在“干净”的墩里主动送羊：如果当前墩已经有正/负计分牌，或者
  // 当前候选本身就是在甩负分，先把这一墩的即时收益算清楚，不叠加送羊。
  const trickPointsBefore = obs.currentTrick.plays.reduce(
    (sum, item) => sum + effectiveCardPoints(item.card, knowledge),
    0,
  );
  if (trickPointsBefore !== 0) return 0;
  if (card !== SHEEP && isScoringCard(card)) return 0;
  const { safe, unsafe } = sheepTrickTargetRisk(pWin, obs, knowledge, threat);
  if (safe <= 0 && unsafe <= 0) return 0;
  const unit = effectiveCardPoints(SHEEP, knowledge) / 100;
  if (card === SHEEP) {
    return (120 * safe - 120 * unsafe) * unit;
  }
  return -120 * safe * unit;
}

/**
 * 一张牌被某个座位收下时，对己方团队的结构性价值。
 * 这是“概率层”进入候选评分的主要入口：全红、满贯、猪、羊、变压器陷阱
 * 都通过“谁收下这张牌”影响价值，而不是只看本墩基础分。
 */
export function cardThreatValue(
  card: number,
  collector: Position,
  obs: PlayObservation,
  knowledge: PublicKnowledge,
  threat: ThreatModel,
): number {
  const ownSeats = ALL_POSITIONS.filter((pos) => isOwnTeam(pos, obs));
  const oppSeats = ALL_POSITIONS.filter((pos) => !isOwnTeam(pos, obs));
  const ownAllRed = bestAllRedTarget(ownSeats, threat, 0.2) ??
    (hasMode(threat, 'own-allred') || hasMode(threat, 'partner-allred')
      ? bestAllRedProgressTarget(ownSeats, threat, 0.55)
      : null);
  const oppAllRed = bestAllRedTarget(oppSeats, threat, 0.2) ??
    (hasMode(threat, 'break-opp-allred')
      ? bestAllRedProgressTarget(oppSeats, threat, 0.55)
      : null);
  const ownSlam = bestSlamTarget(ownSeats, threat, 0.2);
  const oppSlam = bestSlamTarget(oppSeats, threat, 0.2);
  const own = isOwnTeam(collector, obs);
  const collectorThreat = seatThreat(threat, collector);
  const partnerThreat = seatThreat(threat, obs.partner);
  const selfThreat = seatThreat(threat, obs.self);
  const breakAllRedFactor = breakAllRedValueFactor(obs, knowledge, threat);
  const partnerAllRedPressure = allRedPressure(threat, obs.partner);
  // 搭档已经收过一轮以上红桃且红桃进度明显时，按“正在收全红”处理。
  // 此时红桃对搭档是正分材料，不能再套用“收红桃会被变压器负向放大”的惩罚。
  const partnerCollectingHearts =
    collector === obs.partner && partnerAllRedPressure >= 0.25;

  let value = 0;

  if (getSuit(card) === 2) {
    const points = effectiveHeartValue(card, knowledge);
    const magnitude = Math.abs(points);
    const ownAllRedPressure = ownAllRed ? allRedPressure(threat, ownAllRed) : 0;
    const oppAllRedPressure = oppAllRed ? allRedPressure(threat, oppAllRed) : 0;

    if (collector === ownAllRed) {
      // 全红会反转红桃：己方目标收红桃从“负分”变成最有价值的正分材料。
      value += magnitude * (0.8 + 1.4 * ownAllRedPressure);
    } else if (collector === oppAllRed) {
      value -= magnitude * (0.8 + 1.4 * oppAllRedPressure);
    } else {
      // 普通情况红桃对收牌者是负分；己方收为负价值，敌方收为正价值。
      value += own ? -magnitude * 0.62 : magnitude * 0.62;

      // 破敌方全红的价值会随敌方压力上升，同时降低“保住己方全红”的权重。
      // 只要有一张红桃落到非目标家，敌方全红就被结构性破坏，因此这里除了
      // 按牌面点数计价，还要加一笔与点数无关的结构性收益/损失。
      const breakEnemyFactor = 1 - 0.7 * oppAllRedPressure;

      // 己方全红目标未收到红桃：任何红桃落到“其他家”手里都会直接破掉己方全红。
      // 自己吃进红桃不在此列：有时正是为了替搭档挡变压器，或主动破坏敌方全红。
      if (ownAllRed) {
        value -= magnitude * (0.8 + 2.5 * ownAllRedPressure) * breakEnemyFactor;
        if (!isOwnTeam(collector, obs)) {
          value -= 80 * ownAllRedPressure * breakEnemyFactor;
        }
      }

      // 敌方全红目标未收到红桃：任何人截胡都在破坏敌方全红。
      // 己方已接近 -1000 且敌方无 +1000/满贯路线时，主动破红的溢价要降下来。
      if (oppAllRed) {
        value += magnitude * 1.0 * oppAllRedPressure * breakAllRedFactor;
        value += 80 * oppAllRedPressure * breakAllRedFactor;
      }

      // 同伴尚未被证实放弃全红（概率不为 0）时，即使还没到 0.2 的强目标阈值，
      // 也不要把红桃轻易送给其他人：送给同伴是继续喂牌，送给别人则是在拆同伴的牌。
      // 若敌方全红威胁更高，则优先破坏敌方，保留系数随敌方压力下降。
      const partnerPotential = allRedPressure(threat, obs.partner);
      const selfPotential = allRedPressure(threat, obs.self);
      if (
        !ownAllRed &&
        partnerPotential > 0 &&
        partnerPotential >= selfPotential
      ) {
        const preserveWeight =
          (0.6 + 1.4 * Math.sqrt(partnerPotential)) * breakEnemyFactor;
        if (collector === obs.partner) {
          value += magnitude * preserveWeight;
        } else if (!isOwnTeam(collector, obs)) {
          // 只有把红桃送给“其他家”才会破坏同伴的全红；自己吃进是最后手段。
          value -= magnitude * preserveWeight;
          value -= 80 * partnerPotential * breakEnemyFactor;
        }
      }
    }

    if (collector === ownSlam) value += 5 * collectorThreat.pGrandSlam;
    if (collector === oppSlam) value -= 9 * collectorThreat.pGrandSlam;
    if (oppSlam && collector !== oppSlam) {
      value += (own ? 80 : 30) * seatThreat(threat, oppSlam).pGrandSlam;
    }
    if (ownSlam && collector !== ownSlam) {
      value -= (own ? 24 : 18) * seatThreat(threat, ownSlam).pGrandSlam;
    }
    // 敌方已收三张关键牌或八张以上红桃时，概率可能仍低，但任何一张红桃
    // 落到敌方都会显著推进满贯/全红；反之落到己方就是直接破坏。
    if (hasMode(threat, 'break-opp-slam')) {
      const pressure = Math.max(
        threat.opp.pGrandSlamAny,
        threat.opp.maxGrandSlamProgress * 0.8,
      );
      value += (own ? 26 : -26) * pressure;
    }
    if (hasMode(threat, 'break-opp-allred')) {
      const pressure = Math.max(
        threat.opp.pAllRedAny,
        threat.opp.maxAllRedProgress * 0.9,
      );
      // 己方收红桃破敌全红才享受溢价；喂给敌方始终是负价值，不受成本系数影响。
      value += (own ? 20 * breakAllRedFactor : -20) * pressure;
    }
    if (
      hasMode(threat, 'protect-transformer') &&
      collector === obs.partner &&
      !partnerCollectingHearts
    ) {
      const multiplier = knowledge.litCards.includes(TRANSFORMER) ? 4 : 2;
      value -= Math.abs(points) * (multiplier - 1) * collectorThreat.pTransformerNegative;
    }
    return value;
  }

  if (card === PIG) {
    if (collector === ownSlam) {
      value += 40 * collectorThreat.pGrandSlam;
    } else if (collector === oppSlam) {
      value -= 48 * collectorThreat.pGrandSlam;
    } else {
      value += own ? -95 : 95;
      if (ownSlam && collector !== ownSlam) value -= 22 * seatThreat(threat, ownSlam).pGrandSlam;
      if (oppSlam && collector !== oppSlam) value += 32 * seatThreat(threat, oppSlam).pGrandSlam;
    }
    if (hasMode(threat, 'pig-evade') && own) value -= 22;
    if (hasMode(threat, 'pig-maintain') && !own) value += 16;
    // 猪的变压器放大：不再依赖全局 protect/exploit 模式，也不再只看“小计为负”。
    // 变压器会把收牌者的小计整体乘以 2/4，而猪本身是负分，因此只要收牌者
    // 可能拿到变压器，这张猪对他的边际损失就会被放大；小计为正是同样成立的。
    // 对敌方则相反：把猪塞给可能持变的敌方，放大其损失。
    const collectorTransformerProb = collectorThreat.pTransformer;
    if (collectorTransformerProb > 0) {
      const multiplier = knowledge.litCards.includes(TRANSFORMER) ? 4 : 2;
      const amplification =
        (knowledge.litCards.includes(PIG) ? 200 : 100) *
        (multiplier - 1) *
        collectorTransformerProb;
      value += own ? -amplification : amplification;
    }
    return value;
  }

  if (card === SHEEP) {
    if (collector === ownSlam) value += 24 * collectorThreat.pGrandSlam;
    else if (collector === oppSlam) value -= 34 * collectorThreat.pGrandSlam;
    else {
      value += own ? 95 : -95;
      if (ownSlam && collector !== ownSlam) value -= 14 * seatThreat(threat, ownSlam).pGrandSlam;
      if (oppSlam && collector !== oppSlam) value += 20 * seatThreat(threat, oppSlam).pGrandSlam;
    }

    if (!own) {
      // 羊落到变压器持有者手里会被 ×2/×4，落到仍有满贯路线的对手手里
      // 会补上关键拼图；这两种情况都比“普通敌方收羊”更糟。
      const sheepPoints = effectiveCardPoints(SHEEP, knowledge);
      const multiplier = knowledge.litCards.includes(TRANSFORMER) ? 4 : 2;
      const transformerRisk = collectorThreat.confirmed.transformer
        ? 1
        : clamp(collectorThreat.pTransformer, 0, 1);
      value -= sheepPoints * (multiplier - 1) * transformerRisk * 0.8;
      value -= 40 * collectorThreat.pGrandSlam;

      // 己方已经收不回羊时，送给“没有变压器、也没有满贯路线”的对手
      // 是伤害最小的处置，给一个相对安全的目标一点溢价。
      if (ownTeamSheepLost(knowledge, threat)) {
        value += 14 * (1 - opponentSheepRisk(collector, knowledge, threat));
      }
    }

    if (hasMode(threat, 'sheep-contest') && own) value += 12;
    return value;
  }

  if (card === TRANSFORMER) {
    // 变压器出现在本墩的牌张列表里时，本墩赢家一定会收下它，收变概率就是 1。
    // 此时它的边际价值就是“收牌者小计 × (倍率 - 1)”：
    // - 己方收：小计为正则放大正分，为负则放大负分；
    // - 敌方收：符号相反。
    //
    // 旧实现用固定的 +62/-125 去混合负向概率，会在小计为正（甚至为 0）时
    // 仍给出负价值，导致“搭档小计为负、自己小计为正且有更大同花色牌”时，
    // AI 误判为不该接手，放任搭档收下负向变压器。这里改为按期望小计计价，
    // 让“谁收变压器”回到团队总分本身；模式加成仍使用联合概率
    // `pTransformerNegative`，因为它还包含“该家是否会收到变压器”。
    const multiplier = knowledge.litCards.includes(TRANSFORMER) ? 4 : 2;
    const expectedGain = collectorThreat.subtotalEstimate * (multiplier - 1);
    // 独拿变压器时固定 +50/+100；小计为 0 且尚无其他计分牌时给一点期望值。
    const soloBonus =
      Math.abs(collectorThreat.subtotalEstimate) < 15 &&
      !collectorThreat.confirmed.pig &&
      !collectorThreat.confirmed.sheep &&
      collectorThreat.confirmed.hearts === 0
        ? (knowledge.litCards.includes(TRANSFORMER) ? 20 : 10)
        : 0;
    if (own) {
      value += expectedGain + soloBonus;
    } else {
      value -= expectedGain + soloBonus;
    }
    if (collector === ownSlam) value += 26 * collectorThreat.pGrandSlam;
    if (collector === oppSlam) value -= 30 * collectorThreat.pGrandSlam;
    if (ownSlam && collector !== ownSlam) value -= 16 * seatThreat(threat, ownSlam).pGrandSlam;
    if (oppSlam && collector !== oppSlam) value += 22 * seatThreat(threat, oppSlam).pGrandSlam;
    if (hasMode(threat, 'protect-transformer') && collector === obs.partner) {
      value -= 20 * collectorThreat.pTransformerNegative;
    }
    if (hasMode(threat, 'exploit-transformer') && !own) {
      value += 18 * collectorThreat.pTransformerNegative;
    }
    return value;
  }

  return value;
}

function expectedTrickTeamValue(
  points: number,
  pWin: Record<Position, number>,
  obs: PlayObservation,
): number {
  let value = 0;
  for (const pos of ALL_POSITIONS) {
    const probability = pWin[pos];
    if (probability <= 0) continue;
    const sign = isOwnTeam(pos, obs) ? 1 : -1;
    value += probability * sign * points;
  }
  return value;
}

function expectedTrickThreatValue(
  trickCards: number[],
  pWin: Record<Position, number>,
  obs: PlayObservation,
  knowledge: PublicKnowledge,
  threat: ThreatModel,
): number {
  let value = 0;
  for (const pos of ALL_POSITIONS) {
    const probability = pWin[pos];
    if (probability <= 0) continue;
    for (const card of trickCards) {
      value += probability * cardThreatValue(card, pos, obs, knowledge, threat);
    }
  }
  return value;
}

/**
 * 残局牌张保留原则：
 * - 只剩高价值正分目标（羊、正向变压器）时，尽量留大牌去争；
 * - 只剩高风险负值（亮猪、负向变压器）时，尽量留小牌，优先脱手大牌。
 */
export function endgameRetentionScore(
  card: number,
  knowledge: PublicKnowledge,
  threat: ThreatModel,
  trickPoints: number,
  candidateWins: boolean,
): number {
  const remaining = threat.remaining;
  const highCard = getRank(card) >= 9;
  // 场上最大张：即使点数很小，只要外面没有更大的同花色牌，领出就必赢一墩。
  // 残局里这种“必赢小牌”会把缺门对手垫出的猪/大红桃收进来，风险等同于大牌。
  const master = isSuitMaster(card, knowledge);
  const isTargetCard = card === SHEEP || card === TRANSFORMER;
  let value = 0;

  // 留牌原则只适用于残局。开局/中局仍有多墩，提前“脱手大牌”会把控制张
  // 白白送掉（例如首引 ♦K）；这里与 endgameLineValue 使用同一门槛。
  const lateGame = knowledge.ownHand.length <= 5 || knowledge.tricksRemaining <= 5;
  if (!lateGame) return 0;

  // 破敌方满贯/全红时，红桃是“必须现在处理”的牌，不再套用留牌原则。
  if (
    getSuit(card) === 2 &&
    (hasMode(threat, 'break-opp-slam') || hasMode(threat, 'break-opp-allred'))
  ) {
    return 0;
  }

  if (remaining.highValueEndgame) {
    if (highCard) {
      if (!candidateWins || trickPoints <= 0) value -= 8;
    } else {
      value += 2;
    }
    if (isTargetCard && candidateWins && trickPoints >= 0) value += 7;
  } else if (remaining.highRiskEndgame) {
    // 大牌或场上最大张都会在残局赢墩；留着它们容易被迫收下猪/大红桃，
    // 因此优先脱手。真正安全的是“外面还有更大牌”的小牌。
    if (highCard || master) {
      value += candidateWins && trickPoints < 0 ? -4 : 7;
    } else {
      value -= 3;
    }
    if (isTargetCard && !candidateWins) value += 4;
    if (isTargetCard && candidateWins && trickPoints < 0) value -= 6;
  } else if (remaining.pigRemaining && master && !highCard && !isTargetCard) {
    // 普通残局但猪仍在场：场上最大张同样会在被迫领出时赢墩，把缺门对手
    // 垫出的猪收进来。它不是正分目标，留着没有收益，应像大牌一样优先垫掉。
    value += candidateWins && trickPoints < 0 ? -4 : 7;
  }

  return value;
}

/* ------------------------------------------------------------------ *
 * 残局读牌：关键张位置、各家剩余花色与主要矛盾
 * ------------------------------------------------------------------ */

/**
 * 残局的唯一行动路线。
 *
 * - collect-positive：场上以正分目标为主，优先争羊/正向变压器；
 * - shed-negative：场上以负分风险为主，优先把猪/大红桃/负向变压器脱手；
 * - break-opponent：敌方接近全红/满贯，允许吃小负分做破坏；
 * - protect-partner：搭档持有负向变压器，必要时自己接手负分；
 * - feed-partner：己方/搭档走全红/满贯，优先喂牌而不是抢墩；
 * - exploit-opponent：敌方变压器可能为负，主动塞负分放大；
 * - normal：普通残局，不做额外路线修正。
 */
export type EndgameIntent =
  | 'collect-positive'
  | 'shed-negative'
  | 'break-opponent'
  | 'protect-partner'
  | 'feed-partner'
  | 'exploit-opponent'
  | 'normal';

export interface EndgameKeyLocation {
  card: number;
  /** 已公开确定归属（自己持有或已亮牌）时为该座位；纯概率推断时为 null。 */
  knownHolder: Position | null;
  /** 四家持有概率。 */
  holderProbabilities: Record<Position, number>;
  /** 概率最高的持有者；所有概率都为 0 时为 null。 */
  topHolder: Position | null;
  topProbability: number;
}

export interface EndgamePartnerRead {
  /** 搭档最终拿到变压器的概率。 */
  transformerProbability: number;
  /** 变压器已确定在搭档手里（已收或已亮未打出）。 */
  transformerKnown: boolean;
  /** 搭档拿到变压器后，其小计是否为正（决定喂正分还是避免负分）。 */
  transformerPositive: boolean;
  /** 搭档当前期望小计（不含最终变压器倍率），用于区分“轻微负”和“明显负”。 */
  subtotalEstimate: number;
  /** 搭档拿到羊的概率。 */
  sheepProbability: number;
  /** 羊已确定在搭档手里。 */
  sheepKnown: boolean;
  /** 搭档各花色的缺门概率。 */
  voidProbability: Record<SuitIndex, number>;
  /** 搭档各花色的期望剩余张数。 */
  expectedSuitCounts: Record<SuitIndex, number>;
}

export interface EndgameRead {
  lateGame: boolean;
  concern: PrincipalConcern;
  intent: EndgameIntent;
  /** 场上以正分目标为主（羊/正向变压器），负分风险已较低。 */
  positiveOnly: boolean;
  /** 场上以负分风险为主（猪/负向变压器/大红桃），正分空间已较低。 */
  negativeOnly: boolean;
  /** 仍在场上的猪/羊/变压器/♥A 的位置推断。 */
  keyLocations: EndgameKeyLocation[];
  /** 各家剩余花色张数与缺门概率。 */
  suitShape: SuitCountInference;
  /** 搭档的持牌画像：是否拿变/拿羊、变压器正负、花色长短与缺门。 */
  partner: EndgamePartnerRead;
}

const ENDGAME_KEY_CARDS = [PIG, SHEEP, TRANSFORMER, HEART_A];

const endgameReadCache = new WeakMap<
  PublicKnowledge,
  { threat: ThreatModel; read: EndgameRead }
>();

/** 把主要矛盾压缩成残局唯一行动路线。 */
export function classifyEndgameIntent(
  concern: PrincipalConcern,
  threat: ThreatModel,
): EndgameIntent {
  switch (concern) {
    case 'break-opp-slam':
    case 'break-opp-allred':
      return 'break-opponent';
    case 'protect-transformer':
      return 'protect-partner';
    case 'own-slam':
    case 'partner-slam':
    case 'own-allred':
    case 'partner-allred':
      return 'feed-partner';
    case 'sheep-control':
      return 'collect-positive';
    case 'pig-evade':
    case 'heart-a-disposal':
      return 'shed-negative';
    default:
      if (hasMode(threat, 'exploit-transformer')) return 'exploit-opponent';
      if (threat.remaining.highValueEndgame) return 'collect-positive';
      if (threat.remaining.highRiskEndgame) return 'shed-negative';
      return 'normal';
  }
}

/**
 * 某张关键牌最终落到指定座位手里的概率。
 *
 * 已收牌/本墩已出/已亮未打出/自己手牌都属于确定归属；只有仍未知的关键牌
 * 才用四家持有概率估计。全部输入来自公开信息。
 */
function keyCardProbabilityFor(
  pos: Position,
  card: number,
  knowledge: PublicKnowledge,
  keyLocations: EndgameKeyLocation[],
): number {
  const collectedHolder = collectedBy(knowledge, card);
  if (collectedHolder) return collectedHolder === pos ? 1 : 0;
  const trickHolder =
    knowledge.currentTrick.plays.find((play) => play.card === card)?.position ?? null;
  if (trickHolder) return trickHolder === pos ? 1 : 0;
  const knownHolder = knowledge.knownHolders.get(card) ?? null;
  if (knownHolder) return knownHolder === pos ? 1 : 0;

  const location = keyLocations.find((item) => item.card === card);
  const probabilities =
    location?.holderProbabilities ?? estimateHolderProbabilities(card, knowledge);
  return probabilities[pos];
}

function keyCardStateFor(card: number, knowledge: PublicKnowledge) {
  switch (card) {
    case PIG:
      return knowledge.keyCards.pig;
    case SHEEP:
      return knowledge.keyCards.sheep;
    case TRANSFORMER:
      return knowledge.keyCards.transformer;
    default:
      return knowledge.keyCards.heartA;
  }
}

/**
 * 残局读牌：只使用公开信息，给出关键张最可能的位置、各家剩余花色，
 * 以及当前唯一的行动路线。非残局只返回路线，不计算位置，避免无谓开销。
 */
export function readEndgame(
  obs: PlayObservation,
  knowledge: PublicKnowledge,
  threat: ThreatModel,
): EndgameRead {
  const cached = endgameReadCache.get(knowledge);
  if (cached && cached.threat === threat) return cached.read;

  const lateGame = obs.ownHand.length <= 5 || knowledge.tricksRemaining <= 5;
  const concern = principalConcern(threat);
  const keyLocations: EndgameKeyLocation[] = [];

  if (lateGame) {
    for (const card of ENDGAME_KEY_CARDS) {
      const state = keyCardStateFor(card, knowledge);
      if (!state.remaining) continue;
      // 关键牌已在本墩时，出牌者就是确定归属；否则用公开亮牌/自己手牌/
      // 剩余容量推断四家持有概率。
      const trickHolder =
        knowledge.currentTrick.plays.find((play) => play.card === card)?.position ??
        null;
      const knownHolder =
        state.knownHolder ?? trickHolder ?? knowledge.knownHolders.get(card) ?? null;
      const holderProbabilities: Record<Position, number> = knownHolder
        ? { S: 0, E: 0, N: 0, W: 0 }
        : estimateHolderProbabilities(card, knowledge);
      if (knownHolder) holderProbabilities[knownHolder] = 1;
      let topHolder: Position | null = knownHolder;
      let topProbability = knownHolder ? 1 : 0;
      if (!knownHolder) {
        for (const pos of ALL_POSITIONS) {
          if (holderProbabilities[pos] > topProbability) {
            topProbability = holderProbabilities[pos];
            topHolder = pos;
          }
        }
      }
      keyLocations.push({
        card,
        knownHolder,
        holderProbabilities,
        topHolder,
        topProbability,
      });
    }
  }

  const suitShape = inferSuitCounts(knowledge);
  const partnerPosition = obs.partner;
  const partnerSeat = threat.seat[partnerPosition];
  const partnerTransformerProbability = keyCardProbabilityFor(
    partnerPosition,
    TRANSFORMER,
    knowledge,
    keyLocations,
  );
  const partnerSheepProbability = keyCardProbabilityFor(
    partnerPosition,
    SHEEP,
    knowledge,
    keyLocations,
  );
  // 同伴持牌画像：残局里“送给同伴/塞给对手/自己吸收”取决于同伴拿变后的
  // 小计正负、同伴是否能接住羊，以及同伴各门花色的长短与缺门。
  const partner: EndgamePartnerRead = {
    transformerProbability: partnerTransformerProbability,
    transformerKnown: partnerTransformerProbability >= 0.999,
    transformerPositive: partnerSeat.subtotalEstimate >= 0,
    subtotalEstimate: partnerSeat.subtotalEstimate,
    sheepProbability: partnerSheepProbability,
    sheepKnown: partnerSheepProbability >= 0.999,
    voidProbability: suitShape.voidProbability[partnerPosition],
    expectedSuitCounts: suitShape.expected[partnerPosition],
  };

  const read: EndgameRead = {
    lateGame,
    concern,
    intent: classifyEndgameIntent(concern, threat),
    positiveOnly: threat.remaining.highValueEndgame,
    negativeOnly: threat.remaining.highRiskEndgame,
    keyLocations,
    suitShape,
    partner,
  };

  endgameReadCache.set(knowledge, { threat, read });
  return read;
}

/** 对手在某门花色上的平均缺门概率。 */
function opponentVoidProbability(
  shape: SuitCountInference,
  obs: PlayObservation,
  knowledge: PublicKnowledge,
  suit: SuitIndex,
): number {
  const opponents = ALL_POSITIONS.filter(
    (pos) => !isOwnTeam(pos, obs) && knowledge.handSizes[pos] > 0,
  );
  if (opponents.length === 0) return 0;
  return (
    opponents.reduce((sum, pos) => sum + shape.voidProbability[pos][suit], 0) /
    opponents.length
  );
}

/** 残局里最需要破坏的敌方目标：全红/满贯概率或已收进度最高的一家。 */
function endgameBreakTarget(
  obs: PlayObservation,
  threat: ThreatModel,
): Position | null {
  let target: Position | null = null;
  let pressure = -1;
  for (const pos of ALL_POSITIONS) {
    if (isOwnTeam(pos, obs)) continue;
    const st = threat.seat[pos];
    const candidate = Math.max(
      st.pAllRed,
      st.pGrandSlam,
      st.confirmed.hearts / 13,
      st.confirmed.keyCards / 3,
    );
    if (candidate > pressure) {
      pressure = candidate;
      target = pos;
    }
  }
  return target;
}

/** 当前仍可能是正分目标的牌。 */
function positiveKeyCards(threat: ThreatModel): number[] {
  const remaining = threat.remaining;
  const cards: number[] = [];
  const sheepValue = remaining.sheepRemaining ? (remaining.sheepLit ? 200 : 100) : 0;
  if (remaining.sheepRemaining) cards.push(SHEEP);
  if (
    remaining.transformerRemaining &&
    remaining.positiveTargetsValue > sheepValue
  ) {
    cards.push(TRANSFORMER);
  }
  return cards;
}

/**
 * 残局主要矛盾修正。
 *
 * 与 `endgameRetentionScore` / `endgameLineValue` 的通用留牌、路线判断不同，
 * 这里先读关键张位置与各家花色，再按“唯一行动路线”决定：
 * - 正分残局：用控制张清路或兑现，绝不把正分关键张送给对手；
 * - 负分残局：把猪/大红桃送给更可能赢墩的对手，避免自己收下；
 * - 破敌全红/满贯：允许吃小负分做牺牲，优先截断红桃；
 * - 保护变压器搭档：搭档正在收负分时，自己用更大的牌接手；
 * - 喂牌残局：己方/搭档走全红/满贯时，不抢目标的关键牌和红桃。
 *
 * 只做小幅路线修正，最终仍由本墩值、威胁值和搭档协同主导。
 */
export function endgamePrincipalValue(
  card: number,
  obs: PlayObservation,
  knowledge: PublicKnowledge,
  threat: ThreatModel,
  pWin: Record<Position, number>,
  trickPoints: number,
  candidateWins: boolean,
  read: EndgameRead = readEndgame(obs, knowledge, threat),
): number {
  if (!read.lateGame || read.intent === 'normal') return 0;

  const selfWin = pWin[obs.self];
  const partnerWin = pWin[obs.partner];
  const ownWin = selfWin + partnerWin;
  const oppWin = 1 - ownWin;
  const partnerWinning = knowledge.currentWinner === obs.partner;
  const opponentWinning =
    knowledge.currentWinner !== null && !isOwnTeam(knowledge.currentWinner, obs);
  const partnerLikelyWinning =
    partnerWinning || (obs.currentTrick.plays.length > 0 && partnerWin >= 0.5);
  const cardPoints = effectiveCardPoints(card, knowledge);
  const cardIsNegative = cardPoints < 0;
  const cardIsPositive = cardPoints > 0;
  const leading = obs.currentTrick.plays.length === 0;
  const locationOf = (keyCard: number) =>
    read.keyLocations.find((item) => item.card === keyCard);

  let value = 0;

  if (read.intent === 'collect-positive') {
    // 关键张位置：正分牌大概率在对手手里时，手里的同花色控制张值得先兑现/清路。
    for (const keyCard of positiveKeyCards(threat)) {
      const location = locationOf(keyCard);
      if (
        !location ||
        !location.topHolder ||
        isOwnTeam(location.topHolder, obs) ||
        location.topProbability < 0.5
      ) {
        continue;
      }
      if (
        getSuit(card) === getSuit(keyCard) &&
        isSuitMaster(card, knowledge)
      ) {
        value += 4 + 10 * location.topProbability;
      }
    }

    // 正分牌只有在敌方才大概率赢墩时才危险；自己赢墩时反而是收益。
    if (cardIsPositive && oppWin >= 0.55) {
      value -= 6 + Math.min(12, Math.abs(cardPoints) * 0.08);
    } else if (cardIsPositive && ownWin >= 0.55) {
      value += 4;
    }
    if (card === SHEEP && ownWin >= 0.55) value += 4;
    if (
      card === TRANSFORMER &&
      positiveKeyCards(threat).includes(TRANSFORMER) &&
      ownWin >= 0.55
    ) {
      value += 4;
    }
  } else if (read.intent === 'shed-negative') {
    // 负分张：对手更可能赢墩时主动脱手，自己赢墩时不要接。
    if (cardIsNegative) {
      if (oppWin >= 0.5) value += 3 + Math.min(10, Math.abs(cardPoints) * 0.06);
      if (candidateWins && trickPoints < 0) {
        value -= 5 + Math.min(10, Math.abs(cardPoints) * 0.06);
      }
      if (partnerWinning) value -= 6;
    }
    if (card === PIG) {
      if (oppWin >= 0.5) value += 4;
      if (partnerWinning) value -= 8;
    }

    // 花色推断：对手已经大概率缺这门时，领负分张无法把牌送出去，
    // 反而可能自己收下；这类“看似安全”的领出要降权。
    if (leading && cardIsNegative) {
      const oppVoid = opponentVoidProbability(
        read.suitShape,
        obs,
        knowledge,
        getSuit(card),
      );
      if (oppVoid >= 0.5) value -= 6 * oppVoid;
    }
  } else if (read.intent === 'break-opponent') {
    const breakFactor = breakAllRedValueFactor(obs, knowledge, threat);
    const target = endgameBreakTarget(obs, threat);
    const trickHasHeart =
      getSuit(card) === 2 ||
      obs.currentTrick.plays.some((play) => getSuit(play.card) === 2);

    // 破敌全红/满贯时，吃下含红桃的墩是“值得的牺牲”，即使这张牌本身是负分。
    if (trickHasHeart && candidateWins) {
      value +=
        (6 + Math.min(10, Math.abs(cardPoints) * 0.1)) * breakFactor;
    }
    if (trickHasHeart && target && pWin[target] >= 0.45) {
      value -= 8 * breakFactor;
    }
    if (cardIsNegative && candidateWins && breakFactor > 0.2) {
      value += 4 * breakFactor;
    }
  } else if (read.intent === 'protect-partner') {
    const partnerRisk = Math.max(
      threat.seat[obs.partner].pTransformerNegative,
      read.partner.transformerKnown && !read.partner.transformerPositive ? 1 : 0,
    );

    // 搭档拿变且正在收负分：自己用更大的牌接手，是在替搭档承担放大损失。
    if (partnerRisk > 0.35 && partnerLikelyWinning && trickPoints < 0) {
      if (candidateWins && selfWin > partnerWin + 0.05) {
        const multiplier = knowledge.litCards.includes(TRANSFORMER) ? 4 : 2;
        const saved = Math.abs(trickPoints) * (multiplier - 1) * partnerRisk;
        value += Math.min(24, saved * 0.15);
      } else if (cardIsNegative) {
        value -= 6;
      }
    }
    if (partnerLikelyWinning && cardIsNegative) value -= 5;

    // 猪仍在场且大概率在搭档手里时，不让搭档赢下含负分的墩。
    const pigLocation = locationOf(PIG);
    if (
      pigLocation?.topHolder === obs.partner &&
      pigLocation.topProbability >= 0.5 &&
      partnerLikelyWinning &&
      trickPoints < 0 &&
      candidateWins
    ) {
      value += 6 + 6 * pigLocation.topProbability;
    }
  } else if (read.intent === 'feed-partner') {
    const selfTarget = Math.max(
      threat.seat[obs.self].pGrandSlam,
      threat.seat[obs.self].pAllRed,
    );
    const partnerTarget = Math.max(
      threat.seat[obs.partner].pGrandSlam,
      threat.seat[obs.partner].pAllRed,
    );
    const targetIsPartner = partnerTarget >= selfTarget;
    const targetWin = targetIsPartner ? partnerWin : selfWin;
    const targetPressure = Math.max(selfTarget, partnerTarget);
    const feedingCard =
      getSuit(card) === 2 ||
      card === PIG ||
      card === SHEEP ||
      card === TRANSFORMER ||
      card === HEART_A;

    if (targetWin >= 0.5 && feedingCard) {
      value += 4 + 6 * targetPressure;
    }
    if (
      targetIsPartner &&
      selfWin > partnerWin + 0.1 &&
      (getSuit(card) === 2 || card === PIG)
    ) {
      value -= 5;
    }
  } else if (read.intent === 'exploit-opponent') {
    let target: Position | null = null;
    let risk = 0;
    for (const pos of ALL_POSITIONS) {
      if (isOwnTeam(pos, obs)) continue;
      const candidate = threat.seat[pos].pTransformerNegative;
      if (candidate > risk) {
        risk = candidate;
        target = pos;
      }
    }
    if (target && risk > 0.35 && cardIsNegative && pWin[target] >= 0.45) {
      value += 4 + 6 * risk;
    }
    if (opponentWinning && cardIsPositive) value -= 4;
  }

  return value;
}

/**
 * 羊的控牌顺序：自己持有羊、且羊尚未成为场上最大方块时，先用当前最大的方块
 * （通常是 ♦A）兑现一墩，减少外面仍在的方块张数（可能是 ♦K/♦Q，也可能被低牌垫过），
 * 降低之后领羊被 ♦K/♦Q 截获的概率。
 *
 * 这是公开的控牌顺序，不依赖任何暗号或隐藏信息；只在“自己持有羊且羊不是最大张”
 * 时生效，羊已经成为最大张后不再鼓励先兑现方块大牌。
 */
function sheepControlLeadValue(
  card: number,
  obs: PlayObservation,
  knowledge: PublicKnowledge,
): number {
  if (getSuit(card) !== 1) return 0;
  if (!knowledge.keyCards.sheep.remaining) return 0;
  // 只有当前仍是最大方块的牌才值得先兑现，避免用 ♦K/♦Q 去送。
  if (!isSuitMaster(card, knowledge)) return 0;

  const selfHoldsSheep = knowledge.ownHand.includes(SHEEP);
  const holder = knowledge.litBy[SHEEP] ?? knowledge.knownHolders.get(SHEEP) ?? null;
  const partnerLitSheep =
    !selfHoldsSheep && holder !== null && holder === obs.partner;

  if (selfHoldsSheep) {
    if (isSuitMaster(SHEEP, knowledge)) return 0;
    const bigger = knowledge.unseen.filter(
      (unseenCard) => getSuit(unseenCard) === 1 && getRank(unseenCard) > getRank(SHEEP),
    );
    if (bigger.length === 0) return 0;

    // 亮羊是 +200，清路更急；未亮羊也值得先兑现，但权重低一些。
    const lit = knowledge.litCards.includes(SHEEP);
    return (lit ? 26 : 14) + 6 * Math.min(2, bigger.length);
  }

  if (!partnerLitSheep) return 0;
  // 同伴亮羊且自己持 ♦A 一类绝对控制张：第二圈直接领最大方块，让同伴把明羊
  // 垫进本队赢墩。这里不依赖敌方这一轮出过什么方片，也不要求外面仍有比 ♦J
  // 更大的未见张——只要方块已经打过一圈、自己手里还有最高方块，就应该主动
  // 领出来收同伴的明羊，避免夜长梦多。
  const diamondRounds = completedSuitTricks(obs, 1);
  if (diamondRounds < 1) return 0;
  return 42;
}

/**
 * 本副首墩的拱猪试探。
 *
 * 规则文档 11.1：本副首墩且没有任何亮牌时，自己无猪、无猪圈
 * （没有 ♠A/♠K 控制；或只有一个控制张但黑桃 ≥4），可以领小黑桃拱猪，
 * 主动逼 ♠Q 现身，把黑桃压力交给对手。这里只给合法、非亮、非猪的低黑桃
 * 加一点首墩溢价，不改变后续墩的常规评分。
 */
function openingSpadeProbeValue(
  card: number,
  knowledge: PublicKnowledge,
  threat: ThreatModel,
): number {
  if (knowledge.tricksPlayed !== 0) return 0;
  if (knowledge.currentTrick.plays.length !== 0) return 0;
  if (knowledge.litCards.length > 0) return 0;
  if (getSuit(card) !== 3 || card === PIG) return 0;
  if (knowledge.ownHand.includes(PIG)) return 0;
  // 不把 ♠A/♠K 当试探张领出；黑桃控制张留作跑猪圈。
  if (getRank(card) >= 11) return 0;
  if (
    hasMode(threat, 'danger-zone') ||
    hasMode(threat, 'break-opp-slam') ||
    hasMode(threat, 'break-opp-allred')
  ) {
    return 0;
  }

  const spades = knowledge.ownHand.filter((held) => getSuit(held) === 3);
  const topSpades = spades.filter((held) => getRank(held) >= 11).length;
  // 无猪圈，或只有一个猪圈但黑桃有足够长度，才适合主动拱猪。
  if (topSpades >= 2) return 0;
  if (topSpades === 1 && spades.length < 4) return 0;

  // 拱猪试探越小的黑桃越好：既不容易赢墩，也能把更大的黑桃压力留给对手。
  return 8 + (10 - getRank(card)) * 0.6;
}

/** 常规局面：本队既不冲全红，也不冲满贯。 */
function isOrdinaryTargetMode(threat: ThreatModel): boolean {
  return (
    !hasMode(threat, 'own-slam') &&
    !hasMode(threat, 'partner-slam') &&
    !hasMode(threat, 'own-allred') &&
    !hasMode(threat, 'partner-allred')
  );
}

/**
 * 常规领出的中间张偏好。
 *
 * 不想收全红/满贯时，最大牌要留作控制（得羊、破全红、破满贯、抢关键墩），
 * 最小牌要留作安全跟牌/垫牌；因此普通花色领出优先中间张（5~10），
 * 而不是机械地出最小牌或最大牌。
 */
function ordinaryMiddleLeadValue(card: number, threat: ThreatModel): number {
  if (!isOrdinaryTargetMode(threat)) return 0;
  if (isScoringCard(card)) return 0;
  const rank = getRank(card);
  if (rank >= 11) return 0; // K/A 留作控制张
  if (rank >= 9) return 1.2; // J/Q 也偏大，少主动送
  if (rank <= 1) return 1.2; // 2/3 留作安全张
  // 5~10（rank 3~8）：中间高、两头低，峰值在 7。
  return Math.max(2.2, 4.0 - Math.abs(rank - 5) * 0.6);
}

/**
 * 跟红桃时的“中间张优先”。
 *
 * 手持 ♥QJ106 这类“大牌 + 中间张 + 小牌”的结构时，第一轮跟红桃若直接把
 * ♥6 打掉，手里只剩 QJ10；下一轮红桃被迫用 ♥10 跟牌，很容易赢墩并把猪/
 * 红桃收进来。先出中间张 ♥10，把 ♥6 留作后续的安全脱手张，才能保持“能赢
 * 也能放”的选择权。
 *
 * 只在常规局面、跟红桃、同伴未赢墩、本墩没有其他计分牌时生效；大牌和小牌
 * 必须同时存在，且手里确实还有一张中间张可出，避免把“安全垫小牌”误伤。
 */
function heartMiddleFollowValue(
  card: number,
  obs: PlayObservation,
  knowledge: PublicKnowledge,
  threat: ThreatModel,
): number {
  if (!isOrdinaryTargetMode(threat)) return 0;
  if (getSuit(card) !== 2) return 0;
  if (card === HEART_A) return 0;
  if (obs.currentTrick.plays.length === 0) return 0;
  if (knowledge.currentLeadSuit !== 2) return 0;
  if (knowledge.currentWinner === obs.partner) return 0;
  if (
    obs.currentTrick.plays.some(
      (item) => getSuit(item.card) !== 2 && isScoringCard(item.card),
    )
  ) {
    return 0;
  }
  if (knowledge.tricksRemaining <= 0) return 0;

  const ownHearts = knowledge.ownHand
    .filter((item) => getSuit(item) === 2)
    .sort((a, b) => getRank(a) - getRank(b));
  if (ownHearts.length < 3) return 0;

  const lowest = ownHearts[0];
  const highest = ownHearts[ownHearts.length - 1];
  // 必须同时有大牌和小牌；且最低张确实是“小牌”，才值得留作安全张。
  if (getRank(highest) < 9) return 0;
  if (getRank(lowest) > 5) return 0;
  const hasMiddle = ownHearts.some(
    (item) => item !== lowest && getRank(item) > getRank(lowest) && getRank(item) <= 8,
  );
  if (!hasMiddle) return 0;

  const rank = getRank(card);
  if (card === lowest) return -4;
  if (rank > getRank(lowest) && rank <= 8) return 3;
  return 0;
}

/**
 * 常规跟牌的“中间张优先”。
 *
 * 手里同时有控制张（K/A）、中间张和小 2 时，跟同花色不要先打 2：
 * 2 既是后续的安全脱手张，又是“这门只剩最后一张”的公开信号。先跟 8/7
 * 一类中间张，既保留两头，也不会让同伴/对手误读成缺门。
 *
 * 只处理非红桃花色：红桃已有 `heartMiddleFollowValue()` 的专门结构规则。
 * 只在常规局面、跟同花色、手牌至少 3 张、且确实同时存在控制张/中间张/2 时生效。
 */
export function ordinaryMiddleFollowValue(
  card: number,
  obs: PlayObservation,
  knowledge: PublicKnowledge,
  threat: ThreatModel,
): number {
  if (!isOrdinaryTargetMode(threat)) return 0;
  if (hasMode(threat, 'break-opp-allred') || hasMode(threat, 'break-opp-slam')) {
    return 0;
  }
  if (obs.currentTrick.plays.length === 0) return 0;
  const leadSuit = knowledge.currentLeadSuit;
  if (leadSuit === null || leadSuit === 2) return 0;
  if (getSuit(card) !== leadSuit) return 0;
  if (
    isScoringCard(card) ||
    obs.currentTrick.plays.some((item) => isScoringCard(item.card))
  ) {
    return 0;
  }
  // 搭档持变压器且很可能持猪时，黑桃跟牌按“接猪保护张”规则先出小黑桃，
  // 不套用中间张偏好，避免和 r11 的保护逻辑打架。
  if (leadSuit === 3 && partnerPigCoverRisk(obs, knowledge, threat) >= 0.3) {
    return 0;
  }

  const ownSuit = knowledge.ownHand
    .filter((held) => getSuit(held) === leadSuit)
    .sort((a, b) => getRank(a) - getRank(b));
  if (ownSuit.length < 3) return 0;

  const lowest = ownSuit[0];
  const highest = ownSuit[ownSuit.length - 1];
  // 需要一张真正的控制张（K/A）和一张 2 作为安全张，才值得谈“保留两头”。
  if (getRank(highest) < 11) return 0;
  if (getRank(lowest) > 0) return 0;
  const hasMiddle = ownSuit.some(
    (held) =>
      held !== lowest && getRank(held) >= 2 && getRank(held) <= 8,
  );
  if (!hasMiddle) return 0;

  if (card === lowest) return -4;
  const rank = getRank(card);
  if (rank >= 2 && rank <= 8) return 3;
  return 0;
}

/**
 * 敌方亮猪时，领出优先跑猪圈（♠K/♠A）。
 *
 * 先用猪圈剥掉亮猪者手里的安全黑桃，之后才更容易用小黑桃逼其自收窝猪。
 * 只在常规局面、亮猪者是对手时加溢价。
 *
 * 不能再用“己方收猪概率必须低于对手”作为门槛：持 ♠K/♠A 本身就会抬高
 * `pPig`（大黑桃容易在后续黑桃墩里被动收猪），而这恰恰是应该先把猪圈
 * 跑掉的理由。跑猪圈不是“主动把猪往自己这边送”，而是趁当前墩还没有猪时
 * 先卸掉会把自己和猪绑定的控制张。
 */
function litPigPenLeadValue(
  card: number,
  obs: PlayObservation,
  knowledge: PublicKnowledge,
  threat: ThreatModel,
): number {
  if (collectingPigForSlam(threat)) return 0;
  if (!knowledge.litCards.includes(PIG)) return 0;
  if (!knowledge.keyCards.pig.remaining) return 0;
  const litBy = knowledge.litBy[PIG];
  if (!litBy || isOwnTeam(litBy, obs)) return 0;
  if (getSuit(card) !== 3 || card === PIG) return 0;
  if (getRank(card) < 11) return 0; // 只认 ♠K/♠A 两张猪圈
  return 12;
}

/** 自己或搭档正在收猪冲满贯：此时应保留 ♠K/♠A，而不是跑掉猪圈。 */
function collectingPigForSlam(threat: ThreatModel): boolean {
  return hasMode(threat, 'own-slam') || hasMode(threat, 'partner-slam');
}

/**
 * 敌方亮猪时，跟牌也要主动“跑猪圈”。
 *
 * 规则：敌方亮猪、自己并不打算收猪冲满贯，且黑桃不长时，第一轮黑桃就应该
 * 把 ♠K/♠A 打掉，趁猪还没出现先卸掉会把自己和猪绑定的控制张。
 * 这与是否盖过搭档的赢墩无关：哪怕搭档当前赢着，自己留着 ♠K/♠A 也只是把
 * 收猪风险推迟到下一轮。
 *
 * 黑桃 ≤3 张时坚决跑；4 张时给较小溢价，让位给控局判断；5 张以上保留
 * ♠K/♠A 作为控局张，先把小黑桃打光，再决定是否收猪/破满贯。
 */
function litPigPenFollowValue(
  card: number,
  obs: PlayObservation,
  knowledge: PublicKnowledge,
  threat: ThreatModel,
): number {
  if (!knowledge.litCards.includes(PIG)) return 0;
  if (!knowledge.keyCards.pig.remaining) return 0;
  const litBy = knowledge.litBy[PIG];
  if (!litBy || isOwnTeam(litBy, obs)) return 0;
  if (knowledge.currentTrick.leadSuit !== 3) return 0;
  // 只在第一轮黑桃跑猪圈；后续轮次再跑，猪可能已经落到自己手里。
  if (completedSuitTricks(obs, 3) > 0) return 0;
  if (getSuit(card) !== 3 || card === PIG || getRank(card) < 11) return 0;
  if (knowledge.currentTrick.plays.some((play) => play.card === PIG)) return 0;
  // 猪在自己手里时，“跑猪圈”没有意义，应该想办法把猪送出去。
  if (knowledge.ownHand.includes(PIG)) return 0;
  if (collectingPigForSlam(threat)) return 0;
  const spades = knowledge.ownHand.filter((held) => getSuit(held) === 3);
  if (spades.length <= 3) return 28;
  if (spades.length === 4) return 22;
  return 0;
}

/**
 * 亮变时，领出优先大于 ♣10 的梅花（♣J/Q/K/A）。
 *
 * 用更高的梅花把亮变从持牌人手里逼出来并收下；同伴亮的变压器不抢。
 * 自己小计明显为负、收变会被 ×4 放大时，不额外鼓励，交给威胁层判断。
 */
function litTransformerHighClubLeadValue(
  card: number,
  obs: PlayObservation,
  knowledge: PublicKnowledge,
  threat: ThreatModel,
): number {
  if (!isOrdinaryTargetMode(threat)) return 0;
  if (!knowledge.litCards.includes(TRANSFORMER)) return 0;
  if (!knowledge.keyCards.transformer.remaining) return 0;
  const litBy = knowledge.litBy[TRANSFORMER];
  if (litBy && isOwnTeam(litBy, obs) && litBy !== obs.self) return 0;
  if (getSuit(card) !== 0) return 0;
  if (getRank(card) <= getRank(TRANSFORMER)) return 0;
  const selfNegative =
    knowledge.smallScores[obs.team] < 0 &&
    threat.seat[obs.self].pTransformerNegative >= 0.5;
  if (selfNegative) return 0;
  return 9;
}

/** 在“该家确定收下变压器”的条件下，变压器为负向放大的可能性。 */
function transformerDifficulty(threat: ThreatModel, pos: Position): number {
  const seat = threat.seat[pos];
  return transformerNegativeLikelihood(
    seat.subtotalEstimate,
    seat.confirmed.transformer,
    seat.pAllRed,
  );
}

/**
 * 第一次领出 ♣A/♣K：公开表示“自己没有困难，可以接变压器”。
 *
 * 同伴若持 ♣10 且小计更差，可以放心把变压器交过来。自己有困难时不发这个
 * 信号，反而要避免误导同伴把变压器塞给自己。
 */
function clubControlSignalLeadValue(
  card: number,
  obs: PlayObservation,
  knowledge: PublicKnowledge,
  threat: ThreatModel,
): number {
  if (!isFirstSuitLeadOpportunity(obs, 0)) return 0;
  if (getSuit(card) !== 0) return 0;
  const rank = getRank(card);
  if (rank < 10 || rank > 12) return 0;
  if (!knowledge.keyCards.transformer.remaining) return 0;
  if (knowledge.ownHand.includes(TRANSFORMER)) return 0;
  // 亮变已有明确归属，按亮变规则处理，避免把“逼变/保护同伴亮变”混进本信号。
  if (knowledge.litCards.includes(TRANSFORMER)) return 0;

  const selfDifficulty = transformerDifficulty(threat, obs.self);
  const partnerDifficulty = transformerDifficulty(threat, obs.partner);
  const partnerTransformer = threat.seat[obs.partner].pTransformer;
  const need = partnerTransformer * partnerDifficulty;

  if (selfDifficulty >= 0.55) {
    // 自己有困难却领 ♣A/♣K，会误导同伴把变压器交过来。
    return -14 * need;
  }
  if (need < 0.08) return 0;
  // 搭档越困难，♣A/♣K 的公开“可接变”信号越有价值；权重需明显高于
  // 普通首引结构分，否则会被搭档收负分带来的保守倾向抵消。
  return 4 + 30 * need;
}

/**
 * 第一次领出 ♣10：公开表示“希望同伴接走变压器”。
 *
 * 只有自己收变更差、同伴更可能接得住时才值得发这个信号；自己小计为正时
 * 领 ♣10 等于把正向放大器送出去，继续保留原有惩罚。
 */
function transformerGiveawayLeadValue(
  card: number,
  obs: PlayObservation,
  knowledge: PublicKnowledge,
  threat: ThreatModel,
  pWin: Record<Position, number>,
  signals: TeamSignalRead,
): number {
  if (card !== TRANSFORMER) return 0;
  if (!knowledge.keyCards.transformer.remaining) return 0;
  if (!isFirstSuitLeadOpportunity(obs, 0)) return 0;

  const selfDifficulty = transformerDifficulty(threat, obs.self);
  if (selfDifficulty < 0.45) return -10;

  const partnerDifficulty = transformerDifficulty(threat, obs.partner);
  const need = clamp(selfDifficulty - partnerDifficulty, 0, 1);
  // 同伴已经用 ♣A/♣K 表示可以接变时，即使概率模型低估其赢墩能力，也提高可信度；
  // 没有明确信号时只按一半的赢墩概率折算，避免“盲目把变压器甩给同伴”。
  const partnerTakeChance = Math.max(
    pWin[obs.partner] * 0.5,
    signals.partnerClubControlSignal ? 0.8 : 0,
  );
  if (partnerTakeChance < 0.35) return 0;
  return (16 + 34 * need) * partnerTakeChance;
}

/**
 * 同伴第一次领出 ♣A/♣K，自己持 ♣10 且收变更困难时，跟 ♣10 把变压器交给同伴。
 */
function partnerClubControlFollowValue(
  card: number,
  obs: PlayObservation,
  knowledge: PublicKnowledge,
  threat: ThreatModel,
  pWin: Record<Position, number>,
  signals: TeamSignalRead,
): number {
  if (!signals.partnerClubControlSignal) return 0;
  if (card !== TRANSFORMER) return 0;
  if (!knowledge.keyCards.transformer.remaining) return 0;
  const lead = obs.currentTrick.plays[0];
  if (!lead || lead.position !== obs.partner || getSuit(lead.card) !== 0) return 0;
  const leadRank = getRank(lead.card);
  if (leadRank < 10 || leadRank > 12) return 0;

  const selfDifficulty = transformerDifficulty(threat, obs.self);
  const partnerDifficulty = transformerDifficulty(threat, obs.partner);
  if (selfDifficulty <= partnerDifficulty) return 0;
  const relief = clamp(selfDifficulty - partnerDifficulty, 0, 1);
  return (14 + 28 * relief) * Math.max(0.5, pWin[obs.partner]);
}

/**
 * 同伴第一次领出 ♣10，表示希望自己接走变压器。
 *
 * 自己小计更好时，用更大的梅花接过来；自己更困难时不强行接。若手里有更大
 * 梅花却出小牌，会把变压器继续留在同伴那里，按同伴的困难程度扣分。
 */
function partnerTransformerGiveawayFollowValue(
  card: number,
  obs: PlayObservation,
  knowledge: PublicKnowledge,
  threat: ThreatModel,
  pWin: Record<Position, number>,
  signals: TeamSignalRead,
): number {
  if (!signals.partnerTransformerGiveawaySignal) return 0;
  if (!knowledge.keyCards.transformer.remaining) return 0;
  const lead = obs.currentTrick.plays[0];
  if (!lead || lead.position !== obs.partner || lead.card !== TRANSFORMER) return 0;
  if (getSuit(card) !== 0) return 0;

  const selfDifficulty = transformerDifficulty(threat, obs.self);
  const partnerDifficulty = transformerDifficulty(threat, obs.partner);
  if (getRank(card) <= getRank(TRANSFORMER)) {
    return -12 * partnerDifficulty;
  }
  if (selfDifficulty >= partnerDifficulty) {
    return -8 * clamp(selfDifficulty - partnerDifficulty, 0, 1);
  }
  const relief = clamp(partnerDifficulty - selfDifficulty, 0, 1);
  return (10 + 30 * relief) * Math.max(0.5, pWin[obs.self]);
}

/**
 * 亮羊未落地时，方片大牌（♦A/K/Q）的控制价值。
 *
 * - 敌方亮羊：这张大牌是“看住”羊的 stopper。早早打掉它，敌方 ♦J 就会
 *   变成场上最大方块，之后可以安全收走 +200；因此在羊没有进入当前墩时，
 *   不应把这张控制张浪费在普通墩上。
 * - 同伴亮羊：这张大牌是之后领方块、帮同伴落羊的控制张。跟牌时如果本墩
 *   没有羊，先垫小方块，保留大牌；但如果同伴的羊已经在当前墩且被敌方压住，
 *   用大牌救下这墩是合理的，不扣分。
 *
 * 只在羊仍未落地、候选牌是当前最大方片、且牌力高于 ♦J 时生效。普通墩里
 * 如果本墩分值很高，允许用控制张兑现，因此按 `trickPoints` 递减惩罚。
 */
function litSheepDiamondRetentionValue(
  card: number,
  obs: PlayObservation,
  knowledge: PublicKnowledge,
  trickPoints: number,
): number {
  if (!knowledge.litCards.includes(SHEEP)) return 0;
  if (!knowledge.keyCards.sheep.remaining) return 0;
  if (getSuit(card) !== 1) return 0;
  if (getRank(card) <= getRank(SHEEP)) return 0;
  if (!isSuitMaster(card, knowledge)) return 0;

  const holder = knowledge.litBy[SHEEP] ?? knowledge.knownHolders.get(SHEEP) ?? null;
  if (!holder) return 0;
  const holderIsPartner = isOwnTeam(holder, obs);
  const sheepInTrick = obs.currentTrick.plays.some((item) => item.card === SHEEP);
  const selfLeading = obs.currentTrick.plays.length === 0;

  // 羊已经在当前墩里：是否压过/救下由本墩的即时收益和威胁层决定，
  // 这里不再额外扣控制张，避免挡住“敌方赢羊时用 ♦A 压住”的正确选择。
  if (sheepInTrick) return 0;

  // 羊还没进当前墩。同伴亮羊时，第二圈领 ♦A 给羊清路是合理的；但第一圈
  // 提前打掉 ♦A，会让第二圈同伴领羊时无人压住对手的 ♦K/♦Q。跟牌/垫牌时
  // 同样先保留控制张。敌方亮羊时，领出或跟牌都不应过早交掉 stopper。
  if (selfLeading && holderIsPartner && completedSuitTricks(obs, 1) >= 1) return 0;
  const pointRelief = clamp(Math.max(0, trickPoints) / 100, 0, 1) * 0.5;
  return -22 * (1 - pointRelief);
}

/**
 * 同伴的羊已经赢着，但下家（变压器持有者）仍可能用更大的方块抢走时，
 * 用自己最大的方块盖住。
 *
 * 用户规则：同伴出方块、自己手里有方块大牌时，要下大牌防止下家落羊。
 * 这不能被“别抢同伴的墩”这类配合惩罚挡住：如果下家拿着变压器，羊被
 * 抢走会被 ×2/×4，代价远大于把赢墩从同伴手里接过来。只奖励手里最大的
 * 方块，避免为了盖牌浪费多张控制张；当前墩已到最后一家时下家无法再出牌，
 * 不需要盖。
 */
function downstreamSheepCoverValue(
  card: number,
  obs: PlayObservation,
  knowledge: PublicKnowledge,
  threat: ThreatModel,
): number {
  if (getSuit(card) !== 1) return 0;
  if (obs.currentTrick.plays.length === 0 || obs.currentTrick.plays.length >= 3) return 0;
  if (knowledge.currentLeadSuit !== 1) return 0;
  if (!obs.currentTrick.plays.some((play) => play.card === SHEEP)) return 0;
  if (knowledge.currentWinner !== obs.partner) return 0;
  if (knowledge.currentBestCard === null) return 0;
  if (getRank(card) <= getRank(knowledge.currentBestCard)) return 0;

  const next = nextPosition(obs.self);
  if (isOwnTeam(next, obs)) return 0;
  const risk = threat.seat[next].confirmed.transformer
    ? 1
    : clamp(threat.seat[next].pTransformer, 0, 1);
  if (risk < 0.3) return 0;

  const ownDiamonds = knowledge.ownHand.filter((held) => getSuit(held) === 1);
  if (ownDiamonds.length === 0) return 0;
  const maxRank = Math.max(...ownDiamonds.map((held) => getRank(held)));
  if (getRank(card) !== maxRank) return 0;

  // 足以覆盖 `partnerCoordination` 里“抢同伴墩”的 -12，并留下明确的正收益。
  return 18 + 12 * risk;
}

/**
 * 同伴领方块、自己第三家、下家最后一手可能落羊时的“先看住”。
 *
 * 用户规则：只要没有证据表明羊不在下家，尤其是下家已经收了变压器，
 * 同伴出方块时自己必须用能压住 ♦Q 的方块把下家挡在外面；不能为了
 * “保留 ♦A 控制张”或“不抢同伴的墩”而放小牌。下家最后一手若用羊
 * 赢墩，变压器会把 +100/+200 放大，代价远高于提前交掉一张控制张。
 *
 * 只奖励“刚好够用”的最小方块（> ♦Q 且 > 当前最大牌），保留更大的
 * 控制张；下家已硬缺方块时羊不可能赢墩，不奖励。
 */
function downstreamSheepPreCoverValue(
  card: number,
  obs: PlayObservation,
  knowledge: PublicKnowledge,
  threat: ThreatModel,
): number {
  // 自己必须是第三家，下家才是本墩最后一手。
  if (obs.currentTrick.plays.length !== 2) return 0;
  if (knowledge.currentLeadSuit !== 1) return 0;
  if (obs.currentTrick.plays[0].position !== obs.partner) return 0;
  if (getSuit(card) !== 1) return 0;
  if (!knowledge.keyCards.sheep.remaining) return 0;

  const next = nextPosition(obs.self);
  if (isOwnTeam(next, obs)) return 0;
  if (knowledge.handSizes[next] <= 0) return 0;
  if (knowledge.voids[next][1]) return 0;

  const holder =
    knowledge.litBy[SHEEP] ??
    knowledge.knownHolders.get(SHEEP) ??
    knowledge.keyCards.sheep.knownHolder ??
    null;
  // 已确认羊在别家，不需要防下家。
  if (holder !== null && holder !== next) return 0;

  if (knowledge.currentBestCard === null) return 0;
  if (getRank(knowledge.currentBestCard) >= getRank(SHEEP)) return 0;
  if (getRank(card) <= getRank(SHEEP)) return 0;
  if (getRank(card) <= getRank(knowledge.currentBestCard)) return 0;

  // 只奖励最小够用的方块，避免手里有 ♦A/K 时把 ♦A 也一起推出去。
  const sufficient = knowledge.ownHand
    .filter(
      (held) =>
        getSuit(held) === 1 &&
        getRank(held) > getRank(SHEEP) &&
        getRank(held) > getRank(knowledge.currentBestCard!),
    )
    .sort((a, b) => getRank(a) - getRank(b));
  if (sufficient.length === 0 || card !== sufficient[0]) return 0;

  const transformerRisk = threat.seat[next].confirmed.transformer
    ? 1
    : clamp(threat.seat[next].pTransformer, 0, 1);
  const sheepRisk = holder === next ? 1 : clamp(threat.seat[next].pSheep, 0, 1);
  // 没有证据时也按“下家可能持羊”处理；下家有变压器时权重更高。
  const risk = Math.max(sheepRisk, holder === next ? 1 : transformerRisk * 0.8);

  // 足以覆盖保留控制张的 -22 与“抢同伴墩”的 -12，并留下明确正收益。
  return 12 + 20 * risk;
}

/**
 * 搭档可能持猪且持变压器时，自己 ♠K/♠A 作为“接猪保护张”的风险权重。
 *
 * 猪在搭档手里时，若搭档同时有变压器，猪的负分会被 ×2/×4。自己保留
 * ♠K/♠A，才能在黑桃墩里用更大的牌把搭档的 ♠Q 接过来，把放大损失转给
 * 没有变压器的自己。这里用“搭档持有猪的概率 × 条件化变压器负向概率”，
 * 而不是只看当前小计，避免搭档小计暂时为正时低估风险。
 */
function partnerPigCoverRisk(
  obs: PlayObservation,
  knowledge: PublicKnowledge,
  threat: ThreatModel,
): number {
  if (!threat.remaining.pigRemaining) return 0;
  if (knowledge.currentTrick.plays.some((play) => play.card === PIG)) return 0;
  const holderProb =
    knowledge.knownHolders.get(PIG) === obs.partner
      ? 1
      : estimateHolderProbabilities(PIG, knowledge)[obs.partner];
  if (holderProb < 0.3) return 0;
  const partnerTransformer = threat.seat[obs.partner].confirmed.transformer
    ? 1
    : threat.seat[obs.partner].pTransformer;
  if (partnerTransformer < 0.5) return 0;
  const negativeRisk = conditionalTransformerNegative(
    obs.partner,
    PIG,
    knowledge,
    threat.seat,
  );
  return clamp(holderProb * negativeRisk, 0, 1);
}

/** 自己手里能压住 ♠Q 的黑桃控制张（♠K/♠A）。 */
function pigCoverCards(knowledge: PublicKnowledge): number[] {
  return knowledge.ownHand.filter(
    (held) => getSuit(held) === 3 && getRank(held) >= 11,
  );
}

/**
 * 搭档可能持猪且持变压器时，不要在别的花色上把 ♠K/♠A 垫掉。
 *
 * 垫掉最后一张接猪张后，对手再拱黑桃时，搭档的 ♠Q 就无人能接，只能
 * 留在变压器持有者手里被 ×2/×4 放大。只有猪已经在本墩里时才允许正常
 * 使用控制张（那是“接猪”而不是“弃保护”）；猪还没出现时，跟黑桃也应
 * 先垫小牌，把 ♠K/♠A 留到搭档被迫出猪的那一墩。
 */
function partnerPigCoverRetentionValue(
  card: number,
  obs: PlayObservation,
  knowledge: PublicKnowledge,
  threat: ThreatModel,
): number {
  if (getSuit(card) !== 3 || getRank(card) < 11) return 0;
  if (obs.currentTrick.plays.length === 0) return 0;
  if (knowledge.currentTrick.plays.some((play) => play.card === PIG)) return 0;
  const risk = partnerPigCoverRisk(obs, knowledge, threat);
  if (risk < 0.3) return 0;
  const covers = pigCoverCards(knowledge);
  // 有两张以上控制张时，垫掉一张仍能接猪，损失小得多。
  const lastCoverFactor = covers.length <= 1 ? 1 : 0.3;
  return -26 * risk * lastCoverFactor;
}

/**
 * 搭档可能持猪且持变压器时，主动领 ♠K/♠A 给搭档制造“把猪垫进来”的机会。
 * 领出控制张不是弃保护，而是把猪从会被放大的搭档手里转到自己手里。
 */
function partnerPigCoverLeadValue(
  card: number,
  obs: PlayObservation,
  knowledge: PublicKnowledge,
  threat: ThreatModel,
): number {
  if (getSuit(card) !== 3 || getRank(card) < 11) return 0;
  if (obs.currentTrick.plays.length !== 0) return 0;
  const risk = partnerPigCoverRisk(obs, knowledge, threat);
  if (risk < 0.3) return 0;
  const selfTransformer = threat.seat[obs.self].confirmed.transformer
    ? 1
    : threat.seat[obs.self].pTransformer;
  const relief = clamp(1 - selfTransformer, 0, 1);
  return (10 + 18 * risk) * relief;
}

/**
 * 同伴亮羊时，第一次方块领出的公开信号。
 *
 * 约定：第一次领出非 A 方块表示“我仍持 ♦A，可以帮你压住羊”。这个信号
 * 只有在确实持 ♦A 时才成立；如果自己不持 ♦A 却领方块，同伴会误以为羊
 * 已被看住而提前落羊，反而把 +100/+200 送给对手。
 *
 * - 自己持 ♦A：第一圈领小/中方块保留 ♦A，给正向信号价值；
 * - 自己不持 ♦A：第一圈领方块属于假信号，给明显惩罚；
 * - 只在该玩家第一次领出方块、且同伴亮羊尚未落地时生效。
 */
function partnerLitSheepDiamondSignalLeadValue(
  card: number,
  obs: PlayObservation,
  knowledge: PublicKnowledge,
): number {
  if (getSuit(card) !== 1) return 0;
  if (obs.litBy[SHEEP] !== obs.partner) return 0;
  if (!knowledge.keyCards.sheep.remaining) return 0;
  if (!isFirstSuitLeadOpportunity(obs, 1)) return 0;
  if (obs.currentTrick.plays.some((item) => item.card === SHEEP)) return 0;

  const hasDiamondAce = knowledge.ownHand.some(
    (held) => getSuit(held) === 1 && getRank(held) === 12,
  );
  if (hasDiamondAce) {
    // 第一圈不领 ♦A；领小方块才是“我仍有 ♦A”的可信信号。
    return getRank(card) === 12 ? 0 : 20;
  }
  return -20;
}

/**
 * 需要卖牌时的短套领出。
 *
 * 手持 ♥A/猪/羊/变压器等需要卖出的牌时，第一次领出（或第一次上手）优先出
 * 1~2 张的旁门短套，制造缺门并把出牌权交给同伴，之后同伴才能用小牌帮自己
 * 把难卖的牌垫出去。排除“要卖的那门花色”本身，避免直接把目标牌暴露在领出上。
 */
function sellingShortSuitLeadValue(
  card: number,
  obs: PlayObservation,
  knowledge: PublicKnowledge,
  threat: ThreatModel,
): number {
  if (!isFirstLeadOpportunity(obs)) return 0;
  if (isScoringCard(card)) return 0;
  if (hasMode(threat, 'break-opp-allred') || hasMode(threat, 'break-opp-slam')) return 0;

  const sellSuits = new Set<SuitIndex>();
  if (knowledge.ownHand.includes(HEART_A)) sellSuits.add(2);
  if (knowledge.ownHand.includes(PIG)) sellSuits.add(3);
  if (knowledge.ownHand.includes(SHEEP)) sellSuits.add(1);
  if (knowledge.ownHand.includes(TRANSFORMER)) sellSuits.add(0);
  if (sellSuits.size === 0) return 0;

  const suit = getSuit(card);
  if (sellSuits.has(suit)) return 0;
  const length = knowledge.ownHand.filter((held) => getSuit(held) === suit).length;
  if (knowledge.ownHand.includes(PIG) && suit === 2 && length <= 2) {
    return 14;
  }
  if (length > 2) return 0;
  return length === 1 ? 8 : 6;
}

/**
 * 第一次领出时的长套/短套选择。
 *
 * 有上手牌（A/K 一类控制张）时，优先出长套中间张，保留两头；
 * 没有上手牌时，优先出短套，争取尽早垫给同伴或制造缺门。
 */
function leadShapeValue(
  card: number,
  obs: PlayObservation,
  knowledge: PublicKnowledge,
  threat: ThreatModel,
): number {
  if (!isFirstLeadOpportunity(obs)) return 0;
  if (!isOrdinaryTargetMode(threat)) return 0;

  const suit = getSuit(card);
  const length = knowledge.ownHand.filter((held) => getSuit(held) === suit).length;
  const rank = getRank(card);
  const hasEntry = knowledge.ownHand.some((held) => getRank(held) >= 11);
  if (hasEntry && length >= 4 && rank >= 4 && rank <= 8) return 2;
  if (!hasEntry && length <= 2) return 2;
  return 0;
}

/**
 * 连张荣誉牌的领出次序。
 *
 * 持 ♦KQ 时先出 ♦K，等于告诉同伴“我可能还有 ♦Q”；先出 ♦Q 则是在否认自己
 * 持有 ♦K，同伴之后很容易把 ♦K 判给对手。♦QJ、♦J10 同理：先出连张中较大的
 * 一张，既保留“下面还有一张”的公开信息，也不会把较小的牌先送出去。
 *
 * 只处理 J 以上的连续连张；红桃另有 HAKQ/HAKJ 的专门次序，不在这里重复。
 * 同一花色里如果同时握有更高的相邻牌，跟在这张后面出就是错误次序。
 */
function consecutiveHonorLeadValue(
  card: number,
  obs: PlayObservation,
  knowledge: PublicKnowledge,
): number {
  if (obs.currentTrick.plays.length !== 0) return 0;
  const suit = getSuit(card);
  if (suit === 2) return 0;
  const rank = getRank(card);
  // 只覆盖 J/Q/K 这一档；A/K 的先后由 ♣A/♣K 交接信号单独处理，
  // 低牌连张由 P53 在特定局面单独处理。
  if (rank < 9 || rank > 11) return 0;

  const ranks = knowledge.ownHand
    .filter((held) => getSuit(held) === suit)
    .map(getRank);
  const hasHigherAdjacent = ranks.includes(rank + 1);
  const hasLowerAdjacent = ranks.includes(rank - 1);

  // 下面还有相邻大牌：这张是连张的顶端，先出它才能发出正确信号。
  if (!hasHigherAdjacent && hasLowerAdjacent) return 4;
  // Q/J 上面还有相邻大牌：先出这张等于否认上面那张，扣分并把次序让给更大的牌。
  // K 上面的 A 不在此列，避免和“先出 A 表示还有 K”的上手信号打架。
  if (hasHigherAdjacent && rank < 11) return -3;
  return 0;
}

/**
 * P53：不收满贯时，连续大牌优先从最大牌开始卸载。
 *
 * 持连续大牌却先出小牌会暴露控制结构，也容易把低牌留到明番或关键牌墩。
 * 已进入己方或搭档收满贯路线时不套用；明番被送给敌方的迫险情况也让位。
 */
function consecutiveTopLeadValue(
  card: number,
  obs: PlayObservation,
  knowledge: PublicKnowledge,
  threat: ThreatModel,
): number {
  if (obs.currentTrick.plays.length !== 0) return 0;
  if (hasMode(threat, 'own-slam') || hasMode(threat, 'partner-slam')) return 0;
  if (!knowledge.keyCards.transformer.remaining) return 0;
  if (!knowledge.litCards.includes(TRANSFORMER)) return 0;
  const litByTransformer = knowledge.litBy[TRANSFORMER];
  if (litByTransformer && teamOf(litByTransformer) === obs.opponentTeam) {
    // 敌方明番仍在场。
  } else {
    return 0;
  }

  const suit = getSuit(card);
  const ranks = knowledge.ownHand
    .filter((held) => getSuit(held) === suit)
    .map(getRank)
    .sort((a, b) => b - a);
  if (ranks.length < 2) return 0;

  let hasLowerSequence = false;
  for (let index = 0; index < ranks.length - 1; index++) {
    if (ranks[index] - ranks[index + 1] === 1) {
      hasLowerSequence = true;
      break;
    }
  }
  if (!hasLowerSequence) return 0;

  const rank = getRank(card);
  if (rank === ranks[0]) return 16;
  if (rank < ranks[0]) return -14;
  return 0;
}

/**
 * P54：持 SAxxx/SKxxx 时，除保护搭档、抓羊或四家确定接猪外，不主动下猪圈吃猪。
 */
function pigCircleProtectionLeadValue(
  card: number,
  obs: PlayObservation,
  knowledge: PublicKnowledge,
  threat: ThreatModel,
): number {
  if (obs.currentTrick.plays.length !== 0) return 0;
  if (getSuit(card) !== 3 || getRank(card) < 11 || card === PIG) return 0;
  if (!knowledge.keyCards.pig.remaining) return 0;
  if (obs.collected[obs.self].includes(PIG) || Object.values(obs.collected).some((cards) => cards.includes(PIG))) return 0;

  const spades = knowledge.ownHand.filter((held) => getSuit(held) === 3);
  if (spades.length < 4) return 0;

  const partnerNeed =
    partnerPigCoverRisk(obs, knowledge, threat) >= 0.3 ||
    threat.seat[obs.partner].pSheep >= 0.5 ||
    obs.litBy[SHEEP] === obs.partner;
  if (partnerNeed) return 10;
  if (hasMode(threat, 'own-slam') || hasMode(threat, 'partner-slam')) return 0;
  // 4 张黑桃仍可以先跑猪圈，只是不像 ≤3 张那样坚决；5 张以上才明确
  // 留 ♠K/♠A 控局，先把小黑桃打光。
  return spades.length === 4 ? -6 : -18;
}

/**
 * P55：落猪后敌方明羊仍在场，优先保留大牌、垫方片小牌。
 */
function postPigLitSheepDiamondValue(
  card: number,
  obs: PlayObservation,
  knowledge: PublicKnowledge,
): number {
  if (!knowledge.keyCards.sheep.remaining) return 0;
  if (knowledge.litBy[SHEEP] === undefined || knowledge.litBy[SHEEP] === obs.self) return 0;
  if (!Object.values(obs.collected).some((cards) => cards.includes(PIG))) return 0;
  if (isOwnTeam(knowledge.litBy[SHEEP], obs)) return 0;
  if (getSuit(card) !== 1) return 0;
  const rank = getRank(card);
  if (rank <= 3) return 18;
  if (rank >= 10) return -12;
  return 4;
}

/**
 * 首引/第一次上手领黑桃的信号。
 *
 * 约定：没有猪、也没有“短黑桃 + 猪圈”的结构时，第一次领出小黑桃，告诉同伴
 * 自己无猪、也不是带猪圈的短黑桃。持 ♠A/♠K 且黑桃 ≤3 张时不发这个信号，
 * 避免把“短猪圈”误报成“无猪”。
 *
 * 本副首墩且场上无亮牌时交给 `openingSpadeProbeValue`，避免重复加分。
 */
function spadeSignalLeadValue(
  card: number,
  obs: PlayObservation,
  knowledge: PublicKnowledge,
  threat: ThreatModel,
): number {
  if (!isFirstLeadOpportunity(obs)) return 0;
  if (getSuit(card) !== 3 || card === PIG) return 0;
  if (knowledge.ownHand.includes(PIG)) return 0;
  if (knowledge.tricksPlayed === 0 && knowledge.litCards.length === 0) return 0;
  if (
    hasMode(threat, 'danger-zone') ||
    hasMode(threat, 'break-opp-slam') ||
    hasMode(threat, 'break-opp-allred')
  ) {
    return 0;
  }

  const spades = knowledge.ownHand.filter((held) => getSuit(held) === 3);
  const hasPigPen = spades.some((held) => getRank(held) >= 11);
  if (hasPigPen && spades.length <= 3) return 0;

  // 敌方已经有明确缺门时，先按“缺门逼垫/送小红桃”的更高优先级处理，
  // 不为了发信号去领黑桃，避免把缺门对手的大红桃/猪垫进我方收牌区。
  const opponentHasVoid = ALL_POSITIONS.some(
    (pos) =>
      !isOwnTeam(pos, obs) &&
      knowledge.handSizes[pos] > 0 &&
      [0, 1, 2, 3].some((suit) => knowledge.voids[pos][suit as SuitIndex]),
  );
  if (opponentHasVoid) return 0;

  // 敌方亮变且自己有高梅花时，优先执行“高梅花逼变”，信号让位。
  if (
    knowledge.litCards.includes(TRANSFORMER) &&
    knowledge.ownHand.some(
      (held) => getSuit(held) === 0 && getRank(held) > getRank(TRANSFORMER),
    )
  ) {
    return 0;
  }

  return 8 + (10 - getRank(card)) * 0.4;
}

/**
 * 羊的归属未明确时，主动领方块会逼同伴交出一张方块大牌（♦A/K/Q）来看住羊。
 *
 * 用户规则：只要没有证据表明羊在哪一家，就不要轻易从手里领方块；低方块
 * 尤其如此，因为同伴必须用 ♦A/K/Q 压住下家可能的落羊。例外：
 * - 手里只剩方块可领；
 * - 当前主要矛盾已经是己方/同伴收全红；
 * - 手里有亮猪，正急着把猪卖出去。
 *
 * 只惩罚压不住 ♦Q 的方块；领 ♦A/K 本身已经是控制张，不会再逼同伴交大牌。
 */
function ambiguousSheepDiamondLeadPenalty(
  card: number,
  obs: PlayObservation,
  knowledge: PublicKnowledge,
  threat: ThreatModel,
): number {
  if (obs.currentTrick.plays.length !== 0) return 0;
  if (getSuit(card) !== 1) return 0;
  if (card === SHEEP) return 0;
  if (!knowledge.keyCards.sheep.remaining) return 0;

  const holder =
    knowledge.litBy[SHEEP] ??
    knowledge.knownHolders.get(SHEEP) ??
    knowledge.keyCards.sheep.knownHolder ??
    null;
  if (holder !== null) return 0;

  if (hasMode(threat, 'own-allred') || hasMode(threat, 'partner-allred')) return 0;
  if (knowledge.ownHand.includes(PIG) && knowledge.litCards.includes(PIG)) return 0;

  // 已经只剩方块可领时，惩罚对所有候选相同，没有实际意义。
  if (!knowledge.ownHand.some((held) => getSuit(held) !== 1)) return 0;

  // 只有自己压不住 ♦Q 的方块，才会逼同伴交 ♦A/K/Q。
  if (getRank(card) > getRank(SHEEP)) return 0;
  return -16;
}

/**
 * 同伴未亮羊时，持 ♦A + ♦K 且方块 ≥4 张，第一次领出 ♦A 表示还有 ♦K。
 * 这是公开的控牌信号，方便同伴判断方块是否安全。
 */
function diamondAceShowLeadValue(
  card: number,
  obs: PlayObservation,
  knowledge: PublicKnowledge,
  threat: ThreatModel,
): number {
  if (!isFirstLeadOpportunity(obs)) return 0;
  if (getSuit(card) !== 1 || getRank(card) !== 12) return 0;
  if (obs.litBy[SHEEP] === obs.partner) return 0;
  if (
    hasMode(threat, 'danger-zone') ||
    hasMode(threat, 'break-opp-slam') ||
    hasMode(threat, 'break-opp-allred')
  ) {
    return 0;
  }
  const diamonds = knowledge.ownHand.filter((held) => getSuit(held) === 1);
  if (diamonds.length < 4) return 0;
  if (!diamonds.some((held) => getRank(held) === 12)) return 0;
  if (!diamonds.some((held) => getRank(held) === 11)) return 0;
  // 比“无猪黑桃”信号略强：♦AKxx 是明确的控牌结构，先把信号发清楚，
  // 方便同伴判断方块是否安全。
  return 16;
}

/**
 * 亮羊 + 同伴方块信号的落羊配合。
 *
 * 自己亮羊后，同伴第一次领出小方块表示仍有 ♦A。按约定，自己应在第二轮方块
 * 主动领/跟 ♦J，让同伴用 ♦A 收下羊，确保 +200 落在本队。
 */
function sheepSignalPlayValue(
  card: number,
  obs: PlayObservation,
  knowledge: PublicKnowledge,
  signals: TeamSignalRead,
): number {
  if (card !== SHEEP) return 0;
  if (obs.litBy[SHEEP] !== obs.self) return 0;
  if (!signals.partnerLitSheepDiamondSignal) return 0;
  if (!knowledge.keyCards.sheep.remaining) return 0;
  if (completedSuitTricks(obs, 1) > 1) return 0;

  const leading = obs.currentTrick.plays.length === 0;
  // 同伴已公开表示仍有 ♦A，落羊不再是“把 +200 送给对手”，而是把羊安全交给
  // 同伴的 ♦A。这个收益足以覆盖“羊还不是场上最大张”的常规保留惩罚。
  if (leading) return 130;
  if (knowledge.currentLeadSuit !== 1) return 0;
  const partnerPlayedAce = obs.currentTrick.plays.some(
    (play) =>
      play.position === obs.partner &&
      getSuit(play.card) === 1 &&
      getRank(play.card) === 12,
  );
  return partnerPlayedAce || knowledge.currentWinner === obs.partner ? 130 : 0;
}

/**
 * HAKx / HKQx 的“先吃后不吃”。
 *
 * 手里同时有大红桃和真正的小红桃时，前几轮先把 A/K/Q 打出去，不能先出小牌；
 * 否则大牌留到最后容易被投入，反而被迫包揽红桃负分。HAKQ/HAKJ 的 4 张结构
 * 已由 `heartProbePlayValue` 处理，这里只补充 3 张及 HAKx/HKQx 的通用顺序。
 */
function heartTopDownValue(
  card: number,
  obs: PlayObservation,
  knowledge: PublicKnowledge,
  threat: ThreatModel,
): number {
  if (getSuit(card) !== 2) return 0;
  // 只处理“跟红桃”的顺序：别人领红桃时，HAKx/HKQx 先把大牌吃掉，
  // 避免先放小红桃后把 A/K/Q 留到最后被投入。自己主动领红桃不适用，
  // 否则等于主动把负分收进本队。
  if (obs.currentTrick.plays.length === 0) return 0;
  if (heartProbePlan(obs)) return 0;

  const hearts = obs.ownOriginalHand
    .filter((held) => getSuit(held) === 2)
    .sort((a, b) => getRank(a) - getRank(b));
  if (hearts.length < 3) return 0;
  const ranks = hearts.map((held) => getRank(held));
  const hasA = ranks.includes(12);
  const hasK = ranks.includes(11);
  const hasQ = ranks.includes(10);
  if (!((hasA && hasK) || (hasK && hasQ))) return 0;
  if (!ranks.some((rank) => rank <= 8)) return 0;

  const leading = obs.currentTrick.plays.length === 0;
  if (!leading && knowledge.currentLeadSuit !== 2) return 0;
  if (knowledge.currentWinner === obs.partner) return 0;
  if (
    obs.currentTrick.plays.some(
      (play) => getSuit(play.card) !== 2 && isScoringCard(play.card),
    )
  ) {
    return 0;
  }

  const bigCount = ranks.filter((rank) => rank >= 10).length;
  const heartRound = completedSuitTricks(obs, 2);
  if (heartRound >= bigCount) return 0;

  const rank = getRank(card);
  // 跟牌时“先吃”的收益必须足以覆盖本墩红桃负分的即时损失，
  // 否则模型会为了不吃这一墩而先把小红桃放掉，最后反而被 A/K/Q 拖住。
  if (rank >= 10) return 60;
  if (rank <= 8) return -60;
  return 0;
}

/**
 * 亮猪/亮♥A 且手持变压器时，优先领出“没有低张脱手张”的 3~4 张花色。
 *
 * 这类花色（例如 7/8/9/10 一类中高张）留在手里既不能安全垫掉，又容易在后期
 * 被投入；早点领出去，比最后被迫用变压器/猪收墩更安全。
 */
function noEscapeSuitLeadValue(
  card: number,
  obs: PlayObservation,
  knowledge: PublicKnowledge,
): number {
  if (obs.currentTrick.plays.length > 0) return 0;
  if (knowledge.tricksPlayed > 3) return 0;
  const litPigOrHA =
    knowledge.litCards.includes(PIG) || knowledge.litCards.includes(HEART_A);
  if (!litPigOrHA) return 0;
  if (!knowledge.ownHand.includes(TRANSFORMER)) return 0;
  if (isScoringCard(card)) return 0;

  const suit = getSuit(card);
  const cards = knowledge.ownHand.filter((held) => getSuit(held) === suit);
  if (cards.length < 3 || cards.length > 4) return 0;
  // 没有 2~5 的低张可安全脱手，整门都需要尽早领出。
  if (cards.some((held) => getRank(held) <= 3)) return 0;
  return 5;
}

function leadSafety(
  card: number,
  obs: PlayObservation,
  knowledge: PublicKnowledge,
  threat: ThreatModel,
  pWin: Record<Position, number>,
  signals: TeamSignalRead,
): number {
  let value = 0;
  const breakAllRedFactor = breakAllRedValueFactor(obs, knowledge, threat);
  const ownSlam = bestSlamTarget(
    ALL_POSITIONS.filter((pos) => isOwnTeam(pos, obs)),
    threat,
    0.2,
  );

  if (card === PIG) {
    value -= 70;
    if (ownSlam && !threat.seat[ownSlam].confirmed.pig) {
      value += 18 * threat.seat[ownSlam].pGrandSlam;
    }
  }
  if (card === TRANSFORMER) value -= 24;
  if (card === SHEEP) {
    // 羊是正分牌：自己领出时，本队赢墩只是把已有的正分落袋；真正的风险是
    // 场上仍有更大的方块（如 ♦Q/K/A）时被对手截走。未成为场上最大张前不主动领羊。
    // 但如果己方已经基本收不回羊，则允许在安全对手大概率赢墩时主动送出，
    // 避免之后被迫送给变压器持有者。
    if (!isSuitMaster(card, knowledge) && !ownTeamSheepLost(knowledge, threat)) {
      value -= effectiveCardPoints(SHEEP, knowledge) * 1.15;
    }
  }
  value += sheepControlLeadValue(card, obs, knowledge);
  value += ambiguousSheepDiamondLeadPenalty(card, obs, knowledge, threat);
  value += litSheepDiamondRetentionValue(card, obs, knowledge, 0);
  value += partnerLitSheepDiamondSignalLeadValue(card, obs, knowledge);
  value += openingSpadeProbeValue(card, knowledge, threat);
  value += ordinaryMiddleLeadValue(card, threat);
  value += sellingShortSuitLeadValue(card, obs, knowledge, threat);
  value += leadShapeValue(card, obs, knowledge, threat);
  value += spadeSignalLeadValue(card, obs, knowledge, threat);
  value += partnerPigCoverLeadValue(card, obs, knowledge, threat);
  value += diamondAceShowLeadValue(card, obs, knowledge, threat);
  value += clubControlSignalLeadValue(card, obs, knowledge, threat);
  value += transformerGiveawayLeadValue(card, obs, knowledge, threat, pWin, signals);
  value += noEscapeSuitLeadValue(card, obs, knowledge);
  value += sheepSignalPlayValue(card, obs, knowledge, signals);
  value += lostSheepDisposalValue(card, pWin, obs, knowledge, threat);
  const pigPenLead = litPigPenLeadValue(card, obs, knowledge, threat);
  value += pigPenLead;
  value += litTransformerHighClubLeadValue(card, obs, knowledge, threat);
  value += consecutiveTopLeadValue(card, obs, knowledge, threat);
  value += consecutiveHonorLeadValue(card, obs, knowledge);
  value += pigCircleProtectionLeadValue(card, obs, knowledge, threat);
  value += postPigLitSheepDiamondValue(card, obs, knowledge);
  value += forcedDiscardLeadValue(card, obs, knowledge, threat, pWin);

  if (getSuit(card) === 2) {
    const slamPressure = Math.max(
      threat.opp.pGrandSlamAny,
      threat.opp.maxGrandSlamProgress * 0.8,
    );
    const allRedPressure = Math.max(
      threat.opp.pAllRedAny,
      threat.opp.maxAllRedProgress * 0.9,
    );
    value -= 14;
    // 敌方没有全红/满贯危险、同伴也安全时，小 h 是安全的“送负分”手段：
    // 与其领敌方缺门的花色逼他们垫大红桃给我方收，不如直接把红桃送过去。
    value += heartDumpLeadValue(card, obs, knowledge, threat, pWin);
    value += allRedSweepLeadValue(card, obs, knowledge);
    value += heartProbeRetentionValue(card, obs, knowledge);
    value += heartProbePlayValue(card, obs, knowledge, threat);
    value += heartShapeLeadValue(card, obs, knowledge, threat);
    value += defensiveHeartBreakValue(card, obs, knowledge, threat, pWin);
    value += heartTopDownValue(card, obs, knowledge, threat);
    value += 12 * allRedPressure * breakAllRedFactor;
    value += 10 * slamPressure;
    if (hasMode(threat, 'break-opp-slam')) value += 28 * slamPressure;
    if (hasMode(threat, 'break-opp-allred')) value += 22 * allRedPressure * breakAllRedFactor;
    if (hasMode(threat, 'partner-allred')) {
      value += 24 * threat.seat[obs.partner].pAllRed;
    }
    if (hasMode(threat, 'own-allred')) {
      value += 16 * threat.seat[obs.self].pAllRed;
    }
  }

  if (getSuit(card) === 3 && threat.remaining.pigRemaining && !pigPenLead) {
    value -= 7;
    if (hasMode(threat, 'pig-evade')) value -= 12;
    if (hasMode(threat, 'pig-maintain')) value += 6;
  }

  if (knowledge.litCards.includes(card)) {
    // 已亮的牌主动领出会提前暴露/浪费首轮限制价值。
    value -= 4;
  }

  return value;
}

function followSafety(
  card: number,
  obs: PlayObservation,
  knowledge: PublicKnowledge,
  threat: ThreatModel,
  points: number,
  partnerWinning: boolean,
  opponentWinning: boolean,
  pWin: Record<Position, number>,
  signals: TeamSignalRead,
): number {
  let value = 0;
  const pointsValue = effectiveCardPoints(card, knowledge);
  const hasLeadSuit =
    knowledge.currentTrick.leadSuit !== null &&
    knowledge.ownHand.some((held) => getSuit(held) === knowledge.currentTrick.leadSuit);

  // 跟牌/垫牌时，未成为场上最大张的羊不主动送出。
  //
  // 领出羊已有 leadSafety 的同类保护；跟牌时若直接把羊打进当前墩，模型会
  // 把“赢下本墩”的即时收益算成正 EV，却忽略手里还可以先垫小牌、等 ♦K/♦Q
  // 现出后再兑现。只要外面仍有更大的方块、且本队没有接近稳赢，就先保留羊，
  // 避免为了抢一墩把 +100/+200 直接送给对手。
  //
  // 垫牌（本门已缺）同理：把羊垫进别人的墩，只有在本队几乎稳赢时才划算；
  // 否则先垫小牌，等羊成为最大张或同伴稳赢时再交出去。
  if (card === SHEEP && knowledge.currentTrick.plays.length > 0) {
    const leadSuit = knowledge.currentTrick.leadSuit;
    const ownTeamWin = pWin[obs.self] + pWin[obs.partner];
    if (ownTeamWin < 0.92 && !ownTeamSheepLost(knowledge, threat)) {
      const followingSuit = leadSuit !== null && getSuit(card) === leadSuit;
      const riskyFollow = followingSuit && !isSuitMaster(card, knowledge);
      const riskyDiscard = !followingSuit;
      if (riskyFollow || riskyDiscard) {
        value -= effectiveCardPoints(SHEEP, knowledge) * 1.15;
      }
    }
  }
  value += lostSheepDisposalValue(card, pWin, obs, knowledge, threat);
  value += litSheepDiamondRetentionValue(card, obs, knowledge, points);
  value += downstreamSheepCoverValue(card, obs, knowledge, threat);
  value += downstreamSheepPreCoverValue(card, obs, knowledge, threat);
  value += partnerPigCoverRetentionValue(card, obs, knowledge, threat);
  value += litPigPenFollowValue(card, obs, knowledge, threat);
  value += sheepSignalPlayValue(card, obs, knowledge, signals);
  value += partnerClubControlFollowValue(card, obs, knowledge, threat, pWin, signals);
  value += partnerTransformerGiveawayFollowValue(card, obs, knowledge, threat, pWin, signals);
  value += forcedDiscardFollowValue(card, obs, knowledge, threat, pWin);
  value += postPigLitSheepDiamondValue(card, obs, knowledge);

  const breakAllRed = hasMode(threat, 'break-opp-allred') || hasMode(threat, 'break-opp-slam');
  const partnerAllRedPotential = allRedPressure(threat, obs.partner);
  const breakAllRedFactor = breakAllRedValueFactor(obs, knowledge, threat);

  if (!hasLeadSuit) {
    if (partnerWinning && pointsValue < 0) {
      // 同伴仍有全红可能时，红桃优先喂给同伴；只有同伴已彻底放弃全红才按普通负分处理。
      if (hasMode(threat, 'partner-allred') || partnerAllRedPotential > 0) value += 18;
      else value -= 18;
    }
    if (opponentWinning && pointsValue < 0) {
      const oppSeats = ALL_POSITIONS.filter((pos) => !isOwnTeam(pos, obs));
      const oppAllRedTarget =
        bestAllRedTarget(oppSeats, threat, 0.2) ??
        (hasMode(threat, 'break-opp-allred')
          ? bestAllRedProgressTarget(oppSeats, threat, 0.55)
          : null);
      if (oppAllRedTarget === knowledge.currentWinner) {
        // 不能把红桃直接喂给正在冲全红的敌方。
        value -= 18;
      } else if (breakAllRed) {
        // 给非目标敌方红桃，直接破坏敌方全红/满贯。
        value += 12 * breakAllRedFactor;
      } else if (partnerAllRedPotential > 0) {
        // 同伴仍可能全红，给其他人红桃会拆掉同伴的全红。
        value -= 12;
      } else {
        value += 12;
      }
    }
    if (partnerWinning && pointsValue > 0) value += 5;
    if (opponentWinning && pointsValue > 0) value -= 9;
  }

  if (partnerWinning && getSuit(card) === 2) {
    const partnerThreat = threat.seat[obs.partner];
    const partnerAllRed = hasMode(threat, 'partner-allred')
      ? Math.max(partnerThreat.pAllRed, partnerThreat.confirmed.hearts / 13)
      : partnerThreat.pAllRed;
    if (partnerAllRed > 0.4) value += 16 * partnerAllRed;
    if (partnerThreat.pTransformerNegative > 0.4 && points < 0) {
      value -= 12 * partnerThreat.pTransformerNegative;
    }
  }

  value += ordinaryMiddleFollowValue(card, obs, knowledge, threat);

  if (getSuit(card) === 2) {
    const slamPressure = Math.max(
      threat.opp.pGrandSlamAny,
      threat.opp.maxGrandSlamProgress * 0.8,
    );
    const allRedPressure = Math.max(
      threat.opp.pAllRedAny,
      threat.opp.maxAllRedProgress * 0.9,
    );
    value += 6 * allRedPressure;
    value += 5 * slamPressure;
    if (hasMode(threat, 'break-opp-slam')) {
      value += 10 * slamPressure;
    }
    if (hasMode(threat, 'break-opp-allred')) {
      value += 9 * allRedPressure * breakAllRedFactor;
    }
    value += heartProbeRetentionValue(card, obs, knowledge);
    value += heartProbePlayValue(card, obs, knowledge, threat);
    value += defensiveHeartBreakValue(card, obs, knowledge, threat, pWin);
    value += heartMiddleFollowValue(card, obs, knowledge, threat);
    value += heartTopDownValue(card, obs, knowledge, threat);
  }

  return value;
}

/**
 * ♥A 处置策略。
 *
 * 手持 ♥A + 少量小牌时，自己收全红的概率很低；♥A 留在手里既可能被逼着吃下
 * 整圈大红桃，也会让敌方保留收齐红桃的机会。因此：
 * - 能垫给同伴（且同伴没有负向变压器）时优先垫给同伴；
 * - 同伴仍有全红可能时，不把 ♥A 垫给其他家，也不主动领出；
 * - 只有敌方全红压力明显更高时，才把 ♥A 当作“破敌红”的代价；
 * - 没有垫牌机会且没有上述冲突时，在前期主动用 ♥A 落墩，把损失封顶并剥夺敌方的 ♥A。
 */
function heartADisposalValue(
  card: number,
  obs: PlayObservation,
  knowledge: PublicKnowledge,
  threat: ThreatModel,
  pWin: Record<Position, number>,
): number {
  if (card !== HEART_A || !hasMode(threat, 'heart-a-disposal')) return 0;
  if (hasMode(threat, 'own-allred') || hasMode(threat, 'own-slam')) return 0;

  const partner = obs.partner;
  const partnerThreat = threat.seat[partner];
  const partnerNegative = partnerThreat.pTransformerNegative;
  const currentWinner = knowledge.currentWinner;
  const hasPlays = knowledge.currentTrick.plays.length > 0;
  const offSuit = hasPlays && knowledge.currentLeadSuit !== 2;
  // 亮 ♥A 会让红桃分翻倍，处置收益也应按实际分值放大。
  const heartAValue = Math.abs(effectiveHeartValue(HEART_A, knowledge));
  const valueScale = heartAValue / 50;
  const partnerPotential = allRedPressure(threat, partner);
  const selfPotential = allRedPressure(threat, obs.self);
  const oppAllRedPressure = ALL_POSITIONS
    .filter((pos) => !isOwnTeam(pos, obs))
    .reduce((best, pos) => Math.max(best, allRedPressure(threat, pos)), 0);
  const breakAllRedFactor = breakAllRedValueFactor(obs, knowledge, threat);

  if (offSuit) {
    if (currentWinner === partner) {
      // 同伴已有负向变压器时，把 ♥A 塞给同伴会被放大，宁可自己留着找别的时机。
      // 非负向变压器时，♥A 的负分在 trickValue / threatValue 中会被重复计价，
      // 这里补回这部分并加上“尽早脱手、剥夺敌方 ♥A”的风险溢价。
      return partnerNegative >= 0.4 ? -30 * valueScale : 115 * valueScale;
    }
    if (currentWinner !== null && !isOwnTeam(currentWinner, obs)) {
      const oppSeats = ALL_POSITIONS.filter((pos) => !isOwnTeam(pos, obs));
      const allRedTarget =
        bestAllRedTarget(oppSeats, threat, 0.2) ??
        (hasMode(threat, 'break-opp-allred')
          ? bestAllRedProgressTarget(oppSeats, threat, 0.55)
          : null);
      const slamTarget = bestSlamTarget(oppSeats, threat, 0.2);
      // 不能把 ♥A 直接喂给正在冲全红/满贯的敌方。
      if (currentWinner === allRedTarget || currentWinner === slamTarget) return -40 * valueScale;

      // 把 ♥A 垫给非目标敌方，同样会直接破掉同伴的全红。
      // 只有敌方全红压力更高时，才值得用同伴的全红去换“破敌红”。
      if (partnerPotential > 0 && partnerPotential >= selfPotential) {
        return (-30 - 60 * partnerPotential + 80 * oppAllRedPressure * breakAllRedFactor) * valueScale;
      }
      return 18 * valueScale;
    }
    return 0;
  }

  if (!hasPlays) {
    // 同伴仍有全红可能时，♥A 领出会被自己收下，直接破掉同伴的全红。
    // 只有在敌方全红压力明显更高时，才主动吃进红桃破坏敌方。
    if (
      hasMode(threat, 'partner-allred') ||
      hasMode(threat, 'partner-slam') ||
      (partnerPotential > 0 && partnerPotential >= selfPotential)
    ) {
      return (-20 - 60 * partnerPotential + 80 * oppAllRedPressure * breakAllRedFactor) * valueScale;
    }
    if (partnerThreat.confirmed.hearts >= 12 && partnerNegative < 0.4) return -25 * valueScale;

    // 刚用大红桃抢下红桃墩、手里还剩 ♥A + 小红桃时，最佳路线通常不是立刻
    // 兑现 ♥A（那会再收进一圈红桃），而是领一门有 A/K 兜底的低牌让同伴上手，
    // 再把 ♥A 垫到同伴的赢墩上。既然存在这条路线，就不再奖励提前落 ♥A。
    if (
      lastTrickWonBySelfWithHeartCover(obs) &&
      hasStrandedHeartDumpRoute(obs, knowledge, threat)
    ) {
      return 0;
    }

    // 前期落 ♥A 的收益：把负分损失封顶，避免后期被逼吃整圈大牌；
    // 同时 ♥A 只要被自己收下，敌方就不可能再收齐 13 张红桃。
    const early = Math.max(0, 4 - knowledge.tricksPlayed);
    const futureRisk = Math.max(0, threat.remaining.bigHeartsValue - heartAValue);
    const opponentPressure =
      hasMode(threat, 'break-opp-allred') || hasMode(threat, 'break-opp-slam');
    return 88 * valueScale + early * 4 + Math.min(20, futureRisk * 0.2) + (opponentPressure ? 12 * valueScale * breakAllRedFactor : 0);
  }

  // 红桃领出时，若敌方当前赢墩，♥A 吃入可以截断敌方的红桃。
  if (
    currentWinner !== null &&
    !isOwnTeam(currentWinner, obs) &&
    pWin[obs.self] >= 0.45
  ) {
    return 10 * valueScale * breakAllRedFactor;
  }
  return 0;
}

/** 上一墩是否由自己用非 ♥A 的大红桃（K/Q/J/T）抢下。 */
function lastTrickWonBySelfWithHeartCover(obs: PlayObservation): boolean {
  const last = obs.trickHistory[obs.trickHistory.length - 1];
  if (!last || last.winner !== obs.self || last.firstLedSuit !== 2) return false;
  const ownPlay = last.plays.find((play) => play.position === obs.self);
  if (!ownPlay || getSuit(ownPlay.card) !== 2) return false;
  return ownPlay.card !== HEART_A && getRank(ownPlay.card) >= 9;
}

/**
 * 自己是否具备“先领旁门低牌让同伴上手、再把 ♥A 垫出去”的路线。
 *
 * 前提是没有全红/满贯主线、♥A 不是控制张、自己已有缺门，并且手里有一门
 * 同时持有 A/K 兜底和低张的旁门：领低张失败时仍能用 A/K 收回出牌权。
 */
function hasStrandedHeartDumpRoute(
  obs: PlayObservation,
  knowledge: PublicKnowledge,
  threat: ThreatModel,
): boolean {
  if (knowledge.tricksRemaining < 3) return false;
  const ownHearts = knowledge.ownHand.filter((held) => getSuit(held) === 2);
  if (!ownHearts.includes(HEART_A) || ownHearts.length > 5) return false;

  const selfThreat = threat.seat[obs.self];
  const partnerThreat = threat.seat[obs.partner];
  if (selfThreat.pAllRed >= 0.2 || partnerThreat.pAllRed >= 0.2) return false;
  if (selfThreat.pGrandSlam >= 0.2 || partnerThreat.pGrandSlam >= 0.2) return false;
  if (partnerThreat.pTransformerNegative >= 0.4) return false;
  if (
    hasMode(threat, 'own-allred') ||
    hasMode(threat, 'partner-allred') ||
    hasMode(threat, 'own-slam') ||
    hasMode(threat, 'partner-slam') ||
    hasMode(threat, 'break-opp-allred') ||
    hasMode(threat, 'break-opp-slam')
  ) {
    return false;
  }

  const hasVoidSuit = ([0, 1, 3] as SuitIndex[]).some(
    (suit) => !knowledge.ownHand.some((held) => getSuit(held) === suit),
  );
  if (!hasVoidSuit) return false;

  return ([0, 1, 3] as SuitIndex[]).some((suit) => {
    if (knowledge.voids[obs.partner][suit]) return false;
    const cards = knowledge.ownHand.filter((held) => getSuit(held) === suit);
    const hasControl = cards.some((held) => getRank(held) >= 11);
    const hasLowExit = cards.some(
      (held) =>
        getRank(held) < 9 &&
        held !== PIG &&
        held !== SHEEP &&
        held !== TRANSFORMER,
    );
    return hasControl && hasLowExit;
  });
}

/**
 * 抢下红桃墩后的下一手：领“有 A/K 兜底的旁门低张”，为同伴创造上手机会，
 * 再把 ♥A 垫到同伴的赢墩上，避免自己兑现 ♥A 时又收进一圈红桃。
 */
function strandedHeartDumpLeadValue(
  card: number,
  obs: PlayObservation,
  knowledge: PublicKnowledge,
  threat: ThreatModel,
  pWin: Record<Position, number>,
): number {
  if (knowledge.currentTrick.plays.length > 0) return 0;
  if (!lastTrickWonBySelfWithHeartCover(obs)) return 0;
  if (!hasStrandedHeartDumpRoute(obs, knowledge, threat)) return 0;
  if (getSuit(card) === 2) return 0;
  if (getRank(card) >= 9) return 0;
  if (card === PIG || card === SHEEP || card === TRANSFORMER) return 0;

  const suit = getSuit(card);
  if (knowledge.voids[obs.partner][suit]) return 0;
  const hasControl = knowledge.ownHand.some(
    (held) => getSuit(held) === suit && getRank(held) >= 11,
  );
  if (!hasControl) return 0;
  if (pWin[obs.partner] < 0.1) return 0;

  const ownRisk = knowledge.ownHand
    .filter((held) => held === HEART_A || (getSuit(held) === 2 && getRank(held) >= 9))
    .reduce((sum, held) => sum + Math.abs(effectiveHeartValue(held, knowledge)), 0);
  const outsideRisk = Math.max(0, threat.remaining.negativeRiskValue - ownRisk);
  const exposure = ownRisk + outsideRisk * 0.5;
  return exposure * 0.5;
}

/**
 * 手持 ♥A + 另一张大红桃、红桃很短、且没有全红/满贯路线时的“滞留大牌”修正。
 *
 * 这类牌型的 ♥A 不是控制张，而是负担：继续跟小红桃虽然能把眼前一墩让给敌方，
 * 但 A/Q 仍留在手里，之后总有一墩会被迫用大红桃吃进，收下整圈红桃甚至猪。
 * 若本墩是红桃、敌方当前赢墩，且自己有缺门可以之后垫掉 ♥A，就应使用
 * 刚好能赢的最小大牌（通常是 ♥Q）抢下领出权，再改走旁门把 ♥A 送出去。
 *
 * 这里只修正“跟小红桃 vs 用大红桃抢墩”的路线差，不改变全红/满贯/破红主线。
 */
function strandedHeartInitiativeValue(
  card: number,
  obs: PlayObservation,
  knowledge: PublicKnowledge,
  threat: ThreatModel,
  candidateWins: boolean,
): number {
  if (getSuit(card) !== 2) return 0;
  if (knowledge.currentLeadSuit !== 2 || knowledge.currentTrick.plays.length === 0) {
    return 0;
  }
  if (knowledge.tricksRemaining < 3) return 0;

  const ownHearts = knowledge.ownHand.filter((held) => getSuit(held) === 2);
  if (!ownHearts.includes(HEART_A)) return 0;
  if (ownHearts.length > 5) return 0;
  const coverHearts = ownHearts.filter(
    (held) => held !== HEART_A && getRank(held) >= 9,
  );
  if (coverHearts.length === 0) return 0;

  // 自己或同伴仍有全红/满贯路线时，♥A 是控制张，不能按“滞留负分”处理。
  const selfThreat = threat.seat[obs.self];
  const partnerThreat = threat.seat[obs.partner];
  if (selfThreat.pAllRed >= 0.2 || partnerThreat.pAllRed >= 0.2) return 0;
  if (selfThreat.pGrandSlam >= 0.2 || partnerThreat.pGrandSlam >= 0.2) return 0;
  if (
    hasMode(threat, 'own-allred') ||
    hasMode(threat, 'partner-allred') ||
    hasMode(threat, 'own-slam') ||
    hasMode(threat, 'partner-slam') ||
    hasMode(threat, 'break-opp-allred') ||
    hasMode(threat, 'break-opp-slam')
  ) {
    return 0;
  }

  // 同伴当前赢墩时，跟牌把红桃喂给同伴即可，不要用大红桃抢同伴的墩。
  if (knowledge.currentWinner === obs.partner) return 0;

  // “抢墩”只应使用刚好能赢的最小大牌。如果手里更小的红桃本来就够赢，
  // 再用 ♥Q/♥K 抢墩只会白白消耗控制张，不能给奖励。
  const bestPlayedHeart = knowledge.currentTrick.plays.reduce(
    (best, play) =>
      getSuit(play.card) === 2 ? Math.max(best, getRank(play.card)) : best,
    -1,
  );
  const lowestWinningHeart = [...ownHearts]
    .filter((held) => getRank(held) > bestPlayedHeart)
    .sort((a, b) => getRank(a) - getRank(b))[0];

  // 必须有至少一门缺门，赢下领出权后才能把 ♥A 垫到旁门墩上。
  const hasVoidSuit = ([0, 1, 3] as SuitIndex[]).some(
    (suit) => !knowledge.ownHand.some((held) => getSuit(held) === suit),
  );
  if (!hasVoidSuit) return 0;

  // 滞留风险：自己手里的 ♥A + 大牌，加上场上仍未落地的猪/大红桃。
  const ownRisk = ownHearts
    .filter((held) => held === HEART_A || getRank(held) >= 9)
    .reduce((sum, held) => sum + Math.abs(effectiveHeartValue(held, knowledge)), 0);
  const outsideRisk = Math.max(0, threat.remaining.negativeRiskValue - ownRisk);
  const exposure = ownRisk + outsideRisk * 0.5;

  const isCover =
    card !== HEART_A && getRank(card) >= 9 && card === lowestWinningHeart;
  if (isCover && candidateWins) {
    // 抢下领出权，之后可改走缺门/同伴赢墩把 ♥A 垫出去。
    return exposure * 0.9;
  }
  if (card !== HEART_A && getRank(card) < 9 && !candidateWins) {
    // 继续跟小红桃，把 AQ 留在手里，等于把整圈负分推迟到更危险的时刻。
    return -exposure * 0.5;
  }
  return 0;
}

/**
 * 残局“先兑现确定赢墩，再领小牌擒亮羊”的次序。
 *
 * 典型局面：自己持 ♣A + 小 ♦，敌方亮羊者只剩“♦J + 一张 ♦”，同伴持 ♦A。
 * 正确次序是先拔 ♣A：亮羊者若缺梅花，就被迫在这一墩垫牌——垫羊则我们直接
 * 收下，垫掉另一张 ♦ 则羊成单张。之后领小 ♦，亮羊者只能出羊，同伴用 ♦A
 * 擒住。若先领小 ♦，同伴被迫提前交掉 ♦A，羊仍留在敌方手里；等最后一张 ♦
 * 再被打出时，敌方的羊反而白落。
 *
 * 这里只修正“手里已有可兑现的旁门最大张”且“亮羊者对该门已公开缺门”的
 * 次序差，不改变其他残局路线。
 */
function litSheepStripOrderValue(
  card: number,
  obs: PlayObservation,
  knowledge: PublicKnowledge,
): number {
  const lateGame = obs.ownHand.length <= 5 || knowledge.tricksRemaining <= 5;
  if (!lateGame) return 0;
  if (obs.currentTrick.plays.length !== 0) return 0;
  if (!knowledge.litCards.includes(SHEEP)) return 0;
  if (!knowledge.keyCards.sheep.remaining) return 0;

  const holder =
    knowledge.litBy[SHEEP] ?? knowledge.knownHolders.get(SHEEP) ?? null;
  if (!holder || isOwnTeam(holder, obs)) return 0;

  const sheepSuit = getSuit(SHEEP);
  const lowSheepSuit = knowledge.ownHand.filter(
    (held) =>
      getSuit(held) === sheepSuit &&
      held !== SHEEP &&
      !isSuitMaster(held, knowledge),
  );
  if (lowSheepSuit.length === 0) return 0;

  const strippers = knowledge.ownHand.filter((held) => {
    if (getSuit(held) === sheepSuit) return false;
    if (getSuit(held) === 2) return false;
    if (held === PIG || held === SHEEP || held === TRANSFORMER) return false;
    if (!isSuitMaster(held, knowledge)) return false;
    if (effectiveCardPoints(held, knowledge) < 0) return false;
    const suit = getSuit(held);
    return (
      knowledge.voids[holder][suit] ||
      knowledge.softVoidConfidence[holder][suit] >= 0.7
    );
  });
  if (strippers.length === 0) return 0;

  if (strippers.includes(card)) return 28;
  if (lowSheepSuit.includes(card)) return -28;
  return 0;
}

function contextAdjustment(
  points: number,
  pWin: Record<Position, number>,
  obs: PlayObservation,
  knowledge: PublicKnowledge,
  threat: ThreatModel,
): number {
  const ownWin = ALL_POSITIONS.filter((pos) => isOwnTeam(pos, obs)).reduce(
    (sum, pos) => sum + pWin[pos],
    0,
  );
  const oppWin = clamp(1 - ownWin, 0, 1);
  const ownSmall = knowledge.smallScores[obs.team];
  const oppSmall = knowledge.smallScores[obs.opponentTeam];
  const positivePoints = Math.max(0, points);
  const negativePoints = Math.max(0, -points);

  let value = 0;
  if (ownSmall <= -700) {
    value -= ownWin * negativePoints * 1.25;
    value += ownWin * positivePoints * 0.25;
  }
  if (ownSmall >= 700) {
    value += ownWin * positivePoints * 0.45;
  }
  if (oppSmall <= -700) {
    value += oppWin * negativePoints * 1.05;
    value -= oppWin * positivePoints * 0.85;
  }
  if (oppSmall >= 700) {
    value -= oppWin * positivePoints * 1.2;
  }

  const headDiff = knowledge.totalPigHeads[obs.team] - knowledge.totalPigHeads[obs.opponentTeam];
  if (headDiff > 0) {
    // 总猪头落后：提高方差，争正分。
    value += ownWin * positivePoints * 0.18;
  } else if (headDiff < 0) {
    // 总猪头领先：降低方差，避免送负分。
    value -= ownWin * negativePoints * 0.18;
  }

  if (hasMode(threat, 'danger-zone')) {
    value -= ownWin * negativePoints * 0.55;
  }
  if (hasMode(threat, 'finish')) {
    value += ownWin * positivePoints * 0.3;
  }

  return value;
}

function partnerCoordination(
  obs: PlayObservation,
  knowledge: PublicKnowledge,
  threat: ThreatModel,
  pWin: Record<Position, number>,
  candidate: number,
  points: number,
): number {
  let value = 0;
  const partner = obs.partner;
  const partnerThreat = threat.seat[partner];
  const selfThreat = threat.seat[obs.self];
  const partnerWin = pWin[partner];
  const selfWin = pWin[obs.self];
  // 搭档已经收过一轮以上红桃，且其他家尚未收红桃时，视为正在冲全红。
  // 不能只看 `pAllRed`：自己手里握着 ♥K 这类大牌时，边际概率会把它
  // 当成“搭档收不到”，从而把搭档的全红概率算成 0，反而误判为需要
  // “救”搭档离开红桃墩。
  const partnerAllRedPressure = allRedPressure(threat, partner);
  const partnerCollectingAllRed = partnerAllRedPressure >= 0.25;
  const currentWinner = obs.currentTrick.plays.length > 0
    ? obs.currentTrick.plays.reduce<CardPlay | null>((best, play) => {
        if (!best) return play;
        const leadSuit = getSuit(obs.currentTrick.plays[0].card);
        if (getSuit(play.card) !== leadSuit) return best;
        return getRank(play.card) > getRank(best.card) ? play : best;
      }, null)?.position ?? null
    : null;
  const partnerWinning = currentWinner === partner;
  // 搭档的变压器风险来源：
  // - 猪：变压器会放大“这张猪”的边际损失，与当前小计正负无关，因此看“拿到变压器的概率”；
  // - 其他负分牌（红桃）：只有变压器负向放大时才是额外风险，继续看负向概率。
  const pigInTrick =
    candidate === PIG || obs.currentTrick.plays.some((item) => item.card === PIG);
  const transformerInTrick =
    candidate === TRANSFORMER ||
    obs.currentTrick.plays.some((item) => item.card === TRANSFORMER);
  // 搭档当前赢着且变压器已在本墩时，如果自己不用更大的牌压过，搭档就会
  // 100% 收下变压器。此时必须用条件化负向概率，而不能用本墩开始前
  // “自己会压过”的静态联合概率，否则会把“放任搭档收变”误判成安全。
  const partnerWinningTransformerRisk =
    partnerWinning && transformerInTrick
      ? transformerNegativeLikelihood(
          partnerThreat.subtotalEstimate,
          partnerThreat.confirmed.transformer,
          partnerThreat.pAllRed,
        )
      : 0;
  const partnerTransformerRisk = Math.max(
    partnerThreat.pTransformerNegative,
    partnerWinningTransformerRisk,
    pigInTrick ? partnerThreat.pTransformer : 0,
  );
  // 猪在墩里、搭档暂时赢墩时，自己接手只是队内转移猪：团队总分不变，
  // 但“谁拿变压器”会改变放大倍数。自己拿变压器的概率低于搭档时，
  // 接走猪的期望收益为正；反之则应让搭档继续持有。
  const pigTransferRisk = pigInTrick
    ? Math.max(0, partnerThreat.pTransformer - selfThreat.pTransformer)
    : 0;

  if (partnerWinning) {
    // “不抢搭档的赢墩”不是通用原则。只有在搭档正在收全红/满贯、
    // 而自己不是同类目标时，才在特定条件下让墩：
    // - 全红：不抢搭档的红桃墩；
    // - 满贯：进入同一花色后几轮时，不盖搭档的牌。此时对手可能已经
    //   缺门，会把羊/变压器/猪等关键牌垫给你，破坏搭档收满贯。
    const selfCollecting =
      selfThreat.pAllRed > 0.45 || selfThreat.pGrandSlam > 0.3;
    if (!selfCollecting) {
      const leadSuit = knowledge.currentLeadSuit;
      const lateSuitRound =
        leadSuit !== null && completedSuitTricks(obs, leadSuit) >= 1;
      const deferForAllRed =
        (partnerThreat.pAllRed > 0.45 || partnerCollectingAllRed) &&
        getSuit(candidate) === 2;
      const deferForSlam = partnerThreat.pGrandSlam > 0.3 && lateSuitRound;
      if (deferForAllRed || deferForSlam) {
        const strength = Math.max(
          deferForAllRed
            ? Math.max(partnerThreat.pAllRed, partnerAllRedPressure)
            : 0,
          deferForSlam ? partnerThreat.pGrandSlam : 0,
        );
        if (partnerWin >= selfWin - 0.05) value += 8 * strength;
        if (selfWin > partnerWin + 0.1) value -= 18 * strength;
      }
    }

    // 猪在墩里且自己更不可能持变时，接手是队内转移猪，不是“抢搭档的墩”。
    if (selfWin > partnerWin + 0.1 && pigTransferRisk > 0.05) {
      const multiplier = knowledge.litCards.includes(TRANSFORMER) ? 4 : 2;
      value += Math.min(
        160,
        100 * (multiplier - 1) * pigTransferRisk * selfWin,
      );
    }
  }

  // 自己也在收全红/满贯时，抢回主动权的价值更高。
  if (selfThreat.pAllRed > 0.45 || selfThreat.pGrandSlam > 0.3) {
    if (selfWin > partnerWin) {
      value += 16 * Math.max(selfThreat.pAllRed, selfThreat.pGrandSlam);
    }
  }

  // 搭档正被负分牌压着时，能接就接过来；接不过来时不再额外奖励“假装保护”。
  // 但搭档正在收全红、且本墩没有猪时，红桃对他是正分材料，不能再用
  // “负向变压器放大”去奖励自己抢过搭档的红桃墩。猪本身仍是负分，
  // 所以本墩有猪时保留原来的接手逻辑。
  if (
    partnerWinning &&
    points < 0 &&
    partnerTransformerRisk > 0.35 &&
    (!partnerCollectingAllRed || pigInTrick)
  ) {
    value -= 24 * partnerTransformerRisk;
    if (selfWin > partnerWin) value += 20 * partnerTransformerRisk;
    // 自己确实能把这张负分牌从搭档手里接走时，补偿“替搭档背锅”的损失，
    // 避免只按团队总分计算而把风险继续堆在变压器持有者身上。
    // 必须同时满足“搭档当前赢墩”和“自己过半概率赢墩”，否则主动领猪等
    // 行为会被误判成保护。
    if (selfWin >= 0.55 && selfWin > partnerWin + 0.1) {
      const multiplier = knowledge.litCards.includes(TRANSFORMER) ? 4 : 2;
      const saved =
        Math.abs(points) * (multiplier - 1) * partnerTransformerRisk;
      value += Math.min(saved, 160);
    }
  }
  if (hasMode(threat, 'break-opp-slam') && partnerWin > selfWin) {
    const leadSuit = knowledge.currentLeadSuit;
    const lateSuitRound =
      leadSuit !== null && completedSuitTricks(obs, leadSuit) >= 1;
    const trickHasScoringCard = obs.currentTrick.plays.some((item) =>
      isScoringCard(item.card),
    );
    if (lateSuitRound || trickHasScoringCard) {
      value += 8 * threat.opp.pGrandSlamAny;
    }
  }

  return value;
}

function jitter(obs: PlayObservation, card: number): number {
  return (hashSeed(obs.samplingSeed, obs.trickHistory.length, obs.currentTrick.plays.length, card) % 1000) / 1000;
}

/** 某张牌是否是当前花色的“场上最大张”（未见牌中已无更大牌）。 */
export function isSuitMaster(card: number, knowledge: PublicKnowledge): boolean {
  const suit = getSuit(card);
  const rank = getRank(card);
  return !knowledge.unseen.some(
    (unseenCard) => getSuit(unseenCard) === suit && getRank(unseenCard) > rank,
  );
}

/**
 * 残局路线价值：用已出牌推断出的缺门、未见牌和控制张，判断当前出牌
 * 会把下一墩的主动权交给哪一方。
 *
 * 这里只做轻量的一步路线修正，不模拟隐藏手牌：
 * - 己方大概率收墩时，优先兑现控制张并保留后续控制力；
 * - 敌方大概率收墩时，不要把仅剩的控制张大牌浪费在负分墩上；
 * - 最后几墩优先脱手高风险牌，避免它们留在手里被迫收下。
 */
function endgameLineValue(
  card: number,
  obs: PlayObservation,
  knowledge: PublicKnowledge,
  threat: ThreatModel,
  pWin: Record<Position, number>,
  trickPoints: number,
  candidateWins: boolean,
): number {
  const lateGame = obs.ownHand.length <= 5 || knowledge.tricksRemaining <= 5;
  if (!lateGame) return 0;

  const remaining = obs.ownHand.filter((held) => held !== card);
  const master = isSuitMaster(card, knowledge);
  const masterCount = remaining.filter((held) => isSuitMaster(held, knowledge)).length;
  const ownWin = pWin[obs.self] + pWin[obs.partner];
  const oppWin = 1 - ownWin;
  const breaking =
    hasMode(threat, 'break-opp-allred') || hasMode(threat, 'break-opp-slam');
  const riskyCard =
    card === PIG ||
    card === TRANSFORMER ||
    (getSuit(card) === 2 && getRank(card) >= 9);

  let value = 0;

  if (ownWin >= 0.55) {
    // 己方大概率拿回领出权。控制张在非负分墩上兑现最有价值。
    if (master && trickPoints >= 0) value += 2.5 + masterCount * 0.9;
    // 领出小牌试探、保留控制张，也是残局常见的“先手路线”。
    if (!master && obs.currentTrick.plays.length === 0 && trickPoints <= 0) value += 1.2;
  } else if (oppWin >= 0.55) {
    // 敌方大概率收墩。不要把控制张浪费在负分墩上，除非正在破全红/满贯。
    if (master && trickPoints < 0 && !breaking) value -= 2.5 + masterCount * 1.0;
    // 跟牌阶段优先甩掉高风险牌，避免最后被迫自己收下。
    if (riskyCard && trickPoints <= 0 && !breaking) value += 1.5;
  }

  // 最后 3 墩：控制张数量直接决定谁掌握下一墩。
  if (knowledge.tricksRemaining <= 3) {
    if (master && trickPoints > 0) value += 1.5 + masterCount * 0.8;
    if (candidateWins && trickPoints < 0 && !breaking) value -= 2;
  }

  // 在通用一步路线之上，再按“关键张位置 + 各家花色 + 主要矛盾”修正：
  // 该脱手时脱手，该牺牲时牺牲，避免通用留牌原则在残局主线里互相抵消。
  value += endgamePrincipalValue(
    card,
    obs,
    knowledge,
    threat,
    pWin,
    trickPoints,
    candidateWins,
  );

  return value;
}

/**
 * 出牌评分权重已外置到 `playParams.ts`。
 * 这里保留 re-export，兼容既有调用方与测试。
 */
export { DEFAULT_PLAY_SCORE_WEIGHTS };
export type { PlayScoreWeights };

export interface CandidateBreakdown {
  card: number;
  total: number;
  trickValue: number;
  threatValue: number;
  partnerValue: number;
  contextValue: number;
  retentionValue: number;
  heartAValue: number;
  safetyValue: number;
  futureValue: number;
  /** 关键张事实加分：可领同伴明羊、可直接落羊、猪可投入等。 */
  factValue: number;
  jitterValue: number;
  /** 出这张牌后，自己赢下本墩的估计概率。 */
  winProbability: number;
  /** 出这张牌后，本队（自己 + 搭档）赢下本墩的估计概率。 */
  ownTeamWinProbability: number;
  opponentWinProbability: number;
  trickPoints: number;
  candidateWins: boolean;
  isMaster: boolean;
}

/** 对一张候选牌做团队概率评分，并保留各维度明细供解释层使用。 */
export function scoreCandidateBreakdown(
  card: number,
  obs: PlayObservation,
  knowledge: PublicKnowledge,
  threat: ThreatModel,
  weights: PlayScoreWeights = DEFAULT_PLAY_SCORE_WEIGHTS,
): CandidateBreakdown {
  const play: CardPlay = { position: obs.self, card };
  const plays = [...obs.currentTrick.plays, play];
  const trickCards = plays.map((item) => item.card);
  const points = trickCards.reduce(
    (sum, trickCard) => sum + effectiveCardPoints(trickCard, knowledge),
    0,
  );
  const pWin = estimateTrickWinnerProbabilities(plays, knowledge);
  const candidateWins =
    pWin[obs.self] >= 0.45 &&
    pWin[obs.self] >= Math.max(...ALL_POSITIONS.map((pos) => pWin[pos])) - 0.05;

  // 全红模式或全红压力在场时，红桃的基础负分不再可靠：若目标收齐即反转为正分，
  // 因此红桃价值完全交给 threatValue 的概率模型处理，避免“把红桃送给敌方”被误判为好棋。
  const ownAllRedPotential = Math.max(
    allRedPressure(threat, obs.self),
    allRedPressure(threat, obs.partner),
  );
  const oppAllRedPotential = ALL_POSITIONS
    .filter((pos) => !isOwnTeam(pos, obs))
    .reduce((best, pos) => Math.max(best, allRedPressure(threat, pos)), 0);
  const allRedInPlay =
    hasMode(threat, 'own-allred') ||
    hasMode(threat, 'partner-allred') ||
    hasMode(threat, 'break-opp-allred') ||
    ownAllRedPotential > 0.02 ||
    oppAllRedPotential > 0.02;
  const trickPointsForBase = allRedInPlay
    ? obs.currentTrick.plays
        .concat([play])
        .reduce(
          (sum, item) =>
            sum + (getSuit(item.card) === 2 ? 0 : effectiveCardPoints(item.card, knowledge)),
          0,
        )
    : points;
  const trickValue = expectedTrickTeamValue(trickPointsForBase, pWin, obs);
  const threatValue = expectedTrickThreatValue(trickCards, pWin, obs, knowledge, threat);
  const partnerValue = partnerCoordination(obs, knowledge, threat, pWin, card, points);
  const contextValue = contextAdjustment(points, pWin, obs, knowledge, threat);
  const retentionValue = endgameRetentionScore(card, knowledge, threat, points, candidateWins);
  const heartAValue = heartADisposalValue(card, obs, knowledge, threat, pWin);

  const currentWinner = knowledge.currentWinner;
  const partnerWinning = currentWinner === obs.partner;
  const opponentWinning = currentWinner !== null && !isOwnTeam(currentWinner, obs);
  const signals = readTeamSignals(obs);

  const safetyValue =
    obs.currentTrick.plays.length === 0
      ? leadSafety(card, obs, knowledge, threat, pWin, signals)
      : followSafety(card, obs, knowledge, threat, points, partnerWinning, opponentWinning, pWin, signals);
  const futureValue =
    endgameLineValue(
      card,
      obs,
      knowledge,
      threat,
      pWin,
      points,
      candidateWins,
    ) +
    strandedHeartInitiativeValue(card, obs, knowledge, threat, candidateWins) +
    strandedHeartDumpLeadValue(card, obs, knowledge, threat, pWin) +
    litSheepStripOrderValue(card, obs, knowledge);
  const facts = buildKeyCardFacts(obs, knowledge);
  const factValue = keyCardFactValue(card, obs, facts);
  const jitterValue = jitter(obs, card) * 0.01;

  const ownTeamWinProbability = pWin[obs.self] + pWin[obs.partner];
  return {
    card,
    total:
      trickValue * weights.trickValue +
      threatValue * weights.threatValue +
      partnerValue * weights.partnerValue +
      contextValue * weights.contextValue +
      retentionValue * weights.retentionValue +
      heartAValue * weights.heartAValue +
      safetyValue * weights.safetyValue +
      futureValue * weights.futureValue +
      factValue * weights.factValue +
      jitterValue * weights.jitterValue,
    trickValue,
    threatValue,
    partnerValue,
    contextValue,
    retentionValue,
    heartAValue,
    safetyValue,
    futureValue,
    factValue,
    jitterValue,
    winProbability: pWin[obs.self],
    ownTeamWinProbability,
    opponentWinProbability: 1 - ownTeamWinProbability,
    trickPoints: points,
    candidateWins,
    isMaster: isSuitMaster(card, knowledge),
  };
}

/** 对一张候选牌做团队概率评分。分数越高越优先。 */
export function scoreCandidate(
  card: number,
  obs: PlayObservation,
  knowledge: PublicKnowledge,
  threat: ThreatModel,
  weights: PlayScoreWeights = DEFAULT_PLAY_SCORE_WEIGHTS,
): number {
  return scoreCandidateBreakdown(card, obs, knowledge, threat, weights).total;
}

/**
 * 对全部合法牌评分并排序。排序保持稳定：同分时按合法牌原始顺序，
 * 与旧版 choosePolicyPlay 的“仅严格大于才替换”完全一致。
 */
export function rankCandidates(
  obs: PlayObservation,
  knowledge: PublicKnowledge,
  threat: ThreatModel,
  weights: PlayScoreWeights = DEFAULT_PLAY_SCORE_WEIGHTS,
): CandidateBreakdown[] {
  return obs.legalCards
    .map((card, index) => ({
      breakdown: scoreCandidateBreakdown(card, obs, knowledge, threat, weights),
      index,
    }))
    .sort((a, b) => b.breakdown.total - a.breakdown.total || a.index - b.index)
    .map((item) => item.breakdown);
}

/**
 * 概率启发式：对所有合法牌评分并选择最高者。
 *
 * `insight` 只用于同分候选的裁决：当多张牌的评分完全相同时，优先选择更符合
 * 当前主要矛盾排序的那张。它不改变主评分，避免后台新增的牌情分析破坏既有
 * 策略的稳定性。
 */
export function choosePolicyPlay(
  obs: PlayObservation,
  knowledge: PublicKnowledge,
  threat: ThreatModel,
  weights: PlayScoreWeights = DEFAULT_PLAY_SCORE_WEIGHTS,
  insight?: SeatInsight,
): number {
  return choosePolicyPlayDetailed(obs, knowledge, threat, weights, insight).card;
}

export interface PolicyPlayDecision {
  card: number;
  /** 按总分从高到低排序的全部合法牌候选。 */
  ranked: CandidateBreakdown[];
}

/**
 * 与 `choosePolicyPlay` 完全一致，但同时返回排序后的候选明细，
 * 供决策日志、反事实重放与离线学习使用。
 */
export function choosePolicyPlayDetailed(
  obs: PlayObservation,
  knowledge: PublicKnowledge,
  threat: ThreatModel,
  weights: PlayScoreWeights = DEFAULT_PLAY_SCORE_WEIGHTS,
  insight?: SeatInsight,
): PolicyPlayDecision {
  const ranked = rankCandidates(obs, knowledge, threat, weights);
  if (ranked.length < 2) return { card: ranked[0].card, ranked };

  const bestTotal = ranked[0].total;
  const tied = ranked.filter((item) => Math.abs(item.total - bestTotal) < 1e-9);
  if (tied.length < 2) return { card: ranked[0].card, ranked };

  // 只有出现同分候选时才构造牌情分析，避免在绝大多数出牌上增加开销。
  const resolvedInsight =
    insight ?? buildSeatInsight(obs, knowledge, threat, { includeGroups: false });
  let bestCard = tied[0].card;
  let bestPriority = -Infinity;
  for (const item of tied) {
    const priority = insightPriorityValue(item.card, obs, knowledge, threat, resolvedInsight);
    if (priority > bestPriority) {
      bestPriority = priority;
      bestCard = item.card;
    }
  }
  return { card: bestCard, ranked };
}
