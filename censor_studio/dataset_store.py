"""自动打码分割数据集手动留存、自检与打包模块（严格遵循 docs/DATASET_CONTRIBUTION_SPEC.md v1.0）。

特性：
- 独立维护原尺寸 8-bit 灰度选区蒙版运算（画笔羽化叠加、橡皮擦羽化扣减、矩形/自动框叠加）
- 贡献者 ID 校验与硬件标识单向 SHA-256 脱敏生成（绝不暴露原始硬件 ID）
- 逐字节无损复制干净原图（严禁重编码、严禁覆盖已存在原图）
- 支持正样本、全黑负样本（严禁覆盖已有正样本）、二次补码增量蒙版与显式覆盖修正
- 严格脱敏 records.jsonl（绝不写入绝对路径、原文件名、硬件 ID 或台词）
- 一键临时目录自检校验与交付 ZIP 打包（合并增量蒙版、补齐全黑负样本、位深与尺寸校验）
"""
from __future__ import annotations

import hashlib
import io
import json
import os
import re
import subprocess
import sys
import tempfile
import uuid
import zipfile
from datetime import datetime
from pathlib import Path
from typing import Any, Sequence

import cv2
import numpy as np
from PIL import Image

import brush_censor
import censor_core as core

DATASET_IMAGE_EXTS = {".jpg", ".jpeg", ".png", ".webp"}
CONTRIBUTOR_RE = re.compile(r"^[a-z0-9]{2,16}$")
SAMPLE_ID_RE = re.compile(r"^[a-z0-9_]+$")


# ---------------------------------------------------------------- 选区蒙版同步运算

def empty_mask_for_image(img_bgr: np.ndarray) -> np.ndarray:
    h, w = img_bgr.shape[:2]
    return np.zeros((h, w), dtype=np.uint8)


def apply_brush_to_mask(
    mask: np.ndarray,
    points: Sequence[Sequence[float]],
    radius: int = 28,
    feather: int = 4,
    erase: bool = False,
) -> bool:
    """复用 brush_censor 的几何轨迹与羽化参数，原地更新 8-bit 选区蒙版。"""
    if not points:
        return False
    h, w = mask.shape[:2]
    eff_feather = max(2, feather) if erase else feather
    res = brush_censor._build_stroke_roi_and_mask((h, w), points, radius, feather=eff_feather)
    if res is None:
        return False
    (x1, y1, x2, y2), alpha = res
    roi = mask[y1:y2, x1:x2]
    if erase:
        updated = np.clip(np.round(roi.astype(np.float32) * (1.0 - alpha)), 0, 255).astype(np.uint8)
    else:
        stroke_u8 = np.clip(np.round(alpha * 255.0), 0, 255).astype(np.uint8)
        updated = np.maximum(roi, stroke_u8)
    if np.array_equal(roi, updated):
        return False
    mask[y1:y2, x1:x2] = updated
    return True


def apply_rect_to_mask(mask: np.ndarray, box: Sequence[float]) -> bool:
    """将裁剪后的矩形选框原地写入选区蒙版。"""
    b = core._clip_box(mask, box)
    if b is None:
        return False
    x1, y1, x2, y2 = b
    roi = mask[y1:y2, x1:x2]
    if np.all(roi == 255):
        return False
    roi[:] = 255
    return True


def apply_boxes_to_mask(mask: np.ndarray, boxes: Sequence[Sequence[float]]) -> bool:
    changed = False
    for box in boxes:
        if apply_rect_to_mask(mask, box):
            changed = True
    return changed


# ---------------------------------------------------------------- 贡献者身份与脱敏哈希

def validate_contributor_id(cid: str, *, allow_empty: bool = True) -> str:
    s = str(cid or "").strip()
    if not s:
        if allow_empty:
            return ""
        raise ValueError("贡献者 ID 不能为空（2~16 位小写字母和数字）")
    if not CONTRIBUTOR_RE.fullmatch(s):
        raise ValueError("贡献者 ID 仅允许 2~16 位纯小写字母和数字（不可含下划线）")
    return s


