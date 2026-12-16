"""一键下载推荐的轻量高速二次元 2× 超分模型到 models/upscalers/ 目录。"""
from __future__ import annotations

from pathlib import Path
import requests

MODELS = [
    (
        "2xHFA2kSPAN.safetensors",
        "极速轻量 8.5MB（SPAN 架构，RTX GPU 约 0.17s/张）",
        [
            "https://huggingface.co/Phips/2xHFA2kSPAN/resolve/main/2xHFA2kSPAN.safetensors",
            "https://hf-mirror.com/Phips/2xHFA2kSPAN/resolve/main/2xHFA2kSPAN.safetensors",
        ],
    ),
    (
        "2x-AnimeSharpV4_Fast_RCAN_PU.safetensors",
        "高清锐利 30MB（RCAN_PU 架构，精修推荐）",
        [
            "https://huggingface.co/Kim2091/2x-AnimeSharpV4/resolve/main/2x-AnimeSharpV4_Fast_RCAN_PU.safetensors",
            "https://hf-mirror.com/Kim2091/2x-AnimeSharpV4/resolve/main/2x-AnimeSharpV4_Fast_RCAN_PU.safetensors",
        ],
    ),
]


def main() -> None:
    out_dir = Path(__file__).resolve().parent / "models" / "upscalers"
    out_dir.mkdir(parents=True, exist_ok=True)
    for fname, desc, urls in MODELS:
        dest = out_dir / fname
        if dest.exists() and dest.stat().st_size > 1_000_000:
            print(f"[跳过] 已存在: {fname} ({dest.stat().st_size / 1024 / 1024:.1f} MB)")
            continue
        print(f"[下载] {fname} - {desc}")
        ok = False
        for url in urls:
            try:
                r = requests.get(url, stream=True, timeout=60)
                r.raise_for_status()
                with open(dest, "wb") as f:
                    for chunk in r.iter_content(256 * 1024):
                        if chunk:
                            f.write(chunk)
                print(f"  -> 成功 ({dest.stat().st_size / 1024 / 1024:.1f} MB)")
                ok = True
                break
            except Exception as exc:
                print(f"  -> 线路失败 ({url}): {exc}")
        if not ok:
            print(f"  !! 下载失败，请手动下载后放入 {out_dir}")


if __name__ == "__main__":
    main()
