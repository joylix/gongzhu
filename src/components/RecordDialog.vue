<script setup lang="ts">
import { computed, ref, shallowRef, watch } from 'vue';
import { useGameStore, type RecordTab } from '../store/game';
import {
  ALL_POSITIONS,
  EVENT_TYPE_TEXT,
  formatSigned,
  scoreSignClass,
  seatName,
  teamOf,
  type GameEventType,
  type Position,
} from '../models/game';
import {
  KEY_CARD_NAMES,
  cardLabel,
  getSuit,
  isRedSuit,
  isScoringCard,
  rankName,
  type SuitIndex,
} from '../models/card';
import { sortHand } from '../core/rules';
import { INTENT_LABELS, type IntentKind } from '../core/aiIntent';

const props = withDefaults(
  defineProps<{
    modelValue: boolean;
    /** 打开时定位到 dealHistory 的哪一副；为空则停留在最新一副 */
    initialDealIndex?: number | null;
    /** 打开时显示的页签 */
    initialTab?: RecordTab;
  }>(),
  {
    initialDealIndex: null,
    initialTab: 'events',
  },
);
const emit = defineEmits<{ (e: 'update:modelValue', value: boolean): void }>();

const store = useGameStore();
const activeTab = ref<'events' | 'replay' | 'archive'>('events');
const selectedDeal = ref(0);
const showAllEvents = ref(false);
const archiveMessage = ref('');
const archivePreview = shallowRef<ReturnType<typeof store.exportMatchArchive> | null>(null);
const archiveInput = ref<HTMLInputElement | null>(null);

const activeArchive = computed(() => store.importedArchive ?? archivePreview.value);
const archiveIsImported = computed(() => store.importedArchive !== null);

/** 归档里第一个带“关键张事实”的决策，用于展示事实与三家意图。 */
const archiveAnalysisExample = computed(() => {
  const decisions =
    activeArchive.value?.derived?.deals.flatMap((deal) => deal.decisions) ?? [];
  const analysed = decisions.filter((decision) => decision.analysis?.view);
  return (
    analysed.find(
      (decision) =>
        (decision.analysis?.view.facts?.highlights?.length ?? 0) > 0,
    ) ??
    analysed[analysed.length - 1] ??
    null
  );
});

const archiveExampleIntents = computed(() => {
  const view = archiveAnalysisExample.value?.analysis?.view;
  if (!view?.intents) return [];
  return ALL_POSITIONS.filter((pos) => pos !== view.seat).flatMap((pos) =>
    (view.intents!.seats[pos] ?? []).slice(0, 2).map((intent) => ({
      pos,
      intent,
    })),
  );
});

function intentLabel(kind: IntentKind): string {
  return kind === 'normal' ? '常规' : INTENT_LABELS[kind];
}

function percentText(value: number): string {
  return `${Math.round(Math.max(0, Math.min(1, value)) * 100)}%`;
}

/** 关键事件（默认隐藏逐张出牌与逐墩事件，避免长盘记录过长） */
const visibleEvents = computed(() => {
  const list = showAllEvents.value
    ? store.events
    : store.events.filter(
        (event) => event.type !== 'CARD_PLAYED' && event.type !== 'TRICK_COMPLETED',
      );
  return list.slice(-500);
});

watch(
  () => store.dealHistory.length,
  (length) => {
    if (length > 0) selectedDeal.value = length - 1;
  },
);

function selectDeal(index: number | null): void {
  if (index !== null && index >= 0 && index < store.dealHistory.length) {
    selectedDeal.value = index;
  } else if (store.dealHistory.length > 0) {
    selectedDeal.value = store.dealHistory.length - 1;
  } else {
    selectedDeal.value = 0;
  }
}

watch(
  () => props.modelValue,
  (visible) => {
    if (!visible) return;
    activeTab.value = props.initialTab;
    selectDeal(props.initialDealIndex);
  },
);

// 从盘终页连续点击不同副牌时，弹窗已打开也要切换目标。
watch(
  () => props.initialDealIndex,
  (index) => {
    if (!props.modelValue) return;
    selectDeal(index);
  },
);

watch(
  () => props.initialTab,
  (tab) => {
    if (props.modelValue) activeTab.value = tab;
  },
);

const currentDeal = computed(() => store.dealHistory[selectedDeal.value] ?? null);

const SUIT_ROWS: Array<{ suit: SuitIndex; label: string; red: boolean }> = [
  { suit: 3, label: '♠', red: false },
  { suit: 2, label: '♥', red: true },
  { suit: 0, label: '♣', red: false },
  { suit: 1, label: '♦', red: true },
];

/** 四家手牌固定列：北、西、南、东。 */
const HAND_COLUMNS: Position[] = ['N', 'W', 'S', 'E'];

/**
 * 出牌记录表头：北、西、南、东、北、西、南。
 *
 * 表头覆盖从任一座位领出时的完整四张出牌窗口；每墩从领出座位对应的列开始，
 * 按实际出牌顺序向右占位，未使用的位置留空。
 */
const PLAY_COLUMNS: Position[] = ['N', 'W', 'S', 'E', 'N', 'W', 'S'];

interface PlayRowCell {
  position: Position;
  card: number | null;
}

interface PlayRow {
  index: number;
  winner: Position | null;
  points: number;
  cells: PlayRowCell[];
}

