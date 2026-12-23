"""分镜/剧本文档解析与 DeepSeek(OpenAI兼容) AI 增强润色引擎。

V2 抗污染智能本地解析：
1. 自动识别并清洗 Markdown 行内格式（`**粗体**`、`*斜体*`、`` `代码` ``、`<br>` 多行单元格、`[链接](url)`），
   彻底过滤表格分隔线 `| :--- |`、代码块、引用说明 `> ...`、纯 Danbooru Tags/Prompt 列与设定清单噪音；
2. 智能列识别：自动从 Markdown 表格 / TSV 表头识别「镜号/单元列」「台词/对话列」「图号列」「场景列」，
   自动跳过 `Tags / Prompt / 反推` 列；支持 `#001`、`#031–#035`、`S001`、`P01`、`第1镜`、`Scene 1` 等各类编号；
3. 自动剥离单元格内的剧情节点标头（如 `【07:30 清晨早市开张】`、`【王座台阶押跪对峙】`），不污染台词正文，
   同时提取为清晰 `scene_hint` 并在关键时间/换幕节点生成可选「背景 / 时间」转场条；
4. 支持「表头分镜表」「TSV 分镜表」「标题分块剧本（`### #001`）」「抗污染自由对话剧本」四种结构；
5. DeepSeek / OpenAI 兼容 API 增强：角色归属校验、去舞台描写、有限度自然口语润色（保留原文/润色对照）。
"""
from __future__ import annotations

import json
import re
import uuid
from collections import Counter
from typing import Any, Callable

import requests

NARRATION_ROLE_ID = "__narration__"

# 高辨识度漫画默认配色板
ROLE_PALETTE = [
    {"color": "#FF3B7F", "stroke": True, "stroke_color": "#FFFFFF", "bg_enabled": False},  # 角色1：樱桃粉
    {"color": "#2563EB", "stroke": True, "stroke_color": "#FFFFFF", "bg_enabled": False},  # 角色2：钴蓝
    {"color": "#EA580C", "stroke": True, "stroke_color": "#FFFFFF", "bg_enabled": False},  # 角色3：琥珀橙
    {"color": "#059669", "stroke": True, "stroke_color": "#FFFFFF", "bg_enabled": False},  # 角色4：翡翠绿
    {"color": "#7C3AED", "stroke": True, "stroke_color": "#FFFFFF", "bg_enabled": False},  # 角色5：罗兰紫
    {"color": "#DC2626", "stroke": True, "stroke_color": "#FFFFFF", "bg_enabled": False},  # 角色6：绯红
]

DEFAULT_NARRATION_STYLE = {
    "id": NARRATION_ROLE_ID,
    "name": "背景 / 时间",
    "is_narration": True,
    "color": "#FEF08A",
    "stroke": True,
    "stroke_color": "#111827",
    "font": "",
    "size": 30,
    "align": "center",
    "bg_enabled": True,
    "bg_color": "#0F172A",
    "bg_opacity": 0.76,
}

# 幕/章标题（含 Markdown 二级标题）
_ACT_RE = re.compile(
    r"^\s*(?:#{1,3}\s*)?(?:第[一二三四五六七八九十0-9]+[幕章回节部篇][：:\s·•\-—].*|(?:前章|中章|后章|尾章|终章|序章|番外)(?:[·•：:\s].*)?|\d+[A-Z]\.\s*.+)$"
)

# 镜号 / 单元编号识别（清洗 Markdown 包裹后匹配）
_SHOT_ID_RE = re.compile(
    r"^(?:第\s*)?(?:[A-Za-z]{0,5}|镜|图|页|单元|场)?\s*#?(\d{1,4})"
    r"(?:\s*[–—\-~至到]\s*(?:[A-Za-z]{0,5}|镜|图|页|单元|场)?\s*#?(\d{1,4}))?"
    r"(?:\s*[镜页场张])?$"
)

# 标题分块分镜（如 ### #001 暗巷初遇 / ### S001 王座厅 / **#001** 场景）
_BLOCK_SHOT_RE = re.compile(
    r"^\s*(?:#{2,5}\s+|\*\*|__)"
    r"(?:第\s*)?(?:[A-Za-z]{0,5}|镜|图|页|单元|场)?\s*#?(\d{1,4})"
    r"(?:\s*[–—\-~至到]\s*(?:[A-Za-z]{0,5}|镜|图|页|单元|场)?\s*#?(\d{1,4}))?"
    r"(?:\s*[镜页场])?(?:\*\*|__)?"
    r"(?:\s*[:：·•\-—|]\s*(.*)|\s+(.*))?$"
)

# 合并镜子编号：如 32：「台词」
_SUBNUM_RE = re.compile(r"^\s*#?(\d{1,4})\s*[：:]\s*(.+)$")

# 角色说话行：角色名（可选神态动作/位置）：台词内容
_SPEAKER_RE = re.compile(
    r"^\s*([^\s：:「『\"“”（）()|#*>`\[\]【】=\\]{1,16})(?:\s*[（(]([^）)]{1,45})[）)])?\s*[：:]\s*(.+)$"
)

# 独立心理独白行：（……）
_PURE_INNER_RE = re.compile(r"^\s*[（(](.+)[）)]\s*$")

# 剧情节点标头 / 补充旁白行：【...】
_BEAT_HEADER_RE = re.compile(r"^\s*【([^】]{1,220})】\s*$")

# 拟声词/音效方括号行：提取干净拟声词本体（如 [过渡 · 拟声词：ずぶっ……] / [拟声词：ぱんっ！] / [SFX：...]）
_SFX_BRACKET_RE = re.compile(
    r"^\s*\[(?:(?:过渡|转场)\s*[·•\-—/｜|]\s*)?(?:拟声词|音效|SFX)\s*[：:]\s*([^\]]+)\]\s*$",
    re.IGNORECASE,
)

# 显式拟声词说话人名称（统一归入独立「拟声词」角色槽，不计入主角统计）
_SFX_SPEAKERS = {"拟声词", "音效", "sfx"}
SFX_ROLE_NAME = "拟声词"

# 纯留白/无台词占位标记（不含实际拟声词文本，不作为台词抽取），如 [留白] / [无台词] / [纯画面]
_SKIP_BRACKET_RE = re.compile(
    r"^\s*\[(?:留白|无台词|无对话|纯画面|纯动作|空白|过渡)(?:[^\]]*)\]\s*$",
    re.IGNORECASE,
)

# 显式旁白说话人名称（统一归入「背景 / 时间」第三色旁白槽）
_NARRATION_SPEAKERS = {"旁白", "补充旁白", "画外音", "字幕", "解说", "背景", "时间", "背景/时间", "背景 / 时间"}

# 结构性节点标头特征（仅作分镜索引/提示，不作为嵌字旁白）
_STRUCTURAL_BEAT_PREFIX_RE = re.compile(
    r"^(?:融合度[：:]|高张力[：:]|第[一二三四五六七八九十0-9]+[幕章回节][终始]?[：:]|"
    r"写字\s*\d|终局|呼应\s*#|时间轴|转场[：:]|旁白提示[：:]|注[：:])"
)

# 节点标头内时钟时间：07:30 清晨早市开张
_BEAT_CLOCK_RE = re.compile(r"^(\d{1,2}:\d{2})\s+([^·•｜|（(]+)")

# 引号包裹对话
_QUOTE_PAIRS = [
    ("「", "」"),
    ("『", "』"),
    ("“", "”"),
    ('"', '"'),
]

