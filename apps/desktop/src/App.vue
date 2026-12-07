<script setup lang="ts">
import { ref, computed, onMounted, onBeforeUnmount, nextTick } from 'vue';
import { invoke } from '@tauri-apps/api/core';
import { listen, type UnlistenFn } from '@tauri-apps/api/event';
import { getCurrentWindow, Window as TauriWindow } from '@tauri-apps/api/window';
import {
  initDb,
  listDueWords,
  addReviewEvent,
  getSyncMeta,
  listBookTags,
  getBookStats,
  getDailyGoal,
  setDailyGoal,
  getCurrentBook,
  setCurrentBook,
  getSetting,
  setSetting,
  type WordRow,
} from './db';
import {
  login,
  register,
  sendCode,
  getApiBase,
  setApiBase,
  pingServer,
  restoreTokens,
  clearTokens,
  submitFeedback,
} from './api';
import {
  runSync,
  setCurrentUser,
  nextEventId,
  startAutoSync,
} from './sync-engine';
import { VERIFY_CODE_ENABLED } from '@desk-english/shared/contracts';
import { AI_PROVIDERS, getPreset } from './ai-config';
import { useAiExplain } from './composables/useAiExplain';
import { useUpdater } from './composables/useUpdater';
import AuthPanel, { type LoginPayload } from './components/AuthPanel.vue';
import GradeBar from './components/GradeBar.vue';
import SearchPanel from './SearchPanel.vue';
import { currentVersion } from './updater';
import { getDictionaryCount, getSeedVersion, getTotalWordCount } from './db';

/** ============ 学习数据 ============ */
const words = ref<WordRow[]>([]);
const index = ref(0);
const current = ref<WordRow | null>(null);
const batchSize = ref(20);
const currentBook = ref('cet4_full');
const availableBooks = ref<string[]>([]);
const bookStats = ref<Record<string, { total: number }>>({});
const cardRef = ref<HTMLElement | null>(null);

/** 每日目标选项 */
const dailyGoals = [5, 10, 20, 30, 50];

/** 全局搜索面板显隐（浮窗与设置窗口共用） */
const showSearch = ref(false);

function openSearch(): void {
  showSearch.value = true;
  // 浮窗默认点击穿透，搜索时必须临时关闭穿透，否则输入框点不到
  if (!isSettingsWindow) void invoke('set_clickthrough', { on: false }).catch(() => {});
}

function closeSearch(): void {
  showSearch.value = false;
  if (!isSettingsWindow) void reportHitRegions();
}

/** 卡片内浮层：词库切换 / 意见反馈 / 首次引导 */
const showBooks = ref(false);
const showGuide = ref(false);
const showFeedback = ref(false);

type OverlayName = 'books' | 'feedback';

function openOverlay(name: OverlayName): void {
  showGuide.value = false;
  if (name === 'books') {
    showBooks.value = true;
    void loadAllBookStats();
  } else {
    showFeedback.value = true;
  }
  // 浮层上的按钮同样需要命中区：临时关闭穿透
  if (!isSettingsWindow) void invoke('set_clickthrough', { on: false }).catch(() => {});
}

function closeOverlay(name: OverlayName): void {
  if (name === 'books') showBooks.value = false;
  else showFeedback.value = false;
  if (!isSettingsWindow) void reportHitRegions();
}

/** 关闭首次引导并记住，之后不再自动弹出 */
async function dismissGuide(): Promise<void> {
  showGuide.value = false;
  await setSetting('onboarding_done', '1');
  await nextTick();
  await reportHitRegions();
}

/** ============ 版本与更新 ============ */
const appVersion = ref('');
const seedVersion = ref(0);
const totalWords = ref(0);
const dictCount = ref(0);

const {
  updateStatus,
  updateMessage,
  updateMessageType,
  checkUpdate: doCheckUpdate,
  installUpdate: doInstallUpdate,
} = useUpdater();

/**
 * 窗口角色：pet=置顶浮窗（可穿透/可拖拽），main=设置窗口（普通窗口，禁止穿透）。
 * 两个窗口加载同一个前端，必须按 label 分流，否则设置窗口也会被命中检测循环穿透而点不动。
 */
const appWindow = getCurrentWindow();

/**
 * 是否移动端（Android / iOS）。
 * 移动端没有桌面浮窗概念：
 *   - 只有一个窗口，不存在 pet/main 之分
 *   - 点击穿透、托盘、全局快捷键都不可用
 * 因此直接渲染设置页（学习计划 + 词库选择 + 搜词），而不是浮窗卡片。
 */
const isMobile = /android|iphone|ipad|ipod/i.test(navigator.userAgent);

/** 移动端一律当作「设置窗口」路径处理：不穿透、不拖拽、单窗口 */
const isSettingsWindow = isMobile || appWindow.label === 'main';

/** ============ UI 状态 ============ */
const showDefinition = ref(false);

/** 词卡形态：竖版 / 横版。横版只改 pet 窗口尺寸，设置窗口不受影响 */
const isWide = ref(false);
/** 词卡背景透明度 0.25~1，仅作用于浮窗卡片背景，文字始终保持清晰 */
const cardAlpha = ref(1);

/** 配置键：两个窗口共享 localStorage，改一处另一处通过 storage 事件即时同步 */
const SHAPE_KEY = 'deskenglish.card-shape';
const ALPHA_KEY = 'deskenglish.card-alpha';

/** 从本地存储恢复形态与透明度偏好 */
function readCardPrefs(): void {
  try {
    isWide.value = localStorage.getItem(SHAPE_KEY) === 'wide';
    const raw = localStorage.getItem(ALPHA_KEY);
    if (raw) {
      const v = Number(raw);
      if (v >= 0.25 && v <= 1) cardAlpha.value = v;
    }
  } catch {
    // localStorage 不可用时用默认值，不影响使用
  }
}

/** 切换形态：写共享存储 → 浮窗收到 storage 事件后同步窗口尺寸 */
function toggleShape(): void {
  isWide.value = !isWide.value;
  try {
    localStorage.setItem(SHAPE_KEY, isWide.value ? 'wide' : 'tall');
  } catch {
    /* 忽略存储失败，本窗口内仍生效 */
  }
  if (!isSettingsWindow) {
    void invoke('set_pet_shape', { wide: isWide.value }).catch(() => {});
  }
}

/** 调整透明度：写共享存储，浮窗通过 storage 事件即时生效 */
function updateCardAlpha(value: number): void {
  cardAlpha.value = value;
  try {
    localStorage.setItem(ALPHA_KEY, String(value));
  } catch {
    /* 忽略存储失败，本窗口内仍生效 */
  }
}

/** 跨窗口同步：设置页改配置时，浮窗即时跟随 */
function onCardPrefsStorage(e: StorageEvent): void {
  if (e.key === SHAPE_KEY) {
    isWide.value = e.newValue === 'wide';
    if (!isSettingsWindow) {
      void invoke('set_pet_shape', { wide: isWide.value }).catch(() => {});
    }
  } else if (e.key === ALPHA_KEY && e.newValue) {
    const v = Number(e.newValue);
    if (v >= 0.25 && v <= 1) cardAlpha.value = v;
  }
}

/** 设置窗口当前显示的分区：左侧菜单点哪一页就只显示哪一页 */
type SettingsTab = 'study' | 'ai' | 'account' | 'about';
const SETTINGS_TAB_KEY = 'deskenglish.settings-tab';
const activeSettingsTab = ref<SettingsTab>('study');

function selectSettingsTab(tab: SettingsTab): void {
  activeSettingsTab.value = tab;
}

/**
 * 从浮窗跳到设置页的指定分区。
 * 两个窗口各跑一份前端，状态不共享，所以用 localStorage 把目标分区传给设置窗口，
 * 再由设置窗口的 storage 监听切换视图。
 */
async function focusSettingsTab(tab: SettingsTab): Promise<void> {
  activeSettingsTab.value = tab;
  if (!isSettingsWindow) {
    try {
      localStorage.setItem(SETTINGS_TAB_KEY, tab);
    } catch {
      // 隐私模式下 localStorage 可能不可用，退化成只打开窗口
    }
    await openSettingsWindow();
  }
}

/** 设置窗口监听浮窗通过 localStorage 传来的分区切换请求 */
function onSettingsTabStorage(e: StorageEvent): void {
  if (e.key !== SETTINGS_TAB_KEY || !e.newValue) return;
  if (!['study', 'ai', 'account', 'about'].includes(e.newValue)) return;
  activeSettingsTab.value = e.newValue as SettingsTab;
  try {
    localStorage.removeItem(SETTINGS_TAB_KEY);
  } catch {
    // 清不掉也无害，下次进来仍是同一个分区
  }
}

/** 服务端地址（设置页可改，供自建服务端的用户使用） */
const apiBaseDraft = ref('');
const serverCheck = ref<'idle' | 'checking' | 'ok' | 'fail'>('idle');

/**
 * AI 释义的取词、分流与表单都收在组合式函数里。
 * 主界面只提供「当前是什么词」和「状态栏怎么提示」两个回调，
 * 不反过来被 AI 模块读写自己的状态。
 */
const {
  aiText,
  aiLoading,
  aiError,
  aiConfig,
  aiDraftProvider,
  aiDraftKey,
  aiDraftBase,
  aiDraftModel,
  aiShowKey,
  aiDraftPreset,
  loadSavedConfig,
  onAiProviderChange,
  saveAiForm,
  removeAiForm,
  openProviderKeyPage,
  askAi,
} = useAiExplain({
  currentWord: () => current.value?.word ?? null,
  isLoggedIn: () => Boolean(loginUserId.value),
  openPanel: async () => {
    if (showDefinition.value) return;
    showDefinition.value = true;
    await nextTick();
    await reportHitRegions();
  },
  notify: (patch) => {
    if (patch.message !== undefined) status.value = patch.message;
    if (patch.warn !== undefined) statusWarn.value = patch.warn;
    if (patch.detail !== undefined) setStatus(patch.detail);
  },
});

/** 自定义服务商才需要用户填接口地址，预设厂商用自带的地址 */
const aiIsCustomProvider = computed(() => aiDraftProvider.value.startsWith('custom-'));

/** AI 释义页当前模式：服务端额度 or 自带密钥表单 */
const aiMode = ref<'server' | 'self'>('server');

function switchAiMode(mode: 'server' | 'self'): void {
  if (mode === aiMode.value) return;
  if (mode === 'server' && aiConfig.value) {
    void removeAiForm();
  }
  aiMode.value = mode;
}

/** 保存自带密钥后留在「我自己的模型」页，让状态与表单一致 */
async function saveAiSettings(): Promise<void> {
  await saveAiForm();
  if (aiConfig.value) aiMode.value = 'self';
}

/** AI 可用状态：把内部检测结果翻译成用户能直接看懂的一句话 */
const aiStateText = computed(() => {
  if (aiConfig.value) return `本机密钥 · ${getPreset(aiConfig.value.provider).label}`;
  if (!loginUserId.value) return '未配置：登录可用，或填自己的密钥';
  if (serverCheck.value === 'checking') return '正在检测…';
  if (serverCheck.value === 'fail') return '暂时连不上，稍后再试';
  return '已就绪（服务端额度）';
});

/** 浮窗置顶：默认开；关掉后卡片不再压住其他程序窗口 */
const pinned = ref(true);

/** 状态栏：面向用户的短句，不暴露设备 ID 等内部信息 */
const status = ref('准备中…');
const statusWarn = ref(false);
const statusDetail = ref('');
const statusTone = ref<'info' | 'error' | 'success'>('info');

/** Error 对象直接插值会带 "Error:" 前缀，用户不需要看这个 */
function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/** 统一设置账号提示：文案与语气一起改，避免失败后残留绿色/红色 */
function setStatus(message: string, tone: 'info' | 'error' | 'success' = 'info'): void {
  statusDetail.value = message;
  statusTone.value = tone;
}

/** AuthPanel 前端校验未通过：直接显示原因，不发请求 */
function onValidationError(message: string): void {
  setStatus(message, 'error');
}

/** 验证码通道是否开放（服务商申请中时为 false，界面上不出现验证码入口） */
const codeLoginEnabled = VERIFY_CODE_ENABLED;

/** 账号状态：表单输入由 AuthPanel 自己持有，这里只保留与登录态相关的部分 */
const codeSending = ref(false);
const codeCooldown = ref(0);
const loginUserId = ref<string | null>(null);
const accountLabel = ref('');

/** 托盘事件解绑函数 */
let unlisteners: UnlistenFn[] = [];
let codeTimer: number | undefined;
/** 命中矩形低频重报定时器（仅浮窗） */
let hitTimer: number | undefined;
/** 后台自动同步的停止函数，卸载时必须调用，否则定时器会一直留在后台 */
let stopAutoSync: (() => void) | undefined;

/** 进度：已评分 / 本轮总数 */
const progress = computed(() =>
  words.value.length === 0 ? 0 : Math.round((index.value / words.value.length) * 100)
);

