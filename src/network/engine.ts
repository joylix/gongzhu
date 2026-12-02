/**
 * 联机房间 / 对局权威引擎。
 *
 * - 不依赖 Vue、Pinia 或浏览器；由 Node 服务端运行，测试可注入手动调度器。
 * - 所有状态转换由引擎完成，客户端只提交操作意图。
 * - 通过 `getRoomView` / `getGameView` 按查看者身份裁剪信息：
 *   其他座位手牌、未揭晓亮牌、发牌种子都不会下发。
 */

import {
  KEY_CARDS,
  PIG,
  SPADE_3,
  cardLabel,
  getRank,
  getSuit,
  isKeyCard,
} from '../models/card';
import {
  ALL_POSITIONS,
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
  resolveMatch,
  trickBasePoints,
  type DealConclusion,
} from '../core/rules';
import { scoreDeal } from '../core/scoring';
import { chooseLights, choosePlay, lightSamplingSalt } from '../core/ai';
import { buildPlayObservation } from '../core/aiObservation';
import { cloneDefaultLightRule } from '../rules/lightRuleConfig';
import { PLAY_POLICY_VERSION } from '../core/playParams';
import type { ErrorCode, GameView, RoomView, SeatKind, SeatView } from './protocol';

/** 与本地单机版保持一致的时间节奏。 */
export const NET_DEAL_MS = 1250;
export const NET_REVEAL_MS = 2300;
export const NET_TRICK_DISPLAY_MS = 2000;
export const NET_TRICK_WINNER_HOLD_MS = 620;
export const NET_TRICK_PRE_WINNER_MS = NET_TRICK_DISPLAY_MS - NET_TRICK_WINNER_HOLD_MS;
export const NET_SINGLE_CARD_AUTO_MS = 300;
export const NET_FAST_PLAY_DELAY_MS = 500;
export const NET_FAST_TRICK_DISPLAY_MS = 1000;
/** 结算页停留上限；到点后自动进入下一副，避免房主离开导致卡局。 */
export const NET_SCORING_AUTO_ADVANCE_MS = 30_000;

export interface EngineScheduler {
  setTimeout(fn: () => void, ms: number): unknown;
  clearTimeout(id: unknown): void;
  now(): number;
}

const defaultScheduler: EngineScheduler = {
  setTimeout: (fn, ms) => setTimeout(fn, ms),
  clearTimeout: (id) => clearTimeout(id as ReturnType<typeof setTimeout>),
  now: () => Date.now(),
};

export interface EngineHooks {
  onChange?: (engine: MatchEngine) => void;
}

export interface EnginePlayer {
  userId: string;
  name: string;
  seat: Position | null;
  connected: boolean;
}

interface EngineSeat {
  position: Position;
  kind: SeatKind;
  userId: string | null;
  name: string;
  connected: boolean;
  ready: boolean;
}

export type EngineResult = { ok: true } | { ok: false; code: ErrorCode; message: string };

export interface EngineOptions {
  id: string;
  ownerId: string;
  ownerName: string;
  config?: Partial<GameConfig>;
  scheduler?: EngineScheduler;
  hooks?: EngineHooks;
  /** 测试可固定发牌种子；正式房间留空则随机。 */
  seed?: number;
}

type RoomPhase = 'lobby' | Exclude<Phase, 'idle'>;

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

function nextSeat(pos: Position): Position {
  const order: Position[] = ['S', 'E', 'N', 'W'];
  return order[(order.indexOf(pos) + 1) % 4];
}

function normalizeConfig(input: Partial<GameConfig>, base: GameConfig): GameConfig {
  const format: MatchFormat = input.format === 8 ? 8 : input.format === 5 ? 5 : base.format;
  const dealLimit = Math.max(1, Math.min(60, Math.round(input.dealLimit ?? base.dealLimit)));
  return {
    format,
    dealLimit,
    autoLightLastOne:
      typeof input.autoLightLastOne === 'boolean' ? input.autoLightLastOne : base.autoLightLastOne,
    lightSeconds: normalizeCountdownSeconds(
      input.lightSeconds ?? base.lightSeconds,
      base.lightSeconds,
    ),
    playSeconds: normalizeCountdownSeconds(
      input.playSeconds ?? base.playSeconds,
      base.playSeconds,
    ),
    disconnectSeconds: Math.max(
      0,
      Math.min(600, Math.round(input.disconnectSeconds ?? base.disconnectSeconds)),
    ),
    aiDelayMs: Math.max(100, Math.min(5000, Math.round(input.aiDelayMs ?? base.aiDelayMs))),
  };
}

function aiName(pos: Position): string {
  return `AI·${seatName(pos)}`;
}

function conclusionMessage(conclusion: DealConclusion, recipient: Position): string {
  switch (conclusion.reason) {
    case 'TOP_CARDS':
      return `${seatName(recipient)}手中剩余牌均为场上最大牌，亮开所有人剩余手牌，进入快速收尾`;
    case 'ALL_SCORING_COLLECTED':
      return '红桃与猪、羊、变压器均已归属，进入快速收尾';
    case 'HARMLESS_REMAINDER':
      return '剩余牌均无分值且不影响全红与变压器，进入快速收尾';
  }
}

export class MatchEngine {
  readonly id: string;
  private readonly scheduler: EngineScheduler;
  private readonly hooks: EngineHooks;
  private readonly fixedSeed?: number;

  private ownerId: string;
  private config: GameConfig;
  private roomPhase: RoomPhase = 'lobby';
  private seats: Record<Position, EngineSeat | null> = {
    S: null,
    E: null,
    N: null,
    W: null,
  };
  private players = new Map<string, EnginePlayer>();

  private match: MatchState = newMatchState(DEFAULT_CONFIG.format, 0);
  private round: RoundState = newRoundState(1, false);
  private deal: DealState | null = null;
  private auditInfo: AuditInfo | null = null;
  private events: GameEvent[] = [];
  private dealHistory: DealRecord[] = [];
  private eventSeq = 0;
  private message = '等待玩家入座，房主开始后空位由 AI 补位';

  private timers = new Set<unknown>();
  private deadline: number | null = null;
  private settling = false;
  private fastPlay = false;
  private remainingRevealed = false;
  private earlyConclusion: DealConclusion | null = null;
  private scoringAutoAdvanceAt: number | null = null;
  private actionResults = new Map<string, EngineResult>();
  private ownerTransferTimer: unknown = null;
  private destroyed = false;
  private initialized = false;

