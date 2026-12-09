#!/usr/bin/env python3
"""验证 Android 构建注入的安全性、幂等性与 targetSdk 对齐。"""
from __future__ import annotations

import tempfile
from pathlib import Path

from inject_android_native_module import (
    inject_brand_icons,
    inject_build,
    inject_manifest_security,
)


def main() -> int:
    module_manifest = (
        Path(__file__).resolve().parent.parent
        / "apps"
        / "desktop"
        / "src-tauri"
        / "android-native"
        / "src"
        / "main"
        / "AndroidManifest.xml"
    ).read_text(encoding="utf-8")
    for forbidden in ("SYSTEM_ALERT_WINDOW", "FOREGROUND_SERVICE", "FloatingOverlayService"):
        if forbidden in module_manifest:
            raise SystemExit(f"Android 原生模块仍包含悬浮窗配置: {forbidden}")

    with tempfile.TemporaryDirectory() as raw:
        root = Path(raw)
        manifest = root / "app" / "src" / "main" / "AndroidManifest.xml"
        manifest.parent.mkdir(parents=True)
        manifest.write_text(
            '<manifest><application android:allowBackup="true"></application></manifest>',
            encoding="utf-8",
        )

        inject_manifest_security(root)
        inject_manifest_security(root)  # 第二次必须是 no-op
        text = manifest.read_text(encoding="utf-8")
        required = (
            'android:allowBackup="false"',
            'android:fullBackupContent="false"',
            'android:dataExtractionRules="@xml/data_extraction_rules"',
            'android:networkSecurityConfig="@xml/network_security_config"',
        )
        for token in required:
            if token not in text:
                raise SystemExit(f"缺少安全属性: {token}")
        if 'android:allowBackup="true"' in text:
            raise SystemExit("旧 allowBackup=true 没有被替换")

        res = root / "app" / "src" / "main" / "res"
        res.mkdir(parents=True)
        inject_brand_icons(root)
        adaptive = res / "mipmap-anydpi-v26" / "ic_launcher.xml"
        round_adaptive = res / "mipmap-anydpi-v26" / "ic_launcher_round.xml"
        foreground = res / "mipmap-xxxhdpi" / "ic_launcher_foreground.png"
        background = res / "values" / "ic_launcher_background.xml"
        if not all(path.is_file() for path in (adaptive, round_adaptive, foreground, background)):
            raise SystemExit("Android 品牌图标未完整覆盖")
        if "#DAFA9C" not in background.read_text(encoding="utf-8"):
            raise SystemExit("Android adaptive icon 背景色不正确")
        if adaptive.read_text(encoding="utf-8") != round_adaptive.read_text(encoding="utf-8"):
            raise SystemExit("圆形 adaptive icon 未同步为品牌图标")

    gradle = """
android {
    compileSdk = 37
    defaultConfig { targetSdk = 37 }
    dependencies {
    }
}
"""
    updated, _ = inject_build(gradle)
    if "compileSdk = 36" not in updated or "targetSdk = 36" not in updated:
        raise SystemExit("compileSdk/targetSdk 未对齐到 36")
    if 'implementation(project(":android-native"))' not in updated:
        raise SystemExit("android-native 模块未注入")
    print("Android 构建注入检查通过")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