/** ============ 生命周期 ============ */
onMounted(async () => {
  try {
    await initDb();
    await getSyncMeta(); // 确保设备元数据已初始化

    // 恢复自定义服务端地址：必须早于任何网络请求（登录恢复、同步、AI）
    const savedApiBase = await getSetting('api_base');
    if (savedApiBase) setApiBase(savedApiBase);
    apiBaseDraft.value = getApiBase();

    // 恢复本机 AI 配置：自带密钥时连登录都不需要，所以放在登录恢复之前
    await loadSavedConfig();
    if (aiConfig.value) aiMode.value = 'self';

    // 加载可用词库：按学习难度排序，界面顺序不随 SQL 返回顺序变化
    availableBooks.value = sortBooks(await listBookTags());
    void loadAllBookStats();
    
    // 恢复上次选中的词库
    const savedBook = await getCurrentBook();
    if (savedBook && availableBooks.value.includes(savedBook)) {
      currentBook.value = savedBook;
    } else if (availableBooks.value.length > 0) {
      currentBook.value = availableBooks.value[0];
    }
    
    // 恢复每日目标
    const goal = await getDailyGoal();
    batchSize.value = goal;

    // 版本与内容规模（设置页展示）
    appVersion.value = await currentVersion();
    seedVersion.value = await getSeedVersion();
    totalWords.value = await getTotalWordCount();
    dictCount.value = await getDictionaryCount();

    // 恢复上次登录态：token 有效则保持登录，失效则回到离线模式
    const restoredUserId = await restoreTokens();
    if (restoredUserId) {
      loginUserId.value = restoredUserId;
      setCurrentUser(restoredUserId);
      accountLabel.value = '已登录账户';
      status.value = '正在恢复登录…';
      // 刷新 token 并拉一次同步；失败不阻断本地背词，只降级为离线
      const synced = await runSync().catch(() => null);
      status.value = synced ? '已登录 · 已同步' : '已登录 · 离线模式';
    }

    await loadWords();

    // 恢复词卡形态与透明度，并监听另一个窗口的改动（两个窗口都执行）
    readCardPrefs();
    if (!isSettingsWindow && isWide.value) {
      await invoke('set_pet_shape', { wide: true }).catch(() => {});
    }
    window.addEventListener('storage', onCardPrefsStorage);

    // 托盘菜单触发的事件（两个窗口都监听，避免只有浮窗在线时漏响应）
    unlisteners.push(
      await listen('tray-open-settings', () => {
        void openSettingsWindow();
      })
    );
    unlisteners.push(
      await listen('tray-sync', () => {
        void doSync();
      })
    );
    // 托盘「意见反馈」：设置窗口也能收到，但只在浮窗里弹反馈表单
    unlisteners.push(
      await listen('tray-feedback', () => {
        if (!isSettingsWindow) void openFeedbackFromTray();
      })
    );

    // 设置窗口是普通窗口：不启动穿透、不抢焦点、不做自动同步
    if (isSettingsWindow) {
      // 浮窗点「去配置」时写入目标分区，这里读取后切到对应菜单页
      const requestedTab = localStorage.getItem(SETTINGS_TAB_KEY) as SettingsTab | null;
      if (requestedTab && ['study', 'ai', 'account', 'about'].includes(requestedTab)) {
        activeSettingsTab.value = requestedTab;
        localStorage.removeItem(SETTINGS_TAB_KEY);
      }
      window.addEventListener('storage', onSettingsTabStorage);

      // 后台静默检查更新：只在设置窗口做，且不打扰用户学习。
      // 失败静默忽略（未配置 pubkey、离线等都属于正常情况）。
      void doCheckUpdate().catch(() => {});
      return;
    }

    // 关键：浮窗配置 visible:false，必须主动显示，否则用户看不到窗口
    await invoke('show_pet_window');

    // 首次使用：给出最小操作引导，用户关掉后不再出现
    showGuide.value = (await getSetting('onboarding_done')) !== '1';

    // 恢复上次的置顶偏好（默认置顶）
    pinned.value = (await getSetting('window_pinned')) !== '0';
    await invoke('set_pinned', { on: pinned.value }).catch(() => {});

    await nextTick();
    await reportHitRegions();

    // 设置窗口显示期间浮窗已临时取消置顶，关闭设置后恢复用户的置顶偏好
    unlisteners.push(
      await listen('settings-hidden', () => {
        if (!isSettingsWindow) {
          void invoke('set_pinned', { on: pinned.value }).catch(() => {});
        }
      })
    );

    window.addEventListener('resize', reportHitRegions);
    window.addEventListener('keydown', onKeydown);
    // 释义展开、AI 文本流式增长都会改变卡片范围，低频重报保证命中矩形不过期
    hitTimer = window.setInterval(() => void reportHitRegions(), 800);

    stopAutoSync = startAutoSync();
  } catch (err) {
    // 显示真实原因，避免用「请重启」掩盖可诊断的问题
    status.value = '初始化失败';
    statusWarn.value = true;
    setStatus(`本地数据加载失败：${errorMessage(err)}`, 'error');
    console.error('[DeskEnglish] 初始化失败:', err);
  }
});

onBeforeUnmount(() => {
  unlisteners.forEach((fn) => fn());
  window.removeEventListener('resize', reportHitRegions);
  window.removeEventListener('keydown', onKeydown);
  window.removeEventListener('storage', onSettingsTabStorage);
  window.removeEventListener('storage', onCardPrefsStorage);
  if (codeTimer) window.clearInterval(codeTimer);
  if (hitTimer) window.clearInterval(hitTimer);
  stopAutoSync?.();
  stopAutoSync = undefined;
});

/**
 * 上报可交互矩形给 Rust 命中检测线程。
 * 缺少这一步，HIT_REGIONS 为空 → 浮窗永远穿透 → 用户点不到任何按钮。
 * 坐标是本窗口内的 CSS 逻辑像素，Rust 侧再按窗口原点和缩放比换算成屏幕坐标。
 */
async function reportHitRegions(): Promise<void> {
  // 任一浮层铺满整窗：只报卡片矩形的话面板下半部分会被判定为空白而穿透，按钮点不动
  const overlayOpen =
    showSearch.value || showBooks.value || showGuide.value || showFeedback.value;
  const rect = overlayOpen
    ? { left: 0, top: 0, width: window.innerWidth, height: window.innerHeight }
    : cardRef.value?.getBoundingClientRect();
  if (!rect) return;
  try {
    await invoke('set_hit_regions', {
      regions: [
        {
          x: Math.round(rect.left),
          y: Math.round(rect.top),
          width: Math.round(rect.width),
          height: Math.round(rect.height),
        },
      ],
    });
  } catch (err) {
    console.warn('[DeskEnglish] 命中区域上报失败:', err);
  }
}

/** ============ 学习流程 ============ */
async function loadWords(): Promise<void> {
  words.value = await listDueWords(loginUserId.value, currentBook.value, batchSize.value);
  index.value = 0;
  resetCardState();
  
  // 加载词库统计
  const stats = await getBookStats(currentBook.value);
  bookStats.value[currentBook.value] = stats;
  
  if (words.value.length === 0) {
    status.value = '今日复习已完成';
  } else {
    status.value = loginUserId.value ? '已登录' : '离线学习';
  }
}

/** 切换词库 */
async function switchBook(tag: string) {
  currentBook.value = tag;
  await setCurrentBook(tag);
  index.value = 0;
  await loadWords();
  setStatus(`已切换到${getBookName(tag)}`, 'success');
  // 从卡片浮层切换时收起列表；设置窗口里 showBooks 本就为 false
  showBooks.value = false;
  await nextTick();
  await reportHitRegions();
}

/** 词库展示顺序：由易到难，避免小学词库排到 GRE 后面 */
const BOOK_ORDER = [
  'primary',
  'middle_core',
  'middle_full',
  'high',
  'cet4_high',
  'cet4_mid',
  'cet4_full',
  'cet6',
  'postgraduate',
  'toefl',
  'ielts',
  'gre_abridged',
  'gre_full',
];

function sortBooks(tags: string[]): string[] {
  return [...tags].sort((a, b) => {
    const ia = BOOK_ORDER.indexOf(a);
    const ib = BOOK_ORDER.indexOf(b);
    const ra = ia === -1 ? BOOK_ORDER.length : ia;
    const rb = ib === -1 ? BOOK_ORDER.length : ib;
    return ra - rb || a.localeCompare(b);
  });
}

/**
 * 补齐全部词库的统计。
 * 设置页的词库卡片和浮窗里的词库列表都要显示词数，
 * 只查当前词库会让其余卡片一直显示「—」。
 */
async function loadAllBookStats(): Promise<void> {
  for (const tag of availableBooks.value) {
    if (bookStats.value[tag]) continue;
    try {
      bookStats.value[tag] = await getBookStats(tag);
    } catch (err) {
      console.warn(`[DeskEnglish] 词库 ${tag} 统计失败:`, err);
      bookStats.value[tag] = { total: 0 };
    }
  }
}

/** 获取词库显示名称 */
function getBookName(tag: string): string {
  const names: Record<string, string> = {
    'primary': '小学英语',
    'middle_core': '初中核心800词',
    'middle_full': '中考英语词汇',
    'high': '高中英语词汇',
    'cet4_high': '四级高频700词',
    'cet4_mid': '四级高频1000词',
    'cet4_full': '四级完整词汇',
    'cet6': '六级词汇',
    'postgraduate': '考研词汇',
    'toefl': '托福词汇',
    'ielts': '雅思词汇',
    'gre_abridged': 'GRE精简词汇',
    'gre_full': 'GRE完整词汇',
    'business': '商务英语',
    'medical': '医学英语',
    'legal': '法律英语',
    'computer': '计算机英语',
    'finance': '金融英语',
  };
  // 自定义词表统一以 custom_ 前缀落库，回显时去掉技术前缀，展示用户填写的名称。
  if (tag.startsWith('custom_')) return tag.slice('custom_'.length) || tag;
  return names[tag] || tag;
}

/** ============ 自定义词表导入 ============ */
type ImportConflictStrategy = 'ignore' | 'update' | 'new_book';

interface ImportRow {
  line_no: number;
  word: string;
  definition: string;
  phonetic: string | null;
  example: string | null;
  existing_books: string[];
  error: string | null;
}
interface ImportError {
  line_no: number;
  reason: string;
}
interface ImportPreview {
  encoding: string;
  delimiter: string;
  total: number;
  valid: number;
  errors: ImportError[];
  rows: ImportRow[];
}
interface ImportResult {
  imported: number;
  updated: number;
  skipped: number;
  failed: ImportError[];
  book_tag: string;
}

const showWordbookImport = ref(false);
const importStep = ref<1 | 2 | 3 | 4>(1);
const importSource = ref<'file' | 'paste'>('file');
const importFileName = ref('');
const importFileBytes = ref<number[]>([]);
const importPasteText = ref('');
const importFileInput = ref<HTMLInputElement | null>(null);
const importPreview = ref<ImportPreview | null>(null);
const importBusy = ref(false);
const importError = ref('');
const importBookName = ref('我的词表');
const importStrategy = ref<ImportConflictStrategy>('ignore');
const importSkipErrors = ref(true);
const importResult = ref<ImportResult | null>(null);

const importStrategies: ReadonlyArray<{
  value: ImportConflictStrategy;
  label: string;
  desc: string;
}> = [
  { value: 'ignore', label: '忽略重复', desc: '单词已存在时直接跳过，不改原有内容，也不影响复习进度。' },
  { value: 'update', label: '更新现有（保留进度）', desc: '用表格里的释义覆盖旧内容，已学记录与熟练度保留。' },
  { value: 'new_book', label: '作为新词导入（换库）', desc: '写入下面填写的新词库，和现有词库分开记录。' },
];

const importHasSource = computed(() =>
  importSource.value === 'file'
    ? importFileBytes.value.length > 0 && importFileName.value.length > 0
    : importPasteText.value.trim().length > 0
);

function resetWordbookImport(): void {
  importStep.value = 1;
  importSource.value = 'file';
  importFileName.value = '';
  importFileBytes.value = [];
  importPasteText.value = '';
  importPreview.value = null;
  importResult.value = null;
  importError.value = '';
  importBusy.value = false;
  importBookName.value = '我的词表';
  importStrategy.value = 'ignore';
  importSkipErrors.value = true;
  if (importFileInput.value) importFileInput.value.value = '';
}

function openWordbookImport(): void {
  resetWordbookImport();
  showWordbookImport.value = true;
}

function closeWordbookImport(): void {
  if (importBusy.value) return;
  showWordbookImport.value = false;
}

function friendlyImportError(err: unknown): string {
  const raw = errorMessage(err);
  if (/command not found|no such command|not registered|未注册/i.test(raw)) {
    return '导入功能尚未就绪：后台命令未注册，请升级到最新版本后重试。';
  }
  if (/__TAURI|invoke/i.test(raw)) {
    return '当前环境不支持词表导入，请在桌面应用中操作。';
  }
  return `导入失败：${raw}`;
}

/** 用 FileReader 读取原始字节，交给 Rust 自动识别编码 */
function readImportFile(file: File): Promise<Uint8Array> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      if (reader.result instanceof ArrayBuffer) resolve(new Uint8Array(reader.result));
      else reject(new Error('文件内容为空或格式不支持'));
    };
    reader.onerror = () => reject(reader.error ?? new Error('文件读取失败'));
    reader.readAsArrayBuffer(file);
  });
}

async function onImportFileChange(e: Event): Promise<void> {
  const input = e.target as HTMLInputElement;
  const file = input.files?.[0];
  if (!file) return;
  importError.value = '';
  try {
    const bytes = await readImportFile(file);
    importFileBytes.value = Array.from(bytes);
    importFileName.value = file.name;
  } catch (err) {
    importFileBytes.value = [];
    importFileName.value = '';
    importError.value = `读取文件失败：${errorMessage(err)}`;
  }
}

function pickImportFile(): void {
  importFileInput.value?.click();
}

