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
  aiExplainStream,
  AiError,
  type AiErrorCode,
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
import SearchPanel from './SearchPanel.vue';
import {
  currentVersion,
  checkForUpdate,
  downloadAndInstall,
  type UpdateStatus,
} from './updater';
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
const updateStatus = ref<UpdateStatus>({ kind: 'idle' });

/** 把更新状态转成一句人话 */
const updateMessage = computed(() => {
  const s = updateStatus.value;
  switch (s.kind) {
    case 'uptodate':
      return `已是最新版本（${s.version}）`;
    case 'available':
      return `发现新版本 ${s.version}${s.notes ? '：' + s.notes.slice(0, 120) : ''}`;
    case 'ready':
      return `更新 ${s.version} 已安装，正在重启…`;
    case 'error':
      return s.message;
    case 'unavailable':
      return s.message;
    default:
      return '';
  }
});

const updateMessageType = computed(() => {
  const k = updateStatus.value.kind;
  if (k === 'error') return 'error';
  if (k === 'uptodate' || k === 'ready') return 'ok';
  return 'info';
});

async function doCheckUpdate(): Promise<void> {
  await checkForUpdate((s) => {
    updateStatus.value = s;
  });
}

async function doInstallUpdate(): Promise<void> {
  await downloadAndInstall((s) => {
    updateStatus.value = s;
  });
}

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
const aiText = ref('');
const aiLoading = ref(false);
/**
 * AI 释义失败信息：带 code 是为了给出可执行的下一步
 * （未登录→去登录，服务端没配密钥→去配置，连不上→重试），
 * 而不是把 `TypeError: Failed to fetch` 直接甩给用户。
 */
const aiError = ref<{ code: AiErrorCode; message: string } | null>(null);

/** 服务端地址（设置页可改，供自建服务端的用户使用） */
const apiBaseDraft = ref('');
const serverCheck = ref<'idle' | 'checking' | 'ok' | 'fail'>('idle');

/** 浮窗置顶：默认开；关掉后卡片不再压住其他程序窗口 */
const pinned = ref(true);

/** 状态栏：面向用户的短句，不暴露设备 ID 等内部信息 */
const status = ref('准备中…');
const statusWarn = ref(false);
const statusDetail = ref('');

/** 设置/登录表单状态 */
const loginMode = ref<'password' | 'code'>('password');
const loginTarget = ref('');
const loginPassword = ref('');
const loginCode = ref('');
const codeSending = ref(false);
const codeCooldown = ref(0);
const loginUserId = ref<string | null>(null);
const accountLabel = ref('');
const isRegistering = ref(false);

/** 登录表单的第二个输入框：验证码 / 密码共用一个绑定值 */
const credentialValue = computed({
  get: () => (loginMode.value === 'code' ? loginCode.value : loginPassword.value),
  set: (v: string) => {
    if (loginMode.value === 'code') loginCode.value = v;
    else loginPassword.value = v;
  },
});

/** 托盘事件解绑函数 */
let unlisteners: UnlistenFn[] = [];
let codeTimer: number | undefined;
/** 命中矩形低频重报定时器（仅浮窗） */
let hitTimer: number | undefined;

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
      void checkForUpdate((s) => {
        updateStatus.value = s;
      }).catch(() => {});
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

    startAutoSync();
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