_TIME_PLACE_HINTS = (
    "次日", "第二天", "翌晨", "清晨", "早晨", "早上", "上午", "午休", "中午",
    "下午", "傍晚", "黄昏", "放学后", "当晚", "夜晚", "深夜", "夜里", "破晓", "黎明",
    "几分钟后", "几十秒后", "片刻后", "不久后",
    "回到家", "校门口", "酒吧", "教室", "走廊", "厕所", "公厕", "洗手间",
    "天台", "公寓", "卧室", "浴室", "玄关", "上学路上", "回家路",
    "废弃工厂", "社团教室", "出租屋", "王座厅", "王座大厅", "地下兽巢", "触手池", "情趣酒店", "酒店",
)

# 明确不是角色名的设定/字段词（防止大纲、Prompt、备注被误吸成角色）
_INVALID_SPEAKERS = {
    "注", "备注", "说明", "提示", "低声", "小声", "轻声", "旁白提示",
    "画面", "镜头", "场景", "视角", "构图", "服装", "服装基准", "表情", "动作", "细节",
    "提示词", "正面提示词", "负面提示词", "标签", "反推", "风格", "画风", "光影",
    "数据基准", "核心设定", "篇幅结构", "篇幅分配", "分镜结构", "角色与服装设定",
    "主角", "女主", "男主", "对手", "对手设定", "配角", "性格", "性格与语感", "性格外壳",
    "常服", "校服", "魔法少女装", "变身后", "生理特征",
    "时间轴", "时间流弧线", "去说明文校准", "本版台词核心升级", "严格遵守要求",
    "融合度", "写字", "进度", "阶段", "状态", "总结", "小结",
    "tag", "tags", "prompt", "negative", "neg", "scene", "shot", "unit", "note", "notes", "sfx",
}

_NON_DIALOGUE_FIELD_RE = re.compile(
    r"^(?:画面|镜头|场景|视角|构图|服装|服装基准|表情|动作|细节|提示词|正面提示词|负面提示词|"
    r"标签|反推|光影|备注|注|说明|提示|主角|女主|男主|对手|对手设定|常服|校服|魔法少女装|变身后|"
    r"数据基准|核心设定|篇幅结构|篇幅分配|分镜结构|时间流弧线|去说明文校准|本版台词核心升级|"
    r"严格遵守要求|融合度|tags?|prompts?|negative|scene|shot|note)s?$",
    re.IGNORECASE,
)

_DIALOGUE_FIELD_RE = re.compile(
    r"^(?:台词|对话|对白|配文|气泡|潜台词|独白|内心|内心独白|心理独白|旁白|dialogue|script|text)$",
    re.IGNORECASE,
)

_HEADER_SHOT_RE = re.compile(r"(?:单元|镜号|编号|序号|页码|分镜|场次|shot|scene|unit|^no\.?$|^#$)", re.IGNORECASE)
_HEADER_DIALOGUE_RE = re.compile(r"(?:台词|对话|对白|气泡|潜台词|独白|配文|剧本|文案|嵌字|dialogue|script)", re.IGNORECASE)
_HEADER_IMG_RE = re.compile(r"(?:图片序号|图号|图片|张数|image|frame|range)", re.IGNORECASE)
_HEADER_TAG_RE = re.compile(r"(?:tags?|prompts?|提示词|反推|danbooru|权重)", re.IGNORECASE)


def _strip_md_inline(s: str) -> str:
    """清除常见 Markdown 行内格式包裹（**粗体**、*斜体*、`代码`、~~删除线~~、[链接](url)）。"""
    out = s.strip()
    if not out:
        return ""
    # Markdown 链接 [text](url) -> text
    out = re.sub(r"\[([^\]]+)\]\([^)]+\)", r"\1", out)
    # 多次剥离嵌套格式（如 ***xxx***、**`xxx`**）
    for _ in range(3):
        prev = out
        out = re.sub(r"\*\*([^*\n]+?)\*\*", r"\1", out)
        out = re.sub(r"__([^_\n]+?)__", r"\1", out)
        out = re.sub(r"~~([^~\n]+?)~~", r"\1", out)
        out = re.sub(r"`([^`\n]+?)`", r"\1", out)
        out = re.sub(r"(?<!\*)\*([^*\n]+?)\*(?!\*)", r"\1", out)
        if out == prev:
            break
    # 清理残留外层星号（例如不成对的 *（内心）*）
    out = out.strip()
    if len(out) >= 2 and out.startswith("*") and out.endswith("*"):
        out = out.strip("*").strip()
    return out


def _split_cell_lines(cell: str) -> list[str]:
    """把包含 HTML <br> / <br/> 或换行的单元格拆分为干净子行列表。"""
    normalized = re.sub(r"<br\s*/?>", "\n", cell, flags=re.IGNORECASE)
    return [ln.strip() for ln in normalized.split("\n") if ln.strip()]


def _is_md_separator_row(line: str) -> bool:
    s = line.strip()
    return ("-" in s and "|" in s and bool(re.fullmatch(r"[\s|:\-]+", s)))


def _is_horizontal_rule(line: str) -> bool:
    return bool(re.fullmatch(r"\s*([-*_])(?:\s*\1){2,}\s*", line))


def _is_danbooru_tag_text(s: str) -> bool:
    """判断文本是否为英文 Danbooru Tag / Prompt 串（避免误识别为场景描述或台词）。"""
    clean = _strip_md_inline(s).strip()
    if len(clean) < 10 or clean.count(",") < 2:
        return False
    no_space = re.sub(r"\s+", "", clean)
    if not no_space:
        return False
    ascii_tag_chars = sum(1 for ch in no_space if ch.isascii() and (ch.isalnum() or ch in "_,:/-()[]{}"))
    return (ascii_tag_chars / len(no_space)) >= 0.80


def _split_md_pipe_cells(raw_line: str) -> list[str]:
    """切分 Markdown 表格行，兼容转义 \\|。"""
    s = raw_line.strip()
    if s.startswith("|"):
        s = s[1:]
    if s.endswith("|") and not s.endswith(r"\|"):
        s = s[:-1]
    parts = re.split(r"(?<!\\)\|", s)
    return [p.replace(r"\|", "|").strip() for p in parts]


def _parse_shot_id(cell: str) -> tuple[int, int] | None:
    clean = _strip_md_inline(cell).strip()
    if not clean:
        return None
    m = _SHOT_ID_RE.match(clean)
    if not m:
        return None
    s1 = int(m.group(1))
    s2 = int(m.group(2)) if m.group(2) else s1
    return s1, max(s1, s2)


def _is_valid_speaker(name: str) -> bool:
    """严格判断字符串是否像合法的角色名，拦截 Markdown 符号、设定字段与句子碎片。"""
    n = _strip_md_inline(name).strip()
    if not n or len(n) > 14:
        return False
    if n.isdigit():
        return False
    low = n.lower()
    if n in _INVALID_SPEAKERS or low in _INVALID_SPEAKERS:
        return False
    if _NON_DIALOGUE_FIELD_RE.match(n):
        return False
    # 拦截章/幕/阶段前缀（如 第一幕、中章·第一阶段、前章）
    if re.match(r"^(?:第[一二三四五六七八九十0-9]+[幕章回节阶段部]|前章|中章|后章|尾章|终章|序章)", n):
        return False
    # 拦截含 Markdown 控制字符或句末标点的污染项
    if any(ch in n for ch in "|#*>`[]【】=\\/。！？，、；…—\t"):
        return False
    if n.startswith(("-", "+", "•", "·", ".")):
        return False
    return True


def _strip_outer_quotes(s: str) -> str:
    s = s.strip()
    for lq, rq in _QUOTE_PAIRS:
        if len(s) >= 2 and s.startswith(lq) and s.endswith(rq):
            return s[len(lq):-len(rq)].strip()
    return s


def _clean_spoken_stage_prefix(spoken: str) -> str:
    """清理引号内混入的舞台发声指示，如「低声：xxx」「（压低声音：xxx）」。"""
    s = spoken.strip()
    m_sub = re.match(r"^(?:低声|小声|轻声|冷声|微弱)[：:]\s*(.+)$", s)
    if m_sub:
        return m_sub.group(1).strip()
    m_act = re.match(r"^[（(][^）)]{1,24}[：:]\s*([^）)]+)[）)]$", s)
    if m_act:
        return m_act.group(1).strip()
    return s