/** 粘贴文本走 UTF-8 编码，文件名固定给后端一个可识别的默认值 */
function currentImportContent(): { filename: string; content: number[] } {
  if (importSource.value === 'paste') {
    return {
      filename: 'pasted.txt',
      content: Array.from(new TextEncoder().encode(importPasteText.value)),
    };
  }
  return { filename: importFileName.value || 'wordbook.txt', content: importFileBytes.value };
}

async function doPreviewImport(): Promise<void> {
  if (importBusy.value || !importHasSource.value) return;
  importError.value = '';
  importBusy.value = true;
  try {
    const { filename, content } = currentImportContent();
    const preview = await invoke<ImportPreview>('preview_wordbook_import', { filename, content });
    importPreview.value = preview;
    if (!preview) throw new Error('预览结果为空');
    importStep.value = 2;
  } catch (err) {
    importPreview.value = null;
    importError.value = friendlyImportError(err);
  } finally {
    importBusy.value = false;
  }
}

function goImportPrev(): void {
  if (importBusy.value || importStep.value <= 1) return;
  importError.value = '';
  importStep.value = (importStep.value - 1) as 1 | 2;
}

function goImportSettings(): void {
  if (importBusy.value || !importPreview.value) return;
  importError.value = '';
  importStep.value = 3;
}

async function doCommitImport(): Promise<void> {
  if (importBusy.value || !importPreview.value) return;
  const bookName = importBookName.value.trim();
  if (!bookName) {
    importError.value = '请先填写词库名称。';
    return;
  }
  importError.value = '';
  importBusy.value = true;
  try {
    // Tauri 2 的 command 入参默认映射成 camelCase（与 save_tokens 的 accessToken 一致）；
    // 这里若写 snake_case 会运行时报 missing required key，导入必定失败。
    const result = await invoke<ImportResult>('commit_wordbook_import', {
      bookName,
      rows: importPreview.value.rows,
      conflictStrategy: importStrategy.value,
      skipErrors: importSkipErrors.value,
    });
    importResult.value = result;
    // 导入后刷新词库列表与词数，新词库立即可在设置页和浮窗里切换
    availableBooks.value = sortBooks(await listBookTags());
    bookStats.value = {};
    await loadAllBookStats();
    importStep.value = 4;
    setStatus(
      `已导入 ${result.imported} 条、更新 ${result.updated} 条、跳过 ${result.skipped} 条`,
      'success',
    );
  } catch (err) {
    importError.value = friendlyImportError(err);
  } finally {
    importBusy.value = false;
  }
}

function downloadImportTemplate(): void {
  const csv =
    '\uFEFFword,definition,phonetic,example\n' +
    'apple,苹果,/ˈæpl/,I eat an apple every day.\n' +
    'beautiful,美丽的,/ˈbjuːtɪfl/,She has a beautiful smile.\n';
  const url = URL.createObjectURL(new Blob([csv], { type: 'text/csv;charset=utf-8' }));
  const link = document.createElement('a');
  link.href = url;
  link.download = '词表导入模板.csv';
  document.body.appendChild(link);
  link.click();
  link.remove();
  window.setTimeout(() => URL.revokeObjectURL(url), 1000);
}

/** 更新每日学习目标 */
async function updateDailyGoal(goal: number) {
  await setDailyGoal(goal);
  batchSize.value = goal;
  await loadWords(); // 重新加载以应用新目标
  setStatus(`每日目标已更新为 ${goal} 词`, 'success');
}

function resetCardState(): void {
  showDefinition.value = false;
  aiText.value = '';
  aiLoading.value = false;
  aiError.value = null;
  current.value = words.value[index.value] ?? null;
}

/** 评分（1-4）后写入事件并切换下一个词 */
async function grade(g: 1 | 2 | 3 | 4): Promise<void> {
  if (!current.value) return;
  try {
    const eventId = await nextEventId();
    const meta = await getSyncMeta();
    await addReviewEvent(
      {
        eventId,
        wordId: current.value.id,
        grade: g,
        reviewedAt: Date.now(),
        deviceId: meta.device_id,
      },
      loginUserId.value
    );
  } catch (err) {
    status.value = '本地保存失败，请重试';
    statusWarn.value = true;
    setStatus(errorMessage(err), 'error');
    console.error('[DeskEnglish] 保存复习事件失败:', err);
    return;
  }

  index.value += 1;
  resetCardState();
}

/** 全部完成后再学一批 */
async function loadMore(): Promise<void> {
  batchSize.value += 10;
  await loadWords();
}

/** 重新从第一词开始 */
async function restartRound(): Promise<void> {
  index.value = 0;
  resetCardState();
  status.value = loginUserId.value ? '已登录' : '离线学习';
}

/** 纯浏览翻词：只移动位置，不写评分事件。回看/跳过用，不影响复习统计 */
async function stepWord(delta: number): Promise<void> {
  const next = index.value + delta;
  if (next < 0 || next >= words.value.length) return;
  index.value = next;
  resetCardState();
  await reportHitRegions();
}

/** 翻转释义：展开后卡片可点区域变化，立刻重报命中矩形 */
async function flip(): Promise<void> {
  showDefinition.value = !showDefinition.value;
  await nextTick();
  await reportHitRegions();
}

/** 播放发音 */
async function speak(): Promise<void> {
  if (!current.value) return;
  try {
    await invoke('speak_text', { text: current.value.word });
    // 上一次失败留下的告警要清掉，否则用户会以为一直有问题
    if (statusWarn.value && status.value.startsWith('发音')) {
      status.value = loginUserId.value ? '已登录' : '离线学习';
      statusWarn.value = false;
      setStatus('');
    }
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    status.value = '发音失败';
    statusWarn.value = true;
    setStatus(`系统语音出错：${detail}`, 'error');
    console.error('[DeskEnglish] TTS 失败:', err);
  }
}

/** 浮窗里点「去配置」：打开设置窗口并切到 AI 分区 */
async function goConfigureAi(): Promise<void> {
  await focusSettingsTab('ai');
}

/** AI 区点「去登录」：切到账号分区 */
async function openAccountTab(): Promise<void> {
  await focusSettingsTab('account');
}

/** 保存服务端地址并立即生效 */
async function saveApiBase(): Promise<void> {
  const before = getApiBase();
  const next = setApiBase(apiBaseDraft.value);
  apiBaseDraft.value = next;
  if (next !== before) await setSetting('api_base', next);
  serverCheck.value = 'idle';
  setStatus('服务端地址已保存', 'success');
}

/** 检测服务端是否在线（只打 /health，不消耗 AI 配额） */
async function checkServer(): Promise<void> {
  serverCheck.value = 'checking';
  const ok = await pingServer();
  serverCheck.value = ok ? 'ok' : 'fail';
  setStatus(ok ? '服务端连接正常' : '暂时连不上服务端，请稍后再试', ok ? 'success' : 'error');
}


/** 手动同步 */
async function doSync(): Promise<void> {
  if (!loginUserId.value) {
    status.value = '登录后可使用云同步';
    statusWarn.value = true;
    return;
  }
  status.value = '正在同步…';
  statusWarn.value = false;
  try {
    const result = await runSync();
    status.value = '已同步 · 刚刚';
    setStatus(`上行 ${result.accepted} 条，更新 ${result.changed} 个词`, 'success');
    await loadWords();
  } catch (err) {
    status.value = '同步失败，点设置重试';
    statusWarn.value = true;
    setStatus(errorMessage(err), 'error');
  }
}

/** ============ 键盘快捷键 ============ */
function onKeydown(e: KeyboardEvent): void {
  // Ctrl+F / Ctrl+K：全局搜词（所有词库 + 专业词典）
  if ((e.ctrlKey || e.metaKey) && (e.key === 'f' || e.key === 'k')) {
    e.preventDefault();
    openSearch();
    return;
  }

  const tag = (e.target as HTMLElement)?.tagName;
  if (tag === 'INPUT' || tag === 'TEXTAREA') return;
  if (!current.value) return;

  if (['1', '2', '3', '4'].includes(e.key)) {
    e.preventDefault();
    void grade(Number(e.key) as 1 | 2 | 3 | 4);
  } else if (e.code === 'Space') {
    e.preventDefault();
    flip();
  } else if (e.key === 'ArrowLeft' || e.key === 'ArrowRight') {
    e.preventDefault();
    void stepWord(e.key === 'ArrowLeft' ? -1 : 1);
  } else if (e.key.toLowerCase() === 's') {
    void speak();
  }
}

/** ============ 登录/注册 ============ */
/** 发送验证码：目标与场景由表单传入，这里只管请求与倒计时 */
async function doSendCode(target: string, scene: 'login' | 'register'): Promise<void> {
  if (codeSending.value || codeCooldown.value > 0 || !target) return;
  codeSending.value = true;
  try {
    const isEmail = target.includes('@');
    await sendCode({
      target,
      channel: isEmail ? 'email' : 'sms',
      scene,
    });
    setStatus('验证码已发送，5 分钟内有效', 'success');
    codeCooldown.value = 60;
    codeTimer = window.setInterval(() => {
      codeCooldown.value -= 1;
      if (codeCooldown.value <= 0 && codeTimer) window.clearInterval(codeTimer);
    }, 1000);
  } catch (err) {
    setStatus(`发送失败：${errorMessage(err)}`, 'error');
  } finally {
    codeSending.value = false;
  }
}

async function doLogin(payload: LoginPayload): Promise<void> {
  try {
    const { target, credential, registering } = payload;
    const isEmail = target.includes('@');
    const base = {
      deviceId: (await getSyncMeta()).device_id,
      platform: 'windows' as const,
    };
    const identity = isEmail ? { email: target } : { phone: target };

    const res = registering
      ? await register({
          ...base,
          ...identity,
          ...credential,
          codeScene: 'register',
        })
      : await login({ ...base, ...identity, ...credential });

    loginUserId.value = res.user.id;
    accountLabel.value = maskAccount(target, isEmail ? 'email' : 'phone');
    setCurrentUser(res.user.id);
    status.value = '已登录 · 正在同步…';
    statusWarn.value = false;
    setStatus(payload.registering ? '注册成功，已自动登录' : '登录成功', 'success');
    await runSync().catch(() => {});
    await loadWords();
  } catch (err) {
    setStatus(`${payload.registering ? '注册' : '登录'}失败：${errorMessage(err)}`, 'error');
  }
}

/** 账号脱敏展示：邮箱保留首尾，手机号只留后四位 */
function maskAccount(target: string, kind: 'email' | 'phone'): string {
  if (kind === 'email') {
    const [name, domain] = target.split('@');
    if (!domain) return target;
    const head = name.slice(0, 2);
    const tail = name.length > 4 ? name.slice(-2) : '';
    return `${head}***${tail}@${domain}`;
  }
  return target.length > 4 ? `${'*'.repeat(target.length - 4)}${target.slice(-4)}` : target;
}

function doLogout(): void {
  clearTokens();
  loginUserId.value = null;
  accountLabel.value = '';
  setCurrentUser(null);
  status.value = '已退出 · 离线学习';
  setStatus('');
  void loadWords();
}

/** ============ 意见反馈 ============ */
type FeedbackCategory = 'bug' | 'suggestion' | 'other';
const feedbackCategory = ref<FeedbackCategory>('bug');
const feedbackContent = ref('');
const feedbackContact = ref('');
const feedbackSending = ref(false);
const feedbackMessage = ref('');

/** 托盘点「意见反馈」：浮窗隐藏时先唤回，再弹出反馈浮层 */
async function openFeedbackFromTray(): Promise<void> {
  if (!isSettingsWindow) {
    await invoke('show_pet_window').catch(() => {});
  }
  openOverlay('feedback');
}

async function doSubmitFeedback(): Promise<void> {
  const content = feedbackContent.value.trim();
  if (content.length < 10) {
    feedbackMessage.value = '请至少写 10 个字，方便我们定位问题';
    return;
  }
  feedbackSending.value = true;
  feedbackMessage.value = '';
  try {
    await submitFeedback({
      category: feedbackCategory.value,
      content,
      contact: feedbackContact.value.trim() || undefined,
      appVersion: appVersion.value || undefined,
      currentBook: currentBook.value || undefined,
    });
    feedbackMessage.value = '已收到，谢谢你的反馈';
    feedbackContent.value = '';
    feedbackContact.value = '';
  } catch (err) {
    feedbackMessage.value = `提交失败：${err instanceof Error ? err.message : String(err)}`;
  } finally {
    feedbackSending.value = false;
  }
}

/** 隐藏当前所在窗口：浮窗隐藏到托盘，设置窗口则关闭 */
async function hideWindow(): Promise<void> {
  if (isSettingsWindow) {
    // 走 Rust 命令：隐藏设置页的同时通知浮窗恢复置顶
    await invoke('hide_settings_window');
  } else {
    await invoke('hide_pet_window');
  }
}

/** 置顶开关：关掉后浮窗不再一直压在其他窗口上方，偏好会记住 */
async function togglePin(): Promise<void> {
  pinned.value = !pinned.value;
  await setSetting('window_pinned', pinned.value ? '1' : '0');
  await invoke('set_pinned', { on: pinned.value }).catch(() => {});
  status.value = pinned.value ? '浮窗已置顶' : '浮窗已取消置顶';
  statusWarn.value = false;
}

/** 从浮窗的「···」打开独立设置窗口（普通窗口，可正常点击/移动/关闭） */
async function openSettingsWindow(): Promise<void> {
  // 置顶卡片会盖住设置页：显示设置前临时取消置顶，设置隐藏后再恢复
  if (!isSettingsWindow) await invoke('set_pinned', { on: false }).catch(() => {});
  const settings = await TauriWindow.getByLabel('main');
  if (!settings) return;
  await settings.show();
  await settings.setFocus();
}

