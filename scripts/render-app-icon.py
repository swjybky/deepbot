#!/usr/bin/env python3
"""
Render DeepBot's 3D anime app icons from the exact peeking-shark capsule-eye geometry.

Outputs:
  - apps/desktop/assets/deepbot-macos.png  (1024x1024, macOS 824px n=5 superellipse tile)
  - apps/desktop/assets/deepbot.png        (1024x1024, Linux/Windows unified desktop icon)
  - apps/mobile/android-host/res/drawable/deepbot.png (192x192, legacy Android launcher icon)

Requires: python3 with numpy, scipy, Pillow, and google-chrome in PATH.
"""

import math
import subprocess
import tempfile
from pathlib import Path

import numpy as np
from PIL import Image
from scipy.ndimage import distance_transform_edt, gaussian_filter

REPO_ROOT = Path(__file__).resolve().parent.parent

# Exact peeking shark path in [0..100] grid (matches apps/desktop/assets/deepbot-macos.svg)
SHARK_PATH = (
    "M-28.0 132.0 L-28.0 88.0 "
    "C-28.0 70.0 -7.5 59.0 0.0 48.0 "
    "C7.5 37.0 18.0 30.2 32.5 29.5 "
    "C38.5 18.2 49.5 10.6 62.0 9.5 "
    "C65.6 9.2 66.4 11.3 65.3 13.0 "
    "C62.5 18.1 63.2 24.8 67.5 31.0 "
    "C85.0 34.5 94.5 55.0 91.0 86.0 "
    "C89.5 100.0 86.0 116.0 82.0 132.0 Z"
)


def build_squircle_path(cx=512.0, cy=512.0, half=412.0, n=5.0, steps=280) -> str:
    pts = []
    for i in range(steps):
        th = 2.0 * math.pi * i / steps
        c, s = math.cos(th), math.sin(th)
        x = cx + half * math.copysign(abs(c) ** (2.0 / n), c)
        y = cy + half * math.copysign(abs(s) ** (2.0 / n), s)
        pts.append(f"{x:.2f} {y:.2f}")
    return "M" + "L".join(pts) + "Z"


