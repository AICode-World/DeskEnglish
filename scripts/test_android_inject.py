#!/usr/bin/env python3
"""验证 Android 构建注入的安全性、幂等性与 targetSdk 对齐。"""
from __future__ import annotations

import tempfile
from pathlib import Path

from inject_android_overlay_module import inject_build, inject_manifest_security


def main() -> int:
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
