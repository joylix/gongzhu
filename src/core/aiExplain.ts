import {
  HEART_A,
  PIG,
  SHEEP,
  TRANSFORMER,
  cardLabel,
  getRank,
  getSuit,
  isKeyCard,
  isScoringCard,
} from '../models/card';
import { ALL_POSITIONS, seatName } from '../models/game';
import type { PlayObservation } from './aiObservation';
import type { KeyCardFacts } from './aiFacts';
import type { TableIntentRead } from './aiIntent';
import { buildPublicKnowledge, type PublicKnowledge } from './aiKnowledge';
import { buildSeatInsight, type SeatInsight } from './aiInsight';
import {
  completedSuitTricks,
  isFirstSuitLeadOpportunity,
  readTeamSignals,
} from './aiSignals';
import {
  estimateThreats,
  hasMode,
  principalConcern,
  type PrincipalConcern,
  type ThreatMode,
  type ThreatModel,
} from './aiThreat';
import {
  allRedPressure,
  isSuitMaster,
  ordinaryMiddleFollowValue,
  rankCandidates,
  readEndgame,
  type CandidateBreakdown,
  type EndgameIntent,
  type PlayScoreWeights,
} from './aiPolicy';

export interface PlayAlternative {
  card: number;
  /** 与首选牌的评分差（正数表示更低）。 */
  gap: number;
}

export interface PlayRecommendation {
  card: number;
  title: string;
  /** 推荐理由，按重要性排序。 */
  reasons: string[];
  /** 基于已出牌公开信息的推断，单独展示。 */
  inference: string;
  breakdown: CandidateBreakdown;
  alternatives: PlayAlternative[];
  modes: ThreatMode[];
  /** 当前局面的唯一主线，见 principalConcern。 */
  principalConcern: PrincipalConcern;
  /** 当前牌情分析：关键张位置、关键张组与主要矛盾排序。 */
  insight?: SeatInsight;
}

export interface RecommendPlayOptions {
  /** 外部指定要解释的牌（例如玩家点击“提示”后保留的选择）。 */
  preferredCard?: number;
  /** 可选的评分线性组合权重；缺省使用默认权重。 */
  weights?: PlayScoreWeights;
}

/** 分析归档时把候选评分转成“推荐概率”的 softmax 温度。 */
export const ANALYSIS_PROBABILITY_TEMPERATURE = 25;

export interface PlayCandidateExplanation {
  card: number;
  label: string;
  /** 1 为最高分。 */
  rank: number;
  score: number;
  /** 与最高分的差值，最高分为 0。 */
  gap: number;
  /**
   * 由候选评分 softmax 得到的相对推荐概率（0..1，所有合法牌合计为 1）。
   * 它不是校准过的胜率，只用于“合理出牌的相对推荐排序”。
   */
  selectionProbability: number;
  chosen: boolean;
  reasons: string[];
  breakdown: CandidateBreakdown;
}

export interface PlayDecisionAnalysis {
  candidates: PlayCandidateExplanation[];
  topCard: number;
  topLabel: string;
  temperature: number;
  probabilityMethod: string;
  principalConcern: PrincipalConcern;
  inference: string;
  modes: ThreatMode[];
  insight: SeatInsight;
}

export interface AnalyzePlayDecisionOptions extends RecommendPlayOptions {
  /** 可复用的公共知识/威胁/牌情，避免归档分析时重复计算。 */
  knowledge?: PublicKnowledge;
  threat?: ThreatModel;
  insight?: SeatInsight;
  /** 覆盖默认 softmax 温度。 */
  temperature?: number;
}

const SUIT_SYMBOLS = ['♣', '♦', '♥', '♠'] as const;

