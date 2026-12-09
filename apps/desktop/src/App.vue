<script setup lang="ts">
import { ref, computed, onMounted, onBeforeUnmount, nextTick, watch } from 'vue';
import { invoke } from '@tauri-apps/api/core';
import { emit, listen, type UnlistenFn } from '@tauri-apps/api/event';
import { getCurrentWindow, Window as TauriWindow } from '@tauri-apps/api/window';
import {
  initDb,
  listDueWords,
  listAdditionalWords,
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
  setApiBase,
  restoreTokens,
  clearTokens,
  submitFeedback,
  logout,
} from './api';
import {
  runSync,
  setCurrentUser,
  startAutoSync,
} from './sync-engine';
import { VERIFY_CODE_ENABLED } from '@desk-english/shared/contracts';
import { AI_PROVIDERS, getPreset } from './ai-config';
import { useAiExplain } from './composables/useAiExplain';
import { useUpdater } from './composables/useUpdater';
import { useWordbookImport } from './composables/useWordbookImport';
import AuthPanel, { type LoginPayload } from './components/AuthPanel.vue';
import GradeBar from './components/GradeBar.vue';
import SearchPanel from './SearchPanel.vue';
import { currentVersion } from './updater';
import { getDictionaryCount, getSeedVersion, getTotalWordCount } from './db';
import { bookLabel, sortBooks } from './db/labels';

/** ============ 学习数据 ============ */
const words = ref<WordRow[]>([]);
const index = ref(0);
const current = ref<WordRow | null>(null);
const batchSize = ref(20);
const shuffleWords = ref(false);
const currentBook = ref('cet4_full');
const availableBooks = ref<string[]>([]);
const bookStats = ref<Record<string, { total: number }>>({});
const cardRef = ref<HTMLElement | null>(null);
const sharedRoundTotal = ref(0);
const sharedRoundReviewed = ref(0);
const hasRoundSnapshot = ref(false);
const loadingMore = ref(false);
const reviewedIds = ref<Set<string>>(new Set());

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
const settingsMaximized = ref(false);

/**
 * 是否移动端（Android / iOS）。
 * 移动端没有桌面浮窗概念：
 *   - 只有一个窗口，不存在 pet/main 之分
 *   - 点击穿透、托盘、全局快捷键都不可用
 * 因此直接渲染设置页（学习计划 + 词库选择 + 搜词），而不是浮窗卡片。
 */
const isMobile = /android|iphone|ipad|ipod/i.test(navigator.userAgent);
const clientPlatform: 'windows' | 'android' | 'macos' | 'ios' =
  /android/i.test(navigator.userAgent)
    ? 'android'
    : /iphone|ipad|ipod/i.test(navigator.userAgent)
      ? 'ios'
      : /macintosh|mac os x/i.test(navigator.userAgent)
        ? 'macos'
        : 'windows';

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
const ROUND_STATE_KEY = 'deskenglish.round-state';
const ROUND_COMMAND_KEY = 'deskenglish.round-command';

interface RoundSnapshot {
  bookTag: string;
  total: number;
  reviewed: number;
  dailyGoal: number;
  shuffleWords: boolean;
  updatedAt: number;
}

interface RoundCommand {
  action: 'goal' | 'book' | 'restart' | 'shuffle';
  value?: string | number | boolean;
  nonce: number;
}

/** 本轮实际状态由浮窗维护，并通过 localStorage 同步给设置窗口。 */
function readRoundSnapshot(): void {
  try {
    const raw = localStorage.getItem(ROUND_STATE_KEY);
    if (!raw) return;
    const snapshot = JSON.parse(raw) as Partial<RoundSnapshot>;
    if (Number.isFinite(snapshot.total) && Number(snapshot.total) >= 0) {
      sharedRoundTotal.value = Number(snapshot.total);
      hasRoundSnapshot.value = true;
    }
    if (Number.isFinite(snapshot.reviewed) && Number(snapshot.reviewed) >= 0) {
      sharedRoundReviewed.value = Number(snapshot.reviewed);
    }
    if (typeof snapshot.bookTag === 'string' && snapshot.bookTag) {
      currentBook.value = snapshot.bookTag;
    }
    if (Number.isFinite(snapshot.dailyGoal) && Number(snapshot.dailyGoal) > 0) {
      batchSize.value = Number(snapshot.dailyGoal);
    }
    if (typeof snapshot.shuffleWords === 'boolean') {
      shuffleWords.value = snapshot.shuffleWords;
    }
  } catch {
    // localStorage 不可用或旧数据损坏时，由当前窗口自己的状态兜底
  }
}

