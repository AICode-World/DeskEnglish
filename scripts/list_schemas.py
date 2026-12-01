"""列出所有词库文件的表与列，找出结构异常（缺 phonetic 之类的旧文件）。"""
# 修正 Windows 控制台编码，避免 print 中文时 UnicodeEncodeError
import console_utf8  # noqa: F401

import glob
import os
import sqlite3
import sys

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
RES = os.path.join(ROOT, "apps", "desktop", "src-tauri", "resources")

REQUIRED = ["id", "word", "phonetic", "definition", "book_tag"]


def main():
    bad = []
    for path in sorted(glob.glob(os.path.join(RES, "*.db"))):
        name = os.path.basename(path)
        conn = sqlite3.connect(path)
        try:
            tables = [
                r[0]
                for r in conn.execute(
                    "SELECT name FROM sqlite_master WHERE type='table'"
                )
            ]
            cols = []
            if "english_study_words" in tables:
                cols = [
                    r[1]
                    for r in conn.execute("PRAGMA table_info(english_study_words)")
                ]
                missing = [c for c in REQUIRED if c not in cols]
            elif "dictionary" in tables:
                # 词典库（专业术语检索用），不是背单词词库
                dcols = [
                    r[1] for r in conn.execute("PRAGMA table_info(dictionary)")
                ]
                ner = conn.execute("SELECT COUNT(*) FROM dictionary").fetchone()[0]
                print("OK  {:20s} [词典库] {} 条, cols={}".format(name, ner, dcols))
                continue
            else:
                missing = REQUIRED
            flag = "OK  " if not missing else "BAD "
            print("{}{:20s} tables={} cols={}".format(flag, name, tables, cols))
            if missing:
                bad.append((name, missing))
        finally:
            conn.close()

    print()
    if bad:
        print("以下文件结构不符合要求（会导致合并失败）:")
        for name, miss in bad:
            print("  {} 缺少列: {}".format(name, miss))
        return 1
    print("所有词库结构正常")
    return 0


if __name__ == "__main__":
    sys.exit(main())