const MODE_REASONS: Partial<Record<ThreatMode, string>> = {
  'own-slam': '我方接近满贯：关键牌和红桃优先集中给满贯目标，避免自己截胡。',
  'partner-slam': '搭档接近满贯：主动喂关键牌/红桃，并帮搭档挡住对手抢牌。',
  'break-opp-slam': '对手接近满贯：优先破坏其红桃和关键牌，必要时自己吃负分。',
  'own-allred': '我方正在冲全红：红桃应尽量集中到自己手里，不要轻易打断。',
  'partner-allred': '搭档正在冲全红：优先把红桃喂给搭档，不抢搭档的红桃墩。',
  'break-opp-allred': '对手正在冲全红：优先用红桃或截胡打断，不能把红桃直接送给目标家。',
  'heart-a-disposal': '♥A 留在手里风险高：能垫给安全同伴时优先脱手，或及早落墩封顶。',
  'protect-transformer': '搭档有负向变压器风险：避免把红桃/猪送进搭档的收牌区。',
  'exploit-transformer': '对手的变压器可能为负：尽量让对手收下红桃或猪，放大其负分。',
  'pig-evade': '猪可能落到我方：优先把黑桃控制在对手一侧，避免自己收猪。',
  'pig-maintain': '对手更可能收猪：保持黑桃压力，不要帮对手解套。',
  'sheep-contest': '羊仍在场上：保留方块大牌，保持对羊的争夺力。',
  'danger-zone': '我方接近 -1000：降低方差，优先避免送负分。',
  finish: '我方接近 +1000：主动争正分，争取触发画头。',
  'high-value-endgame': '残局高价值路线：场上只剩羊/正向变压器等正分目标，尽量保留大牌去争。',
  'high-risk-endgame': '残局高风险路线：场上只剩亮猪/负向变压器等高风险牌，优先脱手大牌、保留小牌。',
};

/** 当前主要矛盾的中文说明，放在推荐理由最前面。 */
const PRINCIPAL_CONCERN_REASONS: Record<PrincipalConcern, string> = {
  'break-opp-slam': '当前主要矛盾：阻止对手满贯，优先打断其关键牌和红桃路线。',
  'break-opp-allred': '当前主要矛盾：阻止对手全红，不能把红桃直接送进目标家。',
  'protect-transformer': '当前主要矛盾：保护已拿到变压器的同伴，避免其收牌区被负分放大。',
  'own-slam': '当前主要矛盾：我方冲满贯，关键牌和红桃优先集中给目标。',
  'partner-slam': '当前主要矛盾：搭档冲满贯，优先喂牌并帮其挡抢。',
  'own-allred': '当前主要矛盾：我方冲全红，红桃尽量自己收，不轻易打断。',
  'partner-allred': '当前主要矛盾：搭档冲全红，优先把红桃喂给搭档。',
  'sheep-control': '当前主要矛盾：争夺羊的控制权，保留方块大牌，不提前打掉 stopper。',
  'pig-evade': '当前主要矛盾：脱手躲猪，别把黑桃负分留给自己。',
  'heart-a-disposal': '当前主要矛盾：处理 ♥A 等大红桃，尽早封顶或垫给安全同伴。',
  normal: '当前主要矛盾：普通局面，优先保持牌型弹性与团队配合。',
};

/** 残局读牌后的唯一行动路线说明。 */
const ENDGAME_INTENT_REASONS: Record<Exclude<EndgameIntent, 'normal'>, string> = {
  'collect-positive': '残局路线：场上以羊/正向变压器为主，保留控制张争抢正分，正分关键张不送给对手。',
  'shed-negative': '残局路线：场上以猪/大红桃/负向变压器为主，优先把负分张脱手给更可能赢墩的对手。',
  'break-opponent': '残局路线：敌方接近全红/满贯，允许吃小负分做牺牲，优先截断红桃。',
  'protect-partner': '残局路线：搭档持有负向变压器，必要时用更大的牌接手，替搭档承担放大损失。',
  'feed-partner': '残局路线：己方/搭档走全红/满贯，优先喂红桃和关键牌，不抢目标墩。',
  'exploit-opponent': '残局路线：敌方变压器可能为负，主动塞猪/大红桃放大其负分。',
};

function percent(value: number): string {
  return `${Math.round(Math.max(0, Math.min(1, value)) * 100)}%`;
}

/** 从公开缺门信息生成“东家缺♥、西家缺♣”一类读牌说明。 */
function voidInference(knowledge: PublicKnowledge): string {
  const parts: string[] = [];
  for (const pos of ALL_POSITIONS) {
    if (pos === knowledge.self) continue;
    const suits = ([0, 1, 2, 3] as const).filter((suit) => knowledge.voids[pos][suit]);
    if (suits.length > 0) {
      parts.push(
        `${seatName(pos)}家缺${suits.map((suit) => SUIT_SYMBOLS[suit]).join('')}`,
      );
    }
  }
  return parts.join('、');
}

