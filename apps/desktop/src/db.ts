/**
 * 本地数据访问门面（tauri-plugin-sql）。
 *
 * 业务代码只依赖这一层暴露的函数，具体 SQL 按聚合拆在 db/ 目录下：
 * 词库查询、复习事件、同步元数据、设置各管一摊。
 * 这里只负责连接、建表，以及把调用转发给对应仓储。
 */
import Database from '@tauri-apps/plugin-sql';
import { invoke } from '@tauri-apps/api/core';
import type { SyncEventInput } from '@desk-english/shared/sync';
import { createTables } from './db/schema';
import { createReviewRepository, type WordStateInput } from './db/review';
import { createSettingRepository } from './db/settings';
import { createSyncMetaRepository, type SyncMeta } from './db/sync-meta';
import { createWordRepository, type SearchResult, type WordRow } from './db/words';
import type { SqlExecutor } from './db/sql';

export type { SearchResult, WordRow, SyncMeta, WordStateInput };

let db: Database | null = null;

/** 初始化数据库：先导入内置词库，再连接并建业务表 */
export async function initDb(): Promise<void> {
  // plugin-sql 只会在 appdata 建空库，不会自动复制打包资源；
  // 这里显式把 resources/words.db 合并进运行时库（幂等，不覆盖复习数据）。
  await invoke('ensure_wordbook');
  db = await Database.load('sqlite:words.db');
  await createTables(executor);
}

function getDb(): Database {
  if (!db) throw new Error('数据库未初始化，请先调用 initDb()');
  return db;
}

/** 把插件连接适配成仓储要求的执行器：连接在 initDb 之后才可用 */
const executor: SqlExecutor = {
  select: <T,>(sql: string, params?: unknown[]): Promise<T> => getDb().select<T>(sql, params),
  execute: (sql: string, params?: unknown[]): Promise<unknown> => getDb().execute(sql, params),
};

const words = createWordRepository(executor);
const reviews = createReviewRepository(executor);
const meta = createSyncMetaRepository(executor);
const settings = createSettingRepository(executor);

/** ============ 词库 ============ */

export const listBookTags = (): Promise<string[]> => words.listBookTags();

export const listDueWords = (
  userId: string | null,
  bookTag: string,
  limit = 20,
  shuffle = false
): Promise<WordRow[]> => words.listDueWords(userId, bookTag, limit, shuffle);

export const listAdditionalWords = (
  userId: string | null,
  bookTag: string,
  limit: number,
  excludeIds: string[],
  shuffle = false
): Promise<WordRow[]> =>
  words.listAdditionalWords(userId, bookTag, limit, excludeIds, shuffle);

export const getBookStats = (bookTag: string): Promise<{ total: number }> =>
  words.getBookStats(bookTag);

export const searchAll = (query: string, limit = 40): Promise<SearchResult[]> =>
  words.searchAll(query, limit);

export const getDictionaryCount = (): Promise<number> => words.getDictionaryCount();

export const getTotalWordCount = (): Promise<number> => words.getTotalWordCount();

export const getSeedVersion = (): Promise<number> => words.getSeedVersion();

/** ============ 复习事件 ============ */

export const addReviewEvent = (event: SyncEventInput, userId: string | null): Promise<void> =>
  reviews.addReviewEvent(event, userId);

export const listUnsyncedEvents = (
  userId: string | null
): Promise<Array<SyncEventInput & { user_id: string | null }>> =>
  reviews.listUnsyncedEvents(userId);

export const markEventsSynced = (eventIds: string[]): Promise<void> =>
  reviews.markEventsSynced(eventIds);

export const upsertWordStates = (userId: string, states: WordStateInput[]): Promise<void> =>
  reviews.upsertWordStates(userId, states);

/** ============ 同步元数据 ============ */

export const getSyncMeta = (): Promise<SyncMeta> => meta.getSyncMeta();

export const updateSyncCursor = (serverTime: number): Promise<void> =>
  meta.updateSyncCursor(serverTime);

/** ============ 设置 ============ */

export const getSetting = (key: string): Promise<string | null> => settings.getSetting(key);

export const setSetting = (key: string, value: string): Promise<void> =>
  settings.setSetting(key, value);

/** 每日学习目标：未设置时按 20 个词 */
export const getDailyGoal = (): Promise<number> => settings.getDailyGoal(20);

export const setDailyGoal = (goal: number): Promise<void> => settings.setDailyGoal(goal);

export const getCurrentBook = (): Promise<string> => settings.getCurrentBook();

export const setCurrentBook = (tag: string): Promise<void> => settings.setCurrentBook(tag);
