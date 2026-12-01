"""真实词库质量检查：音标缺失率、释义异常、词库内部重复。"""
# 修正 Windows 控制台编码，避免 print 中文时 UnicodeEncodeError
import console_utf8  # noqa: F401

import glob
import os
import sqlite3
import sys

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
RES = os.path.join(ROOT, "apps", "desktop", "src-tauri", "resources")


def main():
    files = sorted(glob.glob(os.path.join(RES, "*.db")))
    print("{:18s} {:>7s} {:>9s} {:>9s} {:>8s} {:>7s}".format(
        "book", "words", "no_phon", "no_example", "dup_word", "bad_def"))
    print("-" * 66)

    problems = []
    total = 0
    for path in files:
        tag = os.path.basename(path)[:-3]
        conn = sqlite3.connect(path)
        try:
            n = conn.execute("SELECT COUNT(*) FROM english_study_words").fetchone()[0]
            total += n
            no_ph = conn.execute(
                "SELECT COUNT(*) FROM english_study_words "
                "WHERE phonetic IS NULL OR TRIM(phonetic)=''"
            ).fetchone()[0]
            no_ex = conn.execute(
                "SELECT COUNT(*) FROM english_study_words "
                "WHERE example IS NULL OR TRIM(example)=''"
            ).fetchone()[0]
            dup = conn.execute(
                "SELECT COUNT(*) FROM (SELECT lower(word) w FROM english_study_words "
                "GROUP BY lower(word) HAVING COUNT(*)>1)"
            ).fetchone()[0]
            bad = conn.execute(
                "SELECT COUNT(*) FROM english_study_words "
                "WHERE definition IS NULL OR TRIM(definition)='' "
                "OR definition LIKE '%\\n%'"
            ).fetchone()[0]
            print("{:18s} {:>7d} {:>9d} {:>9d} {:>8d} {:>7d}".format(
                tag, n, no_ph, no_ex, dup, bad))

            if dup:
                problems.append("{} 内部存在重复单词 {} 个".format(tag, dup))
            if bad:
                problems.append("{} 有 {} 条释义为空或含换行".format(tag, bad))
            if n == 0:
                problems.append("{} 是空的".format(tag))
        finally:
            conn.close()

    print("-" * 66)
    print("total words: {}".format(total))
    print()

    # 抽查几条真实数据
    sample_db = os.path.join(RES, "cet4_full.db")
    if os.path.exists(sample_db):
        conn = sqlite3.connect(sample_db)
        print("=== cet4_full 抽样 ===")
        for row in conn.execute(
            "SELECT word, phonetic, definition FROM english_study_words "
            "ORDER BY freq_rank LIMIT 5"
        ):
            d = row[2][:60]
            print("  {:<14s} {:<16s} {}".format(row[0], row[1] or "", d))
        conn.close()

    print()
    if problems:
        for p in problems:
            print("[WARN] " + p)
        return 1
    print("quality checks passed")
    return 0


if __name__ == "__main__":
    sys.exit(main())