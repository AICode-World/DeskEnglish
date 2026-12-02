/**
 * 服务端 API 客户端：认证 + 同步 + AI 流式
 * 使用 fetch 原生实现（Tauri WebView 中可用），token 存内存 + 本地安全存储
 */
import { invoke } from '@tauri-apps/api/core';
import type {
  AuthResponse,
  LoginInput,
  RegisterInput,
  SendCodeInput,
} from '@desk-english/shared/contracts';
import type { SyncRequest, SyncResponse } from '@desk-english/shared/sync';

const DEFAULT_API_BASE = import.meta.env.VITE_API_BASE ?? 'http://localhost:8787';

/**
 * 服务端地址（可在设置里改，供自建服务端的用户使用）。
 * 所有请求都走这个变量，别再直接读 API_BASE，否则改了地址也不生效。
 */
let apiBase = DEFAULT_API_BASE;

/** 当前服务端地址，供设置页展示 / 修改 */
export function getApiBase(): string {
  return apiBase;
}

/** 修改服务端地址（去掉尾部斜杠；空值回落到默认地址） */
export function setApiBase(url: string): string {
  const trimmed = url.trim().replace(/\/+$/, '');
  apiBase = trimmed || DEFAULT_API_BASE;
  return apiBase;
}

/** 探测服务端是否在线（设置页「检测服务」用） */
export async function pingServer(): Promise<boolean> {
  try {
    const res = await fetch(`${apiBase}/health`, { method: 'GET' });
    return res.ok;
  } catch {
    return false;
  }
}

/** AI 释义失败的原因分类：界面据此给出对应的下一步引导 */
export type AiErrorCode = 'unauthorized' | 'not-configured' | 'quota' | 'network' | 'unknown';

/** AI 释义的结构化错误，避免把 TypeError: Failed to fetch 直接甩给用户 */
export class AiError extends Error {
  readonly code: AiErrorCode;

  constructor(code: AiErrorCode, message: string) {
    super(message);
    this.name = 'AiError';
    this.code = code;
  }
}

/** 把 HTTP 响应翻译成人话 + 可执行的下一步 */
async function toAiError(response: Response): Promise<AiError> {
  const body = (await response.json().catch(() => ({}))) as { error?: string; message?: string };
  const serverError = body.error ?? '';

  if (response.status === 401 || response.status === 403) {
    return new AiError('unauthorized', '登录后才能使用 AI 释义');
  }
  if (serverError === 'AI_NOT_CONFIGURED') {
    return new AiError(
      'not-configured',
      'AI 释义未启用：服务端还没有配置模型密钥（DEEPSEEK_API_KEY）'
    );
  }
  if (serverError === 'QUOTA_EXCEEDED' || response.status === 429) {
    return new AiError('quota', body.message ?? '今日 AI 释义额度已用完，明天再试');
  }
  return new AiError('unknown', body.message ?? `AI 请求失败（HTTP ${response.status}）`);
}

/** token 内存缓存（持久化走 Rust 配置目录，见 commands.rs） */
let accessToken: string | null = null;
let refreshToken: string | null = null;
let currentUserId: string | null = null;

/** 设置 token（登录成功后调用），同时持久化以恢复登录态 */
export function setTokens(access: string, refresh: string, userId: string): void {
  accessToken = access;
  refreshToken = refresh;
  currentUserId = userId;
  invoke('save_tokens', { accessToken: access, refreshToken: refresh, userId }).catch((err) => {
    console.warn('[DeskEnglish] 凭据持久化失败:', err);
  });
}

/** 恢复上次登录态（应用启动时调用），返回用户标识 */
export async function restoreTokens(): Promise<string | null> {
  try {
    const stored = await invoke<{
      access: string;
      refresh: string;
      userId: string | null;
    } | null>('load_tokens');
    if (stored) {
      accessToken = stored.access;
      refreshToken = stored.refresh;
      currentUserId = stored.userId;
      return stored.userId;
    }
  } catch (err) {
    console.warn('[DeskEnglish] 读取凭据失败:', err);
  }
  return null;
}

/** 已恢复的用户标识（供 UI 注入同步引擎） */
export function getRestoredUserId(): string | null {
  return currentUserId;
}

/** 清除 token */
export function clearTokens(): void {
  accessToken = null;
  refreshToken = null;
  invoke('clear_tokens').catch(() => {});
}

