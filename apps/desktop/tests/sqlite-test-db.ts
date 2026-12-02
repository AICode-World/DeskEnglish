/**
 * 测试用的内存 SQLite 适配器。
 *
 * 仓储层用 $1 这类具名占位符（与 Tauri 插件一致），
 * 这里换成 SQLite 的 ?N 形式，参数顺序不变，SQL 文本保持原样。
 */
import { DatabaseSync } from 'node:sqlite';
import type { SqlExecutor } from '../src/db/sql';

const toPositional = (query: string): string => query.replace(/\$(\d+)/g, (_m, n: string) => `?${n}`);

export interface TestDb {
  sql: SqlExecutor;
  raw: DatabaseSync;
}

export function createTestDb(): TestDb {
  const raw = new DatabaseSync(':memory:');
  const sql: SqlExecutor = {
    async select<T>(query: string, params: unknown[] = []): Promise<T> {
      return raw.prepare(toPositional(query)).all(...(params as never[])) as T;
    },
    async execute(query: string, params: unknown[] = []): Promise<unknown> {
      return raw.prepare(toPositional(query)).run(...(params as never[]));
    },
  };
  return { sql, raw };
}

/** 建最小可用的词库表：真实库里这张表由 words.db 资源提供 */
export function seedWords(db: TestDb): void {
  db.raw.exec(`
    CREATE TABLE IF NOT EXISTS english_study_words (
      id TEXT PRIMARY KEY,
      word TEXT NOT NULL,
      phonetic TEXT,
      definition TEXT NOT NULL,
      example TEXT,
      book_tag TEXT
    )
  `);
  const insert = db.raw.prepare(
    `INSERT INTO english_study_words (id, word, phonetic, definition, example, book_tag)
     VALUES (?, ?, ?, ?, ?, ?)`
  );
  insert.run('1', 'abandon', '/əˈbændən/', 'v. 放弃', null, 'cet4_full');
  insert.run('2', 'ability', '/əˈbɪləti/', 'n. 能力', null, 'cet4_full');
  insert.run('3', 'abandon', '/əˈbændən/', 'v. 放弃；抛弃', null, 'cet6');
  insert.run('4', 'zone', '/zəʊn/', 'n. 区域', null, 'cet6');
}

/** 建状态表：与生产表结构一致 */
export function seedStates(db: TestDb): void {
  db.raw.exec(`
    CREATE TABLE IF NOT EXISTS english_study_user_word_state (
      user_id TEXT NOT NULL,
      word_id TEXT NOT NULL,
      stability REAL,
      difficulty REAL,
      reps INTEGER DEFAULT 0,
      lapses INTEGER DEFAULT 0,
      next_review INTEGER,
      updated_at INTEGER NOT NULL,
      PRIMARY KEY (user_id, word_id)
    )
  `);
}

/** 写入一条词状态 */
export function insertState(
  db: TestDb,
  userId: string,
  wordId: string,
  nextReview: number
): void {
  db.raw
    .prepare(
      `INSERT INTO english_study_user_word_state
         (user_id, word_id, stability, difficulty, reps, lapses, next_review, updated_at)
       VALUES (?, ?, 1, 5, 1, 0, ?, 0)`
    )
    .run(userId, wordId, nextReview);
}