  constructor(options: EngineOptions) {
    this.id = options.id;
    this.ownerId = options.ownerId;
    this.fixedSeed = options.seed;
    this.scheduler = options.scheduler ?? defaultScheduler;
    this.hooks = options.hooks ?? {};
    this.config = normalizeConfig(options.config ?? {}, { ...DEFAULT_CONFIG });
    this.addPlayer(options.ownerId, options.ownerName);
    // 房主默认坐南家，仍可在开始前自行换座。
    this.seats.S = {
      position: 'S',
      kind: 'human',
      userId: options.ownerId,
      name: options.ownerName,
      connected: true,
      ready: false,
    };
    this.players.get(options.ownerId)!.seat = 'S';
    this.initialized = true;
  }

  /* ------------------------------------------------------------------ *
   * 房间管理
   * ------------------------------------------------------------------ */

  get phase(): RoomPhase {
    return this.roomPhase;
  }

  get owner(): string {
    return this.ownerId;
  }

  get playerCount(): number {
    return this.players.size;
  }

  get connectedHumanCount(): number {
    return [...this.players.values()].filter((player) => player.connected).length;
  }

  addPlayer(userId: string, name: string): void {
    const existing = this.players.get(userId);
    if (existing) {
      existing.name = name || existing.name;
      existing.connected = true;
      const seat = existing.seat;
      if (seat && this.seats[seat]?.userId === userId) {
        this.seats[seat]!.name = existing.name;
        this.seats[seat]!.connected = true;
      }
    } else {
      this.players.set(userId, {
        userId,
        name: name || `玩家${this.players.size + 1}`,
        seat: null,
        connected: true,
      });
    }
    // 房主失联且没有待执行的转移时会重新计时，避免房间长期没有可操作的房主。
    this.scheduleOwnerTransferIfNeeded();
    this.emit();
  }

  hasPlayer(userId: string): boolean {
    return this.players.has(userId);
  }

  seatOf(userId: string): Position | null {
    return this.players.get(userId)?.seat ?? null;
  }

  isOwner(userId: string): boolean {
    return this.ownerId === userId;
  }

  takeSeat(userId: string, seat: Position): EngineResult {
    if (this.roomPhase !== 'lobby') {
      return { ok: false, code: 'WRONG_PHASE', message: '对局已开始，不能更换座位' };
    }
    const player = this.players.get(userId);
    if (!player) {
      return { ok: false, code: 'NOT_SEATED', message: '你不在该房间中' };
    }
    const occupant = this.seats[seat];
    if (occupant && occupant.userId !== userId) {
      return { ok: false, code: 'SEAT_TAKEN', message: `${seatName(seat)}座位已被占用` };
    }
    if (player.seat) {
      const old = this.seats[player.seat];
      if (old && old.userId === userId) this.seats[player.seat] = null;
    }
    this.seats[seat] = {
      position: seat,
      kind: 'human',
      userId,
      name: player.name,
      connected: player.connected,
      ready: false,
    };
    player.seat = seat;
    this.message = `${player.name} 入座${seatName(seat)}`;
    this.emit();
    return { ok: true };
  }

  standUp(userId: string): EngineResult {
    if (this.roomPhase !== 'lobby') {
      return { ok: false, code: 'WRONG_PHASE', message: '对局已开始，不能离开座位' };
    }
    const player = this.players.get(userId);
    if (!player || !player.seat) return { ok: true };
    const seat = this.seats[player.seat];
    if (seat && seat.userId === userId) this.seats[player.seat] = null;
    player.seat = null;
    this.emit();
    return { ok: true };
  }

  setReady(userId: string, ready: boolean): EngineResult {
    if (this.roomPhase !== 'lobby') {
      return { ok: false, code: 'WRONG_PHASE', message: '对局已开始' };
    }
    const player = this.players.get(userId);
    if (!player || !player.seat) {
      return { ok: false, code: 'NOT_SEATED', message: '请先选择座位' };
    }
    const seat = this.seats[player.seat];
    if (seat) seat.ready = ready;
    this.emit();
    return { ok: true };
  }

  updateConfig(userId: string, input: Partial<GameConfig>): EngineResult {
    if (userId !== this.ownerId) {
      return { ok: false, code: 'NOT_OWNER', message: '只有房主可以修改房间设置' };
    }
    if (this.roomPhase !== 'lobby') {
      return { ok: false, code: 'WRONG_PHASE', message: '对局已开始，不能修改设置' };
    }
    this.config = normalizeConfig(input, this.config);
    this.emit();
    return { ok: true };
  }

  start(userId: string): EngineResult {
    if (userId !== this.ownerId) {
      return { ok: false, code: 'NOT_OWNER', message: '只有房主可以开始对局' };
    }
    if (this.roomPhase !== 'lobby') {
      return { ok: false, code: 'WRONG_PHASE', message: '对局已经开始' };
    }
    if (!this.seatOf(userId)) {
      return { ok: false, code: 'NOT_SEATED', message: '请先选择一个座位再开始' };
    }
    this.fillEmptySeatsWithAi();
    this.beginMatch();
    return { ok: true };
  }

  restart(userId: string): EngineResult {
    if (userId !== this.ownerId) {
      return { ok: false, code: 'NOT_OWNER', message: '只有房主可以再来一盘' };
    }
    if (this.roomPhase !== 'matchEnd') {
      return { ok: false, code: 'WRONG_PHASE', message: '当前不在盘终结算' };
    }
    this.fillEmptySeatsWithAi();
    this.beginMatch();
    return { ok: true };
  }

  disconnect(userId: string): void {
    const player = this.players.get(userId);
    if (!player) return;
    player.connected = false;
    if (player.seat) {
      const seat = this.seats[player.seat];
      if (seat && seat.userId === userId) seat.connected = false;
    }

    if (this.roomPhase === 'lobby') {
      // 大厅阶段直接释放座位，重连后可以重新入座。
      this.standUp(userId);
    } else {
      if (this.roomPhase === 'lighting') this.scheduleLightingTimers();
      if (
        this.roomPhase === 'playing' &&
        this.deal &&
        this.deal.nextPlayer === player.seat &&
        !this.settling
      ) {
        this.scheduleTurn();
      }
    }
    // 房主短暂断线（例如刷新页面）时保留房主身份，超过保留时长仍未回来才转移。
    this.scheduleOwnerTransferIfNeeded();
    this.emit();
  }

