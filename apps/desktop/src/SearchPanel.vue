<script setup lang="ts">
/**
 * 全局搜索面板
 * 同时检索「背单词词库」与「专业词典」，供浮窗和设置窗口复用。
 *
 * 交互设计：
 * - 输入即搜（防抖 200ms），无需回车
 * - 空查询显示提示与热门词
 * - 键盘：Esc 关闭、↑↓ 选择、回车查看
 */
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue';
import { searchAll, type SearchResult } from './db';

const props = defineProps<{ initial?: string }>();
const emit = defineEmits<{ close: [] }>();

const query = ref(props.initial ?? '');
const results = ref<SearchResult[]>([]);
const loading = ref(false);
const activeIndex = ref(0);
const inputRef = ref<HTMLInputElement | null>(null);
const listRef = ref<HTMLElement | null>(null);

let timer: number | undefined;
let seq = 0;

/** 通用示例词，帮用户快速理解能搜什么 */
const SUGGESTIONS = ['abandon', 'escape', 'diagnosis', '诊断'];

/** 专业词典入口：示例词都来自内置词条，点击即可验证该领域可以搜索 */
const PROFESSIONAL_DOMAINS = [
  { label: '医学', example: 'diagnosis' },
  { label: '法律', example: 'contract' },
  { label: '金融', example: 'stock market' },
  { label: '经济', example: 'marginal utility' },
  { label: '计算机', example: 'machine learning' },
] as const;

const hasQuery = computed(() => query.value.trim().length > 0);
const empty = computed(() => hasQuery.value && !loading.value && results.value.length === 0);

async function runSearch(raw: string) {
  const q = raw.trim();
  const mySeq = ++seq;
  if (!q) {
    results.value = [];
    loading.value = false;
    return;
  }
  loading.value = true;
  try {
    const r = await searchAll(q, 40);
    // 丢弃过期结果，避免快速输入时旧结果覆盖新结果
    if (mySeq !== seq) return;
    results.value = r;
    activeIndex.value = 0;
  } catch {
    if (mySeq === seq) results.value = [];
  } finally {
    if (mySeq === seq) loading.value = false;
  }
}

watch(query, (v) => {
  if (timer) window.clearTimeout(timer);
  timer = window.setTimeout(() => void runSearch(v), 200);
});

function onKeydown(e: KeyboardEvent) {
  if (e.key === 'Escape') {
    e.preventDefault();
    emit('close');
    return;
  }
  if (!results.value.length) return;
  if (e.key === 'ArrowDown') {
    e.preventDefault();
    activeIndex.value = Math.min(activeIndex.value + 1, results.value.length - 1);
    scrollActiveIntoView();
  } else if (e.key === 'ArrowUp') {
    e.preventDefault();
    activeIndex.value = Math.max(activeIndex.value - 1, 0);
    scrollActiveIntoView();
  } else if (e.key === 'Enter') {
    e.preventDefault();
    const item = results.value[activeIndex.value];
    if (item) pick(item);
  }
}

function scrollActiveIntoView() {
  void nextTick(() => {
    const list = listRef.value;
    if (!list) return;
    const el = list.children[activeIndex.value] as HTMLElement | undefined;
    el?.scrollIntoView({ block: 'nearest' });
  });
}

/** 选中一条结果：把词填回输入框并复制释义（后续可扩展为「加入词库」） */
const picked = ref<SearchResult | null>(null);
function pick(item: SearchResult) {
  picked.value = item;
}

function useSuggestion(s: string) {
  query.value = s;
  inputRef.value?.focus();
}

onMounted(() => {
  inputRef.value?.focus();
  if (query.value) void runSearch(query.value);
  document.addEventListener('keydown', onKeydown);
});

onBeforeUnmount(() => {
  document.removeEventListener('keydown', onKeydown);
  if (timer) window.clearTimeout(timer);
});
</script>