def _read_raw_hardware_id() -> str:
    """读取本机稳定硬件标识（仅用于单向 SHA-256 哈希，绝不明文保存或暴露）。"""
    if sys.platform == "win32":
        try:
            import winreg

            with winreg.OpenKey(winreg.HKEY_LOCAL_MACHINE, r"SOFTWARE\Microsoft\Cryptography") as key:
                val, _ = winreg.QueryValueEx(key, "MachineGuid")
                if val and str(val).strip():
                    return str(val).strip()
        except Exception:
            pass
        try:
            r = subprocess.run(
                ["powershell", "-NoProfile", "-Command", "(Get-CimInstance Win32_ComputerSystemProduct).UUID"],
                capture_output=True, text=True, timeout=5,
            )
            out = (r.stdout or "").strip()
            if out and len(out) >= 8:
                return out
        except Exception:
            pass
    elif sys.platform == "darwin":
        try:
            r = subprocess.run(
                ["ioreg", "-rd1", "-c", "IOPlatformExpertDevice"],
                capture_output=True, text=True, timeout=5,
            )
            m = re.search(r'"IOPlatformUUID"\s*=\s*"([^"]+)"', r.stdout or "")
            if m:
                return m.group(1)
        except Exception:
            pass
    else:
        for cand in ("/etc/machine-id", "/var/lib/dbus/machine-id"):
            p = Path(cand)
            if p.is_file():
                val = p.read_text(encoding="utf-8", errors="ignore").strip()
                if val:
                    return val
    return uuid.uuid4().hex


def generate_auto_contributor_id() -> str:
    raw = _read_raw_hardware_id()
    digest = hashlib.sha256(f"auto-censor-v1:{raw}".encode("utf-8")).hexdigest()[:8]
    return f"hw{digest}"


def compute_sample_id(raw_image_bytes: bytes, contributor_id: str) -> str:
    cid = validate_contributor_id(contributor_id, allow_empty=True)
    h16 = hashlib.sha256(raw_image_bytes).hexdigest()[:16]
    return f"{cid}_{h16}" if cid else h16


def compute_batch_group(source_dir: str | Path, contributor_id: str) -> str:
    cid = validate_contributor_id(contributor_id, allow_empty=True)
    norm = os.path.normcase(os.path.normpath(str(Path(source_dir).resolve())))
    h8 = hashlib.sha256(norm.encode("utf-8")).hexdigest()[:8]
    return f"{cid}_{h8}" if cid else h8


def default_dataset_dir() -> Path:
    return Path(__file__).resolve().parent / "dataset"


# ---------------------------------------------------------------- 样本留存写入

def _atomic_write_bytes(path: Path, data: bytes) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    tmp = path.with_name(f".{uuid.uuid4().hex}.tmp")
    try:
        tmp.write_bytes(data)
        os.replace(tmp, path)
    finally:
        tmp.unlink(missing_ok=True)


def _encode_gray_png(mask: np.ndarray) -> bytes:
    if mask.ndim != 2 or mask.dtype != np.uint8:
        raise ValueError("蒙版必须是单通道 8-bit 灰度图")
    ok, buf = cv2.imencode(".png", mask, [cv2.IMWRITE_PNG_COMPRESSION, 4])
    if not ok:
        raise IOError("蒙版 PNG 编码失败")
    return buf.tobytes()


def _read_gray_mask(path: Path) -> np.ndarray:
    raw = path.read_bytes()
    arr = np.frombuffer(raw, dtype=np.uint8)
    m = cv2.imdecode(arr, cv2.IMREAD_UNCHANGED)
    if m is None or m.ndim != 2 or m.dtype != np.uint8:
        raise ValueError(f"蒙版格式损坏或非 8-bit 灰度 PNG: {path.name}")
    return m


def _load_existing_merged_mask(masks_dir: Path, sample_id: str) -> tuple[np.ndarray | None, list[Path]]:
    """读取已留存的主蒙版和所有增量蒙版，返回 (并集蒙版, 相关文件列表)。"""
    main_p = masks_dir / f"{sample_id}.png"
    extra_ps = sorted(masks_dir.glob(f"{sample_id}_extra_*.png"))
    paths = ([main_p] if main_p.is_file() else []) + extra_ps
    if not paths:
        return None, []
    merged: np.ndarray | None = None
    for p in paths:
        m = _read_gray_mask(p)
        merged = m.copy() if merged is None else np.maximum(merged, m)
    return merged, paths


def _append_record(records_path: Path, record: dict[str, Any]) -> None:
    records_path.parent.mkdir(parents=True, exist_ok=True)
    line = json.dumps(record, ensure_ascii=False) + "\n"
    with open(records_path, "a", encoding="utf-8", newline="\n") as f:
        f.write(line)


