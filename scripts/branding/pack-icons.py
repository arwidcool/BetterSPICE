"""Packs the PNGs from render-branding.cjs (scripts/branding/out) into what the build uses:
- src-tauri/icons/icon.ico: 16/20/24 px use the simplified waveform, 32..256 the logo (run after `tauri icon`,
  which writes every other size from app-1024.png);
- src-tauri/icons/filetypes/{bsc,bspart,bssym}.ico: file-type icons (installed next to the app, see installer-hooks.nsh);
- scripts/branding/out/preview.png: every size on light and dark, to check by eye.
Usage: python scripts/branding/pack-icons.py [--ico-only]"""
import os
import sys
from PIL import Image

here = os.path.dirname(os.path.abspath(__file__))
root = os.path.normpath(os.path.join(here, '..', '..'))
out = os.path.join(here, 'out')
icons = os.path.join(root, 'src-tauri', 'icons')
inst = os.path.join(root, 'src-tauri', 'installer')


def png(name):
    return Image.open(os.path.join(out, name)).convert('RGBA')


def ico(dest, prefix, sizes):
    imgs = [png(f'{prefix}-{s}.png') for s in sizes]
    big = imgs[-1]
    big.save(dest, format='ICO', sizes=[(s, s) for s in sizes], append_images=imgs[:-1])


os.makedirs(os.path.join(icons, 'filetypes'), exist_ok=True)
os.makedirs(inst, exist_ok=True)
ico(os.path.join(icons, 'icon.ico'), 'app', [16, 20, 24, 32, 48, 64, 256])
for ext in ['bsc', 'bspart', 'bssym']:
    ico(os.path.join(icons, 'filetypes', f'{ext}.ico'), ext, [16, 24, 32, 48, 64, 256])
# The NSIS installer pictures show the version and the model count: python docs/readme/brand/make_brand.py --installer draws them.

# preview sheet
sizes = [16, 24, 32, 48, 64, 256]
W = sum(s + 16 for s in sizes) + 16
rowh = 256 + 16
sheet = Image.new('RGB', (W, rowh * 8), (232, 232, 232))
for half, bg in enumerate([(232, 232, 232), (13, 13, 13)]):
    for r, n in enumerate(['app', 'bsc', 'bspart', 'bssym']):
        y0 = (half * 4 + r) * rowh
        sheet.paste(bg, (0, y0, W, y0 + rowh))
        x = 16
        for s in sizes:
            im = png(f'{n}-{s}.png')
            sheet.paste(im, (x, y0 + rowh - 8 - s), im)
            x += s + 16
sheet.save(os.path.join(out, 'preview.png'))
# the 16 px row enlarged 8x (pixel view)
z = Image.new('RGB', (4 * 16 * 8 + 5 * 8, 16 * 8 + 16), (60, 60, 60))
for i, n in enumerate(['app', 'bsc', 'bspart', 'bssym']):
    im = png(f'{n}-16.png').resize((128, 128), Image.NEAREST)
    z.paste(im, (8 + i * 136, 8), im)
z.save(os.path.join(out, 'preview-16x8.png'))
print('icons packed:', os.path.join(icons, 'icon.ico'), 'and file types')
