"""统计各词库的音标缺失情况，定位 525 个缺音标词的分布。"""
import console_utf8  # noqa: F401
import glob
import os
import sqlite3
import sys

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
RES = os.path.join(ROOT, "apps", "desktop", "src-tauri", "resources")


def main():
    total = 0
    rows = []
    for path in sorted(glob.glob(os.path.join(RES, "*.db"))):
        name = os.path.basename(path)
        if name == "dictionary.db":
            continue
        conn = sqlite3.connect(path)
        try:
            tables = [
                r[0]
                for r in conn.execute("SELECT name FROM sqlite_master WHERE type='table'")
            ]
            if "english_study_words" not in tables:
                continue
            n = conn.execute("SELECT COUNT(*) FROM english_study_words").fetchone()[0]
            noph = conn.execute(
                "SELECT COUNT(*) FROM english_study_words "
                "WHERE phonetic IS NULL OR TRIM(phonetic)=''"
            ).fetchone()[0]
            total += n
            if noph:
                sample = [
                    r[0]
                    for r in conn.execute(
                        "SELECT word FROM english_study_words "
                        "WHERE phonetic IS NULL OR TRIM(phonetic)='' LIMIT 5"
                    )
                ]
                rows.append((name, n, noph, sample))
        finally:
            conn.close()

    print("{:<20s} {:>7s} {:>8s} {:>7s}".format("词库", "总词数", "缺音标", "占比"))
    print("-" * 60)
    sum_noph = 0
    for name, n, noph, sample in rows:
        sum_noph += noph
        print("{:<20s} {:>7d} {:>8d} {:>6.1f}%".format(name, n, noph, 100.0 * noph / n))
        print("    示例: {}".format(", ".join(sample)))

    print("-" * 60)
    print("总词数: {}  缺音标合计: {} ({:.2f}%)".format(
        total, sum_noph, 100.0 * sum_noph / total if total else 0))
    return 0


if __name__ == "__main__":
    sys.exit(main())