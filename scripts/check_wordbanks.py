"""词库体系一致性校验

校验四者是否对齐：
  1. scripts/wordbank_manifest.json   —— 声明的词库清单（唯一事实来源）
  2. apps/desktop/src-tauri/resources/ —— 实际生成的 .db 文件
  3. apps/desktop/src-tauri/src/db_seed.rs —— include_bytes! 编译期引用
  4. apps/desktop/src-tauri/tauri.conf.json —— 打包声明

任一处不一致即失败（exit 1）。只读检查。
"""
# 修正 Windows 控制台编码，避免 print 中文时 UnicodeEncodeError
import console_utf8  # noqa: F401

import json
import os
import re
import sqlite3
import sys

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
RES = os.path.join(ROOT, "apps", "desktop", "src-tauri", "resources")
RUST = os.path.join(ROOT, "apps", "desktop", "src-tauri", "src", "db_seed.rs")
TAURI_CONF = os.path.join(ROOT, "apps", "desktop", "src-tauri", "tauri.conf.json")
MANIFEST = os.path.join(ROOT, "scripts", "wordbank_manifest.json")

# 背单词词库必须具备的列（前端 WordRow 依赖 phonetic）
WORD_REQUIRED = ["id", "word", "phonetic", "definition", "book_tag"]
# 词典库必须具备的列
DICT_REQUIRED = ["term", "term_lower", "zh", "field", "definition"]
# 产品声明必须提供的专业词典领域。更多细分子领域（clinical/tcm 等）允许存在。
DICT_REQUIRED_FIELDS = {"medical", "legal", "finance", "economics", "computer"}

problems = []
notes = []


def load_manifest():
    data = json.load(open(MANIFEST, encoding="utf-8"))
    books = data.get("books", [])
    dicts = data.get("dictionaries", [])
    content_version = data.get("content_version")
    notes.append("清单声明 {} 个词库 + {} 个词典库".format(len(books), len(dicts)))
    return books, dicts, content_version


def check_content_version(manifest_version):
    """词库内容版本必须与 db_seed.rs 的 SEED_VERSION 一致

    这两处不同步的后果：
      - 只改 db_seed.rs 不改清单：清单失去参考意义
      - 只改清单不改 db_seed.rs：用户永远收不到词库更新（静默失败，最难发现）
    """
    if manifest_version is None:
        problems.append("wordbank_manifest.json 缺少 content_version")
        return

    src = open(RUST, encoding="utf-8").read()
    m = re.search(r"const\s+SEED_VERSION\s*:\s*i64\s*=\s*(\d+)\s*;", src)
    if not m:
        problems.append("db_seed.rs 中找不到 SEED_VERSION 常量")
        return

    rust_version = int(m.group(1))
    if rust_version != manifest_version:
        problems.append(
            "词库内容版本不一致：manifest.content_version={} 但 db_seed.rs SEED_VERSION={}。"
            "两者必须相同，否则老用户收不到词库更新。".format(
                manifest_version, rust_version
            )
        )
    else:
        notes.append("词库内容版本一致: v{}".format(rust_version))


def check_rust_includes(expected_files):
    if not os.path.exists(RUST):
        problems.append("缺少 db_seed.rs")
        return
    src = open(RUST, encoding="utf-8").read()

    # SEED_DBS 与 SEED_DICTIONARIES 都要检查
    includes = re.findall(r'include_bytes!\("\.\./resources/([^"]+)"\)', src)
    if not includes:
        problems.append("db_seed.rs 中没有 include_bytes! 引用")
        return

    for f in includes:
        if not os.path.exists(os.path.join(RES, f)):
            problems.append("include_bytes! 引用的文件不存在: {}".format(f))

    inc_set = set(includes)
    exp_set = set(expected_files)

    missing_in_rust = sorted(exp_set - inc_set)
    extra_in_rust = sorted(inc_set - exp_set)

    if missing_in_rust:
        problems.append(
            "清单里有、但 db_seed.rs 未引用的文件（不会打进安装包）: {}".format(
                missing_in_rust
            )
        )
    if extra_in_rust:
        problems.append(
            "db_seed.rs 引用了、但清单未声明的文件: {}".format(extra_in_rust)
        )

    notes.append("db_seed.rs 引用 {} 个 .db".format(len(includes)))


def check_bundle_resources():
    cfg = json.load(open(TAURI_CONF, encoding="utf-8"))
    res = cfg.get("bundle", {}).get("resources") or []

    # Android 的词库已由 db_seed.rs 用 include_bytes! 编进原生库。
    # 平台配置显式覆盖为 []，避免同一批 .db 再作为 assets 打一遍。
    android_conf = os.path.join(os.path.dirname(TAURI_CONF), "tauri.android.conf.json")
    if os.path.exists(android_conf):
        android_cfg = json.load(open(android_conf, encoding="utf-8"))
        android_bundle = android_cfg.get("bundle") or {}
        if "resources" in android_bundle:
            res = android_bundle.get("resources") or []
            notes.append("Android bundle.resources = {}（词库使用编译期内嵌）".format(res))
            return

    notes.append("bundle.resources = {}".format(res))

    if "resources/*.db" in res:
        return
    # 非 glob 时逐个校验
    for item in res:
        if not isinstance(item, str) or not item.endswith(".db"):
            continue
        if "*" in item:
            continue
        if not os.path.exists(os.path.join(ROOT, "apps", "desktop", "src-tauri", item)):
            problems.append("打包声明指向不存在的文件: {}".format(item))
    if not any(isinstance(r, str) and "*.db" in r for r in res):
        problems.append("bundle.resources 未用 resources/*.db 覆盖全部词库")


