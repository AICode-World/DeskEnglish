"""给所有含中文输出的脚本加上 console_utf8 导入

CI 在 Windows runner 上运行时，Python 默认用 cp1252 输出，
print 中文会抛 UnicodeEncodeError。这里在每个脚本的非 docstring 首个语句前
插入 `import console_utf8`，利用其导入副作用修正 stdout 编码。
"""
import os
import re
import sys

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
SCRIPTS = os.path.join(ROOT, "scripts")

SKIP = {"console_utf8.py"}

MARK = "import console_utf8"


def has_docstring_end(lines):
    """返回 docstring 结束的行号（0-based 之后的位置）"""
    i = 0
    n = len(lines)
    # 跳过空行
    while i < n and not lines[i].strip():
        i += 1
    if i >= n:
        return 0
    first = lines[i].strip()
    if first.startswith('"""') or first.startswith("'''"):
        quote = first[:3]
        # 单行 docstring
        if first.count(quote) >= 2 and len(first) > 3:
            return i + 1
        j = i + 1
        while j < n:
            if quote in lines[j]:
                return j + 1
            j += 1
        return n
    return 0


def patch(path):
    with open(path, encoding="utf-8") as f:
        lines = f.read().splitlines(keepends=True)

    if any(MARK in ln for ln in lines):
        return "skip(already)"

    insert_at = has_docstring_end(lines)

    # 找到插入点之后的第一个 import 块前插入，保持 PEP8 顺序
    # 简单做法：直接插在 docstring 之后，空一行
    header = ["# 修正 Windows 控制台编码，避免 print 中文时 UnicodeEncodeError\n",
              MARK + "  # noqa: F401\n",
              "\n"]

    new_lines = lines[:insert_at] + header + lines[insert_at:]

    with open(path, "w", encoding="utf-8", newline="\n") as f:
        f.writelines(new_lines)
    return "patched"


def main():
    changed = 0
    for name in sorted(os.listdir(SCRIPTS)):
        if not name.endswith(".py") or name in SKIP:
            continue
        path = os.path.join(SCRIPTS, name)
        try:
            result = patch(path)
        except Exception as e:
            print("{}: 失败 {}".format(name, e))
            continue
        print("{:26s} {}".format(name, result))
        if result == "patched":
            changed += 1

    print()
    print("共修改 {} 个脚本".format(changed))
    return 0


if __name__ == "__main__":
    sys.exit(main())