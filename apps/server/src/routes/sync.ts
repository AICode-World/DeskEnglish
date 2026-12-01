/**
 * 同步路由：POST /api/sync
 * 流程：幂等插入事件 → 按词重算 FSRS → UPSERT 状态 → 返回 lastSyncAt 之后的增量变更
 */
import { Hono } from 'hono';
import type { AuthVariables } from '../middleware/auth';
import { zValidator } from '@hono/zod-validator';
import { and, asc, eq, gt, inArray } from 'drizzle-orm';
import { db } from '../db/index';
import {
  reviewEvents,
  userWordState,
  settings,
} from '@desk-english/shared/schema';
import { syncRequestSchema } from '../sync-contract';
import { aggregate } from '../services/fsrs-aggregate';
import type { SyncResponse, StateChange, SettingChange } from '@desk-english/shared/sync';

export const syncRoutes = new Hono<{ Variables: AuthVariables }>();

/** POST /sync —— 上行事件 + 下拉增量状态 */
syncRoutes.post('/', zValidator('json', syncRequestSchema), async (c) => {
  const userId = c.get('userId');
  const body = c.req.valid('json');

  // 1) 幂等插入事件（event_id 主键冲突直接忽略）
  let acceptedEvents = 0;
  if (body.events.length > 0) {
    const inserted = await db
      .insert(reviewEvents)
      .values(
        body.events.map((e) => ({
          eventId: e.eventId,
          userId, // 强制从 token 注入，不接受客户端传
          wordId: e.wordId,
          grade: e.grade,
          reviewedAt: e.reviewedAt,
          deviceId: e.deviceId,
        }))
      )
      .onConflictDoNothing({ target: reviewEvents.eventId })
      .returning({ eventId: reviewEvents.eventId });
    acceptedEvents = inserted.length;
  }

  // 2) 处理设置变更（LWW：仅当客户端时间更新才写）
  if (body.settingChanges && body.settingChanges.length > 0) {
    for (const change of body.settingChanges) {
      const existing = await db
        .select({ updatedAt: settings.updatedAt })
        .from(settings)
        .where(and(eq(settings.userId, userId), eq(settings.key, change.key)))
        .limit(1);
      if (existing.length === 0 || existing[0].updatedAt < change.updatedAt) {
        await db
          .insert(settings)
          .values({ userId, key: change.key, value: change.value, updatedAt: change.updatedAt })
          .onConflictDoUpdate({
            target: [settings.userId, settings.key],
            set: { value: change.value, updatedAt: change.updatedAt },
          });
      }
    }
  }

  // 3) 重算受影响的词状态（只重算本次有新事件的词）
  if (acceptedEvents > 0) {
    const affectedWordIds = [...new Set(body.events.map((e) => e.wordId))];
    const now = Date.now();

    for (const wordId of affectedWordIds) {
      // 取该词全部历史事件（含本次），按时间升序 —— 保证聚合结果正确
      const events = await db
        .select({ grade: reviewEvents.grade, reviewedAt: reviewEvents.reviewedAt })
        .from(reviewEvents)
        .where(and(eq(reviewEvents.userId, userId), eq(reviewEvents.wordId, wordId)))
        .orderBy(asc(reviewEvents.reviewedAt));

      const current = await db
        .select()
        .from(userWordState)
        .where(and(eq(userWordState.userId, userId), eq(userWordState.wordId, wordId)))
        .limit(1);

      const result = aggregate(current[0], events);
      await db
        .insert(userWordState)
        .values({
          userId,
          wordId,
          stability: result.stability,
          difficulty: result.difficulty,
          reps: result.reps,
          lapses: result.lapses,
          nextReview: result.nextReview,
          updatedAt: result.updatedAt,
        })
        .onConflictDoUpdate({
          target: [userWordState.userId, userWordState.wordId],
          set: {
            stability: result.stability,
            difficulty: result.difficulty,
            reps: result.reps,
            lapses: result.lapses,
            nextReview: result.nextReview,
            updatedAt: result.updatedAt,
          },
        });
    }
  }

  // 4) 下发增量变更：lastSyncAt 之后有更新的一切
  const serverTime = Date.now();
  const since = body.lastSyncAt;

  const changedStates = await db
    .select()
    .from(userWordState)
    .where(and(eq(userWordState.userId, userId), gt(userWordState.updatedAt, since)));

  const changedSettings = await db
    .select()
    .from(settings)
    .where(and(eq(settings.userId, userId), gt(settings.updatedAt, since)));

  const stateChanges: StateChange[] = changedStates.map((s) => ({
    userId: s.userId,
    wordId: s.wordId,
    stability: s.stability,
    difficulty: s.difficulty,
    reps: s.reps,
    lapses: s.lapses,
    nextReview: s.nextReview,
    updatedAt: s.updatedAt,
  }));

  const settingChanges: SettingChange[] = changedSettings.map((s) => ({
    key: s.key,
    value: s.value,
    updatedAt: s.updatedAt,
  }));

  const response: SyncResponse = {
    serverTime,
    stateChanges,
    settings: settingChanges,
    acceptedEvents,
  };
  return c.json(response);
});
