<script setup lang="ts">
import { computed } from 'vue';
import { useGameStore } from '../store/game';
import { cardLabel } from '../models/card';
import { ALL_POSITIONS, seatName, teamOf, teamShort, type Position } from '../models/game';
import type {
  Contradiction,
  InsightCardGroup,
  InsightCardLocation,
} from '../core/aiInsight';

const store = useGameStore();
const insight = computed(() => store.situationInsight);
const deepSearch = computed(() => store.deepSearch);

function signed(value: number): string {
  return `${value > 0 ? '+' : ''}${Math.round(value)}`;
}

function pct(value: number): string {
  return `${Math.round(Math.max(0, Math.min(1, value)) * 100)}%`;
}

function statusText(item: InsightCardLocation): string {
  switch (item.status) {
    case 'collected':
      return '已收';
    case 'in-trick':
      return '本墩';
    case 'known':
      return '确定';
    default:
      return '未定';
  }
}

function locationText(item: InsightCardLocation): string {
  if (item.confirmedHolder) {
    return item.status === 'collected'
      ? `${seatName(item.confirmedHolder)}收下`
      : `${seatName(item.confirmedHolder)}确定`;
  }
  if (item.topHolder) {
    return `${seatName(item.topHolder)} ${pct(item.topProbability)}`;
  }
  return '位置未知';
}

function collectionText(item: InsightCardLocation): string {
  const entries = ALL_POSITIONS.map((pos) => ({ pos, p: item.collectionProbabilities[pos] }))
    .filter((entry) => entry.p > 0.01)
    .sort((a, b) => b.p - a.p)
    .slice(0, 2);
  if (entries.length === 0) return '收牌：—';
  return `收牌：${entries.map((entry) => `${seatName(entry.pos)} ${pct(entry.p)}`).join(' / ')}`;
}

function groupSeatChips(group: InsightCardGroup): Array<{ pos: Position; held: number; collected: number }> {
  return ALL_POSITIONS.map((pos) => ({
    pos,
    held: group.expectedHeld[pos],
    collected: group.expectedCollected[pos],
  })).sort((a, b) => b.held - a.held);
}

function severityWidth(contradiction: Contradiction): string {
  return `${Math.round(Math.max(0.04, Math.min(1, contradiction.severity)) * 100)}%`;
}

function pointsText(points: number): string {
  if (!Number.isFinite(points) || points <= 0) return '';
  return `约 ${Math.round(points)} 分价值`;
}
</script>

