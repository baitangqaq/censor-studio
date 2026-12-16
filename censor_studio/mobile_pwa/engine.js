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
    "下午", "傍晚", "黄昏", "放学后", "当晚", "夜晚", "深夜", "夜里", "几分钟后",
    "几十秒后", "片刻后", "不久后", "回到家", "校门口", "酒吧", "教室", "走廊",
    "厕所", "洗手间", "天台", "公寓", "卧室", "浴室", "玄关", "上学路上", "回家路",
    "废弃工厂", "社团教室", "出租屋",
  ];

  const INVALID_SPEAKERS = new Set(["注", "备注", "低声", "小声", "旁白提示", "提示", "说明", "画面", "镜头"]);
  const QUOTE_PAIRS = [["「", "」"], ["『", "』"], ["“", "”"], ['"', '"']];

  function uid() {
    return Math.random().toString(36).slice(2, 11);
  }

  // -------------------- 1. 自动编码文本解码（UTF-8 / GB18030） --------------------
  function decodeTextBytes(buffer) {
    const bytes = new Uint8Array(buffer);
    // 尝试严格 UTF-8
    try {
      const dec = new TextDecoder("utf-8", { fatal: true });
      return dec.decode(bytes).replace(/^\uFEFF/, "");
    } catch (_) {}
    // 回退 GB18030 / GBK（完美支持 Windows 中文文档）
    try {
      return new TextDecoder("gb18030").decode(bytes);
    } catch (_) {
      return new TextDecoder("utf-8", { fatal: false }).decode(bytes);
    }
  }

  // -------------------- 2. 角色样式与文档解析器 --------------------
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

  function stripOuterQuotes(s) {
    const t = s.trim();
    for (const [lq, rq] of QUOTE_PAIRS) {
      if (t.length >= 2 && t.startsWith(lq) && t.endsWith(rq)) {
        return t.slice(lq.length, t.length - rq.length).trim();
      }
    }
    return t;
  }

  function extractDialogueAndInner(content) {
    const text = content.trim();
    if (!text) return [];
    const mInner = text.match(/^\s*[（(](.+)[）)]\s*$/);
    if (mInner) {
      let body = mInner[1].trim();
      if (body.includes("：") || body.includes(":")) {
        const parts = body.split(/[：:]/);
        if (parts[0].length <= 18 && parts.slice(1).join("：").trim()) {
          body = parts.slice(1).join("：").trim();
        }
      }
      return [[`（${body}）`, true]];
    }
    for (const [lq, rq] of QUOTE_PAIRS) {
      if (text.startsWith(lq)) {
        const endIdx = text.indexOf(rq, lq.length);
        if (endIdx !== -1) {
          let spoken = text.slice(lq.length, endIdx).trim();
          const rest = text.slice(endIdx + rq.length).trim();
          const out = [];
          if (spoken) {
            const mSub = spoken.match(/^(?:低声|小声|轻声)[：:]\s*(.+)$/);
            if (mSub) spoken = mSub[1].trim();
            const mAct = spoken.match(/^[（(][^）)]{2,24}[：:]\s*([^）)]+)[）)]$/);
            if (mAct) spoken = mAct[1].trim();
            out.push([spoken, false]);
          }
          if (rest) {
            const mTail = rest.match(/^\s*[（(](.+)[）)]\s*$/);
            if (mTail) out.push([`（${mTail[1].trim()}）`, true]);
            else out.push([stripOuterQuotes(rest), false]);
          }
          return out;
        }
      }
    }
    return [[stripOuterQuotes(text), false]];
  }

  function suggestNarration(sceneText, prevSceneKey) {
    const clean = String(sceneText || "").replace(/[·•\-—/]+/g, " ").trim();
    const matched = TIME_PLACE_HINTS.filter((kw) => clean.includes(kw));
    if (!matched.length) return [null, prevSceneKey];
    const keyTokens = [];
    for (const kw of matched) {
      if (!keyTokens.some((ex) => ex.includes(kw))) keyTokens.push(kw);
      if (keyTokens.length >= 2) break;
    }
    const key = keyTokens.join(" · ");
    if (key === prevSceneKey) return [null, prevSceneKey];
    return [key, key];
  }

  function parseScriptLocal(rawText) {
    const lines = String(rawText || "").replace(/\r\n/g, "\n").replace(/\r/g, "\n").split("\n");
    const SHOT_RE = /^\s*#?(\d{1,4})(?:\s*[–—\-~至]\s*#?(\d{1,4}))?\s*\t(.+)$/;
    const MD_RE = /^\s*\|?\s*#?(\d{1,4})(?:\s*[–—\-~至]\s*#?(\d{1,4}))?\s*\|(.+)$/;
    const ACT_RE = /^\s*(第[一二三四五六七八九十0-9]+[幕章回节][：:\s].*|^\d+[A-Z]\.\s*.+)$/;
    const HDR_RE = /^\s*(镜号|编号|页码|序号)\s*[\t|]/;
    const SUBNUM_RE = /^\s*#?(\d{1,4})\s*[：:]\s*(.+)$/;
    const SPEAKER_RE = /^\s*([^\s：:「『"“”（）()]{1,16})(?:\s*[（(]([^）)]{1,45})[）)])?\s*[：:]\s*(.+)$/;
    const INNER_RE = /^\s*[（(](.+)[）)]\s*$/;

    const shots = [];
    let currentShot = null;
    let currentAct = "";

    for (const rawLine of lines) {
      const line = rawLine.trim();
      if (!line || HDR_RE.test(line)) continue;
      if (ACT_RE.test(line) && !rawLine.includes("\t") && !line.startsWith("#")) {
        currentAct = line;
        currentShot = null;
        continue;
      }
      if (line.startsWith("(注：") || line.startsWith("（注：")) {
        currentShot = null;
        continue;
      }
      const mTsv = rawLine.match(SHOT_RE);
      const mMd = mTsv ? null : rawLine.match(MD_RE);
      if (mTsv || mMd) {
        const m = mTsv || mMd;
        const sStart = Number(m[1]);
        const sEnd = m[2] ? Number(m[2]) : sStart;
        const cols = mTsv
          ? m[3].split("\t").map((c) => c.trim())
          : m[3].replace(/^\|+|\|+$/g, "").split("|").map((c) => c.trim());
        const dialogueCol = cols.length ? cols[cols.length - 1] : "";
        const sceneCol = cols.slice(0, -1).filter(Boolean).join(" · ");
        currentShot = {
          shot_start: sStart,
          shot_end: sEnd,
          act: currentAct,
          scene: sceneCol,
          dialogue_lines: dialogueCol ? [dialogueCol] : [],
        };
        shots.push(currentShot);
        continue;
      }
      if (currentShot) {
        if (
          SPEAKER_RE.test(line) ||
          INNER_RE.test(line) ||
          SUBNUM_RE.test(line) ||
          QUOTE_PAIRS.some(([lq]) => line.startsWith(lq))
        ) {
          currentShot.dialogue_lines.push(line);
        }
      }
    }

    const speakerCounts = new Map();
    for (const sh of shots) {
      for (const dl of sh.dialogue_lines) {
        const mSub = dl.match(SUBNUM_RE);
        const body = mSub ? mSub[2].trim() : dl;
        const mSp = body.match(SPEAKER_RE);
        if (mSp) {
          const sp = mSp[1].trim();
          if (!INVALID_SPEAKERS.has(sp)) {
            speakerCounts.set(sp, (speakerCounts.get(sp) || 0) + 1);
          }
        }
      }
    }

    const orderedSpeakers = [...speakerCounts.entries()].sort((a, b) => b[1] - a[1]).map((e) => e[0]);
    const defaultProtag = orderedSpeakers[0] || "角色A";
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
    let prevAct = "";

    for (const sh of shots) {
      const baseShot = sh.shot_start;
      const isActFirst = Boolean(sh.act && sh.act !== prevAct);
      if (sh.act) prevAct = sh.act;

      const [narText, nextKey] = suggestNarration(sh.scene, prevSceneKey);
      prevSceneKey = nextKey;
      if (narText) {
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
          enabled: isActFirst,
          scene_hint: sh.scene.slice(0, 80),
          needs_check: false,
        });
      }

      let lastSpeaker = "";
      const shotSpeakers = [];

      for (const dl of sh.dialogue_lines) {
        let targetShot = baseShot;
        let body = dl.trim();
        const mSub = body.match(SUBNUM_RE);
        if (mSub) {
          const subN = Number(mSub[1]);
          if (subN >= sh.shot_start && subN <= sh.shot_end) {
            targetShot = subN;
            body = mSub[2].trim();
          }
        }

        const mSp = body.match(SPEAKER_RE);
        if (mSp && !INVALID_SPEAKERS.has(mSp[1].trim())) {
          const spName = mSp[1].trim();
          lastSpeaker = spName;
          shotSpeakers.push(spName);
          const rid = ensureRole(spName);
          for (const [txt, isInner] of extractDialogueAndInner(mSp[3].trim())) {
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
          if (!inferred) {
            if (shotSpeakers.includes(defaultProtag)) inferred = defaultProtag;
            else if (lastSpeaker) inferred = lastSpeaker;
            else inferred = defaultProtag;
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
            needs_check: new Set(shotSpeakers).size > 1,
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

    // 自由剧本兜底
    if (!shots.length) {
      let sIdx = 1;
      for (const rawLine of lines) {
        const line = rawLine.trim();
        if (!line) continue;
        const mSp = line.match(SPEAKER_RE);
        if (mSp && !INVALID_SPEAKERS.has(mSp[1].trim())) {
          const spName = mSp[1].trim();
          const rid = ensureRole(spName);
          for (const [txt, isInner] of extractDialogueAndInner(mSp[3])) {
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
      const bw = Math.max(Math.round(imgW * 0.22), Math.min(Math.round(imgW * 0.60), targetW));
      const cpl = Math.max(4, (bw - fontSize * 1.2) / Math.max(12, fontSize));
      const nLines = Math.max(1, Math.ceil(eff / cpl));
      const bh = Math.round(nLines * fontSize * 1.38 + fontSize * 0.9);
      return [bw, Math.max(Math.round(fontSize * 1.8), Math.min(Math.round(imgH * 0.20), bh))];
    }

    const idealCpl = eff <= 8 ? Math.max(5, eff + 0.5) : eff <= 22 ? 10 : 12.5;
    const rawW = Math.round(idealCpl * fontSize * 1.08 + fontSize * 0.9);
    const bw = Math.max(Math.round(imgW * 0.22), Math.min(Math.round(imgW * 0.48), rawW));
    const cpl = Math.max(4, (bw - fontSize * 0.6) / Math.max(12, fontSize * 1.02));
    const nLines = Math.max(1, Math.ceil(eff / cpl));
    const bh = Math.round(nLines * fontSize * 1.34 + fontSize * 0.85);
    return [bw, Math.max(Math.round(fontSize * 1.9), Math.min(Math.round(imgH * 0.36), bh))];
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

  function drawTextBoxOnCtx(ctx, b, rolesMap, scale = 1, ox = 0, oy = 0, drawSelection = false, showOutline = false) {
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
    const fontFamily = `"PingFang SC", "Hiragino Sans GB", "Microsoft YaHei", "Noto Sans CJK SC", system-ui, sans-serif`;

    ctx.save();
    let fontSize = Math.max(8, st.size * scale);
    const minFont = Math.max(7, 10 * scale);
    let padX = 4, padY = 4, lines = [""], lineH = fontSize * 1.24, totalH = lineH, widest = 0;

    while (true) {
      ctx.font = `700 ${fontSize}px ${fontFamily}`;
      padX = st.bgEnabled ? Math.max(5, fontSize / 3) : Math.max(3, fontSize / 6);
      padY = st.bgEnabled ? Math.max(4, fontSize / 4) : Math.max(2, fontSize / 6);
      const availW = Math.max(10, bw - padX * 2);
      lines = wrapLines(ctx, text, availW);
      lineH = fontSize * 1.24;
      totalH = lines.length * lineH;
      widest = Math.max(...lines.map((ln) => ctx.measureText(ln).width), 0);
      if ((totalH <= bh - padY * 2 && widest <= availW) || fontSize <= minFont) break;
      fontSize = Math.max(minFont, fontSize - Math.max(1, 2 * scale));
    }

    if (st.bgEnabled && text) {
      const bgH = Math.min(bh, totalH + padY * 2);
      const bgW = Math.min(bw, widest + padX * 2);
      const by1 = sy1 + (bh - bgH) / 2;
      let bx1 = sx1 + (bw - bgW) / 2;
      if (st.align === "left") bx1 = sx1;
      else if (st.align === "right") bx1 = sx2 - bgW;
      drawRoundedRect(ctx, bx1, by1, bgW, bgH, Math.max(4, Math.min(16, bgH / 4)));
      ctx.fillStyle = hexToRgba(st.bgColor, st.bgOpacity);
      ctx.fill();
    }

    ctx.textBaseline = "top";
    ctx.lineJoin = "round";
    const startY = sy1 + (bh - totalH) / 2 + (lineH - fontSize) * 0.22;
    lines.forEach((ln, idx) => {
      const lw = ctx.measureText(ln).width;
      let tx = sx1 + (bw - lw) / 2;
      if (st.align === "left") tx = sx1 + padX;
      else if (st.align === "right") tx = sx2 - padX - lw;
      const ty = startY + idx * lineH;
      if (st.stroke) {
        ctx.lineWidth = Math.max(1.8, fontSize / 5.5);
        ctx.strokeStyle = st.strokeColor;
        ctx.strokeText(ln, tx, ty);
      }
      ctx.fillStyle = st.color;
      ctx.fillText(ln, tx, ty);
    });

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

  function compositeFullCanvas(workCanvas, boxes, rolesMap, wmImg, wmCfg) {
    const out = document.createElement("canvas");
    out.width = workCanvas.width;
    out.height = workCanvas.height;
    const octx = out.getContext("2d");
    octx.drawImage(workCanvas, 0, 0);
    for (const b of boxes || []) {
      if (b.enabled === false || !String(b.text || "").trim()) continue;
      drawTextBoxOnCtx(octx, b, rolesMap, 1, 0, 0, false, false);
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
    uid,
    decodeTextBytes,
    buildDefaultRoles,
    parseScriptLocal,
    enhanceItemsWithLLM,
    autoPlaceIncremental,
    applyBrushStrokeOnCanvas,
    resolveBoxStyle,
    drawTextBoxOnCtx,
    compositeFullCanvas,
    buildZipBlob,
  };
})();