/** 通用请求封装：自动附 Bearer token，401 时尝试刷新 */
async function request<T>(path: string, options: RequestInit = {}, retry = true): Promise<T> {
  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
    ...(options.headers as Record<string, string> | undefined),
  };
  if (accessToken) headers.Authorization = `Bearer ${accessToken}`;

  const response = await fetch(`${apiBase}${path}`, { ...options, headers });

  if (response.status === 401 && retry && refreshToken) {
    const refreshed = await doRefresh();
    if (refreshed) return request<T>(path, options, false);
  }

  if (!response.ok) {
    const body = (await response.json().catch(() => ({}))) as { message?: string; error?: string };
    throw new Error(body.message ?? body.error ?? `请求失败：${response.status}`);
  }
  return response.json() as Promise<T>;
}

/** 刷新 access token */
async function doRefresh(): Promise<boolean> {
  if (!refreshToken) return false;
  try {
    const res = await fetch(`${apiBase}/api/auth/refresh`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ refreshToken }),
    });
    if (!res.ok) return false;
    const data = (await res.json()) as Pick<AuthResponse, 'accessToken' | 'refreshToken'>;
    setTokens(data.accessToken, data.refreshToken, currentUserId ?? '');
    return true;
  } catch {
    return false;
  }
}

/** ============ 认证接口 ============ */

export async function sendCode(input: SendCodeInput): Promise<void> {
  await request<void>('/api/auth/send-code', { method: 'POST', body: JSON.stringify(input) });
}

export async function register(input: RegisterInput): Promise<AuthResponse> {
  const data = await request<AuthResponse>('/api/auth/register', {
    method: 'POST',
    body: JSON.stringify(input),
  });
  setTokens(data.accessToken, data.refreshToken, data.user.id);
  return data;
}

export async function login(input: LoginInput): Promise<AuthResponse> {
  const data = await request<AuthResponse>('/api/auth/login', {
    method: 'POST',
    body: JSON.stringify(input),
  });
  setTokens(data.accessToken, data.refreshToken, data.user.id);
  return data;
}

/** ============ 同步接口 ============ */

export async function sync(req: SyncRequest): Promise<SyncResponse> {
  return request<SyncResponse>('/api/sync', { method: 'POST', body: JSON.stringify(req) });
}

/** ============ AI 流式接口 ============ */

/** SSE 流式 AI 释义，通过 onDelta 逐块回调；失败时抛出结构化的 AiError */
export async function aiExplainStream(
  word: string,
  onDelta: (text: string) => void,
  onDone: () => void
): Promise<void> {
  let response: Response;
  try {
    response = await fetch(`${apiBase}/api/ai/explain`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${accessToken ?? ''}`,
      },
      body: JSON.stringify({ word }),
    });
  } catch {
    // fetch 直接抛错 = 根本没连上服务端（服务没启动、地址写错、断网）
    throw new AiError('network', `连不上服务端 ${apiBase}`);
  }

  if (!response.ok) throw await toAiError(response);
  if (!response.body) throw new AiError('unknown', 'AI 服务没有返回内容');

  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  let currentEvent = 'message';
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      const lines = buffer.split('\n');
      buffer = lines.pop() ?? '';
      for (const line of lines) {
        const trimmed = line.trim();
        if (trimmed.startsWith('event:')) {
          currentEvent = trimmed.slice(6).trim();
          continue;
        }
        if (!trimmed.startsWith('data:')) continue;
        const data = trimmed.slice(5).trim();
        if (currentEvent === 'done' || data === '[DONE]' || data === '{}') {
          currentEvent = 'message';
          continue;
        }
        if (currentEvent === 'error') {
          // 上游（模型）出错时服务端用 SSE error 事件返回，别静默吞掉
          let message = 'AI 服务暂时不可用';
          try {
            const parsed = JSON.parse(data) as { message?: string };
            if (parsed.message) message = parsed.message;
          } catch {
            // 非 JSON 就用默认文案
          }
          await reader.cancel().catch(() => {});
          throw new AiError('unknown', message);
        }
        try {
          const parsed = JSON.parse(data) as { text?: string };
          if (parsed.text) onDelta(parsed.text);
        } catch {
          // 忽略非 JSON 心跳
        }
        currentEvent = 'message';
      }
    }
  } finally {
    reader.releaseLock?.();
  }
  onDone();
}