/** 四家原始手牌，按花色分组展示；复盘只读取结算后写入的记录。 */
const sortedHands = computed<Record<Position, number[]>>(() => {
  const result = {} as Record<Position, number[]>;
  for (const pos of ALL_POSITIONS) {
    result[pos] = sortHand(currentDeal.value?.originalHands?.[pos] ?? []);
  }
  return result;
});

function cardsOf(pos: Position, suit: SuitIndex): number[] {
  return sortedHands.value[pos].filter((card) => getSuit(card) === suit);
}

/** 本副已亮出的关键牌集合，用于在四家手牌中反白标识。 */
const litCardSet = computed(() => new Set(currentDeal.value?.litCards ?? []));

function isLitCard(card: number): boolean {
  return litCardSet.value.has(card);
}

/** 本副收牌只展示参与计分的牌（红桃、猪、羊、变压器），与牌桌上的收牌区一致。 */
function collectedScoringCards(pos: Position): number[] {
  return sortHand((currentDeal.value?.collected[pos] ?? []).filter(isScoringCard));
}

/** 每墩按领出座位在表头中的位置展开，按实际出牌顺序占位，空位留空。 */
const playRows = computed<PlayRow[]>(() => {
  const deal = currentDeal.value;
  if (!deal) return [];
  return deal.tricks.map((trick, index) => {
    const start = Math.max(0, PLAY_COLUMNS.indexOf(trick.leader));
    const cells: PlayRowCell[] = PLAY_COLUMNS.map((position) => ({ position, card: null }));
    trick.plays.forEach((play, playIndex) => {
      const column = start + playIndex;
      if (column < cells.length) {
        cells[column] = { position: PLAY_COLUMNS[column], card: play.card };
      }
    });
    return {
      index,
      winner: trick.winner,
      points: trick.points,
      cells,
    };
  });
});

function cardText(card: number | null): string {
  return card === null ? '' : cardLabel(card);
}

function cardIsRed(card: number | null): boolean {
  return card !== null && isRedSuit(getSuit(card));
}

const dealOptions = computed(() =>
  store.dealHistory.map((record, index) => ({
    value: index,
    label: `第 ${record.roundNumber} 局 · 第 ${record.index} 副（种子 #${record.seed}）`,
  })),
);

const eventTagClass: Record<GameEventType, string> = {
  MATCH_STARTED: 'tag-green',
  DEAL_CREATED: 'tag-gray',
  PLAYER_LIGHT_SUBMITTED: 'tag-gray',
  LIGHT_RULE_UPDATED: 'tag-dark',
  AUTO_LIGHT_TRIGGERED: 'tag-gold',
  LIGHT_REVEALED: 'tag-gold',
  CARD_PLAYED: 'tag-green',
  TIMEOUT_AUTO_PLAY: 'tag-red',
  AI_TAKEOVER_STARTED: 'tag-dark',
  TRICK_COMPLETED: 'tag-gray',
  DEAL_CONCLUDED: 'tag-gold',
  SCORE_CALCULATED: 'tag-green',
  PIG_HEAD_ASSIGNED: 'tag-red',
  ROUND_COMPLETED: 'tag-gold',
  MATCH_COMPLETED: 'tag-gold',
  HUMAN_UNDO: 'tag-gold',
};

function close(): void {
  emit('update:modelValue', false);
}

function collectedPoints(position: (typeof ALL_POSITIONS)[number]): number {
  return currentDeal.value?.score?.breakdowns[position].final ?? 0;
}

function downloadJson(filename: string, text: string): void {
  const blob = new Blob([text], { type: 'application/json' });
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement('a');
  anchor.href = url;
  anchor.download = filename;
  anchor.click();
  URL.revokeObjectURL(url);
}

/** 导出原始牌谱：只含实际发生的发牌/亮牌/出牌/结算，可长期保存并换模型重建。 */
function exportRawArchive(): void {
  const archive = store.exportMatchArchive({ includeDerived: false });
  downloadJson(
    `gongzhu-archive-raw-seed-${archive.raw.match.seed}.json`,
    store.exportMatchArchiveJson({ includeDerived: false }),
  );
  archiveMessage.value = `已导出原始牌谱 ${archive.raw.deals.length} 副（不含推导数据）`;
}

/** 导出完整归档：原始数据 + 当前模型的推导数据。 */
function exportDerivedArchive(): void {
  const archive = store.exportMatchArchive({ includeDerived: true, capture: 'analysis' });
  downloadJson(
    `gongzhu-archive-full-seed-${archive.raw.match.seed}.json`,
    store.exportMatchArchiveJson({ includeDerived: true, pretty: true }),
  );
  archiveMessage.value = `已导出完整归档 ${archive.raw.deals.length} 副（含 ${archive.derived?.deals.flatMap((deal) => deal.decisions).length ?? 0} 个决策快照）`;
}

function previewArchive(includeDerived: boolean): void {
  archivePreview.value = store.exportMatchArchive({
    includeDerived,
    capture: includeDerived ? 'analysis' : 'core',
  });
  archiveMessage.value = includeDerived
    ? '已生成当前对局的完整归档预览（含推导数据）'
    : '已生成当前对局的原始牌谱预览';
}

function triggerArchiveImport(): void {
  archiveInput.value?.click();
}

