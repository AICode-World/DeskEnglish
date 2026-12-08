#!/usr/bin/env python3
"""给 tauri android init 生成的 build.gradle.kts 注入 release 签名配置。

为什么需要这个脚本：
  gen/android 被 .gitignore 忽略，CI 每次 `tauri android init` 都会重新生成
  干净的 build.gradle.kts。手改生成文件不会进仓库、也不会留住，所以签名配置
  必须在 init 之后、build 之前由脚本动态注入。

用法（CI 里，cwd = gen/android）：
  echo "keyAlias=..." > keystore.properties  # 由 CI 步骤生成
  python scripts/inject_android_signing.py   # 本脚本路径按 CI 实际位置传

注入内容等同 Tauri 官方 Android 签名文档：
  android {
      signingConfigs {
          create("release") { ...从 keystore.properties 读取... }
      }
      buildTypes {
          getByName("release") { signingConfig = signingConfigs.getByName("release") }
      }
  }
"""
from __future__ import annotations

import sys
from pathlib import Path


def find_gradle_file() -> Path:
    """定位 app/build.gradle.kts：优先用命令行显式传入的路径。"""
    candidates = [Path(p) for p in sys.argv[1:]] or [
        Path("app/build.gradle.kts"),
        Path("gen/android/app/build.gradle.kts"),
        Path("apps/desktop/src-tauri/gen/android/app/build.gradle.kts"),
    ]
    for p in candidates:
        if p.is_file():
            return p
    raise SystemExit(
        "找不到 app/build.gradle.kts。请确保先执行 tauri android init，"
        "且工作目录是 gen/android 或仓库根目录。"
    )


SIGNING_CONFIGS_BLOCK = '''    signingConfigs {
        create("release") {
            val keystorePropertiesFile = rootProject.file("keystore.properties")
            val keystoreProperties = Properties()
            if (keystorePropertiesFile.exists()) {
                keystoreProperties.load(FileInputStream(keystorePropertiesFile))
            }
            keyAlias = keystoreProperties["keyAlias"] as String
            keyPassword = keystoreProperties["keyPassword"] as String
            storeFile = file(keystoreProperties["storeFile"] as String)
            storePassword = keystoreProperties["storePassword"] as String
            // 密钥库内容可能是 PKCS12（即使文件名是 .jks）。显式指定类型，
            // 否则 AGP 按扩展名当 JKS 读，会误报「密码不正确」。
            storeType = (keystoreProperties["storeType"] as String?) ?: "pkcs12"
        }
    }
'''

RELEASE_SIGNING_LINE = "            signingConfig = signingConfigs.getByName(\"release\")\n"


def inject(text: str) -> tuple[str, list[str]]:
    """返回注入后的文本与已执行的操作列表；重复执行是幂等的。"""
    steps: list[str] = []

    # 1. 确保 FileInputStream import 存在（模板已有 java.util.Properties）
    if "import java.io.FileInputStream" not in text:
        text = "import java.io.FileInputStream\n" + text
        steps.append("添加 FileInputStream import")

    # 2. 在 android { 之后插入 signingConfigs 块（幂等）
    if "signingConfigs" not in text:
        marker = "android {"
        if marker not in text:
            raise SystemExit("build.gradle.kts 里找不到 android { 块，模板结构可能已变")
        text = text.replace(marker, marker + "\n" + SIGNING_CONFIGS_BLOCK.rstrip("\n"), 1)
        steps.append("插入 signingConfigs 块")
    else:
        steps.append("signingConfigs 已存在，跳过")

    # 3. 在 release buildType 里插入 signingConfig（幂等）
    if "signingConfigs.getByName(\"release\")" not in text:
        marker = 'getByName("release") {'
        if marker not in text:
            raise SystemExit("build.gradle.kts 里找不到 getByName(\"release\")，模板结构可能已变")
        text = text.replace(marker, marker + "\n" + RELEASE_SIGNING_LINE.rstrip("\n"), 1)
        steps.append("release 块添加 signingConfig")
    else:
        steps.append("release signingConfig 已存在，跳过")

    return text, steps


def main() -> int:
    gradle = find_gradle_file()
    original = gradle.read_text(encoding="utf-8")
    updated, steps = inject(original)
    if updated != original:
        gradle.write_text(updated, encoding="utf-8")
    print(f"已处理 {gradle}:")
    for s in steps:
        print(f"  - {s}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
