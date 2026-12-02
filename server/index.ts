/**
 * 拱猪联机房间服务端。
 *
 * - HTTP：生产模式下托管 `dist/` 静态文件；
 * - WebSocket：`/ws`，负责房间、座位与操作转发；
 * - 对局状态由 `MatchEngine` 权威执行，客户端只提交操作意图。
 *
 * 开发：`npm run server`（默认 8787），Vite 通过 `/ws` 代理连接。
 * 生产：`npm run build && npm run server`，同端口访问页面与 WebSocket。
 */

import { createReadStream, existsSync, statSync } from 'node:fs';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { extname, join, normalize, resolve } from 'node:path';
import { randomBytes } from 'node:crypto';
import { WebSocketServer, type WebSocket } from 'ws';
import { MatchEngine, type EngineResult } from '../src/network/engine';
import type {
  ClientMessage,
  ErrorCode,
  GameView,
  RoomView,
  ServerMessage,
} from '../src/network/protocol';
import type { GameConfig, Position } from '../src/models/game';

const PORT = Number(process.env.PORT || 8787);
const HOST = process.env.HOST || '0.0.0.0';
const DIST_DIR = resolve(process.cwd(), 'dist');
/** 所有人类都断线后保留房间的时长。 */
const EMPTY_ROOM_TTL_MS = 10 * 60 * 1000;

interface Client {
  ws: WebSocket;
  userId: string;
  token: string;
  roomId: string | null;
  alive: boolean;
  /** 尚未创建/加入/恢复任何房间；关闭时可安全回收其临时令牌。 */
  ephemeral: boolean;
}

interface RoomEntry {
  engine: MatchEngine;
  clients: Set<Client>;
  emptySince: number | null;
  destroyTimer: ReturnType<typeof setTimeout> | null;
}

const rooms = new Map<string, RoomEntry>();
const clients = new Set<Client>();
/** 首次连接时发放的恢复令牌；用于断线重连时认回原 userId。 */
const tokens = new Map<string, string>();

function randomId(prefix: string): string {
  return `${prefix}_${randomBytes(12).toString('hex')}`;
}

function roomCode(): string {
  const alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  let code = '';
  for (let i = 0; i < 6; i += 1) {
    code += alphabet[Math.floor(Math.random() * alphabet.length)];
  }
  return rooms.has(code) ? roomCode() : code;
}

function send(client: Client, message: ServerMessage): void {
  if (client.ws.readyState !== 1) return;
  try {
    client.ws.send(JSON.stringify(message));
  } catch {
    // 连接已断开时由 close 事件清理。
  }
}

function sendError(client: Client, code: ErrorCode, message: string): void {
  send(client, { type: 'error', code, message });
}

function roomState(engine: MatchEngine, userId: string): {
  room: RoomView;
  game: GameView | null;
} {
  return {
    room: engine.getRoomView(userId),
    game: engine.getGameView(userId),
  };
}

function broadcast(roomId: string): void {
  const entry = rooms.get(roomId);
  if (!entry) return;
  for (const client of entry.clients) {
    send(client, { type: 'state', ...roomState(entry.engine, client.userId) });
  }
}

function attach(client: Client, roomId: string): void {
  const entry = rooms.get(roomId);
  if (!entry) return;
  client.roomId = roomId;
  entry.clients.add(client);
  if (entry.destroyTimer) {
    clearTimeout(entry.destroyTimer);
    entry.destroyTimer = null;
  }
  entry.emptySince = null;
}

function scheduleDestroy(roomId: string): void {
  const entry = rooms.get(roomId);
  if (!entry) return;
  if (entry.destroyTimer) clearTimeout(entry.destroyTimer);
  entry.destroyTimer = setTimeout(() => {
    const current = rooms.get(roomId);
    if (!current) return;
    if (current.clients.size > 0) return;
    current.engine.destroy();
    rooms.delete(roomId);
    console.log(`[room] ${roomId} 已回收`);
  }, EMPTY_ROOM_TTL_MS);
}

function onClientLeave(client: Client): void {
  const roomId = client.roomId;
  if (!roomId) return;
  const entry = rooms.get(roomId);
  client.roomId = null;
  if (!entry) return;
  entry.clients.delete(client);
  entry.engine.disconnect(client.userId);
  broadcast(roomId);
  if (entry.clients.size === 0) scheduleDestroy(roomId);
}