async function handleArchiveFile(event: Event): Promise<void> {
  const input = event.target as HTMLInputElement;
  const file = input.files?.[0];
  input.value = '';
  if (!file) return;
  const text = await file.text();
  const result = store.importMatchArchive(text);
  if (result.ok && result.archive) {
    archivePreview.value = result.archive;
    activeTab.value = 'archive';
    archiveMessage.value = `已导入 ${file.name}：${result.archive.raw.deals.length} 副`;
  } else {
    archiveMessage.value = `导入失败：${result.error ?? '未知错误'}`;
  }
}

function regenerateArchive(): void {
  const result = store.regenerateImportedArchive({ capture: 'analysis' });
  if (result.ok && result.archive) {
    archivePreview.value = result.archive;
    archiveMessage.value = `已重建推导数据（模型 ${result.archive.derived?.model.analyzer ?? 'unknown'}）`;
  } else {
    archiveMessage.value = `重建失败：${result.error ?? '未知错误'}`;
  }
}

function exportSamples(): void {
  const samples = store.exportArchiveSamples();
  downloadJson(
    `gongzhu-archive-samples-seed-${activeArchive.value?.raw.match.seed ?? store.match.seed}.json`,
    JSON.stringify(samples, null, 2),
  );
  archiveMessage.value = `已导出 ${samples.length} 条决策样本`;
}

function exportJson(): void {
  const payload = {
    exportedAt: new Date().toISOString(),
    match: store.match,
    currentAudit: store.auditInfo,
    events: store.events,
    deals: store.dealHistory,
  };
  const blob = new Blob([JSON.stringify(payload, null, 2)], { type: 'application/json' });
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement('a');
  anchor.href = url;
  anchor.download = `gongzhu-audit-seed-${store.match.seed}.json`;
  anchor.click();
  URL.revokeObjectURL(url);
}
</script>

