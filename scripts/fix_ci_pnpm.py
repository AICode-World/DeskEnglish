"""修正 release.yml 中的 pnpm 版本冲突

问题：pnpm/action-setup 显式指定 version: 10，
同时 package.json 的 packageManager 字段也声明了 pnpm@10.34.9，
两者冲突导致 CI 直接失败（Multiple versions of pnpm specified）。

正确做法：action 不再指定 version，由 action 自动读取 package.json 的 packageManager。
"""
# 修正 Windows 控制台编码，避免 print 中文时 UnicodeEncodeError
import console_utf8  # noqa: F401

import os
import re
import sys

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
WF = os.path.join(ROOT, ".github", "workflows", "release.yml")


def main() -> int:
    if not os.path.exists(WF):
        print("找不到 workflow 文件")
        return 1

    src = open(WF, encoding="utf-8").read()

    # 匹配：
    #   - uses: pnpm/action-setup@v4
    #     with:
    #       version: 10
    # 替换为不指定 version 的形式
    pattern = re.compile(
        r"(\s*- uses: pnpm/action-setup@v4\n)"
        r"(\s*with:\n)"
        r"(\s*version: [^\n]+\n)"
    )

    def repl(m):
        indent = m.group(1)
        # 保留 action 引用，去掉 with/version
        return indent

    new_src, count = pattern.subn(repl, src)
    print("替换 {} 处（原本指定 version 的 action）".format(count))

    # 若还有残留的 with: version 形式，单独报告
    leftover = re.findall(r"- uses: pnpm/action-setup@v4\n\s+with:\n\s+version:", new_src)
    if leftover:
        print("[WARN] 仍有 {} 处未替换，请检查".format(len(leftover)))

    if count == 0:
        print("没有需要修改的内容")
        return 0

    open(WF, "w", encoding="utf-8", newline="\n").write(new_src)
    print("已写入", WF)
    return 0


if __name__ == "__main__":
    sys.exit(main())