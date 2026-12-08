/**
 * 服务端 API 客户端：认证 + 同步 + AI 流式
 * 使用 fetch 原生实现（Tauri WebView 中可用），token 存内存 + 本地安全存储
 */
import { invoke } from '@tauri-apps/api/core';
import type {
  AuthResponse,
  FeedbackInput,
  LoginInput,
  RegisterInput,
  SendCodeInput,
} from '@desk-english/shared/contracts';
import type { SyncRequest, SyncResponse } from '@desk-english/shared/sync';

const DEFAULT_API_BASE = import.meta.env.VITE_API_BASE ?? 'https://deskenglish.com';

/**
 * 服务端地址（可在设置里改，供自建服务端的用户使用）。
 * 所有请求都走这个变量，别再直接读 API_BASE，否则改了地址也不生效。
 */
let apiBase = DEFAULT_API_BASE;

/** 当前服务端地址，供设置页展示 / 修改 */
export function getApiBase(): string {
  return apiBase;
}

/**
 * 修改服务端地址（空值回落到默认地址）。
 * 用户常直接粘 `deskenglish.com` 或带尾部斜杠的地址，
 * 不补协议会变成相对路径（打到自己身上），所以这里统一规范化。
 */
export function setApiBase(url: string): string {
  let next = url.trim().replace(/\/+$/, '');
  if (next && !/^https?:\/\//i.test(next)) next = `https://${next}`;
  apiBase = next || DEFAULT_API_BASE;
  return apiBase;
}

/** AI 释义失败的原因分类：界面据此给出对应的下一步引导 */
export type AiErrorCode = 'not-configured' | 'quota' | 'network' | 'unknown';

/** AI 释义的结构化错误，避免把 TypeError: Failed to fetch 直接甩给用户 */
export class AiError extends Error {
  readonly code: AiErrorCode;

  constructor(code: AiErrorCode, message: string) {
    super(message);
    this.name = 'AiError';
    this.code = code;
  }
}

/** token 内存缓存（持久化走 Rust 配置目录，见 commands.rs） */
let accessToken: string | null = null;
let refreshToken: string | null = null;
let currentUserId: string | null = null;

const REQUEST_TIMEOUT_MS = 15_000;

/** 统一超时，避免断网/弱网时请求永久悬挂并不断堆积。 */
async function fetchWithTimeout(url: string, init: RequestInit = {}): Promise<Response> {
  const controller = new AbortController();
  const timer = globalThis.setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
  try {
    return await fetch(url, { ...init, signal: controller.signal });
  } finally {
    globalThis.clearTimeout(timer);
  }
}

/** 设置 token（登录成功后调用），同时持久化以恢复登录态 */
export async function setTokens(access: string, refresh: string, userId: string): Promise<void> {
  accessToken = access;
  refreshToken = refresh;
  currentUserId = userId;
  try {
    await invoke('save_tokens', { accessToken: access, refreshToken: refresh, userId });
  } catch (err) {
    accessToken = null;
    refreshToken = null;
    currentUserId = null;
    throw err;
  }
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
    console.warn('[桌面词点] 读取凭据失败:', err);
  }
  return null;
}

/** 清除 token 与用户标识，避免退出后仍带着旧身份刷新或持久化 */
export async function clearTokens(): Promise<void> {
  accessToken = null;
  refreshToken = null;
  currentUserId = null;
  await invoke('clear_tokens');
}

/** 通用请求封装：自动附 Bearer token，401 时尝试刷新 */
async function request<T>(path: string, options: RequestInit = {}, retry = true): Promise<T> {
  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
    ...(options.headers as Record<string, string> | undefined),
  };
  const usedAccessToken = accessToken;
  if (usedAccessToken) headers.Authorization = `Bearer ${usedAccessToken}`;

  let response: Response;
  try {
    response = await fetchWithTimeout(`${apiBase}${path}`, { ...options, headers });
  } catch {
    // fetch 抛的是 TypeError: Failed to fetch，用户看不懂也没法行动。
    // 这里统一翻译成"连不上服务器"——所有走 request 的接口都受益。
    throw new Error('连不上服务器，请检查网络或设置里的服务端地址');
  }

  if (response.status === 401 && retry && refreshToken) {
    const refreshed = await doRefresh(usedAccessToken);
    if (refreshed) return request<T>(path, options, false);
  }

  if (!response.ok) {
    const body = (await response.json().catch(() => ({}))) as { message?: string; error?: string };
    throw new Error(body.message ?? body.error ?? `请求失败：${response.status}`);
  }
  return response.json() as Promise<T>;
}

