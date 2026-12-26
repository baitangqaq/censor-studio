/* Censor Studio Web 工作台前端逻辑 */
(() => {
  "use strict";

  const NARRATION_ROLE_ID = "__narration__";

  const app = {
    view: "canvas", // canvas | script
    folder: "",
    images: [],
    curIdx: -1,
    imgW: 0,
    imgH: 0,
    curImgEl: null,
    curMaskEl: null,
    realPreviewMode: false,
    datasetInfo: { enabled: false, dir: "", contributor_mode: "auto", contributor_id: "", stats: null },

    roles: [],
    fonts: [],
    curatedFonts: [],
    showAllFonts: false,
    loadedFontFamilies: new Map(), // fontPath -> cssFamily
    defaultFont: "",
    config: {},
    classLabels: {},

    // 当前图字框与全局跨图撤销栈（切图不清空，支持隔图撤销！）
    boxes: [],
    selectedBoxIdx: -1,
    globalHistory: [], // [{ type: "boxes"|"censor", imgIdx, prevBoxes?, label }]
    hideText: false,

    // 画布交互
    tool: "brush", // brush | eraser | rect | select | newbox
    zoom: 1,
    panX: 0,
    panY: 0,
    spaceDown: false,
    isPanning: false,
    panStart: null,

    // 绘制中的临时状态
    isDrawing: false,
    strokePoints: [],
    rectStart: null,
    rectCur: null,
    boxDragMode: null, // move | resize
    boxDragCorner: -1, // 0 TL, 1 TR, 2 BL, 3 BR
    boxDragStart: null,
    boxOrigRect: null,
    busyBrush: false,

    // 批量审稿台与待嵌台词池数据
    scriptFilename: "",
    scriptItems: [],
    scriptOffset: 0,
    placedMap: {}, // script_item_id -> [img_idx, ...]
    activeRightTab: "censor",
    exportSelected: new Set(), // 左侧勾选要批量导出的图片索引（打开图包默认全选）
    dragImageIdx: -1,
    listEpoch: 0, // 列表顺序变更版本号，防止调序后浏览器内存缓存旧缩略图

    // 防抖计时器
    boxesSaveTimer: null,
    scriptSaveTimer: null,
    quickEditBoxIdx: -1,
  };

  // -------------------- DOM 快捷引用 --------------------
  const $ = (id) => document.getElementById(id);
  const canvas = $("mainCanvas");
  const ctx = canvas.getContext("2d");
  const viewport = $("canvasViewport");
  const brushCursor = $("brushCursor");

  // -------------------- 工具函数 --------------------
  async function apiGet(url) {
    const res = await fetch(url);
    const data = await res.json();
    if (!res.ok || data.error) throw new Error(data.error || `HTTP ${res.status}`);
    return data;
  }

  // 编辑请求按触发顺序提交。切图、保存和调序共用同一个等待点。
  const pendingEdits = new Set();
  let editTail = Promise.resolve();
  let selectionId = 0;
  let bitmapId = 0;
  let maskBitmapId = 0;
  let savingSingle = false;
  let capturingDataset = false;
  let changingOrder = false;

  function canvasBusy() {
    return app.isDrawing || app.boxDragMode !== null || app.isPanning;
  }

  function observeRenderVersion(version) {
    if (version == null || version <= app.renderVersion) return;
    app.renderVersion = version;
    for (const image of app.images) image.exported = false;
    $("imageList").querySelectorAll(".badge-saved").forEach(el => el.remove());
  }


  function apiPost(url, body = {}) {
    const payload = JSON.stringify({ ...body, epoch: body.epoch ?? app.epoch });
    if (!url.startsWith("/api/censor/") && !url.startsWith("/api/boxes/") &&
        !url.startsWith("/api/text/") &&
        url !== "/api/config" && url !== "/api/dataset/config" && url !== "/api/roles") return postJson(url, payload);
    const job = editTail.then(() => postJson(url, payload));
    pendingEdits.add(job);
    const done = () => pendingEdits.delete(job);
    editTail = job.then(done, done);
    return job;
  }

  async function postJson(url, payload) {
    const res = await fetch(url, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: payload,
    });
    const data = await res.json();
    if (!res.ok || data.error) throw new Error(data.error || `HTTP ${res.status}`);
    observeRenderVersion(data.render_version);
    return data;
  }

  function toast(msg, type = "info", duration = 2800) {
    const el = document.createElement("div");
    el.className = `toast ${type}`;
    el.textContent = msg;
    $("toastContainer").appendChild(el);
    setTimeout(() => {
      el.style.opacity = "0";
      el.style.transition = "opacity 0.25s";
      setTimeout(() => el.remove(), 260);
    }, duration);
  }

  function setStatus(msg) {
    $("statusText").textContent = msg;
  }

  function roleById(rid) {
    return app.roles.find((r) => r.id === rid) || null;
  }

  function resolveBoxStyle(b) {
    const role = roleById(b.role_id) || {};
    const fontPath = b.font || role.font || app.defaultFont || "";
    return {
      roleName: role.name || "默认",
      fontPath,
      cssFont: getCssFontFamily(fontPath),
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

  function getCssFontFamily(fontPath) {
    if (fontPath && app.loadedFontFamilies.has(fontPath)) {
      return `"${app.loadedFontFamilies.get(fontPath)}", "Microsoft YaHei UI", sans-serif`;
    }
    return `"Microsoft YaHei UI", "PingFang SC", "Segoe UI Emoji", sans-serif`;
  }

  async function ensureWebFontLoaded(fontPath) {
    if (!fontPath || app.loadedFontFamilies.has(fontPath)) return;
    const fobj = app.fonts.find((f) => f.path === fontPath);
    if (!fobj || !fobj.web_playable) return;
    const fam = `cs_font_${fobj.idx}`;
    app.loadedFontFamilies.set(fontPath, fam);
    try {
      const ff = new FontFace(fam, `url(/api/font_file/${fobj.idx})`);
      await ff.load();
      document.fonts.add(ff);
      renderCanvas();
    } catch (_) {
      app.loadedFontFamilies.delete(fontPath);
    }
  }

  function openModal(id) {
    $(id).classList.remove("hidden");
  }
  function closeModal(id) {
    $(id).classList.add("hidden");
  }

  async function pollTask(taskId, title = "处理中...") {
    $("progressTitle").textContent = title;
    $("progressBar").style.width = "4%";
    $("progressMsg").textContent = "正在启动任务...";
    openModal("modalProgress");
    try {
      while (true) {
        const t = await apiGet(`/api/task/${taskId}`);
        const pct = Math.min(100, Math.round((t.done / Math.max(1, t.total)) * 100));
        $("progressBar").style.width = `${Math.max(5, pct)}%`;
        $("progressMsg").textContent = t.message || "";
        if (t.status === "done") {
          $("progressBar").style.width = "100%";
          await new Promise((r) => setTimeout(r, 240));
          closeModal("modalProgress");
          return t;
        }
        if (t.status === "error") {
          closeModal("modalProgress");
          throw new Error(t.error || t.message || "任务执行失败");
        }
        await new Promise((r) => setTimeout(r, 280));
      }
    } catch (e) {
      closeModal("modalProgress");
      throw e;
    }
  }

  // -------------------- 初始化与全局状态加载 --------------------
  async function init() {
    bindUIEvents();
    resizeCanvas();
    window.addEventListener("resize", () => {
      resizeCanvas();
      renderCanvas();
    });

    try {
      const state = await apiGet("/api/state");
      applyGlobalState(state);
      loadFontsList();
      // 如果上次打开过有效目录，提示或保持空等待
      if (state.images && state.images.length > 0) {
        selectImage(0);
      }
    } catch (e) {
      toast(`初始化失败: ${e.message}`, "error");
    }
  }

  function renderGlobalFontSelect() {
    const sel = $("globalFontSelect");
    if (!sel) return;
    const curated = app.curatedFonts.length ? app.curatedFonts : app.fonts.filter((f) => f.curated);
    const list = app.showAllFonts ? app.fonts : (curated.length ? curated : app.fonts);
    const curVal = app.config.text_font || app.defaultFont || (list[0]?.path || "");

    const bundled = list.filter((f) => f.group === "bundled");
    const sysCur = list.filter((f) => f.group === "system");
    const sysRest = list.filter((f) => f.group !== "bundled" && f.group !== "system");

    let html = "";
    const optHtml = (f) => `<option value="${escapeHtml(f.path)}">${escapeHtml(f.label || f.name)}</option>`;
    if (bundled.length) {
      html += `<optgroup label="⭐ 内置漫画嵌字精选（开源免费商用）">${bundled.map(optHtml).join("")}</optgroup>`;
    }
    if (sysCur.length) {
      html += `<optgroup label="💻 本机中文精选">${sysCur.map(optHtml).join("")}</optgroup>`;
    }
    if (app.showAllFonts && sysRest.length) {
      html += `<optgroup label="📂 全部系统字库（${sysRest.length} 个）">${sysRest.map(optHtml).join("")}</optgroup>`;
    }
    if (!html) {
      html = `<option value="">默认中文字体</option>` + list.map(optHtml).join("");
    }
    // 若当前使用的字体不在精选清单中，临时补一项保证选中值不丢失
    if (curVal && !list.some((f) => f.path === curVal)) {
      const found = app.fonts.find((f) => f.path === curVal);
      const lbl = found ? found.label : curVal.split(/[\\/]/).pop();
      html = `<option value="${escapeHtml(curVal)}">当前：${escapeHtml(lbl)}</option>` + html;
    }
    sel.innerHTML = html;
    if (curVal) sel.value = curVal;
  }

  async function loadFontsList() {
    try {
      const res = await apiGet("/api/fonts");
      app.fonts = res.fonts || [];
      app.curatedFonts = res.curated_fonts || app.fonts.filter((f) => f.curated);
      app.defaultFont = res.default_font || app.defaultFont;
      renderGlobalFontSelect();
      ensureWebFontLoaded(app.config.text_font || app.defaultFont);
      app.roles.forEach((r) => ensureWebFontLoaded(r.font || app.defaultFont));
      if (!res.loaded) {
        setTimeout(loadFontsList, 1200);
        return;
      }
      renderRolesPanel();
    } catch (_) {}
  }

  function applyGlobalState(state, preserveSelection = false) {
    const folderChanged = (state.folder || "") !== app.folder || (state.images || []).length !== app.images.length;
    app.epoch = state.epoch;
    if (state.render_version < app.renderVersion) {
      for (const image of state.images) image.exported = false;
    } else {
      app.renderVersion = state.render_version;
    }
    app.folder = state.folder || "";
    app.images = state.images || [];
    app.roles = state.roles || [];
    app.config = state.config || {};
    app.defaultFont = state.default_font || "";
    app.classLabels = state.class_labels || {};
    app.upscalerInfo = state.upscaler || { models: [], device: { label: "" } };
    app.datasetInfo = state.dataset || { enabled: false, dir: "", contributor_mode: "auto", contributor_id: "", stats: null };
    if (state.script && Array.isArray(state.script.items)) {
      app.scriptFilename = state.script.filename || "";
      app.scriptItems = state.script.items;
      app.scriptOffset = Number(state.script.offset || 0);
    }
    if (state.placed_map) {
      app.placedMap = state.placed_map;
    }

    // 打开新图包时自动在左侧全选所有图片用于导出
    if (!preserveSelection && (folderChanged || app.exportSelected.size === 0)) {
      app.exportSelected = new Set(app.images.map((im) => im.idx));
    }

    $("folderPathBar").textContent = app.folder || "未打开图包文件夹";
    $("folderPathBar").title = app.folder || "";
    $("imgCountLabel").textContent = `(${app.images.length})`;
    $("sortSelect").value = app.config.sort_mode || "name";

    syncConfigToControls();
    renderImageList();
    updateExportSelectionUI();
    renderRolesPanel();
    renderPoolPanel();
    updateScriptBadge();
    updateNamePreview();

    if (app.images.length === 0) {
      app.curIdx = -1;
      app.curImgEl = null;
      $("stageEmpty").classList.remove("hidden");
      $("posLabel").textContent = "0 / 0";
      renderCanvas();
    } else {
      $("stageEmpty").classList.add("hidden");
    }
  }

  function syncConfigToControls() {
    const c = app.config;
    // 打码效果
    document.querySelectorAll("#effectGrid .chip").forEach((el) => {
      el.classList.toggle("active", el.dataset.effect === (c.effect || "mosaic"));
    });
    $("solidColorRow").classList.toggle("hidden", (c.effect || "mosaic") !== "solid");
    $("solidColorInput").value = c.solid_color || "#000000";

    $("undoBudget").value = c.undo_budget_mb || 0;
    $("brushRadiusSlider").value = c.brush_radius || 32;
    $("brushRadiusVal").textContent = c.brush_radius || 32;
    $("brushFeatherSlider").value = c.brush_feather ?? 4;
    $("brushFeatherVal").textContent = c.brush_feather ?? 4;
    $("strengthSlider").value = c.strength || 5;
    $("strengthVal").textContent = c.strength || 5;
    $("confSlider").value = c.conf || 0.55;
    $("confVal").textContent = Number(c.conf || 0.55).toFixed(2);

    // YOLO 类别勾选
    const box = $("yoloClassesBox");
    box.innerHTML = "";
    const clsCfg = c.classes || {};
    Object.entries(app.classLabels).forEach(([k, label]) => {
      const lb = document.createElement("label");
      lb.className = "check-inline";
      const chk = document.createElement("input");
      chk.type = "checkbox";
      chk.checked = Boolean(clsCfg[k]);
      chk.addEventListener("change", () => {
        app.config.classes = { ...(app.config.classes || {}), [k]: chk.checked };
        saveConfigPatch({ classes: app.config.classes });
      });
      lb.append(chk, document.createTextNode(label));
      box.appendChild(lb);
    });

    // 高清放大控件
    const upModels = (app.upscalerInfo && app.upscalerInfo.models) || [];
    const upSel = $("upscaleModelSelect");
    if (upSel) {
      upSel.innerHTML = upModels.length
        ? upModels.map((m) => `<option value="${escapeHtml(m.name)}">${escapeHtml(m.label)}</option>`).join("")
        : `<option value="">未检测到模型（请放入 models/upscalers）</option>`;
      if (c.upscale_model && upModels.some((m) => m.name === c.upscale_model)) {
        upSel.value = c.upscale_model;
      } else if (upModels.length) {
        upSel.value = upModels[0].name;
      }
    }
    if ($("upscaleEnabledCheck")) $("upscaleEnabledCheck").checked = Boolean(c.upscale_enabled);
    const upSc = Math.max(1.0, Math.min(2.0, Number(c.upscale_scale ?? 1.4)));
    if ($("upscaleScaleSlider")) $("upscaleScaleSlider").value = upSc.toFixed(2);
    if ($("upscaleScaleVal")) $("upscaleScaleVal").textContent = `${upSc.toFixed(2)}×`;
    if (typeof window.updateUpscaleScaleHint === "function") window.updateUpscaleScaleHint(upSc);
    if ($("upscaleDeviceText")) $("upscaleDeviceText").textContent = (app.upscalerInfo?.device?.label) || "就绪";

    // 保存与水印
    $("outputDirInput").value = c.output_dir || "";
    $("formatSelect").value = c.format || "jpg";
    $("qualitySlider").value = c.quality || 98;
    $("qualityVal").textContent = c.quality || 98;
    $("autoRenumberCheck").checked = c.auto_renumber !== false;
    $("nameTemplateInput").value = c.name_template || "{num:3}";
    $("nameCounterInput").value = c.name_counter ?? 1;

    $("wmEnabledCheck").checked = Boolean(c.wm_enabled);
    $("wmPathInput").value = c.wm_path || "";
    $("wmPosSelect").value = c.wm_position || "bottom-right";
    $("wmOpacitySlider").value = c.wm_opacity ?? 60;
    $("wmOpacityVal").textContent = c.wm_opacity ?? 60;
    $("wmScaleSlider").value = c.wm_scale ?? 15;
    $("wmScaleVal").textContent = c.wm_scale ?? 15;

    // API 设置
    $("apiBaseInput").value = c.llm_api_base || "https://api.deepseek.com/v1";
    $("apiKeyInput").value = c.llm_api_key || "";
    $("apiModelInput").value = c.llm_model || "deepseek-chat";
    $("polishStrengthSelect").value = c.llm_polish_strength || "light";

    // 全局统一嵌字样式（字体 + 字号 + 清晰度风格 + 描边粗细）
    const gSize = Number(c.text_size || app.roles[0]?.size || 36);
    if ($("globalFontSizeSlider")) $("globalFontSizeSlider").value = Math.min(160, Math.max(14, gSize));
    if ($("globalFontSizeInput")) $("globalFontSizeInput").value = gSize;
    if ($("globalTextStyleSelect")) $("globalTextStyleSelect").value = c.text_style_preset || "comic";
    const sScale = Number(c.text_stroke_scale ?? 1.0);
    if ($("globalStrokeScaleSlider")) $("globalStrokeScaleSlider").value = sScale;
    if ($("globalStrokeScaleVal")) $("globalStrokeScaleVal").textContent = `${sScale.toFixed(1)}×`;
    renderGlobalFontSelect();

    // 训练数据集手动留存控件
    syncDatasetControls();
  }

  function isMaskOverlayActive() {
    return Boolean(app.config.dataset_enabled && app.config.dataset_show_mask_overlay);
  }

  function syncDatasetControls() {
    const c = app.config || {};
    const enabled = Boolean(c.dataset_enabled);
    const mode = c.contributor_mode || "auto";
    const overlay = Boolean(c.dataset_show_mask_overlay);

    if ($("datasetEnabledCheck")) $("datasetEnabledCheck").checked = enabled;
    const badge = $("datasetStateBadge");
    if (badge) {
      badge.textContent = enabled ? "已开启" : "已关闭";
      badge.className = "badge " + (enabled ? "badge-ds-on" : "badge-ds-off");
    }
    $("datasetBody")?.classList.toggle("hidden", !enabled);
    $("datasetActionBar")?.classList.toggle("hidden", !enabled);
    $("datasetSingleBtns")?.classList.toggle("hidden", !enabled);
    $("datasetBatchWrap")?.classList.toggle("hidden", !enabled);

    if ($("datasetDirInput")) $("datasetDirInput").value = c.dataset_dir || "";
    if ($("contributorModeSelect")) $("contributorModeSelect").value = mode;
    $("contributorIdRow")?.classList.toggle("hidden", mode !== "custom");
    if ($("contributorIdInput") && mode === "custom") {
      $("contributorIdInput").value = c.contributor_id || "";
    }
    if ($("datasetMaskOverlayCheck")) $("datasetMaskOverlayCheck").checked = overlay;
    if ($("chkBarMaskOverlay")) $("chkBarMaskOverlay").checked = overlay;

    updateDatasetMetaDisplay();
  }

  function updateDatasetMetaDisplay() {
    const enabled = Boolean(app.config?.dataset_enabled);
    const ds = app.datasetInfo || {};
    const cid = ds.contributor_id || "";
    const prefixEl = $("datasetPrefixPreview");
    if (prefixEl) {
      prefixEl.textContent = cid ? `${cid}_<16位哈希>` : "（无前缀：<16位哈希>）";
    }
    const st = ds.stats;
    const statStr = st
      ? `${st.samples || 0} 张（正 ${st.positives || 0} / 负 ${st.negatives || 0}）`
      : "0 张（正 0 / 负 0）";
    if ($("datasetStatsText")) $("datasetStatsText").textContent = statStr;
    if ($("datasetBarStat")) {
      $("datasetBarStat").textContent = enabled && st ? `已留存 ${st.samples || 0} 张` : "";
    }
  }

  function saveConfigPatch(patch) {
    Object.assign(app.config, patch);
    apiPost("/api/config", patch).catch(e => toast("设置提交失败：" + e.message, "error"));
  }

  // -------------------- 视图切换 --------------------
  function switchView(v) {
    app.view = v;
    $("viewCanvas").classList.toggle("hidden", v !== "canvas");
    $("viewScript").classList.toggle("hidden", v !== "script");
    $("tabViewCanvas").classList.toggle("active", v === "canvas");
    $("tabViewScript").classList.toggle("active", v === "script");
    if (v === "canvas") {
      resizeCanvas();
      renderCanvas();
    } else {
      loadScriptFromServer();
    }
  }

  // -------------------- 图片列表、自由拖拽调序与导出勾选 --------------------
  function updateExportSelectionUI() {
    const total = app.images.length;
    // 清理越界索引
    for (const k of [...app.exportSelected]) {
      if (k < 0 || k >= total) app.exportSelected.delete(k);
    }
    const sel = app.exportSelected.size;
    $("exportSelectedStat").textContent = `已选 ${sel}/${total}`;
    const chkAll = $("chkExportSelectAll");
    chkAll.checked = total > 0 && sel === total;
    chkAll.indeterminate = sel > 0 && sel < total;
    $("btnBatchExportTop").textContent = total ? `🚀 批量导出 (${sel})` : "🚀 批量导出";
    $("btnBatchExportPanel").textContent = `🚀 批量导出已勾选 (${sel} 张)`;
    if ($("btnBatchCapturePanel")) {
      $("btnBatchCapturePanel").textContent = `📦 按套批量留存已勾选 (${sel} 张)`;
    }
  }

  // 排序和手动调序共用一个入口。先固定索引所属版本，再等待在途编辑。
  async function applyReorder(newOrder, sortMode = null) {
    const select = $("sortSelect");
    if (changingOrder || canvasBusy()) {
      select.value = app.config.sort_mode || "name";
      return;
    }
    const epoch = app.epoch;
    changingOrder = true;
    select.disabled = true;
    let next = -1;
    try {
      if (!await flushEdits() || epoch !== app.epoch) return;
      const res = sortMode === null
        ? await apiPost("/api/reorder", { order: newOrder, epoch })
        : await apiPost("/api/sort", { sort_mode: sortMode, epoch });
      if (epoch !== app.epoch) return;
      const remap = i => res.mapping?.[i] ?? i;
      app.exportSelected = new Set([...app.exportSelected].map(remap));
      for (const op of app.globalHistory) op.imgIdx = remap(op.imgIdx);
      next = app.curIdx >= 0 ? remap(app.curIdx) : (res.images.length ? 0 : -1);
      ++selectionId;
      app.listEpoch += 1;
      app.curIdx = next;
      applyGlobalState(res, true);
      if (sortMode === null) toast("已调整图片剧情顺序", "success", 1300);
    } catch (e) {
      toast(`调序失败: ${e.message}`, "error");
    } finally {
      select.value = app.config.sort_mode || "name";
      changingOrder = false;
      select.disabled = false;
    }
    if (next >= 0) await selectImage(next, sortMode === null);
  }

  function moveImageByStep(idx, delta) {
    const target = idx + delta;
    if (target < 0 || target >= app.images.length) return;
    const order = app.images.map((_, i) => i);
    [order[idx], order[target]] = [order[target], order[idx]];
    applyReorder(order);
  }

  function moveImageToInsert(fromIdx, toIdx, insertAfter) {
    if (fromIdx === toIdx || fromIdx < 0 || toIdx < 0) return;
    const order = app.images.map((_, i) => i);
    const [moved] = order.splice(fromIdx, 1);
    let dest = order.indexOf(toIdx);
    if (dest < 0) return;
    if (insertAfter) dest += 1;
    order.splice(dest, 0, moved);
    if (order.every((v, i) => v === i)) return;
    applyReorder(order);
  }

  function renderImageList() {
    const el = $("imageList");
    if (!app.images.length) {
      el.innerHTML = `<div class="empty-hint">点击左上角「📂 打开图包」<br/>选择图片文件夹开始</div>`;
      return;
    }
    el.innerHTML = "";
    const frag = document.createDocumentFragment();
    const n = app.images.length;
    app.images.forEach((im) => {
      const isChecked = app.exportSelected.has(im.idx);
      const item = document.createElement("div");
      item.className = "img-item" + (im.idx === app.curIdx ? " active" : "") + (isChecked ? "" : " unchecked");
      item.dataset.idx = im.idx;
      item.draggable = true;

      const chk = document.createElement("input");
      chk.type = "checkbox";
      chk.className = "img-chk";
      chk.checked = isChecked;
      chk.title = "勾选参与批量导出";
      chk.addEventListener("click", (e) => e.stopPropagation());
      chk.addEventListener("change", () => {
        if (chk.checked) app.exportSelected.add(im.idx);
        else app.exportSelected.delete(im.idx);
        item.classList.toggle("unchecked", !chk.checked);
        updateExportSelectionUI();
      });

      const thumb = document.createElement("img");
      thumb.className = "img-thumb";
      thumb.loading = "lazy";
      thumb.draggable = false;
      thumb.src = `/api/thumb/${im.idx}?v=${im.version || 0}&e=${app.listEpoch}&n=${encodeURIComponent(im.name)}`;

      const info = document.createElement("div");
      info.className = "img-info";

      const nm = document.createElement("div");
      nm.className = "img-name";
      nm.textContent = im.name;
      nm.title = im.name;

      const badges = document.createElement("div");
      badges.className = "img-badges";
      badges.innerHTML = buildImageBadgesHtml(im);
      info.append(nm, badges);

      const moveBox = document.createElement("div");
      moveBox.className = "img-move-btns";
      const btnUp = document.createElement("button");
      btnUp.className = "img-move-btn";
      btnUp.textContent = "↑";
      btnUp.title = "上移一格";
      btnUp.disabled = im.idx === 0;
      btnUp.addEventListener("click", (e) => { e.stopPropagation(); moveImageByStep(im.idx, -1); });

      const btnDown = document.createElement("button");
      btnDown.className = "img-move-btn";
      btnDown.textContent = "↓";
      btnDown.title = "下移一格";
      btnDown.disabled = im.idx === n - 1;
      btnDown.addEventListener("click", (e) => { e.stopPropagation(); moveImageByStep(im.idx, 1); });
      moveBox.append(btnUp, btnDown);

      item.append(chk, thumb, info, moveBox);
      item.addEventListener("click", () => selectImage(im.idx));

      // 原生拖拽排序
      item.addEventListener("dragstart", (e) => {
        app.dragImageIdx = im.idx;
        item.classList.add("dragging");
        e.dataTransfer.effectAllowed = "move";
        e.dataTransfer.setData("text/plain", String(im.idx));
      });
      item.addEventListener("dragend", () => {
        app.dragImageIdx = -1;
        item.classList.remove("dragging");
        el.querySelectorAll(".img-item").forEach((r) => r.classList.remove("drag-over-top", "drag-over-bottom"));
      });
      item.addEventListener("dragover", (e) => {
        if (app.dragImageIdx < 0 || app.dragImageIdx === im.idx) return;
        e.preventDefault();
        const rect = item.getBoundingClientRect();
        const after = (e.clientY - rect.top) > rect.height / 2;
        item.classList.toggle("drag-over-top", !after);
        item.classList.toggle("drag-over-bottom", after);
      });
      item.addEventListener("dragleave", () => {
        item.classList.remove("drag-over-top", "drag-over-bottom");
      });
      item.addEventListener("drop", (e) => {
        e.preventDefault();
        const from = app.dragImageIdx;
        const rect = item.getBoundingClientRect();
        const after = (e.clientY - rect.top) > rect.height / 2;
        item.classList.remove("drag-over-top", "drag-over-bottom");
        if (from >= 0 && from !== im.idx) {
          moveImageToInsert(from, im.idx, after);
        }
      });

      frag.appendChild(item);
    });
    el.appendChild(frag);
  }

  function buildImageBadgesHtml(im) {
    let html = `<span class="badge badge-idx">#${String(im.idx + 1).padStart(3, "0")}</span>`;
    if (im.box_count > 0) html += `<span class="badge badge-box">${im.box_count}字</span>`;
    if (im.censored) html += `<span class="badge badge-censor">已码</span>`;
    if (im.exported) html += `<span class="badge badge-saved">已存</span>`;
    if (app.config && app.config.dataset_enabled) {
      if (im.mask_invalid) {
        html += `<span class="badge badge-ds-invalid" title="开启留存前已修改或来自旧工程，重置打码后即可恢复留存">选区不可用</span>`;
      } else if (im.dataset_status === "captured") {
        html += `<span class="badge badge-ds-captured" title="当前选区已手动留存">已留存</span>`;
      } else if (im.dataset_status === "dirty") {
        html += `<span class="badge badge-ds-dirty" title="留存后选区有改动，可再次点击留存">选区已改</span>`;
      } else if (im.dataset_status === "failed") {
        html += `<span class="badge badge-ds-failed" title="${escapeHtml(im.dataset_error || "留存失败")}">留存失败</span>`;
      }
    }
    return html;
  }

  function updateImageListItemMeta(idx) {
    const im = app.images[idx];
    if (!im) return;
    const row = $("imageList").querySelector(`.img-item[data-idx="${idx}"]`);
    if (!row) return;
    const thumb = row.querySelector(".img-thumb");
    if (thumb) thumb.src = `/api/thumb/${idx}?v=${im.version || 0}&e=${app.listEpoch}&n=${encodeURIComponent(im.name)}`;
    const badges = row.querySelector(".img-badges");
    if (badges) {
      badges.innerHTML = buildImageBadgesHtml(im);
    }
  }

  async function selectImage(idx, keepZoom = false) {
    if (idx < 0 || idx >= app.images.length || changingOrder || canvasBusy()) return;
    const epoch = app.epoch;
    if (!await flushEdits() || changingOrder || canvasBusy() || epoch !== app.epoch) return;
    const request = ++selectionId;

    app.curIdx = idx;
    app.curImgEl = null;
    app.curMaskEl = null;
    app.selectedBoxIdx = -1;
    app.realPreviewMode = false;
    $("realPreviewBanner").classList.add("hidden");

    document.querySelectorAll(".img-item").forEach((el) => {
      el.classList.toggle("active", Number(el.dataset.idx) === idx);
    });
    const activeRow = $("imageList").querySelector(`.img-item[data-idx="${idx}"]`);
    if (activeRow) activeRow.scrollIntoView({ block: "nearest" });

    $("posLabel").textContent = `${idx + 1} / ${app.images.length}`;
    $("stageEmpty").classList.add("hidden");
    setStatus(`正在加载 ${app.images[idx].name} ...`);

    try {
      const meta = await apiGet(`/api/image_meta/${idx}`);
      if (request !== selectionId) return;
      app.imgW = meta.width;
      app.imgH = meta.height;
      app.boxes = meta.boxes || [];
      app.images[idx].version = meta.version;
      app.images[idx].box_count = app.boxes.length;
      if (meta.mask_invalid !== undefined) app.images[idx].mask_invalid = Boolean(meta.mask_invalid);
      if (meta.dataset_version === app.datasetInfo.version) {
        app.images[idx].dataset_status = meta.dataset_status || "";
        app.images[idx].dataset_error = meta.dataset_error || "";
      }

      await loadCurrentImageBitmap(meta.version, "work");
      if (request !== selectionId) return;
      if (isMaskOverlayActive()) {
        await loadCurrentMaskBitmap(meta.version);
        if (request !== selectionId) return;
      }
      if (!keepZoom) fitImageToViewport();
      updateImageListItemMeta(idx);
      renderCanvas();
      renderSelectedBoxPanel();
      renderCurBoxesList();
      updateNamePreview();
      updateUndoButtonTooltip();
      $("statusMeta").textContent = `${meta.width} × ${meta.height} px · ${app.boxes.length} 个字框`;
      setStatus(`已加载：${meta.name}`);
    } catch (e) {
      toast(`加载图片失败: ${e.message}`, "error");
    }
  }

  function loadCurrentImageBitmap(version, layer = "work") {
    const request = ++bitmapId;
    const selected = selectionId;
    return new Promise((resolve, reject) => {
      const img = new Image();
      img.onload = () => {
        if (request === bitmapId && selected === selectionId) app.curImgEl = img;
        resolve(img);
      };
      img.onerror = () => reject(new Error("图像解码失败"));
      img.src = `/api/image/${app.curIdx}?layer=${layer}&v=${version}&t=${Date.now()}`;
    });
  }

  function loadCurrentMaskBitmap(version) {
    if (!isMaskOverlayActive() || app.curIdx < 0) {
      app.curMaskEl = null;
      return Promise.resolve(null);
    }
    const request = ++maskBitmapId;
    const selected = selectionId;
    return new Promise((resolve) => {
      const img = new Image();
      img.onload = () => {
        if (request === maskBitmapId && selected === selectionId) app.curMaskEl = img;
        resolve(img);
      };
      img.onerror = () => {
        if (request === maskBitmapId && selected === selectionId) app.curMaskEl = null;
        resolve(null);
      };
      img.src = `/api/image/${app.curIdx}?layer=mask&v=${version}&t=${Date.now()}`;
    });
  }

  // -------------------- Canvas 几何与渲染 --------------------
  function resizeCanvas() {
    const rect = viewport.getBoundingClientRect();
    const dpr = window.devicePixelRatio || 1;
    canvas.width = Math.max(1, Math.floor(rect.width * dpr));
    canvas.height = Math.max(1, Math.floor(rect.height * dpr));
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  }

  function fitImageToViewport() {
    if (!app.imgW || !app.imgH) return;
    const rect = viewport.getBoundingClientRect();
    const pad = 28;
    const availW = Math.max(100, rect.width - pad * 2);
    const availH = Math.max(100, rect.height - pad * 2);
    app.zoom = Math.min(availW / app.imgW, availH / app.imgH, 2.5);
    app.panX = (rect.width - app.imgW * app.zoom) / 2;
    app.panY = (rect.height - app.imgH * app.zoom) / 2;
    updateZoomLabel();
  }

  function updateZoomLabel() {
    $("zoomLabel").textContent = `${Math.round(app.zoom * 100)}%`;
  }

  function screenToImage(sx, sy) {
    return [(sx - app.panX) / app.zoom, (sy - app.panY) / app.zoom];
  }

  function imageToScreen(ix, iy) {
    return [ix * app.zoom + app.panX, iy * app.zoom + app.panY];
  }

  function renderCanvas() {
    const rect = viewport.getBoundingClientRect();
    ctx.clearRect(0, 0, rect.width, rect.height);
    if (!app.curImgEl) return;

    ctx.save();
    // 绘制底图阴影与底图
    const dx = app.panX;
    const dy = app.panY;
    const dw = app.imgW * app.zoom;
    const dh = app.imgH * app.zoom;
    ctx.shadowColor = "rgba(0,0,0,0.55)";
    ctx.shadowBlur = 22;
    ctx.drawImage(app.curImgEl, dx, dy, dw, dh);
    ctx.shadowBlur = 0;

    // 真实渲染预览模式下，后端已把文字和水印合成在图片里，前端不再叠加虚拟字框
    if (app.realPreviewMode) {
      ctx.restore();
      return;
    }

    // 选区叠加预览（仅在开启数据集手动留存且勾选选区预览时显示）
    if (isMaskOverlayActive() && app.curMaskEl) {
      ctx.drawImage(app.curMaskEl, dx, dy, dw, dh);
    }

    // 绘制正在涂抹的临时笔触预览
    if (app.isDrawing && (app.tool === "brush" || app.tool === "eraser") && app.strokePoints.length > 0) {
      ctx.save();
      ctx.beginPath();
      ctx.rect(dx, dy, dw, dh);
      ctx.clip();
      const rScreen = (Number(app.config.brush_radius || 32)) * app.zoom;
      ctx.lineCap = "round";
      ctx.lineJoin = "round";
      ctx.lineWidth = rScreen * 2;
      ctx.strokeStyle = app.tool === "eraser" ? "rgba(52, 211, 153, 0.42)" : "rgba(236, 72, 153, 0.45)";
      ctx.fillStyle = ctx.strokeStyle;
      if (app.strokePoints.length === 1) {
        const [sx, sy] = imageToScreen(app.strokePoints[0][0], app.strokePoints[0][1]);
        ctx.beginPath();
        ctx.arc(sx, sy, rScreen, 0, Math.PI * 2);
        ctx.fill();
      } else {
        ctx.beginPath();
        app.strokePoints.forEach((p, idx) => {
          const [sx, sy] = imageToScreen(p[0], p[1]);
          if (idx === 0) ctx.moveTo(sx, sy);
          else ctx.lineTo(sx, sy);
        });
        ctx.stroke();
      }
      ctx.restore();
    }

    // 绘制独立嵌字层（在打码底图之上）
    if (!app.hideText) {
      app.boxes.forEach((b, i) => {
        if (b.enabled === false) return;
        drawCanvasTextBox(b, i === app.selectedBoxIdx);
      });
    }

    // 绘制矩形框选预览（框选打码或新建字框）
    if (app.isDrawing && (app.tool === "rect" || app.tool === "newbox") && app.rectStart && app.rectCur) {
      const [sx1, sy1] = imageToScreen(app.rectStart[0], app.rectStart[1]);
      const [sx2, sy2] = imageToScreen(app.rectCur[0], app.rectCur[1]);
      const rx = Math.min(sx1, sx2);
      const ry = Math.min(sy1, sy2);
      const rw = Math.abs(sx2 - sx1);
      const rh = Math.abs(sy2 - sy1);
      ctx.save();
      ctx.setLineDash([6, 4]);
      ctx.lineWidth = 2;
      ctx.strokeStyle = app.tool === "newbox" ? "#3b82f6" : "#ec4899";
      ctx.fillStyle = app.tool === "newbox" ? "rgba(59,130,246,0.16)" : "rgba(236,72,153,0.18)";
      ctx.fillRect(rx, ry, rw, rh);
      ctx.strokeRect(rx, ry, rw, rh);
      ctx.restore();
    }

    ctx.restore();
  }

  function wrapCanvasLines(text, maxWidth) {
    const lines = [];
    for (const para of String(text || "").split("\n")) {
      let cur = "";
      for (const ch of Array.from(para)) {
        const test = cur + ch;
        if (cur && ctx.measureText(test).width > maxWidth) {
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

  function drawRoundedRect(x, y, w, h, r) {
    const rr = Math.min(r, w / 2, h / 2);
    ctx.beginPath();
    ctx.moveTo(x + rr, y);
    ctx.arcTo(x + w, y, x + w, y + h, rr);
    ctx.arcTo(x + w, y + h, x, y + h, rr);
    ctx.arcTo(x, y + h, x, y, rr);
    ctx.arcTo(x, y, x + w, y, rr);
    ctx.closePath();
  }

  function hexToRgbaStr(hex, alpha) {
    const clean = (hex || "#0F172A").replace("#", "");
    const full = clean.length === 3 ? clean.split("").map((c) => c + c).join("") : clean;
    const r = parseInt(full.slice(0, 2), 16) || 15;
    const g = parseInt(full.slice(2, 4), 16) || 23;
    const b = parseInt(full.slice(4, 6), 16) || 42;
    return `rgba(${r},${g},${b},${alpha})`;
  }

  function estimateBoxDimsForFont(text, fontSize, isNarration = false) {
    const imgW = Math.max(200, app.imgW || 800);
    const imgH = Math.max(200, app.imgH || 1000);
    const clean = String(text || "台词").trim() || "台词";
    let effChars = 0;
    for (const ch of Array.from(clean)) effChars += ch.charCodeAt(0) < 128 ? 0.55 : 1.0;
    effChars = Math.max(2.0, effChars);

    if (isNarration) {
      const targetW = Math.round(effChars * fontSize * 1.15 + fontSize * 1.8);
      const bw = Math.max(Math.round(imgW * 0.18), Math.min(Math.round(imgW * 0.88), targetW));
      const cpl = Math.max(4.0, (bw - fontSize * 1.2) / Math.max(12.0, fontSize));
      const nLines = Math.max(1, Math.ceil(effChars / cpl));
      const bh = Math.max(Math.round(fontSize * 1.8), Math.min(Math.round(imgH * 0.45), Math.round(nLines * fontSize * 1.38 + fontSize * 0.9)));
      return [bw, bh];
    }

    let idealCpl = 14.5;
    if (effChars <= 8) idealCpl = Math.max(5.0, effChars + 0.5);
    else if (effChars <= 22) idealCpl = 10.5;
    else if (effChars <= 40) idealCpl = 12.5;

    const rawW = Math.round(idealCpl * fontSize * 1.08 + fontSize * 0.9);
    const bw = Math.max(Math.round(imgW * 0.18), Math.min(Math.round(imgW * 0.88), rawW));
    const actualCpl = Math.max(2.5, (bw - fontSize * 0.6) / Math.max(12.0, fontSize * 1.02));
    let totalLines = 0;
    for (const ln of clean.split("\n")) {
      let lc = 0;
      for (const ch of Array.from(ln)) lc += ch.charCodeAt(0) < 128 ? 0.55 : 1.0;
      totalLines += Math.max(1, Math.ceil(Math.max(1.0, lc) / actualCpl));
    }
    const bh = Math.max(Math.round(fontSize * 1.8), Math.min(Math.round(imgH * 0.82), Math.round(totalLines * fontSize * 1.32 + fontSize * 0.85)));
    return [bw, bh];
  }

  function resizeBoxRectForSize(b, fontSize) {
    if (!b || !b.box || b.box.length < 4 || !app.imgW || !app.imgH) return;
    const role = roleById(b.role_id) || {};
    const isNar = Boolean(role.is_narration || b.kind === "narration");
    const cx = (b.box[0] + b.box[2]) * 0.5;
    const cy = (b.box[1] + b.box[3]) * 0.5;
    const [rawW, rawH] = estimateBoxDimsForFont(b.text, fontSize, isNar);
    const bw = Math.min(Math.max(32, app.imgW - 16), rawW);
    const bh = Math.min(Math.max(24, app.imgH - 16), rawH);
    const x1 = Math.round(Math.max(8, Math.min(app.imgW - 8 - bw, cx - bw * 0.5)));
    const y1 = Math.round(Math.max(8, Math.min(app.imgH - 8 - bh, cy - bh * 0.5)));
    b.box = [x1, y1, x1 + bw, y1 + bh];
  }

  function drawCanvasTextBox(b, isSelected) {
    const [x1, y1, x2, y2] = b.box;
    const [sx1, sy1] = imageToScreen(x1, y1);
    const [sx2, sy2] = imageToScreen(x2, y2);
    const bw = sx2 - sx1;
    const bh = sy2 - sy1;
    if (bw < 6 || bh < 6) return;

    const st = resolveBoxStyle(b);
    const text = String(b.text || "").trim();

    ctx.save();
    // 严格尊重用户设定的字号：仅在字号大到超出整张图片时才自动缩小，绝不被旧字框高度压回原字号
    const imgScreenW = Math.max(40, (app.imgW || 800) * app.zoom);
    const imgScreenH = Math.max(40, (app.imgH || 1000) * app.zoom);
    const maxCanvasW = Math.max(32, imgScreenW - 16 * app.zoom);
    const maxCanvasH = Math.max(32, imgScreenH - 16 * app.zoom);

    let fontSizePx = Math.max(8, st.size * app.zoom);
    const minFontPx = Math.max(7, 10 * app.zoom);
    let padX = st.bgEnabled ? Math.max(5, fontSizePx / 3) : Math.max(3, fontSizePx / 6);
    let padY = st.bgEnabled ? Math.max(4, fontSizePx / 4) : Math.max(2, fontSizePx / 6);
    let lines = [""];
    let lineH = fontSizePx * 1.24;
    let totalH = lineH;
    let widest = 0;

    while (true) {
      ctx.font = `600 ${fontSizePx}px ${st.cssFont}`;
      padX = st.bgEnabled ? Math.max(5, fontSizePx / 3) : Math.max(3, fontSizePx / 6);
      padY = st.bgEnabled ? Math.max(4, fontSizePx / 4) : Math.max(2, fontSizePx / 6);
      const effBw = Math.min(maxCanvasW, Math.max(bw, fontSizePx * 4.5 + padX * 2));
      const availW = Math.max(10, effBw - padX * 2);
      lines = wrapCanvasLines(text, availW);
      lineH = fontSizePx * 1.24;
      totalH = lines.length * lineH;
      widest = Math.max(...lines.map((ln) => ctx.measureText(ln).width), 0);
      if ((totalH <= maxCanvasH - padY * 2 && widest <= maxCanvasW - padX * 2) || fontSizePx <= minFontPx) break;
      fontSizePx = Math.max(minFontPx, fontSizePx - Math.max(1, 2 * app.zoom));
    }

    const cx = (sx1 + sx2) * 0.5;
    const cy = (sy1 + sy2) * 0.5;
    const drawW = Math.max(bw, Math.min(maxCanvasW, widest + padX * 2));
    const drawH = Math.max(bh, Math.min(maxCanvasH, totalH + padY * 2));
    const minImgX = app.panX + 8 * app.zoom;
    const maxImgX = app.panX + imgScreenW - 8 * app.zoom - drawW;
    const minImgY = app.panY + 8 * app.zoom;
    const maxImgY = app.panY + imgScreenH - 8 * app.zoom - drawH;
    const dx1 = Math.max(minImgX, Math.min(Math.max(minImgX, maxImgX), cx - drawW * 0.5));
    const dy1 = Math.max(minImgY, Math.min(Math.max(minImgY, maxImgY), cy - drawH * 0.5));
    const dx2 = dx1 + drawW;

    const preset = (app.config.text_style_preset || "comic").toLowerCase();
    const strokeScale = Math.max(0.5, Math.min(2.0, Number(app.config.text_stroke_scale ?? 1.0)));
    const presetMult = { comic: 1.0, bold: 1.38, card: 0.92, clean: 0.72 }[preset] || 1.0;
    const effBgEnabled = Boolean(st.bgEnabled || preset === "card");
    const effBgColor = (preset === "card" && !st.bgEnabled) ? "#0F172A" : st.bgColor;
    const effBgOpacity = (preset === "card" && !st.bgEnabled) ? 0.62 : st.bgOpacity;

    // 可选半透明圆角底条（背景/时间 或 柔雾底框保底档）
    if (effBgEnabled && text) {
      const bgH = Math.min(drawH, totalH + padY * 2);
      const bgW = Math.min(drawW, widest + padX * 2);
      const by1 = dy1 + (drawH - bgH) / 2;
      let bx1 = dx1 + (drawW - bgW) / 2;
      if (st.align === "left") bx1 = dx1;
      else if (st.align === "right") bx1 = dx2 - bgW;
      drawRoundedRect(bx1, by1, bgW, bgH, Math.max(6, Math.min(18, bgH / 4)));
      ctx.fillStyle = hexToRgbaStr(effBgColor, effBgOpacity);
      ctx.fill();
      if (preset === "card") {
        ctx.lineWidth = 1;
        ctx.strokeStyle = "rgba(255, 255, 255, 0.18)";
        ctx.stroke();
      }
    }

    // 绘制专业漫画级文字（微字距 + 整行严格分层 + 针孔填平 + 外廓柔影，杜绝啃字与内部小黑点）
    ctx.textBaseline = "top";
    ctx.lineJoin = "round";
    ctx.lineCap = "round";
    ctx.miterLimit = 2;
    const startY = dy1 + (drawH - totalH) / 2 + (lineH - fontSizePx) * 0.25;
    const useHalo = Boolean(st.stroke) && (preset === "comic" || preset === "bold") && !effBgEnabled;
    const strokeLineW = Math.max(2, fontSizePx * 0.21 * strokeScale * presetMult);
    const letterGap = Math.max(0.5, fontSizePx * 0.045);
    const hexS = (st.strokeColor || "#FFFFFF").replace("#", "");
    const sr = parseInt(hexS.slice(0, 2) || "ff", 16);
    const sg = parseInt(hexS.slice(2, 4) || "ff", 16);
    const sb = parseInt(hexS.slice(4, 6) || "ff", 16);
    const isLightStroke = (0.299 * sr + 0.587 * sg + 0.114 * sb) >= 150;

    // 预计算整块文字的字符坐标，确保先整块描边、再整块字芯（绝不互啃笔画）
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
      // 第 1 遍：整块柔和外投影
      if (useHalo) {
        ctx.save();
        ctx.shadowColor = isLightStroke
          ? (preset === "bold" ? "rgba(15, 23, 42, 0.62)" : "rgba(15, 23, 42, 0.46)")
          : (preset === "bold" ? "rgba(0, 0, 0, 0.48)" : "rgba(0, 0, 0, 0.36)");
        ctx.shadowBlur = Math.max(2, fontSizePx * (preset === "bold" ? 0.18 : 0.14));
        ctx.shadowOffsetX = 0;
        ctx.shadowOffsetY = Math.max(1, fontSizePx * 0.038);
        ctx.lineWidth = strokeLineW;
        ctx.strokeStyle = st.strokeColor;
        placedChars.forEach((c) => ctx.strokeText(c.ch, c.x, c.y));
        ctx.restore();
      }
      // 第 2 遍：干净描边 + 轻微十字填平字内细缝，避免出现讨厌的小黑点
      ctx.save();
      ctx.lineWidth = strokeLineW;
      ctx.strokeStyle = st.strokeColor;
      ctx.fillStyle = st.strokeColor;
      const seal = Math.max(0.6, strokeLineW * 0.18);
      if (strokeLineW >= 3.5) {
        for (const [ox, oy] of [[-seal, 0], [seal, 0], [0, -seal], [0, seal]]) {
          placedChars.forEach((c) => ctx.strokeText(c.ch, c.x + ox, c.y + oy));
        }
      }
      placedChars.forEach((c) => {
        ctx.strokeText(c.ch, c.x, c.y);
        ctx.fillText(c.ch, c.x, c.y);
      });
      ctx.restore();
    }
    // 第 3 遍：顶层完整锐利字芯
    ctx.fillStyle = st.color;
    placedChars.forEach((c) => ctx.fillText(c.ch, c.x, c.y));

    // 在「选/调字框」模式下，未选中框也画淡提示框便于发现与点选
    if (isSelected || app.tool === "select" || app.tool === "newbox") {
      ctx.setLineDash(isSelected ? [5, 3] : [3, 4]);
      ctx.lineWidth = isSelected ? 2 : 1;
      ctx.strokeStyle = isSelected ? "#3b82f6" : "rgba(148, 163, 184, 0.55)";
      ctx.strokeRect(sx1, sy1, bw, bh);
      ctx.setLineDash([]);
    }

    // 选中框的四角缩放手柄与角色标签
    if (isSelected) {
      const hs = 8;
      const corners = [[sx1, sy1], [sx2, sy1], [sx1, sy2], [sx2, sy2]];
      corners.forEach(([cx, cy]) => {
        ctx.fillStyle = "#ffffff";
        ctx.strokeStyle = "#2563eb";
        ctx.lineWidth = 2;
        ctx.fillRect(cx - hs / 2, cy - hs / 2, hs, hs);
        ctx.strokeRect(cx - hs / 2, cy - hs / 2, hs, hs);
      });

      // 左上角角色小标签
      const tag = st.roleName;
      ctx.font = `600 11px "Microsoft YaHei UI", sans-serif`;
      const tw = ctx.measureText(tag).width + 12;
      ctx.fillStyle = st.color;
      drawRoundedRect(sx1, Math.max(2, sy1 - 20), tw, 18, 4);
      ctx.fill();
      ctx.fillStyle = "#ffffff";
      ctx.textBaseline = "middle";
      ctx.fillText(tag, sx1 + 6, Math.max(2, sy1 - 20) + 9);
    }

    ctx.restore();
  }

  // -------------------- Canvas 鼠标与键盘交互 --------------------
  function hitTestBox(sx, sy) {
    // 优先检测已选中框的四角手柄
    if (app.selectedBoxIdx >= 0 && app.boxes[app.selectedBoxIdx]) {
      const b = app.boxes[app.selectedBoxIdx];
      const [x1, y1, x2, y2] = b.box;
      const corners = [
        imageToScreen(x1, y1),
        imageToScreen(x2, y1),
        imageToScreen(x1, y2),
        imageToScreen(x2, y2),
      ];
      for (let c = 0; c < 4; c++) {
        if (Math.hypot(sx - corners[c][0], sy - corners[c][1]) <= 11) {
          return { idx: app.selectedBoxIdx, corner: c };
        }
      }
    }
    // 逆序命中顶层框
    for (let i = app.boxes.length - 1; i >= 0; i--) {
      const b = app.boxes[i];
      if (b.enabled === false) continue;
      const [sx1, sy1] = imageToScreen(b.box[0], b.box[1]);
      const [sx2, sy2] = imageToScreen(b.box[2], b.box[3]);
      if (sx >= sx1 && sx <= sx2 && sy >= sy1 && sy <= sy2) {
        return { idx: i, corner: -1 };
      }
    }
    return null;
  }

  function updateBrushCursorPos(clientX, clientY) {
    const show = (app.tool === "brush" || app.tool === "eraser") && !app.spaceDown && !app.realPreviewMode && app.curImgEl;
    if (!show) {
      brushCursor.style.display = "none";
      return;
    }
    const rect = viewport.getBoundingClientRect();
    const x = clientX - rect.left;
    const y = clientY - rect.top;
    if (x < 0 || y < 0 || x > rect.width || y > rect.height) {
      brushCursor.style.display = "none";
      return;
    }
    const dia = Math.max(6, Number(app.config.brush_radius || 32) * 2 * app.zoom);
    brushCursor.style.display = "block";
    brushCursor.style.left = `${x}px`;
    brushCursor.style.top = `${y}px`;
    brushCursor.style.width = `${dia}px`;
    brushCursor.style.height = `${dia}px`;
    brushCursor.classList.toggle("eraser", app.tool === "eraser");
  }

  function setTool(tool) {
    app.tool = tool;
    document.querySelectorAll("#toolGroup .tool-btn").forEach((b) => {
      b.classList.toggle("active", b.dataset.tool === tool);
    });
    const stayInPool = app.activeRightTab === "pool";
    if (tool === "brush" || tool === "eraser") {
      viewport.style.cursor = "none";
      if (!stayInPool) switchRightTab("censor");
    } else if (tool === "rect") {
      viewport.style.cursor = "crosshair";
      brushCursor.style.display = "none";
      if (!stayInPool) switchRightTab("censor");
    } else if (tool === "newbox") {
      viewport.style.cursor = "crosshair";
      brushCursor.style.display = "none";
      if (!stayInPool) switchRightTab("text");
    } else {
      viewport.style.cursor = "default";
      brushCursor.style.display = "none";
      if (!stayInPool) switchRightTab("text");
    }
    renderCanvas();
  }

  function switchRightTab(tab) {
    app.activeRightTab = tab;
    document.querySelectorAll(".rtab").forEach((b) => b.classList.toggle("active", b.dataset.rtab === tab));
    $("rtabPool").classList.toggle("active", tab === "pool");
    $("rtabCensor").classList.toggle("active", tab === "censor");
    $("rtabText").classList.toggle("active", tab === "text");
    $("rtabExport").classList.toggle("active", tab === "export");
    if (tab === "pool") renderPoolPanel();
  }

  function bindCanvasEvents() {
    viewport.addEventListener("mousemove", (e) => {
      const rect = viewport.getBoundingClientRect();
      const sx = e.clientX - rect.left;
      const sy = e.clientY - rect.top;
      updateBrushCursorPos(e.clientX, e.clientY);

      if (app.isPanning && app.panStart) {
        app.panX = app.panStart.panX + (e.clientX - app.panStart.x);
        app.panY = app.panStart.panY + (e.clientY - app.panStart.y);
        renderCanvas();
        return;
      }

      if (!app.curImgEl || app.realPreviewMode) return;
      const [ix, iy] = screenToImage(sx, sy);

      if (app.isDrawing && (app.tool === "brush" || app.tool === "eraser")) {
        const last = app.strokePoints[app.strokePoints.length - 1];
        if (!last || Math.hypot(ix - last[0], iy - last[1]) >= 2.5) {
          app.strokePoints.push([ix, iy]);
          renderCanvas();
        }
        return;
      }

      if (app.isDrawing && (app.tool === "rect" || app.tool === "newbox")) {
        app.rectCur = [
          Math.max(0, Math.min(app.imgW, ix)),
          Math.max(0, Math.min(app.imgH, iy)),
        ];
        renderCanvas();
        return;
      }

      if (app.boxDragMode && app.selectedBoxIdx >= 0 && app.boxOrigRect) {
        const b = app.boxes[app.selectedBoxIdx];
        const dx = ix - app.boxDragStart[0];
        const dy = iy - app.boxDragStart[1];
        let [ox1, oy1, ox2, oy2] = app.boxOrigRect;
        if (app.boxDragMode === "move") {
          const bw = ox2 - ox1;
          const bh = oy2 - oy1;
          let nx1 = Math.max(0, Math.min(app.imgW - bw, ox1 + dx));
          let ny1 = Math.max(0, Math.min(app.imgH - bh, oy1 + dy));
          b.box = [Math.round(nx1), Math.round(ny1), Math.round(nx1 + bw), Math.round(ny1 + bh)];
        } else if (app.boxDragMode === "resize") {
          const minS = 28;
          if (app.boxDragCorner === 0) {
            ox1 = Math.min(ox2 - minS, Math.max(0, ox1 + dx));
            oy1 = Math.min(oy2 - minS, Math.max(0, oy1 + dy));
          } else if (app.boxDragCorner === 1) {
            ox2 = Math.max(ox1 + minS, Math.min(app.imgW, ox2 + dx));
            oy1 = Math.min(oy2 - minS, Math.max(0, oy1 + dy));
          } else if (app.boxDragCorner === 2) {
            ox1 = Math.min(ox2 - minS, Math.max(0, ox1 + dx));
            oy2 = Math.max(oy1 + minS, Math.min(app.imgH, oy2 + dy));
          } else if (app.boxDragCorner === 3) {
            ox2 = Math.max(ox1 + minS, Math.min(app.imgW, ox2 + dx));
            oy2 = Math.max(oy1 + minS, Math.min(app.imgH, oy2 + dy));
          }
          b.box = [Math.round(ox1), Math.round(oy1), Math.round(ox2), Math.round(oy2)];
        }
        renderCanvas();
        return;
      }

      // 悬停光标提示（选字框模式）
      if (app.tool === "select" && !app.spaceDown) {
        const hit = hitTestBox(sx, sy);
        if (hit) {
          if (hit.corner === 0 || hit.corner === 3) viewport.style.cursor = "nwse-resize";
          else if (hit.corner === 1 || hit.corner === 2) viewport.style.cursor = "nesw-resize";
          else viewport.style.cursor = "move";
        } else {
          viewport.style.cursor = "default";
        }
      }
    });

    viewport.addEventListener("mouseleave", () => {
      brushCursor.style.display = "none";
    });

    viewport.addEventListener("mousedown", (e) => {
      if (!app.curImgEl || changingOrder || canvasBusy()) return;
      const rect = viewport.getBoundingClientRect();
      const sx = e.clientX - rect.left;
      const sy = e.clientY - rect.top;

      // 中键或按住空格左键：平移画布
      if (e.button === 1 || (e.button === 0 && app.spaceDown)) {
        e.preventDefault();
        app.isPanning = true;
        app.panStart = { x: e.clientX, y: e.clientY, panX: app.panX, panY: app.panY };
        viewport.style.cursor = "grabbing";
        return;
      }
      if (e.button !== 0 || app.realPreviewMode) return;

      const [ix, iy] = screenToImage(sx, sy);

      if (app.tool === "brush" || app.tool === "eraser") {
        if (app.busyBrush) return;
        app.isDrawing = true;
        app.strokePoints = [[ix, iy]];
        renderCanvas();
        return;
      }

      if (app.tool === "rect" || app.tool === "newbox") {
        const cx = Math.max(0, Math.min(app.imgW, ix));
        const cy = Math.max(0, Math.min(app.imgH, iy));
        app.isDrawing = true;
        app.rectStart = [cx, cy];
        app.rectCur = [cx, cy];
        renderCanvas();
        return;
      }

      if (app.tool === "select") {
        const hit = hitTestBox(sx, sy);
        if (hit) {
          app.selectedBoxIdx = hit.idx;
          pushBoxUndo();
          app.boxDragMode = hit.corner >= 0 ? "resize" : "move";
          app.boxDragCorner = hit.corner;
          app.boxDragStart = [ix, iy];
          app.boxOrigRect = [...app.boxes[hit.idx].box];
          renderSelectedBoxPanel();
          renderCurBoxesList();
          renderCanvas();
        } else {
          app.selectedBoxIdx = -1;
          renderSelectedBoxPanel();
          renderCurBoxesList();
          renderCanvas();
        }
      }
    });

    window.addEventListener("mouseup", async () => {
      if (app.isPanning) {
        app.isPanning = false;
        app.panStart = null;
        setTool(app.tool);
        return;
      }

      if (app.boxDragMode) {
        app.boxDragMode = null;
        app.boxOrigRect = null;
        scheduleBoxesSave();
        return;
      }

      if (!app.isDrawing) return;
      app.isDrawing = false;

      if (app.tool === "brush" || app.tool === "eraser") {
        const pts = app.strokePoints;
        if (pts.length > 0 && app.curIdx >= 0) {
          app.busyBrush = true;
          try {
            const res = await apiPost("/api/censor/brush", {
              idx: app.curIdx,
              points: pts,
              radius: Number(app.config.brush_radius || 32),
              effect: app.config.effect || "mosaic",
              strength: Number(app.config.strength || 5),
              feather: Number(app.config.brush_feather ?? 4),
              erase: app.tool === "eraser",
              solid_color: app.config.solid_color || "#000000",
            });
            app.strokePoints = [];
            if (res.ok) {
              pushCensorUndo(app.tool === "eraser" ? "橡皮擦" : "涂抹打码");
              applyEditStatus(app.curIdx, res);
              await loadCurrentImageBitmap(res.version, "work");
              if (isMaskOverlayActive()) await loadCurrentMaskBitmap(res.version);
              updateImageListItemMeta(app.curIdx);
            }
          } catch (e) {
            app.strokePoints = [];
            toast(`涂抹失败: ${e.message}`, "error");
          } finally {
            app.busyBrush = false;
            renderCanvas();
          }
        } else {
          app.strokePoints = [];
          renderCanvas();
        }
        return;
      }

      if (app.tool === "rect" && app.rectStart && app.rectCur) {
        const box = [
          Math.round(Math.min(app.rectStart[0], app.rectCur[0])),
          Math.round(Math.min(app.rectStart[1], app.rectCur[1])),
          Math.round(Math.max(app.rectStart[0], app.rectCur[0])),
          Math.round(Math.max(app.rectStart[1], app.rectCur[1])),
        ];
        app.rectStart = null;
        app.rectCur = null;
        if (box[2] - box[0] >= 4 && box[3] - box[1] >= 4) {
          try {
            const res = await apiPost("/api/censor/rect", {
              idx: app.curIdx,
              box,
              effect: app.config.effect || "mosaic",
              strength: Number(app.config.strength || 5),
            });
            if (res.ok) {
              pushCensorUndo("框选打码");
              applyEditStatus(app.curIdx, res);
              await loadCurrentImageBitmap(res.version, "work");
              if (isMaskOverlayActive()) await loadCurrentMaskBitmap(res.version);
              updateImageListItemMeta(app.curIdx);
            }
          } catch (e) {
            toast(`打码失败: ${e.message}`, "error");
          }
        }
        renderCanvas();
        return;
      }

      if (app.tool === "newbox" && app.rectStart && app.rectCur) {
        const box = [
          Math.round(Math.min(app.rectStart[0], app.rectCur[0])),
          Math.round(Math.min(app.rectStart[1], app.rectCur[1])),
          Math.round(Math.max(app.rectStart[0], app.rectCur[0])),
          Math.round(Math.max(app.rectStart[1], app.rectCur[1])),
        ];
        app.rectStart = null;
        app.rectCur = null;
        if (box[2] - box[0] >= 24 && box[3] - box[1] >= 20) {
          const defRole = app.roles[0]?.id || "";
          createBoxAt(box, defRole, "新台词");
          setTool("select");
          openQuickEditForSelected();
        }
        renderCanvas();
      }
    });

    // 双击字框快速改字
    viewport.addEventListener("dblclick", (e) => {
      if (!app.curImgEl || app.realPreviewMode) return;
      const rect = viewport.getBoundingClientRect();
      const sx = e.clientX - rect.left;
      const sy = e.clientY - rect.top;
      const hit = hitTestBox(sx, sy);
      if (hit) {
        app.selectedBoxIdx = hit.idx;
        setTool("select");
        renderSelectedBoxPanel();
        renderCurBoxesList();
        renderCanvas();
        openQuickEditForSelected();
      }
    });

    // 滚轮缩放（Shift+滚轮调笔刷粗细）
    viewport.addEventListener("wheel", (e) => {
      if (!app.curImgEl) return;
      e.preventDefault();
      if (e.shiftKey && (app.tool === "brush" || app.tool === "eraser")) {
        const delta = e.deltaY < 0 ? 4 : -4;
        adjustBrushRadius(delta);
        updateBrushCursorPos(e.clientX, e.clientY);
        return;
      }
      const rect = viewport.getBoundingClientRect();
      const sx = e.clientX - rect.left;
      const sy = e.clientY - rect.top;
      const factor = e.deltaY < 0 ? 1.14 : 1 / 1.14;
      const newZoom = Math.max(0.1, Math.min(8, app.zoom * factor));
      app.panX = sx - (sx - app.panX) * (newZoom / app.zoom);
      app.panY = sy - (sy - app.panY) * (newZoom / app.zoom);
      app.zoom = newZoom;
      updateZoomLabel();
      updateBrushCursorPos(e.clientX, e.clientY);
      renderCanvas();
    }, { passive: false });
  }

  function adjustBrushRadius(delta) {
    const next = Math.max(6, Math.min(180, Number(app.config.brush_radius || 32) + delta));
    app.config.brush_radius = next;
    $("brushRadiusSlider").value = next;
    $("brushRadiusVal").textContent = next;
    saveConfigPatch({ brush_radius: next });
  }

  // -------------------- 全局跨图撤销与字框管理 --------------------
  function updateUndoButtonTooltip() {
    const btn = $("btnUndo");
    if (!btn) return;
    if (!app.globalHistory.length) {
      btn.title = "撤销上一步 (Ctrl+Z，支持隔图撤销)";
      btn.textContent = "↩️ 撤销";
      return;
    }
    const top = app.globalHistory[app.globalHistory.length - 1];
    const tag = `图#${top.imgIdx + 1} ${top.label}`;
    btn.title = `撤销上一步 (Ctrl+Z)：${tag}`;
    btn.textContent = top.imgIdx !== app.curIdx ? `↩️ 撤图#${top.imgIdx + 1}` : "↩️ 撤销";
  }

  function pushBoxUndo(label = "字框修改") {
    if (app.curIdx < 0) return;
    app.globalHistory.push({
      type: "boxes",
      imgIdx: app.curIdx,
      prevBoxes: JSON.parse(JSON.stringify(app.boxes)),
      label,
    });
    if (app.globalHistory.length > 100) app.globalHistory.shift();
    updateUndoButtonTooltip();
  }

  function applyEditStatus(idx, res) {
    const patch = { version: res.version, censored: res.censored, exported: false };
    if (res.mask_invalid !== undefined) patch.mask_invalid = Boolean(res.mask_invalid);
    if (res.dataset_version === app.datasetInfo.version) patch.dataset_status = res.dataset_status || "";
    Object.assign(app.images[idx], patch);
  }

  function pushCensorUndo(label = "打码") {
    if (app.curIdx < 0) return;
    // 后端按图保留 25 步，前端不再引用已淘汰的第 26 步。
    const same = app.globalHistory.filter(op => op.type === "censor" && op.imgIdx === app.curIdx);
    if (same.length >= 25) app.globalHistory.splice(app.globalHistory.indexOf(same[0]), 1);
    app.globalHistory.push({
      type: "censor",
      imgIdx: app.curIdx,
      label,
    });
    if (app.globalHistory.length > 100) app.globalHistory.shift();
    updateUndoButtonTooltip();
  }

  function createBoxAt(box, roleId, text) {
    pushBoxUndo();
    const role = roleById(roleId);
    app.boxes.push({
      id: Math.random().toString(36).slice(2, 11),
      role_id: roleId,
      kind: role?.is_narration ? "narration" : "dialogue",
      text: text || "台词",
      enabled: true,
      box,
      font: "",
      size: null,
      color: "",
      stroke: null,
      stroke_color: "",
      align: "",
      bg_enabled: null,
      bg_color: "",
      bg_opacity: null,
    });
    app.selectedBoxIdx = app.boxes.length - 1;
    renderSelectedBoxPanel();
    renderCurBoxesList();
    scheduleBoxesSave();
    renderCanvas();
  }

  function insertQuickBoxForRole(roleId) {
    if (!app.curImgEl) {
      toast("请先打开一张图片", "warn");
      return;
    }
    const role = roleById(roleId);
    const isNar = Boolean(role?.is_narration);
    const bw = Math.round(app.imgW * (isNar ? 0.34 : 0.32));
    const bh = Math.round(app.imgH * (isNar ? 0.08 : 0.14));
    const x1 = isNar ? Math.round(app.imgW * 0.05) : Math.round((app.imgW - bw) / 2);
    const y1 = isNar ? Math.round(app.imgH * 0.04) : Math.round(app.imgH * 0.12 + (app.boxes.length % 4) * 40);
    createBoxAt([x1, y1, x1 + bw, y1 + bh], roleId, isNar ? "次日 · 放学后" : "新台词");
    setTool("select");
    openQuickEditForSelected();
  }

  function scheduleBoxesSave() {
    if (app.curIdx < 0) return;
    app.images[app.curIdx].box_count = app.boxes.length;
    app.images[app.curIdx].exported = false;
    updateImageListItemMeta(app.curIdx);
    $("statusMeta").textContent = `${app.imgW} × ${app.imgH} px · ${app.boxes.length} 个字框`;
    app.boxesDirty = true;
    clearTimeout(app.boxesSaveTimer);
    app.boxesSaveTimer = setTimeout(flushEdits, 280);
  }

  async function flushEdits() {
    clearTimeout(app.boxesSaveTimer);
    app.boxesSaveTimer = null;
    try {
      if (app.boxesDirty && app.curIdx >= 0) {
        const idx = app.curIdx;
        app.boxesDirty = false;
        try {
          const res = await apiPost(`/api/boxes/${idx}`, { boxes: app.boxes });
          if (res.placed_map) {
            app.placedMap = res.placed_map;
            renderPoolPanel();
          }
        } catch (e) {
          app.boxesDirty = true;  // 下一次保存重试，禁止带着未提交的字框翻页。
          throw e;
        }
      }
      while (pendingEdits.size) await Promise.all([...pendingEdits]);
      if (app.boxesDirty) return flushEdits();
      return true;
    } catch (e) {
      toast("编辑尚未提交，操作已停止：" + e.message, "error");
      return false;
    }
  }

  function renderRolesPanel() {
    const wrap = $("rolesPanelList");
    wrap.innerHTML = "";
    app.roles.forEach((role, rIdx) => {
      const card = document.createElement("div");
      card.className = "role-card" + (role.is_narration ? " narration" : "");
      card.innerHTML = `
        <div class="role-card-head">
          <input type="text" class="role-name-input" value="${escapeHtml(role.name)}" ${role.is_narration ? "readonly" : ""} />
          <button class="btn btn-xs btn-primary btn-insert-role" title="在当前图插入该角色的新字框">+ 插入</button>
          ${role.is_narration ? "" : `<button class="btn btn-xs btn-danger-ghost btn-del-role" title="删除角色">✕</button>`}
        </div>
        <div class="role-controls">
          <label class="role-ctrl-item">字色 <input type="color" class="rc-color" value="${role.color || "#FF3B7F"}" /></label>
          <label class="role-ctrl-item">描边 <input type="checkbox" class="rc-stroke" ${role.stroke !== false ? "checked" : ""} /> <input type="color" class="rc-scolor" value="${role.stroke_color || "#FFFFFF"}" /></label>
          <label class="role-ctrl-item"><input type="checkbox" class="rc-bg" ${role.bg_enabled ? "checked" : ""} /> 背景底条</label>
        </div>
      `;

      const syncRoles = () => {
        apiPost("/api/roles", { roles: app.roles }).catch(() => {});
        renderCanvas();
        renderCurBoxesList();
        renderSelectedBoxPanel();
        if (app.view === "script") renderScriptRolesBar();
      };

      card.querySelector(".role-name-input").addEventListener("input", (e) => {
        role.name = e.target.value;
        syncRoles();
      });
      card.querySelector(".rc-color").addEventListener("input", (e) => {
        role.color = e.target.value;
        syncRoles();
      });
      card.querySelector(".rc-stroke").addEventListener("change", (e) => {
        role.stroke = e.target.checked;
        syncRoles();
      });
      card.querySelector(".rc-scolor").addEventListener("input", (e) => {
        role.stroke_color = e.target.value;
        syncRoles();
      });
      card.querySelector(".rc-bg").addEventListener("change", (e) => {
        role.bg_enabled = e.target.checked;
        syncRoles();
      });
      card.querySelector(".btn-insert-role").addEventListener("click", () => insertQuickBoxForRole(role.id));
      const delBtn = card.querySelector(".btn-del-role");
      if (delBtn) {
        delBtn.addEventListener("click", () => {
          const others = app.roles.filter((r) => r.id !== role.id && !r.is_narration);
          if (others.length < 1) {
            toast("至少保留一个角色", "warn");
            return;
          }
          const target = others[0];
          const oldId = role.id;
          // 将该角色在当前图字框与审稿台里的条目自动合并到保留角色，方便收拢龙套角色
          app.boxes.forEach((b) => { if (b.role_id === oldId) b.role_id = target.id; });
          app.scriptItems.forEach((it) => {
            if (it.role_id === oldId) {
              it.role_id = target.id;
              it.role_name = target.name;
            }
          });
          app.roles.splice(rIdx, 1);
          renderRolesPanel();
          renderScriptRoleFilter();
          if (app.view === "script") renderScriptTable();
          scheduleBoxesSave();
          scheduleScriptItemsSave();
          syncRoles();
          toast(`已删除「${role.name}」，其台词已自动并入「${target.name}」`, "info");
        });
      }
      wrap.appendChild(card);
    });

    // 同步选中框的角色下拉选项
    const boxRoleSel = $("boxRoleSelect");
    const prev = boxRoleSel.value;
    boxRoleSel.innerHTML = app.roles.map((r) => `<option value="${r.id}">${escapeHtml(r.name)}</option>`).join("");
    if (prev) boxRoleSel.value = prev;
  }

  function addNewRole() {
    const idx = app.roles.filter((r) => !r.is_narration).length + 1;
    const palette = ["#FF3B7F", "#2563EB", "#EA580C", "#059669", "#7C3AED", "#DC2626"];
    const newRole = {
      id: `role_${Date.now().toString(36)}`,
      name: `角色${idx}`,
      is_narration: false,
      color: palette[(idx - 1) % palette.length],
      stroke: true,
      stroke_color: "#FFFFFF",
      font: app.defaultFont || "",
      size: Number(app.config.text_size || 36),
      align: "center",
      bg_enabled: false,
      bg_color: "#0F172A",
      bg_opacity: 0.72,
    };
    const narIdx = app.roles.findIndex((r) => r.is_narration);
    if (narIdx >= 0) app.roles.splice(narIdx, 0, newRole);
    else app.roles.push(newRole);
    apiPost("/api/roles", { roles: app.roles }).catch(() => {});
    renderRolesPanel();
    renderScriptRolesBar();
    renderScriptRoleFilter();
    toast(`已新增 ${newRole.name}`, "success");
  }

  function renderSelectedBoxPanel() {
    const b = app.boxes[app.selectedBoxIdx];
    if (!b) {
      $("noBoxSelectedHint").classList.remove("hidden");
      $("selectedBoxForm").classList.add("hidden");
      return;
    }
    $("noBoxSelectedHint").classList.add("hidden");
    $("selectedBoxForm").classList.remove("hidden");
    $("boxTextInput").value = b.text || "";
    $("boxRoleSelect").value = b.role_id || app.roles[0]?.id || "";
    $("boxSizeInput").value = b.size || "";
    $("boxAlignSelect").value = b.align || "";
    const st = resolveBoxStyle(b);
    $("boxColorOverride").value = st.color;
    $("boxBgSelect").value = b.bg_enabled === null || b.bg_enabled === undefined ? "" : String(Boolean(b.bg_enabled));
  }

  function renderCurBoxesList() {
    $("curBoxesCount").textContent = String(app.boxes.length);
    const list = $("curBoxesList");
    if (!app.boxes.length) {
      list.innerHTML = `<div class="muted-center">本图暂无嵌字</div>`;
      return;
    }
    list.innerHTML = "";
    app.boxes.forEach((b, i) => {
      const st = resolveBoxStyle(b);
      const item = document.createElement("div");
      item.className = "mini-box-item" + (i === app.selectedBoxIdx ? " active" : "");
      item.innerHTML = `
        <span class="color-dot" style="background:${st.color}"></span>
        <span class="mini-box-text">${escapeHtml(b.text || "(空)")}</span>
      `;
      item.addEventListener("click", () => {
        app.selectedBoxIdx = i;
        setTool("select");
        renderSelectedBoxPanel();
        renderCurBoxesList();
        renderCanvas();
      });
      list.appendChild(item);
    });
  }

  function openQuickEditForSelected() {
    const b = app.boxes[app.selectedBoxIdx];
    if (!b) return;
    app.quickEditBoxIdx = app.selectedBoxIdx;
    $("quickEditTextarea").value = b.text || "";
    openModal("modalQuickEdit");
    setTimeout(() => $("quickEditTextarea").focus(), 40);
  }

  function deleteSelectedBox() {
    if (app.selectedBoxIdx < 0 || !app.boxes[app.selectedBoxIdx]) return;
    pushBoxUndo();
    app.boxes.splice(app.selectedBoxIdx, 1);
    app.selectedBoxIdx = -1;
    renderSelectedBoxPanel();
    renderCurBoxesList();
    scheduleBoxesSave();
    renderCanvas();
  }

  // -------------------- 画布右侧：待嵌台词池（逐张自由选图嵌字） --------------------
  function getItemDisplayText(it) {
    return (it.use_polished && it.polished_text && it.polished_text.trim()) ? it.polished_text.trim() : String(it.raw_text || "").trim();
  }

  function isItemPlaced(it) {
    const arr = app.placedMap[it.id];
    return Array.isArray(arr) && arr.length > 0;
  }

  function renderPoolPanel() {
    const listEl = $("poolList");
    if (!listEl) return;
    const enabledItems = app.scriptItems.filter((it) => it.enabled !== false && getItemDisplayText(it));
    const placedCount = enabledItems.filter((it) => isItemPlaced(it)).length;
    $("poolProgressText").textContent = `已嵌 ${placedCount} / ${enabledItems.length}`;
    const pct = enabledItems.length ? Math.round((placedCount / enabledItems.length) * 100) : 0;
    $("poolProgressBar").style.width = `${pct}%`;

    // 更新 Tab 标签上的剩余待嵌小红点数字
    const remain = enabledItems.length - placedCount;
    $("rtabBtnPool").textContent = remain > 0 ? `📋 台词池 (${remain})` : "📋 台词池";

    if (!enabledItems.length) {
      listEl.innerHTML = `<div class="muted-center" style="margin-top:26px;">
        还没有待嵌台词。<br/>
        请先点顶部「📄 导入文档」并在审核台勾选确认，<br/>
        即可在此边翻图边挑着逐张嵌字！
      </div>`;
      return;
    }

    const onlyUnplaced = $("poolOnlyUnplaced").checked;
    const q = ($("poolSearchInput").value || "").trim().toLowerCase();

    const filtered = enabledItems.filter((it) => {
      if (onlyUnplaced && isItemPlaced(it)) return false;
      if (q) {
        const hay = `${it.shot_num} ${it.role_name} ${getItemDisplayText(it)} ${it.scene_hint || ""}`.toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    });

    if (!filtered.length) {
      listEl.innerHTML = `<div class="muted-center" style="margin-top:26px;">
        ${onlyUnplaced && placedCount === enabledItems.length
          ? "🎉 审核通过的所有台词都已嵌完啦！<br/>取消勾选「仅未嵌」可回看全部记录。"
          : "没有符合搜索条件的台词"}
      </div>`;
      return;
    }

    // 找出第一条待嵌台词用于醒目高亮（彻底告别盲嵌）
    const firstUnplaced = enabledItems.find((it) => !isItemPlaced(it));
    const nextItemId = firstUnplaced ? firstUnplaced.id : null;
    const nextShotNum = firstUnplaced ? Number(firstUnplaced.shot_num || 1) : null;

    // 按分镜号分组
    const groups = new Map();
    filtered.forEach((it) => {
      const key = Number(it.shot_num || 1);
      if (!groups.has(key)) groups.set(key, []);
      groups.get(key).push(it);
    });

    listEl.innerHTML = "";
    const frag = document.createDocumentFragment();
    groups.forEach((items, shotNum) => {
      const unplacedInGroup = items.filter((it) => !isItemPlaced(it));
      const groupDiv = document.createElement("div");
      const isNextGroup = nextShotNum !== null && shotNum === nextShotNum && unplacedInGroup.length > 0;
      groupDiv.className = "pool-shot-group"
        + (unplacedInGroup.length === 0 ? " all-placed" : "")
        + (isNextGroup ? " next-up" : "");

      const sceneHint = items.find((x) => x.scene_hint)?.scene_hint || "";
      const head = document.createElement("div");
      head.className = "pool-shot-head";
      head.innerHTML = `
        <span class="pool-shot-title" title="${escapeHtml(sceneHint)}">#${String(shotNum).padStart(3, "0")}<small>${escapeHtml(sceneHint.slice(0, 18))}</small></span>
        <button class="btn btn-xs btn-primary btn-place-group" ${unplacedInGroup.length === 0 ? "disabled" : ""} title="将本镜未嵌的 ${unplacedInGroup.length} 条台词一起智能选位嵌到当前图">+ 本镜全嵌 (${unplacedInGroup.length})</button>
      `;
      head.querySelector(".btn-place-group").addEventListener("click", () => {
        placeScriptItemsToCurrent(unplacedInGroup.map((x) => x.id));
      });
      groupDiv.appendChild(head);

      const itemsWrap = document.createElement("div");
      itemsWrap.className = "pool-shot-items";
      items.forEach((it) => {
        const placedIdxs = app.placedMap[it.id] || [];
        const isPlaced = placedIdxs.length > 0;
        const role = roleById(it.role_id) || { color: "#FF3B7F", name: it.role_name || "角色" };
        const txt = getItemDisplayText(it);

        const row = document.createElement("div");
        row.className = "pool-item"
          + (isPlaced ? " placed" : "")
          + (it.id === nextItemId ? " next-item" : "");
        row.innerHTML = `
          <div class="pool-item-top">
            <span class="pool-item-role">
              <span class="color-dot" style="background:${role.color}"></span>
              <span>${escapeHtml(role.name)}</span>
              ${it.is_inner ? `<span class="tag-inner">内心</span>` : ""}
              ${(it.kind === "narration" || it.role_id === NARRATION_ROLE_ID) ? `<span class="tag-nar">背景/时间</span>` : ""}
            </span>
            <div class="inline-flex">
              ${isPlaced
                ? `<span class="pool-placed-tag" title="点击跳转查看已嵌图片">✓ 图#${placedIdxs.map((i) => i + 1).join(",")}</span>
                   <button class="btn btn-xs btn-ghost btn-unplace-one" title="从对应图片撤回这条台词，恢复待嵌状态">↩️</button>`
                : `<button class="btn btn-xs btn-primary btn-place-one" title="将这条台词智能避让嵌到当前正在看的图上">+ 嵌本图</button>`
              }
            </div>
          </div>
          <div class="pool-item-text" title="点击可直接嵌到当前图">${escapeHtml(txt)}</div>
        `;

        const placeBtn = row.querySelector(".btn-place-one");
        if (placeBtn) {
          placeBtn.addEventListener("click", () => placeScriptItemsToCurrent([it.id]));
        }
        const unplaceBtn = row.querySelector(".btn-unplace-one");
        if (unplaceBtn) {
          unplaceBtn.addEventListener("click", () => unplaceScriptItem(it.id));
        }
        const jumpTag = row.querySelector(".pool-placed-tag");
        if (jumpTag && placedIdxs.length) {
          jumpTag.addEventListener("click", () => selectImage(placedIdxs[0]));
        }
        // 双击台词正文也能快捷嵌到当前图（如果尚未嵌）
        row.querySelector(".pool-item-text").addEventListener("dblclick", () => {
          placeScriptItemsToCurrent([it.id]);
        });
        itemsWrap.appendChild(row);
      });

      groupDiv.appendChild(itemsWrap);
      frag.appendChild(groupDiv);
    });
    listEl.appendChild(frag);
  }

  async function placeScriptItemsToCurrent(itemIds) {
    if (app.curIdx < 0 || !app.images.length) {
      toast("请先打开图包并选中一张图片！", "warn");
      return;
    }
    if (!itemIds || !itemIds.length) return;
    if (!await flushEdits()) return;
    try {
      pushBoxUndo(itemIds.length > 1 ? `整镜嵌字(${itemIds.length}条)` : "嵌字");
      const res = await apiPost("/api/boxes/place_items", {
        idx: app.curIdx,
        item_ids: itemIds,
      });
      if (res.ok) {
        app.boxes = res.boxes || [];
        app.placedMap = res.placed_map || app.placedMap;
        app.selectedBoxIdx = app.boxes.length - 1;
        app.images[app.curIdx].exported = false;
        app.images[app.curIdx].box_count = app.boxes.length;
        updateImageListItemMeta(app.curIdx);
        renderSelectedBoxPanel();
        renderCurBoxesList();
        renderPoolPanel();
        renderCanvas();
        $("statusMeta").textContent = `${app.imgW} × ${app.imgH} px · ${app.boxes.length} 个字框`;
        setStatus(`已智能嵌入 ${res.added} 条台词到当前图（可切「选/调字框 V」微调位置，或直接按 B 涂抹打码）`);
        toast(`已嵌入 ${res.added} 条到当前图 #${app.curIdx + 1}`, "success", 1800);
      }
    } catch (e) {
      toast(`嵌字失败: ${e.message}`, "error");
    }
  }

  async function unplaceScriptItem(sid) {
    if (!await flushEdits()) return;
    try {
      const res = await apiPost("/api/boxes/unplace_item", { script_item_id: sid });
      if (res.ok) {
        app.placedMap = res.placed_map || {};
        // 如果当前图受影响，立即刷新当前图字框
        if ((res.affected || []).includes(app.curIdx)) {
          app.boxes = app.boxes.filter((b) => b.script_item_id !== sid);
          app.selectedBoxIdx = -1;
          renderSelectedBoxPanel();
          renderCurBoxesList();
          renderCanvas();
        }
        // 更新左侧列表字数角标
        (res.affected || []).forEach((imgIdx) => {
          if (app.images[imgIdx]) {
            app.images[imgIdx].exported = false;
            app.images[imgIdx].box_count = Math.max(0, (app.images[imgIdx].box_count || 1) - 1);
            updateImageListItemMeta(imgIdx);
          }
        });
        renderPoolPanel();
        if (app.view === "script") renderScriptTable();
        toast("已撤回该条台词，恢复为待嵌状态", "info", 1800);
      }
    } catch (e) {
      toast(`撤回失败: ${e.message}`, "error");
    }
  }

  function placeNextUnplacedItem() {
    const next = app.scriptItems.find((it) => it.enabled !== false && getItemDisplayText(it) && !isItemPlaced(it));
    if (!next) {
      toast("所有审核通过的台词都已经嵌完啦！", "info");
      return;
    }
    placeScriptItemsToCurrent([next.id]);
  }

  function placeNextUnplacedShot() {
    const first = app.scriptItems.find((it) => it.enabled !== false && getItemDisplayText(it) && !isItemPlaced(it));
    if (!first) {
      toast("所有审核通过的台词都已经嵌完啦！", "info");
      return;
    }
    const shotNum = Number(first.shot_num || 1);
    const groupIds = app.scriptItems
      .filter((it) => it.enabled !== false && getItemDisplayText(it) && !isItemPlaced(it) && Number(it.shot_num || 1) === shotNum)
      .map((it) => it.id);
    placeScriptItemsToCurrent(groupIds);
  }

  async function sendScriptToPool() {
    const enabledCount = app.scriptItems.filter((it) => it.enabled !== false && getItemDisplayText(it)).length;
    if (!enabledCount) {
      toast("还没有勾选任何待嵌台词！", "warn");
      return;
    }
    try {
      await apiPost("/api/script/items", { items: app.scriptItems, offset: app.scriptOffset });
      await apiPost("/api/roles", { roles: app.roles });
    } catch (_) {}
    switchView("canvas");
    switchRightTab("pool");
    renderPoolPanel();
    if (app.images.length && app.curIdx < 0) {
      await selectImage(0);
    }
    toast(`✅ ${enabledCount} 条已审台词就绪！翻图时点「+ 嵌本图」或按 Q / W 即可自由逐张嵌字`, "success", 4200);
  }

  // -------------------- 批量嵌字审核台（人工验收点 ①） --------------------
  function updateScriptBadge() {
    const enabledCount = app.scriptItems.filter((it) => it.enabled !== false).length;
    $("scriptCountBadge").textContent = String(enabledCount || app.scriptItems.length);
  }

  async function loadScriptFromServer() {
    try {
      const res = await apiGet("/api/script");
      app.scriptFilename = res.filename || "";
      app.scriptItems = res.items || [];
      app.scriptOffset = Number(res.offset || 0);
      if (res.placed_map) app.placedMap = res.placed_map;
      if (Array.isArray(res.roles) && res.roles.length) {
        app.roles = res.roles;
      }
      $("scriptFileTag").textContent = app.scriptFilename || "尚未导入文档";
      renderScriptRolesBar();
      renderScriptRoleFilter();
      renderScriptTable();
      renderPoolPanel();
      updateScriptBadge();
    } catch (_) {}
  }

  function scheduleScriptItemsSave() {
    updateScriptBadge();
    clearTimeout(app.scriptSaveTimer);
    app.scriptSaveTimer = setTimeout(() => {
      apiPost("/api/script/items", {
        items: app.scriptItems,
        offset: app.scriptOffset,
      }).catch(() => {});
    }, 350);
  }

  function renderScriptRolesBar() {
    const wrap = $("scriptRolesChips");
    wrap.innerHTML = "";
    app.roles.forEach((role) => {
      const chip = document.createElement("div");
      chip.className = "role-chip-edit" + (role.is_narration ? " narration" : "");
      chip.innerHTML = `
        <input type="color" value="${role.color || "#FF3B7F"}" title="点击修改 ${escapeHtml(role.name)} 的字体颜色" />
        <span>${escapeHtml(role.name)}</span>
      `;
      chip.querySelector("input").addEventListener("input", (e) => {
        role.color = e.target.value;
        apiPost("/api/roles", { roles: app.roles }).catch(() => {});
        renderRolesPanel();
        renderCanvas();
        // 轻量刷新行内圆点颜色
        document.querySelectorAll(`.script-role-dot[data-rid="${role.id}"]`).forEach((d) => {
          d.style.background = role.color;
        });
      });
      wrap.appendChild(chip);
    });
  }

  function renderScriptRoleFilter() {
    const sel = $("scriptRoleFilter");
    const prev = sel.value;
    sel.innerHTML = `<option value="all">全部角色</option>` + app.roles.map((r) =>
      `<option value="${r.id}">${escapeHtml(r.name)}</option>`
    ).join("");
    if (prev && [...sel.options].some((o) => o.value === prev)) sel.value = prev;
  }

  function getFilteredScriptItems() {
    const q = ($("scriptSearchInput").value || "").trim().toLowerCase();
    const roleF = $("scriptRoleFilter").value;
    const kindF = $("scriptKindFilter").value;

    return app.scriptItems.filter((it) => {
      if (roleF !== "all" && it.role_id !== roleF) return false;
      if (kindF === "dialogue" && (it.kind === "narration" || it.is_inner)) return false;
      if (kindF === "inner" && !it.is_inner) return false;
      if (kindF === "narration" && it.kind !== "narration") return false;
      if (kindF === "enabled" && it.enabled === false) return false;
      if (kindF === "needs_check" && !it.needs_check) return false;
      if (q) {
        const hay = `${it.shot_num} ${it.role_name} ${it.raw_text} ${it.polished_text || ""}`.toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    });
  }

  function renderScriptTable() {
    const tbody = $("scriptTableBody");
    const visible = getFilteredScriptItems();
    const totalEnabled = app.scriptItems.filter((it) => it.enabled !== false).length;
    $("scriptStatsText").textContent = `共 ${app.scriptItems.length} 条 · 已勾选 ${totalEnabled} 条 · 当前显示 ${visible.length} 条`;

    if (!visible.length) {
      tbody.innerHTML = `<tr><td colspan="5" class="table-empty">${
        app.scriptItems.length
          ? "没有符合筛选条件的台词条目"
          : `请点击左上角「📄 导入文档」加载你的分镜表（如 <code>.md</code> / <code>.txt</code>），<br/>系统会先用本地引擎秒级拆分镜号、角色、心理独白与背景时间，再按需调用 DeepSeek 校对润色。`
      }</td></tr>`;
      return;
    }

    tbody.innerHTML = "";
    const frag = document.createDocumentFragment();
    const roleOptsHtml = app.roles.map((r) => `<option value="${r.id}">${escapeHtml(r.name)}</option>`).join("");

    visible.forEach((it) => {
      const tr = document.createElement("tr");
      if (it.enabled === false) tr.classList.add("row-disabled");
      if (it.kind === "narration" || it.role_id === NARRATION_ROLE_ID) tr.classList.add("row-narration");

      const placedIdxs = app.placedMap[it.id] || [];
      const isPlaced = placedIdxs.length > 0;
      const role = roleById(it.role_id) || app.roles[0] || { color: "#FF3B7F", name: it.role_name || "" };
      const hasPolished = Boolean(it.polished_text && it.polished_text.trim());
      const showingPolished = Boolean(it.use_polished && hasPolished);
      const displayVal = showingPolished ? it.polished_text : it.raw_text;

      tr.innerHTML = `
        <td style="text-align:center;">
          <input type="checkbox" class="row-chk" ${it.enabled !== false ? "checked" : ""} />
        </td>
        <td>
          <div class="cell-img-meta" style="gap:5px;">
            <div class="inline-flex">
              <span class="muted">镜号 #</span>
              <input type="number" class="row-img-num" min="1" value="${Number(it.shot_num ?? 1)}" title="分镜分组序号" />
            </div>
            ${isPlaced
              ? `<span class="pool-placed-tag row-jump-placed" title="点击跳转查看已嵌图片">✓ 已嵌 图#${placedIdxs.map((i) => i + 1).join(",")}</span>`
              : `<span class="cell-img-name" title="${escapeHtml(it.scene_hint || "")}">${escapeHtml(it.scene_hint || "待在画布挑图嵌")}</span>`
            }
          </div>
        </td>
        <td>
          <div class="cell-role-box">
            <div class="inline-flex">
              <span class="color-dot script-role-dot" data-rid="${role.id}" style="background:${role.color}"></span>
              <select class="row-role-sel select-full">${roleOptsHtml}</select>
            </div>
            <div class="cell-role-tags">
              ${it.is_inner ? `<span class="tag-inner">心理独白 · 同色</span>` : ""}
              ${(it.kind === "narration" || it.role_id === NARRATION_ROLE_ID) ? `<span class="tag-nar">背景 / 时间</span>` : ""}
              ${it.needs_check ? `<span class="tag-warn">建议核对</span>` : ""}
            </div>
          </div>
        </td>
        <td>
          <div class="cell-text-editor">
            <textarea class="row-textarea" rows="2">${escapeHtml(displayVal)}</textarea>
            <div class="cell-diff-bar">
              ${hasPolished ? `
                <div class="diff-toggle-group">
                  <button class="diff-btn ${!showingPolished ? "active" : ""}" data-mode="raw">原文</button>
                  <button class="diff-btn ${showingPolished ? "active" : ""}" data-mode="polished">AI润色</button>
                </div>
                <span class="raw-ref-text" title="${escapeHtml(showingPolished ? "原文: " + it.raw_text : "润色: " + it.polished_text)}">
                  ${showingPolished ? "原文：" + escapeHtml(it.raw_text) : "润色：" + escapeHtml(it.polished_text)}
                </span>
              ` : `<span class="raw-ref-text">${it.scene_hint ? "场景参考：" + escapeHtml(it.scene_hint) : "可直接修改文字"}</span>`}
            </div>
          </div>
        </td>
        <td style="text-align:center;">
          <div style="display:flex;flex-direction:column;gap:5px;">
            <button class="btn btn-xs btn-row-ai" title="单独调用 DeepSeek 润色这一条">🤖 润色</button>
            <button class="btn btn-xs btn-danger-ghost btn-row-del" title="删除此条">🗑️ 删除</button>
          </div>
        </td>
      `;

      // 绑定行内事件
      const chk = tr.querySelector(".row-chk");
      chk.addEventListener("change", () => {
        it.enabled = chk.checked;
        tr.classList.toggle("row-disabled", !chk.checked);
        scheduleScriptItemsSave();
      });

      const jumpPlaced = tr.querySelector(".row-jump-placed");
      if (jumpPlaced && placedIdxs.length) {
        jumpPlaced.addEventListener("click", () => {
          switchView("canvas");
          selectImage(placedIdxs[0]);
        });
      }

      tr.querySelector(".row-img-num").addEventListener("change", (e) => {
        const n = Math.max(1, Number(e.target.value) || 1);
        it.image_index = n - 1;
        it.shot_num = n;
        scheduleScriptItemsSave();
        renderPoolPanel();
      });

      const rSel = tr.querySelector(".row-role-sel");
      rSel.value = it.role_id || role.id;
      rSel.addEventListener("change", () => {
        const nr = roleById(rSel.value);
        if (nr) {
          it.role_id = nr.id;
          it.role_name = nr.name;
          it.kind = nr.is_narration ? "narration" : (it.is_inner ? "inner" : "dialogue");
          it.needs_check = false;
          scheduleScriptItemsSave();
          renderScriptTable();
        }
      });

      const ta = tr.querySelector(".row-textarea");
      ta.addEventListener("input", () => {
        if (it.use_polished && it.polished_text) it.polished_text = ta.value;
        else it.raw_text = ta.value;
        scheduleScriptItemsSave();
      });

      tr.querySelectorAll(".diff-btn").forEach((btn) => {
        btn.addEventListener("click", () => {
          it.use_polished = btn.dataset.mode === "polished";
          scheduleScriptItemsSave();
          renderScriptTable();
        });
      });

      tr.querySelector(".btn-row-ai").addEventListener("click", () => runLlmEnhance([it.id]));
      tr.querySelector(".btn-row-del").addEventListener("click", () => {
        const idx = app.scriptItems.findIndex((x) => x.id === it.id);
        if (idx >= 0) {
          app.scriptItems.splice(idx, 1);
          scheduleScriptItemsSave();
          renderScriptTable();
        }
      });

      frag.appendChild(tr);
    });
    tbody.appendChild(frag);
  }

  async function importScriptFile() {
    try {
      const pick = await apiPost("/api/pick_file", { kind: "script" });
      if (!pick.path) return;
      setStatus("正在本地解析文档...");
      const res = await apiPost("/api/script/load", { path: pick.path });
      onScriptLoaded(res);
    } catch (e) {
      toast(`导入文档失败: ${e.message}`, "error");
    }
  }

  function onScriptLoaded(res) {
    app.scriptFilename = res.filename || "";
    app.scriptItems = res.items || [];
    app.roles = res.roles || app.roles;
    app.scriptOffset = Number(res.offset || 0);
    $("scriptFileTag").textContent = app.scriptFilename;
    renderRolesPanel();
    renderScriptRolesBar();
    renderScriptRoleFilter();
    renderScriptTable();
    renderPoolPanel();
    updateScriptBadge();
    switchView("script");
    toast(`解析完成！识别到 ${res.shots_count} 个镜号、${app.scriptItems.length} 条候选台词与 ${app.roles.length - 1} 个角色`, "success", 3800);
  }

  async function runLlmEnhance(specificIds = null) {
    if (!app.config.llm_api_key || !app.config.llm_api_key.trim()) {
      toast("请先配置 DeepSeek / OpenAI 兼容 API Key", "warn");
      openModal("modalApi");
      return;
    }
    try {
      await apiPost("/api/script/items", { items: app.scriptItems, offset: app.scriptOffset });
      const strength = $("polishStrengthSelect").value;
      saveConfigPatch({ llm_polish_strength: strength });
      const start = await apiPost("/api/script/enhance_llm", {
        item_ids: specificIds,
        polish_strength: strength,
        fix_roles: true,
      });
      const task = await pollTask(start.task_id, "🤖 DeepSeek 台词核对与润色中...");
      if (task.result && Array.isArray(task.result.items)) {
        app.scriptItems = task.result.items;
      } else {
        await loadScriptFromServer();
      }
      renderScriptTable();
      toast(task.message || "AI 校对润色完成", "success", 3600);
    } catch (e) {
      toast(`AI 处理失败: ${e.message}`, "error", 4500);
    }
  }

  async function applyScriptToImages() {
    if (!app.images.length) {
      toast("请先点击左上角「📂 打开图包」加载对应的图片文件夹！", "warn", 3500);
      return;
    }
    if (!window.confirm("此模式会把已勾选的台词按分镜序号 1:1 批量填充到全部图片（会覆盖原有字框）。\n如果你是一个分镜对应多张图，建议点「✅ 审核完成 → 进入画布逐张嵌字」。\n\n确定仍要按 1:1 批量填充吗？")) {
      return;
    }
    try {
      await apiPost("/api/script/items", { items: app.scriptItems, offset: app.scriptOffset });
      const start = await apiPost("/api/script/apply_to_images", {
        overwrite: true,
        offset: app.scriptOffset,
        auto_layout: true,
      });
      const task = await pollTask(start.task_id, "✨ 本地智能选位排版中...");
      // 重新拉取状态以更新图片列表的字框计数徽章
      const st = await apiGet("/api/state");
      applyGlobalState(st);
      toast(task.message || "排版完成！", "success", 4000);
      switchView("canvas");
      // 自动跳到第一张有字框的图方便立即验收
      const firstWithBox = app.images.findIndex((im) => im.box_count > 0);
      await selectImage(firstWithBox >= 0 ? firstWithBox : 0);
      setTool("select");
    } catch (e) {
      toast(`写入排版失败: ${e.message}`, "error");
    }
  }

  // -------------------- 导出与保存 --------------------
  function updateNamePreview() {
    const rawTpl = ($("nameTemplateInput").value || "").trim();
    const autoRen = $("autoRenumberCheck").checked;
    const fmt = $("formatSelect").value || "jpg";
    if (autoRen) {
      const tpl = rawTpl.includes("{num") ? rawTpl : "{num:3}";
      const f1 = tpl.replace(/\{name\}/g, "img").replace(/\{num(?::(\d+))?\}/g, (_, w) => (w ? "1".padStart(Number(w), "0") : "1"));
      const f2 = tpl.replace(/\{name\}/g, "img").replace(/\{num(?::(\d+))?\}/g, (_, w) => (w ? "2".padStart(Number(w), "0") : "2"));
      $("namePreviewText").textContent = `${f1}.${fmt} → ${f2}.${fmt} …`;
      return;
    }
    const tpl = rawTpl || "{name}";
    const num = Number($("nameCounterInput").value || 1);
    const orig = app.images[app.curIdx]?.name || "sample.png";
    const stem = orig.replace(/\.[^.]+$/, "");
    let name = tpl.replace(/\{name\}/g, stem);
    name = name.replace(/\{num(?::(\d+))?\}/g, (_, w) => {
      const n = String(num);
      return w ? n.padStart(Number(w), "0") : n;
    });
    $("namePreviewText").textContent = `${name || stem}.${fmt}`;
  }

  async function saveSingleImage(goNext = false) {
    if (app.curIdx < 0 || savingSingle) return;
    if (canvasBusy() || changingOrder) {
      toast("请先完成当前画布操作或调序，再保存", "warn");
      return;
    }
    const idx = app.curIdx;
    const epoch = app.epoch;
    savingSingle = true;
    try {
      if (!await flushEdits() || epoch !== app.epoch || canvasBusy() || changingOrder) return;
      if (!app.config.output_dir) {
        toast("请先在右侧「导出」设置输出文件夹", "warn");
        switchRightTab("export");
        return;
      }
      const image = app.images[idx];
      const version = image.version;
      const renderVersion = app.renderVersion;
      const boxes = JSON.stringify(app.boxes);
      const res = await apiPost("/api/export/single", { idx, epoch });
      if (image !== app.images[idx]) return;
      app.config.name_counter = res.next_counter;
      $("nameCounterInput").value = res.next_counter;
      const current = res.exported && res.render_version === renderVersion &&
        app.renderVersion === renderVersion && image.version === version && !pendingEdits.size &&
        (idx !== app.curIdx || boxes === JSON.stringify(app.boxes));
      image.exported = current;
      updateImageListItemMeta(idx);
      updateNamePreview();
      if (current) toast(`已保存：${res.saved_path.split(/[\\/]/).pop()}`, "success", 2000);
      else toast("已写出文件，编辑或样式已变化，请重新保存当前版本", "warn");
      if (goNext && current && idx === app.curIdx && idx < app.images.length - 1) {
        selectImage(app.curIdx + 1);
      }
    } catch (e) {
      toast(`保存失败: ${e.message}`, "error");
    } finally {
      savingSingle = false;
    }
  }

  async function runBatchExport() {
    if (!app.images.length) {
      toast("还没有打开图包", "warn");
      return;
    }
    if (canvasBusy() || changingOrder) return;
    const epoch = app.epoch;
    // 严格按左侧当前顺序取出已勾选的图片索引
    const selectedIndices = app.images.map((im) => im.idx).filter((idx) => app.exportSelected.has(idx));
    if (!selectedIndices.length) {
      toast("请先在左侧列表勾选至少一张要导出的图片！", "warn", 3000);
      return;
    }
    if (!await flushEdits()) return;
    if (!app.config.output_dir) {
      const pick = await apiPost("/api/pick_folder", { title: "选择批量导出目标文件夹" });
      if (!pick.path) return;
      $("outputDirInput").value = pick.path;
      await apiPost("/api/config", { output_dir: pick.path });
      app.config.output_dir = pick.path;
    }
    try {
      const autoRenumber = $("autoRenumberCheck").checked;
      const doUpscale = Boolean($("upscaleEnabledCheck")?.checked);
      const upModel = $("upscaleModelSelect")?.value || "";
      const upScale = Math.max(1.0, Math.min(2.0, Number($("upscaleScaleSlider")?.value || app.config.upscale_scale || 1.4)));
      const start = await apiPost("/api/export/batch", {
        output_dir: app.config.output_dir,
        indices: selectedIndices,
        epoch,
        auto_renumber: autoRenumber,
        upscale_enabled: doUpscale,
        upscale_model: upModel,
        upscale_scale: upScale,
      });
      const task = await pollTask(
        start.task_id,
        `🚀 正在批量导出 ${selectedIndices.length} 张${doUpscale ? `（含 ${upScale.toFixed(2)}× 高清放大）` : ""}...`
      );
      const st = await apiGet("/api/state");
      applyGlobalState(st, true);
      if (app.curIdx >= 0 && app.curIdx < app.images.length) {
        document.querySelectorAll(".img-item").forEach((el) => {
          el.classList.toggle("active", Number(el.dataset.idx) === app.curIdx);
        });
      }
      toast(task.message || "批量导出完成！", "success", 4500);
    } catch (e) {
      toast(`批量导出失败: ${e.message}`, "error", 4000);
    }
  }

  // -------------------- 训练数据集手动留存（默认关闭 · 显式触发） --------------------
  async function updateDatasetConfig(patch, silent = false) {
    if (!await flushEdits()) return;
    try {
      const res = await apiPost("/api/dataset/config", patch);
      if (res.config) app.config = res.config;
      if (res.dataset) app.datasetInfo = res.dataset;
      if (res.state && Array.isArray(res.state.images)) {
        res.state.images.forEach((im, i) => {
          if (app.images[i]) {
            app.images[i].mask_invalid = Boolean(im.mask_invalid);
            app.images[i].dataset_status = im.dataset_status || "";
            app.images[i].dataset_error = im.dataset_error || "";
          }
        });
      }
      syncDatasetControls();
      renderImageList();
      if (isMaskOverlayActive() && app.curIdx >= 0 && !app.realPreviewMode) {
        await loadCurrentMaskBitmap(app.images[app.curIdx]?.version || 0);
      } else {
        app.curMaskEl = null;
      }
      renderCanvas();
      if (!silent && patch.dataset_enabled !== undefined) {
        toast(
          patch.dataset_enabled
            ? "已开启训练数据集手动留存（仅点击留存按钮时写入，不影响普通保存）"
            : "已关闭训练数据集留存",
          "info",
          2800
        );
      }
    } catch (e) {
      syncDatasetControls();
      toast(`数据集设置失败: ${e.message}`, "error", 3800);
    }
  }

  async function captureSingleDataset({ saveOutput = false, goNext = false, overwriteMask = false } = {}) {
    if (app.curIdx < 0 || savingSingle || capturingDataset) return;
    if (!app.config.dataset_enabled) {
      toast("训练数据集留存未开启，请在「导出」页打开开关", "warn");
      return;
    }
    if (canvasBusy() || changingOrder) {
      toast("请先完成画布操作或调序，再执行留存", "warn");
      return;
    }
    const idx = app.curIdx;
    const epoch = app.epoch;
    if (saveOutput) savingSingle = true;
    capturingDataset = true;
    try {
      if (!await flushEdits() || epoch !== app.epoch || canvasBusy() || changingOrder) return;
      if (saveOutput && !app.config.output_dir) {
        toast("请先在右侧「导出」设置输出文件夹", "warn");
        switchRightTab("export");
        return;
      }
      const image = app.images[idx];
      const version = image.version;
      const renderVersion = app.renderVersion;
      const boxes = JSON.stringify(app.boxes);
      const res = await apiPost("/api/dataset/capture_one", {
        dataset_version: app.datasetInfo.version,
        idx,
        epoch,
        save_output: saveOutput,
        overwrite_mask: overwriteMask,
      });
      if (image !== app.images[idx]) return;

      const current = (!saveOutput || (res.exported && res.render_version === renderVersion &&
        app.renderVersion === renderVersion)) && image.version === version && !pendingEdits.size &&
        (idx !== app.curIdx || boxes === JSON.stringify(app.boxes));

      if (saveOutput && res.saved_path) {
        app.config.name_counter = res.next_counter;
        $("nameCounterInput").value = res.next_counter;
        image.exported = current;
        if (!current) toast("成品已写出，但编辑或样式已变化，请重存当前版本", "warn");
        updateNamePreview();
      }
      if (res.dataset_version !== app.datasetInfo.version) {
        updateImageListItemMeta(idx);
        toast("留存目标已改变，原请求只针对先前的目录和身份，请核对后再操作", "warn");
        return;
      }
      if (res.stats) {
        app.datasetInfo = { ...(app.datasetInfo || {}), stats: res.stats };
        updateDatasetMetaDisplay();
      }
      if (res.dataset_status !== undefined) image.dataset_status = res.dataset_status || "";
      if (res.mask_invalid !== undefined) image.mask_invalid = Boolean(res.mask_invalid);

      const cap = res.capture || {};
      if (!cap.ok && cap.message) image.dataset_error = cap.message;
      else image.dataset_error = "";

      updateImageListItemMeta(idx);

      const fname = res.saved_path ? res.saved_path.split(/[\\/]/).pop() : "";

      if (cap.ok) {
        const msg = saveOutput
          ? `已保存 ${fname} · ${cap.message || "已留存样本"}`
          : `🧪 ${cap.message || "样本已留存"}`;
        toast(msg, "success", 2400);
        if (goNext && current && idx === app.curIdx && idx < app.images.length - 1) {
          selectImage(app.curIdx + 1);
        }
        return;
      }

      if (cap.needs_overwrite_confirm && (!current || idx !== app.curIdx)) {
        toast("图片或编辑状态已改变，请返回原图重新确认选区", "warn");
        return;
      }
      if (cap.needs_overwrite_confirm) {
        const prefix = saveOutput ? `成品已保存（${fname}）。\n\n` : "";
        const ok = window.confirm(
          `${prefix}${cap.message || "当前选区与已留存选区相比有删减。"}\n\n确定用当前选区覆盖该样本的已留存选区吗？\n（仅重新写入样本选区，不会重复保存成品）`
        );
        if (ok) {
          capturingDataset = false;
          savingSingle = false;
          await captureSingleDataset({ saveOutput: false, goNext, overwriteMask: true });
        }
        return;
      }

      if (saveOutput && res.saved_path) {
        toast(
          `成品已保存（${fname}），但样本留存失败：${cap.message || "未知原因"}（可修正后点「仅留存」重试）`,
          "warn",
          5200
        );
      } else {
        toast(`留存失败：${cap.message || "未知原因"}`, "error", 4500);
      }
    } catch (e) {
      toast(`${saveOutput ? "保存并留存" : "留存"}失败: ${e.message}`, "error", 4200);
    } finally {
      savingSingle = false;
      capturingDataset = false;
    }
  }

  async function runBatchDatasetCapture() {
    if (!app.images.length) {
      toast("还没有打开图包", "warn");
      return;
    }
    if (!app.config.dataset_enabled) {
      toast("请先在「导出」页开启训练数据集手动留存", "warn");
      return;
    }
    if (canvasBusy() || changingOrder) return;
    const epoch = app.epoch;
    const selectedIndices = app.images.map((im) => im.idx).filter((idx) => app.exportSelected.has(idx));
    if (!selectedIndices.length) {
      toast("请先在左侧列表勾选至少一张要留存的图片！", "warn", 3000);
      return;
    }
    if (!await flushEdits()) return;
    if (!window.confirm(`确认对左侧已勾选的 ${selectedIndices.length} 张图片执行「按套批量留存」？\n\n说明：\n• 仅将原图与当前选区写入本地数据集目录，不会触发成品导出；\n• 未打码的图片将作为全黑负样本留存；\n• 标记为「选区不可用」或有删减冲突的图片会自动跳过并汇总提示。`)) {
      return;
    }
    try {
      const start = await apiPost("/api/dataset/capture_batch", {
        dataset_version: app.datasetInfo.version,
        indices: selectedIndices,
        epoch,
      });
      const task = await pollTask(start.task_id, `📦 正在按套批量留存 ${selectedIndices.length} 张样本...`);
      const st = await apiGet("/api/state");
      applyGlobalState(st, true);
      if (app.curIdx >= 0 && app.curIdx < app.images.length) {
        document.querySelectorAll(".img-item").forEach((el) => {
          el.classList.toggle("active", Number(el.dataset.idx) === app.curIdx);
        });
      }
      const errs = task.result?.errors || [];
      toast(task.message || "批量留存完成！", errs.length ? "warn" : "success", 5200);
      if (errs.length) {
        setStatus(`批量留存完成（${errs.length} 项提示）：${errs[0]}`);
      }
    } catch (e) {
      toast(`批量留存失败: ${e.message}`, "error", 4500);
    }
  }

  async function runDatasetPackage() {
    if (!app.config.dataset_enabled) {
      toast("请先开启训练数据集留存", "warn");
      return;
    }
    if (!await flushEdits()) return;
    setStatus("正在校验数据集并合并追加选区打包...");
    try {
      const res = await apiPost("/api/dataset/package", {});
      if (!res.ok) {
        const msg = (res.errors && res.errors.length) ? res.errors.slice(0, 5).join("\n") : (res.message || "校验未通过");
        toast(`打包校验失败：${res.message || ""}`, "error", 5000);
        window.alert(`数据集打包校验未通过：\n\n${msg}`);
        setStatus("数据集打包校验未通过");
        return;
      }
      const msg = [
        `✅ 交付包校验通过并已生成！`,
        `输出路径：${res.zip_path}`,
        `样本总数：${res.samples || 0}（正样本 ${res.positives || 0} / 负样本 ${res.negatives || 0}）`,
        res.merged_extras ? `已自动合并追加选区：${res.merged_extras} 处` : "",
        "",
        `⚠️ 隐私提醒：${res.exif_notice || "原图可能仍包含 EXIF 或 AI 生成参数，外发前请自行确认。"}`,
      ].filter(Boolean).join("\n");
      toast(`📦 打包成功：${res.zip_path.split(/[\\/]/).pop()}`, "success", 5000);
      window.alert(msg);
      setStatus(`已生成交付包：${res.zip_path}`);
    } catch (e) {
      toast(`打包失败: ${e.message}`, "error", 4500);
      setStatus("就绪");
    }
  }

  // -------------------- 撤销（支持隔图全局撤销）/ 重置 / YOLO / 真机预览 --------------------
  async function performUndo() {
    if (!await flushEdits()) return;

    // 优先走全局跨图撤销栈（切图后仍可直接撤回上一张图的嵌字或打码！）
    if (app.globalHistory.length > 0) {
      const op = app.globalHistory.pop();
      updateUndoButtonTooltip();
      try {
        if (op.type === "boxes") {
          const res = await apiPost(`/api/boxes/${op.imgIdx}`, { boxes: op.prevBoxes });
          if (res && res.placed_map) {
            app.placedMap = res.placed_map;
          }
          if (app.images[op.imgIdx]) {
            app.images[op.imgIdx].exported = false;
            app.images[op.imgIdx].box_count = op.prevBoxes.length;
            updateImageListItemMeta(op.imgIdx);
          }
          if (op.imgIdx === app.curIdx) {
            app.boxes = op.prevBoxes;
            app.selectedBoxIdx = -1;
            renderSelectedBoxPanel();
            renderCurBoxesList();
            renderCanvas();
            $("statusMeta").textContent = `${app.imgW} × ${app.imgH} px · ${app.boxes.length} 个字框`;
            toast(`↩️ 已撤销：${op.label}`, "info", 1800);
          } else {
            toast(`↩️ 已隔图撤销 图#${op.imgIdx + 1} 的「${op.label}」（对应台词已退回待嵌池，可直接嵌到当前图！）`, "success", 3200);
          }
          renderPoolPanel();
          if (app.view === "script") renderScriptTable();
          return;
        }

        if (op.type === "censor") {
          const res = await apiPost("/api/censor/undo", { idx: op.imgIdx });
          if (res.ok) {
            if (app.images[op.imgIdx]) {
              applyEditStatus(op.imgIdx, res);
              updateImageListItemMeta(op.imgIdx);
            }
            if (op.imgIdx === app.curIdx) {
              await loadCurrentImageBitmap(res.version, "work");
              if (isMaskOverlayActive()) await loadCurrentMaskBitmap(res.version);
              renderCanvas();
              toast(`↩️ 已撤销：${op.label}`, "info", 1800);
            } else {
              toast(`↩️ 已隔图撤销 图#${op.imgIdx + 1} 的「${op.label}」`, "info", 2400);
            }
            return;
          }
        }
      } catch (e) {
        toast(`撤销失败: ${e.message}`, "error");
        return;
      }
    }

    // 兜底：若全局栈空，尝试撤销当前图后端残留打码栈
    if (app.curIdx >= 0) {
      try {
        const res = await apiPost("/api/censor/undo", { idx: app.curIdx });
        if (res.ok) {
          applyEditStatus(app.curIdx, res);
          await loadCurrentImageBitmap(res.version, "work");
          if (isMaskOverlayActive()) await loadCurrentMaskBitmap(res.version);
          updateImageListItemMeta(app.curIdx);
          renderCanvas();
          toast("↩️ 已撤销上一步打码", "info", 1500);
          return;
        }
      } catch (_) {}
    }
    toast("没有可撤销的步骤", "warn", 1400);
  }

  async function runAutoCensor() {
    if (app.curIdx < 0) return;
    setStatus("YOLO 模型检测打码中...");
    try {
      const res = await apiPost("/api/censor/auto", {
        idx: app.curIdx,
        effect: app.config.effect || "mosaic",
        strength: Number(app.config.strength || 5),
        conf: Number(app.config.conf || 0.55),
        classes: app.config.classes || {},
      });
      if (res.changed) {
        pushCensorUndo("自动打码");
        applyEditStatus(app.curIdx, res);
        await loadCurrentImageBitmap(res.version, "work");
        if (isMaskOverlayActive()) await loadCurrentMaskBitmap(res.version);
        updateImageListItemMeta(app.curIdx);
        renderCanvas();
        toast(`YOLO 自动打码完成：命中 ${res.applied} 处`, "success");
      } else {
        toast(res.applied ? "检测结果未改变画面" : "YOLO 未检测到启用类别的区域，可用画笔手动涂抹", "info");
      }
      setStatus("就绪");
    } catch (e) {
      toast(`自动打码失败: ${e.message}`, "error");
      setStatus("就绪");
    }
  }

  async function toggleRealPreview(forceOff = false) {
    if (app.curIdx < 0) return;
    if (app.realPreviewMode || forceOff) {
      app.realPreviewMode = false;
      $("realPreviewBanner").classList.add("hidden");
      await loadCurrentImageBitmap(app.images[app.curIdx].version || 0, "work");
      renderCanvas();
      return;
    }
    if (!await flushEdits()) return;
    setStatus("正在用后端引擎生成真实高清预览...");
    try {
      await loadCurrentImageBitmap(Date.now(), "composed");
      app.realPreviewMode = true;
      $("realPreviewBanner").classList.remove("hidden");
      brushCursor.style.display = "none";
      renderCanvas();
      setStatus("当前为真实合成预览模式");
    } catch (e) {
      toast(`生成真实预览失败: ${e.message}`, "error");
    }
  }

  // -------------------- 事件总绑定 --------------------
  function bindUIEvents() {
    bindCanvasEvents();

    // 视图切换
    $("tabViewCanvas").addEventListener("click", () => switchView("canvas"));
    $("tabViewScript").addEventListener("click", () => switchView("script"));

    // 打开图包
    const openFolderFlow = async () => {
      if (canvasBusy() || changingOrder) return;
      try {
        const pick = await apiPost("/api/pick_folder", { title: "选择图包文件夹" });
        if (!pick.path) return;
        if (!await flushEdits()) return;
        const st = await apiPost("/api/open_folder", { folder: pick.path, sort_mode: $("sortSelect").value });
        app.globalHistory = [];
        app.listEpoch += 1;
        updateUndoButtonTooltip();
        applyGlobalState(st);
        if (st.images.length > 0) selectImage(0);
        toast(`已加载 ${st.images.length} 张图片`, "success");
      } catch (e) {
        toast(`打开文件夹失败: ${e.message}`, "error");
      }
    };
    $("btnOpenFolder").addEventListener("click", openFolderFlow);
    $("btnEmptyOpenFolder").addEventListener("click", openFolderFlow);

    // 左侧列表勾选控制条（全选 / 仅已编 / 反选）
    $("chkExportSelectAll").addEventListener("change", (e) => {
      if (e.target.checked) {
        app.exportSelected = new Set(app.images.map((im) => im.idx));
      } else {
        app.exportSelected.clear();
      }
      renderImageList();
      updateExportSelectionUI();
    });
    $("btnSelectModified").addEventListener("click", () => {
      app.exportSelected = new Set(
        app.images.filter((im) => im.censored || im.box_count > 0).map((im) => im.idx)
      );
      renderImageList();
      updateExportSelectionUI();
      toast(`已自动勾选 ${app.exportSelected.size} 张已打码/已嵌字图片`, "info", 1800);
    });
    $("btnInvertSelect").addEventListener("click", () => {
      const next = new Set();
      app.images.forEach((im) => {
        if (!app.exportSelected.has(im.idx)) next.add(im.idx);
      });
      app.exportSelected = next;
      renderImageList();
      updateExportSelectionUI();
    });

    // 排序
    $("sortSelect").addEventListener("change", e => applyReorder(null, e.target.value));

    // 工具栏按钮
    document.querySelectorAll("#toolGroup .tool-btn").forEach((b) => {
      b.addEventListener("click", () => setTool(b.dataset.tool));
    });
    $("btnAutoCensor").addEventListener("click", runAutoCensor);
    $("btnAutoCensorPanel").addEventListener("click", runAutoCensor);
    $("btnUndo").addEventListener("click", performUndo);
    $("btnResetCensor").addEventListener("click", async () => {
      if (app.curIdx < 0) return;
      try {
        const res = await apiPost("/api/censor/reset", { idx: app.curIdx });
        if (!res.ok) return;
        pushCensorUndo("重置原图");
        applyEditStatus(app.curIdx, res);
        await loadCurrentImageBitmap(res.version, "work");
        if (isMaskOverlayActive()) await loadCurrentMaskBitmap(res.version);
        updateImageListItemMeta(app.curIdx);
        renderCanvas();
        toast("已重置当前图打码回原图（嵌字保留）", "info");
      } catch (e) {
        toast(`重置失败: ${e.message}`, "error");
      }
    });
    $("btnToggleText").addEventListener("click", () => {
      app.hideText = !app.hideText;
      $("btnToggleText").textContent = app.hideText ? "👁️ 显字" : "👁️ 藏字";
      renderCanvas();
    });
    $("btnRealPreview").addEventListener("click", () => toggleRealPreview());
    $("btnExitRealPreview").addEventListener("click", () => toggleRealPreview(true));
    $("btnAutoLayoutCur").addEventListener("click", async () => {
      if (app.curIdx < 0 || !app.boxes.length) {
        toast("当前图没有字框可排布", "warn");
        return;
      }
      if (!await flushEdits()) return;
      try {
        pushBoxUndo();
        app.images[app.curIdx].exported = false;
        updateImageListItemMeta(app.curIdx);
        const res = await apiPost("/api/boxes/auto_layout", { idx: app.curIdx });
        app.boxes = res.boxes || [];
        renderSelectedBoxPanel();
        renderCurBoxesList();
        renderCanvas();
        toast("已完成本图本地智能重新选位", "success");
      } catch (e) {
        toast(`重排失败: ${e.message}`, "error");
      }
    });

    // 翻页与缩放
    $("btnPrevImg").addEventListener("click", () => selectImage(app.curIdx - 1));
    $("btnNextImg").addEventListener("click", () => selectImage(app.curIdx + 1));
    $("btnZoomIn").addEventListener("click", () => {
      app.zoom = Math.min(8, app.zoom * 1.2);
      updateZoomLabel();
      renderCanvas();
    });
    $("btnZoomOut").addEventListener("click", () => {
      app.zoom = Math.max(0.1, app.zoom / 1.2);
      updateZoomLabel();
      renderCanvas();
    });
    $("btnZoomFit").addEventListener("click", () => {
      fitImageToViewport();
      renderCanvas();
    });

    // 右侧标签页
    document.querySelectorAll(".rtab").forEach((b) => {
      b.addEventListener("click", () => switchRightTab(b.dataset.rtab));
    });

    // 打码面板控件
    document.querySelectorAll("#effectGrid .chip").forEach((ch) => {
      ch.addEventListener("click", () => {
        const eff = ch.dataset.effect;
        document.querySelectorAll("#effectGrid .chip").forEach((x) => x.classList.toggle("active", x === ch));
        $("solidColorRow").classList.toggle("hidden", eff !== "solid");
        saveConfigPatch({ effect: eff });
      });
    });
    $("solidColorInput").addEventListener("input", (e) => saveConfigPatch({ solid_color: e.target.value }));
    $("undoBudget").addEventListener("change", (e) => {
      const mb = Math.max(0, Math.floor(Number(e.target.value) || 0));
      e.target.value = mb;
      saveConfigPatch({ undo_budget_mb: mb });
    });
    $("brushRadiusSlider").addEventListener("input", (e) => {
      const v = Number(e.target.value);
      $("brushRadiusVal").textContent = v;
      saveConfigPatch({ brush_radius: v });
    });
    $("brushFeatherSlider").addEventListener("input", (e) => {
      const v = Number(e.target.value);
      $("brushFeatherVal").textContent = v;
      saveConfigPatch({ brush_feather: v });
    });
    $("strengthSlider").addEventListener("input", (e) => {
      const v = Number(e.target.value);
      $("strengthVal").textContent = v;
      saveConfigPatch({ strength: v });
    });
    $("confSlider").addEventListener("input", (e) => {
      const v = Number(e.target.value);
      $("confVal").textContent = v.toFixed(2);
      saveConfigPatch({ conf: v });
    });

    // 全局统一字号（一次性同步全角色 + 全套已有字框）
    let globalSizeTimer = null;
    const applyGlobalFontSize = (rawVal, immediateCommit = false) => {
      const sz = Math.max(12, Math.min(200, Math.round(Number(rawVal) || 36)));
      app.config.text_size = sz;
      if ($("globalFontSizeSlider")) $("globalFontSizeSlider").value = Math.min(160, Math.max(14, sz));
      if ($("globalFontSizeInput")) $("globalFontSizeInput").value = sz;
      app.roles.forEach((r) => { r.size = sz; });
      app.boxes.forEach((b) => {
        b.size = null;
        resizeBoxRectForSize(b, sz);
      });
      renderSelectedBoxPanel();
      renderCanvas();

      clearTimeout(globalSizeTimer);
      const commit = async () => {
        try {
          const res = await apiPost("/api/text/global_size", { size: sz, cur_idx: app.curIdx });
          if (res && Array.isArray(res.roles)) app.roles = res.roles;
          if (res && Array.isArray(res.boxes) && app.curIdx >= 0) {
            app.boxes = res.boxes;
            renderSelectedBoxPanel();
            renderCanvas();
          }
        } catch (err) {
          toast(`全局字号同步失败: ${err.message}`, "error");
        }
      };
      if (immediateCommit) commit();
      else globalSizeTimer = setTimeout(commit, 160);
    };

    $("globalFontSizeSlider")?.addEventListener("input", (e) => applyGlobalFontSize(e.target.value, false));
    $("globalFontSizeSlider")?.addEventListener("change", (e) => applyGlobalFontSize(e.target.value, true));
    $("globalFontSizeInput")?.addEventListener("input", (e) => {
      const v = Number(e.target.value);
      if (v >= 12 && v <= 200) applyGlobalFontSize(v, false);
    });
    $("globalFontSizeInput")?.addEventListener("change", (e) => applyGlobalFontSize(e.target.value, true));

    // 全局统一字体（默认精选漫画字库，按需可展开全部系统字库）
    $("chkShowAllFonts")?.addEventListener("change", (e) => {
      app.showAllFonts = Boolean(e.target.checked);
      renderGlobalFontSelect();
    });
    $("globalFontSelect")?.addEventListener("change", async (e) => {
      const fpath = e.target.value || "";
      if (!fpath) return;
      app.config.text_font = fpath;
      app.defaultFont = fpath;
      app.roles.forEach((r) => { r.font = fpath; });
      app.boxes.forEach((b) => { b.font = ""; });
      ensureWebFontLoaded(fpath);
      renderCanvas();
      try {
        const res = await apiPost("/api/text/global_font", { font: fpath, cur_idx: app.curIdx });
        if (res && Array.isArray(res.roles)) app.roles = res.roles;
        if (res && Array.isArray(res.boxes) && app.curIdx >= 0) app.boxes = res.boxes;
        renderCanvas();
        toast("已全套切换统一字体", "success", 1800);
      } catch (err) {
        toast(`全局字体同步失败: ${err.message}`, "error");
      }
    });

    // 全局嵌字清晰度风格 + 描边粗细
    let globalStyleTimer = null;
    const applyGlobalTextStyle = (immediate = false) => {
      const preset = $("globalTextStyleSelect")?.value || "comic";
      const scale = Number($("globalStrokeScaleSlider")?.value || 1.0);
      app.config.text_style_preset = preset;
      app.config.text_stroke_scale = scale;
      if ($("globalStrokeScaleVal")) $("globalStrokeScaleVal").textContent = `${scale.toFixed(1)}×`;
      renderCanvas();
      clearTimeout(globalStyleTimer);
      const commit = () => apiPost("/api/text/global_style", { style_preset: preset, stroke_scale: scale }).catch(() => {});
      if (immediate) commit();
      else globalStyleTimer = setTimeout(commit, 150);
    };
    $("globalTextStyleSelect")?.addEventListener("change", () => applyGlobalTextStyle(true));
    $("globalStrokeScaleSlider")?.addEventListener("input", () => applyGlobalTextStyle(false));
    $("globalStrokeScaleSlider")?.addEventListener("change", () => applyGlobalTextStyle(true));

    // 嵌字与角色面板控件
    $("btnAddRole").addEventListener("click", addNewRole);
    $("btnAddRoleScript").addEventListener("click", addNewRole);
    $("btnDeleteSelectedBox").addEventListener("click", deleteSelectedBox);
    $("btnClearCurBoxes").addEventListener("click", () => {
      if (!app.boxes.length) return;
      pushBoxUndo();
      app.boxes = [];
      app.selectedBoxIdx = -1;
      renderSelectedBoxPanel();
      renderCurBoxesList();
      scheduleBoxesSave();
      renderCanvas();
    });

    $("boxTextInput").addEventListener("input", (e) => {
      const b = app.boxes[app.selectedBoxIdx];
      if (!b) return;
      b.text = e.target.value;
      renderCurBoxesList();
      renderCanvas();
      scheduleBoxesSave();
    });
    $("boxRoleSelect").addEventListener("change", (e) => {
      const b = app.boxes[app.selectedBoxIdx];
      if (!b) return;
      b.role_id = e.target.value;
      const role = roleById(b.role_id);
      b.kind = role?.is_narration ? "narration" : "dialogue";
      renderSelectedBoxPanel();
      renderCurBoxesList();
      renderCanvas();
      scheduleBoxesSave();
    });
    const onBoxSizeChange = (e) => {
      const b = app.boxes[app.selectedBoxIdx];
      if (!b) return;
      const v = e.target.value ? Math.max(10, Math.min(200, Number(e.target.value))) : null;
      b.size = v;
      resizeBoxRectForSize(b, v || Number(app.config.text_size || 36));
      renderCanvas();
      scheduleBoxesSave();
    };
    $("boxSizeInput").addEventListener("input", onBoxSizeChange);
    $("boxSizeInput").addEventListener("change", onBoxSizeChange);
    $("boxAlignSelect").addEventListener("change", (e) => {
      const b = app.boxes[app.selectedBoxIdx];
      if (!b) return;
      b.align = e.target.value;
      renderCanvas();
      scheduleBoxesSave();
    });
    $("boxColorOverride").addEventListener("input", (e) => {
      const b = app.boxes[app.selectedBoxIdx];
      if (!b) return;
      b.color = e.target.value;
      renderCurBoxesList();
      renderCanvas();
      scheduleBoxesSave();
    });
    $("btnClearBoxColorOverride").addEventListener("click", () => {
      const b = app.boxes[app.selectedBoxIdx];
      if (!b) return;
      b.color = "";
      renderSelectedBoxPanel();
      renderCurBoxesList();
      renderCanvas();
      scheduleBoxesSave();
    });
    $("boxBgSelect").addEventListener("change", (e) => {
      const b = app.boxes[app.selectedBoxIdx];
      if (!b) return;
      b.bg_enabled = e.target.value === "" ? null : e.target.value === "true";
      renderCanvas();
      scheduleBoxesSave();
    });

    // 高清放大设置与预览（支持 1.00× ~ 2.00× 自由调控）
    function updateUpscaleScaleHint(scVal) {
      const sc = Math.max(1.0, Math.min(2.0, Number(scVal) || 1.4));
      if ($("upscaleScaleVal")) $("upscaleScaleVal").textContent = `${sc.toFixed(2)}×`;
      const area = (sc * sc).toFixed(2);
      const hintEl = $("upscaleSizeHint");
      if (hintEl) {
        if (app.imgW > 0 && app.imgH > 0) {
          const nw = Math.round(app.imgW * sc);
          const nh = Math.round(app.imgH * sc);
          hintEl.textContent = `(${nw}×${nh} · 约 ${area}× 像素)`;
        } else {
          hintEl.textContent = `(约 ${area}× 像素 · 1.4× 适配 Pixiv 90张/200MB)`;
        }
      }
      document.querySelectorAll(".upscale-preset-btn").forEach((btn) => {
        const match = Math.abs(Number(btn.dataset.scale) - sc) < 0.01;
        btn.classList.toggle("btn-primary", match);
      });
    }
    window.updateUpscaleScaleHint = updateUpscaleScaleHint;

    $("upscaleEnabledCheck").addEventListener("change", (e) => {
      saveConfigPatch({ upscale_enabled: e.target.checked });
      const sc = Number($("upscaleScaleSlider")?.value || app.config.upscale_scale || 1.4);
      toast(e.target.checked ? `已开启：导出时将自动先 ${sc.toFixed(2)}× 高清放大底图再矢量嵌字` : "已关闭导出高清放大", "info", 2200);
    });
    $("upscaleModelSelect").addEventListener("change", (e) => {
      saveConfigPatch({ upscale_model: e.target.value });
    });
    $("upscaleScaleSlider")?.addEventListener("input", (e) => {
      updateUpscaleScaleHint(e.target.value);
    });
    $("upscaleScaleSlider")?.addEventListener("change", (e) => {
      const sc = Math.max(1.0, Math.min(2.0, Number(e.target.value) || 1.4));
      updateUpscaleScaleHint(sc);
      saveConfigPatch({ upscale_scale: sc });
    });
    document.querySelectorAll(".upscale-preset-btn").forEach((btn) => {
      btn.addEventListener("click", () => {
        const sc = Number(btn.dataset.scale || 1.4);
        if ($("upscaleScaleSlider")) $("upscaleScaleSlider").value = sc.toFixed(2);
        updateUpscaleScaleHint(sc);
        saveConfigPatch({ upscale_scale: sc });
      });
    });
    $("btnPreviewUpscale").addEventListener("click", async () => {
      if (app.curIdx < 0) {
        toast("请先打开一张图片", "warn");
        return;
      }
      if (!await flushEdits()) return;
      const model = $("upscaleModelSelect").value || "";
      const sc = Math.max(1.0, Math.min(2.0, Number($("upscaleScaleSlider")?.value || app.config.upscale_scale || 1.4)));
      setStatus(`正在用本地 AI 模型执行 ${sc.toFixed(2)}× 高清放大预览，请稍候...`);
      toast(`正在生成 ${sc.toFixed(2)}× 放大对比预览...`, "info", 2000);
      try {
        const img = new Image();
        await new Promise((resolve, reject) => {
          img.onload = () => { app.curImgEl = img; resolve(); };
          img.onerror = () => reject(new Error("放大预览生成失败"));
          img.src = `/api/image/${app.curIdx}?layer=upscaled&model=${encodeURIComponent(model)}&scale=${sc.toFixed(2)}&t=${Date.now()}`;
        });
        app.realPreviewMode = true;
        $("realPreviewBanner").classList.remove("hidden");
        $("realPreviewBanner").querySelector("span").textContent =
          `✨ 当前为 ${sc.toFixed(2)}× 高清放大真机预览（${img.naturalWidth}×${img.naturalHeight} px · 可滚轮放大细看发丝与锐度）`;
        brushCursor.style.display = "none";
        renderCanvas();
        setStatus(`${sc.toFixed(2)}× 高清放大预览就绪：${img.naturalWidth} × ${img.naturalHeight} px`);
      } catch (e) {
        toast(`放大预览失败: ${e.message}`, "error");
        setStatus("就绪");
      }
    });

    // 保存与水印面板
    $("btnPickOutputDir").addEventListener("click", async () => {
      const pick = await apiPost("/api/pick_folder", { title: "选择输出目录" });
      if (!pick.path) return;
      $("outputDirInput").value = pick.path;
      saveConfigPatch({ output_dir: pick.path });
    });
    $("outputDirInput").addEventListener("change", (e) => saveConfigPatch({ output_dir: e.target.value.trim() }));
    $("formatSelect").addEventListener("change", (e) => {
      saveConfigPatch({ format: e.target.value });
      updateNamePreview();
    });
    $("qualitySlider").addEventListener("input", (e) => {
      const v = Number(e.target.value);
      $("qualityVal").textContent = v;
      saveConfigPatch({ quality: v });
    });
    $("autoRenumberCheck").addEventListener("change", (e) => {
      saveConfigPatch({ auto_renumber: e.target.checked });
      updateNamePreview();
    });
    $("nameTemplateInput").addEventListener("input", (e) => {
      saveConfigPatch({ name_template: e.target.value });
      updateNamePreview();
    });
    $("nameCounterInput").addEventListener("change", (e) => {
      saveConfigPatch({ name_counter: Number(e.target.value || 1) });
      updateNamePreview();
    });
    $("btnSaveSingle").addEventListener("click", () => saveSingleImage(false));
    $("btnSaveAndNext").addEventListener("click", () => saveSingleImage(true));
    $("btnBatchExportTop").addEventListener("click", runBatchExport);
    $("btnBatchExportPanel").addEventListener("click", runBatchExport);

    // 数据集手动留存控件绑定
    $("btnSaveAndCapture")?.addEventListener("click", () => captureSingleDataset({ saveOutput: true, goNext: false }));
    $("btnSaveCaptureNext")?.addEventListener("click", () => captureSingleDataset({ saveOutput: true, goNext: true }));
    $("btnCaptureOnlyNext")?.addEventListener("click", () => captureSingleDataset({ saveOutput: false, goNext: true }));
    $("btnBarSaveCapture")?.addEventListener("click", () => captureSingleDataset({ saveOutput: true, goNext: false }));
    $("btnBarSaveCaptureNext")?.addEventListener("click", () => captureSingleDataset({ saveOutput: true, goNext: true }));
    $("btnBarCaptureOnlyNext")?.addEventListener("click", () => captureSingleDataset({ saveOutput: false, goNext: true }));
    $("btnBatchCapturePanel")?.addEventListener("click", runBatchDatasetCapture);
    $("btnPackageDataset")?.addEventListener("click", runDatasetPackage);

    $("datasetEnabledCheck")?.addEventListener("change", (e) => {
      updateDatasetConfig({ dataset_enabled: e.target.checked });
    });
    $("btnPickDatasetDir")?.addEventListener("click", async () => {
      const pick = await apiPost("/api/pick_folder", { title: "选择训练数据集留存目录" });
      if (!pick.path) return;
      $("datasetDirInput").value = pick.path;
      updateDatasetConfig({ dataset_dir: pick.path }, true);
    });
    $("datasetDirInput")?.addEventListener("change", (e) => {
      updateDatasetConfig({ dataset_dir: e.target.value.trim() }, true);
    });
    $("contributorModeSelect")?.addEventListener("change", (e) => {
      const mode = e.target.value;
      const patch = { contributor_mode: mode };
      if (mode === "custom" && $("contributorIdInput")) {
        patch.contributor_id = $("contributorIdInput").value.trim();
      }
      updateDatasetConfig(patch, true);
    });
    const applyCustomCid = () => {
      const val = ($("contributorIdInput")?.value || "").trim();
      updateDatasetConfig({ contributor_mode: "custom", contributor_id: val }, true);
    };
    $("btnApplyContributorId")?.addEventListener("click", applyCustomCid);
    $("contributorIdInput")?.addEventListener("keydown", (e) => {
      if (e.key === "Enter") {
        e.preventDefault();
        applyCustomCid();
      }
    });
    const onOverlayToggle = (checked) => {
      updateDatasetConfig({ dataset_show_mask_overlay: checked }, true);
    };
    $("datasetMaskOverlayCheck")?.addEventListener("change", (e) => onOverlayToggle(e.target.checked));
    $("chkBarMaskOverlay")?.addEventListener("change", (e) => onOverlayToggle(e.target.checked));

    $("wmEnabledCheck").addEventListener("change", (e) => saveConfigPatch({ wm_enabled: e.target.checked }));
    $("btnPickWm").addEventListener("click", async () => {
      const pick = await apiPost("/api/pick_file", { kind: "watermark" });
      if (!pick.path) return;
      $("wmPathInput").value = pick.path;
      saveConfigPatch({ wm_path: pick.path, wm_enabled: true });
      $("wmEnabledCheck").checked = true;
    });
    $("wmPathInput").addEventListener("change", (e) => saveConfigPatch({ wm_path: e.target.value.trim() }));
    $("wmPosSelect").addEventListener("change", (e) => saveConfigPatch({ wm_position: e.target.value }));
    $("wmOpacitySlider").addEventListener("input", (e) => {
      const v = Number(e.target.value);
      $("wmOpacityVal").textContent = v;
      saveConfigPatch({ wm_opacity: v });
    });
    $("wmScaleSlider").addEventListener("input", (e) => {
      const v = Number(e.target.value);
      $("wmScaleVal").textContent = v;
      saveConfigPatch({ wm_scale: v });
    });

    // 工程保存与加载
    $("btnSaveProject").addEventListener("click", async () => {
      if (!await flushEdits()) return;
      try {
        const res = await apiPost("/api/project/save", {});
        if (res.ok) toast(`工程已保存：${res.path}，请一并保留同名 .assets 目录（如有）`, "success", 5000);
      } catch (e) {
        toast(`保存工程失败: ${e.message}`, "error");
      }
    });
    $("btnLoadProject").addEventListener("click", async () => {
      if (canvasBusy() || changingOrder) return;
      try {
        if (!await flushEdits()) return;
        const res = await apiPost("/api/project/load", {});
        if (res.ok && res.state) {
          app.globalHistory = [];
          app.exportSelected.clear();
          app.listEpoch += 1;
          updateUndoButtonTooltip();
          applyGlobalState(res.state);
          await loadScriptFromServer();
          if (app.images.length) selectImage(0);
          if (res.legacy) toast("旧工程没有打码层和手动顺序，请核对字框位置", "warn", 6000);
          else toast("工程已恢复！", "success");
        }
      } catch (e) {
        toast(`加载工程失败: ${e.message}`, "error");
      }
    });

    // 审核台控件
    $("btnImportScriptTop").addEventListener("click", importScriptFile);
    $("btnEmptyImportScript").addEventListener("click", importScriptFile);
    $("btnPickScriptFile").addEventListener("click", importScriptFile);
    $("btnPasteScript").addEventListener("click", () => {
      $("pasteScriptTextarea").value = "";
      openModal("modalPaste");
    });
    $("btnConfirmPasteScript").addEventListener("click", async () => {
      const txt = $("pasteScriptTextarea").value;
      if (!txt.trim()) return;
      closeModal("modalPaste");
      try {
        const res = await apiPost("/api/script/load", { content: txt, filename: "粘贴的分镜文本.txt" });
        onScriptLoaded(res);
      } catch (e) {
        toast(`解析失败: ${e.message}`, "error");
      }
    });

    // 台词池控件
    $("btnPlaceNextItem").addEventListener("click", placeNextUnplacedItem);
    $("btnPlaceNextShot").addEventListener("click", placeNextUnplacedShot);
    $("poolSearchInput").addEventListener("input", renderPoolPanel);
    $("poolOnlyUnplaced").addEventListener("change", renderPoolPanel);

    $("btnRunLlmEnhance").addEventListener("click", () => runLlmEnhance(null));
    $("btnSendToPool").addEventListener("click", sendScriptToPool);
    $("btnApplyToImages").addEventListener("click", applyScriptToImages);
    $("scriptSearchInput").addEventListener("input", renderScriptTable);
    $("scriptRoleFilter").addEventListener("change", renderScriptTable);
    $("scriptKindFilter").addEventListener("change", renderScriptTable);

    $("chkSelectAllVisible").addEventListener("change", (e) => {
      const checked = e.target.checked;
      getFilteredScriptItems().forEach((it) => { it.enabled = checked; });
      scheduleScriptItemsSave();
      renderScriptTable();
    });
    $("btnCheckAllDialogue").addEventListener("click", () => {
      app.scriptItems.forEach((it) => {
        if (it.kind !== "narration" && it.role_id !== NARRATION_ROLE_ID) it.enabled = true;
      });
      scheduleScriptItemsSave();
      renderScriptTable();
    });
    $("btnToggleAllNarration").addEventListener("click", () => {
      const nars = app.scriptItems.filter((it) => it.kind === "narration" || it.role_id === NARRATION_ROLE_ID);
      const anyOff = nars.some((it) => it.enabled === false);
      nars.forEach((it) => { it.enabled = anyOff; });
      scheduleScriptItemsSave();
      renderScriptTable();
    });
    $("btnUseAllPolished").addEventListener("click", () => {
      app.scriptItems.forEach((it) => { if (it.polished_text) it.use_polished = true; });
      scheduleScriptItemsSave();
      renderScriptTable();
    });
    $("btnUseAllRaw").addEventListener("click", () => {
      app.scriptItems.forEach((it) => { it.use_polished = false; });
      scheduleScriptItemsSave();
      renderScriptTable();
    });
    $("btnAddManualItem").addEventListener("click", () => {
      const last = app.scriptItems[app.scriptItems.length - 1];
      const nextImg = last ? Number(last.image_index || 0) : Math.max(0, app.curIdx);
      const defRole = app.roles[0] || { id: NARRATION_ROLE_ID, name: "背景 / 时间" };
      app.scriptItems.unshift({
        id: Math.random().toString(36).slice(2, 11),
        shot_num: nextImg + 1,
        image_index: nextImg,
        role_id: defRole.id,
        role_name: defRole.name,
        kind: defRole.is_narration ? "narration" : "dialogue",
        is_inner: false,
        raw_text: "新台词",
        polished_text: "",
        use_polished: false,
        enabled: true,
        scene_hint: "手动添加",
        needs_check: false,
      });
      scheduleScriptItemsSave();
      renderScriptTable();
    });

    // API 设置弹窗
    $("btnApiSettings").addEventListener("click", () => openModal("modalApi"));
    $("btnPresetDeepseek").addEventListener("click", () => {
      $("apiBaseInput").value = "https://api.deepseek.com/v1";
      $("apiModelInput").value = "deepseek-chat";
    });
    $("btnPresetSilicon").addEventListener("click", () => {
      $("apiBaseInput").value = "https://api.siliconflow.cn/v1";
      $("apiModelInput").value = "deepseek-ai/DeepSeek-V3";
    });
    $("btnSaveApiConfig").addEventListener("click", () => {
      saveConfigPatch({
        llm_api_base: $("apiBaseInput").value.trim(),
        llm_api_key: $("apiKeyInput").value.trim(),
        llm_model: $("apiModelInput").value.trim() || "deepseek-chat",
      });
      closeModal("modalApi");
      toast("API 设置已保存", "success");
    });

    // 双击快速改字弹窗
    const commitQuickEdit = () => {
      const b = app.boxes[app.quickEditBoxIdx];
      if (b) {
        pushBoxUndo();
        b.text = $("quickEditTextarea").value;
        renderSelectedBoxPanel();
        renderCurBoxesList();
        renderCanvas();
        scheduleBoxesSave();
      }
      closeModal("modalQuickEdit");
    };
    $("btnConfirmQuickEdit").addEventListener("click", commitQuickEdit);
    $("quickEditTextarea").addEventListener("keydown", (e) => {
      if (e.ctrlKey && e.key === "Enter") {
        e.preventDefault();
        commitQuickEdit();
      }
    });

    // 通用弹窗关闭按钮
    document.querySelectorAll("[data-close]").forEach((btn) => {
      btn.addEventListener("click", () => closeModal(btn.dataset.close));
    });

    // 全局键盘快捷键
    window.addEventListener("keydown", (e) => {
      const tag = (document.activeElement?.tagName || "").toUpperCase();
      const inInput = tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT";

      if (e.key === "Escape") {
        closeModal("modalApi");
        closeModal("modalPaste");
        closeModal("modalQuickEdit");
        if (app.realPreviewMode) toggleRealPreview(true);
        if (app.selectedBoxIdx >= 0) {
          app.selectedBoxIdx = -1;
          renderSelectedBoxPanel();
          renderCurBoxesList();
          renderCanvas();
        }
        return;
      }

      if (inInput) return;
      if (app.view !== "canvas") return;

      if (e.code === "Space") {
        e.preventDefault();
        app.spaceDown = true;
        viewport.style.cursor = "grab";
        brushCursor.style.display = "none";
        return;
      }
      if (e.ctrlKey && e.key.toLowerCase() === "z") {
        e.preventDefault();
        performUndo();
        return;
      }
      if (e.ctrlKey && e.key.toLowerCase() === "s") {
        e.preventDefault();
        saveSingleImage(false);
        return;
      }
      if (e.ctrlKey && e.key === "Enter") {
        e.preventDefault();
        saveSingleImage(true);
        return;
      }
      if (e.key === "ArrowLeft") {
        e.preventDefault();
        selectImage(app.curIdx - 1);
      } else if (e.key === "ArrowRight") {
        e.preventDefault();
        selectImage(app.curIdx + 1);
      } else if (e.key === "[") {
        adjustBrushRadius(-4);
      } else if (e.key === "]") {
        adjustBrushRadius(4);
      } else if (e.key.toLowerCase() === "q") {
        placeNextUnplacedItem();
      } else if (e.key.toLowerCase() === "w") {
        placeNextUnplacedShot();
      } else if (e.key.toLowerCase() === "b") {
        setTool("brush");
      } else if (e.key.toLowerCase() === "e") {
        setTool("eraser");
      } else if (e.key.toLowerCase() === "m") {
        setTool("rect");
      } else if (e.key.toLowerCase() === "v") {
        setTool("select");
      } else if (e.key.toLowerCase() === "t") {
        setTool("newbox");
      } else if (e.key.toLowerCase() === "a") {
        runAutoCensor();
      } else if (e.key.toLowerCase() === "h") {
        $("btnToggleText").click();
      } else if (e.key.toLowerCase() === "r") {
        $("btnResetCensor").click();
      } else if (e.key === "0") {
        fitImageToViewport();
        renderCanvas();
      } else if (e.key === "Delete" || e.key === "Backspace") {
        if (app.selectedBoxIdx >= 0) {
          e.preventDefault();
          deleteSelectedBox();
        }
      }
    });

    window.addEventListener("keyup", (e) => {
      if (e.code === "Space") {
        app.spaceDown = false;
        setTool(app.tool);
      }
    });
  }

  function escapeHtml(s) {
    return String(s ?? "")
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;");
  }

  init();
})();
