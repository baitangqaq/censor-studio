"""纯本地智能嵌字选位引擎（零额外 API 调用）。

核心算法：
1. 下采样快速构造「视觉重要度/避让代价图」：
   - 线稿与细节梯度能量（Sobel）
   - 局部色彩方差（优先选纯色/柔和留白背景）
   - OpenCV 人脸检测避让（可用时）+ 二次元核心主体/面部区域先验保护
2. 二维积分图（Integral Image）高速滑窗搜索最优留白框
3. 多角色空间分流 + 阅读顺序引导 + 严格防重叠机制
4. 背景/时间（narration）字幕专属顶部/角落转场位偏好
"""
from __future__ import annotations

import math
from typing import Any, Sequence

import cv2
import numpy as np

from script_parser import NARRATION_ROLE_ID

_FACE_CASCADE = None
_FACE_TRIED = False


def _detect_faces_norm(gray_small: np.ndarray) -> list[tuple[float, float, float, float]]:
    """尝试使用 OpenCV 自带 Haar 分类器检测人脸区域，返回归一化坐标。"""
    global _FACE_CASCADE, _FACE_TRIED
    if not _FACE_TRIED:
        _FACE_TRIED = True
        try:
            xml = cv2.data.haarcascades + "haarcascade_frontalface_default.xml"
            clf = cv2.CascadeClassifier(xml)
            if not clf.empty():
                _FACE_CASCADE = clf
        except Exception:
            _FACE_CASCADE = None
    if _FACE_CASCADE is None:
        return []
    h, w = gray_small.shape[:2]
    try:
        faces = _FACE_CASCADE.detectMultiScale(gray_small, scaleFactor=1.12, minNeighbors=4, minSize=(24, 24))
    except Exception:
        return []
    out = []
    for (x, y, fw, fh) in faces:
        out.append((x / w, y / h, (x + fw) / w, (y + fh) / h))
    return out


def build_cost_map(img_bgr: np.ndarray, work_max_side: int = 320) -> tuple[np.ndarray, float]:
    """生成下采样后的避让代价图（值越高越不应该放字），返回 (cost_map_f32, scale)。"""
    h, w = img_bgr.shape[:2]
    scale = min(1.0, float(work_max_side) / max(h, w))
    sw = max(32, int(round(w * scale)))
    sh = max(32, int(round(h * scale)))
    small = cv2.resize(img_bgr, (sw, sh), interpolation=cv2.INTER_AREA)

    gray = cv2.cvtColor(small, cv2.COLOR_BGR2GRAY).astype(np.float32) / 255.0

    # 1. 梯度能量（线稿/细节越密越高）
    gx = cv2.Sobel(gray, cv2.CV_32F, 1, 0, ksize=3)
    gy = cv2.Sobel(gray, cv2.CV_32F, 0, 1, ksize=3)
    grad = np.hypot(gx, gy)
    grad = cv2.GaussianBlur(grad, (11, 11), 0)
    if grad.max() > 1e-6:
        grad /= grad.max()

    # 2. 局部纹理方差（留白背景方差极低）
    lab = cv2.cvtColor(small, cv2.COLOR_BGR2LAB).astype(np.float32) / 255.0
    mean = cv2.GaussianBlur(lab, (13, 13), 0)
    sq_mean = cv2.GaussianBlur(lab * lab, (13, 13), 0)
    var = np.maximum(0.0, sq_mean - mean * mean).mean(axis=2)
    var = np.sqrt(var)
    if var.max() > 1e-6:
        var /= var.max()

    # 3. 画面主体/面部核心保护先验（中心偏上最强保护，四周留白带代价低）
    yy, xx = np.mgrid[0:sh, 0:sw].astype(np.float32)
    nx = xx / max(1, sw - 1)
    ny = yy / max(1, sh - 1)

    # 人物躯干中心椭圆
    body_prior = np.exp(-(((nx - 0.50) / 0.30) ** 2 + ((ny - 0.52) / 0.36) ** 2))
    # 人物面部/帽檐高频区（中上轴）额外强保护，减少压到头饰/帽檐的不适位置
    face_prior = np.exp(-(((nx - 0.50) / 0.25) ** 2 + ((ny - 0.28) / 0.20) ** 2))

    # 画面四边保留舒适呼吸留白（约 3.2%），避免字框死死顶边难看
    edge_penalty = np.zeros((sh, sw), dtype=np.float32)
    margin_x = max(3, int(sw * 0.032))
    margin_y = max(3, int(sh * 0.032))
    edge_penalty[:margin_y, :] = 1.15
    edge_penalty[-margin_y:, :] = 1.15
    edge_penalty[:, :margin_x] = 1.15
    edge_penalty[:, -margin_x:] = 1.15

    cost = 0.45 * grad + 0.35 * var + 0.55 * body_prior + 0.95 * face_prior + edge_penalty

    # 4. 检测到的人脸直接叠加极高保护惩罚
    faces = _detect_faces_norm(cv2.cvtColor(small, cv2.COLOR_BGR2GRAY))
    for fx1, fy1, fx2, fy2 in faces:
        ix1 = max(0, int((fx1 - 0.04) * sw))
        iy1 = max(0, int((fy1 - 0.06) * sh))
        ix2 = min(sw, int((fx2 + 0.04) * sw))
        iy2 = min(sh, int((fy2 + 0.06) * sh))
        cost[iy1:iy2, ix1:ix2] += 3.5

    return cost.astype(np.float32), scale