function keyCardInference(knowledge: PublicKnowledge): string {
  const names: Array<[number, string]> = [
    [PIG, '猪♠Q'],
    [SHEEP, '羊♦J'],
    [TRANSFORMER, '变压器♣10'],
    [HEART_A, '♥A'],
  ];
  const parts: string[] = [];
  for (const [card, label] of names) {
    const state = knowledge.keyCards[
      card === PIG
        ? 'pig'
        : card === SHEEP
          ? 'sheep'
          : card === TRANSFORMER
            ? 'transformer'
            : 'heartA'
    ];
    if (state.collectedBy) {
      parts.push(`${label} 已由${seatName(state.collectedBy)}家收下`);
    } else if (state.inCurrentTrick) {
      parts.push(`${label} 正在本墩`);
    } else if (state.knownHolder) {
      parts.push(`${label} 已亮，${seatName(state.knownHolder)}家持有`);
    } else {
      parts.push(`${label} 仍在场上`);
    }
  }
  return parts.join('；');
}

function suitInference(
  card: number,
  knowledge: PublicKnowledge,
  lateGame: boolean,
): string {
  const suit = getSuit(card);
  const rank = getRank(card);
  const higher = knowledge.unseen.filter(
    (unseenCard) => getSuit(unseenCard) === suit && getRank(unseenCard) > rank,
  );
  if (higher.length === 0) {
    return `${cardLabel(card)} 是该花色未见牌中的最大张${lateGame ? '，残局可作为控制张兑现' : ''}`;
  }
  return `同花色仍有 ${higher.length} 张更大的未见牌（${higher
    .sort((a, b) => getRank(b) - getRank(a))
    .map((unseenCard) => cardLabel(unseenCard))
    .join('、')}），需防被压`;
}

function buildInference(
  obs: PlayObservation,
  knowledge: PublicKnowledge,
  threat: ThreatModel,
  breakdown: CandidateBreakdown,
  facts: KeyCardFacts,
  intents: TableIntentRead,
): string {
  const lateGame = obs.ownHand.length <= 5 || knowledge.tricksRemaining <= 5;
  const parts: string[] = [];
  parts.push(
    lateGame
      ? `残局读牌：已打 ${knowledge.tricksPlayed} 墩，剩 ${knowledge.tricksRemaining} 墩`
      : `已打 ${knowledge.tricksPlayed} 墩，公开信息推断如下`,
  );

  const voids = voidInference(knowledge);
  if (voids) parts.push(voids);
  parts.push(keyCardInference(knowledge));
  parts.push(suitInference(breakdown.card, knowledge, lateGame));
  if (facts.highlights.length > 0) {
    parts.push(`关键张事实：${facts.highlights.map((fact) => fact.summary).join('；')}`);
  }
  parts.push(`意图：${intents.headline}`);

  if (lateGame) {
    if (hasMode(threat, 'high-value-endgame')) {
      parts.push('残局路线：先保留大牌争夺剩余正分目标');
    } else if (hasMode(threat, 'high-risk-endgame')) {
      parts.push('残局路线：先脱手高风险大牌，避免最后被迫收下');
    } else if (breakdown.isMaster) {
      parts.push('残局路线：用控制张兑现本墩，争取继续掌握领出权');
    }
  }

  return parts.join('；');
}

