<script setup lang="ts">
import { computed, ref, watch } from 'vue';
import { useGameStore } from '../store/game';
import { cardLabel } from '../models/card';
import { formatSigned, seatName } from '../models/game';
import {
  scoreBucketLabel,
  type LightExemplar,
  type PlayExemplar,
} from '../learning/personalExemplars';

const props = defineProps<{ modelValue: boolean }>();
const emit = defineEmits<{ (e: 'update:modelValue', value: boolean): void }>();

const store = useGameStore();
const tab = ref('overview');
const importText = ref('');
const importError = ref('');
const importSuccess = ref('');
const confirmClear = ref(false);

const settings = computed(() => store.personalLibrary.settings);
const summary = computed(() => store.personalLibrarySummary);
const lights = computed(() => store.personalLibrary.lights);
const plays = computed(() => store.personalLibrary.plays);

watch(
  () => props.modelValue,
  (visible) => {
    if (!visible) return;
    importError.value = '';
    importSuccess.value = '';
    confirmClear.value = false;
  },
);

function close(): void {
  emit('update:modelValue', false);
}

function handText(cards: number[]): string {
  return cards.length > 0 ? cards.map((card) => cardLabel(card)).join(' ') : '—';
}

function trickText(item: PlayExemplar): string {
  if (item.currentTrick.plays.length === 0) return '领出';
  return item.currentTrick.plays
    .map((play) => `${seatName(play.position)} ${cardLabel(play.card)}`)
    .join(' → ');
}

function lightOutcome(item: LightExemplar): string {
  if (!item.outcome) return '—';
  return `A ${formatSigned(item.outcome.teamScores.A)} / B ${formatSigned(item.outcome.teamScores.B)}${
    item.outcome.slam ? ' · 满贯' : ''
  }`;
}

function playOutcome(item: PlayExemplar): string {
  if (!item.outcome) return '—';
  return `A ${formatSigned(item.outcome.teamScores.A)} / B ${formatSigned(item.outcome.teamScores.B)}${
    item.outcome.slam ? ' · 满贯' : ''
  }`;
}

function fillExport(): void {
  importText.value = store.exportPersonalLibrary();
  importError.value = '';
  importSuccess.value = '已把当前学习库填入下方文本框，可复制保存。';
}

function doImport(): void {
  importError.value = '';
  importSuccess.value = '';
  if (!importText.value.trim()) {
    importError.value = '请先粘贴学习库 JSON。';
    return;
  }
  const result = store.importPersonalLibrary(importText.value);
  if (result.ok) {
    importSuccess.value = '导入成功，已覆盖本机学习库。';
    confirmClear.value = false;
  } else {
    importError.value = result.error ?? '导入失败';
  }
}

function clearAll(): void {
  if (!confirmClear.value) {
    confirmClear.value = true;
    return;
  }
  store.clearPersonalLibrary();
  confirmClear.value = false;
}
</script>

