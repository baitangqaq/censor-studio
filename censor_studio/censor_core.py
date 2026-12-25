"""Censor Studio 核心模块（自包含，不依赖原项目 pixiv 包）。

功能：
- YOLO 自动检测敏感区域（懒加载模型）
- 马赛克 / 模糊 / 黑条 / 爱心 / 纯色 五种打码效果（自动与手动共用）
- 图片读写（支持中文/非 ASCII 路径）
- 自定义图片水印合成

打包说明：通过 resource_path() 兼容 PyInstaller _MEIPASS 目录。
"""
from __future__ import annotations

import math
import random
import sys
from pathlib import Path
from typing import Any

import numpy as np

# ---------------------------------------------------------------- 常量

CLASS_NAMES = {0: "anus", 1: "cum", 2: "dick", 3: "tits", 4: "vagina"}
CLASS_LABELS = {0: "肛门", 1: "体液", 2: "阴茎", 3: "胸部", 4: "阴部"}
DEFAULT_CLASSES = frozenset({0, 1, 2, 4})  # 默认不含胸部

IMAGE_EXTS = {".jpg", ".jpeg", ".png", ".webp", ".bmp"}

EFFECTS = ("mosaic", "blur", "bar", "heart", "solid")
EFFECT_LABELS = {
    "mosaic": "马赛克",
    "blur": "模糊",
    "bar": "黑条",
    "heart": "爱心",
    "solid": "纯色",
}

WATERMARK_POSITIONS = ("top-left", "top-right", "bottom-left", "bottom-right", "center")
WATERMARK_POSITION_LABELS = {
    "top-left": "左上",
    "top-right": "右上",
    "bottom-left": "左下",
    "bottom-right": "右下",
    "center": "居中",
}


def resource_path(*parts: str) -> Path:
    """兼容源码运行与 PyInstaller 打包后的资源路径。"""
    base = Path(getattr(sys, "_MEIPASS", Path(__file__).resolve().parent))
    return base.joinpath(*parts)


def default_model_path() -> Path:
    p = resource_path("models", "auto_censor.pt")
    if p.exists():
        return p
    # 允许在 exe 旁边放 models/auto_censor.pt 覆盖内置模型
    alt = Path(sys.executable).resolve().parent / "models" / "auto_censor.pt" if getattr(sys, "frozen", False) \
        else Path(__file__).resolve().parent / "models" / "auto_censor.pt"
    return alt


# ---------------------------------------------------------------- 图像 IO（高保真 sRGB 色彩管理 + 4:4:4 零色度压缩）

_SRGB_ICC_BYTES: bytes | None = None


def _get_srgb_icc_bytes() -> bytes:
    """生成并缓存标准 sRGB ICC 色彩配置文件字节，确保导出后各平台色彩一致不发灰。"""
    global _SRGB_ICC_BYTES
    if _SRGB_ICC_BYTES is None:
        try:
            from PIL import ImageCms
            prof = ImageCms.createProfile("sRGB")
            _SRGB_ICC_BYTES = ImageCms.ImageCmsProfile(prof).tobytes()
        except Exception:
            _SRGB_ICC_BYTES = b""
    return _SRGB_ICC_BYTES


def read_image_bgr(path: str | Path) -> np.ndarray:
    """读取图片为 BGR；若原图嵌入 Display P3 / AdobeRGB 等广色域 ICC，自动高精度转换到 sRGB 避免偏灰变色。"""
    import io
    import cv2

    path = Path(path)
    raw = path.read_bytes()
    try:
        from PIL import Image, ImageCms

        with Image.open(io.BytesIO(raw)) as pil:
            icc = pil.info.get("icc_profile")
            if icc:
                rgb = pil.convert("RGB")
                try:
                    src_prof = ImageCms.ImageCmsProfile(io.BytesIO(icc))
                    dst_prof = ImageCms.createProfile("sRGB")
                    rgb = ImageCms.profileToProfile(
                        rgb,
                        src_prof,
                        dst_prof,
                        renderingIntent=ImageCms.Intent.PERCEPTUAL,
                        outputMode="RGB",
                    )
                except Exception:
                    pass
                return cv2.cvtColor(np.asarray(rgb, dtype=np.uint8), cv2.COLOR_RGB2BGR)
    except Exception:
        pass

    arr = np.frombuffer(raw, dtype=np.uint8)
    img = cv2.imdecode(arr, cv2.IMREAD_COLOR)
    if img is None:
        raise ValueError(f"无法读取图片: {path}")
    return img