def rasterize_svg(svg_text: str, tmp_dir: Path, name: str, size: int) -> np.ndarray:
    svg_path = tmp_dir / f"{name}.svg"
    png_path = tmp_dir / f"{name}.png"
    svg_path.write_text(svg_text, encoding="utf-8")
    subprocess.run(
        [
            "google-chrome",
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
    return np.array(Image.open(png_path).convert("RGBA"), dtype=np.float32) / 255.0


def solve_poisson_inflation(mask: np.ndarray, work_size: int = 448, iters: int = 650) -> np.ndarray:
    """Solve -Laplacian(u) = 1 inside mask with u = 0 outside, returning smooth dome height z in [0, 1]."""
    h, w = mask.shape
    mask_pil = Image.fromarray((mask * 255).astype(np.uint8))

    def solve_level(m_bool: np.ndarray, u_init: np.ndarray, n_iter: int, omega: float) -> np.ndarray:
        u = u_init.copy()
        h_step = 1.0 / m_bool.shape[0]
        rhs = (h_step * h_step) * 4.0
        yy, xx = np.indices(m_bool.shape)
        red = ((yy + xx) % 2 == 0) & m_bool
        black = ((yy + xx) % 2 == 1) & m_bool
        for _ in range(n_iter):
            avg = 0.25 * (
                np.roll(u, 1, axis=0)
                + np.roll(u, -1, axis=0)
                + np.roll(u, 1, axis=1)
                + np.roll(u, -1, axis=1)
                + rhs
            )
            u[red] = (1.0 - omega) * u[red] + omega * avg[red]
            avg = 0.25 * (
                np.roll(u, 1, axis=0)
                + np.roll(u, -1, axis=0)
                + np.roll(u, 1, axis=1)
                + np.roll(u, -1, axis=1)
                + rhs
            )
            u[black] = (1.0 - omega) * u[black] + omega * avg[black]
        u[~m_bool] = 0.0
        return u

    u = None
    for sz in (64, 128, 256, work_size):
        m = np.array(mask_pil.resize((sz, sz), Image.BILINEAR), dtype=np.float32) / 255.0
        m_bool = m > 0.5
        if u is None:
            u = solve_level(m_bool, np.zeros((sz, sz), dtype=np.float32), 500, 1.82)
        else:
            u = np.array(Image.fromarray(u).resize((sz, sz), Image.BICUBIC), dtype=np.float32)
            u[~m_bool] = 0.0
            u = solve_level(m_bool, u, 300 if sz < work_size else iters, 1.88 if sz < work_size else 1.92)

    u_full = np.array(Image.fromarray(u).resize((w, h), Image.BICUBIC), dtype=np.float32)
    u_full = gaussian_filter(np.maximum(u_full, 0.0), sigma=8.0)

    # Blend the outer 24px with exact full-res Euclidean distance so silhouette normals are ripple-free.
    d_in = gaussian_filter(distance_transform_edt(mask > 0.5).astype(np.float32), sigma=3.0)
    eb = np.clip(d_in / 24.0, 0.0, 1.0)
    es = eb * eb * (3.0 - 2.0 * eb)
    u_norm = u_full / (float(u_full.max()) + 1e-8)
    d_norm = np.clip(d_in / (h * 0.22), 0.0, 1.0)
    u_clean = gaussian_filter(u_norm * es + d_norm * (1.0 - es) * 0.55, sigma=5.5) * (mask > 0.01)
    u_clean /= float(u_clean.max()) + 1e-8
    return np.power(np.clip(u_clean, 0.0, 1.0), 0.50)


def normalize3(v) -> np.ndarray:
    arr = np.array(v, dtype=np.float32)
    return arr / (np.linalg.norm(arr) + 1e-8)


def eval_capsule_sdf(xx, yy, cx: float, cy: float, rx: float, ry: float, tilt: float):
    dx = xx - cx
    dy = yy - cy
    ct, st = math.cos(-tilt), math.sin(-tilt)
    lx = dx * ct - dy * st
    ly = dx * st + dy * ct
    half_seg = max(ry - rx, 0.0)
    py = np.clip(ly, -half_seg, half_seg)
    dist = np.sqrt(lx * lx + (ly - py) ** 2) - rx
    return dist, lx, ly


def render_scene(S: int = 1536) -> tuple[Image.Image, Image.Image]:
    """Render both the full 1024x1024 macOS/Linux icon and the 192x192 Android legacy icon."""
    with tempfile.TemporaryDirectory(prefix="deepbot-icon-") as td:
        tmp = Path(td)
        squircle = build_squircle_path()
        tile_svg = (
            f'<svg xmlns="http://www.w3.org/2000/svg" width="{S}" height="{S}" viewBox="0 0 1024 1024">'
            f'<path fill="#FFFFFF" d="{squircle}"/></svg>'
        )
        tile_alpha = rasterize_svg(tile_svg, tmp, "tile", S)[:, :, 3]

        # Rasterize the unclipped shark on a 1.5x padded canvas so bottom-left edges inflate naturally.
        pad_s = int(S * 1.5)
        shark_pad_svg = (
            f'<svg xmlns="http://www.w3.org/2000/svg" width="{pad_s}" height="{pad_s}" viewBox="-256 -256 1536 1536">'
            f'<g transform="translate(100 100) scale(8.24)"><path fill="#FFFFFF" d="{SHARK_PATH}"/></g></svg>'
        )
        shark_pad_alpha = rasterize_svg(shark_pad_svg, tmp, "shark", pad_s)[:, :, 3]

    z_pad = solve_poisson_inflation(shark_pad_alpha, work_size=448, iters=650)
    off = S // 4
    shark_alpha = shark_pad_alpha[off : off + S, off : off + S]
    shark_z = z_pad[off : off + S, off : off + S]
    tile_dist = distance_transform_edt(tile_alpha > 0.5).astype(np.float32) / (S / 1024.0)

    yy, xx = np.mgrid[0:S, 0:S].astype(np.float32)
    px = S / 1024.0
    u_x, u_y = xx / S, yy / S

    # 1. Sculpted pearl-white tile with delicate top-left rim light and bottom-right bevel
    t_diag = np.clip(u_x * 0.48 + u_y * 0.72 - 0.08, 0.0, 1.0)
    c_top = np.array([1.000, 1.000, 1.000], dtype=np.float32)
    c_bot = np.array([0.935, 0.928, 0.974], dtype=np.float32)
    tile_rgb = c_top[None, None, :] * (1.0 - t_diag[:, :, None]) + c_bot[None, None, :] * t_diag[:, :, None]

    bevel_t = np.clip(tile_dist / 26.0, 0.0, 1.0)
    bevel_ring = (1.0 - bevel_t) ** 2.2
    dir_tl = np.clip((0.52 - u_x) * 1.1 + (0.52 - u_y) * 1.35, -1.0, 1.0)
    tile_rgb += bevel_ring[:, :, None] * np.maximum(dir_tl, 0.0)[:, :, None] * np.array([0.045, 0.045, 0.045])
    tile_rgb -= bevel_ring[:, :, None] * np.maximum(-dir_tl, 0.0)[:, :, None] * np.array([0.070, 0.068, 0.040])
    tile_rgb -= (np.exp(-tile_dist / 3.5) * 0.055)[:, :, None] * np.array([0.8, 0.85, 0.5])
    tile_rgb = np.clip(tile_rgb, 0.0, 1.0)

    # 2. Violet-tinted 3D contact and cast shadow of the shark onto the white tile
    sx1, sy1 = int(round(20 * px)), int(round(26 * px))
    sh_far = np.roll(np.roll(shark_alpha, sy1, axis=0), sx1, axis=1)
    sh_far[:sy1, :] = 0.0
    sh_far[:, :sx1] = 0.0
    sh_far = gaussian_filter(sh_far, sigma=28.0 * px)

    sx2, sy2 = int(round(7 * px)), int(round(9 * px))
    sh_near = np.roll(np.roll(shark_alpha, sy2, axis=0), sx2, axis=1)
    sh_near[:sy2, :] = 0.0
    sh_near[:, :sx2] = 0.0
    sh_near = gaussian_filter(sh_near, sigma=9.5 * px)

    shadow_tint = np.array([0.24, 0.10, 0.58], dtype=np.float32)
    sh_a = np.clip(sh_far * 0.27 + sh_near * 0.25, 0.0, 0.48)
    tile_rgb = tile_rgb * (1.0 - sh_a[:, :, None]) + shadow_tint[None, None, :] * (sh_a[:, :, None] * 0.46)

    # 3. 3D anime translucent jelly shading on the peeking purple shark
    z_smooth = gaussian_filter(shark_z, sigma=6.0)
    gy, gx = np.gradient(z_smooth * (285.0 * px))
    nx, ny, nz = -gx, -gy, np.ones_like(shark_z)
    norm = np.sqrt(nx * nx + ny * ny + nz * nz) + 1e-8
    nx, ny, nz = nx / norm, ny / norm, nz / norm

    l_key = normalize3([-0.46, -0.60, 0.65])
    l_rim = normalize3([-0.42, -0.78, 0.46])
    view = np.array([0.0, 0.0, 1.0], dtype=np.float32)
    h_key = normalize3(l_key + view)
    h_rim = normalize3(l_rim + view)

    diff_wrap = np.clip((nx * l_key[0] + ny * l_key[1] + nz * l_key[2] + 0.38) / 1.38, 0.0, 1.0)
    diff_anime = diff_wrap * diff_wrap * (3.0 - 2.0 * diff_wrap)
    diff_mix = diff_wrap * 0.55 + diff_anime * 0.45

    ndoth_key = np.clip(nx * h_key[0] + ny * h_key[1] + nz * h_key[2], 0.0, 1.0)
    ndoth_rim = np.clip(nx * h_rim[0] + ny * h_rim[1] + nz * h_rim[2], 0.0, 1.0)
    fresnel = np.power(np.clip(1.0 - nz, 0.0, 1.0), 2.3)

    c_deep = np.array([0.210, 0.052, 0.655], dtype=np.float32)
    c_mid = np.array([0.416, 0.173, 0.941], dtype=np.float32)  # #6A2CF0
    c_lit = np.array([0.565, 0.340, 0.995], dtype=np.float32)
    c_rim = np.array([0.785, 0.630, 1.000], dtype=np.float32)

    low = np.clip(diff_mix * 2.0, 0.0, 1.0)
    high = np.clip((diff_mix - 0.50) * 2.0, 0.0, 1.0)
    shark_rgb = c_deep[None, None, :] * (1.0 - low[:, :, None]) + c_mid[None, None, :] * low[:, :, None]
    shark_rgb = shark_rgb * (1.0 - high[:, :, None] * 0.66) + c_lit[None, None, :] * (high[:, :, None] * 0.66)

    thinness = np.power(np.clip(1.0 - shark_z, 0.0, 1.0), 1.70)
    rim_dir = np.clip((-nx * 0.65 - ny * 0.75) * 0.85 + 0.38, 0.0, 1.0)
    sss = np.clip(thinness * 0.30 + fresnel * rim_dir * 0.52, 0.0, 0.70)
    shark_rgb = shark_rgb * (1.0 - sss[:, :, None]) + c_rim[None, None, :] * sss[:, :, None]

    core = np.power(np.clip(shark_z, 0.0, 1.0), 1.65) * np.clip(0.30 + u_x * 0.45 + u_y * 0.42, 0.0, 1.0)
    shark_rgb = shark_rgb * (1.0 - core[:, :, None] * 0.26) + c_deep[None, None, :] * (core[:, :, None] * 0.26)

    anime_rim = np.power(np.clip(1.0 - nz, 0.0, 1.0), 3.3) * np.clip(-nx * 0.68 - ny * 0.74, 0.0, 1.0)
    anime_rim_crisp = np.clip((anime_rim - 0.06) * 1.45, 0.0, 1.0)
    shark_rgb += anime_rim_crisp[:, :, None] * np.array([0.46, 0.42, 0.56], dtype=np.float32)

    bounce = fresnel * np.clip(nx * 0.68 + ny * 0.72, 0.0, 1.0) * 0.36
    shark_rgb += bounce[:, :, None] * np.array([0.82, 0.72, 1.00], dtype=np.float32)

    spec = (
        np.power(ndoth_key, 26.0) * 0.14
        + np.power(ndoth_key, 115.0) * 0.30
        + np.power(ndoth_rim, 48.0) * np.clip(1.05 - u_y * 1.65, 0.0, 1.0) * 0.25
    )
    shark_rgb += spec[:, :, None] * np.array([0.93, 0.91, 1.00], dtype=np.float32)
    shark_rgb = np.clip(shark_rgb, 0.0, 1.0)

    comp = tile_rgb * (1.0 - shark_alpha[:, :, None]) + shark_rgb * shark_alpha[:, :, None]

    # 4. Exact tilted capsule eyes + 3D anime glossy iris, luminous lower crescent & catchlights
    scale = px * 8.24
    ox, oy = px * 100.0, px * 100.0
    tilt = math.radians(12.02)
    rx = 6.90 * scale
    ry = 11.70 * scale

    for ec_x, ec_y in ((35.30, 59.69), (61.70, 65.31)):
        cx = ox + ec_x * scale
        cy = oy + ec_y * scale
        dist, lx, ly = eval_capsule_sdf(xx, yy, cx, cy, rx, ry, tilt)
        eye_mask = np.clip(0.5 - dist / 1.4, 0.0, 1.0) * shark_alpha

        # Recessed soft eye-socket AO on the purple body
        dist_sh, _, _ = eval_capsule_sdf(xx - 4.0 * px, yy - 6.0 * px, cx, cy, rx, ry, tilt)
        ao_ring = np.exp(-np.maximum(dist_sh, 0.0) / (11.0 * px)) * np.clip(dist_sh / (9.0 * px) + 1.0, 0.0, 1.0)
        ao_col = np.array([0.14, 0.03, 0.42], dtype=np.float32)
        ao_b = ao_ring * 0.28 * shark_alpha * (1.0 - eye_mask)
        comp = comp * (1.0 - ao_b[:, :, None]) + ao_col[None, None, :] * ao_b[:, :, None]

        # 3D domed pearl-white capsule sclera + anime upper-lid cool lavender shadow
        enx = np.clip(lx / (rx + 1e-6), -1.0, 1.0) * 0.52
        eny = np.clip(ly / (ry + 1e-6), -1.0, 1.0) * 0.52
        ct, st = math.cos(tilt), math.sin(tilt)
        wnx = enx * ct - eny * st
        wny = enx * st + eny * ct
        wnz = np.sqrt(np.clip(1.0 - wnx * wnx - wny * wny, 0.20, 1.0))
        e_ndotl = np.clip(wnx * l_key[0] + wny * l_key[1] + wnz * l_key[2], 0.0, 1.0)
        e_ndoth = np.clip(wnx * h_key[0] + wny * h_key[1] + wnz * h_key[2], 0.0, 1.0)

        s_hi = np.array([1.000, 1.000, 1.000], dtype=np.float32)
        s_lo = np.array([0.905, 0.892, 0.972], dtype=np.float32)
        s_t = np.clip(0.35 + e_ndotl * 0.72, 0.0, 1.0)
        eye_rgb = s_lo[None, None, :] * (1.0 - s_t[:, :, None]) + s_hi[None, None, :] * s_t[:, :, None]

        top_norm = np.clip((ly + ry) / (ry * 0.62), 0.0, 1.0)
        lid_shadow = np.power(1.0 - top_norm, 1.8) * 0.16
        lid_tint = np.array([0.52, 0.42, 0.86], dtype=np.float32)
        eye_rgb = eye_rgb * (1.0 - lid_shadow[:, :, None]) + lid_tint[None, None, :] * lid_shadow[:, :, None]

        # Vertical-pill 3D anime iris gazing slightly up-right
        prx = rx * 0.72
        pry = ry * 0.61
        pcx = rx * 0.16
        pcy = -ry * 0.04

        u_i = np.abs((lx - pcx) / prx) ** 2.15 + np.abs((ly - pcy) / pry) ** 2.15
        r_i = np.power(u_i + 1e-12, 1.0 / 2.15)
        iris_px = (r_i - 1.0) * (0.5 * (prx + pry))
        iris_mask = np.clip(0.5 - iris_px / 1.4, 0.0, 1.0)

        iy = np.clip((ly - pcy) / pry, -1.0, 1.0)
        ix = np.clip((lx - pcx) / prx, -1.0, 1.0)

        c_iris_top = np.array([0.075, 0.032, 0.195], dtype=np.float32)
        c_iris_mid = np.array([0.195, 0.088, 0.465], dtype=np.float32)
        c_crescent = np.array([0.650, 0.460, 1.000], dtype=np.float32)
        c_cres_hi = np.array([0.855, 0.765, 1.000], dtype=np.float32)

        t_v = np.clip((iy + 0.35) / 1.35, 0.0, 1.0)
        iris_rgb = c_iris_top[None, None, :] * (1.0 - t_v[:, :, None] * 0.82) + c_iris_mid[None, None, :] * (
            t_v[:, :, None] * 0.82
        )

        # Luminous anime lower crescent arc
        cres_y = np.clip((iy - 0.08) / 0.78, 0.0, 1.0)
        cres_band = (
            np.exp(-((r_i - 0.68) / 0.24) ** 2)
            * np.power(cres_y, 1.40)
            * np.clip(1.0 - np.abs(ix) * 0.40, 0.0, 1.0)
        )
        cres_core = (
            np.exp(-((r_i - 0.71) / 0.13) ** 2)
            * np.power(np.clip((iy - 0.26) / 0.64, 0.0, 1.0), 1.55)
            * np.clip(1.0 - np.abs(ix) * 0.52, 0.0, 1.0)
        )
        iris_rgb = iris_rgb * (1.0 - cres_band[:, :, None] * 0.88) + c_crescent[None, None, :] * (
            cres_band[:, :, None] * 0.88
        )
        iris_rgb = iris_rgb * (1.0 - cres_core[:, :, None] * 0.62) + c_cres_hi[None, None, :] * (
            cres_core[:, :, None] * 0.62
        )

        # Deep inner pupil core for crystal-lens depth
        p_core_r = np.sqrt(((lx - pcx) / (prx * 0.54)) ** 2 + ((ly - (pcy - pry * 0.06)) / (pry * 0.48)) ** 2)
        p_core_mask = np.clip(1.0 - np.clip((p_core_r - 0.72) / 0.32, 0.0, 1.0), 0.0, 1.0)
        c_pupil_core = np.array([0.045, 0.020, 0.125], dtype=np.float32)
        iris_rgb = iris_rgb * (1.0 - p_core_mask[:, :, None] * 0.72) + c_pupil_core[None, None, :] * (
            p_core_mask[:, :, None] * 0.72
        )

        limbal = np.clip((r_i - 0.82) / 0.18, 0.0, 1.0)
        iris_rgb *= 1.0 - limbal[:, :, None] * 0.55

        # Primary crisp tilted anime catchlight (upper-left) + secondary jewel sparkle (lower-right)
        cl1_x = pcx - prx * 0.33
        cl1_y = pcy - pry * 0.35
        cl1_rx = prx * 0.35
        cl1_ry = prx * 0.28
        ca, sa = math.cos(math.radians(22)), math.sin(math.radians(22))
        dx1, dy1 = lx - cl1_x, ly - cl1_y
        rx1 = dx1 * ca - dy1 * sa
        ry1 = dx1 * sa + dy1 * ca
        cl1_d = (np.sqrt((rx1 / cl1_rx) ** 2 + (ry1 / cl1_ry) ** 2) - 1.0) * cl1_ry
        cl1_mask = np.clip(0.5 - cl1_d / 1.25, 0.0, 1.0)

        cl2_x = pcx + prx * 0.34
        cl2_y = pcy + pry * 0.40
        cl2_r = prx * 0.145
        cl2_d = np.sqrt((lx - cl2_x) ** 2 + (ly - cl2_y) ** 2) - cl2_r
        cl2_mask = np.clip(0.5 - cl2_d / 1.15, 0.0, 1.0) * 0.85

        eye_rgb = eye_rgb * (1.0 - iris_mask[:, :, None]) + iris_rgb * iris_mask[:, :, None]
        eye_rgb = eye_rgb * (1.0 - cl1_mask[:, :, None]) + np.array([1.0, 1.0, 1.0]) * cl1_mask[:, :, None]
        eye_rgb = eye_rgb * (1.0 - cl2_mask[:, :, None]) + np.array([0.96, 0.94, 1.0]) * cl2_mask[:, :, None]

        eye_rgb += np.power(e_ndoth, 56.0)[:, :, None] * 0.18
        eye_rgb = np.clip(eye_rgb, 0.0, 1.0)

        comp = comp * (1.0 - eye_mask[:, :, None]) + eye_rgb * eye_mask[:, :, None]

    # 5a. Full macOS/Linux 1024x1024 icon (824px squircle tile + soft outer drop shadow)
    sh_dy = int(round(10 * px))
    tile_shifted = np.roll(tile_alpha, sh_dy, axis=0)
    tile_shifted[:sh_dy, :] = 0.0
    outer_shadow = gaussian_filter(tile_shifted, sigma=14.0 * px) * 0.24

    out_a = tile_alpha + outer_shadow * (1.0 - tile_alpha)
    out_rgb = np.zeros((S, S, 3), dtype=np.float32)
    safe_a = np.maximum(out_a, 1e-6)
    for c, sh_c in enumerate((0.04, 0.02, 0.08)):
        out_rgb[:, :, c] = (comp[:, :, c] * tile_alpha + sh_c * outer_shadow * (1.0 - tile_alpha)) / safe_a

    rgba_desktop = np.dstack([np.clip(out_rgb, 0.0, 1.0), np.clip(out_a, 0.0, 1.0)])
    desktop_1024 = Image.fromarray((rgba_desktop * 255.0 + 0.5).astype(np.uint8), mode="RGBA").resize(
        (1024, 1024), Image.LANCZOS
    )

    # 5b. Legacy Android 192x192 icon (tightly cropped 824px squircle tile, matching existing framing)
    margin = int(round(94 * px))
    rgba_tile = np.dstack([np.clip(comp, 0.0, 1.0), np.clip(tile_alpha, 0.0, 1.0)])
    tile_crop = Image.fromarray((rgba_tile * 255.0 + 0.5).astype(np.uint8), mode="RGBA").crop(
        (margin, margin, S - margin, S - margin)
    )
    android_192 = tile_crop.resize((192, 192), Image.LANCZOS)

    return desktop_1024, android_192


def main() -> None:
    desktop_1024, android_192 = render_scene(S=1536)

    mac_path = REPO_ROOT / "apps/desktop/assets/deepbot-macos.png"
    linux_path = REPO_ROOT / "apps/desktop/assets/deepbot.png"
    android_path = REPO_ROOT / "apps/mobile/android-host/res/drawable/deepbot.png"

    desktop_1024.save(mac_path)
    desktop_1024.save(linux_path)
    android_192.save(android_path)

    print(f"Rendered {mac_path.relative_to(REPO_ROOT)} ({desktop_1024.size})")
    print(f"Rendered {linux_path.relative_to(REPO_ROOT)} ({desktop_1024.size})")
    print(f"Rendered {android_path.relative_to(REPO_ROOT)} ({android_192.size})")


if __name__ == "__main__":
    main()
