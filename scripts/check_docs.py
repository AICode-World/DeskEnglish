"""校验文档内部链接是否有效（Markdown 相对路径）。"""
# 修正 Windows 控制台编码，避免 print 中文时 UnicodeEncodeError
import console_utf8  # noqa: F401

import os
import re
import sys

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))

DOCS = [
    "README.md",
    "docs/技术设计文档.md",
    "docs/词库体系.md",
    "docs/自动更新.md",
    "docs/开发指南.md",
]

# 匹配 [text](path)，跳过 http(s)、锚点、mailto
LINK_RE = re.compile(r"\[[^\]]*\]\(([^)]+)\)")


def main():
    problems = []
    for doc in DOCS:
        path = os.path.join(ROOT, doc.replace("/", os.sep))
        if not os.path.exists(path):
            problems.append("文档不存在: {}".format(doc))
            continue

        text = open(path, encoding="utf-8").read()
        base = os.path.dirname(path)

        for m in LINK_RE.finditer(text):
            target = m.group(1).strip()
            if target.startswith(("http://", "https://", "mailto:", "#")):
                continue
            # 去掉锚点
            clean = target.split("#")[0]
            if not clean:
                continue
            # 以 ../ 开头且回到仓库根之外的，是 GitHub 上的相对页面
            # （如 ../../releases、../../issues），不属于本地文件
            resolved = os.path.normpath(os.path.join(base, clean))
            if not resolved.startswith(os.path.normpath(ROOT)):
                continue
            if not os.path.exists(resolved):
                problems.append("{} -> 失效链接: {}".format(doc, target))

    if problems:
        for p in problems:
            print("[FAIL] " + p)
        return 1
    print("所有文档链接有效")
    return 0


if __name__ == "__main__":
    sys.exit(main())