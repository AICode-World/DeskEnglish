"""检查词库文件真实内容（只读，用于验证构建产物）"""
# 修正 Windows 控制台编码，避免 print 中文时 UnicodeEncodeError
import console_utf8  # noqa: F401

import sqlite3
import glob
import os
import sys

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
RES = os.path.join(ROOT, "apps", "desktop", "src-tauri", "resources")


def main() -> int:
    files = sorted(glob.glob(os.path.join(RES, "*.db")))
    if not files:
        print("no db files")
        return 1

    total = 0
    for path in files:
        name = os.path.basename(path)
        conn = sqlite3.connect(path)
        try:
            tables = [
                r[0]
                for r in conn.execute(
                    "SELECT name FROM sqlite_master WHERE type='table'"
                )
            ]
            if "english_study_words" not in tables:
                print("{:24s} tables={}".format(name, tables))
                continue
            rows = conn.execute("SELECT COUNT(*) FROM english_study_words").fetchone()[0]
            total += rows
            cols = [r[1] for r in conn.execute("PRAGMA table_info(english_study_words)")]
            tags = [
                r[0]
                for r in conn.execute(
                    "SELECT DISTINCT book_tag FROM english_study_words"
                )
            ]
            empties = conn.execute(
                "SELECT COUNT(*) FROM english_study_words "
                "WHERE definition IS NULL OR TRIM(definition)=''"
            ).fetchone()[0]
            print(
                "{:20s} rows={:5d} tags={!s:28s} empty_def={:3d}".format(
                    name, rows, tags, empties
                )
            )
            print("    cols={}".format(cols))
        finally:
            conn.close()

    print("-" * 70)
    print("total rows across files: {}".format(total))
    return 0


if __name__ == "__main__":
    sys.exit(main())