def _extract_dialogue_and_inner(content: str) -> list[tuple[str, bool]]:
    """把一条说话内容拆分成 [(文本, is_inner), ...]。"""
    text = _strip_md_inline(content)
    if not text:
        return []

    # 1. 整体就是心理独白括号
    m_inner = _PURE_INNER_RE.match(text)
    if m_inner:
        inner_body = m_inner.group(1).strip()
        if "：" in inner_body or ":" in inner_body:
            parts = re.split(r"[：:]", inner_body, maxsplit=1)
            if len(parts[0]) <= 18 and parts[1].strip():
                inner_body = parts[1].strip()
        return [(f"（{inner_body}）", True)]

    # 2. 引号对话 + 可选尾部独立心理独白，例如： "台词" （内心） 或 「台词」（内心）
    for lq, rq in _QUOTE_PAIRS:
        if text.startswith(lq):
            end_idx = text.find(rq, len(lq))
            if end_idx != -1:
                spoken = text[len(lq):end_idx].strip()
                rest = _strip_md_inline(text[end_idx + len(rq):])
                out: list[tuple[str, bool]] = []
                if spoken:
                    out.append((_clean_spoken_stage_prefix(spoken), False))
                if rest:
                    m_tail = _PURE_INNER_RE.match(rest)
                    if m_tail:
                        out.append((f"（{m_tail.group(1).strip()}）", True))
                    else:
                        out.append((_strip_outer_quotes(rest), False))
                return out

    # 3. 兜底：无引号普通台词
    return [(_clean_spoken_stage_prefix(_strip_outer_quotes(text)), False)]


def _analyze_table_header(cells: list[str]) -> dict[str, Any] | None:
    """根据表头单元格自动推断列角色（镜号列 / 对话列 / 图号列 / Tag排除列 / 场景列）。"""
    cleaned = [_strip_md_inline(c).strip() for c in cells]
    if len(cleaned) < 2:
        return None

    shot_col: int | None = None
    dialogue_col: int | None = None
    dialogue_score = -1
    img_col: int | None = None
    tag_cols: set[int] = set()

    for i, h in enumerate(cleaned):
        if not h:
            continue
        if shot_col is None and _HEADER_SHOT_RE.search(h) and not _HEADER_IMG_RE.search(h):
            shot_col = i
            continue
        if _HEADER_DIALOGUE_RE.search(h):
            # 明确含「台词/对话/气泡/潜台词/配文」优先级更高
            sc = 3 if re.search(r"台词|对话|气泡|潜台词|配文|对白", h) else 1
            if sc >= dialogue_score:
                dialogue_score = sc
                dialogue_col = i
            continue
        if img_col is None and _HEADER_IMG_RE.search(h):
            img_col = i
            continue
        if _HEADER_TAG_RE.search(h):
            tag_cols.add(i)

    # 至少命中镜号列或对话列才算有效分镜表头
    if shot_col is None and dialogue_col is None:
        return None

    if shot_col is None:
        shot_col = 0
    if dialogue_col is None:
        # 从右向左找第一个非 Tag、非镜号列
        for i in range(len(cleaned) - 1, -1, -1):
            if i != shot_col and i not in tag_cols:
                dialogue_col = i
                break
        if dialogue_col is None:
            dialogue_col = len(cleaned) - 1

    scene_cols = [
        i for i in range(len(cleaned))
        if i != shot_col and i != dialogue_col and i != img_col and i not in tag_cols
    ]
    return {
        "shot_col": shot_col,
        "dialogue_col": dialogue_col,
        "img_col": img_col,
        "tag_cols": tag_cols,
        "scene_cols": scene_cols,
        "num_cols": len(cleaned),
    }


def _infer_dialogue_col_from_cells(cells: list[str], shot_col: int = 0) -> int:
    """无表头时，按行内容打分推断对话列（优先有角色冒号/引号/心理括号且非英文 Tag 的列）。"""
    best_idx = len(cells) - 1
    best_score = -10
    for i, c in enumerate(cells):
        if i == shot_col:
            continue
        if _is_danbooru_tag_text(c):
            continue
        score = 0
        if any(lq in c for lq, _ in _QUOTE_PAIRS):
            score += 4
        if "<br" in c.lower():
            score += 2
        if re.search(r"[：:]\s*[「『\"“”（(]", _strip_md_inline(c)):
            score += 4
        if re.search(r"[（(].{2,}[）)]", c):
            score += 1
        # 同分优先靠右列
        if score > best_score or (score == best_score and i > best_idx):
            best_score = score
            best_idx = i
    return best_idx


def _clock_to_minutes(hhmm: str) -> int:
    try:
        h, m = hhmm.split(":", 1)
        return int(h) * 60 + int(m)
    except Exception:
        return -1


def _suggest_narration(
    scene_text: str,
    beat_title: str,
    act_title: str,
    prev_scene_key: str,
    prev_clock_min: int,
    is_act_first: bool,
) -> tuple[str | None, bool, str, int]:
    """从节点标头或场景描述提取简洁的时间/背景转场建议。

    返回: (narration_text | None, default_enabled, next_scene_key, next_clock_min)
    """
    # 1. 优先识别节点标头里的显式时钟时间（如「07:30 清晨早市开张 · ...」）
    if beat_title:
        m_clk = _BEAT_CLOCK_RE.match(beat_title.strip())
        if m_clk:
            hhmm = m_clk.group(1)
            label = m_clk.group(2).strip()
            label = re.sub(r"[①②③④⑤⑥⑦⑧⑨⑩].*$", "", label).strip()[:14]
            nar = f"{hhmm} · {label}" if label else hhmm
            cur_min = _clock_to_minutes(hhmm)
            # 换幕首镜或跨度 >= 2 小时（或跨午夜）默认勾选，密集小时间步仅作可选建议
            delta = (cur_min - prev_clock_min) if prev_clock_min >= 0 else 999
            if delta < 0:
                delta += 24 * 60
            major_jump = is_act_first or prev_clock_min < 0 or delta >= 120
            if nar != prev_scene_key:
                return nar, major_jump, nar, cur_min
            return None, False, prev_scene_key, cur_min

    # 2. 常规时间/地点关键词转场检测
    clean = re.sub(r"[·•\-—/]+", " ", f"{beat_title} {scene_text}").strip()
    matched = [kw for kw in _TIME_PLACE_HINTS if kw in clean]
    if not matched:
        return None, False, prev_scene_key, prev_clock_min

    key_tokens: list[str] = []
    for kw in matched:
        if not any(kw in existing for existing in key_tokens):
            key_tokens.append(kw)
        if len(key_tokens) >= 2:
            break

    scene_key = " · ".join(key_tokens)
    if scene_key == prev_scene_key:
        return None, False, prev_scene_key, prev_clock_min
    return scene_key, is_act_first, scene_key, prev_clock_min


def build_default_roles(role_names: list[str], default_font: str = "", default_size: int = 36) -> list[dict[str, Any]]:
    """为角色列表生成高辨识度默认样式 + 固定的背景/时间第三色槽。"""
    sz = max(12, min(200, int(default_size or 36)))
    roles: list[dict[str, Any]] = []
    seen = set()
    for name in role_names:
        name = name.strip()
        if not name or name in seen:
            continue
        seen.add(name)
        idx = len(roles)
        pal = ROLE_PALETTE[idx % len(ROLE_PALETTE)]
        roles.append({
            "id": f"role_{idx + 1}",
            "name": name,
            "is_narration": False,
            "color": pal["color"],
            "stroke": pal["stroke"],
            "stroke_color": pal["stroke_color"],
            "font": default_font,
            "size": sz,
            "align": "center",
            "bg_enabled": pal["bg_enabled"],
            "bg_color": "#0F172A",
            "bg_opacity": 0.72,
        })

    nar = dict(DEFAULT_NARRATION_STYLE)
    nar["font"] = default_font
    nar["size"] = sz
    roles.append(nar)
    return roles


