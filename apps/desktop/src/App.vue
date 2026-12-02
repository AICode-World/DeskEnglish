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

/** 卡片内浮层：词库切换 / 账号与同步 / 首次引导 */
const showBooks = ref(false);
const showAccount = ref(false);
const showGuide = ref(false);

type OverlayName = 'books' | 'account';

function openOverlay(name: OverlayName): void {
  showGuide.value = false;
  if (name === 'books') {
    showBooks.value = true;
    void loadAllBookStats();
  } else {
    showAccount.value = true;
  }
  // 浮层上的按钮同样需要命中区：临时关闭穿透
  if (!isSettingsWindow) void invoke('set_clickthrough', { on: false }).catch(() => {});
}

function closeOverlay(name: OverlayName): void {
  if (name === 'books') showBooks.value = false;
  else showAccount.value = false;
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
    if (patch.detail !== undefined) statusDetail.value = patch.detail;
  },
});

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

    // 设置窗口是普通窗口：不启动穿透、不抢焦点、不做自动同步
    if (isSettingsWindow) {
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
    statusDetail.value = `本地数据加载失败：${err instanceof Error ? err.message : String(err)}`;
    console.error('[DeskEnglish] 初始化失败:', err);
  }
});

onBeforeUnmount(() => {
  unlisteners.forEach((fn) => fn());
  window.removeEventListener('resize', reportHitRegions);
  window.removeEventListener('keydown', onKeydown);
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
    showSearch.value || showBooks.value || showAccount.value || showGuide.value;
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
  statusDetail.value = `已切换到${getBookName(tag)}`;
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
  return names[tag] || tag;
}

/** 更新每日学习目标 */
async function updateDailyGoal(goal: number) {
  await setDailyGoal(goal);
  batchSize.value = goal;
  await loadWords(); // 重新加载以应用新目标
  statusDetail.value = `每日目标已更新为 ${goal} 词`;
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
    statusDetail.value = String(err);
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
      statusDetail.value = '';
    }
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    status.value = '发音失败';
    statusWarn.value = true;
    statusDetail.value = `系统语音出错：${detail}`;
    console.error('[DeskEnglish] TTS 失败:', err);
  }
}

/** 浮窗里点「去配置」：打开设置窗口的 AI 区块 */
async function goConfigureAi(): Promise<void> {
  if (isSettingsWindow) {
    document.getElementById('ai-settings')?.scrollIntoView({ behavior: 'smooth', block: 'center' });
    return;
  }
  await openSettingsWindow();
}

/** AI 区点「去登录」：滚到上面「账号与同步」区块 */
async function openAccountTab(): Promise<void> {
  document.getElementById('account-settings')?.scrollIntoView({ behavior: 'smooth', block: 'center' });
}

/** 保存服务端地址并立即生效 */
async function saveApiBase(): Promise<void> {
  const before = getApiBase();
  const next = setApiBase(apiBaseDraft.value);
  apiBaseDraft.value = next;
  if (next !== before) await setSetting('api_base', next);
  serverCheck.value = 'idle';
  statusDetail.value = '服务端地址已保存';
}