<template>
  <el-dialog
    :model-value="modelValue"
    width="min(1040px, 95vw)"
    align-center
    class="personal-library-dialog"
    title=""
    @update:model-value="emit('update:modelValue', $event)"
  >
    <template #header>
      <div class="pl-header">
        <div>
          <div class="pl-kicker">PERSONAL EXEMPLARS</div>
          <h2>个人亮牌 / 出牌学习库</h2>
          <p>只记录南家（你）本人的决策；同伴与对手不会共享，也不参与其他座位 AI 的决策。</p>
        </div>
        <div class="pl-header-stats">
          <span><strong>{{ summary.stats.lightCount }}</strong> 亮牌</span>
          <span><strong>{{ summary.stats.playCount }}</strong> 出牌</span>
          <span><strong>{{ summary.stats.deals }}</strong> 副牌</span>
        </div>
      </div>
    </template>

    <el-tabs v-model="tab" class="pl-tabs">
      <el-tab-pane label="概览" name="overview">
        <div class="pl-stat-grid">
          <div class="pl-stat">
            <span class="pl-stat-label">亮牌范例</span>
            <strong>{{ summary.stats.lightCount }}</strong>
          </div>
          <div class="pl-stat">
            <span class="pl-stat-label">出牌范例</span>
            <strong>{{ summary.stats.playCount }}</strong>
          </div>
          <div class="pl-stat">
            <span class="pl-stat-label">覆盖牌副</span>
            <strong>{{ summary.stats.deals }}</strong>
          </div>
          <div class="pl-stat">
            <span class="pl-stat-label">当前状态</span>
            <strong>{{ settings.enabled ? '参与推荐' : '仅收藏' }}</strong>
          </div>
        </div>

        <div class="pl-note">
          相似度按分数临界状态、手牌牌型、牌点分布、本墩出牌顺序和关键牌归属综合计算；
          不会要求完全相同的牌。范例越多，推荐越偏向你的个人风格，但不会覆盖明显更优的 AI 判断。
        </div>

        <section class="pl-section">
          <h3>从范例总结出的亮牌倾向</h3>
          <div v-if="summary.light.length" class="pl-insight-list">
            <div v-for="(insight, index) in summary.light" :key="`li-${index}`" class="pl-insight">
              <span class="pl-insight-title">{{ insight.title }}</span>
              <span class="pl-insight-detail">{{ insight.detail }}</span>
              <span class="pl-insight-sample">样本 {{ insight.sample }}</span>
            </div>
          </div>
          <p v-else class="pl-empty-text">继续积累亮牌范例后，这里会按分数区间和关键牌给出稳定倾向。</p>
        </section>

        <section class="pl-section">
          <h3>从范例总结出的出牌倾向</h3>
          <div v-if="summary.play.length" class="pl-insight-list">
            <div v-for="(insight, index) in summary.play" :key="`pi-${index}`" class="pl-insight">
              <span class="pl-insight-title">{{ insight.title }}</span>
              <span class="pl-insight-detail">{{ insight.detail }}</span>
              <span class="pl-insight-sample">样本 {{ insight.sample }}</span>
            </div>
          </div>
          <p v-else class="pl-empty-text">继续积累出牌范例后，这里会按分数区间、领出/跟牌和牌点档位给出倾向。</p>
        </section>
      </el-tab-pane>

      <el-tab-pane :label="`亮牌库 (${summary.stats.lightCount})`" name="lights">
        <div v-if="lights.length" class="pl-list">
          <article v-for="item in lights" :key="item.id" class="pl-item">
            <div class="pl-item-head">
              <span class="pl-item-title">
                第 {{ item.source.roundNumber }} 局 · 第 {{ item.source.index }} 副 ·
                {{ scoreBucketLabel(item.score.bucket) }}
              </span>
              <el-button link type="danger" size="small" @click="store.deletePersonalLight(item.id)">
                删除
              </el-button>
            </div>
            <div class="pl-item-meta">
              小分 {{ formatSigned(item.score.teamSmallScore) }} /
              {{ formatSigned(item.score.opponentSmallScore) }} · 猪头差
              {{ item.score.pigHeadDiff }} · {{ item.createdAt.slice(0, 10) }}
            </div>
            <div class="pl-item-row">
              <span class="pl-label">手牌</span>
              <span class="pl-cards">{{ handText(item.hand) }}</span>
            </div>
            <div class="pl-item-row">
              <span class="pl-label">实际亮</span>
              <span class="pl-cards highlight">{{ item.litCards.length ? handText(item.litCards) : '不亮' }}</span>
            </div>
            <div class="pl-item-row">
              <span class="pl-label">规则原判</span>
              <span class="pl-cards">{{ item.ruleRecommended.length ? handText(item.ruleRecommended) : '不亮' }}</span>
            </div>
            <div class="pl-item-row">
              <span class="pl-label">本副结果</span>
              <span>{{ lightOutcome(item) }}</span>
            </div>
          </article>
        </div>
        <el-empty v-else description="还没有亮牌范例。当前不会从结算页自动采集，可通过导入 JSON 恢复已有学习库。" />
      </el-tab-pane>

      <el-tab-pane :label="`出牌库 (${summary.stats.playCount})`" name="plays">
        <div v-if="plays.length" class="pl-list">
          <article v-for="item in plays" :key="item.id" class="pl-item">
            <div class="pl-item-head">
              <span class="pl-item-title">
                第 {{ item.source.roundNumber }} 局 · 第 {{ item.source.index }} 副 · 第
                {{ item.trickNumber }} 墩 · {{ item.playIndex === 0 ? '领出' : `第 ${item.playIndex + 1} 手` }}
              </span>
              <el-button link type="danger" size="small" @click="store.deletePersonalPlay(item.id)">
                删除
              </el-button>
            </div>
            <div class="pl-item-meta">
              小分 {{ formatSigned(item.score.teamSmallScore) }} /
              {{ formatSigned(item.score.opponentSmallScore) }} · 猪头差
              {{ item.score.pigHeadDiff }} · {{ item.createdAt.slice(0, 10) }}
            </div>
            <div class="pl-item-row">
              <span class="pl-label">本墩</span>
              <span class="pl-cards">{{ trickText(item) }}</span>
            </div>
            <div class="pl-item-row">
              <span class="pl-label">实际出</span>
              <span class="pl-cards highlight">{{ cardLabel(item.chosenCard) }}</span>
            </div>
            <div class="pl-item-row">
              <span class="pl-label">系统建议</span>
              <span class="pl-cards">
                {{ item.aiRecommendedCard !== null ? cardLabel(item.aiRecommendedCard) : '—' }}
              </span>
            </div>
            <div class="pl-item-row">
              <span class="pl-label">当时手牌</span>
              <span class="pl-cards">{{ handText(item.hand) }}</span>
            </div>
            <div class="pl-item-row">
              <span class="pl-label">合法牌</span>
              <span class="pl-cards">{{ handText(item.legalCards) }}</span>
            </div>
            <div class="pl-item-row">
              <span class="pl-label">本副结果</span>
              <span>{{ playOutcome(item) }}</span>
            </div>
          </article>
        </div>
        <el-empty v-else description="还没有出牌范例。当前不会从结算页自动采集，可通过导入 JSON 恢复已有学习库。" />
      </el-tab-pane>

      <el-tab-pane label="设置" name="settings">
        <div class="pl-settings">
          <label class="pl-setting-row">
            <span>
              <strong>让个人范例参与推荐</strong>
              <small>关闭后两个库只做收藏，不改变亮牌/出牌推荐。</small>
            </span>
            <el-switch
              :model-value="settings.enabled"
              @update:model-value="store.updatePersonalLibrarySettings({ enabled: $event })"
            />
          </label>

          <label class="pl-setting-row">
            <span>
              <strong>亮牌风格影响强度</strong>
              <small>越高越容易按历史亮牌习惯增删关键牌。</small>
            </span>
            <div class="pl-slider">
              <el-slider
                :model-value="settings.lightInfluence"
                :min="0"
                :max="1"
                :step="0.05"
                @update:model-value="store.updatePersonalLibrarySettings({ lightInfluence: Number($event) })"
              />
              <em>{{ Math.round(settings.lightInfluence * 100) }}%</em>
            </div>
          </label>

          <label class="pl-setting-row">
            <span>
              <strong>出牌风格影响强度</strong>
              <small>越高越容易在接近的候选牌中采纳个人范例。</small>
            </span>
            <div class="pl-slider">
              <el-slider
                :model-value="settings.playInfluence"
                :min="0"
                :max="1"
                :step="0.05"
                @update:model-value="store.updatePersonalLibrarySettings({ playInfluence: Number($event) })"
              />
              <em>{{ Math.round(settings.playInfluence * 100) }}%</em>
            </div>
          </label>

          <label class="pl-setting-row">
            <span>
              <strong>最低相似度</strong>
              <small>低于该值的范例不参与投票，避免牵强类比。</small>
            </span>
            <div class="pl-slider">
              <el-slider
                :model-value="settings.minSimilarity"
                :min="0"
                :max="0.9"
                :step="0.05"
                @update:model-value="store.updatePersonalLibrarySettings({ minSimilarity: Number($event) })"
              />
              <em>{{ Math.round(settings.minSimilarity * 100) }}%</em>
            </div>
          </label>

          <label class="pl-setting-row">
            <span>
              <strong>每次参考范例数</strong>
              <small>最多取相似度最高的前 K 条参与投票。</small>
            </span>
            <el-input-number
              :model-value="settings.topK"
              :min="1"
              :max="20"
              size="small"
              @update:model-value="store.updatePersonalLibrarySettings({ topK: Number($event) })"
            />
          </label>
        </div>

        <section class="pl-section">
          <h3>备份 / 迁移</h3>
          <el-input
            v-model="importText"
            type="textarea"
            :rows="5"
            placeholder="点击“导出当前库”填入 JSON，或粘贴之前备份的 JSON 后点击“导入”。"
          />
          <div class="pl-backup-actions">
            <el-button size="small" @click="fillExport">导出当前库</el-button>
            <el-button size="small" type="primary" @click="doImport">导入</el-button>
            <span v-if="importError" class="pl-error">{{ importError }}</span>
            <span v-if="importSuccess" class="pl-success">{{ importSuccess }}</span>
          </div>
        </section>

        <section class="pl-section">
          <h3>清空</h3>
          <div class="pl-danger-row">
            <span>清空后无法恢复，建议先导出备份。</span>
            <el-button size="small" type="danger" plain @click="clearAll">
              {{ confirmClear ? '再次点击确认清空' : '清空两个库' }}
            </el-button>
          </div>
        </section>
      </el-tab-pane>
    </el-tabs>

    <template #footer>
      <div class="pl-footer">
        <span v-if="store.personalLibraryMessage" class="pl-footer-note">
          {{ store.personalLibraryMessage }}
        </span>
        <el-button type="primary" @click="close">关闭</el-button>
      </div>
    </template>
  </el-dialog>
