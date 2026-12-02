import { computed, reactive, ref, shallowRef, watch } from 'vue';
import { defineStore } from 'pinia';
import { KEY_CARDS, PIG, SPADE_3, cardBasePoints, cardLabel, getRank, getSuit, isKeyCard } from '../models/card';
import {
  ALL_POSITIONS,
  DEAL_ORDER,
  DEFAULT_CONFIG,
  formatSigned,
  normalizeCountdownSeconds,
  otherTeam,
  resultText,
  seatName,
  teamName,
  teamOf,
  type AuditInfo,
  type CardPlay,
  type DealRecord,
  type DealScore,
  type DealState,
  type DecisionSource,
  type CandidateScore,
  type GameConfig,
  type GameEvent,
  type GameEventType,
  type MatchFormat,
  type MatchState,
  type Phase,
  type Position,
  type RoundRecord,
  type RoundState,
  type Team,
  type Trick,
} from '../models/game';
import { dealWithSeed, findCardHolder } from '../core/deck';
import { randomSeed } from '../core/rng';
import {
  determineTrickWinner,
  evaluateDealConclusion,
  evaluateDealLimit,
  evaluatePigHeads,
  getLegalCards,
  pickTimeoutCard,
  remainingCards,
  resolveMatch,
  sortHand,
  trickBasePoints,
  type DealConclusion,
} from '../core/rules';
import { scoreDeal } from '../core/scoring';
import {
  chooseLights,
  choosePlayWithTrace,
  lightSamplingSalt,
  recommendPlay,
  type PlayRecommendation,
} from '../core/ai';
import { buildPlayObservation, type PlayObservation } from '../core/aiObservation';
import { searchBestPlay, type SearchPlayResult } from '../core/search';
import {
  buildSeatInsight,
  type SeatInsight,
  type SeatInsightSnapshot,
} from '../core/aiInsight';
import {
  activateLightRule,
  getActiveLightRule,
  lightRuleRuntime,
  resetLightRuleRegistry,
  serializeLightRule,
} from '../rules/lightRuleRegistry';
import type { LightRuleConfig } from '../rules/lightRuleConfig';
import { PLAY_POLICY_VERSION } from '../core/playParams';
import {
  buildDecisionDataset,
  buildMatchArchive,
  exportMatchArchiveJson as serializeMatchArchive,
  parseMatchArchive,
  regenerateDerived,
  sliceMatchArchive,
  type DeriveMatchArchiveOptions,
} from '../core/matchArchive';
import type {
  ArchiveCaptureLevel,
  ArchiveDecisionSample,
  ArchiveScope,
  MatchArchive,
} from '../models/archive';
import { cancelCountdownSpeech, isFinalCountdown, speakCountdown } from '../core/countdown';
import type {
  ClientMessage,
  GameView,
  RoomView,
  SeatKind,
  SeatView,
} from '../network/protocol';
import {
  adviseLights,
  advisePlays,
  blendLightRecommendation,
  buildScoreSituation,
  exportPersonalLibraryJson,
  importPersonalLibraryJson,
  loadPersonalLibrary,
  normalizePersonalLibrary,
  personalPlayBonus,
  savePersonalLibrary,
  summarizeLibrary,
  type PersonalLibraryState,
  type ScoreSituation,
} from '../learning/personalExemplars';

/** 发牌动画每张牌的间隔 */
const DEAL_TICK_MS = 24;
/** 亮牌揭晓展示时长 */
const REVEAL_MS = 2300;
/** 四张牌全部打出后，墩面完整展示的总时长（含赢家高亮） */
const TRICK_DISPLAY_MS = 2000;
/** 墩面展示的后半段：赢家高亮时长 */
const TRICK_WINNER_HOLD_MS = 620;
/** 四张牌先完整展示、再揭晓赢家的等待时长 */
const TRICK_PRE_WINNER_MS = TRICK_DISPLAY_MS - TRICK_WINNER_HOLD_MS;
/** 南家只剩唯一合法牌时，自动出牌前的短暂停留 */
const SINGLE_CARD_AUTO_MS = 300;
/** 快速收尾阶段：每张牌之间的出牌间隔 */
const FAST_PLAY_DELAY_MS = 500;
/** 快速收尾阶段：四家出完后，墩面完整展示的时长 */
const FAST_TRICK_DISPLAY_MS = 1000;

function emptyHands(): Record<Position, number[]> {
  return { S: [], E: [], N: [], W: [] };
}

function cloneHands(hands: Record<Position, number[]>): Record<Position, number[]> {
  return { S: [...hands.S], E: [...hands.E], N: [...hands.N], W: [...hands.W] };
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

function newMatchState(format: MatchFormat, seed: number): MatchState {
  return {
    format,
    totalPigHeads: { A: 0, B: 0 },
    rounds: [],
    winner: null,
    reason: '',
    finished: false,
    seed,
  };
}

function newRoundState(number: number, isExtra: boolean): RoundState {
  return {
    number,
    isExtra,
    smallScores: { A: 0, B: 0 },
    newPigHeads: { A: 0, B: 0 },
    dealsPlayed: 0,
    lastPigCollector: null,
    result: null,
  };
}

export type RecordTab = 'events' | 'replay' | 'archive';

/** 南家悔牌快照：只保存可序列化的牌局/本局状态，不包含其他玩家隐藏手牌之外的新信息。 */
interface HumanUndoSnapshot {
  deal: DealState;
  round: RoundState;
  phase: Phase;
  dealHistoryLength: number;
  fastPlay: boolean;
  earlyConclusion: DealConclusion | null;
  remainingRevealed: boolean;
  message: string;
  humanLightSelection: number[];
  dealResultDismissed: boolean;
  eventsLength: number;
}

function clonePlain<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}

