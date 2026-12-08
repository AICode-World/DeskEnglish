#!/usr/bin/env python3
"""生成 Release 更新说明 notes.md（B 方案：按提交前缀自动分类）。

用法（CI 与本地一致，CI 侧使用 python3）：
  python3 scripts/gen_release_notes.py \
      --tag v1.0.3 --version 1.0.3 \
      --sha "$GITHUB_SHA" --output notes.md

分类口径（Conventional Commits 前缀优先，中文关键词兜底）：
  新增 feat/feature/add    修复 fix/bugfix/hotfix/patch
  删除 remove/delete/drop  优化 perf/optimize/improvement
  调整 refactor/chore/style/ci/docs/build/test/deps
  其他 未匹配前缀的提交
忽略：chore(release): vX 自动版本提交、Merge 合并提交、疑似密钥内容。

下游消费者（三处都只读同一份 notes.md，不要改输出路径/文件名）：
  1. release.yml 的 body_path（GitHub Release 正文）
  2. 生成 latest.json 时的 notes 字段（Tauri 自动更新）
  3. 应用内「检查更新」提示（useUpdater.ts 截取前 120 字）
因此首行固定为一句 <=80 字的纯文本摘要，不含 Markdown 标记，
保证应用内被截断时用户仍能看到「新增 N 项 / 修复 N 项」而不是半截标题。

设计要点：
  - 只用标准库，不装依赖；生成失败时以非零退出码硬阻断发版（set -euo pipefail）。
  - 找不到上一个 tag / 两版本间无提交时降级输出兜底文案并打印 WARNING，退出码仍为 0。
  - 先写 .tmp 再原子替换，绝不留下 0 字节或半截文件；体积有软/硬上限。
"""
from __future__ import annotations

import argparse
import os
import re
import subprocess
import sys
from pathlib import Path

CATEGORY_TYPES: dict[str, set[str]] = {
    "新增": {"feat", "feature", "add"},
    "修复": {"fix", "bugfix", "hotfix", "patch"},
    "删除": {"remove", "delete", "drop"},
    "优化": {"perf", "optimize", "optimise", "improvement"},
    "调整": {"refactor", "chore", "style", "ci", "docs", "build", "deps", "test", "revert"},
}
CATEGORY_ORDER = ["新增", "修复", "删除", "优化", "调整", "其他变更"]
CN_KEYWORDS: list[tuple[str, tuple[str, ...]]] = [
    ("新增", ("新增", "新功能", "支持", "加入", "添加", "接入")),
    ("修复", ("修复", "修正", "解决", "补丁", "容错")),
    ("删除", ("删除", "移除", "去掉", "下线", "清理")),
    ("优化", ("优化", "性能", "提速", "改进", "精简")),
    ("调整", ("调整", "重构", "配置", "同步", "升级", "更新", "文档", "代码")),
]

TYPE_RE = re.compile(r"^([A-Za-z][\w-]*)(?:\([^)]*\))?[!:]\s*(.*)$")
IGNORE_RE = re.compile(r"^chore\(release\)|^chore:\s*release|^Merge\b|^\s*$", re.I)
# commit message 可能被人误写密钥，绝不能通过 notes 广播给全量客户端
SECRET_RE = re.compile(r"ghp_|github_pat_|AKIA|-----BEGIN", re.I)
CONTROL_RE = re.compile(r"[\x00-\x08\x0B\x0C\x0E-\x1F]")
PRE_RELEASE_RE = re.compile(r"-(rc|beta|alpha|dev)", re.I)

SOFT_LIMIT = 8192  # 超过则逐档收紧每类条数；latest.json 会被全量客户端反复下载
HARD_LIMIT = 32768  # 超过直接失败，不发版
ITEM_LIMITS = (30, 12, 6, 3)
FALLBACK_COMMITS = 50


def git(*args: str) -> str:
    result = subprocess.run(
        ["git", *args],
        capture_output=True, text=True, encoding="utf-8", errors="replace", check=False,
    )
    return result.stdout.strip() if result.returncode == 0 else ""


