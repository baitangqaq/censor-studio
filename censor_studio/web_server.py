"""Censor Studio Web 工作台本地后端（零额外重依赖，基于 Python 标准库 ThreadingHTTPServer）。

特性：
- 复用 censor_core（YOLO、打码、Apple Emoji 离线图集、Windows 字体、水印、IO）
- 集成 brush_censor（涂抹画笔/橡皮擦/增强嵌字合成）、script_parser（本地+DeepSeek解析润色）、smart_layout（纯本地智能选位）
- 严格图层解耦：原图 -> 打码层 -> 独立嵌字层 -> 水印层（先嵌字再涂抹打码绝不糊字）
- LRU 缓存管理，支持 200+ 张大图包流畅编辑不爆内存
"""
from __future__ import annotations

import base64
import copy
import hashlib
import json
import mimetypes
import os
import re
import shutil
import socket
import subprocess
import sys
import tempfile
import threading
import time
import urllib.parse
import uuid
import webbrowser
from collections import OrderedDict
from dataclasses import dataclass
from http import HTTPStatus
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from typing import Any

import cv2
import numpy as np

import editor_history
import project_files
import brush_censor
import censor_core as core
import dataset_store
import script_parser
import smart_layout
import upscaler_core

BASE_DIR = Path(__file__).resolve().parent
WEB_UI_DIR = BASE_DIR / "web_ui"
MOBILE_PWA_DIR = BASE_DIR / "mobile_pwa"
CONFIG_FILE = BASE_DIR / "censor_studio_config.json"


def _get_lan_ip() -> str:
    """获取真实局域网 IPv4（自动避开 198.18.x.x 代理 TUN 虚拟网卡与 169.254.x.x）。"""
    cands: list[str] = []
    try:
        for info in socket.getaddrinfo(socket.gethostname(), None, socket.AF_INET):
            ip = info[4][0]
            if ip.startswith(("127.", "169.254.", "198.18.", "198.19.")):
                continue
            if ip not in cands:
                cands.append(ip)
    except Exception:
        pass
    # 优先 192.168.*，其次 10.*，再其次 172.16-31.*
    for prefix in ("192.168.", "10.", "172."):
        for ip in cands:
            if ip.startswith(prefix):
                return ip
    if cands:
        return cands[0]
    try:
        s = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
        s.connect(("223.5.5.5", 80))
        ip = s.getsockname()[0]
        s.close()
        if not ip.startswith(("198.18.", "198.19.")):
            return ip
    except Exception:
        pass
    return "127.0.0.1"

DEFAULT_WEB_CONFIG: dict[str, Any] = {
    "output_dir": "",
    "format": "jpg",
    "quality": 98,
    "effect": "mosaic",
    "strength": 5,
    "conf": 0.55,
    "classes": {str(k): (k in core.DEFAULT_CLASSES) for k in core.CLASS_NAMES},
    "wm_enabled": False,
    "wm_path": "",
    "wm_position": "bottom-right",
    "wm_opacity": 60,
    "wm_scale": 15,
    "last_dir": "",
    "sort_mode": "name",
    "name_template": "{num:3}",
    "name_counter": 1,
    "auto_renumber": True,
    "text_font": "",
    "text_size": 36,
    "text_color": "#FF3B7F",
    "text_stroke": True,
    "text_align": "center",
    "text_style_preset": "comic",   # comic | bold | card | clean
    "text_stroke_scale": 1.0,
    # Web 工作台扩展项
    "undo_budget_mb": 0,  # 0 表示不限，正数只控制内存驻留量
    "brush_radius": 32,
    "brush_feather": 4,
    "solid_color": "#000000",
    "llm_api_base": "https://api.deepseek.com/v1",
    "llm_api_key": "",
    "llm_model": "deepseek-chat",
    "llm_polish_strength": "light",
    "upscale_enabled": False,
    "upscale_model": "2x-AnimeSharpV4_Fast_RCAN_PU.safetensors",
    "upscale_scale": 1.4,
    # 训练数据集手动留存（默认彻底关闭）
    "dataset_enabled": False,
    "dataset_dir": "",
    "contributor_mode": "auto",  # owner | custom | auto
    "contributor_id": "",
    "dataset_show_mask_overlay": False,
}


def _pick_native_path(mode: str = "folder", title: str = "选择", filetypes: str = "") -> str:
    """用子进程安全唤起 Windows 原生文件/文件夹选择框（完全线程安全、强制置顶）。"""
    if mode == "folder":
        code = (
            "import sys, tkinter as tk; from tkinter import filedialog; "
            "r = tk.Tk(); r.withdraw(); r.attributes('-topmost', True); "
            f"p = filedialog.askdirectory(title={title!r}); "
            "r.destroy(); sys.stdout.buffer.write((p or '').encode('utf-8'))"
        )
    elif mode == "save":
        code = (
            "import sys, tkinter as tk; from tkinter import filedialog; "
            "r = tk.Tk(); r.withdraw(); r.attributes('-topmost', True); "
            f"p = filedialog.asksaveasfilename(title={title!r}, defaultextension='.cstudio.json', "
            "filetypes=[('Censor Studio 工程', '*.cstudio.json'), ('所有文件', '*.*')]); "
            "r.destroy(); sys.stdout.buffer.write((p or '').encode('utf-8'))"
        )
    else:
        ft = filetypes or "[('支持的文件', '*.*')]"
        code = (
            "import sys, tkinter as tk; from tkinter import filedialog; "
            "r = tk.Tk(); r.withdraw(); r.attributes('-topmost', True); "
            f"p = filedialog.askopenfilename(title={title!r}, filetypes={ft}); "
            "r.destroy(); sys.stdout.buffer.write((p or '').encode('utf-8'))"
        )
    try:
        res = subprocess.run(
            [sys.executable, "-c", code],
            capture_output=True,
            timeout=300,
        )
        return res.stdout.decode("utf-8", errors="ignore").strip()
    except Exception:
        return ""


def _natural_key(path: Path) -> list[Any]:
    return [int(t) if t.isdigit() else t.lower() for t in re.split(r"(\d+)", path.name)]


def _format_output_filename(template: str, orig_path: Path, counter: int, ext: str) -> str:
    tpl = (template or "{name}").strip() or "{name}"
    stem = orig_path.stem
    out = tpl.replace("{name}", stem)

    def _rep_num(m: re.Match) -> str:
        width = int(m.group(1)) if m.group(1) else 0
        return str(counter).zfill(width) if width > 0 else str(counter)

    out = re.sub(r"\{num(?::(\d+))?\}", _rep_num, out)
    out = re.sub(r'[\\/:*?"<>|]+', "_", out).strip() or stem
    return f"{out}.{ext}"


# 仅跟踪会改变成品内容的设置。画笔、撤销预算和自动递增的文件名序号不影响已存标记。
RENDER_KEYS = {
    "format", "quality", "upscale_enabled", "upscale_model", "upscale_scale",
    "text_font", "text_size", "text_color", "text_stroke", "text_align",
    "text_style_preset", "text_stroke_scale",
    "wm_enabled", "wm_path", "wm_position", "wm_opacity", "wm_scale",
}


class StaleState(ValueError):
    pass


@dataclass
class OutputSnapshot:
    epoch: int
    render_version: int
    version: int
    source: Path
    work: np.ndarray
    boxes: list
    roles: dict
    config: dict
    font: str
    watermark: np.ndarray | None


@dataclass
class DatasetSnapshot:
    epoch: int
    dataset_version: int
    source_sha256: str
    version: int
    source: Path
    expected_shape: tuple[int, int]
    mask: np.ndarray | None
    mask_valid: bool
    dataset_dir: Path
    contributor_id: str