export const useGameStore = defineStore('gongzhu', () => {
  const phase = ref<Phase>('idle');
  const config = reactive<GameConfig>({ ...DEFAULT_CONFIG });
  const match = reactive<MatchState>(newMatchState(DEFAULT_CONFIG.format, 0));
  const round = reactive<RoundState>(newRoundState(1, false));
  const deal = ref<DealState | null>(null);

  const message = ref('选择赛制，开始对局');
  const isAiThinking = ref(false);
  const settling = ref(false);
  /** 结算页可被关闭；关闭后主页面仍保留“下一副”入口 */
  const dealResultDismissed = ref(false);
  /** 对局记录/复盘弹窗；可由结算页、盘终页或顶栏打开 */
  const recordVisible = ref(false);
  const recordDealIndex = ref<number | null>(null);
  const recordTab = ref<RecordTab>('events');
  /** 个人亮牌/出牌范例库：只服务于南家（操作者本人）的推荐融合。 */
  const personalLibrary = ref<PersonalLibraryState>(loadPersonalLibrary());
  const personalLibraryVisible = ref(false);
  const personalLibraryMessage = ref('');
  const autoPilot = ref(false);
  const dealProgress = ref(0);
  const countdown = ref(0);
  const lightCountdown = ref(0);
  const humanLightSelection = ref<number[]>([]);
  const hintCard = ref<number | null>(null);
  const auditInfo = ref<AuditInfo | null>(null);
  const events = ref<GameEvent[]>([]);
  const dealHistory = ref<DealRecord[]>([]);
  /** 导入的牌例归档：只做离线分析，不改变当前对局状态。 */
  const importedArchive = shallowRef<MatchArchive | null>(null);
  const importedArchiveMessage = ref('');
  /**
   * 牌情分析：每个座位只基于自己的手牌 + 公开信息计算，互不读取隐藏手牌。
   * `seatInsights` 保存当前最新一份，`insightSnapshots` 保存每墩结束时的历史，
   * 供 AI 与复盘/调试使用。
   */
  const situationVisible = ref(false);
  const seatInsights = shallowRef<Partial<Record<Position, SeatInsight>>>({});
  const insightSnapshots = ref<SeatInsightSnapshot[]>([]);
  const insightRevision = ref(0);
  const insightCache = new Map<string, SeatInsight>();
  /**
   * 深度推演（PIMC）：只在玩家主动点击时运行，默认不参与实时推荐。
   * 结果用当前决策点指纹绑定，出牌或悔牌后自动失效，避免展示过期候选。
   */
  const deepSearchRunning = ref(false);
  const deepSearchNonce = ref(0);
  const deepSearchState = shallowRef<{ key: string; result: SearchPlayResult } | null>(null);
  /** 快速收尾时，是否亮开所有人的剩余手牌 */
  const remainingRevealed = ref(false);
  /** 本副进入快速收尾的判定结果（用于提示与测试） */
  const earlyConclusion = ref<DealConclusion | null>(null);
  /** 是否进入快速收尾：四家按 0.5 秒间隔自动出牌，直到 13 墩完成。 */
  const fastPlay = ref(false);
  /** 悔牌栈：每次南家主动出牌前保存一份快照。 */
  const humanUndoStack = shallowRef<HumanUndoSnapshot[]>([]);
  /** 本副出牌阶段开始时的快照，用于把悔牌一路回退到本副最初状态。 */
  const dealStartSnapshot = shallowRef<HumanUndoSnapshot | null>(null);
  /** 本副是否已经出现过南家主动出牌；没有主动出牌时不允许悔牌。 */
  const humanPlayedThisDeal = ref(false);
  /** 南家第一次主动出牌前是否已有其他座位出牌（通常是 AI 领出）。 */
  const humanFirstPlayHadPriorPlays = ref(false);
  /**
   * 各座位是否由真人操作。
   * 当前交互只接入南家真人；这里保留完整座位信息，供悔牌权限判断与后续座位配置复用。
   */
  const humanSeats = ref<Record<Position, boolean>>({ S: true, E: false, N: false, W: false });
  let eventSeq = 0;

  /* ------------------------------------------------------------------ *
   * 联机状态
   * ------------------------------------------------------------------ */

  /** 本地操作者所在的服务器座位；单机模式固定为南家。 */
  const mySeat = ref<Position>('S');
  const networkMode = ref(false);
  const networkRoomId = ref<string | null>(null);
  const networkIsOwner = ref(false);
  const networkSeats = ref<Record<Position, SeatView | null>>({
    S: null,
    E: null,
    N: null,
    W: null,
  });
  const networkSeatKinds = ref<Record<Position, SeatKind>>({
    S: 'ai',
    E: 'ai',
    N: 'ai',
    W: 'ai',
  });
  const networkCanAct = ref(false);
  const networkLegalCards = ref<number[]>([]);
  const networkDeadline = ref<number | null>(null);
  const networkHandSizes = ref<Record<Position, number>>({ S: 0, E: 0, N: 0, W: 0 });
  const networkUserId = ref<string | null>(null);
  const networkSeated = ref(false);
  let networkSend: ((message: ClientMessage) => boolean) | null = null;
  let networkActionSeq = 0;

  function nextActionId(): string {
    networkActionSeq += 1;
    return `a${Date.now().toString(36)}-${networkActionSeq}`;
  }

  /** 记录审计事件；亮牌提交时只记录提交状态，揭晓后才可写入具体牌种。 */
  function logEvent(
    type: GameEventType,
    detail: string,
    extra: {
      position?: Position;
      card?: number;
      source?: DecisionSource;
      policyVersion?: string;
      lightRuleVersion?: string;
      candidates?: CandidateScore[];
    } = {},
  ): void {
    eventSeq += 1;
    events.value.push({
      seq: eventSeq,
      at: new Date().toISOString(),
      type,
      roundNumber: round.number,
      dealIndex: deal.value?.index ?? null,
      ...extra,
      detail,
    });
  }

  /* ------------------------------------------------------------------ *
   * 定时器管理
   * ------------------------------------------------------------------ */

  let dealTimer: ReturnType<typeof setInterval> | null = null;
  let dealFinishTimer: ReturnType<typeof setTimeout> | null = null;
  let lightCountdownTimer: ReturnType<typeof setInterval> | null = null;
  let playCountdownTimer: ReturnType<typeof setInterval> | null = null;
  let revealTimer: ReturnType<typeof setTimeout> | null = null;
  let aiTimer: ReturnType<typeof setTimeout> | null = null;
  let singleCardTimer: ReturnType<typeof setTimeout> | null = null;
  let trickTimer: ReturnType<typeof setTimeout> | null = null;
  let concludeTimer: ReturnType<typeof setTimeout> | null = null;
  let fastTimer: ReturnType<typeof setTimeout> | null = null;
  let lightFinishTimer: ReturnType<typeof setTimeout> | null = null;
  let lightAiTimers: ReturnType<typeof setTimeout>[] = [];

  function clearDealTimer(): void {
    if (dealTimer !== null) clearInterval(dealTimer);
    dealTimer = null;
    if (dealFinishTimer !== null) clearTimeout(dealFinishTimer);
    dealFinishTimer = null;
  }

  function clearLightCountdown(): void {
    if (lightCountdownTimer !== null) clearInterval(lightCountdownTimer);
    lightCountdownTimer = null;
    cancelCountdownSpeech();
  }

  function clearPlayCountdown(): void {
    if (playCountdownTimer !== null) clearInterval(playCountdownTimer);
    playCountdownTimer = null;
    cancelCountdownSpeech();
  }

  function clearAiTimer(): void {
    if (aiTimer !== null) clearTimeout(aiTimer);
    aiTimer = null;
  }

  function clearSingleCardTimer(): void {
    if (singleCardTimer !== null) clearTimeout(singleCardTimer);
    singleCardTimer = null;
  }

  function clearTrickTimer(): void {
    if (trickTimer !== null) clearTimeout(trickTimer);
    trickTimer = null;
  }

  function clearConcludeTimer(): void {
    if (concludeTimer !== null) clearTimeout(concludeTimer);
    concludeTimer = null;
  }

  function clearFastTimer(): void {
    if (fastTimer !== null) clearTimeout(fastTimer);
    fastTimer = null;
  }

  function clearLightTimers(): void {
    clearLightCountdown();
    if (lightFinishTimer !== null) clearTimeout(lightFinishTimer);
    lightFinishTimer = null;
    for (const timer of lightAiTimers) clearTimeout(timer);
    lightAiTimers = [];
  }

  function clearAllTimers(): void {
    clearDealTimer();
    clearLightTimers();
    clearPlayCountdown();
    clearAiTimer();
    clearSingleCardTimer();
    clearTrickTimer();
    clearConcludeTimer();
    clearFastTimer();
    if (revealTimer !== null) clearTimeout(revealTimer);
    revealTimer = null;
  }

  /** 采集当前完整牌局快照；没有牌局时返回 null。 */
  function captureUndoSnapshot(): HumanUndoSnapshot | null {
    const current = deal.value;
    if (!current) return null;
    return {
      deal: clonePlain(current),
      round: clonePlain(round),
      phase: phase.value,
      dealHistoryLength: dealHistory.value.length,
      fastPlay: fastPlay.value,
      earlyConclusion: earlyConclusion.value ? clonePlain(earlyConclusion.value) : null,
      remainingRevealed: remainingRevealed.value,
      message: message.value,
      humanLightSelection: [...humanLightSelection.value],
      dealResultDismissed: dealResultDismissed.value,
      eventsLength: events.value.length,
    };
  }

  /** 在南家主动出牌前保存完整牌局快照，用于悔牌回到该决策点。 */
  function pushHumanUndoSnapshot(): void {
    const snapshot = captureUndoSnapshot();
    if (!snapshot) return;
    humanUndoStack.value = [...humanUndoStack.value, snapshot];
  }

  /** 清空本副悔牌历史；换副、重开或返回首页时调用。 */
  function resetUndoHistory(): void {
    humanUndoStack.value = [];
    dealStartSnapshot.value = null;
    humanPlayedThisDeal.value = false;
    humanFirstPlayHadPriorPlays.value = false;
  }

  /* ------------------------------------------------------------------ *
   * 计算属性
   * ------------------------------------------------------------------ */

  const isAiSeat = (pos: Position): boolean => {
    if (networkMode.value) {
      const seat = networkSeats.value[pos];
      // 断线真人由服务端临时托管，展示上按 AI 处理。
      return !seat || seat.kind !== 'human' || !seat.connected;
    }
    return pos !== mySeat.value || autoPilot.value;
  };

  /** 该座位当前是否由真人操作（本机托管时视为 AI）。 */
  function isHumanSeat(pos: Position): boolean {
    if (networkMode.value) {
      const seat = networkSeats.value[pos];
      return !!seat && seat.kind === 'human' && seat.connected;
    }
    if (pos === mySeat.value && autoPilot.value) return false;
    return humanSeats.value[pos];
  }

  /** 敌方座位中是否有真人；任意敌方为真人时不支持悔牌。 */
  const enemyHasHuman = computed(() =>
    ALL_POSITIONS.some((pos) => teamOf(pos) !== teamOf(mySeat.value) && isHumanSeat(pos)),
  );

  /** 当前可回退的步数：每次南家主动出牌算一步，必要时再加“回到本副开始”一步。 */
  const undoStepsRemaining = computed(() => {
    const canRewindToDealStart =
      humanPlayedThisDeal.value &&
      humanFirstPlayHadPriorPlays.value &&
      dealStartSnapshot.value !== null;
    return humanUndoStack.value.length + (canRewindToDealStart ? 1 : 0);
  });

  const humanSubmittedLight = computed(
    () => deal.value?.submitted[mySeat.value] ?? false,
  );
  const canHumanPlay = computed(() => {
    if (networkMode.value) {
      return phase.value === 'playing' && !settling.value && networkCanAct.value;
    }
    return (
      phase.value === 'playing' &&
      !settling.value &&
      !!deal.value &&
      deal.value.nextPlayer === mySeat.value &&
      !isAiSeat(mySeat.value)
    );
  });

  const legalCards = computed<number[]>(() => {
    if (networkMode.value) return networkCanAct.value ? networkLegalCards.value : [];
    if (phase.value !== 'playing' || settling.value || !deal.value) return [];
    return legalCardsFor(deal.value.nextPlayer);
  });

  const isHumanTurn = computed(() => {
    if (networkMode.value) {
      return phase.value === 'playing' && !settling.value && networkCanAct.value;
    }
    return (
      phase.value === 'playing' &&
      !settling.value &&
      deal.value?.nextPlayer === mySeat.value &&
      !isAiSeat(mySeat.value)
    );
  });

  /** 亮牌读秒：只在本人仍需提交且剩余时间进入最后读秒区间时显示 */
  const lightCountdownVisible = computed(() => {
    const current = deal.value;
    return (
      phase.value === 'lighting' &&
      config.lightSeconds > 0 &&
      isFinalCountdown(lightCountdown.value) &&
      !!current &&
      !current.submitted[mySeat.value] &&
      !isAiSeat(mySeat.value) &&
      current.hands[mySeat.value].some((card) => isKeyCard(card))
    );
  });

  /** 出牌读秒：只在轮到南家且剩余时间进入最后读秒区间时显示 */
  const playCountdownVisible = computed(
    () =>
      phase.value === 'playing' &&
      config.playSeconds > 0 &&
      isFinalCountdown(countdown.value) &&
      isHumanTurn.value,
  );

  /**
   * 指定座位的出牌读秒。
   * 自己的读秒显示在推荐牌上；其他座位的读秒显示在中间牌背上。
   */
  function playCountdownFor(pos: Position): number | null {
    const current = deal.value;
    if (!current || phase.value !== 'playing' || settling.value) return null;
    if (config.playSeconds <= 0 || !isFinalCountdown(countdown.value)) return null;
    return current.nextPlayer === pos ? countdown.value : null;
  }

  const dealResultVisible = computed(() => phase.value === 'scoring' && !!deal.value?.score);
  /** 结算弹窗是否展开：关闭后仍可再次打开 */
  const dealResultOpen = computed(() => dealResultVisible.value && !dealResultDismissed.value);
  const matchResultVisible = computed(() => phase.value === 'matchEnd');
  const roundEnded = computed(() => round.result !== null);

  const currentTrick = computed(() => deal.value?.currentTrick ?? null);
  const allLit = computed(() => deal.value?.litCards ?? []);

  const teamScores = computed(() => round.smallScores);

  /** 已提交亮牌的家数（只公开提交进度，不公开各家的亮牌内容） */
  const submittedSeatCount = computed(() => {
    if (!deal.value) return 0;
    return ALL_POSITIONS.filter((pos) => deal.value!.submitted[pos]).length;
  });

  /**
   * 当前已公开的亮牌：只包含揭晓后的牌。
   * 亮牌阶段四家全部提交前，任何座位的提交内容都不得进入 AI 或界面。
   */
  function publiclyLitCards(current: DealState): number[] {
    return [...current.litCards];
  }

  /** 当前局面的分数情境，供个人范例匹配使用。 */
  function scoreSituationFor(team: Team): ScoreSituation | null {
    const current = deal.value;
    if (!current) return null;
    return buildScoreSituation({ team, round, match, deal: current, config });
  }

  function persistPersonalLibrary(): void {
    personalLibrary.value = normalizePersonalLibrary({
      ...personalLibrary.value,
      updatedAt: new Date().toISOString(),
    });
    savePersonalLibrary(personalLibrary.value);
  }

  /** 本人亮牌的个人范例建议；其他座位或托管时不参与。 */
  function personalLightAdviceFor(
    pos: Position,
    ruleCards: number[],
  ): ReturnType<typeof adviseLights> {
    if (pos !== mySeat.value || isAiSeat(mySeat.value)) return null;
    const current = deal.value;
    if (!current) return null;
    const score = scoreSituationFor(teamOf(mySeat.value));
    if (!score) return null;
    return adviseLights(
      {
        ownerSeat: mySeat.value,
        hand: current.hands[mySeat.value],
        score,
        ruleRecommended: ruleCards,
        ruleVersion: getActiveLightRule().meta.version,
      },
      personalLibrary.value.lights,
      personalLibrary.value.settings,
    );
  }

  /** 本人出牌的个人范例建议；其他座位或托管时不参与。 */
  function personalPlayAdviceFor(
    observation: PlayObservation,
  ): ReturnType<typeof advisePlays> {
    if (observation.self !== mySeat.value || isAiSeat(mySeat.value)) return null;
    const score = scoreSituationFor(teamOf(mySeat.value));
    if (!score) return null;
    return advisePlays(
      { ownerSeat: mySeat.value, observation, score },
      personalLibrary.value.plays,
      personalLibrary.value.settings,
    );
  }

  /**
   * 按当前激活的亮牌规则（可热插拔）计算某座位的推荐亮牌。
   * 规则引擎只使用该座位手牌与公开信息。
   */
  function recommendLightsFor(pos: Position): number[] {
    const current = deal.value;
    if (!current) return [];
    const ruleCards = ruleLightsFor(pos);
    if (pos !== mySeat.value || isAiSeat(mySeat.value)) return ruleCards;
    const advice = personalLightAdviceFor(pos, ruleCards);
    if (!advice) return ruleCards;
    return blendLightRecommendation(
      ruleCards,
      advice,
      current.hands[mySeat.value],
      personalLibrary.value.settings.lightInfluence,
    );
  }

  /** 管理员热更新规则后，立即刷新本人尚未提交的推荐亮牌。 */
  function refreshHumanLightRecommendation(): void {
    const current = deal.value;
    if (
      !current ||
      phase.value !== 'lighting' ||
      current.submitted[mySeat.value] ||
      isAiSeat(mySeat.value)
    ) {
      return;
    }
    humanLightSelection.value = recommendLightsFor(mySeat.value);
  }

  /** 发牌动画中每个座位已经收到的牌数 */
  function dealtCount(pos: Position): number {
    const index = DEAL_ORDER.indexOf(pos);
    const progress = dealProgress.value;
    return Math.max(0, Math.min(13, Math.floor((progress + 3 - index) / 4)));
  }

  /** 界面展示用手牌：发牌阶段按进度逐步显示，其他阶段显示真实手牌 */
  function visibleHand(pos: Position): number[] {
    const current = deal.value;
    if (!current) return [];
    if (networkMode.value && pos !== mySeat.value) {
      // 联机模式下其他座位的手牌不下发，只按手牌数量生成牌背占位。
      const size = networkHandSizes.value[pos] ?? 0;
      return Array.from({ length: size }, (_, index) => -1 - index);
    }
    if (phase.value === 'dealing') return current.hands[pos].slice(0, dealtCount(pos));
    return current.hands[pos];
  }

  function legalCardsFor(pos: Position): number[] {
    const current = deal.value;
    if (!current) return [];
    const leadSuit = current.currentTrick.plays.length
      ? getSuit(current.currentTrick.plays[0].card)
      : null;
    return getLegalCards({
      hand: current.hands[pos],
      leadSuit,
      isFirstLedSuit: current.currentTrick.isFirstLed,
      litCards: current.litCards,
      suitStatus: current.firstLedSuitStatus,
    });
  }

  /** 构造只含公开信息的出牌观察，供概率出牌 AI 使用。 */
  function playObservationFor(pos: Position, legal: number[]): PlayObservation {
    const current = deal.value;
    if (!current) throw new Error('当前没有进行中的牌局');
    return buildPlayObservation({
      deal: current,
      self: pos,
      round,
      match,
      config,
      legalCards: legal,
    });
  }

  /** 牌情分析的缓存键：同一公开局面 + 该座位手牌只计算一次。 */
  function insightCacheKey(pos: Position, includeGroups: boolean): string {
    const current = deal.value;
    if (!current) return '';
    const plays = current.currentTrick.plays
      .map((play) => `${play.position}:${play.card}`)
      .join(',');
    const collected = ALL_POSITIONS.map(
      (seat) => `${seat}:${current.collected[seat].join('.')}`,
    ).join(',');
    const scores = [
      round.number,
      round.dealsPlayed,
      round.smallScores.A,
      round.smallScores.B,
      match.totalPigHeads.A,
      match.totalPigHeads.B,
    ].join(',');
    return [
      current.index,
      current.seed,
      pos,
      includeGroups ? 'groups' : 'bare',
      current.tricks.length,
      plays,
      collected,
      current.litCards.join('.'),
      current.hands[pos].join('.'),
      scores,
    ].join('|');
  }

  /**
   * 计算某座位当前视角的牌情分析。
   *
   * 信息边界：只使用 `buildPlayObservation` 裁剪后的公开观察，绝不读取其他
   * 座位的手牌。该函数不写入响应式状态，供 UI 计算属性与“牌情”弹窗复用。
   * `includeGroups=false` 时跳过四组关键张的逐张概率，供只需要主要矛盾的
   * 轻量调用使用；出牌 AI 的同分裁决由 `choosePlay` 内部按需构造。
   */
  function seatInsightFor(pos: Position, includeGroups = true): SeatInsight | null {
    if (!deal.value) return null;
    const key = insightCacheKey(pos, includeGroups);
    if (!key) return null;
    const cached = insightCache.get(key);
    if (cached) return cached;

    const observation = playObservationFor(pos, legalCardsFor(pos));
    const insight = buildSeatInsight(observation, undefined, undefined, { includeGroups });
    if (insightCache.size > 512) insightCache.clear();
    insightCache.set(key, insight);
    return insight;
  }

  function bumpInsightRevision(): void {
    insightRevision.value += 1;
  }

  /**
   * 为四方分别计算并保存最新牌情。每墩结束时额外写入历史快照，供 AI 与
   * 复盘使用；平时只刷新最新一份，避免无谓开销。
   */
  function refreshSeatInsights(recordSnapshot = false): void {
    const current = deal.value;
    if (!current) {
      seatInsights.value = {};
      return;
    }
    const next: Partial<Record<Position, SeatInsight>> = {};
    const positions: Position[] = networkMode.value ? [mySeat.value] : ALL_POSITIONS;
    for (const pos of positions) {
      const insight = seatInsightFor(pos);
      if (insight) next[pos] = insight;
    }
    seatInsights.value = next;

    if (recordSnapshot) {
      const at = new Date().toISOString();
      const snapshots: SeatInsightSnapshot[] = [];
      for (const pos of positions) {
        const insight = next[pos];
        if (!insight) continue;
        snapshots.push({
          dealIndex: current.index,
          roundNumber: round.number,
          trickNumber: current.tricks.length,
          playsInTrick: current.currentTrick.plays.length,
          seat: pos,
          at,
          insight,
        });
      }
      insightSnapshots.value = [...insightSnapshots.value, ...snapshots].slice(-260);
    }
  }

  function openSituation(): void {
    refreshSeatInsights();
    situationVisible.value = true;
  }

  function setSituationVisible(visible: boolean): void {
    situationVisible.value = visible;
    if (visible) refreshSeatInsights();
  }

  /**
   * 当前决策点指纹。只包含公开信息与南家自己的手牌：
   * 出牌、悔牌或进入下一墩后，旧的深度推演结果会自动失效。
   */
  function deepSearchDecisionKey(pos: Position, legal: number[]): string {
    const current = deal.value;
    if (!current) return '';
    const played = current.currentTrick.plays
      .map((play) => `${play.position}:${play.card}`)
      .join(',');
    const collected = ALL_POSITIONS.map(
      (seat) => `${seat}:${current.collected[seat].join('.')}`,
    ).join(',');
    return [
      current.index,
      current.seed,
      current.tricks.length,
      played,
      collected,
      current.litCards.join('.'),
      current.hands[pos].join('.'),
      legal.join('.'),
      round.number,
      round.dealsPlayed,
      round.smallScores.A,
      round.smallScores.B,
      match.totalPigHeads.A,
      match.totalPigHeads.B,
    ].join('|');
  }

  /** 只有轮到真人南家且存在多个合法选择时，才允许运行深度推演。 */
  const canDeepSearch = computed(
    () => isHumanTurn.value && legalCards.value.length > 1 && !deepSearchRunning.value,
  );

  /** 与当前决策点匹配的深度推演结果；过期结果不展示。 */
  const deepSearch = computed<SearchPlayResult | null>(() => {
    const state = deepSearchState.value;
    if (!state || !isHumanTurn.value) return null;
    return state.key === deepSearchDecisionKey(mySeat.value, legalCards.value) ? state.result : null;
  });

  /**
   * 运行单步 PIMC 深度推演。
   *
   * 用快速策略筛出前排候选，再在若干“满足公开约束的隐藏手牌世界”中按默认策略
   * 推演到本副结束，按南家所在队本副小分的平均值排序。只读公开信息。
   */
  async function runDeepSearch(): Promise<SearchPlayResult | null> {
    if (!canDeepSearch.value) return null;
    const legal = [...legalCards.value];
    if (legal.length <= 1) return null;
    deepSearchRunning.value = true;
    deepSearchNonce.value += 1;
    const salt = deepSearchNonce.value;
    // 让 Vue 先渲染 loading，再执行同步搜索。
    await new Promise<void>((resolve) => setTimeout(resolve, 0));
    try {
      const observation = playObservationFor(mySeat.value, legal);
      const result = searchBestPlay(observation, {
        worlds: 6,
        candidateLimit: 5,
        salt,
      });
      deepSearchState.value = {
        key: deepSearchDecisionKey(mySeat.value, legal),
        result,
      };
      return result;
    } finally {
      deepSearchRunning.value = false;
    }
  }

  /** 把当前决策点的深度推演首选设为提示牌。 */
  function applyDeepSearchBest(): void {
    const result = deepSearch.value;
    const legal = legalCards.value;
    if (!result || !legal.includes(result.best)) return;
    hintCard.value = result.best;
    message.value = `深度推演建议出 ${cardLabel(result.best)}（仅辅助，可自由选择）`;
  }

  /** 本人视角的牌情分析（UI 展示用）。 */
  const situationInsight = computed<SeatInsight | null>(() => {
    insightRevision.value;
    if (!deal.value) return null;
    return seatInsightFor(mySeat.value);
  });

  /** 纯规则亮牌推荐。 */
  function ruleLightsFor(pos: Position): number[] {
    const current = deal.value;
    if (!current) return [];
    return chooseLights({
      hand: current.hands[pos],
      position: pos,
      teamSmallScore: round.smallScores[teamOf(pos)],
      opponentSmallScore: round.smallScores[otherTeam(teamOf(pos))],
      dealIndex: current.index,
      // 亮牌阶段只知道自己是否已提交，不知道其他家的数量或具体牌。
      litCount: current.submissions[pos].length,
      // 只传单向派生盐，避免 AI 输入携带可还原隐藏手牌的发牌种子。
      seed: lightSamplingSalt(current.seed, pos, current.index),
      litCards: publiclyLitCards(current),
      rule: getActiveLightRule(),
    });
  }

  /** 南家真人推荐/提示：概率团队策略 + 个人范例风格融合。 */
  function recommendPlayForHuman(
    observation: PlayObservation,
    preferredCard?: number,
  ): PlayRecommendation {
    const base = recommendPlay(observation, { preferredCard });
    const advice = personalPlayAdviceFor(observation);
    if (!advice || advice.card === null) return base;

    if (preferredCard !== undefined) {
      return { ...base, reasons: [...base.reasons, advice.reason].slice(0, 5) };
    }
    if (advice.card === base.card) {
      return { ...base, reasons: [advice.reason, ...base.reasons].slice(0, 5) };
    }

    const adjusted = recommendPlay(observation, { preferredCard: advice.card });
    const bonus =
      personalPlayBonus(advice, personalLibrary.value.settings.playInfluence)?.[advice.card] ?? 0;
    if (adjusted.breakdown.total + bonus >= base.breakdown.total) {
      return { ...adjusted, reasons: [advice.reason, ...adjusted.reasons].slice(0, 5) };
    }
    return advice.confidence >= 0.6
      ? { ...base, reasons: [...base.reasons, advice.reason].slice(0, 5) }
      : base;
  }

  /** 亮牌后每个座位亮出的牌 */
  function seatLitCards(pos: Position): number[] {
    const current = deal.value;
    if (!current || phase.value === 'lighting' || phase.value === 'dealing') return [];
    return current.litCards.filter((card) => current.litBy[card] === pos);
  }

  /** 已揭晓后每个座位亮出的牌数；亮牌阶段不公开数量，统一返回 0。 */
  function seatLightCount(pos: Position): number {
    const current = deal.value;
    if (!current || phase.value === 'lighting' || phase.value === 'dealing') return 0;
    return current.litCards.filter((card) => current.litBy[card] === pos).length;
  }

  /** 某座位当前已收牌的基础分（展示用，所有牌均为公开出牌） */
  function collectedBasePoints(pos: Position): number {
    const current = deal.value;
    if (!current) return 0;
    return current.collected[pos].reduce((sum, card) => sum + cardBasePoints(card), 0);
  }

  function seatStatus(pos: Position): string {
    const current = deal.value;
    if (!current) return '';
    if (phase.value === 'dealing') return dealtCount(pos) >= 13 ? '已发牌' : `发牌 ${dealtCount(pos)}/13`;
    if (phase.value === 'lighting') {
      // 四家全部提交前只公开“是否已提交”，不公开亮/不亮或张数。
      if (current.submitted[pos]) return '已提交';
      return isAiSeat(pos) ? '思考中…' : '待提交';
    }
    if (phase.value === 'revealing') {
      const count = seatLightCount(pos);
      return count > 0 ? `亮${count}张` : '未亮';
    }
    if (phase.value === 'playing') {
      if (settling.value && current.currentTrick.winner === pos) return '赢墩';
      if (current.nextPlayer === pos) return isAiSeat(pos) ? '思考中…' : '轮到你';
      return '等待';
    }
    if (phase.value === 'scoring') return '已结算';
    return '';
  }

  /** 首轮限制状态（花色首次领出后解除） */
  const firstLeadStatus = computed(() => {
    const status = deal.value?.firstLedSuitStatus;
    return [
      { suit: 3, label: '♠', state: status?.[3] ?? 'NOT_LED' },
      { suit: 2, label: '♥', state: status?.[2] ?? 'NOT_LED' },
      { suit: 0, label: '♣', state: status?.[0] ?? 'NOT_LED' },
      { suit: 1, label: '♦', state: status?.[1] ?? 'NOT_LED' },
    ] as const;
  });

  /** 当前回合的倒计时展示值：仅在最后读秒区间显示具体秒数 */
  const countdownText = computed(() => {
    if (phase.value === 'lighting') {
      if (config.lightSeconds <= 0) return '不限时';
      return lightCountdownVisible.value ? `${lightCountdown.value}s` : '—';
    }
    if (phase.value === 'playing' && !isAiSeat(deal.value?.nextPlayer ?? mySeat.value)) {
      if (config.playSeconds <= 0) return '不限时';
      return playCountdownVisible.value ? `${countdown.value}s` : '—';
    }
    return '—';
  });

  const hintText = computed(() => {
    if (!hintCard.value) return '';
    return `建议出 ${cardLabel(hintCard.value)}（仅辅助，可自由选择）`;
  });

  /**
   * 轮到南家出牌时，实时给出系统推荐的出牌、评分明细和公开信息推断。
   * 计算属性带缓存，同一手牌状态下推荐结果稳定，不会因为无关重绘而闪烁。
   */
  const playRecommendation = computed<PlayRecommendation | null>(() => {
    const current = deal.value;
    if (!current || phase.value !== 'playing' || settling.value) return null;
    if (current.nextPlayer !== mySeat.value || isAiSeat(mySeat.value)) return null;
    const legal = legalCards.value;
    if (legal.length === 0) return null;
    const preferred =
      hintCard.value !== null && legal.includes(hintCard.value) ? hintCard.value : undefined;
    return recommendPlayForHuman(playObservationFor(mySeat.value, legal), preferred);
  });

  /** 界面用闪烁箭头指向的推荐牌。 */
  const recommendedCard = computed<number | null>(() => playRecommendation.value?.card ?? null);

  /**
   * 当前牌局是否允许悔牌。
   * - 敌方全为 AI：可以连续悔牌，直到本副最初状态；
   * - 敌方任一为真人：整副不支持悔牌，避免回退真人的出牌。
   */
  const canUndoHumanPlay = computed(
    () =>
      !enemyHasHuman.value &&
      undoStepsRemaining.value > 0 &&
      (phase.value === 'playing' || phase.value === 'scoring'),
  );

  const personalLibrarySummary = computed(() => summarizeLibrary(personalLibrary.value));

  /* ------------------------------------------------------------------ *
   * 开局 / 局 / 副
   * ------------------------------------------------------------------ */

  function startMatch(format: MatchFormat, seed?: number): void {
    clearAllTimers();
    config.format = format;
    config.lightSeconds = normalizeCountdownSeconds(
      config.lightSeconds,
      DEFAULT_CONFIG.lightSeconds,
    );
    config.playSeconds = normalizeCountdownSeconds(
      config.playSeconds,
      DEFAULT_CONFIG.playSeconds,
    );
    config.dealLimit = Math.max(1, Math.min(60, Math.round(config.dealLimit || 20)));
    const matchSeed = seed ?? randomSeed();
    Object.assign(match, newMatchState(format, matchSeed));
    Object.assign(round, newRoundState(1, false));
    deal.value = null;
    auditInfo.value = null;
    events.value = [];
    dealHistory.value = [];
    eventSeq = 0;
    settling.value = false;
    isAiThinking.value = false;
    hintCard.value = null;
    dealResultDismissed.value = false;
    recordVisible.value = false;
    recordDealIndex.value = null;
    situationVisible.value = false;
    seatInsights.value = {};
    insightSnapshots.value = [];
    insightCache.clear();
    bumpInsightRevision();
    message.value = `${format}局制开始，南北队 vs 东西队`;
    logEvent(
      'MATCH_STARTED',
      `${format}局制开始；A队=南北，B队=东西；发牌种子 #${matchSeed}；单局上限 ${config.dealLimit} 副；亮牌 ${
        config.lightSeconds > 0 ? `${config.lightSeconds}s` : '不限时'
      } / 出牌 ${config.playSeconds > 0 ? `${config.playSeconds}s` : '不限时'}；第四张自动亮${
        config.autoLightLastOne ? '开启' : '关闭'
      }`,
    );
    startRound(1);
  }

  function returnToIdle(): void {
    clearAllTimers();
    phase.value = 'idle';
    deal.value = null;
    auditInfo.value = null;
    events.value = [];
    dealHistory.value = [];
    eventSeq = 0;
    settling.value = false;
    isAiThinking.value = false;
    dealResultDismissed.value = false;
    recordVisible.value = false;
    recordDealIndex.value = null;
    situationVisible.value = false;
    seatInsights.value = {};
    insightSnapshots.value = [];
    insightCache.clear();
    bumpInsightRevision();
    resetUndoHistory();
    Object.assign(match, newMatchState(config.format, 0));
    Object.assign(round, newRoundState(1, false));
    message.value = '选择赛制，开始对局';
  }

  function startRound(number: number): void {
    clearAllTimers();
    const isExtra = match.format === 5 && number > 5;
    Object.assign(round, newRoundState(number, isExtra));
    message.value = isExtra ? `加赛第 ${number} 局开始` : `第 ${number} 局开始`;
    startDeal();
  }

  function startDeal(): void {
    clearAllTimers();
    const dealIndex = round.dealsPlayed + 1;
    const seed = (match.seed + round.number * 7919 + dealIndex * 104729) >>> 0;
    const { hands, audit } = dealWithSeed(seed);
    auditInfo.value = audit;

    const leader: Position =
      round.dealsPlayed === 0
        ? findCardHolder(hands, SPADE_3)
        : (round.lastPigCollector ?? mySeat.value);
    const openingDeal = round.dealsPlayed === 0;

    deal.value = {
      index: dealIndex,
      seed,
      hands: cloneHands(hands),
      originalHands: cloneHands(hands),
      leader,
      openingDeal,
      litCards: [],
      litBy: {},
      autoLitCards: [],
      submissions: { S: [], E: [], N: [], W: [] },
      submitted: { S: false, E: false, N: false, W: false },
      allKeyCardsLit: false,
      firstLedSuitStatus: { 0: 'NOT_LED', 1: 'NOT_LED', 2: 'NOT_LED', 3: 'NOT_LED' },
      tricks: [],
      currentTrick: emptyTrick(leader),
      nextPlayer: leader,
      collected: emptyHands(),
      pigCollector: null,
      phase: 'dealing',
      score: null,
      lastAction: null,
    };

    phase.value = 'dealing';
    dealProgress.value = 0;
    humanLightSelection.value = [];
    hintCard.value = null;
    settling.value = false;
    isAiThinking.value = false;
    dealResultDismissed.value = false;
    remainingRevealed.value = false;
    earlyConclusion.value = null;
    fastPlay.value = false;
    situationVisible.value = false;
    seatInsights.value = {};
    insightSnapshots.value = [];
    insightCache.clear();
    bumpInsightRevision();
    resetUndoHistory();
    message.value = `第 ${round.number} 局 · 第 ${dealIndex} 副：发牌中…`;
    logEvent(
      'DEAL_CREATED',
      `第 ${round.number} 局第 ${dealIndex} 副发牌；种子 #${seed}；${seatName(leader)}领出${
        openingDeal ? '（首副持♠3，首引花色不限）' : ''
      }`,
      { position: leader },
    );

    dealTimer = setInterval(() => {
      dealProgress.value += 1;
      if (dealProgress.value >= 52) {
        clearDealTimer();
        dealFinishTimer = setTimeout(() => beginLighting(), 520);
      }
    }, DEAL_TICK_MS);
  }

  /* ------------------------------------------------------------------ *
   * 亮牌阶段
   * ------------------------------------------------------------------ */

  function beginLighting(): void {
    const current = deal.value;
    if (!current) return;
    current.phase = 'lighting';
    phase.value = 'lighting';
    lightCountdown.value = config.lightSeconds;

    // 系统推荐：按当前激活的亮牌规则把推荐亮出的关键牌弹起，玩家可点击收回或改选
    humanLightSelection.value = isAiSeat(mySeat.value)
      ? []
      : recommendLightsFor(mySeat.value);
    message.value =
      humanLightSelection.value.length > 0
        ? `亮牌阶段：已推荐亮出 ${humanLightSelection.value.length} 张，可点击调整后亮牌${
            config.lightSeconds > 0 ? '' : '（本局无读秒）'
          }`
        : `亮牌阶段：点击可亮的关键牌使其弹起，再点击“亮牌”公开${
            config.lightSeconds > 0 ? '' : '（本局无读秒）'
          }`;

    clearLightTimers();
    if (config.lightSeconds > 0) {
      lightCountdownTimer = setInterval(() => {
        lightCountdown.value -= 1;
        if (lightCountdown.value <= 0) {
          clearLightCountdown();
          // V1.0 §3.3：倒计时结束自动提交当前选择（通常为空）。
          autoSubmitHumanLightOnTimeout();
          finishLighting();
          return;
        }
        announceLightCountdown();
      }, 1000);
    }

    scheduleAiLightSubmissions();

    // 手中没有可亮的牌：自动跳过亮牌提交，界面上不再出现“提交亮牌”按钮
    if (!current.hands[mySeat.value].some((card) => isKeyCard(card))) {
      submitLight(mySeat.value, [], { source: 'auto-unique' });
      message.value = '手中没有可亮的牌，已自动跳过亮牌';
    } else {
      announceLightCountdown();
    }
  }

  /** 亮牌最后读秒：只在本人仍需提交时语音播报 */
  function announceLightCountdown(): void {
    const current = deal.value;
    if (!current || phase.value !== 'lighting') return;
    if (current.submitted[mySeat.value] || isAiSeat(mySeat.value)) return;
    if (!current.hands[mySeat.value].some((card) => isKeyCard(card))) return;
    speakCountdown(lightCountdown.value);
  }

  /**
   * 亮牌读秒结束：把本人当前选择（可能为空）作为最终提交。
   * 若本人已提交或由 AI 托管，则不做任何事。
   */
  function autoSubmitHumanLightOnTimeout(): void {
    const current = deal.value;
    if (!current || phase.value !== 'lighting') return;
    if (current.submitted[mySeat.value] || isAiSeat(mySeat.value)) return;
    submitLight(mySeat.value, [...humanLightSelection.value], { source: 'timeout' });
  }

  function scheduleAiLightSubmissions(): void {
    const current = deal.value;
    if (!current) return;
    ALL_POSITIONS.forEach((pos, index) => {
      if (!isAiSeat(pos)) return;
      const delay = config.aiDelayMs + 500 + index * 260 + Math.random() * 900;
      const timer = setTimeout(() => {
        const live = deal.value;
        if (phase.value !== 'lighting' || !live || live.submitted[pos]) return;
        submitLight(pos, recommendLightsFor(pos), { source: 'ai' });
      }, delay);
      lightAiTimers.push(timer);
    });
  }

  function toggleHumanLight(card: number): void {
    const current = deal.value;
    if (!current || phase.value !== 'lighting' || current.submitted[mySeat.value]) return;
    if (!isKeyCard(card) || !current.hands[mySeat.value].includes(card)) return;
    const index = humanLightSelection.value.indexOf(card);
    if (index >= 0) humanLightSelection.value.splice(index, 1);
    else humanLightSelection.value.push(card);
  }

  function submitHumanLight(cards?: number[]): void {
    if (phase.value !== 'lighting') return;
    if (networkMode.value) {
      const current = deal.value;
      if (!current || current.submitted[mySeat.value]) return;
      networkSend?.({
        type: 'submit_light',
        cards: cards ?? [...humanLightSelection.value],
        actionId: nextActionId(),
      });
      return;
    }
    submitLight(mySeat.value, cards ?? [...humanLightSelection.value]);
  }

  function submitLight(
    pos: Position,
    cards: number[],
    meta: { auto?: boolean; source?: DecisionSource } = {},
  ): void {
    const current = deal.value;
    if (!current || phase.value !== 'lighting' || current.submitted[pos]) return;
    const unique = [...new Set(cards)].filter(
      (card) => isKeyCard(card) && current.hands[pos].includes(card),
    );

    current.submissions[pos] = unique;
    current.submitted[pos] = true;
    if (pos === mySeat.value) message.value = '已提交亮牌，等待其他玩家…';
    // 全部提交前不记录具体牌种，也不记录“亮/不亮”，避免事件记录提前泄露。
    logEvent('PLAYER_LIGHT_SUBMITTED', `${seatName(pos)}提交亮牌：已提交`, {
      position: pos,
      source: meta.source ?? (meta.auto ? 'timeout' : 'human'),
      lightRuleVersion: getActiveLightRule().meta.version,
    });

    if (ALL_POSITIONS.every((seat) => current.submitted[seat])) {
      clearLightTimers();
      lightFinishTimer = setTimeout(() => finishLighting(), 380);
    }
  }

  function finishLighting(): void {
    const current = deal.value;
    if (!current || phase.value !== 'lighting') return;
    clearLightTimers();

    const litCards: number[] = [];
    const litBy: Record<number, Position> = {};
    for (const pos of ALL_POSITIONS) {
      for (const card of current.submissions[pos]) {
        if (!litCards.includes(card)) {
          litCards.push(card);
          litBy[card] = pos;
        }
      }
    }

    const autoLitCards: number[] = [];
    if (config.autoLightLastOne && litCards.length === 3) {
      const remaining = (KEY_CARDS as readonly number[]).find((card) => !litCards.includes(card));
      if (remaining !== undefined) {
        const holder = findCardHolder(current.hands, remaining);
        litCards.push(remaining);
        litBy[remaining] = holder;
        autoLitCards.push(remaining);
      }
    }

    current.litCards = litCards;
    current.litBy = litBy;
    current.autoLitCards = autoLitCards;
    current.allKeyCardsLit = litCards.length === 4;
    current.phase = 'revealing';
    phase.value = 'revealing';
    if (auditInfo.value) auditInfo.value.revealedAt = new Date().toISOString();

    if (autoLitCards.length > 0) {
      const card = autoLitCards[0];
      message.value = `自动亮：${cardLabel(card)}（${seatName(litBy[card])}）`;
      logEvent('AUTO_LIGHT_TRIGGERED', `已亮3张，自动亮最后一张：${cardLabel(card)}（${seatName(litBy[card])}）`, {
        position: litBy[card],
        card,
        lightRuleVersion: getActiveLightRule().meta.version,
      });
    } else if (current.allKeyCardsLit) {
      message.value = '四张关键牌全部亮出！';
    } else {
      message.value = '亮牌揭晓';
    }

    logEvent(
      'LIGHT_REVEALED',
      litCards.length > 0
        ? `亮牌揭晓：${litCards
            .map((card) => `${cardLabel(card)}（${seatName(litBy[card])}${autoLitCards.includes(card) ? '·自动亮' : ''}）`)
            .join('、')}`
        : '亮牌揭晓：本副无人亮牌',
      { lightRuleVersion: getActiveLightRule().meta.version },
    );

    revealTimer = setTimeout(() => beginPlaying(), REVEAL_MS);
  }

  /* ------------------------------------------------------------------ *
   * 出牌阶段
   * ------------------------------------------------------------------ */

  function beginPlaying(): void {
    const current = deal.value;
    if (!current) return;
    current.phase = 'playing';
    phase.value = 'playing';
    current.nextPlayer = current.leader;
    current.currentTrick = emptyTrick(current.leader);
    settling.value = false;
    message.value = current.openingDeal
      ? `首副：${seatName(current.leader)}持♠3领出，首引花色不限`
      : `${seatName(current.leader)}领出`;

    const conclusion = evaluateDealConclusion(current.hands, current.collected, current.leader);
    if (conclusion) {
      startFastPlay(current.leader, conclusion);
      return;
    }

    // 记录本副出牌阶段的起点：南家第一次主动出牌后，悔牌可一路回退到这里。
    dealStartSnapshot.value = captureUndoSnapshot();
    humanPlayedThisDeal.value = false;
    humanFirstPlayHadPriorPlays.value = false;

    startPlayCountdown();
    scheduleAiIfNeeded();
  }

  function conclusionMessage(conclusion: DealConclusion, recipient: Position): string {
    switch (conclusion.reason) {
      case 'TOP_CARDS':
        return `${seatName(recipient)}手中剩余牌均为场上最大牌，亮开所有人剩余手牌，进入快速收尾`;
      case 'ALL_SCORING_COLLECTED':
        return `红桃与猪、羊、变压器均已归属，进入快速收尾`;
      case 'HARMLESS_REMAINDER':
        return `剩余牌均无分值且不影响全红与变压器，进入快速收尾`;
    }
  }

  /** 结算页展示用的快速收尾说明 */
  const earlyConclusionText = computed(() => {
    const conclusion = earlyConclusion.value;
    if (!conclusion) return '';
    const recipient = deal.value?.nextPlayer ?? deal.value?.leader ?? mySeat.value;
    return `${conclusionMessage(conclusion, recipient)}：按 0.5 秒/张自动出牌，直到本副 13 墩全部完成`;
  });

  function allHandsEmpty(current: DealState): boolean {
    return ALL_POSITIONS.every((pos) => current.hands[pos].length === 0);
  }

  /**
   * 进入快速收尾：不再提前结算，四家按 0.5 秒/张自动出牌；
   * 每墩第四张出完后完整展示 1 秒，直到所有牌打完。
   */
  function startFastPlay(recipient: Position, conclusion: DealConclusion): void {
    const current = deal.value;
    if (!current || phase.value !== 'playing' || fastPlay.value) return;

    clearPlayCountdown();
    clearAiTimer();
    clearSingleCardTimer();
    clearTrickTimer();
    clearConcludeTimer();
    clearFastTimer();
    isAiThinking.value = false;
    settling.value = false;
    fastPlay.value = true;
    remainingRevealed.value = conclusion.reveal;
    earlyConclusion.value = conclusion;

    const remaining = remainingCards(current.hands);
    const text = conclusionMessage(conclusion, recipient);
    message.value = `${text}（剩余 ${remaining.length} 张，快速收尾中）`;
    logEvent(
      'DEAL_CONCLUDED',
      `${text}（剩余 ${remaining.length} 张，自动出牌至本副结束）`,
      { position: recipient },
    );

    scheduleFastPlay();
  }

  /** 快速收尾调度：每次只出一张，间隔 0.5 秒；空手牌座位自动跳过。 */
  function scheduleFastPlay(): void {
    clearFastTimer();
    const current = deal.value;
    if (!current || phase.value !== 'playing' || settling.value || !fastPlay.value) return;

    if (allHandsEmpty(current)) {
      // 最后一墩可能不足 4 张（仅出现在构造/异常局面），仍先结算该墩再结束本副。
      fastTimer = setTimeout(() => {
        fastTimer = null;
        if (current.currentTrick.plays.length > 0) settleTrick();
        else endDeal();
      }, FAST_TRICK_DISPLAY_MS);
      return;
    }

    let pos = current.nextPlayer;
    for (let i = 0; i < 4 && current.hands[pos].length === 0; i += 1) {
      pos = nextPositionInDeal(pos);
    }
    if (current.hands[pos].length === 0) return;

    if (current.currentTrick.plays.length === 0 && current.nextPlayer !== pos) {
      current.currentTrick.leader = pos;
    }
    current.nextPlayer = pos;

    fastTimer = setTimeout(() => {
      fastTimer = null;
      const live = deal.value;
      if (
        !live ||
        phase.value !== 'playing' ||
        settling.value ||
        !fastPlay.value ||
        live.nextPlayer !== pos
      ) {
        return;
      }
      const legal = legalCardsFor(pos);
      if (legal.length === 0) {
        scheduleFastPlay();
        return;
      }
      let card: number;
      let candidates: CandidateScore[] | undefined;
      try {
        const observation = playObservationFor(pos, legal);
        // 牌情分析只用于同分候选裁决，由 choosePlay 内部按需构造；这里不再
        // 预先计算，避免每张 AI 出牌都重复构建公开知识、威胁模型与牌情。
        const trace = choosePlayWithTrace(observation);
        card = trace.card;
        candidates = topCandidateScores(trace.candidates, trace.card);
      } catch {
        card = pickTimeoutCard(legal);
      }
      applyPlay(pos, card, { ai: isAiSeat(pos), fast: true, candidates });
    }, FAST_PLAY_DELAY_MS);
  }

  function startPlayCountdown(): void {
    clearPlayCountdown();
    const current = deal.value;
    if (!current || phase.value !== 'playing' || config.playSeconds <= 0) {
      countdown.value = 0;
      return;
    }
    // AI 座位也启动读秒，仅用于界面展示；实际出牌仍由 AI 调度器负责。
    countdown.value = config.playSeconds;
    announcePlayCountdown();
    playCountdownTimer = setInterval(() => {
      countdown.value -= 1;
      if (countdown.value <= 0) {
        clearPlayCountdown();
        const live = deal.value;
        if (!live || phase.value !== 'playing' || settling.value) return;
        const pos = live.nextPlayer;
        if (isAiSeat(pos)) return;
        const legal = legalCardsFor(pos);
        if (legal.length > 0) {
          const card = pickTimeoutCard(legal);
          message.value = `${seatName(pos)}超时，系统自动出牌：${cardLabel(card)}`;
          applyPlay(pos, card, { auto: true });
        }
        return;
      }
      announcePlayCountdown();
    }, 1000);
  }

  /** 出牌最后读秒：只在轮到南家时语音播报 */
  function announcePlayCountdown(): void {
    if (phase.value !== 'playing' || !isHumanTurn.value) return;
    speakCountdown(countdown.value);
  }

  /** 南家只剩唯一合法牌时无需选择，短暂停留后自动打出 */
  function scheduleSingleCardAutoPlay(pos: Position): void {
    clearSingleCardTimer();
    const current = deal.value;
    if (
      pos !== mySeat.value ||
      isAiSeat(pos) ||
      !current ||
      phase.value !== 'playing' ||
      settling.value ||
      current.nextPlayer !== pos
    ) {
      return;
    }
    const legal = legalCardsFor(pos);
    if (legal.length !== 1) return;
    const card = legal[0];
    singleCardTimer = setTimeout(() => {
      singleCardTimer = null;
      const live = deal.value;
      if (!live || phase.value !== 'playing' || settling.value || live.nextPlayer !== pos) return;
      const liveLegal = legalCardsFor(pos);
      if (liveLegal.length !== 1 || liveLegal[0] !== card) return;
      message.value = `${seatName(pos)}只剩一张合法牌，自动出牌：${cardLabel(card)}`;
      applyPlay(pos, card, { single: true });
    }, SINGLE_CARD_AUTO_MS);
  }

  function scheduleAiIfNeeded(): void {
    clearAiTimer();
    clearSingleCardTimer();
    const current = deal.value;
    if (!current || phase.value !== 'playing' || settling.value) {
      isAiThinking.value = false;
      return;
    }
    const pos = current.nextPlayer;
    if (!isAiSeat(pos)) {
      isAiThinking.value = false;
      scheduleSingleCardAutoPlay(pos);
      return;
    }
    isAiThinking.value = true;
    aiTimer = setTimeout(() => {
      const live = deal.value;
      if (!live || phase.value !== 'playing' || settling.value || live.nextPlayer !== pos) {
        isAiThinking.value = false;
        return;
      }
      const legal = legalCardsFor(pos);
      if (legal.length === 0) {
        isAiThinking.value = false;
        return;
      }
      const observation = playObservationFor(pos, legal);
      const trace = choosePlayWithTrace(observation);
      applyPlay(pos, trace.card, {
        ai: true,
        candidates: topCandidateScores(trace.candidates, trace.card),
      });
    }, config.aiDelayMs + Math.random() * 500);
  }

  function humanPlay(card: number): boolean {
    if (networkMode.value) {
      if (!networkCanAct.value || !networkLegalCards.value.includes(card)) return false;
      hintCard.value = null;
      networkSend?.({ type: 'play_card', card, actionId: nextActionId() });
      return true;
    }
    if (!canHumanPlay.value) return false;
    const current = deal.value;
    if (!current) return false;
    if (!legalCardsFor(mySeat.value).includes(card)) {
      message.value = '该牌不合法：有领出花色必须跟牌，受首轮限制的亮牌也不能出';
      return false;
    }
    hintCard.value = null;
    return applyPlay(mySeat.value, card, {});
  }

  /** 只保留前 3 个候选；若首选牌因同分裁决不在前三，用首选替换末位。 */
  function topCandidateScores(
    ranked: Array<{ card: number; total: number }>,
    chosen: number,
    limit = 3,
  ): CandidateScore[] {
    if (ranked.length === 0) return [];
    const picked = ranked.slice(0, limit);
    if (!picked.some((item) => item.card === chosen)) {
      const chosenItem = ranked.find((item) => item.card === chosen);
      if (chosenItem) picked[Math.min(limit, picked.length) - 1] = chosenItem;
    }
    const best = ranked[0].total;
    return picked.map((item) => ({
      card: item.card,
      score: item.total,
      gap: best - item.total,
    }));
  }

  function applyPlay(
    pos: Position,
    card: number,
    meta: {
      auto?: boolean;
      ai?: boolean;
      single?: boolean;
      fast?: boolean;
      candidates?: CandidateScore[];
    },
  ): boolean {
    const current = deal.value;
    if (!current || phase.value !== 'playing' || settling.value) return false;
    if (current.nextPlayer !== pos) return false;
    const legal = legalCardsFor(pos);
    if (!legal.includes(card)) return false;
    const index = current.hands[pos].indexOf(card);
    if (index < 0) return false;

    // 本人真人主动出牌：保存悔牌快照。快速收尾、超时、唯一合法牌自动出、
    // 托管 AI 都不算操作者的主动选择。
    if (
      pos === mySeat.value &&
      !isAiSeat(mySeat.value) &&
      !meta.auto &&
      !meta.single &&
      !meta.ai &&
      !meta.fast
    ) {
      if (!humanPlayedThisDeal.value) {
        humanPlayedThisDeal.value = true;
        humanFirstPlayHadPriorPlays.value =
          current.tricks.length > 0 || current.currentTrick.plays.length > 0;
      }
      pushHumanUndoSnapshot();
    }

    clearPlayCountdown();
    clearAiTimer();
    clearSingleCardTimer();
    clearFastTimer();
    isAiThinking.value = false;

    hintCard.value = null;
    current.hands[pos].splice(index, 1);
    const play: CardPlay = {
      position: pos,
      card,
      auto: meta.auto,
      ai: meta.ai,
      single: meta.single,
      fast: meta.fast,
    };
    current.lastAction = play;
    current.currentTrick.plays.push(play);
    current.currentTrick.points = trickBasePoints(current.currentTrick.plays);
    bumpInsightRevision();

    const source: DecisionSource = meta.auto
      ? 'timeout'
      : meta.single
        ? 'auto-unique'
        : meta.fast
          ? 'fast-finish'
          : meta.ai
            ? pos === mySeat.value && autoPilot.value
              ? 'hosted'
              : 'ai'
            : 'human';
    const decisionMeta = {
      position: pos,
      card,
      source,
      policyVersion: PLAY_POLICY_VERSION,
      ...(meta.candidates && meta.candidates.length > 0
        ? { candidates: meta.candidates }
        : {}),
    };

    if (meta.auto) {
      logEvent('TIMEOUT_AUTO_PLAY', `${seatName(pos)}超时，系统按最小合法牌规则自动出 ${cardLabel(card)}`, decisionMeta);
    } else if (meta.single) {
      logEvent(
        'CARD_PLAYED',
        `${seatName(pos)}只剩唯一合法牌，自动出 ${cardLabel(card)}`,
        decisionMeta,
      );
    } else if (meta.fast) {
      logEvent(
        'CARD_PLAYED',
        `${seatName(pos)}快速收尾自动出 ${cardLabel(card)}`,
        decisionMeta,
      );
    } else {
      logEvent(
        'CARD_PLAYED',
        `${seatName(pos)}${meta.ai ? '（AI）' : ''}出 ${cardLabel(card)}`,
        decisionMeta,
      );
    }

    if (current.currentTrick.plays.length === 1) {
      const leadSuit = getSuit(card);
      current.currentTrick.firstLedSuit = leadSuit;
      if (current.firstLedSuitStatus[leadSuit] === 'NOT_LED') {
        current.firstLedSuitStatus[leadSuit] = 'LED';
        current.currentTrick.isFirstLed = true;
      }
    }

    if (current.currentTrick.plays.length === 4) {
      settling.value = true;
      clearTrickTimer();
      // 快速收尾：四家出完后完整展示 1 秒；常规出牌仍保留先展示、再高亮赢家的节奏。
      trickTimer = setTimeout(
        () => settleTrick(),
        fastPlay.value ? FAST_TRICK_DISPLAY_MS : TRICK_PRE_WINNER_MS,
      );
      message.value = fastPlay.value
        ? '四张牌已出完，展示 1 秒后继续自动出牌…'
        : '四张牌已出完，即将揭晓本墩赢家…';
      return true;
    }

    current.nextPlayer = nextPositionInDeal(pos);
    message.value = meta.fast
      ? `${seatName(pos)}快速收尾自动出牌：${cardLabel(card)}`
      : meta.auto
        ? `${seatName(pos)}超时自动出牌：${cardLabel(card)}`
        : meta.single
          ? `${seatName(pos)}只剩唯一合法牌，自动出牌：${cardLabel(card)}`
          : `${seatName(pos)}出 ${cardLabel(card)}`;
    if (fastPlay.value) {
      scheduleFastPlay();
      return true;
    }
    startPlayCountdown();
    scheduleAiIfNeeded();
    return true;
  }

  /** 快速收尾的最后一墩可能不足 4 张（构造/异常局面）；正常墩仍走规则引擎。 */
  function winnerOfTrickPlays(plays: CardPlay[]): Position {
    if (plays.length === 4) return determineTrickWinner(plays);
    const leadSuit = getSuit(plays[0].card);
    let best = plays[0];
    for (let i = 1; i < plays.length; i += 1) {
      const play = plays[i];
      if (getSuit(play.card) !== leadSuit) continue;
      if (getRank(play.card) > getRank(best.card)) best = play;
    }
    return best.position;
  }

  function settleTrick(): void {
    const current = deal.value;
    if (!current || current.currentTrick.plays.length === 0) return;
    // 正常牌局每墩固定 4 张；快速收尾允许在构造/异常局面下结算最后的不足 4 张。
    if (
      current.currentTrick.plays.length !== 4 &&
      !(fastPlay.value && allHandsEmpty(current))
    ) {
      return;
    }
    const winner = winnerOfTrickPlays(current.currentTrick.plays);
    current.currentTrick.winner = winner;
    current.currentTrick.points = trickBasePoints(current.currentTrick.plays);
    const cards = current.currentTrick.plays.map((play) => play.card);
    current.collected[winner].push(...cards);
    current.tricks.push({ ...current.currentTrick });
    bumpInsightRevision();
    // 牌情弹窗打开时才计算四方快照；关闭时不产生额外开销。
    if (situationVisible.value) refreshSeatInsights(true);

    const points = current.currentTrick.points;
    message.value = `${seatName(winner)}赢得本墩${points !== 0 ? `（${formatSigned(points)}分）` : ''}`;
    logEvent(
      'TRICK_COMPLETED',
      `第 ${current.tricks.length} 墩：${seatName(winner)}赢墩${points !== 0 ? `，本墩基础分 ${formatSigned(points)}` : '，本墩无分牌'}`,
      { position: winner },
    );

    if (fastPlay.value) {
      clearTrickTimer();
      if (allHandsEmpty(current)) {
        endDeal();
        return;
      }
      current.currentTrick = emptyTrick(winner);
      current.nextPlayer = winner;
      settling.value = false;
      message.value = `${seatName(winner)}领出，快速收尾继续…`;
      scheduleFastPlay();
      return;
    }

    if (current.tricks.length === 13) {
      clearTrickTimer();
      trickTimer = setTimeout(() => endDeal(), TRICK_WINNER_HOLD_MS);
      return;
    }

    // 赢家获得下一墩出牌权；若已经满足快速收尾条件，先完整展示本墩再进入自动出牌。
    const conclusion = evaluateDealConclusion(current.hands, current.collected, winner);
    if (conclusion) {
      clearTrickTimer();
      trickTimer = setTimeout(() => {
        trickTimer = null;
        const live = deal.value;
        if (!live) return;
        live.currentTrick = emptyTrick(winner);
        live.nextPlayer = winner;
        settling.value = false;
        startFastPlay(winner, conclusion);
      }, TRICK_WINNER_HOLD_MS);
      return;
    }

    clearTrickTimer();
    trickTimer = setTimeout(() => {
      const live = deal.value;
      if (!live) return;
      live.currentTrick = emptyTrick(winner);
      live.nextPlayer = winner;
      settling.value = false;
      message.value = `${seatName(winner)}领出`;
      startPlayCountdown();
      scheduleAiIfNeeded();
    }, TRICK_WINNER_HOLD_MS);
  }

  function nextPositionInDeal(pos: Position): Position {
    const order: Position[] = ['S', 'E', 'N', 'W'];
    return order[(order.indexOf(pos) + 1) % 4];
  }

  /* ------------------------------------------------------------------ *
   * 结算
   * ------------------------------------------------------------------ */

  function endDeal(): void {
    const current = deal.value;
    if (!current) return;
    clearPlayCountdown();
    clearAiTimer();
    clearSingleCardTimer();
    clearTrickTimer();
    clearConcludeTimer();
    clearFastTimer();
    settling.value = false;
    isAiThinking.value = false;
    fastPlay.value = false;

    const pigLighter = current.litBy[PIG];
    /** 亮猪者亮牌时（亮牌阶段手牌完整）手中的黑桃张数 */
    const pigLighterSpadeCount = pigLighter
      ? current.originalHands[pigLighter].filter((card) => getSuit(card) === 3).length
      : undefined;
    const score: DealScore = scoreDeal({
      collected: current.collected,
      litCards: current.litCards,
      litBy: current.litBy,
      autoLitCards: current.autoLitCards,
      pigLighterSpadeCount,
    });
    current.score = score;
    current.phase = 'scoring';
    current.pigCollector = ALL_POSITIONS.find((pos) => current.collected[pos].includes(PIG)) ?? null;
    round.lastPigCollector = current.pigCollector;
    round.dealsPlayed += 1;
    phase.value = 'scoring';
    bumpInsightRevision();
    if (situationVisible.value) refreshSeatInsights(true);
    // 每副结算时重新展开结算页
    dealResultDismissed.value = false;

    logEvent(
      'SCORE_CALCULATED',
      `第 ${current.index} 副结算：${ALL_POSITIONS.map(
        (pos) => `${seatName(pos)} ${formatSigned(score.breakdowns[pos].final)}`,
      ).join(' / ')}；团队本副 A ${formatSigned(score.teamScores.A)} / B ${formatSigned(
        score.teamScores.B,
      )}${score.slam.triggered ? '（满贯，正式分不参与小分）' : ''}`,
    );

    dealHistory.value.push({
      index: current.index,
      seed: current.seed,
      roundNumber: round.number,
      leader: current.leader,
      openingDeal: current.openingDeal,
      litCards: [...current.litCards],
      litBy: { ...current.litBy },
      autoLitCards: [...current.autoLitCards],
      allKeyCardsLit: current.allKeyCardsLit,
      submissions: {
        S: [...current.submissions.S],
        E: [...current.submissions.E],
        N: [...current.submissions.N],
        W: [...current.submissions.W],
      },
      lightRuleVersion: getActiveLightRule().meta.version,
      playPolicyVersion: PLAY_POLICY_VERSION,
      originalHands: cloneHands(current.originalHands),
      tricks: current.tricks.map((trick) => ({
        ...trick,
        plays: trick.plays.map((play) => ({ ...play })),
      })),
      collected: {
        S: [...current.collected.S],
        E: [...current.collected.E],
        N: [...current.collected.N],
        W: [...current.collected.W],
      },
      score,
      pigCollector: current.pigCollector,
    });

    if (score.slam.triggered && score.slam.team && score.slam.position) {
      const slamTeam = score.slam.team;
      const opponent = otherTeam(slamTeam);
      const newPigHeads: Record<Team, number> = { A: 0, B: 0 };
      newPigHeads[opponent] = score.slam.pigHeads;
      round.newPigHeads = { ...newPigHeads };
      round.result = {
        newPigHeads,
        winner: slamTeam,
        loser: opponent,
        result: slamTeam === 'A' ? 'A_WIN' : 'B_WIN',
        reason: `满贯！${seatName(score.slam.position)}集齐猪、羊、变压器与全部13张红桃，${teamName(
          slamTeam,
        )}赢下本局；该副${score.slam.allKeyCardsLit ? '四张全亮' : '非全亮'}，${teamName(
          opponent,
        )}被画${score.slam.pigHeads}头`,
        endReason: 'SLAM',
        slam: score.slam,
      };
      message.value = `满贯！${teamName(slamTeam)}赢下本局`;
      logEvent(
        'PIG_HEAD_ASSIGNED',
        `满贯画头：${teamName(opponent)}被画 ${score.slam.pigHeads} 头（${score.slam.allKeyCardsLit ? '四张全亮' : '非全亮'}）`,
      );
      return;
    }

    round.smallScores.A += score.teamScores.A;
    round.smallScores.B += score.teamScores.B;

    const pig = evaluatePigHeads(round.smallScores.A, round.smallScores.B);
    if (pig) {
      round.newPigHeads = { ...pig.newPigHeads };
      round.result = pig;
      message.value = `画猪头！${pig.reason}`;
      logEvent('PIG_HEAD_ASSIGNED', pig.reason);
      return;
    }

    if (round.dealsPlayed >= config.dealLimit) {
      const limitResult = evaluateDealLimit(round.smallScores.A, round.smallScores.B);
      round.newPigHeads = { ...limitResult.newPigHeads };
      round.result = limitResult;
      message.value = limitResult.reason;
      logEvent('PIG_HEAD_ASSIGNED', limitResult.reason);
      return;
    }

    message.value = `本副结算：A队 ${formatSigned(
      score.teamScores.A,
    )} / B队 ${formatSigned(score.teamScores.B)}，继续下一副`;
  }

  /** 本副结算弹窗点击“下一副 / 进入下一局” */
  function advanceAfterDeal(): void {
    if (phase.value !== 'scoring') return;
    if (networkMode.value) {
      networkSend?.({ type: 'advance' });
      return;
    }
    if (round.result) {
      finalizeRound();
      if (match.finished) {
        phase.value = 'matchEnd';
        message.value = `盘结束：${match.reason}`;
        return;
      }
      startRound(round.number + 1);
      return;
    }
    startDeal();
  }

  function finalizeRound(): void {
    const result = round.result;
    if (!result) return;
    match.totalPigHeads.A += result.newPigHeads.A;
    match.totalPigHeads.B += result.newPigHeads.B;

    const record: RoundRecord = {
      roundNumber: round.number,
      isExtra: round.isExtra,
      dealsPlayed: round.dealsPlayed,
      smallScores: { ...round.smallScores },
      newPigHeads: { ...result.newPigHeads },
      winner: result.winner,
      loser: result.loser,
      result: result.result,
      endReason: result.endReason,
      slam: result.slam,
      totalPigHeadsAfter: { ...match.totalPigHeads },
      note: result.reason,
    };
    match.rounds.push(record);

    const outcome = resolveMatch(match.format, match.totalPigHeads, match.rounds);
    match.finished = outcome.finished;
    match.winner = outcome.winner;
    match.reason = outcome.reason;
    round.result = null;

    logEvent(
      'ROUND_COMPLETED',
      `第 ${record.roundNumber} 局结束：${resultText(record.result)}；本局 ${record.dealsPlayed} 副；新增猪头 A ${record.newPigHeads.A} / B ${record.newPigHeads.B}；累计 A ${record.totalPigHeadsAfter.A} / B ${record.totalPigHeadsAfter.B}；${outcome.reason}`,
    );
    if (match.finished) {
      logEvent(
        'MATCH_COMPLETED',
        `盘终：${match.winner === 'A' ? 'A队（南北）胜' : match.winner === 'B' ? 'B队（东西）胜' : '判和'}；${match.reason}`,
      );
    }
  }

  /* ------------------------------------------------------------------ *
   * 亮牌规则热插拔
   * ------------------------------------------------------------------ */

  /** 管理员应用新亮牌规则：校验通过后立即热更新，并刷新当前推荐。 */
  function applyLightRule(input: string | unknown): { ok: boolean; error?: string; version?: string } {
    try {
      const config: LightRuleConfig = activateLightRule(input);
      refreshHumanLightRecommendation();
      logEvent(
        'LIGHT_RULE_UPDATED',
        `亮牌规则已热更新：${config.meta.version}${config.meta.name ? `（${config.meta.name}）` : ''}`,
      );
      message.value = `亮牌规则已热更新至 ${config.meta.version}，后续推荐亮牌立即使用新规则`;
      return { ok: true, version: config.meta.version };
    } catch (error) {
      return { ok: false, error: error instanceof Error ? error.message : String(error) };
    }
  }

  /** 恢复内置 V2.0 亮牌规则。 */
  function restoreDefaultLightRule(): { ok: boolean; version?: string } {
    const config = resetLightRuleRegistry();
    refreshHumanLightRecommendation();
    logEvent('LIGHT_RULE_UPDATED', `亮牌规则已恢复内置默认：${config.meta.version}`);
    message.value = `亮牌规则已恢复内置默认 ${config.meta.version}`;
    return { ok: true, version: config.meta.version };
  }

  function exportLightRuleJson(): string {
    return serializeLightRule(lightRuleRuntime.config);
  }

  // 规则注册表可在任意时刻被热更新；亮牌阶段尚未提交时自动刷新推荐。
  watch(
    () => lightRuleRuntime.config,
    () => {
      if (
        phase.value === 'lighting' &&
        deal.value &&
        !deal.value.submitted[mySeat.value] &&
        !isAiSeat(mySeat.value)
      ) {
        refreshHumanLightRecommendation();
      }
    },
  );

  /* ------------------------------------------------------------------ *
   * 辅助动作
   * ------------------------------------------------------------------ */

  /**
   * 设置座位是否由真人操作。
   * 当前出牌交互只接入南家；其他座位先用于悔牌权限判断，供后续座位配置复用。
   */
  function setSeatHuman(pos: Position, human: boolean): void {
    humanSeats.value = { ...humanSeats.value, [pos]: human };
  }

  function setAutoPilot(value: boolean): void {
    autoPilot.value = value;
    if (value && phase.value !== 'idle') {
      logEvent('AI_TAKEOVER_STARTED', '南家开启托管，由概率团队策略 AI 接管；AI 与真人使用同一公开信息边界');
    }
    if (phase.value === 'lighting') {
      // 托管状态变化后，取消旧的 AI 亮牌定时器，按新座位归属重新安排
      for (const timer of lightAiTimers) clearTimeout(timer);
      lightAiTimers = [];
      scheduleAiLightSubmissions();
      const current = deal.value;
      if (value && current && !current.submitted[mySeat.value]) {
        submitLight(mySeat.value, recommendLightsFor(mySeat.value), { auto: true });
      }
    }
    if (phase.value === 'playing') {
      startPlayCountdown();
      scheduleAiIfNeeded();
    } else if (!value) {
      clearAiTimer();
      isAiThinking.value = false;
    }
  }

  function requestHint(): void {
    const current = deal.value;
    if (!current || !isHumanTurn.value) return;
    const legal = legalCardsFor(mySeat.value);
    if (legal.length === 0) return;
    hintCard.value = recommendPlayForHuman(playObservationFor(mySeat.value, legal)).card;
  }

  function clearHint(): void {
    hintCard.value = null;
  }

  /**
   * 悔牌：回到南家上一次主动出牌之前的决策点。
   *
   * 敌方全为 AI 时，可以连续悔牌，直到本副最初状态：
   * - 每次点击先回退一步南家主动出牌；
   * - 南家第一次出牌前若已有 AI 出牌，最后再退一步回到本副出牌阶段开始。
   * 敌方任一为真人时，整副不支持悔牌。
   *
   * 会回滚本副手牌、当前墩、已收牌、历史墩、本局小分/副数、结算记录与结算弹窗，
   * 但不会回滚已经明确保存到个人学习库的范例（保存是用户的独立动作）。
   */
  function undoHumanPlay(): boolean {
    if (phase.value !== 'playing' && phase.value !== 'scoring') return false;
    if (enemyHasHuman.value) {
      message.value = '敌方座位有真人玩家，本副不支持悔牌';
      return false;
    }

    const stack = humanUndoStack.value;
    let snapshot: HumanUndoSnapshot | null = null;

    if (stack.length > 0) {
      snapshot = stack[stack.length - 1];
      humanUndoStack.value = stack.slice(0, -1);
      // 退完最后一步南家出牌后，若第一次出牌前没有其他出牌，当前就是本副起点。
      if (humanUndoStack.value.length === 0 && !humanFirstPlayHadPriorPlays.value) {
        humanPlayedThisDeal.value = false;
        humanFirstPlayHadPriorPlays.value = false;
      }
    } else if (
      humanPlayedThisDeal.value &&
      humanFirstPlayHadPriorPlays.value &&
      dealStartSnapshot.value
    ) {
      // 最后一步：回到南家第一次出牌前、其他座位尚未出牌的本副最初状态。
      snapshot = dealStartSnapshot.value;
      humanPlayedThisDeal.value = false;
      humanFirstPlayHadPriorPlays.value = false;
    }

    if (!snapshot) return false;

    clearAllTimers();

    deal.value = clonePlain(snapshot.deal);
    Object.assign(round, clonePlain(snapshot.round));
    phase.value = snapshot.phase;
    settling.value = false;
    isAiThinking.value = false;
    hintCard.value = null;
    dealResultDismissed.value = snapshot.dealResultDismissed;
    earlyConclusion.value = snapshot.earlyConclusion
      ? clonePlain(snapshot.earlyConclusion)
      : null;
    remainingRevealed.value = snapshot.remainingRevealed;
    fastPlay.value = snapshot.fastPlay;
    humanLightSelection.value = [...snapshot.humanLightSelection];

    if (dealHistory.value.length > snapshot.dealHistoryLength) {
      dealHistory.value = dealHistory.value.slice(0, snapshot.dealHistoryLength);
    }
    if (events.value.length > snapshot.eventsLength) {
      events.value = events.value.slice(0, snapshot.eventsLength);
    }
    eventSeq = events.value.length;
    insightCache.clear();
    seatInsights.value = {};
    bumpInsightRevision();

    const restored = deal.value;
    const remaining = undoStepsRemaining.value;
    message.value = restored
      ? `已悔牌，回到第 ${restored.tricks.length + 1} 墩${
          restored.currentTrick.plays.length > 0 ? '进行中' : '南家出牌前'
        }${remaining > 0 ? `；还可回退 ${remaining} 步` : '；已回到本副最初状态'}`
      : '已悔牌';
    logEvent('HUMAN_UNDO', message.value, { position: mySeat.value });

    if (phase.value === 'playing') {
      startPlayCountdown();
      scheduleAiIfNeeded();
    }
    return true;
  }

  /** 供界面展示的排序手牌 */
  function sortedHand(pos: Position): number[] {
    return sortHand(visibleHand(pos));
  }

  function collectedCards(pos: Position): number[] {
    return sortHand(deal.value?.collected[pos] ?? []);
  }

  /** 当前墩中每个座位的牌 */
  function trickPlayFor(pos: Position): CardPlay | null {
    return deal.value?.currentTrick.plays.find((play) => play.position === pos) ?? null;
  }

  /** 亮牌阶段/揭晓阶段四张关键牌的状态 */
  const keyCardStates = computed(() => {
    const current = deal.value;
    return KEY_CARDS.map((card) => {
      const lit = current?.litCards.includes(card) ?? false;
      const auto = current?.autoLitCards.includes(card) ?? false;
      // 关键牌打出后已不在任何手牌中，此处只做安全查找，不能抛错。
      const holder = current
        ? ALL_POSITIONS.find((pos) => current.hands[pos].includes(card)) ?? null
        : null;
      return {
        card,
        lit,
        auto,
        holder,
        litBy: current?.litBy[card] ?? null,
      };
    });
  });

  function teamCollectedPoints(team: Team): number {
    return ALL_POSITIONS.filter((pos) => teamOf(pos) === team).reduce(
      (sum, pos) => sum + collectedBasePoints(pos),
      0,
    );
  }

  /** 结算弹窗用：本局当前小分（含本副） */
  const roundSummaryText = computed(() => {
    if (!round.result) return '';
    return `${resultText(round.result.result)} · ${round.result.reason}`;
  });

  /** 主页面与结算弹窗共用的下一步按钮文案 */
  const nextStepLabel = computed(() => {
    if (phase.value !== 'scoring') return '';
    const result = round.result;
    if (!result) return '下一副';

    const record: RoundRecord = {
      roundNumber: round.number,
      isExtra: round.isExtra,
      dealsPlayed: round.dealsPlayed,
      smallScores: { ...round.smallScores },
      newPigHeads: { ...result.newPigHeads },
      winner: result.winner,
      loser: result.loser,
      result: result.result,
      endReason: result.endReason,
      slam: result.slam,
      totalPigHeadsAfter: {
        A: match.totalPigHeads.A + result.newPigHeads.A,
        B: match.totalPigHeads.B + result.newPigHeads.B,
      },
      note: result.reason,
    };
    const outcome = resolveMatch(match.format, record.totalPigHeadsAfter, [
      ...match.rounds,
      record,
    ]);
    return outcome.finished ? '查看盘终结果' : '进入下一局';
  });

  /** 某张牌是否已经离开所有手牌（打出后亮牌区会降亮度显示） */
  function isCardPlayed(card: number): boolean {
    const current = deal.value;
    if (!current) return false;
    return !ALL_POSITIONS.some((pos) => current.hands[pos].includes(card));
  }

  function closeDealResult(): void {
    if (dealResultVisible.value) dealResultDismissed.value = true;
  }

  function openDealResult(): void {
    if (dealResultVisible.value) dealResultDismissed.value = false;
  }

  /**
   * 打开对局记录/复盘。
   * @param dealIndex dealHistory 中的下标；传入时默认直接切到复盘页并定位该副。
   * @param tab 显式指定打开的页签。
   */
  function openRecord(
    dealIndex: number | null = null,
    tab: RecordTab = dealIndex === null ? 'events' : 'replay',
  ): void {
    recordDealIndex.value =
      dealIndex !== null && dealIndex >= 0 && dealIndex < dealHistory.value.length
        ? dealIndex
        : null;
    recordTab.value = tab;
    recordVisible.value = true;
  }

  function setRecordVisible(visible: boolean): void {
    recordVisible.value = visible;
    if (!visible) recordDealIndex.value = null;
  }

  /* ------------------------------------------------------------------ *
   * 个人范例学习库
   * ------------------------------------------------------------------ */

  function openPersonalLibrary(): void {
    personalLibraryVisible.value = true;
  }

  function setPersonalLibraryVisible(visible: boolean): void {
    personalLibraryVisible.value = visible;
    if (!visible) personalLibraryMessage.value = '';
  }

  function updatePersonalLibrarySettings(
    settings: Partial<PersonalLibraryState['settings']>,
  ): void {
    personalLibrary.value = normalizePersonalLibrary({
      ...personalLibrary.value,
      settings: { ...personalLibrary.value.settings, ...settings },
    });
    persistPersonalLibrary();
  }

  function deletePersonalLight(id: string): void {
    const before = personalLibrary.value.lights.length;
    personalLibrary.value.lights = personalLibrary.value.lights.filter((item) => item.id !== id);
    if (personalLibrary.value.lights.length !== before) {
      persistPersonalLibrary();
      personalLibraryMessage.value = '已删除 1 条亮牌范例';
    }
  }

  function deletePersonalPlay(id: string): void {
    const before = personalLibrary.value.plays.length;
    personalLibrary.value.plays = personalLibrary.value.plays.filter((item) => item.id !== id);
    if (personalLibrary.value.plays.length !== before) {
      persistPersonalLibrary();
      personalLibraryMessage.value = '已删除 1 条出牌范例';
    }
  }

  function clearPersonalLibrary(): void {
    personalLibrary.value = {
      ...personalLibrary.value,
      lights: [],
      plays: [],
      updatedAt: new Date().toISOString(),
    };
    persistPersonalLibrary();
    personalLibraryMessage.value = '已清空个人亮牌库与出牌库';
  }

  function exportPersonalLibrary(): string {
    return exportPersonalLibraryJson(personalLibrary.value);
  }

  function importPersonalLibrary(json: string): { ok: boolean; error?: string } {
    try {
      personalLibrary.value = importPersonalLibraryJson(json);
      persistPersonalLibrary();
      personalLibraryMessage.value = '个人学习库导入成功';
      return { ok: true };
    } catch (error) {
      return { ok: false, error: error instanceof Error ? error.message : String(error) };
    }
  }

  /* ------------------------------------------------------------------ *
   * 牌例归档：原始牌谱导出 / 导入 / 重新推导
   * ------------------------------------------------------------------ */

  interface ArchiveExportOptions {
    includeDerived?: boolean;
    includeEvents?: boolean;
    capture?: ArchiveCaptureLevel;
    lastCardsThreshold?: number;
    probabilityTemperature?: number;
    pretty?: boolean;
    /** 导出范围：当前这副 / 当前整局 / 指定局·副 / 全部局。 */
    scope?: ArchiveScope;
    roundNumber?: number;
    dealIndex?: number;
  }

  /** 由当前对局生成牌例归档；raw 始终来自实际发生的发牌、亮牌、出牌与结算。 */
  function exportMatchArchive(options: ArchiveExportOptions = {}): MatchArchive {
    const currentRound =
      round.dealsPlayed > 0 || round.result !== null
        ? {
            number: round.number,
            isExtra: round.isExtra,
            smallScores: { ...round.smallScores },
            newPigHeads: { ...round.newPigHeads },
            dealsPlayed: round.dealsPlayed,
            lastPigCollector: round.lastPigCollector,
            result: round.result,
          }
        : null;
    return buildMatchArchive({
      deals: dealHistory.value,
      format: match.format,
      seed: match.seed,
      config: { ...config },
      rounds: match.rounds.map((item) => ({
        ...item,
        smallScores: { ...item.smallScores },
        newPigHeads: { ...item.newPigHeads },
        totalPigHeadsAfter: { ...item.totalPigHeadsAfter },
      })),
      currentRound,
      match: {
        totalPigHeads: { ...match.totalPigHeads },
        winner: match.winner,
        reason: match.reason,
        finished: match.finished,
      },
      events: options.includeEvents ? [...events.value] : undefined,
      includeDerived: options.includeDerived ?? true,
      includeEvents: options.includeEvents ?? false,
      capture: options.capture ?? 'analysis',
      lastCardsThreshold: options.lastCardsThreshold,
      probabilityTemperature: options.probabilityTemperature,
      scope: options.scope ?? 'all',
      roundNumber: options.roundNumber,
      dealIndex: options.dealIndex,
    });
  }

  /** 导出归档 JSON；默认包含 derived，便于直接复盘。 */
  function exportMatchArchiveJson(options: ArchiveExportOptions = {}): string {
    const archive = exportMatchArchive(options);
    return serializeMatchArchive(archive, {
      includeDerived: options.includeDerived ?? true,
      pretty: options.pretty ?? true,
    });
  }

  /** 对已有归档（例如导入的牌谱）按范围切片后导出；不改变导入状态。 */
  function exportArchiveJson(
    source: MatchArchive,
    options: ArchiveExportOptions = {},
  ): string {
    const archive = sliceMatchArchive(source, {
      scope: options.scope ?? 'all',
      roundNumber: options.roundNumber,
      dealIndex: options.dealIndex,
      includeDerived: options.includeDerived,
      deriveOptions: {
        capture: options.capture ?? 'analysis',
        lastCardsThreshold: options.lastCardsThreshold,
        probabilityTemperature: options.probabilityTemperature,
      },
    });
    return serializeMatchArchive(archive, {
      includeDerived: options.includeDerived ?? true,
      pretty: options.pretty ?? true,
    });
  }

  /** 导入归档（新格式或旧审计导出）并做基本校验；只做离线分析用途。 */
  function importMatchArchive(source: string | unknown): {
    ok: boolean;
    error?: string;
    archive?: MatchArchive;
  } {
    try {
      const archive = parseMatchArchive(source);
      importedArchive.value = archive;
      importedArchiveMessage.value = `已导入 ${archive.raw.deals.length} 副 / ${archive.raw.rounds.length} 局${
        archive.derived ? '（含推导数据）' : '（仅原始数据）'
      }`;
      return { ok: true, archive };
    } catch (error) {
      const messageText = error instanceof Error ? error.message : String(error);
      importedArchiveMessage.value = `导入失败：${messageText}`;
      return { ok: false, error: messageText };
    }
  }

  /** 用新的推导模型重建导入归档，不改动 raw。 */
  function regenerateImportedArchive(
    options: DeriveMatchArchiveOptions = {},
  ): { ok: boolean; error?: string; archive?: MatchArchive } {
    if (!importedArchive.value) {
      return { ok: false, error: '尚未导入牌例归档' };
    }
    try {
      const archive = regenerateDerived(importedArchive.value, options);
      importedArchive.value = archive;
      importedArchiveMessage.value = `已用模型 ${archive.derived?.model.analyzer ?? 'unknown'} 重建 ${archive.raw.deals.length} 副推导数据`;
      return { ok: true, archive };
    } catch (error) {
      const messageText = error instanceof Error ? error.message : String(error);
      return { ok: false, error: messageText };
    }
  }

  /** 从归档展开训练/分析样本；没有 derived 时只导出 raw 一层为 null 特征。 */
  function exportArchiveSamples(source?: MatchArchive): ArchiveDecisionSample[] {
    return buildDecisionDataset(source ?? importedArchive.value ?? exportMatchArchive());
  }

  function clearImportedArchive(): void {
    importedArchive.value = null;
    importedArchiveMessage.value = '';
  }

  /* ------------------------------------------------------------------ *
   * 联机适配
   * ------------------------------------------------------------------ */

  let networkCountdownTimer: ReturnType<typeof setInterval> | null = null;

  function syncNetworkCountdown(): void {
    if (!networkMode.value || !networkDeadline.value) {
      countdown.value = 0;
      lightCountdown.value = 0;
      return;
    }
    const remaining = Math.max(
      0,
      Math.ceil((networkDeadline.value - Date.now()) / 1000),
    );
    if (phase.value === 'lighting') lightCountdown.value = remaining;
    else countdown.value = remaining;
  }

  function attachNetworkSender(sender: (message: ClientMessage) => boolean): void {
    networkSend = sender;
  }

  /** 进入联机模式：停止所有本地计时器与本地 AI 调度，改为完全由服务端快照驱动。 */
  function enterNetworkMode(): void {
    clearAllTimers();
    networkMode.value = true;
    autoPilot.value = false;
    hintCard.value = null;
    humanLightSelection.value = [];
    resetUndoHistory();
    if (networkCountdownTimer === null) {
      networkCountdownTimer = setInterval(syncNetworkCountdown, 250);
    }
  }

  function exitNetworkMode(): void {
    if (networkCountdownTimer !== null) clearInterval(networkCountdownTimer);
    networkCountdownTimer = null;
    networkMode.value = false;
    networkRoomId.value = null;
    networkIsOwner.value = false;
    networkCanAct.value = false;
    networkLegalCards.value = [];
    networkDeadline.value = null;
    networkSeats.value = { S: null, E: null, N: null, W: null };
    networkSeatKinds.value = { S: 'ai', E: 'ai', N: 'ai', W: 'ai' };
    networkHandSizes.value = { S: 0, E: 0, N: 0, W: 0 };
    networkUserId.value = null;
    networkSeated.value = false;
    mySeat.value = 'S';
    countdown.value = 0;
    lightCountdown.value = 0;
  }

  function applySeatKinds(seats: Record<Position, SeatView | null>): void {
    networkSeats.value = seats;
    const kinds = { ...networkSeatKinds.value };
    for (const pos of ALL_POSITIONS) {
      kinds[pos] = seats[pos]?.kind ?? 'ai';
    }
    networkSeatKinds.value = kinds;
  }

  function applyNetworkRoom(room: RoomView): void {
    networkMode.value = true;
    networkRoomId.value = room.id;
    networkUserId.value = room.yourUserId;
    networkIsOwner.value = room.ownerId === room.yourUserId;
    networkSeated.value = room.yourSeat !== null;
    if (room.yourSeat) mySeat.value = room.yourSeat;
    applySeatKinds(room.seats);
    if (room.phase === 'lobby') {
      phase.value = 'idle';
      deal.value = null;
      networkCanAct.value = false;
      networkLegalCards.value = [];
      networkDeadline.value = null;
      message.value = '等待房主开始对局…';
    }
  }

  function applyNetworkGame(view: GameView | null): void {
    if (!view) return;
    const wasLighting = phase.value === 'lighting';
    networkMode.value = true;
    networkSeated.value = view.yourSeat !== null;
    mySeat.value = view.yourSeat ?? mySeat.value;
    phase.value = view.phase;
    Object.assign(config, view.config);
    Object.assign(match, view.match);
    Object.assign(round, view.round);
    deal.value = view.deal ? clonePlain(view.deal) : null;
    message.value = view.message;
    settling.value = view.settling;
    fastPlay.value = view.fastPlay;
    remainingRevealed.value = view.remainingRevealed;
    earlyConclusion.value = view.earlyConclusion ? clonePlain(view.earlyConclusion) : null;
    auditInfo.value = view.auditInfo;
    events.value = view.events;
    eventSeq = events.value.reduce((max, event) => Math.max(max, event.seq), 0);
    dealHistory.value = view.dealHistory;
    dealProgress.value = view.dealProgress;
    networkCanAct.value = view.canAct;
    networkLegalCards.value = view.legalCards;
    networkDeadline.value = view.deadline;
    networkHandSizes.value = view.handSizes;
    applySeatKinds(view.seats);
    isAiThinking.value = false;
    syncNetworkCountdown();

    if (view.phase === 'lighting' && view.deal && !view.deal.submitted[mySeat.value]) {
      const hand = view.deal.hands[mySeat.value];
      if (!wasLighting) {
        humanLightSelection.value = isAiSeat(mySeat.value)
          ? []
          : recommendLightsFor(mySeat.value);
      } else {
        const kept = humanLightSelection.value.filter((card) => hand.includes(card));
        if (kept.length !== humanLightSelection.value.length) {
          humanLightSelection.value = kept;
        }
      }
    } else if (view.phase !== 'lighting') {
      humanLightSelection.value = [];
    }
  }

  /** 座位显示名：单机模式沿用“方位+机器人”，联机模式显示玩家名或 AI 标记。 */
  function seatDisplayName(pos: Position): string {
    if (!networkMode.value) {
      return pos === mySeat.value ? `${seatName(pos)}（你）` : `${seatName(pos)}${pos}_机器人`;
    }
    const seat = networkSeats.value[pos];
    if (!seat) return `${seatName(pos)} · 空位`;
    if (seat.kind === 'ai') return `${seat.name || 'AI'}（AI）`;
    return seat.userId && seat.userId === networkUserId.value
      ? `${seat.name}（你）`
      : seat.name;
  }

  return {
    // state
    phase,
    config,
    match,
    round,
    deal,
    message,
    isAiThinking,
    settling,
    autoPilot,
    dealProgress,
    countdown,
    lightCountdown,
    humanLightSelection,
    hintCard,
    auditInfo,
    events,
    dealHistory,
    importedArchive,
    importedArchiveMessage,
    remainingRevealed,
    earlyConclusion,
    fastPlay,
    earlyConclusionText,
    lightRuleRuntime,
    recordVisible,
    recordDealIndex,
    recordTab,
    personalLibrary,
    personalLibraryVisible,
    personalLibraryMessage,
    humanSeats,
    mySeat,
    networkMode,
    networkRoomId,
    networkIsOwner,
    networkSeats,
    networkSeatKinds,
    networkCanAct,
    networkDeadline,
    networkHandSizes,
    networkUserId,
    networkSeated,
    situationVisible,
    seatInsights,
    insightSnapshots,
    deepSearchRunning,

    // computed
    humanSubmittedLight,
    canHumanPlay,
    legalCards,
    isHumanTurn,
    lightCountdownVisible,
    playCountdownVisible,
    playCountdownFor,
    dealResultVisible,
    dealResultOpen,
    matchResultVisible,
    roundEnded,
    currentTrick,
    allLit,
    teamScores,
    submittedSeatCount,
    firstLeadStatus,
    countdownText,
    hintText,
    recommendedCard,
    playRecommendation,
    situationInsight,
    deepSearch,
    canDeepSearch,
    keyCardStates,
    roundSummaryText,
    nextStepLabel,
    canUndoHumanPlay,
    undoStepsRemaining,
    enemyHasHuman,
    personalLibrarySummary,

    // actions
    startMatch,
    returnToIdle,
    startDeal,
    beginLighting,
    toggleHumanLight,
    submitHumanLight,
    humanPlay,
    advanceAfterDeal,
    enterNetworkMode,
    exitNetworkMode,
    applyNetworkRoom,
    applyNetworkGame,
    attachNetworkSender,
    closeDealResult,
    openDealResult,
    openRecord,
    setRecordVisible,
    setSeatHuman,
    setAutoPilot,
    requestHint,
    clearHint,
    undoHumanPlay,
    openSituation,
    setSituationVisible,
    runDeepSearch,
    applyDeepSearchBest,
    refreshSeatInsights,
    openPersonalLibrary,
    setPersonalLibraryVisible,
    updatePersonalLibrarySettings,
    deletePersonalLight,
    deletePersonalPlay,
    clearPersonalLibrary,
    exportPersonalLibrary,
    importPersonalLibrary,
    applyLightRule,
    restoreDefaultLightRule,
    exportLightRuleJson,
    exportMatchArchive,
    exportMatchArchiveJson,
    exportArchiveJson,
    importMatchArchive,
    regenerateImportedArchive,
    exportArchiveSamples,
    clearImportedArchive,

    // helpers
    isAiSeat,
    isHumanSeat,
    seatDisplayName,
    visibleHand,
    sortedHand,
    legalCardsFor,
    seatLitCards,
    seatLightCount,
    collectedBasePoints,
    collectedCards,
    seatStatus,
    trickPlayFor,
    isCardPlayed,
    teamCollectedPoints,
    dealtCount,
    formatSigned,
  };
});
