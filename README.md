<div align="center">

# 🎨 Censor Studio

**二次元剧情图包一站式本地工作台：涂抹打码 · 分镜台词逐张嵌字 · 2× 极速超分 · 手机全屏 PWA App**

![Python](https://img.shields.io/badge/Python-3.10%2B-3776AB?style=flat-square&logo=python&logoColor=white)
![Zero Build UI](https://img.shields.io/badge/Web%20UI-Zero%20Build%20HTML5-F7DF1E?style=flat-square)
![Mobile PWA](https://img.shields.io/badge/Mobile-Fullscreen%20PWA%20App-EC4899?style=flat-square)
![Spandrel 2x Upscale](https://img.shields.io/badge/Upscaler-Spandrel%20CUDA%20FP16-76B900?style=flat-square&logo=nvidia&logoColor=white)
![License](https://img.shields.io/badge/License-MIT-10B981?style=flat-square)

</div>

---

## ✨ 为什么做这个工具？

处理一套 100~200 张的二次元剧情图包时，传统工具往往有几个让人崩溃的痛点：
- 只能拉横平竖直的**矩形框打码**，斜角/局部遮挡极不顺手；
- 嵌字要**一张图一句句手动复制、手动换颜色、手动排版**，且一镜多图时按序号死板批量填充很容易全套错位；
- 嵌完字再打码怕把文字糊掉、翻到下一张后悔了没法**隔图撤销**；
- 调完剧情顺序想从 `001` 重新连续命名导出、顺手把筛好的图做个 **2× 高清放大**还得再倒腾别的软件。

**Censor Studio** 把这一整条工作流全部打通，**零前端编译依赖、纯本地运行、电脑与手机双端通吃**：

```text
导入图包 + 分镜文档(.md/.txt)
   │
   ▼
[审核台] 本地秒级拆角色/心理独白/背景时间 → (可选) DeepSeek API 校对与轻度润色 → 人工审稿配色
   │
   ▼
[画布逐张精修] 右侧高亮待嵌台词池 (Q/W 一键避脸落框) + 画笔涂抹打码(B) + 隔图撤销(Ctrl+Z) + 拖拽调剧情顺序
   │
   ▼
[一键批量导出] 左侧勾选 → 先 2× AI 极速超分底图 → 再按 2× 分辨率矢量高清嵌字 & Apple Emoji → 自动 001~N 重命名导出
```

---

## 🚀 核心特性

### 1. 🖌️ 涂抹式画笔打码 & 严格图层解耦
- **自由画笔涂抹（`B`）**：支持**全局网格对齐马赛克**（连续补涂绝无拼缝）、高斯模糊、纯色遮盖、日式黑条、沿轨迹爱心贴图；支持滚轮缩放、空格拖拽平移、`[ / ]` 实时调笔刷粗细、边缘羽化。
- **橡皮擦局部还原（`E`）**：涂歪不用整步撤回，随时局部平滑擦回原图；保留传统矩形框选（`M`）与 YOLO 自动检测辅助（`A`）。
- **严格图层解耦**：`原图 → 打码层 → 独立嵌字层 → 水印层`。**先嵌字再涂抹打码绝不会糊字**；按 `H` 可随时临时藏字检查底图细节。

### 2. 📝 分镜文档解析 · DeepSeek 校对润色 · 逐张自由嵌字池
- **本地高精度拆表（零 API 也能用）**：原生支持 TSV / Markdown 分镜总表（自动兼容 UTF-8 / GB18030），自动剔除冒号前舞台神态括号、将括号心理独白归属至对应角色并**自动同色**、展开 `#031–#035` 合并镜、自动建议 **「背景 / 时间」第三色转场条**（自带半透明圆角胶囊底板）。
- **可选接入 DeepSeek / OpenAI 兼容文本 API**：支持分批校对角色归属与轻度活人感口语润色，**保留原文 / AI 润色双栏对照**，随时一键切换或手工改字。
- **逐张自由嵌字台词池（专治一镜多图）**：审核通过后进入画布右侧「台词池」，高亮提示下一条待嵌台词（彻底告别盲嵌）。边翻图边按 **`Q`（嵌下一条）** / **`W`（嵌下一镜整组）** 或点击 `+ 嵌本图` 自由决定哪张图嵌哪句。
- **纯本地增量智能选位（0 视觉 API 费用）**：基于 OpenCV 梯度/纹理方差 + 人脸与主体中心保护 + 二维积分图搜索留白区，**严格保留已有字框坐标且 0 重叠**。
- **全局跨图撤销（`Ctrl+Z`）**：翻到下一张后觉得上一句放当前图更合适？直接按 `Ctrl+Z` **隔图撤销上一张的嵌字**（台词自动退回台词池首位），再按 `Q` 瞬间搬到当前图！

### 3. ✨ 2× 极速无 Prompt 二次元高清放大
- 集成 **Spandrel** 通用超分引擎，零提示词、100% 忠实原脸不魔改，支持自由往 `censor_studio/models/upscalers/` 放入任意 OpenModelDB `.safetensors` / `.pth` 模型。
- 内置一键下载两款明星轻量二次元模型（RTX 4080 12GB 实测 `832×1216 → 1664×2432`）：
  - **`2xHFA2kSPAN`**（8.5 MB）：**~0.17 秒 / 张**（FP16 极速批量刷图）
  - **`2x-AnimeSharpV4_Fast_RCAN_PU`**（30 MB）：**~0.92 秒 / 张**（刀锋线稿精修）
- **最优矢量渲染管线**：开启「导出时附带 2× 高清放大」后，系统会先对底图执行 2× 超分，再按 2× 坐标与字号用 Windows 本机 TrueType 矢量字体 + 离线高清 Apple Emoji 图集渲染文字与水印。

### 4. ↕️ 剧情拖拽调序 & 自动 001 重命名批量导出
- 左侧图片列表支持**鼠标直接拖拽卡片换位**或点击 `↑ / ↓` 调序，已做的打码、字框、勾选与跨图撤销栈全部无损同步跟随。
- 打开图包默认左侧**全选勾选**（支持一键 `仅已编` / `反选` / 逐张取消勾选），批量导出默认按当前剧情顺序**自动从 `001` 开始连续重命名**。

### 5. 📱 配套手机端：纯离线安卓原生 App（`.apk`）& 全屏 PWA
- **纯本地离线安卓 App**（[android_app/](android_app/)）：零联网权限（不申请 `INTERNET`）、已彻底移除高清超分 / AI 润色 / 上传功能，所有涂抹打码、文档本地拆表、智能避脸嵌字与打包均在手机本地运行；支持**单张与批量 001~N 直存系统相册 `Pictures/CensorStudio/`**、**流式 ZIP 导出到 `Download/CensorStudio/`** 及系统原生分享。推送到 `main` 后由 GitHub Actions 自动云编译生成可安装 `.apk`（见仓库 **Actions → Build Offline Android APK**）。
- **手机浏览器 PWA**（`censor_studio/mobile_pwa/`）：仅 ~80 KB，保留给 iOS Safari 或浏览器访问使用。

---

## 🛠️ 快速安装与启动

### 1. 克隆项目并安装依赖

```bash
git clone https://github.com/baitangqaq/censor-studio.git
cd censor-studio

# 推荐创建虚拟环境
python -m venv censor_studio/.venv-build
censor_studio\.venv-build\Scripts\activate

# 安装基础依赖
pip install -r requirements.txt

# 安装 PyTorch（二选一：有 NVIDIA 显卡强烈推荐 CUDA 版，提速 15~20×）
pip install torch torchvision --index-url https://download.pytorch.org/whl/cu128
# 若仅使用 CPU：
# pip install torch torchvision
```

### 2. 下载推荐的 2× 超分模型（约 38 MB）

```bash
python censor_studio/download_models.py
```

*(如需使用 YOLO 自动打码辅助，可将训练好的检测模型放置为 `censor_studio/models/auto_censor.pt`。)*

### 3. 一键启动

Windows 直接双击根目录下的 **`start_studio.bat`**（或命令行运行 `python censor_studio/web_server.py`）：

- **电脑端工作台**：自动打开 `http://127.0.0.1:8765/`
- **手机端全屏 PWA**：手机连同一 Wi-Fi，在浏览器打开终端打印的 `http://<本机局域网IP>:8765/m/` → 点「添加到主屏幕」即可安装。
  > 也可以直接把 `censor_studio/mobile_pwa/` 文件夹部署到 Cloudflare Pages / GitHub Pages / Vercel 获得 HTTPS 链接，手机打开一次后即可**彻底脱离电脑、飞行模式永久离线使用**。

---

## ⌨️ 电脑端快捷键速查

| 快捷键 | 功能 | 快捷键 | 功能 |
| :--- | :--- | :--- | :--- |
| `B` / `E` / `M` | 涂抹画笔 / 橡皮擦 / 矩形框选 | `Q` / `W` | 嵌下一条 / 嵌下一镜整组到本图 |
| `V` / `T` | 选调字框 / 新建字框 | `←` / `→` | 上一张 / 下一张 |
| `[` / `]` 或 `Shift+滚轮` | 实时调画笔粗细 | `滚轮` / `空格+拖动` | 画布缩放 / 平移 |
| `Ctrl + Z` | **全局跨图撤销**（支持隔图撤回） | `0` | 画面自适应满屏 |
| `H` | 临时隐藏 / 显示文字层 | `A` / `R` | YOLO 自动打码 / 重置本图打码 |
| `Ctrl + S` | 保存当前图 | `Ctrl + Enter` | 保存当前图并跳下一张 |
| `Delete` / `Esc` | 删除选中字框 / 取消选中 | `双击字框` | 弹出快速改字框 |

---

## 电脑端保存与撤销

- 松开画笔后可直接按 `Ctrl+S` 保存，或按 `Ctrl+Enter` 保存并切到下一张。保存会等待正在提交的编辑。直接翻页不会导出成品。
- 绘制笔画、拉框、拖动字框或平移画布时，翻页和调序暂时无效。松开鼠标后再操作。连续调序请等上一次完成。如果另一页面已更改图包顺序，先刷新页面再试。自行调用 `/api/sort` 或 `/api/reorder` 时须携带 `/api/state` 返回的整数 `epoch`（图包版本），缺失或过期会返回 HTTP 409，不能直接重发旧索引。
- 改动角色样式、水印、超分或编码设置会清除「已存」标记。单张导出过程中若发生这类改动，已写出的旧版文件会保留，页面提示重新保存，且不会自动翻页。批量导出在下一张开始前发现设置变化会停止，已写出的文件保留。
- 打码面板里的「打码撤销内存预算」默认为 0（不限）。设为正数后，较早的像素快照会转存到会话临时目录，每图仍保留最近 25 次有效修改。该预算仅针对撤销像素，不限制整个进程。转存失败时优先保留撤销能力。
- **存工程与导出成品用途不同。** 新版工程保存原图文件名顺序、字框、角色、台词、打码工作图及数据集选区层（`mask_layers` / `mask_invalid`）。修改过的图层存入工程旁的 `工程名.cstudio.json.assets/`。请保留原图目录、工程文件和同名资源目录。工程不保存撤销历史。旧版工程缺少手动顺序、打码层或选区层，加载后请核对字框（缺少选区层的已打码图会自动标记为「选区不可用」，重置打码后可重新留存）。
- 工程资源包含完整工作图，重复保存可能保留旧版图层。请勿将工程及资源目录当成导出成品分享。手动保存工程前的编辑只在当前会话可用。
- **训练数据集手动留存（默认关闭）：** 可在右侧「💾 导出」页按需开启。关闭时零干扰（不建目录、不生成 ID、不改快捷键与保存逻辑）；开启后提供「保存并留存」「保存并留存，下一张」「仅留存并下一张」「按套批量留存已勾选」、画布半透明选区叠加预览及「一键校验并打包交付 ZIP」，严格遵循 [docs/DATASET_PROPOSAL.md](docs/DATASET_PROPOSAL.md) 与 [docs/DATASET_CONTRIBUTION_SPEC.md](docs/DATASET_CONTRIBUTION_SPEC.md)。

### 留存时的原图与选区保护

- 以编辑器首次读取的文件字节为准，用 SHA-256 核对源文件。即使尺寸相同，换图或改写文件后也不能沿用旧选区留存。请恢复原件，或重新打开图包并标注。新版工程保留已读原图的摘要，旧工程缺少摘要时，只能从加载或首次读取时开始核对。
- 原图逐字节复制。带 EXIF 方向标记时，留存蒙版会从画布方向转回文件像素方向，打包也按未自动旋转的尺寸核对。读取数据集时请统一图像和蒙版的方向。旧样本不会自动改写，曾用旧版处理过的旋转或镜像图请核对后再交付，特别是同宽高的镜像或旋转。
- 全黑选区不能覆盖已有正样本。需要删减选区时，请保留有效的非空选区并在单张留存时确认修正。切换留存目录或贡献者后，列表清除原目标的留存标记和错误，选区本身保留。统计显示当前目录的全部样本。

运行回归测试：在项目根目录用已安装依赖的 Python 执行 `python -m unittest discover -s tests -v`。

## 📁 目录结构

```text
.
├── start_studio.bat                    # Windows 根目录一键启动脚本
├── requirements.txt                    # Python 依赖清单
├── README.md
└── censor_studio/
    ├── start_web_studio.bat            # 启动脚本
    ├── enable_rtx_gpu.bat              # 一键切换 NVIDIA CUDA 12.8 加速
    ├── download_models.py              # 一键下载 2x 二次元超分模型
    ├── web_server.py                   # 多线程本地后端（托管电脑版 + 手机 PWA）
    ├── censor_core.py                  # 图像 IO / YOLO / Apple Emoji 渲染 / 水印
    ├── brush_censor.py                 # 涂抹画笔 / 羽化橡皮擦 / 增强嵌字合成
    ├── script_parser.py                # 分镜本地解析 + DeepSeek OpenAI 兼容润色
    ├── smart_layout.py                 # 纯本地留白增量智能选位引擎
    ├── upscaler_core.py                # Spandrel 多模型 2x 超分引擎（FP16 + 分块）
    ├── censor_studio_config.example.json
    ├── web_ui/                         # 电脑端 Web 工作台（HTML/CSS/JS）
    ├── mobile_pwa/                     # 手机端纯前端离线全屏 PWA App
    ├── assets/                         # 离线 Apple Emoji 图集 & 爱心贴图
    └── models/upscalers/               # 存放 .safetensors / .pth 超分模型
```

---

## 🙏 致谢与声明

- 轻量二次元超分模型致谢开源社区：[Phips/2xHFA2kSPAN](https://huggingface.co/Phips/2xHFA2kSPAN)、[Kim2091/2x-AnimeSharpV4](https://huggingface.co/Kim2091/2x-AnimeSharpV4) 及 [chaiNNer-org/spandrel](https://github.com/chaiNNer-org/spandrel)。
- 本工具仅作为本地图像编辑、排版与超分辅助软件，请遵守当地法律法规与平台规范。
