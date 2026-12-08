# 压缩 docs/promo 的宣传图：PNG-8 量化（256 色）+ 降采样到宽度上限 1600
# 宣传图多为纯色块 + 文字，量化后视觉损失极小，体积降 70%+
import os, sys
from PIL import Image

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
PROMO = os.path.join(ROOT, 'docs', 'promo')
MAX_W = 1600

total_before = total_after = 0
for name in sorted(os.listdir(PROMO)):
    if not name.endswith('.png'):
        continue
    p = os.path.join(PROMO, name)
    before = os.path.getsize(p)
    im = Image.open(p).convert('RGBA')
    w, h = im.size
    if w > MAX_W:
        im = im.resize((MAX_W, int(h * MAX_W / w)), Image.LANCZOS)
    # 透明度保留：用 palette 模式 + alpha
    q = im.quantize(colors=256, method=Image.Quantize.FASTOCTREE, dither=Image.Dither.FLOYDSTEINBERG)
    q.save(p, optimize=True)
    after = os.path.getsize(p)
    total_before += before; total_after += after
    print(f'{name:22s} {before/1e6:5.2f} MB -> {after/1e6:5.2f} MB  ({before/after:4.1f}x)  {w}x{h}')

print(f'\ntotal {total_before/1e6:.2f} MB -> {total_after/1e6:.2f} MB  ({total_before/total_after:.1f}x smaller)')
