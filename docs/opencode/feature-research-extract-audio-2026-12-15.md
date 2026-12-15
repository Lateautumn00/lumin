# 技术调研：视频提取音频（M90 / plan Q89）

> 日期：2026-12-15 · 状态：**已定稿**（调研 + 补强实施完毕）
> 背景：用户提出「视频提取音频」新功能 6 点要求（输入格式 / 输出格式与参数 / 保存路径与异常 / 性能与音质 / 流程与交互 / 开发计划）。
> 核心结论：**功能已完整存在**（`media-convert` 工具「提取音频」页签，`extract-audio` 处理模式，M14 起）；本次工作 = 6 点逐条调研定稿 + 补唯一代码差距（采样率/声道配置，M90）+ 真实实测回填。

---

## 0. 6 点结论总表

| # | 要求 | 结论 | 处置 |
|---|---|---|---|
| 1 | 输入格式 MP4/AVI/MOV/MKV 等兼容 | ✅ 已达标：12 视频 + 10 音频扩展名白名单 + ffmpeg demuxer 原生支持，5 容器实测全过 | 仅调研记录（§1） |
| 2 | MP3/WAV/AAC/FLAC 输出 + 参数配置 | ⚠️ 差距：5 格式已有，**缺采样率/声道** | **本次补强**（§2 + 代码） |
| 3 | 自定义保存路径 + 异常 | ✅ 已达标：系统文件夹选择对话框 + 记忆 + 5 类异常错误码 | 仅调研记录（§3） |
| 4 | 大体积性能 + 音质无损 | ✅ 已达标：`-vn` 音频流直取，1.15GB 实测 ≤42s（详见 §4 实测表） | 实测回填（§4） |
| 5 | 流程/选型/异常/交互 | ✅ 已达标：任务三段式 + 11 错误码 + 三态 UI | 流程梳理（§5） |
| 6 | 可落地开发计划 + 验收 | ✅ 本文 §6 | 定稿 |

---

## 1. 输入格式范围（要求 1）

### 1.1 白名单（代码证据）

- `packages/tools/media-convert/src/schema.ts:18-47`：
  - `VIDEO_EXTENSIONS` 12 种：`mp4 / m4v / mov / mkv / webm / avi / flv / wmv / ts / mpg / mpeg / 3gp`
  - `AUDIO_EXTENSIONS` 10 种：`mp3 / wav / flac / aac / m4a / ogg / opus / wma / aiff`
- 主进程校验：`isVideoExtension` / `isAudioExtension`（`schema.ts:87-95`）白名单外 → `MC_FILE_UNSUPPORTED`（单文件 ≤4GB 同码拦截）。
- renderer 拖拽/选择过滤：`ToolView.vue:80-90`（提取音频页签用 `ALL_ACCEPT` = 视频+音频全量）。
- 提取前流检查：`node.ts:415-416` 输入无音频轨 → `MC_NO_STREAM`（中文文案「文件缺少所需的音视频轨道」）。

### 1.2 兼容性验证（实测 2026-12-15）

样片生成（可复现）：

```powershell
# 60s 720p + 440Hz 正弦音（各容器由同一 mp4 流复制/转封装生成）
ffmpeg -y -f lavfi -i testsrc2=duration=60:size=1280x720:rate=30 -f lavfi -i sine=frequency=440:duration=60 -c:v libx264 -preset veryfast -b:v 2M -c:a aac -b:a 128k mid.mp4
ffmpeg -y -i mid.mp4 -c copy mid.avi   # mov / mkv 同理
ffmpeg -y -i mid.mp4 -c:v libvpx-vp9 -b:v 1M -c:a libopus -b:a 96k mid.webm  # webm 需 vp9+opus
```

| 容器 | 样片 | 提取 MP3 192k | 耗时 | 结果 |
|---|---|---|---|---|
| MP4 | 15.3MB | 1.37MB | 0.43s | ✅ exit=0 |
| AVI | 15.4MB | 1.38MB | 0.44s | ✅ exit=0 |
| MOV | 15.3MB | 1.37MB | 0.44s | ✅ exit=0 |
| MKV | 15.3MB | 1.38MB | 0.44s | ✅ exit=0 |
| WebM | 7.1MB | 1.38MB | 0.54s | ✅ exit=0 |

结论：主流容器 5/5 全过（`ffmpeg 6.1.1 essentials`，`binaries/download/ffmpeg.exe`，fetch 脚本固定版本+SHA256 拉取）。其余白名单格式（flv/wmv/ts/mpg/mpeg/3gp/m4v）走同一 demuxer 机制，未逐一实测，风险低；如需可按同法补充。

---

## 2. 输出格式与参数配置项（要求 2，含本次补强）