  reconnect(userId: string): void {
    const player = this.players.get(userId);
    if (!player) return;
    player.connected = true;
    if (userId === this.ownerId) this.cancelOwnerTransfer();
    if (player.seat) {
      const seat = this.seats[player.seat];
      if (seat && seat.userId === userId) seat.connected = true;
    }
    if (this.roomPhase === 'lighting') this.scheduleLightingTimers();
    if (
      this.roomPhase === 'playing' &&
      this.deal &&
      this.deal.nextPlayer === player.seat &&
      !this.settling &&
      !this.fastPlay
    ) {
      this.scheduleTurn();
    }
    this.emit();
  }

  removePlayer(userId: string): void {
    const player = this.players.get(userId);
    if (!player) return;
    if (this.roomPhase === 'lobby' && player.seat) {
      const seat = this.seats[player.seat];
      if (seat && seat.userId === userId) this.seats[player.seat] = null;
    }
    this.players.delete(userId);
    // 主动退房属于立即离场，不需要等待断线保留时长。
    this.transferOwnerIfNeeded();
    this.emit();
  }

  destroy(): void {
    this.destroyed = true;
    this.cancelOwnerTransfer();
    this.clearTimers();
    this.players.clear();
  }

  get isDestroyed(): boolean {
    return this.destroyed;
  }

  /* ------------------------------------------------------------------ *
   * 玩家操作
   * ------------------------------------------------------------------ */

  submitLight(userId: string, cards: number[], actionId?: string): EngineResult {
    const cached = this.cachedAction(userId, actionId);
    if (cached) return cached;
    const result = this.doSubmitLight(userId, cards);
    this.cacheAction(userId, actionId, result);
    return result;
  }

  private doSubmitLight(userId: string, cards: number[]): EngineResult {
    const seat = this.requireHumanSeat(userId);
    if (!seat.ok) return seat;
    if (this.roomPhase !== 'lighting') {
      return { ok: false, code: 'WRONG_PHASE', message: '当前不在亮牌阶段' };
    }
    const current = this.deal;
    if (!current) return { ok: false, code: 'WRONG_PHASE', message: '当前没有进行中的牌局' };
    if (current.submitted[seat.seat]) {
      return { ok: false, code: 'ALREADY_SUBMITTED', message: '你已经提交过亮牌' };
    }
    const unique = [...new Set(cards)].filter(
      (card) => isKeyCard(card) && current.hands[seat.seat].includes(card),
    );
    if (unique.length !== [...new Set(cards)].length) {
      return { ok: false, code: 'ILLEGAL_LIGHT', message: '只能亮出自己手中的关键牌' };
    }
    this.submitLightInternal(seat.seat, unique, 'human');
    return { ok: true };
  }

  playCard(userId: string, card: number, actionId?: string): EngineResult {
    const cached = this.cachedAction(userId, actionId);
    if (cached) return cached;
    const result = this.doPlayCard(userId, card);
    this.cacheAction(userId, actionId, result);
    return result;
  }

  private doPlayCard(userId: string, card: number): EngineResult {
    const seat = this.requireHumanSeat(userId);
    if (!seat.ok) return seat;
    if (this.roomPhase !== 'playing') {
      return { ok: false, code: 'WRONG_PHASE', message: '当前不在出牌阶段' };
    }
    const current = this.deal;
    if (!current) return { ok: false, code: 'WRONG_PHASE', message: '当前没有进行中的牌局' };
    if (this.settling) {
      return { ok: false, code: 'WRONG_PHASE', message: '本墩正在结算' };
    }
    if (this.fastPlay) {
      return { ok: false, code: 'WRONG_PHASE', message: '已进入快速收尾，由系统自动出牌' };
    }
    if (current.nextPlayer !== seat.seat) {
      return { ok: false, code: 'NOT_YOUR_TURN', message: '还没有轮到你出牌' };
    }
    const legal = this.legalCardsFor(seat.seat);
    if (!legal.includes(card)) {
      return { ok: false, code: 'ILLEGAL_CARD', message: '该牌不在合法出牌集合中' };
    }
    this.applyPlay(seat.seat, card, {});
    return { ok: true };
  }

  advance(userId: string): EngineResult {
    if (this.roomPhase !== 'scoring') {
      return { ok: false, code: 'WRONG_PHASE', message: '当前不在副结算阶段' };
    }
    if (userId !== this.ownerId) {
      return { ok: false, code: 'NOT_OWNER', message: '只有房主可以进入下一副' };
    }
    this.advanceInternal();
    return { ok: true };
  }

  /* ------------------------------------------------------------------ *
   * 视图
   * ------------------------------------------------------------------ */

  getRoomView(viewerId: string): RoomView {
    const seats = {} as Record<Position, SeatView | null>;
    for (const pos of ALL_POSITIONS) seats[pos] = this.seatView(pos);
    const players = [...this.players.values()].map((player) => ({
      userId: player.userId,
      name: player.name,
      seat: player.seat,
      connected: player.connected,
      isOwner: player.userId === this.ownerId,
    }));
    const yourSeat = this.seatOf(viewerId);
    return {
      id: this.id,
      ownerId: this.ownerId,
      phase:
        this.roomPhase === 'lobby'
          ? 'lobby'
          : this.roomPhase === 'matchEnd'
            ? 'matchEnd'
            : 'playing',
      config: { ...this.config },
      seats,
      players,
      yourUserId: viewerId,
      yourSeat,
      canStart:
        viewerId === this.ownerId && this.roomPhase === 'lobby' && this.seatOf(viewerId) !== null,
      started: this.roomPhase !== 'lobby',
    };
  }