function cardSpecificReasons(
  obs: PlayObservation,
  knowledge: PublicKnowledge,
  threat: ThreatModel,
  breakdown: CandidateBreakdown,
  lateGame: boolean,
  facts: KeyCardFacts,
): string[] {
  const reasons: string[] = [];
  const card = breakdown.card;
  const leading = obs.currentTrick.plays.length === 0;
  const partnerWinning = knowledge.currentWinner === obs.partner;
  const opponentWinning =
    knowledge.currentWinner !== null &&
    knowledge.currentWinner !== obs.self &&
    knowledge.currentWinner !== obs.partner;
  const signals = readTeamSignals(obs);
  const leadPlay = obs.currentTrick.plays[0];

  if (obs.legalCards.length === 1) {
    reasons.push('这是当前唯一合法牌，按跟牌/首轮限制规则必须打出。');
  }

  if (leading) {
    if (breakdown.isMaster && lateGame) {
      reasons.push(
        `残局控制张：${cardLabel(card)} 已是该花色未见牌中的最大张，领出可稳拿本墩并保留主动权。`,
      );
    } else if (!breakdown.isMaster && !isKeyCard(card) && getSuit(card) !== 2) {
      reasons.push('首出小牌试探，保留大牌作为后续控制。');
    }
    if (
      knowledge.tricksPlayed === 0 &&
      knowledge.litCards.length === 0 &&
      getSuit(card) === 3 &&
      card !== PIG &&
      !knowledge.ownHand.includes(PIG) &&
      getRank(card) < 11
    ) {
      reasons.push('本副首墩领小黑桃拱猪：自己无猪，主动逼 ♠Q 现身，把黑桃压力交给对手。');
    }

    const litByPig = knowledge.litBy[PIG];
    const litPigPen =
      knowledge.litCards.includes(PIG) &&
      knowledge.keyCards.pig.remaining &&
      litByPig !== undefined &&
      litByPig !== obs.self &&
      litByPig !== obs.partner &&
      getSuit(card) === 3 &&
      card !== PIG &&
      getRank(card) >= 11;
    if (litPigPen) {
      reasons.push('敌方亮猪：先领 ♠K/♠A 跑猪圈，卸掉会把自己和 ♠Q 绑定的控制张。');
    }

    const litByTransformer = knowledge.litBy[TRANSFORMER];
    const litTransformerHighClub =
      knowledge.litCards.includes(TRANSFORMER) &&
      knowledge.keyCards.transformer.remaining &&
      litByTransformer !== obs.partner &&
      getSuit(card) === 0 &&
      getRank(card) > getRank(TRANSFORMER);
    if (litTransformerHighClub) {
      reasons.push('敌方亮变：用大于 ♣10 的梅花把变压器逼出来，避免留在持牌人手里继续放大。');
    }

    // 变压器交接信号：只在“第一次领出梅花”时成立，避免把普通兑现也解释成约定。
    if (isFirstSuitLeadOpportunity(obs, 0)) {
      const rank = getRank(card);
      if (getSuit(card) === 0 && (rank === 12 || rank === 11)) {
        reasons.push(
          '首次领出 ♣A/♣K：向搭档表示自己没有困难、可以接变压器；搭档持 ♣10 且更困难时可交给你。',
        );
      }
      if (card === TRANSFORMER) {
        reasons.push(
          '首次领出 ♣10：向搭档表示希望其接走变压器，避免自己收下后被负分放大。',
        );
      }
    }

    // 关键张事实：最大张、明羊、落羊、猪投入等。
    const actionableFact = facts.highlights.find(
      (fact) => fact.active && fact.cards[0] === card,
    );
    if (actionableFact) {
      reasons.push(`关键张事实：${actionableFact.summary}`);
    }

    const ordinaryTarget =
      !hasMode(threat, 'own-slam') &&
      !hasMode(threat, 'partner-slam') &&
      !hasMode(threat, 'own-allred') &&
      !hasMode(threat, 'partner-allred');
    const middleRank = getRank(card);
    if (
      ordinaryTarget &&
      !lateGame &&
      !isScoringCard(card) &&
      middleRank >= 3 &&
      middleRank <= 8
    ) {
      reasons.push('常规局面优先领中间张：大牌留作控制，小牌留作安全跟牌/垫牌。');
    }
  } else {
    reasons.push(
      `本墩我方收墩概率约 ${percent(breakdown.ownTeamWinProbability)}，${
        breakdown.trickPoints > 0
          ? `可收下约 +${breakdown.trickPoints} 分`
          : breakdown.trickPoints < 0
            ? `当前墩值约 ${breakdown.trickPoints} 分`
            : '当前墩无计分牌'
      }。`,
    );
    if (
      partnerWinning &&
      !breakdown.candidateWins &&
      breakdown.partnerValue > 4
    ) {
      reasons.push(
        '搭档正在收全红/满贯：这一墩让给搭档，避免在花色后几轮把关键牌垫到自己手里。',
      );
    } else if (opponentWinning && !breakdown.candidateWins) {
      reasons.push('对手当前领先，优先垫出对团队风险最低的牌。');
    }

    const litByPig = knowledge.litBy[PIG];
    const ownSpades = knowledge.ownHand.filter((held) => getSuit(held) === 3);
    if (
      knowledge.currentTrick.leadSuit === 3 &&
      getSuit(card) === 3 &&
      card !== PIG &&
      getRank(card) >= 11 &&
      knowledge.litCards.includes(PIG) &&
      knowledge.keyCards.pig.remaining &&
      litByPig !== undefined &&
      litByPig !== obs.self &&
      litByPig !== obs.partner &&
      ownSpades.length <= 4 &&
      completedSuitTricks(obs, 3) === 0 &&
      !hasMode(threat, 'own-slam') &&
      !hasMode(threat, 'partner-slam')
    ) {
      reasons.push(
        '敌方亮猪且自己黑桃不长：第一轮黑桃就用 ♠K/♠A 跑掉猪圈，避免之后被迫收 ♠Q。',
      );
    }

    if (ordinaryMiddleFollowValue(card, obs, knowledge, threat) > 0) {
      reasons.push(
        '跟牌先出中间张：保留 K/A 控制张和 2 作为后续安全张，也避免跟 2 被误读为该花色只剩最后一张。',
      );
    }

    // 搭档的变压器交接请求：只解释当前墩里明确出现的 ♣A/♣K 或 ♣10。
    if (
      leadPlay &&
      leadPlay.position === obs.partner &&
      getSuit(leadPlay.card) === 0
    ) {
      const leadRank = getRank(leadPlay.card);
      if (
        signals.partnerClubControlSignal &&
        (leadRank === 12 || leadRank === 11) &&
        card === TRANSFORMER
      ) {
        reasons.push('搭档用 ♣A/♣K/♣Q 表示可以接变压器，跟 ♣10 把变压器交给搭档。');
      }
      if (
        signals.partnerTransformerGiveawaySignal &&
        leadPlay.card === TRANSFORMER &&
        getSuit(card) === 0 &&
        getRank(card) > getRank(TRANSFORMER)
      ) {
        reasons.push('搭档领 ♣10 请求接走变压器，用更大的梅花接手，避免留在搭档的负分小计里。');
      }
    }
  }

  if (card === PIG) {
    reasons.push('猪♠Q 优先脱手：留在手里容易被逼收下 -100（亮猪 -200）。');
  } else if (card === SHEEP) {
    reasons.push('羊♦J 是正分目标，按当前局面决定争夺还是保留控制。');
  } else if (card === TRANSFORMER) {
    reasons.push('变压器♣10 的收益取决于收牌者小计，避免把它送进己方正分小计。');
  } else if (card === HEART_A) {
    reasons.push('♥A 负分较重，优先按“垫给安全同伴/及早封顶”的路线处理。');
  }

  if (breakdown.futureValue > 0.5) {
    reasons.push('残局路线加分：这张牌能把下一墩的主动权留在己方。');
  } else if (breakdown.futureValue < -0.5) {
    reasons.push('残局路线减分：这张牌可能浪费控制张或把主动权交给对手。');
  }

  if (breakdown.retentionValue > 0.5) {
    reasons.push('符合残局留牌原则：保留高价值控制张，先出风险较低的小牌。');
  } else if (breakdown.retentionValue < -0.5) {
    reasons.push('符合残局脱手原则：优先把高风险大牌打出去，避免最后被逼收下。');
  }

  if (breakdown.heartAValue > 5) {
    reasons.push('♥A 处置收益明显，尽早脱手可封顶负分并剥夺对手的 ♥A。');
  }

  if (breakdown.partnerValue > 4) {
    reasons.push('与搭档配合：把红桃/关键牌喂给正在收全红或满贯的搭档。');
  }

  if (breakdown.contextValue > 4 || breakdown.contextValue < -4) {
    reasons.push(
      breakdown.contextValue > 0
        ? '分数情境有利：当前小分/猪头差支持主动争分。'
        : '分数情境偏防守：当前小分/猪头差要求降低方差。',
    );
  }

  if (breakdown.safetyValue > 6) {
    reasons.push('安全张优先：减少被对手压住或利用的风险。');
  } else if (breakdown.safetyValue < -6) {
    reasons.push('这张牌有一定风险，但在当前威胁模式下属于必要代价。');
  }

  return reasons;
}

