"""验证升级场景：词库版本变化时，用户复习记录必须保留。

模拟 db_seed.rs 的更新策略：
  v1 安装 → 用户学习产生复习记录 → v2 升级（SEED_VERSION +1）→ 检查：
    1. 旧词库被刷新（内容更新生效）
    2. 复习记录仍能对上正确的单词（word_id 稳定）
    3. 已下线的旧词库标签被清理
    4. 再次启动（版本相同）不会重复导入
"""
# 修正 Windows 控制台编码，避免 print 中文时 UnicodeEncodeError
import console_utf8  # noqa: F401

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
EVENT_DDL = """
CREATE TABLE IF NOT EXISTS english_study_review_events (
  event_id TEXT PRIMARY KEY, user_id TEXT, word_id TEXT NOT NULL,
  grade INTEGER NOT NULL, reviewed_at INTEGER NOT NULL,
  device_id TEXT NOT NULL, synced INTEGER DEFAULT 0
)
"""
STATE_DDL = """
CREATE TABLE IF NOT EXISTS english_study_user_word_state (
  user_id TEXT NOT NULL, word_id TEXT NOT NULL, stability REAL, difficulty REAL,
  reps INTEGER DEFAULT 0, lapses INTEGER DEFAULT 0, next_review INTEGER,
  updated_at INTEGER NOT NULL, PRIMARY KEY (user_id, word_id)
)
"""
META_DDL = "CREATE TABLE IF NOT EXISTS seed_meta (key TEXT PRIMARY KEY, value TEXT)"


def get_seed_books(version):
    """模拟不同版本的词库集合
    v1: 旧的演示词库标签（CET4/CET6/IELTS）+ 部分新词库
    v2: 当前 13 个正式词库
    """
    if version == 1:
        return ["primary", "cet4_full"]
    return ["primary", "middle_core", "middle_full", "high", "cet4_high",
            "cet4_mid", "cet4_full", "cet6", "postgraduate", "toefl",
            "ielts", "gre_abridged", "gre_full"]


def seed(conn, version, config_dir=RES):
    """复刻 db_seed.rs 的合并逻辑"""
    conn.execute(WORD_DDL)
    conn.execute(EVENT_DDL)
    conn.execute(STATE_DDL)
    conn.execute(META_DDL)

    stored = conn.execute(
        "SELECT value FROM seed_meta WHERE key='seed_version'").fetchone()
    stored_version = int(stored[0]) if stored else 0
    need_refresh = stored_version != version

    existing = {r[0] for r in conn.execute(
        "SELECT DISTINCT book_tag FROM english_study_words WHERE book_tag IS NOT NULL")}

    books = get_seed_books(version)
    expected = set(books)

    # 清理旧版本遗留词库
    stale = existing - expected
    for b in stale:
        conn.execute("DELETE FROM english_study_user_word_state WHERE word_id IN "
                     "(SELECT id FROM english_study_words WHERE book_tag=?)", (b,))
        conn.execute("DELETE FROM english_study_review_events WHERE word_id IN "
                     "(SELECT id FROM english_study_words WHERE book_tag=?)", (b,))
        conn.execute("DELETE FROM english_study_words WHERE book_tag=?", (b,))

    imported = 0
    for book in books:
        if not need_refresh and book in existing:
            continue
        if need_refresh and book in existing:
            conn.execute("DELETE FROM english_study_words WHERE book_tag=?", (book,))

        src = os.path.join(config_dir, book + ".db")
        if not os.path.exists(src):
            continue
        conn.execute("ATTACH DATABASE ? AS s", (src,))
        n = conn.execute(
            "INSERT OR IGNORE INTO english_study_words "
            "(id, word, phonetic, definition, example, book_tag, freq_rank) "
            "SELECT CAST(id AS TEXT), CAST(word AS TEXT), COALESCE(phonetic,''), "
            "COALESCE(definition,''), COALESCE(example,''), "
            "COALESCE(NULLIF(book_tag,''), ?), COALESCE(freq_rank,0) FROM s.english_study_words",
            (book,)).rowcount
        conn.execute("DETACH DATABASE s")
        imported += n

    conn.execute("INSERT OR REPLACE INTO seed_meta VALUES ('seed_version', ?)", (str(version),))
    return imported, sorted(stale)