### 2.1 格式矩阵（`encode.ts:48-56` `AUDIO_CODEC` + `schema.ts` 参数）

| 格式 | 扩展名 | 编码器 | 码率项 | 采样率/声道 | 无损性 |
|---|---|---|---|---|---|
| MP3 | `.mp3` | `libmp3lame` | 128/192/320 kbps | ✅（M90 新增） | 有损（320k 近无损） |
| M4A（AAC） | `.m4a` | `aac` | 128/192/320 kbps | ✅（M90 新增） | 有损 |
| WAV | `.wav` | `pcm_s16le` | 忽略（无损） | ✅（M90 新增） | **无损**（解码 PCM 直存） |
| FLAC | `.flac` | `flac` | 忽略（无损） | ✅（M90 新增） | **无损**（无损压缩） |
| OGG | `.ogg` | `libvorbis` | 128/192/320 kbps | ✅（M90 新增） | 有损 |

### 2.2 M90 补强：采样率 / 声道

- 取值与语义（对齐音频互转页签 `audioConvertOptionsSchema`）：
  - `sampleRate`: `0`（保持原始）/ `44100` / `48000`
  - `channels`: `0`（保持原始）/ `1`（单声道）/ `2`（立体声）
- 实现：
  - `schema.ts` `extractAudioOptionsSchema` 追加两字段，`.default(0)`（旧 payload 兼容，renderer 显式传值）；
  - `encode.ts` 抽共享纯函数 `audioSampleArgs` / `audioChannelArgs`（0 → 空数组），`buildExtractAudioArgs` 与 `buildAudioConvertArgs` 共用（消除重复）；
  - `ToolView.vue` extract-audio 表单新增两行 select（原始/44100/48000、原始/单声道/立体声，运行中禁用），提交 payload 带字段。
- 实测验证（§4 C）：`-ar 44100 -ac 1` 落参生效，产物 probe 为 `44100 Hz, mono`。

---

## 3. 保存路径与异常（要求 3）

### 3.1 路径来源（全部已存在）

| 入口 | 实现 |
|---|---|
| 系统文件夹选择对话框 | `ToolView.vue:466-475` `chooseDir` → `window.lumin.pickDirectory('选择输出目录')`（壳通道 `lumin:shell:pick-directory`，`shell-channels.ts:108-116`，`dialog.showOpenDialog` `openDirectory+createDirectory`，取消返回 null）→ `saveOutputDir` 记忆 |
| 手动输入 | 输出目录输入框 `ToolView.vue:852-863`（空值校验 `ToolView.vue:325`） |
| 记忆上次 | `config` 回填（`onMounted` → `set-output-dir` 持久化 settings） |

### 3.2 异常场景表（错误码 = `errors.ts:14-51`）

| 场景 | 处置 | 错误码 | 可重试 |
|---|---|---|---|
| 路径为空 | 提交前拦截，提示「请选择输出目录」 | —（UI 拦截） | — |
| 目录不存在 | 主进程 `mkdir recursive` 自动创建 | —（自动恢复） | — |
| 权限不足 / 磁盘满 | 结构化失败，detail 带 errno（如 ENOSPC） | `MC_OUTPUT_WRITE_FAILED` | ✅ |
| 输出文件已存在 | 自动 `name (1).ext` 去重（`node.test.ts:573`） | —（自动恢复） | — |
| 输入文件被占用/加密/损坏 | 探测失败分类 | `MC_FILE_CORRUPT` / `MC_PROBE_FAILED` | ✅ |
| 输入无音频轨 | 提取前流检查（`node.ts:415-416`） | `MC_NO_STREAM` | ❌ |
| 引擎缺失 | fetch 脚本未跑 | `MC_ENGINE_MISSING` | ❌ |

---

## 4. 性能与音质（要求 4，含 ≥1GB 实测）

### 4.1 性能机制（代码证据）

- **`-vn` 音频流直取**（`encode.ts:212-243`）：只 demux/decode 音频轨，视频轨完全不碰——复杂度与视频码率/分辨率无关，是「大体积视频提取快」的根本原因。
- 统一前缀（`encode.ts:21`）：`-y -v error -progress pipe:1 -nostats` —— 实时进度推送（任务三段式 `progress` 事件）、错误级日志。
- 批量串行 + 队列（`shell.taskConcurrency` 默认 2）+ 取消（`MC_CANCELLED`，已完成文件保留）+ 超时（`MC_TIMEOUT`，已输出文件保留）。
- 同名输出 `(1)` 去重、失败单条入 `failures` 不中断批量。

### 4.2 实测：big.mp4 = 1154.4MB（600s / 1920×1080 / 30fps / aac 192k 音轨）

样片生成（可复现）：

