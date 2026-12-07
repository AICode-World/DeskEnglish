#!/usr/bin/env python3
"""给 tauri android init 生成的工程注入独立 android-native 悬浮窗模块。

为什么需要这个脚本：
  gen/android 被 .gitignore 忽略，CI 每次 `tauri android init` 都重新生成
  干净的 settings.gradle / app/build.gradle.kts。手改生成文件不会进仓库、
  也不会留住，所以模块接线必须在 init 之后、build 之前由脚本动态注入。

  本脚本与 inject_android_signing.py 共存：后者锚定 android { / getByName("release")，
  本脚本锚定 include ':app' / dependencies { / compileSdk|targetSdk，互不冲突，
  两者执行顺序任意，重复执行均幂等。

用法（CI，仓库根目录）：
  python scripts/inject_android_overlay_module.py apps/desktop/src-tauri/gen/android

注入内容：
  settings.gradle     -> include ':android-native' + projectDir 指向 src-tauri/android-native
  app/build.gradle.kts -> dependencies 内 implementation(project(":android-native"))
                          compileSdk / targetSdk 由模板的 37 降到 34（CI 只装了 android-34）
  gradle.properties   -> 保持 AGP 9 对旧版模板 DSL / Variant API / Kotlin 插件的兼容，
                          直到 Tauri 模板与 kotlin-android 插件完成 AGP 9 迁移
"""
from __future__ import annotations

import re
import sys
from pathlib import Path

# 模块名同时用于 include 锚点与依赖声明，避免两处字符串写歪导致「注入了但没链接」。
MODULE_NAME = "android-native"
# settings.gradle 里 projectDir 的文本，相对 gen/android 解析：
#   gen/android -> gen -> src-tauri -> android-native
PROJECT_DIR_EXPR = "file('../../android-native')"

INCLUDE_LINE = f"include ':{MODULE_NAME}'"
PROJECT_DIR_LINE = f"project(':{MODULE_NAME}').projectDir = {PROJECT_DIR_EXPR}"
DEPENDENCY_LINE = f'implementation(project(":{MODULE_NAME}"))'


def find_android_dir() -> Path:
    """定位 gen/android 目录：优先用命令行显式传入的路径。"""
    candidates = [Path(p) for p in sys.argv[1:]] or [
        Path("gen/android"),
        Path("apps/desktop/src-tauri/gen/android"),
    ]
    for p in candidates:
        if (p / "settings.gradle").is_file() and (p / "app" / "build.gradle.kts").is_file():
            return p
    raise SystemExit(
        "找不到 gen/android（需要 settings.gradle 与 app/build.gradle.kts）。"
        "请先执行 tauri android init，并把 gen/android 路径作为参数传入。"
    )


def validate_module_dir(android_dir: Path) -> Path:
    """按 Gradle file() 的相对解析规则校验模块目录真实存在，避免注入出空 project。"""
    module_dir = (android_dir / ".." / ".." / MODULE_NAME).resolve()
    if not module_dir.is_dir():
        raise SystemExit(
            f"原生模块目录不存在: {module_dir}。"
            f"请确认 {MODULE_NAME}/build.gradle.kts 已随仓库提交。"
        )
    if not (module_dir / "build.gradle.kts").is_file():
        raise SystemExit(f"原生模块缺少 build.gradle.kts: {module_dir}")
    return module_dir


def inject_settings(text: str) -> tuple[str, list[str]]:
    """settings.gradle（Groovy）：include 模块并重定向 projectDir。幂等。"""
    steps: list[str] = []
    if INCLUDE_LINE in text:
        steps.append("settings.gradle 已包含 android-native，跳过")
    else:
        marker = "include ':app'"
        if marker not in text:
            raise SystemExit("settings.gradle 找不到锚点 include ':app'，模板结构可能已变")
        insertion = f"{marker}\n{INCLUDE_LINE}\n{PROJECT_DIR_LINE}"
        text = text.replace(marker, insertion, 1)
        steps.append("settings.gradle 注入 include + projectDir")
    return text, steps


