"""跨平台控制台编码兼容

问题：Windows 控制台的默认编码是 cp1252 / GBK，
脚本里 print 中文会抛 UnicodeEncodeError 直接崩溃。
Linux/macOS 的 CI runner 一般是 UTF-8，所以本地或 Linux 上不会暴露。

用法：在脚本顶部（其他 import 之前）加一行
    import console_utf8  # noqa: F401  (side-effect: 修正 stdout 编码)

或在 main() 开头调用
    from console_utf8 import setup_console
    setup_console()
"""

import sys


def setup_console() -> None:
    """让 stdout/stderr 能输出任意 Unicode；无法重配置时降级为替换字符"""
    for stream_name in ("stdout", "stderr"):
        stream = getattr(sys, stream_name, None)
        if stream is None:
            continue

        # Python 3.7+ 支持 reconfigure
        reconfigure = getattr(stream, "reconfigure", None)
        if reconfigure is not None:
            try:
                reconfigure(encoding="utf-8", errors="replace")
                continue
            except (ValueError, OSError):
                pass

        # 兜底：包一层 errors=replace 的 writer
        try:
            writer = getattr(stream, "buffer", None)
            if writer is None:
                continue
            import io

            wrapped = io.TextIOWrapper(
                writer, encoding="utf-8", errors="replace", line_buffering=True
            )
            setattr(sys, stream_name, wrapped)
        except Exception:
            # 实在改不了就保持原状，交由调用方换用纯 ASCII 输出
            pass


# 导入即生效，便于脚本顶部一行引入
setup_console()


def safe_print(*args, **kwargs) -> None:
    """带编码兜底的 print：极端环境下仍失败则退回 ASCII"""

    try:
        print(*args, **kwargs)
    except UnicodeEncodeError:
        text = " ".join(str(a) for a in args)
        ascii_text = text.encode("ascii", "replace").decode("ascii")
        print(ascii_text, **kwargs)