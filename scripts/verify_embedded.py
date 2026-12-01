"""确认词库是否被编译进二进制

方法：
  1. 统计 resources/*.db 总字节
  2. 编译出的 exe/dll 体积应显著大于不含词库的版本
  3. 直接在二进制里搜索词库文件头魔数 "SQLite format 3"

只读检查，不修改任何文件。
"""
# 修正 Windows 控制台编码，避免 print 中文时 UnicodeEncodeError
import console_utf8  # noqa: F401

import glob
import os
import sys

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
RES = os.path.join(ROOT, "apps", "desktop", "src-tauri", "resources")
TARGET = os.path.join(ROOT, "apps", "desktop", "src-tauri", "target")

SQLITE_MAGIC = b"SQLite format 3"


def main():
    # 1. 词库文件
    dbs = sorted(glob.glob(os.path.join(RES, "*.db")))
    total = sum(os.path.getsize(p) for p in dbs)
    print("=== 词库文件 ===")
    print("数量: {} 个, 合计 {:.1f} MB".format(len(dbs), total / 1024 / 1024))
    if not dbs:
        print("未找到词库，请先运行 scripts/prepare_resources.sh")
        return 1

    # 2. 查找编译产物
    candidates = []
    for sub in ("debug", "release"):
        for ext in (".exe", ".dll"):
            p = os.path.join(TARGET, sub, "desk_english_lib" + ext)
            if os.path.exists(p):
                candidates.append(p)
        # rlib 也会含 include_bytes 内容
        for p in glob.glob(os.path.join(TARGET, sub, "desk_english_lib*.rlib")):
            candidates.append(p)

    print()
    print("=== 编译产物 ===")
    if not candidates:
        print("未找到编译产物（先执行 cargo build 或 tauri build）")
        # 依然检查 rlib 外的情况
        return 0

    found_any = False
    for path in candidates[:5]:
        size = os.path.getsize(path)
        print("{:<70s} {:>10.1f} MB".format(
            os.path.relpath(path, ROOT), size / 1024 / 1024))

        # 3. 在二进制中搜索 SQLite 魔数出现次数
        count = 0
        with open(path, "rb") as f:
            chunk = f.read(4 * 1024 * 1024)
            prev_tail = b""
            while chunk:
                data = prev_tail + chunk
                count += data.count(SQLITE_MAGIC)
                prev_tail = data[-16:]
                chunk = f.read(4 * 1024 * 1024)
        print("    内嵌 SQLite 数据库头数量: {}".format(count))
        if count == 0:
            print("    [WARN] 未检测到内嵌词库")
        else:
            found_any = True
            print("    [OK] 词库已编译进该产物（{} 个 .db）".format(count))

    print()
    if found_any:
        print("[结论] 词库被打包进二进制，用户安装时无需额外下载")
        return 0
    print("[提示] 当前产物未包含词库，可能尚未编译或使用外部资源模式")
    return 0


if __name__ == "__main__":
    sys.exit(main())