<template>
  <el-dialog
    :model-value="modelValue"
    width="min(980px, 94vw)"
    align-center
    class="record-dialog"
    title="对局记录 · 审计与复盘"
    @update:model-value="(v: boolean) => emit('update:modelValue', v)"
  >
    <div class="record-body">
      <div class="audit-strip">
        <span>发牌种子 <strong>#{{ store.match.seed }}</strong></span>
        <span v-if="store.auditInfo">洗牌 <strong>{{ store.auditInfo.algorithmVersion }}</strong></span>
        <span v-if="store.auditInfo">RNG <strong>{{ store.auditInfo.rngVersion }}</strong></span>
        <span v-if="store.auditInfo">发牌哈希 <strong>{{ store.auditInfo.dealHash }}</strong></span>
        <span>事件 <strong>{{ store.events.length }}</strong> 条</span>
        <span>已记录 <strong>{{ store.dealHistory.length }}</strong> 副</span>
        <el-button size="small" @click="exportJson">导出审计 JSON</el-button>
        <div class="archive-actions">
          <input
            ref="archiveInput"
            type="file"
            accept="application/json,.json"
            class="archive-file-input"
            @change="handleArchiveFile"
          />
          <el-button size="small" @click="exportRawArchive">导出原始牌谱</el-button>
          <el-button size="small" @click="exportDerivedArchive">导出完整归档</el-button>
          <el-button size="small" @click="triggerArchiveImport">导入归档</el-button>
        </div>
      </div>
      <p v-if="archiveMessage" class="archive-message">{{ archiveMessage }}</p>

      <el-tabs v-model="activeTab">
        <el-tab-pane label="事件记录" name="events">
          <div class="event-toolbar">
            <span class="event-toolbar-note">
              默认仅显示关键事件；亮牌提交时只记录提交状态，揭晓后才记录具体牌种，暗手牌始终不记录。
            </span>
            <label class="event-toggle">
              <el-switch v-model="showAllEvents" size="small" />
              <span>显示逐张出牌 / 逐墩事件</span>
            </label>
            <span v-if="visibleEvents.length < store.events.length" class="event-limit">
              当前显示最近 {{ visibleEvents.length }} 条（共 {{ store.events.length }} 条）
            </span>
          </div>
          <div class="event-list">
            <div v-for="event in visibleEvents" :key="event.seq" class="event-row">
              <span class="event-seq">#{{ event.seq }}</span>
              <span class="tag" :class="eventTagClass[event.type]">{{ EVENT_TYPE_TEXT[event.type] }}</span>
              <span class="event-where">
                第 {{ event.roundNumber }} 局<template v-if="event.dealIndex"> · 第 {{ event.dealIndex }} 副</template>
              </span>
              <span class="event-detail">{{ event.detail }}</span>
              <span class="event-time">{{ new Date(event.at).toLocaleTimeString('zh-CN', { hour12: false }) }}</span>
            </div>
            <p v-if="visibleEvents.length === 0" class="empty-note">暂无事件记录，开始对局后会自动写入。</p>
          </div>
        </el-tab-pane>

        <el-tab-pane label="复盘" name="replay">
          <div v-if="store.dealHistory.length === 0" class="empty-note">
            暂无已完成的副牌。完成一副牌后，这里会保留发牌种子、亮牌、四家手牌、全部出牌过程与结算明细。
          </div>

          <template v-else>
            <div class="replay-toolbar">
              <el-select v-model="selectedDeal" size="small" style="width: 280px">
                <el-option
                  v-for="option in dealOptions"
                  :key="option.value"
                  :label="option.label"
                  :value="option.value"
                />
              </el-select>
              <span v-if="currentDeal" class="replay-meta">
                领出 {{ seatName(currentDeal.leader) }} · 种子 #{{ currentDeal.seed }}
              </span>
            </div>

            <div v-if="currentDeal" class="replay-summary">
              <div class="summary-block">
                <span class="summary-label">亮牌</span>
                <span v-if="currentDeal.litCards.length === 0" class="summary-value muted">无人亮牌</span>
                <span v-else class="summary-value">
                  <span v-for="card in currentDeal.litCards" :key="`rlit-${card}`" class="lit-chip">
                    {{ cardLabel(card) }} {{ KEY_CARD_NAMES[card] }} · {{ seatName(currentDeal.litBy[card]) }}
                    <span v-if="currentDeal.autoLitCards.includes(card)" class="tag tag-gold mini">自动</span>
                  </span>
                </span>
              </div>
              <div class="summary-block">
                <span class="summary-label">团队本副</span>
                <span class="summary-value">
                  A
                  <span :class="scoreSignClass(currentDeal.score?.teamScores.A ?? 0)">
                    {{ formatSigned(currentDeal.score?.teamScores.A ?? 0) }}
                  </span>
                  /
                  B
                  <span :class="scoreSignClass(currentDeal.score?.teamScores.B ?? 0)">
                    {{ formatSigned(currentDeal.score?.teamScores.B ?? 0) }}
                  </span>
                  <span v-if="currentDeal.score?.slam.triggered" class="tag tag-gold mini">满贯 · 模拟分</span>
                </span>
              </div>
              <div class="summary-block">
                <span class="summary-label">个人分</span>
                <span class="summary-value">
                  <span v-for="pos in ALL_POSITIONS" :key="`rscore-${pos}`" class="person-score">
                    {{ seatName(pos) }}
                    <span :class="scoreSignClass(collectedPoints(pos))">
                      {{ formatSigned(collectedPoints(pos)) }}
                    </span>
                  </span>
                </span>
              </div>
              <div class="summary-block">
                <span class="summary-label">猪归属</span>
                <span class="summary-value">
                  {{ currentDeal.pigCollector ? `${seatName(currentDeal.pigCollector)}（${teamOf(currentDeal.pigCollector) === 'A' ? 'A队' : 'B队'}）` : '—' }}
                </span>
              </div>
            </div>

            <div class="replay-hands">
              <div class="replay-section-title">
                四家手牌
                <span class="section-note">结算后公开 · 按 ♠ ♥ ♣ ♦ 分组 · 已亮牌浅色底高亮</span>
              </div>
              <div class="hands-grid">
                <article v-for="pos in HAND_COLUMNS" :key="`rhand-${pos}`" class="replay-hand">
                  <header>
                    <strong>{{ seatName(pos) }}</strong>
                    <span>{{ teamOf(pos) }} 队</span>
                  </header>
                  <div v-for="row in SUIT_ROWS" :key="`rhand-${pos}-${row.suit}`" class="suit-line">
                    <span class="suit" :class="{ red: row.red }">{{ row.label }}</span>
                    <span class="hand-ranks" :class="{ red: row.red }">
                      <span
                        v-for="card in cardsOf(pos, row.suit)"
                        :key="`rhand-${pos}-${card}`"
                        class="hand-rank"
                        :class="{ lit: isLitCard(card) }"
                        :title="isLitCard(card) ? '已亮牌' : undefined"
                      >{{ rankName(card) }}</span>
                      <span v-if="cardsOf(pos, row.suit).length === 0" class="void">—</span>
                    </span>
                  </div>
                </article>
              </div>
            </div>

            <div class="play-log">
              <div class="replay-section-title">
                全部出牌过程
                <span class="section-note">
                  共 {{ currentDeal.tricks.length }} 墩 · 表头按北→西→南→东循环 · 每墩从领出座位起按出牌顺序占位，空位留空
                </span>
              </div>
              <div v-if="currentDeal.tricks.length > 0" class="play-table">
                <div class="play-row play-header">
                  <span class="play-trick-no" aria-hidden="true"></span>
                  <span
                    v-for="(pos, columnIndex) in PLAY_COLUMNS"
                    :key="`rhead-${columnIndex}`"
                    class="play-cell play-seat-head"
                  >{{ seatName(pos) }}</span>
                </div>
                <div
                  v-for="row in playRows"
                  :key="`rplay-${row.index}`"
                  class="play-row"
                >
                  <span class="play-trick-no">{{ row.index + 1 }}</span>
                  <span
                    v-for="(cell, columnIndex) in row.cells"
                    :key="`rplay-${row.index}-${columnIndex}`"
                    class="play-cell"
                    :class="{ winner: cell.card !== null && row.winner === cell.position }"
                  >
                    <span
                      class="play-card-text"
                      :class="{ red: cardIsRed(cell.card) }"
                    >{{ cardText(cell.card) }}</span>
                    <span
                      v-if="cell.card !== null && row.winner === cell.position && row.points !== 0"
                      class="trick-points"
                      :class="scoreSignClass(row.points)"
                    >{{ formatSigned(row.points) }}</span>
                  </span>
                </div>
              </div>
              <p v-else class="empty-note">本副没有记录到出牌。</p>
            </div>

            <div class="trick-collected">
              <div class="trick-collected-head">
                <span class="summary-label">本副收牌</span>
                <span class="section-note">仅展示参与计分的牌</span>
              </div>
              <div v-for="pos in ALL_POSITIONS" :key="`rcollect-${pos}`" class="collected-line">
                <span class="collected-seat">{{ seatName(pos) }} · {{ teamOf(pos) }}队</span>
                <span class="collected-cards">
                  <span
                    v-for="card in collectedScoringCards(pos)"
                    :key="`rcollect-${pos}-${card}`"
                    class="collected-card"
                    :class="{ red: cardIsRed(card), club: getSuit(card) === 0 }"
                  >{{ cardLabel(card) }}</span>
                  <span v-if="collectedScoringCards(pos).length === 0" class="void">无</span>
                </span>
              </div>
            </div>

            <details v-if="currentDeal.score" class="score-details">
              <summary>
                计分明细
                <span class="score-details-mode">
                  {{ currentDeal.score.official ? '正式个人分' : '满贯模拟展示分' }}
                </span>
              </summary>
              <div class="score-details-grid">
                <div v-for="pos in ALL_POSITIONS" :key="`rdetail-${pos}`" class="score-detail-row">
                  <span class="score-detail-seat">{{ seatName(pos) }} · {{ teamOf(pos) }}队</span>
                  <span
                    class="score-detail-final"
                    :class="scoreSignClass(currentDeal.score.breakdowns[pos].final)"
                  >
                    {{ formatSigned(currentDeal.score.breakdowns[pos].final) }}
                  </span>
                  <span class="score-detail-notes">
                    {{ currentDeal.score.breakdowns[pos].notes.join('；') || '无亮牌/全红修正' }}
                  </span>
                </div>
              </div>
            </details>
          </template>
        </el-tab-pane>

        <el-tab-pane label="牌例归档" name="archive">
          <div class="archive-intro">
            <strong>原始数据</strong>只记录实际发生的发牌、亮牌、逐张出牌、收牌与结算；
            <strong>推导数据</strong>包括关键张位置、缺门/必有花色、主要矛盾、推荐概率与理由，
            可完全由原始数据重新生成。换概率/推荐模型不会改动原始牌谱。
          </div>

          <div class="archive-toolbar">
            <el-button size="small" @click="previewArchive(false)">预览当前原始牌谱</el-button>
            <el-button size="small" @click="previewArchive(true)">用当前模型推导当前对局</el-button>
            <el-button size="small" :disabled="!store.importedArchive" @click="regenerateArchive">
              重建导入归档推导数据
            </el-button>
            <el-button size="small" @click="exportSamples">导出决策样本 JSON</el-button>
          </div>

          <div v-if="!activeArchive" class="empty-note">
            尚无归档预览。可以预览当前对局，或导入一个牌例归档 JSON。导入只用于离线分析，不会改变当前对局。
          </div>

          <template v-else>
            <div class="archive-summary-grid">
              <div class="archive-kv">
                <span class="summary-label">来源</span>
                <span>{{ archiveIsImported ? '导入归档' : '当前对局预览' }}</span>
              </div>
              <div class="archive-kv">
                <span class="summary-label">格式</span>
                <span>{{ activeArchive.schema }} · v{{ activeArchive.version }}</span>
              </div>
              <div class="archive-kv">
                <span class="summary-label">种子</span>
                <span>#{{ activeArchive.raw.match.seed }}</span>
              </div>
              <div class="archive-kv">
                <span class="summary-label">规模</span>
                <span>{{ activeArchive.raw.deals.length }} 副 / {{ activeArchive.raw.rounds.length }} 局</span>
              </div>
              <div class="archive-kv">
                <span class="summary-label">出牌</span>
                <span>{{ activeArchive.raw.integrity.playCount }} 张</span>
              </div>
              <div class="archive-kv">
                <span class="summary-label">推导</span>
                <span v-if="activeArchive.derived">
                  {{ activeArchive.derived.model.analyzer }} · {{ activeArchive.derived.summary.decisionCount }} 个决策
                </span>
                <span v-else class="muted">仅原始数据（可重建）</span>
              </div>
            </div>

            <div class="archive-section">
              <div class="replay-section-title">
                逐副核心数据
                <span class="section-note">团队本副分 · 相对分 · 副后本局累计 · 临界距离</span>
              </div>
              <div class="archive-table">
                <div class="archive-row archive-header">
                  <span>局/副</span>
                  <span>种子</span>
                  <span>团队本副</span>
                  <span>副后本局累计</span>
                  <span>距 ±1000</span>
                  <span>亮牌</span>
                </div>
                <div v-for="deal in activeArchive.raw.deals" :key="`archive-${deal.id}`" class="archive-row">
                  <span>R{{ deal.roundNumber }} / D{{ deal.index }}</span>
                  <span>#{{ deal.seed }}</span>
                  <span>
                    A {{ formatSigned(deal.summary.teamScores.A) }} / B {{ formatSigned(deal.summary.teamScores.B) }}
                  </span>
                  <span>
                    A {{ deal.summary.roundScoresAfter.A.relative.toFixed(2) }} /
                    B {{ deal.summary.roundScoresAfter.B.relative.toFixed(2) }}
                  </span>
                  <span>
                    A→+{{ deal.endScores.threshold.A.toPositiveThreshold }} / B→+{{ deal.endScores.threshold.B.toPositiveThreshold }}
                  </span>
                  <span>{{ deal.light.summary }}</span>
                </div>
              </div>
            </div>

            <div v-if="activeArchive.derived" class="archive-section">
              <div class="replay-section-title">
                决策质量与示例
                <span class="section-note">首选牌未被采纳的分差最大样本</span>
              </div>
              <p v-if="activeArchive.derived.summary.highlights.length === 0" class="empty-note">
                所有已记录决策都与当前模型首选一致。
              </p>
              <div v-else class="archive-highlights">
                <div
                  v-for="item in activeArchive.derived.summary.highlights.slice(0, 8)"
                  :key="item.decisionId"
                  class="archive-highlight"
                >
                  <span>{{ item.summary }}</span>
                  <span class="muted">R{{ item.roundNumber }} / D{{ item.dealIndex }} · 第 {{ item.trickNumber }} 墩</span>
                </div>
              </div>
            </div>

            <div v-if="archiveAnalysisExample" class="archive-section">
              <div class="replay-section-title">
                关键张事实与三家意图
                <span class="section-note">
                  示例决策：R{{ archiveAnalysisExample.roundNumber }} / D{{ archiveAnalysisExample.dealIndex }} ·
                  第 {{ archiveAnalysisExample.trickNumber }} 墩 · {{ seatName(archiveAnalysisExample.seat) }}家
                </span>
              </div>
              <div class="archive-example-summary">
                <span>实际出牌 <strong>{{ archiveAnalysisExample.cardLabel }}</strong></span>
                <span>
                  当前模型首选
                  <strong>{{ archiveAnalysisExample.analysis?.recommendation?.topLabel ?? '—' }}</strong>
                </span>
                <span class="muted">{{ archiveAnalysisExample.analysis?.view.headline }}</span>
              </div>

              <div
                v-if="(archiveAnalysisExample.analysis?.view.facts?.highlights.length ?? 0) > 0"
                class="archive-fact-list"
              >
                <div
                  v-for="fact in archiveAnalysisExample.analysis?.view.facts?.highlights ?? []"
                  :key="`archive-fact-${fact.key}`"
                  class="archive-fact"
                >
                  <span class="archive-fact-key">{{ fact.key }}</span>
                  <span>{{ fact.summary }}</span>
                  <span class="muted">可信度 {{ percentText(fact.confidence) }}</span>
                </div>
              </div>
              <p v-else class="empty-note">该决策点没有可确定的关键张行动事实。</p>

              <div v-if="archiveExampleIntents.length > 0" class="archive-intent-list">
                <div
                  v-for="entry in archiveExampleIntents"
                  :key="`archive-intent-${entry.pos}-${entry.intent.kind}`"
                  class="archive-intent"
                >
                  <span class="archive-intent-seat">{{ seatName(entry.pos) }}</span>
                  <span class="archive-intent-kind">{{ intentLabel(entry.intent.kind) }}</span>
                  <span class="muted">{{ percentText(entry.intent.probability) }}</span>
                  <span class="archive-intent-evidence">
                    {{ entry.intent.evidence.join('；') || '无额外证据' }}
                  </span>
                </div>
              </div>
              <p v-else class="empty-note">该归档没有三家意图数据，可重建推导后再查看。</p>
            </div>

            <div v-if="store.importedArchiveMessage" class="archive-message">
              {{ store.importedArchiveMessage }}
            </div>
          </template>
        </el-tab-pane>
      </el-tabs>
    </div>

    <template #footer>
      <div class="record-footer">
        <span class="footer-note">
          事件记录仅包含公开信息；复盘页在结算后展示四家原始手牌，其他玩家暗手牌不会在对局进行中公开。
        </span>
        <el-button type="primary" @click="close">关闭</el-button>
      </div>
    </template>
  </el-dialog>
