# 字段级功能清单 — 桌面整理（desktop-tidy）

> **状态：实施中（plan Q87 / M88）。** 调研依据：`docs/opencode/feature-research-desktop-tidy-2026-12-04.md`。
> 归属：**新建独立工具包** `packages/tools/desktop-tidy`（用户拍板，不并入 file-scanner）。
> 规则范围四选全要：按文件类型 / 按日期 / 自定义规则 / 仅根目录散件（用户拍板）。
> 开放问题按调研文档推荐项定稿（①互斥模式 ②自定义优先 ③`.lnk` 不整理 ④移动日志回滚 ⑤图标 `layout-grid` ⑥其他类默认启用 ⑦不做文件夹整理）。

---

## 1. 工具形态

| 项                | 值                                                          |
| ----------------- | ----------------------------------------------------------- |
| id / 显示名       | `desktop-tidy` / 桌面整理                                   |
| 分类 / order      | `file` / 65（file-scanner 60 之后）                         |
| icon              | `layout-grid`（壳 `AppSidebar iconMap` 需登记）             |
| version           | `0.1.0`                                                     |
| settings 命名空间 | `tools.desktop-tidy.*`（`ctx.settings` 按 toolId 自动隔离） |
| 新增依赖          | **零**（纯 `node:fs` + 已有 `@lumin/shared`）               |

## 2. 桌面路径与排除项

- 桌面路径 = `app.getPath('desktop')`（主进程，已含 OneDrive/策略重定向解析；单测注入假 `getDesktopPath`）。
- 获取失败 → `DESK_PATH_UNRESOLVED`。
- **扫描范围 = 桌面根目录一层的普通文件**（`readdir withFileTypes`，`isFile()` 才收）；不递归、**不移动任何目录**。
- 排除项（不进计划、不计数量，扫描结果附 `excluded` 计数并在 UI 展示「已排除 N 个系统/快捷方式文件」）：
  - `desktop.ini`（大小写不敏感）
  - `.lnk` 快捷方式（开放问题③，推荐 C：留在桌面）
  - 点开头文件（如 `.gitignore`）
  - **不做** Windows 隐藏/系统属性位检测（Node 无该属性、避免 FFI；移动隐藏文件无害且可撤销）

## 3. 规则引擎（纯函数 `src/rules.ts`，进 80% 覆盖率）

### 3.1 选项（settings 键）

| 键                | 类型                                                     | 默认      | 说明                                |
| ----------------- | -------------------------------------------------------- | --------- | ----------------------------------- |
| `mode`            | `'type' \| 'date'`                                       | `'type'`  | 互斥模式（开放问题①）               |
| `dateGranularity` | `'year' \| 'month'`                                      | `'month'` | 仅 `mode=date` 生效                 |
| `includeOthers`   | `boolean`                                                | `true`    | 仅 `mode=type`：未命中是否归 `其他` |
| `customRules`     | `{ exts: string[]; target: string; enabled: boolean }[]` | `[]`      | 自定义规则（扩展名 → 目标文件夹）   |

存量非法值一律回落默认（`readConfig` 归一）。

### 3.2 `mode = type`（开放问题②：自定义 > 预设 > 其他）

优先级：

1. **自定义规则**（`enabled=true` 且扩展名命中，按列表顺序取第一条；扩展名大小写不敏感、存时不带点）
2. **预设类型规则**：

| 目标文件夹 | 扩展名                                                                       |
| ---------- | ---------------------------------------------------------------------------- |
| `文档`     | doc docx pdf txt rtf xls xlsx ppt pptx csv md                                |
| `图片`     | png jpg jpeg gif webp bmp svg ico                                            |
| `视频`     | mp4 mkv avi mov flv webm m4v                                                 |
| `音频`     | mp3 wav flac m4a ogg aac                                                     |
| `压缩包`   | zip rar 7z tar gz bz2 xz                                                     |
| `代码`     | js jsx ts tsx json xml yml yaml html css py java go rs c cpp h cs php sh sql |

3. `includeOthers=true` → `其他`；`false` → **跳过**（不进计划，计入 `skipped`）

### 3.3 `mode = date`

- `granularity=year` → `2026/`
- `granularity=month` → `2026/09/`（年/月两层，本地时区取 `mtimeMs`）
- 全部条目按日期归类（`includeOthers` 与自定义规则不参与）

### 3.4 计划生成 `planMoves(entries, options, occupied)`

- 输入 `entries: { name, size, mtimeMs }[]` + 选项 + 各目标目录已占用名（`Map<dirKey, Set<lowercase>>`）
- 输出 `moves: { name, target, folder }[]`——`target` 为**桌面相对路径**（`/` 分隔，如 `文档/报告.pdf`）
- 冲突：目标名已占用 → `@lumin/shared` `uniqueFileName` 自动 `(1)` 后缀（含同批次已分配名）
- **上限 1,000 条**（`MAX_ENTRIES`，超出 → `DESK_TOO_MANY`）

