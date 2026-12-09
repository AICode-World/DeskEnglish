<script setup lang="ts">
/**
 * 浮窗底部的操作区：工具行 + 评分。
 *
 * 只负责呈现与派发意图，评分、发音、搜索都由外层执行；
 * 快捷键提示跟着释义展开状态变化，按钮的可用状态由外层传入。
 */
defineProps<{
  /** 释义面板是否展开 */
  showDefinition: boolean;
  /** AI 释义已有内容且不在生成中（图标高亮） */
  aiActive: boolean;
  /** 正在生成 AI 释义 */
  aiLoading: boolean;
  /** 搜索面板是否打开 */
  showSearch: boolean;
}>();

const emit = defineEmits<{
  (e: 'speak'): void;
  (e: 'flip'): void;
  (e: 'ask-ai'): void;
  (e: 'search'): void;
  (e: 'grade', grade: 1 | 2 | 3 | 4): void;
}>();
</script>

<template>
  <!-- 工具行：次要操作降级为图标 -->
  <div class="tool-row">
    <button class="icon-btn" @click="emit('speak')" title="发音 (S)">
      <svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M11 5 6 9H2v6h4l5 4V5z"/><path d="M15.5 8.5a5 5 0 0 1 0 7"/><path d="M19 5a9 9 0 0 1 0 14"/></svg>
    </button>
    <button class="icon-btn" :class="{ 'is-active': showDefinition }" @click="emit('flip')" :title="showDefinition ? '隐藏释义 (空格)' : '显示释义 (空格)'">
      <svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M2 12s3.5-7 10-7 10 7 10 7-3.5 7-10 7-10-7-10-7z"/><circle cx="12" cy="12" r="3"/></svg>
    </button>
    <button
      class="icon-btn"
      :class="{ 'is-active': aiActive }"
      :aria-pressed="aiActive"
      :aria-busy="aiLoading"
      @click="emit('ask-ai')"
      :title="aiActive ? '关闭 AI 释义' : 'AI 释义'"
    >
      <!-- 星火/闪光 = AI 生成的通用符号；单颗星星容易被当成「收藏」 -->
      <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"><path d="M11.5 3.5 13 8.6l5.1 1.5L13 11.6 11.5 16.7 10 11.6 4.9 10.1 10 8.6 11.5 3.5Z"/><path d="M18.5 15.5l.7 2 2 .7-2 .7-.7 2-.7-2-2-.7 2-.7.7-2Z"/><path d="M6 3.5l.5 1.5 1.5.5-1.5.5L6 7.5l-.5-1.5L4 5.5l1.5-.5L6 3.5Z"/></svg>
    </button>
    <button
      class="icon-btn search-pill"
      :class="{ 'is-active': showSearch }"
      @click="emit('search')"
      title="搜索医学、法律、金融、经济、计算机专业词典；只查不背 (Ctrl+F)"
    >
      <svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><circle cx="11" cy="11" r="7"/><path d="m20 20-3.5-3.5"/></svg>
      <span>查专业词</span>
    </button>
    <span class="spacer" />
    <span class="shortcut-hint" v-if="showDefinition">1234 评分</span>
    <span class="shortcut-hint" v-else>Ctrl+F</span>
  </div>

  <!-- 评分：主操作，色彩编码 -->
  <div v-if="showDefinition" class="grade-row">
    <button class="grade-btn again" @click="emit('grade', 1)"><span class="key">1</span>重来</button>
    <button class="grade-btn hard" @click="emit('grade', 2)"><span class="key">2</span>困难</button>
    <button class="grade-btn good" @click="emit('grade', 3)"><span class="key">3</span>良好</button>
    <button class="grade-btn easy" @click="emit('grade', 4)"><span class="key">4</span>简单</button>
  </div>
</template>