</template>

<style scoped>
.record-body {
  display: flex;
  flex-direction: column;
  gap: 8px;
  max-height: 70vh;
  overflow-y: auto;
  padding-right: 4px;
}
.audit-strip {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 6px 14px;
  padding: 8px 12px;
  border-radius: 8px;
  background: #f4f6f1;
  color: #6b7a70;
  font-size: 11px;
}
.audit-strip strong {
  color: #23382c;
  word-break: break-all;
}
.archive-actions {
  display: flex;
  gap: 6px;
  flex-wrap: wrap;
  margin-left: auto;
}
.archive-file-input {
  display: none;
}
.archive-message {
  margin: 0;
  padding: 6px 12px;
  border-radius: 6px;
  background: #eef4ea;
  color: #3d5a45;
  font-size: 12px;
}
.archive-intro {
  margin-bottom: 8px;
  padding: 10px 12px;
  border-radius: 8px;
  background: #f6f8f3;
  color: #56645b;
  font-size: 12px;
  line-height: 1.7;
}
.archive-toolbar {
  display: flex;
  flex-wrap: wrap;
  gap: 8px;
  margin-bottom: 10px;
}
.archive-summary-grid {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(220px, 1fr));
  gap: 6px 14px;
  padding: 10px 12px;
  border: 1px solid #e2e9df;
  border-radius: 8px;
  background: #fbfcf8;
  margin-bottom: 10px;
}
.archive-kv {
  display: flex;
  gap: 8px;
  font-size: 12px;
  color: #23382c;
}
.archive-section {
  margin-bottom: 12px;
}
.archive-table {
  border: 1px solid #e2e9df;
  border-radius: 8px;
  overflow: hidden;
  font-size: 12px;
}
.archive-row {
  display: grid;
  grid-template-columns: 90px 80px 150px 170px 150px minmax(160px, 1fr);
  gap: 8px;
  padding: 6px 10px;
  border-top: 1px solid #eef2ec;
  align-items: center;
}
.archive-row:first-child {
  border-top: 0;
}
.archive-header {
  background: #f1f5ee;
  color: #5d6f62;
  font-weight: 600;
}
.archive-highlights {
  display: flex;
  flex-direction: column;
  gap: 4px;
}
.archive-highlight {
  display: flex;
  justify-content: space-between;
  gap: 12px;
  padding: 6px 10px;
  border-radius: 6px;
  background: #fbfcf8;
  border: 1px solid #eef2ec;
  font-size: 12px;
}
.archive-example-summary {
  display: flex;
  flex-wrap: wrap;
  gap: 6px 18px;
  padding: 8px 10px;
  margin-bottom: 6px;
  border-radius: 6px;
  background: #f6f8f3;
  color: #3d5a45;
  font-size: 12px;
}
.archive-fact-list,
.archive-intent-list {
  display: flex;
  flex-direction: column;
  gap: 4px;
}
.archive-fact,
.archive-intent {
  display: flex;
  flex-wrap: wrap;
  align-items: baseline;
  gap: 4px 10px;
  padding: 6px 10px;
  border-radius: 6px;
  background: #fbfcf8;
  border: 1px solid #eef2ec;
  font-size: 12px;
  color: #23382c;
}
.archive-fact-key,
.archive-intent-kind {
  padding: 1px 6px;
  border-radius: 4px;
  background: #e8f0e3;
  color: #3d5a45;
  font-size: 11px;
}
.archive-intent-seat {
  font-weight: 600;
  color: #3d5a45;
}
.archive-intent-evidence {
  flex-basis: 100%;
  color: #6b7a70;
  font-size: 11px;
  line-height: 1.5;
}
.muted {
  color: #8a978f;
}
.event-list {
  display: flex;
  flex-direction: column;
  gap: 2px;
  max-height: 48vh;
  overflow-y: auto;
  border: 1px solid #e2e9df;
  border-radius: 8px;
  padding: 6px;
  background: #fbfcf8;
}
.event-toolbar {
  display: flex;
  align-items: center;
  gap: 12px;
  flex-wrap: wrap;
  margin-bottom: 6px;
  color: #7a8a80;
  font-size: 10px;
}
.event-toolbar-note {
  flex: 1;
  min-width: 180px;
}
.event-toggle {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  color: #5c6c62;
  font-weight: 700;
  cursor: pointer;
}
.event-limit {
  color: #a4b0a8;
}
.event-row {
  display: flex;
  align-items: baseline;
  gap: 7px;
  padding: 3px 5px;
  border-radius: 5px;
  font-size: 11px;
  line-height: 1.5;
}
.event-row:nth-child(even) {
  background: #f4f6f1;
}
.event-seq {
  width: 34px;
  flex: none;
  color: #9aa89f;
  font-weight: 700;
}
.event-where {
  flex: none;
  color: #8a9a90;
  font-size: 10px;
}
.event-detail {
  flex: 1;
  min-width: 0;
  color: #3d5146;
}
.event-time {
  flex: none;
  color: #a4b0a8;
  font-size: 10px;
}
.empty-note {
  margin: 12px 0;
  padding: 14px;
  border-radius: 8px;
  background: #f4f6f1;
  color: #7a8a80;
  font-size: 12px;
  text-align: center;
}
.replay-toolbar {
  display: flex;
  align-items: center;
  gap: 10px;
  flex-wrap: wrap;
  margin-bottom: 8px;
}
.replay-meta {
  color: #7a8a80;
  font-size: 11px;
}
.replay-summary {
  display: grid;
  grid-template-columns: 1fr 1fr;
  gap: 6px 14px;
  padding: 10px 12px;
  border-radius: 8px;
  background: #f4f6f1;
  margin-bottom: 8px;
}
.summary-block {
  display: flex;
  align-items: baseline;
  gap: 6px;
  font-size: 11px;
}
.summary-label {
  flex: none;
  color: #7a8a80;
  font-weight: 700;
}
.summary-value {
  color: #2d4638;
  font-weight: 700;
}
.summary-value.muted {
  color: #9aa89f;
  font-weight: 500;
}
.lit-chip {
  display: inline-flex;
  align-items: center;
  gap: 3px;
  margin: 1px 6px 1px 0;
  padding: 0 6px;
  border-radius: 999px;
  background: #eaf1e6;
  border: 1px solid #d8e2d3;
}
.tag.mini {
  padding: 0 3px;
  font-size: 9px;
}
.person-score {
  margin-right: 10px;
}
.score-details {
  margin-bottom: 8px;
  padding: 8px 12px;
  border: 1px solid #e2e9df;
  border-radius: 8px;
  background: #fbfcf8;
  font-size: 11px;
}
.score-details > summary {
  display: flex;
  align-items: baseline;
  gap: 8px;
  color: #3d5146;
  font-weight: 800;
  cursor: pointer;
  list-style-position: inside;
}
.score-details-mode {
  color: #8a9a90;
  font-size: 10px;
  font-weight: 500;
}
.score-details-grid {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(280px, 1fr));
  gap: 4px 16px;
  padding-top: 6px;
}
.score-detail-row {
  display: grid;
  grid-template-columns: 74px 56px minmax(0, 1fr);
  align-items: baseline;
  gap: 6px;
  padding: 3px 0;
  border-top: 1px dashed #e2e9df;
}
.score-detail-seat {
  color: #5c6c62;
  font-weight: 700;
}
.score-detail-final {
  font-weight: 800;
  text-align: right;
}
.score-detail-notes {
  color: #7a8a80;
  font-size: 10px;
  line-height: 1.5;
  word-break: break-word;
}
.replay-hands,
.play-log,
.trick-collected {
  border: 1px solid #e2e9df;
  border-radius: 10px;
  padding: 10px 12px;
  background: #fbfcf8;
  margin-bottom: 8px;
}
.replay-section-title {
  display: flex;
  align-items: baseline;
  gap: 8px;
  flex-wrap: wrap;
  color: #23382c;
  font-size: 13px;
  font-weight: 800;
  margin-bottom: 8px;
}
.section-note {
  color: #8a9a90;
  font-size: 10px;
  font-weight: 500;
}
.hands-grid {
  display: grid;
  grid-template-columns: repeat(4, minmax(0, 1fr));
  gap: 8px;
}
.replay-hand {
  border: 1px solid #dfe7e2;
  border-radius: 8px;
  padding: 6px 8px;
  background: #fff;
}
.replay-hand header {
  display: flex;
  align-items: baseline;
  gap: 5px;
  margin-bottom: 3px;
  color: #14563a;
}
.replay-hand header span {
  color: #7b897f;
  font-size: 10px;
}
.suit-line {
  display: flex;
  align-items: baseline;
  gap: 8px;
  min-height: 24px;
}
.suit-line .suit {
  width: 16px;
  flex: none;
  text-align: center;
  font-size: 16px;
  line-height: 1.5;
}
.suit-line .suit.red {
  color: #c0392b;
}
.hand-ranks {
  display: flex;
  flex-wrap: wrap;
  align-items: baseline;
  gap: 2px 8px;
  min-width: 0;
}
.hand-rank {
  color: #23382c;
  font-size: 18px;
  font-weight: 800;
  line-height: 1.35;
}
.hand-ranks.red .hand-rank {
  color: #c0392b;
}
/* 已亮牌与出牌过程中的获胜牌一致：浅色底 + 浅金框，保留牌面原本的红黑颜色 */
.hand-rank.lit {
  padding: 0 4px;
  border-radius: 4px;
  background: #fff8e2;
  box-shadow: inset 0 0 0 1px #e8c96a;
}
.void {
  color: #a6b1aa;
  font-size: 12px;
}
.play-table {
  display: flex;
  flex-direction: column;
  gap: 2px;
  max-height: 420px;
  overflow-y: auto;
}
.play-row {
  display: grid;
  grid-template-columns: 28px repeat(7, minmax(0, 1fr));
  align-items: center;
  gap: 4px;
  padding: 2px 6px;
  border-radius: 6px;
  background: #f4f6f1;
  font-size: 11px;
}
.play-row:nth-child(even) {
  background: #fbfcf8;
}
.play-row.play-header {
  position: sticky;
  top: 0;
  z-index: 1;
  background: #eaf1e6;
  color: #5c6c62;
  font-size: 11px;
  font-weight: 800;
}
.play-trick-no {
  color: #7b897f;
  font-weight: 700;
  text-align: center;
}
.play-cell {
  display: flex;
  align-items: baseline;
  justify-content: center;
  gap: 3px;
  min-width: 0;
  padding: 2px 4px;
  border-radius: 5px;
}
.play-seat-head {
  color: #5c6c62;
  font-size: 12px;
  font-weight: 800;
}
.play-card-text {
  color: #23382c;
  font-size: 18px;
  font-weight: 800;
  line-height: 1.3;
  white-space: nowrap;
}
.play-card-text.red {
  color: #c0392b;
}
.play-cell.winner {
  background: #fff8e2;
  box-shadow: inset 0 0 0 1px #e8c96a;
}
.trick-points {
  font-size: 9px;
  font-weight: 800;
}
.trick-collected {
  display: flex;
  flex-direction: column;
  gap: 2px;
}
.trick-collected-head {
  display: flex;
  align-items: baseline;
  gap: 8px;
  flex-wrap: wrap;
  margin-bottom: 2px;
}
@media (max-width: 720px) {
  .hands-grid {
    grid-template-columns: repeat(2, minmax(0, 1fr));
  }
  .play-row {
    gap: 2px;
    padding: 2px 4px;
  }
  .play-card-text {
    font-size: 15px;
  }
  .play-seat-head {
    font-size: 11px;
  }
}
.collected-line {
  display: flex;
  align-items: baseline;
  gap: 8px;
  font-size: 11px;
}
.collected-seat {
  width: 72px;
  flex: none;
  color: #7a8a80;
  font-weight: 700;
}
/* 收牌牌面缩放得比记录正文更大，逐张使用原牌对应的红/黑/蓝黑色 */
.collected-cards {
  display: flex;
  flex-wrap: wrap;
  align-items: baseline;
  gap: 2px 10px;
  min-width: 0;
  font-size: 16px;
  font-weight: 800;
  line-height: 1.35;
}
.collected-card {
  color: #101010;
}
.collected-card.red {
  color: #c51f2a;
}
.collected-card.club {
  color: var(--club-ink);
}
.record-footer {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
}
.footer-note {
  color: #8a9a90;
  font-size: 10px;
}
</style>
