#!/usr/bin/env python3
"""把 release/ 目录里含中文的产物名规范化为纯 ASCII。

为什么需要：
  tauri.conf.json 的 productName 是「桌面词点」，Tauri 打出的 Windows
  安装包名因此含中文。GitHub Release 会剥离 asset name 里的非 ASCII 字符
  （中文只保留在 label），于是「本地文件名」与「实际下载 URL」不一致；
  若 latest.json 仍按本地名拼 url，用户点「更新」必然 404。

做法：上传前主动把名字改成纯 ASCII，让
    本地文件名 == GitHub asset name == latest.json 里的 url
  三者一致，不再依赖 GitHub 的归一化行为。

签名文件随安装包同步改名；Tauri 的 .sig 校验的是安装包字节内容，
与文件名无关（trusted comment 里的 file: 只是元数据），改名不影响验签。

用法：python3 scripts/normalize_release_assets.py <release 目录>
"""
from __future__ import annotations

import re
import sys
from pathlib import Path

ASCII_PREFIX = "DeskEnglish_"


def normalize(name: str) -> str:
    # 开头的中文产品名连同其后的分隔符，整体换成可读的 ASCII 前缀
    out = re.sub(r"^[^\x20-\x7e]+[_\-\s]*", ASCII_PREFIX, name)
    # 兜底：中间/末尾若还有非 ASCII 字符，直接剔除
    out = re.sub(r"[^\x20-\x7e]", "", out)
    return out


def main(argv: list[str]) -> int:
    if len(argv) != 2:
        print("用法: python3 scripts/normalize_release_assets.py <release 目录>", file=sys.stderr)
        return 2
    d = Path(argv[1])
    if not d.is_dir():
        print(f"目录不存在: {d}", file=sys.stderr)
        return 1

    renamed = 0
    for p in sorted(d.iterdir()):
        if not p.is_file() or p.name.isascii():
            continue
        new = normalize(p.name)
        if not new or new == p.name:
            print(f"跳过（无法规范化）: {p.name}", file=sys.stderr)
            continue
        target = d / new
        if target.exists() and target != p:
            print(f"目标名冲突: {p.name} -> {new}", file=sys.stderr)
            return 1
        p.rename(target)
        print(f"重命名: {p.name} -> {new}")
        renamed += 1

    # 成对校验：更新包与其 .sig 必须同名，否则 latest.json 会找不到签名
    for pkg in sorted(list(d.glob("*-setup.exe")) + list(d.glob("*.msi"))):
        if not Path(str(pkg) + ".sig").exists():
            print(f"缺少签名文件: {pkg.name}.sig", file=sys.stderr)
            return 1

    print(f"规范化完成，重命名 {renamed} 个文件")
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv))
