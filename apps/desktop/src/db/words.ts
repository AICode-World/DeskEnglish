/**
 * 词库仓储：内置词库与专业词典的查询。
 *
 * 内置词库是只读数据，随安装包分发；专业词典表由词库升级写入，
 * 旧版本库里可能还没有这张表，因此词典相关查询都按「表可能不存在」处理。
 */
import type { SqlExecutor } from './sql';

export interface WordRow {
  id: string;
  word: string;
  phonetic: string | null;
  definition: string;
  example: string | null;
  book_tag: string | null;
}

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

function fieldLabel(key: string | null | undefined): string {
  if (!key) return '其他';
  return LABEL_MAP[key] ?? key;
}

/** 搜索时使用的匹配串：英文按前缀，中文按包含 */
interface MatchPatterns {
  lower: string;
  lowerLike: string;
  like: string;
}

function toPatterns(query: string): MatchPatterns {
  const lower = query.toLowerCase();
  return { lower, lowerLike: `${lower}%`, like: `%${query}%` };
}

export function createWordRepository(db: SqlExecutor) {
  /** 获取所有可用词库标签 */
  async function listBookTags(): Promise<string[]> {
    const rows = await db.select<Array<{ book_tag: string }>>(
      `SELECT DISTINCT book_tag FROM english_study_words ORDER BY book_tag`
    );
    return rows.map((r) => r.book_tag);
  }

  /** 按词书取词（分页） */
  async function listWords(bookTag: string, limit = 50, offset = 0): Promise<WordRow[]> {
    return db.select<WordRow[]>(
      `SELECT id, word, phonetic, definition, example, book_tag
       FROM english_study_words WHERE book_tag = $1
       ORDER BY id LIMIT $2 OFFSET $3`,
      [bookTag, limit, offset]
    );
  }

  /**
   * 取今日待复习词：把本地缓存的 FSRS 状态左连接进来，
   * 到期时间已过的词排在前面；没有状态的词视为新词，随时可学。
   */
  async function listDueWords(
    userId: string | null,
    bookTag: string,
    limit = 20
  ): Promise<WordRow[]> {
    if (!userId) {
      // 未登录：从指定词库取新词
      return listWords(bookTag, limit);
    }
    return db.select<WordRow[]>(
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

  /** 词库规模（设置页展示） */
  async function getBookStats(bookTag: string): Promise<{ total: number }> {
    const rows = await db.select<Array<{ cnt: number }>>(
      `SELECT COUNT(*) as cnt FROM english_study_words WHERE book_tag = $1`,
      [bookTag]
    );
    return { total: rows[0]?.cnt || 0 };
  }

  /**
   * 背单词词库内的搜索。
   * GROUP BY word：同一个词会出现在多个词库里（四级/六级/考研都收），
   * 合并成一条并用 GROUP_CONCAT 收集所属词库，避免列表里同一词重复出现。
   */
  async function searchWords(patterns: MatchPatterns, limit: number): Promise<SearchResult[]> {
    const rows = await db.select<
      Array<{ word: string; phonetic: string | null; definition: string; books: string | null }>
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
      [patterns.lowerLike, patterns.like, patterns.lower, limit]
    );

    return rows.map((r) => ({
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
  }

  /** 专业词典内搜索；表不存在时返回空列表 */
  async function searchDictionary(patterns: MatchPatterns, limit: number): Promise<SearchResult[]> {
    try {
      const rows = await db.select<
        Array<{
          term: string;
          zh: string | null;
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
        [patterns.lowerLike, patterns.like, patterns.lower, limit]
      );
      return rows.map((r) => ({
        kind: 'dict' as const,
        term: r.term,
        phonetic: null,
        definition: r.definition || r.zh || '',
        zh: r.zh,
        source: r.field ?? '',
        sourceLabel: `${fieldLabel(r.field)}${r.source ? ' · ' + r.source : ''}`,
      }));
    } catch {
      // dictionary 表不存在：旧版本升级上来的库还没这张表，只返回词库结果
      return [];
    }
  }

  /** 同一 term + 释义开头相同视为重复，保留先出现的（词库结果在前，排序更优） */
  function dedupe(results: SearchResult[], limit: number): SearchResult[] {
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

  /** 全局搜索：词库前缀匹配 + 词典包含匹配，合并去重后截断 */
  async function searchAll(query: string, limit = 40): Promise<SearchResult[]> {
    const q = query.trim();
    if (!q) return [];

    const patterns = toPatterns(q);
    const [fromWords, fromDict] = await Promise.all([
      searchWords(patterns, limit),
      searchDictionary(patterns, limit),
    ]);
    return dedupe([...fromWords, ...fromDict], limit);
  }

  /** 词典条目总数（设置页展示） */
  async function getDictionaryCount(): Promise<number> {
    try {
      const rows = await db.select<Array<{ cnt: number }>>(`SELECT COUNT(*) as cnt FROM dictionary`);
      return rows[0]?.cnt || 0;
    } catch {
      return 0;
    }
  }

  /** 全部词库总词数（设置页展示规模） */
  async function getTotalWordCount(): Promise<number> {
    try {
      const rows = await db.select<Array<{ cnt: number }>>(
        `SELECT COUNT(*) as cnt FROM english_study_words`
      );
      return rows[0]?.cnt || 0;
    } catch {
      return 0;
    }
  }

  /** 词库内容版本（由 db_seed.rs 写入，用于判断是否需要刷新） */
  async function getSeedVersion(): Promise<number> {
    try {
      const rows = await db.select<Array<{ value: string }>>(
        `SELECT value FROM seed_meta WHERE key = 'seed_version'`
      );
      return rows[0] ? parseInt(rows[0].value, 10) || 0 : 0;
    } catch {
      return 0;
    }
  }

  return {
    listBookTags,
    listWords,
    listDueWords,
    getBookStats,
    searchAll,
    getDictionaryCount,
    getTotalWordCount,
    getSeedVersion,
  };
}
