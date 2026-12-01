"""模拟 db_seed.rs 的多词库合并逻辑，验证：
1. 每个词库都能合并进主表
2. phonetic 列被正确回填（前端 WordRow.phonetic 依赖它）
3. book_tag 与文件名一致，前端切换词库能查到词
4. 重复导入（发版二次启动）不会产生重复行

用 Python sqlite3 复刻 Rust 里的 ATTACH + INSERT SELECT 语义，只读源库、写到临时库。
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

MAIN_DDL = """
CREATE TABLE IF NOT EXISTS english_study_words (
  id          TEXT PRIMARY KEY,
  word        TEXT NOT NULL,
  phonetic    TEXT,
  phonetic_uk TEXT,
  phonetic_us TEXT,
  definition  TEXT,
  example     TEXT,
  book_tag    TEXT,
  freq_rank   INTEGER,
  created_at  TEXT DEFAULT CURRENT_TIMESTAMP
)
"""


def table_columns(conn, schema):
    rows = conn.execute("PRAGMA {}.table_info(english_study_words)".format(schema)).fetchall()
    return {r[1] for r in rows}


def build_exprs(cols, default_book):
    has = lambda c: c in cols  # noqa: E731

    if has("phonetic") and has("phonetic_uk"):
        phonetic = "COALESCE(NULLIF(phonetic,''), phonetic_uk, '')"
    elif has("phonetic"):
        phonetic = "COALESCE(phonetic,'')"
    elif has("phonetic_uk"):
        phonetic = "COALESCE(phonetic_uk,'')"
    else:
        phonetic = "''"

    # 与 Rust 保持一致：引用不存在的列会让 SQLite 直接报错，
    # 所以只有源表确有 phonetic 列时才回退到它
    if has("phonetic_uk"):
        uk = (
            "COALESCE(NULLIF(phonetic_uk,''), phonetic, '')"
            if has("phonetic")
            else "COALESCE(phonetic_uk,'')"
        )
    else:
        uk = phonetic
    if has("phonetic_us"):
        us = (
            "COALESCE(NULLIF(phonetic_us,''), phonetic, '')"
            if has("phonetic")
            else "COALESCE(phonetic_us,'')"
        )
    else:
        us = phonetic
    definition = "COALESCE(definition,'')" if has("definition") else "''"
    example = "COALESCE(example,'')" if has("example") else "''"
    book = (
        "COALESCE(NULLIF(book_tag,''), '{}')".format(default_book)
        if has("book_tag")
        else "'{}'".format(default_book)
    )
    if has("id"):
        wid = "CAST(id AS TEXT)"
    else:
        wid = "({}) || '-' || lower(CAST(word AS TEXT))".format(book)
    word = "CAST(word AS TEXT)" if has("word") else "''"
    return wid, word, phonetic, uk, us, definition, example, book


def merge(conn, schema, default_book):
    cols = table_columns(conn, schema)
    if not cols:
        return 0
    wid, word, ph, uk, us, dfn, ex, book = build_exprs(cols, default_book)
    sql = (
        "INSERT OR IGNORE INTO english_study_words "
        "(id, word, phonetic, phonetic_uk, phonetic_us, definition, example, book_tag) "
        "SELECT {w}, {wd}, {ph}, {uk}, {us}, {d}, {e}, {b} "
        "FROM {s}.english_study_words "
        "WHERE word IS NOT NULL AND TRIM(CAST(word AS TEXT)) <> ''"
    ).format(w=wid, wd=word, ph=ph, uk=uk, us=us, d=dfn, e=ex, b=book, s=schema)
    cur = conn.execute(sql)
    return cur.rowcount


def run_pass(db_path):
    """复刻 Rust 流程：逐词库 ATTACH → INSERT → COMMIT → DETACH"""
    conn = sqlite3.connect(db_path, isolation_level=None)  # autocommit，贴近 sqlx
    try:
        conn.execute(MAIN_DDL)
        files = sorted(glob.glob(os.path.join(RES, "*.db")))
        total = 0
        for path in files:
            tag = os.path.basename(path)[:-3]
            schema = "seed_" + tag.replace("-", "_").replace(".", "_")
            exists = conn.execute(
                "SELECT COUNT(*) FROM english_study_words WHERE book_tag = ?", (tag,)
            ).fetchone()[0]
            if exists:
                continue
            conn.execute("ATTACH DATABASE '{}' AS {}".format(path.replace("'", "''"), schema))
            n = merge(conn, schema, tag)
            conn.execute("DETACH DATABASE {}".format(schema))
            total += n
        return total
    finally:
        conn.close()


def inspect(db_path):
    conn = sqlite3.connect(db_path)
    try:
        rows = conn.execute(
            "SELECT book_tag, COUNT(*), "
            "SUM(CASE WHEN phonetic IS NULL OR phonetic='' THEN 1 ELSE 0 END) "
            "FROM english_study_words GROUP BY book_tag ORDER BY book_tag"
        ).fetchall()
        dup = conn.execute(
            "SELECT COUNT(*) FROM (SELECT id FROM english_study_words GROUP BY id HAVING COUNT(*)>1)"
        ).fetchone()[0]
        empty_word = conn.execute(
            "SELECT COUNT(*) FROM english_study_words WHERE TRIM(word)=''"
        ).fetchone()[0]
        return rows, dup, empty_word
    finally:
        conn.close()


def main():
    with tempfile.TemporaryDirectory() as tmp:
        db = os.path.join(tmp, "words.db")

        n1 = run_pass(db)
        rows, dup, empty = inspect(db)
        print("first launch inserted:", n1)
        n2 = run_pass(db)
        print("second launch inserted:", n2, "(should be 0)")
        print()
        print("{:16s} {:>6s} {:>10s}".format("book_tag", "words", "no_phonetic"))
        for tag, cnt, noph in rows:
            print("{:16s} {:>6d} {:>10d}".format(tag, cnt, noph or 0))
        print()
        total = sum(r[1] for r in rows)
        print("total words:", total, "| books:", len(rows))
        print("duplicate ids:", dup)
        print("empty word rows:", empty)
        noph_total = sum(r[2] or 0 for r in rows)
        noph_rate = 100.0 * noph_total / total if total else 0
        print("缺音标: {} ({:.2f}%)".format(noph_total, noph_rate))

        problems = []
        if n1 == 0:
            problems.append("first launch inserted nothing")
        if n2 != 0:
            problems.append("second launch re-inserted rows (idempotency broken)")
        if dup:
            problems.append("duplicate ids present")
        if empty:
            problems.append("empty word rows present")
        if len(rows) != 13:
            problems.append("expected 13 books, got {}".format(len(rows)))
        # 少量词缺音标源于 ECDICT 源数据本身（多为派生词/复合词），
        # 只要整体缺失率在可接受范围（<3%）就不算失败。
        if noph_rate > 3.0:
            problems.append(
                "音标缺失率过高: {:.2f}%（阈值 3%）".format(noph_rate)
            )

        print()
        if problems:
            for p in problems:
                print("[FAIL] " + p)
            return 1
        print("all merge checks passed")
        return 0


if __name__ == "__main__":
    sys.exit(main())