  getGameView(viewerId: string): GameView | null {
    if (this.roomPhase === 'lobby') return null;
    const seat = this.seatOf(viewerId);
    const current = this.deal;
    const finished = this.roomPhase === 'scoring' || this.roomPhase === 'matchEnd';
    const reveal =
      this.roomPhase === 'revealing' ||
      this.roomPhase === 'playing' ||
      finished ||
      this.remainingRevealed;
    const hands = emptyHands();
    const originalHands = emptyHands();
    const submissions: Record<Position, number[]> = { S: [], E: [], N: [], W: [] };
    const handSizes: Record<Position, number> = { S: 0, E: 0, N: 0, W: 0 };

    if (current) {
      for (const pos of ALL_POSITIONS) {
        handSizes[pos] = current.hands[pos].length;
        const visibleHand = pos === seat || this.remainingRevealed || finished;
        hands[pos] = visibleHand ? [...current.hands[pos]] : [];
        originalHands[pos] =
          pos === seat || this.remainingRevealed || finished
            ? [...current.originalHands[pos]]
            : [];
        submissions[pos] =
          pos === seat || reveal || finished ? [...current.submissions[pos]] : [];
      }
    }

    const sanitizedDeal: DealState | null = current
      ? {
          ...current,
          hands,
          originalHands,
          submissions,
          litCards: reveal ? [...current.litCards] : [],
          litBy: reveal ? { ...current.litBy } : {},
          autoLitCards: reveal ? [...current.autoLitCards] : [],
          allKeyCardsLit: reveal ? current.allKeyCardsLit : false,
          seed: finished ? current.seed : 0,
        }
      : null;

    const canAct =
      !!seat &&
      ((this.roomPhase === 'lighting' && !current?.submitted[seat]) ||
        (this.roomPhase === 'playing' &&
          !this.settling &&
          !this.fastPlay &&
          current?.nextPlayer === seat));

    const seats = {} as Record<Position, SeatView | null>;
    for (const pos of ALL_POSITIONS) seats[pos] = this.seatView(pos);

    return {
      phase: this.roomPhase,
      config: { ...this.config },
      // 联机视图永不暴露整盘发牌种子；当前副种子只在结算后随 deal.seed 公开。
      match: { ...this.match, seed: 0 },
      round: this.round,
      deal: sanitizedDeal,
      message: this.message,
      yourSeat: seat,
      canAct,
      legalCards:
        canAct && this.roomPhase === 'playing' && seat ? this.legalCardsFor(seat) : [],
      handSizes,
      deadline: this.deadline,
      dealProgress: 52,
      settling: this.settling,
      fastPlay: this.fastPlay,
      remainingRevealed: this.remainingRevealed,
      earlyConclusion: this.earlyConclusion,
      auditInfo: finished ? this.auditInfo : null,
      events: this.publicEvents(),
      dealHistory: this.dealHistory,
      seats,
    };
  }

  /* ------------------------------------------------------------------ *
   * 对局流程
   * ------------------------------------------------------------------ */

  private beginMatch(): void {
    this.clearTimers();
    const matchSeed = this.fixedSeed ?? randomSeed();
    this.match = newMatchState(this.config.format, matchSeed);
    this.round = newRoundState(1, false);
    this.deal = null;
    this.auditInfo = null;
    this.events = [];
    this.dealHistory = [];
    this.eventSeq = 0;
    this.deadline = null;
    this.settling = false;
    this.fastPlay = false;
    this.remainingRevealed = false;
    this.earlyConclusion = null;
    this.scoringAutoAdvanceAt = null;
    this.message = `${this.config.format}局制开始，南北队 vs 东西队`;
    this.logEvent(
      'MATCH_STARTED',
      `${this.config.format}局制开始；A队=南北，B队=东西；发牌种子 #${matchSeed}；单局上限 ${this.config.dealLimit} 副；亮牌 ${
        this.config.lightSeconds > 0 ? `${this.config.lightSeconds}s` : '不限时'
      } / 出牌 ${this.config.playSeconds > 0 ? `${this.config.playSeconds}s` : '不限时'}；第四张自动亮${
        this.config.autoLightLastOne ? '开启' : '关闭'
      }`,
    );
    this.startRound(1);
  }

  private startRound(number: number): void {
    this.clearTimers();
    const isExtra = this.match.format === 5 && number > 5;
    this.round = newRoundState(number, isExtra);
    this.message = isExtra ? `加赛第 ${number} 局开始` : `第 ${number} 局开始`;
    this.startDeal();
  }

