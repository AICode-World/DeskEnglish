"""
构建专业词典库（dictionary 类型，供搜索使用，不做背单词卡片）

为什么专业词库做成词典而不是背单词列表：
  专业术语的真实数据是「中文名 / 英文名 / 释义」的对照表，绝大多数是
  多词短语（physical diagnosis、paroxysmal nocturnal hemoglobinuria）。
  强行拆成单单词会丢掉 90% 以上内容，对医学/法律从业者反而无用。
  因此专业词库以词典形式提供检索，用户查得到、看得懂即可。

数据源（均为公开抓取的公开词典）：
  1. 《诊断学大辞典》      HikaruSama233/…-medical-and-health（CNKI 抓取，17613 条）
  2. 《汉英医疗卫生词典》  同一仓库（45806 行，含章节分类）

产出：dictionary.db
  表 dictionary:
    id, term, term_lower, zh, en, field, source, definition
  表 dictionary_meta:
    key, value

用法：
  python scripts/build_dictionary.py --diag <diagnoseData0.tsv> --hygien <medicalHygienDict.txt>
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
CREATE TABLE IF NOT EXISTS dictionary (
  id          INTEGER PRIMARY KEY,
  term        TEXT NOT NULL,
  term_lower  TEXT NOT NULL,
  zh          TEXT,
  en          TEXT,
  field       TEXT,
  source      TEXT,
  definition  TEXT
);
CREATE INDEX IF NOT EXISTS idx_dict_term  ON dictionary(term_lower);
CREATE INDEX IF NOT EXISTS idx_dict_field ON dictionary(field);
CREATE TABLE IF NOT EXISTS dictionary_meta (key TEXT PRIMARY KEY, value TEXT);
"""

# 章节 → 领域映射（《汉英医疗卫生词典》的 chapter 字段）
# 实际章节名带中文序号前缀，如 "一、现代医学"。
# 顺序很重要：更具体的匹配必须排在前面，否则 "医疗" 会先命中 "现代医学" 之外的章节。
CHAPTER_FIELD = [
    ("现代医学", "medical"),
    ("中医", "tcm"),
    ("卫生保健", "public_health"),
    ("医疗机构", "health_admin"),
    ("医疗", "clinical"),
]


def pick_field(chapter: str, type_: str = "", sub: str = "") -> str:
    """按章节/分类名判定领域（列表有序匹配）"""
    text = " ".join(x for x in (chapter, type_, sub) if x)
    for key, val in CHAPTER_FIELD:
        if key in text:
            return val
    return "medical"


def clean(s: str, limit: int = 0) -> str:
    if not s:
        return ""
    s = s.replace("\\n", "；")
    s = re.sub(r"\s+", " ", s).strip()
    if limit and len(s) > limit:
        s = s[:limit] + "…"
    return s


def read_tsv(path, encoding="utf-16"):
    with open(path, "r", encoding=encoding, newline="") as f:
        yield from csv.DictReader(f, delimiter="\t")


def load_diagnose(path):
    """《诊断学大辞典》：id,type,subtype,zh,eng,description"""
    rows = []
    for row in read_tsv(path):
        en = clean(row.get("eng"))
        zh = clean(row.get("zh"))
        desc = clean(row.get("description"), 500)
        if not en:
            continue
        # 一个术语可能对应多个英文，取第一个作为检索词，其余拼进 definition
        first = re.split(r"[;；]", en)[0].strip()
        if not first:
            continue
        definition = desc
        if not definition and zh:
            definition = zh
        # 若中文名是纯编号（如 1605），不作为术语展示
        display_zh = zh if zh and not zh.isdigit() else ""
        # 《诊断学大辞典》整本属于诊断学范畴，统一归 medical
        field = "medical"
        rows.append({
            "term": first,
            "zh": display_zh,
            "en": en,
            "field": field,
            "source": "诊断学大辞典",
            "definition": definition,
        })
    return rows


