"""工程 v2：有序文件清单、独立的无损工作图与可选选区蒙版层。原始图片仍由原图目录提供。"""
from __future__ import annotations

import hashlib
import json
import os
import re
import uuid
from pathlib import Path

import cv2
import numpy as np


def atomic_write(path: Path, data: bytes) -> None:
    tmp = path.with_name(f".{uuid.uuid4().hex}.tmp")
    try:
        tmp.write_bytes(data)
        os.replace(tmp, path)
    finally:
        tmp.unlink(missing_ok=True)


def save(state, path: Path) -> None:
    assets = path.with_name(path.name + ".assets")
    layers = {}
    mask_layers = {}
    with state.lock:
        if not state.files:
            raise ValueError("请先打开图包")
        for idx in sorted(set(state._work_cache) | set(state._work_disk)):
            if idx in state._work_disk:
                buf = state._work_disk[idx].read_bytes()
            else:
                ok, buf = cv2.imencode(".png", state.get_work(idx), [cv2.IMWRITE_PNG_COMPRESSION, 1])
                if not ok:
                    raise IOError("无法保存工程打码层")
                buf = buf.tobytes()
            digest = hashlib.sha256(buf).hexdigest()
            assets.mkdir(exist_ok=True)
            dest = assets / (digest + ".png")
            if not dest.exists() or hashlib.sha256(dest.read_bytes()).hexdigest() != digest:
                atomic_write(dest, buf)
            layers[str(idx)] = digest

        # 保存有效的非空选区层（与打码层配对，方便隔天重开工程后继续留存数据集）
        for idx in sorted(set(state._mask_cache) | set(state._mask_disk)):
            if idx in state._mask_invalid:
                continue
            if idx in state._mask_disk:
                mbuf = state._mask_disk[idx].read_bytes()
            else:
                mask = state.get_mask(idx)
                if mask is None or not np.any(mask > 0):
                    continue
                ok, enc = cv2.imencode(".png", mask, [cv2.IMWRITE_PNG_COMPRESSION, 3])
                if not ok:
                    raise IOError("无法保存工程选区层")
                mbuf = enc.tobytes()
            mdigest = hashlib.sha256(mbuf).hexdigest()
            assets.mkdir(exist_ok=True)
            mdest = assets / (mdigest + ".png")
            if not mdest.exists() or hashlib.sha256(mdest.read_bytes()).hexdigest() != mdigest:
                atomic_write(mdest, mbuf)
            mask_layers[str(idx)] = mdigest

        project = {
            "version": 2,
            "folder": state.folder,
            "files": [p.name for p in state.files],
            "work_layers": layers,
            "source_sha256": state.source_hashes,
            "mask_layers": mask_layers,
            "mask_invalid": sorted(state._mask_invalid),
            "sort_mode": state.config.get("sort_mode", "name"),
            "roles": state.roles,
            "text_boxes": state.text_boxes,
            "script_filename": state.script_filename,
            "script_items": state.script_items,
            "script_offset": state.script_offset,
        }
        # 最后替换清单，写入失败时旧清单引用的图层依然可读。
        atomic_write(path, json.dumps(project, ensure_ascii=False, indent=2).encode("utf-8"))