/**
 * 搭档是否正在冲全红。
 *
 * `pAllRed` 在自己握着 ♥K 这类大牌时会被边际概率压成 0，所以同时看
 * 搭档已经收下的红桃进度；只有其他家尚未收红桃时全红才仍然成立。
 */
function partnerCollectingAllRed(
  obs: PlayObservation,
  threat: ThreatModel,
): boolean {
  return allRedPressure(threat, obs.partner) >= 0.25;
}

/**
 * 汇总一张候选牌的推荐理由。
 *
 * 顺序固定为“主要矛盾 → 残局路线 → 牌张自身 → 威胁模式”，
 * 与 `recommendPlay` 的历史输出保持一致。
 */
function assembleCandidateReasons(
  obs: PlayObservation,
  knowledge: PublicKnowledge,
  threat: ThreatModel,
  breakdown: CandidateBreakdown,
  lateGame: boolean,
  concern: PrincipalConcern,
  endgame: ReturnType<typeof readEndgame>,
  facts: KeyCardFacts,
): string[] {
  // 主要矛盾放在推荐理由最前面，避免多个并行加分项互相抵消后说不清主线。
  // 残局再补一条唯一行动路线，说明这一手是“脱手”还是“牺牲”。
  const reasons = [PRINCIPAL_CONCERN_REASONS[concern]];
  if (endgame.lateGame && endgame.intent !== 'normal') {
    reasons.push(ENDGAME_INTENT_REASONS[endgame.intent]);
  }
  reasons.push(...cardSpecificReasons(obs, knowledge, threat, breakdown, lateGame, facts));

  // 搭档正在冲全红时，红桃对他是正分材料，不能再提示“保护变压器、
  // 避免把红桃送进搭档收牌区”这种反向建议。
  const modes = partnerCollectingAllRed(obs, threat)
    ? threat.modes.filter((mode) => mode !== 'protect-transformer')
    : threat.modes;
  // 当前威胁模式只取优先级最高的两条，避免说明过长。
  for (const mode of modes.slice(0, 2)) {
    const reason = MODE_REASONS[mode];
    if (reason) reasons.push(reason);
  }

  return [...new Set(reasons)].slice(0, 5);
}