/** 卸载确认与失败提示统一使用应用内弹窗，避免系统原生对话框破坏整体风格 */
const showUninstallDialog = ref(false);
const uninstallPending = ref(false);
const uninstallError = ref('');
const cancelUninstallButton = ref<HTMLButtonElement | null>(null);

function requestUninstall(): void {
  uninstallError.value = '';
  showUninstallDialog.value = true;
  void nextTick(() => cancelUninstallButton.value?.focus());
}

function closeUninstallDialog(): void {
  if (uninstallPending.value) return;
  showUninstallDialog.value = false;
  uninstallError.value = '';
}

async function uninstallApp(): Promise<void> {
  if (uninstallPending.value) return;
  uninstallPending.value = true;
  uninstallError.value = '';
  try {
    await invoke('uninstall_app');
  } catch (err) {
    uninstallError.value = errorMessage(err);
    uninstallPending.value = false;
  }
}

/**
 * 原生拖拽：CSS 的 -webkit-app-region 在带滚动的覆盖层里不可靠，
 * 由 Tauri 接管 pointerdown 直接触发窗口拖动。
 */
async function startWindowDrag(e: PointerEvent): Promise<void> {
  // 只响应左键，避免和按钮点击冲突
  if (e.button !== 0) return;
  const target = e.target as HTMLElement;
  if (target.closest('button, input')) return;
  try {
    await getCurrentWindow().startDragging();
  } catch (err) {
    console.warn('[DeskEnglish] 窗口拖拽失败:', err);
  }
}
</script>