function publishRoundState(): void {
  if (isSettingsWindow) return;
  const snapshot: RoundSnapshot = {
    bookTag: currentBook.value,
    total: words.value.length,
    reviewed: Math.min(reviewedIds.value.size, words.value.length),
    dailyGoal: batchSize.value,
    shuffleWords: shuffleWords.value,
    updatedAt: Date.now(),
  };
  sharedRoundTotal.value = snapshot.total;
  sharedRoundReviewed.value = snapshot.reviewed;
  hasRoundSnapshot.value = true;
  try {
    localStorage.setItem(ROUND_STATE_KEY, JSON.stringify(snapshot));
  } catch {
    // 跨窗口显示失败不应影响学习流程
  }
}

function sendRoundCommand(
  action: RoundCommand['action'],
  value?: string | number | boolean
): void {
  const command: RoundCommand = { action, value, nonce: Date.now() };
  try {
    localStorage.setItem(ROUND_COMMAND_KEY, JSON.stringify(command));
  } catch {
    // 存储失败时当前窗口仍会完成数据库写入，下次启动按设置生效
  }
}

function onRoundStorage(e: StorageEvent): void {
  if (e.key === ROUND_STATE_KEY) {
    readRoundSnapshot();
    return;
  }
  if (e.key !== ROUND_COMMAND_KEY || !e.newValue || isSettingsWindow) return;
  try {
    const command = JSON.parse(e.newValue) as RoundCommand;
    if (command.action === 'restart') {
      // restartRound 内部会按当前窗口角色决定是否直接执行。
      void restartRound();
      return;
    }
    if (command.action === 'goal' && Number(command.value) > 0) {
      batchSize.value = Number(command.value);
      void loadWords();
      return;
    }
    if (command.action === 'book' && typeof command.value === 'string') {
      currentBook.value = command.value;
      void loadWords();
      return;
    }
    if (command.action === 'shuffle' && typeof command.value === 'boolean') {
      shuffleWords.value = command.value;
      void loadWords();
    }
  } catch {
    // 忽略不完整/损坏的跨窗口命令
  }
}

const settingsRoundTotal = computed(() =>
  isMobile || !hasRoundSnapshot.value ? words.value.length : sharedRoundTotal.value
);
const settingsRoundReviewed = computed(() =>
  isMobile
    ? Math.min(reviewedIds.value.size, words.value.length)
    : Math.min(sharedRoundReviewed.value, settingsRoundTotal.value)
);
const roundWasExtended = computed(() => settingsRoundTotal.value > batchSize.value);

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
const showMobileSettings = ref(false);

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
  if (isMobile) {
    showMobileSettings.value = true;
    return;
  }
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

/**
 * AI 释义的取词与表单都收在组合式函数里。
 * 主界面只提供「当前是什么词」和「浮窗状态栏怎么提示」两个回调，
 * 不反过来被 AI 模块读写自己的状态。
 */
const {
  aiText,
  aiLoading,
  aiVisible,
  aiError,
  aiConfig,
  aiDraftProvider,
  aiDraftKey,
  aiDraftBase,
  aiDraftModel,
  aiShowKey,
  aiDraftPreset,
  loadSavedConfig,
  selectAiProvider,
  saveAiForm,
  removeAiForm,
  resetAiView,
  openProviderKeyPage,
  askAi,
  retryAi,
} = useAiExplain({
  currentWord: () => current.value?.word ?? null,
  openPanel: async () => {
    if (showDefinition.value) return;
    showDefinition.value = true;
    await nextTick();
    await reportHitRegions();
  },
  isAiPanelVisible: () => showDefinition.value && aiVisible.value,
  notify: (patch) => {
    // 只写浮窗状态栏；设置窗口有自己的就地反馈（aiSettingsMsg），
    // 更不能再借用 statusDetail——那是账号同步面板的提示位，借了就会串页。
    if (patch.message !== undefined) status.value = patch.message;
    if (patch.warn !== undefined) statusWarn.value = patch.warn;
  },
});