```powershell
ffmpeg -y -f lavfi -i testsrc2=duration=600:size=1920x1080:rate=30 -f lavfi -i sine=frequency=440:duration=600 -c:v libx264 -preset veryfast -b:v 16M -c:a aac -b:a 192k big.mp4   # 104.9s 生成，1154.4MB
```

| 目标格式 | 参数 | 耗时 | 产物体积 | 相对源 |
|---|---|---|---|---|
| MP3 | `libmp3lame 320k` | **4.22s** | 22.89MB | -98.0% |
| WAV | `pcm_s16le` | **0.73s** | 50.47MB | -95.6% |
| FLAC | `flac` | **1.23s** | 29.67MB | -97.4% |
| M4A | `aac 256k` | **42.30s** | 9.40MB | -99.2% |
| OGG | `libvorbis 192k` | **4.36s** | 4.46MB | -99.6% |

- 1.15GB 视频全部 **≤42s** 完成；WAV/FLAC 无损档 ≤1.3s（无编码/轻量编码）。
- ⚠️ **实测发现**：M4A（native `aac` 编码器）42.3s 显著慢于其他格式（ffmpeg essentials 构建无 `libfdk_aac`）。功能正确（exit=0）但耗时偏高——如实记录为已知特性，后续如需优化可在调研 §7 观察项评估（不擅自换编码器，R10）。

### 4.3 音质口径

| 档位 | 口径 |
|---|---|
| WAV / FLAC | **提取环节零损**：解码 PCM 直存/无损压缩。注意源 aac 192k 本身有损，无损档忠实保留解码结果，不再叠加损失 |
| MP3 320kbps | ≥ 源码率（192k）重编码，听感近无损（有损格式理论上限） |
| M4A 256k / OGG 192k | 有损重编码，参数可调 |
| 采样率/声道（M90） | 0 = 原始（零改动）；显式值仅在需要时重采样 |

### 4.4 新参数实测

`-ar 44100 -ac 1` → 产物 probe：`Audio: mp3, 44100 Hz, mono, fltp, 192 kb/s` ✅ 生效。

---

## 5. 完整流程与交互（要求 5）

```
选择/拖入文件（accept 白名单 + ≤4GB）
  → 探测（ffmpeg -i 解析容器/流信息，media.ts parseMediaInfo）
  → 提取前流检查（无音频轨 → MC_NO_STREAM）
  → 参数表单（格式/码率/采样率/声道 + 输出目录[选择/手输/记忆]）
  → 开始处理（invoke 'media-convert:process' 提交 → { taskId }）
  → progress 事件（ffmpeg -progress pipe:1 → 百分比/当前文件）
  → done（结果列表：输入→输出路径、前后体积、时长）| error（结构化码 → 中文文案 + [重试]判定）
  → 可随时取消（MC_CANCELLED，已完成文件保留）
```

三态 UI：空态（DropZone 引导）/ 加载态（进度 + 取消）/ 报错态（`MC_*` 码 → `errorMessage` 中文 + 可重试标记）。批量失败逐条入 failures 列表不中断。

---

## 6. 开发计划与验收标准（要求 6）

| 阶段 | 内容 | 验收标准 | 状态 |
|---|---|---|---|
| 1 调研文档 | 本文档（6 点逐条 + 兼容矩阵 + 实测表 + 流程） | 6 点均有「证据/结论」；数据可复现（附命令） | ✅ 2026-12-15 |
| 2 代码补强 | extract-audio 采样率/声道（schema/encode/renderer/测试） | `pnpm vitest run packages/tools/media-convert` 全绿（含 `-ar/-ac` 落参、default(0)、非法值拒绝用例）；typecheck/lint 绿 | ✅ 2026-12-15（364 例） |
| 3 实测回填 | 5 格式耗时/体积 + 5 容器兼容 + ≥1GB 数据写入本文 §1/§4 | 表内数据带生成与计时命令可复现 | ✅ 2026-12-15 |
| 4 文档同步 | spec 字段清单 / smoke / CHANGELOG / plan Q89 | `pnpm gate` 全绿；`pnpm build` 通过 | 见执行记录 |

回归边界：audio-convert / transcode / trim / compress 四模式零改动（既有单测不改即绿）；零新增依赖、通道、错误码。

---

## 7. 风险与观察项（R10）

- **native aac 编码器耗时**：M4A 提取 42.3s/1.15GB，明显慢于其他格式；功能正确。观察项——后续评估 `libfdk_aac` 或调参（不擅自更换，改动须 R8）。
- 未逐一实测的白名单容器（flv/wmv/ts/mpg/mpeg/3gp/m4v）：同 demuxer 机制风险低，如用户反馈再补矩阵。
- 单文件 4GB 上限：`MC_FILE_UNSUPPORTED` 硬边界（spec 定稿）。
