import { describe, expect, it } from 'vitest';
import { createPinia, setActivePinia } from 'pinia';
import {
  MatchEngine,
  NET_DEAL_MS,
  type EngineScheduler,
} from '../network/engine';
import type { GameView, RoomView } from '../network/protocol';
import type { GameConfig } from '../models/game';
import { useGameStore } from '../store/game';

/** 手动推进的调度器：测试中精确控制发牌、AI 思考与结算节奏。 */
class ManualScheduler implements EngineScheduler {
  private nowMs = 0;
  private seq = 0;
  private timers: Array<{ id: number; at: number; fn: () => void }> = [];

  setTimeout(fn: () => void, ms: number): unknown {
    this.seq += 1;
    const id = this.seq;
    this.timers.push({ id, at: this.nowMs + ms, fn });
    return id;
  }

  clearTimeout(id: unknown): void {
    this.timers = this.timers.filter((timer) => timer.id !== id);
  }

  now(): number {
    return this.nowMs;
  }

  advance(ms: number): void {
    const target = this.nowMs + ms;
    for (;;) {
      const due = this.timers
        .filter((timer) => timer.at <= target)
        .sort((a, b) => a.at - b.at)[0];
      if (!due) break;
      this.timers = this.timers.filter((timer) => timer !== due);
      this.nowMs = due.at;
      due.fn();
    }
    this.nowMs = target;
  }
}

const CONFIG: Partial<GameConfig> = {
  format: 5,
  dealLimit: 20,
  autoLightLastOne: true,
  lightSeconds: 0,
  playSeconds: 0,
  disconnectSeconds: 60,
  aiDelayMs: 100,
};

function makeEngine(seed = 12345): {
  engine: MatchEngine;
  scheduler: ManualScheduler;
} {
  const scheduler = new ManualScheduler();
  const engine = new MatchEngine({
    id: 'TEST01',
    ownerId: 'owner',
    ownerName: '房主',
    config: CONFIG,
    scheduler,
    seed,
  });
  return { engine, scheduler };
}

function view(engine: MatchEngine, userId: string): { room: RoomView; game: GameView | null } {
  return { room: engine.getRoomView(userId), game: engine.getGameView(userId) };
}

/** 推动牌局直到进入结算；返回最后一次视图。 */
function playToScoring(
  engine: MatchEngine,
  scheduler: ManualScheduler,
  userId: string,
): GameView {
  let guard = 0;
  for (;;) {
    guard += 1;
    if (guard > 5000) throw new Error('牌局未在预期步数内结束');
    const game = engine.getGameView(userId);
    if (!game) throw new Error('缺少游戏视图');
    if (game.phase === 'scoring' || game.phase === 'matchEnd') return game;
    if (game.phase === 'dealing') {
      scheduler.advance(NET_DEAL_MS + 10);
      continue;
    }
    if (game.phase === 'lighting') {
      const own = game.yourSeat;
      if (own && game.deal && !game.deal.submitted[own]) {
        engine.submitLight(userId, []);
      }
      scheduler.advance(2500);
      continue;
    }
    if (game.phase === 'revealing') {
      scheduler.advance(2500);
      continue;
    }
    if (game.phase === 'playing') {
      if (game.canAct && game.legalCards.length > 1) {
        const result = engine.playCard(userId, game.legalCards[0]);
        expect(result.ok).toBe(true);
        continue;
      }
      // AI、唯一合法牌自动出、快速收尾都由服务端调度器推进。
      scheduler.advance(1200);
      continue;
    }
    scheduler.advance(500);
  }
}