let refreshInFlight: Promise<boolean> | null = null;
const REFRESH_LOCK_KEY = 'deskenglish.refresh-lock';

function readRefreshLock(): { owner: string; expiresAt: number } | null {
  try {
    const raw = localStorage.getItem(REFRESH_LOCK_KEY);
    return raw ? (JSON.parse(raw) as { owner: string; expiresAt: number }) : null;
  } catch {
    return null;
  }
}

async function acquireRefreshLock(owner: string): Promise<boolean> {
  if (typeof localStorage === 'undefined') return true;
  for (let attempt = 0; attempt < 50; attempt += 1) {
    const current = readRefreshLock();
    if (!current || current.expiresAt < Date.now()) {
      localStorage.setItem(REFRESH_LOCK_KEY, JSON.stringify({
        owner,
        expiresAt: Date.now() + 15_000,
      }));
      return readRefreshLock()?.owner === owner;
    }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  return false;
}

function releaseRefreshLock(owner: string): void {
  try {
    if (readRefreshLock()?.owner === owner) localStorage.removeItem(REFRESH_LOCK_KEY);
  } catch {
    // localStorage 不可用时本窗口本来就没有跨窗口锁
  }
}

/** 刷新 access token；并发的 401 共用一次轮换，避免旧 refresh token 被重复使用。 */
function doRefresh(usedAccessToken: string | null): Promise<boolean> {
  if (refreshInFlight) return refreshInFlight;
  const task = doRefreshOnce(usedAccessToken);
  refreshInFlight = task;
  void task.finally(() => {
    if (refreshInFlight === task) refreshInFlight = null;
  }).catch(() => {});
  return task;
}

async function doRefreshOnce(usedAccessToken: string | null): Promise<boolean> {
  if (!refreshToken || !currentUserId) return false;
  const userId = currentUserId;
  const owner = crypto.randomUUID();
  if (!(await acquireRefreshLock(owner))) return false;
  try {
    // 另一个窗口可能已经完成刷新；此时当前内存里的 token 已更新。
    if (accessToken && accessToken !== usedAccessToken) return true;
    const stored = await invoke<{
      access: string;
      refresh: string;
      userId: string | null;
    } | null>('load_tokens').catch(() => null);
    if (stored && stored.refresh !== refreshToken && stored.userId === userId) {
      accessToken = stored.access;
      refreshToken = stored.refresh;
      return true;
    }
    const res = await fetchWithTimeout(`${apiBase}/api/auth/refresh`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ refreshToken }),
    });
    if (!res.ok) {
      if (res.status === 401) await clearTokens().catch(() => {});
      return false;
    }
    const data = (await res.json()) as Pick<AuthResponse, 'accessToken' | 'refreshToken'>;
    // 请求期间用户可能已退出或切换账号，此时不能再把旧身份写回存储
    if (currentUserId !== userId) return false;
    await setTokens(data.accessToken, data.refreshToken, userId);
    return true;
  } catch {
    return false;
  } finally {
    releaseRefreshLock(owner);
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
  await setTokens(data.accessToken, data.refreshToken, data.user.id);
  return data;
}

export async function login(input: LoginInput): Promise<AuthResponse> {
  const data = await request<AuthResponse>('/api/auth/login', {
    method: 'POST',
    body: JSON.stringify(input),
  });
  await setTokens(data.accessToken, data.refreshToken, data.user.id);
  return data;
}

/** 注销服务端当前设备会话；网络失败不阻止本机退出。 */
export async function logout(): Promise<void> {
  if (refreshToken) {
    await fetchWithTimeout(`${apiBase}/api/auth/logout`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ refreshToken }),
    }).catch(() => undefined);
  }
}

/** ============ 同步接口 ============ */

export async function sync(req: SyncRequest): Promise<SyncResponse> {
  return request<SyncResponse>('/api/sync', { method: 'POST', body: JSON.stringify(req) });
}

/** ============ 意见反馈 ============ */

/** 匿名可提交；已登录时 request 自动带 Bearer，服务端据此关联用户 */
export async function submitFeedback(input: FeedbackInput): Promise<{ ok: true }> {
  return request<{ ok: true }>('/api/feedback', {
    method: 'POST',
    body: JSON.stringify(input),
  });
}