## 4. 通道契约（全部 zod 校验，`src/schema.ts`）

| 通道                      | 类型               | 入参                            | 出参                                                                |
| ------------------------- | ------------------ | ------------------------------- | ------------------------------------------------------------------- |
| `desktop-tidy:scan`       | sync               | —                               | `{ desktop, entries[], excluded }`                                  |
| `desktop-tidy:plan`       | sync               | `{ entries[], options }`        | `{ moves[], skipped, desktop }`                                     |
| `desktop-tidy:execute`    | **task**（三段式） | `{ moves: { name, target }[] }` | `{ moved[], failures[] }`                                           |
| `desktop-tidy:undo`       | **task**（三段式） | —                               | `{ restored[], failures[] }`                                        |
| `desktop-tidy:config`     | sync               | —                               | `{ mode, dateGranularity, includeOthers, customRules, hasJournal }` |
| `desktop-tidy:set-config` | sync               | 选项对象                        | `{}`                                                                |

### 4.1 execute 安全校验（防目录穿越）

- `name`：非空、≤255、**不含** `\/:*?"<>|`（桌面根文件名）
- `target`：非空、不以 `/` 开头、不含 `:`、按 `/` 切分后无空段与 `..`；实际落盘 `join(desktop, ...segments)`
- 校验失败 → `DESK_INVALID_MOVE`（整批拒绝，不部分执行）

### 4.2 execute 执行语义

- 逐条：`mkdir -p` 目标目录 → 目标已存在则 `uniqueFileName`（执行期二次冲突检测）→ `rename` 移动
- **单条失败不中断整批**（失败入 `failures[]`，code=`DESK_MOVE_FAILED`，message 含 errno）
- `signal.aborted` → 立即停，已移动部分保留
- **只移动、绝不删除**
- 成功项写执行日志 `userData/desktop-tidy/last-run.json`：`{ at, moves: [{ name, target }] }`（供 undo）

### 4.3 undo 执行语义

- 读日志（无日志 → `DESK_UNDO_UNAVAILABLE`），逐条逆向：`join(desktop, target)` → `join(desktop, name)`（桌面根同名冲突 → `uniqueFileName`）
- 单条失败不中断；**完成后重写日志为剩余未恢复项**（全部成功 → 删除日志）

## 5. 错误码（前缀 `DESK_*`，全仓无冲突）

| 码                      | 文案                                      | 可重试 |
| ----------------------- | ----------------------------------------- | ------ |
| `DESK_PATH_UNRESOLVED`  | 无法获取桌面路径                          | 是     |
| `DESK_SCAN_FAILED`      | 读取桌面失败（无权限或路径不存在）        | 是     |
| `DESK_TOO_MANY`         | 桌面文件超过 1,000 个，请先手动整理一部分 | 否     |
| `DESK_PLAN_EMPTY`       | 没有可整理的文件                          | 否     |
| `DESK_INVALID_MOVE`     | 整理计划参数无效                          | 否     |
| `DESK_MOVE_FAILED`      | 部分文件移动失败（可能被占用或无权限）    | 是     |
| `DESK_UNDO_UNAVAILABLE` | 没有可撤销的整理记录                      | 否     |
| `DESK_UNDO_FAILED`      | 部分文件撤销失败                          | 是     |
| 壳级 `CANCELLED`        | 任务已取消                                | 否     |

## 6. UI 三态与字段级清单

### 6.1 空态（未扫描）

- `NEmpty`：标题「整理你的桌面」+ 说明「按类型/日期把桌面根目录的散落文件归类到子文件夹，仅移动不删除」
- 主操作按钮 **[扫描桌面]**（primary）
- 选项区常驻可见（扫描前即可调）：模式单选、日期粒度（date 模式）、包含其他开关（type 模式）、自定义规则编辑器（type 模式）

### 6.2 选项区字段

| 字段         | 控件                                                                                                          | 行为                    |
| ------------ | ------------------------------------------------------------------------------------------------------------- | ----------------------- |
| 整理模式     | `NRadioGroup`：按类型 / 按日期                                                                                | 切换即刷新预览          |
| 日期粒度     | `NSelect`：按月 / 按年                                                                                        | 仅日期模式显示          |
| 包含「其他」 | `NSwitch`                                                                                                     | 仅类型模式显示          |
| 自定义规则   | 列表行 `扩展名(逗号分隔) → 目标文件夹` + 启用开关 + 删除；[添加规则]；**[保存规则]** 显式落库（`set-config`） | 空扩展名/空目标禁用保存 |

### 6.3 预览态（扫描 + 计划完成）