def is_ancestor(older: str, newer: str) -> bool:
    return subprocess.run(
        ["git", "merge-base", "--is-ancestor", older, newer],
        capture_output=True, check=False,
    ).returncode == 0


def find_previous_tag(cur: str) -> str | None:
    """按版本号排序找上一个正式 tag，并校验祖先关系（防 tag 重打 / rebase）。"""
    cur_commit = git("rev-parse", "--verify", f"{cur}^{{commit}}")
    if not cur_commit:
        raise SystemExit(f"[notes] 无法解析 ref: {cur}（CI 需 fetch-tags: true）")
    for tag in git("tag", "--list", "v*", "--sort=-version:refname").splitlines():
        tag = tag.strip()
        if not tag or tag == cur or PRE_RELEASE_RE.search(tag):
            continue
        tag_commit = git("rev-parse", "--verify", f"{tag}^{{commit}}")
        if not tag_commit or tag_commit == cur_commit:
            continue
        if is_ancestor(tag_commit, cur_commit):
            return tag
    return None


def collect(prev: str | None, cur: str) -> list[tuple[str, str]]:
    """返回 [(原始 subject, 展示文本)]，保序去重；每个提交恰好归入一类。"""
    if prev:
        spec = [f"{prev}..{cur}"]
    else:
        spec = ["-n", str(FALLBACK_COMMITS), cur]
    out = git("log", "--no-merges", "--pretty=format:%H%x09%s", *spec)
    items: list[tuple[str, str]] = []
    for line in out.splitlines():
        commit_hash, separator, subject = line.partition("\t")
        subject = CONTROL_RE.sub("", subject if separator else commit_hash).strip()
        if not subject or IGNORE_RE.search(subject) or SECRET_RE.search(subject):
            continue
        match = TYPE_RE.match(subject)
        text = (match.group(2).strip() if match else subject)
        if not text:
            continue
        # 无规范前缀的历史提交不能按标题去重：三个「配置调整」可能是完全不同的改动。
        # 附带改动文件名，让这类提交在 Release 里至少能看出实际范围。
        if not match:
            files = [
                Path(name).name
                for name in git("show", "--format=", "--name-only", commit_hash).splitlines()
                if name.strip()
            ]
            if files:
                preview = "、".join(files[:3])
                suffix = f" 等 {len(files)} 个文件" if len(files) > 3 else ""
                text = f"{text}（{preview}{suffix}）"
        items.append((subject, text))
    return items


def classify(subject: str) -> str:
    match = TYPE_RE.match(subject)
    ctype = match.group(1).lower() if match else ""
    for name, types in CATEGORY_TYPES.items():
        if ctype in types:
            return name
    for name, words in CN_KEYWORDS:
        if any(word in subject for word in words):
            return name
    return "其他变更"


def group(items: list[tuple[str, str]]) -> dict[str, list[str]]:
    grouped: dict[str, list[str]] = {name: [] for name in CATEGORY_ORDER}
    for subject, text in items:
        grouped[classify(subject)].append(text)
    return grouped


