/**
 * 本地 SQLite 封装（tauri-plugin-sql）
 * 负责：建表、词库加载、复习事件写入、词状态缓存、设置读写
 * 表名与服务端保持一致：english_study_ 前缀
 */
import Database from '@tauri-apps/plugin-sql';
import { invoke } from '@tauri-apps/api/core';
import type { SyncEventInput } from '@desk-english/shared/sync';

let db: Database | null = null;

/** 初始化数据库：先导入内置词库，再连接并建业务表 */
export async function initDb(): Promise<void> {
  // plugin-sql 只会在 appdata 建空库，不会自动复制打包资源；
  // 这里显式把 resources/words.db 合并进运行时库（幂等，不覆盖复习数据）。
  await invoke('ensure_wordbook');
  db = await Database.load('sqlite:words.db');
  await createTables();
}

function getDb(): Database {
  if (!db) throw new Error('数据库未初始化，请先调用 initDb()');
  return db;
}

/** 建表（IF NOT EXISTS，幂等） */
async function createTables(): Promise<void> {
  const database = getDb();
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

/** ============ 词库查询 ============ */

export interface WordRow {
  id: string;
  word: string;
  phonetic: string | null;
  definition: string;
  example: string | null;
  book_tag: string | null;
}

/** 获取所有可用词库标签 */
export async function listBookTags(): Promise<string[]> {
  const rows = await getDb().select<Array<{ book_tag: string }>>(
    `SELECT DISTINCT book_tag FROM english_study_words ORDER BY book_tag`
  );
  return rows.map(r => r.book_tag);
}

/** 按词书取词（分页） */
export async function listWords(bookTag: string, limit = 50, offset = 0): Promise<WordRow[]> {
  return getDb().select<WordRow[]>(
    `SELECT id, word, phonetic, definition, example, book_tag
     FROM english_study_words WHERE book_tag = $1
     ORDER BY id LIMIT $2 OFFSET $3`,
    [bookTag, limit, offset]
  );
}

/** 取今日待复习词（关联本地缓存的 FSRS 状态） */
export async function listDueWords(
  userId: string | null,
  bookTag: string,
  limit = 20
): Promise<WordRow[]> {
  if (!userId) {
    // 未登录：从指定词库取新词
    return listWords(bookTag, limit);
  }
  return getDb().select<WordRow[]>(
    `SELECT w.id, w.word, w.phonetic, w.definition, w.example, w.book_tag
     FROM english_study_words w
     LEFT JOIN english_study_user_word_state s
       ON s.word_id = w.id AND s.user_id = $1
     WHERE w.book_tag = $4
       AND (s.next_review IS NULL OR s.next_review <= $2)
     ORDER BY COALESCE(s.next_review, 0)
     LIMIT $3`,
    [userId, Date.now(), limit, bookTag]
  );
}

/** 获取词库统计信息 */
export async function getBookStats(bookTag: string): Promise<{ total: number }> {
  const rows = await getDb().select<Array<{ cnt: number }>>(
    `SELECT COUNT(*) as cnt FROM english_study_words WHERE book_tag = $1`,
    [bookTag]
  );
  return { total: rows[0]?.cnt || 0 };
}

/** 获取每日学习目标（默认20） */
export async function getDailyGoal(): Promise<number> {
  const val = await getSetting('daily_goal');
  return val ? parseInt(val, 10) : 20;
}

/** 设置每日学习目标 */
export async function setDailyGoal(goal: number): Promise<void> {
  if (goal < 5 || goal > 100) {
    throw new Error('每日目标应在 5-100 之间');
  }
  await setSetting('daily_goal', String(goal));
}

/** 获取当前选中的词库（默认cet4_full） */
export async function getCurrentBook(): Promise<string> {
  const val = await getSetting('current_book');
  return val || 'cet4_full';
}

/** 设置当前词库 */
export async function setCurrentBook(tag: string): Promise<void> {
  await setSetting('current_book', tag);
}

/** ============ 全局搜索（所有词库 + 专业词典）============ */

export interface SearchResult {
  /** 结果来源：word=背单词词库，dict=专业词典 */
  kind: 'word' | 'dict';
  /** 词条 / 术语 */
  term: string;
  phonetic: string | null;
  /** 释义 */
  definition: string;
  /** 中文名（专业词典才有） */
  zh: string | null;
  /** 领域 / 词库标签 */
  source: string;
  /** 词库中文名或词典来源 */
  sourceLabel: string;
}

/** 中文领域/词库标签 → 可读名称 */
const LABEL_MAP: Record<string, string> = {
  // 考试词库
  primary: '小学英语',
  middle_core: '初中核心800',
  middle_full: '中考词汇',
  high: '高中词汇',
  cet4_high: '四级高频700',
  cet4_mid: '四级高频1000',
  cet4_full: '四级完整',
  cet6: '六级词汇',
  postgraduate: '考研词汇',
  toefl: '托福词汇',
  ielts: '雅思词汇',
  gre_abridged: 'GRE精简',
  gre_full: 'GRE完整',
  business: '商务英语',
  // 词典领域
  medical: '医学',
  clinical: '临床医学',
  tcm: '中医学',
  public_health: '公共卫生',
  health_admin: '医疗机构',
  legal: '法律',
  finance: '金融',
  computer: '计算机',
};

export function fieldLabel(key: string | null | undefined): string {
  if (!key) return '其他';
  return LABEL_MAP[key] ?? key;
}

/**
 * 全局搜索：同时查背单词词库和专业词典。
 * - 英文按前缀匹配（用户输入 esc 能出 escape, escort...）
 * - 中文按包含匹配（用户输入「诊断」能出 诊断/诊断学/诊断标准）
 * - 结果去重：同一 term + definition 只留一条
 */
export async function searchAll(
  query: string,
  limit = 40
): Promise<SearchResult[]> {
  const q = query.trim();
  if (!q) return [];

  const lower = q.toLowerCase();
  const like = `%${q}%`;
  const lowerLike = `${lower}%`;

  // 1) 背单词词库：单词前缀匹配 + 释义包含
  //    GROUP BY word：同一个词会出现在多个词库里（四级/六级/考研都收），
  //    合并成一条并用 GROUP_CONCAT 收集所属词库，避免列表里同一词重复出现。
  const wordRows = await getDb().select<
    Array<{
      word: string;
      phonetic: string | null;
      definition: string;
      books: string | null;
    }>
  >(
    `SELECT word,
            MAX(phonetic)        AS phonetic,
            MAX(definition)      AS definition,
            GROUP_CONCAT(DISTINCT book_tag) AS books
     FROM english_study_words
     WHERE lower(word) LIKE $1 OR definition LIKE $2
     GROUP BY lower(word)
     ORDER BY CASE WHEN lower(word) = $3 THEN 0
                   WHEN lower(word) LIKE $1 THEN 1
                   ELSE 2 END,
              length(word)
     LIMIT $4`,
    [lowerLike, like, lower, limit]
  );

  const results: SearchResult[] = wordRows.map((r) => ({
    kind: 'word' as const,
    term: r.word,
    phonetic: r.phonetic,
    definition: r.definition,
    zh: null,
    source: r.books ?? '',
    sourceLabel: (r.books ?? '')
      .split(',')
      .filter(Boolean)
      .map(fieldLabel)
      .slice(0, 3)
      .join(' / '),
  }));

  // 2) 专业词典（表可能不存在，旧版本用户升级时兜底）
  try {
    const dictRows = await getDb().select<
      Array<{
        term: string;
        zh: string | null;
        en: string | null;
        field: string | null;
        source: string | null;
        definition: string;
      }>
    >(
      `SELECT term, zh, en, field, source, definition
       FROM dictionary
       WHERE term_lower LIKE $1 OR zh LIKE $2
       ORDER BY CASE WHEN term_lower = $3 THEN 0
                     WHEN term_lower LIKE $1 THEN 1
                     ELSE 2 END,
                length(term)
       LIMIT $4`,
      [lowerLike, like, lower, limit]
    );
    for (const r of dictRows) {
      results.push({
        kind: 'dict',
        term: r.term,
        phonetic: null,
        definition: r.definition || r.zh || '',
        zh: r.zh,
        source: r.field ?? '',
        sourceLabel: `${fieldLabel(r.field)}${r.source ? ' · ' + r.source : ''}`,
      });
    }
  } catch {
    // dictionary 表不存在：忽略，只返回词库结果
  }

  // 3) 去重并截断
  const seen = new Set<string>();
  const out: SearchResult[] = [];
  for (const r of results) {
    const key = `${r.term.toLowerCase()}|${r.definition.slice(0, 40)}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(r);
    if (out.length >= limit) break;
  }
  return out;
}

/** 词典条目总数（用于设置页展示） */
export async function getDictionaryCount(): Promise<number> {
  try {
    const rows = await getDb().select<Array<{ cnt: number }>>(
      `SELECT COUNT(*) as cnt FROM dictionary`
    );
    return rows[0]?.cnt || 0;
  } catch {
    return 0;
  }
}

/** 词库内容版本（由 db_seed.rs 写入，升级时用于判断是否需要刷新） */
export async function getSeedVersion(): Promise<number> {
  try {
    const rows = await getDb().select<Array<{ value: string }>>(
      `SELECT value FROM seed_meta WHERE key = 'seed_version'`
    );
    return rows[0] ? parseInt(rows[0].value, 10) || 0 : 0;
  } catch {
    return 0;
  }
}

/** 全部词库总词数（设置页展示规模） */
export async function getTotalWordCount(): Promise<number> {
  try {
    const rows = await getDb().select<Array<{ cnt: number }>>(
      `SELECT COUNT(*) as cnt FROM english_study_words`
    );
    return rows[0]?.cnt || 0;
  } catch {
    return 0;
  }
}

/** ============ 复习事件 ============ */

/** 写入一条复习事件（本地先落盘，等待同步） */
export async function addReviewEvent(
  event: SyncEventInput,
  userId: string | null
): Promise<void> {
  await getDb().execute(
    `INSERT INTO english_study_review_events
       (event_id, user_id, word_id, grade, reviewed_at, device_id, synced)
     VALUES ($1, $2, $3, $4, $5, $6, 0)
     ON CONFLICT(event_id) DO NOTHING`,
    [event.eventId, userId, event.wordId, event.grade, event.reviewedAt, event.deviceId]
  );
  // 同步递增本地序号
  await getDb().execute(
    `UPDATE english_study_sync_meta SET local_seq = local_seq + 1 WHERE id = 1`
  );
}

/** 读取待同步事件（SQL 列别名映射为 TS 驼峰字段名） */
export async function listUnsyncedEvents(): Promise<
  Array<SyncEventInput & { user_id: string | null }>
> {
  return getDb().select<Array<SyncEventInput & { user_id: string | null }>>(
    `SELECT event_id AS eventId, user_id AS user_id, word_id AS wordId,
            grade, reviewed_at AS reviewedAt, device_id AS deviceId
     FROM english_study_review_events WHERE synced = 0 ORDER BY reviewed_at`
  );
}

/** 标记为已同步 */
export async function markEventsSynced(eventIds: string[]): Promise<void> {
  if (eventIds.length === 0) return;
  const placeholders = eventIds.map((_, i) => `$${i + 1}`).join(',');
  await getDb().execute(
    `UPDATE english_study_review_events SET synced = 1 WHERE event_id IN (${placeholders})`,
    eventIds
  );
}

/** ============ 同步元数据 ============ */

export interface SyncMeta {
  device_id: string;
  last_sync_at: number;
  local_seq: number;
}

/** 获取或初始化同步元数据（device_id 首次生成） */
export async function getSyncMeta(): Promise<SyncMeta> {
  const rows = await getDb().select<SyncMeta[]>(
    `SELECT device_id, last_sync_at, local_seq FROM english_study_sync_meta WHERE id = 1`
  );
  if (rows.length > 0) return rows[0];
  const deviceId = crypto.randomUUID();
  await getDb().execute(
    `INSERT INTO english_study_sync_meta (id, device_id, last_sync_at, local_seq)
     VALUES (1, $1, 0, 0)`,
    [deviceId]
  );
  return { device_id: deviceId, last_sync_at: 0, local_seq: 0 };
}

/** 更新同步游标 */
export async function updateSyncCursor(serverTime: number): Promise<void> {
  await getDb().execute(`UPDATE english_study_sync_meta SET last_sync_at = $1 WHERE id = 1`, [
    serverTime,
  ]);
}

/** ============ 词状态缓存 ============ */

/** 覆盖式写入服务端下发的词状态 */
export async function upsertWordStates(
  userId: string,
  states: Array<{
    wordId: string;
    stability: number;
    difficulty: number;
    reps: number;
    lapses: number;
    nextReview: number;
    updatedAt: number;
  }>
): Promise<void> {
  for (const s of states) {
    await getDb().execute(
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

/** ============ 设置 ============ */

export async function getSetting(key: string): Promise<string | null> {
  const rows = await getDb().select<Array<{ value: string }>>(
    `SELECT value FROM english_study_settings WHERE key = $1`,
    [key]
  );
  return rows[0]?.value ?? null;
}

export async function setSetting(key: string, value: string): Promise<void> {
  await getDb().execute(
    `INSERT INTO english_study_settings (key, value, updated_at) VALUES ($1, $2, $3)
     ON CONFLICT(key) DO UPDATE SET value=excluded.value, updated_at=excluded.updated_at`,
    [key, value, Date.now()]
  );
}
