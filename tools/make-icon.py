#!/usr/bin/env python3
"""Sindri icon pipeline — same-image-but-simplified approach (2026-07-21).

Dev-time asset tool, not part of the app (no Python sidecar rule untouched).
Source render (assets/icon/source-1184x880.png) -> 880 square master ->
full-detail Lanczos ladder (48..512) -> pre-sharpened + vignetted small
variant (16/24/32) -> multi-res build/icon.ico for electron-builder.

Re-run with:  python tools/make-icon.py
"""
from pathlib import Path

from PIL import Image, ImageEnhance, ImageFilter

REPO = Path(__file__).resolve().parents[1]
ASSETS = REPO / "assets" / "icon"
BUILD = REPO / "build"
SOURCE = ASSETS / "source-1184x880.png"

LANCZOS = Image.Resampling.LANCZOS
FULL_SIZES = [512, 256, 128, 64, 48]   # keep the full render, good down to ~64
SMALL_SIZES = [32, 24, 16]             # processed variant so it survives tiny
ICO_SIZES = [16, 24, 32, 48, 64, 128, 256]


def main():
    ASSETS.mkdir(parents=True, exist_ok=True)
    BUILD.mkdir(exist_ok=True)

    src = Image.open(SOURCE).convert("RGB")
    w, h = src.size
    # Square master: full height, sides trimmed evenly (medallion is centered).
    x0 = (w - h) // 2
    master = src.crop((x0, 0, x0 + h, h))
    master.save(ASSETS / f"icon-{h}.png")

    full = {}
    for s in FULL_SIZES:
        full[s] = master.resize((s, s), LANCZOS)
        full[s].save(ASSETS / f"icon-{s}.png")

    # Small variant: sharpen the 256 first, then vignette — the rubble edges
    # are the first thing to turn to mush, and the darkened ring hides that.
    # Only then downscale; resizing straight to 16 loses the mark entirely.
    base = full[256].filter(ImageFilter.UnsharpMask(radius=2, percent=130, threshold=2))
    vig = Image.radial_gradient("L").point(lambda v: int(v * 0.30))
    base = Image.composite(Image.new("RGB", base.size, (0, 0, 0)), base, vig)

    small = {}
    for s in SMALL_SIZES:
        img = base.resize((s, s), LANCZOS)
        if s == 16:
            # keep the amber spark from greying out at taskbar size
            img = ImageEnhance.Contrast(img).enhance(1.15)
            img = ImageEnhance.Color(img).enhance(1.25)
        small[s] = img
        img.save(ASSETS / f"icon-small-{s}.png")

    # Multi-res .ico: simplified frames for 16/24/32, full detail for 48+.
    frames = [small[16], small[24], small[32], full[48], full[64], full[128]]
    ico = BUILD / "icon.ico"
    full[256].save(
        ico,
        format="ICO",
        sizes=[(s, s) for s in ICO_SIZES],
        append_images=frames,
    )

    # Prove the ico actually carries the frames we authored: every size
    # present, and the 16px frame is OUR simplified one, not a rescale.
    packed = Image.open(ico)
    got = sorted(x[0] for x in packed.info["sizes"])
    assert got == sorted(ICO_SIZES), f"ico sizes mismatch: {got}"
    packed.size = (16, 16)
    packed.load()
    if packed.convert("RGB").tobytes() != small[16].tobytes():
        raise AssertionError("16px frame in ico is not the simplified variant")
    print(f"OK: {ico} sizes={got}; PNGs in {ASSETS}")


if __name__ == "__main__":
    main()
