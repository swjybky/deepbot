#!/usr/bin/env python3
"""
Render DeepBot's modern 2D "DB" app icon assets from a single geometric source of truth.

Outputs:
  - apps/desktop/assets/deepbot-macos.svg                  (1024x1024 vector source)
  - apps/desktop/assets/deepbot-macos.png                  (1024x1024 macOS 824px n=5 superellipse tile)
  - apps/desktop/assets/deepbot.png                        (1024x1024 Linux/Windows unified desktop icon)
  - apps/mobile/android-host/res/drawable/deepbot.png      (192x192 legacy Android launcher icon)
  - apps/mobile/android-host/res/drawable/deepbot_background.xml
  - apps/mobile/android-host/res/drawable/deepbot_foreground.xml
  - apps/mobile/android-host/res/drawable/deepbot_monochrome.xml

Requires: python3 with Pillow, and google-chrome (or cairosvg) in PATH.
"""

import math
import shutil
import subprocess
import tempfile
from pathlib import Path

from PIL import Image

REPO_ROOT = Path(__file__).resolve().parent.parent

# Palette: fresh sky-cobalt to signature DeepBot violet micro-gradient
BG_START = "#538CFF"
BG_MID = "#5D57FA"
BG_END = "#6F3DF5"


def build_squircle_path(cx: float = 512.0, cy: float = 512.0, half: float = 412.0, n: float = 5.0, steps: int = 240) -> str:
    pts = []
    for i in range(steps):
        th = 2.0 * math.pi * i / steps
        c, s = math.cos(th), math.sin(th)
        x = cx + half * math.copysign(abs(c) ** (2.0 / n), c)
        y = cy + half * math.copysign(abs(s) ** (2.0 / n), s)
        pts.append(f"{x:.1f} {y:.1f}")
    return "M" + "L".join(pts) + "Z"


def rounded_d_shape(x: float, y: float, w: float, h: float, r_left: float, ccw: bool = False) -> str:
    """Exact geometric D silhouette with circular/smooth-elliptical right arc.

    Outer shapes use clockwise winding (ccw=False); inner counters use counter-clockwise
    winding (ccw=True) so holes cut cleanly under both nonZero and evenOdd fill rules.
    """
    r_y = h / 2.0
    r_left = min(r_left, r_y * 0.85, w * 0.44)
    r_x = min(r_y, w - r_left)
    cx = x + w - r_x
    if not ccw:
        return (
            f"M {x + r_left:.2f} {y:.2f} "
            f"L {cx:.2f} {y:.2f} "
            f"A {r_x:.2f} {r_y:.2f} 0 0 1 {cx:.2f} {y + h:.2f} "
            f"L {x + r_left:.2f} {y + h:.2f} "
            f"A {r_left:.2f} {r_left:.2f} 0 0 1 {x:.2f} {y + h - r_left:.2f} "
            f"L {x:.2f} {y + r_left:.2f} "
            f"A {r_left:.2f} {r_left:.2f} 0 0 1 {x + r_left:.2f} {y:.2f} Z"
        )
    return (
        f"M {x + r_left:.2f} {y:.2f} "
        f"A {r_left:.2f} {r_left:.2f} 0 0 0 {x:.2f} {y + r_left:.2f} "
        f"L {x:.2f} {y + h - r_left:.2f} "
        f"A {r_left:.2f} {r_left:.2f} 0 0 0 {x + r_left:.2f} {y + h:.2f} "
        f"L {cx:.2f} {y + h:.2f} "
        f"A {r_x:.2f} {r_y:.2f} 0 0 0 {cx:.2f} {y:.2f} "
        f"L {x + r_left:.2f} {y:.2f} Z"
    )