/** 自定义服务商才需要用户填接口地址，预设厂商用自带的地址 */
const aiIsCustomProvider = computed(() => aiDraftProvider.value.startsWith('custom-'));

/** 设置窗口 AI 页的就地反馈（成功/失败都显示在保存按钮旁，不跨页面） */
const aiSettingsMsg = ref<{ text: string; tone: 'info' | 'error' | 'success' } | null>(null);

async function saveAiSettings(): Promise<void> {
  const error = await saveAiForm();
  aiSettingsMsg.value = error
    ? { text: error, tone: 'error' }
    : { text: `已保存 ${aiDraftPreset.value.label} 配置`, tone: 'success' };
  if (!error) await emit('ai-config-changed');
}

async function clearAiSettings(): Promise<void> {
  try {
    await removeAiForm();
    aiSettingsMsg.value = { text: '已清除本机密钥', tone: 'info' };
    await emit('ai-config-changed');
  } catch (err) {
    aiSettingsMsg.value = { text: `清除失败：${errorMessage(err)}`, tone: 'error' };
  }
}

/** AI 可用状态：只取决于本机是否配了密钥，与登录无关 */
const aiStateText = computed(() =>
  aiConfig.value
    ? `已配置 · ${getPreset(aiConfig.value.provider).label}`
    : '未配置：填一个密钥即可使用'
);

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
let gradingInFlight = false;
/** 后台自动同步的停止函数，卸载时必须调用，否则定时器会一直留在后台 */
let stopAutoSync: (() => void) | undefined;
let loadWordsSeq = 0;

/** 进度：当前浏览位置 / 本轮总数。第 20/20 张卡应显示 100%，而不是 95%。 */
const progress = computed(() =>
  words.value.length === 0
    ? 0
    : Math.min(100, Math.round(((index.value + 1) / words.value.length) * 100))
);