def load(state, path: Path) -> bool:
    project = json.loads(path.read_text(encoding="utf-8-sig"))
    version = project.get("version", 1)
    if version not in (1, 2):
        raise ValueError("不支持此工程版本")
    if not project.get("folder"):
        raise ValueError("工程缺少原图目录")
    folder = Path(project["folder"])
    mode = project.get("sort_mode", "name")
    boxes = {int(k): v for k, v in project.get("text_boxes", {}).items()}
    offset = int(project.get("script_offset", 0))
    saved = {}
    saved_masks = {}
    source_hashes = {}
    invalid_masks: set[int] = set()
    names = None

    if version == 2:
        names = project["files"]
        if not names or len(names) != len(set(names)):
            raise ValueError("工程图片清单为空或重复")
        for key, digest in project.get("source_sha256", {}).items():
            idx = int(key)
            if not 0 <= idx < len(names) or not re.fullmatch("[a-f0-9]{64}", digest):
                raise ValueError("工程原图摘要无效")
            source_hashes[idx] = digest
        if any(not 0 <= idx < len(names) for idx in boxes):
            raise ValueError("工程字框索引无效")
        assets = path.with_name(path.name + ".assets")
        orig_shapes: dict[int, tuple[int, int]] = {}

        def _orig_hw(i: int) -> tuple[int, int]:
            if i not in orig_shapes:
                src = folder / names[i]
                data = src.read_bytes()
                actual = hashlib.sha256(data).hexdigest()
                if source_hashes.setdefault(i, actual) != actual:
                    raise ValueError(f"工程原图内容已改变：{names[i]}，请先恢复原图")
                orig = cv2.imdecode(np.frombuffer(data, np.uint8), cv2.IMREAD_COLOR)
                if orig is None:
                    raise ValueError(f"无法解码工程原图：{names[i]}")
                orig_shapes[i] = orig.shape[:2]
            return orig_shapes[i]

        # 切换会话之前校验所有引用，不能用未打码的原图替代缺失的图层。
        for key, digest in project["work_layers"].items():
            idx = int(key)
            if not 0 <= idx < len(names) or not re.fullmatch("[a-f0-9]{64}", digest):
                raise ValueError("工程图层引用无效")
            name = names[idx]
            if Path(name).name != name or name in ("", ".", ".."):
                raise ValueError("工程图片名称无效")
            data = (assets / (digest + ".png")).read_bytes()
            if hashlib.sha256(data).hexdigest() != digest:
                raise ValueError(f"打码层损坏：{name}")
            img = cv2.imdecode(np.frombuffer(data, dtype=np.uint8), cv2.IMREAD_COLOR)
            if img is None or img.shape[:2] != _orig_hw(idx):
                raise ValueError(f"打码层与原图尺寸不符：{name}")
            dst = state._tmp_dir / f"work_{uuid.uuid4().hex}.png"
            dst.write_bytes(data)
            saved[idx] = dst

        has_mask_field = "mask_layers" in project
        if has_mask_field:
            for key, digest in (project.get("mask_layers") or {}).items():
                idx = int(key)
                if not 0 <= idx < len(names) or not re.fullmatch("[a-f0-9]{64}", digest):
                    raise ValueError("工程选区层引用无效")
                name = names[idx]
                mdata = (assets / (digest + ".png")).read_bytes()
                if hashlib.sha256(mdata).hexdigest() != digest:
                    raise ValueError(f"选区层损坏：{name}")
                mimg = cv2.imdecode(np.frombuffer(mdata, dtype=np.uint8), cv2.IMREAD_UNCHANGED)
                if mimg is None or mimg.ndim != 2 or mimg.dtype != np.uint8 or mimg.shape[:2] != _orig_hw(idx):
                    raise ValueError(f"选区层格式或尺寸不符：{name}")
                mdst = state._tmp_dir / f"mask_{uuid.uuid4().hex}.png"
                mdst.write_bytes(mdata)
                saved_masks[idx] = mdst
            for raw_idx in project.get("mask_invalid") or []:
                ii = int(raw_idx)
                if 0 <= ii < len(names):
                    invalid_masks.add(ii)
        else:
            # 旧版 v2 工程不含选区层：已有打码的图严禁猜成负样本，标为「选区不可用」
            invalid_masks.update(saved.keys())

    with state.lock:
        state.open_folder(str(folder), mode, names=names)
        state.source_hashes.update(source_hashes)
        state._work_disk.update(saved)
        state._mask_disk.update(saved_masks)
        state._mask_invalid.update(invalid_masks)
        if isinstance(project.get("roles"), list):
            state.roles = project["roles"]
        state.text_boxes = boxes
        state.script_filename = project.get("script_filename", "")
        state.script_items = project.get("script_items", [])
        state.script_offset = offset
    return version == 1