def build_d_path(
    x: float,
    y: float,
    w: float,
    h: float,
    stroke: float,
    r_left: float = 52.0,
    inner_r_left: float = 22.0,
) -> str:
    outer = rounded_d_shape(x, y, w, h, r_left, ccw=False)
    inner = rounded_d_shape(
        x + stroke,
        y + stroke * 0.96,
        w - stroke * 1.98,
        h - stroke * 1.92,
        inner_r_left,
        ccw=True,
    )
    return f"{outer} {inner}"


def build_b_path(
    x: float,
    y: float,
    w: float,
    h: float,
    stroke: float,
    r_left: float = 52.0,
    inner_r_left: float = 18.0,
    top_frac: float = 0.478,
    top_inset: float = 16.0,
    mid_stroke_ratio: float = 0.82,
    waist_fillet: float = 10.0,
) -> str:
    """Exact two-circle geometric B with a soft waist fillet and CCW inner counters."""
    mid_s = stroke * mid_stroke_ratio
    wy = y + h * top_frac

    y1_top = y
    y1_bot = wy + mid_s / 2.0
    r1 = (y1_bot - y1_top) / 2.0
    cy1 = (y1_top + y1_bot) / 2.0
    w1 = w - top_inset
    cx1 = x + w1 - r1

    y2_top = wy - mid_s / 2.0
    y2_bot = y + h
    r2 = (y2_bot - y2_top) / 2.0
    cy2 = (y2_top + y2_bot) / 2.0
    w2 = w
    cx2 = x + w2 - r2

    dx, dy = cx2 - cx1, cy2 - cy1
    d = math.hypot(dx, dy)
    a = (r1 * r1 - r2 * r2 + d * d) / (2.0 * d)
    h_chord = math.sqrt(max(r1 * r1 - a * a, 0.0))
    mx, my = cx1 + a * dx / d, cy1 + a * dy / d
    ix_a, iy_a = mx + h_chord * dy / d, my - h_chord * dx / d
    ix_b, iy_b = mx - h_chord * dy / d, my + h_chord * dx / d
    nx, ny = (ix_a, iy_a) if ix_a >= ix_b else (ix_b, iy_b)

    ang1 = math.atan2(ny - cy1, nx - cx1)
    ang2 = math.atan2(ny - cy2, nx - cx2)
    da1, da2 = waist_fillet / r1, waist_fillet / r2
    p1x, p1y = cx1 + r1 * math.cos(ang1 - da1), cy1 + r1 * math.sin(ang1 - da1)
    p2x, p2y = cx2 + r2 * math.cos(ang2 + da2), cy2 + r2 * math.sin(ang2 + da2)

    outer = (
        f"M {x + r_left:.2f} {y:.2f} "
        f"L {cx1:.2f} {y:.2f} "
        f"A {r1:.2f} {r1:.2f} 0 0 1 {p1x:.2f} {p1y:.2f} "
        f"Q {nx:.2f} {ny:.2f} {p2x:.2f} {p2y:.2f} "
        f"A {r2:.2f} {r2:.2f} 0 0 1 {cx2:.2f} {y + h:.2f} "
        f"L {x + r_left:.2f} {y + h:.2f} "
        f"A {r_left:.2f} {r_left:.2f} 0 0 1 {x:.2f} {y + h - r_left:.2f} "
        f"L {x:.2f} {y + r_left:.2f} "
        f"A {r_left:.2f} {r_left:.2f} 0 0 1 {x + r_left:.2f} {y:.2f} Z"
    )

    ui_top = y + stroke * 0.90
    ui_bot = wy - mid_s / 2.0
    ui_h = ui_bot - ui_top
    ui_x = x + stroke
    ui_w = (x + w1 - stroke * 0.90) - ui_x
    upper_in = rounded_d_shape(ui_x, ui_top, ui_w, ui_h, min(inner_r_left, ui_h * 0.36), ccw=True)

    li_top = wy + mid_s / 2.0
    li_bot = y + h - stroke * 0.90
    li_h = li_bot - li_top
    li_x = x + stroke
    li_w = (x + w2 - stroke * 0.90) - li_x
    lower_in = rounded_d_shape(li_x, li_top, li_w, li_h, min(inner_r_left, li_h * 0.36), ccw=True)

    return f"{outer} {upper_in} {lower_in}"