function createRoom(client: Client, name: string, config?: Partial<GameConfig>): void {
  const id = roomCode();
  client.ephemeral = false;
  const engine = new MatchEngine({
    id,
    ownerId: client.userId,
    ownerName: name,
    config,
    hooks: {
      onChange: () => broadcast(id),
    },
  });
  const entry: RoomEntry = {
    engine,
    clients: new Set(),
    emptySince: null,
    destroyTimer: null,
  };
  rooms.set(id, entry);
  attach(client, id);
  send(client, {
    type: 'session',
    roomId: id,
    userId: client.userId,
    token: client.token,
  });
  broadcast(id);
  console.log(`[room] ${id} 创建，房主 ${name}`);
}

function joinRoom(client: Client, roomId: string, name: string): void {
  const entry = rooms.get(roomId.toUpperCase());
  if (!entry) {
    sendError(client, 'ROOM_NOT_FOUND', `房间 ${roomId} 不存在`);
    return;
  }
  const id = roomId.toUpperCase();
  client.ephemeral = false;
  entry.engine.addPlayer(client.userId, name);
  attach(client, id);
  send(client, {
    type: 'session',
    roomId: id,
    userId: client.userId,
    token: client.token,
  });
  broadcast(id);
  console.log(`[room] ${id} 加入 ${name}`);
}

function handleMessage(client: Client, raw: string): void {
  let message: ClientMessage;
  try {
    message = JSON.parse(raw) as ClientMessage;
  } catch {
    sendError(client, 'BAD_REQUEST', '消息不是合法 JSON');
    return;
  }
  if (!message || typeof message.type !== 'string') {
    sendError(client, 'BAD_REQUEST', '缺少消息类型');
    return;
  }

  if (message.type === 'ping') {
    send(client, { type: 'pong' });
    return;
  }

  if (message.type === 'resume') {
    if (typeof message.roomId !== 'string' || typeof message.userId !== 'string') {
      sendError(client, 'BAD_REQUEST', '恢复参数不完整');
      return;
    }
    const entry = rooms.get(message.roomId.toUpperCase());
    if (!entry || !entry.engine.hasPlayer(message.userId)) {
      sendError(client, 'ROOM_NOT_FOUND', '房间已结束或不存在，请重新创建/加入');
      return;
    }
    if (tokens.get(message.userId) !== message.token) {
      sendError(client, 'BAD_REQUEST', '恢复令牌无效，请重新加入房间');
      return;
    }
    // 用新连接替换旧身份；旧连接若还活着，先解除绑定，避免它关闭时把新连接踢下线。
    for (const other of [...entry.clients]) {
      if (other !== client && other.userId === message.userId) {
        other.roomId = null;
        entry.clients.delete(other);
        try {
          other.ws.close();
        } catch {
          // ignore
        }
      }
    }
    tokens.delete(client.userId);
    client.userId = message.userId;
    client.token = message.token;
    client.ephemeral = false;
    attach(client, message.roomId.toUpperCase());
    entry.engine.reconnect(message.userId);
    broadcast(message.roomId.toUpperCase());
    return;
  }

  if (message.type === 'create_room') {
    if (client.roomId) onClientLeave(client);
    const name = (message.name || '').trim().slice(0, 20) || '房主';
    createRoom(client, name, message.config);
    return;
  }

  if (message.type === 'join_room') {
    if (client.roomId) onClientLeave(client);
    const name = (message.name || '').trim().slice(0, 20) || '玩家';
    if (typeof message.roomId !== 'string' || !message.roomId.trim()) {
      sendError(client, 'BAD_REQUEST', '房间号不能为空');
      return;
    }
    joinRoom(client, message.roomId.trim(), name);
    return;
  }

  if (message.type === 'leave_room') {
    if (!client.roomId) return;
    const roomId = client.roomId;
    const entry = rooms.get(roomId);
    client.roomId = null;
    if (entry) {
      entry.clients.delete(client);
      entry.engine.removePlayer(client.userId);
      broadcast(roomId);
      if (entry.clients.size === 0) scheduleDestroy(roomId);
    }
    return;
  }

  if (!client.roomId) {
    sendError(client, 'ROOM_NOT_FOUND', '请先创建或加入房间');
    return;
  }
  const entry = rooms.get(client.roomId);
  if (!entry) {
    client.roomId = null;
    sendError(client, 'ROOM_NOT_FOUND', '房间已结束或不存在');
    return;
  }
  const engine = entry.engine;

  let result: EngineResult;
  switch (message.type) {
    case 'take_seat':
      if (message.seat !== 'S' && message.seat !== 'E' && message.seat !== 'N' && message.seat !== 'W') {
        sendError(client, 'BAD_REQUEST', '座位号无效');
        return;
      }
      result = engine.takeSeat(client.userId, message.seat as Position);
      break;
    case 'stand_up':
      result = engine.standUp(client.userId);
      break;
    case 'set_ready':
      result = engine.setReady(client.userId, !!message.ready);
      break;
    case 'update_config':
      if (!message.config || typeof message.config !== 'object') {
        sendError(client, 'BAD_REQUEST', '房间设置无效');
        return;
      }
      result = engine.updateConfig(client.userId, message.config);
      break;
    case 'start_match':
      result = engine.start(client.userId);
      break;
    case 'restart_match':
      result = engine.restart(client.userId);
      break;
    case 'submit_light':
      if (!Array.isArray(message.cards) || message.cards.some((card) => !Number.isInteger(card))) {
        sendError(client, 'BAD_REQUEST', '亮牌参数无效');
        return;
      }
      result = engine.submitLight(client.userId, message.cards, message.actionId);
      break;
    case 'play_card':
      if (!Number.isInteger(message.card)) {
        sendError(client, 'BAD_REQUEST', '出牌参数无效');
        return;
      }
      result = engine.playCard(client.userId, message.card, message.actionId);
      break;
    case 'advance':
      result = engine.advance(client.userId);
      break;
    default:
      sendError(client, 'BAD_REQUEST', '未知消息类型');
      return;
  }

  if (!result.ok) sendError(client, result.code, result.message);
  broadcast(client.roomId);
}