<template>
  <!-- ===== 设置窗口：左侧菜单 + 单页内容，普通系统窗口可正常点击/移动/关闭 ===== -->
  <div v-if="isSettingsWindow" class="settings-shell">
    <aside class="settings-rail">
      <div class="rail-brand">
        <span class="rail-mark">D</span>
        <span class="rail-brand-text">
          <b>桌面词点</b>
          <small>DESK ENGLISH</small>
        </span>
      </div>

      <nav class="rail-nav" aria-label="设置分类">
        <button
          :class="['rail-item', { active: activeSettingsTab === 'study' }]"
          :aria-current="activeSettingsTab === 'study' ? 'page' : undefined"
          @click="selectSettingsTab('study')"
        >
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M4 19.5A2.5 2.5 0 0 1 6.5 17H20"/><path d="M6.5 2H20v20H6.5A2.5 2.5 0 0 1 4 19.5v-15A2.5 2.5 0 0 1 6.5 2z"/></svg>
          <span>学习计划</span>
        </button>
        <button
          :class="['rail-item', { active: activeSettingsTab === 'ai' }]"
          :aria-current="activeSettingsTab === 'ai' ? 'page' : undefined"
          @click="selectSettingsTab('ai')"
        >
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 3l1.9 5.6L19.5 10.5l-5.6 1.9L12 18l-1.9-5.6L4.5 10.5l5.6-1.9L12 3z"/><path d="M19 17l.7 2.3L22 20l-2.3.7L19 23l-.7-2.3L16 20l2.3-.7L19 17z"/></svg>
          <span>AI 释义</span>
        </button>
        <button
          :class="['rail-item', { active: activeSettingsTab === 'account' }]"
          :aria-current="activeSettingsTab === 'account' ? 'page' : undefined"
          @click="selectSettingsTab('account')"
        >
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="12" cy="8" r="4"/><path d="M4 21a8 8 0 0 1 16 0"/></svg>
          <span>账号同步</span>
        </button>
        <button
          :class="['rail-item', { active: activeSettingsTab === 'about' }]"
          :aria-current="activeSettingsTab === 'about' ? 'page' : undefined"
          @click="selectSettingsTab('about')"
        >
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="12" cy="12" r="9"/><path d="M12 11v5"/><path d="M12 8h.01"/></svg>
          <span>关于</span>
        </button>
      </nav>

      <div class="rail-foot"><span class="rail-dot"></span><span>离线可用 · 记录存本机</span></div>
    </aside>

    <main class="settings-main">
      <!-- 学习计划 -->
      <section v-show="activeSettingsTab === 'study'" class="settings-view" aria-label="学习计划">
        <header class="view-head">
          <h1>学习计划</h1>
          <p>决定每天背多少、背哪一本。</p>
        </header>

        <div class="field-group">
          <h2 class="group-title">每日新词</h2>
          <div class="panel">
            <div class="inline-row">
              <div>
                <div class="row-label">每天学习的新词数量</div>
                <div class="row-desc">完成当天目标后继续复习，不计入新词</div>
              </div>
              <div class="step-group" role="group" aria-label="每日新词数量">
                <button
                  v-for="g in dailyGoals"
                  :key="g"
                  :class="['step-btn', { on: batchSize === g }]"
                  :aria-pressed="batchSize === g"
                  @click="updateDailyGoal(g)"
                >{{ g }}</button>
              </div>
            </div>
          </div>
        </div>

        <div class="field-group">
          <h2 class="group-title">词库</h2>
          <div class="book-grid">
            <button
              v-for="book in availableBooks"
              :key="book"
              :class="['book-card', { on: currentBook === book }]"
              :aria-pressed="currentBook === book"
              @click="switchBook(book)"
            >
              <div class="book-name">
                <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M5 12l5 5L20 7"/></svg>
                {{ getBookName(book) }}
              </div>
              <div class="book-count">{{ bookStats[book]?.total || '—' }} 词</div>
            </button>
          </div>
          <p class="hint">切换词库不影响已学进度，每本独立计算。</p>
          <div class="import-entry">
            <button class="btn import-entry-btn" @click="openWordbookImport">
              <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 16V4"/><path d="m7 9 5-5 5 5"/><path d="M4 16v3a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2v-3"/></svg>
              导入自定义词表
            </button>
            <span class="import-entry-hint">支持 txt / csv / Excel，先预览再导入</span>
          </div>
        </div>

        <div class="field-group">
          <h2 class="group-title">卡片外观</h2>
          <div class="panel appearance-panel">
            <div class="inline-row">
              <div>
                <div class="row-label">卡片形态</div>
                <div class="row-desc">竖版紧凑，横版更适合空白多的桌面</div>
              </div>
              <div class="segmented" role="group" aria-label="卡片形态">
                <button :aria-pressed="!isWide" @click="isWide && toggleShape()">
                  <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" aria-hidden="true"><rect x="6" y="3" width="12" height="18" rx="2"/></svg>
                  竖版
                </button>
                <button :aria-pressed="isWide" @click="!isWide && toggleShape()">
                  <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" aria-hidden="true"><rect x="3" y="6" width="18" height="12" rx="2"/></svg>
                  横版
                </button>
              </div>
            </div>
            <div class="inline-row alpha-row">
              <div>
                <div class="row-label">卡片透明度</div>
                <div class="row-desc">只影响卡片背景，文字始终清晰</div>
              </div>
              <div class="alpha-control">
                <input
                  type="range"
                  min="0.25"
                  max="1"
                  step="0.05"
                  :value="cardAlpha"
                  aria-label="卡片透明度"
                  @input="updateCardAlpha(Number(($event.target as HTMLInputElement).value))"
                />
                <span class="alpha-value">{{ Math.round(cardAlpha * 100) }}%</span>
              </div>
            </div>
          </div>
        </div>

        <div class="field-group">
          <h2 class="group-title">本轮进度</h2>
          <div class="panel">
            <div class="inline-row">
              <div>
                <div class="row-label">{{ words.length }} 词 · 已复习 {{ index }} 词</div>
                <div class="row-desc">重新开始会重置本轮顺序，不删除记忆记录</div>
              </div>
              <button class="btn" @click="restartRound">
                <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M3 12a9 9 0 1 0 3-6.7L3 8"/><path d="M3 3v5h5"/></svg>
                重新开始
              </button>
            </div>
          </div>
        </div>
      </section>

      <!-- AI 释义 -->
      <section v-show="activeSettingsTab === 'ai'" class="settings-view" aria-label="AI 释义">
        <header class="view-head">
          <h1>AI 释义</h1>
          <p>在单词卡上点 AI 图标，就能看到这个词的中文解释和例句。</p>
        </header>

        <div class="field-group">
          <div class="panel">
            <div class="segmented" role="group" aria-label="释义方式">
              <button :aria-pressed="aiMode === 'server'" @click="switchAiMode('server')">
                <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M4 7h16M4 12h16M4 17h10"/></svg>
                服务端 · 推荐
              </button>
              <button :aria-pressed="aiMode === 'self'" @click="switchAiMode('self')">
                <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M21 2l-2 2m-7.6 7.6a5 5 0 0 0-7.1 7.1l-2.2 2.2m2.2-2.2a5 5 0 0 1 7.1-7.1"/></svg>
                我自己的模型
              </button>
            </div>
          </div>
        </div>

        <!-- 服务端模式 -->
        <div v-if="aiMode === 'server'" class="field-group">
          <div class="panel server-hero">
            <span class="status-pill"><span class="status-dot"></span>{{ aiStateText }}</span>
            <h3>直接用，不用填任何东西</h3>
            <p>释义由服务端生成，额度由我们承担。首次使用需要登录一次。</p>
            <div class="hero-actions">
              <button v-if="!loginUserId" class="btn btn-primary" @click="openAccountTab">
                <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M15 3h4a2 2 0 0 1 2 2v14a2 2 0 0 1-2 2h-4"/><path d="M10 17l5-5-5-5"/><path d="M15 12H3"/></svg>
                去登录
              </button>
              <button class="btn" :disabled="serverCheck === 'checking'" @click="checkServer">
                {{ serverCheck === 'checking' ? '检测中…' : '检测连接' }}
              </button>
            </div>
          </div>
        </div>

        <!-- 自带密钥模式 -->
        <template v-else>
          <div class="field-group">
            <h2 class="group-title">选择模型</h2>
            <div class="model-grid">
              <button
                v-for="p in AI_PROVIDERS"
                :key="p.id"
                :class="['model-card', { on: aiDraftProvider === p.id }]"
                :aria-pressed="aiDraftProvider === p.id"
                @click="aiDraftProvider = p.id; onAiProviderChange()"
              >
                <span class="model-glyph">{{ p.label.slice(0, 1).toUpperCase() }}</span>
                <span class="model-text">
                  <b>{{ p.label }}</b>
                  <small>{{ p.protocol === 'anthropic' ? 'Anthropic 格式' : 'OpenAI 格式' }}</small>
                </span>
              </button>
            </div>
            <p class="hint">密钥只保存在这台电脑，不上传，也不参与同步。</p>
          </div>

          <div class="field-group">
            <div class="panel">
              <label class="field-label" for="ai-key">API Key</label>
              <div class="input-with-btn">
                <input
                  id="ai-key"
                  v-model="aiDraftKey"
                  class="field mono"
                  :type="aiShowKey ? 'text' : 'password'"
                  placeholder="粘贴厂商控制台生成的密钥"
                  autocomplete="off"
                  spellcheck="false"
                />
                <button class="btn" @click="aiShowKey = !aiShowKey">{{ aiShowKey ? '隐藏' : '显示' }}</button>
              </div>

              <template v-if="aiIsCustomProvider">
                <label class="field-label" for="ai-base">接口地址</label>
                <input
                  id="ai-base"
                  v-model="aiDraftBase"
                  class="field mono"
                  placeholder="https://api.example.com/v1"
                  spellcheck="false"
                />
              </template>

              <label class="field-label" for="ai-model">模型名</label>
              <input
                id="ai-model"
                v-model="aiDraftModel"
                class="field mono"
                placeholder="如 deepseek-chat / qwen-plus"
                spellcheck="false"
              />

              <p class="hint">{{ aiDraftPreset.hint }}</p>

              <div class="panel-actions">
                <button class="btn btn-primary" @click="saveAiSettings">
                  <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M19 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h11l5 5v11a2 2 0 0 1-2 2z"/><path d="M17 21v-8H7v8M7 3v5h8"/></svg>
                  保存配置
                </button>
                <button v-if="aiDraftPreset.keyUrl" class="link" @click="openProviderKeyPage">
                  去 {{ aiDraftPreset.label }} 申请密钥 ↗
                </button>
              </div>
            </div>
          </div>
        </template>

        <details class="advanced">
          <summary>
            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M9 18l6-6-6-6"/></svg>
            高级 · 自建服务端地址
          </summary>
          <div class="panel">
            <input
              v-model="apiBaseDraft"
              class="field mono"
              placeholder="http://localhost:8787"
              spellcheck="false"
              aria-label="服务端地址"
              @keyup.enter="saveApiBase"
            />
            <div class="panel-actions"><button class="btn" @click="saveApiBase">保存地址</button></div>
            <p class="hint">只有自己部署了服务端才需要改这里，普通用户保持默认。</p>
          </div>
        </details>
      </section>

      <!-- 账号同步 -->
      <section v-show="activeSettingsTab === 'account'" class="settings-view" aria-label="账号同步">
        <header class="view-head">
          <h1>账号同步</h1>
          <p>不登录也能背单词。登录只用于多设备同步和服务端 AI 额度。</p>
        </header>

        <div class="field-group">
          <div class="panel narrow">
            <AuthPanel
              :user-id="loginUserId"
              :account-label="accountLabel"
              :status-detail="statusDetail"
              :code-login-enabled="codeLoginEnabled"
              :code-sending="codeSending"
              :code-cooldown="codeCooldown"
              :status-tone="statusTone"
              @send-code="doSendCode"
              @login="doLogin"
              @logout="doLogout"
              @sync="doSync"
              @validation-error="onValidationError"
            />
            <p class="note">登录是可选的。不登录不影响背词、查词和自带密钥的 AI 释义。</p>
          </div>
        </div>
      </section>

      <!-- 关于 -->
      <section v-show="activeSettingsTab === 'about'" class="settings-view" aria-label="关于">
        <header class="view-head">
          <h1>关于</h1>
          <p>版本、更新与卸载。</p>
        </header>

        <div class="field-group">
          <div class="panel">
            <div class="inline-row">
              <div>
                <div class="version-big">{{ appVersion || '—' }}</div>
                <div class="about-stats">词库 v{{ seedVersion }} · {{ totalWords.toLocaleString() }} 词 · 词典 {{ dictCount.toLocaleString() }} 条</div>
              </div>
              <span class="status-pill"><span class="status-dot"></span>{{ updateStatus.kind === 'available' || updateStatus.kind === 'ready' ? '有新版本' : '已是最新版本' }}</span>
            </div>
            <div class="panel-actions">
              <button
                class="btn"
                :disabled="updateStatus.kind === 'checking' || updateStatus.kind === 'downloading'"
                @click="doCheckUpdate"
              >
                <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M20 11a8 8 0 1 0-2.3 5.7L20 14"/><path d="M20 5v6h-6"/></svg>
                {{
                  updateStatus.kind === 'checking'
                    ? '检查中…'
                    : updateStatus.kind === 'downloading'
                      ? `下载中 ${updateStatus.progress}%`
                      : '检查更新'
                }}
              </button>
              <button
                v-if="updateStatus.kind === 'available' || updateStatus.kind === 'ready'"
                class="btn btn-primary"
                @click="doInstallUpdate"
              >
                {{ updateStatus.kind === 'ready' ? '正在重启…' : `更新到 ${updateStatus.version}` }}
              </button>
            </div>
            <div v-if="updateMessage" class="update-msg" :class="updateMessageType">{{ updateMessage }}</div>
          </div>
        </div>

        <div class="danger-zone">
          <button class="btn btn-danger" @click="requestUninstall">
            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M3 6h18M8 6V4h8v2M19 6l-1 14H6L5 6"/></svg>
            卸载桌面词点
          </button>
        </div>
      </section>
    </main>

    <!-- 卸载确认：沿用应用内浮层的深色风格，危险操作与普通操作明确区分 -->
    <div
      v-if="showUninstallDialog"
      class="panel-overlay uninstall-overlay"
      @click.self="closeUninstallDialog"
      @keydown.esc="closeUninstallDialog"
    >
      <section class="uninstall-dialog" role="alertdialog" aria-modal="true" aria-labelledby="uninstall-title" aria-describedby="uninstall-description">
        <div class="uninstall-icon" aria-hidden="true">
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"><path d="M3 6h18M8 6V4h8v2M19 6l-1 14H6L5 6"/></svg>
        </div>
        <h2 id="uninstall-title" class="uninstall-title">确定卸载桌面词点？</h2>
        <p id="uninstall-description" class="uninstall-description">卸载后，应用和本地学习记录都将被移除，且无法恢复。</p>
        <div v-if="uninstallError" class="uninstall-error" role="alert">
          暂时无法启动卸载程序，请稍后重试，或前往系统「设置 → 应用 → 已安装的应用」中卸载。
        </div>
        <div class="uninstall-actions">
          <button ref="cancelUninstallButton" class="uninstall-button uninstall-button-cancel" :disabled="uninstallPending" @click="closeUninstallDialog">取消</button>
          <button class="uninstall-button uninstall-button-danger" :disabled="uninstallPending" @click="uninstallApp">
            {{ uninstallPending ? '正在启动…' : '确认卸载' }}
          </button>
        </div>
      </section>
    </div>

    <!-- 自定义词表导入：选择来源 → 预览 → 冲突策略 → 结果 -->
    <div v-if="showWordbookImport" class="panel-overlay import-overlay" @click.self="closeWordbookImport">
      <div class="import-card">
        <div class="import-head">
          <div>
            <div class="import-title">导入自定义词表</div>
            <div class="import-sub">先解析预览，再决定怎么写入，避免误覆盖已有进度。</div>
          </div>
          <button class="panel-close" title="关闭" :disabled="importBusy" @click="closeWordbookImport">×</button>
        </div>

        <ol class="import-steps" aria-label="导入步骤">
          <li :class="{ on: importStep >= 1, current: importStep === 1 }">1 · 选择来源</li>
          <li :class="{ on: importStep >= 2, current: importStep === 2 }">2 · 校对预览</li>
          <li :class="{ on: importStep >= 3, current: importStep === 3 }">3 · 导入设置</li>
        </ol>

        <div v-if="importStep === 1" class="import-body">
          <div class="import-source-grid" role="group" aria-label="词表来源">
            <button
              :class="['import-source-card', { on: importSource === 'file' }]"
              :aria-pressed="importSource === 'file'"
              @click="importSource = 'file'"
            >
              <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"/><path d="M14 2v6h6"/><path d="M8 15h8M8 18h5"/></svg>
              <b>选择本地文件</b>
              <small>txt / csv / xlsx / xls</small>
            </button>
            <button
              :class="['import-source-card', { on: importSource === 'paste' }]"
              :aria-pressed="importSource === 'paste'"
              @click="importSource = 'paste'"
            >
              <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M9 3h6l1 3H8z"/><rect x="5" y="6" width="14" height="15" rx="2"/><path d="M8 12h8M8 16h6"/></svg>
              <b>直接粘贴文本</b>
              <small>每行一词，或逗号分隔</small>
            </button>
          </div>

          <div v-if="importSource === 'file'" class="import-block">
            <input
              ref="importFileInput"
              class="import-file-input"
              type="file"
              accept=".txt,.csv,.xlsx,.xls"
              @change="onImportFileChange"
            />
            <div class="import-file-row">
              <button class="btn" :disabled="importBusy" @click="pickImportFile">选择文件</button>
              <span class="import-file-name">{{ importFileBytes.length ? importFileName : '尚未选择文件' }}</span>
            </div>
            <p class="import-inline-hint">文件只在本地解析，不会上传到服务器。</p>
          </div>
          <div v-else class="import-block">
            <label class="field-label" for="import-paste">粘贴词表内容</label>
            <textarea
              id="import-paste"
              v-model="importPasteText"
              class="import-textarea"
              rows="8"
              placeholder="apple,苹果,/ˈæpl/,I eat an apple every day.&#10;beautiful,美丽的,/ˈbjuːtɪfl/,She has a beautiful smile."
            />
          </div>

          <div class="import-template-row">
            <button class="link" @click="downloadImportTemplate">下载格式模板</button>
            <span>不确定格式？下载 CSV 示例，照着填再导入。</span>
          </div>
        </div>

        <div v-else-if="importStep === 2 && importPreview" class="import-body">
          <div class="import-summary">
            <div><span>编码</span><b>{{ importPreview.encoding }}</b></div>
            <div><span>分隔符</span><b>{{ importPreview.delimiter }}</b></div>
            <div><span>总行数</span><b>{{ importPreview.total }}</b></div>
            <div><span>有效行</span><b class="ok">{{ importPreview.valid }}</b></div>
            <div><span>错误行</span><b :class="{ bad: importPreview.errors.length > 0 }">{{ importPreview.errors.length }}</b></div>
          </div>
          <div class="import-table-wrap">
            <table class="import-table">
              <thead>
                <tr><th>行号</th><th>单词</th><th>释义</th><th>音标</th><th>例句</th><th>状态</th></tr>
              </thead>
              <tbody>
                <tr v-for="row in importPreview.rows" :key="row.line_no" :class="{ 'row-error': row.error }">
                  <td class="mono">{{ row.line_no }}</td>
                  <td class="word-cell">{{ row.word || '—' }}</td>
                  <td>{{ row.definition || '—' }}</td>
                  <td>{{ row.phonetic || '—' }}</td>
                  <td class="example-cell">{{ row.example || '—' }}</td>
                  <td>
                    <span v-if="row.error" class="row-error-text">{{ row.error }}</span>
                    <span v-else-if="row.existing_books?.length" class="row-tag">已在 {{ row.existing_books.map(getBookName).join('、') }} 词库</span>
                    <span v-else class="row-ok">可导入</span>
                  </td>
                </tr>
              </tbody>
            </table>
          </div>
          <p v-if="!importPreview.rows.length" class="import-empty">没有解析到任何内容，请检查文件后重新选择。</p>
        </div>

        <div v-else-if="importStep === 3" class="import-body">
          <div class="import-field">
            <label class="field-label" for="import-book-name">导入到词库</label>
            <input id="import-book-name" v-model="importBookName" class="field" maxlength="40" placeholder="例如：我的词表" />
          </div>
          <div class="import-field">
            <div class="field-label">重复单词怎么处理</div>
            <div class="import-strategy-list" role="radiogroup" aria-label="冲突策略">
              <label
                v-for="opt in importStrategies"
                :key="opt.value"
                :class="['import-strategy', { on: importStrategy === opt.value }]"
              >
                <input v-model="importStrategy" type="radio" name="import-strategy" :value="opt.value" />
                <span class="strategy-text"><b>{{ opt.label }}</b><small>{{ opt.desc }}</small></span>
              </label>
            </div>
          </div>
          <label class="import-check">
            <input v-model="importSkipErrors" type="checkbox" />
            跳过错误行（只导入解析成功的行）
          </label>
          <p class="import-note">
            将处理 {{ importPreview?.valid ?? 0 }} 条有效行，{{ importPreview?.errors.length ?? 0 }} 条错误行{{ importSkipErrors ? '将被跳过' : '仍会尝试提交' }}。
          </p>
        </div>

        <div v-else-if="importResult" class="import-body import-result">
          <div class="result-hero">
            <div class="result-icon">
              <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m5 13 4 4L19 7"/></svg>
            </div>
            <div>
              <b>导入完成</b>
              <span>词库：{{ getBookName(importResult.book_tag) }}</span>
            </div>
          </div>
          <p class="import-note">词库列表已刷新，可在上方「学习词库」中切换到这本词表开始背诵。</p>
          <div class="result-stats">
            <div><b>{{ importResult.imported }}</b><span>导入</span></div>
            <div><b>{{ importResult.updated }}</b><span>更新</span></div>
            <div><b>{{ importResult.skipped }}</b><span>跳过</span></div>
            <div :class="{ bad: importResult.failed.length > 0 }"><b>{{ importResult.failed.length }}</b><span>失败</span></div>
          </div>
          <div v-if="importResult.failed.length" class="result-failed">
            <div class="field-label">失败明细</div>
            <ul>
              <li v-for="(fail, i) in importResult.failed" :key="i">第 {{ fail.line_no }} 行：{{ fail.reason }}</li>
            </ul>
          </div>
        </div>

        <div class="import-foot">
          <div v-if="importError" class="import-error" role="alert">{{ importError }}</div>
          <div class="import-foot-actions">
            <template v-if="importStep === 4">
              <button class="btn" @click="closeWordbookImport">完成</button>
            </template>
            <template v-else>
              <button v-if="importStep > 1" class="btn" :disabled="importBusy" @click="goImportPrev">上一步</button>
              <button
                v-if="importStep === 1"
                class="btn btn-primary"
                :disabled="!importHasSource || importBusy"
                @click="doPreviewImport"
              >{{ importBusy ? '正在解析…' : '下一步 · 预览' }}</button>
              <button
                v-else-if="importStep === 2"
                class="btn btn-primary"
                :disabled="!importPreview || importBusy"
                @click="goImportSettings"
              >下一步 · 导入设置</button>
              <button
                v-else
                class="btn btn-primary"
                :disabled="importBusy"
                @click="doCommitImport"
              >{{ importBusy ? '正在导入…' : '确认导入' }}</button>
            </template>
          </div>
        </div>
      </div>
    </div>
  </div>

  <!-- ===== 浮窗：置顶、可穿透、可拖拽 ===== -->
  <div v-else class="float-window">
    <div
      class="card"
      :class="{ wide: isWide }"
      :style="{ '--card-alpha': cardAlpha }"
      ref="cardRef"
    >
      <!-- 顶部进度 + 拖动条 -->
      <div class="progress-track"><div class="progress-fill" :style="{ width: progress + '%' }" /></div>
      <div class="drag-handle" @pointerdown="startWindowDrag">
        <div class="counter-group">
          <button class="nav-btn" :disabled="!current || index <= 0" @click="stepWord(-1)" title="上一个词 (←)">
            <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m14 18-6-6 6-6" /></svg>
          </button>
          <span class="counter">{{ current ? `${index + 1} / ${words.length}` : `0 / ${words.length}` }}</span>
          <button class="nav-btn" :disabled="!current || index >= words.length - 1" @click="stepWord(1)" title="下一个词 (→，无需评分)">
            <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m10 18 6-6-6-6" /></svg>
          </button>
        </div>
        <div class="handle-actions">
          <button
            class="icon-btn-mini"
            @click="toggleShape"
            :title="isWide ? '切回竖版卡片' : '切换为横长卡片'"
          >
            <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" aria-hidden="true">
              <rect v-if="isWide" x="7" y="3" width="10" height="18" rx="2" />
              <rect v-else x="3" y="7" width="18" height="10" rx="2" />
            </svg>
          </button>
          <button
            class="icon-btn-mini"
            @click="openAccountTab"
            title="登录 / 同步（在设置窗口）"
          >
            <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><circle cx="12" cy="8" r="3.5"/><path d="M4.5 20a7.5 7.5 0 0 1 15 0"/></svg>
          </button>
          <button
            class="icon-btn-mini"
            :class="{ 'is-active': pinned }"
            @click="togglePin"
            :title="pinned ? '取消置顶：让浮窗不再压住其他窗口' : '置顶浮窗'"
          >
            <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 17v5"/><path d="M9 2h6l-1 6 3 4v2H7v-2l3-4-1-6z"/></svg>
          </button>
          <button class="icon-btn-mini" @click="hideWindow" title="隐藏到托盘">—</button>
          <button class="menu-dots" @click="openSettingsWindow" title="账号与设置">···</button>
        </div>
      </div>

      <!-- 学习区 -->
      <template v-if="current">
        <div class="word-stage" :key="current.id">
          <div class="word">{{ current.word }}</div>
          <div class="phonetic">{{ current.phonetic ?? '' }}</div>

          <!-- 释义未展开：轻提示 -->
          <div v-if="!showDefinition" class="reveal-hint" @click="flip">点击显示释义 · 空格键</div>

          <!-- 释义展开：词库释义 + AI 气泡 -->
          <div v-else class="definition-panel">
            <div class="definition-card">
              {{ current.definition }}
              <span v-if="current.example" class="example">{{ current.example }}</span>
            </div>
            <div v-if="aiText || aiLoading || aiError" class="ai-bubble" :class="{ 'ai-bubble-error': aiError }">
              <span class="ai-label">AI 释义</span>
              <!-- 失败：说明原因 + 给一个能走下去的按钮，而不是甩报错 -->
              <div v-if="aiError" class="ai-error">
                <div class="ai-error-text">{{ aiError.message }}</div>
                <button v-if="aiError.code === 'unauthorized'" class="ai-action" @click="openAccountTab">
                  去登录
                </button>
                <button v-else-if="aiError.code === 'not-configured'" class="ai-action" @click="goConfigureAi">
                  去配置
                </button>
                <button v-else-if="aiError.code === 'network' || aiError.code === 'unknown'" class="ai-action" @click="askAi">
                  重试
                </button>
              </div>
              <div v-else class="ai-text" :class="{ 'ai-loading-dots': aiLoading && !aiText }">
                {{ aiLoading && !aiText ? '正在生成' : aiText }}
              </div>
            </div>
          </div>
        </div>

        <GradeBar
          :show-definition="showDefinition"
          :ai-active="Boolean(aiText) && !aiLoading"
          :ai-loading="aiLoading"
          :show-search="showSearch"
          @speak="speak"
          @flip="flip"
          @ask-ai="askAi"
          @search="openSearch"
          @grade="grade"
        />
      </template>

      <!-- 完成态：有下一步引导，不是死胡同 -->
      <div v-else class="done-state">
        <div class="done-icon">
          <svg width="28" height="28" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"><path d="m5 13 4 4L19 7"/></svg>
        </div>
        <div class="done-title">本轮完成</div>
        <div class="done-sub">已复习 {{ index }} 个单词</div>
        <button @click="loadMore">再学 10 个</button>
      </div>

      <!-- 状态栏：用户友好文案，不含设备 ID；右侧是词库切换入口 -->
      <div class="status-bar">
        <span class="status-dot" :class="{ warn: statusWarn }" />
        <span class="status-text">{{ status }}</span>
        <button
          class="book-chip"
          :title="`切换词库 · 当前：${getBookName(currentBook)}`"
          @click="openOverlay('books')"
        >
          {{ getBookName(currentBook) }}
          <svg width="9" height="9" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="3" stroke-linecap="round"><path d="m6 9 6 6 6-6"/></svg>
        </button>
      </div>
    </div>

    <!-- 词库切换浮层 -->
    <div v-if="showBooks" class="panel-overlay" @click.self="closeOverlay('books')">
      <div class="panel-card">
        <div class="panel-head">
          <span>切换词库</span>
          <button class="panel-close" title="关闭" @click="closeOverlay('books')">×</button>
        </div>
        <div class="book-list">
          <button
            v-for="book in availableBooks"
            :key="book"
            class="book-row"
            :class="{ active: currentBook === book }"
            @click="switchBook(book)"
          >
            <span class="book-row-name">{{ getBookName(book) }}</span>
            <span class="book-row-count">{{ bookStats[book]?.total ?? '—' }} 词</span>
          </button>
        </div>
      </div>
    </div>

    <!-- 意见反馈浮层：从托盘菜单唤起 -->
    <div v-if="showFeedback" class="panel-overlay" @click.self="closeOverlay('feedback')">
      <div class="panel-card feedback-card">
        <div class="panel-head">
          <span>意见反馈</span>
          <button class="panel-close" title="关闭" @click="closeOverlay('feedback')">×</button>
        </div>
        <div class="feedback-cats" role="group" aria-label="反馈类型">
          <button
            v-for="cat in ([['bug', '问题'], ['suggestion', '建议'], ['other', '其他']] as const)"
            :key="cat[0]"
            :class="['feedback-cat', { on: feedbackCategory === cat[0] }]"
            :aria-pressed="feedbackCategory === cat[0]"
            @click="feedbackCategory = cat[0]"
          >{{ cat[1] }}</button>
        </div>
        <textarea
          v-model="feedbackContent"
          class="feedback-textarea"
          placeholder="说下你遇到的问题或想加的功能，至少 10 个字"
          rows="5"
        />
        <input
          v-model="feedbackContact"
          class="feedback-contact"
          placeholder="联系方式（选填，方便我们回你）"
        />
        <button class="feedback-submit" :disabled="feedbackSending" @click="doSubmitFeedback">
          {{ feedbackSending ? '提交中…' : '提交反馈' }}
        </button>
        <p v-if="feedbackMessage" class="feedback-msg">{{ feedbackMessage }}</p>
      </div>
    </div>

    <!-- 首次使用引导：只出现一次 -->
    <div v-if="showGuide" class="panel-overlay" @click.self="dismissGuide">
      <div class="guide-card">
        <div class="guide-title">先认识一下单词卡</div>
        <ul class="guide-list">
          <li>按住卡片顶部的把手可以拖动窗口</li>
          <li>点单词或按空格显示释义，再按 1-4 评分</li>
          <li>右上角图钉控制是否压在其他窗口上方</li>
          <li>底部状态栏右侧可切换词库</li>
        </ul>
        <button class="primary-btn" @click="dismissGuide">知道了</button>
      </div>
    </div>

    <!-- 全局搜索面板：浮窗内叠加显示，覆盖整个透明窗口 -->
    <SearchPanel v-if="showSearch" @close="closeSearch" />
  </div>