def build_desktop_svg(d_path: str, b_path: str, with_outer_shadow: bool = True) -> str:
    squircle = build_squircle_path(half=412.0)
    outer_wrap_open = '  <g filter="url(#tile-shadow)">\n' if with_outer_shadow else ""
    outer_wrap_close = "  </g>\n" if with_outer_shadow else ""
    shadow_def = (
        '    <filter id="tile-shadow" x="-10%" y="-10%" width="120%" height="125%">\n'
        '      <feDropShadow dx="0" dy="10" stdDeviation="12" flood-color="#151042" flood-opacity="0.22"/>\n'
        "    </filter>\n"
        if with_outer_shadow
        else ""
    )
    return (
        '<svg xmlns="http://www.w3.org/2000/svg" width="1024" height="1024" viewBox="0 0 1024 1024">\n'
        '  <!-- DeepBot modern 2D "DB" app icon vector source: 824px n=5 superellipse tile with sky-cobalt to DeepBot violet micro-gradient and exact geometric DB monogram. Re-render PNGs and Android drawables via scripts/render-app-icon.py. -->\n'
        "  <defs>\n"
        f"{shadow_def}"
        '    <filter id="mark-shadow" x="-10%" y="-10%" width="120%" height="130%">\n'
        '      <feDropShadow dx="0" dy="8" stdDeviation="10" flood-color="#1B1266" flood-opacity="0.20"/>\n'
        "    </filter>\n"
        '    <linearGradient id="tile-bg" x1="14%" y1="6%" x2="86%" y2="94%">\n'
        f'      <stop offset="0%" stop-color="{BG_START}"/>\n'
        f'      <stop offset="50%" stop-color="{BG_MID}"/>\n'
        f'      <stop offset="100%" stop-color="{BG_END}"/>\n'
        "    </linearGradient>\n"
        '    <linearGradient id="tile-rim" x1="50%" y1="0%" x2="50%" y2="100%">\n'
        '      <stop offset="0%" stop-color="#FFFFFF" stop-opacity="0.34"/>\n'
        '      <stop offset="45%" stop-color="#FFFFFF" stop-opacity="0.08"/>\n'
        '      <stop offset="100%" stop-color="#FFFFFF" stop-opacity="0.04"/>\n'
        "    </linearGradient>\n"
        '    <clipPath id="tile-clip">\n'
        f'      <path d="{squircle}"/>\n'
        "    </clipPath>\n"
        "  </defs>\n"
        f"{outer_wrap_open}"
        '    <g clip-path="url(#tile-clip)">\n'
        '      <rect x="96" y="96" width="832" height="832" fill="url(#tile-bg)"/>\n'
        f'      <path d="{squircle}" fill="none" stroke="url(#tile-rim)" stroke-width="6"/>\n'
        '      <g filter="url(#mark-shadow)">\n'
        f'        <path d="{d_path}" fill="#FFFFFF" fill-rule="evenodd"/>\n'
        f'        <path d="{b_path}" fill="#FFFFFF" fill-rule="evenodd"/>\n'
        "      </g>\n"
        "    </g>\n"
        f"{outer_wrap_close}"
        "</svg>\n"
    )


def build_android_background_xml() -> str:
    return (
        '<?xml version="1.0" encoding="utf-8"?>\n'
        '<!-- Adaptive icon background: sky-cobalt to DeepBot violet micro-gradient matching apps/desktop/assets/deepbot-macos.svg. -->\n'
        '<shape xmlns:android="http://schemas.android.com/apk/res/android" android:shape="rectangle">\n'
        "  <gradient\n"
        '      android:type="linear"\n'
        '      android:angle="315"\n'
        f'      android:startColor="{BG_START}"\n'
        f'      android:centerColor="{BG_MID}"\n'
        f'      android:endColor="{BG_END}"/>\n'
        "</shape>\n"
    )


