import { computed, ref } from 'vue';
import { openUrl } from '@tauri-apps/plugin-opener';
import { AiError, type AiErrorCode } from '../api';
import { aiExplainDirect } from '../ai-direct';
import {
  AI_PROVIDERS,
  getPreset,
  loadAiConfig,
  saveAiConfig,
  clearAiConfig,
  type AiDirectProviderId,
  type AiLocalConfig,
} from '../ai-config';

/**
 * AI 释义：用户自带密钥，客户端直接请求厂商。
 *
 * 不经过本项目服务端，也不需要登录：AI 能不能用只取决于
 * 本机是否配置了密钥；登录与否只影响多设备同步。
 *
 * 模块与主界面保持单向依赖：主界面传入取词与提示的回调，
 * 本模块不直接读写主界面的状态，避免形成双向耦合。
 */
export interface AiExplainDeps {
  /** 当前卡片上的单词；没有卡片时返回 null */
  currentWord: () => string | null;
  /** 释义面板默认收起，出结果前要先展开，否则用户点了像没反应 */
  openPanel: () => Promise<void>;
  /** AI 气泡和释义面板是否同时可见，用于实现再次点击关闭 */
  isAiPanelVisible: () => boolean;
  /** 状态栏提示（浮窗用），字段缺省表示该项保持不变 */
  notify: (patch: { message?: string; detail?: string; warn?: boolean }) => void;
}

