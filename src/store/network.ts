/**
 * 联机状态与 WebSocket 生命周期。
 *
 * 负责连接、重连、会话恢复，以及把服务端下发的 `RoomView` / `GameView`
 * 灌入游戏 store。所有对局规则与合法性判断都在服务端完成。
 */

import { computed, ref } from 'vue';
import { defineStore } from 'pinia';
import { NetworkClient, type NetworkStatus } from '../network/client';
import type {
  ClientMessage,
  ErrorCode,
  RoomView,
  ServerMessage,
} from '../network/protocol';
import type { GameConfig, Position } from '../models/game';
import { useGameStore } from './game';

const SESSION_KEY = 'gongzhu.network.session';
const NAME_KEY = 'gongzhu.network.name';

interface SavedSession {
  roomId: string;
  userId: string;
  token: string;
}

function loadSession(): SavedSession | null {
  try {
    const raw = localStorage.getItem(SESSION_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<SavedSession>;
    if (!parsed.roomId || !parsed.userId || !parsed.token) return null;
    return { roomId: parsed.roomId, userId: parsed.userId, token: parsed.token };
  } catch {
    return null;
  }
}

function saveSession(session: SavedSession): void {
  try {
    localStorage.setItem(SESSION_KEY, JSON.stringify(session));
  } catch {
    // 隐私模式下忽略。
  }
}

function clearSession(): void {
  try {
    localStorage.removeItem(SESSION_KEY);
  } catch {
    // ignore
  }
}

function loadName(): string {
  try {
    return localStorage.getItem(NAME_KEY) || '';
  } catch {
    return '';
  }
}

function saveName(name: string): void {
  try {
    localStorage.setItem(NAME_KEY, name);
  } catch {
    // ignore
  }
}

function wsUrl(): string {
  const protocol = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
  return `${protocol}//${window.location.host}/ws`;
}

export const useNetworkStore = defineStore('network', () => {
  const game = useGameStore();
  const client = new NetworkClient();

  const status = ref<NetworkStatus>('idle');
  const statusDetail = ref('');
  const error = ref('');
  const userId = ref('');
  const token = ref('');
  const room = ref<RoomView | null>(null);
  const lobbyOpen = ref(false);
  const playerName = ref(loadName());
  const connecting = ref(false);

  let pendingResume: SavedSession | null = null;
  let reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  let handlersBound = false;
  let sendQueue: ClientMessage[] = [];

  const active = computed(() => !!room.value);
  const inLobby = computed(
    () => lobbyOpen.value && game.phase === 'idle' && room.value?.phase === 'lobby',
  );
  const isOwner = computed(() => !!room.value && room.value.ownerId === room.value.yourUserId);
  const canStart = computed(() => isOwner.value && !!room.value?.canStart);
  const yourSeat = computed<Position | null>(() => room.value?.yourSeat ?? null);
  const players = computed(() => room.value?.players ?? []);

  function setError(message: string): void {
    error.value = message;
  }

  function clearError(): void {
    error.value = '';
  }

  function send(message: ClientMessage): boolean {
    const sent = client.send(message);
    if (!sent) {
      // 连接尚未就绪：缓存最后一条意图，连上后补发。
      sendQueue.push(message);
      connect();
    }
    return sent;
  }

  function flushQueue(): void {
    const queued = sendQueue;
    sendQueue = [];
    for (const message of queued) client.send(message);
  }

  function handleMessage(message: ServerMessage): void {
    switch (message.type) {
      case 'hello': {
        userId.value = message.userId;
        token.value = message.token;
        const saved = loadSession();
        if (saved && lobbyOpen.value) {
          pendingResume = saved;
          client.send({
            type: 'resume',
            roomId: saved.roomId,
            userId: saved.userId,
            token: saved.token,
          });
        }
        flushQueue();
        break;
      }
      case 'session': {
        userId.value = message.userId;
        token.value = message.token;
        pendingResume = null;
        saveSession({
          roomId: message.roomId,
          userId: message.userId,
          token: message.token,
        });
        break;
      }
      case 'state': {
        room.value = message.room;
        game.applyNetworkRoom(message.room);
        if (message.game) game.applyNetworkGame(message.game);
        // 房间结束后清理本地会话，避免下次自动恢复一个已结束房间。
        if (message.room.phase === 'matchEnd' && message.game?.phase === 'matchEnd') {
          // 盘终仍保留房间，允许房主再来一盘；会话继续保留。
        }
        break;
      }
      case 'error': {
        setError(message.message);
        if (message.code === ('ROOM_NOT_FOUND' satisfies ErrorCode) && pendingResume) {
          pendingResume = null;
          clearSession();
          room.value = null;
          game.exitNetworkMode();
          game.returnToIdle();
        }
        break;
      }
      case 'pong':
        break;
    }
  }

  function handleStatus(next: NetworkStatus, detail?: string): void {
    status.value = next;
    statusDetail.value = detail ?? '';
    connecting.value = next === 'connecting';
    if (next === 'open') {
      clearError();
      if (reconnectTimer) {
        clearTimeout(reconnectTimer);
        reconnectTimer = null;
      }
    }
    if (next === 'error') {
      // 连接失败时不要保留待发送意图，否则服务端恢复后重试会重复建房/入房。
      if (!room.value) sendQueue = [];
      setError('无法连接联机服务，请确认已启动服务端：npm run server（默认 8787 端口）。');
    }
    if ((next === 'closed' || next === 'error') && room.value && lobbyOpen.value) {
      // 断线后自动重连；服务端保留座位与恢复令牌。
      if (reconnectTimer) clearTimeout(reconnectTimer);
      reconnectTimer = setTimeout(() => {
        reconnectTimer = null;
        if (room.value && lobbyOpen.value) connect();
      }, 1500);
    }
  }

  function bindHandlers(): void {
    if (handlersBound) return;
    handlersBound = true;
    client.onMessage(handleMessage);
    client.onStatus(handleStatus);
    game.attachNetworkSender((message) => client.send(message));
  }

  function connect(): void {
    bindHandlers();
    if (client.readyState === 'open' || client.readyState === 'connecting') return;
    client.connect(wsUrl());
  }

  function openLobby(): void {
    lobbyOpen.value = true;
    clearError();
    connect();
  }

  function createRoom(name: string, config?: Partial<GameConfig>): void {
    const trimmed = name.trim().slice(0, 20) || '房主';
    playerName.value = trimmed;
    saveName(trimmed);
    clearError();
    // 主动创建/加入新房间时丢弃旧会话，避免 hello 时先恢复旧房间。
    clearSession();
    lobbyOpen.value = true;
    game.enterNetworkMode();
    send({ type: 'create_room', name: trimmed, config });
  }

  function joinRoom(roomId: string, name: string): void {
    const trimmed = name.trim().slice(0, 20) || '玩家';
    playerName.value = trimmed;
    saveName(trimmed);
    clearError();
    clearSession();
    lobbyOpen.value = true;
    game.enterNetworkMode();
    send({ type: 'join_room', roomId: roomId.trim().toUpperCase(), name: trimmed });
  }

  function leaveRoom(): void {
    if (room.value) client.send({ type: 'leave_room' });
    room.value = null;
    pendingResume = null;
    sendQueue = [];
    clearSession();
    clearError();
    lobbyOpen.value = false;
    game.exitNetworkMode();
    game.returnToIdle();
    client.close();
  }

  function closeLobby(): void {
    if (room.value) {
      leaveRoom();
      return;
    }
    lobbyOpen.value = false;
    pendingResume = null;
    sendQueue = [];
    clearError();
    if (game.networkMode) {
      game.exitNetworkMode();
      game.returnToIdle();
    }
    client.close();
  }

  function takeSeat(seat: Position): void {
    clearError();
    send({ type: 'take_seat', seat });
  }

  function standUp(): void {
    clearError();
    send({ type: 'stand_up' });
  }

  function setReady(ready: boolean): void {
    clearError();
    send({ type: 'set_ready', ready });
  }

  function updateConfig(config: Partial<GameConfig>): void {
    clearError();
    send({ type: 'update_config', config });
  }

  function startMatch(): void {
    clearError();
    send({ type: 'start_match' });
  }

  function restartMatch(): void {
    clearError();
    send({ type: 'restart_match' });
  }

  function advance(): void {
    clearError();
    send({ type: 'advance' });
  }

  return {
    status,
    statusDetail,
    error,
    userId,
    token,
    room,
    lobbyOpen,
    playerName,
    connecting,
    active,
    inLobby,
    isOwner,
    canStart,
    yourSeat,
    players,

    openLobby,
    closeLobby,
    createRoom,
    joinRoom,
    leaveRoom,
    takeSeat,
    standUp,
    setReady,
    updateConfig,
    startMatch,
    restartMatch,
    advance,
    clearError,
  };
});