/* ------------------------------------------------------------------ *
 * HTTP 静态文件
 * ------------------------------------------------------------------ */

const MIME: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.ttf': 'font/ttf',
  '.ico': 'image/x-icon',
  '.map': 'application/json; charset=utf-8',
};

function serveStatic(req: IncomingMessage, res: ServerResponse): void {
  if (req.url === '/health') {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ ok: true, rooms: rooms.size }));
    return;
  }
  if (!existsSync(DIST_DIR)) {
    res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('尚未构建前端：请先运行 npm run build，或使用 npm run dev 连接 Vite 开发服务器。');
    return;
  }
  let pathname = '/';
  try {
    pathname = decodeURIComponent((req.url || '/').split('?')[0]);
  } catch {
    pathname = '/';
  }
  const safe = normalize(pathname).replace(/^(\.\.[/\\])+/, '');
  let filePath = join(DIST_DIR, safe);
  if (!filePath.startsWith(DIST_DIR)) {
    res.writeHead(403);
    res.end('Forbidden');
    return;
  }
  if (!existsSync(filePath) || statSync(filePath).isDirectory()) {
    filePath = join(DIST_DIR, 'index.html');
  }
  if (!existsSync(filePath)) {
    res.writeHead(404);
    res.end('Not found');
    return;
  }
  res.writeHead(200, {
    'Content-Type': MIME[extname(filePath)] || 'application/octet-stream',
    'Cache-Control': filePath.endsWith('index.html') ? 'no-cache' : 'public, max-age=31536000, immutable',
  });
  createReadStream(filePath).pipe(res);
}

const server = createServer(serveStatic);
const wss = new WebSocketServer({ server, path: '/ws' });

wss.on('connection', (ws) => {
  const client: Client = {
    ws,
    userId: randomId('u'),
    token: randomId('t'),
    roomId: null,
    alive: true,
    ephemeral: true,
  };
  clients.add(client);
  tokens.set(client.userId, client.token);
  send(client, { type: 'hello', userId: client.userId, token: client.token });

  ws.on('pong', () => {
    client.alive = true;
  });
  ws.on('message', (data) => {
    handleMessage(client, data.toString());
  });
  ws.on('close', () => {
    onClientLeave(client);
    clients.delete(client);
    if (client.ephemeral && tokens.get(client.userId) === client.token) {
      tokens.delete(client.userId);
    }
  });
  ws.on('error', () => {
    // close 会随后触发。
  });
});

/** 心跳：清理半开连接。 */
const heartbeat = setInterval(() => {
  for (const client of clients) {
    if (!client.alive) {
      client.ws.terminate();
      continue;
    }
    client.alive = false;
    try {
      client.ws.ping();
    } catch {
      // ignore
    }
  }
}, 30_000);

server.listen(PORT, HOST, () => {
  console.log(`拱猪联机服务已启动：http://${HOST}:${PORT}/ws`);
  if (existsSync(DIST_DIR)) console.log(`静态目录：${DIST_DIR}`);
});

function shutdown(): void {
  clearInterval(heartbeat);
  for (const entry of rooms.values()) entry.engine.destroy();
  wss.close();
  server.close();
}

process.on('SIGINT', () => {
  shutdown();
  process.exit(0);
});
process.on('SIGTERM', () => {
  shutdown();
  process.exit(0);
});