def _is_caption_narration_bracket(raw_line: str, inner: str) -> bool:
    """区分单元格里的【...】是「画面补充旁白（需嵌字）」还是「分镜结构节点标头（仅作提示）」。"""
    s = raw_line.strip()
    is_bold = (s.startswith("**") and s.endswith("**")) or (s.startswith("__") and s.endswith("__"))
    text = inner.strip()
    if not text:
        return False
    # 明确的结构性节点标头特征：融合度、高张力、写字1/2、箭头、分隔符、文件名、CG/POV 等
    if _STRUCTURAL_BEAT_PREFIX_RE.match(text):
        return False
    if any(tok in text for tok in ("➔", "→", "｜", ".jpg", ".png", ".webp", "CG", "POV")):
        return False
    if re.search(r"#\d{2,}", text):
        return False
    # 时钟节点标头（如「07:30 清晨早市开张 · ...」）无完整句末标点时归为结构节点（走时钟转场建议）
    if _BEAT_CLOCK_RE.match(text) and not any(p in text for p in ("。", "！", "？", "……")):
        return False
    # 含完整句子标点（句号/叹号/问号/省略号）或未加粗的叙述句 -> 视为画面补充旁白！
    has_sentence_end = any(p in text for p in ("。", "！", "？", "……"))
    if has_sentence_end:
        return True
    if not is_bold:
        # 非加粗【...】若不含结构分隔符「·」或含逗号，视为补充旁白
        if "，" in text or "·" not in text:
            return True
    return False


def _extract_beat_and_dialogue_lines(raw_cell: str) -> tuple[str, list[str]]:
    """拆开单元格多行内容：
    - 结构性节点标头（如 **【王座台阶押跪对峙】**）分离为 beat_title；
    - 画面补充旁白（如 【翻盖手机屏幕显示……】）保留为显式旁白行（__CAPTION__:...）；
    - 过渡/拟声词占位（如 [过渡 · 拟声词：...]）与纯 Danbooru Tags 自动跳过。
    """
    sub_lines = _split_cell_lines(raw_cell)
    beat_parts: list[str] = []
    dlg_lines: list[str] = []
    for sl in sub_lines:
        clean = _strip_md_inline(sl)
        if not clean:
            continue
        m_sfx = _SFX_BRACKET_RE.match(clean)
        if m_sfx:
            sfx_txt = _strip_outer_quotes(m_sfx.group(1).strip())
            if sfx_txt:
                dlg_lines.append(f"__SFX__:{sfx_txt}")
            continue
        if _SKIP_BRACKET_RE.match(clean):
            continue
        m_beat = _BEAT_HEADER_RE.match(clean)
        if m_beat:
            inner = m_beat.group(1).strip()
            if _is_caption_narration_bracket(sl, inner):
                dlg_lines.append(f"__CAPTION__:{inner}")
            else:
                beat_parts.append(inner)
            continue
        # 若整行是纯粹的 Danbooru Tags，直接忽略
        if _is_danbooru_tag_text(clean):
            continue
        dlg_lines.append(clean)
    return " · ".join(beat_parts), dlg_lines


def _extract_table_shots(lines: list[str]) -> list[dict[str, Any]]:
    """第一阶段：从 Markdown 管道表 / TSV 分镜表提取结构化镜头。"""
    shots: list[dict[str, Any]] = []
    current_shot: dict[str, Any] | None = None
    current_act = ""
    md_schema: dict[str, Any] | None = None
    tsv_schema: dict[str, Any] | None = None
    in_code_fence = False
    n = len(lines)

    for idx, raw_line in enumerate(lines):
        line = raw_line.strip()
        if line.startswith("```"):
            in_code_fence = not in_code_fence
            current_shot = None
            continue
        if in_code_fence:
            continue
        if not line:
            continue
        if _is_horizontal_rule(line):
            current_shot = None
            continue
        if line.startswith(">"):
            # Markdown 引用说明块（设定基准、说明等）绝不作为分镜或续行
            current_shot = None
            continue
        if _is_md_separator_row(line):
            continue

        # 幕/章标题（含 ## 第一幕...）
        if "\t" not in raw_line and not line.startswith("|"):
            if line.startswith("#"):
                heading_txt = re.sub(r"^#{1,6}\s*", "", line).strip()
                if _ACT_RE.match(line):
                    current_act = heading_txt
                current_shot = None
                md_schema = None
                continue
            if _ACT_RE.match(line):
                current_act = line
                current_shot = None
                md_schema = None
                tsv_schema = None
                continue
            if line.startswith("(注：") or line.startswith("（注："):
                current_shot = None
                continue

        # ---------------- A. TSV 分镜行 ----------------
        if "\t" in raw_line and not line.startswith("|"):
            cols = [c.strip() for c in raw_line.split("\t")]
            hdr = _analyze_table_header(cols)
            if hdr is not None and _parse_shot_id(cols[hdr["shot_col"]]) is None:
                tsv_schema = hdr
                current_shot = None
                continue

            shot_col = tsv_schema["shot_col"] if tsv_schema and tsv_schema["shot_col"] < len(cols) else 0
            sid = _parse_shot_id(cols[shot_col])
            if sid is not None:
                s_start, s_end = sid
                if tsv_schema and tsv_schema["dialogue_col"] < len(cols):
                    d_col = tsv_schema["dialogue_col"]
                    s_cols = [c for c in tsv_schema["scene_cols"] if c < len(cols)]
                    img_col = tsv_schema["img_col"] if tsv_schema["img_col"] is not None and tsv_schema["img_col"] < len(cols) else None
                else:
                    d_col = _infer_dialogue_col_from_cells(cols, shot_col=shot_col)
                    s_cols = [i for i in range(len(cols)) if i not in (shot_col, d_col) and not _is_danbooru_tag_text(cols[i])]
                    img_col = None

                beat_title, dlg_lines = _extract_beat_and_dialogue_lines(cols[d_col])
                scene_parts: list[str] = []
                if img_col is not None and cols[img_col]:
                    scene_parts.append(f"图{_strip_md_inline(cols[img_col])}")
                if beat_title:
                    scene_parts.append(beat_title)
                for ci in s_cols:
                    sc = _strip_md_inline(cols[ci])
                    if sc and not _is_danbooru_tag_text(sc):
                        scene_parts.append(sc)

                current_shot = {
                    "shot_start": s_start,
                    "shot_end": s_end,
                    "act": current_act,
                    "beat_title": beat_title,
                    "scene": " · ".join(scene_parts),
                    "dialogue_lines": dlg_lines,
                }
                shots.append(current_shot)
                continue

        # ---------------- B. Markdown 管道表行 ----------------
        if line.startswith("|") or line.count("|") >= 2:
            cells = _split_md_pipe_cells(raw_line)
            if len(cells) < 2:
                continue

            next_line = lines[idx + 1].strip() if idx + 1 < n else ""
            is_followed_by_sep = _is_md_separator_row(next_line)
            hdr = _analyze_table_header(cells)
            if is_followed_by_sep or (hdr is not None and _parse_shot_id(cells[hdr["shot_col"]]) is None):
                if hdr is not None:
                    md_schema = hdr
                current_shot = None
                continue

            shot_col = md_schema["shot_col"] if (md_schema and md_schema["shot_col"] < len(cells)) else 0
            sid = _parse_shot_id(cells[shot_col])
            if sid is None and shot_col != 0:
                sid = _parse_shot_id(cells[0])
                if sid is not None:
                    shot_col = 0

            if sid is not None:
                s_start, s_end = sid
                if md_schema and md_schema["dialogue_col"] < len(cells):
                    d_col = md_schema["dialogue_col"]
                    s_cols = [c for c in md_schema["scene_cols"] if c < len(cells)]
                    img_col = md_schema["img_col"] if (md_schema["img_col"] is not None and md_schema["img_col"] < len(cells)) else None
                else:
                    d_col = _infer_dialogue_col_from_cells(cells, shot_col=shot_col)
                    s_cols = [i for i in range(len(cells)) if i not in (shot_col, d_col) and not _is_danbooru_tag_text(cells[i])]
                    img_col = None

                beat_title, dlg_lines = _extract_beat_and_dialogue_lines(cells[d_col])
                scene_parts = []
                if img_col is not None and cells[img_col]:
                    img_str = _strip_md_inline(cells[img_col])
                    # 提取简洁图号，如 `001-004` (4) -> 图001-004
                    m_rng = re.match(r"^([0-9]+(?:\s*[-–—~]\s*[0-9]+)?)", img_str)
                    scene_parts.append(f"图{m_rng.group(1)}" if m_rng else img_str)
                if beat_title:
                    scene_parts.append(beat_title)
                for ci in s_cols:
                    sc = _strip_md_inline(cells[ci])
                    if sc and not _is_danbooru_tag_text(sc):
                        scene_parts.append(sc)

                current_shot = {
                    "shot_start": s_start,
                    "shot_end": s_end,
                    "act": current_act,
                    "beat_title": beat_title,
                    "scene": " · ".join(scene_parts),
                    "dialogue_lines": dlg_lines,
                }
                shots.append(current_shot)
                continue

        # ---------------- C. 跨行延续对话 ----------------
        if current_shot is not None:
            clean = _strip_md_inline(line)
            if not clean or _is_danbooru_tag_text(clean):
                continue
            m_sfx = _SFX_BRACKET_RE.match(clean)
            if m_sfx:
                sfx_txt = _strip_outer_quotes(m_sfx.group(1).strip())
                if sfx_txt:
                    current_shot["dialogue_lines"].append(f"__SFX__:{sfx_txt}")
                continue
            if _SKIP_BRACKET_RE.match(clean):
                continue
            m_beat = _BEAT_HEADER_RE.match(clean)
            if m_beat:
                inner = m_beat.group(1).strip()
                if _is_caption_narration_bracket(line, inner):
                    current_shot["dialogue_lines"].append(f"__CAPTION__:{inner}")
                continue
            m_sp = _SPEAKER_RE.match(clean)
            if (
                (m_sp and (
                    _is_valid_speaker(m_sp.group(1))
                    or m_sp.group(1).strip() in _NARRATION_SPEAKERS
                    or m_sp.group(1).strip().lower() in _SFX_SPEAKERS
                ))
                or _PURE_INNER_RE.match(clean)
                or _SUBNUM_RE.match(clean)
                or any(clean.startswith(lq) for lq, _ in _QUOTE_PAIRS)
            ):
                current_shot["dialogue_lines"].append(clean)

    return shots