COMPAT_FLAGS = {
    # AGP 9 默认启用新 DSL；生成的旧模板与独立 library 模块仍用旧接口。
    "android.newDsl": "false",
    # Kotlin Android 插件和 Tauri 模板仍调用 testVariants / unitTestVariants。
    "android.enableLegacyVariantApi": "true",
    # 关闭内置 Kotlin，才能继续应用 org.jetbrains.kotlin.android 插件。
    "android.builtInKotlin": "false",
}


def inject_gradle_properties(text: str) -> tuple[str, list[str]]:
    """给 AGP 9 补旧模板兼容开关；幂等，且强制覆盖错误的 true 值。"""
    changed: list[str] = []
    lines = text.splitlines()
    for key, value in COMPAT_FLAGS.items():
        pattern = re.compile(rf"^\s*{re.escape(key)}\s*=.*$")
        index = next((i for i, line in enumerate(lines) if pattern.match(line)), None)
        target = f"{key}={value}"
        if index is None:
            lines.append(target)
            changed.append(f"新增 {key}={value}")
        elif lines[index].strip() != target:
            lines[index] = target
            changed.append(f"修正 {lines[index]}")
    result = "\n".join(lines).rstrip() + "\n"
    return result, changed


def inject_build(text: str) -> tuple[str, list[str]]:
    """app/build.gradle.kts：降 SDK 版本 + 链接 android-native。幂等。"""
    steps: list[str] = []

    # 1. compileSdk / targetSdk：模板是 37，CI 只装了 android-34。
    #    用捕获组保留原有空格写法，\b 防止 370 之类被误匹配。
    if "compileSdk" not in text or "targetSdk" not in text:
        raise SystemExit("app/build.gradle.kts 找不到 compileSdk/targetSdk，模板结构可能已变")
    text, n_compile = re.subn(r"(compileSdk\s*=\s*)37\b", r"\g<1>34", text)
    text, n_target = re.subn(r"(targetSdk\s*=\s*)37\b", r"\g<1>34", text)
    if n_compile or n_target:
        steps.append(
            f"compileSdk/targetSdk 37 -> 34（compileSdk {n_compile} 处，targetSdk {n_target} 处）"
        )
    else:
        steps.append("compileSdk/targetSdk 已是 34，跳过")

    # 2. dependencies 锚点；与签名脚本的 android { / release 锚点不重叠。
    if DEPENDENCY_LINE in text:
        steps.append("dependencies 已链接 android-native，跳过")
    else:
        marker = "dependencies {"
        if marker not in text:
            raise SystemExit("app/build.gradle.kts 找不到锚点 dependencies {，模板结构可能已变")
        text = text.replace(marker, marker + "\n    " + DEPENDENCY_LINE, 1)
        steps.append("dependencies 注入 implementation(project(\":android-native\"))")

    return text, steps


def main() -> int:
    android_dir = find_android_dir()
    module_dir = validate_module_dir(android_dir)

    settings = android_dir / "settings.gradle"
    original_settings = settings.read_text(encoding="utf-8")
    updated_settings, settings_steps = inject_settings(original_settings)
    if updated_settings != original_settings:
        settings.write_text(updated_settings, encoding="utf-8")

    gradle = android_dir / "app" / "build.gradle.kts"
    original_gradle = gradle.read_text(encoding="utf-8")
    updated_gradle, gradle_steps = inject_build(original_gradle)
    if updated_gradle != original_gradle:
        gradle.write_text(updated_gradle, encoding="utf-8")

    properties = android_dir / "gradle.properties"
    if not properties.is_file():
        raise SystemExit(f"找不到 {properties}，无法注入 AGP 9 兼容配置")
    original_properties = properties.read_text(encoding="utf-8")
    updated_properties, properties_steps = inject_gradle_properties(original_properties)
    if updated_properties != original_properties:
        properties.write_text(updated_properties, encoding="utf-8")

    print(f"已处理 {android_dir}（原生模块: {module_dir}）:")
    for s in settings_steps + gradle_steps + properties_steps:
        print(f"  - {s}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
