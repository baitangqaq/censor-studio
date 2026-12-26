"""基于 Spandrel 的轻量高速图像高清放大模块（兼容 OpenModelDB 全部主流模型）。

特性：
- 自动扫描 models/upscalers/ 下所有 .safetensors / .pth / .pt 模型（SPAN / RCAN / AnimeSharpV4 / RealPLKSR / ESRGAN 等）
- 自动选择 GPU (CUDA + FP16) 或 CPU，内置重叠分块推理（Tiled Inference）防爆显存且零接缝
- 模型热缓存，批量放大上百张图零重复加载开销
"""
from __future__ import annotations

import math
import threading
from pathlib import Path
from typing import Any

import cv2
import numpy as np

UPSCALER_EXTS = {".safetensors", ".pth", ".pt", ".ckpt"}

FRIENDLY_NAMES = {
    "2xhfa2kspan.safetensors": "2xHFA2kSPAN（极速轻量 8MB · 二次元推荐）",
    "2x-animesharpv4_fast_rcan_pu.safetensors": "2x-AnimeSharpV4_Fast（高清锐利 30MB · 精修推荐）",
}


def upscaler_dir() -> Path:
    d = Path(__file__).resolve().parent / "models" / "upscalers"
    d.mkdir(parents=True, exist_ok=True)
    return d


def list_upscaler_models() -> list[dict[str, Any]]:
    d = upscaler_dir()
    out: list[dict[str, Any]] = []
    for p in sorted(d.iterdir()):
        if not p.is_file() or p.suffix.lower() not in UPSCALER_EXTS:
            continue
        size_mb = round(p.stat().st_size / (1024 * 1024), 1)
        label = FRIENDLY_NAMES.get(p.name.lower(), f"{p.stem} ({size_mb} MB)")
        out.append({
            "name": p.name,
            "label": label,
            "path": str(p),
            "size_mb": size_mb,
        })
    return out