export function useAiExplain(deps: AiExplainDeps) {
  const aiText = ref('');
  const aiLoading = ref(false);
  const aiVisible = ref(false);
  let requestSeq = 0;
  /**
   * 失败信息带 code，是为了给出可执行的下一步
   * （未配置 → 去设置，密钥无效 → 检查配置，连不上 → 重试），
   * 而不是把 `TypeError: Failed to fetch` 直接甩给用户。
   */
  const aiError = ref<{ code: AiErrorCode; message: string } | null>(null);

  /** 用户自带的模型配置：配置好即可用，与登录无关 */
  const aiConfig = ref<AiLocalConfig | null>(null);

  /** 设置页表单草稿：改完点保存才落库，避免边输入边写盘 */
  const aiDraftProvider = ref<AiDirectProviderId>('deepseek');
  const aiDraftKey = ref('');
  const aiDraftBase = ref(AI_PROVIDERS[0].baseUrl);
  const aiDraftModel = ref(AI_PROVIDERS[0].model);
  const aiShowKey = ref(false);

  /** 当前选中的服务商预设：拿到默认模型、申请密钥的地址和说明 */
  const aiDraftPreset = computed(() => getPreset(aiDraftProvider.value));

  /** 读取本机保存的配置并回填表单 */
  async function loadSavedConfig(): Promise<void> {
    try {
      aiConfig.value = await loadAiConfig();
    } catch (err) {
      aiConfig.value = null;
      deps.notify({
        message: '安全存储暂时不可用，请重新配置 AI 密钥',
        warn: true,
      });
      console.warn('[DeskEnglish] 读取 AI 安全配置失败:', err);
    }
    syncAiDraft(aiConfig.value);
  }

  /** 把已保存的配置回填到表单 */
  function syncAiDraft(config: AiLocalConfig | null): void {
    if (config) {
      aiDraftProvider.value = config.provider;
      aiDraftKey.value = config.apiKey;
      aiDraftBase.value = config.baseUrl;
      aiDraftModel.value = config.model;
      return;
    }
    const preset = getPreset(aiDraftProvider.value);
    aiDraftKey.value = '';
    aiDraftBase.value = preset.baseUrl;
    aiDraftModel.value = preset.model;
  }

  /** 切换服务商：把接口地址和模型名换成该家的默认值 */
  function onAiProviderChange(): void {
    aiDraftBase.value = aiDraftPreset.value.baseUrl;
    aiDraftModel.value = aiDraftPreset.value.model;
    // 不同厂商的 Key 不通用；切换后必须重新填写，避免把旧厂商 Key 发给新厂商。
    aiDraftKey.value = '';
    aiShowKey.value = false;
  }

  function selectAiProvider(provider: AiDirectProviderId): void {
    if (provider === aiDraftProvider.value) return;
    aiDraftProvider.value = provider;
    onAiProviderChange();
  }

  /**
   * 保存本机密钥，返回 null 表示成功，否则为可直接展示的中文错误。
   * 提示同时写入浮窗状态栏（notify），设置页用返回值做就地反馈。
   */
  async function saveAiForm(): Promise<string | null> {
    const apiKey = aiDraftKey.value.trim();
    const baseUrl = aiDraftBase.value.trim();
    const model = aiDraftModel.value.trim();
    if (!apiKey) {
      deps.notify({ message: '请先填 API Key', warn: true });
      return '请先填 API Key';
    }
    if (!baseUrl) {
      deps.notify({ message: '请填接口地址', warn: true });
      return '请填接口地址';
    }
    if (!model) {
      deps.notify({ message: '请填模型名', warn: true });
      return '请填模型名';
    }

    const config: AiLocalConfig = {
      provider: aiDraftProvider.value,
      apiKey,
      baseUrl,
      model,
      protocol: aiDraftPreset.value.protocol,
    };
    try {
      await saveAiConfig(config);
    } catch (err) {
      const detail = err instanceof Error ? err.message : String(err);
      deps.notify({ message: 'AI 配置保存失败', warn: true });
      return `保存失败：${detail}`;
    }
    aiConfig.value = config;
    aiShowKey.value = false;
    deps.notify({
      message: 'AI 配置已保存',
      warn: false,
      detail: `AI 释义将直连 ${aiDraftPreset.value.label}`,
    });
    return null;
  }

  /** 清除本机密钥 */
  async function removeAiForm(): Promise<void> {
    await clearAiConfig();
    aiConfig.value = null;
    resetAiView();
    syncAiDraft(null);
    deps.notify({
      message: '已清除本机密钥',
      warn: false,
      detail: '配置 AI 释义前，点 AI 图标会提示去设置',
    });
  }

  /** 在系统浏览器打开厂商的取密钥页面 */
  async function openProviderKeyPage(): Promise<void> {
    const url = aiDraftPreset.value.keyUrl;
    if (!url) return;
    try {
      await openUrl(url);
    } catch {
      // 系统策略可能拦截外链，退化成让用户自己复制地址
      deps.notify({ detail: `请手动打开：${url}` });
    }
  }

  /** 清理 AI 气泡，但不关闭单词释义本身。 */
  function resetAiView(): void {
    requestSeq += 1;
    aiVisible.value = false;
    aiText.value = '';
    aiLoading.value = false;
    aiError.value = null;
  }

  /** 真正发起请求；重试按钮也调用这里。 */
  async function requestAi(): Promise<void> {
    const word = deps.currentWord();
    if (!word || aiLoading.value) return;

    const seq = ++requestSeq;
    aiError.value = null;
    aiText.value = '';
    aiVisible.value = true;
    await deps.openPanel();

    let config = aiConfig.value;
    // 设置窗口和浮窗是两个 WebView；即使事件尚未到达，点击时也再读一次持久化配置。
    if (!config) {
      await loadSavedConfig();
      config = aiConfig.value;
    }
    if (!config) {
      aiError.value = {
        code: 'not-configured',
        message: '还没配置 AI 模型：在设置 · AI 释义里填一个你自己的密钥即可使用',
      };
      return;
    }

    const onChunk = (text: string): void => {
      if (seq === requestSeq && aiVisible.value) aiText.value += text;
    };
    const onDone = (): void => {
      if (seq === requestSeq) aiLoading.value = false;
    };

    aiLoading.value = true;
    try {
      await aiExplainDirect(word, config, onChunk, onDone);
    } catch (err) {
      if (seq !== requestSeq) return;
      aiLoading.value = false;
      const e = err instanceof AiError ? err : new AiError('unknown', String(err));
      aiError.value = { code: e.code, message: e.message };
      if (e.code === 'network') {
        deps.notify({
          message: 'AI 暂时不可用',
          warn: true,
          detail: '网络不太通畅，请稍后再试',
        });
      }
    }
  }

  /** AI 图标是开关：第二次点击只清除 AI 结果，不关闭单词释义。 */
  async function askAi(): Promise<void> {
    if (deps.isAiPanelVisible()) {
      resetAiView();
      return;
    }
    await requestAi();
  }

  async function retryAi(): Promise<void> {
    await requestAi();
  }

  return {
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
  };
}