def _extract_block_shots(lines: list[str]) -> list[dict[str, Any]]:
    """第二阶段兜底：解析标题分块式分镜（如 ### #001 场景名 / ### S001 ...）。"""
    shots: list[dict[str, Any]] = []
    current_shot: dict[str, Any] | None = None
    current_act = ""
    in_code_fence = False

    for raw_line in lines:
        line = raw_line.strip()
        if line.startswith("```"):
            in_code_fence = not in_code_fence
            continue
        if in_code_fence or not line or _is_horizontal_rule(line) or _is_md_separator_row(line):
            continue
        if line.startswith(">"):
            continue

        if _ACT_RE.match(line):
            current_act = re.sub(r"^#{1,6}\s*", "", line).strip()
            current_shot = None
            continue

        m_blk = _BLOCK_SHOT_RE.match(line)
        if m_blk and not re.match(r"^\s*[-*+]\s+", raw_line):
            s1 = int(m_blk.group(1))
            s2 = int(m_blk.group(2)) if m_blk.group(2) else s1
            title = _strip_md_inline((m_blk.group(3) or m_blk.group(4) or "").strip())
            current_shot = {
                "shot_start": s1,
                "shot_end": max(s1, s2),
                "act": current_act,
                "beat_title": title,
                "scene": title,
                "dialogue_lines": [],
            }
            shots.append(current_shot)
            continue

        if current_shot is None:
            continue

        # 去掉列表前导符号（- / * / •）
        body_raw = re.sub(r"^\s*(?:[-*+•]|\d+\.)\s+", "", line)
        for sub in _split_cell_lines(body_raw):
            clean = _strip_md_inline(sub)
            if not clean or _is_danbooru_tag_text(clean):
                continue
            m_sfx = _SFX_BRACKET_RE.match(clean)
            if m_sfx:
                sfx_txt = _strip_outer_quotes(m_sfx.group(1).strip())
                if sfx_txt:
                    current_shot["dialogue_lines"].append(f"__SFX__:{sfx_txt}")
                continue
            if _SKIP_BRACKET_RE.match(clean):
                continue
            m_beat = _BEAT_HEADER_RE.match(clean)
            if m_beat:
                inner = m_beat.group(1).strip()
                if _is_caption_narration_bracket(sub, inner):
                    current_shot["dialogue_lines"].append(f"__CAPTION__:{inner}")
                elif not current_shot["beat_title"]:
                    current_shot["beat_title"] = inner
                continue
            m_sp = _SPEAKER_RE.match(clean)
            if m_sp:
                label = m_sp.group(1).strip()
                val = m_sp.group(3).strip()
                if label.lower() in _SFX_SPEAKERS:
                    if val and not _is_danbooru_tag_text(val):
                        current_shot["dialogue_lines"].append(f"__SFX__:{_strip_outer_quotes(val)}")
                    continue
                if label in _NARRATION_SPEAKERS:
                    if val and not _is_danbooru_tag_text(val):
                        current_shot["dialogue_lines"].append(f"__CAPTION__:{_strip_outer_quotes(val)}")
                    continue
                if _DIALOGUE_FIELD_RE.match(label):
                    # 字段前缀如「台词：伊莉雅："..."」，剥离外层标签继续收
                    if val and not _is_danbooru_tag_text(val):
                        current_shot["dialogue_lines"].append(val)
                    continue
                if _is_valid_speaker(label):
                    current_shot["dialogue_lines"].append(clean)
                continue
            if _PURE_INNER_RE.match(clean) or any(clean.startswith(lq) for lq, _ in _QUOTE_PAIRS):
                current_shot["dialogue_lines"].append(clean)

    # 只保留至少有一条有效台词的分块，避免误把目录标题当成空分镜
    return [sh for sh in shots if sh["dialogue_lines"]]