class ImageUpscaler:
    """线程安全的单模型热缓存超分推理引擎。"""

    def __init__(self) -> None:
        self._lock = threading.Lock()
        self._loaded_path: str = ""
        self._model: Any = None
        self._device: str = "cpu"
        self._use_fp16: bool = False
        self._scale: int = 2
        self._device_label: str = "未初始化"

    def device_info(self) -> dict[str, Any]:
        import torch

        if torch.cuda.is_available():
            name = torch.cuda.get_device_name(0)
            return {"device": "cuda", "label": f"GPU · {name} (FP16)", "cuda": True}
        return {"device": "cpu", "label": "CPU 模式（安装 CUDA PyTorch 可提速 10~30×）", "cuda": False}

    def ensure_loaded(self, model_path: str | Path) -> int:
        import spandrel
        import torch

        p = Path(model_path).resolve()
        if not p.is_file():
            raise FileNotFoundError(f"放大模型不存在: {p}")

        with self._lock:
            if self._loaded_path == str(p) and self._model is not None:
                return self._scale

            dev = "cuda" if torch.cuda.is_available() else "cpu"
            desc = spandrel.ModelLoader(device=dev).load_from_file(str(p))
            if not isinstance(desc, spandrel.ImageModelDescriptor):
                raise ValueError(f"不支持的模型类型: {p.name}")

            model = desc.model.eval().to(dev)
            use_fp16 = bool(dev == "cuda" and getattr(desc, "supports_half", True))
            if use_fp16:
                try:
                    model = model.half()
                except Exception:
                    use_fp16 = False

            self._model = model
            self._loaded_path = str(p)
            self._device = dev
            self._use_fp16 = use_fp16
            self._scale = int(getattr(desc, "scale", 2) or 2)
            self._device_label = self.device_info()["label"]
            return self._scale

    def upscale_bgr(
        self,
        img_bgr: np.ndarray,
        model_path: str | Path,
        tile_size: int = 512,
        tile_pad: int = 24,
        out_scale: float | None = None,
    ) -> tuple[np.ndarray, float]:
        """对 BGR 图像执行超分放大，返回 (放大后的 BGR 图, 实际生效倍率)。"""
        import torch

        scale = self.ensure_loaded(model_path)
        h, w = img_bgr.shape[:2]

        # BGR uint8 -> RGB float32 [0, 1]
        rgb = cv2.cvtColor(img_bgr, cv2.COLOR_BGR2RGB).astype(np.float32) / 255.0

        with self._lock:
            model = self._model
            dev = self._device
            use_fp16 = self._use_fp16

            # GPU (RTX 4080 12GB 等) 直接使用更大分块或整图一发入魂，减少切块开销
            eff_tile = max(tile_size, 1024) if dev == "cuda" else tile_size
            need_tile = (w > eff_tile * 1.35) or (h > eff_tile * 1.35) or (dev == "cpu" and w * h > 640 * 640)

            with torch.inference_mode():
                if not need_tile:
                    ten = torch.from_numpy(rgb.transpose(2, 0, 1)).unsqueeze(0).to(dev)
                    if use_fp16:
                        ten = ten.half()
                    pred = model(ten)
                    out_rgb = pred.squeeze(0).float().clamp_(0, 1).cpu().numpy().transpose(1, 2, 0)
                else:
                    out_h, out_w = h * scale, w * scale
                    out_rgb = np.zeros((out_h, out_w, 3), dtype=np.float32)
                    tiles_x = math.ceil(w / eff_tile)
                    tiles_y = math.ceil(h / eff_tile)
                    for ty in range(tiles_y):
                        for tx in range(tiles_x):
                            ofs_x = tx * eff_tile
                            ofs_y = ty * eff_tile
                            in_x1 = ofs_x
                            in_x2 = min(ofs_x + eff_tile, w)
                            in_y1 = ofs_y
                            in_y2 = min(ofs_y + eff_tile, h)

                            pad_x1 = max(in_x1 - tile_pad, 0)
                            pad_x2 = min(in_x2 + tile_pad, w)
                            pad_y1 = max(in_y1 - tile_pad, 0)
                            pad_y2 = min(in_y2 + tile_pad, h)

                            patch = rgb[pad_y1:pad_y2, pad_x1:pad_x2]
                            ten = torch.from_numpy(patch.transpose(2, 0, 1)).unsqueeze(0).to(dev)
                            if use_fp16:
                                ten = ten.half()
                            pred = model(ten)
                            pred_np = pred.squeeze(0).float().clamp_(0, 1).cpu().numpy().transpose(1, 2, 0)

                            # 裁去 padding 边缘，只贴入干净核心区
                            ox1 = in_x1 * scale
                            ox2 = in_x2 * scale
                            oy1 = in_y1 * scale
                            oy2 = in_y2 * scale

                            px1 = (in_x1 - pad_x1) * scale
                            py1 = (in_y1 - pad_y1) * scale
                            px2 = px1 + (ox2 - ox1)
                            py2 = py1 + (oy2 - oy1)

                            out_rgb[oy1:oy2, ox1:ox2] = pred_np[py1:py2, px1:px2]

        out_u8 = np.clip(np.round(out_rgb * 255.0), 0, 255).astype(np.uint8)
        out_bgr = cv2.cvtColor(out_u8, cv2.COLOR_RGB2BGR)

        actual_scale = float(scale)
        if out_scale is not None and out_scale > 0 and abs(float(out_scale) - float(scale)) > 1e-3:
            target_scale = max(1.0, min(4.0, float(out_scale)))
            tw = max(1, int(round(w * target_scale)))
            th = max(1, int(round(h * target_scale)))
            out_bgr = cv2.resize(
                out_bgr,
                (tw, th),
                interpolation=cv2.INTER_AREA if target_scale < scale else cv2.INTER_LANCZOS4,
            )
            actual_scale = tw / max(1.0, float(w))

        return out_bgr, actual_scale