def check_wordbooks(books):
    """校验每个背单词词库：结构、词数、book_tag 一致性、内部无重复"""
    total = 0
    for b in books:
        tag = b["tag"]
        fname = b["file"]
        path = os.path.join(RES, fname)

        if not os.path.exists(path):
            problems.append("{} 缺失（词库 {}）".format(fname, tag))
            continue

        conn = sqlite3.connect(path)
        try:
            tables = [
                r[0]
                for r in conn.execute("SELECT name FROM sqlite_master WHERE type='table'")
            ]
            if "english_study_words" not in tables:
                problems.append("{} 缺少 english_study_words 表".format(fname))
                continue

            cols = {r[1] for r in conn.execute("PRAGMA table_info(english_study_words)")}
            miss_cols = [c for c in WORD_REQUIRED if c not in cols]
            if miss_cols:
                problems.append("{} 缺少列: {}".format(fname, miss_cols))

            rows = conn.execute("SELECT COUNT(*) FROM english_study_words").fetchone()[0]
            total += rows
            if rows == 0:
                problems.append("{} 是空表".format(fname))

            tags = {
                r[0]
                for r in conn.execute("SELECT DISTINCT book_tag FROM english_study_words")
            }
            if tags != {tag}:
                problems.append(
                    "{} 的 book_tag 与文件名不一致: 期望 {{{}}}, 实际 {}".format(
                        fname, tag, sorted(tags)
                    )
                )
            professional_in_book = tags & DICT_REQUIRED_FIELDS
            if professional_in_book:
                problems.append(
                    "{} 把专业词典领域错误写进了背单词词库: {}".format(
                        fname, sorted(professional_in_book)
                    )
                )

            # 词库内部重复（同一本书里同一个词出现两次）
            dup = conn.execute(
                "SELECT COUNT(*) FROM (SELECT lower(word) w FROM english_study_words "
                "GROUP BY lower(word) HAVING COUNT(*) > 1)"
            ).fetchone()[0]
            if dup:
                problems.append("{} 内部有 {} 个重复单词".format(fname, dup))

            # 音标缺失率过高说明数据源有问题
            noph = conn.execute(
                "SELECT COUNT(*) FROM english_study_words "
                "WHERE phonetic IS NULL OR TRIM(phonetic) = ''"
            ).fetchone()[0]

            notes.append(
                "  {:<16s} {:>6d} 词  无音标 {}".format(tag, rows, noph)
            )
        finally:
            conn.close()
    notes.append("词库总词数: {}".format(total))


def check_dictionaries(dicts):
    for d in dicts:
        fname = d["file"]
        path = os.path.join(RES, fname)
        if not os.path.exists(path):
            problems.append("{} 缺失（词典库）".format(fname))
            continue

        conn = sqlite3.connect(path)
        try:
            tables = [
                r[0]
                for r in conn.execute("SELECT name FROM sqlite_master WHERE type='table'")
            ]
            if "dictionary" not in tables:
                problems.append("{} 缺少 dictionary 表".format(fname))
                continue

            cols = {r[1] for r in conn.execute("PRAGMA table_info(dictionary)")}
            miss_cols = [c for c in DICT_REQUIRED if c not in cols]
            if miss_cols:
                problems.append("{} 缺少列: {}".format(fname, miss_cols))

            n = conn.execute("SELECT COUNT(*) FROM dictionary").fetchone()[0]
            if n == 0:
                problems.append("{} 是空表".format(fname))

            fields = conn.execute(
                "SELECT field, COUNT(*) FROM dictionary GROUP BY field "
                "ORDER BY COUNT(*) DESC"
            ).fetchall()
            field_names = {row[0] for row in fields}
            missing_fields = sorted(DICT_REQUIRED_FIELDS - field_names)
            if missing_fields:
                problems.append(
                    "{} 缺少专业领域: {}".format(fname, missing_fields)
                )

            # 同一领域内同一个不区分大小写的术语只能有一条，避免搜索结果重复。
            duplicate_count = conn.execute(
                "SELECT COUNT(*) FROM ("
                "SELECT field, term_lower FROM dictionary "
                "GROUP BY field, term_lower HAVING COUNT(*) > 1)"
            ).fetchone()[0]
            if duplicate_count:
                problems.append(
                    "{} 有 {} 个领域内重复术语".format(fname, duplicate_count)
                )

            notes.append("  {:<16s} {:>6d} 条  领域: {}".format(
                fname, n, ", ".join("{}={}".format(f, c) for f, c in fields)
            ))
        finally:
            conn.close()


def check_no_stale_files(books, dicts):
    """resources 下不应有清单外的 .db（多半是旧版本残留）"""
    expected = {b["file"] for b in books} | {d["file"] for d in dicts}
    actual = {n for n in os.listdir(RES) if n.endswith(".db")}
    stale = sorted(actual - expected)
    if stale:
        problems.append(
            "resources/ 下有清单外的 .db 文件（旧版本残留或未声明）: {}".format(stale)
        )


def main() -> int:
    books, dicts, content_version = load_manifest()
    expected_files = [b["file"] for b in books] + [d["file"] for d in dicts]

    check_content_version(content_version)
    check_rust_includes(expected_files)
    check_bundle_resources()
    print("=" * 72)
    check_wordbooks(books)
    check_dictionaries(dicts)
    check_no_stale_files(books, dicts)

    print("=" * 72)
    for n in notes:
        print("[note] " + n)
    print("-" * 72)

    if problems:
        for p in problems:
            print("[FAIL] " + p)
        print("=" * 72)
        return 1

    print("all checks passed")
    print("=" * 72)
    return 0


if __name__ == "__main__":
    sys.exit(main())
