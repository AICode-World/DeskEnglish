/**
 * AI 配置：用户自带的模型密钥。
 *
 * 非敏感元数据存本机 settings 表；API Key 单独进入系统安全存储，
 * 不上传服务端、不参与同步。
 */
import { getSetting, setSetting } from './db';
import { invoke } from '@tauri-apps/api/core';

/** 服务商：server 表示「用服务端统一提供的额度」，其余为用户自带密钥 */
export type AiProviderId =
  | 'server'
  | 'deepseek'
  | 'qwen'
  | 'kimi'
  | 'glm'
  | 'openai'
  | 'anthropic'
  | 'custom-openai'
  | 'custom-anthropic';

/** 直连服务商（不含 server） */
export type AiDirectProviderId = Exclude<AiProviderId, 'server'>;

export interface AiProviderPreset {
  id: AiDirectProviderId;
  label: string;
  /** 协议：Anthropic 的 messages 与 OpenAI 的 chat/completions 不兼容，需分开处理 */
  protocol: 'openai' | 'anthropic';
  /** 默认接口地址（不含末尾 /chat/completions 或 /messages） */
  baseUrl: string;
  /** 默认模型名，允许用户改（厂商更名频繁，写死在代码里迟早失效） */
  model: string;
  /** 申请密钥的官方页面 */
  keyUrl: string;
  /** 一句话说明，避免用户选错 */
  hint: string;
}

export const AI_PROVIDERS: AiProviderPreset[] = [
  {
    id: 'deepseek',
    label: 'DeepSeek',
    protocol: 'openai',
    baseUrl: 'https://api.deepseek.com/v1',
    model: 'deepseek-flash',
    keyUrl: 'https://platform.deepseek.com/api_keys',
    hint: '当前 Flash 模型，速度快、成本低；也可手动改成 deepseek-v4-pro',
  },
  {
    id: 'qwen',
    label: '通义千问',
    protocol: 'openai',
    baseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
    model: 'qwen4-max',
    keyUrl: 'https://bailian.console.aliyun.com/',
    hint: '当前旗舰 Qwen4-Max，兼容 OpenAI 格式，需先在百炼控制台开通',
  },
  {
    id: 'kimi',
    label: 'Kimi',
    protocol: 'openai',
    baseUrl: 'https://api.moonshot.cn/v1',
    model: 'kimi-k3.1-pro',
    keyUrl: 'https://platform.moonshot.cn/console/api-keys',
    hint: '当前 Kimi K3.1 Pro，兼容 OpenAI 格式',
  },
  {
    id: 'glm',
    label: '智谱 GLM',
    protocol: 'openai',
    baseUrl: 'https://open.bigmodel.cn/api/paas/v4',
    model: 'glm-5.4',
    keyUrl: 'https://open.bigmodel.cn/usercenter/apikeys',
    hint: '当前智谱 GLM-5.4 旗舰模型，兼容 OpenAI 格式',
  },
  {
    id: 'openai',
    label: 'OpenAI',
    protocol: 'openai',
    baseUrl: 'https://api.openai.com/v1',
    model: 'gpt-6.2-astra',
    keyUrl: 'https://platform.openai.com/api-keys',
    hint: '当前 GPT-6.2 Astra，需使用有权限的 OpenAI API Key',
  },
  {
    id: 'anthropic',
    label: 'Claude',
    protocol: 'anthropic',
    baseUrl: 'https://api.anthropic.com/v1',
    model: 'claude-haiku-5-5',
    keyUrl: 'https://console.anthropic.com/settings/keys',
    hint: '当前 Claude Haiku 5.5，速度快、适合释义；可手动改成其他 Claude 模型',
  },
  {
    id: 'custom-openai',
    label: '其他 OpenAI 兼容',
    protocol: 'openai',
    baseUrl: '',
    model: '',
    keyUrl: '',
    hint: '自建服务或第三方中转，填兼容 OpenAI 的地址',
  },
  {
    id: 'custom-anthropic',
    label: '其他 Anthropic 兼容',
    protocol: 'anthropic',
    baseUrl: '',
    model: '',
    keyUrl: '',
    hint: '自建服务或第三方中转，填兼容 Anthropic Messages 的地址',
  },
];

/** 取预设；未知 id 回退到 DeepSeek，避免脏数据把界面搞崩 */
export function getPreset(id: AiDirectProviderId): AiProviderPreset {
  return AI_PROVIDERS.find((p) => p.id === id) ?? AI_PROVIDERS[0];
}

export interface AiLocalConfig {
  provider: AiDirectProviderId;
  apiKey: string;
  baseUrl: string;
  model: string;
  protocol: 'openai' | 'anthropic';
}

/** 存储键：带 local 前缀，明确区分于需要同步的业务设置 */
const STORAGE_KEY = 'local.ai_config';

/** 读取本机配置；缺失或损坏一律当作未配置 */
export async function loadAiConfig(): Promise<AiLocalConfig | null> {
  const raw = await getSetting(STORAGE_KEY);
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as Partial<AiLocalConfig>;
    let storedKey: string | null;
    try {
      storedKey = await invoke<string | null>('load_ai_secret');
    } catch (err) {
      // 安全存储不可用时不能继续把旧版明文 Key 留在 SQLite。
      if (parsed.apiKey) {
        await setSetting(STORAGE_KEY, JSON.stringify({ ...parsed, apiKey: undefined }));
      }
      throw err;
    }
    const apiKey = (storedKey || parsed.apiKey || '').trim();
    if (!apiKey || !parsed.baseUrl?.trim() || !parsed.model?.trim()) return null;

    // 旧版本把 apiKey 和普通设置写在同一个 JSON 中；读取时迁移并从 SQLite 删除明文。
    if (parsed.apiKey) {
      await invoke('save_ai_secret', { apiKey });
      await setSetting(
        STORAGE_KEY,
        JSON.stringify({ ...parsed, apiKey: undefined })
      );
    }
    return {
      provider: parsed.provider ?? 'custom-openai',
      apiKey,
      baseUrl: parsed.baseUrl.trim(),
      model: parsed.model.trim(),
      protocol: parsed.protocol ?? 'openai',
    };
  } catch {
    return null;
  }
}

export async function saveAiConfig(config: AiLocalConfig): Promise<void> {
  const previous = await invoke<string | null>('load_ai_secret').catch(() => null);
  await invoke('save_ai_secret', { apiKey: config.apiKey });
  try {
    const { apiKey: _secret, ...metadata } = config;
    await setSetting(STORAGE_KEY, JSON.stringify(metadata));
  } catch (err) {
    if (previous) {
      await invoke('save_ai_secret', { apiKey: previous }).catch(() => {});
    } else {
      await invoke('clear_ai_secret').catch(() => {});
    }
    throw err;
  }
}

export async function clearAiConfig(): Promise<void> {
  await invoke('clear_ai_secret');
  await setSetting(STORAGE_KEY, '');
}

/** 去掉末尾斜杠，避免拼出 //chat/completions */
export function joinUrl(baseUrl: string, path: string): string {
  return `${baseUrl.replace(/\/+$/, '')}${path}`;
}
