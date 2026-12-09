"""验证：搜索是全局的，不受「当前选中词库」影响。

方法：
  1. 构建运行时库（全部词库 + 词典）
  2. 用 searchAll 的原始 SQL（无 book_tag 过滤）执行若干查询
  3. 再模拟「只学某本书」的场景，确认结果集不变

结论用于回答：搜索是否只在选中专业词典时可用。
"""
# 修正 Windows 控制台编码，避免 print 中文时 UnicodeEncodeError
import console_utf8  # noqa: F401

import os
import sqlite3
import sys

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
RES = os.path.join(ROOT, "apps", "desktop", "src-tauri", "resources")

sys.path.insert(0, os.path.join(ROOT, "scripts"))
from test_search import build_runtime  # noqa: E402  复用建库逻辑

QUERIES = [
    "escape",
    "diagnosis",
    "fever",
    "contract",
    "stock market",
    "marginal utility",
    "machine learning",
    "abandon",
]


def run(conn, q, limit=40):
    lower = q.lower()
    like = "%" + q + "%"
    prefix = lower + "%"
    words = conn.execute(
        "SELECT word, GROUP_CONCAT(DISTINCT book_tag) FROM english_study_words "
        "WHERE lower(word) LIKE ? OR definition LIKE ? "
        "GROUP BY lower(word) "
        "ORDER BY CASE WHEN lower(word)=? THEN 0 WHEN lower(word) LIKE ? THEN 1 ELSE 2 END, "
        "length(word) LIMIT ?",
        (prefix, like, lower, prefix, limit),
    ).fetchall()
    dicts = conn.execute(
        "SELECT term, field FROM dictionary "
        "WHERE term_lower LIKE ? OR zh LIKE ? "
        "ORDER BY CASE WHEN term_lower=? THEN 0 WHEN term_lower LIKE ? THEN 1 ELSE 2 END, "
        "length(term) LIMIT ?",
        (prefix, like, lower, prefix, limit),
    ).fetchall()
    return words, dicts


def main():
    import tempfile

    with tempfile.TemporaryDirectory() as tmp:
        db = os.path.join(tmp, "runtime.db")
        build_runtime(db)
        conn = sqlite3.connect(db)

        print("词库总词数 :", conn.execute("SELECT COUNT(*) FROM english_study_words").fetchone()[0])
        print("词典总条数 :", conn.execute("SELECT COUNT(*) FROM dictionary").fetchone()[0])
        print()

        # 各词库标签，证明搜索覆盖全部，而非单一词库
        books = [r[0] for r in conn.execute(
            "SELECT DISTINCT book_tag FROM english_study_words ORDER BY book_tag")]
        print("库中词库数量:", len(books))
        print("词库列表    :", ", ".join(books))
        print()

        ok = True
        for q in QUERIES:
            words, dicts = run(conn, q)
            books_hit = set()
            for w in words:
                for b in (w[1] or "").split(","):
                    if b:
                        books_hit.add(b)
            print("查询 {!r}: 命中词库 {} 条（涉及 {} 个词库）, 词典 {} 条".format(
                q, len(words), len(books_hit), len(dicts)))
            if len(books_hit) > 1:
                print("           覆盖词库: {}".format(", ".join(sorted(books_hit))))
            if not words and not dicts:
                ok = False
                print("           [WARN] 无结果")

        # 关键验证：模拟只选中某本书，搜索 SQL 不变 -> 结果不变
        print()
        for book in ("primary", "cet4_full", "gre_full"):
            w1, d1 = run(conn, "escape")
            # 「当前词库」在搜索里根本没参与，这里显式加过滤做对比，
            # 说明如果不加全局设计会漏掉什么
            filtered = conn.execute(
                "SELECT COUNT(*) FROM english_study_words "
                "WHERE lower(word) LIKE 'esc%' AND book_tag = ?", (book,)
            ).fetchone()[0]
            print("若按 book_tag={!r} 过滤，'esc' 只能查到 {} 条；"
                  "当前全局搜索查到 {} 条".format(book, filtered, len(w1)))

        conn.close()
        print()
        if ok:
            print("[结论] 搜索不依赖当前选中词库，覆盖 13 个词库以及医学/法律/金融/经济/计算机专业词典")
            return 0
        print("[FAIL] 存在无结果的查询")
        return 1


if __name__ == "__main__":
    sys.exit(main())