/** 检测服务端是否在线（只打 /health，不消耗 AI 配额） */
async function checkServer(): Promise<void> {
  serverCheck.value = 'checking';
  const ok = await pingServer();
  serverCheck.value = ok ? 'ok' : 'fail';
  statusDetail.value = ok ? '服务端连接正常' : '暂时连不上服务端，请稍后再试';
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
    statusDetail.value = `上行 ${result.accepted} 条，更新 ${result.changed} 个词`;
    await loadWords();
  } catch (err) {
    status.value = '同步失败，点设置重试';
    statusWarn.value = true;
    statusDetail.value = String(err);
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
    statusDetail.value = '验证码已发送，5 分钟内有效';
    codeCooldown.value = 60;
    codeTimer = window.setInterval(() => {
      codeCooldown.value -= 1;
      if (codeCooldown.value <= 0 && codeTimer) window.clearInterval(codeTimer);
    }, 1000);
  } catch (err) {
    statusDetail.value = `发送失败：${err}`;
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
    await runSync().catch(() => {});
    await loadWords();
  } catch (err) {
    statusDetail.value = `${payload.registering ? '注册' : '登录'}失败：${err}`;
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
  statusDetail.value = '';
  void loadWords();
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

/**
 * 卸载：交给系统卸载程序完成（结束进程、删除文件、清注册表）。
 * 先说明会保留什么，再二次确认——用户点「卸载」通常是真想卸载，
 * 但也不该一点就无声消失，得让他知道学习记录的去向。
 */
async function uninstallApp(): Promise<void> {
  const ok = window.confirm(
    '确定要卸载桌面词点吗？\n\n卸载后程序文件会被删除，本地学习记录也会一并清除。'
  );
  if (!ok) return;
  try {
    await invoke('uninstall_app');
  } catch (err) {
    window.alert(`无法自动启动卸载程序：\n${String(err)}\n\n可到系统「设置 → 应用 → 已安装的应用」中卸载「桌面词点」。`);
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
  <!-- ===== 设置窗口：普通窗口，有系统边框，可正常点击/移动/关闭 ===== -->
  <div v-if="isSettingsWindow" class="settings-page">
    <header class="settings-header">
      <div class="header-row">
        <div>
          <h2>账号与设置</h2>
          <span class="settings-sub">DeskEnglish · 桌面背单词</span>
        </div>
      </div>
    </header>

    <section class="settings-section">
      <h3>学习进度</h3>
      <p class="settings-line">本轮 {{ words.length }} 词 · 已复习 {{ index }} 词</p>
      <button class="ghost-btn" @click="restartRound">重新开始本轮</button>
    </section>

    <section class="settings-section">
      <h3>学习计划</h3>
      <div class="goal-selector">
        <span class="goal-label">每日新词：</span>
        <div class="goal-options">
          <button 
            v-for="g in dailyGoals" 
            :key="g"
            :class="['goal-btn', { active: batchSize === g }]"
            @click="updateDailyGoal(g)"
          >
            {{ g }}
          </button>
        </div>
      </div>
    </section>

    <section class="settings-section">
      <h3>词库选择</h3>
      <div class="book-grid">
        <button 
          v-for="book in availableBooks" 
          :key="book"
          :class="['book-card', { active: currentBook === book }]"
          @click="switchBook(book)"
        >
          <div class="book-name">{{ getBookName(book) }}</div>
          <div class="book-count">{{ bookStats[book]?.total || '—' }} 词</div>
        </button>
      </div>
      <div class="book-hint">提示：点击词库卡片即可切换，学习进度独立计算</div>
    </section>

    <section id="account-settings" class="settings-section">
      <h3>账号与同步</h3>
      <AuthPanel
        :user-id="loginUserId"
        :account-label="accountLabel"
        :status-detail="statusDetail"
        :code-login-enabled="codeLoginEnabled"
        :code-sending="codeSending"
        :code-cooldown="codeCooldown"
        @send-code="doSendCode"
        @login="doLogin"
        @logout="doLogout"
        @sync="doSync"
      />
    </section>

    <!-- AI 释义：给用户看状态，不给用户看运维细节 -->
    <section id="ai-settings" class="settings-section">
      <h3>AI 释义</h3>
      <p class="settings-line">
        在单词卡上点 AI 图标，就能看到这个词的中文解释和例句。
      </p>

      <div class="ai-status-row">
        <span class="ai-status-label">当前状态</span>
        <span class="ai-status-value" :class="{ muted: !loginUserId && !aiConfig }">{{ aiStateText }}</span>
        <button
          v-if="!aiConfig"
          class="ghost-btn inline"
          :disabled="serverCheck === 'checking'"
          @click="checkServer"
        >
          {{ serverCheck === 'checking' ? '检测中…' : '重新检测' }}
        </button>
      </div>

      <button v-if="!loginUserId && !aiConfig" class="mode-link" @click="openAccountTab">
        去登录以使用服务端额度
      </button>

      <!-- 自带密钥：不想登录、或想用自己的模型时走这条 -->
      <div class="ai-config">
        <p class="settings-line muted">
          也可以直接填自己的模型密钥：AI 释义由你的账号直接请求厂商，不经过本项目的服务端。
        </p>

        <label class="settings-label" for="ai-provider">模型服务商</label>
        <select id="ai-provider" v-model="aiDraftProvider" class="field" @change="onAiProviderChange">
          <option v-for="p in AI_PROVIDERS" :key="p.id" :value="p.id">{{ p.label }}</option>
        </select>
        <p class="settings-line muted">{{ aiDraftPreset.hint }}</p>

        <label class="settings-label" for="ai-key">API Key</label>
        <div class="api-base-row">
          <input
            id="ai-key"
            v-model="aiDraftKey"
            class="field"
            :type="aiShowKey ? 'text' : 'password'"
            placeholder="粘贴厂商控制台生成的密钥"
            autocomplete="off"
            spellcheck="false"
          />
          <button class="ghost-btn inline" @click="aiShowKey = !aiShowKey">
            {{ aiShowKey ? '隐藏' : '显示' }}
          </button>
        </div>

        <template v-if="aiDraftProvider === 'custom'">
          <label class="settings-label" for="ai-base">接口地址</label>
          <input
            id="ai-base"
            v-model="aiDraftBase"
            class="field"
            placeholder="https://api.example.com/v1"
            spellcheck="false"
          />
        </template>

        <label class="settings-label" for="ai-model">模型名</label>
        <input
          id="ai-model"
          v-model="aiDraftModel"
          class="field"
          placeholder="如 deepseek-chat / qwen-plus"
          spellcheck="false"
        />

        <div class="ai-config-actions">
          <button class="primary-btn" @click="saveAiForm">保存配置</button>
          <button v-if="aiDraftPreset.keyUrl" class="mode-link" @click="openProviderKeyPage">
            去 {{ aiDraftPreset.label }} 申请密钥
          </button>
          <button v-if="aiConfig" class="mode-link" @click="removeAiForm">清除本机密钥</button>
        </div>

        <p class="settings-line muted">
          密钥只存在本机数据库，不上传服务端，也不参与同步。
        </p>
      </div>

      <!-- 自建服务端等少数场景才需要改地址，默认收起 -->
      <details class="settings-advanced">
        <summary>高级设置</summary>
        <label class="settings-label" for="api-base">服务端地址</label>
        <div class="api-base-row">
          <input
            id="api-base"
            v-model="apiBaseDraft"
            class="field"
            placeholder="http://localhost:8787"
            spellcheck="false"
            @keyup.enter="saveApiBase"
          />
          <button class="ghost-btn inline" @click="saveApiBase">保存</button>
        </div>
      </details>
    </section>

    <section class="settings-section">
      <h3>版本与更新</h3>
      <p class="settings-line">
        当前版本 <b>{{ appVersion || '—' }}</b>
        <span class="muted"> · 词库 v{{ seedVersion }}</span>
      </p>
      <p class="settings-line muted">
        {{ totalWords.toLocaleString() }} 词 · 词典 {{ dictCount.toLocaleString() }} 条
      </p>

      <div class="update-row">
        <button
          class="ghost-btn"
          :disabled="updateStatus.kind === 'checking' || updateStatus.kind === 'downloading'"
          @click="doCheckUpdate"
        >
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
          class="primary-btn update-install"
          @click="doInstallUpdate"
        >
          {{ updateStatus.kind === 'ready' ? '正在重启…' : `更新到 ${updateStatus.version}` }}
        </button>
      </div>

      <div v-if="updateMessage" class="update-msg" :class="updateMessageType">
        {{ updateMessage }}
      </div>

      <div class="tray-hint">
        更新会原地替换程序文件，学习记录不受影响，无需卸载重装
      </div>

      <div class="uninstall-row">
        <button class="link-danger" @click="uninstallApp">卸载桌面词点</button>
      </div>
    </section>

  </div>

  <!-- ===== 浮窗：置顶、可穿透、可拖拽 ===== -->
  <div v-else class="float-window">
    <div class="card" ref="cardRef">
      <!-- 顶部进度 + 拖动条 -->
      <div class="progress-track"><div class="progress-fill" :style="{ width: progress + '%' }" /></div>
      <div class="drag-handle" @pointerdown="startWindowDrag">
        <span class="counter">{{ current ? `${index + 1} / ${words.length}` : `0 / ${words.length}` }}</span>
        <div class="handle-actions">
          <button
            class="icon-btn-mini"
            :class="{ 'is-active': showAccount }"
            @click="openOverlay('account')"
            title="登录 / 注册 / 同步"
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
                <button v-if="aiError.code === 'unauthorized'" class="ai-action" @click="openOverlay('account')">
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

    <!-- 账号与同步浮层：入口就在卡片右上角，不必再进设置窗口 -->
    <div v-if="showAccount" class="panel-overlay" @click.self="closeOverlay('account')">
      <div class="panel-card account-card">
        <div class="panel-head">
          <span>账号与同步</span>
          <button class="panel-close" title="关闭" @click="closeOverlay('account')">×</button>
        </div>

        <AuthPanel
          :user-id="loginUserId"
          :account-label="accountLabel"
          :status-detail="statusDetail"
          :code-login-enabled="codeLoginEnabled"
          :code-sending="codeSending"
          :code-cooldown="codeCooldown"
          @send-code="doSendCode"
          @login="doLogin"
          @logout="doLogout"
          @sync="doSync"
        />
        <button class="panel-settings-link" @click="openSettingsWindow">打开完整设置窗口</button>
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
/* ===== 设置窗口样式 ===== */
.settings-page {
  max-width: 600px;
  margin: 0 auto;
  padding: 24px;
  background: white;
  /* 全局 html/body 是 overflow:hidden（浮窗不能滚），
     设置页必须自己撑出滚动条，否则下面的分区永远看不到 */
  height: 100vh;
  box-sizing: border-box;
  overflow-y: auto;
}

.settings-header {
  margin-bottom: 24px;
  border-bottom: 2px solid #e5e7eb;
  padding-bottom: 16px;
}

.settings-header h2 {
  margin: 0 0 4px 0;
  color: #1f2937;
}

.header-row {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 12px;
}

.settings-sub {
  font-size: 14px;
  color: #6b7280;
}

/* AI 释义配置 */
.settings-label {
  display: block;
  margin: 12px 0 6px;
  font-size: 13px;
  font-weight: 500;
  color: #4b5563;
}

.api-base-row {
  display: flex;
  gap: 8px;
  align-items: center;
}

.api-base-row .field {
  flex: 1;
  margin-bottom: 0;
}

.ghost-btn.inline {
  width: auto;
  margin-top: 0;
  padding: 9px 14px;
  white-space: nowrap;
}

/* AI 状态行：一眼看清「能不能用」，而不是让用户自己对照检查项 */
.ai-status-row {
  display: flex;
  align-items: center;
  gap: 10px;
  margin-top: 12px;
  font-size: 13px;
}

.ai-status-label {
  color: #6b7280;
}

.ai-status-value {
  color: #047857;
  font-weight: 600;
}

.ai-status-value.muted {
  color: #9ca3af;
  font-weight: 400;
}

/* 自带密钥配置：与上方状态区分开，避免误以为是运维设置 */
.ai-config {
  margin-top: 16px;
  padding-top: 12px;
  border-top: 1px dashed #e5e7eb;
}

.ai-config .settings-label {
  margin-top: 8px;
}

.ai-config-actions {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 8px 16px;
  margin: 4px 0 12px;
}

/* 高级设置折叠：默认收起，不打扰普通用户 */
.settings-advanced {
  margin-top: 16px;
  padding-top: 12px;
  border-top: 1px dashed #e5e7eb;
}

.settings-advanced summary {
  color: #6b7280;
  font-size: 12px;
  cursor: pointer;
  user-select: none;
}

.settings-advanced summary:hover {
  color: #4f46e5;
}

.settings-advanced .settings-label {
  margin-top: 12px;
}

.settings-section {
  margin-bottom: 32px;
  padding: 20px;
  background: #f9fafb;
  border-radius: 12px;
}

.settings-section h3 {
  margin: 0 0 16px 0;
  color: #374151;
  font-size: 16px;
}

.settings-line {
  margin: 8px 0;
  color: #4b5563;
}

/* 每日目标选择器 */
.goal-selector {
  margin-top: 12px;
}

.goal-label {
  display: block;
  margin-bottom: 8px;
  color: #4b5563;
  font-weight: 500;
}

.goal-options {
  display: flex;
  gap: 8px;
  flex-wrap: wrap;
}

.goal-btn {
  padding: 8px 20px;
  border: 2px solid #e5e7eb;
  border-radius: 8px;
  background: white;
  cursor: pointer;
  font-size: 15px;
  font-weight: 500;
  transition: all 0.2s;
}

.goal-btn:hover {
  border-color: #4f46e5;
  transform: translateY(-1px);
}

.goal-btn.active {
  background: #4f46e5;
  color: white;
  border-color: #4f46e5;
}

/* 词库网格 */
.book-grid {
  display: grid;
  grid-template-columns: repeat(auto-fill, minmax(140px, 1fr));
  gap: 12px;
  margin-top: 12px;
}

.book-card {
  padding: 16px 12px;
  border: 2px solid #e5e7eb;
  border-radius: 10px;
  text-align: center;
  cursor: pointer;
  transition: all 0.2s;
  background: white;
}

.book-card:hover {
  border-color: #4f46e5;
  transform: translateY(-2px);
  box-shadow: 0 4px 12px rgba(79, 70, 229, 0.15);
}

.book-card.active {
  border-color: #4f46e5;
  background: #eef2ff;
  box-shadow: 0 2px 8px rgba(79, 70, 229, 0.2);
}

.book-name {
  font-weight: 600;
  margin-bottom: 6px;
  color: #1f2937;
  font-size: 14px;
}

.book-count {
  font-size: 12px;
  color: #6b7280;
}

.book-hint {
  margin-top: 12px;
  font-size: 13px;
  color: #6b7280;
  font-style: italic;
}

/* 卸载：低干扰的文字按钮，避免和日常操作抢注意力 */
.uninstall-row {
  margin-top: 14px;
}

.link-danger {
  padding: 0;
  border: none;
  background: none;
  color: #9ca3af;
  font-size: 12px;
  cursor: pointer;
}

.link-danger:hover {
  color: #dc2626;
  text-decoration: underline;
}

.tray-hint {
  margin-top: 12px;
  font-size: 13px;
  color: #6b7280;
  font-style: italic;
}

/* 版本与更新 */
.muted {
  color: #9ca3af;
  font-size: 13px;
}

.update-row {
  display: flex;
  gap: 8px;
  margin-top: 12px;
  flex-wrap: wrap;
}

.update-row .ghost-btn {
  margin-top: 0;
  width: auto;
  padding: 9px 18px;
}

.update-install {
  margin-top: 0;
  width: auto;
  padding: 9px 18px;
  flex: 0 0 auto;
}

.update-msg {
  margin-top: 12px;
  padding: 9px 12px;
  border-radius: 6px;
  font-size: 13px;
  line-height: 1.5;
}

.update-msg.info {
  background: #eff6ff;
  border-left: 3px solid #3b82f6;
  color: #1e40af;
}

.update-msg.ok {
  background: #ecfdf5;
  border-left: 3px solid #10b981;
  color: #047857;
}

.update-msg.error {
  background: #fef2f2;
  border-left: 3px solid #dc2626;
  color: #b91c1c;
}

.status-text {
  flex: 1;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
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
  border-color: #4f46e5;
  color: #4f46e5;
  background: #eef2ff;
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

.account-card {
  overflow-y: auto;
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

.book-row:hover {
  border-color: #4f46e5;
  color: #4f46e5;
  background: #eef2ff;
}

.book-row.active {
  border-color: #4f46e5;
  color: #4f46e5;
  background: #eef2ff;
  font-weight: 600;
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

.panel-settings-link {
  width: 100%;
  margin-top: 10px;
  padding: 8px;
  border: none;
  background: none;
  color: #4f46e5;
  font-size: 12px;
  cursor: pointer;
}

.panel-settings-link:hover {
  text-decoration: underline;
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
</style>