def load_hygien(path):
    """《汉英医疗卫生词典》：id,chapter,type,subtype,subsubtype,zh,eng"""
    rows = []
    for row in read_tsv(path):
        en = clean(row.get("eng"))
        zh = clean(row.get("zh"))
        chapter = row.get("chapter") or ""
        type_ = row.get("type") or ""
        subtype = row.get("subtype") or ""

        # 章节行（只有 chapter 或 type，没有具体词条）
        is_heading = bool(en) and not zh and not subtype
        if is_heading:
            continue
        if not en and not zh:
            continue

        # 术语优先用英文，英文缺失时用中文
        term = en if en else zh
        if not term:
            continue
        # 纯编号条目跳过
        if term.isdigit():
            continue

        field = pick_field(chapter, type_)
        definition = zh if zh else ""
        rows.append({
            "term": term,
            "zh": zh,
            "en": en,
            "field": field,
            "source": "汉英医疗卫生词典",
            "definition": definition,
        })
    return rows


def build(out_dir, sources):
    path = out_dir / "dictionary.db"
    if path.exists():
        path.unlink()
    conn = sqlite3.connect(path)
    conn.executescript(DDL)

    # 同一词典内部去重：term_lower + zh 组合相同视为重复
    seen = set()
    records = []
    for rows in sources:
        for r in rows:
            key = (r["term"].lower(), (r["zh"] or "").lower())
            if key in seen:
                continue
            seen.add(key)
            records.append(r)

    conn.executemany(
        "INSERT INTO dictionary (term, term_lower, zh, en, field, source, definition) "
        "VALUES (?,?,?,?,?,?,?)",
        [
            (
                r["term"],
                r["term"].lower(),
                r["zh"],
                r["en"],
                r["field"],
                r["source"],
                r["definition"],
            )
            for r in records
        ],
    )
    conn.execute("INSERT OR REPLACE INTO dictionary_meta VALUES ('entry_count', ?)",
                 (str(len(records)),))
    conn.execute("INSERT OR REPLACE INTO dictionary_meta VALUES ('built_at', datetime('now'))")
    conn.commit()

    n = conn.execute("SELECT COUNT(*) FROM dictionary").fetchone()[0]
    fields = conn.execute(
        "SELECT field, COUNT(*) FROM dictionary GROUP BY field ORDER BY COUNT(*) DESC"
    ).fetchall()
    conn.close()
    return n, fields


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--diag", help="诊断学大辞典 diagnoseData0.tsv")
    ap.add_argument("--hygien", help="汉英医疗卫生词典 medicalHygienDict.txt")
    ap.add_argument("--output-dir", default=str(DEFAULT_OUT))
    args = ap.parse_args()

    if not args.diag and not args.hygien:
        print("至少需要 --diag 或 --hygien 之一")
        return 1

    out_dir = Path(args.output_dir)
    out_dir.mkdir(parents=True, exist_ok=True)

    print("=" * 64)
    print("构建专业词典库")
    print("=" * 64)

    sources = []
    if args.diag and os.path.exists(args.diag):
        rows = load_diagnose(args.diag)
        print("  诊断学大辞典      {:>6d} 条".format(len(rows)))
        sources.append(rows)
    elif args.diag:
        print("  [跳过] 找不到", args.diag)

    if args.hygien and os.path.exists(args.hygien):
        rows = load_hygien(args.hygien)
        print("  汉英医疗卫生词典  {:>6d} 条".format(len(rows)))
        sources.append(rows)
    elif args.hygien:
        print("  [跳过] 找不到", args.hygien)

    n, fields = build(out_dir, sources)
    print()
    print("写入 dictionary.db，共 {} 条".format(n))
    print("按领域:")
    for f, c in fields:
        print("  {:<12s} {:>6d}".format(f, c))
    return 0


if __name__ == "__main__":
    sys.exit(main())