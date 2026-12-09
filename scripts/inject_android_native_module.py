#!/usr/bin/env python3
"""给 tauri android init 生成的工程注入独立 android-native 原生模块。

为什么需要这个脚本：
  gen/android 被 .gitignore 忽略，CI 每次 `tauri android init` 都重新生成
  干净的 settings.gradle / app/build.gradle.kts。手改生成文件不会进仓库、
  也不会留住，所以模块接线必须在 init 之后、build 之前由脚本动态注入。

  android-native 目前只负责 Android Keystore 安全存储，不再包含悬浮窗。
  本脚本与 inject_android_signing.py 共存：后者锚定 android { / getByName("release")，
  本脚本锚定 include ':app' / dependencies { / compileSdk|targetSdk，互不冲突，
  两者执行顺序任意，重复执行均幂等。

用法（CI，仓库根目录）：
  python scripts/inject_android_native_module.py apps/desktop/src-tauri/gen/android

注入内容：
  settings.gradle     -> include ':android-native' + projectDir 指向 src-tauri/android-native
  app/build.gradle.kts -> dependencies 内 implementation(project(":android-native"))
                          compileSdk 由模板的 37 降到 36（Tauri 新版插件与 androidx.activity
                          要求 >= 36，CI 已安装 platforms;android-36）；
                          targetSdk 仍降到 34，不改变应用运行时行为
  gradle.properties   -> 仅保留 AGP 9 仍生效的过渡开关（旧 DSL / 独立 Kotlin 插件），
                          并主动清理 AGP 9 已移除、设置即致命的 legacy Variant API 开关
  app/src/main/res    -> 覆盖 Tauri 模板默认图标，写入 src-tauri/icons/android
"""
from __future__ import annotations

import re
import shutil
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
    # Tauri 的 gen/android 模板与 org.jetbrains.kotlin.android 插件仍用旧 DSL /
    # 旧 Variant API；AGP 9 默认 newDsl=true 且内置 Kotlin，两者都不兼容，
    # 因此过渡期显式 opt-out。这两项在 AGP 9 里只是 deprecated 警告，
    # 到 AGP 10 才会移除，届时须连同模板一起迁移，不能提前删。
    "android.newDsl": "false",
    "android.builtInKotlin": "false",
}

# AGP 9.0 已彻底移除这些属性：只要 gradle.properties 里还写着，
# apply com.android.library 就会直接抛异常（不是警告）——
#   "The option 'android.enableLegacyVariantApi' is deprecated ...
#    It was removed in version 9.0 ... has no effect, use android.newDsl instead"
# 旧 Variant API 由上面的 android.newDsl=false 恢复，不再需要这个属性。
# 主动删除而非仅不写入，兼容模板自带或历史残留的写法。
REMOVED_FLAGS = ("android.enableLegacyVariantApi",)


def inject_gradle_properties(text: str) -> tuple[str, list[str]]:
    """清理已移除的废弃属性，并补齐 AGP 9 旧模板过渡开关；幂等。"""
    changed: list[str] = []
    lines = text.splitlines()

    dropped: list[str] = []
    kept: list[str] = []
    for line in lines:
        if any(re.match(rf"^\s*{re.escape(key)}\s*=", line) for key in REMOVED_FLAGS):
            dropped.append(line.strip())
        else:
            kept.append(line)
    lines = kept
    if dropped:
        changed.append(f"删除 AGP 9 已移除的属性: {', '.join(dropped)}")

    for key, value in COMPAT_FLAGS.items():
        pattern = re.compile(rf"^\s*{re.escape(key)}\s*=.*$")
        index = next((i for i, line in enumerate(lines) if pattern.match(line)), None)
        target = f"{key}={value}"
        if index is None:
            lines.append(target)
            changed.append(f"新增 {key}={value}")
        elif lines[index].strip() != target:
            lines[index] = target
            changed.append(f"修正 {target}")
    result = "\n".join(lines).rstrip() + "\n"
    return result, changed


