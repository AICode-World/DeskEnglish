import { computed, ref } from 'vue';
import { openUrl } from '@tauri-apps/plugin-opener';
import { AiError, aiExplainStream, type AiErrorCode } from '../api';
import { aiExplainDirect } from '../ai-direct';
import { pickAiChannel } from '../ai-channel';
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
 * AI 释义的两条通道与配置表单。
 *
 * 取词结果有两条来源，按「用户是否填了自己的密钥」分流：
 *   - 填了：客户端直接请求厂商，不经过本项目服务端，也不需要登录
 *   - 没填：走服务端额度，成本由服务端承担，因此需要登录
 * 两条路的输出形态一致（增量回传文本），上层不必关心走的哪条。
 *
 * 模块与主界面保持单向依赖：主界面传入取词与提示的回调，
 * 本模块不直接读写主界面的状态，避免形成双向耦合。
 */
export interface AiExplainDeps {
  /** 当前卡片上的单词；没有卡片时返回 null */
  currentWord: () => string | null;
  /** 是否已登录：服务端额度依赖登录态，自带密钥不需要 */
  isLoggedIn: () => boolean;
  /** 释义面板默认收起，出结果前要先展开，否则用户点了像没反应 */
  openPanel: () => Promise<void>;
  /** 状态栏提示，字段缺省表示该项保持不变 */
  notify: (patch: { message?: string; detail?: string; warn?: boolean }) => void;
}

export function useAiExplain(deps: AiExplainDeps) {
  const aiText = ref('');
  const aiLoading = ref(false);
  /**
   * 失败信息带 code，是为了给出可执行的下一步
   * （未登录 → 去登录，服务端没配密钥 → 去配置，连不上 → 重试），
   * 而不是把 `TypeError: Failed to fetch` 直接甩给用户。
   */
  const aiError = ref<{ code: AiErrorCode; message: string } | null>(null);

  /** 用户自带的模型配置：有值就直连厂商，为空则退回服务端额度 */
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
    aiConfig.value = await loadAiConfig();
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
  }

  /** 保存本机密钥；这是唯一让 AI 脱离服务端可用的路径 */
  async function saveAiForm(): Promise<void> {
    const apiKey = aiDraftKey.value.trim();
    const baseUrl = aiDraftBase.value.trim();
    const model = aiDraftModel.value.trim();
    if (!apiKey) {
      deps.notify({ message: '请先填 API Key', warn: true });
      return;
    }
    if (!baseUrl) {
      deps.notify({ message: '请填接口地址', warn: true });
      return;
    }
    if (!model) {
      deps.notify({ message: '请填模型名', warn: true });
      return;
    }

    const config: AiLocalConfig = {
      provider: aiDraftProvider.value,
      apiKey,
      baseUrl,
      model,
      protocol: aiDraftPreset.value.protocol,
    };
    await saveAiConfig(config);
    aiConfig.value = config;
    aiShowKey.value = false;
    deps.notify({
      message: 'AI 配置已保存',
      warn: false,
      detail: `AI 释义将直连 ${aiDraftPreset.value.label}`,
    });
  }

  /** 清除本机密钥，退回服务端额度 */
  async function removeAiForm(): Promise<void> {
    await clearAiConfig();
    aiConfig.value = null;
    syncAiDraft(null);
    deps.notify({
      message: '已清除本机密钥',
      warn: false,
      detail: 'AI 释义改回使用服务端额度',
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

  /** 请求一次释义：面板先展开，再按通道取文本 */
  async function askAi(): Promise<void> {
    const word = deps.currentWord();
    if (!word || aiLoading.value) return;

    aiError.value = null;
    aiText.value = '';
    await deps.openPanel();

    const config = aiConfig.value;
    const channel = pickAiChannel(config !== null, deps.isLoggedIn());
    if (channel === 'require-auth') {
      aiError.value = {
        code: 'unauthorized',
        message: '登录后可用服务端额度，或在设置里填自己的模型密钥',
      };
      return;
    }

    const onChunk = (text: string): void => {
      aiText.value += text;
    };
    const onDone = (): void => {
      aiLoading.value = false;
    };

    aiLoading.value = true;
    try {
      if (channel === 'direct' && config) {
        await aiExplainDirect(word, config, onChunk, onDone);
      } else {
        await aiExplainStream(word, onChunk, onDone);
      }
    } catch (err) {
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

  return {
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
  };
}
