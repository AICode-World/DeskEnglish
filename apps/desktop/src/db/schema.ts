/**
 * 业务表定义。
 *
 * 表名与服务端保持一致，统一带 english_study_ 前缀；
 * 全部使用 IF NOT EXISTS，重复初始化不会动到已有数据。
 */
import type { SqlExecutor } from './sql';

export async function createTables(database: SqlExecutor): Promise<void> {
  await database.execute(`
    CREATE TABLE IF NOT EXISTS english_study_review_events (
      event_id    TEXT PRIMARY KEY,
      user_id     TEXT,
      word_id     TEXT NOT NULL,
      grade       INTEGER NOT NULL,
      reviewed_at INTEGER NOT NULL,
      device_id   TEXT NOT NULL,
      synced      INTEGER DEFAULT 0,
      FOREIGN KEY (word_id) REFERENCES english_study_words(id)
    )
  `);
  await database.execute(`
    CREATE INDEX IF NOT EXISTS idx_study_events_unsynced
    ON english_study_review_events(synced, reviewed_at)
  `);
  await database.execute(`
    CREATE TABLE IF NOT EXISTS english_study_user_word_state (
      user_id      TEXT NOT NULL,
      word_id      TEXT NOT NULL,
      stability    REAL,
      difficulty   REAL,
      reps         INTEGER DEFAULT 0,
      lapses       INTEGER DEFAULT 0,
      next_review  INTEGER,
      updated_at   INTEGER NOT NULL,
      PRIMARY KEY (user_id, word_id)
    )
  `);
  await database.execute(`
    CREATE TABLE IF NOT EXISTS english_study_settings (
      key         TEXT PRIMARY KEY,
      value       TEXT NOT NULL,
      updated_at  INTEGER NOT NULL
    )
  `);
  await database.execute(`
    CREATE TABLE IF NOT EXISTS english_study_sync_meta (
      id              INTEGER PRIMARY KEY CHECK (id = 1),
      device_id       TEXT NOT NULL,
      last_sync_at    INTEGER DEFAULT 0,
      local_seq       INTEGER DEFAULT 0
    )
  `);
  await database.execute(`
    CREATE TABLE IF NOT EXISTS english_study_wordbook (
      word_id    TEXT PRIMARY KEY,
      added_at   INTEGER NOT NULL,
      note       TEXT,
      FOREIGN KEY (word_id) REFERENCES english_study_words(id)
    )
  `);
}