<template>
  <div class="search-overlay" @click.self="emit('close')">
    <div class="search-panel">
      <!-- 输入区 -->
      <div class="search-head">
        <svg class="search-icon" width="18" height="18" viewBox="0 0 24 24" fill="none"
             stroke="currentColor" stroke-width="2" stroke-linecap="round">
          <circle cx="11" cy="11" r="7" />
          <path d="m20 20-3.5-3.5" />
        </svg>
        <input
          ref="inputRef"
          v-model="query"
          class="search-input"
          placeholder="搜单词，或医学 / 法律 / 金融 / 经济 / 计算机术语…"
          autocomplete="off"
          spellcheck="false"
        />
        <button v-if="hasQuery" class="clear-btn" title="清空" @click="query = ''">×</button>
        <button class="close-btn" title="关闭 (Esc)" @click="emit('close')">Esc</button>
      </div>

      <!-- 结果区 -->
      <div class="search-body" ref="listRef">
        <!-- 空查询：专业词典发现入口 + 通用建议 -->
        <div v-if="!hasQuery" class="hint-block">
          <section class="domain-hint" aria-labelledby="domain-hint-title">
            <div class="domain-head">
              <div>
                <div id="domain-hint-title" class="hint-title">内置专业词典</div>
                <div class="domain-sub">医学、法律、金融、经济、计算机术语都可以直接查</div>
              </div>
              <span class="domain-scope">只查 · 不进入复习</span>
            </div>
            <div class="domain-grid">
              <button
                v-for="domain in PROFESSIONAL_DOMAINS"
                :key="domain.label"
                class="domain-card"
                :title="`搜索${domain.label}术语：${domain.example}`"
                @click="useSuggestion(domain.example)"
              >
                <span>{{ domain.label }}</span>
                <small>{{ domain.example }}</small>
              </button>
            </div>
          </section>

          <div class="hint-title">可以搜索</div>
          <div class="hint-list">
            <span>英文单词（前缀匹配，输入 esc 可出 escape）</span>
            <span>中文释义（输入「诊断」查所有相关词条）</span>
            <span>专业词典只用于查词，不会加入背单词或 FSRS 复习</span>
          </div>
          <div class="hint-title" style="margin-top: 14px">试试这些</div>
          <div class="chip-row">
            <button v-for="s in SUGGESTIONS" :key="s" class="chip" @click="useSuggestion(s)">
              {{ s }}
            </button>
          </div>
        </div>

        <!-- 加载中 -->
        <div v-else-if="loading" class="hint-block">
          <div class="hint-title">搜索中…</div>
        </div>

        <!-- 无结果 -->
        <div v-else-if="empty" class="hint-block">
          <div class="hint-title">没有找到「{{ query }}」</div>
          <div class="hint-list">
            <span>试试更短的词根，或换个关键词</span>
          </div>
        </div>

        <!-- 结果列表 -->
        <template v-else>
          <div
            v-for="(r, i) in results"
            :key="r.kind + i"
            class="result-item"
            :class="{ active: i === activeIndex }"
            @click="pick(r)"
            @mouseenter="activeIndex = i"
          >
            <div class="result-main">
              <span class="result-term">{{ r.term }}</span>
              <span v-if="r.phonetic" class="result-phonetic">{{ r.phonetic }}</span>
              <span class="result-tag" :class="r.kind">{{ r.sourceLabel }}</span>
            </div>
            <div class="result-def">
              {{ r.definition || r.zh || '暂无释义' }}
            </div>
          </div>
        </template>
      </div>

      <!-- 底部：选中详情 -->
      <div v-if="picked" class="detail-bar">
        <div class="detail-term">{{ picked.term }}</div>
        <div class="detail-def">{{ picked.definition || picked.zh }}</div>
        <div v-if="picked.kind === 'dict'" class="detail-scope">专业词典仅供查词，不会加入背单词或复习。</div>
        <button class="detail-close" @click="picked = null">收起</button>
      </div>

      <div class="search-foot">
        <span>↑↓ 选择 · Enter 查看 · Esc 关闭</span>
        <span>共 {{ results.length }} 条{{ hasQuery && results.length >= 40 ? '（已截断）' : '' }}</span>
      </div>
    </div>
  </div>
</template>

<style scoped>
.search-overlay {
  position: fixed;
  inset: 0;
  background: rgba(15, 23, 42, 0.35);
  backdrop-filter: blur(2px);
  display: flex;
  align-items: flex-start;
  justify-content: center;
  padding: max(16px, env(safe-area-inset-top)) 12px 16px;
  z-index: 9999;
  pointer-events: auto;
}

.search-panel {
  width: min(680px, 92vw);
  max-height: 74vh;
  max-height: 74dvh;
  background: #fff;
  border-radius: 14px;
  box-shadow: 0 20px 60px rgba(15, 23, 42, 0.28);
  display: flex;
  flex-direction: column;
  overflow: hidden;
}

.search-head {
  display: flex;
  align-items: center;
  gap: 10px;
  padding: 14px 16px;
  border-bottom: 1px solid #e5e7eb;
}

.search-icon {
  color: #9ca3af;
  flex-shrink: 0;
}

.search-input {
  flex: 1;
  border: none;
  outline: none;
  font-size: 16px;
  color: #111827;
  background: transparent;
}

.search-input::placeholder {
  color: #9ca3af;
}

.clear-btn,
.close-btn {
  border: none;
  background: #f3f4f6;
  color: #6b7280;
  border-radius: 6px;
  cursor: pointer;
  font-size: 13px;
  padding: 4px 9px;
}

.clear-btn {
  font-size: 16px;
  line-height: 1;
  padding: 3px 8px;
}

.clear-btn:hover,
.close-btn:hover {
  background: #e5e7eb;
  color: #374151;
}

.search-body {
  flex: 1;
  overflow-y: auto;
  padding: 8px;
}

