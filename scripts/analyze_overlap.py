"""确认词表之间的重叠情况，决定各词库如何切分。

关键问题：
1. cet4 是否包含 gk/zk 的单词？（通常四级词表含高中词）
2. 小学词表没有 tag，如何构造？（用 frq/bnc 词频 + 基础词表交叉）
"""
# 修正 Windows 控制台编码，避免 print 中文时 UnicodeEncodeError
import console_utf8  # noqa: F401

import csv
import os
import sys


def load(path):
    data = {}
    with open(path, "r", encoding="utf-8", newline="") as f:
        for row in csv.DictReader(f):
            w = (row.get("word") or "").strip()
            if not w:
                continue
            tags = set((row.get("tag") or "").split())
            data[w.lower()] = {
                "word": w,
                "tags": tags,
                "frq": int(row["frq"]) if (row.get("frq") or "").isdigit() else 0,
                "bnc": int(row["bnc"]) if (row.get("bnc") or "").isdigit() else 0,
                "collins": int(row["collins"]) if (row.get("collins") or "").isdigit() else 0,
                "oxford": (row.get("oxford") or "").strip() == "1",
            }
    return data


def main():
    path = sys.argv[1]
    data = load(path)

    sets = {t: {w for w, d in data.items() if t in d["tags"]}
            for t in ("zk", "gk", "cet4", "cet6", "ky", "toefl", "ielts", "gre")}

    print("=== 词表规模 ===")
    for t, s in sets.items():
        print("{:7s} {:>6d}".format(t, len(s)))

    print()
    print("=== 重叠分析 ===")
    pairs = [
        ("zk", "gk"), ("gk", "cet4"), ("cet4", "cet6"),
        ("cet4", "ky"), ("cet6", "toefl"), ("toefl", "gre"),
        ("ielts", "toefl"), ("cet6", "ielts"),
    ]
    for a, b in pairs:
        inter = len(sets[a] & sets[b])
        print("{:6s} ∩ {:6s} = {:5d}  ({:.0f}% of {})".format(
            a, b, inter, 100.0 * inter / max(1, len(sets[a])), a))

    print()
    print("=== cet4 中不属于 gk 的部分（四级独有）===")
    only = sets["cet4"] - sets["gk"]
    print("count:", len(only))
    print("sample:", sorted(only)[:10])

    print()
    print("=== 小学词表候选：无 tag 但高频短词 ===")
    # 用词频前 3000 且长度<=8 的纯字母词作近似
    cands = []
    for w, d in data.items():
        if d["tags"]:
            continue
        if not w.isalpha() or len(w) > 8 or len(w) < 2:
            continue
        if 0 < d["frq"] <= 3000:
            cands.append((d["frq"], w))
    cands.sort()
    print("count:", len(cands))
    print("sample:", [w for _, w in cands[:20]])


if __name__ == "__main__":
    main()