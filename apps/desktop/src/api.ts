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

const API_BASE = import.meta.env.VITE_API_BASE ?? 'http://localhost:8787';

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

  const response = await fetch(`${API_BASE}${path}`, { ...options, headers });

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
    const res = await fetch(`${API_BASE}/api/auth/refresh`, {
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

/** SSE 流式 AI 释义，通过 onDelta 逐块回调 */
export async function aiExplainStream(
  word: string,
  onDelta: (text: string) => void,
  onDone: () => void
): Promise<void> {
  const response = await fetch(`${API_BASE}/api/ai/explain`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${accessToken ?? ''}`,
    },
    body: JSON.stringify({ word }),
  });
  if (!response.ok || !response.body) throw new Error('AI 请求失败');

  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  let currentEvent = 'message';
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
      try {
        const parsed = JSON.parse(data) as { text?: string };
        if (parsed.text) onDelta(parsed.text);
      } catch {
        // 忽略非 JSON 心跳
      }
      currentEvent = 'message';
    }
  }
  onDone();
}
