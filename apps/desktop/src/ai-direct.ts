/**
 * 直连模型厂商：用户自带密钥时走这里，不经过服务端。
 *
 * 必须用 Tauri 的 http 插件发请求：webview 里的 fetch 会被厂商的 CORS 策略拦掉，
 * 而插件把请求交给 Rust 层发出，等价于「桌面程序自己访问网络」。
 * 代价是拿不到流式响应，所以这里一次性回调整段文本，UI 上表现为先「正在生成」再出结果。
 */
import { fetch as tauriFetch } from '@tauri-apps/plugin-http';
import { AI_SYSTEM_PROMPT, buildExplainPrompt } from '@desk-english/shared/ai-prompt';
import { AiError } from './api';
import { joinUrl, type AiLocalConfig } from './ai-config';

/** 把厂商的 HTTP 状态码翻译成用户能照着做的提示 */
function mapStatusError(status: number): AiError {
  if (status === 401 || status === 403) {
    return new AiError('not-configured', '密钥无效或没有权限，请到设置里检查');
  }
  if (status === 402) {
    return new AiError('quota', '账户余额不足，请到厂商控制台充值');
  }
  if (status === 429) {
    return new AiError('quota', '调用太频繁或额度已用完，稍后再试');
  }
  if (status >= 500) {
    return new AiError('unknown', '模型服务暂时不可用，稍后再试');
  }
  return new AiError('unknown', `模型接口返回异常（HTTP ${status}）`);
}

/** 从 OpenAI 或 Anthropic 的响应体里取出正文 */
function extractText(payload: unknown): string {
  const data = payload as {
    choices?: Array<{ message?: { content?: string } }>;
    content?: Array<{ type?: string; text?: string }>;
  };
  const openai = data.choices?.[0]?.message?.content;
  if (typeof openai === 'string' && openai.trim()) return openai.trim();
  const anthropic = (data.content ?? [])
    .filter((part) => part?.type === 'text' && part.text)
    .map((part) => part.text)
    .join('');
  return anthropic.trim();
}

/**
 * 调用用户自己配置的模型服务。
 * 成功后通过 onDelta 一次性交付全文，再调 onDone，与流式通道的调用约定保持一致。
 */
export async function aiExplainDirect(
  word: string,
  config: AiLocalConfig,
  onDelta: (text: string) => void,
  onDone: () => void,
  context?: string
): Promise<void> {
  const isAnthropic = config.protocol === 'anthropic';
  const url = joinUrl(config.baseUrl, isAnthropic ? '/messages' : '/chat/completions');
  const prompt = buildExplainPrompt(word, context);

  const headers: Record<string, string> = { 'Content-Type': 'application/json' };
  if (isAnthropic) {
    headers['x-api-key'] = config.apiKey;
    headers['anthropic-version'] = '2023-06-01';
  } else {
    headers.Authorization = `Bearer ${config.apiKey}`;
  }

  const body = isAnthropic
    ? {
        model: config.model,
        max_tokens: 512,
        system: AI_SYSTEM_PROMPT,
        messages: [{ role: 'user', content: prompt }],
      }
    : {
        model: config.model,
        stream: false,
        messages: [
          { role: 'system', content: AI_SYSTEM_PROMPT },
          { role: 'user', content: prompt },
        ],
      };

  // 模型偶尔会卡住，给个上限避免界面一直转圈
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 45_000);

  let response: Response;
  try {
    response = await tauriFetch(url, {
      method: 'POST',
      headers,
      body: JSON.stringify(body),
      signal: controller.signal,
    });
  } catch {
    clearTimeout(timer);
    if (controller.signal.aborted) {
      throw new AiError('network', '模型服务响应超时，请稍后重试');
    }
    throw new AiError('network', '连不上模型服务，请检查网络或接口地址');
  }

  if (!response.ok) {
    clearTimeout(timer);
    throw mapStatusError(response.status);
  }

  let payload: unknown;
  try {
    payload = await response.json();
  } catch {
    if (controller.signal.aborted) {
      throw new AiError('network', '模型服务响应超时，请稍后重试');
    }
    throw new AiError('unknown', '模型返回的内容无法解析');
  } finally {
    clearTimeout(timer);
  }

  const text = extractText(payload);
  if (!text) throw new AiError('unknown', '模型没有返回内容，请稍后重试');

  onDelta(text);
  onDone();
}
