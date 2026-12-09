/**
 * 词库仓储的行为验证：取词规则与搜索合并。
 * 用真实 SQLite 执行仓储里的 SQL，验的是语句本身而不是替身。
 */
import { beforeEach, describe, expect, it } from 'vitest';
import { createWordRepository } from '../src/db/words';
import { createTestDb, insertState, seedStates, seedWords, type TestDb } from './sqlite-test-db';

let db: TestDb;
let words: ReturnType<typeof createWordRepository>;

beforeEach(() => {
  db = createTestDb();
  seedWords(db);
  seedStates(db);
  words = createWordRepository(db.sql);
});

describe('取今日待复习词', () => {
  it('未登录时按词书取新词，不查状态', async () => {
    const rows = await words.listDueWords(null, 'cet4_full', 10);
    expect(rows.map((r) => r.word)).toEqual(['abandon', 'ability']);
  });

  it('只取当前词书里的词', async () => {
    const rows = await words.listDueWords(null, 'cet6', 10);
    expect(new Set(rows.map((r) => r.book_tag))).toEqual(new Set(['cet6']));
  });

  it('已到期的词先出现，未到期的不出现', async () => {
    const now = Date.now();
    insertState(db, 'u1', '1', now - 60_000); // 已过期
    insertState(db, 'u1', '2', now + 86_400_000); // 明天才到期

    const rows = await words.listDueWords('u1', 'cet4_full', 10);
    expect(rows.map((r) => r.word)).toEqual(['abandon']);
  });

  it('没有状态的词视为新词，排在到期词前面', async () => {
    const now = Date.now();
    insertState(db, 'u1', '1', now - 60_000);

    const rows = await words.listDueWords('u1', 'cet4_full', 10);
    expect(rows.map((r) => r.word)).toEqual(['ability', 'abandon']);
  });

  it('别人的状态不影响本次取词', async () => {
    const now = Date.now();
    insertState(db, 'u2', '1', now + 86_400_000);

    const rows = await words.listDueWords('u1', 'cet4_full', 10);
    expect(rows.map((r) => r.word)).toEqual(['abandon', 'ability']);
  });

  it('按 limit 截断', async () => {
    const rows = await words.listDueWords(null, 'cet4_full', 1);
    expect(rows).toHaveLength(1);
  });

  it('随机学习仍然只返回当前词库且不重复', async () => {
    const rows = await words.listDueWords(null, 'cet4_full', 10, true);
    expect(new Set(rows.map((r) => r.book_tag))).toEqual(new Set(['cet4_full']));
    expect(new Set(rows.map((r) => r.id)).size).toBe(rows.length);
  });

  it('追加新词时排除当前轮次已有词，不会从头重载', async () => {
    const rows = await words.listAdditionalWords(null, 'cet4_full', 10, ['1']);
    expect(rows.map((r) => r.word)).toEqual(['ability']);
  });

  it('登录时追加词仍遵守到期条件并排除已有词', async () => {
    const now = Date.now();
    insertState(db, 'u1', '1', now - 60_000);
    insertState(db, 'u1', '2', now + 86_400_000);

    const rows = await words.listAdditionalWords('u1', 'cet4_full', 10, ['1']);
    expect(rows).toEqual([]);
  });

  it('随机追加模式仍排除当前轮次已有词', async () => {
    const rows = await words.listAdditionalWords(null, 'cet4_full', 10, ['1'], true);
    expect(rows.map((r) => r.word)).toEqual(['ability']);
  });
});

describe('搜索', () => {
  it('同一个词跨词库合并为一条，并标出所属词库', async () => {
    const results = await words.searchAll('abandon');
    const exact = results.filter((r) => r.term === 'abandon');
    expect(exact).toHaveLength(1);
    expect(exact[0].sourceLabel).toContain('四级完整');
    expect(exact[0].sourceLabel).toContain('六级词汇');
  });

  it('英文按前缀匹配且精确命中排最前', async () => {
    const results = await words.searchAll('abi');
    expect(results[0].term).toBe('ability');
  });

  it('中文释义可搜', async () => {
    const results = await words.searchAll('能力');
    expect(results.map((r) => r.term)).toContain('ability');
  });

  it('词典表存在时与词库结果合并', async () => {
    db.raw.exec(`CREATE TABLE dictionary (
      term TEXT, term_lower TEXT, zh TEXT, en TEXT, field TEXT, source TEXT, definition TEXT
    )`);
    db.raw
      .prepare(`INSERT INTO dictionary VALUES ('abandonment','abandonment','放弃','','legal','民法典','n. 遗弃')`)
      .run();

    const results = await words.searchAll('abandon');
    expect(results.map((r) => r.term)).toContain('abandonment');
    expect(results.find((r) => r.term === 'abandonment')?.sourceLabel).toContain('法律');
  });

  it('词典表不存在时只返回词库结果', async () => {
    const results = await words.searchAll('abandon');
    expect(results.length).toBeGreaterThan(0);
    expect(results.every((r) => r.kind === 'word')).toBe(true);
  });

  it('空查询不返回任何结果', async () => {
    expect(await words.searchAll('   ')).toEqual([]);
  });
});