class StudioState:
    """工作台全局会话状态（线程安全）。"""

    def __init__(self) -> None:
        self.lock = threading.RLock()
        self.config: dict[str, Any] = dict(DEFAULT_WEB_CONFIG)
        self._load_config()
        if not isinstance(self.config["undo_budget_mb"], int):
            self.config["undo_budget_mb"] = 0

        self.folder: str = ""
        self.files: list[Path] = []
        self.dims: dict[int, tuple[int, int]] = {}  # idx -> (w, h)

        # LRU 原图缓存 & 修改图磁盘暂存目录（防止 200+ 大图内存暴涨）
        self._tmp_dir = Path(tempfile.mkdtemp(prefix="cstudio_web_"))
        self.source_hashes: dict[int, str] = {}
        self.dataset_version = 0
        self._orig_cache: OrderedDict[int, np.ndarray] = OrderedDict()
        self._work_cache: OrderedDict[int, np.ndarray] = OrderedDict()
        self._work_disk: dict[int, Path] = {}
        # 独立选区蒙版层（单通道 8-bit，与 work 严格成对维护，用于数据集手动留存）
        self._mask_cache: OrderedDict[int, np.ndarray] = OrderedDict()
        self._mask_disk: dict[int, Path] = {}
        self._mask_invalid: set[int] = set()
        self._dataset_status: dict[int, str] = {}      # "" | "captured" | "dirty" | "failed"
        self._dataset_error: dict[int, str] = {}
        self.history = editor_history.History(self._tmp_dir)
        self.export_lock = threading.Lock()
        self.dataset_lock = threading.Lock()
        self.file_epoch = 0
        self.render_version = 0
        self._image_versions: dict[int, int] = {}
        self._thumb_cache: OrderedDict[int, bytes] = OrderedDict()
        self._exported_indices: set[int] = set()

        # 独立嵌字图层与角色样式（立即可用精选漫画字库，后台再补扫全系统字库）
        cfg_font = str(self.config.get("text_font") or "").strip()
        if cfg_font and not Path(cfg_font).exists():
            cfg_font = ""
        self.default_font = cfg_font or core.default_font_path()
        self.curated_fonts: list[dict[str, Any]] = [
            {**item, "idx": i} for i, item in enumerate(core.list_curated_fonts())
        ]
        self.fonts: list[dict[str, Any]] = list(self.curated_fonts)
        self._fonts_loaded = False
        self.roles: list[dict[str, Any]] = script_parser.build_default_roles(
            ["角色A", "角色B"],
            default_font=self.default_font,
            default_size=int(self.config.get("text_size", 36)),
        )
        self.text_boxes: dict[int, list[dict[str, Any]]] = {}  # image_idx -> [box_dict, ...]

        # 批量嵌字审核台数据
        self.script_filename: str = ""
        self.script_raw: str = ""
        self.script_items: list[dict[str, Any]] = []
        self.script_offset: int = 0

        # YOLO 自动打码引擎（懒加载）与超分放大引擎（热缓存）
        self.engine = core.AutoCensor(conf=float(self.config.get("conf", 0.55)))
        self.upscaler = upscaler_core.ImageUpscaler()
        self._wm_cache: tuple[str, np.ndarray] | None = None

        # 异步长任务表
        self.tasks: dict[str, dict[str, Any]] = {}

        # 后台预扫描字体
        threading.Thread(target=self._scan_fonts_bg, daemon=True).start()

    def cleanup(self) -> None:
        try:
            shutil.rmtree(self._tmp_dir, ignore_errors=True)
        except Exception:
            pass

    def _load_config(self) -> None:
        if CONFIG_FILE.exists():
            try:
                data = json.loads(CONFIG_FILE.read_text(encoding="utf-8"))
                if isinstance(data, dict):
                    self.config.update(data)
            except Exception:
                pass

    def save_config(self) -> None:
        try:
            CONFIG_FILE.write_text(json.dumps(self.config, ensure_ascii=False, indent=2), encoding="utf-8")
        except Exception:
            pass

    def _scan_fonts_bg(self) -> None:
        try:
            curated = core.list_curated_fonts()
            raw_fonts = core.list_system_fonts()
            result: list[dict[str, Any]] = []
            seen: set[str] = set()
            for item in curated:
                key = str(Path(item["path"]).resolve()).lower()
                seen.add(key)
                result.append({**item, "idx": len(result)})
            curated_list = list(result)
            for label, path in raw_fonts:
                p = Path(path)
                try:
                    key = str(p.resolve()).lower()
                except Exception:
                    key = str(p).lower()
                if key in seen:
                    continue
                seen.add(key)
                result.append({
                    "idx": len(result),
                    "label": label,
                    "name": label.split("  (")[0],
                    "desc": "",
                    "path": path,
                    "ext": p.suffix.lower(),
                    "group": "system_all",
                    "curated": False,
                    "web_playable": p.suffix.lower() in {".ttf", ".otf"},
                })
            with self.lock:
                self.curated_fonts = curated_list
                self.fonts = result
                self._fonts_loaded = True
                if not self.default_font and result:
                    self.default_font = result[0]["path"]
                    self.invalidate_render()
        except Exception:
            with self.lock:
                self._fonts_loaded = True

    def roles_map(self) -> dict[str, dict[str, Any]]:
        return {r["id"]: r for r in self.roles}

    def placed_map(self) -> dict[str, list[int]]:
        """返回 {script_item_id: [已嵌的图片索引...]}，与真实画布字框 100% 同步。"""
        out: dict[str, list[int]] = {}
        with self.lock:
            for img_idx, blist in self.text_boxes.items():
                for b in blist:
                    sid = b.get("script_item_id")
                    if sid:
                        arr = out.setdefault(sid, [])
                        if img_idx not in arr:
                            arr.append(img_idx)
        for arr in out.values():
            arr.sort()
        return out

    def open_folder(self, folder: str, sort_mode: str | None = None, *, names: list[str] | None = None) -> dict[str, Any]:
        p = Path(folder)
        if not p.is_dir():
            raise ValueError(f"文件夹不存在: {folder}")
        files = [f for f in p.iterdir() if f.is_file() and f.suffix.lower() in core.IMAGE_EXTS]
        mode = sort_mode or self.config.get("sort_mode", "name")
        if names is None:
            files = self._sort_file_list(files, mode)
        else:
            by_name = {f.name: f for f in files}
            for name in names:
                if name not in by_name:
                    raise ValueError(f"工程引用的原图缺失：{name}")
            files = [by_name[name] for name in names]

        with self.lock:
            self.folder = str(p)
            self.config["last_dir"] = str(p)
            self.config["sort_mode"] = mode
            self.save_config()
            self.files = files
            self.dims.clear()
            self._orig_cache.clear()
            self.source_hashes.clear()
            self._work_cache.clear()
            for path in self._work_disk.values():
                try:
                    path.unlink(missing_ok=True)
                except OSError:
                    pass
            self._work_disk.clear()
            self._mask_cache.clear()
            for mpath in self._mask_disk.values():
                try:
                    mpath.unlink(missing_ok=True)
                except OSError:
                    pass
            self._mask_disk.clear()
            self._mask_invalid.clear()
            self._dataset_status.clear()
            self._dataset_error.clear()
            self.history.clear()
            self.file_epoch += 1
            self._image_versions.clear()
            self._thumb_cache.clear()
            self._exported_indices.clear()
            self.text_boxes.clear()
        return self.get_summary()

    def _sort_file_list(self, files: list[Path], mode: str) -> list[Path]:
        if mode == "mtime_desc":
            return sorted(files, key=lambda f: f.stat().st_mtime, reverse=True)
        if mode == "mtime_asc":
            return sorted(files, key=lambda f: f.stat().st_mtime)
        return sorted(files, key=_natural_key)

    def reorder(self, new_order: list[int], epoch: int | None = None) -> dict[str, Any]:
        """按指定的旧索引排列无损重排图片顺序（保留所有打码、字框、撤销栈与导出标记）。"""
        with self.lock:
            self._check_epoch(epoch)
            n = len(self.files)
            if len(new_order) != n or sorted(new_order) != list(range(n)):
                raise ValueError("无效的图片排序序列")
            self.file_epoch += 1
            mapping = {old_i: new_i for new_i, old_i in enumerate(new_order)}
            self.files = [self.files[old_i] for old_i in new_order]
            self.source_hashes = {mapping[k]: v for k, v in self.source_hashes.items()}
            self.dims = {mapping[k]: v for k, v in self.dims.items() if k in mapping}
            self.text_boxes = {mapping[k]: v for k, v in self.text_boxes.items() if k in mapping}
            self._work_disk = {mapping[k]: v for k, v in self._work_disk.items() if k in mapping}
            self._mask_disk = {mapping[k]: v for k, v in self._mask_disk.items() if k in mapping}
            self._mask_invalid = {mapping[k] for k in self._mask_invalid if k in mapping}
            self._dataset_status = {mapping[k]: v for k, v in self._dataset_status.items() if k in mapping}
            self._dataset_error = {mapping[k]: v for k, v in self._dataset_error.items() if k in mapping}
            self.history.stacks = {mapping[k]: v for k, v in self.history.stacks.items() if k in mapping}
            self._image_versions = {mapping[k]: v for k, v in self._image_versions.items() if k in mapping}
            self._exported_indices = {mapping[k] for k in self._exported_indices if k in mapping}
            self._orig_cache = OrderedDict((mapping[k], img) for k, img in self._orig_cache.items())
            self._work_cache = OrderedDict((mapping[k], img) for k, img in self._work_cache.items())
            self._mask_cache = OrderedDict((mapping[k], m) for k, m in self._mask_cache.items())
            self._thumb_cache.clear()

            summary = self.get_summary()
            summary["mapping"] = {str(k): v for k, v in mapping.items()}
            return summary

    def resort(self, mode: str, epoch: int | None = None) -> dict[str, Any]:
        with self.lock:
            self._check_epoch(epoch)
            if not self.files:
                self.config["sort_mode"] = mode
                self.save_config()
                return self.get_summary()
            old_paths = list(self.files)
            new_paths = self._sort_file_list(old_paths, mode)
            old_index_by_path = {p: i for i, p in enumerate(old_paths)}
            new_order = [old_index_by_path[p] for p in new_paths]
            self.config["sort_mode"] = mode
            self.save_config()
            return self.reorder(new_order, epoch)

    def get_summary(self) -> dict[str, Any]:
        with self.lock:
            img_list = []
            for i, f in enumerate(self.files):
                boxes = self.text_boxes.get(i, [])
                img_list.append({
                    "idx": i,
                    "name": f.name,
                    "path": str(f),
                    "censored": i in self._work_disk or i in self._work_cache,
                    "box_count": len(boxes),
                    "exported": i in self._exported_indices,
                    "version": self._image_versions.get(i, 0),
                    "mask_invalid": i in self._mask_invalid,
                    "dataset_status": self._dataset_status.get(i, ""),
                    "dataset_error": self._dataset_error.get(i, ""),
                })
            ds_enabled = bool(self.config.get("dataset_enabled", False))
            ds_dir = self.resolved_dataset_dir()
            return {
                "epoch": self.file_epoch,
                "render_version": self.render_version,
                "folder": self.folder,
                "count": len(self.files),
                "images": img_list,
                "roles": self.roles,
                "config": self.config,
                "default_font": self.default_font,
                "script": {
                    "filename": self.script_filename,
                    "item_count": len(self.script_items),
                    "offset": self.script_offset,
                    "items": self.script_items,
                },
                "placed_map": self.placed_map(),
                "upscaler": {
                    "models": upscaler_core.list_upscaler_models(),
                    "device": self.upscaler.device_info(),
                },
                "dataset": {
                    "version": self.dataset_version,
                    "enabled": ds_enabled,
                    "dir": str(ds_dir),
                    "contributor_mode": str(self.config.get("contributor_mode", "auto")),
                    "contributor_id": self.resolved_contributor_id(),
                    "stats": dataset_store.get_dataset_stats(ds_dir) if ds_enabled else None,
                },
                "class_labels": core.CLASS_LABELS,
                "effect_labels": core.EFFECT_LABELS,
            }

    def get_orig(self, idx: int) -> np.ndarray:
        with self.lock:
            if idx < 0 or idx >= len(self.files):
                raise IndexError("图片索引越界")
            if idx in self._orig_cache:
                self._orig_cache.move_to_end(idx)
                return self._orig_cache[idx]
            path = self.files[idx]
            # 摘要和解码使用同一份字节。图片缓存淘汰后仍保留首次读取的身份。
            raw = path.read_bytes()
            img = cv2.imdecode(np.frombuffer(raw, np.uint8), cv2.IMREAD_COLOR)
            if img is None:
                raise ValueError(f"无法读取图片: {path}")
            digest = hashlib.sha256(raw).hexdigest()
            if self.source_hashes.setdefault(idx, digest) != digest:
                raise ValueError(f"源文件内容已改变，请恢复原图或重新打开图包：{path.name}")
            self.dims[idx] = (img.shape[1], img.shape[0])
            self._orig_cache[idx] = img
            while len(self._orig_cache) > 12:
                self._orig_cache.popitem(last=False)
            return img

    def get_work(self, idx: int) -> np.ndarray:
        # 已发布的工作图只读。编辑在副本上进行，预览和导出可安全持有旧版本。
        with self.lock:
            if idx in self._work_cache:
                self._work_cache.move_to_end(idx)
                return self._work_cache[idx]
            if idx not in self._work_disk:
                return self.get_orig(idx)
            img = core.read_image_bgr(self._work_disk[idx])
            self._cache_work(idx, img)
            return img

    def _cache_work(self, idx: int, img: np.ndarray) -> None:
        # 磁盘映射只指向最新版本。只在淘汰尚未落盘的工作图时编码。
        if idx not in self._work_cache and len(self._work_cache) >= 10:
            old = next(iter(self._work_cache))
            if old not in self._work_disk:
                path = self._tmp_dir / f"work_{uuid.uuid4().hex}.png"
                core.write_image(self._work_cache[old], path)
                self._work_disk[old] = path
            del self._work_cache[old]
        self._work_cache[idx] = img
        self._work_cache.move_to_end(idx)

    def resolved_dataset_dir(self) -> Path:
        raw = str(self.config.get("dataset_dir", "") or "").strip()
        return Path(raw) if raw else dataset_store.default_dataset_dir()

    def resolved_contributor_id(self) -> str:
        mode = str(self.config.get("contributor_mode", "auto") or "auto")
        if mode == "owner":
            return ""
        return dataset_store.validate_contributor_id(self.config.get("contributor_id", ""), allow_empty=True)

    def get_mask(self, idx: int) -> np.ndarray | None:
        """获取当前图 8-bit 灰度选区（只读；选区不可用时返回 None）。"""
        with self.lock:
            if idx in self._mask_invalid:
                return None
            if idx in self._mask_cache:
                self._mask_cache.move_to_end(idx)
                return self._mask_cache[idx]
            if idx in self._mask_disk:
                raw = self._mask_disk[idx].read_bytes()
                m = cv2.imdecode(np.frombuffer(raw, dtype=np.uint8), cv2.IMREAD_UNCHANGED)
                if m is not None and m.ndim == 2 and m.dtype == np.uint8:
                    self._cache_mask(idx, m)
                    return m
            if idx not in self.dims:
                self.get_orig(idx)
            width, height = self.dims[idx]
            return np.zeros((height, width), np.uint8)

    def _cache_mask(self, idx: int, mask: np.ndarray) -> None:
        if idx not in self._mask_cache and len(self._mask_cache) >= 10:
            old = next(iter(self._mask_cache))
            if old not in self._mask_disk:
                path = self._tmp_dir / f"mask_{uuid.uuid4().hex}.png"
                ok, buf = cv2.imencode(".png", self._mask_cache[old], [cv2.IMWRITE_PNG_COMPRESSION, 3])
                if ok:
                    path.write_bytes(buf.tobytes())
                    self._mask_disk[old] = path
            del self._mask_cache[old]
        self._mask_cache[idx] = mask
        self._mask_cache.move_to_end(idx)

    def _publish_mask(self, idx: int, mask: np.ndarray | None, *, valid: bool) -> None:
        old = self._mask_disk.pop(idx, None)
        if old:
            try:
                old.unlink(missing_ok=True)
            except OSError:
                pass
        if not valid or mask is None:
            self._mask_cache.pop(idx, None)
            self._mask_invalid.add(idx)
            return
        self._mask_invalid.discard(idx)
        if not np.any(mask > 0):
            self._mask_cache.pop(idx, None)
        else:
            self._cache_mask(idx, mask)

    def _publish(self, idx: int, img: np.ndarray) -> None:
        if np.array_equal(img, self.get_orig(idx)):
            self._work_cache.pop(idx, None)
        else:
            self._cache_work(idx, img)
        old = self._work_disk.pop(idx, None)
        if old:
            try:
                old.unlink(missing_ok=True)
            except OSError:
                pass  # 会话退出时统一清理
        self._image_versions[idx] = self._image_versions.get(idx, 0) + 1
        self._thumb_cache.pop(idx, None)
        self._exported_indices.discard(idx)

    def _check_epoch(self, epoch: int | None) -> None:
        if epoch is not None and self.file_epoch != epoch:
            raise StaleState("图包或顺序已改变，请刷新页面后重试")

    def edit(
        self,
        idx: int,
        operation,
        epoch: int | None = None,
        *,
        mask_op=None,
        reset_mask: bool = False,
    ) -> dict[str, Any]:
        with self.lock:
            self._check_epoch(epoch)
            before = self.get_work(idx)
            after = before.copy()
            operation(after)

            ds_enabled = bool(self.config.get("dataset_enabled", False))
            prev_valid = idx not in self._mask_invalid
            before_mask: np.ndarray | None = None
            after_mask: np.ndarray | None = None
            after_valid = prev_valid

            if reset_mask:
                # 重置原图时，选区同步清零并恢复为干净可用空选区
                before_mask = self.get_mask(idx) if prev_valid else dataset_store.empty_mask_for_image(before)
                after_mask = dataset_store.empty_mask_for_image(before)
                after_valid = True
            elif ds_enabled and prev_valid and mask_op is not None:
                before_mask = self.get_mask(idx)
                after_mask = before_mask.copy()
                mask_op(after_mask)
            elif not ds_enabled:
                # 未启用留存时产生了真实打码变化 -> 标记选区不可用，防止中途开启时误猜为负样本
                if not np.array_equal(before, after):
                    after_valid = False

            patch = editor_history.build_pair_patch(
                before, after, before_mask, after_mask, prev_valid, after_valid
            )
            if patch is not None:
                self._publish(idx, after)
                if reset_mask or (ds_enabled and prev_valid and mask_op is not None) or (prev_valid != after_valid):
                    self._publish_mask(idx, after_mask, valid=after_valid)
                if patch.has_mask_diff or (prev_valid != after_valid):
                    if self._dataset_status.get(idx) == "captured":
                        self._dataset_status[idx] = "dirty"
                self.history.push(idx, patch, self.config["undo_budget_mb"])
            return self._edit_status(idx, patch is not None)

    def _edit_status(self, idx: int, changed: bool) -> dict[str, Any]:
        return {
            "ok": changed,
            "version": self._image_versions.get(idx, 0),
            "censored": idx in self._work_cache or idx in self._work_disk,
            "can_undo": bool(self.history.stacks.get(idx)),
            "mask_invalid": idx in self._mask_invalid,
            "dataset_version": self.dataset_version,
            "dataset_status": self._dataset_status.get(idx, ""),
        }

    def undo_censor(self, idx: int, epoch: int | None = None) -> dict[str, Any]:
        with self.lock:
            self._check_epoch(epoch)
            stack = self.history.stacks.get(idx)
            if not stack:
                return self._edit_status(idx, False)
            top = stack[-1]
            restored = top.restore(self.get_work(idx))
            self._publish(idx, restored)

            # 成对恢复选区层与选区有效性
            if top.prev_mask_valid is not None:
                if top.prev_mask_valid:
                    base_m = self.get_mask(idx)
                    if base_m is None:
                        base_m = dataset_store.empty_mask_for_image(restored)
                    restored_mask = top.restore_mask(base_m)
                    self._publish_mask(idx, restored_mask, valid=True)
                else:
                    self._publish_mask(idx, None, valid=False)
                if top.has_mask_diff and self._dataset_status.get(idx) == "captured":
                    self._dataset_status[idx] = "dirty"

            self.history.discard_last(idx)
            return self._edit_status(idx, True)

    def set_boxes(self, idx: int, boxes: list[dict]) -> None:
        if boxes != self.text_boxes.get(idx, []):
            self._exported_indices.discard(idx)
        self.text_boxes[idx] = boxes

    def invalidate_render(self) -> None:
        # 调用方在会话锁内修改样式并递增版本。即使参数改回原值，旧导出也不能覆盖新状态。
        self.render_version += 1
        self._exported_indices.clear()

    def set_roles(self, roles: list[dict]) -> None:
        if roles != self.roles:
            self.invalidate_render()
            self.roles = roles

    def get_watermark_rgba(self) -> np.ndarray | None:
        wm_path = str(self.config.get("wm_path", "") or "").strip()
        if not self.config.get("wm_enabled") or not wm_path or not Path(wm_path).exists():
            return None
        with self.lock:
            if self._wm_cache and self._wm_cache[0] == wm_path:
                return self._wm_cache[1]
        rgba = core.load_watermark_rgba(wm_path)
        with self.lock:
            self._wm_cache = (wm_path, rgba)
        return rgba

    def _resolve_upscaler_path(self, model_name: str | None = None) -> Path | None:
        models = upscaler_core.list_upscaler_models()
        if not models:
            return None
        want = (model_name or "").strip()
        for m in models:
            if m["name"] == want or m["path"] == want:
                return Path(m["path"])
        return Path(models[0]["path"])

    def snapshot(self, idx: int, epoch: int | None = None) -> OutputSnapshot:
        with self.lock:
            self._check_epoch(epoch)
            return OutputSnapshot(
                self.file_epoch, self.render_version, self._image_versions.get(idx, 0), self.files[idx],
                self.get_work(idx), copy.deepcopy(self.text_boxes.get(idx, [])),
                copy.deepcopy(self.roles_map()), dict(self.config), self.default_font,
                self.get_watermark_rgba(),
            )

    def compose_for_output(self, snap: OutputSnapshot, upscale: bool = False,
                           upscale_model: str | None = None,
                           upscale_scale: float | None = None) -> np.ndarray:
        work = snap.work
        boxes = copy.deepcopy(snap.boxes)
        rmap = copy.deepcopy(snap.roles)
        if upscale:
            mp = self._resolve_upscaler_path(upscale_model or snap.config.get("upscale_model"))
            raw_sc = snap.config.get("upscale_scale", 1.4) if upscale_scale is None else upscale_scale
            try:
                target_sc = max(1.0, min(2.0, float(raw_sc)))
            except Exception:
                target_sc = 1.4
            if mp is not None:
                work, sc = self.upscaler.upscale_bgr(work, mp, out_scale=target_sc)
                if abs(sc - 1.0) > 1e-3:
                    for b in boxes:
                        if b.get("box") and len(b["box"]) >= 4:
                            b["box"] = [int(round(v * sc)) for v in b["box"]]
                        if b.get("size"):
                            b["size"] = int(round(float(b["size"]) * sc))
                    for r in rmap.values():
                        if r.get("size"):
                            r["size"] = int(round(float(r["size"]) * sc))

        return brush_censor.composite_full_image(
            work,
            boxes,
            rmap,
            snap.font,
            watermark_rgba=snap.watermark,
            wm_cfg=snap.config,
        )

    def dataset_snapshot(self, idx: int, epoch: int | None = None,
                         dataset_version: int | None = None) -> DatasetSnapshot:
        with self.lock:
            self._check_epoch(epoch)
            if not self.config.get("dataset_enabled", False):
                raise ValueError("数据集手动留存尚未启用，请先在设置中开启")
            if dataset_version is not None and dataset_version != self.dataset_version:
                raise StaleState("留存目录或身份已改变，请重新确认")
            if idx not in self.dims:
                self.get_orig(idx)
            width, height = self.dims[idx]
            valid = idx not in self._mask_invalid
            mask = self.get_mask(idx) if valid else None
            return DatasetSnapshot(
                epoch=self.file_epoch,
                version=self._image_versions.get(idx, 0),
                source=self.files[idx],
                expected_shape=(height, width),
                dataset_version=self.dataset_version,
                source_sha256=self.source_hashes[idx],
                mask=mask.copy() if mask is not None else None,
                mask_valid=valid,
                dataset_dir=self.resolved_dataset_dir(),
                contributor_id=self.resolved_contributor_id(),
            )

    def capture_dataset_from_snapshot(
        self,
        idx: int,
        snap: DatasetSnapshot,
        *,
        overwrite_mask: bool = False,
    ) -> dict[str, Any]:
        if not snap.mask_valid or snap.mask is None:
            msg = "该图选区不可用（已有打码或旧工程缺少历史选区，不能猜成负样本；如需留存请先重置原图再重新打码）"
            with self.lock:
                if snap.epoch == self.file_epoch and snap.dataset_version == self.dataset_version:
                    self._dataset_status[idx] = "failed"
                    self._dataset_error[idx] = msg
            return {"ok": False, "needs_overwrite_confirm": False, "message": msg}

        try:
            with self.dataset_lock:
                res = dataset_store.capture_sample(
                    dataset_dir=snap.dataset_dir,
                    source_path=snap.source,
                    expected_shape=snap.expected_shape,
                    expected_sha256=snap.source_sha256,
                    mask=snap.mask,
                    contributor_id=snap.contributor_id,
                    overwrite_mask=overwrite_mask,
                )
        except Exception as exc:
            msg = f"{type(exc).__name__}: {exc}"
            with self.lock:
                if snap.epoch == self.file_epoch and snap.dataset_version == self.dataset_version:
                    self._dataset_status[idx] = "failed"
                    self._dataset_error[idx] = msg
            return {"ok": False, "needs_overwrite_confirm": False, "message": msg}

        with self.lock:
            if snap.epoch == self.file_epoch and snap.dataset_version == self.dataset_version:
                if res.get("ok"):
                    if snap.version == self._image_versions.get(idx, 0):
                        self._dataset_status[idx] = "captured"
                    else:
                        self._dataset_status[idx] = "dirty"
                    self._dataset_error.pop(idx, None)
                elif not res.get("needs_overwrite_confirm"):
                    self._dataset_status[idx] = "failed"
                    self._dataset_error[idx] = res.get("message", "留存失败")
        return res

    def export_one_from_snapshot(
        self,
        idx: int,
        snap: OutputSnapshot,
        out_dir: Path,
        counter: int,
        template_override: str | None = None,
        upscale: bool | None = None,
        upscale_model: str | None = None,
        upscale_scale: float | None = None,
    ) -> tuple[Path, bool, int]:
        do_up = bool(snap.config.get("upscale_enabled", False)) if upscale is None else bool(upscale)
        composed = self.compose_for_output(
            snap, upscale=do_up, upscale_model=upscale_model, upscale_scale=upscale_scale
        )
        fmt = str(snap.config.get("format", "jpg")).lower()
        ext = "png" if fmt == "png" else ("webp" if fmt == "webp" else "jpg")
        quality = int(snap.config.get("quality", 98))
        tpl = template_override if template_override is not None else snap.config.get("name_template", "{num:3}")
        fname = _format_output_filename(tpl, snap.source, counter, ext)
        target = core.unique_path(out_dir / fname)
        core.write_image(composed, target, quality=quality)
        with self.lock:
            current = (snap.epoch == self.file_epoch
                       and snap.render_version == self.render_version
                       and snap.version == self._image_versions.get(idx, 0)
                       and snap.boxes == self.text_boxes.get(idx, []))
            if current:
                self._exported_indices.add(idx)
            return target, current, self.render_version

    def export_one(
        self,
        idx: int,
        out_dir: Path,
        counter: int,
        template_override: str | None = None,
        upscale: bool | None = None,
        upscale_model: str | None = None,
        upscale_scale: float | None = None,
        epoch: int | None = None,
        expected_render: int | None = None,
    ) -> tuple[Path, bool, int]:
        snap = self.snapshot(idx, epoch)
        if expected_render is not None and snap.render_version != expected_render:
            raise StaleState("导出设置已更改，请重新批量导出")
        return self.export_one_from_snapshot(
            idx, snap, out_dir, counter,
            template_override=template_override,
            upscale=upscale,
            upscale_model=upscale_model,
            upscale_scale=upscale_scale,
        )

    def create_task(self, title: str) -> str:
        tid = uuid.uuid4().hex[:12]
        with self.lock:
            self.tasks[tid] = {
                "id": tid,
                "title": title,
                "status": "running",
                "done": 0,
                "total": 1,
                "message": "准备中...",
                "result": None,
                "error": "",
            }
        return tid

    def update_task(self, tid: str, **kwargs: Any) -> None:
        with self.lock:
            if tid in self.tasks:
                self.tasks[tid].update(kwargs)


