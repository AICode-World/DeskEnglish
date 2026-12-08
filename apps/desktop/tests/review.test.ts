/**
 * 复习仓储的行为验证：事件先落本地、同步后置位、状态覆盖写入。
 */
import { beforeEach, describe, expect, it } from 'vitest';
import { createReviewRepository } from '../src/db/review';
import { createSyncMetaRepository } from '../src/db/sync-meta';
import { createTables } from '../src/db/schema';
import { createTestDb, seedStates, seedWords, type TestDb } from './sqlite-test-db';

let db: TestDb;
let reviews: ReturnType<typeof createReviewRepository>;
let meta: ReturnType<typeof createSyncMetaRepository>;

const event = (id: string, wordId: string, reviewedAt: number) => ({
  eventId: id,
  wordId,
  grade: 3,
  reviewedAt,
  deviceId: 'dev-1',
});

beforeEach(async () => {
  db = createTestDb();
  seedWords(db);
  seedStates(db);
  await createTables(db.sql);
  reviews = createReviewRepository(db.sql);
  meta = createSyncMetaRepository(db.sql);
});

describe('复习事件', () => {
  it('写入后进入待同步队列', async () => {
    await reviews.addReviewEvent(event('e1', '1', 1000), 'u1');
    const pending = await reviews.listUnsyncedEvents('u1');
    expect(pending.map((e) => e.eventId)).toEqual(['e1']);
    expect(pending[0].wordId).toBe('1');
  });

  it('同一事件重复写入只保留一条', async () => {
    await reviews.addReviewEvent(event('e1', '1', 1000), 'u1');
    await reviews.addReviewEvent(event('e1', '1', 1000), 'u1');
    expect(await reviews.listUnsyncedEvents('u1')).toHaveLength(1);
  });

  it('标记同步后不再出现在待同步队列', async () => {
    await reviews.addReviewEvent(event('e1', '1', 1000), 'u1');
    await reviews.addReviewEvent(event('e2', '2', 2000), 'u1');
    await reviews.markEventsSynced(['e1']);

    const pending = await reviews.listUnsyncedEvents('u1');
    expect(pending.map((e) => e.eventId)).toEqual(['e2']);
  });

  it('待同步队列按复习时间升序，上报顺序稳定', async () => {
    await reviews.addReviewEvent(event('e2', '2', 2000), 'u1');
    await reviews.addReviewEvent(event('e1', '1', 1000), 'u1');
    expect((await reviews.listUnsyncedEvents('u1')).map((e) => e.eventId)).toEqual([
      'e1',
      'e2',
    ]);
  });

  it('每次写入递增本地序号', async () => {
    await meta.getSyncMeta();
    await reviews.addReviewEvent(event('e1', '1', 1000), 'u1');
    await reviews.addReviewEvent(event('e2', '2', 2000), 'u1');
    expect((await meta.getSyncMeta()).local_seq).toBe(2);
  });

  it('待同步队列严格按账号隔离', async () => {
    await reviews.addReviewEvent(event('u1-event', '1', 1000), 'u1');
    await reviews.addReviewEvent(event('u2-event', '2', 2000), 'u2');

    expect((await reviews.listUnsyncedEvents('u1')).map((e) => e.eventId)).toEqual([
      'u1-event',
    ]);
    expect((await reviews.listUnsyncedEvents('u2')).map((e) => e.eventId)).toEqual([
      'u2-event',
    ]);
  });
});

describe('同步元数据', () => {
  it('首次读取生成设备标识，之后保持稳定', async () => {
    const first = await meta.getSyncMeta();
    const second = await meta.getSyncMeta();
    expect(first.device_id).toHaveLength(36);
    expect(second.device_id).toBe(first.device_id);
  });

  it('并发首次读取不会生成多个设备标识', async () => {
    const rows = await Promise.all(Array.from({ length: 8 }, () => meta.getSyncMeta()));
    expect(new Set(rows.map((row) => row.device_id)).size).toBe(1);
  });

  it('游标只在显式推进时变化', async () => {
    await meta.getSyncMeta();
    expect((await meta.getSyncMeta()).last_sync_at).toBe(0);
    await meta.updateSyncCursor(1_700_000);
    expect((await meta.getSyncMeta()).last_sync_at).toBe(1_700_000);
  });
});

describe('词状态写入', () => {
  const state = {
    wordId: '1',
    stability: 4.5,
    difficulty: 6,
    reps: 8,
    lapses: 1,
    nextReview: 99,
    updatedAt: 50,
  };

  it('写入后按新状态覆盖旧状态', async () => {
    await reviews.upsertWordStates('u1', [state]);
    await reviews.upsertWordStates('u1', [{ ...state, reps: 9, nextReview: 120 }]);

    const row = db.raw
      .prepare(
        `SELECT reps, next_review FROM english_study_user_word_state WHERE user_id = 'u1' AND word_id = '1'`
      )
      .get() as { reps: number; next_review: number };
    expect(row.reps).toBe(9);
    expect(row.next_review).toBe(120);
  });

  it('不同用户的状态互不覆盖', async () => {
    await reviews.upsertWordStates('u1', [state]);
    await reviews.upsertWordStates('u2', [{ ...state, reps: 1 }]);

    const rows = db.raw
      .prepare(`SELECT user_id, reps FROM english_study_user_word_state ORDER BY user_id`)
      .all() as Array<{ user_id: string; reps: number }>;
    expect(rows.map((r) => [r.user_id, r.reps])).toEqual([
      ['u1', 8],
      ['u2', 1],
    ]);
  });
});
