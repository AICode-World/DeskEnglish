/**
 * 同步编排：把本地事件上行、服务端状态下行串成一次完整同步
 * 由 UI 定时调用或手动触发；未登录时跳过（本地仍可用）
 */
import {
  getSyncMeta,
  listUnsyncedEvents,
  markEventsSynced,
  updateSyncCursor,
  upsertWordStates,
} from './db';
import { sync as syncApi } from './api';
import { makeEventId } from '@desk-english/shared/sync';

/** 当前登录用户标识（由 login 后注入，未登录为 null） */
let currentUserId: string | null = null;

export function setCurrentUser(userId: string | null): void {
  currentUserId = userId;
}

export function getCurrentUser(): string | null {
  return currentUserId;
}

/** 执行一次同步，返回本次同步的事件数与状态变更数 */
export async function runSync(): Promise<{ accepted: number; changed: number }> {
  if (!currentUserId) return { accepted: 0, changed: 0 };

  const meta = await getSyncMeta();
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

  // 下发的词状态全量覆盖本地对应记录
  await upsertWordStates(
    currentUserId,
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
