/* Censor Studio 手机全屏 PWA 控制器 */
(() => {
  "use strict";

  const E = window.CSEngine;
  const STORAGE_KEY = "cs_mobile_pwa_cfg_v1";

  const state = {
    // 图片列表：[{ id, name, file, origUrl, thumbUrl, workBlob, boxes: [], censored: false }]
    images: [],
    curIdx: -1,
    origCanvas: null,
    workCanvas: null,
    imgW: 0,
    imgH: 0,

    // 视图与工具
    tool: "brush", // brush | eraser | select
    brushBarOpen: false,
    hideText: false,
    zoom: 1,
    panX: 0,
    panY: 0,
    selectedBoxIdx: -1,

    // 涂抹与设置
    cfg: {
      effect: "mosaic",
      brushRadius: 34,
      strength: 5,
      solidColor: "#000000",
      globalFont: "marker",
      globalFontSize: 36,
      textStylePreset: "comic",
      textStrokeScale: 1.0,
      apiBase: "https://api.deepseek.com/v1",
      apiKey: "",
      apiModel: "deepseek-chat",
      polishStrength: "light",
      wmEnabled: false,
      wmPos: "bottom-right",
      wmOpacity: 60,
      wmScale: 15,
      expFormat: "image/png",
      expQuality: 98,
    },
    wmImg: null,

    // 角色与台词
    roles: E.buildDefaultRoles(["角色A", "角色B"]),
    scriptFilename: "",
    scriptItems: [],

    // 全局跨图撤销栈（最多 60 步，翻图绝不清空！）
    // { type: "boxes"|"censor", imgIdx, prevBoxes?, prevWorkBlob?, prevCensored?, label }
    globalHistory: [],

    // 多点触控状态
    pointers: new Map(),
    pinchStart: null,
    isStroking: false,
    strokePts: [],
    boxDrag: null, // { mode: "move"|"resize", startImg: [x,y], origRect: [...] }

    // 弹窗回调
    textModalCb: null,
    deferredInstallPrompt: null,
  };

  const $ = (id) => document.getElementById(id);
  const canvas = $("mCanvas");
  const ctx = canvas.getContext("2d");
  const stage = $("mStage");

  // -------------------- 工具辅助 --------------------
  function toast(msg, type = "info", ms = 2400) {
    const el = document.createElement("div");
    el.className = `m-toast ${type}`;
    el.textContent = msg;
    $("mToastWrap").appendChild(el);
    setTimeout(() => {
      el.style.opacity = "0";
      el.style.transition = "opacity 0.25s";
      setTimeout(() => el.remove(), 260);
    }, ms);
  }

  function escapeHtml(s) {
    return String(s ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
  }

  function loadCfg() {
    try {
      const saved = JSON.parse(localStorage.getItem(STORAGE_KEY) || "{}");
      Object.assign(state.cfg, saved);
    } catch (_) {}
  }

  function saveCfg() {
    try {
      localStorage.setItem(STORAGE_KEY, JSON.stringify(state.cfg));
    } catch (_) {}
  }

  function getTextRenderOpts() {
    return {
      fontKey: state.cfg.globalFont || "marker",
      stylePreset: state.cfg.textStylePreset || "comic",
      strokeScale: Number(state.cfg.textStrokeScale ?? 1.0),
    };
  }

  function preloadMobileFont(fontKey) {
    try {
      const info = E.resolveMobileFont(fontKey || state.cfg.globalFont || "marker");
      if (document.fonts && document.fonts.load) {
        document.fonts.load(`${info.weight || 400} 32px ${info.family}`).then(() => renderCanvas()).catch(() => {});
      }
    } catch (_) {}
  }

  function mimeToExt(mime) {
    if (mime === "image/png") return "png";
    if (mime === "image/webp") return "webp";
    return "jpg";
  }

  function rolesMap() {
    return new Map(state.roles.map((r) => [r.id, r]));
  }

  function getItemText(it) {
    return (it.use_polished && it.polished_text && it.polished_text.trim())
      ? it.polished_text.trim()
      : String(it.raw_text || "").trim();
  }

  function buildPlacedMap() {
    const map = new Map();
    state.images.forEach((im, imgIdx) => {
      (im.boxes || []).forEach((b) => {
        if (b.script_item_id) {
          if (!map.has(b.script_item_id)) map.set(b.script_item_id, []);
          const arr = map.get(b.script_item_id);
          if (!arr.includes(imgIdx)) arr.push(imgIdx);
        }
      });
    });
    return map;
  }

  function canvasToBlob(c, mime = "image/png", quality = 0.94) {
    return new Promise((resolve) => c.toBlob((b) => resolve(b), mime, quality));
  }

  function loadImageFromUrl(url) {
    return new Promise((resolve, reject) => {
      const img = new Image();
      img.onload = () => resolve(img);
      img.onerror = () => reject(new Error("图片加载失败"));
      img.src = url;
    });
  }

  function openSheet(id) { $(id).classList.remove("hidden"); }
  function closeSheet(id) { $(id).classList.add("hidden"); }

  function openTextModal(title, initialVal, cb) {
    $("mModalTextTitle").textContent = title;
    $("mModalTextarea").value = initialVal || "";
    state.textModalCb = cb;
    openSheet("mModalText");
    setTimeout(() => $("mModalTextarea").focus(), 60);
  }

  function showProgress(title, pct, msg) {
    $("mProgTitle").textContent = title;
    $("mProgBar").style.width = `${Math.max(4, Math.min(100, pct))}%`;
    $("mProgMsg").textContent = msg || "";
    openSheet("mModalProg");
  }

  function hideProgress() {
    closeSheet("mModalProg");
  }

  // -------------------- 全局跨图撤销 --------------------
  function updateUndoBtn() {
    const btn = $("mBtnUndo");
    if (!state.globalHistory.length) {
      btn.textContent = "↩️ 撤";
      return;
    }
    const top = state.globalHistory[state.globalHistory.length - 1];
    btn.textContent = top.imgIdx !== state.curIdx ? `↩️ 撤#${top.imgIdx + 1}` : "↩️ 撤";
  }

  function pushBoxUndo(label = "字框") {
    if (state.curIdx < 0) return;
    const im = state.images[state.curIdx];
    state.globalHistory.push({
      type: "boxes",
      imgIdx: state.curIdx,
      prevBoxes: JSON.parse(JSON.stringify(im.boxes || [])),
      label,
    });
    if (state.globalHistory.length > 60) state.globalHistory.shift();
    updateUndoBtn();
  }

  async function pushCensorUndo(label = "打码") {
    if (state.curIdx < 0 || !state.workCanvas) return;
    const im = state.images[state.curIdx];
    const snapBlob = im.censored ? await canvasToBlob(state.workCanvas, "image/png") : null;
    state.globalHistory.push({
      type: "censor",
      imgIdx: state.curIdx,
      prevWorkBlob: snapBlob,
      prevCensored: Boolean(im.censored),
      label,
    });
    if (state.globalHistory.length > 60) state.globalHistory.shift();
    updateUndoBtn();
  }

  async function performUndo() {
    if (!state.globalHistory.length) {
      toast("没有可撤销的操作", "warn", 1500);
      return;
    }
    const op = state.globalHistory.pop();
    updateUndoBtn();
    const im = state.images[op.imgIdx];
    if (!im) return;

    if (op.type === "boxes") {
      im.boxes = op.prevBoxes;
      if (op.imgIdx === state.curIdx) {
        state.selectedBoxIdx = -1;
        renderBoxBar();
        renderCanvas();
        toast(`↩️ 已撤销：${op.label}`, "info", 1500);
      } else {
        toast(`↩️ 已隔图撤销 图#${op.imgIdx + 1} 的「${op.label}」（台词已退回待嵌，点「⚡嵌本图」即可搬过来！）`, "success", 3200);
      }
      refreshPoolAndTicker();
      return;
    }

    if (op.type === "censor") {
      im.workBlob = op.prevWorkBlob;
      im.censored = op.prevCensored;
      if (op.imgIdx === state.curIdx && state.origCanvas && state.workCanvas) {
        const wctx = state.workCanvas.getContext("2d");
        if (op.prevWorkBlob) {
          const u = URL.createObjectURL(op.prevWorkBlob);
          const imgEl = await loadImageFromUrl(u);
          URL.revokeObjectURL(u);
          wctx.clearRect(0, 0, state.imgW, state.imgH);
          wctx.drawImage(imgEl, 0, 0, state.imgW, state.imgH);
        } else {
          wctx.clearRect(0, 0, state.imgW, state.imgH);
          wctx.drawImage(state.origCanvas, 0, 0);
        }
        renderCanvas();
        toast(`↩️ 已撤销：${op.label}`, "info", 1500);
      } else {
        toast(`↩️ 已隔图撤销 图#${op.imgIdx + 1} 的「${op.label}」`, "info", 2200);
      }
    }
  }

  // -------------------- 图片导入与内存友好切换 --------------------
  function naturalCompare(a, b) {
    return a.name.localeCompare(b.name, undefined, { numeric: true, sensitivity: "base" });
  }

  async function addImageFiles(fileList) {
    const files = Array.from(fileList || []).filter((f) => f.type.startsWith("image/") || /\.(jpe?g|png|webp|bmp)$/i.test(f.name));
    if (!files.length) return;
    files.sort(naturalCompare);

    const startLen = state.images.length;
    for (const f of files) {
      const url = URL.createObjectURL(f);
      state.images.push({
        id: E.uid(),
        name: f.name,
        file: f,
        origUrl: url,
        thumbUrl: url,
        workBlob: null,
        boxes: [],
        censored: false,
        selected: true, // 默认自动全选导出
      });
    }

    $("mEmpty").classList.add("hidden");
    $("mBtnPrev").classList.remove("hidden");
    $("mBtnNext").classList.remove("hidden");
    toast(`已载入 ${files.length} 张图片（共 ${state.images.length} 张）`, "success");

    if (startLen === 0) {
      await selectImage(0);
    } else {
      updatePosPill();
    }
  }

  async function persistCurrentWorkToBlob() {
    if (state.curIdx < 0 || !state.workCanvas) return;
    const im = state.images[state.curIdx];
    if (!im || !im.censored) return;
    im.workBlob = await canvasToBlob(state.workCanvas, "image/png");
  }

  async function selectImage(idx) {
    if (idx < 0 || idx >= state.images.length) return;
    await persistCurrentWorkToBlob();

    state.curIdx = idx;
    state.selectedBoxIdx = -1;
    renderBoxBar();
    updatePosPill();
    updateUndoBtn();

    const im = state.images[idx];
    try {
      const origEl = await loadImageFromUrl(im.origUrl);
      const w = origEl.naturalWidth || origEl.width;
      const h = origEl.naturalHeight || origEl.height;
      state.imgW = w;
      state.imgH = h;

      const oc = document.createElement("canvas");
      oc.width = w;
      oc.height = h;
      oc.getContext("2d").drawImage(origEl, 0, 0);
      state.origCanvas = oc;

      const wc = document.createElement("canvas");
      wc.width = w;
      wc.height = h;
      const wctx = wc.getContext("2d");
      if (im.workBlob) {
        const u = URL.createObjectURL(im.workBlob);
        const wEl = await loadImageFromUrl(u);
        URL.revokeObjectURL(u);
        wctx.drawImage(wEl, 0, 0, w, h);
      } else {
        wctx.drawImage(oc, 0, 0);
      }
      state.workCanvas = wc;

      fitCanvas();
      renderCanvas();
    } catch (e) {
      toast(`加载图片失败: ${e.message}`, "error");
    }
  }

  function updatePosPill() {
    $("mPosText").textContent = state.images.length ? `${state.curIdx + 1} / ${state.images.length}` : "0 / 0";
  }

  // -------------------- Canvas 几何与渲染 --------------------
  function resizeCanvas() {
    const rect = stage.getBoundingClientRect();
    const dpr = Math.min(window.devicePixelRatio || 1, 2.5);
    canvas.width = Math.max(1, Math.floor(rect.width * dpr));
    canvas.height = Math.max(1, Math.floor(rect.height * dpr));
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  }

  function fitCanvas() {
    if (!state.imgW || !state.imgH) return;
    const rect = stage.getBoundingClientRect();
    const pad = 12;
    const aw = Math.max(80, rect.width - pad * 2);
    const ah = Math.max(80, rect.height - pad * 2);
    state.zoom = Math.min(aw / state.imgW, ah / state.imgH, 2.5);
    state.panX = (rect.width - state.imgW * state.zoom) / 2;
    state.panY = (rect.height - state.imgH * state.zoom) / 2;
  }

  function screenToImg(sx, sy) {
    return [(sx - state.panX) / state.zoom, (sy - state.panY) / state.zoom];
  }

  function imgToScreen(ix, iy) {
    return [ix * state.zoom + state.panX, iy * state.zoom + state.panY];
  }

  function renderCanvas() {
    const rect = stage.getBoundingClientRect();
    ctx.clearRect(0, 0, rect.width, rect.height);
    if (!state.workCanvas) return;

    const dx = state.panX;
    const dy = state.panY;
    const dw = state.imgW * state.zoom;
    const dh = state.imgH * state.zoom;
    ctx.drawImage(state.workCanvas, dx, dy, dw, dh);

    // 涂抹中半透明轨迹预览
    if (state.isStroking && state.strokePts.length > 0) {
      ctx.save();
      ctx.beginPath();
      ctx.rect(dx, dy, dw, dh);
      ctx.clip();
      const rScr = state.cfg.brushRadius * state.zoom;
      ctx.lineCap = "round";
      ctx.lineJoin = "round";
      ctx.lineWidth = rScr * 2;
      ctx.strokeStyle = state.tool === "eraser" ? "rgba(52,211,153,0.45)" : "rgba(236,72,153,0.46)";
      ctx.fillStyle = ctx.strokeStyle;
      if (state.strokePts.length === 1) {
        const [sx, sy] = imgToScreen(state.strokePts[0][0], state.strokePts[0][1]);
        ctx.beginPath();
        ctx.arc(sx, sy, rScr, 0, Math.PI * 2);
        ctx.fill();
      } else {
        ctx.beginPath();
        state.strokePts.forEach(([px, py], i) => {
          const [sx, sy] = imgToScreen(px, py);
          if (i === 0) ctx.moveTo(sx, sy);
          else ctx.lineTo(sx, sy);
        });
        ctx.stroke();
      }
      ctx.restore();
    }

    // 独立嵌字层
    if (!state.hideText && state.curIdx >= 0) {
      const boxes = state.images[state.curIdx]?.boxes || [];
      const rmap = rolesMap();
      const showOutline = state.tool === "select";
      boxes.forEach((b, i) => {
        if (b.enabled === false) return;
        E.drawTextBoxOnCtx(ctx, b, rmap, state.zoom, state.panX, state.panY, i === state.selectedBoxIdx, showOutline, state.imgW, state.imgH, getTextRenderOpts());
      });
    }
  }

  // -------------------- 多点触控手势（双指缩放平移 + 单指涂抹/调框） --------------------
  function hitTestBox(sx, sy) {
    const boxes = state.images[state.curIdx]?.boxes || [];
    // 优先命中当前选中框的右下角大圆形缩放手柄
    if (state.selectedBoxIdx >= 0 && boxes[state.selectedBoxIdx]) {
      const b = boxes[state.selectedBoxIdx];
      const [rx, ry] = imgToScreen(b.box[2], b.box[3]);
      if (Math.hypot(sx - rx, sy - ry) <= 24) {
        return { idx: state.selectedBoxIdx, mode: "resize" };
      }
    }
    for (let i = boxes.length - 1; i >= 0; i--) {
      const b = boxes[i];
      if (b.enabled === false) continue;
      const [sx1, sy1] = imgToScreen(b.box[0], b.box[1]);
      const [sx2, sy2] = imgToScreen(b.box[2], b.box[3]);
      if (sx >= sx1 - 6 && sx <= sx2 + 6 && sy >= sy1 - 6 && sy <= sy2 + 6) {
        return { idx: i, mode: "move" };
      }
    }
    return null;
  }

  function bindTouchGestures() {
    canvas.addEventListener("pointerdown", (e) => {
      if (!state.workCanvas) return;
      e.preventDefault();
      canvas.setPointerCapture(e.pointerId);
      const rect = stage.getBoundingClientRect();
      const sx = e.clientX - rect.left;
      const sy = e.clientY - rect.top;
      state.pointers.set(e.pointerId, { x: sx, y: sy });

      // 收起笔刷浮条腾出视野
      if (state.brushBarOpen) {
        state.brushBarOpen = false;
        $("mBrushBar").classList.add("hidden");
      }

      // 两根手指：立刻进入双指捏合缩放平移，取消单指涂抹
      if (state.pointers.size === 2) {
        state.isStroking = false;
        state.strokePts = [];
        state.boxDrag = null;
        const pts = [...state.pointers.values()];
        const dist = Math.max(10, Math.hypot(pts[1].x - pts[0].x, pts[1].y - pts[0].y));
        const midX = (pts[0].x + pts[1].x) / 2;
        const midY = (pts[0].y + pts[1].y) / 2;
        state.pinchStart = { dist, midX, midY, zoom: state.zoom, panX: state.panX, panY: state.panY };
        renderCanvas();
        return;
      }

      if (state.pointers.size > 2) return;

      // 单指操作
      const [ix, iy] = screenToImg(sx, sy);
      if (state.tool === "brush" || state.tool === "eraser") {
        state.isStroking = true;
        state.strokePts = [[ix, iy]];
        renderCanvas();
      } else if (state.tool === "select") {
        const hit = hitTestBox(sx, sy);
        if (hit) {
          state.selectedBoxIdx = hit.idx;
          const b = state.images[state.curIdx].boxes[hit.idx];
          state.boxDrag = {
            mode: hit.mode,
            startImg: [ix, iy],
            origRect: [...b.box],
            moved: false,
          };
          renderBoxBar();
          renderCanvas();
        } else {
          state.selectedBoxIdx = -1;
          renderBoxBar();
          renderCanvas();
        }
      }
    });

    canvas.addEventListener("pointermove", (e) => {
      if (!state.pointers.has(e.pointerId)) return;
      e.preventDefault();
      const rect = stage.getBoundingClientRect();
      const sx = e.clientX - rect.left;
      const sy = e.clientY - rect.top;
      state.pointers.set(e.pointerId, { x: sx, y: sy });

      if (state.pointers.size === 2 && state.pinchStart) {
        const pts = [...state.pointers.values()];
        const dist = Math.max(10, Math.hypot(pts[1].x - pts[0].x, pts[1].y - pts[0].y));
        const midX = (pts[0].x + pts[1].x) / 2;
        const midY = (pts[0].y + pts[1].y) / 2;
        const newZoom = Math.max(0.2, Math.min(8, state.pinchStart.zoom * (dist / state.pinchStart.dist)));
        const scaleRatio = newZoom / state.pinchStart.zoom;
        state.panX = midX - (state.pinchStart.midX - state.pinchStart.panX) * scaleRatio;
        state.panY = midY - (state.pinchStart.midY - state.pinchStart.panY) * scaleRatio;
        state.zoom = newZoom;
        renderCanvas();
        return;
      }

      if (state.pointers.size !== 1) return;
      const [ix, iy] = screenToImg(sx, sy);

      if (state.isStroking) {
        const last = state.strokePts[state.strokePts.length - 1];
        if (!last || Math.hypot(ix - last[0], iy - last[1]) >= 2.5) {
          state.strokePts.push([ix, iy]);
          renderCanvas();
        }
        return;
      }

      if (state.boxDrag && state.selectedBoxIdx >= 0) {
        const b = state.images[state.curIdx]?.boxes[state.selectedBoxIdx];
        if (!b) return;
        const dx = ix - state.boxDrag.startImg[0];
        const dy = iy - state.boxDrag.startImg[1];
        if (!state.boxDrag.moved && Math.hypot(dx, dy) > 3) {
          pushBoxUndo(state.boxDrag.mode === "resize" ? "缩放字框" : "移动字框");
          state.boxDrag.moved = true;
        }
        const [ox1, oy1, ox2, oy2] = state.boxDrag.origRect;
        if (state.boxDrag.mode === "move") {
          const bw = ox2 - ox1;
          const bh = oy2 - oy1;
          const nx1 = Math.max(0, Math.min(state.imgW - bw, ox1 + dx));
          const ny1 = Math.max(0, Math.min(state.imgH - bh, oy1 + dy));
          b.box = [Math.round(nx1), Math.round(ny1), Math.round(nx1 + bw), Math.round(ny1 + bh)];
        } else {
          const nx2 = Math.max(ox1 + 40, Math.min(state.imgW, ox2 + dx));
          const ny2 = Math.max(oy1 + 32, Math.min(state.imgH, oy2 + dy));
          b.box = [Math.round(ox1), Math.round(oy1), Math.round(nx2), Math.round(ny2)];
        }
        renderCanvas();
      }
    });

    const onPointerEnd = async (e) => {
      if (!state.pointers.has(e.pointerId)) return;
      state.pointers.delete(e.pointerId);
      if (state.pointers.size < 2) state.pinchStart = null;

      if (state.boxDrag) {
        state.boxDrag = null;
        return;
      }

      if (state.isStroking) {
        state.isStroking = false;
        const pts = state.strokePts;
        state.strokePts = [];
        if (pts.length > 0 && state.workCanvas && state.origCanvas) {
          await pushCensorUndo(state.tool === "eraser" ? "橡皮擦" : "涂抹打码");
          const ok = E.applyBrushStrokeOnCanvas(state.workCanvas, state.origCanvas, pts, {
            radius: state.cfg.brushRadius,
            effect: state.cfg.effect,
            strength: state.cfg.strength,
            erase: state.tool === "eraser",
            solidColor: state.cfg.solidColor,
          });
          if (ok) {
            state.images[state.curIdx].censored = true;
          }
        }
        renderCanvas();
      }
    };

    canvas.addEventListener("pointerup", onPointerEnd);
    canvas.addEventListener("pointercancel", onPointerEnd);

    // 兼容桌面鼠标滚轮调试
    canvas.addEventListener("wheel", (e) => {
      if (!state.workCanvas) return;
      e.preventDefault();
      const rect = stage.getBoundingClientRect();
      const sx = e.clientX - rect.left;
      const sy = e.clientY - rect.top;
      const factor = e.deltaY < 0 ? 1.15 : 1 / 1.15;
      const nz = Math.max(0.2, Math.min(8, state.zoom * factor));
      state.panX = sx - (sx - state.panX) * (nz / state.zoom);
      state.panY = sy - (sy - state.panY) * (nz / state.zoom);
      state.zoom = nz;
      renderCanvas();
    }, { passive: false });
  }

  // -------------------- 工具切换与字框快捷浮条 --------------------
  function setTool(tool, toggleBrushBar = false) {
    const same = state.tool === tool;
    state.tool = tool;
    document.querySelectorAll(".m-nav-item[data-tool]").forEach((el) => {
      el.classList.toggle("active", el.dataset.tool === tool);
    });
    if ((tool === "brush" || tool === "eraser") && same && toggleBrushBar) {
      state.brushBarOpen = !state.brushBarOpen;
      $("mBrushBar").classList.toggle("hidden", !state.brushBarOpen);
    } else if (tool === "select") {
      state.brushBarOpen = false;
      $("mBrushBar").classList.add("hidden");
    } else if (tool === "brush" || tool === "eraser") {
      state.brushBarOpen = true;
      $("mBrushBar").classList.remove("hidden");
    }
    if (tool !== "select") {
      state.selectedBoxIdx = -1;
      renderBoxBar();
    }
    renderCanvas();
  }

  function renderBoxBar() {
    const im = state.images[state.curIdx];
    const b = im && state.selectedBoxIdx >= 0 ? im.boxes[state.selectedBoxIdx] : null;
    if (!b) {
      $("mBoxBar").classList.add("hidden");
      return;
    }
    $("mBoxBar").classList.remove("hidden");
    const sel = $("mBoxRoleSel");
    sel.innerHTML = state.roles.map((r) => `<option value="${r.id}">${escapeHtml(r.name)}</option>`).join("");
    sel.value = b.role_id || state.roles[0]?.id || "";
  }

  // -------------------- 提词条、台词池与审稿抽屉 --------------------
  function refreshPoolAndTicker() {
    const pmap = buildPlacedMap();
    const enabled = state.scriptItems.filter((it) => it.enabled !== false && getItemText(it));
    const placedCnt = enabled.filter((it) => pmap.has(it.id)).length;
    const remain = enabled.length - placedCnt;

    // 底部角标
    const badge = $("mPoolBadge");
    if (remain > 0) {
      badge.textContent = String(remain);
      badge.classList.remove("hidden");
    } else {
      badge.classList.add("hidden");
    }

    // 底部悬浮下一条待嵌提词条
    const nextItem = enabled.find((it) => !pmap.has(it.id));
    if (nextItem && state.images.length > 0) {
      const rmap = rolesMap();
      const role = rmap.get(nextItem.role_id) || { color: "#FF3B7F", name: nextItem.role_name || "角色" };
      $("mTickerDot").style.background = role.color;
      $("mTickerRole").textContent = role.name + (nextItem.is_inner ? " (内心)" : "");
      $("mTickerShot").textContent = `#${String(nextItem.shot_num || 1).padStart(3, "0")}`;
      $("mTickerProg").textContent = `已嵌 ${placedCnt}/${enabled.length}`;
      $("mTickerText").textContent = getItemText(nextItem);
      $("mTicker").classList.remove("hidden");
    } else {
      $("mTicker").classList.add("hidden");
    }

    // 抽屉开着时同步刷新
    if (!$("sheetPool").classList.contains("hidden")) {
      renderPoolDrawer(pmap, enabled, nextItem);
      renderReviewDrawer(pmap);
    }
  }

  function renderPoolDrawer(pmap, enabled, nextItem) {
    const listEl = $("mPoolList");
    if (!enabled.length) {
      listEl.innerHTML = `<div class="m-muted" style="text-align:center;padding:40px 16px;line-height:1.8;">
        暂无待嵌台词。<br/>点击上方「📝 审稿 & AI润色」导入分镜文档或粘贴文本即可开始！
      </div>`;
      return;
    }

    const onlyUnplaced = $("mPoolOnlyUnplaced").checked;
    const q = ($("mPoolSearch").value || "").trim().toLowerCase();
    const filtered = enabled.filter((it) => {
      if (onlyUnplaced && pmap.has(it.id)) return false;
      if (q) {
        const hay = `${it.shot_num} ${it.role_name} ${getItemText(it)} ${it.scene_hint || ""}`.toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    });

    if (!filtered.length) {
      listEl.innerHTML = `<div class="m-muted" style="text-align:center;padding:40px 16px;">${
        onlyUnplaced ? "🎉 审核通过的台词已全部嵌完！" : "没有匹配的台词"
      }</div>`;
      return;
    }

    const rmap = rolesMap();
    const groups = new Map();
    filtered.forEach((it) => {
      const k = Number(it.shot_num || 1);
      if (!groups.has(k)) groups.set(k, []);
      groups.get(k).push(it);
    });

    const nextShot = nextItem ? Number(nextItem.shot_num || 1) : -1;
    listEl.innerHTML = "";
    const frag = document.createDocumentFragment();

    groups.forEach((items, shotNum) => {
      const unplacedInGroup = items.filter((it) => !pmap.has(it.id));
      const gDiv = document.createElement("div");
      gDiv.className = "mp-group" + (shotNum === nextShot && unplacedInGroup.length ? " next-up" : "");
      const hint = items.find((x) => x.scene_hint)?.scene_hint || "";

      const head = document.createElement("div");
      head.className = "mp-group-head";
      head.innerHTML = `
        <span class="mp-group-title">#${String(shotNum).padStart(3, "0")}<small>${escapeHtml(hint.slice(0, 18))}</small></span>
        <button class="m-btn m-btn-xs m-btn-primary btn-g-place" ${!unplacedInGroup.length ? "disabled" : ""}>+ 本镜全嵌(${unplacedInGroup.length})</button>
      `;
      head.querySelector(".btn-g-place").addEventListener("click", () => {
        placeItemsToCurrent(unplacedInGroup.map((x) => x.id));
        closeSheet("sheetPool");
      });
      gDiv.appendChild(head);

      items.forEach((it) => {
        const idxs = pmap.get(it.id) || [];
        const placed = idxs.length > 0;
        const role = rmap.get(it.role_id) || { color: "#FF3B7F", name: it.role_name || "角色" };
        const txt = getItemText(it);

        const row = document.createElement("div");
        row.className = "mp-item" + (placed ? " placed" : "") + (nextItem && it.id === nextItem.id ? " next-item" : "");
        row.innerHTML = `
          <div class="mp-item-top">
            <span class="mp-item-role">
              <span class="m-dot" style="background:${role.color}"></span>
              <span>${escapeHtml(role.name)}</span>
              ${it.is_inner ? `<span class="mp-tag inner">内心</span>` : ""}
              ${(it.kind === "narration" || it.role_id === E.NARRATION_ROLE_ID) ? `<span class="mp-tag nar">背景/时间</span>` : ""}
            </span>
            <div style="display:flex;gap:5px;align-items:center;">
              ${placed
                ? `<span class="mp-tag ok btn-jump">✓ 图#${idxs.map((i) => i + 1).join(",")}</span>
                   <button class="m-btn m-btn-xs btn-unplace">↩️</button>`
                : `<button class="m-btn m-btn-xs m-btn-primary btn-one">+ 嵌本图</button>`
              }
            </div>
          </div>
          <div class="mp-item-text">${escapeHtml(txt)}</div>
        `;
        const bOne = row.querySelector(".btn-one");
        if (bOne) {
          bOne.addEventListener("click", () => {
            placeItemsToCurrent([it.id]);
            closeSheet("sheetPool");
          });
        }
        const bUn = row.querySelector(".btn-unplace");
        if (bUn) {
          bUn.addEventListener("click", () => unplaceItem(it.id));
        }
        const bJump = row.querySelector(".btn-jump");
        if (bJump && idxs.length) {
          bJump.addEventListener("click", () => {
            closeSheet("sheetPool");
            selectImage(idxs[0]);
          });
        }
        gDiv.appendChild(row);
      });
      frag.appendChild(gDiv);
    });
    listEl.appendChild(frag);
  }

  function renderReviewDrawer(pmap) {
    const listEl = $("mReviewList");
    const total = state.scriptItems.length;
    const enabledCnt = state.scriptItems.filter((it) => it.enabled !== false).length;
    $("mRevStats").textContent = `共 ${total} 条 · 已勾 ${enabledCnt} 条`;

    if (!total) {
      listEl.innerHTML = `<div class="m-muted" style="text-align:center;padding:40px 16px;line-height:1.8;">
        点击上方「📄 导入文档」或「📋 粘贴文本」<br/>自动拆出角色、心理独白（同色）与背景/时间（第三色）。
      </div>`;
      return;
    }

    const roleOpts = state.roles.map((r) => `<option value="${r.id}">${escapeHtml(r.name)}</option>`).join("");
    listEl.innerHTML = "";
    const frag = document.createDocumentFragment();
    state.scriptItems.forEach((it) => {
      const hasPol = Boolean(it.polished_text && it.polished_text.trim());
      const usePol = Boolean(it.use_polished && hasPol);
      const val = usePol ? it.polished_text : it.raw_text;

      const card = document.createElement("div");
      card.className = "mr-card" + (it.enabled === false ? " disabled" : "");
      card.innerHTML = `
        <div class="mr-head">
          <label class="m-chk">
            <input type="checkbox" class="mr-chk" ${it.enabled !== false ? "checked" : ""} />
            <b>#${String(it.shot_num || 1).padStart(3, "0")}</b>
          </label>
          <select class="mr-role m-sel-sm">${roleOpts}</select>
          <button class="m-btn m-btn-xs mr-del">🗑️</button>
        </div>
        <textarea class="mr-ta" rows="2">${escapeHtml(val)}</textarea>
        ${hasPol ? `
          <div class="mr-diff">
            <button class="m-btn m-btn-xs mr-toggle">${usePol ? "当前: AI润色（点切原文）" : "当前: 原文（点切AI润色）"}</button>
            <span style="overflow:hidden;text-overflow:ellipsis;white-space:nowrap;">${escapeHtml(usePol ? "原:" + it.raw_text : "润:" + it.polished_text)}</span>
          </div>` : ""}
      `;
      card.querySelector(".mr-chk").addEventListener("change", (e) => {
        it.enabled = e.target.checked;
        card.classList.toggle("disabled", !it.enabled);
        refreshPoolAndTicker();
      });
      const rSel = card.querySelector(".mr-role");
      rSel.value = it.role_id || state.roles[0]?.id || "";
      rSel.addEventListener("change", () => {
        const nr = rolesMap().get(rSel.value);
        if (nr) {
          it.role_id = nr.id;
          it.role_name = nr.name;
          it.kind = nr.is_narration ? "narration" : (it.is_inner ? "inner" : "dialogue");
          refreshPoolAndTicker();
        }
      });
      const ta = card.querySelector(".mr-ta");
      ta.addEventListener("input", () => {
        if (usePol) it.polished_text = ta.value;
        else it.raw_text = ta.value;
        refreshPoolAndTicker();
      });
      const tog = card.querySelector(".mr-toggle");
      if (tog) {
        tog.addEventListener("click", () => {
          it.use_polished = !it.use_polished;
          renderReviewDrawer(pmap);
          refreshPoolAndTicker();
        });
      }
      card.querySelector(".mr-del").addEventListener("click", () => {
        const idx = state.scriptItems.findIndex((x) => x.id === it.id);
        if (idx >= 0) state.scriptItems.splice(idx, 1);
        refreshPoolAndTicker();
      });
      frag.appendChild(card);
    });
    listEl.appendChild(frag);
  }

  function placeItemsToCurrent(itemIds) {
    if (state.curIdx < 0 || !state.origCanvas) {
      toast("请先点左上角「📂 选图」选择图片！", "warn");
      return;
    }
    const byId = new Map(state.scriptItems.map((it) => [it.id, it]));
    const newItems = [];
    for (const sid of itemIds) {
      const it = byId.get(sid);
      if (!it) continue;
      const txt = getItemText(it);
      if (!txt) continue;
      newItems.push({
        id: E.uid(),
        script_item_id: it.id,
        role_id: it.role_id,
        kind: it.kind,
        is_inner: Boolean(it.is_inner),
        text: txt,
        enabled: true,
        box: [40, 40, 300, 130],
        size: null,
        color: "",
        stroke: null,
        stroke_color: "",
        align: "",
        bg_enabled: null,
      });
    }
    if (!newItems.length) return;

    pushBoxUndo(newItems.length > 1 ? `整镜嵌字(${newItems.length}条)` : "嵌字");
    const im = state.images[state.curIdx];
    im.boxes = E.autoPlaceIncremental(state.origCanvas, im.boxes || [], newItems, rolesMap());
    state.selectedBoxIdx = im.boxes.length - 1;
    renderBoxBar();
    renderCanvas();
    refreshPoolAndTicker();
    toast(`已嵌入 ${newItems.length} 条到图 #${state.curIdx + 1}`, "success", 1600);
  }

  function unplaceItem(sid) {
    let removed = 0;
    state.images.forEach((im, idx) => {
      const before = im.boxes.length;
      im.boxes = im.boxes.filter((b) => b.script_item_id !== sid);
      if (im.boxes.length !== before) {
        removed++;
        if (idx === state.curIdx) {
          state.selectedBoxIdx = -1;
          renderBoxBar();
          renderCanvas();
        }
      }
    });
    if (removed) {
      refreshPoolAndTicker();
      toast("已撤回该条台词，恢复待嵌状态", "info", 1600);
    }
  }

  function placeNextOne() {
    const pmap = buildPlacedMap();
    const next = state.scriptItems.find((it) => it.enabled !== false && getItemText(it) && !pmap.has(it.id));
    if (!next) { toast("已全部嵌完！", "info"); return; }
    placeItemsToCurrent([next.id]);
  }

  function placeNextShot() {
    const pmap = buildPlacedMap();
    const first = state.scriptItems.find((it) => it.enabled !== false && getItemText(it) && !pmap.has(it.id));
    if (!first) { toast("已全部嵌完！", "info"); return; }
    const sn = Number(first.shot_num || 1);
    const ids = state.scriptItems
      .filter((it) => it.enabled !== false && getItemText(it) && !pmap.has(it.id) && Number(it.shot_num || 1) === sn)
      .map((it) => it.id);
    placeItemsToCurrent(ids);
  }

  // -------------------- 角色配色 & 缩略图 & 导出 --------------------
  function renderRolesDrawer() {
    const wrap = $("mRolesList");
    wrap.innerHTML = "";
    state.roles.forEach((role, rIdx) => {
      const row = document.createElement("div");
      row.className = "m-role-row" + (role.is_narration ? " nar" : "");
      row.innerHTML = `
        <div class="m-role-top">
          <input type="text" class="mr-name" value="${escapeHtml(role.name)}" ${role.is_narration ? "readonly" : ""} style="flex:1;padding:5px 8px;" />
          <button class="m-btn m-btn-xs m-btn-primary mr-ins">+ 插本图</button>
          ${role.is_narration ? "" : `<button class="m-btn m-btn-xs mr-del">✕</button>`}
        </div>
        <div class="m-role-opts">
          <label class="m-chk">字色 <input type="color" class="mr-col" value="${role.color}" /></label>
          <label class="m-chk"><input type="checkbox" class="mr-str" ${role.stroke !== false ? "checked" : ""} /> 描边 <input type="color" class="mr-scol" value="${role.stroke_color || "#FFFFFF"}" /></label>
          <label class="m-chk"><input type="checkbox" class="mr-bg" ${role.bg_enabled ? "checked" : ""} /> 底条</label>
        </div>
      `;
      row.querySelector(".mr-name").addEventListener("input", (e) => { role.name = e.target.value; renderCanvas(); refreshPoolAndTicker(); });
      row.querySelector(".mr-col").addEventListener("input", (e) => { role.color = e.target.value; renderCanvas(); refreshPoolAndTicker(); });
      row.querySelector(".mr-str").addEventListener("change", (e) => { role.stroke = e.target.checked; renderCanvas(); });
      row.querySelector(".mr-scol").addEventListener("input", (e) => { role.stroke_color = e.target.value; renderCanvas(); });
      row.querySelector(".mr-bg").addEventListener("change", (e) => { role.bg_enabled = e.target.checked; renderCanvas(); });
      row.querySelector(".mr-ins").addEventListener("click", () => {
        closeSheet("sheetSettings");
        if (state.curIdx < 0 || !state.origCanvas) { toast("请先选图", "warn"); return; }
        pushBoxUndo("新建字框");
        const im = state.images[state.curIdx];
        const sample = {
          id: E.uid(),
          role_id: role.id,
          kind: role.is_narration ? "narration" : "dialogue",
          text: role.is_narration ? "次日 · 放学后" : "新台词",
          enabled: true,
          box: [40, 40, 300, 120],
        };
        im.boxes = E.autoPlaceIncremental(state.origCanvas, im.boxes || [], [sample], rolesMap());
        state.selectedBoxIdx = im.boxes.length - 1;
        setTool("select");
        renderBoxBar();
        renderCanvas();
        openTextModal("编辑新字框", sample.text, (val) => {
          im.boxes[state.selectedBoxIdx].text = val;
          renderCanvas();
        });
      });
      const del = row.querySelector(".mr-del");
      if (del) {
        del.addEventListener("click", () => {
          const others = state.roles.filter((r) => r.id !== role.id && !r.is_narration);
          if (!others.length) { toast("至少保留一个角色", "warn"); return; }
          const target = others[0];
          state.images.forEach((im) => im.boxes.forEach((b) => { if (b.role_id === role.id) b.role_id = target.id; }));
          state.scriptItems.forEach((it) => { if (it.role_id === role.id) { it.role_id = target.id; it.role_name = target.name; } });
          state.roles.splice(rIdx, 1);
          renderRolesDrawer();
          renderCanvas();
          refreshPoolAndTicker();
        });
      }
      wrap.appendChild(row);
    });
  }

  function updateMobileExportStats() {
    const total = state.images.length;
    const sel = state.images.filter((im) => im.selected !== false).length;
    if ($("mThumbSelStat")) $("mThumbSelStat").textContent = `导出已选 ${sel}/${total}`;
    if ($("mThumbSelectAll")) {
      $("mThumbSelectAll").checked = total > 0 && sel === total;
      $("mThumbSelectAll").indeterminate = sel > 0 && sel < total;
    }
    if ($("mBtnExpZip")) {
      $("mBtnExpZip").textContent = `📦 打包导出已选 ${sel} 张（自动 001~${String(Math.max(1, sel)).padStart(3, "0")}）`;
    }
  }

  function swapMobileImages(i, j) {
    if (i < 0 || j < 0 || i >= state.images.length || j >= state.images.length || i === j) return;
    [state.images[i], state.images[j]] = [state.images[j], state.images[i]];
    // 同步维护当前图索引与跨图撤销历史栈
    if (state.curIdx === i) state.curIdx = j;
    else if (state.curIdx === j) state.curIdx = i;
    state.globalHistory.forEach((op) => {
      if (op.imgIdx === i) op.imgIdx = j;
      else if (op.imgIdx === j) op.imgIdx = i;
    });
    updatePosPill();
    updateUndoBtn();
    renderThumbsDrawer();
    refreshPoolAndTicker();
  }

  function renderThumbsDrawer() {
    $("mThumbTotal").textContent = String(state.images.length);
    updateMobileExportStats();
    const grid = $("mThumbGrid");
    grid.innerHTML = "";
    const n = state.images.length;
    const frag = document.createDocumentFragment();
    state.images.forEach((im, idx) => {
      const checked = im.selected !== false;
      const card = document.createElement("div");
      card.className = "m-thumb-card" + (idx === state.curIdx ? " active" : "") + (checked ? "" : " unchecked");
      card.innerHTML = `
        <button class="m-thumb-chk ${checked ? "checked" : ""}" title="勾选参与批量导出">${checked ? "✓" : ""}</button>
        <img loading="lazy" src="${im.thumbUrl}" />
        <div class="m-thumb-meta">
          <span>#${idx + 1} ${im.boxes.length ? im.boxes.length + "字" : ""}${im.censored ? "码" : ""}</span>
          <span class="m-thumb-ord">
            <button class="m-ord-btn btn-ord-prev" ${idx === 0 ? "disabled" : ""} title="前移">◀</button>
            <button class="m-ord-btn btn-ord-next" ${idx === n - 1 ? "disabled" : ""} title="后移">▶</button>
          </span>
        </div>
      `;
      card.querySelector(".m-thumb-chk").addEventListener("click", (e) => {
        e.stopPropagation();
        im.selected = !checked;
        renderThumbsDrawer();
      });
      card.querySelector(".btn-ord-prev").addEventListener("click", (e) => {
        e.stopPropagation();
        swapMobileImages(idx, idx - 1);
      });
      card.querySelector(".btn-ord-next").addEventListener("click", (e) => {
        e.stopPropagation();
        swapMobileImages(idx, idx + 1);
      });
      card.addEventListener("click", () => {
        closeSheet("sheetThumbs");
        selectImage(idx);
      });
      frag.appendChild(card);
    });
    grid.appendChild(frag);
  }

  async function buildFinalCanvasForIndex(idx) {
    const im = state.images[idx];
    let wc;
    if (idx === state.curIdx && state.workCanvas) {
      wc = state.workCanvas;
    } else {
      const srcUrl = im.workBlob ? URL.createObjectURL(im.workBlob) : im.origUrl;
      const el = await loadImageFromUrl(srcUrl);
      if (im.workBlob) URL.revokeObjectURL(srcUrl);
      wc = document.createElement("canvas");
      wc.width = el.naturalWidth || el.width;
      wc.height = el.naturalHeight || el.height;
      wc.getContext("2d").drawImage(el, 0, 0);
    }
    return E.compositeFullCanvas(wc, im.boxes, rolesMap(), state.wmImg, {
      enabled: state.cfg.wmEnabled,
      position: state.cfg.wmPos,
      opacity: state.cfg.wmOpacity,
      scale: state.cfg.wmScale,
    }, getTextRenderOpts());
  }

  function triggerDownload(blob, filename) {
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 4000);
  }

  async function exportSingle() {
    if (state.curIdx < 0) return;
    const im = state.images[state.curIdx];
    const mime = state.cfg.expFormat || "image/png";
    const ext = mimeToExt(mime);
    const outC = await buildFinalCanvasForIndex(state.curIdx);
    const blob = await canvasToBlob(outC, mime, Number(state.cfg.expQuality || 98) / 100);
    const fname = `${im.name.replace(/\.[^.]+$/, "")}_out.${ext}`;

    // 手机优先调用系统分享面板（iOS/Android 可一键存相册）
    try {
      const f = new File([blob], fname, { type: mime });
      if (navigator.canShare && navigator.canShare({ files: [f] })) {
        await navigator.share({ files: [f], title: fname });
        closeSheet("sheetExport");
        toast("已调用系统保存/分享", "success");
        return;
      }
    } catch (err) {
      if (err && err.name === "AbortError") return;
    }
    triggerDownload(blob, fname);
    closeSheet("sheetExport");
    toast(`已下载：${fname}`, "success");
  }

  async function exportBatchZip() {
    if (!state.images.length) return;
    await persistCurrentWorkToBlob();
    const indices = state.images
      .map((im, i) => ({ im, i }))
      .filter(({ im }) => im.selected !== false)
      .map(({ i }) => i);

    if (!indices.length) {
      toast("请先在顶部图包网格中勾选至少一张图片", "warn");
      return;
    }

    closeSheet("sheetExport");
    const mime = state.cfg.expFormat || "image/png";
    const ext = mimeToExt(mime);
    const q = Number(state.cfg.expQuality || 98) / 100;
    const padW = Math.max(3, String(indices.length).length);
    const entries = [];

    try {
      for (let k = 0; k < indices.length; k++) {
        const idx = indices[k];
        showProgress("📦 正在按剧情顺序打包...", Math.round(((k + 1) / indices.length) * 95), `合成第 ${k + 1} / ${indices.length} 张...`);
        const outC = await buildFinalCanvasForIndex(idx);
        const blob = await canvasToBlob(outC, mime, q);
        const bytes = new Uint8Array(await blob.arrayBuffer());
        // 自动从 1 开始按当前剧情顺序连续重命名（001.jpg, 002.jpg...）
        entries.push({ name: `${String(k + 1).padStart(padW, "0")}.${ext}`, bytes });
      }
      showProgress("📦 生成 ZIP 压缩包...", 98, "即将完成...");
      const zipBlob = E.buildZipBlob(entries);
      hideProgress();
      triggerDownload(zipBlob, `CensorStudio_${entries.length}张.zip`);
      toast(`🎉 已按顺序重命名(001~${String(entries.length).padStart(padW, "0")})并打包导出！`, "success", 3600);
    } catch (e) {
      hideProgress();
      toast(`打包失败: ${e.message}`, "error");
    }
  }

  // -------------------- 文档加载与 DeepSeek 润色 --------------------
  function handleScriptTextLoaded(rawText, filename) {
    const res = E.parseScriptLocal(rawText);
    state.scriptFilename = filename || "已导入文档";
    state.scriptItems = res.items || [];
    state.roles = res.roles || state.roles;
    const gSz = Number(state.cfg.globalFontSize || 36);
    state.roles.forEach((r) => { r.size = gSz; });
    renderRolesDrawer();
    refreshPoolAndTicker();
    openSheet("sheetPool");
    switchPoolSub("review");
    toast(`解析成功：${res.shots_count} 镜 / ${state.scriptItems.length} 条台词`, "success", 3200);
  }

  function switchPoolSub(sub) {
    $("subBtnPool").classList.toggle("active", sub === "pool");
    $("subBtnReview").classList.toggle("active", sub === "review");
    $("subPoolBody").classList.toggle("hidden", sub !== "pool");
    $("subReviewBody").classList.toggle("hidden", sub !== "review");
    refreshPoolAndTicker();
  }

  async function runMobileAI() {
    if (!state.cfg.apiKey || !state.cfg.apiKey.trim()) {
      toast("请先在「🎨 角色/设置」填写 DeepSeek API Key", "warn", 3200);
      closeSheet("sheetPool");
      openSheet("sheetSettings");
      return;
    }
    const targets = state.scriptItems.filter((it) => it.enabled !== false);
    if (!targets.length) {
      toast("没有已勾选的台词可处理", "warn");
      return;
    }
    state.cfg.polishStrength = $("mPolishStrength").value;
    saveCfg();
    try {
      showProgress("🤖 DeepSeek 校对润色中...", 8, "正在连接 API...");
      const res = await E.enhanceItemsWithLLM(targets, state.roles, state.cfg, (done, total, msg) => {
        showProgress("🤖 DeepSeek 校对润色中...", Math.round(((done + 0.5) / Math.max(1, total)) * 100), msg);
      });
      hideProgress();
      refreshPoolAndTicker();
      toast(`AI 完成：更新 ${res.updated} 条${res.errors.length ? `（${res.errors.length}批失败）` : ""}`, "success", 3500);
    } catch (e) {
      hideProgress();
      toast(`AI 润色失败: ${e.message}`, "error", 4000);
    }
  }

  // -------------------- 事件绑定与 PWA 注册 --------------------
  function bindEvents() {
    bindTouchGestures();

    // 选图 & 选文档
    const pickImg = () => $("filePickImages").click();
    const pickDoc = () => $("filePickScript").click();
    $("mBtnPickImages").addEventListener("click", pickImg);
    $("mEmptyPickImg").addEventListener("click", pickImg);
    $("mThumbAddMore").addEventListener("click", pickImg);
    $("filePickImages").addEventListener("change", (e) => {
      addImageFiles(e.target.files);
      e.target.value = "";
    });

    $("mBtnPickScript").addEventListener("click", () => {
      openSheet("sheetPool");
      switchPoolSub(state.scriptItems.length ? "pool" : "review");
    });
    $("mEmptyPickDoc").addEventListener("click", pickDoc);
    $("mRevPickFile").addEventListener("click", pickDoc);
    $("filePickScript").addEventListener("change", async (e) => {
      const f = e.target.files?.[0];
      e.target.value = "";
      if (!f) return;
      const buf = await f.arrayBuffer();
      const txt = E.decodeTextBytes(buf);
      handleScriptTextLoaded(txt, f.name);
    });

    $("mRevPaste").addEventListener("click", () => {
      openTextModal("粘贴分镜表 / 台词文本", "", (txt) => {
        if (txt.trim()) handleScriptTextLoaded(txt, "粘贴的文档.txt");
      });
    });

    // 顶栏操作
    $("mPosPill").addEventListener("click", () => {
      renderThumbsDrawer();
      openSheet("sheetThumbs");
    });
    $("mBtnUndo").addEventListener("click", performUndo);
    $("mBtnExport").addEventListener("click", () => {
      updateMobileExportStats();
      openSheet("sheetExport");
    });
    $("mThumbSelectAll").addEventListener("change", (e) => {
      const checked = e.target.checked;
      state.images.forEach((im) => { im.selected = checked; });
      renderThumbsDrawer();
    });
    $("mThumbSelMod").addEventListener("click", () => {
      state.images.forEach((im) => { im.selected = Boolean(im.censored || (im.boxes && im.boxes.length > 0)); });
      renderThumbsDrawer();
    });
    $("mThumbSelInv").addEventListener("click", () => {
      state.images.forEach((im) => { im.selected = !(im.selected !== false); });
      renderThumbsDrawer();
    });

    // 画布悬浮操作
    $("mBtnPrev").addEventListener("click", () => selectImage(state.curIdx - 1));
    $("mBtnNext").addEventListener("click", () => selectImage(state.curIdx + 1));
    $("mBtnFit").addEventListener("click", () => { fitCanvas(); renderCanvas(); });
    $("mBtnHideText").addEventListener("click", () => {
      state.hideText = !state.hideText;
      $("mBtnHideText").classList.toggle("active", state.hideText);
      renderCanvas();
    });
    $("mBtnResetImg").addEventListener("click", async () => {
      if (state.curIdx < 0 || !state.origCanvas || !state.workCanvas) return;
      await pushCensorUndo("重置原图");
      state.workCanvas.getContext("2d").drawImage(state.origCanvas, 0, 0);
      state.images[state.curIdx].workBlob = null;
      state.images[state.curIdx].censored = false;
      renderCanvas();
      toast("已重置本图打码（嵌字保留）", "info");
    });

    // 字框快捷浮条
    $("mBoxEdit").addEventListener("click", () => {
      const b = state.images[state.curIdx]?.boxes[state.selectedBoxIdx];
      if (!b) return;
      openTextModal("修改嵌字内容", b.text, (val) => {
        pushBoxUndo("改字");
        b.text = val;
        renderCanvas();
      });
    });
    $("mBoxRoleSel").addEventListener("change", (e) => {
      const b = state.images[state.curIdx]?.boxes[state.selectedBoxIdx];
      if (!b) return;
      pushBoxUndo("换角色");
      b.role_id = e.target.value;
      renderCanvas();
    });
    $("mBoxSizeDown").addEventListener("click", () => {
      const b = state.images[state.curIdx]?.boxes[state.selectedBoxIdx];
      if (!b) return;
      pushBoxUndo("改字号");
      const cur = E.resolveBoxStyle(b, rolesMap()).size;
      b.size = Math.max(12, cur - 4);
      b.box = E.resizeBoxForFont(b.box, b.text, b.size, state.imgW, state.imgH, b.kind === "narration");
      renderCanvas();
    });
    $("mBoxSizeUp").addEventListener("click", () => {
      const b = state.images[state.curIdx]?.boxes[state.selectedBoxIdx];
      if (!b) return;
      pushBoxUndo("改字号");
      const cur = E.resolveBoxStyle(b, rolesMap()).size;
      b.size = Math.min(200, cur + 4);
      b.box = E.resizeBoxForFont(b.box, b.text, b.size, state.imgW, state.imgH, b.kind === "narration");
      renderCanvas();
    });
    $("mBoxRelayout").addEventListener("click", () => {
      const im = state.images[state.curIdx];
      if (!im || !im.boxes.length || !state.origCanvas) return;
      pushBoxUndo("重排本图");
      im.boxes = E.autoPlaceIncremental(state.origCanvas, [], im.boxes, rolesMap());
      renderCanvas();
      toast("已完成本地智能重新选位", "success", 1400);
    });
    $("mBoxDel").addEventListener("click", () => {
      const im = state.images[state.curIdx];
      if (!im || state.selectedBoxIdx < 0) return;
      pushBoxUndo("删字框");
      im.boxes.splice(state.selectedBoxIdx, 1);
      state.selectedBoxIdx = -1;
      renderBoxBar();
      renderCanvas();
      refreshPoolAndTicker();
    });

    // 笔刷参数条
    document.querySelectorAll("#mEffectPills .m-chip").forEach((ch) => {
      ch.addEventListener("click", () => {
        state.cfg.effect = ch.dataset.eff;
        document.querySelectorAll("#mEffectPills .m-chip").forEach((x) => x.classList.toggle("active", x === ch));
        saveCfg();
      });
    });
    $("mBrushSlider").addEventListener("input", (e) => {
      state.cfg.brushRadius = Number(e.target.value);
      $("mBrushVal").textContent = state.cfg.brushRadius;
      saveCfg();
    });
    $("mStrengthSlider").addEventListener("input", (e) => {
      state.cfg.strength = Number(e.target.value);
      $("mStrengthVal").textContent = state.cfg.strength;
      saveCfg();
    });

    // 底部提词条 & 工具栏
    $("mTickerOpenPool").addEventListener("click", () => { openSheet("sheetPool"); switchPoolSub("pool"); });
    $("mTickerPlaceOne").addEventListener("click", placeNextOne);
    $("mTickerPlaceShot").addEventListener("click", placeNextShot);

    $("mNavBrush").addEventListener("click", () => setTool("brush", true));
    $("mNavEraser").addEventListener("click", () => setTool("eraser", true));
    $("mNavSelect").addEventListener("click", () => setTool("select"));
    $("mNavPool").addEventListener("click", () => { openSheet("sheetPool"); refreshPoolAndTicker(); });
    $("mNavSettings").addEventListener("click", () => { renderRolesDrawer(); openSheet("sheetSettings"); });

    // 台词池抽屉控件
    $("subBtnPool").addEventListener("click", () => switchPoolSub("pool"));
    $("subBtnReview").addEventListener("click", () => switchPoolSub("review"));
    $("mPoolSearch").addEventListener("input", refreshPoolAndTicker);
    $("mPoolOnlyUnplaced").addEventListener("change", refreshPoolAndTicker);
    $("mPoolAddManual").addEventListener("click", () => {
      openTextModal("新增一条待嵌台词", "", (txt) => {
        if (!txt.trim()) return;
        const defRole = state.roles[0] || { id: E.NARRATION_ROLE_ID, name: "背景 / 时间" };
        state.scriptItems.unshift({
          id: E.uid(),
          shot_num: 1,
          role_id: defRole.id,
          role_name: defRole.name,
          kind: defRole.is_narration ? "narration" : "dialogue",
          is_inner: false,
          raw_text: txt.trim(),
          polished_text: "",
          use_polished: false,
          enabled: true,
          scene_hint: "手动添加",
        });
        refreshPoolAndTicker();
      });
    });

    // 审稿快捷按钮
    $("mBtnRunAI").addEventListener("click", runMobileAI);
    $("mRevCheckDlg").addEventListener("click", () => {
      state.scriptItems.forEach((it) => { if (it.kind !== "narration" && it.role_id !== E.NARRATION_ROLE_ID) it.enabled = true; });
      refreshPoolAndTicker();
    });
    $("mRevToggleNar").addEventListener("click", () => {
      const nars = state.scriptItems.filter((it) => it.kind === "narration" || it.role_id === E.NARRATION_ROLE_ID);
      const anyOff = nars.some((it) => it.enabled === false);
      nars.forEach((it) => { it.enabled = anyOff; });
      refreshPoolAndTicker();
    });
    $("mRevAllPolished").addEventListener("click", () => {
      state.scriptItems.forEach((it) => { if (it.polished_text) it.use_polished = true; });
      refreshPoolAndTicker();
    });
    $("mRevAllRaw").addEventListener("click", () => {
      state.scriptItems.forEach((it) => { it.use_polished = false; });
      refreshPoolAndTicker();
    });

    // 设置页控件
    const applyMobileGlobalFontSize = (rawVal) => {
      const sz = Math.max(12, Math.min(200, Math.round(Number(rawVal) || 36)));
      state.cfg.globalFontSize = sz;
      if ($("mGlobalSizeSlider")) $("mGlobalSizeSlider").value = Math.min(160, Math.max(14, sz));
      if ($("mGlobalSizeInput")) $("mGlobalSizeInput").value = sz;
      if ($("mGlobalSizeVal")) $("mGlobalSizeVal").textContent = `${sz} px`;
      state.roles.forEach((r) => { r.size = sz; });
      const rmap = rolesMap();
      state.images.forEach((im, idx) => {
        const iw = idx === state.curIdx ? state.imgW : 0;
        const ih = idx === state.curIdx ? state.imgH : 0;
        (im.boxes || []).forEach((b) => {
          b.size = null;
          if (iw && ih && b.box) {
            const role = rmap.get(b.role_id) || {};
            b.box = E.resizeBoxForFont(b.box, b.text, sz, iw, ih, Boolean(role.is_narration || b.kind === "narration"));
          }
        });
      });
      saveCfg();
      renderCanvas();
    };
    $("mGlobalSizeSlider")?.addEventListener("input", (e) => applyMobileGlobalFontSize(e.target.value));
    $("mGlobalSizeInput")?.addEventListener("input", (e) => {
      const v = Number(e.target.value);
      if (v >= 12 && v <= 200) applyMobileGlobalFontSize(v);
    });
    $("mGlobalSizeInput")?.addEventListener("change", (e) => applyMobileGlobalFontSize(e.target.value));

    $("mGlobalFontSelect")?.addEventListener("change", (e) => {
      state.cfg.globalFont = e.target.value || "marker";
      saveCfg();
      preloadMobileFont(state.cfg.globalFont);
      renderCanvas();
    });
    $("mGlobalStyleSelect")?.addEventListener("change", (e) => {
      state.cfg.textStylePreset = e.target.value || "comic";
      saveCfg();
      renderCanvas();
    });
    $("mGlobalStrokeSlider")?.addEventListener("input", (e) => {
      const v = Number(e.target.value || 1.0);
      state.cfg.textStrokeScale = v;
      if ($("mGlobalStrokeVal")) $("mGlobalStrokeVal").textContent = `${v.toFixed(1)}×`;
      saveCfg();
      renderCanvas();
    });

    $("mBtnAddRole").addEventListener("click", () => {
      const idx = state.roles.filter((r) => !r.is_narration).length + 1;
      const cols = ["#FF3B7F", "#2563EB", "#EA580C", "#059669", "#7C3AED"];
      const narIdx = state.roles.findIndex((r) => r.is_narration);
      const nr = {
        id: `role_${E.uid()}`,
        name: `角色${idx}`,
        is_narration: false,
        color: cols[(idx - 1) % cols.length],
        stroke: true,
        stroke_color: "#FFFFFF",
        size: Number(state.cfg.globalFontSize || 36),
        align: "center",
        bg_enabled: false,
        bg_color: "#0F172A",
        bg_opacity: 0.72,
      };
      if (narIdx >= 0) state.roles.splice(narIdx, 0, nr);
      else state.roles.push(nr);
      renderRolesDrawer();
    });

    $("mBtnSaveApi").addEventListener("click", () => {
      state.cfg.apiBase = $("mApiBase").value.trim() || "https://api.deepseek.com/v1";
      state.cfg.apiKey = $("mApiKey").value.trim();
      state.cfg.apiModel = $("mApiModel").value.trim() || "deepseek-chat";
      saveCfg();
      toast("API 设置已保存到手机本地", "success");
    });

    $("mWmEnabled").addEventListener("change", (e) => { state.cfg.wmEnabled = e.target.checked; saveCfg(); });
    $("mBtnPickWm").addEventListener("click", () => $("filePickWm").click());
    $("filePickWm").addEventListener("change", async (e) => {
      const f = e.target.files?.[0];
      e.target.value = "";
      if (!f) return;
      const u = URL.createObjectURL(f);
      state.wmImg = await loadImageFromUrl(u);
      $("mWmName").textContent = f.name;
      state.cfg.wmEnabled = true;
      $("mWmEnabled").checked = true;
      saveCfg();
      toast("水印已加载", "success");
    });
    $("mWmPos").addEventListener("change", (e) => { state.cfg.wmPos = e.target.value; saveCfg(); });
    $("mWmOp").addEventListener("input", (e) => { state.cfg.wmOpacity = Number(e.target.value); $("mWmOpVal").textContent = state.cfg.wmOpacity; saveCfg(); });
    $("mWmSc").addEventListener("input", (e) => { state.cfg.wmScale = Number(e.target.value); $("mWmScVal").textContent = state.cfg.wmScale; saveCfg(); });

    // 导出抽屉
    $("mExpFormat").addEventListener("change", (e) => { state.cfg.expFormat = e.target.value; saveCfg(); });
    $("mExpQual").addEventListener("input", (e) => { state.cfg.expQuality = Number(e.target.value); $("mExpQualVal").textContent = state.cfg.expQuality; saveCfg(); });
    $("mBtnExpSingle").addEventListener("click", exportSingle);
    $("mBtnExpZip").addEventListener("click", exportBatchZip);

    // 文字编辑弹窗
    $("mModalTextOk").addEventListener("click", () => {
      const val = $("mModalTextarea").value;
      closeSheet("mModalText");
      if (state.textModalCb) state.textModalCb(val);
      state.textModalCb = null;
    });

    // 关闭按钮与遮罩点击关闭
    document.querySelectorAll("[data-close]").forEach((btn) => {
      btn.addEventListener("click", () => closeSheet(btn.dataset.close));
    });
    document.querySelectorAll(".m-sheet-mask").forEach((mask) => {
      mask.addEventListener("click", (e) => {
        if (e.target === mask) mask.classList.add("hidden");
      });
    });

    // PWA 安装提示捕获
    window.addEventListener("beforeinstallprompt", (e) => {
      e.preventDefault();
      state.deferredInstallPrompt = e;
      $("mBtnInstallPwa").classList.remove("hidden");
    });
    $("mBtnInstallPwa").addEventListener("click", async () => {
      if (!state.deferredInstallPrompt) return;
      state.deferredInstallPrompt.prompt();
      await state.deferredInstallPrompt.userChoice;
      state.deferredInstallPrompt = null;
      $("mBtnInstallPwa").classList.add("hidden");
    });
  }

  function syncSettingsUI() {
    const fontSel = $("mGlobalFontSelect");
    if (fontSel && E.MOBILE_FONT_PRESETS) {
      fontSel.innerHTML = E.MOBILE_FONT_PRESETS.map((f) => `<option value="${escapeHtml(f.key)}">${escapeHtml(f.label)}</option>`).join("");
      fontSel.value = state.cfg.globalFont || "marker";
      preloadMobileFont(fontSel.value);
    }
    if ($("mGlobalStyleSelect")) $("mGlobalStyleSelect").value = state.cfg.textStylePreset || "comic";
    const sSc = Number(state.cfg.textStrokeScale ?? 1.0);
    if ($("mGlobalStrokeSlider")) $("mGlobalStrokeSlider").value = sSc;
    if ($("mGlobalStrokeVal")) $("mGlobalStrokeVal").textContent = `${sSc.toFixed(1)}×`;

    const gSz = Number(state.cfg.globalFontSize || 36);
    if ($("mGlobalSizeSlider")) $("mGlobalSizeSlider").value = Math.min(160, Math.max(14, gSz));
    if ($("mGlobalSizeInput")) $("mGlobalSizeInput").value = gSz;
    if ($("mGlobalSizeVal")) $("mGlobalSizeVal").textContent = `${gSz} px`;
    state.roles.forEach((r) => { r.size = gSz; });
    $("mBrushSlider").value = state.cfg.brushRadius;
    $("mBrushVal").textContent = state.cfg.brushRadius;
    $("mStrengthSlider").value = state.cfg.strength;
    $("mStrengthVal").textContent = state.cfg.strength;
    document.querySelectorAll("#mEffectPills .m-chip").forEach((x) => {
      x.classList.toggle("active", x.dataset.eff === state.cfg.effect);
    });
    $("mApiBase").value = state.cfg.apiBase;
    $("mApiKey").value = state.cfg.apiKey;
    $("mApiModel").value = state.cfg.apiModel;
    $("mPolishStrength").value = state.cfg.polishStrength;
    $("mWmEnabled").checked = Boolean(state.cfg.wmEnabled);
    $("mWmPos").value = state.cfg.wmPos;
    $("mWmOp").value = state.cfg.wmOpacity;
    $("mWmOpVal").textContent = state.cfg.wmOpacity;
    $("mWmSc").value = state.cfg.wmScale;
    $("mWmScVal").textContent = state.cfg.wmScale;
    $("mExpFormat").value = state.cfg.expFormat;
    $("mExpQual").value = state.cfg.expQuality;
    $("mExpQualVal").textContent = state.cfg.expQuality;
  }

  function init() {
    loadCfg();
    syncSettingsUI();
    bindEvents();
    resizeCanvas();
    window.addEventListener("resize", () => {
      resizeCanvas();
      renderCanvas();
    });

    if ("serviceWorker" in navigator && (location.protocol === "https:" || location.hostname === "localhost" || location.hostname === "127.0.0.1")) {
      navigator.serviceWorker.register("./sw.js").catch(() => {});
    }
  }

  init();
})();
