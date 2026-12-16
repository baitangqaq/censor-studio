"""分镜/剧本文档解析与 DeepSeek(OpenAI兼容) AI 增强润色引擎。

支持：
1. 本地高精度解析：适配 TSV / Markdown 分镜表（如 #001、#031–#035 合并镜、跨行对话、
   「角色（神态）：「台词」」剔除神态括号、独立行（心理独白）自动归属同角色、转场时间地点建议）
2. DeepSeek / OpenAI 兼容 API 增强：角色归属校验、去舞台描写、有限度自然口语润色（保留原文/润色对照）、
   关键背景/时间转场建议，支持分批处理 200+ 镜长文档与实时进度汇报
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

# 正则模式
_SHOT_LINE_RE = re.compile(r"^\s*#?(\d{1,4})(?:\s*[–—\-~至]\s*#?(\d{1,4}))?\s*\t(.+)$")
_MD_ROW_RE = re.compile(r"^\s*\|?\s*#?(\d{1,4})(?:\s*[–—\-~至]\s*#?(\d{1,4}))?\s*\|(.+)$")
_ACT_RE = re.compile(r"^\s*(第[一二三四五六七八九十0-9]+[幕章回节][：:\s].*|^\d+[A-Z]\.\s*.+)$")
_HEADER_RE = re.compile(r"^\s*(镜号|编号|页码|序号)\s*[\t|]")

# 合并镜子编号：如 32：「台词」
_SUBNUM_RE = re.compile(r"^\s*#?(\d{1,4})\s*[：:]\s*(.+)$")

# 角色说话行：角色名（可选神态动作）：台词内容
_SPEAKER_RE = re.compile(
    r"^\s*([^\s：:「『\"“”（）()]{1,16})(?:\s*[（(]([^）)]{1,45})[）)])?\s*[：:]\s*(.+)$"
)

# 独立心理独白行：（……）
_PURE_INNER_RE = re.compile(r"^\s*[（(](.+)[）)]\s*$")

# 引号包裹对话
_QUOTE_PAIRS = [
    ("「", "」"),
    ("『", "』"),
    ("“", "”"),
    ('"', '"'),
]

_TIME_PLACE_HINTS = (
    "次日", "第二天", "翌晨", "清晨", "早晨", "早上", "上午", "午休", "中午",
    "下午", "傍晚", "黄昏", "放学后", "当晚", "夜晚", "深夜", "夜里", "几分钟后",
    "几十秒后", "片刻后", "不久后", "回到家", "校门口", "酒吧", "教室", "走廊",
    "厕所", "洗手间", "天台", "公寓", "卧室", "浴室", "玄关", "上学路上", "回家路",
    "废弃工厂", "社团教室", "出租屋",
)

# 不太可能是角色名的词（防止把“注”“低声”误判为角色）
_INVALID_SPEAKERS = {"注", "备注", "低声", "小声", "旁白提示", "提示", "说明", "画面", "镜头"}


def _strip_outer_quotes(s: str) -> str:
    s = s.strip()
    for lq, rq in _QUOTE_PAIRS:
        if len(s) >= 2 and s.startswith(lq) and s.endswith(rq):
            return s[len(lq):-len(rq)].strip()
    return s


def _extract_dialogue_and_inner(content: str) -> list[tuple[str, bool]]:
    """把一条说话内容拆分成 [(文本, is_inner), ...]。

    例子：
    - '"喂喂~" （反正我是男生）' -> [('喂喂~', False), ('（反正我是男生）', True)]
    - '「……处理完了。」' -> [('……处理完了。', False)]
    - '（……糟糕……）' -> [('（……糟糕……）', True)]
    - '「唔嗯……（怎么还没完……）」' -> [('唔嗯……（怎么还没完……）', False)]（保留整体自然句）
    """
    text = content.strip()
    if not text:
        return []

    # 1. 整体就是心理独白括号
    m_inner = _PURE_INNER_RE.match(text)
    if m_inner:
        inner_body = m_inner.group(1).strip()
        # 如果里面形如 "桌下死死捂住嘴：唔唔唔"，去掉动作前缀
        if "：" in inner_body or ":" in inner_body:
            parts = re.split(r"[：:]", inner_body, maxsplit=1)
            if len(parts[0]) <= 18 and parts[1].strip():
                inner_body = parts[1].strip()
        return [(f"（{inner_body}）", True)]

    # 2. 引号对话 + 尾部独立心理独白，例如： "台词" （内心） 或 「台词」（内心）
    for lq, rq in _QUOTE_PAIRS:
        if text.startswith(lq):
            end_idx = text.find(rq, len(lq))
            if end_idx != -1:
                spoken = text[len(lq):end_idx].strip()
                rest = text[end_idx + len(rq):].strip()
                out: list[tuple[str, bool]] = []
                if spoken:
                    # 去除形如 "低声：xxx" / "（动作：xxx）" 前缀
                    m_sub = re.match(r"^(?:低声|小声|轻声)[：:]\s*(.+)$", spoken)
                    if m_sub:
                        spoken = m_sub.group(1).strip()
                    m_act = re.match(r"^[（(][^）)]{2,24}[：:]\s*([^）)]+)[）)]$", spoken)
                    if m_act:
                        spoken = m_act.group(1).strip()
                    out.append((spoken, False))
                if rest:
                    m_tail = _PURE_INNER_RE.match(rest)
                    if m_tail:
                        out.append((f"（{m_tail.group(1).strip()}）", True))
                    else:
                        out.append((_strip_outer_quotes(rest), False))
                return out

    # 3. 兜底：无引号普通台词
    return [(_strip_outer_quotes(text), False)]


def _suggest_narration(scene_text: str, act_title: str, prev_scene_key: str) -> tuple[str | None, str]:
    """从场景/镜头列中提取简洁的时间/背景转场短句（若发生明显转场）。"""
    clean = re.sub(r"[·•\-—/]+", " ", scene_text).strip()
    matched = [kw for kw in _TIME_PLACE_HINTS if kw in clean]
    if not matched:
        return None, prev_scene_key

    # 提取去重后的关键时间/地点短语
    key_tokens: list[str] = []
    for kw in matched:
        if not any(kw in existing for existing in key_tokens):
            key_tokens.append(kw)
        if len(key_tokens) >= 2:
            break

    scene_key = " · ".join(key_tokens)
    if scene_key == prev_scene_key:
        return None, prev_scene_key
    return scene_key, scene_key


def _make_role_id(name: str, existing: dict[str, dict]) -> str:
    for rid, info in existing.items():
        if info["name"] == name:
            return rid
    idx = sum(1 for r in existing.values() if not r.get("is_narration"))
    return f"role_{idx + 1}"


def build_default_roles(role_names: list[str], default_font: str = "") -> list[dict[str, Any]]:
    """为角色列表生成高辨识度默认样式 + 固定的背景/时间第三色槽。"""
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
            "size": 36,
            "align": "center",
            "bg_enabled": pal["bg_enabled"],
            "bg_color": "#0F172A",
            "bg_opacity": 0.72,
        })

    nar = dict(DEFAULT_NARRATION_STYLE)
    nar["font"] = default_font
    roles.append(nar)
    return roles


def parse_script_local(raw_text: str, default_font: str = "") -> dict[str, Any]:
    """本地解析分镜表/剧本文档，返回结构化 shots / items / roles。"""
    lines = raw_text.replace("\r\n", "\n").replace("\r", "\n").split("\n")

    shots: list[dict[str, Any]] = []
    current_shot: dict[str, Any] | None = None
    current_act = ""

    for raw_line in lines:
        line = raw_line.strip()
        if not line:
            continue
        if _HEADER_RE.match(line):
            continue
        if _ACT_RE.match(line) and "\t" not in raw_line and not line.startswith("#"):
            current_act = line
            current_shot = None
            continue
        if line.startswith("(注：") or line.startswith("（注："):
            current_shot = None
            continue

        # 匹配 TSV 分镜行
        m_tsv = _SHOT_LINE_RE.match(raw_line)
        m_md = None if m_tsv else _MD_ROW_RE.match(raw_line)

        if m_tsv or m_md:
            m = m_tsv or m_md
            s_start = int(m.group(1))
            s_end = int(m.group(2)) if m.group(2) else s_start
            rest = m.group(3)
            if m_tsv:
                cols = [c.strip() for c in rest.split("\t")]
            else:
                cols = [c.strip() for c in rest.strip("|").split("|")]

            # 对话通常在最后一列，场景/构图在前面的列
            dialogue_col = cols[-1] if cols else ""
            scene_col = " · ".join(c for c in cols[:-1] if c)
            current_shot = {
                "shot_start": s_start,
                "shot_end": s_end,
                "act": current_act,
                "scene": scene_col,
                "dialogue_lines": [dialogue_col] if dialogue_col else [],
            }
            shots.append(current_shot)
            continue

        # 跨行延续：如果当前处于某个镜号，并且这行像对话/心理独白，追加到该镜号
        if current_shot is not None:
            if (
                _SPEAKER_RE.match(line)
                or _PURE_INNER_RE.match(line)
                or _SUBNUM_RE.match(line)
                or any(line.startswith(lq) for lq, _ in _QUOTE_PAIRS)
            ):
                current_shot["dialogue_lines"].append(line)

    # 第二遍：统计主角/角色频次，方便无主心理独白自动归属
    speaker_counter: Counter[str] = Counter()
    for sh in shots:
        for dl in sh["dialogue_lines"]:
            m_sub = _SUBNUM_RE.match(dl)
            body = m_sub.group(2).strip() if m_sub else dl
            m_sp = _SPEAKER_RE.match(body)
            if m_sp:
                sp = m_sp.group(1).strip()
                if sp not in _INVALID_SPEAKERS:
                    speaker_counter[sp] += 1

    # 按出现频次排序角色（主角/核心人物通常频次最高）
    ordered_speakers = [name for name, _ in speaker_counter.most_common()]
    # 尝试找出主视角角色（如果独立心理独白很多，往往属于出现最多的主角）
    default_protagonist = ordered_speakers[0] if ordered_speakers else "角色A"

    roles = build_default_roles(ordered_speakers or ["角色A", "角色B"], default_font=default_font)
    name_to_role_id = {r["name"]: r["id"] for r in roles if not r.get("is_narration")}

    def ensure_role(name: str) -> str:
        name = name.strip() or default_protagonist
        if name in name_to_role_id:
            return name_to_role_id[name]
        idx = sum(1 for r in roles if not r.get("is_narration"))
        pal = ROLE_PALETTE[idx % len(ROLE_PALETTE)]
        rid = f"role_{idx + 1}"
        # 插在 narration 前面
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
                "size": 36,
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
    prev_act = ""

    for sh in shots:
        base_shot = sh["shot_start"]
        is_act_first = bool(sh["act"] and sh["act"] != prev_act)
        if sh["act"]:
            prev_act = sh["act"]

        # 1. 自动建议「背景 / 时间」转场条
        nar_text, prev_scene_key = _suggest_narration(sh["scene"], sh["act"], prev_scene_key)
        if nar_text:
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
                "enabled": is_act_first,  # 换幕首镜默认勾选，普通小转场默认作为可选建议供勾
                "scene_hint": sh["scene"][:80],
                "needs_check": False,
            })

        last_speaker_in_shot = ""
        speakers_in_shot: list[str] = []

        for dl in sh["dialogue_lines"]:
            target_shot = base_shot
            body = dl.strip()

            # 处理合并镜里的单镜编号，例如 "32：「……」"
            m_sub = _SUBNUM_RE.match(body)
            if m_sub:
                sub_n = int(m_sub.group(1))
                if sh["shot_start"] <= sub_n <= sh["shot_end"]:
                    target_shot = sub_n
                    body = m_sub.group(2).strip()

            # 尝试匹配 "角色名（神态）：内容"
            m_sp = _SPEAKER_RE.match(body)
            if m_sp and m_sp.group(1).strip() not in _INVALID_SPEAKERS:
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
                # 检查括号开头是不是 "瑞希在旁舔着嘴唇：哇哦..."
                m_named = re.match(r"^([^\s：:]{1,10})(?:在旁|一边|小声|心里|内心|暗自|低声)?[^：:]{0,14}[：:]\s*(.+)$", inner_content)
                if m_named:
                    cand = m_named.group(1).strip()
                    for known in name_to_role_id:
                        if cand.startswith(known) or known.startswith(cand):
                            inferred_sp = known
                            inner_content = m_named.group(2).strip()
                            break

                if not inferred_sp:
                    # 如果本镜里主角说过话，独立心理独白通常属于主角（比如黑人骂完后瑞希的内心独白）
                    if default_protagonist in speakers_in_shot:
                        inferred_sp = default_protagonist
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
                    "needs_check": len(set(speakers_in_shot)) > 1,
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

    # 若没有任何镜号（比如用户导入的是纯自由剧本而非分镜表），提供友好逐行解析兜底
    if not shots:
        shot_idx = 1
        for raw_line in lines:
            line = raw_line.strip()
            if not line:
                continue
            m_sp = _SPEAKER_RE.match(line)
            if m_sp and m_sp.group(1).strip() not in _INVALID_SPEAKERS:
                sp_name = m_sp.group(1).strip()
                rid = ensure_role(sp_name)
                for txt, is_inner in _extract_dialogue_and_inner(m_sp.group(3)):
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
        # 尝试抓取最外层 [] 或 {}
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
        # 支持 JSON mode 的模型尽量请求 json_object，失败时回退普通模式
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