STATE = StudioState()


class StudioHandler(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"

    def log_message(self, format: str, *args: Any) -> None:
        # 静默常规访问日志，仅保留关键输出
        pass

    def _send_json(self, payload: Any, status: int = 200) -> None:
        raw = json.dumps(payload, ensure_ascii=False).encode("utf-8")
        self.send_response(status)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(raw)))
        self.send_header("Cache-Control", "no-store")
        self.end_headers()
        self.wfile.write(raw)

    def _send_bytes(self, data: bytes, content_type: str, cache_control: str = "no-store") -> None:
        self.send_response(200)
        self.send_header("Content-Type", content_type)
        self.send_header("Content-Length", str(len(data)))
        self.send_header("Cache-Control", cache_control)
        self.end_headers()
        self.wfile.write(data)

    def _read_json(self) -> dict[str, Any]:
        length = int(self.headers.get("Content-Length", "0") or 0)
        if length <= 0:
            return {}
        raw = self.rfile.read(length)
        return json.loads(raw.decode("utf-8"))

    def do_GET(self) -> None:
        parsed = urllib.parse.urlparse(self.path)
        path = parsed.path
        qs = urllib.parse.parse_qs(parsed.query)

        try:
            if path == "/" or path == "/index.html":
                self._serve_static("index.html")
                return
            if path == "/m":
                self.send_response(302)
                self.send_header("Location", "/m/")
                self.send_header("Content-Length", "0")
                self.end_headers()
                return
            if path.startswith("/m/"):
                rel = path[len("/m/"):] or "index.html"
                self._serve_static(rel, root_dir=MOBILE_PWA_DIR)
                return
            if path.startswith("/static/"):
                rel = path[len("/static/"):]
                self._serve_static(rel)
                return

            if path == "/api/mobile_info":
                lan_ip = _get_lan_ip()
                port = self.server.server_address[1]
                self._send_json({"lan_ip": lan_ip, "port": port, "url": f"http://{lan_ip}:{port}/m/"})
                return

            if path == "/api/state":
                self._send_json(STATE.get_summary())
                return

            if path == "/api/fonts":
                with STATE.lock:
                    self._send_json({
                        "loaded": STATE._fonts_loaded,
                        "default_font": STATE.default_font,
                        "curated_fonts": STATE.curated_fonts,
                        "fonts": STATE.fonts,
                    })
                return

            if path.startswith("/api/font_file/"):
                fidx = int(path.split("/")[-1])
                with STATE.lock:
                    if fidx < 0 or fidx >= len(STATE.fonts):
                        self.send_error(404)
                        return
                    fpath = Path(STATE.fonts[fidx]["path"])
                if not fpath.exists():
                    self.send_error(404)
                    return
                mime = "font/otf" if fpath.suffix.lower() == ".otf" else "font/ttf"
                self._send_bytes(fpath.read_bytes(), mime, cache_control="public, max-age=86400")
                return

            if path.startswith("/api/image/"):
                idx = int(path.split("/")[-1])
                layer = (qs.get("layer", ["work"])[0] or "work").lower()
                if layer == "mask":
                    mask = STATE.get_mask(idx)
                    if mask is None:
                        orig = STATE.get_orig(idx)
                        h, w = orig.shape[:2]
                        rgba = np.zeros((h, w, 4), dtype=np.uint8)
                    else:
                        h, w = mask.shape[:2]
                        rgba = np.zeros((h, w, 4), dtype=np.uint8)
                        # BGRA: 亮洋红半透明选区预览（仅视觉参考）
                        rgba[:, :, 0] = 180
                        rgba[:, :, 1] = 60
                        rgba[:, :, 2] = 255
                        rgba[:, :, 3] = (mask.astype(np.uint16) * 145 // 255).astype(np.uint8)
                    ok, buf = cv2.imencode(".png", rgba, [cv2.IMWRITE_PNG_COMPRESSION, 1])
                    if not ok:
                        self.send_error(500)
                        return
                    self._send_bytes(buf.tobytes(), "image/png")
                    return
                if layer == "orig":
                    img = STATE.get_orig(idx)
                elif layer == "composed":
                    img = STATE.compose_for_output(STATE.snapshot(idx), upscale=False)
                elif layer == "upscaled":
                    m_name = (qs.get("model", [""])[0] or "").strip() or None
                    sc_raw = (qs.get("scale", [""])[0] or "").strip()
                    sc_val = float(sc_raw) if sc_raw else None
                    img = STATE.compose_for_output(
                        STATE.snapshot(idx), upscale=True, upscale_model=m_name, upscale_scale=sc_val
                    )
                else:
                    img = STATE.get_work(idx)
                ok, buf = cv2.imencode(".jpg", img, [cv2.IMWRITE_JPEG_QUALITY, 93])
                if not ok:
                    self.send_error(500)
                    return
                self._send_bytes(buf.tobytes(), "image/jpeg")
                return

            if path.startswith("/api/thumb/"):
                idx = int(path.split("/")[-1])
                with STATE.lock:
                    cached = STATE._thumb_cache.get(idx)
                    stamp = STATE.file_epoch, STATE._image_versions.get(idx, 0)
                if cached is not None:
                    self._send_bytes(cached, "image/jpeg", cache_control="no-store")
                    return
                img = STATE.get_work(idx)
                h, w = img.shape[:2]
                tw = 180
                th = max(1, int(round(h * tw / max(1, w))))
                small = cv2.resize(img, (tw, th), interpolation=cv2.INTER_AREA)
                ok, buf = cv2.imencode(".jpg", small, [cv2.IMWRITE_JPEG_QUALITY, 80])
                data = buf.tobytes() if ok else b""
                with STATE.lock:
                    if stamp == (STATE.file_epoch, STATE._image_versions.get(idx, 0)):
                        STATE._thumb_cache[idx] = data
                    while len(STATE._thumb_cache) > 300:
                        STATE._thumb_cache.popitem(last=False)
                self._send_bytes(data, "image/jpeg")
                return

            if path.startswith("/api/image_meta/"):
                idx = int(path.split("/")[-1])
                img = STATE.get_orig(idx)
                h, w = img.shape[:2]
                with STATE.lock:
                    self._send_json({
                        "idx": idx,
                        "width": w,
                        "height": h,
                        "name": STATE.files[idx].name,
                        "version": STATE._image_versions.get(idx, 0),
                        "boxes": STATE.text_boxes.get(idx, []),
                        "can_undo": bool(STATE.history.stacks.get(idx)),
                        "mask_invalid": idx in STATE._mask_invalid,
                        "dataset_version": STATE.dataset_version,
                        "dataset_status": STATE._dataset_status.get(idx, ""),
                        "dataset_error": STATE._dataset_error.get(idx, ""),
                    })
                return

            if path == "/api/script":
                with STATE.lock:
                    self._send_json({
                        "filename": STATE.script_filename,
                        "raw": STATE.script_raw,
                        "items": STATE.script_items,
                        "roles": STATE.roles,
                        "offset": STATE.script_offset,
                        "placed_map": STATE.placed_map(),
                    })
                return

            if path.startswith("/api/task/"):
                tid = path.split("/")[-1]
                with STATE.lock:
                    t = STATE.tasks.get(tid)
                if not t:
                    self._send_json({"error": "任务不存在"}, status=404)
                    return
                self._send_json(t)
                return

            self.send_error(404)
        except Exception as exc:
            self._send_json({"error": f"{type(exc).__name__}: {exc}"}, status=500)

    def do_POST(self) -> None:
        parsed = urllib.parse.urlparse(self.path)
        path = parsed.path

        try:
            body = self._read_json()

            if path == "/api/pick_folder":
                title = body.get("title", "选择文件夹")
                folder = _pick_native_path("folder", title=title)
                self._send_json({"path": folder})
                return

            if path == "/api/pick_file":
                kind = body.get("kind", "script")
                if kind == "script":
                    ft = "[('文本文档', '*.md;*.txt;*.csv;*.tsv'), ('所有文件', '*.*')]"
                    title = "选择配套分镜 / 台词文档"
                elif kind == "watermark":
                    ft = "[('图片文件', '*.png;*.webp;*.jpg;*.jpeg'), ('所有文件', '*.*')]"
                    title = "选择水印图片"
                elif kind == "project":
                    ft = "[('Censor Studio 工程', '*.cstudio.json'), ('所有文件', '*.*')]"
                    title = "加载工程文件"
                else:
                    ft = "[('所有文件', '*.*')]"
                    title = "选择文件"
                p = _pick_native_path("file", title=title, filetypes=ft)
                self._send_json({"path": p})
                return

            if path == "/api/open_folder":
                folder = str(body.get("folder", "")).strip()
                sort_mode = body.get("sort_mode")
                summary = STATE.open_folder(folder, sort_mode=sort_mode)
                self._send_json(summary)
                return

            if path in ("/api/sort", "/api/reorder") and type(body.get("epoch")) is not int:
                raise StaleState("缺少有效的图包版本，请刷新页面后重试")

            if path == "/api/sort":
                mode = str(body.get("sort_mode", "name"))
                self._send_json(STATE.resort(mode, body["epoch"]))
                return

            if path == "/api/reorder":
                order = [int(x) for x in body.get("order", [])]
                self._send_json(STATE.reorder(order, body["epoch"]))
                return

            if path == "/api/config":
                with STATE.lock:
                    if any(k.startswith(("dataset_", "contributor_")) for k in body):
                        raise ValueError("请通过 /api/dataset/config 修改数据集配置")
                    if "undo_budget_mb" in body:
                        body["undo_budget_mb"] = max(0, int(body["undo_budget_mb"]))
                        STATE.history.trim(body["undo_budget_mb"])
                    if any(k in RENDER_KEYS and STATE.config[k] != v for k, v in body.items()):
                        STATE.invalidate_render()
                    for k, v in body.items():
                        if k in DEFAULT_WEB_CONFIG:
                            STATE.config[k] = v
                    if "conf" in body:
                        STATE.engine.conf = float(body["conf"])
                    if "text_font" in body:
                        STATE.default_font = body["text_font"] or core.default_font_path()
                    STATE.save_config()
                    response = {"ok": True, "config": dict(STATE.config), "render_version": STATE.render_version}
                self._send_json(response)
                return

            if path == "/api/roles":
                new_roles = body.get("roles")
                if not isinstance(new_roles, list):
                    raise ValueError("roles 必须是数组")
                with STATE.lock:
                    STATE.set_roles(new_roles)
                    version = STATE.render_version
                    # 同步更新审核台条目里的 role_name
                    rmap = {r["id"]: r["name"] for r in new_roles}
                    for it in STATE.script_items:
                        if it.get("role_id") in rmap:
                            it["role_name"] = rmap[it["role_id"]]
                self._send_json({"ok": True, "roles": new_roles, "render_version": version})
                return

            if path == "/api/text/global_size":
                size = max(12, min(200, int(body.get("size", 36))))
                cur_idx = body.get("cur_idx")
                with STATE.lock:
                    STATE._check_epoch(body.get("epoch"))
                    STATE.config["text_size"] = size
                    STATE.save_config()
                    updated_roles = copy.deepcopy(STATE.roles)
                    for r in updated_roles:
                        r["size"] = size
                    STATE.roles = updated_roles
                    rmap = STATE.roles_map()
                    # 同步更新整套图包已有字框：清除单框旧字号覆盖，并按中心点平滑重算边框尺寸
                    for img_idx, blist in STATE.text_boxes.items():
                        if not blist:
                            continue
                        dims = STATE.dims.get(img_idx)
                        if dims is None and 0 <= img_idx < len(STATE.files):
                            orig = STATE.get_orig(img_idx)
                            dims = (orig.shape[1], orig.shape[0])
                        if dims is None:
                            continue
                        iw, ih = dims
                        for b in blist:
                            b["size"] = None
                            role = rmap.get(b.get("role_id", ""), {})
                            is_nar = bool(role.get("is_narration") or b.get("kind") == "narration")
                            if b.get("box") and len(b["box"]) >= 4:
                                b["box"] = smart_layout.resize_box_for_font(
                                    b["box"], str(b.get("text", "")), size, iw, ih, is_narration=is_nar
                                )
                    STATE.invalidate_render()
                    version = STATE.render_version
                    cur_boxes = copy.deepcopy(STATE.text_boxes.get(int(cur_idx), [])) if cur_idx is not None and int(cur_idx) >= 0 else None
                self._send_json({
                    "ok": True,
                    "size": size,
                    "roles": updated_roles,
                    "boxes": cur_boxes,
                    "render_version": version,
                })
                return

            if path == "/api/text/global_font":
                font_path = str(body.get("font") or "").strip() or core.default_font_path()
                cur_idx = body.get("cur_idx")
                if not Path(font_path).exists():
                    raise ValueError(f"字体文件不存在: {font_path}")
                with STATE.lock:
                    STATE._check_epoch(body.get("epoch"))
                    STATE.config["text_font"] = font_path
                    STATE.default_font = font_path
                    STATE.save_config()
                    updated_roles = copy.deepcopy(STATE.roles)
                    for r in updated_roles:
                        r["font"] = font_path
                    STATE.roles = updated_roles
                    for blist in STATE.text_boxes.values():
                        for b in blist:
                            b["font"] = ""
                    STATE.invalidate_render()
                    version = STATE.render_version
                    cur_boxes = copy.deepcopy(STATE.text_boxes.get(int(cur_idx), [])) if cur_idx is not None and int(cur_idx) >= 0 else None
                self._send_json({
                    "ok": True,
                    "font": font_path,
                    "roles": updated_roles,
                    "boxes": cur_boxes,
                    "render_version": version,
                })
                return

            if path == "/api/text/global_style":
                preset = str(body.get("style_preset") or STATE.config.get("text_style_preset") or "comic").strip().lower()
                if preset not in {"comic", "bold", "card", "clean"}:
                    preset = "comic"
                stroke_scale = max(0.5, min(2.0, float(body.get("stroke_scale", STATE.config.get("text_stroke_scale", 1.0)))))
                with STATE.lock:
                    STATE._check_epoch(body.get("epoch"))
                    STATE.config["text_style_preset"] = preset
                    STATE.config["text_stroke_scale"] = round(stroke_scale, 2)
                    STATE.save_config()
                    STATE.invalidate_render()
                    version = STATE.render_version
                self._send_json({
                    "ok": True,
                    "style_preset": preset,
                    "stroke_scale": round(stroke_scale, 2),
                    "render_version": version,
                })
                return

            # -------------------- 打码相关 --------------------

            if path == "/api/censor/brush":
                idx = int(body["idx"])
                points = body.get("points", [])
                radius = int(body.get("radius", STATE.config.get("brush_radius", 32)))
                effect = str(body.get("effect", STATE.config.get("effect", "mosaic")))
                strength = int(body.get("strength", STATE.config.get("strength", 5)))
                feather = int(body.get("feather", STATE.config.get("brush_feather", 4)))
                erase = bool(body.get("erase", False))
                solid_color = str(body.get("solid_color", STATE.config.get("solid_color", "#000000")))

                result = STATE.edit(
                    idx,
                    lambda work: brush_censor.apply_brush_stroke(
                        work, STATE.get_orig(idx), points, radius=radius, effect=effect,
                        strength=strength, feather=feather, erase=erase, solid_color=solid_color,
                    ),
                    epoch=body.get("epoch"),
                    mask_op=lambda m: dataset_store.apply_brush_to_mask(
                        m, points, radius=radius, feather=feather, erase=erase
                    ),
                )
                self._send_json(result)
                return

            if path == "/api/censor/rect":
                idx = int(body["idx"])
                box = body["box"]
                effect = str(body.get("effect", STATE.config.get("effect", "mosaic")))
                strength = int(body.get("strength", STATE.config.get("strength", 5)))
                self._send_json(STATE.edit(
                    idx,
                    lambda work: core.apply_effect(work, box, effect=effect, strength=strength),
                    epoch=body.get("epoch"),
                    mask_op=lambda m: dataset_store.apply_rect_to_mask(m, box),
                ))
                return

            if path == "/api/censor/auto":
                idx = int(body["idx"])
                effect = str(body.get("effect", STATE.config.get("effect", "mosaic")))
                strength = int(body.get("strength", STATE.config.get("strength", 5)))
                conf = float(body.get("conf", STATE.config.get("conf", 0.55)))
                cls_map = body.get("classes", STATE.config.get("classes", {}))
                enabled = {int(k) for k, v in cls_map.items() if v}

                details: dict[str, Any] = {}
                applied_boxes: list[Any] = []

                def apply_auto(work):
                    STATE.engine.conf = conf
                    applied, dets = STATE.engine.detect_and_apply(work, enabled, effect=effect, strength=strength)
                    details.update(applied=applied, detections=dets)
                    applied_boxes.clear()
                    applied_boxes.extend(d["bbox"] for d in dets if d.get("applied"))

                result = STATE.edit(
                    idx,
                    apply_auto,
                    epoch=body.get("epoch"),
                    mask_op=lambda m: dataset_store.apply_boxes_to_mask(m, applied_boxes),
                )
                self._send_json({**result, **details, "changed": result["ok"], "ok": True})
                return

            if path == "/api/censor/undo":
                self._send_json(STATE.undo_censor(int(body["idx"]), epoch=body.get("epoch")))
                return

            if path == "/api/censor/reset":
                idx = int(body["idx"])
                self._send_json(STATE.edit(
                    idx,
                    lambda work: np.copyto(work, STATE.get_orig(idx)),
                    epoch=body.get("epoch"),
                    reset_mask=True,
                ))
                return

            # -------------------- 独立字框操作 --------------------

            if path == "/api/boxes/place_items":
                # 逐张自由嵌字核心接口：将 1 条或多条台词增量智能选位落到指定图片，不改动该图已有字框！
                idx = int(body["idx"])
                item_ids = body.get("item_ids") or []
                raw_items = body.get("items") or []
                with STATE.lock:
                    if idx < 0 or idx >= len(STATE.files):
                        raise ValueError("图片索引越界")
                    cur_boxes = copy.deepcopy(STATE.text_boxes.get(idx, []))
                    rmap = STATE.roles_map()
                    dfont = STATE.default_font
                    items_by_id = {it["id"]: it for it in STATE.script_items}

                to_place: list[dict[str, Any]] = []
                for sid in item_ids:
                    it = items_by_id.get(sid)
                    if not it:
                        continue
                    txt = (it.get("polished_text") if (it.get("use_polished") and it.get("polished_text")) else it.get("raw_text", "")).strip()
                    if not txt:
                        continue
                    to_place.append({
                        "id": uuid.uuid4().hex[:10],
                        "script_item_id": it["id"],
                        "role_id": it.get("role_id", ""),
                        "kind": it.get("kind", "dialogue"),
                        "is_inner": bool(it.get("is_inner", False)),
                        "text": txt,
                        "enabled": True,
                        "box": [40, 40, 320, 140],
                        "font": "",
                        "size": None,
                        "color": "",
                        "stroke": None,
                        "stroke_color": "",
                        "align": "",
                        "bg_enabled": None,
                        "bg_color": "",
                        "bg_opacity": None,
                    })
                for custom in raw_items:
                    txt = str(custom.get("text", "")).strip()
                    if not txt:
                        continue
                    to_place.append({
                        "id": uuid.uuid4().hex[:10],
                        "script_item_id": custom.get("script_item_id", ""),
                        "role_id": custom.get("role_id", ""),
                        "kind": custom.get("kind", "dialogue"),
                        "is_inner": bool(custom.get("is_inner", False)),
                        "text": txt,
                        "enabled": True,
                        "box": [40, 40, 320, 140],
                        "font": "",
                        "size": None,
                        "color": "",
                        "stroke": None,
                        "stroke_color": "",
                        "align": "",
                        "bg_enabled": None,
                        "bg_color": "",
                        "bg_opacity": None,
                    })

                if not to_place:
                    self._send_json({"ok": False, "boxes": cur_boxes, "placed_map": STATE.placed_map()})
                    return

                img = STATE.get_orig(idx)
                placed = smart_layout.auto_place_incremental(img, cur_boxes, to_place, rmap, default_font=dfont)
                with STATE.lock:
                    STATE._check_epoch(body.get("epoch"))
                    STATE.set_boxes(idx, placed)
                self._send_json({
                    "ok": True,
                    "added": len(to_place),
                    "boxes": placed,
                    "placed_map": STATE.placed_map(),
                })
                return

            if path == "/api/boxes/unplace_item":
                # 将某条台词从已嵌图片中撤回待嵌台词池
                sid = str(body.get("script_item_id", "")).strip()
                affected: list[int] = []
                with STATE.lock:
                    STATE._check_epoch(body.get("epoch"))
                    for img_idx, blist in list(STATE.text_boxes.items()):
                        new_list = [b for b in blist if b.get("script_item_id") != sid]
                        if len(new_list) != len(blist):
                            STATE.set_boxes(img_idx, new_list)
                            affected.append(img_idx)
                self._send_json({
                    "ok": True,
                    "affected": affected,
                    "placed_map": STATE.placed_map(),
                })
                return

            if path == "/api/boxes/auto_layout":
                idx = int(body["idx"])
                with STATE.lock:
                    cur_boxes = copy.deepcopy(STATE.text_boxes.get(idx, []))
                    rmap = STATE.roles_map()
                    dfont = STATE.default_font
                if not cur_boxes:
                    self._send_json({"ok": True, "boxes": []})
                    return
                img = STATE.get_orig(idx)
                placed = smart_layout.auto_place_boxes(img, cur_boxes, rmap, default_font=dfont)
                with STATE.lock:
                    STATE._check_epoch(body.get("epoch"))
                    STATE.set_boxes(idx, placed)
                self._send_json({"ok": True, "boxes": placed})
                return

            if path.startswith("/api/boxes/"):
                idx = int(path.split("/")[-1])
                boxes = body.get("boxes", [])
                with STATE.lock:
                    STATE._check_epoch(body.get("epoch"))
                    STATE.set_boxes(idx, boxes)
                self._send_json({"ok": True, "count": len(boxes), "placed_map": STATE.placed_map()})
                return

            # -------------------- 文档批量嵌字流水线 --------------------

            if path == "/api/script/load":
                # 支持直接传本地文件路径，或前端上传的文本内容
                fpath = str(body.get("path", "") or "").strip()
                if fpath:
                    p = Path(fpath)
                    if not p.exists():
                        raise ValueError(f"文档不存在: {fpath}")
                    raw_bytes = p.read_bytes()
                    raw_text = None
                    for enc in ("utf-8-sig", "utf-8", "gb18030", "gbk", "utf-16"):
                        try:
                            raw_text = raw_bytes.decode(enc)
                            break
                        except UnicodeDecodeError:
                            continue
                    if raw_text is None:
                        raw_text = raw_bytes.decode("utf-8", errors="replace")
                    filename = p.name
                else:
                    raw_text = str(body.get("content", ""))
                    filename = str(body.get("filename", "已粘贴文档.txt"))

                parsed_res = script_parser.parse_script_local(
                    raw_text,
                    default_font=STATE.default_font,
                    default_size=int(STATE.config.get("text_size", 36)),
                )
                with STATE.lock:
                    STATE.script_filename = filename
                    STATE.script_raw = raw_text
                    STATE.script_items = parsed_res["items"]
                    STATE.set_roles(parsed_res["roles"])
                    version = STATE.render_version
                    STATE.script_offset = 0
                self._send_json({
                    "ok": True,
                    "filename": filename,
                    "shots_count": parsed_res["shots_count"],
                    "render_version": version,
                    "roles": parsed_res["roles"],
                    "items": STATE.script_items,
                    "offset": STATE.script_offset,
                })
                return

            if path == "/api/script/items":
                items = body.get("items")
                if isinstance(items, list):
                    with STATE.lock:
                        STATE.script_items = items
                        if "offset" in body:
                            STATE.script_offset = int(body["offset"])
                self._send_json({"ok": True, "count": len(STATE.script_items)})
                return

            if path == "/api/script/enhance_llm":
                item_ids = body.get("item_ids")  # 可选：只处理勾选的或指定 ID
                polish_strength = str(body.get("polish_strength", STATE.config.get("llm_polish_strength", "light")))
                fix_roles = bool(body.get("fix_roles", True))
                api_base = str(body.get("api_base") or STATE.config.get("llm_api_base", ""))
                api_key = str(body.get("api_key") or STATE.config.get("llm_api_key", ""))
                model = str(body.get("model") or STATE.config.get("llm_model", "deepseek-chat"))

                with STATE.lock:
                    if item_ids:
                        id_set = set(item_ids)
                        targets = [it for it in STATE.script_items if it["id"] in id_set]
                    else:
                        targets = [it for it in STATE.script_items if it.get("enabled", True)]
                    roles_snap = copy.deepcopy(STATE.roles)

                if not targets:
                    raise ValueError("没有可处理的台词条目（请先导入文档并勾选需要处理的条目）")

                tid = STATE.create_task("AI 台词校对与润色")

                def _worker() -> None:
                    try:
                        def _cb(done: int, total: int, msg: str) -> None:
                            STATE.update_task(tid, done=done, total=max(1, total), message=msg)

                        res = script_parser.enhance_items_with_llm(
                            targets,
                            roles_snap,
                            api_base=api_base,
                            api_key=api_key,
                            model=model,
                            polish_strength=polish_strength,
                            fix_roles=fix_roles,
                            progress_cb=_cb,
                        )
                        STATE.update_task(
                            tid,
                            status="done",
                            done=1,
                            total=1,
                            message=f"完成！共校对润色 {res['updated']} 条" + (f"（{len(res['errors'])} 批出错）" if res["errors"] else ""),
                            result={"updated": res["updated"], "errors": res["errors"], "items": STATE.script_items},
                        )
                    except Exception as exc:
                        STATE.update_task(tid, status="error", error=str(exc), message=f"失败: {exc}")

                threading.Thread(target=_worker, daemon=True).start()
                self._send_json({"ok": True, "task_id": tid})
                return

            if path == "/api/script/apply_to_images":
                # 将审核台已勾选的条目写入对应图片字框，并执行纯本地智能选位！
                overwrite = bool(body.get("overwrite", True))
                offset = int(body.get("offset", STATE.script_offset))
                auto_layout = bool(body.get("auto_layout", True))
                with STATE.lock:
                    STATE.script_offset = offset
                    if not STATE.files:
                        raise ValueError("请先打开图片文件夹，再将台词写入图片！")
                    n_imgs = len(STATE.files)
                    grouped: dict[int, list[dict[str, Any]]] = {}
                    for it in STATE.script_items:
                        if not it.get("enabled", True):
                            continue
                        text = (it.get("polished_text") if (it.get("use_polished") and it.get("polished_text")) else it.get("raw_text", "")).strip()
                        if not text:
                            continue
                        target_idx = int(it.get("image_index", max(0, int(it.get("shot_num", 1)) - 1))) + offset
                        if 0 <= target_idx < n_imgs:
                            grouped.setdefault(target_idx, []).append({
                                "id": uuid.uuid4().hex[:10],
                                "script_item_id": it["id"],
                                "role_id": it.get("role_id", ""),
                                "kind": it.get("kind", "dialogue"),
                                "is_inner": bool(it.get("is_inner", False)),
                                "text": text,
                                "enabled": True,
                                "box": [40, 40, 320, 140],
                                # 样式留空表示动态继承所属角色（改一次角色色全套联动！）
                                "font": "",
                                "size": None,
                                "color": "",
                                "stroke": None,
                                "stroke_color": "",
                                "align": "",
                                "bg_enabled": None,
                                "bg_color": "",
                                "bg_opacity": None,
                            })
                    rmap = STATE.roles_map()
                    dfont = STATE.default_font

                tid = STATE.create_task("本地智能排版落框")

                def _layout_worker() -> None:
                    try:
                        img_indices = sorted(grouped.keys())
                        total = max(1, len(img_indices))
                        placed_imgs = 0
                        placed_boxes = 0

                        if overwrite:
                            with STATE.lock:
                                STATE.text_boxes.clear()

                        for step, img_idx in enumerate(img_indices, 1):
                            new_boxes = grouped[img_idx]
                            STATE.update_task(
                                tid,
                                done=step - 1,
                                total=total,
                                message=f"正在为第 {img_idx + 1} 张图计算最佳留白位置 ({step}/{len(img_indices)})...",
                            )
                            if auto_layout:
                                img = STATE.get_orig(img_idx)
                                existing = [] if overwrite else copy.deepcopy(STATE.text_boxes.get(img_idx, []))
                                placed = smart_layout.auto_place_boxes(img, existing + new_boxes, rmap, default_font=dfont)
                            else:
                                existing = [] if overwrite else copy.deepcopy(STATE.text_boxes.get(img_idx, []))
                                placed = existing + new_boxes

                            with STATE.lock:
                                STATE.set_boxes(img_idx, placed)
                            placed_imgs += 1
                            placed_boxes += len(new_boxes)

                        STATE.update_task(
                            tid,
                            status="done",
                            done=total,
                            total=total,
                            message=f"排版完成！共为 {placed_imgs} 张图落框 {placed_boxes} 条台词，请进入画布逐张验收微调。",
                            result={"placed_images": placed_imgs, "placed_boxes": placed_boxes},
                        )
                    except Exception as exc:
                        STATE.update_task(tid, status="error", error=str(exc), message=f"排版失败: {exc}")

                threading.Thread(target=_layout_worker, daemon=True).start()
                self._send_json({"ok": True, "task_id": tid})
                return

            # -------------------- 导出与工程存取 --------------------

            if path == "/api/export/single":
                idx = int(body["idx"])
                out_dir_str = str(body.get("output_dir") or STATE.config.get("output_dir") or "").strip()
                if not out_dir_str:
                    raise ValueError("请先设置输出文件夹")
                out_dir = Path(out_dir_str)
                out_dir.mkdir(parents=True, exist_ok=True)
                with STATE.export_lock:
                    counter = int(STATE.config.get("name_counter", 1))
                    saved_path, exported, version = STATE.export_one(
                        idx, out_dir, counter, epoch=body.get("epoch"))
                    with STATE.lock:
                        STATE.config["name_counter"] = counter + 1
                        STATE.save_config()
                self._send_json({"ok": True, "saved_path": str(saved_path), "next_counter": counter + 1,
                                 "exported": exported, "render_version": version})
                return

            if path == "/api/export/batch":
                out_dir_str = str(body.get("output_dir") or STATE.config.get("output_dir") or "").strip()
                if not out_dir_str:
                    raise ValueError("请先设置输出文件夹")
                req_indices = body.get("indices")
                only_modified = bool(body.get("only_modified", False))
                auto_renumber = bool(body.get("auto_renumber", STATE.config.get("auto_renumber", True)))
                out_dir = Path(out_dir_str)
                out_dir.mkdir(parents=True, exist_ok=True)

                with STATE.lock:
                    if not STATE.files:
                        raise ValueError("当前没有加载图片")
                    epoch = body.get("epoch", STATE.file_epoch)
                    STATE._check_epoch(epoch)
                    render_version = STATE.render_version
                    do_upscale = bool(body.get("upscale_enabled", STATE.config.get("upscale_enabled", False)))
                    up_model = str(body.get("upscale_model") or STATE.config.get("upscale_model") or "").strip() or None
                    up_scale_raw = body.get("upscale_scale", STATE.config.get("upscale_scale", 1.4))
                    try:
                        up_scale = max(1.0, min(2.0, float(up_scale_raw)))
                    except Exception:
                        up_scale = 1.4
                    filenames = [f.name for f in STATE.files]
                    n_files = len(filenames)
                    if isinstance(req_indices, list):
                        indices = [int(i) for i in req_indices if 0 <= int(i) < n_files]
                    elif only_modified:
                        indices = [
                            i for i in range(n_files)
                            if i in STATE._work_disk or i in STATE._work_cache or bool(STATE.text_boxes.get(i))
                        ]
                    else:
                        indices = list(range(n_files))
                    raw_tpl = str(STATE.config.get("name_template", "{num:3}") or "").strip()
                    if auto_renumber:
                        # 批量导出自动从 1 开始按当前剧情顺序连续重命名
                        start_counter = 1
                        pad_w = max(3, len(str(max(1, len(indices)))))
                        tpl_for_batch = raw_tpl if "{num" in raw_tpl else f"{{num:{pad_w}}}"
                    else:
                        start_counter = int(STATE.config.get("name_counter", 1))
                        tpl_for_batch = raw_tpl or "{name}"

                if not indices:
                    raise ValueError("请先在左侧列表勾选至少一张要导出的图片")

                tid = STATE.create_task("批量导出成图")

                def _export_worker() -> None:
                    with STATE.export_lock:
                        _export_batch()

                def _export_batch() -> None:
                    try:
                        total = len(indices)
                        cur_counter = start_counter if auto_renumber else int(STATE.config.get("name_counter", 1))
                        for step, img_idx in enumerate(indices, 1):
                            up_tag = f" [{up_scale:.2f}×高清放大]" if do_upscale else ""
                            STATE.update_task(
                                tid,
                                done=step - 1,
                                total=total,
                                message=f"正在导出第 {step}/{total} 张{up_tag} ({filenames[img_idx]})...",
                            )
                            STATE.export_one(
                                img_idx,
                                out_dir,
                                cur_counter,
                                template_override=tpl_for_batch,
                                upscale=do_upscale,
                                upscale_model=up_model,
                                upscale_scale=up_scale,
                                epoch=epoch,
                                expected_render=render_version,
                            )
                            cur_counter += 1
                        with STATE.lock:
                            if not auto_renumber:
                                STATE.config["name_counter"] = cur_counter
                                STATE.save_config()
                        STATE.update_task(
                            tid,
                            status="done",
                            done=total,
                            total=total,
                            message=f"批量导出完成！已按当前顺序导出 {total} 张到 {out_dir}",
                            result={"count": total, "output_dir": str(out_dir), "next_counter": cur_counter},
                        )
                    except Exception as exc:
                        STATE.update_task(tid, status="error", error=str(exc), message=f"导出失败: {exc}")

                threading.Thread(target=_export_worker, daemon=True).start()
                self._send_json({"ok": True, "task_id": tid})
                return

            # -------------------- 数据集手动留存（默认关闭） --------------------

            if path == "/api/dataset/config":
                with STATE.lock:
                    old_target = (STATE.resolved_dataset_dir(), STATE.resolved_contributor_id(),
                                  STATE.config["contributor_mode"])
                    was_enabled = bool(STATE.config.get("dataset_enabled", False))
                    # 先校验整组配置，失败时不留下部分修改的目录或身份。
                    mode = str(body.get("contributor_mode", STATE.config["contributor_mode"]) or "auto")
                    if mode not in ("owner", "custom", "auto"):
                        raise ValueError("无效的贡献者模式")
                    if "contributor_id" in body and mode == "custom":
                        STATE.config["contributor_id"] = dataset_store.validate_contributor_id(
                            body["contributor_id"], allow_empty=True
                        )
                    STATE.config["contributor_mode"] = mode
                    if "dataset_enabled" in body:
                        STATE.config["dataset_enabled"] = bool(body["dataset_enabled"])
                    if "dataset_dir" in body:
                        STATE.config["dataset_dir"] = str(body["dataset_dir"] or "").strip()
                    if "dataset_show_mask_overlay" in body:
                        STATE.config["dataset_show_mask_overlay"] = bool(body["dataset_show_mask_overlay"])
                    now_enabled = bool(STATE.config.get("dataset_enabled", False))

                    # 仅在启用且选择自动匿名 ID、且尚未生成时，按规范生成并持久化 hw<8hex>
                    if now_enabled and mode == "auto":
                        cur_cid = str(STATE.config.get("contributor_id", "") or "").strip()
                        if not cur_cid or not cur_cid.startswith("hw"):
                            STATE.config["contributor_id"] = dataset_store.generate_auto_contributor_id()

                    new_target = (STATE.resolved_dataset_dir(), STATE.resolved_contributor_id(), mode)
                    if new_target != old_target:
                        STATE.dataset_version += 1
                        STATE._dataset_status.clear()
                        STATE._dataset_error.clear()

                    # 中途开启留存：对当前已有打码修改但无选区记录的图片标记为「选区不可用」，绝不猜成负样本
                    if now_enabled and not was_enabled:
                        for i in (set(STATE._work_cache.keys()) | set(STATE._work_disk.keys())):
                            if i not in STATE._mask_cache and i not in STATE._mask_disk:
                                STATE._mask_invalid.add(i)

                    STATE.save_config()
                    ds_dir = STATE.resolved_dataset_dir()
                    summary_ds = {
                        "version": STATE.dataset_version,
                        "enabled": now_enabled,
                        "dir": str(ds_dir),
                        "contributor_mode": mode,
                        "contributor_id": STATE.resolved_contributor_id(),
                        "stats": dataset_store.get_dataset_stats(ds_dir) if now_enabled else None,
                    }
                self._send_json({"ok": True, "config": STATE.config, "dataset": summary_ds, "state": STATE.get_summary()})
                return

            if path == "/api/dataset/capture_one":
                idx = int(body["idx"])
                epoch = body.get("epoch")
                dataset_version = body.get("dataset_version")
                save_output = bool(body.get("save_output", False))
                overwrite_mask = bool(body.get("overwrite_mask", False))

                if save_output:
                    out_dir_str = str(body.get("output_dir") or STATE.config.get("output_dir") or "").strip()
                    if not out_dir_str:
                        raise ValueError("请先设置输出文件夹")
                    out_dir = Path(out_dir_str)
                    out_dir.mkdir(parents=True, exist_ok=True)
                    with STATE.export_lock:
                        with STATE.lock:
                            out_snap = STATE.snapshot(idx, epoch)
                            ds_snap = STATE.dataset_snapshot(idx, epoch, dataset_version)
                            counter = int(STATE.config.get("name_counter", 1))
                        # 先执行成品保存，失败时中止组合动作不留存
                        saved_path, exported, _ = STATE.export_one_from_snapshot(idx, out_snap, out_dir, counter)
                        with STATE.lock:
                            STATE.config["name_counter"] = counter + 1
                            STATE.save_config()
                    # 成品已保存；样本留存独立执行，失败不回滚成品
                    cap = STATE.capture_dataset_from_snapshot(idx, ds_snap, overwrite_mask=overwrite_mask)
                    with STATE.lock:
                        ds_dir = STATE.resolved_dataset_dir()
                        version = STATE.render_version
                        exported = (exported and out_snap.epoch == STATE.file_epoch
                                    and version == out_snap.render_version and idx in STATE._exported_indices)
                    self._send_json({
                        "ok": True,
                        "exported": exported,
                        "render_version": version,
                        "saved_path": str(saved_path),
                        "next_counter": counter + 1,
                        "capture": cap, "dataset_version": ds_snap.dataset_version,
                        "dataset_status": STATE._dataset_status.get(idx, ""),
                        "mask_invalid": idx in STATE._mask_invalid,
                        "stats": dataset_store.get_dataset_stats(ds_dir),
                    })
                    return

                # 仅留存模式：不导出成品，不占用编号
                ds_snap = STATE.dataset_snapshot(idx, epoch, dataset_version)
                cap = STATE.capture_dataset_from_snapshot(idx, ds_snap, overwrite_mask=overwrite_mask)
                ds_dir = STATE.resolved_dataset_dir()
                self._send_json({
                    "ok": bool(cap.get("ok")),
                    "capture": cap, "dataset_version": ds_snap.dataset_version,
                    "dataset_status": STATE._dataset_status.get(idx, ""),
                    "mask_invalid": idx in STATE._mask_invalid,
                    "stats": dataset_store.get_dataset_stats(ds_dir),
                })
                return

            if path == "/api/dataset/capture_batch":
                req_indices = body.get("indices")
                overwrite_mask = bool(body.get("overwrite_mask", False))
                with STATE.lock:
                    if not STATE.config.get("dataset_enabled", False):
                        raise ValueError("数据集手动留存尚未启用")
                    if not STATE.files:
                        raise ValueError("当前没有加载图片")
                    epoch = body.get("epoch", STATE.file_epoch)
                    STATE._check_epoch(epoch)
                    dataset_version = body.get("dataset_version", STATE.dataset_version)
                    if dataset_version != STATE.dataset_version:
                        raise StaleState("留存目录或身份已改变，请重新确认")
                    filenames = [f.name for f in STATE.files]
                    n_files = len(filenames)
                    if isinstance(req_indices, list):
                        indices = [int(i) for i in req_indices if 0 <= int(i) < n_files]
                    else:
                        indices = list(range(n_files))

                if not indices:
                    raise ValueError("请先在左侧列表勾选至少一张要留存的图片")

                tid = STATE.create_task("按套批量留存数据集")

                def _batch_capture_worker() -> None:
                    try:
                        total = len(indices)
                        ok_cnt = 0
                        dedup_cnt = 0
                        skipped_invalid = 0
                        need_confirm = 0
                        failed_list: list[str] = []

                        for step, img_idx in enumerate(indices, 1):
                            STATE.update_task(
                                tid,
                                done=step - 1,
                                total=total,
                                message=f"正在校验并留存第 {step}/{total} 张 ({filenames[img_idx]})...",
                            )
                            ds_snap = STATE.dataset_snapshot(img_idx, epoch, dataset_version)
                            if not ds_snap.mask_valid:
                                skipped_invalid += 1
                                STATE.capture_dataset_from_snapshot(img_idx, ds_snap, overwrite_mask=overwrite_mask)
                                continue
                            res = STATE.capture_dataset_from_snapshot(img_idx, ds_snap, overwrite_mask=overwrite_mask)
                            if res.get("ok"):
                                if res.get("deduplicated"):
                                    dedup_cnt += 1
                                else:
                                    ok_cnt += 1
                            elif res.get("needs_overwrite_confirm"):
                                need_confirm += 1
                                failed_list.append(f"{filenames[img_idx]}: {res.get('message')}")
                            else:
                                failed_list.append(f"{filenames[img_idx]}: {res.get('message')}")

                        ds_dir = STATE.resolved_dataset_dir()
                        stats = dataset_store.get_dataset_stats(ds_dir)
                        summary_parts = [f"新写入 {ok_cnt} 张"]
                        if dedup_cnt:
                            summary_parts.append(f"无变化跳过 {dedup_cnt} 张")
                        if skipped_invalid:
                            summary_parts.append(f"选区不可用跳过 {skipped_invalid} 张")
                        if need_confirm:
                            summary_parts.append(f"需单张确认覆盖 {need_confirm} 张")
                        if len(failed_list) > need_confirm:
                            summary_parts.append(f"失败 {len(failed_list) - need_confirm} 张")

                        STATE.update_task(
                            tid,
                            status="done",
                            done=total,
                            total=total,
                            message="批量留存完成：" + "，".join(summary_parts),
                            result={
                                "ok_count": ok_cnt,
                                "dedup_count": dedup_cnt,
                                "skipped_invalid": skipped_invalid,
                                "need_confirm": need_confirm,
                                "errors": failed_list[:20],
                                "stats": stats,
                            },
                        )
                    except Exception as exc:
                        STATE.update_task(tid, status="error", error=str(exc), message=f"批量留存失败: {exc}")

                threading.Thread(target=_batch_capture_worker, daemon=True).start()
                self._send_json({"ok": True, "task_id": tid})
                return

            if path == "/api/dataset/package":
                with STATE.lock:
                    ds_dir = STATE.resolved_dataset_dir()
                out_zip = str(body.get("out_zip", "") or "").strip() or None
                with STATE.dataset_lock:
                    res = dataset_store.validate_and_package(ds_dir, out_zip_path=out_zip)
                self._send_json(res)
                return

            if path == "/api/project/save":
                target = str(body.get("path", "") or "").strip()
                if not target:
                    target = _pick_native_path("save", title="保存 Censor Studio 工程")
                if not target:
                    self._send_json({"ok": False, "cancelled": True})
                    return
                project_files.save(STATE, Path(target))
                self._send_json({"ok": True, "path": target})
                return

            if path == "/api/project/load":
                src = str(body.get("path", "") or "").strip()
                if not src:
                    src = _pick_native_path("file", title="加载工程文件", filetypes="[('Censor Studio 工程', '*.cstudio.json'), ('所有文件', '*.*')]")
                if not src:
                    self._send_json({"ok": False, "cancelled": True})
                    return
                legacy = project_files.load(STATE, Path(src))
                self._send_json({"ok": True, "legacy": legacy, "state": STATE.get_summary()})
                return

            self.send_error(404)
        except StaleState as exc:
            self._send_json({"error": str(exc)}, status=409)
        except Exception as exc:
            self._send_json({"error": f"{type(exc).__name__}: {exc}"}, status=500)

    def _serve_static(self, rel_path: str, root_dir: Path | None = None) -> None:
        base_root = (root_dir or WEB_UI_DIR).resolve()
        safe = (base_root / rel_path).resolve()
        if not str(safe).startswith(str(base_root)) or not safe.is_file():
            self.send_error(404)
            return
        mime, _ = mimetypes.guess_type(str(safe))
        if safe.suffix == ".js":
            mime = "application/javascript; charset=utf-8"
        elif safe.suffix == ".css":
            mime = "text/css; charset=utf-8"
        elif safe.suffix == ".html":
            mime = "text/html; charset=utf-8"
        elif safe.name == "manifest.json" or safe.suffix == ".webmanifest":
            mime = "application/manifest+json; charset=utf-8"
        elif safe.suffix == ".png":
            mime = "image/png"
        self._send_bytes(safe.read_bytes(), mime or "application/octet-stream")


def run_server(host: str = "0.0.0.0", port: int = 8765, open_browser: bool = True) -> None:
    # 自动探测可用端口
    server = None
    for p in range(port, port + 20):
        try:
            server = ThreadingHTTPServer((host, p), StudioHandler)
            port = p
            break
        except OSError:
            continue
    if server is None:
        raise RuntimeError("无法绑定本地端口")

    local_url = f"http://127.0.0.1:{port}/"
    lan_ip = _get_lan_ip()
    mobile_url = f"http://{lan_ip}:{port}/m/"
    print(f"==================================================")
    print(f"  Censor Studio Web 工作台已启动")
    print(f"  电脑工作台:  {local_url}")
    print(f"  手机PWA App: {mobile_url}")
    print(f"  (手机连同一Wi-Fi打开上方链接 -> 添加到主屏幕)")
    print(f"  按 Ctrl+C 停止服务")
    print(f"==================================================")
    if open_browser:
        threading.Timer(0.6, lambda: webbrowser.open(local_url)).start()
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        print("\n正在关闭服务...")
    finally:
        server.server_close()
        STATE.cleanup()


if __name__ == "__main__":
    import argparse

    parser = argparse.ArgumentParser(description="Censor Studio Web 工作台")
    parser.add_argument("--host", default="0.0.0.0")
    parser.add_argument("--port", type=int, default=8765)
    parser.add_argument("--no-browser", action="store_true")
    args = parser.parse_args()
    run_server(host=args.host, port=args.port, open_browser=not args.no_browser)