</template>

<style scoped>
/* ===== 设置窗口：深色底 + 青柠绿，左侧菜单 + 单页内容 ===== */
.settings-shell {
  --lime: #DAFA9C;
  --lime-soft: rgba(218, 250, 156, 0.10);
  --line: rgba(218, 250, 156, 0.14);
  --line-soft: rgba(218, 250, 156, 0.08);
  --rail: #121410;
  --panel: #191C16;
  --panel-2: #20241C;
  --surface: #0F0F0F;
  --text: #F3F5EE;
  --text-2: #AEB6A2;
  --text-3: #7E8777;
  --danger: #EDA78F;

  width: 100vw;
  height: 100vh;
  display: grid;
  grid-template-columns: 216px 1fr;
  background: var(--panel);
  color: var(--text);
  font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", "Microsoft YaHei", sans-serif;
  font-size: 14px;
  line-height: 1.6;
  box-sizing: border-box;
  overflow: hidden;
  user-select: text;
}
@media (max-width: 720px) {
  .settings-shell { grid-template-columns: 1fr; grid-template-rows: auto 1fr; }
}

/* 左侧菜单 */
.settings-rail {
  background: var(--rail);
  border-right: 1px solid var(--line-soft);
  padding: 22px 14px 16px;
  display: flex;
  flex-direction: column;
  min-height: 0;
}
.rail-brand { display: flex; align-items: center; gap: 10px; padding: 0 8px 20px; }
.rail-mark {
  width: 30px; height: 30px; border-radius: 8px; flex-shrink: 0;
  background: var(--lime); color: #0F0F0F;
  display: grid; place-items: center; font-weight: 800; font-size: 15px;
}
.rail-brand-text { display: flex; flex-direction: column; line-height: 1.25; }
.rail-brand-text b { font-size: 13px; font-weight: 650; }
.rail-brand-text small { font-size: 9px; letter-spacing: 0.06em; color: var(--text-3); }
.rail-nav { display: flex; flex-direction: column; gap: 3px; }
.rail-item {
  appearance: none; border: 0; background: transparent; color: var(--text-2);
  font: inherit; font-size: 13px; text-align: left;
  padding: 10px 12px; border-radius: 9px; cursor: pointer;
  display: flex; align-items: center; gap: 11px; position: relative;
  transition: background 0.15s, color 0.15s;
}
.rail-item svg { width: 17px; height: 17px; color: var(--lime); flex-shrink: 0; opacity: 0.6; }
.rail-item:hover { background: var(--lime-soft); color: var(--text); }
.rail-item:hover svg { opacity: 1; }
.rail-item.active { background: var(--lime-soft); color: var(--text); font-weight: 600; }
.rail-item.active svg { opacity: 1; }
.rail-item.active::before {
  content: ""; position: absolute; left: 0; top: 9px; bottom: 9px;
  width: 3px; border-radius: 0 3px 3px 0; background: var(--lime);
}
.rail-foot {
  margin-top: auto; padding: 14px 12px 2px; border-top: 1px solid var(--line-soft);
  font-size: 10.5px; color: var(--text-3); display: flex; align-items: center; gap: 7px;
}
.rail-dot { width: 6px; height: 6px; border-radius: 50%; background: var(--lime); box-shadow: 0 0 8px var(--lime); }
@media (max-width: 720px) {
  .settings-rail { padding: 10px 12px; border-right: none; border-bottom: 1px solid var(--line-soft); }
  .rail-brand { padding-bottom: 8px; }
  .rail-nav { flex-direction: row; overflow-x: auto; gap: 4px; }
  .rail-item { flex-shrink: 0; padding: 8px 10px; }
  .rail-item.active::before { display: none; }
  .rail-foot { display: none; }
}

/* 右侧内容 */
.settings-main { padding: 30px 34px 40px; overflow-y: auto; min-height: 0; }
@media (max-width: 720px) { .settings-main { padding: 22px 18px 40px; } }
.settings-view { max-width: 620px; }
.view-head { margin-bottom: 22px; }
.view-head h1 { margin: 0 0 5px; font-size: 20px; font-weight: 650; letter-spacing: -0.01em; color: var(--text); }
.view-head p { margin: 0; color: var(--text-2); font-size: 12.5px; }
.field-group { margin-bottom: 22px; }
.group-title {
  font-size: 11px; font-weight: 700; letter-spacing: 0.09em;
  color: var(--lime); margin: 0 0 10px;
}
.panel {
  background: var(--panel-2); border: 1px solid var(--line-soft);
  border-radius: 11px; padding: 16px 18px;
}
.panel.narrow { max-width: 430px; }
.inline-row { display: flex; align-items: center; justify-content: space-between; gap: 14px; }
.inline-row + .inline-row { margin-top: 13px; }
.row-label { font-size: 13px; color: var(--text); }
.row-desc { font-size: 11.5px; color: var(--text-3); margin-top: 2px; }
.hint { font-size: 11.5px; color: var(--text-3); margin: 8px 0 0; }
.note {
  font-size: 11.5px; color: var(--text-2); background: var(--lime-soft);
  border-left: 2px solid var(--lime); border-radius: 0 6px 6px 0;
  padding: 9px 12px; margin: 16px 0 0;
}