  private startDeal(): void {
    this.clearTimers();
    const dealIndex = this.round.dealsPlayed + 1;
    const seed = (this.match.seed + this.round.number * 7919 + dealIndex * 104729) >>> 0;
    const { hands, audit } = dealWithSeed(seed);
    this.auditInfo = audit;

    const leader: Position =
      this.round.dealsPlayed === 0
        ? findCardHolder(hands, SPADE_3)
        : (this.round.lastPigCollector ?? 'S');
    const openingDeal = this.round.dealsPlayed === 0;

    this.deal = {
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

    this.roomPhase = 'dealing';
    this.deadline = null;
    this.settling = false;
    this.fastPlay = false;
    this.remainingRevealed = false;
    this.earlyConclusion = null;
    this.scoringAutoAdvanceAt = null;
    this.message = `第 ${this.round.number} 局 · 第 ${dealIndex} 副：发牌中…`;
    this.logEvent(
      'DEAL_CREATED',
      `第 ${this.round.number} 局第 ${dealIndex} 副发牌；种子 #${seed}；${seatName(leader)}领出${
        openingDeal ? '（首副持♠3，首引花色不限）' : ''
      }`,
      { position: leader },
    );
    this.emit();
    this.schedule(() => this.beginLighting(), NET_DEAL_MS);
  }

  private beginLighting(): void {
    const current = this.deal;
    if (!current || this.roomPhase !== 'dealing') return;
    this.clearTimers();
    current.phase = 'lighting';
    this.roomPhase = 'lighting';
    this.deadline =
      this.config.lightSeconds > 0
        ? this.scheduler.now() + this.config.lightSeconds * 1000
        : null;
    this.message = `亮牌阶段：选择要亮的牌后提交${
      this.config.lightSeconds > 0 ? '' : '（本局无读秒）'
    }`;
    this.scheduleLightingTimers();
    this.maybeFinishLighting();
    this.emit();
  }

  private scheduleLightingTimers(): void {
    const current = this.deal;
    if (!current || this.roomPhase !== 'lighting') return;
    this.clearTimers();
    ALL_POSITIONS.forEach((pos, index) => {
      if (current.submitted[pos]) return;
      const seat = this.seats[pos];
      if (!seat) return;
      if (!current.hands[pos].some((card) => isKeyCard(card))) {
        this.submitLightInternal(pos, [], 'auto-unique');
        return;
      }
      if (this.isAiControlled(pos)) {
        const delay = this.config.aiDelayMs + 500 + index * 260 + Math.random() * 900;
        this.schedule(() => {
          if (this.roomPhase !== 'lighting' || !this.deal || this.deal.submitted[pos]) return;
          this.submitLightInternal(pos, this.aiLightsFor(pos), 'ai');
        }, delay);
      }
    });

    if (this.config.lightSeconds > 0) {
      this.schedule(() => {
        if (this.roomPhase !== 'lighting' || !this.deal) return;
        for (const pos of ALL_POSITIONS) {
          if (!this.deal.submitted[pos]) this.submitLightInternal(pos, [], 'timeout');
        }
        this.finishLighting();
      }, this.config.lightSeconds * 1000);
    }
  }

  private aiLightsFor(pos: Position): number[] {
    const current = this.deal;
    if (!current) return [];
    return chooseLights({
      hand: current.hands[pos],
      position: pos,
      teamSmallScore: this.round.smallScores[teamOf(pos)],
      opponentSmallScore: this.round.smallScores[otherTeam(teamOf(pos))],
      dealIndex: current.index,
      litCount: current.submissions[pos].length,
      litCards: [],
      seed: lightSamplingSalt(current.seed, pos, current.index),
      rule: cloneDefaultLightRule(),
    });
  }

  private submitLightInternal(
    pos: Position,
    cards: number[],
    source: DecisionSource,
  ): void {
    const current = this.deal;
    if (!current || this.roomPhase !== 'lighting' || current.submitted[pos]) return;
    const unique = [...new Set(cards)].filter(
      (card) => isKeyCard(card) && current.hands[pos].includes(card),
    );
    current.submissions[pos] = unique;
    current.submitted[pos] = true;
    this.logEvent('PLAYER_LIGHT_SUBMITTED', `${seatName(pos)}提交亮牌：已提交`, {
      position: pos,
      source,
    });
    this.emit();
    this.maybeFinishLighting();
  }

  private maybeFinishLighting(): void {
    const current = this.deal;
    if (!current || this.roomPhase !== 'lighting') return;
    if (!ALL_POSITIONS.every((pos) => current.submitted[pos])) return;
    this.clearTimers();
    this.deadline = null;
    this.schedule(() => this.finishLighting(), 380);
    this.emit();
  }

  private finishLighting(): void {
    const current = this.deal;
    if (!current || this.roomPhase !== 'lighting') return;
    this.clearTimers();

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
    if (this.config.autoLightLastOne && litCards.length === 3) {
      const remaining = (KEY_CARDS as readonly number[]).find(
        (card) => !litCards.includes(card),
      );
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
    this.roomPhase = 'revealing';
    this.deadline = null;

    if (autoLitCards.length > 0) {
      const card = autoLitCards[0];
      this.message = `自动亮：${cardLabel(card)}（${seatName(litBy[card])}）`;
      this.logEvent(
        'AUTO_LIGHT_TRIGGERED',
        `已亮3张，自动亮最后一张：${cardLabel(card)}（${seatName(litBy[card])}）`,
        { position: litBy[card], card },
      );
    } else if (current.allKeyCardsLit) {
      this.message = '四张关键牌全部亮出！';
    } else {
      this.message = '亮牌揭晓';
    }

    this.logEvent(
      'LIGHT_REVEALED',
      litCards.length > 0
        ? `亮牌揭晓：${litCards
            .map(
              (card) =>
                `${cardLabel(card)}（${seatName(litBy[card])}${
                  autoLitCards.includes(card) ? '·自动亮' : ''
                }）`,
            )
            .join('、')}`
        : '亮牌揭晓：本副无人亮牌',
    );
    this.emit();
    this.schedule(() => this.beginPlaying(), NET_REVEAL_MS);
  }

  private beginPlaying(): void {
    const current = this.deal;
    if (!current || this.roomPhase !== 'revealing') return;
    this.clearTimers();
    current.phase = 'playing';
    this.roomPhase = 'playing';
    current.nextPlayer = current.leader;
    current.currentTrick = emptyTrick(current.leader);
    this.settling = false;
    this.fastPlay = false;
    this.remainingRevealed = false;
    this.earlyConclusion = null;
    this.message = current.openingDeal
      ? `首副：${seatName(current.leader)}持♠3领出，首引花色不限`
      : `${seatName(current.leader)}领出`;

    const conclusion = evaluateDealConclusion(
      current.hands,
      current.collected,
      current.leader,
    );
    if (conclusion) {
      this.startFastPlay(current.leader, conclusion);
      return;
    }
    this.scheduleTurn();
    this.emit();
  }

  private scheduleTurn(): void {
    const current = this.deal;
    if (!current || this.roomPhase !== 'playing' || this.settling || this.fastPlay) return;
    this.clearTimers();
    const pos = current.nextPlayer;
    const legal = this.legalCardsFor(pos);
    if (legal.length === 0) {
      this.deadline = null;
      return;
    }

    if (this.isAiControlled(pos)) {
      this.deadline = null;
      this.schedule(() => this.aiTakeTurn(pos), this.config.aiDelayMs + Math.random() * 500);
      this.emit();
      return;
    }

    if (legal.length === 1) {
      this.deadline = null;
      this.schedule(() => {
        if (
          this.roomPhase === 'playing' &&
          this.deal &&
          !this.settling &&
          this.deal.nextPlayer === pos
        ) {
          const liveLegal = this.legalCardsFor(pos);
          if (liveLegal.length === 1 && liveLegal[0] === legal[0]) {
            this.applyPlay(pos, legal[0], { single: true });
          }
        }
      }, NET_SINGLE_CARD_AUTO_MS);
      this.emit();
      return;
    }

    if (this.config.playSeconds > 0) {
      this.deadline = this.scheduler.now() + this.config.playSeconds * 1000;
      this.schedule(() => {
        if (
          this.roomPhase === 'playing' &&
          this.deal &&
          !this.settling &&
          this.deal.nextPlayer === pos
        ) {
          const liveLegal = this.legalCardsFor(pos);
          if (liveLegal.length === 0) return;
          this.applyPlay(pos, pickTimeoutCard(liveLegal), { auto: true });
        }
      }, this.config.playSeconds * 1000);
    } else {
      this.deadline = null;
    }
    this.emit();
  }

  private aiTakeTurn(pos: Position): void {
    const current = this.deal;
    if (!current || this.roomPhase !== 'playing' || this.settling || this.fastPlay) return;
    if (current.nextPlayer !== pos) return;
    const legal = this.legalCardsFor(pos);
    if (legal.length === 0) return;
    let card: number;
    try {
      const observation = buildPlayObservation({
        deal: current,
        self: pos,
        round: this.round,
        match: this.match,
        config: this.config,
        legalCards: legal,
      });
      card = choosePlay(observation);
    } catch {
      card = pickTimeoutCard(legal);
    }
    if (!legal.includes(card)) card = pickTimeoutCard(legal);
    this.applyPlay(pos, card, { ai: true });
  }

  private applyPlay(
    pos: Position,
    card: number,
    meta: { auto?: boolean; ai?: boolean; single?: boolean; fast?: boolean },
  ): void {
    const current = this.deal;
    if (!current || this.roomPhase !== 'playing' || this.settling) return;
    if (current.nextPlayer !== pos) return;
    const legal = this.legalCardsFor(pos);
    if (!legal.includes(card)) return;
    const index = current.hands[pos].indexOf(card);
    if (index < 0) return;

    this.clearTimers();
    this.deadline = null;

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

    const source: DecisionSource = meta.auto
      ? 'timeout'
      : meta.single
        ? 'auto-unique'
        : meta.fast
          ? 'fast-finish'
          : meta.ai
            ? 'ai'
            : 'human';

    if (meta.auto) {
      this.logEvent(
        'TIMEOUT_AUTO_PLAY',
        `${seatName(pos)}超时，系统按最小合法牌规则自动出 ${cardLabel(card)}`,
        { position: pos, card, source },
      );
    } else if (meta.single) {
      this.logEvent(
        'CARD_PLAYED',
        `${seatName(pos)}只剩唯一合法牌，自动出 ${cardLabel(card)}`,
        { position: pos, card, source },
      );
    } else if (meta.fast) {
      this.logEvent(
        'CARD_PLAYED',
        `${seatName(pos)}快速收尾自动出 ${cardLabel(card)}`,
        { position: pos, card, source },
      );
    } else {
      this.logEvent(
        'CARD_PLAYED',
        `${seatName(pos)}${meta.ai ? '（AI）' : ''}出 ${cardLabel(card)}`,
        { position: pos, card, source },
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
      this.settling = true;
      this.schedule(
        () => this.settleTrick(),
        this.fastPlay ? NET_FAST_TRICK_DISPLAY_MS : NET_TRICK_PRE_WINNER_MS,
      );
      this.message = this.fastPlay
        ? '四张牌已出完，展示 1 秒后继续自动出牌…'
        : '四张牌已出完，即将揭晓本墩赢家…';
      this.emit();
      return;
    }

    current.nextPlayer = nextSeat(pos);
    this.message = meta.fast
      ? `${seatName(pos)}快速收尾自动出牌：${cardLabel(card)}`
      : meta.auto
        ? `${seatName(pos)}超时自动出牌：${cardLabel(card)}`
        : meta.single
          ? `${seatName(pos)}只剩唯一合法牌，自动出牌：${cardLabel(card)}`
          : `${seatName(pos)}出 ${cardLabel(card)}`;

    if (this.fastPlay) {
      this.scheduleFastStep();
    } else {
      this.scheduleTurn();
    }
    this.emit();
  }

  private settleTrick(): void {
    const current = this.deal;
    if (!current || current.currentTrick.plays.length === 0) return;
    if (current.currentTrick.plays.length !== 4 && !(this.fastPlay && this.allHandsEmpty())) {
      return;
    }
    const winner = this.winnerOfTrickPlays(current.currentTrick.plays);
    current.currentTrick.winner = winner;
    current.currentTrick.points = trickBasePoints(current.currentTrick.plays);
    const cards = current.currentTrick.plays.map((play) => play.card);
    current.collected[winner].push(...cards);
    current.tricks.push({ ...current.currentTrick });

    const points = current.currentTrick.points;
    this.message = `${seatName(winner)}赢得本墩${
      points !== 0 ? `（${formatSigned(points)}分）` : ''
    }`;
    this.logEvent(
      'TRICK_COMPLETED',
      `第 ${current.tricks.length} 墩：${seatName(winner)}赢墩${
        points !== 0 ? `，本墩基础分 ${formatSigned(points)}` : '，本墩无分牌'
      }`,
      { position: winner },
    );

    if (this.fastPlay) {
      if (this.allHandsEmpty()) {
        this.endDeal();
        return;
      }
      current.currentTrick = emptyTrick(winner);
      current.nextPlayer = winner;
      this.settling = false;
      this.message = `${seatName(winner)}领出，快速收尾继续…`;
      this.scheduleFastStep();
      this.emit();
      return;
    }

    if (current.tricks.length === 13) {
      this.schedule(() => this.endDeal(), NET_TRICK_WINNER_HOLD_MS);
      this.emit();
      return;
    }

    const conclusion = evaluateDealConclusion(current.hands, current.collected, winner);
    current.currentTrick = emptyTrick(winner);
    current.nextPlayer = winner;
    // 赢家高亮期间保持 settling，禁止其他座位提前出牌。
    this.settling = true;

    if (conclusion) {
      this.schedule(() => {
        if (this.roomPhase !== 'playing' || this.fastPlay) return;
        this.settling = false;
        this.startFastPlay(winner, conclusion);
      }, NET_TRICK_WINNER_HOLD_MS);
    } else {
      this.schedule(() => {
        if (this.roomPhase !== 'playing' || this.fastPlay) return;
        this.settling = false;
        this.message = `${seatName(winner)}领出`;
        this.scheduleTurn();
        this.emit();
      }, NET_TRICK_WINNER_HOLD_MS);
    }
    this.emit();
  }

  private winnerOfTrickPlays(plays: CardPlay[]): Position {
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

  private startFastPlay(recipient: Position, conclusion: DealConclusion): void {
    const current = this.deal;
    if (!current || this.roomPhase !== 'playing' || this.fastPlay) return;
    this.clearTimers();
    this.settling = false;
    this.fastPlay = true;
    this.remainingRevealed = conclusion.reveal;
    this.earlyConclusion = conclusion;
    this.deadline = null;
    const text = conclusionMessage(conclusion, recipient);
    this.message = `${text}（快速收尾中）`;
    this.logEvent('DEAL_CONCLUDED', text, { position: recipient });
    this.emit();
    this.scheduleFastStep();
  }

  private scheduleFastStep(): void {
    const current = this.deal;
    if (!current || this.roomPhase !== 'playing' || !this.fastPlay) return;
    this.clearTimers();

    if (this.allHandsEmpty()) {
      this.schedule(() => {
        if (current.currentTrick.plays.length > 0) this.settleTrick();
        else this.endDeal();
      }, NET_FAST_TRICK_DISPLAY_MS);
      return;
    }

    let pos = current.nextPlayer;
    for (let i = 0; i < 4 && current.hands[pos].length === 0; i += 1) {
      pos = nextSeat(pos);
    }
    if (current.hands[pos].length === 0) return;

    if (current.currentTrick.plays.length === 0 && current.nextPlayer !== pos) {
      current.currentTrick.leader = pos;
    }
    current.nextPlayer = pos;

    this.schedule(() => {
      const live = this.deal;
      if (
        !live ||
        this.roomPhase !== 'playing' ||
        this.settling ||
        !this.fastPlay ||
        live.nextPlayer !== pos
      ) {
        return;
      }
      const legal = this.legalCardsFor(pos);
      if (legal.length === 0) {
        this.scheduleFastStep();
        return;
      }
      let card: number;
      try {
        const observation = buildPlayObservation({
          deal: live,
          self: pos,
          round: this.round,
          match: this.match,
          config: this.config,
          legalCards: legal,
        });
        card = choosePlay(observation);
      } catch {
        card = pickTimeoutCard(legal);
      }
      if (!legal.includes(card)) card = pickTimeoutCard(legal);
      this.applyPlay(pos, card, { fast: true });
    }, NET_FAST_PLAY_DELAY_MS);
  }

  private endDeal(): void {
    const current = this.deal;
    if (!current) return;
    this.clearTimers();
    this.settling = false;
    this.fastPlay = false;
    this.deadline = null;

    const pigLighter = current.litBy[PIG];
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
    current.pigCollector =
      ALL_POSITIONS.find((pos) => current.collected[pos].includes(PIG)) ?? null;
    this.round.lastPigCollector = current.pigCollector;
    this.round.dealsPlayed += 1;
    this.roomPhase = 'scoring';

    this.logEvent(
      'SCORE_CALCULATED',
      `第 ${current.index} 副结算：${ALL_POSITIONS.map(
        (pos) => `${seatName(pos)} ${formatSigned(score.breakdowns[pos].final)}`,
      ).join(' / ')}；团队本副 A ${formatSigned(score.teamScores.A)} / B ${formatSigned(
        score.teamScores.B,
      )}${score.slam.triggered ? '（满贯，正式分不参与小分）' : ''}`,
    );

    this.dealHistory.push({
      index: current.index,
      seed: current.seed,
      roundNumber: this.round.number,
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
      lightRuleVersion: cloneDefaultLightRule().meta.version,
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
      this.round.newPigHeads = { ...newPigHeads };
      this.round.result = {
        newPigHeads,
        winner: slamTeam,
        loser: opponent,
        result: slamTeam === 'A' ? 'A_WIN' : 'B_WIN',
        reason: `满贯！${seatName(
          score.slam.position,
        )}集齐猪、羊、变压器与全部13张红桃，${teamName(
          slamTeam,
        )}赢下本局；该副${score.slam.allKeyCardsLit ? '四张全亮' : '非全亮'}，${teamName(
          opponent,
        )}被画${score.slam.pigHeads}头`,
        endReason: 'SLAM',
        slam: score.slam,
      };
      this.message = `满贯！${teamName(slamTeam)}赢下本局`;
      this.logEvent(
        'PIG_HEAD_ASSIGNED',
        `满贯画头：${teamName(opponent)}被画 ${score.slam.pigHeads} 头（${
          score.slam.allKeyCardsLit ? '四张全亮' : '非全亮'
        }）`,
      );
      this.scheduleScoringAutoAdvance();
      this.emit();
      return;
    }

    this.round.smallScores.A += score.teamScores.A;
    this.round.smallScores.B += score.teamScores.B;

    const pig = evaluatePigHeads(this.round.smallScores.A, this.round.smallScores.B);
    if (pig) {
      this.round.newPigHeads = { ...pig.newPigHeads };
      this.round.result = pig;
      this.message = `画猪头！${pig.reason}`;
      this.logEvent('PIG_HEAD_ASSIGNED', pig.reason);
      this.scheduleScoringAutoAdvance();
      this.emit();
      return;
    }

    if (this.round.dealsPlayed >= this.config.dealLimit) {
      const limitResult = evaluateDealLimit(
        this.round.smallScores.A,
        this.round.smallScores.B,
      );
      this.round.newPigHeads = { ...limitResult.newPigHeads };
      this.round.result = limitResult;
      this.message = limitResult.reason;
      this.logEvent('PIG_HEAD_ASSIGNED', limitResult.reason);
      this.scheduleScoringAutoAdvance();
      this.emit();
      return;
    }

    this.message = `本副结算：A队 ${formatSigned(
      score.teamScores.A,
    )} / B队 ${formatSigned(score.teamScores.B)}，等待房主进入下一副`;
    this.scheduleScoringAutoAdvance();
    this.emit();
  }

  private scheduleScoringAutoAdvance(): void {
    this.scoringAutoAdvanceAt = this.scheduler.now() + NET_SCORING_AUTO_ADVANCE_MS;
    this.schedule(() => {
      if (this.roomPhase === 'scoring') this.advanceInternal();
    }, NET_SCORING_AUTO_ADVANCE_MS);
  }

  private advanceInternal(): void {
    if (this.roomPhase !== 'scoring') return;
    this.clearTimers();
    this.scoringAutoAdvanceAt = null;
    if (this.round.result) {
      this.finalizeRound();
      if (this.match.finished) {
        this.roomPhase = 'matchEnd';
        this.message = `盘结束：${this.match.reason}`;
        this.emit();
        return;
      }
      this.startRound(this.round.number + 1);
      return;
    }
    this.startDeal();
  }

  private finalizeRound(): void {
    const result = this.round.result;
    if (!result) return;
    this.match.totalPigHeads.A += result.newPigHeads.A;
    this.match.totalPigHeads.B += result.newPigHeads.B;

    const record: RoundRecord = {
      roundNumber: this.round.number,
      isExtra: this.round.isExtra,
      dealsPlayed: this.round.dealsPlayed,
      smallScores: { ...this.round.smallScores },
      newPigHeads: { ...result.newPigHeads },
      winner: result.winner,
      loser: result.loser,
      result: result.result,
      endReason: result.endReason,
      slam: result.slam,
      totalPigHeadsAfter: { ...this.match.totalPigHeads },
      note: result.reason,
    };
    this.match.rounds.push(record);

    const outcome = resolveMatch(
      this.match.format,
      this.match.totalPigHeads,
      this.match.rounds,
    );
    this.match.finished = outcome.finished;
    this.match.winner = outcome.winner;
    this.match.reason = outcome.reason;
    this.round.result = null;

    this.logEvent(
      'ROUND_COMPLETED',
      `第 ${record.roundNumber} 局结束：${resultText(record.result)}；本局 ${
        record.dealsPlayed
      } 副；新增猪头 A ${record.newPigHeads.A} / B ${record.newPigHeads.B}；累计 A ${
        record.totalPigHeadsAfter.A
      } / B ${record.totalPigHeadsAfter.B}；${outcome.reason}`,
    );
    if (this.match.finished) {
      this.logEvent(
        'MATCH_COMPLETED',
        `盘终：${
          this.match.winner === 'A'
            ? 'A队（南北）胜'
            : this.match.winner === 'B'
              ? 'B队（东西）胜'
              : '判和'
        }；${this.match.reason}`,
      );
    }
  }

  /* ------------------------------------------------------------------ *
   * 内部辅助
   * ------------------------------------------------------------------ */

  private requireHumanSeat(
    userId: string,
  ): { ok: true; seat: Position } | { ok: false; code: ErrorCode; message: string } {
    const player = this.players.get(userId);
    if (!player) {
      return { ok: false, code: 'NOT_SEATED', message: '你不在该房间中' };
    }
    const seat = player.seat;
    if (!seat) {
      return { ok: false, code: 'NOT_SEATED', message: '请先入座再操作' };
    }
    const info = this.seats[seat];
    if (!info || info.userId !== userId) {
      return { ok: false, code: 'NOT_SEATED', message: '座位信息异常，请重新入座' };
    }
    if (!player.connected) {
      return { ok: false, code: 'NOT_SEATED', message: '连接已断开' };
    }
    return { ok: true, seat };
  }

  private isAiControlled(pos: Position): boolean {
    const seat = this.seats[pos];
    if (!seat) return true;
    if (seat.kind === 'ai') return true;
    const player = seat.userId ? this.players.get(seat.userId) : null;
    return !player || !player.connected;
  }

  private legalCardsFor(pos: Position): number[] {
    const current = this.deal;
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

  private allHandsEmpty(): boolean {
    const current = this.deal;
    if (!current) return true;
    return ALL_POSITIONS.every((pos) => current.hands[pos].length === 0);
  }

  private fillEmptySeatsWithAi(): void {
    for (const pos of ALL_POSITIONS) {
      if (!this.seats[pos]) {
        this.seats[pos] = {
          position: pos,
          kind: 'ai',
          userId: null,
          name: aiName(pos),
          connected: true,
          ready: true,
        };
      } else if (this.seats[pos]!.kind === 'human') {
        this.seats[pos]!.connected = true;
      }
    }
    // 未入座的人类玩家继续作为观战者。
  }

  private transferOwnerIfNeeded(): void {
    const owner = this.players.get(this.ownerId);
    if (owner && owner.connected) return;
    const next = [...this.players.values()].find(
      (player) => player.connected && player.userId !== this.ownerId,
    );
    if (next) {
      this.cancelOwnerTransfer();
      this.ownerId = next.userId;
      this.message = `${next.name} 成为新房主`;
    }
  }

  /** 房主断线后延迟转移；保留时长内重连会取消计时。 */
  private scheduleOwnerTransferIfNeeded(): void {
    const owner = this.players.get(this.ownerId);
    if (!owner) {
      // 原房主已主动退房：立刻交给当前在线玩家，避免房间没有房主。
      this.transferOwnerIfNeeded();
      return;
    }
    if (owner.connected) {
      this.cancelOwnerTransfer();
      return;
    }
    if (this.ownerTransferTimer !== null) return;
    const delay = Math.max(0, this.config.disconnectSeconds) * 1000;
    if (delay === 0) {
      this.transferOwnerIfNeeded();
      return;
    }
    this.ownerTransferTimer = this.scheduler.setTimeout(() => {
      this.ownerTransferTimer = null;
      const current = this.players.get(this.ownerId);
      if (current && !current.connected) {
        this.transferOwnerIfNeeded();
        this.emit();
      }
    }, delay);
  }

  private cancelOwnerTransfer(): void {
    if (this.ownerTransferTimer === null) return;
    this.scheduler.clearTimeout(this.ownerTransferTimer);
    this.ownerTransferTimer = null;
  }

  private seatView(pos: Position): SeatView | null {
    const seat = this.seats[pos];
    if (!seat) return null;
    return {
      position: pos,
      kind: seat.kind,
      userId: seat.userId,
      name: seat.name,
      connected: seat.connected,
      ready: seat.ready,
      isOwner: !!seat.userId && seat.userId === this.ownerId,
    };
  }

  private cachedAction(userId: string, actionId?: string): EngineResult | null {
    if (!actionId) return null;
    return this.actionResults.get(`${userId}:${actionId}`) ?? null;
  }

  private cacheAction(userId: string, actionId: string | undefined, result: EngineResult): void {
    if (!actionId) return;
    this.actionResults.set(`${userId}:${actionId}`, result);
    if (this.actionResults.size > 200) {
      const oldest = this.actionResults.keys().next().value;
      if (oldest !== undefined) this.actionResults.delete(oldest);
    }
  }

  private publicEvents(): GameEvent[] {
    return this.events.map((event) => {
      const { candidates: _candidates, ...rest } = event;
      if (event.type === 'MATCH_STARTED' || event.type === 'DEAL_CREATED') {
        return {
          ...rest,
          detail: event.detail.replace(/种子 #\d+/g, '种子 #已隐藏'),
        };
      }
      return rest;
    });
  }

  private logEvent(
    type: GameEventType,
    detail: string,
    extra: {
      position?: Position;
      card?: number;
      source?: DecisionSource;
      candidates?: GameEvent['candidates'];
    } = {},
  ): void {
    this.eventSeq += 1;
    const event: GameEvent = {
      seq: this.eventSeq,
      at: new Date(this.scheduler.now()).toISOString(),
      type,
      roundNumber: this.round.number,
      dealIndex: this.deal?.index ?? null,
      detail,
      ...(extra.position ? { position: extra.position } : {}),
      ...(extra.card !== undefined ? { card: extra.card } : {}),
      ...(extra.source ? { source: extra.source } : {}),
      ...(extra.candidates ? { candidates: extra.candidates } : {}),
      policyVersion: PLAY_POLICY_VERSION,
    };
    this.events.push(event);
  }

  private schedule(fn: () => void, ms: number): unknown {
    const id = this.scheduler.setTimeout(() => {
      this.timers.delete(id);
      if (!this.destroyed) fn();
    }, ms);
    this.timers.add(id);
    return id;
  }

  private clearTimers(): void {
    for (const id of this.timers) this.scheduler.clearTimeout(id);
    this.timers.clear();
  }

  private emit(): void {
    if (this.destroyed || !this.initialized) return;
    this.hooks.onChange?.(this);
  }
}