def _storage_mask(raw: bytes, displayed: np.ndarray, mask: np.ndarray) -> np.ndarray:
    """保持原文件不变，把画布选区逆变换回文件中实际存储的像素坐标。"""
    with Image.open(io.BytesIO(raw)) as source:
        orientation = source.getexif().get(274, 1)
    if orientation == 1:
        return mask

    # 变换 2、3、4、5、7 自逆，6 和 8 互逆。宽高不能区分镜像、180 度或方图。
    inverse = {
        2: lambda a: np.flip(a, 1),
        3: lambda a: np.flip(a, (0, 1)),
        4: lambda a: np.flip(a, 0),
        5: lambda a: a.swapaxes(0, 1),
        6: lambda a: np.rot90(a, 1),
        7: lambda a: np.flip(a.swapaxes(0, 1), (0, 1)),
        8: lambda a: np.rot90(a, -1),
    }.get(orientation)
    if inverse is None:
        raise ValueError("EXIF 方向无效，无法确定选区坐标")
    stored = cv2.imdecode(np.frombuffer(raw, np.uint8), cv2.IMREAD_COLOR | cv2.IMREAD_IGNORE_ORIENTATION)
    if np.array_equal(inverse(displayed), stored):
        return np.ascontiguousarray(inverse(mask))
    if np.array_equal(displayed, stored):
        # 某些格式的解码器本身没有应用方向标记。
        return mask
    raise ValueError("无法核对原图方向，已取消留存")


