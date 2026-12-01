"""
从 ECDICT 真实数据构建各考试词库。

设计原则（重要）：
  1. 不同词库之间【保留重叠】。初中词库本就包含小学词，四级包含高中词，
     这是考试大纲的真实层级关系，不做跨词库去重。
  2. 只对【同一词库内部】去重。
     同一本书可能由多个来源拼成（ECDICT 标签 + 补充词表），
     此时按 word 归一化后只保留一条，避免用户同一词学两遍。

词库划分依据 ECDICT 的 tag 字段：
  zk=中考  gk=高考  cet4  cet6  ky=考研  toefl  ielts  gre
小学（primary）无现成标签，用「高频词 + 短词」规则构造：
  词频前 N 且长度 <= 8 的纯字母词，这是小学教材词汇的近似集合。

用法：
  python scripts/build_from_ecdict.py --ecdict path/to/ecdict.csv
"""
# 修正 Windows 控制台编码，避免 print 中文时 UnicodeEncodeError
import console_utf8  # noqa: F401

import argparse
import csv
import os
import re
import sqlite3
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
DEFAULT_OUT = ROOT / "apps" / "desktop" / "src-tauri" / "resources"

DDL = """
CREATE TABLE IF NOT EXISTS english_study_words (
  id          TEXT PRIMARY KEY,
  word        TEXT NOT NULL UNIQUE,
  phonetic    TEXT,
  phonetic_uk TEXT,
  phonetic_us TEXT,
  definition  TEXT NOT NULL,
  example     TEXT,
  book_tag    TEXT,
  freq_rank   INTEGER,
  created_at  TEXT DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX IF NOT EXISTS idx_words_book ON english_study_words(book_tag);
CREATE INDEX IF NOT EXISTS idx_words_freq ON english_study_words(freq_rank);
CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT);
"""

# 用 ECDICT 的 tag 直接映射的考试词库
TAG_BOOKS = {
    "zk": ("middle_full", "中考英语词汇"),
    "gk": ("high", "高中英语词汇"),
    "cet4": ("cet4_full", "四级完整词汇"),
    "cet6": ("cet6", "六级词汇"),
    "ky": ("postgraduate", "考研词汇"),
    "toefl": ("toefl", "托福词汇"),
    "ielts": ("ielts", "雅思词汇"),
    "gre": ("gre_full", "GRE完整词汇"),
}

# 由其他词库派生的子集（高频/精简版）
DERIVED = {
    "cet4_high": ("cet4_full", 700, "四级高频700词"),
    "cet4_mid": ("cet4_full", 1000, "四级高频1000词"),
    "gre_abridged": ("gre_full", 3000, "GRE精简词汇"),
    "middle_core": ("middle_full", 800, "初中核心800词"),
}

# 小学词库参数
PRIMARY_MAX_FRQ = 2000
PRIMARY_MAX_LEN = 8

WORD_RE = re.compile(r"^[a-zA-Z][a-zA-Z'\-]*$")


def norm(word):
    """归一化：用于同一词库内去重"""
    return word.strip().lower()


def load_ecdict(path):
    """把需要的词条读进内存，只保留有中文释义的纯单词条"""
    by_tag = {t: [] for t in TAG_BOOKS}
    primary_pool = []

    total = 0
    skipped_multi = 0
    skipped_nodef = 0

    with open(path, "r", encoding="utf-8", newline="") as f:
        reader = csv.DictReader(f)
        for row in reader:
            total += 1
            word = (row.get("word") or "").strip()
            if not word or not WORD_RE.match(word):
                # 过滤短语、数字、带特殊符号的条目，避免拼写练习与评分出错
                if " " in word:
                    skipped_multi += 1
                continue

            translation = (row.get("translation") or "").strip()
            if not translation:
                skipped_nodef += 1
                continue

            # 释义取首个义项，压缩换行
            definition = re.sub(r"\s*\n\s*", "；", translation)
            definition = definition.replace("\\n", "；").strip()
            if len(definition) > 300:
                definition = definition[:300] + "…"

            phonetic = (row.get("phonetic") or "").strip()
            frq_s = (row.get("frq") or "").strip()
            freq = int(frq_s) if frq_s.isdigit() and int(frq_s) > 0 else 0

            entry = {
                "word": word,
                "phonetic": phonetic,
                "definition": definition,
                "frq": freq,
            }

            tags = set((row.get("tag") or "").split())
            for t in TAG_BOOKS:
                if t in tags:
                    by_tag[t].append(entry)

            # 小学候选：高频 + 短词 + 纯字母
            if (
                freq > 0
                and freq <= PRIMARY_MAX_FRQ
                and len(word) <= PRIMARY_MAX_LEN
                and word.isalpha()
            ):
                primary_pool.append(entry)

    print("ECDICT 总词条     : {}".format(total))
    print("跳过短语/特殊符号 : {}".format(skipped_multi))
    print("跳过无中文释义    : {}".format(skipped_nodef))
    return by_tag, primary_pool


