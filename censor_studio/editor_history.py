"""局部撤销（支持工作图与可选选区蒙版成对撤销）。由 StudioState 在会话锁内调用，磁盘转存不改变每图步数。"""
from __future__ import annotations

import logging
import uuid
from collections import OrderedDict
from dataclasses import dataclass
from pathlib import Path

import cv2
import numpy as np


@dataclass(eq=False)
class Patch:
    x: int
    y: int
    data: np.ndarray | None
    path: Path | None = None
    has_work_diff: bool = True
    mask_x: int = 0
    mask_y: int = 0
    mask_data: np.ndarray | None = None
    mask_path: Path | None = None
    has_mask_diff: bool = False
    prev_mask_valid: bool | None = None

    @property
    def resident_bytes(self) -> int:
        total = 0
        if self.data is not None:
            total += self.data.nbytes
        if self.mask_data is not None:
            total += self.mask_data.nbytes
        return total

    def restore(self, work: np.ndarray) -> np.ndarray:
        if not self.has_work_diff:
            return work.copy()
        pixels = self.data
        if pixels is None:
            if self.path is None:
                raise RuntimeError("缺少撤销快照")
            pixels = np.load(self.path, allow_pickle=False)
        restored = work.copy()
        h, w = pixels.shape[:2]
        restored[self.y:self.y + h, self.x:self.x + w] = pixels
        return restored

    def restore_mask(self, mask: np.ndarray) -> np.ndarray:
        if not self.has_mask_diff:
            return mask.copy()
        mp = self.mask_data
        if mp is None:
            if self.mask_path is None:
                raise RuntimeError("缺少选区撤销快照")
            mp = np.load(self.mask_path, allow_pickle=False)
        restored = mask.copy()
        h, w = mp.shape[:2]
        restored[self.mask_y:self.mask_y + h, self.mask_x:self.mask_x + w] = mp
        return restored


def difference(before: np.ndarray, after: np.ndarray) -> Patch | None:
    # 不假定工具的几何边界，旋转的贴图、羽化和多处自动打码也能精确撤回。
    diff = cv2.absdiff(before, after)
    # 将 BGR 作为单通道字节平面扫描，避免转灰度舍入导致漏掉微小色差。
    x, y, w, h = cv2.boundingRect(diff.reshape(diff.shape[0], -1))
    if not w:
        return None
    left, right = x // 3, (x + w + 2) // 3
    return Patch(left, y, before[y:y + h, left:right].copy(), has_work_diff=True)


def difference_mask(before: np.ndarray, after: np.ndarray) -> tuple[int, int, np.ndarray] | None:
    diff = cv2.absdiff(before, after)
    x, y, w, h = cv2.boundingRect(diff)
    if not w:
        return None
    return x, y, before[y:y + h, x:x + w].copy()


def build_pair_patch(
    before_work: np.ndarray,
    after_work: np.ndarray,
    before_mask: np.ndarray | None,
    after_mask: np.ndarray | None,
    prev_mask_valid: bool,
    after_mask_valid: bool,
) -> Patch | None:
    """构造工作图 + 选区层的成对局部撤销记录（任一变化均记录，确保纯色涂抹也能撤销）。"""
    wp = difference(before_work, after_work)
    mp = None
    if before_mask is not None and after_mask is not None:
        mp = difference_mask(before_mask, after_mask)
    valid_changed = prev_mask_valid != after_mask_valid

    if wp is None and mp is None and not valid_changed:
        return None

    patch = Patch(
        x=wp.x if wp else 0,
        y=wp.y if wp else 0,
        data=wp.data if wp else None,
        has_work_diff=wp is not None,
        mask_x=mp[0] if mp else 0,
        mask_y=mp[1] if mp else 0,
        mask_data=mp[2] if mp else None,
        has_mask_diff=mp is not None,
        prev_mask_valid=prev_mask_valid,
    )
    return patch


class History:
    def __init__(self, directory: Path):
        self.directory = directory
        self.stacks: dict[int, list[Patch]] = {}
        self.resident: OrderedDict[Patch, int] = OrderedDict()
        self.size = 0

    def _release(self, patch: Patch) -> None:
        self.size -= self.resident.pop(patch, 0)
        for p in (patch.path, patch.mask_path):
            if p:
                try:
                    p.unlink(missing_ok=True)
                except OSError:
                    logging.warning("撤销临时文件将在会话结束时清理")

    def clear(self) -> None:
        for stack in self.stacks.values():
            for patch in stack:
                self._release(patch)
        self.stacks.clear()

    def push(self, idx: int, patch: Patch, budget_mb: int) -> None:
        stack = self.stacks.setdefault(idx, [])
        stack.append(patch)
        if len(stack) > 25:
            self._release(stack.pop(0))
        nbytes = patch.resident_bytes
        if nbytes > 0:
            self.resident[patch] = nbytes
            self.size += nbytes
        self.trim(budget_mb)

    def trim(self, budget_mb: int) -> None:
        while budget_mb > 0 and self.size > budget_mb * 1024**2 and self.resident:
            patch = next(iter(self.resident))
            work_path: Path | None = None
            mask_path: Path | None = None
            try:
                if patch.data is not None:
                    work_path = self.directory / f"undo_{uuid.uuid4().hex}.npy"
                    np.save(work_path, patch.data, allow_pickle=False)
                if patch.mask_data is not None:
                    mask_path = self.directory / f"undo_m_{uuid.uuid4().hex}.npy"
                    np.save(mask_path, patch.mask_data, allow_pickle=False)
            except OSError:
                if work_path:
                    work_path.unlink(missing_ok=True)
                if mask_path:
                    mask_path.unlink(missing_ok=True)
                logging.warning("撤销记录转存失败，仍保留在内存中", exc_info=True)
                return
            if work_path:
                patch.path, patch.data = work_path, None
            if mask_path:
                patch.mask_path, patch.mask_data = mask_path, None
            self.size -= self.resident.pop(patch)

    def discard_last(self, idx: int) -> None:
        self._release(self.stacks[idx].pop())
