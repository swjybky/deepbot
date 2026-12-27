#!/usr/bin/env python3
"""
Render DeepBot's modern 2D fused "DB" tangent-ribbon monogram app icon assets
from a single geometric source of truth.

Design:
  D's semicircular centerline arc (R=176) meets B's vertical spine at exact G1
  tangency (518, 512), forming a continuous woven 2D silk-ribbon DB ligature
  where B's bowl radius is exactly R/2 (88) on a 2:1 modular ratio.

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

# Palette: fresh sky-cobalt to electric indigo and signature DeepBot violet
BG_START = "#4792FF"
BG_MID = "#5952FA"
BG_END = "#6F35F2"
GLOW_COLOR = "#A3D8FF"

# Exact tangent-fused ribbon geometry inside the 824px squircle tile [100..924]:
# Outer horizontal span: [257-41=216 .. 679+88+41=808] -> exact midpoint 512.0
# Outer vertical span:   [336-41=295 .. 688+41=729]    -> exact midpoint 512.0
# Max corner radius from center: 340.0px -> 29.71dp inside Android's 33dp safe circle.
STROKE_W = 82.0
X_D = 257.0
CX_D = 342.0
R_D = 176.0
X_B = CX_D + R_D  # 518.0 (exact G1 vertical tangency between D arc and B spine)
Y_TOP = 336.0
Y_MID = 512.0
Y_BOT = 688.0
R_B = R_D / 2.0   # 88.0 (exact 2:1 modular ratio)
CX_B1 = 656.0     # B upper bowl center-x
CX_B2 = 679.0     # B lower bowl center-x
R_CORNER = 28.0


def build_squircle_path(
    cx: float = 512.0,
    cy: float = 512.0,
    half: float = 412.0,
    n: float = 5.0,
    steps: int = 240,
) -> str:
    pts = []
    for i in range(steps):
        th = 2.0 * math.pi * i / steps
        c, s = math.cos(th), math.sin(th)
        x = cx + half * math.copysign(abs(c) ** (2.0 / n), c)
        y = cy + half * math.copysign(abs(s) ** (2.0 / n), s)
        pts.append(f"{x:.1f} {y:.1f}")
    return "M" + "L".join(pts) + "Z"


def build_ribbon_paths() -> tuple[str, str, str]:
    """Return (under_ribbon, over_ribbon, crease_segment) centerline SVG paths.

    - under_ribbon: D left spine -> D bottom -> D lower-right quarter-arc -> exact G1
      tangent up B's upper spine -> B upper bowl -> central waist.
    - over_ribbon: D left spine -> D top -> D upper-right quarter-arc -> exact G1
      tangent straight down B's lower spine -> B lower bowl -> central waist.
    - crease_segment: short segment strictly along under_ribbon beneath the central
      tangent weave for Android VectorDrawable (which has no SVG drop-shadow filter).
    """
    under_ribbon = (
        f"M {X_D:.1f} {Y_MID:.1f} "
        f"L {X_D:.1f} {Y_BOT - R_CORNER:.1f} "
        f"Q {X_D:.1f} {Y_BOT:.1f} {X_D + R_CORNER:.1f} {Y_BOT:.1f} "
        f"L {CX_D:.1f} {Y_BOT:.1f} "
        f"A {R_D:.1f} {R_D:.1f} 0 0 0 {X_B:.1f} {Y_MID:.1f} "
        f"L {X_B:.1f} {Y_TOP + R_CORNER:.1f} "
        f"Q {X_B:.1f} {Y_TOP:.1f} {X_B + R_CORNER:.1f} {Y_TOP:.1f} "
        f"L {CX_B1:.1f} {Y_TOP:.1f} "
        f"A {R_B:.1f} {R_B:.1f} 0 0 1 {CX_B1:.1f} {Y_MID:.1f} "
        f"L {X_B:.1f} {Y_MID:.1f}"
    )

    over_ribbon = (
        f"M {X_D:.1f} {Y_BOT - R_CORNER:.1f} "
        f"L {X_D:.1f} {Y_TOP + R_CORNER:.1f} "
        f"Q {X_D:.1f} {Y_TOP:.1f} {X_D + R_CORNER:.1f} {Y_TOP:.1f} "
        f"L {CX_D:.1f} {Y_TOP:.1f} "
        f"A {R_D:.1f} {R_D:.1f} 0 0 1 {X_B:.1f} {Y_MID:.1f} "
        f"L {X_B:.1f} {Y_BOT - R_CORNER:.1f} "
        f"Q {X_B:.1f} {Y_BOT:.1f} {X_B + R_CORNER:.1f} {Y_BOT:.1f} "
        f"L {CX_B2:.1f} {Y_BOT:.1f} "
        f"A {R_B:.1f} {R_B:.1f} 0 0 0 {CX_B2:.1f} {Y_MID:.1f} "
        f"L {X_B:.1f} {Y_MID:.1f}"
    )

    # Short subtle shaded tuck along under_ribbon centered around (X_B, Y_MID):
    # Starts 28 deg down D's lower-right arc and rises 52px up B's upper spine.
    ang = math.radians(28.0)
    sx = CX_D + R_D * math.cos(ang)
    sy = Y_MID + R_D * math.sin(ang)
    crease_segment = (
        f"M {sx:.1f} {sy:.1f} "
        f"A {R_D:.1f} {R_D:.1f} 0 0 0 {X_B:.1f} {Y_MID:.1f} "
        f"L {X_B:.1f} {Y_MID - 56.0:.1f}"
    )
    return under_ribbon, over_ribbon, crease_segment


def build_desktop_svg(under_ribbon: str, over_ribbon: str, with_outer_shadow: bool = True) -> str:
    squircle = build_squircle_path(half=412.0)
    outer_wrap_open = '  <g filter="url(#tile-shadow)">\n' if with_outer_shadow else ""
    outer_wrap_close = "  </g>\n" if with_outer_shadow else ""
    shadow_def = (
        '    <filter id="tile-shadow" x="-10%" y="-10%" width="120%" height="125%">\n'
        '      <feDropShadow dx="0" dy="10" stdDeviation="12" flood-color="#120E3A" flood-opacity="0.24"/>\n'
        "    </filter>\n"
        if with_outer_shadow
        else ""
    )
    return (
        '<svg xmlns="http://www.w3.org/2000/svg" width="1024" height="1024" viewBox="0 0 1024 1024">\n'
        '  <!-- DeepBot modern 2D fused "DB" tangent-ribbon app icon vector source: 824px n=5 superellipse tile with sky-cobalt to DeepBot violet gradient and continuous G1-tangent woven DB ligature. Re-render PNGs and Android drawables via scripts/render-app-icon.py. -->\n'
        "  <defs>\n"
        f"{shadow_def}"
        '    <filter id="mark-shadow" x="-15%" y="-15%" width="130%" height="135%">\n'
        '      <feDropShadow dx="0" dy="10" stdDeviation="12" flood-color="#130C52" flood-opacity="0.24"/>\n'
        "    </filter>\n"
        '    <filter id="fold-shadow" x="-30%" y="-30%" width="160%" height="160%">\n'
        '      <feDropShadow dx="0" dy="8" stdDeviation="12" flood-color="#1A116E" flood-opacity="0.38"/>\n'
        "    </filter>\n"
        '    <linearGradient id="tile-bg" x1="12%" y1="6%" x2="88%" y2="94%">\n'
        f'      <stop offset="0%" stop-color="{BG_START}"/>\n'
        f'      <stop offset="50%" stop-color="{BG_MID}"/>\n'
        f'      <stop offset="100%" stop-color="{BG_END}"/>\n'
        "    </linearGradient>\n"
        '    <radialGradient id="tile-glow" cx="24%" cy="18%" r="64%">\n'
        f'      <stop offset="0%" stop-color="{GLOW_COLOR}" stop-opacity="0.30"/>\n'
        f'      <stop offset="55%" stop-color="{GLOW_COLOR}" stop-opacity="0.06"/>\n'
        f'      <stop offset="100%" stop-color="{GLOW_COLOR}" stop-opacity="0"/>\n'
        "    </radialGradient>\n"
        '    <linearGradient id="tile-rim" x1="50%" y1="0%" x2="50%" y2="100%">\n'
        '      <stop offset="0%" stop-color="#FFFFFF" stop-opacity="0.38"/>\n'
        '      <stop offset="48%" stop-color="#FFFFFF" stop-opacity="0.09"/>\n'
        '      <stop offset="100%" stop-color="#FFFFFF" stop-opacity="0.05"/>\n'
        "    </linearGradient>\n"
        f'    <linearGradient id="ribbon-under" x1="{X_D + 52:.0f}" y1="{Y_BOT:.0f}" x2="{CX_B1 + R_B:.0f}" y2="{Y_TOP:.0f}" gradientUnits="userSpaceOnUse">\n'
        '      <stop offset="0%" stop-color="#FFFFFF"/>\n'
        '      <stop offset="14%" stop-color="#FAFCFF"/>\n'
        '      <stop offset="44%" stop-color="#C2DAFF"/>\n'
        '      <stop offset="74%" stop-color="#DBE9FF"/>\n'
        '      <stop offset="100%" stop-color="#F2F7FF"/>\n'
        "    </linearGradient>\n"
        f'    <linearGradient id="ribbon-over" x1="{X_D:.0f}" y1="{Y_TOP:.0f}" x2="{CX_B2 + R_B:.0f}" y2="{Y_BOT:.0f}" gradientUnits="userSpaceOnUse">\n'
        '      <stop offset="0%" stop-color="#FFFFFF"/>\n'
        '      <stop offset="68%" stop-color="#FFFFFF"/>\n'
        '      <stop offset="100%" stop-color="#F3F7FF"/>\n'
        "    </linearGradient>\n"
        '    <clipPath id="tile-clip">\n'
        f'      <path d="{squircle}"/>\n'
        "    </clipPath>\n"
        '    <clipPath id="nexus-clip">\n'
        f'      <circle cx="{X_B:.1f}" cy="{Y_MID:.1f}" r="144"/>\n'
        "    </clipPath>\n"
        '    <!-- Confine the fold shadow strictly to the under-ribbon surface so inner counters stay razor clean -->\n'
        '    <mask id="under-ribbon-mask">\n'
        '      <rect x="0" y="0" width="1024" height="1024" fill="#000000"/>\n'
        f'      <path d="{under_ribbon}" fill="none" stroke="#FFFFFF" stroke-width="{STROKE_W:.1f}" stroke-linecap="round" stroke-linejoin="round"/>\n'
        "    </mask>\n"
        "  </defs>\n"
        f"{outer_wrap_open}"
        '    <g clip-path="url(#tile-clip)">\n'
        '      <rect x="96" y="96" width="832" height="832" fill="url(#tile-bg)"/>\n'
        '      <rect x="96" y="96" width="832" height="832" fill="url(#tile-glow)"/>\n'
        f'      <path d="{squircle}" fill="none" stroke="url(#tile-rim)" stroke-width="6"/>\n'
        '      <g filter="url(#mark-shadow)">\n'
        f'        <path d="{under_ribbon}" fill="none" stroke="url(#ribbon-under)" stroke-width="{STROKE_W:.1f}" stroke-linecap="round" stroke-linejoin="round"/>\n'
        '        <g mask="url(#under-ribbon-mask)">\n'
        '          <g clip-path="url(#nexus-clip)" filter="url(#fold-shadow)">\n'
        f'            <path d="{over_ribbon}" fill="none" stroke="#FFFFFF" stroke-width="{STROKE_W:.1f}" stroke-linecap="round" stroke-linejoin="round"/>\n'
        "          </g>\n"
        "        </g>\n"
        f'        <path d="{over_ribbon}" fill="none" stroke="url(#ribbon-over)" stroke-width="{STROKE_W:.1f}" stroke-linecap="round" stroke-linejoin="round"/>\n'
        "      </g>\n"
        "    </g>\n"
        f"{outer_wrap_close}"
        "</svg>\n"
    )


def build_android_background_xml() -> str:
    return (
        '<?xml version="1.0" encoding="utf-8"?>\n'
        '<!-- Adaptive icon background: sky-cobalt to DeepBot violet gradient matching apps/desktop/assets/deepbot-macos.svg. -->\n'
        '<shape xmlns:android="http://schemas.android.com/apk/res/android" android:shape="rectangle">\n'
        "  <gradient\n"
        '      android:type="linear"\n'
        '      android:angle="315"\n'
        f'      android:startColor="{BG_START}"\n'
        f'      android:centerColor="{BG_MID}"\n'
        f'      android:endColor="{BG_END}"/>\n'
        "</shape>\n"
    )


def build_android_foreground_xml(under_ribbon: str, over_ribbon: str, crease_segment: str) -> str:
    # Map the 824px desktop tile ([100..924]) directly onto the 72dp visible viewport ([18..90]) of 108dp.
    # Scale = 72 / 824 = 0.08737864, Translate = 18 - 100 * scale = 9.262136.
    # Farthest monogram corner stays at radius 29.71dp < 33dp Android circular safe zone.
    scale = 72.0 / 824.0
    tx = 18.0 - 100.0 * scale
    ty = 18.0 - 100.0 * scale
    return (
        '<?xml version="1.0" encoding="utf-8"?>\n'
        '<!-- Adaptive icon foreground: modern 2D fused "DB" tangent-ribbon monogram mapped cleanly inside the 66dp safe circle of 108dp. -->\n'
        '<vector xmlns:android="http://schemas.android.com/apk/res/android"\n'
        '    xmlns:aapt="http://schemas.android.com/aapt"\n'
        '    android:width="108dp" android:height="108dp" android:viewportWidth="108" android:viewportHeight="108">\n'
        f'  <group android:translateX="{tx:.4f}" android:translateY="{ty:.4f}" android:scaleX="{scale:.6f}" android:scaleY="{scale:.6f}">\n'
        "    <!-- Subtle grounding shadow under the fused DB ribbon -->\n"
        '    <group android:translateY="10">\n'
        f'      <path android:strokeColor="#261A116E" android:strokeWidth="{STROKE_W:.1f}" android:strokeLineCap="round" android:strokeLineJoin="round" android:pathData="{under_ribbon}"/>\n'
        f'      <path android:strokeColor="#261A116E" android:strokeWidth="{STROKE_W:.1f}" android:strokeLineCap="round" android:strokeLineJoin="round" android:pathData="{over_ribbon}"/>\n'
        "    </group>\n"
        "    <!-- Continuous under-ribbon (D lower arc -> tangent up B upper bowl) -->\n"
        f'    <path android:strokeWidth="{STROKE_W:.1f}" android:strokeLineCap="round" android:strokeLineJoin="round" android:pathData="{under_ribbon}">\n'
        '      <aapt:attr name="android:strokeColor">\n'
        f'        <gradient android:type="linear" android:startX="{X_D + 52:.0f}" android:startY="{Y_BOT:.0f}" android:endX="{CX_B1 + R_B:.0f}" android:endY="{Y_TOP:.0f}">\n'
        '          <item android:offset="0.0" android:color="#FFFFFFFF"/>\n'
        '          <item android:offset="0.14" android:color="#FFFAFCFF"/>\n'
        '          <item android:offset="0.44" android:color="#FFC2DAFF"/>\n'
        '          <item android:offset="0.74" android:color="#FFDBE9FF"/>\n'
        '          <item android:offset="1.0" android:color="#FFF2F7FF"/>\n'
        "        </gradient>\n"
        "      </aapt:attr>\n"
        "    </path>\n"
        "    <!-- Subtle woven crease shading right beneath the central tangent crossing -->\n"
        f'    <path android:strokeColor="#281A116E" android:strokeWidth="{STROKE_W:.1f}" android:strokeLineCap="butt" android:strokeLineJoin="round" android:pathData="{crease_segment}"/>\n'
        "    <!-- Foreground S-ribbon (D spine -> D upper arc -> tangent straight down B lower bowl) -->\n"
        f'    <path android:strokeColor="#FFFFFFFF" android:strokeWidth="{STROKE_W:.1f}" android:strokeLineCap="round" android:strokeLineJoin="round" android:pathData="{over_ribbon}"/>\n'
        "  </group>\n"
        "</vector>\n"
    )


def build_android_monochrome_xml(under_ribbon: str, over_ribbon: str) -> str:
    scale = 72.0 / 824.0
    tx = 18.0 - 100.0 * scale
    ty = 18.0 - 100.0 * scale
    return (
        '<?xml version="1.0" encoding="utf-8"?>\n'
        '<!-- Themed (monochrome) icon: fused "DB" tangent-ribbon monogram matching deepbot_foreground. -->\n'
        '<vector xmlns:android="http://schemas.android.com/apk/res/android"\n'
        '    android:width="108dp" android:height="108dp" android:viewportWidth="108" android:viewportHeight="108">\n'
        f'  <group android:translateX="{tx:.4f}" android:translateY="{ty:.4f}" android:scaleX="{scale:.6f}" android:scaleY="{scale:.6f}">\n'
        f'    <path android:strokeColor="#FF000000" android:strokeWidth="{STROKE_W:.1f}" android:strokeLineCap="round" android:strokeLineJoin="round" android:pathData="{under_ribbon}"/>\n'
        f'    <path android:strokeColor="#FF000000" android:strokeWidth="{STROKE_W:.1f}" android:strokeLineCap="round" android:strokeLineJoin="round" android:pathData="{over_ribbon}"/>\n'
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
    under_ribbon, over_ribbon, crease_segment = build_ribbon_paths()

    desktop_svg = build_desktop_svg(under_ribbon, over_ribbon, with_outer_shadow=True)
    tile_only_svg = build_desktop_svg(under_ribbon, over_ribbon, with_outer_shadow=False)

    svg_path = REPO_ROOT / "apps/desktop/assets/deepbot-macos.svg"
    mac_path = REPO_ROOT / "apps/desktop/assets/deepbot-macos.png"
    linux_path = REPO_ROOT / "apps/desktop/assets/deepbot.png"
    android_png_path = REPO_ROOT / "apps/mobile/android-host/res/drawable/deepbot.png"
    android_bg_path = REPO_ROOT / "apps/mobile/android-host/res/drawable/deepbot_background.xml"
    android_fg_path = REPO_ROOT / "apps/mobile/android-host/res/drawable/deepbot_foreground.xml"
    android_mono_path = REPO_ROOT / "apps/mobile/android-host/res/drawable/deepbot_monochrome.xml"

    svg_path.write_text(desktop_svg, encoding="utf-8")
    android_bg_path.write_text(build_android_background_xml(), encoding="utf-8")
    android_fg_path.write_text(build_android_foreground_xml(under_ribbon, over_ribbon, crease_segment), encoding="utf-8")
    android_mono_path.write_text(build_android_monochrome_xml(under_ribbon, over_ribbon), encoding="utf-8")

    # Supersample at 2048x2048 then downsample via Lanczos for razor-clean edges at every size.
    supersample = 2048
    with tempfile.TemporaryDirectory(prefix="deepbot-icon-") as td:
        tmp = Path(td)
        desktop_hi = rasterize_svg(desktop_svg, tmp, "desktop", supersample)
        tile_hi = rasterize_svg(tile_only_svg, tmp, "android-tile", supersample)

    desktop_1024 = desktop_hi.resize((1024, 1024), Image.LANCZOS)
    desktop_1024.save(mac_path, optimize=True)
    desktop_1024.save(linux_path, optimize=True)

    # Legacy Android 192x192 icon: tightly cropped around the 824px squircle tile.
    margin = int(round(94 * (supersample / 1024.0)))
    android_192 = tile_hi.crop((margin, margin, supersample - margin, supersample - margin)).resize(
        (192, 192), Image.LANCZOS
    )
    android_192.save(android_png_path, optimize=True)

    for p in (svg_path, mac_path, linux_path, android_png_path, android_bg_path, android_fg_path, android_mono_path):
        print(f"Generated {p.relative_to(REPO_ROOT)} ({p.stat().st_size} bytes)")


if __name__ == "__main__":
    main()
