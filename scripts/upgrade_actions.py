"""升级 release.yml 中的 GitHub Actions 版本到支持 Node 24 的新版

背景：
  Node.js 20 已进入废弃期，GitHub 强制把声明 node20 的 action 跑在 node24 上，
  产生如下警告：
    Node.js 20 is deprecated. The following actions target Node.js 20
    but are being forced to run on Node.js 24

升级 action 到新版即可消除该警告（新版声明 node24，不再被强制转换）。

版本来源：各仓库 releases/latest（已核实均为官方仓库）
  actions/checkout        v4 -> v5
  actions/setup-node      v4 -> v5
  actions/setup-python    v5 -> v6
  pnpm/action-setup       v4 -> v5
  actions/upload-artifact v4 -> v5
  actions/download-artifact v4 -> v5
  softprops/action-gh-release v2 -> 保持（已是最新主版本）
"""
import os
import re
import sys

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
WF = os.path.join(ROOT, ".github", "workflows", "release.yml")

# 保守升级：只升一个主版本，避免跨太多版本带来不兼容
UPGRADES = {
    "actions/checkout@v4": "actions/checkout@v5",
    "actions/setup-node@v4": "actions/setup-node@v5",
    "actions/setup-python@v5": "actions/setup-python@v6",
    "pnpm/action-setup@v4": "pnpm/action-setup@v5",
    "actions/upload-artifact@v4": "actions/upload-artifact@v5",
    "actions/download-artifact@v4": "actions/download-artifact@v5",
}


def main() -> int:
    if not os.path.exists(WF):
        print("找不到 workflow 文件")
        return 1

    src = open(WF, encoding="utf-8").read()
    total = 0

    for old, new in UPGRADES.items():
        count = src.count(old)
        if count:
            src = src.replace(old, new)
            print("{}  ->  {}   ({} 处)".format(old, new, count))
            total += count

    if total == 0:
        print("没有需要升级的 action")
        return 0

    open(WF, "w", encoding="utf-8", newline="\n").write(src)
    print()
    print("共替换 {} 处".format(total))

    # 输出升级后的 action 清单
    print()
    print("当前使用的 action：")
    for m in sorted(set(re.findall(r"uses:\s*([^\s#]+)", src))):
        print("  " + m)

    return 0


if __name__ == "__main__":
    sys.exit(main())