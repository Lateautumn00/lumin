# 桌面整理（desktop-tidy）R2 冒烟记录

> 里程碑：M88（2026-12-04）· 工具 id `desktop-tidy` · 规格：`docs/spec/desktop-tidy.md`（字段级清单，验收附件，§9 为 R2 等价口径定稿）
> 记录环境：Windows 11 (win32-x64) · Electron 45.3.1 · Node 24 · pnpm 12 · 本机真实磁盘（`%TEMP%` ASCII 目录名 + 中文/空格文件名）

## 1. 自动化结果

| 命令                                          | 结果                                                                                                                                                           |
| --------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `pnpm vitest run packages/tools/desktop-tidy` | **75 passed**（rules 19 / node 42 / errors 6 / client 8）                                                                                                      |
| `pnpm coverage`                               | 全仓门禁通过（statements 94.58% / branches 87.73%）；`packages/tools/desktop-tidy/src/**/*.ts` 四项均 ≥80%                                                     |
| `pnpm gate`                                   | lint → typecheck → test → audit:high（0 high/critical）→ boundary 全绿                                                                                         |
| `pnpm build`                                  | 通过；renderer chunk `desktop-tidy-*.js` raw 161,467 B / **gzip 46,788 B**（<200KB gzip 基线，无独占依赖增量：naive-ui / @lucide/vue / zod 均复用共享 vendor） |
| `pnpm --filter @lumin/desktop test:e2e -- desktop-tidy-smoke.spec.ts` | **3 passed**（真实 Electron + Playwright；`app.setPath('desktop', tmp)` 隔离，不触真实桌面）：①空态→扫描→类型整理→落盘→撤销恢复全链路（含中文空格名与 `.lnk`/`desktop.ini` 排除断言）②日期模式 replan + 自定义规则优先于预设（含设置恢复不留残留）③TOO_MANY 报错态 + execute task 事件 `DESK_INVALID_MOVE` + config 往返 |

### 1.1 自测发现并修复的缺陷（e2e 抓出，单测盲区）

1. **`useMessage()` 缺 provider**：壳无 `<n-message-provider>`，ToolView 挂载即抛 `useMessage is null` → 页面全白。改为仓库惯例的行内 `notice` 文案（对齐 file-scanner useTask 模式）。
2. **Vue reactive Proxy 过不了 Electron IPC 结构化克隆**：`plan`/`set-config` 直接传 `options.value`（ref Proxy）→ `DataCloneError: An object could not be cloned`，扫描后无预览。client.ts 增加 `plain()`（JSON 深拷贝）统一收口带 payload 的 invoke。单测直调 handler 不经 IPC 序列化，故未暴露。
3. **`NAlert` 未 import**：报错态/结果态的 `title` 提示被渲染成无样式自定义元素 `<nalert>`（零尺寸、文案不可见），Playwright 判 hidden 才暴露。补 import 后报错态与结果态提示正常可见。
4. **模板多语句 `@click` 被 Prettier 拆行**导致 Vue 模板表达式解析失败（报 `Unexpected token`）→ 抽 `retryScan()` 方法。

## 2. R2 八类异常逐条（spec §9 等价口径）

