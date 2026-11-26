#!/usr/bin/env python3
"""
生成 MOSS 550W 风格图标
参考《流浪地球》550W：环形量子计算机阵列 + 中央红色感知核心 + 精密刻度环
"""
from PIL import Image, ImageDraw, ImageFilter
import math, os

HERE = os.path.dirname(os.path.abspath(__file__))
OUT = os.path.join(HERE, "icons")
os.makedirs(OUT, exist_ok=True)

S = 1024
BG_TOP = (18, 20, 28)
BG_BOT = (8, 9, 14)
RING_DIM = (48, 56, 76)
RING_MID = (78, 92, 124)
RING_HI = (140, 160, 200)
CORE_RED = (255, 58, 48)
CORE_GLOW = (255, 92, 60)
WHITE = (238, 244, 255)


def lerp(a, b, t):
    t = max(0.0, min(1.0, t))
    return tuple(int(a[i] + (b[i] - a[i]) * t) for i in range(3))


def rounded_mask(size, radius):
    m = Image.new("L", (size, size), 0)
    ImageDraw.Draw(m).rounded_rectangle([0, 0, size - 1, size - 1], radius=radius, fill=255)
    return m


def make_background(size):
    img = Image.new("RGB", (size, size))
    px = img.load()
    for y in range(size):
        for x in range(size):
            t = (x / size) * 0.4 + (y / size) * 0.6
            px[x, y] = lerp(BG_TOP, BG_BOT, t)
    glow = Image.new("L", (size, size), 0)
    ImageDraw.Draw(glow).ellipse(
        [size * 0.28, size * 0.28, size * 0.72, size * 0.72], fill=60
    )
    glow = glow.filter(ImageFilter.GaussianBlur(size * 0.10))
    img = Image.composite(
        Image.new("RGB", (size, size), (60, 16, 12)), img, glow.point(lambda v: int(v * 0.7))
    )
    return img.convert("RGBA")


