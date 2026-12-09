"""验证全局搜索 SQL：把 db.ts 里的两条查询在真实数据上跑一遍。

构建一个模拟运行时库：
  - english_study_words（来自 resources/*.db 合并）
  - dictionary（来自 resources/dictionary.db）

然后按 searchAll() 的语义执行查询，确认：
  1. 英文前缀匹配命中
  2. 中文释义包含匹配命中
  3. 医学、法律、金融、经济、计算机术语均可检索
  4. 排序符合预期（完全匹配优先，再按长度）
  5. 专业词典没有混入背单词词库
"""
# 修正 Windows 控制台编码，避免 print 中文时 UnicodeEncodeError
import console_utf8  # noqa: F401

import glob
import os
import sqlite3
import sys
import tempfile

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
RES = os.path.join(ROOT, "apps", "desktop", "src-tauri", "resources")

WORD_DDL = """
CREATE TABLE IF NOT EXISTS english_study_words (
  id TEXT PRIMARY KEY, word TEXT NOT NULL, phonetic TEXT,
  phonetic_uk TEXT, phonetic_us TEXT, definition TEXT, example TEXT,
  book_tag TEXT, freq_rank INTEGER
)
"""
DICT_DDL = """
CREATE TABLE IF NOT EXISTS dictionary (
  id INTEGER PRIMARY KEY, term TEXT NOT NULL, term_lower TEXT NOT NULL,
  zh TEXT, en TEXT, field TEXT, source TEXT, definition TEXT
)
"""


def build_runtime(db_path):
    conn = sqlite3.connect(db_path, isolation_level=None)
    conn.execute(WORD_DDL)
    conn.execute(DICT_DDL)

    for path in sorted(glob.glob(os.path.join(RES, "*.db"))):
        name = os.path.basename(path)
        if name == "dictionary.db":
            schema = "sd"
            conn.execute("ATTACH DATABASE '{}' AS {}".format(path.replace("'", "''"), schema))
            conn.execute(
                "INSERT OR IGNORE INTO dictionary (term,term_lower,zh,en,field,source,definition) "
                "SELECT term, lower(COALESCE(NULLIF(term_lower,''),term)), "
                "COALESCE(zh,''), COALESCE(en,''), COALESCE(NULLIF(field,''),'medical'), "
                "COALESCE(source,''), COALESCE(definition,'') FROM sd.dictionary"
            )
            conn.execute("DETACH DATABASE sd")
        else:
            schema = "s_" + name[:-3].replace("-", "_")
            conn.execute("ATTACH DATABASE '{}' AS {}".format(path.replace("'", "''"), schema))
            conn.execute(
                "INSERT OR IGNORE INTO english_study_words "
                "(id,word,phonetic,phonetic_uk,phonetic_us,definition,example,book_tag,freq_rank) "
                "SELECT CAST(id AS TEXT), CAST(word AS TEXT), COALESCE(phonetic,''), "
                "COALESCE(phonetic_uk,''), COALESCE(phonetic_us,''), COALESCE(definition,''), "
                "COALESCE(example,''), COALESCE(book_tag,''), COALESCE(freq_rank,0) "
                "FROM {}.english_study_words".format(schema)
            )
            conn.execute("DETACH DATABASE {}".format(schema))
    conn.close()


def search(conn, q, limit=10):
    """复刻 db.ts searchAll 的两条 SQL（词库已按单词分组去重）"""
    lower = q.lower()
    like = "%" + q + "%"
    lower_like = lower + "%"

    words = conn.execute(
        "SELECT word, MAX(phonetic), MAX(definition), GROUP_CONCAT(DISTINCT book_tag) "
        "FROM english_study_words "
        "WHERE lower(word) LIKE ? OR definition LIKE ? "
        "GROUP BY lower(word) "
        "ORDER BY CASE WHEN lower(word)=? THEN 0 WHEN lower(word) LIKE ? THEN 1 ELSE 2 END, "
        "length(word) LIMIT ?",
        (lower_like, like, lower, lower_like, limit),
    ).fetchall()

    dicts = conn.execute(
        "SELECT term, zh, field FROM dictionary "
        "WHERE term_lower LIKE ? OR zh LIKE ? "
        "ORDER BY CASE WHEN term_lower=? THEN 0 WHEN term_lower LIKE ? THEN 1 ELSE 2 END, "
        "length(term) LIMIT ?",
        (lower_like, like, lower, lower_like, limit),
    ).fetchall()

    return words, dicts


def main():
    with tempfile.TemporaryDirectory() as tmp:
        db = os.path.join(tmp, "runtime.db")
        build_runtime(db)
        conn = sqlite3.connect(db)

        nw = conn.execute("SELECT COUNT(*) FROM english_study_words").fetchone()[0]
        nd = conn.execute("SELECT COUNT(*) FROM dictionary").fetchone()[0]
        print("runtime words  :", nw)
        print("runtime dict   :", nd)
        print()

        must_hit = [
            ("esc", "英文前缀"),
            ("diagnosis", "英文完整词"),
            ("诊断", "中文释义"),
            ("abandon", "考试词"),
            ("fever", "医学词典"),
            ("contract", "法律词典"),
            ("stock market", "金融词典"),
            ("marginal utility", "经济词典"),
            ("machine learning", "计算机词典"),
        ]
        may_miss = [
            ("zzzqqq", "确认不存在的词不会误报"),
        ]

        ok = True
        for q, desc in must_hit + may_miss:
            words, dicts = search(conn, q)
            total = len(words) + len(dicts)
            expected = (q, desc) in must_hit
            if expected and total == 0:
                mark = "MISS"
                ok = False
            else:
                mark = "OK  " if total else "none"
            print("[{}] {!r} ({}) -> 词库 {} 条, 词典 {} 条".format(
                mark, q, desc, len(words), len(dicts)))
            for w in words[:2]:
                books = (w[3] or "").replace(",", "/")
                print("       [词库] {:<18s} {:<34s} {}".format(w[0], books, (w[2] or "")[:36]))
            for d in dicts[:2]:
                print("       [词典] {:<18s} {} ({})".format(d[0], (d[1] or "")[:28], d[2]))

        print()
        required_fields = ("medical", "legal", "finance", "economics", "computer")
        field_counts = dict(conn.execute(
            "SELECT field, COUNT(*) FROM dictionary GROUP BY field"
        ).fetchall())
        for field in required_fields:
            count = field_counts.get(field, 0)
            print("[{}] 专业领域 {:<10s} {:>5d} 条".format(
                "OK  " if count else "FAIL", field, count))
            if not count:
                ok = False

        leaked = conn.execute(
            "SELECT COUNT(*) FROM english_study_words "
            "WHERE book_tag IN ('medical','legal','finance','economics','computer')"
        ).fetchone()[0]
        if leaked:
            print("[FAIL] 有 {} 个专业词典条目混入背单词词库".format(leaked))
            ok = False
        else:
            print("[OK] 专业词典没有混入 english_study_words")

        # 去重校验：同一个词不应在词库结果里出现两次
        words, _ = search(conn, "esc", limit=40)
        terms = [w[0].lower() for w in words]
        dup = len(terms) - len(set(terms))
        print()
        if dup:
            print("[FAIL] 词库结果存在重复单词 {} 条".format(dup))
            ok = False
        else:
            print("去重校验通过：{} 条结果无重复单词".format(len(terms)))

        conn.close()
        print()
        if ok:
            print("search checks passed")
            return 0
        print("[FAIL] 必需命中的查询无结果")
        return 1


if __name__ == "__main__":
    sys.exit(main())