def build_android_foreground_xml(d_path: str, b_path: str) -> str:
    # Map the 824px desktop tile ([100..924]) directly onto the 72dp visible viewport ([18..90]) of 108dp.
    # Scale = 72 / 824 = 0.08737864, Translate = 18 - 100 * scale = 9.262136.
    # Outer DB corners stay within radius 31.1dp < 33dp Android circular safe zone.
    scale = 72.0 / 824.0
    tx = 18.0 - 100.0 * scale
    ty = 18.0 - 100.0 * scale
    return (
        '<?xml version="1.0" encoding="utf-8"?>\n'
        '<!-- Adaptive icon foreground: modern 2D geometric "DB" monogram mapped cleanly inside the 66dp safe circle of 108dp. -->\n'
        '<vector xmlns:android="http://schemas.android.com/apk/res/android"\n'
        '    android:width="108dp" android:height="108dp" android:viewportWidth="108" android:viewportHeight="108">\n'
        f'  <group android:translateX="{tx:.4f}" android:translateY="{ty:.4f}" android:scaleX="{scale:.6f}" android:scaleY="{scale:.6f}">\n'
        "    <!-- Subtle grounding shadow under the white DB monogram -->\n"
        '    <group android:translateY="10">\n'
        f'      <path android:fillColor="#261B1266" android:fillType="evenOdd" android:pathData="{d_path}"/>\n'
        f'      <path android:fillColor="#261B1266" android:fillType="evenOdd" android:pathData="{b_path}"/>\n'
        "    </group>\n"
        f'    <path android:fillColor="#FFFFFFFF" android:fillType="evenOdd" android:pathData="{d_path}"/>\n'
        f'    <path android:fillColor="#FFFFFFFF" android:fillType="evenOdd" android:pathData="{b_path}"/>\n'
        "  </group>\n"
        "</vector>\n"
    )


def build_android_monochrome_xml(d_path: str, b_path: str) -> str:
    scale = 72.0 / 824.0
    tx = 18.0 - 100.0 * scale
    ty = 18.0 - 100.0 * scale
    return (
        '<?xml version="1.0" encoding="utf-8"?>\n'
        '<!-- Themed (monochrome) icon: geometric "DB" monogram matching deepbot_foreground. -->\n'
        '<vector xmlns:android="http://schemas.android.com/apk/res/android"\n'
        '    android:width="108dp" android:height="108dp" android:viewportWidth="108" android:viewportHeight="108">\n'
        f'  <group android:translateX="{tx:.4f}" android:translateY="{ty:.4f}" android:scaleX="{scale:.6f}" android:scaleY="{scale:.6f}">\n'
        f'    <path android:fillColor="#FF000000" android:fillType="evenOdd" android:pathData="{d_path}"/>\n'
        f'    <path android:fillColor="#FF000000" android:fillType="evenOdd" android:pathData="{b_path}"/>\n'
        "  </group>\n"
        "</vector>\n"
    )


def rasterize_svg(svg_text: str, tmp_dir: Path, name: str, size: int) -> Image.Image:
    svg_path = tmp_dir / f"{name}.svg"
    png_path = tmp_dir / f"{name}.png"
    scaled_svg = svg_text.replace('width="1024" height="1024"', f'width="{size}" height="{size}"', 1)
    svg_path.write_text(scaled_svg, encoding="utf-8")

    chrome = shutil.which("google-chrome") or shutil.which("chromium") or shutil.which("chromium-browser")
    if chrome:
        subprocess.run(
            [
                chrome,
                "--headless=new",
                "--disable-gpu",
                "--hide-scrollbars",
                "--default-background-color=00000000",
                f"--window-size={size},{size}",
                f"--screenshot={png_path}",
                f"file://{svg_path}",
            ],
            check=True,
            stdout=subprocess.DEVNULL,
            stderr=subprocess.DEVNULL,
        )
        return Image.open(png_path).convert("RGBA")

    cairosvg = shutil.which("cairosvg")
    if cairosvg:
        subprocess.run([cairosvg, str(svg_path), "-o", str(png_path), "-W", str(size), "-H", str(size)], check=True)
        return Image.open(png_path).convert("RGBA")

    raise RuntimeError("No SVG rasterizer found: install google-chrome/chromium or cairosvg")