<template>
  <el-dialog
    :model-value="store.situationVisible"
    :show-close="true"
    :close-on-click-modal="false"
    width="min(1080px, 96vw)"
    align-center
    class="situation-dialog"
    title=""
    @close="store.setSituationVisible(false)"
  >
    <template #header>
      <div class="sd-header">
        <div>
          <div class="sd-kicker">SITUATION · 牌情</div>
          <h2>牌情分析 · 南家视角</h2>
        </div>
        <div class="sd-meta">
          <span>第 {{ store.round.number }} 局 · 第 {{ store.deal?.index ?? 1 }} 副</span>
          <span v-if="insight">已打 {{ insight.tricksPlayed }} 墩 / 剩 {{ insight.tricksRemaining }} 墩</span>
        </div>
      </div>
    </template>

    <div v-if="!insight" class="sd-empty">当前没有可分析的牌局。</div>

    <template v-else>
      <div class="sd-note">
        只使用南家自己的手牌、已亮牌、已出牌与收牌区推断；不读取其他家未打出的牌。
      </div>

      <section class="sd-section">
        <h3>关键张可能/确定位置</h3>
        <div class="sd-key-grid">
          <div
            v-for="item in insight.keyCards"
            :key="`key-${item.card}`"
            class="sd-key-card"
            :class="{ confirmed: item.confirmedHolder, collected: item.status === 'collected' }"
          >
            <div class="sd-key-head">
              <span class="sd-key-label">{{ cardLabel(item.card) }}</span>
              <span class="sd-status" :class="`status-${item.status}`">{{ statusText(item) }}</span>
            </div>
            <div class="sd-key-location">{{ locationText(item) }}</div>
            <div class="sd-prob-track">
              <i :style="{ width: pct(item.topProbability) }"></i>
            </div>
            <div class="sd-key-foot">{{ collectionText(item) }}</div>
          </div>
        </div>
      </section>

      <section class="sd-section">
        <h3>其他关键张的可能/确定位置</h3>
        <div class="sd-group-grid">
          <div v-for="group in insight.groups" :key="group.key" class="sd-group-card">
            <div class="sd-group-head">
              <span class="sd-group-label">{{ group.label }}</span>
              <span class="sd-group-remaining">{{ group.remainingCount }} 张未定</span>
            </div>
            <div class="sd-group-rows">
              <div v-for="item in group.items" :key="`group-${group.key}-${item.card}`" class="sd-group-row">
                <span class="sd-group-card-label">{{ cardLabel(item.card) }}</span>
                <span class="sd-status mini" :class="`status-${item.status}`">{{ statusText(item) }}</span>
                <span class="sd-group-location">{{ locationText(item) }}</span>
              </div>
            </div>
            <div class="sd-group-chips">
              <span v-for="chip in groupSeatChips(group)" :key="`chip-${group.key}-${chip.pos}`" class="sd-chip">
                {{ seatName(chip.pos) }} 持 {{ chip.held.toFixed(1) }} / 收 {{ chip.collected.toFixed(1) }}
              </span>
            </div>
          </div>
        </div>
      </section>

      <section class="sd-section">
        <h3>当前主要矛盾排序</h3>
        <div class="sd-concern-note">
          排序按当前公开信息与亮牌后的实际价值计算；越靠前越需要优先处理。
        </div>
        <div class="sd-contradiction-list">
          <div
            v-for="contradiction in insight.contradictions"
            :key="contradiction.key"
            class="sd-contradiction"
            :class="{ active: contradiction.active }"
          >
            <div class="sd-rank">{{ contradiction.rank }}</div>
            <div class="sd-contradiction-main">
              <div class="sd-contradiction-head">
                <span class="sd-contradiction-title">{{ contradiction.title }}</span>
                <span v-if="contradiction.active" class="sd-active-tag">需处理</span>
                <span class="sd-severity">{{ pct(contradiction.severity) }}</span>
              </div>
              <div class="sd-severity-track">
                <i :style="{ width: severityWidth(contradiction) }"></i>
              </div>
              <div class="sd-worst">
                <span class="sd-worst-label">最坏后果</span>
                <span>{{ contradiction.worstCase }}</span>
                <span v-if="pointsText(contradiction.worstCasePoints)" class="sd-worst-points">
                  {{ pointsText(contradiction.worstCasePoints) }}
                </span>
              </div>
              <div class="sd-evidence">{{ contradiction.evidence }}</div>
            </div>
          </div>
        </div>
      </section>

      <section v-if="store.canDeepSearch || deepSearch" class="sd-section">
        <h3>深度推演（PIMC）</h3>
        <div class="sd-note">
          只使用南家自己的手牌、已出牌与公开推断：采样若干满足手牌张数、缺门和亮牌归属的隐藏世界，
          再让四家按当前默认策略推演到本副结束，按本队平均小分排序。速度较慢，仅在需要时手动运行。
        </div>
        <div class="sd-search-actions">
          <el-button
            size="small"
            type="primary"
            plain
            :loading="store.deepSearchRunning"
            :disabled="!store.canDeepSearch"
            @click="store.runDeepSearch()"
          >
            {{ deepSearch ? '重新推演' : '运行深度推演' }}
          </el-button>
          <el-button
            v-if="deepSearch"
            size="small"
            type="success"
            plain
            @click="store.applyDeepSearchBest()"
          >
            把 {{ cardLabel(deepSearch.best) }} 设为提示
          </el-button>
          <span v-if="!store.canDeepSearch && !deepSearch" class="sd-search-hint">
            仅在南家出牌且有多张合法牌时可用。
          </span>
        </div>
        <div v-if="deepSearch" class="sd-search-result">
          <div class="sd-search-meta">
            {{ deepSearch.worldCount }} 个隐藏世界 · 用时 {{ Math.round(deepSearch.elapsedMs) }}ms ·
            快速策略首选 {{ cardLabel(deepSearch.fastCard) }}
          </div>
          <div class="sd-search-head">
            <span>候选</span>
            <span>平均</span>
            <span>区间</span>
            <span>世界胜出</span>
            <span>标记</span>
          </div>
          <div
            v-for="candidate in deepSearch.candidates"
            :key="`deep-${candidate.card}`"
            class="sd-search-row"
            :class="{ best: candidate.card === deepSearch.best }"
          >
            <span class="sd-search-card">{{ cardLabel(candidate.card) }}</span>
            <span class="sd-search-mean" :class="{ negative: candidate.mean < 0 }">
              {{ signed(candidate.mean) }}
            </span>
            <span class="sd-search-range">
              {{ signed(candidate.min) }} ~ {{ signed(candidate.max) }}
            </span>
            <span class="sd-search-win">{{ pct(candidate.winRate) }}</span>
            <span class="sd-search-tags">
              <span v-if="candidate.card === deepSearch.best" class="sd-search-tag best">推演首选</span>
              <span v-if="candidate.card === deepSearch.fastCard" class="sd-search-tag">快速首选</span>
            </span>
          </div>
          <div class="sd-search-foot">
            推演中的对手与同伴都按当前默认策略应对，因此这是“针对现有策略的改进”，不是完全对抗最优。
          </div>
        </div>
      </section>

      <div class="sd-inference">
        <strong>公开信息推断：</strong>{{ insight.inference }}
      </div>
    </template>
  </el-dialog>
