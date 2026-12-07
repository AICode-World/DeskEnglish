/**
 * 同步编排：把本地事件上行、服务端状态下行串成一次完整同步
 * 由 UI 定时调用或手动触发；未登录时跳过（本地仍可用）
 */
import {
  getSetting,
  setSetting,
  getSyncMeta,
  listUnsyncedEvents,
  markEventsSynced,
  updateSyncCursor,
  upsertWordStates,
} from './db';
import { sync as syncApi } from './api';
import { makeEventId } from '@desk-english/shared/sync';
import { invoke } from '@tauri-apps/api/core';

/** 当前登录用户标识（由 login 后注入，未登录为 null） */
let currentUserId: string | null = null;

export function setCurrentUser(userId: string | null): void {
  currentUserId = userId;
}

/** 执行一次同步，返回本次同步的事件数与状态变更数 */
export async function runSync(): Promise<{ accepted: number; changed: number }> {
  // 同步过程多次 await，期间用户可能退出登录，这里固定本次使用的身份
  const userId = currentUserId;
  if (!userId) return { accepted: 0, changed: 0 };

  const meta = await getSyncMeta();

  // Android 悬浮窗事件先落地本地库，随后走同一条 listUnsyncedEvents 上行链路。
  // 桌面端不注册这些命令，且这里做了平台判断，不会额外产生 IPC 调用。
  // 失败只告警，不阻断主同步流程。
  if (typeof navigator !== 'undefined' && /Android/i.test(navigator.userAgent)) {
    try {
      const drained = await invoke<{ drained: number; failed: number }>('drain_overlay_events');
      if (drained.failed > 0) {
        console.warn('[sync] 悬浮窗事件有失败行，保留待重试:', drained.failed);
      }
    } catch (err) {
      console.warn('[sync] 悬浮窗事件落地失败，继续主同步:', err);
    }
  }

  const events = await listUnsyncedEvents();

  const response = await syncApi({
    deviceId: meta.device_id,
    lastSyncAt: meta.last_sync_at,
    events: events.map((e) => ({
      eventId: e.eventId,
      wordId: e.wordId,
      grade: e.grade as 1 | 2 | 3 | 4,
      reviewedAt: e.reviewedAt,
      deviceId: e.deviceId,
    })),
    settingChanges: [],
  });

  // 成功后标记事件已同步 + 更新游标
  await markEventsSynced(events.map((e) => e.eventId));
  await updateSyncCursor(response.serverTime);

  // 服务端下发的设置按 LWW 合并：只有比本地更新的才落库，否则会拿旧值盖掉刚改的配置
  for (const change of response.settings ?? []) {
    const localUpdatedAt = Number((await getSetting(`${change.key}.updated_at`)) ?? 0);
    if (localUpdatedAt < change.updatedAt) {
      await setSetting(change.key, change.value);
      await setSetting(`${change.key}.updated_at`, String(change.updatedAt));
    }
  }

  // 下发的词状态全量覆盖本地对应记录
  await upsertWordStates(
    userId,
    response.stateChanges.map((s) => ({
      wordId: s.wordId,
      stability: s.stability,
      difficulty: s.difficulty,
      reps: s.reps,
      lapses: s.lapses,
      nextReview: s.nextReview,
      updatedAt: s.updatedAt,
    }))
  );

  return { accepted: response.acceptedEvents, changed: response.stateChanges.length };
}

/** 生成一个新事件的 event_id（供 UI 写复习记录时用） */
export async function nextEventId(): Promise<string> {
  const meta = await getSyncMeta();
  return makeEventId(meta.device_id, meta.local_seq + 1);
}

/** 后台定时同步（每 60 秒），返回停止函数 */
export function startAutoSync(intervalMs = 60_000): () => void {
  const timer = setInterval(() => {
    runSync().catch((err) => console.error('[sync] 自动同步失败:', err));
  }, intervalMs);
  return () => clearInterval(timer);
}
