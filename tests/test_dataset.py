"""运行 python -m unittest discover -s tests -v。仅使用临时目录和合成图片。"""
from concurrent.futures import ThreadPoolExecutor
import io
import json
import sys
import tempfile
import threading
import time
import unittest
import zipfile
from pathlib import Path
from unittest.mock import patch

import cv2
import numpy as np
import requests
from PIL import Image, ImageOps

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "censor_studio"))
import dataset_store
import web_server as web


class DatasetTests(unittest.TestCase):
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
        self.ds_dir = self.root / "my_dataset"
        self.out_dir = self.root / "out"

        rng = np.random.default_rng(7)
        # A.png: 彩色纹理图；B.jpg: 彩色纹理图；C_solid.png: 纯黑图（用于测纯色涂抹选区）
        web.core.write_image(rng.integers(0, 256, (128, 160, 3), dtype=np.uint8), self.inputs / "A.png")
        web.core.write_image(rng.integers(0, 256, (128, 160, 3), dtype=np.uint8), self.inputs / "B.jpg", quality=92)
        web.core.write_image(np.zeros((96, 120, 3), dtype=np.uint8), self.inputs / "C_solid.png")

        config_patch = patch.object(web, "CONFIG_FILE", self.root / "config.json")
        config_patch.start()
        self.addCleanup(config_patch.stop)

        self.state = web.StudioState()
        self.addCleanup(self.state.cleanup)
        state_patch = patch.object(web, "STATE", self.state)
        state_patch.start()
        self.addCleanup(state_patch.stop)

        self.state.config.update(format="png", output_dir=str(self.out_dir))
        self.state.open_folder(str(self.inputs))

    def get(self, endpoint):
        with requests.Session() as client:
            client.trust_env = False
            r = client.get(f"http://127.0.0.1:{self.server.server_port}/api/{endpoint}", timeout=15)
            r.raise_for_status()
            return r

    def post(self, endpoint, **body):
        with requests.Session() as client:
            client.trust_env = False
            r = client.post(f"http://127.0.0.1:{self.server.server_port}/api/{endpoint}", json=body, timeout=15)
            r.raise_for_status()
            return r.json()

    def enable_dataset(self, mode="custom", cid="momo"):
        return self.post(
            "dataset/config",
            dataset_enabled=True,
            dataset_dir=str(self.ds_dir),
            contributor_mode=mode,
            contributor_id=cid,
        )

    def poll_task(self, tid):
        for _ in range(100):
            t = self.get(f"task/{tid}").json()
            if t["status"] in ("done", "error"):
                return t
            time.sleep(0.05)
        self.fail("任务超时")

    def test_default_off_zero_side_effects(self):
        summary = self.get("state").json()
        self.assertFalse(summary["config"]["dataset_enabled"])
        self.assertEqual(summary["config"]["contributor_id"], "")
        self.assertFalse(self.ds_dir.exists())

        # 普通导出不触发任何数据集写入
        self.post("censor/brush", idx=0, points=[[40, 40], [55, 48]], radius=8)
        res = self.post("export/single", idx=0)
        self.assertTrue(Path(res["saved_path"]).exists())
        self.assertFalse(self.ds_dir.exists())

        # 未开启时直接调用 capture_one 报错
        with requests.Session() as client:
            client.trust_env = False
            r = client.post(
                f"http://127.0.0.1:{self.server.server_port}/api/dataset/capture_one",
                json={"idx": 0, "save_output": False},
                timeout=15,
            )
            self.assertEqual(r.status_code, 500)

    def test_mid_session_enable_marks_invalid_and_reset_recovers(self):
        # 关闭状态下先打码图 0
        self.post("censor/brush", idx=0, points=[[30, 30], [50, 40]], radius=8)
        # 中途开启留存
        cfg_res = self.enable_dataset(mode="auto")
        cid = cfg_res["dataset"]["contributor_id"]
        self.assertTrue(cid.startswith("hw") and len(cid) == 10)

        imgs = cfg_res["state"]["images"]
        self.assertTrue(imgs[0]["mask_invalid"])
        self.assertFalse(imgs[1]["mask_invalid"])

        # 图 0 选区不可用，拒绝留存
        cap0 = self.post("dataset/capture_one", idx=0, save_output=False)
        self.assertFalse(cap0["ok"])
        self.assertFalse(cap0["capture"]["ok"])
        self.assertIn("不可用", cap0["capture"]["message"])

        # 重置图 0 恢复选区有效；撤销重置则回到不可用
        rst = self.post("censor/reset", idx=0)
        self.assertTrue(rst["ok"])
        self.assertFalse(rst["mask_invalid"])
        und = self.post("censor/undo", idx=0)
        self.assertTrue(und["ok"])
        self.assertTrue(und["mask_invalid"])

        # 再次重置并重新涂抹，可正常留存
        self.post("censor/reset", idx=0)
        self.post("censor/brush", idx=0, points=[[30, 30], [50, 40]], radius=8)
        cap0_ok = self.post("dataset/capture_one", idx=0, save_output=False)
        self.assertTrue(cap0_ok["ok"])
        self.assertTrue(cap0_ok["capture"]["is_positive"])

    def test_mask_tracking_solid_color_and_paired_undo_with_spill(self):
        self.enable_dataset(mode="owner", cid="")

        # 图 2 是纯黑图，用纯黑 solid_color 涂抹时画布像素完全不变，但选区仍必须记录且可撤销！
        r_solid = self.post(
            "censor/brush",
            idx=2,
            points=[[40, 40], [70, 50]],
            radius=10,
            feather=4,
            effect="solid",
            solid_color="#000000",
        )
        self.assertTrue(r_solid["ok"])
        m_solid = self.state.get_mask(2)
        self.assertIsNotNone(m_solid)
        self.assertGreater(int(m_solid.max()), 0)
        # 选区预览接口返回合法 4 通道 PNG 且尺寸一致
        resp_overlay = self.get("image/2?layer=mask")
        self.assertEqual(resp_overlay.headers["Content-Type"], "image/png")
        ov = Image.open(io.BytesIO(resp_overlay.content))
        self.assertEqual(ov.mode, "RGBA")
        self.assertEqual(ov.size, (120, 96))

        # 撤销纯色涂抹后，选区归零
        u_solid = self.post("censor/undo", idx=2)
        self.assertTrue(u_solid["ok"])
        self.assertEqual(int(self.state.get_mask(2).max()), 0)

        # 图 0 测试画笔 + 矩形 + 自动检测 + 橡皮擦 + 内存预算落盘后成对撤销
        self.post("config", undo_budget_mb=1)
        self.post("censor/brush", idx=0, points=[[20, 20], [50, 25]], radius=8, feather=3)
        m1 = self.state.get_mask(0).copy()
        self.assertGreater(int(m1.max()), 0)

        self.post("censor/rect", idx=0, box=[80, 50, 120, 90])
        m2 = self.state.get_mask(0).copy()
        self.assertEqual(int(m2[70, 100]), 255)

        with patch.object(
            self.state.engine,
            "detect_and_apply",
            return_value=(1, [{"bbox": [10, 80, 40, 110], "applied": True}]),
        ):
            r_auto = self.post("censor/auto", idx=0)
            self.assertTrue(r_auto["changed"])
        m3 = self.state.get_mask(0).copy()
        self.assertEqual(int(m3[95, 25]), 255)

        self.post("censor/brush", idx=0, points=[[95, 70]], radius=12, feather=2, erase=True)
        m4 = self.state.get_mask(0).copy()
        self.assertEqual(int(m4[70, 95]), 0)

        # 连续 4 步成对撤销，逐步精准回到 m3 -> m2 -> m1 -> 全黑
        self.post("censor/undo", idx=0)
        np.testing.assert_array_equal(self.state.get_mask(0), m3)
        self.post("censor/undo", idx=0)
        np.testing.assert_array_equal(self.state.get_mask(0), m2)
        self.post("censor/undo", idx=0)
        np.testing.assert_array_equal(self.state.get_mask(0), m1)
        self.post("censor/undo", idx=0)
        self.assertEqual(int(self.state.get_mask(0).max()), 0)

    def test_capture_only_and_save_capture_rules(self):
        self.enable_dataset(mode="custom", cid="momo")
        orig_bytes = (self.inputs / "A.png").read_bytes()

        # 1. 仅留存正样本（不导出成品、不占编号）
        self.post("censor/brush", idx=0, points=[[40, 40], [70, 50]], radius=10, feather=4)
        res1 = self.post("dataset/capture_one", idx=0, save_output=False)
        self.assertTrue(res1["ok"])
        cap1 = res1["capture"]
        self.assertTrue(cap1["sample_id"].startswith("momo_"))
        self.assertTrue(cap1["is_positive"])
        self.assertEqual(self.state.config["name_counter"], 1)
        self.assertNotIn(0, self.state._exported_indices)

        # 原图逐字节拷贝、选区为 8 位单通道灰度 PNG
        img_out = self.ds_dir / cap1["image_rel"]
        mask_out = self.ds_dir / cap1["mask_rel"]
        self.assertEqual(img_out.read_bytes(), orig_bytes)
        with Image.open(mask_out) as mi:
            self.assertEqual(mi.mode, "L")
            self.assertEqual(mi.size, (160, 128))

        # records.jsonl 不含任何隐私字段
        rec_text = (self.ds_dir / "records.jsonl").read_text(encoding="utf-8")
        for forbidden in ("source_path", "source_dir", "source_name", "hardware_id", str(self.inputs)):
            self.assertNotIn(forbidden, rec_text)

        # 2. 相同选区重复点击自动跳过
        res_dup = self.post("dataset/capture_one", idx=0, save_output=False)
        self.assertTrue(res_dup["ok"])
        self.assertTrue(res_dup["capture"]["deduplicated"])

        # 3. 追加涂抹 -> 写 extra 选区，不动主选区与原图
        self.post("censor/rect", idx=0, box=[100, 70, 140, 110])
        res_add = self.post("dataset/capture_one", idx=0, save_output=False)
        self.assertTrue(res_add["ok"])
        self.assertTrue(res_add["capture"]["is_extra_mask"])
        self.assertIn("_extra_", res_add["capture"]["mask_rel"])

        # 4. 橡皮擦删减 -> 要求二次确认；确认后覆盖主选区并清理旧 extra
        self.post("censor/brush", idx=0, points=[[55, 45]], radius=16, feather=0, erase=True)
        res_need = self.post("dataset/capture_one", idx=0, save_output=False)
        self.assertFalse(res_need["ok"])
        self.assertTrue(res_need["capture"]["needs_overwrite_confirm"])

        res_ov = self.post("dataset/capture_one", idx=0, save_output=False, overwrite_mask=True)
        self.assertTrue(res_ov["ok"])
        self.assertTrue(res_ov["capture"]["overwritten"])
        self.assertEqual(list((self.ds_dir / "masks").glob(f"{cap1['sample_id']}_extra_*.png")), [])

        # 5. 已留存正样本重置为空后，即使显式传 overwrite_mask 也禁止被负样本覆盖
        self.post("censor/reset", idx=0)
        res_neg_block = self.post("dataset/capture_one", idx=0, save_output=False)
        self.assertFalse(res_neg_block["ok"])
        self.assertFalse(res_neg_block["capture"]["needs_overwrite_confirm"])
        protected = mask_out.read_bytes()
        blocked = self.post("dataset/capture_one", idx=0, overwrite_mask=True)
        self.assertFalse(blocked["capture"]["ok"])
        self.assertFalse(blocked["capture"]["needs_overwrite_confirm"])
        self.assertEqual(mask_out.read_bytes(), protected)
        self.assertEqual(blocked["stats"]["positives"], 1)
        self.assertEqual(self.post("dataset/package")["positives"], 1)
        self.assertIn("正样本", res_neg_block["capture"]["message"])

        # 6. 未打码图 1 作为负样本执行「保存并留存」
        res_save_cap = self.post("dataset/capture_one", idx=1, save_output=True)
        self.assertTrue(res_save_cap["ok"])
        self.assertTrue(Path(res_save_cap["saved_path"]).exists())
        self.assertEqual(res_save_cap["next_counter"], 2)
        self.assertTrue(res_save_cap["capture"]["ok"])
        self.assertFalse(res_save_cap["capture"]["is_positive"])
        neg_mask = np.array(Image.open(self.ds_dir / res_save_cap["capture"]["mask_rel"]))
        self.assertEqual(int(neg_mask.max()), 0)

        # 7. 不支持的原图格式 (.bmp)：成品仍保存成功，不回滚，仅留存失败
        bmp_path = self.inputs / "D.bmp"
        cv2.imwrite(str(bmp_path), np.full((64, 64, 3), 128, dtype=np.uint8))
        self.state.open_folder(str(self.inputs))
        bmp_idx = [i for i, f in enumerate(self.state.files) if f.name == "D.bmp"][0]
        res_bmp = self.post("dataset/capture_one", idx=bmp_idx, save_output=True)
        self.assertTrue(res_bmp["ok"])
        self.assertTrue(Path(res_bmp["saved_path"]).exists())
        self.assertFalse(res_bmp["capture"]["ok"])
        self.assertIn(".bmp", res_bmp["capture"]["message"])

    def test_replaced_source_blocked_after_reorder_eviction_and_reload(self):
        self.enable_dataset()
        self.post("censor/rect", idx=0, box=[8, 9, 70, 60])
        self.post("reorder", order=[1, 0, 2], epoch=self.state.file_epoch)
        project = self.root / "identity.cstudio.json"
        self.post("project/save", path=str(project))
        source = self.inputs / "A.png"
        original = source.read_bytes()
        web.core.write_image(np.zeros_like(self.state.get_orig(1)), source)
        # 已经成功导出的成品须保留，原图替换只导致留存失败。
        result = self.post("dataset/capture_one", idx=1, save_output=True)
        self.assertTrue(Path(result["saved_path"]).is_file())
        self.assertFalse(result["capture"]["ok"])
        self.assertIn("源文件内容已改变", result["capture"]["message"])
        self.state._orig_cache.clear()
        self.assertFalse(self.post("dataset/capture_one", idx=1)["ok"])
        self.assertFalse(self.ds_dir.exists())
        with self.assertRaisesRegex(ValueError, "原图内容已改变"):
            web.project_files.load(self.state, project)
        source.write_bytes(original)
        self.post("project/load", path=str(project))
        self.assertTrue(self.post("dataset/capture_one", idx=1)["ok"])

    def test_exif_storage_coordinates_and_package(self):
        self.enable_dataset()
        folder = self.root / "exif"
        folder.mkdir()
        rng = np.random.default_rng(2)
        originals = {}
        for orientation in range(1, 9):
            # 包含镜像、长宽互换和仅按尺寸无法识别的方图。
            h = 64 if orientation == 8 else 48
            pic = Image.fromarray(rng.integers(0, 256, (h, 64, 3), np.uint8))
            exif = pic.getexif()
            exif[274] = orientation
            pic.save(folder / f"{orientation}.jpg", exif=exif)
        self.state.open_folder(str(folder))
        for idx, source in enumerate(self.state.files):
            with self.subTest(orientation=idx + 1):
                self.post("censor/rect", idx=idx, box=[3, 7, 21, 13])
                cap = self.post("dataset/capture_one", idx=idx)["capture"]
                self.assertTrue(cap["ok"], cap)
                with Image.open(source) as orig, Image.open(self.ds_dir / cap["mask_rel"]) as mask:
                    self.assertEqual(mask.size, orig.size)
                    self.assertEqual(mask.mode, "L")
                    mask.getexif()[274] = orig.getexif()[274]
                    np.testing.assert_array_equal(np.array(ImageOps.exif_transpose(mask)), self.state.get_mask(idx))
                originals[cap["image_rel"]] = source.read_bytes()
                if idx == 5:
                    rotated_mask = self.ds_dir / cap["mask_rel"]
        result = self.post("dataset/package")
        self.assertEqual(result["positives"], 8)
        with zipfile.ZipFile(result["zip_path"]) as z:
            for line in z.read("dataset/records.jsonl").splitlines():
                rec = json.loads(line)
                raw = z.read("dataset/" + rec["image_rel"])
                self.assertEqual(raw, originals[rec["image_rel"]])
                with Image.open(io.BytesIO(raw)) as source:
                    self.assertEqual(source.size, (rec["width"], rec["height"]))
                    with Image.open(io.BytesIO(z.read("dataset/" + rec["mask_rel"]))) as mask:
                        self.assertEqual(source.size, mask.size)
        # 旧版误用显示尺寸的选区不能继续通过打包校验。
        web.core.write_image(np.zeros((64, 48), np.uint8), rotated_mask)
        with self.assertRaisesRegex(ValueError, "蒙版尺寸不符"):
            dataset_store.validate_and_package(self.ds_dir)

    def test_protected_batch_and_legacy_stats(self):
        self.enable_dataset()
        self.post("censor/rect", idx=0, box=[8, 9, 45, 60])
        cap = self.post("dataset/capture_one", idx=0)["capture"]
        self.post("censor/reset", idx=0)
        batch = self.post("dataset/capture_batch", indices=[0], overwrite_mask=True)
        task = self.poll_task(batch["task_id"])
        self.assertEqual(task["result"]["ok_count"], 0)
        self.assertEqual(task["result"]["stats"]["positives"], 1)
        records = self.ds_dir / "records.jsonl"
        record = json.loads(records.read_text(encoding="utf8"))
        # 模拟旧版曾经显式清空选区的样本，核对界面与交付包。
        record["is_positive"] = False
        with records.open("a", encoding="utf8") as f:
            f.write(json.dumps(record) + "\n")
        web.core.write_image(np.zeros((128, 160), np.uint8), self.ds_dir / cap["mask_rel"])
        stats = dataset_store.get_dataset_stats(self.ds_dir)
        self.assertEqual(stats["negatives"], 1)
        self.assertEqual(self.post("dataset/package")["negatives"], 1)

    def test_dataset_target_change_ignores_late_completion(self):
        self.enable_dataset()
        self.post("censor/rect", idx=0, box=[8, 9, 45, 60])
        self.post("dataset/capture_one", idx=0)
        old = self.state.dataset_snapshot(0)
        self.post("dataset/config", dataset_show_mask_overlay=True)
        self.assertEqual(self.state._dataset_status[0], "captured")
        other = self.root / "other"
        changed = self.post("dataset/config", dataset_dir=str(other))
        self.assertEqual(changed["dataset"]["stats"]["samples"], 0)
        self.assertEqual(changed["state"]["images"][0]["dataset_status"], "")
        self.state.capture_dataset_from_snapshot(0, old)
        self.assertFalse(self.state._dataset_status)
        with self.assertRaises(requests.HTTPError) as stale:
            self.post("dataset/capture_one", idx=0, dataset_version=old.dataset_version)
        self.assertEqual(stale.exception.response.status_code, 409)
        self.assertFalse(other.exists())
        self.assertTrue(self.post("dataset/capture_one", idx=0)["ok"])
        self.post("censor/reset", idx=0)
        self.assertFalse(self.post("dataset/capture_one", idx=0)["ok"])
        self.assertTrue(self.state._dataset_error)
        self.post("dataset/config", contributor_id="alice")
        self.assertFalse(self.state._dataset_error)
        self.assertFalse(self.state._dataset_status)

    def test_combined_capture_during_render_change(self):
        self.enable_dataset()
        self.post("censor/rect", idx=0, box=[8, 9, 45, 60])
        started, resume = threading.Event(), threading.Event()
        write = web.core.write_image

        def slow_write(*args, **kwargs):
            started.set()
            self.assertTrue(resume.wait(5))
            write(*args, **kwargs)

        with patch.object(web.core, "write_image", slow_write), ThreadPoolExecutor(1) as pool:
            save = pool.submit(self.post, "dataset/capture_one", idx=0, save_output=True)
            try:
                self.assertTrue(started.wait(5))
                self.post("config", wm_opacity=36)
            finally:
                resume.set()
            res = save.result()
        self.assertTrue(res["capture"]["ok"])
        self.assertTrue(Path(res["saved_path"]).exists())
        self.assertFalse(res["exported"])
        self.assertNotIn(0, self.state._exported_indices)

    def test_batch_capture_and_project_v2_mask_roundtrip(self):
        # 图 0 先在关闭状态下打码（后续变 mask_invalid），再开启留存，再打码图 1
        self.post("censor/brush", idx=0, points=[[20, 20], [45, 30]], radius=8)
        self.enable_dataset(mode="custom", cid="alice")
        self.post("censor/rect", idx=1, box=[30, 30, 90, 80])
        m1_before = self.state.get_mask(1).copy()

        # 保存工程 v2 并重新加载，验证选区层与 mask_invalid 完整往返
        proj_path = self.root / "session.cstudio.json"
        self.post("project/save", path=str(proj_path))
        self.state.open_folder(str(self.inputs))
        loaded = self.post("project/load", path=str(proj_path))
        self.assertFalse(loaded["legacy"])
        self.assertTrue(loaded["state"]["images"][0]["mask_invalid"])
        self.assertFalse(loaded["state"]["images"][1]["mask_invalid"])
        np.testing.assert_array_equal(self.state.get_mask(1), m1_before)

        # 旧 v2 工程（含 work_layers 但不含 mask_layers）：加载后应把有打码层的图标为 mask_invalid
        raw_proj = json.loads(proj_path.read_text(encoding="utf-8"))
        raw_proj.pop("mask_layers", None)
        raw_proj.pop("mask_invalid", None)
        proj_path.write_text(json.dumps(raw_proj, ensure_ascii=False), encoding="utf-8")
        loaded_old = self.post("project/load", path=str(proj_path))
        self.assertTrue(loaded_old["state"]["images"][0]["mask_invalid"])
        self.assertTrue(loaded_old["state"]["images"][1]["mask_invalid"])
        self.assertFalse(loaded_old["state"]["images"][2]["mask_invalid"])

        # 恢复正常状态并测试「按套批量留存」：图 0 选区不可用跳过，图 1 正样本，图 2 负样本
        self.post("censor/reset", idx=1)
        self.post("censor/rect", idx=1, box=[25, 25, 85, 75])
        start = self.post("dataset/capture_batch", indices=[0, 1, 2])
        task = self.poll_task(start["task_id"])
        self.assertEqual(task["status"], "done")
        r = task["result"]
        self.assertEqual(r["ok_count"], 2)
        self.assertEqual(r["skipped_invalid"], 1)
        self.assertEqual(r["stats"]["samples"], 2)
        self.assertEqual(r["stats"]["positives"], 1)
        self.assertEqual(r["stats"]["negatives"], 1)
        # 批量留存绝不触发成品导出
        self.assertFalse(self.out_dir.exists())

    def test_validate_and_package_merges_extras(self):
        self.enable_dataset(mode="custom", cid="momo")
        # 正样本图 0：先画一块并留存，再追加画一块并留存（产生 extra）
        self.post("censor/rect", idx=0, box=[10, 10, 40, 40])
        c1 = self.post("dataset/capture_one", idx=0, save_output=False)["capture"]
        m_base = np.array(Image.open(self.ds_dir / c1["mask_rel"]))

        self.post("censor/rect", idx=0, box=[80, 60, 120, 100])
        c2 = self.post("dataset/capture_one", idx=0, save_output=False)["capture"]
        self.assertTrue(c2["is_extra_mask"])
        m_extra = np.array(Image.open(self.ds_dir / c2["mask_rel"]))

        # 负样本图 1
        c_neg = self.post("dataset/capture_one", idx=1, save_output=False)["capture"]
        self.assertFalse(c_neg["is_positive"])

        # 一键校验并打包交付 ZIP
        pkg = self.post("dataset/package")
        self.assertTrue(pkg["ok"], pkg)
        self.assertEqual(pkg["merged_extras"], 1)
        self.assertIn("EXIF", pkg["exif_notice"])
        zip_path = Path(pkg["zip_path"])
        self.assertTrue(zip_path.exists())

        with zipfile.ZipFile(zip_path, "r") as zf:
            names = set(zf.namelist())
            self.assertIn("dataset/records.jsonl", names)
            self.assertIn(f"dataset/{c1['image_rel']}", names)
            self.assertIn(f"dataset/{c1['mask_rel']}", names)
            self.assertIn(f"dataset/{c_neg['image_rel']}", names)
            self.assertIn(f"dataset/{c_neg['mask_rel']}", names)
            # 交付包内不残留 *_extra_*.png
            self.assertFalse(any("_extra_" in n for n in names))

            # 合并后的选区应严格等于像素级 max(base, extra)
            merged_bytes = zf.read(f"dataset/{c1['mask_rel']}")
            with Image.open(io.BytesIO(merged_bytes)) as mi:
                self.assertEqual(mi.mode, "L")
                merged_arr = np.array(mi)
            np.testing.assert_array_equal(merged_arr, np.maximum(m_base, m_extra))

            # records.jsonl 只包含规范条目且无隐私路径
            lines = [json.loads(x) for x in zf.read("dataset/records.jsonl").decode("utf-8").splitlines() if x.strip()]
            self.assertEqual(len(lines), 2)
            for rec in lines:
                self.assertEqual(rec["contributor_id"], "momo")
                self.assertNotIn("source_path", rec)

        # 原始本地 dataset/ 目录未被改动（extra 文件仍在）
        self.assertTrue((self.ds_dir / c2["mask_rel"]).exists())


if __name__ == "__main__":
    unittest.main()
