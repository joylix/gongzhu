<script setup lang="ts">
import { computed, reactive, ref, watch } from 'vue';
import { useNetworkStore } from '../store/network';
import { seatName, teamOf, teamShort, type GameConfig, type Position } from '../models/game';

const emit = defineEmits<{ (e: 'close'): void }>();
const network = useNetworkStore();

const name = ref(network.playerName || '');
const roomCode = ref('');
const mode = ref<'create' | 'join'>('create');
const formError = ref('');

const createConfig = reactive<GameConfig>({
  format: 5,
  dealLimit: 20,
  autoLightLastOne: true,
  lightSeconds: 30,
  playSeconds: 20,
  disconnectSeconds: 60,
  aiDelayMs: 900,
});

watch(
  () => network.error,
  (value) => {
    formError.value = value || '';
  },
);

const room = computed(() => network.room);
const inRoom = computed(() => !!room.value);
const seats = computed(() => room.value?.seats ?? null);
const mySeat = computed<Position | null>(() => room.value?.yourSeat ?? null);
const mySeatInfo = computed(() => (mySeat.value && seats.value ? seats.value[mySeat.value] : null));
const ownerName = computed(() => {
  const current = room.value;
  if (!current) return '';
  return current.players.find((player) => player.userId === current.ownerId)?.name ?? '房主';
});
const statusText = computed(() => {
  switch (network.status) {
    case 'connecting':
      return '正在连接联机服务…';
    case 'open':
      return '已连接联机服务';
    case 'closed':
      return '连接已断开，正在尝试重连…';
    case 'error':
      return network.statusDetail || '连接失败';
    default:
      return '未连接';
  }
});

const seatOrder: Position[] = ['N', 'W', 'E', 'S'];

function seatPositionClass(pos: Position): string {
  return `seat-${pos.toLowerCase()}`;
}

function onTakeSeat(pos: Position): void {
  const seat = seats.value?.[pos];
  if (seat) return;
  if (room.value?.phase !== 'lobby') return;
  network.takeSeat(pos);
}

function onCreate(): void {
  if (!name.value.trim()) {
    formError.value = '请输入昵称';
    return;
  }
  formError.value = '';
  network.createRoom(name.value, { ...createConfig });
}

function onJoin(): void {
  if (!name.value.trim()) {
    formError.value = '请输入昵称';
    return;
  }
  if (!roomCode.value.trim()) {
    formError.value = '请输入房间号';
    return;
  }
  formError.value = '';
  network.joinRoom(roomCode.value, name.value);
}

function onReady(): void {
  const current = mySeatInfo.value;
  if (!current) return;
  network.setReady(!current.ready);
}

function onStandUp(): void {
  network.standUp();
}

function onStart(): void {
  network.startMatch();
}

function onLeave(): void {
  network.leaveRoom();
  emit('close');
}

function onBack(): void {
  network.closeLobby();
  emit('close');
}

async function copyCode(): Promise<void> {
  if (!room.value) return;
  try {
    await navigator.clipboard.writeText(room.value.id);
  } catch {
    // 剪贴板不可用时忽略。
  }
}
</script>

