"""从官方 SCNet 客户端图标生成插件用图。

来源（SCNet 官方客户端资源，原样使用，不重绘）：
  https://cdn.scnet.cn/landing/scnet-client/releases/20261103-a5195ad/assets/a3ec4.png
  1024×1024 PNG，本地保存为 assets/scnet-icon-1024.png

产出：
  icon.png      128×128，插件三处（市场卡片 / 供应商卡片 / 账号卡片）共用的 data URI 源
  icon-512.png  512×512，文档与高清预览用
  icon.datauri  data:image/png;base64,…，粘进 package.json 的 magpie.icon

用法：python scripts/make-icon.py
"""

import base64
import json
from pathlib import Path

from PIL import Image

OUT = Path(__file__).resolve().parent.parent
SOURCE = OUT / "assets" / "scnet-icon-1024.png"


def main() -> None:
    if not SOURCE.exists():
        raise SystemExit(f"缺少官方图标源文件：{SOURCE}")

    source = Image.open(SOURCE).convert("RGBA")

    big = source.resize((512, 512), Image.LANCZOS)
    big.save(OUT / "icon-512.png", optimize=True)

    icon = source.resize((128, 128), Image.LANCZOS)
    # 256 色量化：2.7 KB（RGBA 要 8.6 KB），128px 下看不出差别。
    icon = icon.quantize(colors=256, method=Image.Quantize.FASTOCTREE)
    icon.save(OUT / "icon.png", optimize=True)

    data = base64.b64encode((OUT / "icon.png").read_bytes()).decode("ascii")
    (OUT / "icon.datauri").write_text(f"data:image/png;base64,{data}", encoding="utf-8")
    print(json.dumps({"icon_bytes": (OUT / "icon.png").stat().st_size, "base64": len(data)}))


if __name__ == "__main__":
    main()
