/* Censor Studio 手机全屏 PWA 纯前端离线核心引擎（零外部依赖，iOS / Android 全兼容） */
window.CSEngine = (() => {
  "use strict";

  const NARRATION_ROLE_ID = "__narration__";

  const ROLE_PALETTE = [
    { color: "#FF3B7F", stroke: true, stroke_color: "#FFFFFF", bg_enabled: false },
    { color: "#2563EB", stroke: true, stroke_color: "#FFFFFF", bg_enabled: false },
    { color: "#EA580C", stroke: true, stroke_color: "#FFFFFF", bg_enabled: false },
    { color: "#059669", stroke: true, stroke_color: "#FFFFFF", bg_enabled: false },
    { color: "#7C3AED", stroke: true, stroke_color: "#FFFFFF", bg_enabled: false },
    { color: "#DC2626", stroke: true, stroke_color: "#FFFFFF", bg_enabled: false },
  ];

  const DEFAULT_NARRATION_STYLE = {
    id: NARRATION_ROLE_ID,
    name: "背景 / 时间",
    is_narration: true,
    color: "#FEF08A",
    stroke: true,
    stroke_color: "#111827",
    size: 30,
    align: "center",
    bg_enabled: true,
    bg_color: "#0F172A",
    bg_opacity: 0.76,
  };

  const TIME_PLACE_HINTS = [
    "次日", "第二天", "翌晨", "清晨", "早晨", "早上", "上午", "午休", "中午",
    "下午", "傍晚", "黄昏", "放学后", "当晚", "夜晚", "深夜", "夜里", "破晓", "黎明",
    "几分钟后", "几十秒后", "片刻后", "不久后",
    "回到家", "校门口", "酒吧", "教室", "走廊", "厕所", "公厕", "洗手间",
    "天台", "公寓", "卧室", "浴室", "玄关", "上学路上", "回家路",
    "废弃工厂", "社团教室", "出租屋", "王座厅", "王座大厅", "地下兽巢", "触手池", "情趣酒店", "酒店",
  ];

  const INVALID_SPEAKERS = new Set([
    "注", "备注", "说明", "提示", "低声", "小声", "轻声", "旁白提示",
    "画面", "镜头", "场景", "视角", "构图", "服装", "服装基准", "表情", "动作", "细节",
    "提示词", "正面提示词", "负面提示词", "标签", "反推", "风格", "画风", "光影",
    "数据基准", "核心设定", "篇幅结构", "篇幅分配", "分镜结构", "角色与服装设定",
    "主角", "女主", "男主", "对手", "对手设定", "配角", "性格", "性格与语感", "性格外壳",
    "常服", "校服", "魔法少女装", "变身后", "生理特征",
    "时间轴", "时间流弧线", "去说明文校准", "本版台词核心升级", "严格遵守要求",
    "融合度", "写字", "进度", "阶段", "状态", "总结", "小结",
    "tag", "tags", "prompt", "negative", "neg", "scene", "shot", "unit", "note", "notes", "sfx",
  ]);
  const QUOTE_PAIRS = [["「", "」"], ["『", "』"], ["“", "”"], ['"', '"']];

  const ACT_RE = /^\s*(?:#{1,3}\s*)?(?:第[一二三四五六七八九十0-9]+[幕章回节部篇][：:\s·•\-—].*|(?:前章|中章|后章|尾章|终章|序章|番外)(?:[·•：:\s].*)?|\d+[A-Z]\.\s*.+)$/;
  const SHOT_ID_RE = /^(?:第\s*)?(?:[A-Za-z]{0,5}|镜|图|页|单元|场)?\s*#?(\d{1,4})(?:\s*[–—\-~至到]\s*(?:[A-Za-z]{0,5}|镜|图|页|单元|场)?\s*#?(\d{1,4}))?(?:\s*[镜页场张])?$/;
  const BLOCK_SHOT_RE = /^\s*(?:#{2,5}\s+|\*\*|__)(?:第\s*)?(?:[A-Za-z]{0,5}|镜|图|页|单元|场)?\s*#?(\d{1,4})(?:\s*[–—\-~至到]\s*(?:[A-Za-z]{0,5}|镜|图|页|单元|场)?\s*#?(\d{1,4}))?(?:\s*[镜页场])?(?:\*\*|__)?(?:\s*[:：·•\-—|]\s*(.*)|\s+(.*))?$/;
  const SUBNUM_RE = /^\s*#?(\d{1,4})\s*[：:]\s*(.+)$/;
  const SPEAKER_RE = /^\s*([^\s：:「『"“”（）()|#*>`\[\]【】=\\]{1,16})(?:\s*[（(]([^）)]{1,45})[）)])?\s*[：:]\s*(.+)$/;
  const INNER_RE = /^\s*[（(](.+)[）)]\s*$/;
  const BEAT_HEADER_RE = /^\s*【([^】]{1,220})】\s*$/;
  const SFX_BRACKET_RE = /^\s*\[(?:(?:过渡|转场)\s*[·•\-—/｜|]\s*)?(?:拟声词|音效|SFX)\s*[：:]\s*([^\]]+)\]\s*$/i;
  const SFX_SPEAKERS = new Set(["拟声词", "音效", "sfx"]);
  const SFX_ROLE_NAME = "拟声词";
  const SKIP_BRACKET_RE = /^\s*\[(?:留白|无台词|无对话|纯画面|纯动作|空白|过渡)(?:[^\]]*)\]\s*$/i;
  const NARRATION_SPEAKERS = new Set([
    "旁白", "补充旁白", "画外音", "字幕", "解说", "背景", "时间", "背景/时间", "背景 / 时间",
  ]);
  const STRUCTURAL_BEAT_PREFIX_RE = /^(?:融合度[：:]|高张力[：:]|第[一二三四五六七八九十0-9]+[幕章回节][终始]?[：:]|写字\s*\d|终局|呼应\s*#|时间轴|转场[：:]|旁白提示[：:]|注[：:])/;
  const BEAT_CLOCK_RE = /^(\d{1,2}:\d{2})\s+([^·•｜|（(]+)/;
  const NON_DIALOGUE_FIELD_RE = /^(?:画面|镜头|场景|视角|构图|服装|服装基准|表情|动作|细节|提示词|正面提示词|负面提示词|标签|反推|光影|备注|注|说明|提示|主角|女主|男主|对手|对手设定|常服|校服|魔法少女装|变身后|数据基准|核心设定|篇幅结构|篇幅分配|分镜结构|时间流弧线|去说明文校准|本版台词核心升级|严格遵守要求|融合度|tags?|prompts?|negative|scene|shot|note)s?$/i;
  const DIALOGUE_FIELD_RE = /^(?:台词|对话|对白|配文|气泡|潜台词|独白|内心|内心独白|心理独白|旁白|dialogue|script|text)$/i;
  const HEADER_SHOT_RE = /(?:单元|镜号|编号|序号|页码|分镜|场次|shot|scene|unit|^no\.?$|^#$)/i;
  const HEADER_DIALOGUE_RE = /(?:台词|对话|对白|气泡|潜台词|独白|配文|剧本|文案|嵌字|dialogue|script)/i;
  const HEADER_IMG_RE = /(?:图片序号|图号|图片|张数|image|frame|range)/i;
  const HEADER_TAG_RE = /(?:tags?|prompts?|提示词|反推|danbooru|权重)/i;

  function uid() {
    return Math.random().toString(36).slice(2, 11);
  }

  // -------------------- 1. 自动编码文本解码（UTF-8 / GB18030） --------------------
  function decodeTextBytes(buffer) {
    const bytes = new Uint8Array(buffer);
    try {
      const dec = new TextDecoder("utf-8", { fatal: true });
      return dec.decode(bytes).replace(/^\uFEFF/, "");
    } catch (_) {}
    try {
      return new TextDecoder("gb18030").decode(bytes);
    } catch (_) {
      return new TextDecoder("utf-8", { fatal: false }).decode(bytes);
    }
  }

  // -------------------- 2. 角色样式与 V2 抗污染智能文档解析器 --------------------
  function buildDefaultRoles(roleNames) {
    const roles = [];
    const seen = new Set();
    (roleNames || []).forEach((n) => {
      const name = String(n || "").trim();
      if (!name || seen.has(name)) return;
      seen.add(name);
      const idx = roles.length;
      const pal = ROLE_PALETTE[idx % ROLE_PALETTE.length];
      roles.push({
        id: `role_${idx + 1}`,
        name,
        is_narration: false,
        color: pal.color,
        stroke: pal.stroke,
        stroke_color: pal.stroke_color,
        size: 36,
        align: "center",
        bg_enabled: pal.bg_enabled,
        bg_color: "#0F172A",
        bg_opacity: 0.72,
      });
    });
    roles.push({ ...DEFAULT_NARRATION_STYLE });
    return roles;
  }

  function stripMdInline(s) {
    let out = String(s || "").trim();
    if (!out) return "";
    out = out.replace(/\[([^\]]+)\]\([^)]+\)/g, "$1");
    for (let i = 0; i < 3; i++) {
      const prev = out;
      out = out.replace(/\*\*([^*\n]+?)\*\*/g, "$1");
      out = out.replace(/__([^_\n]+?)__/g, "$1");
      out = out.replace(/~~([^~\n]+?)~~/g, "$1");
      out = out.replace(/`([^`\n]+?)`/g, "$1");
      out = out.replace(/(^|[^*])\*([^*\n]+?)\*(?!\*)/g, "$1$2");
      if (out === prev) break;
    }
    out = out.trim();
    if (out.length >= 2 && out.startsWith("*") && out.endsWith("*")) {
      out = out.replace(/^\*+|\*+$/g, "").trim();
    }
    return out;
  }

  function splitCellLines(cell) {
    return String(cell || "").replace(/<br\s*\/?>/gi, "\n").split("\n").map((s) => s.trim()).filter(Boolean);
  }

  function isMdSeparatorRow(line) {
    const s = String(line || "").trim();
    return s.includes("-") && s.includes("|") && /^[\s|:\-]+$/.test(s);
  }

  function isHorizontalRule(line) {
    return /^\s*([-*_])(?:\s*\1){2,}\s*$/.test(String(line || ""));
  }

  function isDanbooruTagText(s) {
    const clean = stripMdInline(s).trim();
    if (clean.length < 10 || (clean.match(/,/g) || []).length < 2) return false;
    const noSpace = clean.replace(/\s+/g, "");
    if (!noSpace.length) return false;
    let ok = 0;
    for (let i = 0; i < noSpace.length; i++) {
      const ch = noSpace[i];
      if (/^[A-Za-z0-9_,:/\-()[\]{}]$/.test(ch)) ok++;
    }
    return (ok / noSpace.length) >= 0.80;
  }

  function splitMdPipeCells(rawLine) {
    let s = String(rawLine || "").trim();
    if (s.startsWith("|")) s = s.slice(1);
    if (s.endsWith("|") && !s.endsWith("\\|")) s = s.slice(0, -1);
    const placeholder = "\u0000PIPE\u0000";
    return s.replace(/\\\|/g, placeholder).split("|").map((p) => p.replaceAll(placeholder, "|").trim());
  }

  function parseShotId(cell) {
    const clean = stripMdInline(cell).trim();
    if (!clean) return null;
    const m = clean.match(SHOT_ID_RE);
    if (!m) return null;
    const s1 = Number(m[1]);
    const s2 = m[2] ? Number(m[2]) : s1;
    return [s1, Math.max(s1, s2)];
  }

  function isValidSpeaker(name) {
    const n = stripMdInline(name).trim();
    if (!n || n.length > 14 || /^\d+$/.test(n)) return false;
    if (INVALID_SPEAKERS.has(n) || INVALID_SPEAKERS.has(n.toLowerCase())) return false;
    if (NON_DIALOGUE_FIELD_RE.test(n)) return false;
    if (/^(?:第[一二三四五六七八九十0-9]+[幕章回节阶段部]|前章|中章|后章|尾章|终章|序章)/.test(n)) return false;
    if (/[|#*>`[\]【】=\\/。！？，、；…—\t]/.test(n)) return false;
    if (/^[-+•·.]/.test(n)) return false;
    return true;
  }

  function stripOuterQuotes(s) {
    const t = String(s || "").trim();
    for (const [lq, rq] of QUOTE_PAIRS) {
      if (t.length >= 2 && t.startsWith(lq) && t.endsWith(rq)) {
        return t.slice(lq.length, t.length - rq.length).trim();
      }
    }
    return t;
  }

  function cleanSpokenStagePrefix(spoken) {
    const s = String(spoken || "").trim();
    const mSub = s.match(/^(?:低声|小声|轻声|冷声|微弱)[：:]\s*(.+)$/);
    if (mSub) return mSub[1].trim();
    const mAct = s.match(/^[（(][^）)]{1,24}[：:]\s*([^）)]+)[）)]$/);
    if (mAct) return mAct[1].trim();
    return s;
  }

  function extractDialogueAndInner(content) {
    const text = stripMdInline(content);
    if (!text) return [];
    const mInner = text.match(INNER_RE);
    if (mInner) {
      let body = mInner[1].trim();
      if (body.includes("：") || body.includes(":")) {
        const idx = body.search(/[：:]/);
        if (idx > 0 && idx <= 18 && body.slice(idx + 1).trim()) {
          body = body.slice(idx + 1).trim();
        }
      }
      return [[`（${body}）`, true]];
    }
    for (const [lq, rq] of QUOTE_PAIRS) {
      if (text.startsWith(lq)) {
        const endIdx = text.indexOf(rq, lq.length);
        if (endIdx !== -1) {
          const spoken = text.slice(lq.length, endIdx).trim();
          const rest = stripMdInline(text.slice(endIdx + rq.length));
          const out = [];
          if (spoken) out.push([cleanSpokenStagePrefix(spoken), false]);
          if (rest) {
            const mTail = rest.match(INNER_RE);
            if (mTail) out.push([`（${mTail[1].trim()}）`, true]);
            else out.push([stripOuterQuotes(rest), false]);
          }
          return out;
        }
      }
    }
    return [[cleanSpokenStagePrefix(stripOuterQuotes(text)), false]];
  }

  function analyzeTableHeader(cells) {
    const cleaned = cells.map((c) => stripMdInline(c).trim());
    if (cleaned.length < 2) return null;
    let shotCol = null;
    let dialogueCol = null;
    let dialogueScore = -1;
    let imgCol = null;
    const tagCols = new Set();

    cleaned.forEach((h, i) => {
      if (!h) return;
      if (shotCol === null && HEADER_SHOT_RE.test(h) && !HEADER_IMG_RE.test(h)) {
        shotCol = i;
        return;
      }
      if (HEADER_DIALOGUE_RE.test(h)) {
        const sc = /台词|对话|气泡|潜台词|配文|对白/.test(h) ? 3 : 1;
        if (sc >= dialogueScore) {
          dialogueScore = sc;
          dialogueCol = i;
        }
        return;
      }
      if (imgCol === null && HEADER_IMG_RE.test(h)) {
        imgCol = i;
        return;
      }
      if (HEADER_TAG_RE.test(h)) {
        tagCols.add(i);
      }
    });

    if (shotCol === null && dialogueCol === null) return null;
    if (shotCol === null) shotCol = 0;
    if (dialogueCol === null) {
      for (let i = cleaned.length - 1; i >= 0; i--) {
        if (i !== shotCol && !tagCols.has(i)) { dialogueCol = i; break; }
      }
      if (dialogueCol === null) dialogueCol = cleaned.length - 1;
    }
    const sceneCols = [];
    for (let i = 0; i < cleaned.length; i++) {
      if (i !== shotCol && i !== dialogueCol && i !== imgCol && !tagCols.has(i)) sceneCols.push(i);
    }
    return { shotCol, dialogueCol, imgCol, tagCols, sceneCols };
  }

  function inferDialogueColFromCells(cells, shotCol = 0) {
    let bestIdx = cells.length - 1;
    let bestScore = -10;
    cells.forEach((c, i) => {
      if (i === shotCol || isDanbooruTagText(c)) return;
      let score = 0;
      if (QUOTE_PAIRS.some(([lq]) => c.includes(lq))) score += 4;
      if (/<br/i.test(c)) score += 2;
      if (/[：:]\s*[「『"“”（(]/.test(stripMdInline(c))) score += 4;
      if (/[（(].{2,}[）)]/.test(c)) score += 1;
      if (score > bestScore || (score === bestScore && i > bestIdx)) {
        bestScore = score;
        bestIdx = i;
      }
    });
    return bestIdx;
  }

  function clockToMinutes(hhmm) {
    const parts = String(hhmm || "").split(":");
    if (parts.length < 2) return -1;
    return Number(parts[0]) * 60 + Number(parts[1]);
  }

  function suggestNarration(sceneText, beatTitle, prevSceneKey, prevClockMin, isActFirst) {
    if (beatTitle) {
      const mClk = beatTitle.trim().match(BEAT_CLOCK_RE);
      if (mClk) {
        const hhmm = mClk[1];
        const label = mClk[2].trim().replace(/[①②③④⑤⑥⑦⑧⑨⑩].*$/, "").trim().slice(0, 14);
        const nar = label ? `${hhmm} · ${label}` : hhmm;
        const curMin = clockToMinutes(hhmm);
        let delta = prevClockMin >= 0 ? (curMin - prevClockMin) : 999;
        if (delta < 0) delta += 24 * 60;
        const majorJump = isActFirst || prevClockMin < 0 || delta >= 120;
        if (nar !== prevSceneKey) return [nar, majorJump, nar, curMin];
        return [null, false, prevSceneKey, curMin];
      }
    }
    const clean = `${beatTitle || ""} ${sceneText || ""}`.replace(/[·•\-—/]+/g, " ").trim();
    const matched = TIME_PLACE_HINTS.filter((kw) => clean.includes(kw));
    if (!matched.length) return [null, false, prevSceneKey, prevClockMin];
    const keyTokens = [];
    for (const kw of matched) {
      if (!keyTokens.some((ex) => ex.includes(kw))) keyTokens.push(kw);
      if (keyTokens.length >= 2) break;
    }
    const key = keyTokens.join(" · ");
    if (key === prevSceneKey) return [null, false, prevSceneKey, prevClockMin];
    return [key, isActFirst, key, prevClockMin];
  }

  function isCaptionNarrationBracket(rawLine, inner) {
    const s = String(rawLine || "").trim();
    const isBold = (s.startsWith("**") && s.endsWith("**")) || (s.startsWith("__") && s.endsWith("__"));
    const text = String(inner || "").trim();
    if (!text) return false;
    if (STRUCTURAL_BEAT_PREFIX_RE.test(text)) return false;
    if (["➔", "→", "｜", ".jpg", ".png", ".webp", "CG", "POV"].some((tok) => text.includes(tok))) return false;
    if (/#\d{2,}/.test(text)) return false;
    const hasSentenceEnd = ["。", "！", "？", "……"].some((p) => text.includes(p));
    if (BEAT_CLOCK_RE.test(text) && !hasSentenceEnd) return false;
    if (hasSentenceEnd) return true;
    if (!isBold && (text.includes("，") || !text.includes("·"))) return true;
    return false;
  }

  function extractBeatAndDialogueLines(rawCell) {
    const subLines = splitCellLines(rawCell);
    const beatParts = [];
    const dlgLines = [];
    for (const sl of subLines) {
      const clean = stripMdInline(sl);
      if (!clean) continue;
      const mSfx = clean.match(SFX_BRACKET_RE);
      if (mSfx) {
        const sfxTxt = stripOuterQuotes(mSfx[1].trim());
        if (sfxTxt) dlgLines.push(`__SFX__:${sfxTxt}`);
        continue;
      }
      if (SKIP_BRACKET_RE.test(clean)) continue;
      const mBeat = clean.match(BEAT_HEADER_RE);
      if (mBeat) {
        const inner = mBeat[1].trim();
        if (isCaptionNarrationBracket(sl, inner)) {
          dlgLines.push(`__CAPTION__:${inner}`);
        } else {
          beatParts.push(inner);
        }
        continue;
      }
      if (isDanbooruTagText(clean)) continue;
      dlgLines.push(clean);
    }
    return [beatParts.join(" · "), dlgLines];
  }

  function extractTableShots(lines) {
    const shots = [];
    let currentShot = null;
    let currentAct = "";
    let mdSchema = null;
    let tsvSchema = null;
    let inCodeFence = false;

    for (let idx = 0; idx < lines.length; idx++) {
      const rawLine = lines[idx];
      const line = rawLine.trim();
      if (line.startsWith("```")) {
        inCodeFence = !inCodeFence;
        currentShot = null;
        continue;
      }
      if (inCodeFence || !line) continue;
      if (isHorizontalRule(line) || line.startsWith(">")) {
        currentShot = null;
        continue;
      }
      if (isMdSeparatorRow(line)) continue;

      if (!rawLine.includes("\t") && !line.startsWith("|")) {
        if (line.startsWith("#")) {
          if (ACT_RE.test(line)) currentAct = line.replace(/^#{1,6}\s*/, "").trim();
          currentShot = null;
          mdSchema = null;
          continue;
        }
        if (ACT_RE.test(line)) {
          currentAct = line;
          currentShot = null;
          mdSchema = null;
          tsvSchema = null;
          continue;
        }
        if (line.startsWith("(注：") || line.startsWith("（注：")) {
          currentShot = null;
          continue;
        }
      }

      // A. TSV 分镜行
      if (rawLine.includes("\t") && !line.startsWith("|")) {
        const cols = rawLine.split("\t").map((c) => c.trim());
        const hdr = analyzeTableHeader(cols);
        if (hdr && !parseShotId(cols[hdr.shotCol])) {
          tsvSchema = hdr;
          currentShot = null;
          continue;
        }
        const shotCol = (tsvSchema && tsvSchema.shotCol < cols.length) ? tsvSchema.shotCol : 0;
        const sid = parseShotId(cols[shotCol]);
        if (sid) {
          const [sStart, sEnd] = sid;
          let dCol, sCols, imgCol = null;
          if (tsvSchema && tsvSchema.dialogueCol < cols.length) {
            dCol = tsvSchema.dialogueCol;
            sCols = tsvSchema.sceneCols.filter((c) => c < cols.length);
            imgCol = (tsvSchema.imgCol !== null && tsvSchema.imgCol < cols.length) ? tsvSchema.imgCol : null;
          } else {
            dCol = inferDialogueColFromCells(cols, shotCol);
            sCols = cols.map((_, i) => i).filter((i) => i !== shotCol && i !== dCol && !isDanbooruTagText(cols[i]));
          }
          const [beatTitle, dlgLines] = extractBeatAndDialogueLines(cols[dCol]);
          const sceneParts = [];
          if (imgCol !== null && cols[imgCol]) sceneParts.push(`图${stripMdInline(cols[imgCol])}`);
          if (beatTitle) sceneParts.push(beatTitle);
          for (const ci of sCols) {
            const sc = stripMdInline(cols[ci]);
            if (sc && !isDanbooruTagText(sc)) sceneParts.push(sc);
          }
          currentShot = {
            shot_start: sStart,
            shot_end: sEnd,
            act: currentAct,
            beat_title: beatTitle,
            scene: sceneParts.join(" · "),
            dialogue_lines: dlgLines,
          };
          shots.push(currentShot);
          continue;
        }
      }

      // B. Markdown 管道表行
      if (line.startsWith("|") || (line.match(/\|/g) || []).length >= 2) {
        const cells = splitMdPipeCells(rawLine);
        if (cells.length < 2) continue;
        const nextLine = idx + 1 < lines.length ? lines[idx + 1].trim() : "";
        const isFollowedBySep = isMdSeparatorRow(nextLine);
        const hdr = analyzeTableHeader(cells);
        if (isFollowedBySep || (hdr && !parseShotId(cells[hdr.shotCol]))) {
          if (hdr) mdSchema = hdr;
          currentShot = null;
          continue;
        }
        let shotCol = (mdSchema && mdSchema.shotCol < cells.length) ? mdSchema.shotCol : 0;
        let sid = parseShotId(cells[shotCol]);
        if (!sid && shotCol !== 0) {
          sid = parseShotId(cells[0]);
          if (sid) shotCol = 0;
        }
        if (sid) {
          const [sStart, sEnd] = sid;
          let dCol, sCols, imgCol = null;
          if (mdSchema && mdSchema.dialogueCol < cells.length) {
            dCol = mdSchema.dialogueCol;
            sCols = mdSchema.sceneCols.filter((c) => c < cells.length);
            imgCol = (mdSchema.imgCol !== null && mdSchema.imgCol < cells.length) ? mdSchema.imgCol : null;
          } else {
            dCol = inferDialogueColFromCells(cells, shotCol);
            sCols = cells.map((_, i) => i).filter((i) => i !== shotCol && i !== dCol && !isDanbooruTagText(cells[i]));
          }
          const [beatTitle, dlgLines] = extractBeatAndDialogueLines(cells[dCol]);
          const sceneParts = [];
          if (imgCol !== null && cells[imgCol]) {
            const imgStr = stripMdInline(cells[imgCol]);
            const mRng = imgStr.match(/^([0-9]+(?:\s*[-–—~]\s*[0-9]+)?)/);
            sceneParts.push(mRng ? `图${mRng[1]}` : imgStr);
          }
          if (beatTitle) sceneParts.push(beatTitle);
          for (const ci of sCols) {
            const sc = stripMdInline(cells[ci]);
            if (sc && !isDanbooruTagText(sc)) sceneParts.push(sc);
          }
          currentShot = {
            shot_start: sStart,
            shot_end: sEnd,
            act: currentAct,
            beat_title: beatTitle,
            scene: sceneParts.join(" · "),
            dialogue_lines: dlgLines,
          };
          shots.push(currentShot);
          continue;
        }
      }

      // C. 跨行延续对话
      if (currentShot) {
        const clean = stripMdInline(line);
        if (!clean || isDanbooruTagText(clean)) continue;
        const mSfx = clean.match(SFX_BRACKET_RE);
        if (mSfx) {
          const sfxTxt = stripOuterQuotes(mSfx[1].trim());
          if (sfxTxt) currentShot.dialogue_lines.push(`__SFX__:${sfxTxt}`);
          continue;
        }
        if (SKIP_BRACKET_RE.test(clean)) continue;
        const mBeat = clean.match(BEAT_HEADER_RE);
        if (mBeat) {
          const inner = mBeat[1].trim();
          if (isCaptionNarrationBracket(line, inner)) {
            currentShot.dialogue_lines.push(`__CAPTION__:${inner}`);
          }
          continue;
        }
        const mSp = clean.match(SPEAKER_RE);
        if (
          (mSp && (
            isValidSpeaker(mSp[1]) ||
            NARRATION_SPEAKERS.has(mSp[1].trim()) ||
            SFX_SPEAKERS.has(mSp[1].trim().toLowerCase())
          )) ||
          INNER_RE.test(clean) ||
          SUBNUM_RE.test(clean) ||
          QUOTE_PAIRS.some(([lq]) => clean.startsWith(lq))
        ) {
          currentShot.dialogue_lines.push(clean);
        }
      }
    }
    return shots;
  }

  function extractBlockShots(lines) {
    const shots = [];
    let currentShot = null;
    let currentAct = "";
    let inCodeFence = false;

    for (const rawLine of lines) {
      const line = rawLine.trim();
      if (line.startsWith("```")) { inCodeFence = !inCodeFence; continue; }
      if (inCodeFence || !line || isHorizontalRule(line) || isMdSeparatorRow(line) || line.startsWith(">")) continue;
      if (ACT_RE.test(line)) {
        currentAct = line.replace(/^#{1,6}\s*/, "").trim();
        currentShot = null;
        continue;
      }
      const mBlk = line.match(BLOCK_SHOT_RE);
      if (mBlk && !/^\s*[-*+]\s+/.test(rawLine)) {
        const s1 = Number(mBlk[1]);
        const s2 = mBlk[2] ? Number(mBlk[2]) : s1;
        const title = stripMdInline((mBlk[3] || mBlk[4] || "").trim());
        currentShot = {
          shot_start: s1,
          shot_end: Math.max(s1, s2),
          act: currentAct,
          beat_title: title,
          scene: title,
          dialogue_lines: [],
        };
        shots.push(currentShot);
        continue;
      }
      if (!currentShot) continue;
      const bodyRaw = line.replace(/^\s*(?:[-*+•]|\d+\.)\s+/, "");
      for (const sub of splitCellLines(bodyRaw)) {
        const clean = stripMdInline(sub);
        if (!clean || isDanbooruTagText(clean)) continue;
        const mSfx = clean.match(SFX_BRACKET_RE);
        if (mSfx) {
          const sfxTxt = stripOuterQuotes(mSfx[1].trim());
          if (sfxTxt) currentShot.dialogue_lines.push(`__SFX__:${sfxTxt}`);
          continue;
        }
        if (SKIP_BRACKET_RE.test(clean)) continue;
        const mBeat = clean.match(BEAT_HEADER_RE);
        if (mBeat) {
          const inner = mBeat[1].trim();
          if (isCaptionNarrationBracket(sub, inner)) {
            currentShot.dialogue_lines.push(`__CAPTION__:${inner}`);
          } else if (!currentShot.beat_title) {
            currentShot.beat_title = inner;
          }
          continue;
        }
        const mSp = clean.match(SPEAKER_RE);
        if (mSp) {
          const label = mSp[1].trim();
          const val = mSp[3].trim();
          if (SFX_SPEAKERS.has(label.toLowerCase())) {
            if (val && !isDanbooruTagText(val)) {
              currentShot.dialogue_lines.push(`__SFX__:${stripOuterQuotes(val)}`);
            }
            continue;
          }
          if (NARRATION_SPEAKERS.has(label)) {
            if (val && !isDanbooruTagText(val)) {
              currentShot.dialogue_lines.push(`__CAPTION__:${stripOuterQuotes(val)}`);
            }
            continue;
          }
          if (DIALOGUE_FIELD_RE.test(label)) {
            if (val && !isDanbooruTagText(val)) currentShot.dialogue_lines.push(val);
            continue;
          }
          if (isValidSpeaker(label)) currentShot.dialogue_lines.push(clean);
          continue;
        }
        if (INNER_RE.test(clean) || QUOTE_PAIRS.some(([lq]) => clean.startsWith(lq))) {
          currentShot.dialogue_lines.push(clean);
        }
      }
    }
    return shots.filter((sh) => sh.dialogue_lines.length > 0);
  }

  function parseScriptLocal(rawText) {
    const lines = String(rawText || "").replace(/\r\n/g, "\n").replace(/\r/g, "\n").split("\n");
    let shots = extractTableShots(lines);
    if (!shots.length) shots = extractBlockShots(lines);

    const speakerCounts = new Map();
    for (const sh of shots) {
      for (const dl of sh.dialogue_lines) {
        if (dl.startsWith("__CAPTION__:") || dl.startsWith("__SFX__:")) continue;
        const mSub = dl.match(SUBNUM_RE);
        const body = mSub ? mSub[2].trim() : dl;
        const mSp = body.match(SPEAKER_RE);
        if (
          mSp &&
          isValidSpeaker(mSp[1]) &&
          !NARRATION_SPEAKERS.has(mSp[1].trim()) &&
          !SFX_SPEAKERS.has(mSp[1].trim().toLowerCase())
        ) {
          const sp = mSp[1].trim();
          speakerCounts.set(sp, (speakerCounts.get(sp) || 0) + 1);
        }
      }
    }

    let totalMentions = 0;
    speakerCounts.forEach((v) => { totalMentions += v; });
    const orderedSpeakers = [...speakerCounts.entries()].sort((a, b) => b[1] - a[1]).map((e) => e[0]);
    const defaultProtag = orderedSpeakers[0] || "角色A";
    const dominantProtag = Boolean(
      orderedSpeakers.length && totalMentions > 0 &&
      (speakerCounts.get(defaultProtag) / totalMentions) >= 0.50
    );

    const roles = buildDefaultRoles(orderedSpeakers.length ? orderedSpeakers : ["角色A", "角色B"]);
    const nameToRoleId = new Map();
    roles.forEach((r) => { if (!r.is_narration) nameToRoleId.set(r.name, r.id); });

    function ensureRole(name) {
      const n = String(name || "").trim() || defaultProtag;
      if (nameToRoleId.has(n)) return nameToRoleId.get(n);
      const idx = roles.filter((r) => !r.is_narration).length;
      const pal = ROLE_PALETTE[idx % ROLE_PALETTE.length];
      const rid = `role_${idx + 1}`;
      roles.splice(roles.length - 1, 0, {
        id: rid,
        name: n,
        is_narration: false,
        color: pal.color,
        stroke: pal.stroke,
        stroke_color: pal.stroke_color,
        size: 36,
        align: "center",
        bg_enabled: pal.bg_enabled,
        bg_color: "#0F172A",
        bg_opacity: 0.72,
      });
      nameToRoleId.set(n, rid);
      return rid;
    }

    const items = [];
    let prevSceneKey = "";
    let prevClockMin = -1;
    let prevAct = "";

    for (const sh of shots) {
      const baseShot = sh.shot_start;
      const isActFirst = Boolean(sh.act && sh.act !== prevAct);
      if (sh.act) prevAct = sh.act;

      const hasExplicitCaption = sh.dialogue_lines.some((dl) => {
        if (dl.startsWith("__CAPTION__:")) return true;
        const mSp = dl.match(SPEAKER_RE);
        return Boolean(mSp && NARRATION_SPEAKERS.has(mSp[1].trim()));
      });

      const [narText, narEnabled, nextKey, nextClock] = suggestNarration(
        sh.scene, sh.beat_title || "", prevSceneKey, prevClockMin, isActFirst
      );
      prevSceneKey = nextKey;
      prevClockMin = nextClock;
      if (narText && !hasExplicitCaption) {
        items.push({
          id: uid(),
          shot_num: baseShot,
          role_id: NARRATION_ROLE_ID,
          role_name: "背景 / 时间",
          kind: "narration",
          is_inner: false,
          raw_text: narText,
          polished_text: "",
          use_polished: false,
          enabled: narEnabled,
          scene_hint: sh.scene.slice(0, 80),
          needs_check: false,
        });
      }

      let lastSpeaker = "";
      const shotSpeakers = [];
      for (const dl of sh.dialogue_lines) {
        let targetShot = baseShot;
        if (dl.startsWith("__CAPTION__:")) {
          const capTxt = dl.slice("__CAPTION__:".length).trim();
          if (capTxt) {
            items.push({
              id: uid(),
              shot_num: targetShot,
              role_id: NARRATION_ROLE_ID,
              role_name: "背景 / 时间",
              kind: "narration",
              is_inner: false,
              raw_text: capTxt,
              polished_text: "",
              use_polished: false,
              enabled: true,
              scene_hint: sh.scene.slice(0, 80),
              needs_check: false,
            });
          }
          continue;
        }
        if (dl.startsWith("__SFX__:")) {
          const sfxTxt = dl.slice("__SFX__:".length).trim();
          if (sfxTxt) {
            const rid = ensureRole(SFX_ROLE_NAME);
            items.push({
              id: uid(),
              shot_num: targetShot,
              role_id: rid,
              role_name: SFX_ROLE_NAME,
              kind: "dialogue",
              is_inner: false,
              raw_text: sfxTxt,
              polished_text: "",
              use_polished: false,
              enabled: true,
              scene_hint: sh.scene.slice(0, 80),
              needs_check: false,
            });
          }
          continue;
        }
        let body = stripMdInline(dl);
        if (!body || isDanbooruTagText(body)) continue;
        const mSfx = body.match(SFX_BRACKET_RE);
        if (mSfx) {
          const sfxTxt = stripOuterQuotes(mSfx[1].trim());
          if (sfxTxt) {
            const rid = ensureRole(SFX_ROLE_NAME);
            items.push({
              id: uid(),
              shot_num: targetShot,
              role_id: rid,
              role_name: SFX_ROLE_NAME,
              kind: "dialogue",
              is_inner: false,
              raw_text: sfxTxt,
              polished_text: "",
              use_polished: false,
              enabled: true,
              scene_hint: sh.scene.slice(0, 80),
              needs_check: false,
            });
          }
          continue;
        }
        if (SKIP_BRACKET_RE.test(body)) continue;

        const mSub = body.match(SUBNUM_RE);
        if (mSub) {
          const sn = Number(mSub[1]);
          if (sn >= sh.shot_start && sn <= sh.shot_end) {
            targetShot = sn;
            body = mSub[2].trim();
          }
        }

        const mSp = body.match(SPEAKER_RE);
        if (mSp && SFX_SPEAKERS.has(mSp[1].trim().toLowerCase())) {
          const sfxTxt = stripOuterQuotes(mSp[3].trim());
          if (sfxTxt) {
            const rid = ensureRole(SFX_ROLE_NAME);
            items.push({
              id: uid(),
              shot_num: targetShot,
              role_id: rid,
              role_name: SFX_ROLE_NAME,
              kind: "dialogue",
              is_inner: false,
              raw_text: sfxTxt,
              polished_text: "",
              use_polished: false,
              enabled: true,
              scene_hint: sh.scene.slice(0, 80),
              needs_check: false,
            });
          }
          continue;
        }
        if (mSp && NARRATION_SPEAKERS.has(mSp[1].trim())) {
          const capTxt = stripOuterQuotes(mSp[3].trim());
          if (capTxt) {
            items.push({
              id: uid(),
              shot_num: targetShot,
              role_id: NARRATION_ROLE_ID,
              role_name: "背景 / 时间",
              kind: "narration",
              is_inner: false,
              raw_text: capTxt,
              polished_text: "",
              use_polished: false,
              enabled: true,
              scene_hint: sh.scene.slice(0, 80),
              needs_check: false,
            });
          }
          continue;
        }
        if (mSp && isValidSpeaker(mSp[1])) {
          const spName = mSp[1].trim();
          const content = mSp[3].trim();
          lastSpeaker = spName;
          shotSpeakers.push(spName);
          const rid = ensureRole(spName);
          for (const [txt, isInner] of extractDialogueAndInner(content)) {
            items.push({
              id: uid(),
              shot_num: targetShot,
              role_id: rid,
              role_name: spName,
              kind: isInner ? "inner" : "dialogue",
              is_inner: isInner,
              raw_text: txt,
              polished_text: "",
              use_polished: false,
              enabled: true,
              scene_hint: sh.scene.slice(0, 80),
              needs_check: false,
            });
          }
          continue;
        }

        const mInner = body.match(INNER_RE);
        if (mInner) {
          let innerContent = mInner[1].trim();
          let inferred = "";
          const mNamed = innerContent.match(/^([^\s：:]{1,10})(?:在旁|一边|小声|心里|内心|暗自|低声)?[^：:]{0,14}[：:]\s*(.+)$/);
          if (mNamed) {
            const cand = mNamed[1].trim();
            for (const known of nameToRoleId.keys()) {
              if (cand.startsWith(known) || known.startsWith(cand)) {
                inferred = known;
                innerContent = mNamed[2].trim();
                break;
              }
            }
          }
          let needsCheck = false;
          if (!inferred) {
            if (shotSpeakers.includes(defaultProtag)) {
              inferred = defaultProtag;
              needsCheck = new Set(shotSpeakers).size > 1;
            } else if (dominantProtag) {
              inferred = defaultProtag;
              needsCheck = shotSpeakers.length > 0;
            } else if (lastSpeaker) {
              inferred = lastSpeaker;
            } else {
              inferred = defaultProtag;
            }
          }
          const rid = ensureRole(inferred);
          items.push({
            id: uid(),
            shot_num: targetShot,
            role_id: rid,
            role_name: inferred,
            kind: "inner",
            is_inner: true,
            raw_text: `（${innerContent}）`,
            polished_text: "",
            use_polished: false,
            enabled: true,
            scene_hint: sh.scene.slice(0, 80),
            needs_check: needsCheck,
          });
          continue;
        }

        const chunks = extractDialogueAndInner(body);
        if (chunks.length) {
          const inferred = lastSpeaker || defaultProtag;
          const rid = ensureRole(inferred);
          for (const [txt, isInner] of chunks) {
            items.push({
              id: uid(),
              shot_num: targetShot,
              role_id: rid,
              role_name: inferred,
              kind: isInner ? "inner" : "dialogue",
              is_inner: isInner,
              raw_text: txt,
              polished_text: "",
              use_polished: false,
              enabled: true,
              scene_hint: sh.scene.slice(0, 80),
              needs_check: true,
            });
          }
        }
      }
    }

    // 阶段 3 抗污染自由剧本兜底
    if (!shots.length) {
      let sIdx = 1;
      let inCodeFence = false;
      let lastFreeSp = defaultProtag;
      for (const rawLine of lines) {
        const line = rawLine.trim();
        if (line.startsWith("```")) { inCodeFence = !inCodeFence; continue; }
        if (inCodeFence || !line || /^[#>|]/.test(line) || isHorizontalRule(line) || isMdSeparatorRow(line)) continue;
        const isBullet = /^\s*(?:[-*+•]|\d+\.)\s+/.test(rawLine);
        const clean = stripMdInline(line.replace(/^\s*(?:[-*+•]|\d+\.)\s+/, ""));
        if (!clean || isDanbooruTagText(clean)) continue;
        const mSfx = clean.match(SFX_BRACKET_RE);
        if (mSfx) {
          const sfxTxt = stripOuterQuotes(mSfx[1].trim());
          if (sfxTxt) {
            const rid = ensureRole(SFX_ROLE_NAME);
            items.push({
              id: uid(),
              shot_num: sIdx,
              role_id: rid,
              role_name: SFX_ROLE_NAME,
              kind: "dialogue",
              is_inner: false,
              raw_text: sfxTxt,
              polished_text: "",
              use_polished: false,
              enabled: true,
              scene_hint: "",
              needs_check: false,
            });
            sIdx++;
          }
          continue;
        }
        if (SKIP_BRACKET_RE.test(clean)) continue;
        const mBeat = clean.match(BEAT_HEADER_RE);
        if (mBeat) {
          const inner = mBeat[1].trim();
          if (isCaptionNarrationBracket(line, inner)) {
            items.push({
              id: uid(),
              shot_num: sIdx,
              role_id: NARRATION_ROLE_ID,
              role_name: "背景 / 时间",
              kind: "narration",
              is_inner: false,
              raw_text: inner,
              polished_text: "",
              use_polished: false,
              enabled: true,
              scene_hint: "",
              needs_check: false,
            });
            sIdx++;
          }
          continue;
        }
        const mSp = clean.match(SPEAKER_RE);
        if (mSp && SFX_SPEAKERS.has(mSp[1].trim().toLowerCase())) {
          const sfxTxt = stripOuterQuotes(mSp[3].trim());
          if (sfxTxt) {
            const rid = ensureRole(SFX_ROLE_NAME);
            items.push({
              id: uid(),
              shot_num: sIdx,
              role_id: rid,
              role_name: SFX_ROLE_NAME,
              kind: "dialogue",
              is_inner: false,
              raw_text: sfxTxt,
              polished_text: "",
              use_polished: false,
              enabled: true,
              scene_hint: "",
              needs_check: false,
            });
            sIdx++;
          }
          continue;
        }
        if (mSp && NARRATION_SPEAKERS.has(mSp[1].trim())) {
          const capTxt = stripOuterQuotes(mSp[3].trim());
          if (capTxt) {
            items.push({
              id: uid(),
              shot_num: sIdx,
              role_id: NARRATION_ROLE_ID,
              role_name: "背景 / 时间",
              kind: "narration",
              is_inner: false,
              raw_text: capTxt,
              polished_text: "",
              use_polished: false,
              enabled: true,
              scene_hint: "",
              needs_check: false,
            });
            sIdx++;
          }
          continue;
        }
        if (mSp && isValidSpeaker(mSp[1])) {
          const spName = mSp[1].trim();
          const content = mSp[3].trim();
          const hasQuoteOrInner = QUOTE_PAIRS.some(([lq]) => content.includes(lq)) || INNER_RE.test(content);
          if (isBullet && !hasQuoteOrInner) continue;
          lastFreeSp = spName;
          const rid = ensureRole(spName);
          for (const [txt, isInner] of extractDialogueAndInner(content)) {
            items.push({
              id: uid(),
              shot_num: sIdx,
              role_id: rid,
              role_name: spName,
              kind: isInner ? "inner" : "dialogue",
              is_inner: isInner,
              raw_text: txt,
              polished_text: "",
              use_polished: false,
              enabled: true,
              scene_hint: "",
              needs_check: false,
            });
          }
          sIdx++;
        } else if (INNER_RE.test(clean) && !isBullet) {
          const rid = ensureRole(lastFreeSp);
          items.push({
            id: uid(),
            shot_num: sIdx,
            role_id: rid,
            role_name: lastFreeSp,
            kind: "inner",
            is_inner: true,
            raw_text: `（${clean.match(INNER_RE)[1].trim()}）`,
            polished_text: "",
            use_polished: false,
            enabled: true,
            scene_hint: "",
            needs_check: false,
          });
          sIdx++;
        }
      }
    }

    return { shots_count: shots.length, roles, items };
  }

  // -------------------- 3. DeepSeek / OpenAI 兼容直连校对润色 --------------------
  function extractJsonPayload(text) {
    let s = String(text || "").trim();
    if (s.startsWith("```")) {
      s = s.replace(/^```(?:json)?\s*/i, "").replace(/\s*```$/, "");
    }
    try {
      return JSON.parse(s);
    } catch (_) {
      const m = s.match(/(\{[\s\S]*\}|\[[\s\S]*\])/);
      if (m) return JSON.parse(m[1]);
      throw new Error("模型未返回有效 JSON");
    }
  }

  async function enhanceItemsWithLLM(items, roles, cfg, onProgress) {
    if (!cfg.apiKey || !cfg.apiKey.trim()) {
      throw new Error("请先在设置中填写 DeepSeek / API Key");
    }
    const base = (cfg.apiBase || "https://api.deepseek.com/v1").replace(/\/+$/, "");
    const url = `${base}/chat/completions`;
    const roleNames = roles.filter((r) => !r.is_narration).map((r) => r.name);
    const nameToId = new Map(roles.filter((r) => !r.is_narration).map((r) => [r.name, r.id]));

    const strengthMap = {
      none: "不要改写台词原文，polished_text 与原文保持一致，只核对角色并剔除误混入的动作描写。",
      light: "仅做轻度润色：保持原意、人设和口癖，只把生硬、机翻感或不通顺的句子润得更像自然漫画口语。",
      medium: "适度生动口语润色：保留核心情节与人设特征，让对白更有活人感与情绪张力，字数与原句相近。",
    };
    const sysPrompt =
      `你是专业的漫画图包嵌字台词校对助手。已知主要角色：${JSON.stringify(roleNames)}，另有旁白「背景 / 时间」。\n` +
      `1. 结合上下文校验每条台词（尤其是括号心理独白）的说话角色 role_name；\n` +
      `2. ${strengthMap[cfg.polishStrength || "light"]}\n` +
      `3. 心理独白(is_inner=true)必须保留中文括号（……）并归属对应角色；剔除舞台神态描写；若明显乱码问号“?”代表爱心可恢复为“♥”。\n` +
      `严格返回 JSON：{"updates":[{"id":"原id","role_name":"角色名","polished_text":"润色后文本","drop":false}]}`;

    const batchSize = 18;
    const chunks = [];
    for (let i = 0; i < items.length; i += batchSize) chunks.push(items.slice(i, i + batchSize));
    const byId = new Map(items.map((it) => [it.id, it]));
    let updated = 0;
    const errors = [];

    for (let c = 0; c < chunks.length; c++) {
      if (onProgress) onProgress(c, chunks.length, `正在请求 AI 处理第 ${c + 1}/${chunks.length} 批...`);
      const payload = chunks[c].map((it) => ({
        id: it.id,
        shot_num: it.shot_num,
        role_name: it.role_name,
        is_inner: Boolean(it.is_inner),
        kind: it.kind,
        scene_hint: it.scene_hint || "",
        raw_text: it.raw_text,
      }));
      const body = {
        model: cfg.model || "deepseek-chat",
        temperature: 0.35,
        messages: [
          { role: "system", content: sysPrompt },
          { role: "user", content: JSON.stringify({ items: payload }) },
        ],
      };
      try {
        let resp = await fetch(url, {
          method: "POST",
          headers: {
            "Authorization": `Bearer ${cfg.apiKey.trim()}`,
            "Content-Type": "application/json",
          },
          body: JSON.stringify({ ...body, response_format: { type: "json_object" } }),
        });
        if (resp.status === 400) {
          resp = await fetch(url, {
            method: "POST",
            headers: {
              "Authorization": `Bearer ${cfg.apiKey.trim()}`,
              "Content-Type": "application/json",
            },
            body: JSON.stringify(body),
          });
        }
        if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
        const data = await resp.json();
        const parsed = extractJsonPayload(data.choices?.[0]?.message?.content || "");
        const updates = Array.isArray(parsed) ? parsed : (parsed.updates || []);
        for (const u of updates) {
          const target = byId.get(u.id);
          if (!target) continue;
          const pTxt = String(u.polished_text || "").trim();
          if (pTxt) {
            target.polished_text = pTxt;
            if ((cfg.polishStrength || "light") !== "none" && pTxt !== target.raw_text) {
              target.use_polished = true;
            }
          }
          if (u.role_name) {
            const rn = String(u.role_name).trim();
            if (rn === "背景 / 时间") {
              target.role_id = NARRATION_ROLE_ID;
              target.role_name = "背景 / 时间";
              target.kind = "narration";
            } else if (nameToId.has(rn)) {
              target.role_id = nameToId.get(rn);
              target.role_name = rn;
            }
          }
          if (u.drop === true) target.enabled = false;
          target.needs_check = false;
          updated++;
        }
      } catch (err) {
        errors.push(`第 ${c + 1} 批: ${err.message}`);
      }
    }
    if (onProgress) onProgress(chunks.length, chunks.length, `AI 校对完成：更新 ${updated} 条`);
    return { updated, errors };
  }

  // -------------------- 4. 纯前端本地智能增量选位引擎 --------------------
  function buildCostMap(imgCanvas, maxSide = 200) {
    const w = imgCanvas.width;
    const h = imgCanvas.height;
    const scale = Math.min(1, maxSide / Math.max(w, h));
    const sw = Math.max(32, Math.round(w * scale));
    const sh = Math.max(32, Math.round(h * scale));

    const small = document.createElement("canvas");
    small.width = sw;
    small.height = sh;
    const sctx = small.getContext("2d", { willReadFrequently: true });
    sctx.drawImage(imgCanvas, 0, 0, sw, sh);
    const data = sctx.getImageData(0, 0, sw, sh).data;

    const gray = new Float32Array(sw * sh);
    for (let i = 0; i < sw * sh; i++) {
      gray[i] = (0.299 * data[i * 4] + 0.587 * data[i * 4 + 1] + 0.114 * data[i * 4 + 2]) / 255;
    }

    const grad = new Float32Array(sw * sh);
    let maxGrad = 1e-6;
    for (let y = 1; y < sh - 1; y++) {
      for (let x = 1; x < sw - 1; x++) {
        const idx = y * sw + x;
        const gx = gray[idx + 1] - gray[idx - 1];
        const gy = gray[idx + sw] - gray[idx - sw];
        const g = Math.hypot(gx, gy);
        grad[idx] = g;
        if (g > maxGrad) maxGrad = g;
      }
    }

    const cost = new Float32Array(sw * sh);
    const mx = Math.max(2, Math.floor(sw * 0.025));
    const my = Math.max(2, Math.floor(sh * 0.025));

    for (let y = 0; y < sh; y++) {
      const ny = y / Math.max(1, sh - 1);
      for (let x = 0; x < sw; x++) {
        const nx = x / Math.max(1, sw - 1);
        const idx = y * sw + x;
        const gNorm = grad[idx] / maxGrad;
        const bodyPrior = Math.exp(-(((nx - 0.5) / 0.30) ** 2 + ((ny - 0.52) / 0.36) ** 2));
        const facePrior = Math.exp(-(((nx - 0.5) / 0.22) ** 2 + ((ny - 0.28) / 0.18) ** 2));
        const edgePen = (x < mx || x >= sw - mx || y < my || y >= sh - my) ? 0.6 : 0;
        cost[idx] = 0.65 * gNorm + 0.55 * bodyPrior + 0.72 * facePrior + edgePen;
      }
    }
    return { cost, sw, sh, scale };
  }

  function buildIntegral(cost, sw, sh) {
    const W = sw + 1;
    const integ = new Float64Array(W * (sh + 1));
    for (let y = 1; y <= sh; y++) {
      let rowSum = 0;
      for (let x = 1; x <= sw; x++) {
        rowSum += cost[(y - 1) * sw + (x - 1)];
        integ[y * W + x] = integ[(y - 1) * W + x] + rowSum;
      }
    }
    return integ;
  }

  function estimateBoxSize(imgW, imgH, text, fontSize, isNarration) {
    const clean = String(text || "").trim();
    let eff = 0;
    for (const ch of clean) eff += ch.charCodeAt(0) < 128 ? 0.55 : 1.0;
    eff = Math.max(2, eff);

    if (isNarration) {
      const targetW = Math.round(eff * fontSize * 1.15 + fontSize * 1.8);
      const bw = Math.max(Math.round(imgW * 0.20), Math.min(Math.round(imgW * 0.88), targetW));
      const cpl = Math.max(4, (bw - fontSize * 1.2) / Math.max(12, fontSize));
      const nLines = Math.max(1, Math.ceil(eff / cpl));
      const bh = Math.round(nLines * fontSize * 1.38 + fontSize * 0.9);
      return [bw, Math.max(Math.round(fontSize * 1.8), Math.min(Math.round(imgH * 0.45), bh))];
    }

    const idealCpl = eff <= 8 ? Math.max(5, eff + 0.5) : eff <= 22 ? 10 : 12.5;
    const rawW = Math.round(idealCpl * fontSize * 1.08 + fontSize * 0.9);
    const bw = Math.max(Math.round(imgW * 0.20), Math.min(Math.round(imgW * 0.88), rawW));
    const cpl = Math.max(2.5, (bw - fontSize * 0.6) / Math.max(12, fontSize * 1.02));
    const nLines = Math.max(1, Math.ceil(eff / cpl));
    const bh = Math.round(nLines * fontSize * 1.34 + fontSize * 0.85);
    return [bw, Math.max(Math.round(fontSize * 1.8), Math.min(Math.round(imgH * 0.82), bh))];
  }

  function resizeBoxForFont(box, text, fontSize, imgW, imgH, isNarration = false) {
    if (!box || box.length < 4 || !imgW || !imgH) return box;
    const cx = (box[0] + box[2]) * 0.5;
    const cy = (box[1] + box[3]) * 0.5;
    const [rawW, rawH] = estimateBoxSize(imgW, imgH, text || "台词", Math.max(12, Math.round(fontSize || 36)), isNarration);
    const bw = Math.min(Math.max(32, imgW - 16), rawW);
    const bh = Math.min(Math.max(24, imgH - 16), rawH);
    const x1 = Math.round(Math.max(8, Math.min(imgW - 8 - bw, cx - bw * 0.5)));
    const y1 = Math.round(Math.max(8, Math.min(imgH - 8 - bh, cy - bh * 0.5)));
    return [x1, y1, x1 + bw, y1 + bh];
  }

  function findBestRect(cost, sw, sh, bwS, bhS, prefX, prefY, prefWeight, isNarration) {
    bwS = Math.max(8, Math.min(sw - 4, bwS));
    bhS = Math.max(8, Math.min(sh - 4, bhS));
    const mx = Math.max(2, Math.floor(sw * 0.025));
    const my = Math.max(2, Math.floor(sh * 0.025));
    const maxX = Math.max(mx, sw - bwS - mx);
    const maxY = Math.max(my, sh - bhS - my);
    const integ = buildIntegral(cost, sw, sh);
    const W = sw + 1;
    const area = bwS * bhS;
    const step = Math.max(2, Math.floor(Math.min(bwS, bhS) / 6));

    let bestScore = Infinity;
    let bx = mx;
    let by = my;

    for (let y = my; y <= maxY; y += step) {
      const cy = (y + bhS * 0.5) / sh;
      const narPen = isNarration && cy > 0.24 && cy < 0.80 ? 1.6 : 0;
      for (let x = mx; x <= maxX; x += step) {
        const cx = (x + bwS * 0.5) / sw;
        const sum = integ[(y + bhS) * W + (x + bwS)] - integ[y * W + (x + bwS)] - integ[(y + bhS) * W + x] + integ[y * W + x];
        let score = sum / area + narPen;
        if (prefX !== null) score += prefWeight * Math.abs(cx - prefX);
        if (prefY !== null) score += prefWeight * 0.85 * Math.abs(cy - prefY);
        if (score < bestScore) {
          bestScore = score;
          bx = x;
          by = y;
        }
      }
    }
    return [bx, by, bx + bwS, by + bhS];
  }

  function autoPlaceIncremental(imgCanvas, existingBoxes, newItems, rolesMap) {
    const w = imgCanvas.width;
    const h = imgCanvas.height;
    const kept = existingBoxes.map((b) => ({ ...b, box: [...b.box] }));
    if (!newItems.length) return kept;

    const { cost, sw, sh, scale } = buildCostMap(imgCanvas, 200);
    const padS = Math.max(4, Math.round(Math.min(sw, sh) * 0.028));

    const lockRect = (x1s, y1s, x2s, y2s) => {
      const lx1 = Math.max(0, x1s - padS);
      const ly1 = Math.max(0, y1s - padS);
      const lx2 = Math.min(sw, x2s + padS);
      const ly2 = Math.min(sh, y2s + padS);
      for (let y = ly1; y < ly2; y++) {
        for (let x = lx1; x < lx2; x++) {
          cost[y * sw + x] += 28;
        }
      }
    };

    for (const eb of kept) {
      if (!eb.box) continue;
      lockRect(
        Math.round(eb.box[0] * scale),
        Math.round(eb.box[1] * scale),
        Math.round(eb.box[2] * scale),
        Math.round(eb.box[3] * scale)
      );
    }

    const nonNarRoles = [];
    for (const it of [...kept, ...newItems]) {
      const rid = it.role_id || "";
      if (rid && rid !== NARRATION_ROLE_ID && !nonNarRoles.includes(rid)) nonNarRoles.push(rid);
    }
    const rolePrefX = {};
    if (nonNarRoles.length === 1) rolePrefX[nonNarRoles[0]] = 0.22;
    else nonNarRoles.forEach((rid, i) => { rolePrefX[rid] = i % 2 === 0 ? 0.20 : 0.80; });

    const autoBaseSize = Math.max(26, Math.min(68, Math.round(Math.min(w, h) * 0.038)));
    const existingDlgCnt = kept.filter((b) => b.role_id !== NARRATION_ROLE_ID && b.kind !== "narration").length;

    const out = [...kept];
    let dlgStep = 0;
    let narStep = 0;
    const totalDlg = Math.max(1, existingDlgCnt + newItems.filter((it) => it.role_id !== NARRATION_ROLE_ID && it.kind !== "narration").length);

    for (const it of newItems) {
      const isNar = it.role_id === NARRATION_ROLE_ID || it.kind === "narration";
      const role = rolesMap.get(it.role_id) || {};
      const size = Number(it.size || role.size || (isNar ? Math.round(autoBaseSize * 0.85) : autoBaseSize));
      const [bw, bh] = estimateBoxSize(w, h, it.text, size, isNar);
      const bwS = Math.max(8, Math.round(bw * scale));
      const bhS = Math.max(8, Math.round(bh * scale));

      let prefX, prefY, weight;
      if (isNar) {
        prefX = narStep % 2 === 0 ? 0.22 : 0.78;
        prefY = 0.08;
        weight = 0.45;
        narStep++;
      } else {
        const pos = existingDlgCnt + dlgStep;
        prefX = rolePrefX[it.role_id] ?? (pos % 2 === 0 ? 0.24 : 0.76);
        prefY = totalDlg === 1 ? 0.22 : 0.16 + 0.68 * (pos / Math.max(1, totalDlg - 1));
        weight = 0.28;
        dlgStep++;
      }

      const [x1s, y1s, x2s, y2s] = findBestRect(cost, sw, sh, bwS, bhS, prefX, prefY, weight, isNar);
      lockRect(x1s, y1s, x2s, y2s);
      out.push({
        ...it,
        size: it.size || null,
        box: [
          Math.round(x1s / scale),
          Math.round(y1s / scale),
          Math.min(w, Math.round(x2s / scale)),
          Math.min(h, Math.round(y2s / scale)),
        ],
      });
    }
    return out;
  }

  // -------------------- 5. 离屏高精度涂抹打码引擎（全平台 iOS/Android 兼容） --------------------
  function applyBrushStrokeOnCanvas(workCanvas, origCanvas, points, opts) {
    if (!points || !points.length) return false;
    const w = workCanvas.width;
    const h = workCanvas.height;
    const radius = Math.max(4, Math.round(opts.radius || 32));
    const effect = opts.effect || "mosaic";
    const strength = Number(opts.strength || 5);
    const erase = Boolean(opts.erase);
    const solidColor = opts.solidColor || "#000000";

    // 计算对齐网格的 ROI，连续补涂马赛克绝不拼缝
    const baseBs = Math.max(6, Math.floor(Math.min(w, h) / 140));
    const blockSize = Math.max(4, Math.round(baseBs * (0.5 + strength / 5)));
    const align = (!erase && effect === "mosaic") ? blockSize : 1;

    let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
    for (const [px, py] of points) {
      if (px < minX) minX = px;
      if (py < minY) minY = py;
      if (px > maxX) maxX = px;
      if (py > maxY) maxY = py;
    }
    const pad = radius + 12;
    let x1 = Math.max(0, Math.floor(minX - pad));
    let y1 = Math.max(0, Math.floor(minY - pad));
    const x2 = Math.min(w, Math.ceil(maxX + pad));
    const y2 = Math.min(h, Math.ceil(maxY + pad));
    if (align > 1) {
      x1 = Math.floor(x1 / align) * align;
      y1 = Math.floor(y1 / align) * align;
    }
    const rw = x2 - x1;
    const rh = y2 - y1;
    if (rw < 2 || rh < 2) return false;

    const wctx = workCanvas.getContext("2d");

    // 1. 生成效果离屏 ROI 图块
    const effCanvas = document.createElement("canvas");
    effCanvas.width = rw;
    effCanvas.height = rh;
    const ectx = effCanvas.getContext("2d");

    if (erase) {
      ectx.drawImage(origCanvas, x1, y1, rw, rh, 0, 0, rw, rh);
    } else if (effect === "mosaic") {
      const sw = Math.max(1, Math.ceil(rw / blockSize));
      const sh = Math.max(1, Math.ceil(rh / blockSize));
      const tiny = document.createElement("canvas");
      tiny.width = sw;
      tiny.height = sh;
      const tctx = tiny.getContext("2d");
      tctx.imageSmoothingEnabled = true;
      tctx.drawImage(origCanvas, x1, y1, sw * blockSize, sh * blockSize, 0, 0, sw, sh);
      ectx.imageSmoothingEnabled = false;
      ectx.drawImage(tiny, 0, 0, sw, sh, 0, 0, sw * blockSize, sh * blockSize);
    } else if (effect === "blur") {
      // 跨 iOS/Android 100% 稳定兼容的极速多级降采样高斯近似模糊
      const factor = Math.max(4, Math.round(4 + strength * 2.4));
      const sw = Math.max(2, Math.round(rw / factor));
      const sh = Math.max(2, Math.round(rh / factor));
      const tiny = document.createElement("canvas");
      tiny.width = sw;
      tiny.height = sh;
      const tctx = tiny.getContext("2d");
      tctx.imageSmoothingEnabled = true;
      tctx.imageSmoothingQuality = "high";
      tctx.drawImage(origCanvas, x1, y1, rw, rh, 0, 0, sw, sh);
      ectx.imageSmoothingEnabled = true;
      ectx.imageSmoothingQuality = "high";
      ectx.drawImage(tiny, 0, 0, sw, sh, 0, 0, rw, rh);
    } else if (effect === "solid") {
      ectx.fillStyle = solidColor;
      ectx.fillRect(0, 0, rw, rh);
    } else if (effect === "bar") {
      ectx.drawImage(workCanvas, x1, y1, rw, rh, 0, 0, rw, rh);
      ectx.fillStyle = "#000000";
      const period = Math.max(10, Math.round(28 - strength * 1.6));
      const barH = Math.max(4, Math.round(period * 0.55));
      for (let gy = Math.floor(y1 / period) * period; gy < y2; gy += period) {
        const ly = gy - y1;
        ectx.fillRect(0, ly, rw, barH);
      }
    }

    // 2. 用路径遮罩裁剪并覆盖到 workCanvas（严格只覆盖笔触轨迹）
    const maskCanvas = document.createElement("canvas");
    maskCanvas.width = rw;
    maskCanvas.height = rh;
    const mctx = maskCanvas.getContext("2d");
    mctx.lineCap = "round";
    mctx.lineJoin = "round";
    mctx.lineWidth = radius * 2;
    mctx.strokeStyle = "#ffffff";
    mctx.fillStyle = "#ffffff";
    if (points.length === 1) {
      mctx.beginPath();
      mctx.arc(points[0][0] - x1, points[0][1] - y1, radius, 0, Math.PI * 2);
      mctx.fill();
    } else {
      mctx.beginPath();
      points.forEach(([px, py], i) => {
        if (i === 0) mctx.moveTo(px - x1, py - y1);
        else mctx.lineTo(px - x1, py - y1);
      });
      mctx.stroke();
    }

    // 把 effCanvas 用 destination-in 裁成笔触形状
    ectx.globalCompositeOperation = "destination-in";
    ectx.drawImage(maskCanvas, 0, 0);
    ectx.globalCompositeOperation = "source-over";

    wctx.drawImage(effCanvas, x1, y1);
    return true;
  }

  // -------------------- 6. 独立字框绘制与成图合成 --------------------
  function hexToRgba(hex, alpha) {
    const clean = (hex || "#0F172A").replace("#", "");
    const full = clean.length === 3 ? clean.split("").map((c) => c + c).join("") : clean;
    const r = parseInt(full.slice(0, 2), 16) || 15;
    const g = parseInt(full.slice(2, 4), 16) || 23;
    const b = parseInt(full.slice(4, 6), 16) || 42;
    return `rgba(${r},${g},${b},${alpha})`;
  }

  function wrapLines(ctx, text, maxW) {
    const lines = [];
    for (const para of String(text || "").split("\n")) {
      let cur = "";
      for (const ch of Array.from(para)) {
        const test = cur + ch;
        if (cur && ctx.measureText(test).width > maxW) {
          lines.push(cur);
          cur = ch === " " ? "" : ch;
        } else {
          cur = test;
        }
      }
      lines.push(cur);
    }
    return lines.length ? lines : [""];
  }

  function drawRoundedRect(ctx, x, y, w, h, r) {
    const rr = Math.min(r, w / 2, h / 2);
    ctx.beginPath();
    ctx.moveTo(x + rr, y);
    ctx.arcTo(x + w, y, x + w, y + h, rr);
    ctx.arcTo(x + w, y + h, x, y + h, rr);
    ctx.arcTo(x, y + h, x, y, rr);
    ctx.arcTo(x, y, x + w, y, rr);
    ctx.closePath();
  }

  function resolveBoxStyle(b, rolesMap) {
    const role = rolesMap.get(b.role_id) || {};
    return {
      roleName: role.name || "角色",
      size: Number(b.size || role.size || 36),
      color: b.color || role.color || "#FF3B7F",
      stroke: b.stroke !== null && b.stroke !== undefined ? Boolean(b.stroke) : (role.stroke !== undefined ? Boolean(role.stroke) : true),
      strokeColor: b.stroke_color || role.stroke_color || "#FFFFFF",
      align: b.align || role.align || "center",
      bgEnabled: b.bg_enabled !== null && b.bg_enabled !== undefined ? Boolean(b.bg_enabled) : Boolean(role.bg_enabled),
      bgColor: b.bg_color || role.bg_color || "#0F172A",
      bgOpacity: b.bg_opacity !== null && b.bg_opacity !== undefined ? Number(b.bg_opacity) : (role.bg_opacity !== undefined ? Number(role.bg_opacity) : 0.72),
    };
  }

  const MOBILE_FONT_PRESETS = [
    { key: "marker", label: "⭐ 霞鹜漫黑 — 日漫马克笔（推荐主力）", family: '"CSMarkerGothic", "PingFang SC", "Noto Sans CJK SC", "Microsoft YaHei", sans-serif', weight: "400" },
    { key: "toothpaste", label: "⭐ 狮尾牙膏圆体 Bold — 萌系少女漫", family: '"CSSweiToothpaste", "PingFang SC", "Noto Sans CJK SC", "Microsoft YaHei", sans-serif', weight: "700" },
    { key: "smiley", label: "⭐ 得意黑 — 微斜冲击/情绪/拟声词", family: '"CSSmileySans", "PingFang SC", "Noto Sans CJK SC", "Microsoft YaHei", sans-serif', weight: "400" },
    { key: "sys-sans", label: "💻 系统清脆黑体", family: '"PingFang SC", "Hiragino Sans GB", "Noto Sans CJK SC", "Microsoft YaHei", system-ui, sans-serif', weight: "700" },
    { key: "sys-serif", label: "💻 系统日系明朝 / 宋体", family: '"Noto Serif CJK SC", "Songti SC", "SimSun", serif', weight: "700" },
  ];

  function resolveMobileFont(fontKey) {
    const found = MOBILE_FONT_PRESETS.find((f) => f.key === fontKey);
    return found || MOBILE_FONT_PRESETS[0];
  }

  function isLightHex(hex) {
    const s = String(hex || "#FFFFFF").replace("#", "").trim();
    const full = s.length === 3 ? s.split("").map((c) => c + c).join("") : s;
    const r = parseInt(full.slice(0, 2) || "ff", 16);
    const g = parseInt(full.slice(2, 4) || "ff", 16);
    const b = parseInt(full.slice(4, 6) || "ff", 16);
    return (0.299 * r + 0.587 * g + 0.114 * b) >= 150;
  }

  function drawTextBoxOnCtx(ctx, b, rolesMap, scale = 1, ox = 0, oy = 0, drawSelection = false, showOutline = false, imgW = 0, imgH = 0, renderOpts = null) {
    const [x1, y1, x2, y2] = b.box;
    const sx1 = x1 * scale + ox;
    const sy1 = y1 * scale + oy;
    const sx2 = x2 * scale + ox;
    const sy2 = y2 * scale + oy;
    const bw = sx2 - sx1;
    const bh = sy2 - sy1;
    if (bw < 6 || bh < 6) return;

    const st = resolveBoxStyle(b, rolesMap);
    const text = String(b.text || "").trim();
    const opts = renderOpts || {};
    const fontInfo = resolveMobileFont(opts.fontKey || "marker");
    const fontFamily = fontInfo.family;
    const fontWeight = fontInfo.weight || "700";
    const preset = String(opts.stylePreset || "comic").toLowerCase();
    const strokeScale = Math.max(0.5, Math.min(2.0, Number(opts.strokeScale ?? 1.0)));
    const presetMult = { comic: 1.0, bold: 1.38, card: 0.92, clean: 0.72 }[preset] || 1.0;
    const effBgEnabled = Boolean(st.bgEnabled || preset === "card");
    const effBgColor = (preset === "card" && !st.bgEnabled) ? "#0F172A" : st.bgColor;
    const effBgOpacity = (preset === "card" && !st.bgEnabled) ? 0.62 : st.bgOpacity;

    ctx.save();
    const refImgW = imgW > 0 ? imgW * scale : Math.max(bw * 2.5, (ctx.canvas?.width || 800));
    const refImgH = imgH > 0 ? imgH * scale : Math.max(bh * 3.0, (ctx.canvas?.height || 1000));
    const maxCanvasW = Math.max(32, refImgW - 16 * scale);
    const maxCanvasH = Math.max(32, refImgH - 16 * scale);

    let fontSize = Math.max(8, st.size * scale);
    const minFont = Math.max(7, 10 * scale);
    let padX = 4, padY = 4, lines = [""], lineH = fontSize * 1.24, totalH = lineH, widest = 0;

    while (true) {
      ctx.font = `${fontWeight} ${fontSize}px ${fontFamily}`;
      padX = effBgEnabled ? Math.max(6, fontSize / 3) : Math.max(4, fontSize / 5);
      padY = effBgEnabled ? Math.max(5, fontSize / 4) : Math.max(3, fontSize / 5);
      const effBw = Math.min(maxCanvasW, Math.max(bw, fontSize * 4.5 + padX * 2));
      const availW = Math.max(10, effBw - padX * 2);
      lines = wrapLines(ctx, text, availW);
      lineH = fontSize * 1.24;
      totalH = lines.length * lineH;
      widest = Math.max(...lines.map((ln) => ctx.measureText(ln).width), 0);
      if ((totalH <= maxCanvasH - padY * 2 && widest <= maxCanvasW - padX * 2) || fontSize <= minFont) break;
      fontSize = Math.max(minFont, fontSize - Math.max(1, 2 * scale));
    }

    const cx = (sx1 + sx2) * 0.5;
    const cy = (sy1 + sy2) * 0.5;
    const drawW = Math.max(bw, Math.min(maxCanvasW, widest + padX * 2));
    const drawH = Math.max(bh, Math.min(maxCanvasH, totalH + padY * 2));
    const minX = ox + 8 * scale;
    const maxX = ox + refImgW - 8 * scale - drawW;
    const minY = oy + 8 * scale;
    const maxY = oy + refImgH - 8 * scale - drawH;
    const dx1 = Math.max(minX, Math.min(Math.max(minX, maxX), cx - drawW * 0.5));
    const dy1 = Math.max(minY, Math.min(Math.max(minY, maxY), cy - drawH * 0.5));
    const dx2 = dx1 + drawW;

    if (effBgEnabled && text) {
      const bgH = Math.min(drawH, totalH + padY * 2);
      const bgW = Math.min(drawW, widest + padX * 2);
      const by1 = dy1 + (drawH - bgH) / 2;
      let bx1 = dx1 + (drawW - bgW) / 2;
      if (st.align === "left") bx1 = dx1;
      else if (st.align === "right") bx1 = dx2 - bgW;
      drawRoundedRect(ctx, bx1, by1, bgW, bgH, Math.max(6, Math.min(18, bgH / 4)));
      ctx.fillStyle = hexToRgba(effBgColor, effBgOpacity);
      ctx.fill();
      if (preset === "card") {
        ctx.lineWidth = 1;
        ctx.strokeStyle = "rgba(255, 255, 255, 0.18)";
        ctx.stroke();
      }
    }

    ctx.textBaseline = "top";
    ctx.lineJoin = "round";
    ctx.lineCap = "round";
    ctx.miterLimit = 2;
    const startY = dy1 + (drawH - totalH) / 2 + (lineH - fontSize) * 0.22;
    const useHalo = Boolean(st.stroke) && (preset === "comic" || preset === "bold") && !effBgEnabled;
    const strokeLineW = Math.max(2, fontSize * 0.21 * strokeScale * presetMult);
    const letterGap = Math.max(0.5, fontSize * 0.045);
    const lightStroke = isLightHex(st.strokeColor);

    const placedChars = [];
    lines.forEach((ln, idx) => {
      const chars = Array.from(ln);
      const charWs = chars.map((ch) => ctx.measureText(ch).width);
      const lw = charWs.reduce((a, b) => a + b, 0) + letterGap * Math.max(0, chars.length - 1);
      let tx = dx1 + (drawW - lw) / 2;
      if (st.align === "left") tx = dx1 + padX;
      else if (st.align === "right") tx = dx2 - padX - lw;
      const ty = startY + idx * lineH;
      chars.forEach((ch, ci) => {
        placedChars.push({ ch, x: tx, y: ty });
        tx += charWs[ci] + letterGap;
      });
    });

    if (st.stroke && placedChars.length) {
      if (useHalo) {
        ctx.save();
        ctx.shadowColor = lightStroke
          ? (preset === "bold" ? "rgba(15, 23, 42, 0.62)" : "rgba(15, 23, 42, 0.46)")
          : (preset === "bold" ? "rgba(0, 0, 0, 0.48)" : "rgba(0, 0, 0, 0.36)");
        ctx.shadowBlur = Math.max(2, fontSize * (preset === "bold" ? 0.18 : 0.14));
        ctx.shadowOffsetX = 0;
        ctx.shadowOffsetY = Math.max(1, fontSize * 0.038);
        ctx.lineWidth = strokeLineW;
        ctx.strokeStyle = st.strokeColor;
        placedChars.forEach((c) => ctx.strokeText(c.ch, c.x, c.y));
        ctx.restore();
      }
      ctx.save();
      ctx.lineWidth = strokeLineW;
      ctx.strokeStyle = st.strokeColor;
      ctx.fillStyle = st.strokeColor;
      const seal = Math.max(0.6, strokeLineW * 0.18);
      if (strokeLineW >= 3.5) {
        for (const [sox, soy] of [[-seal, 0], [seal, 0], [0, -seal], [0, seal]]) {
          placedChars.forEach((c) => ctx.strokeText(c.ch, c.x + sox, c.y + soy));
        }
      }
      placedChars.forEach((c) => {
        ctx.strokeText(c.ch, c.x, c.y);
        ctx.fillText(c.ch, c.x, c.y);
      });
      ctx.restore();
    }
    ctx.fillStyle = st.color;
    placedChars.forEach((c) => ctx.fillText(c.ch, c.x, c.y));

    if (drawSelection || showOutline) {
      ctx.setLineDash(drawSelection ? [6, 4] : [3, 4]);
      ctx.lineWidth = drawSelection ? 2 : 1;
      ctx.strokeStyle = drawSelection ? "#3b82f6" : "rgba(148,163,184,0.55)";
      ctx.strokeRect(sx1, sy1, bw, bh);
      ctx.setLineDash([]);
    }

    // 手机大号圆形缩放手柄（右下角最顺手指拖动！）
    if (drawSelection) {
      const hr = 11;
      ctx.fillStyle = "#ffffff";
      ctx.strokeStyle = "#2563eb";
      ctx.lineWidth = 2.5;
      ctx.beginPath();
      ctx.arc(sx2, sy2, hr, 0, Math.PI * 2);
      ctx.fill();
      ctx.stroke();

      // 角色色标
      ctx.font = `600 11px ${fontFamily}`;
      const tag = st.roleName;
      const tw = ctx.measureText(tag).width + 12;
      const ty = Math.max(2, sy1 - 22);
      ctx.fillStyle = st.color;
      drawRoundedRect(ctx, sx1, ty, tw, 19, 5);
      ctx.fill();
      ctx.fillStyle = "#ffffff";
      ctx.textBaseline = "middle";
      ctx.fillText(tag, sx1 + 6, ty + 9.5);
    }

    ctx.restore();
  }

  function compositeFullCanvas(workCanvas, boxes, rolesMap, wmImg, wmCfg, renderOpts = null) {
    const out = document.createElement("canvas");
    out.width = workCanvas.width;
    out.height = workCanvas.height;
    const octx = out.getContext("2d");
    octx.drawImage(workCanvas, 0, 0);
    for (const b of boxes || []) {
      if (b.enabled === false || !String(b.text || "").trim()) continue;
      drawTextBoxOnCtx(octx, b, rolesMap, 1, 0, 0, false, false, out.width, out.height, renderOpts);
    }
    if (wmImg && wmCfg && wmCfg.enabled) {
      const targetW = Math.max(16, Math.round(out.width * (Number(wmCfg.scale || 15) / 100)));
      const targetH = Math.max(16, Math.round(wmImg.height * (targetW / wmImg.width)));
      const margin = Math.round(Math.min(out.width, out.height) * 0.02);
      let wx = out.width - targetW - margin;
      let wy = out.height - targetH - margin;
      if (wmCfg.position === "top-left") { wx = margin; wy = margin; }
      else if (wmCfg.position === "top-right") { wx = out.width - targetW - margin; wy = margin; }
      else if (wmCfg.position === "bottom-left") { wx = margin; wy = out.height - targetH - margin; }
      else if (wmCfg.position === "center") { wx = (out.width - targetW) / 2; wy = (out.height - targetH) / 2; }
      octx.save();
      octx.globalAlpha = Math.max(0.05, Math.min(1, Number(wmCfg.opacity || 60) / 100));
      octx.drawImage(wmImg, wx, wy, targetW, targetH);
      octx.restore();
    }
    return out;
  }

  // -------------------- 7. 零依赖标准 ZIP 打包器（Store 无损模式，支持 UTF-8 文件名） --------------------
  const CRC_TABLE = (() => {
    const t = new Uint32Array(256);
    for (let n = 0; n < 256; n++) {
      let c = n;
      for (let k = 0; k < 8; k++) c = (c & 1) ? (0xEDB88320 ^ (c >>> 1)) : (c >>> 1);
      t[n] = c >>> 0;
    }
    return t;
  })();

  function crc32(bytes) {
    let c = 0xFFFFFFFF;
    for (let i = 0; i < bytes.length; i++) c = CRC_TABLE[(c ^ bytes[i]) & 0xFF] ^ (c >>> 8);
    return (c ^ 0xFFFFFFFF) >>> 0;
  }

  function buildZipBlob(entries) {
    // entries: [{ name: string, bytes: Uint8Array }]
    const enc = new TextEncoder();
    const localParts = [];
    const centralParts = [];
    let offset = 0;

    for (const ent of entries) {
      const nameBytes = enc.encode(ent.name);
      const data = ent.bytes;
      const crc = crc32(data);

      const lh = new ArrayBuffer(30);
      const lv = new DataView(lh);
      lv.setUint32(0, 0x04034b50, true);
      lv.setUint16(4, 20, true);
      lv.setUint16(6, 0x0800, true); // UTF-8 flag
      lv.setUint16(8, 0, true);      // STORE
      lv.setUint16(10, 0, true);
      lv.setUint16(12, 0, true);
      lv.setUint32(14, crc, true);
      lv.setUint32(18, data.length, true);
      lv.setUint32(22, data.length, true);
      lv.setUint16(26, nameBytes.length, true);
      lv.setUint16(28, 0, true);

      localParts.push(new Uint8Array(lh), nameBytes, data);

      const ch = new ArrayBuffer(46);
      const cv = new DataView(ch);
      cv.setUint32(0, 0x02014b50, true);
      cv.setUint16(4, 20, true);
      cv.setUint16(6, 20, true);
      cv.setUint16(8, 0x0800, true);
      cv.setUint16(10, 0, true);
      cv.setUint16(12, 0, true);
      cv.setUint16(14, 0, true);
      cv.setUint32(16, crc, true);
      cv.setUint32(20, data.length, true);
      cv.setUint32(24, data.length, true);
      cv.setUint16(28, nameBytes.length, true);
      cv.setUint16(30, 0, true);
      cv.setUint16(32, 0, true);
      cv.setUint16(34, 0, true);
      cv.setUint16(36, 0, true);
      cv.setUint32(38, 0, true);
      cv.setUint32(42, offset, true);

      centralParts.push(new Uint8Array(ch), nameBytes);
      offset += 30 + nameBytes.length + data.length;
    }

    const centralSize = centralParts.reduce((s, p) => s + p.length, 0);
    const eocd = new ArrayBuffer(22);
    const ev = new DataView(eocd);
    ev.setUint32(0, 0x06054b50, true);
    ev.setUint16(4, 0, true);
    ev.setUint16(6, 0, true);
    ev.setUint16(8, entries.length, true);
    ev.setUint16(10, entries.length, true);
    ev.setUint32(12, centralSize, true);
    ev.setUint32(16, offset, true);
    ev.setUint16(20, 0, true);

    return new Blob([...localParts, ...centralParts, new Uint8Array(eocd)], { type: "application/zip" });
  }

  return {
    NARRATION_ROLE_ID,
    MOBILE_FONT_PRESETS,
    resolveMobileFont,
    uid,
    decodeTextBytes,
    buildDefaultRoles,
    parseScriptLocal,
    enhanceItemsWithLLM,
    autoPlaceIncremental,
    resizeBoxForFont,
    applyBrushStrokeOnCanvas,
    resolveBoxStyle,
    drawTextBoxOnCtx,
    compositeFullCanvas,
    buildZipBlob,
  };
})();