def render(
    version: str, sha: str, grouped: dict[str, list[str]],
    limit: int, warning: str,
) -> str:
    parts = [f"{name} {len(grouped[name])} 项" for name in CATEGORY_ORDER if grouped[name]]
    summary = " · ".join(parts) if parts else "常规构建与依赖更新，无功能变更条目"
    lines = [
        f"本次更新：{summary}",
        "",
        f"## 桌面词点 v{version}",
        "",
        "### 更新内容",
        "",
    ]
    has_items = False
    for name in CATEGORY_ORDER:
        items = grouped[name]
        if not items:
            continue
        has_items = True
        lines.append(f"#### {name}")
        lines.append("")
        lines.extend(f"- {text}" for text in items[:limit])
        if len(items) > limit:
            lines.append(f"- … 另有 {len(items) - limit} 项，详见 GitHub Release")
        lines.append("")
    if not has_items:
        lines.extend([warning or "本次为常规构建与依赖更新，无功能变更条目。", ""])
    lines.extend([
        "> 变更依据提交信息前缀自动归集（feat/fix/remove/perf/refactor 等），未匹配前缀的提交列入「其他变更」。",
        "",
        "### 安装包",
        "- Windows: `.exe` 安装版 / `.msi`",
        "- Android: 按 CPU 架构拆分的 `.apk`（现代手机优先下载 `arm64-v8a`；32 位设备使用 `armeabi-v7a`）",
        "",
        "### 词库",
        "内置词库清单见 [`scripts/wordbank_manifest.json`](scripts/wordbank_manifest.json)。",
        "",
        f"> 由 GitHub Actions 自动构建（{sha}）",
        "",
        "### 自动更新",
        "已安装用户可在设置页点「检查更新」，或等待启动时自动检测。",
        "更新原地替换程序文件，**学习记录不受影响**，无需卸载重装。",
        "",
        "---",
        "",
        "以下为 GitHub 自动生成的提交与 PR 审计记录。",
    ])
    return "\n".join(lines) + "\n"


def build_text(version: str, sha: str, grouped: dict[str, list[str]], warning: str) -> str:
    text = ""
    for limit in ITEM_LIMITS:
        text = render(version, sha, grouped, limit, warning)
        if len(text.encode("utf-8")) <= SOFT_LIMIT:
            return text
    if len(text.encode("utf-8")) > HARD_LIMIT:
        raise SystemExit(f"[notes] notes.md 超过硬上限 {HARD_LIMIT} 字节，拒绝发版")
    return text


def atomic_write(path: Path, text: str) -> int:
    tmp = path.with_name(path.name + ".tmp")
    with tmp.open("w", encoding="utf-8", newline="\n") as handle:
        handle.write(text)
    data = tmp.read_bytes()
    if not data or b"\x00" in data or len(data) > HARD_LIMIT:
        tmp.unlink(missing_ok=True)
        raise SystemExit("[notes] notes.md 内容校验失败（空文件 / 控制字符 / 超限），拒绝发版")
    os.replace(tmp, path)
    return len(data)


def main() -> int:
    try:
        sys.stdout.reconfigure(encoding="utf-8", errors="replace")
    except AttributeError:
        pass

    parser = argparse.ArgumentParser(description="按提交前缀生成分类 Release 更新说明")
    parser.add_argument("--tag", default=os.environ.get("TAG", "HEAD"), help="本次版本 tag 或任意 ref")
    parser.add_argument("--version", default=os.environ.get("VERSION", ""))
    parser.add_argument("--sha", default=os.environ.get("GITHUB_SHA", ""))
    parser.add_argument("--output", default="notes.md")
    args = parser.parse_args()

    version = args.version or (args.tag[1:] if args.tag.startswith("v") else args.tag)
    prev = find_previous_tag(args.tag)
    items = collect(prev, args.tag)
    grouped = group(items)

    warning = ""
    if prev is None:
        warning = "未找到上一个版本标签，以下列出最近提交。"
    elif not items:
        warning = "两个版本之间没有可归类的提交，本次为常规构建更新。"

    text = build_text(version, args.sha, grouped, warning)
    size = atomic_write(Path(args.output), text)

    summary = "、".join(
        f"{name} {len(grouped[name])} 项" for name in CATEGORY_ORDER if grouped[name]
    ) or "无分类条目"
    print(f"[notes] 范围: {prev or '(降级: 最近提交)'} .. {args.tag}")
    print(f"[notes] 提交: {len(items)} 条；分类: {summary}")
    print(f"[notes] 输出: {args.output}（{size} 字节）")
    if warning:
        print(f"[notes] WARNING: {warning}")
    print("--- notes.md 预览 ---")
    print(text[:700])
    return 0


if __name__ == "__main__":
    sys.exit(main())