def write_image(img: np.ndarray, path: str | Path, quality: int = 98) -> None:
    """高保真写图：
    - JPG/JPEG：强制 4:4:4 无色度抽样（subsampling=0）+ optimize + 嵌入 sRGB ICC，杜绝红粉字糊边和色彩发灰；
    - PNG：无损压缩 + 嵌入 sRGB ICC；
    - WebP：quality>=100 启用真无损（lossless=True），其余使用 method=6 高质量 + sRGB ICC。
    """
    import io
    import cv2
    from PIL import Image

    path = Path(path)
    path.parent.mkdir(parents=True, exist_ok=True)
    ext = path.suffix.lower() or ".png"
    q = int(max(1, min(100, quality)))
    icc = _get_srgb_icc_bytes()

    try:
        buf = io.BytesIO()
        save_kw: dict = {}
        if img.ndim == 2:
            # 保留单通道 8-bit 灰度图（例如训练蒙版 PNG），绝不误转为 3 通道 RGB
            pil = Image.fromarray(img, mode="L")
        else:
            rgb = cv2.cvtColor(img, cv2.COLOR_BGR2RGB)
            pil = Image.fromarray(rgb)
            if icc:
                save_kw["icc_profile"] = icc

        if ext in {".jpg", ".jpeg"}:
            pil.save(
                buf,
                format="JPEG",
                quality=q,
                subsampling=0,   # 关键：4:4:4 零色度二次抽样，彻底消除红/粉/蓝彩边发糊！
                optimize=True,
                **save_kw,
            )
            path.write_bytes(buf.getvalue())
            return
        if ext == ".png":
            pil.save(buf, format="PNG", compress_level=4, **save_kw)
            path.write_bytes(buf.getvalue())
            return
        if ext == ".webp":
            if q >= 100:
                # lossless=True 下 quality/method 只影响压缩速度与体积，画质永远 100% 像素级数学无损；
                # method=0 + quality=40 比 method=6 + quality=100 快 ~180 倍（2K 图 38s -> 0.2s）！
                pil.save(buf, format="WEBP", lossless=True, quality=40, method=0, **save_kw)
            else:
                # 有损高保真 WebP 使用 method=2，兼顾高画质与 4× 编码速度
                pil.save(buf, format="WEBP", quality=q, method=2, **save_kw)
            path.write_bytes(buf.getvalue())
            return
    except Exception:
        pass

    params: list[int] = []
    if ext in {".jpg", ".jpeg"}:
        params = [cv2.IMWRITE_JPEG_QUALITY, q]
    elif ext == ".png":
        params = [cv2.IMWRITE_PNG_COMPRESSION, 3]
    elif ext == ".webp":
        params = [cv2.IMWRITE_WEBP_QUALITY, q]
    ok, buf = cv2.imencode(ext, img, params)
    if not ok:
        raise ValueError(f"编码失败: {path}")
    path.write_bytes(buf.tobytes())


def unique_path(path: Path) -> Path:
    if not path.exists():
        return path
    for i in range(1, 10000):
        cand = path.with_name(f"{path.stem}_{i}{path.suffix}")
        if not cand.exists():
            return cand
    raise RuntimeError(f"无法生成唯一文件名: {path}")


# ---------------------------------------------------------------- 打码效果（原地修改 img）

def _clip_box(img: np.ndarray, box) -> tuple[int, int, int, int] | None:
    h, w = img.shape[:2]
    x1, y1, x2, y2 = (int(v) for v in box)
    x1, x2 = max(0, min(x1, x2)), min(w, max(x1, x2))
    y1, y2 = max(0, min(y1, y2)), min(h, max(y1, y2))
    if x2 - x1 < 2 or y2 - y1 < 2:
        return None
    return x1, y1, x2, y2


