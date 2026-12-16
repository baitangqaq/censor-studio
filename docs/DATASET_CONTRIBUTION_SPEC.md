# 自动打码分割数据集留存与贡献规范（v1.0）

> 本文档面向外部贡献者及其 AI 编程助手（Agent）。
> 目标：无论你使用 Photoshop、Krita、GIMP、自研工具还是其他工作流，只要按本规范留存「干净原图 + 像素级选区蒙版 + 元数据」，产出的目录即可**零冲突、免转换**直接合入主训练集。

---

## 一、目录结构

贡献产出统一放在一个独立目录（默认 `dataset/`）下：

```text
dataset/
  images/          # 干净原图（打码前的原始文件，无损拷贝，严禁保存已打码图片）
  masks/           # 与原图严格同宽高的 8-bit 灰度 PNG 蒙版
  records.jsonl    # UTF-8 编码，每行一条 JSON 样本记录
```

---

## 二、贡献者前缀与命名规范（核心）

为了多人合并数据时**零重名冲突**，并支持按贡献者做质量抽检与加权采样，外部贡献者**必须**使用独立的 `contributor_id` 作为样本前缀（项目发起人本人可不加前缀）。

### 1. `contributor_id` 规则
- 格式：仅允许**纯 ASCII 小写字母和数字**，长度 `2~16` 位，正则 `^[a-z0-9]{2,16}$`（**不要包含下划线 `_`**，方便程序按第一个 `_` 解析前缀）。
- **自定义昵称**：例如 `alice`、`bob01`、`kuro`。
- **不想起名 -> 用硬件 ID 自动生成匿名短 ID**：
  1. 读取本机稳定硬件标识（任选其一，按优先级回退）：
     - Windows：注册表 `HKEY_LOCAL_MACHINE\SOFTWARE\Microsoft\Cryptography` 下的 `MachineGuid`，或 WMI `Win32_ComputerSystemProduct.UUID`；
     - macOS：`ioreg -rd1 -c IOPlatformExpertDevice` 中的 `IOPlatformUUID`；
     - Linux：`/etc/machine-id`；
     - 兜底：随机生成 UUIDv4。
  2. **脱敏哈希（禁止明文暴露硬件 ID）**：计算 `SHA-256("auto-censor-v1:" + raw_hw_id)`，取前 8 位小写十六进制并加上 `hw` 前缀，得到 10 位 ID，例如：`hw9f3a1c2b`。
  3. **首次生成后持久化到本地配置文件**（如 `config.json` 的 `contributor_id`），保证同一贡献者后续始终复用同一个前缀。

### 2. 文件命名规范
- **无前缀（仅限发起人本人）**：`<content_hash16>`
- **有前缀（所有外部贡献者）**：`<contributor_id>_<content_hash16>`

其中 `<content_hash16>` 为 16 位小写十六进制哈希（推荐对原图文件内容算 SHA-256 取前 16 位，或对规范化源路径做 64-bit 哈希，保证同一张图多次操作能稳定映射回同一个 ID）。

示例（假设 `contributor_id = "hw9f3a1c2b"`）：
- 原图：`images/hw9f3a1c2b_0c1b003ff71e20f6.jpg`（保留原图扩展名 `.jpg` / `.jpeg` / `.png` / `.webp`）
- 主蒙版：`masks/hw9f3a1c2b_0c1b003ff71e20f6.png`（必须为 `.png`）
- 增量蒙版（可选，同一张图被二次打开补码时）：`masks/hw9f3a1c2b_0c1b003ff71e20f6_extra_<timestamp>.png`（合并时会对同 ID 蒙版做像素级并集 `max`）

---

## 三、图像与蒙版技术标准（硬性要求）

### 1. 原图（`images/`）
- **必须是打码之前的干净原图**，直接无损复制原始文件，不要二次压缩或缩放。
- **防覆盖保护**：如果 `images/<sample_id>.<ext>` 已存在，**禁止覆盖**（防止同一张图二次打开补码时，用已打码的文件盖掉首次备份的干净原图）。
- **无额外修图偏差**：如果工作流中对图片做了裁剪或缩放，保存的 `images/` 必须与 `masks/` 处于**同一裁剪/尺寸状态**；严禁出现原图未裁剪但蒙版已裁剪的情况。

### 2. 像素级蒙版（`masks/`）
- **格式**：8-bit 单通道灰度 PNG（`L` 模式，范围 `0~255`）。
- **尺寸**：必须与对应原图的 `(width, height)` **逐像素完全一致**。
- **像素语义（二值语义分割，无需分类打标）**：
  - `0`（纯黑）：背景（不需要打码的区域）；
  - `255`（纯白）：前景（需要打码的目标区域）；
  - `1~254`（灰度）：允许保留选区边缘的抗锯齿或轻度羽化过渡（训练时会按阈值或软标签处理）。
- **无需多类别标签**：所有需要打码的区域统一为白色前景即可，不需要人工区分具体类别。

