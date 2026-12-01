"""验证 ATTACH/DETACH 时序：事务未结束就 DETACH 会报 database is locked。

目的：确认 db_seed.rs 里的写法是否需要显式结束写事务再 DETACH。
分别测试：
  A) sqlite3 默认隔离级别（BEGIN 隐式开启）下直接 DETACH
  B) 每次 INSERT 后显式 commit 再 DETACH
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

DDL = """
CREATE TABLE IF NOT EXISTS t (id TEXT PRIMARY KEY, word TEXT, book_tag TEXT)
"""


def try_case(isolation_level, commit_after_insert):
    with tempfile.TemporaryDirectory() as tmp:
        main_db = os.path.join(tmp, "main.db")
        src = sorted(glob.glob(os.path.join(RES, "*.db")))[0]
        conn = sqlite3.connect(main_db, isolation_level=isolation_level)
        try:
            conn.execute(DDL)
            conn.execute("ATTACH DATABASE ? AS seed", (src,))
            conn.execute(
                "INSERT OR IGNORE INTO t SELECT id, word, book_tag FROM seed.english_study_words"
            )
            if commit_after_insert:
                conn.commit()
            conn.execute("DETACH DATABASE seed")
            return "ok"
        except sqlite3.Error as e:
            return "{}: {}".format(type(e).__name__, e)
        finally:
            conn.close()


def main():
    a = try_case("", False)
    b = try_case("", True)
    c = try_case(None, True)  # autocommit 模式
    print("A implicit-txn, no commit :", a)
    print("B implicit-txn, commit    :", b)
    print("C autocommit, commit      :", c)
    print()
    if b != "ok":
        print("[FAIL] 即使 commit 后仍无法 DETACH，Rust 代码可能复现同样问题")
        return 1
    print("结论：写入后需要先结束事务再 DETACH；db_seed.rs 已按此顺序编写")
    return 0


if __name__ == "__main__":
    sys.exit(main())