<template>
  <div class="network-lobby">
    <div class="lobby-card">
      <header class="lobby-head">
        <div>
          <div class="lobby-kicker">ONLINE ROOM · 联机对战</div>
          <h2>{{ inRoom ? `房间 ${room?.id}` : '创建或加入房间' }}</h2>
        </div>
        <div class="lobby-head-actions">
          <span class="conn-dot" :class="network.status" :title="statusText"></span>
          <el-button size="small" @click="onBack">返回单机</el-button>
        </div>
      </header>

      <p v-if="formError" class="lobby-error">{{ formError }}</p>

      <!-- 未入房：创建 / 加入 -->
      <template v-if="!inRoom">
        <div class="lobby-form">
          <label class="field">
            <span>昵称</span>
            <el-input v-model="name" maxlength="20" placeholder="最多 20 个字符" />
          </label>

          <div class="mode-switch">
            <button
              type="button"
              class="mode-btn"
              :class="{ active: mode === 'create' }"
              @click="mode = 'create'"
            >
              创建房间
            </button>
            <button
              type="button"
              class="mode-btn"
              :class="{ active: mode === 'join' }"
              @click="mode = 'join'"
            >
              加入房间
            </button>
          </div>

          <template v-if="mode === 'join'">
            <label class="field">
              <span>房间号</span>
              <el-input
                v-model="roomCode"
                maxlength="8"
                placeholder="例如 ABC123"
                @keyup.enter="onJoin"
              />
            </label>
            <el-button type="primary" size="large" :loading="network.connecting" @click="onJoin">
              加入房间
            </el-button>
          </template>

          <template v-else>
            <div class="config-grid">
              <label class="field">
                <span>赛制</span>
                <el-select v-model="createConfig.format" size="default">
                  <el-option :value="5" label="5 局制" />
                  <el-option :value="8" label="8 局制" />
                </el-select>
              </label>
              <label class="field">
                <span>单局副数上限</span>
                <el-input-number v-model="createConfig.dealLimit" :min="1" :max="60" />
              </label>
              <label class="field">
                <span>亮牌读秒（0=不限时）</span>
                <el-input-number v-model="createConfig.lightSeconds" :min="0" :max="120" />
              </label>
              <label class="field">
                <span>出牌读秒（0=不限时）</span>
                <el-input-number v-model="createConfig.playSeconds" :min="0" :max="120" />
              </label>
              <label class="field check-field">
                <span>第四张自动亮</span>
                <el-switch v-model="createConfig.autoLightLastOne" />
              </label>
            </div>
            <el-button type="primary" size="large" :loading="network.connecting" @click="onCreate">
              创建房间
            </el-button>
          </template>
        </div>
        <p class="lobby-note">
          房主可以坐在任意座位；其余真人可自由选择空位。房主开始后，空位会自动由 AI 补位。
        </p>
      </template>

      <!-- 已入房：座位与准备 -->
      <template v-else>
        <div class="room-meta">
          <div class="room-code" @click="copyCode">
            <span>房间号</span>
            <strong>{{ room?.id }}</strong>
            <em>点击复制</em>
          </div>
          <div class="room-info">
            <span>房主：{{ ownerName }}</span>
            <span>{{ room?.config.format }} 局制 · 单局上限 {{ room?.config.dealLimit }} 副</span>
            <span>
              亮牌 {{ (room?.config.lightSeconds ?? 0) > 0 ? `${room?.config.lightSeconds}s` : '不限时' }}
              / 出牌 {{ (room?.config.playSeconds ?? 0) > 0 ? `${room?.config.playSeconds}s` : '不限时' }}
            </span>
          </div>
        </div>

        <div class="seat-map">
          <div
            v-for="pos in seatOrder"
            :key="`seat-${pos}`"
            class="seat-tile"
            :class="[
              seatPositionClass(pos),
              {
                empty: !seats?.[pos],
                mine: pos === mySeat,
                owner: seats?.[pos]?.isOwner,
              },
            ]"
            @click="onTakeSeat(pos)"
          >
            <div class="seat-tile-head">
              <span class="seat-pos">{{ seatName(pos) }}</span>
              <span class="seat-team" :class="teamOf(pos) === 'A' ? 'a' : 'b'">
                {{ teamShort(teamOf(pos)) }}
              </span>
            </div>
            <template v-if="seats?.[pos]">
              <strong class="seat-occupant">{{ seats[pos]!.name }}</strong>
              <span class="seat-kind">
                {{ seats[pos]!.kind === 'ai' ? 'AI' : seats[pos]!.connected ? '在线' : '离线' }}
                <template v-if="seats[pos]!.isOwner"> · 房主</template>
              </span>
              <span v-if="seats[pos]!.ready" class="ready-badge">已准备</span>
            </template>
            <template v-else>
              <strong class="seat-occupant empty-label">空位</strong>
              <span class="seat-kind">点击入座</span>
            </template>
          </div>
        </div>

        <div class="lobby-actions">
          <div class="left-actions">
            <el-button v-if="mySeat" @click="onStandUp">离开座位</el-button>
            <el-button v-if="mySeat" :type="mySeatInfo?.ready ? 'success' : 'default'" @click="onReady">
              {{ mySeatInfo?.ready ? '已准备（点击取消）' : '准备' }}
            </el-button>
            <span v-if="!mySeat" class="lobby-hint">选择一个空位入座，或等待房主开始后观战。</span>
          </div>
          <div class="right-actions">
            <el-button @click="onLeave">退出房间</el-button>
            <el-button
              v-if="network.isOwner"
              type="primary"
              size="large"
              :disabled="!network.canStart"
              @click="onStart"
            >
              开始对局
            </el-button>
            <span v-else-if="room?.phase === 'lobby'" class="lobby-hint">等待房主开始…</span>
          </div>
        </div>

        <p v-if="network.isOwner && !mySeat" class="lobby-note">
          房主需要先入座才能开始；未入座的空位会在开始时自动补 AI。
        </p>
      </template>
    </div>
  </div>
</template>