def parse_script_local(raw_text: str, default_font: str = "", default_size: int = 36) -> dict[str, Any]:
    """本地解析分镜表/剧本文档，返回结构化 shots / items / roles。"""
    sz = max(12, min(200, int(default_size or 36)))
    lines = raw_text.replace("\r\n", "\n").replace("\r", "\n").split("\n")

    # 阶段 1：结构化分镜表（Markdown 管道表 + TSV）
    shots = _extract_table_shots(lines)

    # 阶段 2：标题分块式分镜（### #001 ...）
    if not shots:
        shots = _extract_block_shots(lines)

    # 第二遍：统计主角/角色频次，方便无主心理独白自动归属
    speaker_counter: Counter[str] = Counter()
    for sh in shots:
        for dl in sh["dialogue_lines"]:
            if dl.startswith("__CAPTION__:") or dl.startswith("__SFX__:"):
                continue
            m_sub = _SUBNUM_RE.match(dl)
            body = m_sub.group(2).strip() if m_sub else dl
            m_sp = _SPEAKER_RE.match(body)
            if (
                m_sp
                and _is_valid_speaker(m_sp.group(1))
                and m_sp.group(1).strip() not in _NARRATION_SPEAKERS
                and m_sp.group(1).strip().lower() not in _SFX_SPEAKERS
            ):
                speaker_counter[m_sp.group(1).strip()] += 1

    total_mentions = sum(speaker_counter.values())
    ordered_speakers = [name for name, _ in speaker_counter.most_common()]
    default_protagonist = ordered_speakers[0] if ordered_speakers else "角色A"
    dominant_protag = bool(
        ordered_speakers and total_mentions > 0
        and (speaker_counter[default_protagonist] / total_mentions) >= 0.50
    )

    roles = build_default_roles(ordered_speakers or ["角色A", "角色B"], default_font=default_font, default_size=sz)
    name_to_role_id = {r["name"]: r["id"] for r in roles if not r.get("is_narration")}

    def ensure_role(name: str) -> str:
        name = name.strip() or default_protagonist
        if name in name_to_role_id:
            return name_to_role_id[name]
        idx = sum(1 for r in roles if not r.get("is_narration"))
        pal = ROLE_PALETTE[idx % len(ROLE_PALETTE)]
        rid = f"role_{idx + 1}"
        roles.insert(
            len(roles) - 1,
            {
                "id": rid,
                "name": name,
                "is_narration": False,
                "color": pal["color"],
                "stroke": pal["stroke"],
                "stroke_color": pal["stroke_color"],
                "font": default_font,
                "size": sz,
                "align": "center",
                "bg_enabled": pal["bg_enabled"],
                "bg_color": "#0F172A",
                "bg_opacity": 0.72,
            },
        )
        name_to_role_id[name] = rid
        return rid

    # 第三遍：生成结构化 items（每条对应一个候选字框）
    items: list[dict[str, Any]] = []
    prev_scene_key = ""
    prev_clock_min = -1
    prev_act = ""

    for sh in shots:
        base_shot = sh["shot_start"]
        is_act_first = bool(sh["act"] and sh["act"] != prev_act)
        if sh["act"]:
            prev_act = sh["act"]

        has_explicit_caption = any(
            dl.startswith("__CAPTION__:")
            or ((_SPEAKER_RE.match(dl) is not None) and _SPEAKER_RE.match(dl).group(1).strip() in _NARRATION_SPEAKERS)
            for dl in sh["dialogue_lines"]
        )

        # 1. 自动建议「背景 / 时间」转场条（若本镜已有显式画面补充旁白则不重复插自动关键词）
        nar_text, nar_enabled, prev_scene_key, prev_clock_min = _suggest_narration(
            sh["scene"], sh.get("beat_title", ""), sh["act"], prev_scene_key, prev_clock_min, is_act_first
        )
        if nar_text and not has_explicit_caption:
            items.append({
                "id": uuid.uuid4().hex[:10],
                "shot_num": base_shot,
                "image_index": max(0, base_shot - 1),
                "role_id": NARRATION_ROLE_ID,
                "role_name": "背景 / 时间",
                "kind": "narration",
                "is_inner": False,
                "raw_text": nar_text,
                "polished_text": "",
                "use_polished": False,
                "enabled": nar_enabled,
                "scene_hint": sh["scene"][:80],
                "needs_check": False,
            })

        last_speaker_in_shot = ""
        speakers_in_shot: list[str] = []

        for dl in sh["dialogue_lines"]:
            target_shot = base_shot
            if dl.startswith("__CAPTION__:"):
                cap_txt = dl[len("__CAPTION__:"):].strip()
                if cap_txt:
                    items.append({
                        "id": uuid.uuid4().hex[:10],
                        "shot_num": target_shot,
                        "image_index": max(0, target_shot - 1),
                        "role_id": NARRATION_ROLE_ID,
                        "role_name": "背景 / 时间",
                        "kind": "narration",
                        "is_inner": False,
                        "raw_text": cap_txt,
                        "polished_text": "",
                        "use_polished": False,
                        "enabled": True,
                        "scene_hint": sh["scene"][:80],
                        "needs_check": False,
                    })
                continue

            if dl.startswith("__SFX__:"):
                sfx_txt = dl[len("__SFX__:"):].strip()
                if sfx_txt:
                    rid = ensure_role(SFX_ROLE_NAME)
                    items.append({
                        "id": uuid.uuid4().hex[:10],
                        "shot_num": target_shot,
                        "image_index": max(0, target_shot - 1),
                        "role_id": rid,
                        "role_name": SFX_ROLE_NAME,
                        "kind": "dialogue",
                        "is_inner": False,
                        "raw_text": sfx_txt,
                        "polished_text": "",
                        "use_polished": False,
                        "enabled": True,
                        "scene_hint": sh["scene"][:80],
                        "needs_check": False,
                    })
                continue

            body = _strip_md_inline(dl)
            if not body or _is_danbooru_tag_text(body):
                continue
            m_sfx = _SFX_BRACKET_RE.match(body)
            if m_sfx:
                sfx_txt = _strip_outer_quotes(m_sfx.group(1).strip())
                if sfx_txt:
                    rid = ensure_role(SFX_ROLE_NAME)
                    items.append({
                        "id": uuid.uuid4().hex[:10],
                        "shot_num": target_shot,
                        "image_index": max(0, target_shot - 1),
                        "role_id": rid,
                        "role_name": SFX_ROLE_NAME,
                        "kind": "dialogue",
                        "is_inner": False,
                        "raw_text": sfx_txt,
                        "polished_text": "",
                        "use_polished": False,
                        "enabled": True,
                        "scene_hint": sh["scene"][:80],
                        "needs_check": False,
                    })
                continue
            if _SKIP_BRACKET_RE.match(body):
                continue

            # 处理合并镜里的单镜编号，例如 "32：「……」"
            m_sub = _SUBNUM_RE.match(body)
            if m_sub:
                sub_n = int(m_sub.group(1))
                if sh["shot_start"] <= sub_n <= sh["shot_end"]:
                    target_shot = sub_n
                    body = m_sub.group(2).strip()

            # 尝试匹配 "角色名（神态）：内容"
            m_sp = _SPEAKER_RE.match(body)
            if m_sp and m_sp.group(1).strip().lower() in _SFX_SPEAKERS:
                sfx_txt = _strip_outer_quotes(m_sp.group(3).strip())
                if sfx_txt:
                    rid = ensure_role(SFX_ROLE_NAME)
                    items.append({
                        "id": uuid.uuid4().hex[:10],
                        "shot_num": target_shot,
                        "image_index": max(0, target_shot - 1),
                        "role_id": rid,
                        "role_name": SFX_ROLE_NAME,
                        "kind": "dialogue",
                        "is_inner": False,
                        "raw_text": sfx_txt,
                        "polished_text": "",
                        "use_polished": False,
                        "enabled": True,
                        "scene_hint": sh["scene"][:80],
                        "needs_check": False,
                    })
                continue
            if m_sp and m_sp.group(1).strip() in _NARRATION_SPEAKERS:
                cap_txt = _strip_outer_quotes(m_sp.group(3).strip())
                if cap_txt:
                    items.append({
                        "id": uuid.uuid4().hex[:10],
                        "shot_num": target_shot,
                        "image_index": max(0, target_shot - 1),
                        "role_id": NARRATION_ROLE_ID,
                        "role_name": "背景 / 时间",
                        "kind": "narration",
                        "is_inner": False,
                        "raw_text": cap_txt,
                        "polished_text": "",
                        "use_polished": False,
                        "enabled": True,
                        "scene_hint": sh["scene"][:80],
                        "needs_check": False,
                    })
                continue

            if m_sp and _is_valid_speaker(m_sp.group(1)):
                sp_name = m_sp.group(1).strip()
                content = m_sp.group(3).strip()
                last_speaker_in_shot = sp_name
                speakers_in_shot.append(sp_name)
                rid = ensure_role(sp_name)
                chunks = _extract_dialogue_and_inner(content)
                for txt, is_inner in chunks:
                    items.append({
                        "id": uuid.uuid4().hex[:10],
                        "shot_num": target_shot,
                        "image_index": max(0, target_shot - 1),
                        "role_id": rid,
                        "role_name": sp_name,
                        "kind": "inner" if is_inner else "dialogue",
                        "is_inner": is_inner,
                        "raw_text": txt,
                        "polished_text": "",
                        "use_polished": False,
                        "enabled": True,
                        "scene_hint": sh["scene"][:80],
                        "needs_check": False,
                    })
                continue

            # 独立心理独白行：（……）
            m_inner = _PURE_INNER_RE.match(body)
            if m_inner:
                inner_content = m_inner.group(1).strip()
                inferred_sp = ""
                m_named = re.match(
                    r"^([^\s：:]{1,10})(?:在旁|一边|小声|心里|内心|暗自|低声)?[^：:]{0,14}[：:]\s*(.+)$",
                    inner_content,
                )
                if m_named:
                    cand = m_named.group(1).strip()
                    for known in name_to_role_id:
                        if cand.startswith(known) or known.startswith(cand):
                            inferred_sp = known
                            inner_content = m_named.group(2).strip()
                            break

                needs_check = False
                if not inferred_sp:
                    if default_protagonist in speakers_in_shot:
                        inferred_sp = default_protagonist
                        needs_check = len(set(speakers_in_shot)) > 1
                    elif dominant_protag:
                        # 女本位/单主角视角下，无主内心独白默认归属绝对主角
                        inferred_sp = default_protagonist
                        needs_check = bool(speakers_in_shot)
                    elif last_speaker_in_shot:
                        inferred_sp = last_speaker_in_shot
                    else:
                        inferred_sp = default_protagonist

                rid = ensure_role(inferred_sp)
                items.append({
                    "id": uuid.uuid4().hex[:10],
                    "shot_num": target_shot,
                    "image_index": max(0, target_shot - 1),
                    "role_id": rid,
                    "role_name": inferred_sp,
                    "kind": "inner",
                    "is_inner": True,
                    "raw_text": f"（{inner_content}）",
                    "polished_text": "",
                    "use_polished": False,
                    "enabled": True,
                    "scene_hint": sh["scene"][:80],
                    "needs_check": needs_check,
                })
                continue

            # 无明确说话人的普通引文（例如合并镜里 32：「台词」）
            chunks = _extract_dialogue_and_inner(body)
            if chunks:
                inferred_sp = last_speaker_in_shot or default_protagonist
                rid = ensure_role(inferred_sp)
                for txt, is_inner in chunks:
                    items.append({
                        "id": uuid.uuid4().hex[:10],
                        "shot_num": target_shot,
                        "image_index": max(0, target_shot - 1),
                        "role_id": rid,
                        "role_name": inferred_sp,
                        "kind": "inner" if is_inner else "dialogue",
                        "is_inner": is_inner,
                        "raw_text": txt,
                        "polished_text": "",
                        "use_polished": False,
                        "enabled": True,
                        "scene_hint": sh["scene"][:80],
                        "needs_check": True,
                    })

    # 阶段 3 抗污染自由剧本兜底（纯对话剧本无任何镜号时启用）
    if not shots:
        shot_idx = 1
        in_code_fence = False
        last_free_sp = default_protagonist
        for raw_line in lines:
            line = raw_line.strip()
            if line.startswith("```"):
                in_code_fence = not in_code_fence
                continue
            if (
                in_code_fence
                or not line
                or line.startswith(("#", ">", "|"))
                or _is_horizontal_rule(line)
                or _is_md_separator_row(line)
            ):
                continue
            is_bullet = bool(re.match(r"^\s*(?:[-*+•]|\d+\.)\s+", raw_line))
            clean = _strip_md_inline(re.sub(r"^\s*(?:[-*+•]|\d+\.)\s+", "", line))
            if not clean or _is_danbooru_tag_text(clean):
                continue
            m_sfx = _SFX_BRACKET_RE.match(clean)
            if m_sfx:
                sfx_txt = _strip_outer_quotes(m_sfx.group(1).strip())
                if sfx_txt:
                    rid = ensure_role(SFX_ROLE_NAME)
                    items.append({
                        "id": uuid.uuid4().hex[:10],
                        "shot_num": shot_idx,
                        "image_index": shot_idx - 1,
                        "role_id": rid,
                        "role_name": SFX_ROLE_NAME,
                        "kind": "dialogue",
                        "is_inner": False,
                        "raw_text": sfx_txt,
                        "polished_text": "",
                        "use_polished": False,
                        "enabled": True,
                        "scene_hint": "",
                        "needs_check": False,
                    })
                    shot_idx += 1
                continue
            if _SKIP_BRACKET_RE.match(clean):
                continue
            m_beat = _BEAT_HEADER_RE.match(clean)
            if m_beat:
                inner = m_beat.group(1).strip()
                if _is_caption_narration_bracket(line, inner):
                    items.append({
                        "id": uuid.uuid4().hex[:10],
                        "shot_num": shot_idx,
                        "image_index": shot_idx - 1,
                        "role_id": NARRATION_ROLE_ID,
                        "role_name": "背景 / 时间",
                        "kind": "narration",
                        "is_inner": False,
                        "raw_text": inner,
                        "polished_text": "",
                        "use_polished": False,
                        "enabled": True,
                        "scene_hint": "",
                        "needs_check": False,
                    })
                    shot_idx += 1
                continue

            m_sp = _SPEAKER_RE.match(clean)
            if m_sp and m_sp.group(1).strip().lower() in _SFX_SPEAKERS:
                sfx_txt = _strip_outer_quotes(m_sp.group(3).strip())
                if sfx_txt:
                    rid = ensure_role(SFX_ROLE_NAME)
                    items.append({
                        "id": uuid.uuid4().hex[:10],
                        "shot_num": shot_idx,
                        "image_index": shot_idx - 1,
                        "role_id": rid,
                        "role_name": SFX_ROLE_NAME,
                        "kind": "dialogue",
                        "is_inner": False,
                        "raw_text": sfx_txt,
                        "polished_text": "",
                        "use_polished": False,
                        "enabled": True,
                        "scene_hint": "",
                        "needs_check": False,
                    })
                    shot_idx += 1
                continue
            if m_sp and m_sp.group(1).strip() in _NARRATION_SPEAKERS:
                cap_txt = _strip_outer_quotes(m_sp.group(3).strip())
                if cap_txt:
                    items.append({
                        "id": uuid.uuid4().hex[:10],
                        "shot_num": shot_idx,
                        "image_index": shot_idx - 1,
                        "role_id": NARRATION_ROLE_ID,
                        "role_name": "背景 / 时间",
                        "kind": "narration",
                        "is_inner": False,
                        "raw_text": cap_txt,
                        "polished_text": "",
                        "use_polished": False,
                        "enabled": True,
                        "scene_hint": "",
                        "needs_check": False,
                    })
                    shot_idx += 1
                continue
            if m_sp and _is_valid_speaker(m_sp.group(1)):
                sp_name = m_sp.group(1).strip()
                content = m_sp.group(3).strip()
                # 列表项仅在内容含引号或括号时才视为对话，防止把设定大纲误吃进来
                has_quote_or_inner = any(lq in content for lq, _ in _QUOTE_PAIRS) or bool(_PURE_INNER_RE.match(content))
                if is_bullet and not has_quote_or_inner:
                    continue
                last_free_sp = sp_name
                rid = ensure_role(sp_name)
                for txt, is_inner in _extract_dialogue_and_inner(content):
                    items.append({
                        "id": uuid.uuid4().hex[:10],
                        "shot_num": shot_idx,
                        "image_index": shot_idx - 1,
                        "role_id": rid,
                        "role_name": sp_name,
                        "kind": "inner" if is_inner else "dialogue",
                        "is_inner": is_inner,
                        "raw_text": txt,
                        "polished_text": "",
                        "use_polished": False,
                        "enabled": True,
                        "scene_hint": "",
                        "needs_check": False,
                    })
                shot_idx += 1
            elif _PURE_INNER_RE.match(clean) and not is_bullet:
                rid = ensure_role(last_free_sp)
                items.append({
                    "id": uuid.uuid4().hex[:10],
                    "shot_num": shot_idx,
                    "image_index": shot_idx - 1,
                    "role_id": rid,
                    "role_name": last_free_sp,
                    "kind": "inner",
                    "is_inner": True,
                    "raw_text": f"（{_PURE_INNER_RE.match(clean).group(1).strip()}）",
                    "polished_text": "",
                    "use_polished": False,
                    "enabled": True,
                    "scene_hint": "",
                    "needs_check": False,
                })
                shot_idx += 1

    return {
        "shots_count": len(shots),
        "roles": roles,
        "items": items,
    }


