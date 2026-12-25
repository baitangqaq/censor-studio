"""运行 python -m unittest discover -s tests -v。验证 V2 抗污染分镜/剧本文档解析器。"""
import sys
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "censor_studio"))
import script_parser


class ScriptParserV2Tests(unittest.TestCase):
    def test_md_table_bold_s_unit_br_tags_and_clock(self):
        doc = """# 测试剧目

> **数据基准**：本段为说明文字，不应被识别为台词。
> - **主角**：女皇（冷冽）
> 1. **本版升级**：不应污染角色列表

---

## 第一幕：王座厅（`001.jpg` - `006.jpg`｜`S001` - `S002`）

| 单元 | 图片序号 (张数) | 反推核心动作 Tags | 剧情推进与真人感台词 |
| :--- | :--- | :--- | :--- |
| **S001** | `001-004` (4) | `kneeling, bound, from_above, 2boys, crying` | **【王座台阶对峙】**<br>**博士（台下）**："省点力气吧。"<br>**女皇**："……少废话。"<br>*（手指都在发僵……）* |
| **S002** | `005-006` (2) | `1boy, 1girl, pov, solo` | **【07:30 清晨早市开张 · 转场】**<br>**卫兵**："开门。"<br>*（脚步声进来了……）* |
| **S003** | `007` (1) | `solo, standing, tears` | **【07:45 节点】**<br>**女皇**："过来吧。" |
"""
        res = script_parser.parse_script_local(doc)
        self.assertEqual(res["shots_count"], 3)
        roles = [r["name"] for r in res["roles"] if not r["is_narration"]]
        self.assertEqual(roles, ["女皇", "博士", "卫兵"])
        # 绝不污染出 '|'、'主角'、'数据基准'
        for bad_role in ("|", "主角", "数据基准", "本版升级"):
            self.assertNotIn(bad_role, roles)

        items = res["items"]
        dlg_and_inner = [i for i in items if i["kind"] != "narration"]
        self.assertEqual(len(dlg_and_inner), 6)
        self.assertEqual(dlg_and_inner[0]["role_name"], "博士")
        self.assertEqual(dlg_and_inner[0]["raw_text"], "省点力气吧。")
        self.assertEqual(dlg_and_inner[1]["role_name"], "女皇")
        self.assertEqual(dlg_and_inner[2]["kind"], "inner")
        self.assertEqual(dlg_and_inner[2]["raw_text"], "（手指都在发僵……）")
        # S002 无主内心独白在单主角占比>=50%时自动归属主角女皇
        self.assertEqual(dlg_and_inner[4]["role_name"], "女皇")
        self.assertEqual(dlg_and_inner[4]["kind"], "inner")
        # 场景提示含图号与节点名，不含英文 Tags
        self.assertIn("图001-004", dlg_and_inner[0]["scene_hint"])
        self.assertIn("王座台阶对峙", dlg_and_inner[0]["scene_hint"])
        self.assertNotIn("kneeling", dlg_and_inner[0]["scene_hint"])

        # 时钟转场：07:30 默认启用，15 分钟后的 07:45 默认仅作可选建议
        nars = [i for i in items if i["kind"] == "narration"]
        clk0730 = [n for n in nars if "07:30" in n["raw_text"]][0]
        clk0745 = [n for n in nars if "07:45" in n["raw_text"]][0]
        self.assertTrue(clk0730["enabled"])
        self.assertFalse(clk0745["enabled"])

    def test_md_table_bold_hash_and_inline_stage_direction(self):
        doc = """# 分镜表

> - **核心设定**：不该被吃进来
> - **前章（#001 - #002）**：概述

| 镜号 | 场景 | 表情 | 对话气泡与内心潜台词 |
| :--- | :--- | :--- | :--- |
| **#001** | 暗巷 | 紧张 | **伊莉雅**："（压低声音：红宝石！快抢手机……！）"<br>**红宝石**："（急促低音：不行啊！）" |
| **#002** | 暗巷 | 闭眼 | *（骗人的……回不去了……）* |
"""
        res = script_parser.parse_script_local(doc)
        self.assertEqual(res["shots_count"], 2)
        items = [i for i in res["items"] if i["kind"] != "narration"]
        self.assertEqual(len(items), 3)
        self.assertEqual(items[0]["raw_text"], "红宝石！快抢手机……！")
        self.assertEqual(items[0]["kind"], "dialogue")
        self.assertEqual(items[1]["raw_text"], "不行啊！")
        self.assertEqual(items[2]["kind"], "inner")
        self.assertEqual(items[2]["role_name"], "伊莉雅")

    def test_middle_dialogue_column_ignores_trailing_prompt_column(self):
        doc = """| 镜号 | 台词 | 提示词 Prompt |
| --- | --- | --- |
| #001 | **露露卡**："出发吧。" | `1girl, solo, standing, night, city` |
| #002 | **同学**："等等我！" | `1boy, running, school_uniform, sunset` |
"""
        res = script_parser.parse_script_local(doc)
        self.assertEqual(res["shots_count"], 2)
        dlgs = [i for i in res["items"] if i["kind"] == "dialogue"]
        self.assertEqual([(d["role_name"], d["raw_text"]) for d in dlgs], [
            ("露露卡", "出发吧。"),
            ("同学", "等等我！"),
        ])

    def test_tsv_merged_shot_and_continuation(self):
        doc = """第一幕：开场
编号\t场景\t台词
#001\t校门口傍晚\t角色A："你好！"
角色B（微笑）："下午好。"
（真巧啊……）
#002–#003\t走廊\t2：「先走一步。」
3：「回头见。」
"""
        res = script_parser.parse_script_local(doc)
        self.assertEqual(res["shots_count"], 2)
        dlgs = [i for i in res["items"] if i["kind"] != "narration"]
        self.assertEqual(len(dlgs), 5)
        self.assertEqual([d["shot_num"] for d in dlgs], [1, 1, 1, 2, 3])
        self.assertEqual(dlgs[2]["kind"], "inner")

    def test_heading_block_storyboard_filters_prompts_and_code_blocks(self):
        doc = """# 分块剧本

### #001 屋顶夜战
- **画面**：月光洒在屋顶
- **提示词**：`1girl, rooftop, moonlight, wind`
```
prompt: 1girl, magic_staff
```
- **台词**：**伊莉雅**："喝呀——！"
- *（总算结束了……）*

### #002 暗巷
- **红宝石**："快躲起来♪"
"""
        res = script_parser.parse_script_local(doc)
        self.assertEqual(res["shots_count"], 2)
        dlgs = [i for i in res["items"] if i["kind"] != "narration"]
        self.assertEqual([(d["shot_num"], d["role_name"], d["kind"], d["raw_text"]) for d in dlgs], [
            (1, "伊莉雅", "dialogue", "喝呀——！"),
            (1, "伊莉雅", "inner", "（总算结束了……）"),
            (2, "红宝石", "dialogue", "快躲起来♪"),
        ])

    def test_free_script_fallback_ignores_metadata_pollution(self):
        doc = """# 纯对话剧本

> **说明**：这是作者备注
- **主角**：小明（普通高中生）
---

**小明**："今天吃什么？"
**小红**："吃拉面吧！"
*（刚好我也想吃拉面。）*
"""
        res = script_parser.parse_script_local(doc)
        self.assertEqual(res["shots_count"], 0)
        self.assertEqual([(i["role_name"], i["kind"], i["raw_text"]) for i in res["items"]], [
            ("小明", "dialogue", "今天吃什么？"),
            ("小红", "dialogue", "吃拉面吧！"),
            ("小红", "inner", "（刚好我也想吃拉面。）"),
        ])

    def test_large_font_size_not_shrunk_by_stale_box_height(self):
        import numpy as np
        import brush_censor
        import smart_layout

        # 模拟 832x1216 动漫图上一个为 36px 字号生成的旧小框，改成 100px 字号后必须真正放大到 100px！
        img = np.full((1216, 832, 3), 240, dtype=np.uint8)
        small_box = [100, 100, 360, 190]
        res50 = brush_censor.draw_text_box_enhanced(img.copy(), small_box, "测试放大字号！", "", size=50)
        res100 = brush_censor.draw_text_box_enhanced(img.copy(), small_box, "测试放大字号！", "", size=100)
        self.assertEqual(res50["size"], 50)
        self.assertEqual(res100["size"], 100)
        self.assertFalse(res100["shrunk"])

        # resize_box_for_font 应随字号增大同步撑开边框且不超出图片边界
        grown = smart_layout.resize_box_for_font(small_box, "测试放大字号！", 100, 832, 1216)
        self.assertGreater(grown[2] - grown[0], small_box[2] - small_box[0])
        self.assertGreater(grown[3] - grown[1], small_box[3] - small_box[1])
        self.assertGreaterEqual(grown[0], 0)
        self.assertLessEqual(grown[2], 832)
        self.assertLessEqual(grown[3], 1216)

    def test_supplemental_narration_brackets_and_sfx_extraction(self):
        md = """
| 镜号 | 画面内容 | 对话气泡与内心潜台词 |
| :--- | :--- | :--- |
| **#001** | 校门口黄昏 | 【翻盖手机屏幕显示晚上八点三十分，通知栏里挂着两通“哥哥”的未接来电。】<br>**伊莉雅**："糟糕，要赶不上末班车了……" |
| **#002** | 巷口拉袜子 | 【十月的夜风很凉。伊莉雅单脚扶着砖墙，把左腿的长筒袜往上拉了两寸。】 |
| **#003** | 酒店过场 | [过渡 · 拟声词：ずぶっ……ぐちゅ、ごほっ] |
| **#004** | 留白转场 | [留白] |
| **#005** | 显式旁白与拟声词 | **补充旁白**："清晨五点半，窗外传来首班电车驶过的声响。"<br>**旁白**：路灯一盏接一盏熄灭。<br>**拟声词**：ぱんっ！ぱんっ！<br>SFX：ドピュッ♡ |
"""
        res = script_parser.parse_script_local(md)
        self.assertEqual(res["shots_count"], 5)
        items = res["items"]
        # 角色列表中只应有「伊莉雅」「拟声词」与内置「背景 / 时间」，主角仍为「伊莉雅」
        non_nar_roles = [r["name"] for r in res["roles"] if not r.get("is_narration")]
        self.assertEqual(non_nar_roles, ["伊莉雅", "拟声词"])

        # [留白] 必须跳过；拟声词应已剥离外框前缀，不含「[过渡」或「拟声词：」字样
        for it in items:
            self.assertNotIn("留白", it["raw_text"])
            self.assertNotIn("[过渡", it["raw_text"])
            self.assertNotIn("拟声词：", it["raw_text"])

        # #001 含显式补充旁白，不应再重复插入自动「黄昏/校门口」关键词条
        shot1 = [it for it in items if it["shot_num"] == 1]
        self.assertEqual([(it["kind"], it["role_id"], it["enabled"], it["raw_text"]) for it in shot1], [
            ("narration", script_parser.NARRATION_ROLE_ID, True, "翻盖手机屏幕显示晚上八点三十分，通知栏里挂着两通“哥哥”的未接来电。"),
            ("dialogue", "role_1", True, "糟糕，要赶不上末班车了……"),
        ])

        # #002 纯补充旁白镜
        shot2 = [it for it in items if it["shot_num"] == 2]
        self.assertEqual(len(shot2), 1)
        self.assertEqual(shot2[0]["kind"], "narration")
        self.assertEqual(shot2[0]["role_id"], script_parser.NARRATION_ROLE_ID)
        self.assertTrue(shot2[0]["enabled"])
        self.assertEqual(shot2[0]["raw_text"], "十月的夜风很凉。伊莉雅单脚扶着砖墙，把左腿的长筒袜往上拉了两寸。")

        # #003 拟声词自动剥去 [过渡 · 拟声词：...] 归入独立「拟声词」角色槽
        shot3 = [it for it in items if it["shot_num"] == 3 and it["role_name"] == "拟声词"]
        self.assertEqual(len(shot3), 1)
        self.assertEqual(shot3[0]["raw_text"], "ずぶっ……ぐちゅ、ごほっ")
        self.assertTrue(shot3[0]["enabled"])

        # #005 显式旁白归入背景/时间，显式拟声词/SFX 归入「拟声词」
        shot5 = [it for it in items if it["shot_num"] == 5]
        self.assertEqual([(it["role_name"], it["kind"], it["enabled"], it["raw_text"]) for it in shot5], [
            ("背景 / 时间", "narration", True, "清晨五点半，窗外传来首班电车驶过的声响。"),
            ("背景 / 时间", "narration", True, "路灯一盏接一盏熄灭。"),
            ("拟声词", "dialogue", True, "ぱんっ！ぱんっ！"),
            ("拟声词", "dialogue", True, "ドピュッ♡"),
        ])

    def test_structural_beat_headers_not_misclassified_as_captions(self):
        md = """
| 单元 | 画面 | 配文 |
| :--- | :--- | :--- |
| **S001** | 王座厅 | **【王座台阶押跪对峙】**<br>**女皇**："退下。" |
| **S002** | 兵营 | **【19:00 新兵破防口爆，女皇温柔舔净】**<br>**女皇**："别怕。" |
| **S003** | 实验室 | **【融合度：100% MAX！｜终局回环呼应 #001】**<br>**博士**："记录完成。" |
| **S004** | 酒店 | **【高张力：门外脚步逼近】**<br>**女主**："嘘……" |
"""
        res = script_parser.parse_script_local(md)
        enabled_nars = [it["raw_text"] for it in res["items"] if it["kind"] == "narration" and it["enabled"]]
        # S002 为时钟节拍头（19:00），只应生成精简时钟转场条而非整句结构标头；其他 3 条结构标头均不得误作补充旁白
        for bad in ("王座台阶押跪对峙", "融合度", "高张力", "终局回环"):
            self.assertFalse(any(bad in t for t in enabled_nars), f"误把结构标头 {bad} 识别为补充旁白: {enabled_nars}")
        self.assertTrue(any(t.startswith("19:00") for t in enabled_nars))

    def test_high_fidelity_444_jpeg_and_lossless_webp_export(self):
        import tempfile
        import numpy as np
        from PIL import Image
        import censor_core as core

        # 构造高饱和红粉与青蓝交界测试图（4:2:0 压缩最容易色彩发糊发暗的场景）
        img = np.zeros((128, 128, 3), dtype=np.uint8)
        img[:, :64] = (127, 59, 255)   # BGR 亮粉红 #FF3B7F
        img[:, 64:] = (235, 99, 37)    # BGR 鲜蓝 #2563EB

        with tempfile.TemporaryDirectory() as td:
            jpg_p = Path(td) / "out.jpg"
            webp_p = Path(td) / "out.webp"
            core.write_image(img, jpg_p, quality=98)
            core.write_image(img, webp_p, quality=100)

            # 检查 JPEG 是否为 4:4:4（零色度抽样）且嵌入了 ICC Profile
            with Image.open(jpg_p) as pil_jpg:
                self.assertTrue(bool(pil_jpg.info.get("icc_profile")), "JPEG 应嵌入 sRGB ICC Profile")
                # Pillow 4:4:4 JPEG 的 quantization/sampling：验证导出后高饱和红粉误差极小
                arr = np.asarray(pil_jpg.convert("RGB"), dtype=np.int16)
                # 左半边应极接近 RGB(255, 59, 127)
                mean_diff = np.abs(arr[:, 10:54] - np.array([255, 59, 127], dtype=np.int16)).mean()
                self.assertLess(mean_diff, 3.0, f"4:4:4 高保真 JPG 色彩漂移过大: {mean_diff}")

            # WebP quality=100 应为像素级真无损
            back_webp = core.read_image_bgr(webp_p)
            self.assertEqual(int(np.abs(back_webp.astype(np.int16) - img.astype(np.int16)).max()), 0)

    def test_curated_fonts_and_comic_halo_readability(self):
        import numpy as np
        import censor_core as core
        import brush_censor

        curated = core.list_curated_fonts()
        self.assertGreaterEqual(len(curated), 5)
        self.assertLessEqual(len(curated), 10)
        self.assertTrue(any(f["group"] == "bundled" for f in curated))
        self.assertTrue(Path(core.default_font_path()).exists())

        # 在纯白背景上渲染白描边浅黄文字：comic 档应自动绘制外层暗投影使轮廓清晰可见
        white_bg = np.full((320, 600, 3), 255, dtype=np.uint8)
        res_clean = white_bg.copy()
        res_comic = white_bg.copy()
        brush_censor.draw_text_box_enhanced(
            res_clean, [60, 80, 540, 240], "测试清晰度！", core.default_font_path(),
            size=48, color="#FFFFFF", stroke=True, stroke_color="#FFFFFF", style_preset="clean"
        )
        brush_censor.draw_text_box_enhanced(
            res_comic, [60, 80, 540, 240], "测试清晰度！", core.default_font_path(),
            size=48, color="#FFFFFF", stroke=True, stroke_color="#FFFFFF", style_preset="comic"
        )
        # 纯白字+白描边在纯白底上，clean 档几乎不可见，而 comic 档的柔和外暗投影应明显可见！
        self.assertEqual(int(res_clean.min()), 255)
        self.assertLess(int(res_comic.min()), 190, "comic 档外层柔暗投影未生效")


if __name__ == "__main__":
    unittest.main()
