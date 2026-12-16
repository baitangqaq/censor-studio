"""工程 v2：有序文件清单和独立的无损工作图。原始图片仍由原图目录提供。"""
from __future__ import annotations

import hashlib
import json
import os
import re
import uuid
from pathlib import Path

import cv2
import numpy as np

import censor_core as core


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

        project = {
            "version": 2,
            "folder": state.folder,
            "files": [p.name for p in state.files],
            "work_layers": layers,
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
    names = None
    if version == 2:
        names = project["files"]
        if not names or len(names) != len(set(names)):
            raise ValueError("工程图片清单为空或重复")
        if any(not 0 <= idx < len(names) for idx in boxes):
            raise ValueError("工程字框索引无效")
        assets = path.with_name(path.name + ".assets")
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
            if img is None or img.shape != core.read_image_bgr(folder / name).shape:
                raise ValueError(f"打码层与原图尺寸不符：{name}")
            # 工作缓存只操作会话副本，重置或清理不能删除工程资源。
            dst = state._tmp_dir / f"work_{uuid.uuid4().hex}.png"
            dst.write_bytes(data)
            saved[idx] = dst

    with state.lock:
        state.open_folder(str(folder), mode, names=names)
        state._work_disk.update(saved)
        if isinstance(project.get("roles"), list):
            state.roles = project["roles"]
        state.text_boxes = boxes
        state.script_filename = project.get("script_filename", "")
        state.script_items = project.get("script_items", [])
        state.script_offset = offset
    return version == 1