def capture_sample(
    *,
    dataset_dir: str | Path,
    source_path: str | Path,
    expected_shape: tuple[int, int],
    expected_sha256: str,
    mask: np.ndarray,
    contributor_id: str = "",
    overwrite_mask: bool = False,
) -> dict[str, Any]:
    """严格校验并留存单条样本（原图逐字节无损复制 + 8-bit 灰度蒙版 + 脱敏 records.jsonl）。

    返回 dict:
      - ok: bool
      - needs_overwrite_confirm: bool (仅非空选区删减可请求显式确认)
      - sample_id, is_positive, is_extra_mask, deduplicated, message
    """
    cid = validate_contributor_id(contributor_id, allow_empty=True)
    src = Path(source_path)
    if not src.is_file():
        raise FileNotFoundError(f"源文件不存在或已被移走: {src.name}")

    ext = src.suffix.lower()
    if ext not in DATASET_IMAGE_EXTS:
        raise ValueError(f"留存规范仅支持 jpg/jpeg/png/webp 原图，不支持 {ext or '未知格式'}")

    if mask is None or mask.ndim != 2 or mask.dtype != np.uint8:
        raise ValueError("选区蒙版无效（必须为 8-bit 单通道灰度图）")

    exp_h, exp_w = int(expected_shape[0]), int(expected_shape[1])
    if mask.shape != (exp_h, exp_w):
        raise ValueError(f"选区尺寸 {mask.shape[1]}x{mask.shape[0]} 与当前图 {exp_w}x{exp_h} 不符")

    # 逐字节读取最初源文件，禁止从工作图/成品/画布重编码
    raw_bytes = src.read_bytes()
    if hashlib.sha256(raw_bytes).hexdigest() != expected_sha256:
        raise ValueError("源文件内容已改变，请恢复编辑时的原图，或重新打开图包并标注")
    decoded = cv2.imdecode(np.frombuffer(raw_bytes, dtype=np.uint8), cv2.IMREAD_COLOR)
    if decoded is None:
        raise ValueError(f"源文件无法解码: {src.name}")
    if decoded.shape[:2] != (exp_h, exp_w):
        raise ValueError(
            f"源文件尺寸 ({decoded.shape[1]}x{decoded.shape[0]}) 与编辑时 ({exp_w}x{exp_h}) 不一致，可能已被外部替换或旋转"
        )

    mask = _storage_mask(raw_bytes, decoded, mask)
    exp_h, exp_w = mask.shape
    sample_id = compute_sample_id(raw_bytes, cid)
    batch_group = compute_batch_group(src.parent, cid)
    is_positive = bool(np.any(mask > 0))

    root = Path(dataset_dir)
    images_dir = root / "images"
    masks_dir = root / "masks"
    records_path = root / "records.jsonl"
    images_dir.mkdir(parents=True, exist_ok=True)
    masks_dir.mkdir(parents=True, exist_ok=True)

    existing_imgs = [p for p in images_dir.glob(f"{sample_id}.*") if p.suffix.lower() in DATASET_IMAGE_EXTS]
    if existing_imgs and existing_imgs[0].read_bytes() != raw_bytes:
        raise ValueError("数据集中同编号原图内容不一致，已停止写入")

    # 先检查已有蒙版冲突（在写入任何新文件之前校验）
    existing_merged, existing_mask_paths = _load_existing_merged_mask(masks_dir, sample_id)
    if not is_positive and existing_merged is None and records_path.exists():
        # 即使蒙版文件意外丢失，也不能把记录中的正样本补成全黑图。
        for line in records_path.read_text(encoding="utf-8-sig").splitlines():
            if line.strip():
                record = json.loads(line)
                if record.get("sample_id") == sample_id and record.get("is_positive"):
                    raise ValueError("正样本蒙版缺失，请先恢复原有选区")
    if existing_merged is not None:
        if existing_merged.shape != (exp_h, exp_w):
            raise ValueError("已有样本蒙版尺寸与当前原图不符")
        existing_is_pos = bool(np.any(existing_merged > 0))

        # 覆盖确认只允许非空选区修正，任何入口都不能把正样本降级为空。
        if existing_is_pos and not is_positive:
            return {
                "ok": False, "needs_overwrite_confirm": False,
                "sample_id": sample_id, "is_positive": False,
                "message": "已有正样本，禁止用全黑选区覆盖。原图和已有选区保持不变。",
            }

        # 去重：选区与已留存并集完全一致
        if np.array_equal(existing_merged, mask):
            if not existing_imgs:
                raise ValueError("已留存样本缺少原图，请先恢复原文件")
            img_rel_dup = f"images/{existing_imgs[0].name}"
            return {
                "ok": True,
                "needs_overwrite_confirm": False,
                "sample_id": sample_id,
                "is_positive": is_positive,
                "is_extra_mask": False,
                "image_rel": img_rel_dup,
                "mask_rel": f"masks/{sample_id}.png",
                "deduplicated": True,
                "message": f"样本 {sample_id} 选区未变化，已跳过重复写入",
            }

        # 若用户擦除了部分已留存选区，普通补码（像素 max）无法表达删除
        if existing_is_pos and is_positive and np.any((existing_merged > 0) & (mask < existing_merged)):
            if not overwrite_mask:
                return {
                    "ok": False,
                    "needs_overwrite_confirm": True,
                    "sample_id": sample_id,
                    "is_positive": True,
                    "message": "检测到您擦除了部分已留存选区，普通补码无法表达删除。确认使用当前选区显式覆盖修正主蒙版吗？",
                }

    # 1. 原图只创建一次，绝不覆盖
    img_rel = f"images/{sample_id}{ext}"
    img_dest = root / img_rel
    if existing_imgs:
        img_dest = existing_imgs[0]
        img_rel = f"images/{img_dest.name}"
    else:
        _atomic_write_bytes(img_dest, raw_bytes)

    # 2. 写入蒙版
    is_extra_mask = False
    mask_png = _encode_gray_png(mask)
    if existing_merged is None or overwrite_mask or not is_positive:
        # 首次写入 / 显式覆盖修正 / 首次写负样本
        if overwrite_mask:
            for ep in masks_dir.glob(f"{sample_id}_extra_*.png"):
                ep.unlink(missing_ok=True)
        mask_rel = f"masks/{sample_id}.png"
        _atomic_write_bytes(root / mask_rel, mask_png)
    elif not bool(np.any(existing_merged > 0)) and is_positive:
        # 之前是全黑负样本，现在升级为正样本，直接更新主蒙版
        mask_rel = f"masks/{sample_id}.png"
        _atomic_write_bytes(root / mask_rel, mask_png)
    else:
        # 二次纯增补打码 -> 按规范写入增量蒙版
        ts_tag = datetime.now().strftime("%Y%m%d%H%M%S%f")[:17]
        mask_rel = f"masks/{sample_id}_extra_{ts_tag}.png"
        is_extra_mask = True
        _atomic_write_bytes(root / mask_rel, mask_png)

    # 3. 追加脱敏 records.jsonl
    record = {
        "schema_version": 1,
        "contributor_id": cid,
        "sample_id": sample_id,
        "is_positive": is_positive,
        "is_extra_mask": is_extra_mask,
        "batch_group": batch_group,
        "image_rel": img_rel,
        "mask_rel": mask_rel,
        "width": exp_w,
        "height": exp_h,
        "captured_at": datetime.now().isoformat(timespec="seconds"),
    }
    _append_record(records_path, record)

    return {
        "ok": True,
        "needs_overwrite_confirm": False,
        "sample_id": sample_id,
        "is_positive": is_positive,
        "is_extra_mask": is_extra_mask,
        "image_rel": img_rel,
        "mask_rel": mask_rel,
        "deduplicated": False,
        "overwritten": bool(overwrite_mask and existing_merged is not None),
        "message": (
            f"已显式覆盖修正样本 {sample_id}" if (overwrite_mask and existing_merged is not None)
            else f"已留存{'补码增量' if is_extra_mask else ('正样本' if is_positive else '全黑负样本')} {sample_id}"
        ),
    }