- 顶部统计：`共 N 项可整理 · 已排除 M 个系统/快捷方式文件 · 跳过 K 个未分类`
- `NDataTable`（checkbox 多选，默认全选）列：文件名 / 大小 / 修改时间 / **→ 目标文件夹**
- 按钮：**[重新扫描]**、**[确认整理（n）]**（`NPopconfirm` 确认，文案「文件将被移动到子文件夹，可随时撤销」）
- 空计划 → `NEmpty`「没有可整理的文件」（非报错态）

### 6.4 加载态（执行中）

- `NProgress` 进度（`progress` 事件 current/total）+ 当前文件名
- **[取消]** 按钮（`lumin:task:cancel`）→ `CANCELLED`，已移动部分保留

### 6.5 结果态

- 汇总 `成功 n 项 · 失败 m 项`；失败表（文件名 + 中文原因）
- **[撤销上次整理]**（`hasJournal=true` 时可用，走 `undo` 任务，同进度/取消）
- **[打开桌面]**（壳 `revealPath`）

### 6.6 报错态

- `role="alert"`：`DESK_*` 中文文案 + 详情（`detail`）+ **[重试]**（`isRetryable`）

## 7. 文件表

| 文件                        | 职责                                                                                                                                                                                       |
| --------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `src/manifest.ts`           | 工具清单                                                                                                                                                                                   |
| `src/schema.ts`             | 全通道 zod + 常量（`MAX_ENTRIES`、预设规则表）                                                                                                                                             |
| `src/errors.ts`             | `DESK_*` 错误码 + `errnoCode`/`toolError`                                                                                                                                                  |
| `src/rules.ts`              | 规则引擎纯函数（排除判定 / classify / 日期分组 / planMoves）                                                                                                                               |
| `src/rules.test.ts`         | 规则引擎单测（≥80%）                                                                                                                                                                       |
| `src/node.ts`               | `registerMain`：六通道 + 可注入 deps                                                                                                                                                       |
| `src/node.test.ts`          | 通道行为单测（真实临时目录）                                                                                                                                                               |
| `src/renderer/client.ts`    | 类型化 invoke 封装                                                                                                                                                                         |
| `src/renderer/ToolView.vue` | 三态 UI + 预览表 + 规则编辑器                                                                                                                                                              |
| 壳注册                      | `tool-manifests.ts` 1 行、`tool-mains.ts` 1 行、`tools/desktop-tidy.vue` 薄页、`electron.vite.config.ts` 三端 alias、`AppSidebar iconMap` 加 `layout-grid`、`vitest.config.ts` 覆盖率 glob |

## 8. 验收断言

1. 扫描仅收根目录普通文件；`desktop.ini`/`.lnk`/点开头被排除且计数正确；超过 1,000 → `DESK_TOO_MANY`。
2. 类型模式：预设 7 类命中正确；自定义规则优先于预设；`includeOthers=false` 时未命中跳过；扩展名大小写不敏感。
3. 日期模式：年/年月分组正确（本地时区），与类型模式互斥。
4. 计划预览的 `target` 与实际落盘一致（含 `(1)` 冲突后缀）；目标目录自动创建。
5. execute 拒绝 `..`/绝对路径/分隔符注入（`DESK_INVALID_MOVE` 整批拒绝）；单条被占用失败不中断；取消后已移动部分保留。
6. undo 逆向恢复原名；桌面根已有同名时自动 `(1)`；全部成功后日志删除、`hasJournal=false`。
7. 三态齐备：空态主操作、执行进度可取消、`DESK_*` 中文文案 + 重试。
8. `pnpm gate` 全绿；规则引擎与通道单测 ≥80%；renderer chunk <200KB gzip。

## 9. R2 八类等价口径（smoke 附件）

| #   | 类别          | 本功能等价场景                                              | 预期                                         |
| --- | ------------- | ----------------------------------------------------------- | -------------------------------------------- |
| 1   | 中文/空格路径 | 桌面/文件名含中文空格（`C:\Users\张三\桌面\新建 文档.txt`） | 扫描与移动无损                               |
| 2   | 文件被占用    | 被独占打开的文件移动                                        | 该条 `DESK_MOVE_FAILED` 入失败表，整批继续   |
| 3   | 加密/无权限   | ACL 拒绝的文件                                              | 同上（errno EACCES/EPERM）                   |
| 4   | 超大/超多     | 条目 >1,000                                                 | `DESK_TOO_MANY`（数量口径，非体积）          |
| 5   | 任务取消      | 执行中取消                                                  | `CANCELLED`，已移动部分保留、可 undo         |
| 6   | 并发溢出      | 连点确认                                                    | 执行中按钮禁用 + 队列并发上限兜底            |
| 7   | 磁盘满        | 目标写入 ENOSPC                                             | 该条失败入表，整批继续                       |
| 8   | 断电恢复      | 执行中强杀重启                                              | 日志已含成功项 → undo 可回滚；再次 scan 正常 |