</template>

<style scoped>
.pl-header {
  display: flex;
  align-items: flex-end;
  justify-content: space-between;
  gap: 16px;
  padding-right: 8px;
}
.pl-kicker {
  color: #8a7b4a;
  font-size: 10px;
  font-weight: 800;
  letter-spacing: 0.2em;
}
.pl-header h2 {
  margin: 2px 0 4px;
  color: #23382c;
  font-size: 20px;
}
.pl-header p {
  margin: 0;
  max-width: 620px;
  color: #6b7a70;
  font-size: 12px;
  line-height: 1.5;
}
.pl-header-stats {
  display: flex;
  gap: 8px;
  flex: none;
}
.pl-header-stats span {
  display: flex;
  flex-direction: column;
  align-items: center;
  min-width: 64px;
  padding: 6px 10px;
  border-radius: 8px;
  background: #f1f4ee;
  border: 1px solid #d9e2d6;
  color: #6b7a70;
  font-size: 10px;
  font-weight: 700;
}
.pl-header-stats strong {
  color: #23382c;
  font-size: 18px;
  line-height: 1.1;
}

.pl-stat-grid {
  display: grid;
  grid-template-columns: repeat(4, minmax(0, 1fr));
  gap: 8px;
  margin-bottom: 12px;
}
.pl-stat {
  display: flex;
  flex-direction: column;
  gap: 2px;
  padding: 9px 12px;
  border-radius: 9px;
  background: #fbfcf8;
  border: 1px solid #dde5da;
}
.pl-stat-label {
  color: #7a8a80;
  font-size: 10px;
  font-weight: 700;
}
.pl-stat strong {
  color: #23382c;
  font-size: 18px;
}
.pl-note {
  margin-bottom: 12px;
  padding: 9px 12px;
  border-radius: 9px;
  background: #f1f4ee;
  color: #5c6c62;
  font-size: 12px;
  line-height: 1.55;
}
.pl-section {
  margin-top: 12px;
}
.pl-section h3 {
  margin: 0 0 6px;
  color: #5a6a60;
  font-size: 12px;
  font-weight: 800;
}
.pl-insight-list {
  display: flex;
  flex-direction: column;
  gap: 5px;
}
.pl-insight {
  display: flex;
  align-items: baseline;
  gap: 8px;
  padding: 7px 10px;
  border-radius: 8px;
  background: #fbfcf8;
  border: 1px solid #dde5da;
  font-size: 12px;
}
.pl-insight-title {
  flex: none;
  min-width: 120px;
  color: #23382c;
  font-weight: 800;
}
.pl-insight-detail {
  flex: 1;
  color: #4f6057;
}
.pl-insight-sample {
  flex: none;
  color: #8a7b4a;
  font-size: 10px;
  font-weight: 700;
}
.pl-empty-text {
  margin: 0;
  color: #8a9a90;
  font-size: 12px;
}

