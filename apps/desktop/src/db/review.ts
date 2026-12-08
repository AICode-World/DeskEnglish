/**
 * 复习仓储：评分事件与词状态缓存。
 *
 * 评分只追加事件，不直接改状态——状态由服务端按事件重算后下发。
 * 这样断网期间照常能评分，联网后事件补上去，结果与在线评分一致。
 */
import type { SyncEventInput } from '@desk-english/shared/sync';
import type { SqlExecutor } from './sql';

/** 服务端下发的词状态 */
export interface WordStateInput {
  wordId: string;
  stability: number;
  difficulty: number;
  reps: number;
  lapses: number;
  nextReview: number;
  updatedAt: number;
}

export function createReviewRepository(db: SqlExecutor) {
  /** 写入一条复习事件（本地先落盘，等待同步），并递增本地序号 */
  async function addReviewEvent(event: SyncEventInput, userId: string | null): Promise<void> {
    await db.execute(
      `INSERT INTO english_study_review_events
         (event_id, user_id, word_id, grade, reviewed_at, device_id, synced)
       VALUES ($1, $2, $3, $4, $5, $6, 0)
       ON CONFLICT(event_id) DO NOTHING`,
      [event.eventId, userId, event.wordId, event.grade, event.reviewedAt, event.deviceId]
    );
    await db.execute(
      `UPDATE english_study_sync_meta SET local_seq = local_seq + 1 WHERE id = 1`
    );
  }

  /** 读取待同步事件（SQL 列别名映射为 TS 驼峰字段名） */
  async function listUnsyncedEvents(userId: string | null): Promise<
    Array<SyncEventInput & { user_id: string | null }>
  > {
    return db.select<Array<SyncEventInput & { user_id: string | null }>>(
      `SELECT event_id AS eventId, user_id, word_id AS wordId,
              grade, reviewed_at AS reviewedAt, device_id AS deviceId
       FROM english_study_review_events
       WHERE synced = 0
         AND (($1 IS NULL AND user_id IS NULL) OR user_id = $1)
       ORDER BY reviewed_at`,
      [userId]
    );
  }

  /** 标记为已同步 */
  async function markEventsSynced(eventIds: string[]): Promise<void> {
    if (eventIds.length === 0) return;
    const placeholders = eventIds.map((_, i) => `$${i + 1}`).join(',');
    await db.execute(
      `UPDATE english_study_review_events SET synced = 1 WHERE event_id IN (${placeholders})`,
      eventIds
    );
  }

  /** 覆盖式写入服务端下发的词状态：服务端是唯一权威源 */
  async function upsertWordStates(userId: string, states: WordStateInput[]): Promise<void> {
    for (const s of states) {
      await db.execute(
        `INSERT INTO english_study_user_word_state
           (user_id, word_id, stability, difficulty, reps, lapses, next_review, updated_at)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8)
         ON CONFLICT(user_id, word_id) DO UPDATE SET
           stability=excluded.stability, difficulty=excluded.difficulty,
           reps=excluded.reps, lapses=excluded.lapses,
           next_review=excluded.next_review, updated_at=excluded.updated_at`,
        [userId, s.wordId, s.stability, s.difficulty, s.reps, s.lapses, s.nextReview, s.updatedAt]
      );
    }
  }

  return { addReviewEvent, listUnsyncedEvents, markEventsSynced, upsertWordStates };
}