# ---------------------------------------------------------------- DeepSeek / OpenAI 兼容 AI 增强

def _extract_json_payload(text: str) -> Any:
    """稳健提取模型返回的 JSON（容忍 markdown 代码块包裹）。"""
    s = text.strip()
    if s.startswith("```"):
        s = re.sub(r"^```(?:json)?\s*", "", s)
        s = re.sub(r"\s*```$", "", s)
    try:
        return json.loads(s)
    except json.JSONDecodeError:
        m = re.search(r"(\{[\s\S]*\}|\[[\s\S]*\])", s)
        if m:
            return json.loads(m.group(1))
        raise


def enhance_items_with_llm(
    items: list[dict[str, Any]],
    roles: list[dict[str, Any]],
    api_base: str,
    api_key: str,
    model: str = "deepseek-chat",
    polish_strength: str = "light",
    fix_roles: bool = True,
    add_narration: bool = False,
    batch_size: int = 20,
    progress_cb: Callable[[int, int, str], None] | None = None,
) -> dict[str, Any]:
    """分批调用 DeepSeek / OpenAI 兼容 API 对已提取台词做角色核对 + 有限度口语润色。"""
    if not api_key or not api_key.strip():
        raise ValueError("请先在「API 设置」中填写 API Key")
    base = (api_base or "https://api.deepseek.com/v1").rstrip("/")
    url = f"{base}/chat/completions"

    role_names = [r["name"] for r in roles if not r.get("is_narration")]
    role_name_to_id = {r["name"]: r["id"] for r in roles if not r.get("is_narration")}

    strength_desc = {
        "none": "完全不要改写台词原文，polished_text 与原文保持一致，只做角色核对与去除误混入的舞台动作提示。",
        "light": "仅做轻度润色：保持原意、人设、情绪和口癖不变，只把生硬、机翻感、书面感或不通顺的句子改得更像自然漫画口语，剔除误混入的动作提示，不要大幅扩写或删减核心意思。",
        "medium": "适度口语润色：保留核心情节与人设特征，把平淡或拗口的对话润色得更生动、更有二次元活人感和情绪张力，字数与原句相近。",
    }.get(polish_strength, "仅做轻度自然口语润色，保留原意和人设。")

    sys_prompt = (
        "你是专业的二次元漫画/图包嵌字台词校对助手。请根据输入的一批镜号与待嵌字条目，完成以下任务：\n"
        f"1. 角色核对：已知主要角色列表为 {json.dumps(role_names, ensure_ascii=False)}，另有旁白/转场角色「背景 / 时间」。"
        + ("请结合上下文与 scene_hint 校验每条台词（尤其是括号心理独白）的说话角色 role_name；若发现归属错误请纠正。" if fix_roles else "请保持原 role_name 不变。")
        + "\n"
        f"2. 台词润色：{strength_desc}\n"
        "3. 格式纪律：\n"
        "   - 心理独白（is_inner=true）必须保留外层中文全角括号（……），且 role_name 为对应的思考角色；\n"
        "   - 绝对不要把舞台神态/动作描写（如“皱眉说”“神情平静”）放进 polished_text；\n"
        "   - 若原句里明显有乱码问号“?”代表爱心符号，可视语境恢复为“♥”或保留原标点；\n"
        "   - 若某条目纯属误抽取的非对话废话，可标记 drop=true。\n"
        "请严格返回 JSON 对象，不要输出任何额外解释：\n"
        '{"updates": [{"id": "原条目id", "role_name": "角色名", "polished_text": "润色后的台词", "drop": false}]}'
    )

    total = len(items)
    if total == 0:
        return {"updated": 0, "errors": []}

    updated_count = 0
    errors: list[str] = []
    items_by_id = {it["id"]: it for it in items}

    headers = {
        "Authorization": f"Bearer {api_key.strip()}",
        "Content-Type": "application/json",
    }

    chunks = [items[i:i + batch_size] for i in range(0, total, batch_size)]
    for idx, chunk in enumerate(chunks, 1):
        if progress_cb:
            progress_cb(idx - 1, len(chunks), f"正在请求 AI 处理第 {idx}/{len(chunks)} 批（共 {total} 条）...")

        payload_items = [
            {
                "id": it["id"],
                "shot_num": it["shot_num"],
                "role_name": it["role_name"],
                "is_inner": bool(it.get("is_inner")),
                "kind": it.get("kind", "dialogue"),
                "scene_hint": it.get("scene_hint", ""),
                "raw_text": it["raw_text"],
            }
            for it in chunk
        ]

        body = {
            "model": model or "deepseek-chat",
            "temperature": 0.35,
            "messages": [
                {"role": "system", "content": sys_prompt},
                {"role": "user", "content": json.dumps({"items": payload_items}, ensure_ascii=False)},
            ],
        }
        try:
            resp = requests.post(url, headers=headers, json={**body, "response_format": {"type": "json_object"}}, timeout=90)
            if resp.status_code == 400:
                resp = requests.post(url, headers=headers, json=body, timeout=90)
            resp.raise_for_status()
            data = resp.json()
            content = data["choices"][0]["message"]["content"]
            parsed = _extract_json_payload(content)
            updates = parsed.get("updates", []) if isinstance(parsed, dict) else parsed
            for u in updates:
                if not isinstance(u, dict):
                    continue
                iid = u.get("id")
                target = items_by_id.get(iid)
                if not target:
                    continue
                p_txt = str(u.get("polished_text", "")).strip()
                if p_txt:
                    target["polished_text"] = p_txt
                    if polish_strength != "none" and p_txt != target["raw_text"]:
                        target["use_polished"] = True
                if fix_roles and u.get("role_name"):
                    rn = str(u["role_name"]).strip()
                    if rn == "背景 / 时间":
                        target["role_id"] = NARRATION_ROLE_ID
                        target["role_name"] = "背景 / 时间"
                        target["kind"] = "narration"
                    elif rn in role_name_to_id:
                        target["role_id"] = role_name_to_id[rn]
                        target["role_name"] = rn
                if u.get("drop") is True:
                    target["enabled"] = False
                target["needs_check"] = False
                updated_count += 1
        except Exception as exc:
            errors.append(f"第 {idx} 批失败: {type(exc).__name__}: {exc}")

    if progress_cb:
        progress_cb(len(chunks), len(chunks), f"AI 处理完成：更新 {updated_count} 条")

    return {"updated": updated_count, "errors": errors}
