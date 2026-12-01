"""评估医学 TSV 数据能筛出多少「适合背单词」的单单词条。"""
# 修正 Windows 控制台编码，避免 print 中文时 UnicodeEncodeError
import console_utf8  # noqa: F401

import csv
import re
import sys

path = sys.argv[1]
WORD_RE = re.compile(r"^[a-zA-Z][a-zA-Z'\-]*$")

total = 0
single = 0
multi = 0
no_eng = 0
samples_single = []
eng_set = set()

with open(path, encoding="utf-16", newline="") as f:
    reader = csv.DictReader(f, delimiter="\t")
    for row in reader:
        total += 1
        eng = (row.get("eng") or "").strip()
        if not eng:
            no_eng += 1
            continue
        # 有的条目用 ; 分隔多个英文
        first = re.split(r"[;；]", eng)[0].strip()
        if not first:
            no_eng += 1
            continue
        if " " in first:
            multi += 1
            continue
        if not WORD_RE.match(first):
            multi += 1
            continue
        single += 1
        eng_set.add(first.lower())
        if len(samples_single) < 15:
            samples_single.append((first, (row.get("zh") or "")[:30]))

print("总行数        :", total)
print("无英文        :", no_eng)
print("多词/含符号   :", multi)
print("单词条        :", single)
print("单词去重后    :", len(eng_set))
print()
print("单词条样例:")
for w, zh in samples_single:
    print("  {:<28s} {}".format(w, zh))