/** 把候选评分转换为相对推荐概率；仅用于归档/复盘展示，不是校准胜率。 */
function scoreSoftmax(scores: readonly number[], temperature: number): number[] {
  if (scores.length === 0) return [];
  const safeTemperature = Math.max(1e-6, temperature);
  const max = Math.max(...scores);
  const weights = scores.map((score) => Math.exp((score - max) / safeTemperature));
  const sum = weights.reduce((total, value) => total + value, 0);
  if (!Number.isFinite(sum) || sum <= 0) {
    return scores.map(() => 1 / scores.length);
  }
  return weights.map((value) => value / sum);
}

/**
 * 分析一个出牌决策点的全部合法候选：评审分、相对推荐概率、逐张理由和牌情。
 *
 * `recommendPlay` 只需要首选牌；归档、复盘和训练数据集需要全部候选，因此单独
 * 提供该函数。所有概率仍只来自公开观察，不读取隐藏手牌。
 */
export function analyzePlayDecision(
  obs: PlayObservation,
  options: AnalyzePlayDecisionOptions = {},
): PlayDecisionAnalysis {
  if (obs.legalCards.length === 0) throw new Error('没有合法出牌');

  const knowledge = options.knowledge ?? buildPublicKnowledge(obs);
  const threat = options.threat ?? estimateThreats(obs, knowledge);
  const insight = options.insight ?? buildSeatInsight(obs, knowledge, threat);
  const ranked = rankCandidates(obs, knowledge, threat, options.weights);
  const preferred =
    options.preferredCard !== undefined && obs.legalCards.includes(options.preferredCard)
      ? ranked.find((item) => item.card === options.preferredCard) ?? ranked[0]
      : ranked[0];
  const lateGame = obs.ownHand.length <= 5 || knowledge.tricksRemaining <= 5;
  const partnerAllRed = partnerCollectingAllRed(obs, threat);
  const baseConcern = principalConcern(threat);
  // 搭档已经收过一圈红桃时，全红路线应排在保护变压器、控羊、躲猪等
  // 局部目标之前；只有更紧急的破敌路线/己方满贯才保留原主线。
  const partnerAllRedOutranks =
    baseConcern !== 'break-opp-slam' &&
    baseConcern !== 'break-opp-allred' &&
    baseConcern !== 'own-slam' &&
    baseConcern !== 'partner-slam' &&
    baseConcern !== 'own-allred';
  const concern =
    partnerAllRed && partnerAllRedOutranks ? 'partner-allred' : baseConcern;
  const displayModes = partnerAllRed
    ? threat.modes.filter((mode) => mode !== 'protect-transformer')
    : threat.modes;
  const endgame = readEndgame(obs, knowledge, threat);
  const temperature = options.temperature ?? ANALYSIS_PROBABILITY_TEMPERATURE;
  const probabilities = scoreSoftmax(
    ranked.map((item) => item.total),
    temperature,
  );

  const candidates: PlayCandidateExplanation[] = ranked.map((breakdown, index) => ({
    card: breakdown.card,
    label: cardLabel(breakdown.card),
    rank: index + 1,
    score: breakdown.total,
    gap: Math.max(0, ranked[0].total - breakdown.total),
    selectionProbability: probabilities[index] ?? 0,
    chosen: breakdown.card === preferred.card,
    reasons: assembleCandidateReasons(
      obs,
      knowledge,
      threat,
      breakdown,
      lateGame,
      concern,
      endgame,
      insight.facts,
    ),
    breakdown,
  }));

  const inference = buildInference(
    obs,
    knowledge,
    threat,
    preferred,
    insight.facts,
    insight.intents,
  );
  const topConcern = insight.contradictions.find((item) => item.active);
  const inferenceWithConcern = topConcern
    ? `${inference}；主要矛盾：${topConcern.title}；最坏后果：${topConcern.worstCase}`
    : inference;

  return {
    candidates,
    topCard: ranked[0].card,
    topLabel: cardLabel(ranked[0].card),
    temperature,
    probabilityMethod: `softmax(score/${temperature})`,
    principalConcern: concern,
    inference: inferenceWithConcern,
    modes: [...displayModes],
    insight,
  };
}