</template>

<style scoped>
.sd-header {
  display: flex;
  align-items: flex-end;
  justify-content: space-between;
  gap: 16px;
  flex-wrap: wrap;
}
.sd-kicker {
  color: #8a6b1f;
  font-size: 11px;
  font-weight: 800;
  letter-spacing: 0.16em;
}
.sd-header h2 {
  margin: 2px 0 0;
  color: #2f2a1a;
  font-size: 22px;
}
.sd-meta {
  display: flex;
  flex-direction: column;
  align-items: flex-end;
  gap: 2px;
  color: #6b5e33;
  font-size: 12px;
  font-weight: 700;
}
.sd-empty {
  padding: 24px;
  color: #6b7a70;
  text-align: center;
}
.sd-note,
.sd-concern-note {
  margin: 0 0 12px;
  padding: 7px 10px;
  border-radius: 7px;
  background: #f6f3e8;
  color: #6b5e33;
  font-size: 12px;
  line-height: 1.5;
}
.sd-section {
  margin-bottom: 16px;
}
.sd-section h3 {
  margin: 0 0 8px;
  color: #2f2a1a;
  font-size: 15px;
}
.sd-key-grid {
  display: grid;
  grid-template-columns: repeat(4, minmax(0, 1fr));
  gap: 8px;
}
.sd-key-card {
  padding: 9px 10px;
  border-radius: 8px;
  border: 1px solid #e2dcc6;
  background: #fffdf6;
}
.sd-key-card.confirmed {
  border-color: #b7d8c5;
  background: #f3fbf6;
}
.sd-key-card.collected {
  border-color: #e0c78f;
  background: #fffaf0;
}
.sd-key-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 6px;
}
.sd-key-label {
  color: #2f2a1a;
  font-size: 18px;
  font-weight: 900;
}
.sd-status {
  padding: 0 5px;
  border-radius: 4px;
  background: #eee9d8;
  color: #6b5e33;
  font-size: 10px;
  font-weight: 800;
}
.sd-status.mini {
  padding: 0 4px;
  font-size: 9px;
}
.sd-status.status-collected {
  background: #f7e4b8;
  color: #8a5a00;
}
.sd-status.status-in-trick {
  background: #dcecf8;
  color: #2f6f9f;
}
.sd-status.status-known {
  background: #d9f0e2;
  color: #1d6b45;
}
.sd-key-location {
  margin-top: 4px;
  color: #2f2a1a;
  font-size: 13px;
  font-weight: 800;
}
.sd-prob-track {
  height: 5px;
  margin: 6px 0 4px;
  overflow: hidden;
  border-radius: 999px;
  background: #eee9d8;
}
.sd-prob-track i {
  display: block;
  height: 100%;
  border-radius: inherit;
  background: linear-gradient(90deg, #6fd39c, #d9a300);
}
.sd-key-foot {
  color: #8a7b4a;
  font-size: 10px;
  line-height: 1.4;
}
.sd-group-grid {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 8px;
}
.sd-group-card {
  padding: 9px 10px;
  border-radius: 8px;
  border: 1px solid #e2dcc6;
  background: #fffdf6;
}
.sd-group-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  margin-bottom: 5px;
}
.sd-group-label {
  color: #2f2a1a;
  font-size: 15px;
  font-weight: 900;
}
.sd-group-remaining {
  color: #8a7b4a;
  font-size: 10px;
  font-weight: 700;
}
.sd-group-rows {
  display: flex;
  flex-direction: column;
  gap: 3px;
}
.sd-group-row {
  display: flex;
  align-items: center;
  gap: 5px;
  min-width: 0;
  font-size: 11px;
}
.sd-group-card-label {
  flex: none;
  width: 34px;
  color: #2f2a1a;
  font-weight: 800;
}
.sd-group-location {
  min-width: 0;
  overflow: hidden;
  color: #5c5340;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.sd-group-chips {
  display: flex;
  flex-wrap: wrap;
  gap: 3px;
  margin-top: 6px;
  padding-top: 5px;
  border-top: 1px dashed #e2dcc6;
}
.sd-chip {
  padding: 0 5px;
  border-radius: 4px;
  background: #f3efe1;
  color: #6b5e33;
  font-size: 9px;
  font-weight: 700;
}
.sd-contradiction-list {
  display: flex;
  flex-direction: column;
  gap: 6px;
}
.sd-contradiction {
  display: flex;
  gap: 10px;
  padding: 8px 10px;
  border-radius: 8px;
  border: 1px solid #e8e2cf;
  background: #fbfaf4;
  opacity: 0.72;
}
.sd-contradiction.active {
  border-color: #d9c48e;
  background: #fffdf6;
  opacity: 1;
  box-shadow: 0 2px 8px rgba(138, 107, 31, 0.08);
}
.sd-rank {
  flex: none;
  width: 24px;
  height: 24px;
  border-radius: 50%;
  background: #2f7d57;
  color: #f0fff6;
  font-size: 12px;
  font-weight: 900;
  line-height: 24px;
  text-align: center;
}
.sd-contradiction:not(.active) .sd-rank {
  background: #b9b3a0;
}
.sd-contradiction-main {
  flex: 1;
  min-width: 0;
}
.sd-contradiction-head {
  display: flex;
  align-items: center;
  gap: 7px;
  flex-wrap: wrap;
}
.sd-contradiction-title {
  color: #2f2a1a;
  font-size: 13px;
  font-weight: 800;
}
.sd-active-tag {
  padding: 0 5px;
  border-radius: 4px;
  background: #b83232;
  color: #fff;
  font-size: 9px;
  font-weight: 800;
}
.sd-severity {
  margin-left: auto;
  color: #8a5a00;
  font-size: 11px;
  font-weight: 800;
}
.sd-severity-track {
  height: 4px;
  margin: 5px 0 5px;
  overflow: hidden;
  border-radius: 999px;
  background: #eee9d8;
}
.sd-severity-track i {
  display: block;
  height: 100%;
  border-radius: inherit;
  background: linear-gradient(90deg, #6fd39c, #e0ad63, #b83232);
}
.sd-worst {
  display: flex;
  align-items: baseline;
  gap: 5px;
  flex-wrap: wrap;
  color: #4c4432;
  font-size: 11px;
  line-height: 1.5;
}
.sd-worst-label {
  flex: none;
  color: #a33a2a;
  font-weight: 800;
}
.sd-worst-points {
  color: #8a5a00;
  font-weight: 800;
}
.sd-evidence {
  margin-top: 2px;
  color: #8a7b4a;
  font-size: 10px;
  line-height: 1.5;
}
.sd-search-actions {
  display: flex;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
  margin-bottom: 10px;
}
.sd-search-hint {
  color: #8a7b4a;
  font-size: 11px;
}
.sd-search-result {
  overflow: hidden;
  border-radius: 8px;
  border: 1px solid #e2dcc6;
  background: #fffdf6;
}
.sd-search-meta {
  padding: 6px 10px;
  border-bottom: 1px dashed #e2dcc6;
  color: #8a7b4a;
  font-size: 10px;
  font-weight: 700;
}
.sd-search-head,
.sd-search-row {
  display: grid;
  grid-template-columns: 60px minmax(52px, 0.7fr) minmax(88px, 1fr) minmax(64px, 0.8fr) minmax(96px, 1.2fr);
  align-items: center;
  gap: 6px;
  padding: 5px 10px;
}
.sd-search-head {
  color: #8a7b4a;
  background: #f6f3e8;
  font-size: 10px;
  font-weight: 800;
}
.sd-search-row {
  border-top: 1px solid #f0ebdb;
  color: #5c5340;
  font-size: 11px;
}
.sd-search-row.best {
  background: #f3fbf6;
}
.sd-search-card {
  color: #2f2a1a;
  font-size: 15px;
  font-weight: 900;
}
.sd-search-mean {
  color: #1d6b45;
  font-weight: 900;
}
.sd-search-mean.negative {
  color: #a33a2a;
}
.sd-search-range {
  color: #6b5e33;
  font-variant-numeric: tabular-nums;
}
.sd-search-win {
  color: #2f6f9f;
  font-weight: 700;
}
.sd-search-tags {
  display: flex;
  gap: 4px;
  flex-wrap: wrap;
}
.sd-search-tag {
  padding: 0 5px;
  border-radius: 4px;
  background: #eee9d8;
  color: #6b5e33;
  font-size: 9px;
  font-weight: 800;
}
.sd-search-tag.best {
  background: #d9f0e2;
  color: #1d6b45;
}
.sd-search-foot {
  padding: 6px 10px;
  border-top: 1px dashed #e2dcc6;
  color: #8a7b4a;
  font-size: 10px;
  line-height: 1.5;
}
.sd-inference {
  padding: 8px 10px;
  border-radius: 7px;
  border: 1px dashed #d9c48e;
  background: #fffaf0;
  color: #6b5e33;
  font-size: 11px;
  line-height: 1.6;
}
.sd-inference strong {
  color: #8a5a00;
}

@media (max-width: 900px) {
  .sd-key-grid {
    grid-template-columns: repeat(2, minmax(0, 1fr));
  }
  .sd-group-grid {
    grid-template-columns: minmax(0, 1fr);
  }
  .sd-meta {
    align-items: flex-start;
  }
}
</style>