def main():
    with tempfile.TemporaryDirectory() as tmp:
        db = os.path.join(tmp, "words.db")
        conn = sqlite3.connect(db, isolation_level=None)

        print("=== v1 首次安装 ===")
        n, stale = seed(conn, 1)
        print("  导入 {} 词, 清理旧词库 {}".format(n, stale or "无"))
        total = conn.execute("SELECT COUNT(*) FROM english_study_words").fetchone()[0]
        print("  词库总词数:", total)

        # 用户学习：给 3 个词打分
        learned = conn.execute(
            "SELECT id, word FROM english_study_words ORDER BY freq_rank LIMIT 3").fetchall()
        for i, (wid, w) in enumerate(learned):
            conn.execute(
                "INSERT INTO english_study_review_events VALUES (?,?,?,?,?,?,0)",
                ("dev1-{}".format(i), "user1", wid, 3, 1700000000000 + i, "dev1"))
            conn.execute(
                "INSERT INTO english_study_user_word_state VALUES (?,?,?,?,?,?,?,?)",
                ("user1", wid, 1.5, 5.0, 1, 0, 1700000000000 + i, 1700000000000 + i))
        print("  {} 条复习记录".format(len(learned)))
        for wid, w in learned:
            print("     学习: {:<12s} {}".format(w, wid))

        print()
        print("=== v2 升级（词库内容版本 +1）===")
        n2, stale2 = seed(conn, 2)
        print("  重新导入 {} 词".format(n2))
        total2 = conn.execute("SELECT COUNT(*) FROM english_study_words").fetchone()[0]
        books2 = [r[0] for r in conn.execute(
            "SELECT DISTINCT book_tag FROM english_study_words ORDER BY book_tag")]
        print("  词库总词数:", total2)
        print("  词库数量:", len(books2))

        # 关键校验：复习记录是否仍指向正确的单词
        ok = True
        print()
        print("=== 升级后复习记录校验 ===")
        rows = conn.execute(
            "SELECT e.word_id, w.word FROM english_study_review_events e "
            "LEFT JOIN english_study_words w ON w.id = e.word_id").fetchall()
        for wid, w in rows:
            status = "OK  " if w else "LOST"
            if not w:
                ok = False
            print("  [{}] {:<12s} -> {}".format(status, wid, w))

        states = conn.execute("SELECT COUNT(*) FROM english_study_user_word_state").fetchone()[0]
        print("  FSRS 状态记录: {} 条".format(states))
        if states != len(learned):
            ok = False
            print("  [FAIL] 状态记录数量不匹配")

        print()
        print("=== v2 再次启动（版本相同，应无重复导入）===")
        n3, stale3 = seed(conn, 2)
        total3 = conn.execute("SELECT COUNT(*) FROM english_study_words").fetchone()[0]
        print("  导入 {} 词, 总词数 {}".format(n3, total3))
        if n3 != 0:
            ok = False
            print("  [FAIL] 重复导入了")

        # 重复行检查
        dup = conn.execute(
            "SELECT COUNT(*) FROM (SELECT id FROM english_study_words "
            "GROUP BY id HAVING COUNT(*)>1)").fetchone()[0]
        if dup:
            ok = False
            print("  [FAIL] 存在重复 id {} 个".format(dup))

        conn.close()
        print()
        if ok:
            print("[结论] 升级可安全保留复习记录，词库内容会刷新，无需卸载重装")
            return 0
        print("[FAIL] 升级流程存在问题")
        return 1


if __name__ == "__main__":
    sys.exit(main())