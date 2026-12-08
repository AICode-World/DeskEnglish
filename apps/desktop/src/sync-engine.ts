/**
 * 同步编排：把本地事件上行、服务端状态下行串成一次完整同步
 * 由 UI 定时调用或手动触发；未登录时跳过（本地仍可用）
 */
import { getSyncMeta, listUnsyncedEvents } from './db';
import { sync as syncApi } from './api';
import { invoke } from '@tauri-apps/api/core';

/** 当前登录用户标识（由 login 后注入，未登录为 null） */
let currentUserId: string | null = null;

export function setCurrentUser(userId: string | null): void {
  currentUserId = userId;
}

let syncInFlight: Promise<{ accepted: number; changed: number }> | null = null;

/** 单飞同步：手动同步与定时同步共用，避免弱网时请求堆叠。 */
export function runSync(): Promise<{ accepted: number; changed: number }> {
  if (syncInFlight) return syncInFlight;
  const task = runSyncOnce();
  syncInFlight = task;
  void task.finally(() => {
    if (syncInFlight === task) syncInFlight = null;
  }).catch(() => {});
  return task;
}

async function runSyncOnce(): Promise<{ accepted: number; changed: number }> {
  // 同步过程多次 await，期间用户可能退出登录，这里固定本次使用的身份
  const userId = currentUserId;
  if (!userId) return { accepted: 0, changed: 0 };

  const meta = await getSyncMeta();

  // Android 悬浮窗事件先落地本地库，随后走同一条 listUnsyncedEvents 上行链路。
  // 桌面端不注册这些命令，且这里做了平台判断，不会额外产生 IPC 调用。
  // 失败只告警，不阻断主同步流程。
  if (typeof navigator !== 'undefined' && /Android/i.test(navigator.userAgent)) {
    try {
      const drained = await invoke<{ drained: number; failed: number }>('drain_overlay_events', {
        userId,
      });
      if (drained.failed > 0) {
        console.warn('[sync] 悬浮窗事件有失败行，保留待重试:', drained.failed);
      }
    } catch (err) {
      console.warn('[sync] 悬浮窗事件落地失败，继续主同步:', err);
    }
  }

  const events = await listUnsyncedEvents(userId);
  const uploadEvents = events.slice(0, 500);

  const response = await syncApi({
    deviceId: meta.device_id,
    lastSyncAt: meta.last_sync_at,
    events: uploadEvents.map((e) => ({
      eventId: e.eventId,
      wordId: e.wordId,
      grade: e.grade as 1 | 2 | 3 | 4,
      reviewedAt: e.reviewedAt,
      deviceId: e.deviceId,
    })),
    settingChanges: [],
  });

  await invoke('apply_sync_result', {
    userId,
    eventIds: uploadEvents.map((event) => event.eventId),
    serverTime: response.serverTime,
    settings: response.settings ?? [],
    states: response.stateChanges.map((state) => ({
      wordId: state.wordId,
      stability: state.stability,
      difficulty: state.difficulty,
      reps: state.reps,
      lapses: state.lapses,
      nextReview: state.nextReview,
      updatedAt: state.updatedAt,
    })),
  });

  return { accepted: response.acceptedEvents, changed: response.stateChanges.length };
}

/** 后台定时同步：串行、失败退避，离线时降低唤醒频率。 */
export function startAutoSync(intervalMs = 60_000): () => void {
  let stopped = false;
  let failures = 0;
  let timer: number | undefined;

  const schedule = (delay: number): void => {
    if (stopped) return;
    timer = window.setTimeout(() => void tick(), delay);
  };

  const tick = async (): Promise<void> => {
    if (stopped) return;
    if (typeof navigator !== 'undefined' && navigator.onLine === false) {
      schedule(Math.max(intervalMs, failures > 0 ? 5 * 60_000 : intervalMs));
      return;
    }
    try {
      await runSync();
      failures = 0;
      schedule(intervalMs);
    } catch (err) {
      failures = Math.min(failures + 1, 6);
      console.error('[sync] 自动同步失败:', err);
      schedule(Math.min(intervalMs * 2 ** failures, 30 * 60_000));
    }
  };

  schedule(intervalMs);
  return () => {
    stopped = true;
    if (timer) window.clearTimeout(timer);
  };
}
