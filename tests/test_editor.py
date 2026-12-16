"""运行 python -m unittest discover -s tests。只使用临时目录和合成图片。"""
import json
import sys
import tempfile
import threading
import unittest
from concurrent.futures import ThreadPoolExecutor, TimeoutError
from pathlib import Path
from unittest.mock import patch

import cv2
import numpy as np
import requests

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "censor_studio"))
import web_server as web


class EditorTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.server = web.ThreadingHTTPServer(("127.0.0.1", 0), web.StudioHandler)
        threading.Thread(target=cls.server.serve_forever, daemon=True).start()

    @classmethod
    def tearDownClass(cls):
        cls.server.shutdown()
        cls.server.server_close()
        web.STATE.cleanup()

    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name)
        self.inputs = self.root / "input"
        self.inputs.mkdir()
        rng = np.random.default_rng(4)
        for name in ("A", "B"):
            web.core.write_image(rng.integers(0, 256, (128, 160, 3), dtype=np.uint8),
                                 self.inputs / (name + ".png"))
        config = patch.object(web, "CONFIG_FILE", self.root / "config.json")
        config.start()
        self.addCleanup(config.stop)
        self.state = web.StudioState()
        self.addCleanup(self.state.cleanup)
        override = patch.object(web, "STATE", self.state)
        override.start()
        self.addCleanup(override.stop)
        self.state.config.update(format="png", output_dir=str(self.root / "out"))
        self.state.open_folder(str(self.inputs))

    def post(self, endpoint, **body):
        with requests.Session() as client:
            client.trust_env = False
            r = client.post(f"http://127.0.0.1:{self.server.server_port}/api/{endpoint}",
                            json=body, timeout=15)
            r.raise_for_status()
            return r.json()

    def brush(self):
        return self.post("censor/brush", idx=0, points=[[35, 32], [43, 36]], radius=6)

    def test_export_waits_for_edit_and_invalidates_saved_badge(self):
        started, resume = threading.Event(), threading.Event()
        real = web.brush_censor.apply_brush_stroke

        def pause(*args, **kwargs):
            started.set()
            self.assertTrue(resume.wait(5))
            return real(*args, **kwargs)

        with patch.object(web.brush_censor, "apply_brush_stroke", pause), ThreadPoolExecutor(2) as pool:
            edit = pool.submit(self.brush)
            self.assertTrue(started.wait(5))
            save = pool.submit(self.post, "export/single", idx=0)
            try:
                with self.assertRaises(TimeoutError):
                    save.result(timeout=0.15)
            finally:
                resume.set()
            self.assertTrue(edit.result()["ok"])
            out = web.core.read_image_bgr(save.result()["saved_path"])
        np.testing.assert_array_equal(out, self.state.get_work(0))
        self.assertFalse(np.array_equal(out, self.state.get_orig(0)))
        self.assertIn(0, self.state._exported_indices)
        self.post("censor/undo", idx=0)
        self.assertNotIn(0, self.state._exported_indices)
        self.assertFalse(self.state.get_summary()["images"][0]["censored"])

    def test_no_hot_path_png_or_reorder_write(self):
        with patch.object(cv2, "imencode", wraps=cv2.imencode) as encode:
            self.brush()
            self.post("reorder", order=[1, 0], epoch=self.state.file_epoch)
            self.assertFalse(encode.called)
        self.assertTrue(self.post("censor/undo", idx=1)["ok"])
        np.testing.assert_array_equal(self.state.get_orig(1), self.state.get_work(1))

    def test_failure_and_noop_keep_all_25_steps(self):
        s = self.state
        for x in range(25):
            def change_pixel(im):
                im[1, x, x % 3] ^= 1
            s.edit(0, change_pixel)
        with patch.object(s.engine, "detect_and_apply", return_value=(0, [])):
            self.assertFalse(self.post("censor/auto", idx=0)["changed"])

        def fail(work):
            work.fill(0)
            raise ValueError("模拟失败")

        with self.assertRaises(ValueError):
            s.edit(0, fail)
        self.assertEqual(s.history.size, 25 * 3)
        for _ in range(25):
            self.assertTrue(s.undo_censor(0)["ok"])
        np.testing.assert_array_equal(s.get_work(0), s.get_orig(0))
        self.assertFalse(s.undo_censor(0)["ok"])

    def test_budget_spills_and_restores_25_steps(self):
        s = self.state
        self.post("config", undo_budget_mb=1)
        for i in range(26):
            s.edit(0, lambda im: im.fill(i))
        self.assertLessEqual(s.history.size, 1024**2)
        self.assertTrue(any(s._tmp_dir.glob("*.npy")))
        for i in reversed(range(25)):
            self.assertTrue(s.undo_censor(0)["ok"])
            self.assertTrue(np.all(s.get_work(0) == i))
        self.assertFalse(s.undo_censor(0)["ok"])
        self.assertFalse(any(s._tmp_dir.glob("*.npy")))

    def test_spill_failure_and_retry(self):
        s = self.state
        for i in range(20):
            s.edit(0, lambda im: im.fill(i))
        with self.assertLogs(level="WARNING"), patch.object(np, "save", side_effect=OSError("disk full")):
            self.post("config", undo_budget_mb=1)
        self.assertGreater(s.history.size, 1024**2)
        self.assertTrue(s.undo_censor(0)["ok"])
        self.assertTrue(np.all(s.get_work(0) == 18))
        s.history.trim(1)
        self.assertLessEqual(s.history.size, 1024**2)

    def test_old_edit_rejected_after_reorder(self):
        s = self.state
        epoch = s.file_epoch
        s.reorder([1, 0])
        with self.assertRaises(requests.HTTPError):
            self.post("censor/brush", idx=0, points=[[44, 30]], epoch=epoch)
        self.assertFalse(s.history.stacks)

    def test_order_requests_check_epoch_before_any_change(self):
        s = self.state
        self.brush()
        s.set_boxes(0, [{"text": "A"}])
        old = s.file_epoch
        res = self.post("reorder", order=[1, 0], epoch=old)
        for route, args in [("reorder", {"order": [1, 0]}), ("sort", {"sort_mode": "mtime_desc"})]:
            for invalid in ({}, {"epoch": old}):
                with self.assertRaises(requests.HTTPError) as failure:
                    self.post(route, **args, **invalid)
                self.assertEqual(failure.exception.response.status_code, 409)
        self.assertEqual(s.file_epoch, res["epoch"])
        self.assertEqual(s.config["sort_mode"], "name")
        self.assertEqual([f.name for f in s.files], ["B.png", "A.png"])
        self.assertEqual(s.text_boxes[1][0]["text"], "A")
        self.assertEqual(len(s.history.stacks[1]), 1)
        self.post("sort", sort_mode="name", epoch=res["epoch"])
        self.assertEqual(s.text_boxes[0][0]["text"], "A")
        self.assertTrue(s.undo_censor(0)["ok"])

    def test_concurrent_sort_and_reorder_only_one_wins(self):
        epoch = self.state.file_epoch
        gate = threading.Barrier(2)

        def attempt(route, **args):
            gate.wait(timeout=5)
            try:
                self.post(route, epoch=epoch, **args)
                return 200
            except requests.HTTPError as exc:
                return exc.response.status_code

        with ThreadPoolExecutor(2) as pool:
            first = pool.submit(attempt, "sort", sort_mode="name")
            second = pool.submit(attempt, "reorder", order=[1, 0])
            self.assertEqual(sorted([first.result(), second.result()]), [200, 409])
        self.assertEqual(self.state.file_epoch, epoch + 1)

    def test_render_changes_during_encode_do_not_restore_saved_flag(self):
        s = self.state
        original_write = web.core.write_image
        roles = [dict(r, color="#124578") for r in s.roles]
        for route, args in [("roles", {"roles": roles}), ("config", {"wm_opacity": 37}),
                            ("config", {"quality": 90})]:
            self.assertTrue(self.post("export/single", idx=0)["exported"])
            started, resume = threading.Event(), threading.Event()

            def slow_write(*a, **kw):
                started.set()
                self.assertTrue(resume.wait(5))
                original_write(*a, **kw)

            with patch.object(web.core, "write_image", slow_write), ThreadPoolExecutor(1) as pool:
                save = pool.submit(self.post, "export/single", idx=0)
                try:
                    self.assertTrue(started.wait(5))
                    response = self.post(route, **args)
                    self.assertNotIn(0, s._exported_indices)
                finally:
                    resume.set()
                result = save.result()
            self.assertTrue(Path(result["saved_path"]).exists())
            self.assertFalse(result["exported"])
            self.assertEqual(result["render_version"], response["render_version"])
            self.assertFalse(s.get_summary()["images"][0]["exported"])

    def test_unchanged_or_non_render_config_keeps_badge(self):
        s = self.state
        result = self.post("export/single", idx=0)
        self.post("config", quality=s.config["quality"], undo_budget_mb=8,
                  brush_radius=11, name_counter=45)
        self.post("roles", roles=s.roles)
        self.assertEqual(s.render_version, result["render_version"])
        self.assertIn(0, s._exported_indices)
        self.post("config", upscale_enabled=True)
        self.assertNotIn(0, s._exported_indices)

    def test_export_uses_immutable_work_and_boxes(self):
        s = self.state
        self.brush()
        snap = s.snapshot(0)
        work = snap.work.copy()
        s.undo_censor(0)
        s.set_boxes(0, [{"text": "new"}])
        np.testing.assert_array_equal(s.compose_for_output(snap), work)
        self.assertFalse(snap.boxes)

    def test_cache_eviction_and_reset(self):
        s = self.state
        for i in range(11):
            web.core.write_image(s.get_orig(0), self.inputs / f"C{i}.png")
        s.open_folder(str(self.inputs))
        for i in range(12):
            s.edit(i, lambda im: im.fill(i))
        self.assertTrue(np.all(s.get_work(0) == 0))
        self.post("censor/reset", idx=0)
        np.testing.assert_array_equal(s.get_work(0), s.get_orig(0))
        self.post("censor/undo", idx=0)
        self.assertTrue(np.all(s.get_work(0) == 0))

    def test_project_roundtrip_and_missing_layer(self):
        path = str(self.root / "book.cstudio.json")
        self.brush()
        before = self.state.get_work(0).copy()
        self.post("boxes/0", boxes=[{"text": "A"}])
        self.post("reorder", order=[1, 0], epoch=self.state.file_epoch)
        self.post("project/save", path=path)
        self.state.open_folder(str(self.inputs))
        data = self.post("project/load", path=path)
        images = data["state"]["images"]
        self.assertEqual([(i["name"], i["box_count"]) for i in images], [("B.png", 0), ("A.png", 1)])
        np.testing.assert_array_equal(self.state.get_work(1), before)
        self.post("censor/reset", idx=1)
        self.post("project/load", path=path)
        next(Path(path + ".assets").glob("*.png")).unlink()
        with self.assertRaises(FileNotFoundError):
            web.project_files.load(self.state, Path(path))
        np.testing.assert_array_equal(self.state.get_work(1), before)

    def test_legacy_and_stale_epoch(self):
        path = self.root / "legacy.json"
        path.write_text(json.dumps({"folder": str(self.inputs), "text_boxes": {"1": []}}))
        epoch = self.state.file_epoch
        self.assertTrue(self.post("project/load", path=str(path))["legacy"])
        with self.assertRaises(ValueError):
            self.state.snapshot(0, epoch)


if __name__ == "__main__":
    unittest.main()