/** 由概率评分与公开推断生成中文推荐说明。 */
export function recommendPlay(
  obs: PlayObservation,
  options: RecommendPlayOptions = {},
): PlayRecommendation {
  if (obs.legalCards.length === 0) throw new Error('没有合法出牌');

  const knowledge = buildPublicKnowledge(obs);
  const threat = estimateThreats(obs, knowledge);
  const insight = buildSeatInsight(obs, knowledge, threat);
  const ranked = rankCandidates(obs, knowledge, threat, options.weights);
  const preferred =
    options.preferredCard !== undefined && obs.legalCards.includes(options.preferredCard)
      ? ranked.find((item) => item.card === options.preferredCard) ?? ranked[0]
      : ranked[0];
  const lateGame = obs.ownHand.length <= 5 || knowledge.tricksRemaining <= 5;
  const partnerAllRed = partnerCollectingAllRed(obs, threat);
  const baseConcern = principalConcern(threat);
  // 搭档已经收过一圈红桃时，全红路线应排在保护变压器、控羊、躲猪等
  // 局部目标之前；只有更紧急的破敌路线/己方满贯才保留原主线。
  const partnerAllRedOutranks =
    baseConcern !== 'break-opp-slam' &&
    baseConcern !== 'break-opp-allred' &&
    baseConcern !== 'own-slam' &&
    baseConcern !== 'partner-slam' &&
    baseConcern !== 'own-allred';
  const concern =
    partnerAllRed && partnerAllRedOutranks ? 'partner-allred' : baseConcern;
  const displayModes = partnerAllRed
    ? threat.modes.filter((mode) => mode !== 'protect-transformer')
    : threat.modes;
  const endgame = readEndgame(obs, knowledge, threat);
  const reasons = assembleCandidateReasons(
    obs,
    knowledge,
    threat,
    preferred,
    lateGame,
    concern,
    endgame,
    insight.facts,
  );
  const title = `推荐出 ${cardLabel(preferred.card)}`;
  const inference = buildInference(
    obs,
    knowledge,
    threat,
    preferred,
    insight.facts,
    insight.intents,
  );
  const topConcern = insight.contradictions.find((item) => item.active);
  const inferenceWithConcern = topConcern
    ? `${inference}；主要矛盾：${topConcern.title}；最坏后果：${topConcern.worstCase}`
    : inference;

  return {
    card: preferred.card,
    title,
    reasons,
    inference: inferenceWithConcern,
    breakdown: preferred,
    alternatives: ranked
      .filter((item) => item.card !== preferred.card)
      .slice(0, 2)
      .map((item) => ({
        card: item.card,
        gap: Math.max(0, preferred.total - item.total),
      })),
    modes: [...displayModes],
    principalConcern: concern,
    insight,
  };
}
