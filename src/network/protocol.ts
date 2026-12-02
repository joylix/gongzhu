/**
 * 联机协议：客户端与房间服务端共享的消息与视图类型。
 *
 * 服务端是权威状态源。这里定义的所有“视图”都已经过信息裁剪：
 * 客户端只能拿到自己的手牌、公开出牌与公开亮牌。
 */

import type {
  AuditInfo,
  DealRecord,
  DealState,
  GameConfig,
  GameEvent,
  MatchState,
  Phase,
  Position,
  RoundState,
} from '../models/game';
import type { DealConclusion } from '../core/rules';

export type SeatKind = 'human' | 'ai';

export interface SeatView {
  position: Position;
  kind: SeatKind;
  userId: string | null;
  name: string;
  connected: boolean;
  ready: boolean;
  isOwner: boolean;
}

export interface PlayerView {
  userId: string;
  name: string;
  seat: Position | null;
  connected: boolean;
  isOwner: boolean;
}

export interface RoomView {
  id: string;
  ownerId: string;
  /** lobby：等待开始；playing：对局中；matchEnd：盘终 */
  phase: 'lobby' | 'playing' | 'matchEnd';
  config: GameConfig;
  seats: Record<Position, SeatView | null>;
  players: PlayerView[];
  yourUserId: string;
  yourSeat: Position | null;
  /** 当前连接是否仍被服务端认作房内玩家 */
  canStart: boolean;
  started: boolean;
}

export interface GameView {
  phase: Phase;
  config: GameConfig;
  match: MatchState;
  round: RoundState;
  /** 已裁剪的牌局：其他座位手牌为空，未揭晓亮牌为空。 */
  deal: DealState | null;
  message: string;
  yourSeat: Position | null;
  canAct: boolean;
  legalCards: number[];
  handSizes: Record<Position, number>;
  /** 当前行动截止时间（epoch ms）；无读秒或非人类回合为 null。 */
  deadline: number | null;
  dealProgress: number;
  settling: boolean;
  fastPlay: boolean;
  remainingRevealed: boolean;
  earlyConclusion: DealConclusion | null;
  auditInfo: AuditInfo | null;
  events: GameEvent[];
  dealHistory: DealRecord[];
  seats: Record<Position, SeatView | null>;
}

export type ClientMessage =
  | { type: 'resume'; roomId: string; userId: string; token: string }
  | { type: 'create_room'; name: string; config?: Partial<GameConfig> }
  | { type: 'join_room'; roomId: string; name: string }
  | { type: 'leave_room' }
  | { type: 'take_seat'; seat: Position }
  | { type: 'stand_up' }
  | { type: 'set_ready'; ready: boolean }
  | { type: 'update_config'; config: Partial<GameConfig> }
  | { type: 'start_match' }
  | { type: 'restart_match' }
  | { type: 'submit_light'; cards: number[]; actionId?: string }
  | { type: 'play_card'; card: number; actionId?: string }
  | { type: 'advance' }
  | { type: 'ping' };

export type ServerMessage =
  | { type: 'hello'; userId: string; token: string }
  | { type: 'session'; roomId: string; userId: string; token: string }
  | { type: 'state'; room: RoomView; game: GameView | null }
  | { type: 'error'; code: string; message: string }
  | { type: 'pong' };

export type ErrorCode =
  | 'ROOM_NOT_FOUND'
  | 'SEAT_TAKEN'
  | 'NOT_OWNER'
  | 'NOT_SEATED'
  | 'WRONG_PHASE'
  | 'NOT_YOUR_TURN'
  | 'ALREADY_SUBMITTED'
  | 'ILLEGAL_CARD'
  | 'ILLEGAL_LIGHT'
  | 'BAD_REQUEST'
  | 'INTERNAL';
