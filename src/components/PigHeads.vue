<script setup lang="ts">
import { computed } from 'vue';

const props = withDefaults(
  defineProps<{
    /** 猪头数量 */
    count: number;
    /** 图标尺寸，默认跟随所在文本 */
    size?: 'sm' | 'md' | 'lg';
    /** 0 头时显示的占位文本 */
    zeroText?: string;
  }>(),
  {
    size: 'sm',
    zeroText: '—',
  },
);

const normalizedCount = computed(() => Math.max(0, Math.round(props.count || 0)));
const heads = computed(() => Array.from({ length: normalizedCount.value }, (_, index) => index));
const label = computed(() => `${normalizedCount.value} 个猪头`);
</script>

<template>
  <span
    class="pig-heads"
    :class="`pig-heads-${size}`"
    role="img"
    :aria-label="label"
    :title="label"
  >
    <template v-if="heads.length > 0">
      <span v-for="index in heads.length" :key="index" class="pig-head" aria-hidden="true">🐷</span>
    </template>
    <span v-else class="pig-heads-zero" aria-hidden="true">{{ zeroText }}</span>
  </span>
</template>

<style scoped>
.pig-heads {
  display: inline-flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 0 1px;
  line-height: 1;
  vertical-align: -0.06em;
}

.pig-head {
  font-size: 1em;
  line-height: 1;
}

.pig-heads-sm {
  font-size: 13px;
}

.pig-heads-md {
  font-size: 16px;
}

.pig-heads-lg {
  font-size: 24px;
}

.pig-heads-zero {
  color: #9aa89f;
  font-weight: 700;
}
</style>