def main() -> None:
    # Optically centered plump geometric "DB" inside the 824px squircle tile [100..924]:
    # D: x=212..496 (w=284, h=368), gap=36, B: x=532..820 (w=288, h=368), y=328..696 (center y=512).
    d_path = build_d_path(212.0, 328.0, 284.0, 368.0, stroke=80.0, r_left=52.0, inner_r_left=22.0)
    b_path = build_b_path(
        532.0,
        328.0,
        288.0,
        368.0,
        stroke=80.0,
        r_left=52.0,
        inner_r_left=18.0,
        top_frac=0.478,
        top_inset=16.0,
        mid_stroke_ratio=0.82,
        waist_fillet=10.0,
    )

    desktop_svg = build_desktop_svg(d_path, b_path, with_outer_shadow=True)
    tile_only_svg = build_desktop_svg(d_path, b_path, with_outer_shadow=False)

    svg_path = REPO_ROOT / "apps/desktop/assets/deepbot-macos.svg"
    mac_path = REPO_ROOT / "apps/desktop/assets/deepbot-macos.png"
    linux_path = REPO_ROOT / "apps/desktop/assets/deepbot.png"
    android_png_path = REPO_ROOT / "apps/mobile/android-host/res/drawable/deepbot.png"
    android_bg_path = REPO_ROOT / "apps/mobile/android-host/res/drawable/deepbot_background.xml"
    android_fg_path = REPO_ROOT / "apps/mobile/android-host/res/drawable/deepbot_foreground.xml"
    android_mono_path = REPO_ROOT / "apps/mobile/android-host/res/drawable/deepbot_monochrome.xml"

    svg_path.write_text(desktop_svg, encoding="utf-8")
    android_bg_path.write_text(build_android_background_xml(), encoding="utf-8")
    android_fg_path.write_text(build_android_foreground_xml(d_path, b_path), encoding="utf-8")
    android_mono_path.write_text(build_android_monochrome_xml(d_path, b_path), encoding="utf-8")

    # Supersample at 2048x2048 then downsample via Lanczos for razor-clean edges at every size.
    supersample = 2048
    with tempfile.TemporaryDirectory(prefix="deepbot-icon-") as td:
        tmp = Path(td)
        desktop_hi = rasterize_svg(desktop_svg, tmp, "desktop", supersample)
        tile_hi = rasterize_svg(tile_only_svg, tmp, "android-tile", supersample)

    desktop_1024 = desktop_hi.resize((1024, 1024), Image.LANCZOS)
    desktop_1024.save(mac_path, optimize=True)
    desktop_1024.save(linux_path, optimize=True)

    # Legacy Android 192x192 icon: tightly cropped around the 824px squircle tile (matching existing framing).
    margin = int(round(94 * (supersample / 1024.0)))
    android_192 = tile_hi.crop((margin, margin, supersample - margin, supersample - margin)).resize(
        (192, 192), Image.LANCZOS
    )
    android_192.save(android_png_path, optimize=True)

    for p in (svg_path, mac_path, linux_path, android_png_path, android_bg_path, android_fg_path, android_mono_path):
        print(f"Generated {p.relative_to(REPO_ROOT)} ({p.stat().st_size} bytes)")


if __name__ == "__main__":
    main()