def apply_mosaic(img: np.ndarray, box, block_size: int = 0, strength: int = 5) -> bool:
    """细马赛克 + 轻高斯柔化边缘。block_size=0 时按区域自适应。"""
    import cv2

    b = _clip_box(img, box)
    if b is None:
        return False
    x1, y1, x2, y2 = b
    roi = img[y1:y2, x1:x2]
    rh, rw = roi.shape[:2]
    if block_size <= 0:
        block_size = max(6, min(img.shape[0], img.shape[1]) // 140)
    block_size = max(3, int(block_size * (0.5 + strength / 5.0)))
    small = cv2.resize(roi, (max(1, rw // block_size), max(1, rh // block_size)),
                       interpolation=cv2.INTER_LINEAR)
    pixelated = cv2.resize(small, (rw, rh), interpolation=cv2.INTER_NEAREST)
    k = max(3, (block_size // 4) | 1)
    img[y1:y2, x1:x2] = cv2.GaussianBlur(pixelated, (k, k), 0)
    return True


def apply_blur(img: np.ndarray, box, strength: int = 5) -> bool:
    import cv2

    b = _clip_box(img, box)
    if b is None:
        return False
    x1, y1, x2, y2 = b
    roi = img[y1:y2, x1:x2]
    rh, rw = roi.shape[:2]
    k = max(15, (min(rh, rw) // 5) | 1)
    k = k + (strength - 5) * 4
    k = max(15, k | 1)
    img[y1:y2, x1:x2] = cv2.GaussianBlur(roi, (k, k), sigmaX=k / 2)
    return True


def apply_bar(img: np.ndarray, box, bar_count: int = 0, strength: int = 5) -> bool:
    """日式横向黑条。bar_count=0 时按 strength 决定。"""
    b = _clip_box(img, box)
    if b is None:
        return False
    x1, y1, x2, y2 = b
    h = img.shape[0]
    n = bar_count if bar_count > 0 else max(2, 1 + strength // 2)
    slot = (y2 - y1) / n
    bar_h = max(4, int(slot * 0.5))
    drew = False
    for i in range(n):
        cy = y1 + int((i + 0.5) * slot)
        by1 = max(0, cy - bar_h // 2)
        by2 = min(h, by1 + bar_h)
        if by2 > by1:
            img[by1:by2, x1:x2] = 0
            drew = True
    return drew


def apply_solid(img: np.ndarray, box, color=(0, 0, 0)) -> bool:
    b = _clip_box(img, box)
    if b is None:
        return False
    x1, y1, x2, y2 = b
    img[y1:y2, x1:x2] = color
    return True


# ---------------------------------------------------------------- 爱心贴图

_heart_template: np.ndarray | None = None


def _load_heart() -> np.ndarray | None:
    global _heart_template
    if _heart_template is not None:
        return _heart_template
    import cv2

    p = resource_path("assets", "heart_base.png")
    if not p.exists():
        return None
    arr = np.frombuffer(p.read_bytes(), dtype=np.uint8)
    img = cv2.imdecode(arr, cv2.IMREAD_UNCHANGED)
    if img is None or img.ndim < 3:
        return None
    if img.shape[2] == 3:
        alpha = np.full((*img.shape[:2], 1), 255, dtype=np.uint8)
        img = np.concatenate([img, alpha], axis=2)
    _heart_template = img
    return img


def _paste_one_heart(img: np.ndarray, cx: int, cy: int, scale: float, angle: float) -> None:
    import cv2

    template = _heart_template
    th, tw = template.shape[:2]
    sw, sh = max(1, int(tw * scale)), max(1, int(th * scale))
    resized = cv2.resize(template, (sw, sh),
                         interpolation=cv2.INTER_AREA if scale < 1.0 else cv2.INTER_LINEAR)
    M = cv2.getRotationMatrix2D((sw / 2, sh / 2), angle, 1.0)
    cos_a, sin_a = abs(M[0, 0]), abs(M[0, 1])
    nw, nh = int(sh * sin_a + sw * cos_a), int(sh * cos_a + sw * sin_a)
    M[0, 2] += (nw - sw) / 2
    M[1, 2] += (nh - sh) / 2
    rotated = cv2.warpAffine(resized, M, (nw, nh),
                             flags=cv2.INTER_LINEAR, borderValue=(0, 0, 0, 0))
    h_img, w_img = img.shape[:2]
    px1, py1 = cx - nw // 2, cy - nh // 2
    sx1, sy1 = max(0, -px1), max(0, -py1)
    sx2 = nw - max(0, px1 + nw - w_img)
    sy2 = nh - max(0, py1 + nh - h_img)
    dx1, dy1 = max(0, px1), max(0, py1)
    dx2, dy2 = min(w_img, px1 + nw), min(h_img, py1 + nh)
    if dx2 <= dx1 or dy2 <= dy1 or sx2 <= sx1 or sy2 <= sy1:
        return
    crop = rotated[sy1:sy2, sx1:sx2]
    alpha = crop[:, :, 3:4].astype(np.float32) / 255.0
    bgr = crop[:, :, :3].astype(np.float32)
    roi = img[dy1:dy2, dx1:dx2].astype(np.float32)
    img[dy1:dy2, dx1:dx2] = (roi * (1 - alpha) + bgr * alpha).astype(np.uint8)


def apply_heart(img: np.ndarray, box) -> bool:
    template = _load_heart()
    b = _clip_box(img, box)
    if template is None or b is None:
        return False
    x1, y1, x2, y2 = b
    rng = random.Random((x1 * 73856093) ^ (y1 * 19349663) ^ (x2 * 83492791) ^ y2)
    th, tw = template.shape[:2]
    bw, bh = x2 - x1, y2 - y1
    if bw * bh < tw * th * 0.5:
        scale = min(bw / tw, bh / th)
        _paste_one_heart(img, (x1 + x2) // 2, (y1 + y2) // 2, scale, rng.uniform(-25, 25))
        return True
    count = max(3, math.ceil(bw * bh / (tw * th) * 1.8))
    for _ in range(count):
        _paste_one_heart(img, rng.randint(x1, x2 - 1), rng.randint(y1, y2 - 1),
                         rng.uniform(0.8, 1.2), rng.uniform(-25, 25))
    return True


def apply_effect(img: np.ndarray, box, effect: str = "mosaic", strength: int = 5,
                 bar_count: int = 0) -> bool:
    """统一入口：对 img 的 box 区域应用打码效果（原地修改）。"""
    if effect == "mosaic":
        return apply_mosaic(img, box, strength=strength)
    if effect == "blur":
        return apply_blur(img, box, strength=strength)
    if effect == "bar":
        return apply_bar(img, box, bar_count=bar_count, strength=strength)
    if effect == "heart":
        return apply_heart(img, box)
    if effect == "solid":
        return apply_solid(img, box)
    raise ValueError(f"未知效果: {effect}")


# ---------------------------------------------------------------- 自动检测

class AutoCensor:
    """懒加载 YOLOv8 检测器。detect() 返回检测框列表，不修改图像。"""

    def __init__(self, model_path: str | Path | None = None, conf: float = 0.55):
        self.model_path = Path(model_path) if model_path else default_model_path()
        self.conf = conf
        self._model: Any = None
        self._error: str = ""

    @property
    def error(self) -> str:
        return self._error

    def ensure_loaded(self) -> bool:
        if self._model is not None:
            return True
        if not self.model_path.exists():
            self._error = f"模型文件不存在: {self.model_path}"
            return False
        try:
            from ultralytics import YOLO
            self._model = YOLO(str(self.model_path))
            self._error = ""
            return True
        except Exception as exc:
            self._error = f"模型加载失败: {type(exc).__name__}: {exc}"
            self._model = None
            return False

    def detect(self, img_bgr: np.ndarray) -> list[dict[str, Any]]:
        """返回 [{class, name, label, confidence, bbox:[x1,y1,x2,y2]}, ...]"""
        if not self.ensure_loaded():
            raise RuntimeError(self._error)
        h, w = img_bgr.shape[:2]
        results = self._model.predict(img_bgr, conf=self.conf, verbose=False)
        dets: list[dict[str, Any]] = []
        for r in results:
            boxes = getattr(r, "boxes", None)
            if boxes is None:
                continue
            for b in boxes:
                try:
                    cls = int(b.cls[0].cpu().numpy())
                    conf = float(b.conf[0].cpu().numpy())
                    x1, y1, x2, y2 = b.xyxy[0].cpu().numpy().tolist()
                except Exception:
                    continue
                x1 = max(0, min(w - 1, int(x1)))
                x2 = max(0, min(w, int(x2)))
                y1 = max(0, min(h - 1, int(y1)))
                y2 = max(0, min(h, int(y2)))
                if x2 <= x1 or y2 <= y1:
                    continue
                dets.append({
                    "class": cls,
                    "name": CLASS_NAMES.get(cls, str(cls)),
                    "label": CLASS_LABELS.get(cls, str(cls)),
                    "confidence": round(conf, 3),
                    "bbox": [x1, y1, x2, y2],
                })
        return dets

    def detect_and_apply(self, img_bgr: np.ndarray, enabled_classes,
                         effect: str = "mosaic", strength: int = 5,
                         bar_count: int = 0) -> tuple[int, list[dict[str, Any]]]:
        """检测并对启用类别的区域打码（原地修改）。返回 (打码区域数, 全部检测)。"""
        dets = self.detect(img_bgr)
        applied = 0
        for d in dets:
            if d["class"] in enabled_classes:
                if apply_effect(img_bgr, d["bbox"], effect, strength, bar_count):
                    applied += 1
                    d["applied"] = True
            else:
                d["applied"] = False
        return applied, dets


# ---------------------------------------------------------------- 水印

def apply_watermark(img_bgr: np.ndarray, wm_rgba: np.ndarray,
                    position: str = "bottom-right", opacity: float = 0.6,
                    scale_pct: float = 15.0, margin_pct: float = 2.0) -> np.ndarray:
    """把 RGBA 水印（numpy, HxWx4, uint8）合成到 BGR 图上，返回新图。

    scale_pct: 水印宽度占图宽的百分比；opacity: 0~1。
    """
    import cv2

    h, w = img_bgr.shape[:2]
    if wm_rgba.ndim != 3 or wm_rgba.shape[2] != 4:
        raise ValueError("水印必须是 RGBA 图像")
    target_w = max(1, int(w * scale_pct / 100.0))
    ratio = target_w / wm_rgba.shape[1]
    target_h = max(1, int(wm_rgba.shape[0] * ratio))
    wm = cv2.resize(wm_rgba, (target_w, target_h),
                    interpolation=cv2.INTER_AREA if ratio < 1 else cv2.INTER_LINEAR)
    margin = int(min(h, w) * margin_pct / 100.0)
    if position == "top-left":
        x, y = margin, margin
    elif position == "top-right":
        x, y = w - target_w - margin, margin
    elif position == "bottom-left":
        x, y = margin, h - target_h - margin
    elif position == "center":
        x, y = (w - target_w) // 2, (h - target_h) // 2
    else:  # bottom-right
        x, y = w - target_w - margin, h - target_h - margin
    x, y = max(0, x), max(0, y)
    x2, y2 = min(w, x + target_w), min(h, y + target_h)
    if x2 <= x or y2 <= y:
        return img_bgr
    wm_crop = wm[: y2 - y, : x2 - x]
    alpha = wm_crop[:, :, 3:4].astype(np.float32) / 255.0 * float(max(0.0, min(1.0, opacity)))
    bgr = wm_crop[:, :, :3].astype(np.float32)
    out = img_bgr.copy()
    roi = out[y:y2, x:x2].astype(np.float32)
    out[y:y2, x:x2] = (roi * (1 - alpha) + bgr * alpha).astype(np.uint8)
    return out


def load_watermark_rgba(path: str | Path) -> np.ndarray:
    """读取水印图为 RGBA numpy 数组（支持中文路径）。"""
    import cv2

    p = Path(path)
    arr = np.frombuffer(p.read_bytes(), dtype=np.uint8)
    img = cv2.imdecode(arr, cv2.IMREAD_UNCHANGED)
    if img is None:
        raise ValueError(f"无法读取水印图: {p}")
    if img.ndim == 2:
        img = cv2.cvtColor(img, cv2.COLOR_GRAY2BGRA)
    elif img.shape[2] == 3:
        img = cv2.cvtColor(img, cv2.COLOR_BGR2BGRA)
    return img


# ---------------------------------------------------------------- 嵌字（字幕/对白文字）

def font_dirs() -> list[Path]:
    """系统字体目录（Windows 全局 + 当前用户）。"""
    import os

    dirs = [Path(os.environ.get("SystemRoot", r"C:\Windows")) / "Fonts"]
    local = os.environ.get("LOCALAPPDATA")
    if local:
        dirs.append(Path(local) / "Microsoft" / "Windows" / "Fonts")
    return [d for d in dirs if d.is_dir()]


def bundled_font_dir() -> Path | None:
    """内置开源精选漫画嵌字字库目录（censor_studio/fonts）。"""
    for cand in (
        resource_path("fonts"),
        Path(__file__).resolve().parent / "fonts",
    ):
        if cand.is_dir():
            return cand
    return None


# 内置开源免费商用漫画嵌字主力字库（SIL OFL 1.1）
CURATED_BUNDLED_FONTS: list[tuple[str, str, str]] = [
    ("LXGWMarkerGothic-Regular.ttf", "⭐ 霞鹜漫黑", "日漫马克笔 · 推荐主力对白/拟声词"),
    ("SweiToothpasteCJKsc-Bold.ttf", "⭐ 狮尾牙膏圆体 Bold", "圆润萌系 · 少女漫/日常对话"),
    ("SmileySans-Oblique.ttf", "⭐ 得意黑", "微斜冲击 · 情绪爆发/拟声词/标题"),
    ("LXGWNeoXiHei.ttf", "⭐ 霞鹜新晰黑", "清透屏显黑体 · 复杂底图高清晰"),
    ("LXGWWenKaiLite-Medium.ttf", "⭐ 霞鹜文楷粗体", "温柔手写 · 内心独白/旁白"),
]

# 从本机系统字库自动甄选最适合嵌字的少量中文备选（告别 600 个字体翻找地狱）
CURATED_SYSTEM_FONTS: list[tuple[str, str, str]] = [
    ("msyhbd.ttc", "💻 微软雅黑粗体", "系统高清晰粗黑"),
    ("舟方日明体.otf", "💻 舟方日明体", "本机日系明朝 · 悬疑/旁白"),
    ("Dengb.ttf", "💻 等线粗体", "系统柔和圆角黑体"),
    ("SIMYOU.TTF", "💻 华文幼圆", "系统圆润幼圆体"),
    ("msyh.ttc", "💻 微软雅黑", "系统通用黑体"),
    ("simhei.ttf", "💻 黑体", "系统粗实传统黑体"),
]


def list_curated_fonts() -> list[dict]:
    """返回面向漫画嵌字精选的少量优质字体（内置开源神字 + 本机优选，共 6~9 款）。"""
    out: list[dict] = []
    seen: set[str] = set()

    bdir = bundled_font_dir()
    if bdir is not None:
        for fname, display, desc in CURATED_BUNDLED_FONTS:
            p = bdir / fname
            if p.exists():
                key = str(p.resolve()).lower()
                if key not in seen:
                    seen.add(key)
                    out.append({
                        "name": display,
                        "label": f"{display} — {desc}",
                        "desc": desc,
                        "path": str(p),
                        "ext": p.suffix.lower(),
                        "group": "bundled",
                        "curated": True,
                        "web_playable": p.suffix.lower() in {".ttf", ".otf", ".woff2"},
                    })

    sys_dirs = font_dirs()
    added_sys = 0
    for fname, display, desc in CURATED_SYSTEM_FONTS:
        if added_sys >= 4:
            break
        found: Path | None = None
        for d in sys_dirs:
            cand = d / fname
            if cand.exists():
                found = cand
                break
        if found is None:
            continue
        key = str(found.resolve()).lower()
        if key not in seen:
            seen.add(key)
            added_sys += 1
            out.append({
                "name": display,
                "label": f"{display} — {desc}",
                "desc": desc,
                "path": str(found),
                "ext": found.suffix.lower(),
                "group": "system",
                "curated": True,
                "web_playable": found.suffix.lower() in {".ttf", ".otf"},
            })
    return out


def list_system_fonts() -> list[tuple[str, str]]:
    """枚举本地字体（含内置漫画字库），返回 [(显示名, 路径)]。"""
    from PIL import ImageFont

    seen: set[str] = set()
    out: list[tuple[str, str]] = []
    scan_dirs: list[Path] = []
    bdir = bundled_font_dir()
    if bdir is not None:
        scan_dirs.append(bdir)
    scan_dirs.extend(font_dirs())

    for d in scan_dirs:
        for p in sorted(d.iterdir()):
            if p.suffix.lower() not in {".ttf", ".ttc", ".otf"}:
                continue
            key = str(p).lower()
            if key in seen:
                continue
            seen.add(key)
            try:
                name = ImageFont.truetype(str(p), 20).getname()[0]
            except Exception:
                name = p.stem
            out.append((f"{name}  ({p.name})", str(p)))
    out.sort(key=lambda t: t[0].lower())
    return out


def default_font_path() -> str:
    """优先使用内置开源漫画字体，找不到再回退系统清晰中文字体。"""
    curated = list_curated_fonts()
    if curated:
        return curated[0]["path"]
    for cand in ("msyhbd.ttc", "msyh.ttc", "msyh.ttf", "simhei.ttf", "simsun.ttc", "Deng.ttf"):
        for d in font_dirs():
            p = d / cand
            if p.exists():
                return str(p)
    fonts = list_system_fonts()
    return fonts[0][1] if fonts else ""


def default_emoji_font_path() -> str:
    """Windows 彩色表情字体（Segoe UI Emoji），找不到返回空串。"""
    for d in font_dirs():
        p = d / "seguiemj.ttf"
        if p.exists():
            return str(p)
    return ""


# emoji / 符号常见 Unicode 区段（落到表情字体渲染）
_EMOJI_RANGES = (
    (0x2190, 0x21FF),    # 箭头
    (0x2300, 0x23FF),    # 杂项技术符号（⌚⏰ 等）
    (0x2460, 0x24FF),    # 带圈数字
    (0x2600, 0x27BF),    # 杂项符号 + 装饰符号（☀♥★ 等）
    (0x2B00, 0x2BFF),    # 补充符号（⭐ 等）
    (0x3030, 0x303D),    # 〰〽
    (0x3297, 0x3299),    # ㊗㊙
    (0x1F000, 0x1FAFF),  # 主 emoji 区
)
# 零宽修饰符：参与字符串但不单独绘制（ZWJ / 变体选择符 / 键帽组合符）
_ZERO_WIDTH = {0x200D, 0xFE0E, 0xFE0F, 0x20E3}


def _is_emoji(ch: str) -> bool:
    o = ord(ch)
    return any(a <= o <= b for a, b in _EMOJI_RANGES)


# ---------------------------------------------------------------- 苹果 emoji 图集（离线 PNG 渲染）

_EMOJI_SHEET_STRIDE = 66   # 图集格子步长（64px 图 + 2px 间隔）
_EMOJI_SHEET_CELL = 64

_emoji_sheet = None        # PIL Image (RGBA)
_emoji_map: dict[str, tuple[int, int]] | None = None
_emoji_maxlen = 1
_emoji_assets_tried = False
_emoji_crop_cache: dict[tuple[str, int], object] = {}


def _load_emoji_assets() -> bool:
    """懒加载苹果 emoji 图集与映射（PyInstaller 打包经 resource_path 兼容）。"""
    global _emoji_sheet, _emoji_map, _emoji_maxlen, _emoji_assets_tried
    if _emoji_assets_tried:
        return _emoji_map is not None
    _emoji_assets_tried = True
    import json

    from PIL import Image

    sheet_p = resource_path("assets", "emoji_apple_sheet.png")
    map_p = resource_path("assets", "emoji_apple_map.json")
    if not (sheet_p.exists() and map_p.exists()):
        return False
    try:
        _emoji_sheet = Image.open(sheet_p).convert("RGBA")
        _emoji_map = {k: tuple(v) for k, v in json.loads(map_p.read_text()).items()}
        _emoji_maxlen = max(k.count("-") + 1 for k in _emoji_map)
        return True
    except Exception:
        _emoji_map = None
        return False


def _tokenize_emoji(text: str) -> list[tuple[str, str]]:
    """把字符串切成 token：
    ("text", 单字符)      —— 主字体渲染
    ("emoji", 码点序列)   —— 苹果图集 PNG 渲染
    ("emoji_font", 单字符) —— 图集没有但属于 emoji 区段，回退系统表情字体
    """
    if _emoji_map is None:
        return [("emoji_font" if _is_emoji(c) else "text", c) for c in text]
    cps = [f"{ord(c):04x}" for c in text]
    tokens: list[tuple[str, str]] = []
    i, n = 0, len(text)
    while i < n:
        for L in range(min(_emoji_maxlen, n - i), 0, -1):
            cand = "-".join(cps[i:i + L])
            if cand in _emoji_map:
                tokens.append(("emoji", cand))
                i += L
                break
        else:
            ch = text[i]
            tokens.append(("emoji_font" if _is_emoji(ch) else "text", ch))
            i += 1
    return tokens


def _emoji_image(code: str, px: int):
    """从图集裁出指定 emoji 并缩放到 px，带缓存。"""
    key = (code, px)
    img = _emoji_crop_cache.get(key)
    if img is not None:
        return img
    from PIL import Image

    x, y = _emoji_map[code]
    cell = _emoji_sheet.crop((x * _EMOJI_SHEET_STRIDE, y * _EMOJI_SHEET_STRIDE,
                              x * _EMOJI_SHEET_STRIDE + _EMOJI_SHEET_CELL,
                              y * _EMOJI_SHEET_STRIDE + _EMOJI_SHEET_CELL))
    img = cell.resize((px, px), Image.LANCZOS)
    if len(_emoji_crop_cache) > 400:
        _emoji_crop_cache.clear()
    _emoji_crop_cache[key] = img
    return img


def _tokens_width(draw, tokens, main_font, emoji_font, emoji_px: int) -> float:
    w = 0.0
    for kind, val in tokens:
        if kind == "emoji":
            w += emoji_px
        elif kind == "emoji_font":
            w += draw.textlength(val, font=emoji_font)
        elif ord(val) not in _ZERO_WIDTH:
            w += draw.textlength(val, font=main_font)
    return w


def _wrap_tokens(draw, text: str, main_font, emoji_font, emoji_px: int,
                 max_width: int) -> list[list[tuple[str, str]]]:
    """按 token 贪心换行（emoji 序列不可拆分）。"""
    lines: list[list[tuple[str, str]]] = []
    for para in text.split("\n"):
        tokens = _tokenize_emoji(para)
        cur: list[tuple[str, str]] = []
        cur_w = 0.0
        for tok in tokens:
            kind, val = tok
            if kind == "emoji":
                w_tok = emoji_px
            elif kind == "emoji_font":
                w_tok = draw.textlength(val, font=emoji_font)
            elif ord(val) in _ZERO_WIDTH:
                w_tok = 0.0
            else:
                w_tok = draw.textlength(val, font=main_font)
            if cur and cur_w + w_tok > max_width:
                lines.append(cur)
                cur = [] if val == " " else [tok]
                cur_w = 0.0 if val == " " else w_tok
            else:
                cur.append(tok)
                cur_w += w_tok
        lines.append(cur)
    return lines or [[("text", "")]]


def draw_text_in_box(img_bgr: np.ndarray, box, text: str, font_path: str,
                     size: int = 32, color: str = "#000000",
                     white_stroke: bool = False, align: str = "center",
                     line_spacing: float = 1.2,
                     emoji_font_path: str | None = None) -> dict:
    """在 img_bgr 的 box 区域内绘制多行文字（原地修改，垂直居中放置）。

    - 若按给定大小放不下，自动逐级缩小直到能放下或到最小 8px。
    - emoji 优先用内置苹果图集（assets/emoji_apple_sheet.png）渲染，
      完整支持 ZWJ 连体 / 国旗 / 键帽 / 肤色；图集缺失的字符回退系统表情字体。
    返回 {"size": 实际字号, "lines": 行数, "shrunk": 是否被自动缩小}。
    """
    import cv2
    from PIL import Image, ImageDraw, ImageFont

    b = _clip_box(img_bgr, box)
    if b is None:
        raise ValueError("嵌字区域太小")
    if not text.strip():
        raise ValueError("文字内容为空")
    if not font_path or not Path(font_path).exists():
        raise ValueError(f"字体文件不存在: {font_path}")
    if emoji_font_path is None:
        emoji_font_path = default_emoji_font_path()
    have_apple = _load_emoji_assets()
    have_emoji_font = bool(emoji_font_path) and Path(emoji_font_path).exists()
    x1, y1, x2, y2 = b
    bw, bh = x2 - x1, y2 - y1

    rgb = cv2.cvtColor(img_bgr, cv2.COLOR_BGR2RGB)
    pil = Image.fromarray(rgb).convert("RGBA")
    draw = ImageDraw.Draw(pil)

    size = max(8, int(size))
    shrunk = False
    pad = 2
    line_h = 0
    total_h = 0
    font = None
    emoji_font = None
    emoji_px = 0
    while True:
        font = ImageFont.truetype(font_path, size)
        emoji_font = ImageFont.truetype(emoji_font_path, size) if have_emoji_font else None
        emoji_px = size + max(1, size // 8)

        pad = max(2, size // 6)
        lines = _wrap_tokens(draw, text, font, emoji_font, emoji_px, bw - pad * 2)
        asc, desc = font.getmetrics()
        if emoji_font is not None:
            ea, ed = emoji_font.getmetrics()
            asc, desc = max(asc, ea), max(desc, ed)
        line_h = max(asc + desc, emoji_px)
        total_h = int(line_h * line_spacing * (len(lines) - 1)) + line_h
        widest = max((_tokens_width(draw, ln, font, emoji_font, emoji_px)
                      for ln in lines), default=0)
        if (total_h <= bh - pad and widest <= bw - pad * 2) or size <= 8:
            break
        size -= 2
        shrunk = True

    stroke_w = max(1, size // 12) if white_stroke else 0
    y = y1 + (bh - total_h) // 2
    for ln in lines:
        w_ln = _tokens_width(draw, ln, font, emoji_font, emoji_px)
        if align == "left":
            tx = x1 + pad
        elif align == "right":
            tx = x2 - pad - w_ln
        else:
            tx = x1 + (bw - w_ln) / 2
        for kind, val in ln:
            if kind == "emoji" and have_apple:
                em = _emoji_image(val, emoji_px)
                pil.paste(em, (int(tx), int(y + (line_h - emoji_px) / 2)), em)
                tx += emoji_px
            elif kind == "emoji_font" and emoji_font is not None:
                draw.text((tx, y), val, font=emoji_font, embedded_color=True)
                tx += draw.textlength(val, font=emoji_font)
            elif ord(val) not in _ZERO_WIDTH:
                draw.text((tx, y), val, font=font, fill=color,
                          stroke_width=stroke_w, stroke_fill="#FFFFFF")
                tx += draw.textlength(val, font=font)
        y += int(line_h * line_spacing)

    img_bgr[:] = cv2.cvtColor(np.array(pil.convert("RGB")), cv2.COLOR_RGB2BGR)
    return {"size": size, "lines": len(lines), "shrunk": shrunk}
