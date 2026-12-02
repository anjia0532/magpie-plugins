"""生成 scnet-auth 的图标：深蓝→青的圆角方块 + 白色六边形电路标记。

原创造型（不复制 SCNet 官方商标），保证 32px 下仍可辨认：
  - 圆角方块背景，竖向渐变（#0B3D91 → #17B0D6）
  - 白色六边形环
  - 内部三个节点 + 连线，表示「算力 + 网络」
"""

import base64
import json
from pathlib import Path

from PIL import Image, ImageDraw

OUT = Path(__file__).resolve().parent.parent
SIZE = 512
TOP = (11, 61, 145)      # #0B3D91
BOTTOM = (23, 176, 214)  # #17B0D6
WHITE = (255, 255, 255, 255)


def gradient(size: int, top, bottom) -> Image.Image:
    image = Image.new("RGBA", (size, size))
    draw = ImageDraw.Draw(image)
    for y in range(size):
        ratio = y / max(1, size - 1)
        color = tuple(round(top[i] + (bottom[i] - top[i]) * ratio) for i in range(3))
        draw.line([(0, y), (size, y)], fill=color + (255,))
    return image


def rounded_mask(size: int, radius: int) -> Image.Image:
    mask = Image.new("L", (size, size), 0)
    ImageDraw.Draw(mask).rounded_rectangle([0, 0, size - 1, size - 1], radius=radius, fill=255)
    return mask


def hexagon(cx: float, cy: float, r: float) -> list[tuple[float, float]]:
    import math

    return [
        (cx + r * math.cos(math.radians(60 * i - 30)),
         cy + r * math.sin(math.radians(60 * i - 30)))
        for i in range(6)
    ]


def build(size: int) -> Image.Image:
    scale = size / SIZE
    image = gradient(size, TOP, BOTTOM)
    image.putalpha(rounded_mask(size, round(96 * scale)))

    layer = Image.new("RGBA", (size, size), (0, 0, 0, 0))
    draw = ImageDraw.Draw(layer)

    cx = cy = size / 2
    ring = hexagon(cx, cy, 150 * scale)
    draw.line(ring + [ring[0]], fill=WHITE, width=round(16 * scale), joint="curve")

    # 内部三个节点（上、左下、右下）与连线
    nodes = [
        (cx, cy - 74 * scale),
        (cx - 64 * scale, cy + 38 * scale),
        (cx + 64 * scale, cy + 38 * scale),
    ]
    for start, end in [(0, 1), (1, 2), (2, 0)]:
        draw.line([nodes[start], nodes[end]], fill=(255, 255, 255, 235), width=round(10 * scale))
    for node in nodes:
        r = 22 * scale
        draw.ellipse([node[0] - r, node[1] - r, node[0] + r, node[1] + r], fill=WHITE)

    image.alpha_composite(layer)
    return image


def main() -> None:
    big = build(SIZE)
    big.save(OUT / "icon-512.png", optimize=True)

    icon = big.resize((128, 128), Image.LANCZOS)
    # 扁平色块量化成 128 色，base64 后只有几 KB。
    icon = icon.quantize(colors=128, method=Image.Quantize.FASTOCTREE)
    icon.save(OUT / "icon.png", optimize=True)

    data = base64.b64encode((OUT / "icon.png").read_bytes()).decode("ascii")
    print(json.dumps({"bytes": (OUT / "icon.png").stat().st_size, "base64": len(data)}))
    (OUT / "icon.datauri").write_text(f"data:image/png;base64,{data}", encoding="utf-8")


if __name__ == "__main__":
    main()