<style scoped>
.network-lobby {
  display: flex;
  align-items: flex-start;
  justify-content: center;
  padding: 18px;
}
.lobby-card {
  width: min(980px, 100%);
  padding: 22px 24px 24px;
  border-radius: 18px;
  background: linear-gradient(160deg, #f7f9f2, #eef3e6);
  border: 1px solid #cfdcc7;
  box-shadow: 0 18px 48px rgba(12, 36, 22, 0.18);
  color: #23382c;
}
.lobby-head {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 16px;
  margin-bottom: 14px;
}
.lobby-kicker {
  color: #8a7b4a;
  font-size: 10px;
  font-weight: 800;
  letter-spacing: 0.22em;
}
.lobby-head h2 {
  margin: 3px 0 0;
  font-size: 24px;
}
.lobby-head-actions {
  display: flex;
  align-items: center;
  gap: 10px;
}
.conn-dot {
  width: 9px;
  height: 9px;
  border-radius: 50%;
  background: #9aa79f;
}
.conn-dot.open {
  background: #2f9d63;
  box-shadow: 0 0 8px rgba(47, 157, 99, 0.7);
}
.conn-dot.connecting {
  background: #d9a300;
}
.conn-dot.error,
.conn-dot.closed {
  background: #c0392b;
}
.lobby-error {
  margin: 0 0 12px;
  padding: 8px 12px;
  border-radius: 8px;
  background: #fdecea;
  border: 1px solid #f3b6b0;
  color: #a5281c;
  font-size: 13px;
}
.lobby-form {
  display: flex;
  flex-direction: column;
  gap: 14px;
}
.field {
  display: flex;
  flex-direction: column;
  gap: 5px;
  font-size: 12px;
  font-weight: 700;
  color: #5c6c62;
}
.check-field {
  flex-direction: row;
  align-items: center;
  justify-content: space-between;
  padding: 6px 10px;
  border-radius: 8px;
  background: #f1f4ee;
  border: 1px solid #d9e2d6;
}
.mode-switch {
  display: flex;
  gap: 8px;
}
.mode-btn {
  flex: 1;
  padding: 9px 12px;
  border-radius: 9px;
  border: 1px solid #cfdcc7;
  background: #f7f9f2;
  color: #4b5f53;
  font-weight: 800;
  cursor: pointer;
}
.mode-btn.active {
  background: #2f7d57;
  border-color: #2f7d57;
  color: #f3fff8;
  box-shadow: 0 6px 14px rgba(47, 125, 87, 0.25);
}
.config-grid {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(180px, 1fr));
  gap: 10px;
  padding: 12px;
  border-radius: 12px;
  background: #f1f4ee;
  border: 1px solid #d9e2d6;
}
.lobby-note {
  margin: 14px 0 0;
  color: #6b7a70;
  font-size: 12px;
  line-height: 1.6;
}
.room-meta {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 16px;
  flex-wrap: wrap;
  padding: 12px 14px;
  border-radius: 12px;
  background: #f1f4ee;
  border: 1px solid #d9e2d6;
}
.room-code {
  display: flex;
  align-items: baseline;
  gap: 8px;
  cursor: pointer;
}
.room-code span,
.room-info span {
  color: #6b7a70;
  font-size: 11px;
  font-weight: 700;
}
.room-code strong {
  font-size: 24px;
  letter-spacing: 0.12em;
  color: #1d4b35;
}
.room-code em {
  font-style: normal;
  font-size: 10px;
  color: #9aa79f;
}
.room-info {
  display: flex;
  flex-direction: column;
  gap: 2px;
  text-align: right;
}
.seat-map {
  display: grid;
  grid-template-columns: 1fr 1fr;
  gap: 10px;
  margin: 14px 0;
}
.seat-tile {
  position: relative;
  padding: 12px 14px;
  border-radius: 12px;
  background: #ffffff;
  border: 2px solid #d9e2d6;
  min-height: 82px;
  cursor: pointer;
  transition: border-color 0.15s ease, transform 0.15s ease, box-shadow 0.15s ease;
}
.seat-tile:hover {
  border-color: #9fc6ae;
  transform: translateY(-1px);
}
.seat-tile.mine {
  border-color: #2f7d57;
  box-shadow: 0 0 0 3px rgba(47, 125, 87, 0.15);
}
.seat-tile.owner::after {
  content: '房主';
  position: absolute;
  top: 10px;
  right: 12px;
  padding: 1px 6px;
  border-radius: 999px;
  background: #d9a300;
  color: #2c2200;
  font-size: 10px;
  font-weight: 900;
}
.seat-tile.empty {
  background: #f7f9f2;
  border-style: dashed;
}
.seat-tile-head {
  display: flex;
  align-items: center;
  gap: 6px;
  margin-bottom: 6px;
}
.seat-pos {
  font-size: 13px;
  font-weight: 900;
  color: #4b5f53;
}
.seat-team {
  padding: 0 5px;
  border-radius: 4px;
  font-size: 10px;
  font-weight: 800;
}
.seat-team.a {
  background: #e4f2ea;
  color: #1d6b45;
}
.seat-team.b {
  background: #fbf0da;
  color: #8a5a12;
}
.seat-occupant {
  display: block;
  font-size: 16px;
  color: #23382c;
}
.seat-occupant.empty-label {
  color: #9aa79f;
  font-weight: 700;
}
.seat-kind {
  display: block;
  margin-top: 3px;
  color: #7b8a80;
  font-size: 11px;
}
.ready-badge {
  position: absolute;
  bottom: 10px;
  right: 12px;
  padding: 1px 7px;
  border-radius: 999px;
  background: #2f7d57;
  color: #f3fff8;
  font-size: 10px;
  font-weight: 800;
}
.lobby-actions {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  flex-wrap: wrap;
  padding-top: 4px;
}
.left-actions,
.right-actions {
  display: flex;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
}
.lobby-hint {
  color: #7b8a80;
  font-size: 12px;
}
</style>