def draw_550w(img):
    cx = cy = S / 2
    d = ImageDraw.Draw(img, "RGBA")

    # 1) 最外精密刻度环
    r_ticks = S * 0.415
    n_main = 72
    for i in range(n_main):
        ang = (i / n_main) * math.tau - math.pi / 2
        major = i % 6 == 0
        r1 = r_ticks
        r2 = r_ticks - (S * 0.038 if major else S * 0.020)
        x1, y1 = cx + math.cos(ang) * r1, cy + math.sin(ang) * r1
        x2, y2 = cx + math.cos(ang) * r2, cy + math.sin(ang) * r2
        col = RING_HI + (200 if major else 110,)
        w = int(S * 0.0075) if major else int(S * 0.0045)
        d.line([(x1, y1), (x2, y2)], fill=col, width=w)

    # 2) 三层同心环
    for rr, alpha, wf in [
        (0.355, 235, 0.011),
        (0.310, 170, 0.0075),
        (0.268, 130, 0.0055),
    ]:
        r = S * rr
        d.ellipse(
            [cx - r, cy - r, cx + r, cy + r],
            outline=RING_MID + (alpha,),
            width=int(S * wf),
        )

    # 3) 环上的四个接口模块
    for i in range(4):
        ang = (i / 4) * math.tau + math.pi / 4
        r = S * 0.310
        px, py = cx + math.cos(ang) * r, cy + math.sin(ang) * r
        sz = S * 0.052
        d.rounded_rectangle(
            [px - sz, py - sz, px + sz, py + sz],
            radius=int(sz * 0.28),
            fill=(24, 28, 40, 255),
            outline=RING_HI + (200,),
            width=int(S * 0.006),
        )
        rr2 = sz * 0.26
        for k in (-1, 1):
            d.ellipse(
                [px + k * sz * 0.38 - rr2, py - rr2, px + k * sz * 0.38 + rr2, py + rr2],
                fill=(120, 190, 255, 220),
            )

    # 4) 中央红色感知核心
    glow = Image.new("RGBA", (S, S), (0, 0, 0, 0))
    gd = ImageDraw.Draw(glow)
    r_core = S * 0.098
    gd.ellipse(
        [cx - r_core * 2.6, cy - r_core * 2.6, cx + r_core * 2.6, cy + r_core * 2.6],
        fill=CORE_GLOW + (90,),
    )
    glow = glow.filter(ImageFilter.GaussianBlur(S * 0.045))
    img = Image.alpha_composite(img, glow)
    d = ImageDraw.Draw(img, "RGBA")

    d.ellipse(
        [cx - r_core * 1.45, cy - r_core * 1.45, cx + r_core * 1.45, cy + r_core * 1.45],
        fill=(30, 12, 12, 255),
        outline=CORE_RED + (170,),
        width=int(S * 0.006),
    )
    d.ellipse([cx - r_core, cy - r_core, cx + r_core, cy + r_core], fill=CORE_RED + (255,))
    d.ellipse(
        [cx - r_core * 0.5, cy - r_core * 0.62, cx + r_core * 0.12, cy - r_core * 0.05],
        fill=(255, 190, 170, 220),
    )
    d.ellipse(
        [cx - r_core * 0.30, cy - r_core * 0.30, cx + r_core * 0.30, cy + r_core * 0.30],
        fill=(40, 6, 6, 255),
    )

    # 5) 十字准星
    for ang in (0, math.pi / 2):
        x1 = cx + math.cos(ang) * r_core * 1.55
        y1 = cy + math.sin(ang) * r_core * 1.55
        x2 = cx + math.cos(ang) * r_core * 2.15
        y2 = cy + math.sin(ang) * r_core * 2.15
        d.line([(x1, y1), (x2, y2)], fill=RING_HI + (150,), width=int(S * 0.005))
        d.line(
            [(cx - (x1 - cx), cy - (y1 - cy)), (cx - (x2 - cx), cy - (y2 - cy))],
            fill=RING_HI + (150,),
            width=int(S * 0.005),
        )

    # 6) 左下角数据刻度条
    for i in range(3):
        y = S * 0.845 + i * S * 0.030
        x0 = S * 0.285
        wlen = S * (0.16 - i * 0.035)
        d.rounded_rectangle(
            [x0, y, x0 + wlen, y + S * 0.013],
            radius=S * 0.006,
            fill=(110, 150, 200, 150 - i * 35),
        )

    return img


def render(size):
    big = draw_550w(make_background(S))
    out = Image.new("RGBA", (S, S), (0, 0, 0, 0))
    out.paste(big, (0, 0), rounded_mask(S, int(S * 0.222)))
    return out if size == S else out.resize((size, size), Image.LANCZOS)


def main():
    sizes = [16, 24, 32, 48, 64, 128, 180, 192, 256, 512, 1024]
    imgs = {}
    for s in sizes:
        im = render(s)
        im.save(os.path.join(OUT, f"icon-{s}.png"))
        imgs[s] = im
        print(f"  icon-{s}.png")

    imgs[512].save(os.path.join(OUT, "icon.png"))
    imgs[64].save(os.path.join(OUT, "favicon.png"))
    imgs[256].save(
        os.path.join(OUT, "icon.ico"),
        format="ICO",
        sizes=[(s, s) for s in [16, 24, 32, 48, 64, 128, 256]],
    )
    print("  icon.ico")

    try:
        render(1024).save(os.path.join(OUT, "icon.icns"), format="ICNS")
        print("  icon.icns")
    except Exception as e:
        print(f"  icns skipped: {e}")

    for s in [16, 24, 32, 48, 64, 128, 256, 512]:
        dd = os.path.join(OUT, f"png{s}x{s}")
        os.makedirs(dd, exist_ok=True)
        imgs[s].save(os.path.join(dd, "moss-chat.png"))

    print("done")


if __name__ == "__main__":
    main()