/** AI 释义（流式） */
async function askAi(): Promise<void> {
  if (!current.value || aiLoading.value) return;
  aiError.value = null;
  aiText.value = '';

  // AI 结果渲染在释义面板里：未展开时先展开，否则点了像没反应
  if (!showDefinition.value) {
    showDefinition.value = true;
    await nextTick();
    await reportHitRegions();
  }

  // AI 释义由服务端代理，未登录必然 401：先拦下来，直接给出「去登录」
  if (!loginUserId.value) {
    aiError.value = { code: 'unauthorized', message: 'AI 释义需要登录后才能使用' };
    return;
  }

  aiLoading.value = true;
  try {
    await aiExplainStream(
      current.value.word,
      (text) => (aiText.value += text),
      () => (aiLoading.value = false)
    );
  } catch (err) {
    aiLoading.value = false;
    const e = err instanceof AiError ? err : new AiError('unknown', String(err));
    aiError.value = { code: e.code, message: e.message };
    if (e.code === 'network') {
      status.value = '连不上服务端';
      statusWarn.value = true;
      statusDetail.value = `请确认 ${getApiBase()} 已启动`;
    }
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

/** 保存服务端地址并立即生效 */
async function saveApiBase(): Promise<void> {
  const before = getApiBase();
  const next = setApiBase(apiBaseDraft.value);
  apiBaseDraft.value = next;
  if (next !== before) await setSetting('api_base', next);
  serverCheck.value = 'idle';
  statusDetail.value = `服务端地址已保存：${next}`;
}

/** 检测服务端是否在线（只打 /health，不消耗 AI 配额） */
async function checkServer(): Promise<void> {
  serverCheck.value = 'checking';
  const ok = await pingServer();
  serverCheck.value = ok ? 'ok' : 'fail';
  statusDetail.value = ok
    ? `服务端在线：${getApiBase()}`
    : `连不上 ${getApiBase()}，请检查地址或确认服务端已启动`;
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
async function doSendCode(): Promise<void> {
  if (codeSending.value || codeCooldown.value > 0 || !loginTarget.value.trim()) return;
  codeSending.value = true;
  try {
    const isEmail = loginTarget.value.includes('@');
    await sendCode({
      target: loginTarget.value.trim(),
      channel: isEmail ? 'email' : 'sms',
      scene: isRegistering.value ? 'register' : 'login',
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

async function doLogin(): Promise<void> {
  try {
    const target = loginTarget.value.trim();
    const isEmail = target.includes('@');
    const base = {
      deviceId: (await getSyncMeta()).device_id,
      platform: 'windows' as const,
    };
    const identity = isEmail ? { email: target } : { phone: target };
    const credential =
      loginMode.value === 'code' ? { code: loginCode.value } : { password: loginPassword.value };

    const res = isRegistering.value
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
    statusDetail.value = `${isRegistering.value ? '注册' : '登录'}失败：${err}`;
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

/** 退出程序：二次确认，避免误触结束学习 */
async function quitApp(): Promise<void> {
  if (!window.confirm('确定要退出 DeskEnglish 吗？')) return;
  await invoke('quit_app');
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

    <section class="settings-section">
      <h3>账号与同步</h3>
      <!-- 已登录 -->
      <template v-if="loginUserId">
        <div class="account-chip">
          <div class="avatar">{{ accountLabel.slice(0, 1).toUpperCase() }}</div>
          <div class="info">
            <div class="name">{{ accountLabel }}</div>
            <div class="desc">已登录 · 多设备同步已开启</div>
          </div>
        </div>
        <button class="primary-btn" @click="doSync">立即同步</button>
        <button class="ghost-btn" @click="doLogout">退出登录</button>
      </template>
      <!-- 未登录：极简表单 -->
      <template v-else>
        <div class="auth-switch">
          <span>{{ isRegistering ? '还没有账号？' : '已有账号？' }}</span>
          <button @click="isRegistering = !isRegistering">
            {{ isRegistering ? '去登录' : '去注册' }}
          </button>
        </div>
        <input v-model="loginTarget" class="field" placeholder="手机号或邮箱" autocomplete="username" />
        <div class="code-row">
          <input
            v-model="credentialValue"
            class="field"
            :type="loginMode === 'code' ? 'text' : 'password'"
            :placeholder="loginMode === 'code' ? '验证码' : '密码'"
            :inputmode="loginMode === 'code' ? 'numeric' : 'text'"
            :maxlength="loginMode === 'code' ? 6 : undefined"
          />
          <button v-if="loginMode === 'code'" class="code-btn" :disabled="codeSending || codeCooldown > 0 || !loginTarget.trim()" @click="doSendCode">
            {{ codeCooldown > 0 ? `${codeCooldown}s` : '发送' }}
          </button>
        </div>
        <button class="primary-btn" @click="doLogin">{{ isRegistering ? '注册并登录' : '登录' }}</button>
        <button class="mode-link" @click="loginMode = loginMode === 'code' ? 'password' : 'code'">
          {{ loginMode === 'code' ? '改用密码登录' : '改用验证码登录' }}
        </button>
        <div class="overlay-note">未登录也能背单词；登录后可用同步与 AI 释义。</div>
      </template>
      <div v-if="statusDetail" class="overlay-status">{{ statusDetail }}</div>
    </section>

    <!-- AI 释义：云服务配置入口。密钥只在服务端，这里是客户端能改的全部 -->
    <section id="ai-settings" class="settings-section">
      <h3>AI 释义</h3>
      <p class="settings-line">
        AI 释义由服务端代理生成，模型密钥只保存在服务端，客户端不接触。
      </p>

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
        <button class="ghost-btn inline" :disabled="serverCheck === 'checking'" @click="checkServer">
          {{ serverCheck === 'checking' ? '检测中…' : '检测服务' }}
        </button>
      </div>
      <div v-if="serverCheck === 'ok'" class="ai-check ok">服务端在线</div>
      <div v-else-if="serverCheck === 'fail'" class="ai-check fail">连不上服务端，请确认地址或先启动服务端</div>

      <ul class="ai-steps">
        <li :class="{ done: !!loginUserId }">
          {{ loginUserId ? '已登录，AI 按账号限流' : '先在上面「账号与同步」登录：AI 接口需要登录态' }}
        </li>
        <li>服务端 <code>.env</code> 里填 DEEPSEEK_API_KEY，改完重启服务端</li>
        <li>点「检测服务」确认地址连通，再回单词卡点 AI 图标</li>
      </ul>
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
    </section>

    <section class="settings-section">
      <h3>窗口</h3>
      <div class="window-actions">
        <button class="ghost-btn" @click="hideWindow">关闭设置窗口</button>
        <button class="ghost-btn danger" @click="quitApp">退出程序</button>
      </div>
      <div class="tray-hint">单词卡隐藏后，点任务栏右下角托盘图标或按 Ctrl+Shift+D 恢复</div>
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

        <!-- 工具行：次要操作降级为图标 -->
        <div class="tool-row">
          <button class="icon-btn" @click="speak" title="发音 (S)">
            <svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M11 5 6 9H2v6h4l5 4V5z"/><path d="M15.5 8.5a5 5 0 0 1 0 7"/><path d="M19 5a9 9 0 0 1 0 14"/></svg>
          </button>
          <button class="icon-btn" :class="{ 'is-active': showDefinition }" @click="flip" :title="showDefinition ? '隐藏释义 (空格)' : '显示释义 (空格)'">
            <svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M2 12s3.5-7 10-7 10 7 10 7-3.5 7-10 7-10-7-10-7z"/><circle cx="12" cy="12" r="3"/></svg>
          </button>
          <button class="icon-btn" :class="{ 'is-active': aiText && !aiLoading }" @click="askAi" :disabled="aiLoading" title="AI 释义（服务端生成）">
            <!-- 星火/闪光 = AI 生成的通用符号；原先是单颗星星，容易被当成「收藏」 -->
            <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"><path d="M11.5 3.5 13 8.6l5.1 1.5L13 11.6 11.5 16.7 10 11.6 4.9 10.1 10 8.6 11.5 3.5Z"/><path d="M18.5 15.5l.7 2 2 .7-2 .7-.7 2-.7-2-2-.7 2-.7.7-2Z"/><path d="M6 3.5l.5 1.5 1.5.5-1.5.5L6 7.5l-.5-1.5L4 5.5l1.5-.5L6 3.5Z"/></svg>
          </button>
          <button class="icon-btn" :class="{ 'is-active': showSearch }" @click="openSearch" title="搜词 (Ctrl+F)">
            <svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><circle cx="11" cy="11" r="7"/><path d="m20 20-3.5-3.5"/></svg>
          </button>
          <span class="spacer" />
          <span class="shortcut-hint" v-if="showDefinition">按 1 2 3 4 评分</span>
          <span class="shortcut-hint" v-else>Ctrl+F 搜词</span>
        </div>

        <!-- 评分：主操作，色彩编码 -->
        <div v-if="showDefinition" class="grade-row">
          <button class="grade-btn again" @click="grade(1)"><span class="key">1</span>重来</button>
          <button class="grade-btn hard" @click="grade(2)"><span class="key">2</span>困难</button>
          <button class="grade-btn good" @click="grade(3)"><span class="key">3</span>良好</button>
          <button class="grade-btn easy" @click="grade(4)"><span class="key">4</span>简单</button>
        </div>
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

        <template v-if="loginUserId">
          <div class="account-chip">
            <div class="avatar">{{ accountLabel.slice(0, 1).toUpperCase() }}</div>
            <div class="info">
              <div class="name">{{ accountLabel }}</div>
              <div class="desc">已登录 · 多设备同步已开启</div>
            </div>
          </div>
          <button class="primary-btn" @click="doSync">立即同步</button>
          <button class="ghost-btn" @click="doLogout">退出登录</button>
        </template>

        <template v-else>
          <div class="auth-switch">
            <span>{{ isRegistering ? '还没有账号？' : '已有账号？' }}</span>
            <button @click="isRegistering = !isRegistering">
              {{ isRegistering ? '去登录' : '去注册' }}
            </button>
          </div>
          <input v-model="loginTarget" class="field" placeholder="手机号或邮箱" autocomplete="username" />
          <div class="code-row">
            <input
              v-model="credentialValue"
              class="field"
              :type="loginMode === 'code' ? 'text' : 'password'"
              :placeholder="loginMode === 'code' ? '验证码' : '密码'"
              :inputmode="loginMode === 'code' ? 'numeric' : 'text'"
              :maxlength="loginMode === 'code' ? 6 : undefined"
            />
            <button v-if="loginMode === 'code'" class="code-btn" :disabled="codeSending || codeCooldown > 0 || !loginTarget.trim()" @click="doSendCode">
              {{ codeCooldown > 0 ? `${codeCooldown}s` : '发送' }}
            </button>
          </div>
          <button class="primary-btn" @click="doLogin">{{ isRegistering ? '注册并登录' : '登录' }}</button>
          <button class="mode-link" @click="loginMode = loginMode === 'code' ? 'password' : 'code'">
            {{ loginMode === 'code' ? '改用密码登录' : '改用验证码登录' }}
          </button>
          <div class="overlay-note">未登录也能背单词；登录后可用同步与 AI 释义。</div>
        </template>

        <div v-if="statusDetail" class="overlay-status">{{ statusDetail }}</div>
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

.ai-check {
  margin-top: 8px;
  font-size: 13px;
}

.ai-check.ok {
  color: #047857;
}

.ai-check.fail {
  color: #b91c1c;
}

.ai-steps {
  margin: 12px 0 0;
  padding-left: 18px;
  font-size: 13px;
  line-height: 1.7;
  color: #6b7280;
}

.ai-steps li.done {
  color: #047857;
}

.ai-steps code {
  padding: 1px 4px;
  background: #eef2ff;
  border-radius: 4px;
  color: #4338ca;
  font-size: 12px;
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

/* 账号相关 */
.account-chip {
  display: flex;
  align-items: center;
  gap: 12px;
  padding: 12px;
  background: white;
  border-radius: 8px;
  margin-bottom: 12px;
}

.avatar {
  width: 40px;
  height: 40px;
  border-radius: 50%;
  background: #4f46e5;
  color: white;
  display: flex;
  align-items: center;
  justify-content: center;
  font-weight: 600;
  font-size: 18px;
}

.info .name {
  font-weight: 600;
  color: #1f2937;
}

.info .desc {
  font-size: 13px;
  color: #6b7280;
}

.auth-switch {
  display: flex;
  justify-content: space-between;
  align-items: center;
  margin-bottom: 12px;
  font-size: 14px;
  color: #6b7280;
}

.auth-switch button {
  background: none;
  border: none;
  color: #4f46e5;
  cursor: pointer;
  font-size: 14px;
}

.field {
  width: 100%;
  padding: 10px 12px;
  border: 1px solid #d1d5db;
  border-radius: 6px;
  margin-bottom: 12px;
  font-size: 14px;
}

.code-row {
  display: flex;
  gap: 8px;
}

.code-row .field {
  flex: 1;
  margin-bottom: 0;
}

.code-btn {
  padding: 10px 16px;
  background: #4f46e5;
  color: white;
  border: none;
  border-radius: 6px;
  cursor: pointer;
  font-size: 14px;
  white-space: nowrap;
}

.code-btn:disabled {
  opacity: 0.5;
  cursor: not-allowed;
}

.primary-btn {
  width: 100%;
  padding: 12px;
  background: #4f46e5;
  color: white;
  border: none;
  border-radius: 8px;
  font-size: 15px;
  font-weight: 600;
  cursor: pointer;
  margin-top: 12px;
  transition: background 0.2s;
}

.primary-btn:hover {
  background: #4338ca;
}

.ghost-btn {
  width: 100%;
  padding: 10px;
  background: transparent;
  border: 1px solid #d1d5db;
  border-radius: 8px;
  font-size: 14px;
  cursor: pointer;
  margin-top: 8px;
  transition: all 0.2s;
}

.ghost-btn:hover {
  background: #f3f4f6;
  border-color: #9ca3af;
}

.ghost-btn.danger {
  color: #dc2626;
  border-color: #fca5a5;
}

.ghost-btn.danger:hover {
  background: #fef2f2;
}

.mode-link {
  display: block;
  width: 100%;
  padding: 8px;
  background: none;
  border: none;
  color: #4f46e5;
  font-size: 13px;
  cursor: pointer;
  margin-top: 8px;
}

.overlay-note {
  margin-top: 12px;
  padding: 10px;
  background: #eff6ff;
  border-left: 3px solid #3b82f6;
  font-size: 13px;
  color: #1e40af;
  border-radius: 4px;
}

.overlay-status {
  margin-top: 12px;
  padding: 10px;
  background: #fef3c7;
  border-left: 3px solid #f59e0b;
  font-size: 13px;
  color: #92400e;
  border-radius: 4px;
}

.window-actions {
  display: flex;
  gap: 8px;
}

.window-actions .ghost-btn {
  flex: 1;
  margin-top: 0;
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
