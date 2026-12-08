"""
生成应用图标。

图形与界面内 .settings-logo 一致：青柠色圆角方块 + 深色「词」字。
安装包、exe、托盘、任务栏都读取同一套产物，保证外观统一。

用法：python scripts/gen_icons.py
输出：apps/desktop/src-tauri/icons/ 下的 png / ico / icns
"""
from pathlib import Path
import subprocess

from PIL import Image, ImageDraw, ImageFont

ROOT = Path(__file__).resolve().parent.parent
ICON_DIR = ROOT / "apps" / "desktop" / "src-tauri" / "icons"
BRAND = (218, 250, 156, 255)  # --lime: #DAFA9C
GLYPH_COLOR = (15, 15, 15, 255)  # --text: #0F0F0F
GLYPH = "词"

# 优先用粗体，字形小的时候更清晰
FONT_CANDIDATES = [
    r"C:\Windows\Fonts\msyhbd.ttc",
    r"C:\Windows\Fonts\msyh.ttc",
    r"C:\Windows\Fonts\simhei.ttf",
]


def _font(size: int) -> ImageFont.FreeTypeFont:
    for path in FONT_CANDIDATES:
        if Path(path).exists():
            return ImageFont.truetype(path, size)
    raise SystemExit("未找到中文字体，请检查 FONT_CANDIDATES")


def render_preset(size: int) -> Image.Image:
    """
    按尺寸选择参数。汉字笔画多，小图标必须塞得更满才认得出：
    16px/24px 时放大字形、缩小圆角，牺牲留白换辨识度。
    """
    if size <= 24:
        return render(size, radius_ratio=0.14, glyph_ratio=0.80)
    if size <= 48:
        return render(size, radius_ratio=0.18, glyph_ratio=0.68)
    return render(size, radius_ratio=0.22, glyph_ratio=0.58)


def render(size: int, radius_ratio: float = 0.22, glyph_ratio: float = 0.58) -> Image.Image:
    """渲染单张图标。超采样 4 倍再缩小，避免圆角与笔画出现锯齿。"""
    scale = 4
    s = size * scale
    img = Image.new("RGBA", (s, s), (0, 0, 0, 0))
    draw = ImageDraw.Draw(img)
    draw.rounded_rectangle([0, 0, s - 1, s - 1], radius=int(s * radius_ratio), fill=BRAND)

    font = _font(int(s * glyph_ratio))
    # 用 anchor="mm" 让字形按视觉中心对齐，比按包围盒居中更稳
    draw.text((s / 2, s / 2), GLYPH, font=font, fill=GLYPH_COLOR, anchor="mm")

    return img.resize((size, size), Image.LANCZOS)


def refresh_platform_icons() -> None:
    """以 icon.png 为唯一母版，刷新 Windows/macOS/iOS/Android 各平台图标。"""
    subprocess.run(
        [
            "pnpm",
            "--filter",
            "@desk-english/desktop",
            "tauri",
            "icon",
            "src-tauri/icons/icon.png",
        ],
        cwd=ROOT,
        check=True,
    )
    # Android 自适应图标需要独立的背景层。Tauri 默认给白色，
    # 这里改回品牌青柠色，避免桌面圆角图标外再套一圈白边。
    background = ICON_DIR / "android" / "values" / "ic_launcher_background.xml"
    background.write_text(
        '<?xml version="1.0" encoding="utf-8"?>\n'
        "<resources>\n"
        '  <color name="ic_launcher_background">#DAFA9C</color>\n'
        "</resources>\n",
        encoding="utf-8",
    )


def main() -> None:
    ICON_DIR.mkdir(parents=True, exist_ok=True)

    sizes = {
        "32x32.png": 32,
        "64x64.png": 64,
        "128x128.png": 128,
        "128x128@2x.png": 256,
        "icon.png": 512,
    }
    for name, px in sizes.items():
        render_preset(px).save(ICON_DIR / name, "PNG")
        print(f"  {name:20s} {px}x{px}")

    # Windows: 多尺寸 .ico，安装包/exe/快捷方式都读它
    ico_sizes = [16, 24, 32, 48, 64, 128, 256]
    # 每档单独渲染，让小尺寸用上放大字形的预设，而不是把 256 缩放糊掉
    ico_images = [render_preset(s) for s in ico_sizes]
    ico_images[-1].save(
        ICON_DIR / "icon.ico",
        format="ICO",
        sizes=[(s, s) for s in ico_sizes],
        append_images=ico_images[:-1],
    )
    print(f"  {'icon.ico':20s} {ico_sizes}")

    # macOS: .icns 需要多档尺寸打包
    try:
        render_preset(512).save(ICON_DIR / "icon.icns", format="ICNS")
        print(f"  {'icon.icns':20s} 512x512")
    except Exception as exc:  # 非 macOS 上 PIL 也支持写入，失败不阻塞 Windows 构建
        print(f"  icon.icns 生成失败（可忽略）: {exc}")

    # Microsoft Store 磁贴图
    for name, px in {
        "Square30x30Logo.png": 30,
        "Square44x44Logo.png": 44,
        "Square71x71Logo.png": 71,
        "Square89x89Logo.png": 89,
        "Square107x107Logo.png": 107,
        "Square142x142Logo.png": 142,
        "Square150x150Logo.png": 150,
        "Square284x284Logo.png": 284,
        "Square310x310Logo.png": 310,
        "StoreLogo.png": 50,
    }.items():
        render_preset(px).save(ICON_DIR / name, "PNG")
    print("  Microsoft Store 磁贴图已更新")
    refresh_platform_icons()


if __name__ == "__main__":
    main()