.hint-block {
  padding: 20px 16px;
  color: #6b7280;
}

.hint-title {
  font-size: 13px;
  font-weight: 600;
  color: #374151;
  margin-bottom: 8px;
}

.hint-list {
  display: flex;
  flex-direction: column;
  gap: 5px;
  font-size: 13px;
}

.domain-hint {
  margin: 2px 4px 18px;
  padding: 14px;
  border: 1px solid #dce8c3;
  border-radius: 12px;
  background: linear-gradient(135deg, #f7fbe9 0%, #f2f8e2 100%);
}

.domain-head {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 12px;
  margin-bottom: 11px;
}

.domain-head .hint-title {
  margin-bottom: 3px;
  color: #283318;
}

.domain-sub {
  font-size: 11.5px;
  color: #667052;
  line-height: 1.45;
}

.domain-scope {
  flex-shrink: 0;
  padding: 3px 8px;
  border-radius: 999px;
  background: #e4efc9;
  color: #465d17;
  font-size: 10.5px;
  font-weight: 600;
}

.domain-grid {
  display: grid;
  grid-template-columns: repeat(5, minmax(0, 1fr));
  gap: 7px;
}

.domain-card {
  min-width: 0;
  padding: 9px 10px;
  border: 1px solid rgba(77, 124, 15, 0.18);
  border-radius: 9px;
  background: rgba(255, 255, 255, 0.72);
  color: #34410f;
  text-align: left;
  cursor: pointer;
  transition: border-color 0.15s, background 0.15s, transform 0.12s;
}

.domain-card:hover {
  border-color: #84a93e;
  background: #fff;
  transform: translateY(-1px);
}

.domain-card span,
.domain-card small {
  display: block;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.domain-card span {
  font-size: 12.5px;
  font-weight: 650;
}

.domain-card small {
  margin-top: 2px;
  color: #788262;
  font-size: 10px;
}

.chip-row {
  display: flex;
  flex-wrap: wrap;
  gap: 8px;
}

.chip {
  border: 1px solid #e5e7eb;
  background: #f9fafb;
  border-radius: 999px;
  padding: 5px 12px;
  font-size: 13px;
  color: #374151;
  cursor: pointer;
}

.chip:hover {
  border-color: var(--brand);
  color: var(--brand-text);
  background: var(--brand-soft);
}

.result-item {
  min-height: 44px;
  padding: 10px 12px;
  border-radius: 8px;
  cursor: pointer;
  border-left: 3px solid transparent;
}

.result-item.active {
  background: var(--brand-soft);
  border-left-color: var(--brand);
}

.result-main {
  display: flex;
  align-items: baseline;
  gap: 8px;
  flex-wrap: wrap;
}

.result-term {
  font-size: 15px;
  font-weight: 600;
  color: #111827;
}

.result-phonetic {
  font-size: 13px;
  color: #6b7280;
}

.result-tag {
  font-size: 11px;
  padding: 1px 7px;
  border-radius: 4px;
  background: var(--brand-soft);
  color: var(--brand-text);
  margin-left: auto;
}

.result-tag.dict {
  background: #ecfdf5;
  color: #047857;
}

.result-def {
  margin-top: 3px;
  font-size: 13px;
  color: #4b5563;
  line-height: 1.5;
  display: -webkit-box;
  -webkit-line-clamp: 2;
  -webkit-box-orient: vertical;
  overflow: hidden;
}

.detail-bar {
  border-top: 1px solid #e5e7eb;
  background: #f9fafb;
  padding: 12px 16px;
  max-height: 22vh;
  overflow-y: auto;
  position: relative;
}

.detail-term {
  font-weight: 700;
  color: #111827;
  margin-bottom: 4px;
}

.detail-def {
  font-size: 13px;
  color: #374151;
  line-height: 1.6;
  white-space: pre-wrap;
  padding-right: 56px;
}

.detail-scope {
  margin-top: 7px;
  color: #788262;
  font-size: 11px;
}

.detail-close {
  position: absolute;
  top: 10px;
  right: 14px;
  border: none;
  background: #e5e7eb;
  color: #4b5563;
  border-radius: 6px;
  padding: 3px 9px;
  font-size: 12px;
  cursor: pointer;
}

.search-foot {
  display: flex;
  justify-content: space-between;
  padding: 8px 16px;
  border-top: 1px solid #e5e7eb;
  font-size: 12px;
  color: #9ca3af;
}

@media (max-width: 600px) {
  .search-overlay { padding-top: max(10px, env(safe-area-inset-top)); }
  .search-panel { width: 100%; max-height: 88dvh; }
  .search-head { padding: 10px 12px; }
  .domain-grid { grid-template-columns: repeat(2, minmax(0, 1fr)); }
  .domain-head { flex-direction: column; gap: 7px; }
  .search-foot { font-size: 11px; }
}
</style>