def _estimate_box_size(
    img_w: int,
    img_h: int,
    text: str,
    font_size: int,
    is_narration: bool = False,
) -> tuple[int, int]:
    """根据文字长度、字号与类型估算舒适的嵌字框宽高（原图像素）。"""
    clean = text.strip()
    n_chars = max(2, len(clean))
    # 中文字符视觉宽度约等于字号，标点/英文略窄
    eff_chars = sum(0.55 if ord(c) < 128 else 1.0 for c in clean)
    eff_chars = max(2.0, eff_chars)

    if is_narration:
        # 背景/时间条：紧凑横向单行或双行胶囊
        target_w = int(eff_chars * font_size * 1.15 + font_size * 1.8)
        bw = max(int(img_w * 0.18), min(int(img_w * 0.88), target_w))
        chars_per_line = max(4.0, (bw - font_size * 1.2) / max(12.0, font_size))
        n_lines = max(1, int(math.ceil(eff_chars / chars_per_line)))
        bh = int(n_lines * font_size * 1.38 + font_size * 0.9)
        return bw, max(int(font_size * 1.8), min(int(img_h * 0.45), bh))

    # 对话框：优先控制在每行 8~14 个中文字符，大字号自动放宽最大宽度避免被旧上限强行压小
    if eff_chars <= 8:
        ideal_cpl = max(5.0, eff_chars + 0.5)
    elif eff_chars <= 22:
        ideal_cpl = 10.5
    elif eff_chars <= 40:
        ideal_cpl = 12.5
    else:
        ideal_cpl = 14.5

    raw_w = int(ideal_cpl * font_size * 1.08 + font_size * 0.9)
    min_w = int(img_w * 0.18)
    max_w = int(img_w * 0.88)
    bw = max(min_w, min(max_w, raw_w))

    actual_cpl = max(2.5, (bw - font_size * 0.6) / max(12.0, font_size * 1.02))
    # 考虑显式换行
    explicit_lines = clean.split("\n")
    total_lines = 0
    for ln in explicit_lines:
        lc = sum(0.55 if ord(c) < 128 else 1.0 for c in ln)
        total_lines += max(1, int(math.ceil(max(1.0, lc) / actual_cpl)))

    bh = int(total_lines * font_size * 1.32 + font_size * 0.85)
    bh = max(int(font_size * 1.8), min(int(img_h * 0.82), bh))
    return bw, bh


def resize_box_for_font(
    box: Sequence[float],
    text: str,
    font_size: int,
    img_w: int,
    img_h: int,
    is_narration: bool = False,
) -> list[int]:
    """保持字框中心位置不变，按新字号重算舒适的边界框并钳制在图片内。"""
    if not box or len(box) < 4:
        return [20, 20, min(img_w - 20, 320), min(img_h - 20, 140)]
    cx = (float(box[0]) + float(box[2])) * 0.5
    cy = (float(box[1]) + float(box[3])) * 0.5
    bw, bh = _estimate_box_size(img_w, img_h, text or "台词", max(10, int(font_size)), is_narration=is_narration)
    bw = min(max(32, img_w - 16), bw)
    bh = min(max(24, img_h - 16), bh)
    x1 = int(round(max(8.0, min(img_w - 8.0 - bw, cx - bw * 0.5))))
    y1 = int(round(max(8.0, min(img_h - 8.0 - bh, cy - bh * 0.5))))
    return [x1, y1, x1 + bw, y1 + bh]


