"""分析 ECDICT 真实数据：统计 tag 字段分布，确认各考试词表可用性。

用法：python scripts/analyze_ecdict.py <ecdict.csv>
只读，不修改源文件。
"""
# 修正 Windows 控制台编码，避免 print 中文时 UnicodeEncodeError
import console_utf8  # noqa: F401

import csv
import os
import sys
from collections import Counter

TAGS_OF_INTEREST = [
    "zk", "gk", "cet4", "cet6", "ky", "toefl", "ielts", "gre",
    "bec", "ieltsa",
]


def main() -> int:
    if len(sys.argv) < 2:
        print("usage: python scripts/analyze_ecdict.py <ecdict.csv>")
        return 2
    path = sys.argv[1]
    if not os.path.exists(path):
        print("file not found:", path)
        return 1

    total = 0
    with_tag = 0
    tag_counter = Counter()
    per_tag_examples = {t: [] for t in TAGS_OF_INTEREST}

    with open(path, "r", encoding="utf-8", newline="") as f:
        reader = csv.DictReader(f)
        print("columns:", reader.fieldnames)
        for row in reader:
            total += 1
            tag = (row.get("tag") or "").strip()
            if not tag:
                continue
            with_tag += 1
            parts = tag.split()
            for p in parts:
                tag_counter[p] += 1
            for t in TAGS_OF_INTEREST:
                if t in parts and len(per_tag_examples[t]) < 3:
                    per_tag_examples[t].append(row.get("word"))

    print()
    print("total rows      :", total)
    print("rows with tag   :", with_tag)
    print()
    print("=== tag 分布（关注项）===")
    for t in TAGS_OF_INTEREST:
        n = tag_counter.get(t, 0)
        ex = [w for w in per_tag_examples[t] if w]
        print("{:10s} {:>7d}  e.g. {}".format(t, n, ", ".join(ex[:3])))

    print()
    print("=== 全部 tag（按数量降序，前 25）===")
    for t, n in tag_counter.most_common(25):
        print("{:12s} {:>7d}".format(t, n))

    return 0


if __name__ == "__main__":
    sys.exit(main())