| #   | 场景          | 等价场景与实测                                                                                                                                                  | 结论                                                                                                                                  |
| --- | ------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------- |
| 1   | 中文/空格路径 | 单测临时桌面目录名即 `桌面`（中文），文件 `报告.pdf`/`a.png` 全链路 scan → plan → execute → undo；PowerShell 实测中文目录 `rename` 同系统调用                   | ✅ 扫描与移动无损，undo 恢复原名                                                                                                      |
| 2   | 文件被占用    | PowerShell `[IO.File]::Open($f, Open, ReadWrite, None)` 独占锁 `a.txt` 后 `fs.rename`（与 `node.ts` 同一系统调用）                                              | ✅ 实测 `RENAME_ERR EBUSY` → 工具侧归 `DESK_MOVE_FAILED` 入失败表、整批继续（单测「单条失败不中断整批」同路径）；释放锁后 `RENAME_OK` |
| 3   | 加密/无权限   | ACL 拒绝场景经单测注入 `rename` 抛无 errno Error / 非 Error 覆盖（`message` 分别取 `Error.message` / 回退「移动失败」）；errno EPERM/EACCES 走 `errnoCode` 透传 | ✅ 该条失败入表，整批继续，不静默丢数据                                                                                               |
| 4   | 超大/超多     | 条目 >1,000（单测造 1,001 个文件）                                                                                                                              | ✅ `DESK_TOO_MANY`，数量口径非体积（移动为 rename 元数据操作，与体积无关）                                                            |
| 5   | 任务取消      | 单测：预置 `AbortSignal` 提交 execute / undo                                                                                                                    | ✅ 终态停在已移动部分，剩余保留；`config.hasJournal=true` 可 undo 回滚；UI [取消] 走 `lumin:task:cancel` → `CANCELLED` 提示「已取消」 |
| 6   | 并发溢出      | 连点确认由 UI `busy` 计算属性禁用执行/撤销按钮防重入；队列 `maxPending=100` → `QUEUE_FULL` 属壳 `task-queue` 通用口径（壳单测覆盖）                             | ✅ 双层兜底；本工具单任务毫秒级，如实记录无法自然溢出                                                                                 |
| 7   | 磁盘满        | 等价：`writeFile` 写撤销日志抛 `Error('disk full')`（单测）→ 结构化 `DESK_MOVE_FAILED` / `DESK_UNDO_FAILED` + detail 透传；移动阶段 ENOSPC 同走失败入表         | ✅ 失败不中断、已移动项保留，错误态可重试                                                                                             |
| 8   | 断电恢复      | 等价：执行成功项先写 `userData/desktop-tidy/last-run.json` 再返回；单测模拟「日志在、任务中断」后 undo 逆向恢复；日志损坏/形状不符 → 按无日志处理               | ✅ 强杀重启后 `config.hasJournal=true` → undo 可回滚；再次 scan 正常；坏日志不崩溃                                                    |

## 3. 验收断言核对（spec §8）

1. ✅ 扫描仅收根目录 `isFile()`；`desktop.ini`/`.lnk`/点开头排除且 `excluded` 计数；>1,000 → `DESK_TOO_MANY`（单测 7 例）。
2. ✅ 类型模式：预设 6 组 + 其他共 7 类命中；自定义 > 预设 > 其他；`includeOthers=false` 跳过计 `skipped`；扩展名大小写不敏感（rules 单测 19 例）。
3. ✅ 日期模式 `2026` / `2026/09` 本地时区分组，与类型模式互斥（`mode` 单选）。
4. ✅ 预览 `target` 与落盘一致（含计划期与执行期双重 `(1)` 冲突后缀）；目标目录 `mkdir recursive` 自动创建。
5. ✅ execute 入参 zod `refine` 拒 `..`/绝对路径/分隔符注入（`DESK_INVALID_MOVE` 整批拒绝 5 例）；单条失败不中断；取消保留已移动部分。
6. ✅ undo 逆向恢复；桌面根同名自动 `(1)` 不覆盖；全部成功删日志 → `hasJournal=false`；部分失败保留剩余项日志。
7. ✅ 三态：空态（扫描引导 + 主操作）、执行进度（`NProgress` + [取消]）、报错态（`DESK_*` 中文 + detail + `isRetryable` 重试）。
8. ✅ `pnpm gate` 全绿；chunk gzip 46.8KB < 200KB。

## 4. 关键实现核对

- **通道**：6 个 `desktop-tidy:scan|plan|execute|undo|config|set-config`；execute/undo 走任务三段式，其余 sync。
- **安全**：execute 前 zod `movePairSchema` refine（name 禁 `\/:*?"<>|`，target 禁开头 `/`、含 `:`、空段、`.`、`..`）；只移动不删除；日志供撤销。
- **设置命名空间**：`tools.desktop-tidy.*`（`options` 单键存 4 选项），存量非法值回落 `DEFAULT_OPTIONS`。
- **排除项**：`.lnk` 不整理（调研推荐③）、不做隐藏属性位检测（spec §2）。
- **零新增依赖**：仅 `node:fs/promises` + 既有 `@lumin/shared`/`zod`/`naive-ui`/`@lucide/vue`。

## 5. 人工复核（开发机）

- 侧边栏「文件」分类出现「桌面整理」（icon `layout-grid`），点击进入空态引导。
- 真实桌面执行一次类型模式整理：预览表勾选 → 确认 → 进度 → 结果汇总 → [撤销] 全部恢复原名、空目录清理。
