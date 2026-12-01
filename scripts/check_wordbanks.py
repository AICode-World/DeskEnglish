"""一致性校验：词库脚本产物 vs Rust include_bytes vs tauri 打包声明
只读检查，输出问题清单与退出码（0=通过）
"""
import json
import os
import re
import sqlite3
import sys

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
RES = os.path.join(ROOT, "apps", "desktop", "src-tauri", "resources")
RUST = os.path.join(ROOT, "apps", "desktop", "src-tauri", "src", "db_seed.rs")
TAURI_CONF = os.path.join(ROOT, "apps", "desktop", "src-tauri", "tauri.conf.json")
SCRIPT = os.path.join(ROOT, "scripts", "build_wordbanks.py")

problems = []
notes = []


def check_include_files():
    if not os.path.exists(RUST):
        problems.append("缺少 db_seed.rs")
        return []
    src = open(RUST, encoding="utf-8").read()
    files = re.findall(r'include_bytes!\("\.\./resources/([^"]+)"\)', src)
    if not files:
        problems.append("db_seed.rs 中没有 include_bytes! 引用")
    for f in files:
        if not os.path.exists(os.path.join(RES, f)):
            problems.append("include_bytes 引用的文件不存在: {}".format(f))
    return files


def check_bundle_resources():
    cfg = json.load(open(TAURI_CONF, encoding="utf-8"))
    res = cfg.get("bundle", {}).get("resources") or []
    notes.append("bundle.resources = {}".format(res))
    flat = []
    for item in res:
        if isinstance(item, str):
            flat.append(item)
    for item in flat:
        if not item.endswith(".db"):
            continue
        # glob 声明（如 resources/*.db）交给后续一致性检查，这里不当作具体文件
        if "*" in item:
            continue
        if not os.path.exists(
            os.path.join(ROOT, "apps", "desktop", "src-tauri", item)
        ):
            problems.append("打包声明指向不存在的文件: {}".format(item))
    if flat == ["resources/words.db"]:
        problems.append(
            "bundle.resources 只声明了 words.db，其余词库未声明"
            "（目前靠 include_bytes 编进二进制，资源文件缺失时不致命，但建议补齐）"
        )
    elif "resources/*.db" not in flat:
        problems.append(
            "bundle.resources 未覆盖全部词库文件，建议声明为 resources/*.db"
        )
    return flat


def check_db_contents():
    script_src = open(SCRIPT, encoding="utf-8").read()
    declared = set(re.findall(r'^    "([a-z0-9_]+)": \{', script_src, re.M))
    present = set()
    for name in os.listdir(RES):
        if not name.endswith(".db"):
            continue
        tag = name[:-3]
        path = os.path.join(RES, name)
        conn = sqlite3.connect(path)
        try:
            tables = [
                r[0]
                for r in conn.execute("SELECT name FROM sqlite_master WHERE type='table'")
            ]
            if "english_study_words" not in tables:
                problems.append("{} 缺少 english_study_words 表".format(name))
                continue
            rows = conn.execute("SELECT COUNT(*) FROM english_study_words").fetchone()[0]
            if rows == 0:
                problems.append("{} 有表但 0 行".format(name))
            tags = {
                r[0]
                for r in conn.execute("SELECT DISTINCT book_tag FROM english_study_words")
            }
            if tag == "words":
                notes.append("words.db 为旧示例库，tags={}".format(sorted(tags)))
            elif tags != {tag}:
                problems.append(
                    "{} 的 book_tag 与文件名不一致: {}".format(name, sorted(tags))
                )
            else:
                present.add(tag)
        finally:
            conn.close()

    missing = sorted(declared - present)
    if missing:
        problems.append(
            "脚本声明了 {} 个词库，但只生成了 {} 个；缺少: {}".format(
                len(declared), len(present), missing
            )
        )
    notes.append("已生成词库标签: {}".format(sorted(present)))
    return present


def main() -> int:
    files = check_include_files()
    check_bundle_resources()
    check_db_contents()
    # 交叉：include 的每个 db 是否都在 scripts 里声明
    script_src = open(SCRIPT, encoding="utf-8").read()
    declared = set(re.findall(r'^    "([a-z0-9_]+)": \{', script_src, re.M))
    for f in files:
        tag = f[:-3]
        if tag == "words":
            continue
        if tag not in declared:
            problems.append(
                "db_seed.rs 引用了 {}，但 build_wordbanks.py 未声明该词库".format(f)
            )

    print("=" * 70)
    for n in notes:
        print("[note] " + n)
    print("-" * 70)
    if problems:
        for p in problems:
            print("[FAIL] " + p)
        print("=" * 70)
        return 1
    print("all checks passed")
    print("=" * 70)
    return 0


if __name__ == "__main__":
    sys.exit(main())