/** ============ 生命周期 ============ */
onMounted(async () => {
  try {
    await initDb();
    await getSyncMeta(); // 确保设备元数据已初始化

    // 恢复自定义服务端地址：必须早于任何网络请求（登录恢复、同步）
    const savedApiBase = await getSetting('api_base');
    if (savedApiBase) setApiBase(savedApiBase);

    // 恢复本机 AI 配置：配了密钥 AI 释义直接可用，与登录无关
    await loadSavedConfig();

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
    shuffleWords.value = (await getSetting('shuffle_words')) === '1';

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
      if (isSettingsWindow) {
        status.value = '已登录';
      } else {
        status.value = '正在恢复登录…';
        // 只有浮窗负责启动同步，避免 pet/main 两个 WebView 同时刷新 token。
        const synced = await runSync().catch(() => null);
        status.value = synced ? '已登录 · 已同步' : '已登录 · 离线模式';
      }
    }

    await loadWords();

    // 恢复词卡形态与透明度，并监听另一个窗口的改动（两个窗口都执行）
    readCardPrefs();
    if (isSettingsWindow && !isMobile) readRoundSnapshot();
    if (!isSettingsWindow && isWide.value) {
      await invoke('set_pet_shape', { wide: true }).catch(() => {});
    }
    window.addEventListener('storage', onCardPrefsStorage);
    window.addEventListener('storage', onRoundStorage);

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
    unlisteners.push(
      await listen('ai-config-changed', () => {
        void loadSavedConfig();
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

      if (!isMobile) settingsMaximized.value = await appWindow.isMaximized().catch(() => false);

      // 后台静默检查更新：仅桌面端；Android 更新器不参与移动构建。
      // 失败静默忽略（未配置 pubkey、离线等都属于正常情况）。
      if (!isMobile) void doCheckUpdate().catch(() => {});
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
  window.removeEventListener('storage', onRoundStorage);
  if (codeTimer) window.clearInterval(codeTimer);
  if (hitTimer) window.clearInterval(hitTimer);
  stopAutoSync?.();
  stopAutoSync = undefined;
});

// 浮窗是“本轮状态”的唯一拥有者；设置窗口只读取快照，不各自维护一份进度。
watch(
  [
    () => words.value.length,
    () => reviewedIds.value.size,
    index,
    currentBook,
    batchSize,
    shuffleWords,
  ],
  () => publishRoundState(),
  { flush: 'post' }
);

/**
 * 上报可交互矩形给 Rust 命中检测线程。
 * 缺少这一步，HIT_REGIONS 为空 → 浮窗永远穿透 → 用户点不到任何按钮。
 * 坐标是本窗口内的 CSS 逻辑像素，Rust 侧再按窗口原点和缩放比换算成屏幕坐标。
 */
async function reportHitRegions(): Promise<void> {
  if (isMobile) return;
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
  const requestId = ++loadWordsSeq;
  const book = currentBook.value;
  const loaded = await listDueWords(
    loginUserId.value,
    book,
    batchSize.value,
    shuffleWords.value
  );
  if (requestId !== loadWordsSeq) return;
  words.value = loaded;
  index.value = 0;
  reviewedIds.value = new Set();
  resetCardState();
  
  // 加载词库统计
  const stats = await getBookStats(book);
  if (requestId !== loadWordsSeq) return;
  bookStats.value[book] = stats;
  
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
  if (isSettingsWindow && !isMobile) {
    sendRoundCommand('book', tag);
    setStatus(`已切换到${getBookName(tag)}`, 'success');
    showBooks.value = false;
    return;
  }
  index.value = 0;
  await loadWords();
  setStatus(`已切换到${getBookName(tag)}`, 'success');
  // 从卡片浮层切换时收起列表；设置窗口里 showBooks 本就为 false
  showBooks.value = false;
  await nextTick();
  await reportHitRegions();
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

/** 词库显示名称：标签与中文名的对应关系只在 db/labels.ts 维护 */
const getBookName = bookLabel;

/** ============ 自定义词表导入 ============ */
/* 向导状态与请求串行控制都在 useWordbookImport 里；这里只接它需要的两个回调 */
const {
  showWordbookImport,
  importStep,
  importSource,
  importFileName,
  importFileBytes,
  importPasteText,
  importFileInput,
  importPreview,
  importBusy,
  importError,
  importBookName,
  importStrategy,
  importSkipErrors,
  importResult,
  importStrategies,
  importHasSource,
  openWordbookImport,
  closeWordbookImport,
  onImportFileChange,
  pickImportFile,
  doPreviewImport,
  goImportPrev,
  goImportSettings,
  doCommitImport,
  downloadImportTemplate,
} = useWordbookImport({
  errorMessage,
  onImported: async () => {
    availableBooks.value = sortBooks(await listBookTags());
    bookStats.value = {};
    await loadAllBookStats();
  },
  setStatus,
});

/** 更新每日学习目标 */
async function updateDailyGoal(goal: number) {
  await setDailyGoal(goal);
  batchSize.value = goal;
  if (isSettingsWindow && !isMobile) {
    sendRoundCommand('goal', goal);
    setStatus(`每日目标已更新为 ${goal} 词`, 'success');
    return;
  }
  await loadWords(); // 重新加载以应用新目标
  setStatus(`每日目标已更新为 ${goal} 词`, 'success');
}

/** 学习顺序是持久化设置；切换后立即重新抽取当前轮次。 */
async function updateLearningOrder(shuffle: boolean): Promise<void> {
  if (shuffleWords.value === shuffle) return;
  shuffleWords.value = shuffle;
  await setSetting('shuffle_words', shuffle ? '1' : '0');
  if (isSettingsWindow && !isMobile) {
    sendRoundCommand('shuffle', shuffle);
    setStatus(shuffle ? '已开启随机学习' : '已恢复词表顺序', 'success');
    return;
  }
  await loadWords();
  setStatus(shuffle ? '已开启随机学习' : '已恢复词表顺序', 'success');
}

function resetCardState(): void {
  showDefinition.value = false;
  resetAiView();
  current.value = words.value[index.value] ?? null;
}

/** 评分（1-4）后写入事件并切换下一个词 */
async function grade(g: 1 | 2 | 3 | 4): Promise<void> {
  if (!current.value || gradingInFlight) return;
  gradingInFlight = true;
  try {
    await invoke('append_review_event', {
      userId: loginUserId.value,
      wordId: current.value.id,
      grade: g,
      reviewedAt: Date.now(),
    });
  } catch (err) {
    status.value = '本地保存失败，请重试';
    statusWarn.value = true;
    setStatus(errorMessage(err), 'error');
    console.error('[DeskEnglish] 保存复习事件失败:', err);
    return;
  } finally {
    gradingInFlight = false;
  }

  index.value += 1;
  reviewedIds.value = new Set([...reviewedIds.value, current.value.id]);
  resetCardState();
}

/** 全部完成后再学一批 */
async function loadMore(): Promise<void> {
  if (loadingMore.value) return;
  loadingMore.value = true;
  try {
    const additional = await listAdditionalWords(
      loginUserId.value,
      currentBook.value,
      10,
      words.value.map((word) => word.id),
      shuffleWords.value
    );
    if (additional.length === 0) {
      status.value = '没有更多待学单词';
      return;
    }
    words.value.push(...additional);
    resetCardState();
    await nextTick();
    await reportHitRegions();
  } finally {
    loadingMore.value = false;
  }
}

/** 重新从第一词开始 */
async function restartRound(): Promise<void> {
  if (isSettingsWindow && !isMobile) {
    sendRoundCommand('restart');
    setStatus('已通知词卡重置本轮进度', 'success');
    return;
  }
  index.value = 0;
  reviewedIds.value = new Set();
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
  if (isMobile && 'speechSynthesis' in window) {
    try {
      const utterance = new SpeechSynthesisUtterance(current.value.word);
      utterance.lang = 'en-US';
      window.speechSynthesis.cancel();
      window.speechSynthesis.speak(utterance);
      return;
    } catch (err) {
      console.warn('[DeskEnglish] Web Speech API 发音失败:', err);
    }
  }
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

/** 浮窗点账号图标：切到账号分区 */
async function openAccountTab(): Promise<void> {
  await focusSettingsTab('account');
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
      platform: clientPlatform,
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

async function doLogout(): Promise<void> {
  await logout().catch(() => {});
  await clearTokens().catch((err) => {
    console.warn('[DeskEnglish] 清除本机凭据失败:', err);
  });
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
  // Android 由系统管理卸载。继续调用桌面的 uninstall_app 只会得到
  // “无法启动卸载程序”的错误，因此移动端不打开这个确认框。
  if (isMobile) return;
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
  if (isMobile) return;
  const target = e.target as HTMLElement;
  if (target.closest('button, input')) return;
  try {
    await getCurrentWindow().startDragging();
  } catch (err) {
    console.warn('[DeskEnglish] 窗口拖拽失败:', err);
  }
}

/** 设置窗口的自定义标题栏控制 */
async function minimizeSettingsWindow(): Promise<void> {
  await appWindow.minimize().catch((err) => {
    console.warn('[DeskEnglish] 最小化设置窗口失败:', err);
  });
}

async function toggleSettingsMaximize(): Promise<void> {
  try {
    await appWindow.toggleMaximize();
    settingsMaximized.value = await appWindow.isMaximized();
  } catch (err) {
    console.warn('[DeskEnglish] 切换设置窗口大小失败:', err);
  }
}

async function closeSettingsWindow(): Promise<void> {
  await hideWindow();
}
</script>

<template>
  <!-- ===== 设置窗口：自定义暗色标题栏 + 左侧菜单 + 单页内容 ===== -->
  <div
    v-if="isSettingsWindow && (!isMobile || showMobileSettings)"
    class="settings-shell"
    :class="{ 'has-custom-titlebar': !isMobile }"
  >
    <header
      v-if="!isMobile"
      class="settings-titlebar"
      @pointerdown="startWindowDrag"
      @dblclick="toggleSettingsMaximize"
    >
      <div class="settings-titlebar-brand">
        <span class="settings-titlebar-mark">D</span>
        <span>桌面词点</span>
        <small>设置</small>
      </div>
      <div class="settings-window-controls" @pointerdown.stop @dblclick.stop>
        <button
          class="settings-window-btn"
          title="最小化"
          aria-label="最小化设置窗口"
          @click="minimizeSettingsWindow"
        >
          <svg viewBox="0 0 12 12" aria-hidden="true"><path d="M2 6h8" /></svg>
        </button>
        <button
          class="settings-window-btn"
          :title="settingsMaximized ? '还原' : '最大化'"
          :aria-label="settingsMaximized ? '还原设置窗口' : '最大化设置窗口'"
          @click="toggleSettingsMaximize"
        >
          <svg v-if="settingsMaximized" viewBox="0 0 12 12" aria-hidden="true">
            <path d="M4 2h6v6H8V4H4V2zM2 4h4v6H2V4z" />
          </svg>
          <svg v-else viewBox="0 0 12 12" aria-hidden="true">
            <rect x="2" y="2" width="8" height="8" />
          </svg>
        </button>
        <button
          class="settings-window-btn settings-window-close"
          title="关闭"
          aria-label="关闭设置窗口"
          @click="closeSettingsWindow"
        >
          <svg viewBox="0 0 12 12" aria-hidden="true"><path d="m2.5 2.5 7 7M9.5 2.5l-7 7" /></svg>
        </button>
      </div>
    </header>

    <aside class="settings-rail">
      <div class="rail-brand">
        <span class="rail-mark">D</span>
        <span class="rail-brand-text">
          <b>桌面词点</b>
          <small>DESK ENGLISH</small>
        </span>
        <button
          v-if="isMobile"
          class="mobile-settings-back"
          @click="showMobileSettings = false"
        >
          返回学习
        </button>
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
          <h2 class="group-title">学习顺序</h2>
          <div class="panel">
            <div class="inline-row">
              <div>
                <div class="row-label">单词顺序</div>
                <div class="row-desc">
                  {{ shuffleWords ? '每轮从当前词库随机抽取，不再总从 A 开始' : '按词表顺序学习' }}
                </div>
              </div>
              <div class="segmented" role="group" aria-label="学习顺序">
                <button :aria-pressed="!shuffleWords" @click="updateLearningOrder(false)">
                  顺序
                </button>
                <button :aria-pressed="shuffleWords" @click="updateLearningOrder(true)">
                  随机
                </button>
              </div>
            </div>
            <p class="hint">切换后当前轮次会重新加载；已产生的复习记录不会删除。</p>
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
          <div class="dictionary-entry">
            <div>
              <div class="dictionary-entry-title">查专业词典</div>
              <div class="dictionary-entry-desc">医学 · 法律 · 金融 · 经济 · 计算机，只查不背</div>
            </div>
            <button class="btn dictionary-entry-btn" @click="openSearch">
              <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" aria-hidden="true"><circle cx="11" cy="11" r="7"/><path d="m20 20-3.5-3.5"/></svg>
              搜索术语
            </button>
          </div>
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
                <div class="row-label">{{ settingsRoundTotal }} 词 · 已复习 {{ settingsRoundReviewed }} 词</div>
                <div v-if="isMobile" class="row-desc">这里显示当前全屏学习页的本轮进度</div>
                <div v-else-if="roundWasExtended" class="row-desc">
                  每日目标是 {{ batchSize }} 词；点“再学 10 个”已把本轮追加到 {{ settingsRoundTotal }} 词
                </div>
                <div v-else class="row-desc">重新开始会重置本轮顺序，不删除记忆记录</div>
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
            <span class="status-pill"><span class="status-dot"></span>{{ aiStateText }}</span>
            <p class="hint">
              在单词卡点 AI 图标即可获取释义。使用前请在下方配置并保存一个可用模型。
            </p>
          </div>
        </div>

        <div class="field-group">
          <h2 class="group-title">选择模型</h2>
          <div class="model-grid">
            <button
              v-for="p in AI_PROVIDERS"
              :key="p.id"
              :class="['model-card', { on: aiDraftProvider === p.id }]"
              :aria-pressed="aiDraftProvider === p.id"
              @click="selectAiProvider(p.id); aiSettingsMsg = null"
            >
              <span class="model-glyph">{{ p.label.slice(0, 1).toUpperCase() }}</span>
              <span class="model-text">
                <b>{{ p.label }}</b>
                <small>{{ p.protocol === 'anthropic' ? 'Anthropic 格式' : 'OpenAI 格式' }}</small>
              </span>
            </button>
          </div>
          <p class="hint">密钥只保存在这台设备的安全存储中，不上传，也不参与同步。</p>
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
                @input="aiSettingsMsg = null"
              />
              <button class="btn" @click="aiShowKey = !aiShowKey">{{ aiShowKey ? '隐藏' : '显示' }}</button>
            </div>
            <p class="hint">每个厂商使用各自的 API Key；切换模型后原 Key 会被清空。</p>

            <label class="field-label" for="ai-base">接口地址</label>
            <input
              id="ai-base"
              v-model="aiDraftBase"
              class="field mono"
              placeholder="https://api.example.com/v1"
              spellcheck="false"
              :readonly="!aiIsCustomProvider"
              :class="{ readonly: !aiIsCustomProvider }"
              @input="aiSettingsMsg = null"
            />
            <p v-if="!aiIsCustomProvider" class="hint">已按所选厂商自动填写；只有“其他兼容接口”才可修改。</p>

            <label class="field-label" for="ai-model">模型名</label>
            <input
              id="ai-model"
              v-model="aiDraftModel"
              class="field mono"
              placeholder="如 deepseek-chat / qwen-plus"
              spellcheck="false"
              @input="aiSettingsMsg = null"
            />

            <p class="hint">{{ aiDraftPreset.hint }}</p>

            <!-- 就地反馈：保存成功/失败都显示在按钮旁，不借用其他页面的状态位 -->
            <div v-if="aiSettingsMsg" class="overlay-status" :class="aiSettingsMsg.tone" role="status">
              {{ aiSettingsMsg.text }}
            </div>

            <div class="panel-actions">
              <button class="btn btn-primary" @click="saveAiSettings">
                <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M19 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h11l5 5v11a2 2 0 0 1-2 2z"/><path d="M17 21v-8H7v8M7 3v5h8"/></svg>
                保存配置
              </button>
              <button v-if="aiConfig" class="btn" @click="clearAiSettings">清除密钥</button>
              <button v-if="aiDraftPreset.keyUrl" class="link" @click="openProviderKeyPage">
                去 {{ aiDraftPreset.label }} 申请密钥 ↗
              </button>
            </div>
          </div>
        </div>
      </section>

      <!-- 账号同步 -->
      <section v-show="activeSettingsTab === 'account'" class="settings-view" aria-label="账号同步">
        <header class="view-head">
          <h1>账号同步</h1>
          <p>不登录也能背单词、用 AI 释义。登录只用于多设备之间同步学习进度。</p>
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
          <p>版本与安装信息。</p>
        </header>

        <div class="field-group">
          <div class="panel">
            <div class="inline-row">
              <div>
                <div class="version-big">{{ appVersion || '—' }}</div>
                <div class="about-stats">词库 v{{ seedVersion }} · {{ totalWords.toLocaleString() }} 词 · 词典 {{ dictCount.toLocaleString() }} 条</div>
              </div>
              <span class="status-pill">
                <span class="status-dot"></span>
                {{ isMobile ? 'Android 版' : updateStatus.kind === 'available' || updateStatus.kind === 'ready' ? '有新版本' : '已是最新版本' }}
              </span>
            </div>
            <div v-if="!isMobile" class="panel-actions">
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

        <div v-if="isMobile" class="danger-zone mobile-uninstall-note">
          <p>卸载请长按桌面图标选择“卸载”，或前往系统“设置 → 应用”中找到桌面词点。</p>
        </div>
        <div v-else class="danger-zone">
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
  <div v-else class="float-window" :class="{ 'mobile-learning-shell': isMobile }">
    <div
      class="card"
      :class="{ wide: isWide && !isMobile, mobile: isMobile }"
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
            v-if="isMobile"
            class="mobile-settings-trigger"
            title="设置"
            aria-label="打开设置"
            @click="focusSettingsTab('study')"
          >
            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
              <circle cx="12" cy="12" r="3" />
              <path d="M19.4 15a1.7 1.7 0 0 0 .34 1.88l.06.06-2.83 2.83-.06-.06A1.7 1.7 0 0 0 15 19.4a1.7 1.7 0 0 0-1 .6 1.7 1.7 0 0 0-.4 1.1V21H9.6v-.1A1.7 1.7 0 0 0 8.6 19.4a1.7 1.7 0 0 0-1.88.34l-.06.06-2.83-2.83.06-.06A1.7 1.7 0 0 0 4.6 15a1.7 1.7 0 0 0-.6-1 1.7 1.7 0 0 0-1.1-.4H3V9.6h.1A1.7 1.7 0 0 0 4.6 8.6a1.7 1.7 0 0 0-.34-1.88l-.06-.06 2.83-2.83.06.06A1.7 1.7 0 0 0 9 4.6a1.7 1.7 0 0 0 1-.6 1.7 1.7 0 0 0 .4-1.1V3h4v.1A1.7 1.7 0 0 0 15.4 4.6a1.7 1.7 0 0 0 1.88-.34l.06-.06 2.83 2.83-.06.06A1.7 1.7 0 0 0 19.4 9c.1.4.3.7.6 1 .3.3.7.4 1.1.4h.1v4h-.1a1.7 1.7 0 0 0-1.7.6z" />
            </svg>
          </button>
          <template v-else>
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
              title="账号设置"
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
          </template>
        </div>
      </div>

      <!-- 学习区 -->
      <template v-if="current">
        <div class="learning-layout" :class="{ 'has-definition': showDefinition }">
          <div class="word-stage" :key="current.id">
          <button
            v-if="index > 0"
            class="stage-nav stage-nav-prev"
            title="上一个词 (←)"
            aria-label="上一个词"
            @click="stepWord(-1)"
          >
            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
              <path d="m15 18-6-6 6-6" />
            </svg>
          </button>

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
            <div v-if="aiVisible && (aiText || aiLoading || aiError)" class="ai-bubble" :class="{ 'ai-bubble-error': aiError }">
              <span class="ai-label">AI 释义</span>
              <!-- 失败：说明原因 + 给一个能走下去的按钮，而不是甩报错 -->
              <div v-if="aiError" class="ai-error">
                <div class="ai-error-text">{{ aiError.message }}</div>
                <button v-if="aiError.code === 'not-configured'" class="ai-action" @click="goConfigureAi">
                  去配置
                </button>
                <button v-else-if="aiError.code === 'network' || aiError.code === 'unknown'" class="ai-action" @click="retryAi">
                  重试
                </button>
              </div>
              <div v-else class="ai-text" :class="{ 'ai-loading-dots': aiLoading && !aiText }">
                {{ aiLoading && !aiText ? '正在生成' : aiText }}
              </div>
            </div>
          </div>

          <button
            v-if="index < words.length - 1"
            class="stage-nav stage-nav-next"
            title="下一个词 (→)"
            aria-label="下一个词"
            @click="stepWord(1)"
          >
            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
              <path d="m9 18 6-6-6-6" />
            </svg>
          </button>
          </div>

          <GradeBar
            :show-definition="showDefinition"
            :ai-active="aiVisible && Boolean(aiText) && !aiLoading"
            :ai-loading="aiLoading"
            :show-search="showSearch"
            @speak="speak"
            @flip="flip"
            @ask-ai="askAi"
            @search="openSearch"
            @grade="grade"
          />
        </div>
      </template>

      <!-- 完成态：有下一步引导，不是死胡同 -->
      <div v-else class="done-state">
        <div class="done-icon">
          <svg width="28" height="28" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"><path d="m5 13 4 4L19 7"/></svg>
        </div>
        <div class="done-title">本轮完成</div>
        <div class="done-sub">已复习 {{ reviewedIds.size }} 个单词</div>
        <button :disabled="loadingMore" @click="loadMore">
          {{ loadingMore ? '加载中…' : '再学 10 个' }}
        </button>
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
          <li>点「查专业词」可搜索医学、法律、金融、经济、计算机术语，只查不背</li>
        </ul>
        <button class="primary-btn" @click="dismissGuide">知道了</button>
      </div>
    </div>

    <!-- 全局搜索面板：浮窗内叠加显示，覆盖整个透明窗口 -->
    <SearchPanel v-if="showSearch" @close="closeSearch" />
  </div>
</template>

<!-- 主界面样式见 src/app.css（由 main.ts 引入）：全局引入后对子组件同样生效 -->