.pl-list {
  display: flex;
  flex-direction: column;
  gap: 8px;
  max-height: 58vh;
  overflow-y: auto;
  padding-right: 4px;
}
.pl-item {
  padding: 10px 12px;
  border-radius: 9px;
  background: #fbfcf8;
  border: 1px solid #dde5da;
}
.pl-item-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
}
.pl-item-title {
  color: #23382c;
  font-size: 13px;
  font-weight: 800;
}
.pl-item-meta {
  margin: 2px 0 6px;
  color: #7a8a80;
  font-size: 10px;
  font-weight: 700;
}
.pl-item-row {
  display: flex;
  align-items: baseline;
  gap: 8px;
  padding: 2px 0;
  font-size: 11px;
  color: #4f6057;
}
.pl-label {
  flex: none;
  width: 58px;
  color: #3a4a40;
  font-weight: 800;
}
.pl-cards {
  min-width: 0;
  word-break: break-all;
}
.pl-cards.highlight {
  color: #8a6a00;
  font-weight: 800;
}

.pl-settings {
  display: flex;
  flex-direction: column;
  gap: 8px;
}
.pl-setting-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 16px;
  padding: 9px 12px;
  border-radius: 9px;
  background: #fbfcf8;
  border: 1px solid #dde5da;
}
.pl-setting-row > span {
  display: flex;
  flex-direction: column;
  gap: 2px;
}
.pl-setting-row strong {
  color: #23382c;
  font-size: 13px;
}
.pl-setting-row small {
  color: #7a8a80;
  font-size: 10px;
}
.pl-slider {
  display: flex;
  align-items: center;
  gap: 8px;
  width: min(300px, 45%);
  flex: none;
}
.pl-slider :deep(.el-slider) {
  flex: 1;
}
.pl-slider em {
  width: 38px;
  color: #8a7b4a;
  font-size: 11px;
  font-style: normal;
  font-weight: 800;
  text-align: right;
}
.pl-backup-actions {
  display: flex;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
  margin-top: 8px;
}
.pl-error {
  color: #b83232;
  font-size: 11px;
  font-weight: 700;
}
.pl-success {
  color: #1d6b45;
  font-size: 11px;
  font-weight: 700;
}
.pl-danger-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  padding: 9px 12px;
  border-radius: 9px;
  background: #fff7f5;
  border: 1px solid #efc9c2;
  color: #7a4a40;
  font-size: 12px;
}
.pl-footer {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
}
.pl-footer-note {
  color: #7a8a80;
  font-size: 11px;
}

@media (max-width: 760px) {
  .pl-header {
    align-items: flex-start;
    flex-direction: column;
  }
  .pl-header-stats {
    width: 100%;
  }
  .pl-header-stats span {
    flex: 1;
  }
  .pl-stat-grid {
    grid-template-columns: 1fr 1fr;
  }
  .pl-setting-row {
    align-items: flex-start;
    flex-direction: column;
  }
  .pl-slider {
    width: 100%;
  }
}
</style>