describe('联机房间与权威对局引擎', () => {
  it('房主可以换到任意座位，空位在开始时自动补 AI', () => {
    const { engine } = makeEngine();
    expect(engine.takeSeat('owner', 'E')).toEqual({ ok: true });

    const room = engine.getRoomView('owner');
    expect(room.yourSeat).toBe('E');
    expect(room.seats.E?.kind).toBe('human');
    expect(room.seats.S).toBeNull();

    expect(engine.start('owner')).toEqual({ ok: true });
    const started = engine.getRoomView('owner');
    expect(started.seats.S?.kind).toBe('ai');
    expect(started.seats.N?.kind).toBe('ai');
    expect(started.seats.W?.kind).toBe('ai');
    expect(started.seats.E?.kind).toBe('human');
    expect(started.phase).toBe('playing');
  });

  it('房主短暂断线保留身份，超过断线保留时长后转移给在线玩家', () => {
    const { engine, scheduler } = makeEngine();
    engine.addPlayer('guest', '客人');
    engine.takeSeat('guest', 'E');
    expect(engine.start('owner')).toEqual({ ok: true });

    engine.disconnect('owner');
    expect(engine.owner).toBe('owner');
    // 保留时长内重连：仍是房主。
    engine.reconnect('owner');
    expect(engine.owner).toBe('owner');

    engine.disconnect('owner');
    scheduler.advance(59_000);
    expect(engine.owner).toBe('owner');
    scheduler.advance(2_000);
    expect(engine.owner).toBe('guest');
    expect(engine.getRoomView('guest').canStart).toBe(false);
  });

  it('大厅房主断线超时后由在线玩家接管，主动退房则立即移交', () => {
    const { engine, scheduler } = makeEngine();
    engine.addPlayer('guest', '客人');
    engine.disconnect('owner');
    expect(engine.owner).toBe('owner');
    scheduler.advance(61_000);
    expect(engine.owner).toBe('guest');

    engine.addPlayer('third', '丙');
    engine.removePlayer('guest');
    expect(engine.owner).toBe('third');
  });

  it('其他真人不能抢占已占用座位', () => {
    const { engine } = makeEngine();
    engine.addPlayer('guest', '客人');
    expect(engine.takeSeat('owner', 'N')).toEqual({ ok: true });
    expect(engine.takeSeat('guest', 'N')).toMatchObject({
      ok: false,
      code: 'SEAT_TAKEN',
    });
    expect(engine.takeSeat('guest', 'W')).toEqual({ ok: true });
    expect(engine.getRoomView('guest').yourSeat).toBe('W');
  });

  it('亮牌与出牌阶段不向客户端泄露其他手牌、未揭晓亮牌和发牌种子', () => {
    const { engine, scheduler } = makeEngine(987654321);
    engine.takeSeat('owner', 'N');
    expect(engine.start('owner')).toEqual({ ok: true });

    const dealing = engine.getGameView('owner');
    expect(dealing?.phase).toBe('dealing');
    expect(dealing?.deal?.seed).toBe(0);
    expect(dealing?.match.seed).toBe(0);
    expect(dealing?.deal?.hands.N.length).toBe(13);
    expect(dealing?.deal?.hands.S.length).toBe(0);
    expect(dealing?.handSizes.S).toBe(13);

    scheduler.advance(NET_DEAL_MS + 10);
    const lighting = engine.getGameView('owner');
    expect(lighting?.phase).toBe('lighting');
    expect(lighting?.deal?.seed).toBe(0);
    // 亮牌阶段四家提交内容互不可见，只公开提交进度。
    expect(lighting?.deal?.submissions.S).toEqual([]);
    expect(lighting?.deal?.litCards).toEqual([]);

    engine.submitLight('owner', []);
    scheduler.advance(2500);
    const revealing = engine.getGameView('owner');
    expect(revealing?.phase).toBe('revealing');
    // 揭晓后亮牌内容公开，但发牌种子仍要等本副结束。
    expect(revealing?.deal?.seed).toBe(0);
    expect(revealing?.deal?.submissions.N).toBeDefined();

    scheduler.advance(2500);
    const playing = engine.getGameView('owner');
    expect(playing?.phase).toBe('playing');
    expect(playing?.deal?.seed).toBe(0);
    expect(playing?.deal?.hands.N.length).toBe(13);
    expect(playing?.deal?.hands.S.length).toBe(0);
    // 事件日志中的种子也必须被脱敏。
    for (const event of playing?.events ?? []) {
      expect(event.detail).not.toMatch(/种子 #\d+/);
    }
  });

  it('完整打完一副后公开该副种子与四家手牌，并可进入下一副', () => {
    const { engine, scheduler } = makeEngine(20260101);
    engine.takeSeat('owner', 'S');
    expect(engine.start('owner')).toEqual({ ok: true });

    const scoring = playToScoring(engine, scheduler, 'owner');
    expect(scoring.phase).toBe('scoring');
    expect(scoring.deal?.seed).not.toBe(0);
    expect(scoring.deal?.score).not.toBeNull();
    for (const pos of ['S', 'E', 'N', 'W'] as const) {
      expect(scoring.deal?.hands[pos].length).toBe(0);
      expect(scoring.deal?.originalHands[pos].length).toBe(13);
    }
    expect(scoring.dealHistory.length).toBe(1);
    expect(scoring.dealHistory[0].seed).toBe(scoring.deal?.seed);

    expect(engine.advance('owner')).toEqual({ ok: true });
    const next = engine.getGameView('owner');
    expect(next?.phase).toBe('dealing');
    expect(next?.round.dealsPlayed).toBe(1);
    expect(next?.deal?.seed).toBe(0);
  });

  it('同一 actionId 的出牌重试是幂等的，不会重复扣牌', () => {
    const { engine, scheduler } = makeEngine(555);
    engine.takeSeat('owner', 'S');
    engine.start('owner');
    scheduler.advance(NET_DEAL_MS + 10);
    engine.submitLight('owner', []);
    scheduler.advance(5000);

    // 推到房主可行动。
    let guard = 0;
    while (guard < 400) {
      guard += 1;
      const game = engine.getGameView('owner');
      if (game?.phase === 'playing' && game.canAct && game.legalCards.length > 1) break;
      scheduler.advance(1200);
    }
    const game = engine.getGameView('owner')!;
    expect(game.canAct).toBe(true);
    const card = game.legalCards[0];
    const before = game.deal!.hands.S.length;
    const first = engine.playCard('owner', card, 'same-action');
    expect(first.ok).toBe(true);
    const second = engine.playCard('owner', card, 'same-action');
    expect(second.ok).toBe(true);
    const after = engine.getGameView('owner')!.deal!.hands.S.length;
    expect(after).toBe(before - 1);
  });

  it('客户端 store 应用裁剪快照后仍能给出合法推荐，且看不到其他手牌', () => {
    setActivePinia(createPinia());
    const store = useGameStore();
    const { engine, scheduler } = makeEngine(424242);
    engine.takeSeat('owner', 'E');
    engine.start('owner');
    scheduler.advance(NET_DEAL_MS + 10);
    engine.submitLight('owner', []);
    scheduler.advance(5000);

    let guard = 0;
    let game = engine.getGameView('owner');
    while (guard < 400) {
      guard += 1;
      game = engine.getGameView('owner');
      if (game?.phase === 'playing' && game.canAct && game.legalCards.length > 1) break;
      scheduler.advance(1200);
    }
    expect(game?.canAct).toBe(true);

    store.applyNetworkRoom(engine.getRoomView('owner'));
    store.applyNetworkGame(game!);

    expect(store.mySeat).toBe('E');
    expect(store.networkSeated).toBe(true);
    expect(store.deal?.hands.E.length).toBeGreaterThan(0);
    expect(store.deal?.hands.S.length).toBe(0);
    expect(store.deal?.seed).toBe(0);
    expect(store.legalCards.length).toBeGreaterThan(1);
    expect(store.recommendedCard).not.toBeNull();
    expect(store.legalCards).toContain(store.recommendedCard);
  });
});