# ---------------------------------------------------------------- 交付前自检与一键打包

def get_dataset_stats(dataset_dir: str | Path) -> dict[str, Any]:
    root = Path(dataset_dir)
    records_path = root / "records.jsonl"
    if not records_path.is_file():
        return {"exists": False, "samples": 0, "positives": 0, "negatives": 0, "records": 0}
    by_sid: dict[str, bool] = {}
    rec_cnt = 0
    for line in records_path.read_text(encoding="utf-8-sig").splitlines():
        line = line.strip()
        if not line:
            continue
        try:
            obj = json.loads(line)
        except json.JSONDecodeError:
            continue
        rec_cnt += 1
        sid = str(obj.get("sample_id", ""))
        if not sid:
            continue
        is_pos = bool(obj.get("is_positive"))
        by_sid[sid] = is_pos  # 旧版本允许清空正样本，按最后一次实际写入统计
    pos = sum(1 for v in by_sid.values() if v)
    neg = len(by_sid) - pos
    return {"exists": True, "samples": len(by_sid), "positives": pos, "negatives": neg, "records": rec_cnt}


def validate_and_package(
    dataset_dir: str | Path,
    out_zip_path: str | Path | None = None,
) -> dict[str, Any]:
    """在临时目录执行全套规范自检（合并增量蒙版、补全黑负样本、尺寸位深与隐私检查）并打包为交付 ZIP。

    不修改本地原始 dataset_dir 历史文件。
    """
    root = Path(dataset_dir)
    records_path = root / "records.jsonl"
    if not records_path.is_file():
        raise FileNotFoundError(f"未找到数据集记录文件: {records_path}")

    raw_records: list[dict[str, Any]] = []
    for ln_no, line in enumerate(records_path.read_text(encoding="utf-8-sig").splitlines(), 1):
        line = line.strip()
        if not line:
            continue
        try:
            obj = json.loads(line)
        except json.JSONDecodeError as exc:
            raise ValueError(f"records.jsonl 第 {ln_no} 行 JSON 格式错误: {exc}") from exc
        raw_records.append(obj)

    if not raw_records:
        raise ValueError("records.jsonl 中没有可打包的样本记录")

    # 按 sample_id 聚合
    grouped: dict[str, list[dict[str, Any]]] = {}
    for rec in raw_records:
        sid = str(rec.get("sample_id", "")).strip()
        if not sid or not SAMPLE_ID_RE.fullmatch(sid):
            raise ValueError(f"非法 sample_id（须为纯 ASCII 小写字母数字下划线）: {sid!r}")
        grouped.setdefault(sid, []).append(rec)

    ts = datetime.now().strftime("%Y%m%d_%H%M%S")
    if out_zip_path is None:
        out_zip = root.parent / f"dataset_export_{ts}.zip"
    else:
        out_zip = Path(out_zip_path)
    out_zip.parent.mkdir(parents=True, exist_ok=True)

    positives = 0
    negatives = 0
    merged_extras = 0
    generated_blacks = 0
    forbidden_keys = {"source_path", "source_dir", "source_name", "hardware_id", "raw_hw_id"}

    with tempfile.TemporaryDirectory(prefix="cstudio_ds_pkg_") as tmp_str:
        stage = Path(tmp_str) / "dataset"
        (stage / "images").mkdir(parents=True)
        (stage / "masks").mkdir(parents=True)
        final_lines: list[str] = []

        for sid, recs in grouped.items():
            latest = recs[-1]
            cid = validate_contributor_id(latest.get("contributor_id", ""), allow_empty=True)
            if cid and not sid.startswith(f"{cid}_"):
                raise ValueError(f"样本 {sid} 缺少贡献者前缀 {cid}_")

            # 校验原图存在且可读
            img_rel = str(latest.get("image_rel", "")).replace("\\", "/")
            img_src = root / img_rel
            if not img_src.is_file():
                raise FileNotFoundError(f"缺少原图文件: {img_rel}")
            if img_src.suffix.lower() not in DATASET_IMAGE_EXTS:
                raise ValueError(f"原图格式不合规: {img_src.name}")

            img_bytes = img_src.read_bytes()
            # 文件像素与蒙版必须直接对应，不能用 EXIF 自动旋转后的尺寸验收。
            img_dec = cv2.imdecode(np.frombuffer(img_bytes, dtype=np.uint8),
                                   cv2.IMREAD_COLOR | cv2.IMREAD_IGNORE_ORIENTATION)
            if img_dec is None:
                raise ValueError(f"原图文件损坏无法读取: {img_rel}")
            ih, iw = img_dec.shape[:2]

            # 收集主蒙版 + 所有增量蒙版
            masks_dir = root / "masks"
            main_m_path = masks_dir / f"{sid}.png"
            extra_m_paths = sorted(masks_dir.glob(f"{sid}_extra_*.png"))
            candidate_masks: list[Path] = []
            if main_m_path.is_file():
                candidate_masks.append(main_m_path)
            candidate_masks.extend(extra_m_paths)

            merged_mask: np.ndarray | None = None
            for mp in candidate_masks:
                m = _read_gray_mask(mp)
                if m.shape != (ih, iw):
                    raise ValueError(f"蒙版尺寸不符: {mp.name} ({m.shape[1]}x{m.shape[0]} != {iw}x{ih})")
                merged_mask = m.copy() if merged_mask is None else np.maximum(merged_mask, m)

            if extra_m_paths:
                merged_extras += len(extra_m_paths)

            if merged_mask is None:
                # 负样本按规范补齐全黑 8-bit PNG
                if any(bool(r.get("is_positive")) for r in recs):
                    raise FileNotFoundError(f"正样本 {sid} 缺少蒙版文件")
                merged_mask = np.zeros((ih, iw), dtype=np.uint8)
                generated_blacks += 1

            final_pos = bool(np.any(merged_mask > 0))
            if not final_pos and latest.get("is_positive"):
                raise ValueError(f"正样本 {sid} 的蒙版为空，请核对原始记录")
            if final_pos:
                positives += 1
            else:
                negatives += 1

            # 写入临时交付目录
            dst_img_rel = f"images/{sid}{img_src.suffix.lower()}"
            dst_mask_rel = f"masks/{sid}.png"
            (stage / dst_img_rel).write_bytes(img_bytes)
            (stage / dst_mask_rel).write_bytes(_encode_gray_png(merged_mask))

            batch_group = str(latest.get("batch_group", "")).strip()
            if not batch_group:
                raise ValueError(f"样本 {sid} 缺少 batch_group")

            clean_rec = {
                "schema_version": 1,
                "contributor_id": cid,
                "sample_id": sid,
                "is_positive": final_pos,
                "is_extra_mask": False,
                "batch_group": batch_group,
                "image_rel": dst_img_rel,
                "mask_rel": dst_mask_rel,
                "width": iw,
                "height": ih,
                "captured_at": str(latest.get("captured_at") or datetime.now().isoformat(timespec="seconds")),
            }
            # 隐私双检：绝不包含禁用字段或绝对盘符路径
            assert not (set(clean_rec.keys()) & forbidden_keys)
            rec_str = json.dumps(clean_rec, ensure_ascii=False)
            if ":\\" in rec_str or ":/" in rec_str:
                raise ValueError(f"检测到疑似本机绝对路径，已中止打包: {sid}")
            final_lines.append(rec_str)

        (stage / "records.jsonl").write_text("\n".join(final_lines) + "\n", encoding="utf-8")

        # 打包为标准交付 ZIP（仅含 dataset/images, dataset/masks, dataset/records.jsonl）
        tmp_zip = out_zip.with_name(f".{uuid.uuid4().hex}.zip.tmp")
        try:
            with zipfile.ZipFile(tmp_zip, "w", compression=zipfile.ZIP_DEFLATED, compresslevel=1) as zf:
                for p in sorted(stage.rglob("*")):
                    if p.is_file():
                        arc = p.relative_to(Path(tmp_str)).as_posix()
                        zf.write(p, arcname=arc)
            os.replace(tmp_zip, out_zip)
        finally:
            tmp_zip.unlink(missing_ok=True)

    return {
        "ok": True,
        "zip_path": str(out_zip),
        "samples": positives + negatives,
        "positives": positives,
        "negatives": negatives,
        "merged_extras": merged_extras,
        "generated_blacks": generated_blacks,
        "exif_notice": "打包完成！提醒：原图为逐字节无损复制，可能包含拍摄设备或生成器的 EXIF/PNG 元数据，对外分享前请自行确认。",
    }
