"""涂抹式打码引擎与增强版嵌字合成（复用 censor_core 底层能力）。

特性：
- 任意轨迹画笔 Mask 打码：支持马赛克（全局网格对齐防接缝）、高斯模糊、纯色、黑条、沿轨迹爱心贴图
- 橡皮擦局部还原原图（带可调边缘羽化）
- 增强版独立字框渲染：继承 censor_core 的离线 Apple Emoji 图集与多行自动缩字，新增自定义描边色与可选底条（适合背景/时间字幕）
"""
from __future__ import annotations

import math
import random
from pathlib import Path
from typing import Iterable, Sequence

import cv2
import numpy as np

import censor_core as core


def _parse_hex_bgr(color: str | Sequence[int], default=(0, 0, 0)) -> tuple[int, int, int]:
    if isinstance(color, (list, tuple)) and len(color) >= 3:
        return int(color[0]), int(color[1]), int(color[2])
    if isinstance(color, str):
        s = color.strip().lstrip("#")
        if len(s) == 3:
            s = "".join(c * 2 for c in s)
        if len(s) == 6:
            try:
                r = int(s[0:2], 16)
                g = int(s[2:4], 16)
                b = int(s[4:6], 16)
                return b, g, r
            except ValueError:
                pass
    return default


def _parse_hex_rgba(color: str, alpha: int = 255) -> tuple[int, int, int, int]:
    b, g, r = _parse_hex_bgr(color, default=(0, 0, 0))
    return r, g, b, max(0, min(255, int(alpha)))