def _find_best_rect(
    cost_map: np.ndarray,
    bw_s: int,
    bh_s: int,
    pref_x: float | None,
    pref_y: float | None,
    pref_weight: float = 0.25,
    is_narration: bool = False,
) -> tuple[int, int, int, int]:
    """用二维积分图在 cost_map 上快速找到最优 (x1, y1, x2, y2)。"""
    sh, sw = cost_map.shape[:2]
    bw_s = max(8, min(sw - 4, bw_s))
    bh_s = max(8, min(sh - 4, bh_s))

    margin_x = max(2, int(sw * 0.025))
    margin_y = max(2, int(sh * 0.025))
    max_x = max(margin_x, sw - bw_s - margin_x)
    max_y = max(margin_y, sh - bh_s - margin_y)

    integ = cv2.integral(cost_map.astype(np.float64))
    area = float(bw_s * bh_s)

    step = max(2, min(bw_s, bh_s) // 6)
    best_score = float("inf")
    best_xy = (margin_x, margin_y)

    for y in range(margin_y, max_y + 1, step):
        cy = (y + bh_s * 0.5) / sh
        # 旁白强偏好顶部或底部边缘
        nar_pen = 0.0
        if is_narration:
            if cy > 0.24 and cy < 0.80:
                nar_pen = 1.6
        for x in range(margin_x, max_x + 1, step):
            cx = (x + bw_s * 0.5) / sw
            s = (
                integ[y + bh_s, x + bw_s]
                - integ[y, x + bw_s]
                - integ[y + bh_s, x]
                + integ[y, x]
            ) / area
            score = s + nar_pen
            if pref_x is not None:
                score += pref_weight * abs(cx - pref_x)
            if pref_y is not None:
                score += pref_weight * 0.85 * abs(cy - pref_y)
            if score < best_score:
                best_score = score
                best_xy = (x, y)

    bx, by = best_xy
    return bx, by, bx + bw_s, by + bh_s


def auto_place_boxes(
    img_bgr: np.ndarray,
    boxes_or_items: Sequence[dict[str, Any]],
    roles_map: dict[str, dict[str, Any]],
    default_font: str = "",
) -> list[dict[str, Any]]:
    """为单张图片的一组待嵌字条目自动计算无重叠、避脸、按角色分流的坐标框。"""
    return auto_place_incremental(img_bgr, [], boxes_or_items, roles_map, default_font=default_font)


def auto_place_incremental(
    img_bgr: np.ndarray,
    existing_boxes: Sequence[dict[str, Any]],
    new_items: Sequence[dict[str, Any]],
    roles_map: dict[str, dict[str, Any]],
    default_font: str = "",
) -> list[dict[str, Any]]:
    """增量本地智能选位：保留 existing_boxes 原坐标不动，只为 new_items 找避脸且不与旧框重叠的留白区。"""
    h, w = img_bgr.shape[:2]
    kept = [dict(b) for b in existing_boxes]
    if not new_items:
        return kept

    cost_map, scale = build_cost_map(img_bgr, work_max_side=320)
    sh, sw = cost_map.shape[:2]
    pad_s = max(4, int(round(min(sw, sh) * 0.025)))

    # 先把图上已存在的字框区域全部锁死在代价图中，确保新加台词绝不覆盖旧框
    for eb in kept:
        box = eb.get("box")
        if not box or len(box) < 4:
            continue
        x1s = max(0, int(round(box[0] * scale)) - pad_s)
        y1s = max(0, int(round(box[1] * scale)) - pad_s)
        x2s = min(sw, int(round(box[2] * scale)) + pad_s)
        y2s = min(sh, int(round(box[3] * scale)) + pad_s)
        cost_map[y1s:y2s, x1s:x2s] += 28.0

    # 统计本图（含已有 + 新增）非旁白角色，分配左右空间偏好
    non_nar_roles: list[str] = []
    for it in list(kept) + list(new_items):
        rid = it.get("role_id", "")
        if rid and rid != NARRATION_ROLE_ID and rid not in non_nar_roles:
            non_nar_roles.append(rid)

    role_pref_x: dict[str, float] = {}
    if len(non_nar_roles) == 1:
        role_pref_x[non_nar_roles[0]] = 0.22
    elif len(non_nar_roles) >= 2:
        for i, rid in enumerate(non_nar_roles):
            role_pref_x[rid] = 0.20 if (i % 2 == 0) else 0.80

    indexed = list(enumerate(new_items))
    nar_list = [(i, it) for i, it in indexed if it.get("role_id") == NARRATION_ROLE_ID or it.get("kind") == "narration"]
    dlg_list = [(i, it) for i, it in indexed if not (it.get("role_id") == NARRATION_ROLE_ID or it.get("kind") == "narration")]

    auto_base_size = max(24, min(64, int(round(min(w, h) * 0.036))))
    placed_by_orig_idx: dict[int, list[int]] = {}

    # 1. 背景/时间条优先放顶部角落
    for k, (orig_idx, it) in enumerate(nar_list):
        role = roles_map.get(NARRATION_ROLE_ID, {})
        size = int(it.get("size") or role.get("size") or max(22, int(auto_base_size * 0.85)))
        text = str(it.get("text", "")).strip()
        bw, bh = _estimate_box_size(w, h, text, size, is_narration=True)
        bw_s = max(8, int(round(bw * scale)))
        bh_s = max(8, int(round(bh * scale)))
        x1s, y1s, x2s, y2s = _find_best_rect(
            cost_map, bw_s, bh_s,
            pref_x=0.22 if k == 0 else 0.78,
            pref_y=0.08,
            pref_weight=0.45,
            is_narration=True,
        )
        cost_map[max(0, y1s - pad_s):min(sh, y2s + pad_s), max(0, x1s - pad_s):min(sw, x2s + pad_s)] += 28.0
        placed_by_orig_idx[orig_idx] = [
            int(round(x1s / scale)),
            int(round(y1s / scale)),
            min(w, int(round(x2s / scale))),
            min(h, int(round(y2s / scale))),
        ]

    # 2. 对话与心理独白按顺序避让排布
    existing_dlg_cnt = sum(1 for b in kept if b.get("role_id") != NARRATION_ROLE_ID and b.get("kind") != "narration")
    total_dlg = max(1, existing_dlg_cnt + len(dlg_list))
    for step_idx, (orig_idx, it) in enumerate(dlg_list):
        rid = it.get("role_id", "")
        role = roles_map.get(rid, {})
        size = int(it.get("size") or role.get("size") or auto_base_size)
        text = str(it.get("text", "")).strip()
        bw, bh = _estimate_box_size(w, h, text, size, is_narration=False)
        bw_s = max(8, int(round(bw * scale)))
        bh_s = max(8, int(round(bh * scale)))

        order_pos = existing_dlg_cnt + step_idx
        if total_dlg == 1:
            pref_y = 0.22
        else:
            pref_y = 0.16 + 0.68 * (order_pos / max(1, total_dlg - 1))
        pref_x = role_pref_x.get(rid, 0.24 if order_pos % 2 == 0 else 0.76)

        x1s, y1s, x2s, y2s = _find_best_rect(
            cost_map, bw_s, bh_s,
            pref_x=pref_x,
            pref_y=pref_y,
            pref_weight=0.28,
            is_narration=False,
        )
        cost_map[max(0, y1s - pad_s):min(sh, y2s + pad_s), max(0, x1s - pad_s):min(sw, x2s + pad_s)] += 28.0
        placed_by_orig_idx[orig_idx] = [
            int(round(x1s / scale)),
            int(round(y1s / scale)),
            min(w, int(round(x2s / scale))),
            min(h, int(round(y2s / scale))),
        ]

    out = list(kept)
    for orig_idx, it in enumerate(new_items):
        nb = dict(it)
        nb["box"] = placed_by_orig_idx[orig_idx]
        if not nb.get("size"):
            rid = nb.get("role_id", "")
            role = roles_map.get(rid, {})
            nb["size"] = int(role.get("size") or auto_base_size)
        if "font" not in nb:
            nb["font"] = ""
        out.append(nb)
    return out
