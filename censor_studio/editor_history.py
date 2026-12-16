"""局部撤销。由 StudioState 在会话锁内调用，磁盘转存不改变每图步数。"""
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

    def restore(self, work: np.ndarray) -> np.ndarray:
        pixels = self.data
        if pixels is None:
            if self.path is None:
                raise RuntimeError("缺少撤销快照")
            pixels = np.load(self.path, allow_pickle=False)
        restored = work.copy()
        h, w = pixels.shape[:2]
        restored[self.y:self.y + h, self.x:self.x + w] = pixels
        return restored


def difference(before: np.ndarray, after: np.ndarray) -> Patch | None:
    # 不假定工具的几何边界，旋转的贴图、羽化和多处自动打码也能精确撤回。
    diff = cv2.absdiff(before, after)
    # 将 BGR 作为单通道字节平面扫描，避免转灰度舍入导致漏掉微小色差。
    x, y, w, h = cv2.boundingRect(diff.reshape(diff.shape[0], -1))
    if not w:
        return None
    left, right = x // 3, (x + w + 2) // 3
    return Patch(left, y, before[y:y + h, left:right].copy())


class History:
    def __init__(self, directory: Path):
        self.directory = directory
        self.stacks: dict[int, list[Patch]] = {}
        self.resident: OrderedDict[Patch, int] = OrderedDict()
        self.size = 0

    def _release(self, patch: Patch) -> None:
        self.size -= self.resident.pop(patch, 0)
        if patch.path:
            try:
                patch.path.unlink(missing_ok=True)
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
        self.resident[patch] = patch.data.nbytes
        self.size += patch.data.nbytes
        self.trim(budget_mb)

    def trim(self, budget_mb: int) -> None:
        while budget_mb > 0 and self.size > budget_mb * 1024**2:
            patch = next(iter(self.resident))
            path = self.directory / f"undo_{uuid.uuid4().hex}.npy"
            try:
                np.save(path, patch.data, allow_pickle=False)
            except OSError:
                logging.warning("撤销记录转存失败，仍保留在内存中", exc_info=True)
                return
            patch.path, patch.data = path, None
            self.size -= self.resident.pop(patch)

    def discard_last(self, idx: int) -> None:
        self._release(self.stacks[idx].pop())