/* 分段控件 */
.segmented { display: inline-flex; background: var(--surface); border-radius: 9px; padding: 3px; gap: 2px; }
.segmented button {
  appearance: none; border: 0; background: transparent; color: var(--text-2);
  font: inherit; font-size: 12.5px; padding: 7px 14px; border-radius: 7px; cursor: pointer;
  display: inline-flex; align-items: center; gap: 6px; white-space: nowrap; flex-shrink: 0;
}
.segmented button svg { width: 14px; height: 14px; color: var(--lime); flex-shrink: 0; }
.segmented button[aria-pressed="true"] { background: var(--lime); color: #0F0F0F; font-weight: 650; }
.segmented button[aria-pressed="true"] svg { color: #0F0F0F; }

/* 每日目标 */
.step-group { display: inline-flex; gap: 6px; flex-wrap: wrap; }
.step-btn {
  appearance: none; border: 1px solid var(--line); background: transparent; color: var(--text-2);
  font: inherit; font-size: 13px; min-width: 42px; padding: 7px 10px; border-radius: 8px;
  cursor: pointer; font-variant-numeric: tabular-nums;
}
.step-btn:hover { border-color: var(--lime); color: var(--text); }
.step-btn.on { background: var(--lime); color: #0F0F0F; border-color: var(--lime); font-weight: 700; }

/* 卡片外观：形态 + 透明度 */
.appearance-panel { display: flex; flex-direction: column; gap: 16px; }
.alpha-row { align-items: center; }
.alpha-control { display: flex; align-items: center; gap: 10px; }
.alpha-control input[type="range"] {
  width: 140px; height: 4px; appearance: none; cursor: pointer;
  background: var(--line); border-radius: 99px; outline: none;
}
.alpha-control input[type="range"]::-webkit-slider-thumb {
  appearance: none; width: 14px; height: 14px; border-radius: 50%;
  background: var(--lime); border: 2px solid var(--panel-2); cursor: pointer;
  box-shadow: 0 0 0 1px var(--lime);
}
.alpha-control input[type="range"]::-moz-range-thumb {
  width: 12px; height: 12px; border-radius: 50%;
  background: var(--lime); border: 2px solid var(--panel-2); cursor: pointer;
}
.alpha-value {
  min-width: 38px; text-align: right; font-size: 12px; color: var(--lime);
  font-variant-numeric: tabular-nums;
}

/* 词库卡片 */
.book-grid { display: grid; grid-template-columns: repeat(2, 1fr); gap: 8px; }
.book-card {
  appearance: none; text-align: left; cursor: pointer; font: inherit;
  border: 1px solid var(--line); border-radius: 9px; background: transparent;
  color: var(--text); padding: 11px 13px;
}
.book-card:hover { border-color: var(--lime); }
.book-card.on { border-color: var(--lime); background: var(--lime-soft); }
.book-name { font-size: 13px; font-weight: 600; display: flex; align-items: center; gap: 7px; }
.book-name svg { width: 14px; height: 14px; color: var(--text-3); }
.book-card.on .book-name svg { color: var(--lime); }
.book-count { font-size: 11px; color: var(--text-3); margin-top: 2px; font-variant-numeric: tabular-nums; }

/* 服务商网格 */
.model-grid { display: grid; grid-template-columns: repeat(2, 1fr); gap: 8px; }
.model-card {
  appearance: none; text-align: left; cursor: pointer; font: inherit;
  background: transparent; border: 1px solid var(--line); border-radius: 9px;
  padding: 10px 12px; color: var(--text); display: flex; align-items: center; gap: 10px;
}
.model-card:hover { border-color: var(--lime); }
.model-card.on { border-color: var(--lime); background: var(--lime-soft); }
.model-glyph {
  width: 28px; height: 28px; border-radius: 7px; flex-shrink: 0;
  background: var(--surface); border: 1px solid var(--line);
  display: grid; place-items: center; color: var(--lime); font-size: 12px; font-weight: 750;
}
.model-card.on .model-glyph { background: var(--lime); color: #0F0F0F; border-color: var(--lime); }
.model-text { display: flex; flex-direction: column; line-height: 1.35; }
.model-text b { font-size: 12.5px; font-weight: 600; }
.model-text small { font-size: 10px; color: var(--text-3); }

/* 服务端状态卡 */
.server-hero h3 { margin: 12px 0 4px; font-size: 15px; font-weight: 650; }
.server-hero p { margin: 0; font-size: 12px; color: var(--text-2); }
.status-pill {
  display: inline-flex; align-items: center; gap: 7px; font-size: 11.5px; color: var(--lime);
  background: var(--lime-soft); padding: 5px 10px; border-radius: 999px;
}
.status-dot { width: 6px; height: 6px; border-radius: 50%; background: var(--lime); }
.hero-actions, .panel-actions { display: flex; gap: 9px; margin-top: 14px; flex-wrap: wrap; align-items: center; }

/* 输入与按钮 */
.field-label { display: block; font-size: 11.5px; color: var(--text-2); margin: 13px 0 6px; }
.field-label:first-child { margin-top: 0; }
.input-with-btn { display: flex; gap: 8px; }
.input-with-btn .field { flex: 1; min-width: 0; }
.field {
  width: 100%; background: var(--surface); color: var(--text);
  border: 1px solid var(--line); border-radius: 8px; padding: 9px 12px;
  font-size: 13px; outline: none; box-sizing: border-box; margin-bottom: 0;
}
.field:focus { border-color: var(--lime); }
.field.mono { font-family: "SF Mono", "Cascadia Code", Consolas, monospace; font-size: 12px; }
.field::placeholder { color: var(--text-3); }
.btn {
  appearance: none; border: 1px solid var(--line); background: transparent; color: var(--text);
  font: inherit; font-size: 12.5px; padding: 8px 14px; border-radius: 8px; cursor: pointer;
  display: inline-flex; align-items: center; justify-content: center; gap: 7px; white-space: nowrap;
}
.btn:hover { border-color: var(--lime); }
.btn svg { width: 14px; height: 14px; color: var(--lime); }
.btn-primary { background: var(--lime); color: #0F0F0F; border-color: var(--lime); font-weight: 650; }
.btn-primary:hover { background: #E6FFB8; border-color: #E6FFB8; }
.btn-primary svg { color: #0F0F0F; }
.btn-danger { color: var(--danger); border-color: rgba(237, 167, 143, 0.3); }
.btn-danger svg { color: var(--danger); }
.btn:disabled { opacity: 0.45; cursor: default; }
.link {
  appearance: none; border: 0; background: none; color: var(--lime);
  font: inherit; font-size: 12.5px; cursor: pointer; padding: 0;
  border-bottom: 1px solid transparent;
}
.link:hover { border-bottom-color: var(--lime); }

/* 高级折叠 */
.advanced { margin-top: 22px; }
.advanced summary {
  cursor: pointer; font-size: 12px; color: var(--text-2); list-style: none;
  display: flex; align-items: center; gap: 7px; padding: 4px 0; user-select: none;
}
.advanced summary::-webkit-details-marker { display: none; }
.advanced summary svg { width: 14px; height: 14px; color: var(--lime); transition: transform 0.15s; }
.advanced[open] summary svg { transform: rotate(90deg); }
.advanced .panel { margin-top: 10px; }

/* 关于 */
.version-big { font-size: 15px; font-weight: 650; font-variant-numeric: tabular-nums; }
.about-stats { font-size: 11.5px; color: var(--text-3); margin-top: 2px; }
.update-msg {
  font-size: 11.5px; color: var(--lime); margin-top: 12px;
  display: flex; align-items: center; gap: 7px;
}
.update-msg.info { color: var(--text-2); }
.update-msg.ok { color: var(--lime); }
.update-msg.error { color: var(--danger); }
.danger-zone { margin-top: 26px; padding-top: 16px; border-top: 1px solid var(--line-soft); }

/* AuthPanel 是子组件，作用域样式需要用 :deep 覆盖全局浅色控件 */
.settings-shell :deep(.field) {
  background: var(--surface); color: var(--text); border-color: var(--line);
  border-radius: 8px; font-size: 13px;
}
.settings-shell :deep(.field:focus) { border-color: var(--lime); }
.settings-shell :deep(.primary-btn) {
  background: var(--lime); color: #0F0F0F; border-color: var(--lime);
  font-weight: 650; border-radius: 8px;
}
.settings-shell :deep(.primary-btn:hover) { background: #E6FFB8; }
.settings-shell :deep(.ghost-btn) {
  background: transparent; color: var(--text); border-color: var(--line); border-radius: 8px;
}
.settings-shell :deep(.ghost-btn:hover) { background: var(--lime-soft); border-color: var(--lime); }
.settings-shell :deep(.mode-link) { color: var(--lime); }
.settings-shell :deep(.auth-switch) { color: var(--text-2); }
.settings-shell :deep(.auth-switch button) { color: var(--lime); }
.settings-shell :deep(.code-btn) { background: var(--lime); color: #0F0F0F; border-radius: 8px; }
.settings-shell :deep(.account-chip) { background: var(--surface); }
.settings-shell :deep(.avatar) { background: var(--lime); color: #0F0F0F; border-radius: 50%; }
.settings-shell :deep(.info .name) { color: var(--text); }
.settings-shell :deep(.info .desc) { color: var(--text-3); }
/* AuthPanel 自带的提示与本节说明重复，设置页只保留下面这条更准确的 */
.settings-shell :deep(.overlay-note) { display: none; }
.settings-shell :deep(.overlay-status.error) {
  background: rgba(237, 167, 143, 0.10); border-left-color: var(--danger); color: var(--danger); border-radius: 0 6px 6px 0;
}
.settings-shell :deep(.overlay-status.success) {
  background: var(--lime-soft); border-left-color: var(--lime); color: var(--lime); border-radius: 0 6px 6px 0;
}
.settings-shell :deep(.overlay-status.info) {
  background: var(--lime-soft); border-left-color: var(--lime); color: var(--text-2); border-radius: 0 6px 6px 0;
}

/* ===== 圆润舒适打磨：统一过渡、放大圆角、按压反馈 ===== */
.settings-shell .panel,
.settings-shell .rail-item,
.settings-shell .btn,
.settings-shell .step-btn,
.settings-shell .book-card,
.settings-shell .model-card,
.settings-shell .segmented button,
.settings-shell .field,
.settings-shell :deep(.field),
.settings-shell :deep(.primary-btn),
.settings-shell :deep(.ghost-btn),
.settings-shell .link {
  transition: background 0.18s ease, border-color 0.18s ease, color 0.18s ease,
              box-shadow 0.18s ease, transform 0.12s ease;
}

/* 圆角整体放大一档，触感更柔和 */
.settings-shell .panel { border-radius: 14px; padding: 18px 20px; }
.settings-shell .rail-item { border-radius: 11px; }
.settings-shell .btn,
.settings-shell .step-btn,
.settings-shell .field,
.settings-shell :deep(.field),
.settings-shell :deep(.primary-btn),
.settings-shell :deep(.ghost-btn),
.settings-shell :deep(.code-btn) { border-radius: 10px; }
.settings-shell .book-card,
.settings-shell .model-card { border-radius: 12px; padding: 13px 15px; }
.settings-shell .segmented { border-radius: 11px; }
.settings-shell .segmented button { border-radius: 8px; }

/* 可点击元素按下时轻微回弹，给出明确的"点到了"反馈 */
.settings-shell .btn:active:not(:disabled),
.settings-shell .step-btn:active,
.settings-shell .book-card:active,
.settings-shell .model-card:active,
.settings-shell .rail-item:active,
.settings-shell .segmented button:active,
.settings-shell :deep(.primary-btn:active:not(:disabled)),
.settings-shell :deep(.ghost-btn:active),
.settings-shell .link:active {
  transform: scale(0.97);
}

/* 卡片类 hover 抬起，层次更轻便 */
.settings-shell .book-card:hover,
.settings-shell .model-card:hover {
  box-shadow: 0 4px 14px rgba(0, 0, 0, 0.22);
  transform: translateY(-1px);
}
.settings-shell .book-card:active,
.settings-shell .model-card:active { transform: translateY(0) scale(0.98); }

/* 面板内的行间距略微放松，减少拥挤感 */
.settings-shell .inline-row + .inline-row { margin-top: 16px; }
.settings-shell .field-group { margin-bottom: 26px; }

.settings-shell :focus-visible { outline: 2px solid var(--lime); outline-offset: 2px; }
.settings-shell ::selection { background: var(--lime); color: #0F0F0F; }
@media (prefers-reduced-motion: reduce) {
  .settings-shell *, .settings-shell *::before, .settings-shell *::after { transition: none !important; animation: none !important; }
}

/* 词库入口：状态栏右侧的小胶囊 */
.book-chip {
  display: inline-flex;
  align-items: center;
  gap: 3px;
  max-width: 112px;
  margin-left: auto;
  padding: 2px 8px;
  border: 1px solid #e5e7eb;
  border-radius: 999px;
  background: #f9fafb;
  color: #4b5563;
  font-size: 11px;
  cursor: pointer;
  white-space: nowrap;
  overflow: hidden;
}

.book-chip:hover {
  border-color: var(--brand);
  color: var(--brand-text);
  background: var(--brand-soft);
}

.book-chip svg {
  flex-shrink: 0;
}

/* 置顶开启时高亮，状态一眼可辨 */
.icon-btn-mini.is-active {
  color: var(--brand);
  background: var(--brand-soft);
}

/* ===== 卡片内浮层：词库 / 账号 / 首次引导 ===== */
.panel-overlay {
  position: fixed;
  inset: 0;
  display: flex;
  align-items: center;
  justify-content: center;
  padding: 12px;
  background: rgba(15, 23, 42, 0.32);
  z-index: 9998;
  pointer-events: auto;
}

.panel-card {
  width: 284px;
  max-height: 400px;
  padding: 14px;
  background: #fff;
  border-radius: 14px;
  box-shadow: 0 20px 60px rgba(15, 23, 42, 0.28);
  display: flex;
  flex-direction: column;
}

.panel-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  margin-bottom: 10px;
  font-size: 14px;
  font-weight: 600;
  color: #1f2937;
}

.panel-close {
  width: 24px;
  height: 24px;
  border: none;
  border-radius: 6px;
  background: #f3f4f6;
  color: #6b7280;
  font-size: 15px;
  line-height: 1;
  cursor: pointer;
}

.panel-close:hover {
  background: #e5e7eb;
}

.book-list {
  display: flex;
  flex-direction: column;
  gap: 4px;
  min-height: 0;
  overflow-y: auto;
}

.book-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  padding: 8px 10px;
  border: 1px solid transparent;
  border-radius: 8px;
  background: #f9fafb;
  color: #374151;
  font-size: 13px;
  text-align: left;
  cursor: pointer;
}

.book-row-name {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.book-row-count {
  flex-shrink: 0;
  font-size: 11px;
  color: #9ca3af;
}

/* 首次引导 */
.guide-card {
  width: 284px;
  padding: 16px;
  background: #fff;
  border-radius: 14px;
  box-shadow: 0 20px 60px rgba(15, 23, 42, 0.28);
}

.guide-title {
  margin-bottom: 10px;
  font-size: 15px;
  font-weight: 700;
  color: #1f2937;
}

.guide-list {
  margin: 0 0 12px;
  padding-left: 18px;
  font-size: 13px;
  line-height: 1.7;
  color: #4b5563;
}

/* ===== 浮层统一深色 + 青柠绿（覆盖上面浮窗的浅色控件） ===== */
.panel-overlay {
  --lime: #DAFA9C;
  --lime-soft: rgba(218, 250, 156, 0.10);
  --line: rgba(218, 250, 156, 0.14);
  --surface: #0F0F0F;
  --panel: #191C16;
  --panel-2: #20241C;
  --text: #F3F5EE;
  --text-2: #AEB6A2;
  --text-3: #7E8777;
  --danger: #EDA78F;
  background: rgba(15, 15, 15, 0.55);
}

.panel-card,
.guide-card {
  background: var(--panel);
  border: 1px solid var(--line);
  box-shadow: 0 20px 60px rgba(0, 0, 0, 0.45);
  color: var(--text);
}

.panel-head { color: var(--text); }
.panel-close { background: var(--panel-2); color: var(--text-2); }
.panel-close:hover { background: var(--lime-soft); color: var(--lime); }
.guide-title { color: var(--text); }
.guide-list { color: var(--text-2); }

.book-row { background: var(--panel-2); color: var(--text); }
.book-row:hover,
.book-row.active { border-color: var(--lime); color: var(--lime); background: var(--lime-soft); }
.book-row-count { color: var(--text-3); }

/* 意见反馈表单 */
.feedback-card { max-height: 440px; }
.feedback-cats { display: flex; gap: 6px; margin-bottom: 10px; }
.feedback-cat {
  flex: 1; padding: 7px 0; border: 1px solid var(--line); border-radius: 8px;
  background: transparent; color: var(--text-2); font: inherit; font-size: 12.5px; cursor: pointer;
}
.feedback-cat:hover { border-color: var(--lime); color: var(--text); }
.feedback-cat.on { background: var(--lime); color: #0F0F0F; border-color: var(--lime); font-weight: 650; }
.feedback-textarea,
.feedback-contact {
  width: 100%; box-sizing: border-box; background: var(--surface); color: var(--text);
  border: 1px solid var(--line); border-radius: 8px; padding: 9px 11px;
  font: inherit; font-size: 12.5px; outline: none; resize: vertical;
}
.feedback-textarea { margin-bottom: 8px; min-height: 92px; }
.feedback-contact { margin-bottom: 12px; }
.feedback-textarea:focus,
.feedback-contact:focus { border-color: var(--lime); }
.feedback-textarea::placeholder,
.feedback-contact::placeholder { color: var(--text-3); }
.feedback-submit {
  width: 100%; padding: 9px; border: 1px solid var(--lime); border-radius: 8px;
  background: var(--lime); color: #0F0F0F; font: inherit; font-size: 13px; font-weight: 650;
  cursor: pointer;
}
.feedback-submit:hover { background: #E6FFB8; }
.feedback-submit:disabled { opacity: 0.5; cursor: default; }
.feedback-msg { margin: 9px 0 0; font-size: 11.5px; color: var(--lime); text-align: center; }

/* 卸载确认弹窗 */
.uninstall-overlay { z-index: 10001; }
.uninstall-dialog {
  width: min(360px, calc(100vw - 32px));
  box-sizing: border-box;
  padding: 24px;
  border: 1px solid var(--line);
  border-radius: 16px;
  background: var(--panel);
  box-shadow: 0 24px 70px rgba(0, 0, 0, 0.5);
  color: var(--text);
  text-align: center;
}
.uninstall-icon {
  width: 42px;
  height: 42px;
  margin: 0 auto 14px;
  display: grid;
  place-items: center;
  border-radius: 12px;
  background: rgba(237, 167, 143, 0.12);
  color: var(--danger);
}
.uninstall-icon svg { width: 21px; height: 21px; }
.uninstall-title { margin: 0; font-size: 17px; line-height: 1.4; font-weight: 650; color: var(--text); }
.uninstall-description { margin: 10px 0 0; font-size: 13px; line-height: 1.7; color: var(--text-2); }
.uninstall-error {
  margin-top: 14px;
  padding: 10px 12px;
  border: 1px solid rgba(237, 167, 143, 0.24);
  border-radius: 9px;
  background: rgba(237, 167, 143, 0.08);
  color: var(--danger);
  font-size: 12px;
  line-height: 1.65;
  text-align: left;
}
.uninstall-actions { display: flex; gap: 10px; margin-top: 22px; }
.uninstall-button {
  flex: 1;
  padding: 10px 14px;
  border: 1px solid var(--line);
  border-radius: 9px;
  font: inherit;
  font-size: 13px;
  font-weight: 600;
  cursor: pointer;
  transition: background 0.15s, border-color 0.15s, opacity 0.15s;
}
.uninstall-button:focus-visible { outline: 2px solid var(--lime); outline-offset: 2px; }
.uninstall-button:disabled { opacity: 0.5; cursor: default; }
.uninstall-button-cancel { background: var(--panel-2); color: var(--text); }
.uninstall-button-cancel:hover:not(:disabled) { border-color: var(--text-3); }
.uninstall-button-danger { border-color: var(--danger); background: var(--danger); color: #241511; }
.uninstall-button-danger:hover:not(:disabled) { background: #F5BBA7; border-color: #F5BBA7; }

/* ===== 自定义词表导入 ===== */
.import-entry {
  display: flex; align-items: center; gap: 12px; flex-wrap: wrap;
  margin-top: 14px; padding-top: 14px; border-top: 1px solid var(--line-soft);
}
.import-entry-btn { border-color: var(--lime); color: var(--lime); }
.import-entry-btn:hover { background: var(--lime-soft); }
.import-entry-hint { font-size: 11.5px; color: var(--text-3); }

.import-overlay { z-index: 10000; }
.import-card {
  width: min(780px, 96vw); max-height: min(88vh, 760px);
  display: flex; flex-direction: column; box-sizing: border-box;
  padding: 20px 22px; background: var(--panel); border: 1px solid var(--line);
  border-radius: 16px; box-shadow: 0 24px 70px rgba(0, 0, 0, 0.5); color: var(--text);
}
.import-head { display: flex; align-items: flex-start; justify-content: space-between; gap: 12px; }
.import-title { font-size: 16px; font-weight: 650; color: var(--text); }
.import-sub { font-size: 11.5px; color: var(--text-3); margin-top: 2px; }
.import-head .panel-close:disabled { opacity: 0.45; cursor: default; }
.import-steps {
  display: flex; gap: 8px; flex-wrap: wrap; list-style: none;
  margin: 16px 0 0; padding: 0 0 12px; border-bottom: 1px solid var(--line-soft);
}
.import-steps li {
  font-size: 11.5px; color: var(--text-3); padding: 4px 10px;
  border: 1px solid var(--line); border-radius: 999px;
}
.import-steps li.on { color: var(--text-2); border-color: var(--line); }
.import-steps li.current { color: #0F0F0F; background: var(--lime); border-color: var(--lime); font-weight: 650; }
.import-body { flex: 1; min-height: 0; overflow-y: auto; padding: 16px 2px 4px; }

.import-source-grid { display: grid; grid-template-columns: repeat(2, 1fr); gap: 10px; }
.import-source-card {
  appearance: none; text-align: left; cursor: pointer; font: inherit;
  border: 1px solid var(--line); border-radius: 12px; background: var(--panel-2);
  color: var(--text); padding: 14px 16px; display: flex; flex-direction: column; gap: 4px;
}
.import-source-card svg { width: 20px; height: 20px; color: var(--lime); margin-bottom: 4px; }
.import-source-card b { font-size: 13px; font-weight: 600; }
.import-source-card small { font-size: 11px; color: var(--text-3); }
.import-source-card:hover { border-color: var(--lime); }
.import-source-card.on { border-color: var(--lime); background: var(--lime-soft); }
.import-block { margin-top: 16px; }
.import-file-input { display: none; }
.import-file-row { display: flex; align-items: center; gap: 10px; flex-wrap: wrap; }
.import-file-name { font-size: 12px; color: var(--lime); overflow-wrap: anywhere; }
.import-inline-hint { margin: 8px 0 0; font-size: 11px; color: var(--text-3); }
.import-textarea {
  width: 100%; box-sizing: border-box; resize: vertical; outline: none;
  background: var(--surface); color: var(--text); border: 1px solid var(--line);
  border-radius: 10px; padding: 10px 12px; font: inherit; font-size: 12.5px; line-height: 1.6;
}
.import-textarea:focus { border-color: var(--lime); }
.import-textarea::placeholder { color: var(--text-3); }
.import-template-row {
  display: flex; align-items: center; gap: 10px; flex-wrap: wrap;
  margin-top: 14px; padding-top: 12px; border-top: 1px solid var(--line-soft);
}
.import-template-row span { font-size: 11px; color: var(--text-3); }

.import-summary { display: flex; gap: 8px; flex-wrap: wrap; margin-bottom: 14px; }
.import-summary > div {
  flex: 1; min-width: 84px; padding: 9px 12px; border-radius: 10px;
  background: var(--panel-2); border: 1px solid var(--line-soft);
  display: flex; flex-direction: column; gap: 2px;
}
.import-summary span { font-size: 10.5px; color: var(--text-3); }
.import-summary b { font-size: 15px; font-weight: 650; font-variant-numeric: tabular-nums; }
.import-summary b.ok { color: var(--lime); }
.import-summary b.bad { color: var(--danger); }
.import-table-wrap { overflow: auto; max-height: 330px; border: 1px solid var(--line); border-radius: 10px; }
.import-table { width: 100%; border-collapse: collapse; font-size: 11.5px; }
.import-table th {
  position: sticky; top: 0; z-index: 1; text-align: left; white-space: nowrap;
  background: var(--panel-2); color: var(--text-3); font-weight: 600;
  padding: 8px 10px; border-bottom: 1px solid var(--line);
}
.import-table td { padding: 8px 10px; border-bottom: 1px solid var(--line-soft); vertical-align: top; }
.import-table tbody tr:last-child td { border-bottom: 0; }
.import-table .mono { font-family: Consolas, "SF Mono", monospace; color: var(--text-3); }
.import-table .word-cell { color: var(--lime); font-weight: 600; white-space: nowrap; }
.import-table .example-cell { max-width: 200px; color: var(--text-2); }
.import-table .row-error { background: rgba(237, 167, 143, 0.08); }
.import-table .row-error .word-cell { color: var(--danger); }
.row-error-text { color: var(--danger); }
.row-tag { color: var(--text-2); background: var(--lime-soft); border-radius: 999px; padding: 2px 8px; font-size: 10.5px; }
.row-ok { color: var(--text-3); }
.import-empty { margin: 12px 0 0; font-size: 12px; color: var(--text-3); text-align: center; }

.import-field { margin-bottom: 16px; }
.import-field .field-label { margin: 0 0 7px; }
.import-strategy-list { display: flex; flex-direction: column; gap: 8px; }
.import-strategy {
  display: flex; align-items: flex-start; gap: 10px; cursor: pointer;
  padding: 10px 12px; border: 1px solid var(--line); border-radius: 10px;
  background: var(--panel-2);
}
.import-strategy:hover { border-color: var(--lime); }
.import-strategy.on { border-color: var(--lime); background: var(--lime-soft); }
.import-strategy input { margin: 3px 0 0; accent-color: #8dbb2b; flex-shrink: 0; }
.strategy-text { display: flex; flex-direction: column; gap: 2px; }
.strategy-text b { font-size: 12.5px; font-weight: 600; }
.strategy-text small { font-size: 11px; color: var(--text-3); line-height: 1.5; }
.import-check { display: flex; align-items: center; gap: 8px; font-size: 12px; color: var(--text-2); cursor: pointer; }
.import-check input { accent-color: #8dbb2b; }
.import-note { margin: 12px 0 0; font-size: 11.5px; color: var(--text-3); background: var(--lime-soft); border-radius: 8px; padding: 8px 11px; }

.import-result { display: flex; flex-direction: column; gap: 16px; }
.result-hero { display: flex; align-items: center; gap: 12px; }
.result-icon {
  width: 38px; height: 38px; border-radius: 50%; flex-shrink: 0;
  background: var(--lime); color: #0F0F0F; display: grid; place-items: center;
}
.result-icon svg { width: 20px; height: 20px; }
.result-hero div:last-child { display: flex; flex-direction: column; }
.result-hero b { font-size: 15px; }
.result-hero span { font-size: 11.5px; color: var(--text-3); }
.result-stats { display: grid; grid-template-columns: repeat(4, 1fr); gap: 8px; }
.result-stats > div {
  background: var(--panel-2); border: 1px solid var(--line-soft); border-radius: 10px;
  padding: 10px 12px; display: flex; flex-direction: column; align-items: center;
}
.result-stats b { font-size: 19px; font-variant-numeric: tabular-nums; color: var(--lime); }
.result-stats span { font-size: 10.5px; color: var(--text-3); }
.result-stats .bad b { color: var(--danger); }
.result-failed ul { margin: 6px 0 0; padding-left: 18px; max-height: 140px; overflow-y: auto; }
.result-failed li { font-size: 11.5px; color: var(--danger); line-height: 1.7; }

.import-foot {
  border-top: 1px solid var(--line-soft); padding-top: 12px; margin-top: 12px;
  display: flex; flex-direction: column; gap: 10px; flex-shrink: 0;
}
.import-error {
  background: rgba(237, 167, 143, 0.10); color: var(--danger);
  border-left: 3px solid var(--danger); border-radius: 0 8px 8px 0;
  padding: 8px 11px; font-size: 11.5px; line-height: 1.5;
}
.import-foot-actions { display: flex; justify-content: flex-end; gap: 9px; flex-wrap: wrap; }
.import-foot .btn:active:not(:disabled) { transform: scale(0.97); }
</style>
