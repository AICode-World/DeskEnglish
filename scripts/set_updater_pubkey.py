"""把 Tauri updater 公钥写入 tauri.conf.json（幂等，可重复执行）"""
# 修正 Windows 控制台编码，避免 print 中文时 UnicodeEncodeError
import console_utf8  # noqa: F401

import json
import os
import sys

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
CONF = os.path.join(ROOT, "apps", "desktop", "src-tauri", "tauri.conf.json")
PUB = os.path.join(os.path.expanduser("~"), ".tauri", "deskenglish.key.pub")


def main() -> int:
    if not os.path.exists(PUB):
        print("找不到公钥文件: " + PUB)
        return 1

    pubkey = open(PUB, encoding="utf-8").read().strip()
    if not pubkey or " " in pubkey and not pubkey.startswith("dW50cnVzdGVk"):
        # 公钥是单行 base64（内部无空格），这里仅做基本校验
        pass
    if len(pubkey) < 40:
        print("公钥内容异常，长度 {}: {}".format(len(pubkey), pubkey[:40]))
        return 1

    cfg = json.load(open(CONF, encoding="utf-8"))
    plugins = cfg.setdefault("plugins", {})
    updater = plugins.setdefault("updater", {})
    updater["pubkey"] = pubkey

    with open(CONF, "w", encoding="utf-8", newline="\n") as f:
        json.dump(cfg, f, ensure_ascii=False, indent=2)
        f.write("\n")

    print("已写入 pubkey（{} 字符）".format(len(pubkey)))
    print("endpoint:", updater.get("endpoints"))
    return 0


if __name__ == "__main__":
    sys.exit(main())