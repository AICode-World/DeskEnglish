/**
 * 同步路由：POST /api/sync
 * 流程：幂等插入事件 → 按词重算 FSRS → UPSERT 状态 → 返回 lastSyncAt 之后的增量变更
 */
import { Hono } from 'hono';
import type { AuthVariables } from '../middleware/auth';
import { zValidator } from '@hono/zod-validator';
import { and, asc, eq, gt, inArray, sql } from 'drizzle-orm';
import { db } from '../db/index';
import {
  reviewEvents,
  userWordState,
  settings,
} from '@desk-english/shared/schema';
import { syncRequestSchema } from '../sync-contract';
import { planStateUpdates } from '../services/sync-apply';
import type { SyncResponse, StateChange, SettingChange } from '@desk-english/shared/sync';

export const syncRoutes = new Hono<{ Variables: AuthVariables }>();

/** POST /sync —— 上行事件 + 下拉增量状态 */
syncRoutes.post('/', zValidator('json', syncRequestSchema), async (c) => {
  const userId = c.get('userId');
  const body = c.req.valid('json');

  const response: SyncResponse = await db.transaction(async (tx) => {
    // 同一用户的同步必须串行，避免多设备并发读取旧历史后互相覆盖 FSRS 状态。
    await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext(${userId}))`);

    // 1) 幂等插入事件（event_id 主键冲突直接忽略）
    let acceptedEvents = 0;
    if (body.events.length > 0) {
      const inserted = await tx
        .insert(reviewEvents)
        .values(
          body.events.map((e) => ({
            eventId: e.eventId,
            userId,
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

    // 2) LWW 设置合并；同一批次同 key 只保留最后一条
    const incomingSettings = new Map<
      string,
      { key: string; value: string; updatedAt: number }
    >();
    for (const change of body.settingChanges ?? []) {
      incomingSettings.set(change.key, change);
    }

    if (incomingSettings.size > 0) {
      const keys = [...incomingSettings.keys()];
      const existing = await tx
        .select({ key: settings.key, updatedAt: settings.updatedAt })
        .from(settings)
        .where(and(eq(settings.userId, userId), inArray(settings.key, keys)));

      const existingAt = new Map(existing.map((row) => [row.key, row.updatedAt]));
      const rows = [...incomingSettings.values()]
        .filter((change) => {
          const stored = existingAt.get(change.key);
          return stored === undefined || stored < change.updatedAt;
        })
        .map((change) => ({
          userId,
          key: change.key,
          value: change.value,
          updatedAt: change.updatedAt,
        }));

      if (rows.length > 0) {
        await tx
          .insert(settings)
          .values(rows)
          .onConflictDoUpdate({
            target: [settings.userId, settings.key],
            set: {
              value: sql`excluded.value`,
              updatedAt: sql`excluded.updated_at`,
            },
          });
      }
    }

    // 3) 在锁内读取完整历史并重算受影响的词
    if (acceptedEvents > 0) {
      const affectedWordIds = [...new Set(body.events.map((e) => e.wordId))];
      const [history, currentStates] = await Promise.all([
        tx
          .select({
            wordId: reviewEvents.wordId,
            grade: reviewEvents.grade,
            reviewedAt: reviewEvents.reviewedAt,
          })
          .from(reviewEvents)
          .where(
            and(eq(reviewEvents.userId, userId), inArray(reviewEvents.wordId, affectedWordIds))
          )
          .orderBy(asc(reviewEvents.reviewedAt)),
        tx
          .select({
            wordId: userWordState.wordId,
            stability: userWordState.stability,
            difficulty: userWordState.difficulty,
            reps: userWordState.reps,
            lapses: userWordState.lapses,
          })
          .from(userWordState)
          .where(
            and(
              eq(userWordState.userId, userId),
              inArray(userWordState.wordId, affectedWordIds)
            )
          ),
      ]);

      const updates = planStateUpdates(affectedWordIds, history, currentStates);
      if (updates.length > 0) {
        await tx
          .insert(userWordState)
          .values(
            updates.map((u) => ({
              userId,
              wordId: u.wordId,
              stability: u.stability,
              difficulty: u.difficulty,
              reps: u.reps,
              lapses: u.lapses,
              nextReview: u.nextReview,
              updatedAt: u.updatedAt,
            }))
          )
          .onConflictDoUpdate({
            target: [userWordState.userId, userWordState.wordId],
            set: {
              stability: sql`excluded.stability`,
              difficulty: sql`excluded.difficulty`,
              reps: sql`excluded.reps`,
              lapses: sql`excluded.lapses`,
              nextReview: sql`excluded.next_review`,
              updatedAt: sql`excluded.updated_at`,
            },
          });
      }
    }

    // 4) 同一事务内读取增量，确保返回的是刚刚提交（事务内可见）的完整状态。
    const serverTime = Date.now();
    const since = body.lastSyncAt;
    const changedStates = await tx
      .select()
      .from(userWordState)
      .where(and(eq(userWordState.userId, userId), gt(userWordState.updatedAt, since)));
    const changedSettings = await tx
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

    return { serverTime, stateChanges, settings: settingChanges, acceptedEvents };
  });
  return c.json(response);
});