def _build_stroke_roi_and_mask(
    img_shape: tuple[int, int],
    points: Sequence[Sequence[float]],
    radius: int,
    feather: int = 0,
    align_grid: int = 1,
) -> tuple[tuple[int, int, int, int], np.ndarray] | None:
    """根据轨迹点列构造裁剪 ROI 与 [0, 1] float32 单通道羽化遮罩。"""
    if not points:
        return None
    h, w = img_shape[:2]
    r = max(2, int(radius))
    f = max(0, int(feather))

    pts = [(int(round(p[0])), int(round(p[1]))) for p in points if len(p) >= 2]
    if not pts:
        return None

    xs = [p[0] for p in pts]
    ys = [p[1] for p in pts]
    pad = r + f * 2 + 8
    x1 = max(0, min(xs) - pad)
    y1 = max(0, min(ys) - pad)
    x2 = min(w, max(xs) + pad)
    y2 = min(h, max(ys) + pad)

    if align_grid > 1:
        x1 = (x1 // align_grid) * align_grid
        y1 = (y1 // align_grid) * align_grid

    if x2 - x1 < 2 or y2 - y1 < 2:
        return None

    mask = np.zeros((y2 - y1, x2 - x1), dtype=np.uint8)
    local_pts = [(x - x1, y - y1) for x, y in pts]

    if len(local_pts) == 1:
        cv2.circle(mask, local_pts[0], r, 255, -1, lineType=cv2.LINE_AA)
    else:
        for i in range(len(local_pts) - 1):
            cv2.line(mask, local_pts[i], local_pts[i + 1], 255, thickness=r * 2, lineType=cv2.LINE_AA)
        cv2.circle(mask, local_pts[0], r, 255, -1, lineType=cv2.LINE_AA)
        cv2.circle(mask, local_pts[-1], r, 255, -1, lineType=cv2.LINE_AA)

    if f > 0:
        k = (f * 2) | 1
        mask = cv2.GaussianBlur(mask, (k, k), 0)

    alpha = mask.astype(np.float32) / 255.0
    return (x1, y1, x2, y2), alpha


def apply_brush_stroke(
    work_bgr: np.ndarray,
    orig_bgr: np.ndarray,
    points: Sequence[Sequence[float]],
    radius: int = 28,
    effect: str = "mosaic",
    strength: int = 5,
    feather: int = 4,
    erase: bool = False,
    solid_color: str = "#000000",
) -> bool:
    """沿画笔轨迹对 work_bgr 原地执行打码或橡皮擦还原。"""
    if not points:
        return False

    h, w = work_bgr.shape[:2]
    r = max(2, int(radius))

    # 橡皮擦：按羽化遮罩平滑还原原图
    if erase:
        res = _build_stroke_roi_and_mask((h, w), points, r, feather=max(2, feather))
        if res is None:
            return False
        (x1, y1, x2, y2), alpha = res
        a3 = alpha[:, :, None]
        roi_w = work_bgr[y1:y2, x1:x2].astype(np.float32)
        roi_o = orig_bgr[y1:y2, x1:x2].astype(np.float32)
        work_bgr[y1:y2, x1:x2] = np.clip(roi_w * (1.0 - a3) + roi_o * a3, 0, 255).astype(np.uint8)
        return True

    # 爱心沿轨迹点贴图
    if effect == "heart":
        template = core._load_heart()
        if template is None:
            return False
        th, tw = template.shape[:2]
        scale = max(0.25, (r * 2.1) / max(tw, th))
        step = max(8.0, r * 1.15)
        placed = False
        last_pt = None
        acc = step
        for p in points:
            if len(p) < 2:
                continue
            cx, cy = float(p[0]), float(p[1])
            if last_pt is None:
                rng = random.Random(int(cx * 31 + cy * 17))
                core._paste_one_heart(work_bgr, int(cx), int(cy), scale * rng.uniform(0.88, 1.12), rng.uniform(-22, 22))
                last_pt = (cx, cy)
                acc = 0.0
                placed = True
                continue
            dx, dy = cx - last_pt[0], cy - last_pt[1]
            dist = math.hypot(dx, dy)
            if dist < 1e-3:
                continue
            ux, uy = dx / dist, dy / dist
            traveled = 0.0
            while acc + (dist - traveled) >= step:
                need = step - acc
                nx = last_pt[0] + ux * (traveled + need)
                ny = last_pt[1] + uy * (traveled + need)
                rng = random.Random(int(nx * 73 + ny * 37))
                core._paste_one_heart(work_bgr, int(nx), int(ny), scale * rng.uniform(0.85, 1.15), rng.uniform(-24, 24))
                traveled += need
                acc = 0.0
                placed = True
            acc += dist - traveled
            last_pt = (cx, cy)
        return placed

    # 马赛克按整图网格对齐，连续补涂无拼缝
    align = 1
    block_size = 8
    if effect == "mosaic":
        base_bs = max(6, min(h, w) // 140)
        block_size = max(3, int(base_bs * (0.5 + strength / 5.0)))
        align = block_size

    res = _build_stroke_roi_and_mask((h, w), points, r, feather=feather, align_grid=align)
    if res is None:
        return False
    (x1, y1, x2, y2), alpha = res
    roi_src = orig_bgr[y1:y2, x1:x2]
    roi_cur = work_bgr[y1:y2, x1:x2]
    rh, rw = roi_src.shape[:2]

    if effect == "mosaic":
        # 用 orig_bgr 作为源，防止反复来回涂抹越涂越糊或产生重影
        small_w = max(1, int(math.ceil(rw / block_size)))
        small_h = max(1, int(math.ceil(rh / block_size)))
        # 裁成整块倍数再缩放，保证相邻两笔像素块完美对齐
        pad_w = small_w * block_size
        pad_h = small_h * block_size
        if pad_w != rw or pad_h != rh:
            padded = cv2.copyMakeBorder(roi_src, 0, pad_h - rh, 0, pad_w - rw, cv2.BORDER_REPLICATE)
        else:
            padded = roi_src
        small = cv2.resize(padded, (small_w, small_h), interpolation=cv2.INTER_AREA)
        pixelated = cv2.resize(small, (pad_w, pad_h), interpolation=cv2.INTER_NEAREST)[:rh, :rw]
        k = max(3, (block_size // 4) | 1)
        effect_roi = cv2.GaussianBlur(pixelated, (k, k), 0)
    elif effect == "blur":
        k = max(15, (min(max(r * 2, 30), min(rh, rw)) // 2) | 1)
        k = k + (strength - 5) * 4
        k = max(11, min(151, k | 1))
        effect_roi = cv2.GaussianBlur(roi_src, (k, k), sigmaX=k / 2.2)
    elif effect == "solid":
        bgr = _parse_hex_bgr(solid_color, default=(0, 0, 0))
        effect_roi = np.full_like(roi_src, bgr)
    elif effect == "bar":
        # 日式横条遮罩：在轨迹区域内按条纹间距绘制纯黑横条
        effect_roi = roi_cur.copy()
        period = max(10, int(28 - strength * 1.6))
        bar_h = max(4, int(period * 0.55))
        for gy in range((y1 // period) * period, y2, period):
            ly1 = max(0, gy - y1)
            ly2 = min(rh, gy + bar_h - y1)
            if ly2 > ly1:
                effect_roi[ly1:ly2, :] = 0
    else:
        return False

    a3 = alpha[:, :, None]
    blended = roi_cur.astype(np.float32) * (1.0 - a3) + effect_roi.astype(np.float32) * a3
    work_bgr[y1:y2, x1:x2] = np.clip(blended, 0, 255).astype(np.uint8)
    return True


def _is_light_hex(color: str) -> bool:
    s = (color or "#FFFFFF").strip().lstrip("#")
    if len(s) == 3:
        s = "".join(c * 2 for c in s)
    if len(s) < 6:
        return True
    try:
        r, g, b = int(s[0:2], 16), int(s[2:4], 16), int(s[4:6], 16)
        return (0.299 * r + 0.587 * g + 0.114 * b) >= 150
    except Exception:
        return True


def draw_text_box_enhanced(
    img_bgr: np.ndarray,
    box: Sequence[float],
    text: str,
    font_path: str,
    size: int = 36,
    color: str = "#000000",
    stroke: bool = True,
    stroke_color: str = "#FFFFFF",
    stroke_width_ratio: float = 1.0,
    align: str = "center",
    bg_enabled: bool = False,
    bg_color: str = "#111827",
    bg_opacity: float = 0.72,
    line_spacing: float = 1.24,
    style_preset: str = "comic",
) -> dict:
    """增强版专业漫画嵌字渲染：
    - comic（默认）：饱满圆润外描边 + 自适应柔和外暗投影（白边在纯白皮肤/床单上也清晰弹起）；
    - bold：超粗醒目描边 + 强化外阴影，专治高对比复杂画面；
    - card：柔和雾面半透底框保底 + 清晰描边；
    - clean：轻量单层描边，无外投影。
    """
    from PIL import Image, ImageDraw, ImageFilter, ImageFont

    b = core._clip_box(img_bgr, box)
    if b is None or not text or not text.strip():
        return {"size": size, "lines": 0, "shrunk": False}
    if not font_path or not Path(font_path).exists():
        font_path = core.default_font_path()
    if not font_path or not Path(font_path).exists():
        raise ValueError(f"字体文件不存在: {font_path}")

    preset = str(style_preset or "comic").strip().lower()
    if preset not in {"comic", "bold", "card", "clean"}:
        preset = "comic"
    eff_bg_enabled = bool(bg_enabled) or (preset == "card")
    eff_bg_color = bg_color
    eff_bg_opacity = bg_opacity
    if preset == "card" and not bg_enabled:
        eff_bg_color = "#0F172A"
        eff_bg_opacity = 0.62

    emoji_font_path = core.default_emoji_font_path()
    have_apple = core._load_emoji_assets()
    have_emoji_font = bool(emoji_font_path) and Path(emoji_font_path).exists()

    x1, y1, x2, y2 = b
    bw, bh = x2 - x1, y2 - y1
    img_h, img_w = img_bgr.shape[:2]

    rgb = cv2.cvtColor(img_bgr, cv2.COLOR_BGR2RGB)
    pil = Image.fromarray(rgb).convert("RGBA")
    overlay = Image.new("RGBA", pil.size, (0, 0, 0, 0))
    odraw = ImageDraw.Draw(overlay)

    size = max(10, int(size))
    shrunk = False
    cx = (x1 + x2) / 2.0
    cy = (y1 + y2) / 2.0
    max_canvas_w = max(32, img_w - 16)
    max_canvas_h = max(32, img_h - 16)
    pad_x = max(10, size // 3) if eff_bg_enabled else max(6, size // 5)
    pad_y = max(8, size // 4) if eff_bg_enabled else max(4, size // 5)

    while True:
        font = ImageFont.truetype(font_path, size)
        emoji_font = ImageFont.truetype(emoji_font_path, size) if have_emoji_font else None
        emoji_px = size + max(1, size // 8)
        pad_x = max(10, size // 3) if eff_bg_enabled else max(6, size // 5)
        pad_y = max(8, size // 4) if eff_bg_enabled else max(4, size // 5)

        # 尊重用户设定的字号：若字框偏窄，允许自动放宽换行宽；仅当超出整张图尺寸时才缩放字号
        eff_bw = min(max_canvas_w, max(bw, int(size * 4.5) + pad_x * 2))
        avail_w = max(16, eff_bw - pad_x * 2)
        lines = core._wrap_tokens(odraw, text, font, emoji_font, emoji_px, avail_w)
        asc, desc = font.getmetrics()
        if emoji_font is not None:
            ea, ed = emoji_font.getmetrics()
            asc, desc = max(asc, ea), max(desc, ed)
        line_h = max(asc + desc, emoji_px)
        total_h = int(line_h * line_spacing * (len(lines) - 1)) + line_h
        widest = max((core._tokens_width(odraw, ln, font, emoji_font, emoji_px) for ln in lines), default=0)
        if (total_h <= max_canvas_h - pad_y * 2 and widest <= max_canvas_w - pad_x * 2) or size <= 10:
            break
        size -= 2
        shrunk = True

    # 按中心点定位并钳制在画面内，确保大字号不会裁出画布外
    draw_w = max(bw, min(max_canvas_w, int(widest) + pad_x * 2))
    draw_h = max(bh, min(max_canvas_h, total_h + pad_y * 2))
    dx1 = int(round(max(8.0, min(img_w - 8.0 - draw_w, cx - draw_w / 2.0))))
    dy1 = int(round(max(8.0, min(img_h - 8.0 - draw_h, cy - draw_h / 2.0))))
    dx2 = dx1 + draw_w

    if eff_bg_enabled:
        bg_rgba = _parse_hex_rgba(eff_bg_color, int(255 * max(0.0, min(1.0, eff_bg_opacity))))
        bg_h = min(draw_h, total_h + pad_y * 2)
        bg_w = min(draw_w, int(widest) + pad_x * 2)
        by1 = dy1 + (draw_h - bg_h) // 2
        by2 = by1 + bg_h
        if align == "left":
            bx1 = dx1
        elif align == "right":
            bx1 = dx2 - bg_w
        else:
            bx1 = dx1 + (draw_w - bg_w) // 2
        bx2 = bx1 + bg_w
        radius = max(8, min(20, bg_h // 4))
        border_rgba = (255, 255, 255, 42) if preset == "card" else None
        odraw.rounded_rectangle([bx1, by1, bx2, by2], radius=radius, fill=bg_rgba, outline=border_rgba, width=1 if border_rgba else 0)

    # 专业漫画描边粗细（相对字号比例自适配，避免大字描边太薄或小字糊死）
    preset_mult = {"comic": 1.0, "bold": 1.38, "card": 0.92, "clean": 0.72}.get(preset, 1.0)
    ratio = max(0.5, min(2.2, float(stroke_width_ratio or 1.0))) * preset_mult
    stroke_w = max(2, int(round(size * 0.14 * ratio))) if stroke else 0

    # 先计算每行每个字符的精确绘制坐标，便于局部阴影层与文字层复用
    glyph_runs: list[tuple[str, str, float, float]] = []
    y = dy1 + (draw_h - total_h) // 2
    for ln in lines:
        w_ln = core._tokens_width(odraw, ln, font, emoji_font, emoji_px)
        if align == "left":
            tx = dx1 + pad_x
        elif align == "right":
            tx = dx2 - pad_x - w_ln
        else:
            tx = dx1 + (draw_w - w_ln) / 2
        for kind, val in ln:
            if kind == "emoji" and have_apple:
                glyph_runs.append(("emoji", val, tx, y))
                tx += emoji_px
            elif kind == "emoji_font" and emoji_font is not None:
                glyph_runs.append(("emoji_font", val, tx, y))
                tx += odraw.textlength(val, font=emoji_font)
            elif ord(val) not in core._ZERO_WIDTH:
                glyph_runs.append(("text", val, tx, y))
                tx += odraw.textlength(val, font=font)
        y += int(line_h * line_spacing)

    # 自适应柔和外投影（局部 ROI 模糊，毫秒级开销；彻底解决白边叠在白底发虚的问题）
    use_halo = bool(stroke) and preset in {"comic", "bold"} and not eff_bg_enabled
    if use_halo and glyph_runs:
        blur_r = max(1.8, min(10.0, size * (0.095 if preset == "bold" else 0.075)))
        sh_dy = max(1, int(round(size * 0.04)))
        sh_sw = stroke_w + max(1, int(round(size * (0.045 if preset == "bold" else 0.03))))
        halo_pad = int(blur_r * 3 + sh_sw + sh_dy + 8)
        rx1 = max(0, dx1 - halo_pad)
        ry1 = max(0, dy1 - halo_pad)
        rx2 = min(img_w, dx2 + halo_pad)
        ry2 = min(img_h, dy1 + draw_h + halo_pad)
        if rx2 > rx1 and ry2 > ry1:
            sh_img = Image.new("RGBA", (rx2 - rx1, ry2 - ry1), (0, 0, 0, 0))
            sh_draw = ImageDraw.Draw(sh_img)
            light_stroke = _is_light_hex(stroke_color)
            if light_stroke:
                sh_alpha = 175 if preset == "bold" else 142
                sh_rgba = (15, 23, 42, sh_alpha)
            else:
                sh_alpha = 135 if preset == "bold" else 105
                sh_rgba = (0, 0, 0, sh_alpha)
            for kind, val, tx, ty in glyph_runs:
                if kind == "text":
                    sh_draw.text(
                        (tx - rx1, ty - ry1 + sh_dy),
                        val,
                        font=font,
                        fill=sh_rgba,
                        stroke_width=sh_sw,
                        stroke_fill=sh_rgba,
                    )
            sh_img = sh_img.filter(ImageFilter.GaussianBlur(radius=blur_r))
            overlay.alpha_composite(sh_img, (rx1, ry1))

    # 绘制清晰饱满的描边 + 字芯 + Emoji
    for kind, val, tx, ty in glyph_runs:
        if kind == "emoji" and have_apple:
            em = core._emoji_image(val, emoji_px)
            overlay.paste(em, (int(tx), int(ty + (line_h - emoji_px) / 2)), em)
        elif kind == "emoji_font" and emoji_font is not None:
            odraw.text((tx, ty), val, font=emoji_font, embedded_color=True)
        elif kind == "text":
            odraw.text(
                (tx, ty),
                val,
                font=font,
                fill=color,
                stroke_width=stroke_w,
                stroke_fill=stroke_color,
            )

    composed = Image.alpha_composite(pil, overlay).convert("RGB")
    img_bgr[:] = cv2.cvtColor(np.array(composed), cv2.COLOR_RGB2BGR)
    return {"size": size, "lines": len(lines), "shrunk": shrunk}


def composite_full_image(
    work_bgr: np.ndarray,
    text_boxes: Iterable[dict],
    roles_map: dict[str, dict],
    default_font_path: str,
    watermark_rgba: np.ndarray | None = None,
    wm_cfg: dict | None = None,
) -> np.ndarray:
    """按严格图层顺序合成最终图像：打码后底图 → 独立嵌字层 → 水印层。"""
    out = work_bgr.copy()
    cfg = wm_cfg or {}
    style_preset = str(cfg.get("text_style_preset") or "comic")
    stroke_scale = float(cfg.get("text_stroke_scale") or 1.0)
    for tb in text_boxes:
        if not tb.get("enabled", True):
            continue
        text = str(tb.get("text", "")).strip()
        if not text:
            continue
        role_id = tb.get("role_id", "")
        role = roles_map.get(role_id, {}) if role_id else {}

        # 样式优先取字框单独覆写，否则继承角色统一样式
        font_path = tb.get("font") or role.get("font") or default_font_path
        size = int(tb.get("size") or role.get("size") or 36)
        color = tb.get("color") or role.get("color") or "#111111"
        stroke = tb["stroke"] if "stroke" in tb and tb["stroke"] is not None else role.get("stroke", True)
        stroke_color = tb.get("stroke_color") or role.get("stroke_color") or "#FFFFFF"
        align = tb.get("align") or role.get("align") or "center"
        bg_enabled = tb["bg_enabled"] if "bg_enabled" in tb and tb["bg_enabled"] is not None else role.get("bg_enabled", False)
        bg_color = tb.get("bg_color") or role.get("bg_color") or "#111827"
        bg_opacity = float(tb.get("bg_opacity") if tb.get("bg_opacity") is not None else role.get("bg_opacity", 0.72))

        try:
            draw_text_box_enhanced(
                out,
                tb["box"],
                text=text,
                font_path=font_path,
                size=size,
                color=color,
                stroke=bool(stroke),
                stroke_color=stroke_color,
                stroke_width_ratio=stroke_scale,
                align=align,
                bg_enabled=bool(bg_enabled),
                bg_color=bg_color,
                bg_opacity=bg_opacity,
                style_preset=style_preset,
            )
        except Exception:
            continue

    if watermark_rgba is not None and wm_cfg and wm_cfg.get("wm_enabled"):
        out = core.apply_watermark(
            out,
            watermark_rgba,
            position=wm_cfg.get("wm_position", "bottom-right"),
            opacity=float(wm_cfg.get("wm_opacity", 60)) / 100.0,
            scale_pct=float(wm_cfg.get("wm_scale", 15)),
        )
    return out