def dedup(entries):
    """同一词库内部去重：按归一化 word 保留词频最优的一条"""
    best = {}
    for e in entries:
        k = norm(e["word"])
        cur = best.get(k)
        if cur is None:
            best[k] = e
        else:
            # 有词频的优先，词频数字小的优先（更常用）
            if (e["frq"] > 0 and (cur["frq"] == 0 or e["frq"] < cur["frq"])):
                best[k] = e
    return list(best.values())


def sort_entries(entries):
    """按词频升序（常用的在前），无词频的排后面按字母"""
    return sorted(entries, key=lambda e: (e["frq"] == 0, e["frq"] or 0, e["word"].lower()))


def make_word_id(tag, word):
    """稳定的单词 ID

    不能用「词库-序号」——序号会随数据增删而漂移，一旦词库内容更新，
    用户已有复习记录里的 word_id 就会指向错误的单词（学习进度错乱）。

    改用「词库-归一化单词」，单词本身不变则 ID 永远不变：
      cet4_full-abandon
    """
    key = re.sub(r"[^a-z0-9']", "_", word.strip().lower())
    return "{}-{}".format(tag, key)


def write_book(out_dir, tag, name, entries, source):
    path = out_dir / "{}.db".format(tag)
    if path.exists():
        path.unlink()
    conn = sqlite3.connect(path)
    conn.executescript(DDL)

    rows = []
    for i, e in enumerate(entries, 1):
        rows.append((
            make_word_id(tag, e["word"]),
            e["word"],
            e["phonetic"],
            e["phonetic"],
            e["phonetic"],
            e["definition"],
            "",
            tag,
            i,  # freq_rank 仍按顺序，仅用于排序，不参与身份标识
        ))

    conn.executemany(
        "INSERT OR IGNORE INTO english_study_words "
        "(id, word, phonetic, phonetic_uk, phonetic_us, definition, example, book_tag, freq_rank) "
        "VALUES (?,?,?,?,?,?,?,?,?)",
        rows,
    )
    conn.execute("INSERT OR REPLACE INTO meta VALUES ('name', ?)", (name,))
    conn.execute("INSERT OR REPLACE INTO meta VALUES ('source', ?)", (source,))
    conn.execute("INSERT OR REPLACE INTO meta VALUES ('word_count', ?)", (str(len(rows)),))
    conn.commit()
    n = conn.execute("SELECT COUNT(*) FROM english_study_words").fetchone()[0]
    conn.close()
    return n


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--ecdict", required=True, help="ECDICT ecdict.csv 路径")
    ap.add_argument("--output-dir", default=str(DEFAULT_OUT))
    args = ap.parse_args()

    if not os.path.exists(args.ecdict):
        print("找不到 ECDICT 文件:", args.ecdict)
        return 1

    out_dir = Path(args.output_dir)
    out_dir.mkdir(parents=True, exist_ok=True)

    print("=" * 64)
    print("从 ECDICT 构建真实词库")
    print("=" * 64)

    by_tag, primary_pool = load_ecdict(args.ecdict)

    # 先把基础词库去重排序
    books = {}
    for tag_key, (book_tag, name) in TAG_BOOKS.items():
        raw = by_tag[tag_key]
        entries = sort_entries(dedup(raw))
        books[book_tag] = (name, entries)
        print(
            "  {:14s} 原始 {:5d} -> 去重后 {:5d}".format(book_tag, len(raw), len(entries))
        )

    # 小学词库
    primary = sort_entries(dedup(primary_pool))
    books["primary"] = ("小学英语大纲", primary)
    print("  {:14s} 候选 {:5d} -> 去重后 {:5d}".format("primary", len(primary_pool), len(primary)))

    # 派生词库：从母库按词频顺序截取前 N 个（本身已去重）
    for book_tag, (src, limit, name) in DERIVED.items():
        src_entries = books[src][1]
        books[book_tag] = (name, src_entries[:limit])
        print("  {:14s} 取自 {} 前 {} -> {:5d}".format(book_tag, src, limit, len(books[book_tag][1])))

    print()
    print("=" * 64)
    print("写入 SQLite")
    print("=" * 64)

    total = 0
    for book_tag in sorted(books):
        name, entries = books[book_tag]
        if not entries:
            print("  [跳过] {} 无数据".format(book_tag))
            continue
        n = write_book(out_dir, book_tag, name, entries, "ECDICT(MIT)")
        total += n
        print("  {:16s} {:>6d} 词  [{}.db]".format(book_tag, n, book_tag))

    print()
    print("合计 {} 词，输出目录 {}".format(total, out_dir))
    return 0


if __name__ == "__main__":
    sys.exit(main())