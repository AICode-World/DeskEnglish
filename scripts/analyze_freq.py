"""检查 ECDICT 词频字段语义，用于构造小学词表。"""
# 修正 Windows 控制台编码，避免 print 中文时 UnicodeEncodeError
import console_utf8  # noqa: F401

import csv
import sys

path = sys.argv[1]
n = 0
frq_zero = 0
frq_pos = 0
bnc_pos = 0
samples = []
top = []

with open(path, "r", encoding="utf-8", newline="") as f:
    for row in csv.DictReader(f):
        n += 1
        frq = (row.get("frq") or "").strip()
        bnc = (row.get("bnc") or "").strip()
        if frq == "" or frq == "0":
            frq_zero += 1
        elif frq.isdigit():
            frq_pos += 1
            top.append((int(frq), row["word"]))
        if bnc.isdigit() and bnc != "0":
            bnc_pos += 1
        if len(samples) < 5:
            samples.append((row["word"], frq, bnc, row.get("collins"), row.get("oxford")))

top.sort()
print("total       :", n)
print("frq 0/empty :", frq_zero)
print("frq positive:", frq_pos)
print("bnc positive:", bnc_pos)
print("samples     :", samples)
print()
print("frq 最小的 40 个词（最常用）:")
print([w for _, w in top[:40]])