def inject_manifest_security(android_dir: Path) -> list[str]:
    """禁止系统云备份与设备迁移复制 Token / AI Key 数据库。"""
    manifest = android_dir / "app" / "src" / "main" / "AndroidManifest.xml"
    text = manifest.read_text(encoding="utf-8")
    if all(
        token in text
        for token in (
            'android:allowBackup="false"',
            'android:dataExtractionRules="@xml/data_extraction_rules"',
            'android:networkSecurityConfig="@xml/network_security_config"',
        )
    ):
        return ["AndroidManifest 安全属性已存在，跳过"]

    if "<application" not in text:
        raise SystemExit("AndroidManifest.xml 找不到 application 节点")
    attrs = {
        "android:allowBackup": "false",
        "android:fullBackupContent": "false",
        "android:dataExtractionRules": "@xml/data_extraction_rules",
        "android:networkSecurityConfig": "@xml/network_security_config",
    }
    for name, value in attrs.items():
        pattern = re.compile(rf"{re.escape(name)}\s*=\s*\"[^\"]*\"")
        if pattern.search(text):
            text = pattern.sub(f'{name}="{value}"', text, count=1)
        else:
            text = text.replace("<application", f'<application\n    {name}="{value}"', 1)
    manifest.write_text(text, encoding="utf-8")
    return ["AndroidManifest 已禁止云备份与设备迁移"]


def inject_brand_icons(android_dir: Path) -> list[str]:
    """
    用 src-tauri/icons/android 覆盖 tauri android init 生成的模板图标。

    模板默认是蓝黄色图标；只运行 tauri icon 不会自动改已经生成的
    gen/android/app/src/main/res，所以最终 APK 仍会带模板图标。
    """
    source = (
        Path(__file__).resolve().parent.parent
        / "apps"
        / "desktop"
        / "src-tauri"
        / "icons"
        / "android"
    )
    target = android_dir / "app" / "src" / "main" / "res"
    if not source.is_dir():
        raise SystemExit(f"找不到 Android 品牌图标目录: {source}")
    if not target.is_dir():
        raise SystemExit(f"找不到 Android 资源目录: {target}")

    copied = 0
    for file in source.rglob("*"):
        if not file.is_file() or file.suffix.lower() not in {".png", ".xml"}:
            continue
        relative = file.relative_to(source)
        destination = target / relative
        destination.parent.mkdir(parents=True, exist_ok=True)
        shutil.copy2(file, destination)
        copied += 1

    adaptive = target / "mipmap-anydpi-v26" / "ic_launcher.xml"
    round_adaptive = target / "mipmap-anydpi-v26" / "ic_launcher_round.xml"
    if adaptive.is_file():
        round_adaptive.write_text(adaptive.read_text(encoding="utf-8"), encoding="utf-8")

    required = (
        target / "mipmap-xxxhdpi" / "ic_launcher.png",
        target / "mipmap-xxxhdpi" / "ic_launcher_foreground.png",
        target / "mipmap-anydpi-v26" / "ic_launcher.xml",
        target / "values" / "ic_launcher_background.xml",
    )
    missing = [str(path.relative_to(target)) for path in required if not path.is_file()]
    if missing:
        raise SystemExit(f"Android 品牌图标注入不完整，缺少: {missing}")
    return [f"覆盖 Android 品牌图标 {copied} 个文件"]


def inject_build(text: str) -> tuple[str, list[str]]:
    """app/build.gradle.kts：降 SDK 版本 + 链接 android-native 安全存储模块。幂等。"""
    steps: list[str] = []

    # 1. compileSdk：模板是 37，降到 CI 已安装的 36。
    #    Tauri 新版插件（tauri-android / tauri-plugin-opener）与 androidx.activity 1.10.1
    #    要求 compileSdk >= 36，降到 34 会在 checkUniversalReleaseAarMetadata 处失败。
    #    targetSdk 与 compileSdk 对齐到 36，满足当前 Android 平台行为要求。
    #    用捕获组保留原有空格写法，\b 防止 370 之类被误匹配。
    if "compileSdk" not in text or "targetSdk" not in text:
        raise SystemExit("app/build.gradle.kts 找不到 compileSdk/targetSdk，模板结构可能已变")
    text, n_compile = re.subn(r"(compileSdk\s*=\s*)37\b", r"\g<1>36", text)
    text, n_target = re.subn(r"(targetSdk\s*=\s*)3[47]\b", r"\g<1>36", text)
    if n_compile or n_target:
        steps.append(
            f"compileSdk 37 -> 36（{n_compile} 处）；targetSdk -> 36（{n_target} 处）"
        )
    else:
        steps.append("compileSdk 已是 36、targetSdk 已是 36，跳过")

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
    manifest_steps = inject_manifest_security(android_dir)
    icon_steps = inject_brand_icons(android_dir)

    print(f"已处理 {android_dir}（原生模块: {module_dir}）:")
    for s in settings_steps + gradle_steps + properties_steps + manifest_steps + icon_steps:
        print(f"  - {s}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