### 3. 负样本 / 对照样本（重要）
- **没有目标、不需要打码的图片同样非常有价值**（用于抑制模型误检）。
- 留存方式：
  - 复制原图到 `images/<sample_id>.<ext>`；
  - 在 `masks/<sample_id>.png` 生成同尺寸**全黑（全 0）** 8-bit 灰度 PNG（为提升交互速度，采集时也可先只写 `records.jsonl` 的 `is_positive: false`，在交付打包前统一用脚本补全全黑 PNG）；
  - **保护规则**：如果某 `sample_id` 已经存在正样本蒙版，严禁被后续的负样本记录覆盖。

---

## 四、`records.jsonl` 元数据规范

UTF-8 编码（无 BOM 或兼容 BOM），每采集一条样本追加一行标准 JSON 对象：

```json
{
  "schema_version": 1,
  "contributor_id": "hw9f3a1c2b",
  "sample_id": "hw9f3a1c2b_0c1b003ff71e20f6",
  "is_positive": true,
  "is_extra_mask": false,
  "batch_group": "hw9f3a1c2b_b74e12a9",
  "image_rel": "images/hw9f3a1c2b_0c1b003ff71e20f6.jpg",
  "mask_rel": "masks/hw9f3a1c2b_0c1b003ff71e20f6.png",
  "width": 832,
  "height": 1216,
  "captured_at": "2026-12-17T05:40:00"
}
```

### 字段说明

| 字段 | 必填 | 类型 | 说明 |
| --- | --- | --- | --- |
| `schema_version` | 推荐 | int | 固定为 `1` |
| `contributor_id` | 外部必填 | string | 贡献者前缀（如 `"alice"` 或 `"hw9f3a1c2b"`）；发起人本人可为空字符串 `""` |
| `sample_id` | 必填 | string | 与文件名主干一致（外部贡献者须带 `<contributor_id>_` 前缀） |
| `is_positive` | 必填 | bool | `true` = 有选区/需要打码；`false` = 无选区对照/全黑蒙版 |
| `is_extra_mask` | 推荐 | bool | 默认 `false`；同一张图二次补码产生的增量蒙版为 `true` |
| `batch_group` | 必填 | string | **用于按批次切分训练/验证集，防数据泄漏**。建议对原图所在文件夹路径做 SHA-256 取前 8 位并加前缀（如 `hw9f3a1c2b_b74e12a9`），既能把同套图/连拍图归为一组，又**不会泄露本地目录名和隐私路径** |
| `image_rel` | 必填 | string | 相对 `dataset/` 的原图路径，统一用正斜杠 `/` |
| `mask_rel` | 必填 | string | 相对 `dataset/` 的蒙版路径，统一用正斜杠 `/` |
| `width` | 必填 | int | 图片像素宽度 |
| `height` | 必填 | int | 图片像素高度 |
| `captured_at` | 推荐 | string | ISO-8601 时间戳（如 `2026-12-17T05:40:00`） |

> **隐私保护建议**：对外提交 `records.jsonl` 时，**不要写入 `source_path`、`source_dir`、`source_name`** 等包含本机用户名或原文件名的字段，统一用脱敏后的 `batch_group` 替代即可。

---

## 五、交付前自检清单（打包发回前必跑）

在把 `dataset/` 打包交付前，工具或脚本应完成以下 4 项检查：
1. **合并增量蒙版**：若存在 `*_extra_*.png`，按像素最大值（并集）合并回主蒙版并移除多余增量文件。
2. **补齐负样本全黑蒙版**：确保每一条 `is_positive: false` 的记录都在 `masks/` 下有真实存在的全黑 PNG。
3. **完整性与尺寸校验**：每条记录的 `image_rel` 和 `mask_rel` 均存在、可读、且 `(width, height)` 完全一致；蒙版为 8-bit 灰度图；所有文件名为纯 ASCII 且带有统一 `contributor_id` 前缀。
4. **隐私清理**：确认 `records.jsonl` 中不含本机绝对路径，且不包含临时日志。

---

## 六、可直接发给 AI Agent 的改造提示词模板

把本文件（`DATASET_CONTRIBUTION_SPEC.md`）放进你的项目目录，然后把下面这段话直接发给你的 AI 编程助手即可：

```text
请阅读项目目录下的 DATASET_CONTRIBUTION_SPEC.md，为我当前的图片打码/选区工作流接入这套数据集自动留存标准。

要求：
1. 尽量不改变我现有的操作习惯，做到无感自动采集（原图 + 像素级选区蒙版 + 负样本对照）。
2. 在配置文件中支持设置 `contributor_id`；如果未手动填写，首次运行时按规范基于本机硬件 ID 做 SHA-256 脱敏生成 `hw` + 8位十六进制 的固定前缀，并持久化保存。
3. 所有产出的 `images/`、`masks/` 文件名、`sample_id` 以及 `batch_group` 必须严格带上我的 `contributor_id` 前缀，且 `records.jsonl` 不记录我的本机绝对路径以保护隐私。
4. 提供一个一键校验与打包前整理脚本（自动合并增量蒙版、补全负样本全黑蒙版、校验图片与蒙版尺寸一致性、检查前缀与隐私字段）。
5. 采集逻辑的异常不得阻断我正常的打码/保存流程。
```
