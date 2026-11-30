# Lumin 新功能调研方案 — 文件/文件夹占用解除（file-unlocker）

> **状态：已立项（Q85，2026-11-30 用户拍板「按 L1+L2 立项」，动作集与范围以 plan.md §1 Q85 为准）；Spike 已完成（见 §9）。** 归属与字段级清单待定稿；FFI 承载已由 Spike 定为 koffi。
> 编制：2026-11-30。触发：用户问询「现有功能中有没有解除文件/文件夹被占用的功能」——盘点结论为**无**（仅有各工具的占用*检测+报错*，如 `PT_PDF_LOCKED` / `MD_LOCKED` / `OCR_FILE_LOCKED` / `FR_RENAME_FAILED`，以及 dev-toolbox 的*端口*占用结束进程，均不解除文件句柄）。

---

## 1. 调研目标

1. 确定 Windows 上「谁占用了这个文件/文件夹」的**可靠检测方案**（Electron 主进程可用、零/低新增依赖）。
2. 确定「解除占用」的**可行动作集**及其风险边界（哪些能安全做、哪些不该做）。
3. 给出技术路线对比、Spike 验证清单、里程碑与待拍板问题。

---

## 2. 现状盘点（已有 vs 缺口）

| 已有 | 位置 | 局限 |
| --- | --- | --- |
| 占用检测 → 结构化报错 | `packages/node-kit/src/precheck.ts`（`classifyPrecheckError`：EBUSY/EPERM/EACCES → `locked`），各工具错误码 `*_LOCKED` | 只知道「被占用」，不知道**谁**占用，更不解除 |
| 端口占用查询 + 结束进程 | `packages/tools/dev-toolbox`（netstat/tasklist/taskkill，经 `node-kit runProcess` 数组传参） | 针对端口/PID，不针对文件句柄 |
| 删除类工具走回收站 | `fs-cleaner` 经壳层 `trashPaths` | 被占用时直接失败，无解锁 |

**缺口**：① 识别占用进程；② 提供解除动作。`plan.md` 决策总表、`future-roadmap.md` 均无该需求登记。

---

## 3. 技术调研：检测「谁占用」

### 3.1 候选方案对比

| 方案 | 原理 | 依赖 | 优点 | 缺点/风险 |
| --- | --- | --- | --- | --- |
| **A. Restart Manager API**（`rstrtmgr.dll`） | `RmStartSession` → `RmRegisterResources`（文件路径）→ `RmGetList` 返回占用进程列表（PID/应用名/类型） | 零新增（系统 DLL，经 FFI 或 PowerShell P/Invoke 调用） | **微软官方**，正是 Windows「文件正在使用」对话框与 PowerToys File Locksmith 的底层；免管理员权限即可查询；返回结构化进程信息 | 需验证**目录**注册支持与遍历语义；个别内核态/映射句柄可能不报 |
| **B. 句柄枚举**（`NtQuerySystemInformation(SystemHandleInformation)` + `NtQueryObject`） | 遍历全系统句柄，匹配文件/目录名 | 零新增（FFI 调 ntdll） | 能看到**目录句柄**与更底层细节（Sysinternals Handle 同源思路） | 实现复杂、需逐进程 `OpenProcess`（部分进程要提权）、跨进程权限失败需容忍；数据量大需分页处理 |
| **C. Sysinternals `handle.exe`** | 外部二进制，`handle -p <path>` 输出解析 | 走 `scripts/fetch-binaries.mjs` 固定 URL + SHA256（AGENTS §3/§10 惯例） | 实现最省事、结果准 | ① **再分发许可需核实**（Sysinternals 许可对随应用打包有限制，可能一票否决）；② 英文输出解析脆弱；③ 多一个 ~1MB 二进制 |
| **D. PowerShell 子进程**（`Add-Type` 内联 C# P/Invoke Restart Manager） | 每次 spawn powershell 执行一段 C# | 零新增 | 零依赖、隔离性好 | 每次冷启动 ~1–2s、`Add-Type` 编译开销；**不如直接 FFI**，仅作降级备选 |
| **E. npm 现成库**（如 `lockhound`、`@tripoloski/find-process` 等） | 封装上述 A/C | 新增第三方依赖 | 快 | 与项目「新增依赖须 PR 说明 + `npm view` 钉版复核」流程有摩擦；多数捆绑 handle.exe（回到 C 的许可问题）；需逐个审计质量 |

### 3.2 初步倾向（待 Spike 证实）

- **主路线 A（Restart Manager）**：官方、免提权、语义正确。FFI 承载方式在 **koffi**（MIT、预编译、无 node-gyp；Electron x64 有 prebuild 兼容记录）与 **PowerShell P/Invoke**（零依赖但慢）之间二选一，Spike 实测后定。
- **备选 B**：若 A 对**目录**支持不满足需求（见 Spike #2），补 B 枚举目录句柄。
- **不采用 C/E** 作为默认（许可与依赖审计成本），仅在 A/B 均被证伪时重新评估。

### 3.3 Spike 验证清单（先做，成本半天内）

1. **koffi 调 `rstrtmgr.dll` 在 electron-vite 主进程可加载**：`RmStartSession/RmRegisterResources/RmGetList/RmEndSession` 四调用闭环，返回 PID/应用名/类型；记录单次查询耗时。
2. **目录语义**：对「被某进程打开句柄的**文件夹**」注册查询，是否返回占用进程；对文件夹内深层文件的占用是否需逐文件注册（决定 UI 是「选文件夹自动递归注册 N 个文件」还是「直接注册目录」，以及 N 的上限）。
3. **覆盖场景矩阵**：独占打开（`FileShare.None`）、共享读、内存映射、本应用自身句柄、系统进程句柄——各自是否被 RmGetList 报出。
4. **提权边界**：普通权限下查询系统进程占用是否成功；结束进程动作（复用 dev-toolbox `taskkill` 路径）失败时的错误结构。
5. **（若走 B）** `NtQuerySystemInformation` 分页遍历全句柄的耗时与失败容忍（拒绝访问进程计数不中断）。

---

## 4. 技术调研：「解除」动作集与风险分级

Windows 上**没有用户态 API 能安全地替别的进程关句柄**，所谓「解除」实际是下列动作的组合：

| 级别 | 动作 | 实现 | 风险 | 建议 |
| --- | --- | --- | --- | --- |
| **L1 展示与引导** | 显示占用进程（名/PID/路径），提供「结束该进程」「打开文件位置」「复制信息」 | 检测（A）+ 既有 `taskkill` 模式 | 低 | ✅ 必做 |
| **L2 结束进程** | 用户确认后结束占用进程（可先礼貌关闭：向窗口发 WM_CLOSE，超时再 `taskkill /T /F`） | 复用 dev-toolbox 的 `runProcess('taskkill', …)` 数组传参惯例 | 中（未保存数据丢失） | ✅ 做，**逐项确认 + 明示风险**；拒绝结束系统关键进程（PID≤0/自身/系统进程黑名单，参照 `DT_KILL_SELF_FORBIDDEN`） |
| **L3 延迟删除/改名** | 「重启后删除」（`MoveFileEx` + `MOVEFILE_DELAY_UNTIL_REBOOT`）/ 删除时先改名 | FFI 或 shell | 低（重启才生效） | ⭕ 可选，作为删除场景兜底 |
| **L4 强关其他进程句柄** | `NtDuplicateObject(DUPLICATE_CLOSE_SOURCE)` 跨进程关句柄 | FFI + `PROCESS_DUP_HANDLE` | **高**：易致目标进程崩溃/数据损坏、AV 误报、多数需提权 | ❌ **不建议做**（LockHunter 类工具的差异化能力，但违背本项目「安全基线不下调」） |
| **L5 内核驱动/服务** | LockHunter 式驱动 | 驱动签名/安装 | 极高 | ❌ 不做 |

> PowerToys File Locksmith 的做法即 L1+L2（识别 + 允许结束进程），可作为对标下限；LockHunter 的强关句柄为 L4，明确划出界外。

---

## 5. 形态与架构落位（草案，待拍板）

- **归属**：三选一 —— ① `file-scanner` 加「占用查询」页签（现 7 页签，文件类宿主，符合收敛趋势）；② 新工具包 `@lumin/tool-file-unlocker`（AGENTS §2.7：新包 + 清单 1 行）；③ 并入 `dev-toolbox`。**倾向 ①**，避免新包碎片化。
- **IPC 形态**：查询为短任务，单 `invoke`（zod 校验路径，≤5s 超时）；若递归注册大目录耗时不可控，再升三段式（`invoke` → `progress|done|error` → `cancel`），与 AGENTS §6 一致。
- **错误码**：`FU_*`（草案：`FU_PATH_INVALID` / `FU_QUERY_FAILED` / `FU_NOT_LOCKED` / `FU_KILL_FAILED` / `FU_KILL_FORBIDDEN`），随 spec 定稿。
- **边界**：只对本地固定盘路径生效；UNC/网络盘查询失败给明确文案；单次注册文件数上限（如 1,000，超出提示分批）；只读检测 + 用户显式确认才执行 L2。
- **安全**：仅主进程执行 FFI/子进程；路径经 zod 白名单校验；`runProcess` 数组传参禁 shell 拼接（node-kit 既有约定）；R2 八类中「文件被占用」用例反向复用（本工具以占用为*正向*场景）。
- **性能口径**：工具 chunk < 200KB gzip；若 koffi 为原生模块，按 R5 运行时资产口径单列（不进 chunk），并核实 electron-builder 打包（native `.node` 进 asar unpack）。

---

## 6. 依赖决策点（AGENTS §1/§11）

| 路线 | 依赖影响 | 门禁动作 |
| --- | --- | --- |
| koffi FFI | **新增第三方依赖**（MIT、精确钉版） | `npm view` 复核 → 登记 plan.md §1.1 锁定表 → PR 说明用途 → `pnpm audit` 无 high/critical |
| PowerShell P/Invoke | 零新增 | 仅性能与冷启动体验取舍 |
| handle.exe | 新增二进制（fetch-binaries URL+SHA256） | **先核实 Sysinternals 再分发许可**，不过则弃 |

---

## 7. 里程碑草案（拍板后按 R8 立项）

1. **Spike**：§3.3 五项验证，产出实测数据（耗时/覆盖率/目录语义）→ 定 FFI 承载（koffi vs PowerShell）。
2. **字段级功能清单**（AGENTS §11）：按钮集/输入项/错误分支/三态（空态=路径选择、加载态=查询中可取消、报错态=结构化码）。
3. **开发**：契约（schema/errors/client）→ 主进程 handler → renderer 页签 → 单测 ≥80%（核心：路径校验、RM 输出解析、进程结果归一）→ e2e（独占句柄 → 查出 PID → 结束进程 → 重试成功）。
4. **文档**：spec + smoke（R2 八类）+ CHANGELOG + README 中英文 + plan.md §1 决策总表登记。

---

## 8. 待用户拍板的问题

1. **功能是否立项**，以及**归属**（file-scanner 页签 / 新工具包 / dev-toolbox）。
2. **动作集范围**：仅 L1（识别+引导）？L1+L2（含结束进程）？是否要 L3（重启后删除）？——L4 强关句柄建议明确排除。
3. **依赖路线**：接受 koffi 新增依赖（性能优），还是坚持零依赖 PowerShell（慢 1–2s/次）？（以 Spike 实测数据为准）
4. Spike 是否现在执行（约半天，纯验证不写产品代码）。

---

---

## 9. Spike 实测结果（2026-11-30，临时目录 `Temp\lumin-spike-koffi`，不入库）

### 9.1 结论：koffi 路线**通过**，锁定为 FFI 承载

| 验证项 | 结果 |
| --- | --- |
| `npm view koffi` | **3.3.8 / MIT / unpackedSize 1,761,129 B（约 1.7MB）** |
| Node 主进程加载 + RM 四调用闭环 | ✅ 通过 |
| **Electron 45.3.1 主进程加载 koffi + RM 闭环** | ✅ `ELECTRON_SPIKE_PASS`（koffi 自带 prebuild，Electron x64 兼容，无需 node-gyp rebuild） |
| 检测精度 | ✅ 双外部进程锁定 → 精确返回 2 个已知 PID；本进程自锁也能检出（`dwAppType=1` 主窗口类型） |
| 耗时 | 首次查询 **~43–72ms**（含会话建立），复用会话 **~11ms**——远低于 5s 超时预算，**单 invoke 即可，无需三段式** |
| 对照组 | 未锁定文件 → `got=0`，无误报 |

### 9.2 关键发现（实现必读）

1. **`RM_PROCESS_INFO` 实测布局（双锁进程实验定死，与部分文档示意不符）**：`stride=668`；`dwProcessId@0(4)` + `ProcessStartTime@4(8)` + `strAppName@12(260 WCHAR=520B)` + `strServiceShortName(128B)` + `dwAppType@660(4)` + `bRestartable@664(4)`。解析必须按此偏移，按网上常见「name@0/pid@520」解析会得到乱码。
2. **目录不被 Restart Manager 支持**：`RmRegisterResources(目录路径)` 返回 0，但 `RmGetList` 一律 `rc=5 (ERROR_ACCESS_DENIED)`（有无内部锁、有无句柄均复现，4 组对照）。**文件夹场景必须自行递归枚举内部文件后逐个注册**（PowerToys File Locksmith 同做法），并设上限（建议 1,000 个文件，超出提示分批）。
3. `RmGetList` 返回 `ERROR_MORE_DATA(234)` 时需按 `pnProcInfoNeeded` 重分配缓冲二次调用（脚本已覆盖）。
4. `rebootReasons=16` 出现在持锁场景，按位读取即可，不影响查询。

### 9.3 Spike 对 Q85 的修订

- **FFI 承载锁定为 koffi@3.3.8**（备选 PowerShell P/Invoke 弃用：性能与结构体解析同样要写，且每次 1–2s 冷启动）。依赖登记与 `pnpm audit` 门禁在开发阶段执行。
- 目录场景「递归枚举 + 上限」写入字段级功能清单必含项。
- 单次查询 <100ms → 通道定为**短任务单 invoke**（AGENTS §6 三段式不触发）。

---

## 附录 A：关键参考

- [RmGetList 函数（Microsoft Learn）](https://learn.microsoft.com/zh-cn/windows/win32/api/restartmanager/nf-restartmanager-rmgetlist)
- [RmRegisterResources 函数（Microsoft Learn）](https://learn.microsoft.com/windows/win32/api/restartmanager/nf-restartmanager-rmregisterresources)
- [How do I find out which process has a file open? — The Old New Thing](https://devblogs.microsoft.com/oldnewthing/20120217-00/?p=8283)
- [PowerToys File Locksmith（官方，L1+L2 对标）](https://learn.microsoft.com/windows/powertoys/file-locksmith)
- [Sysinternals Handle](https://learn.microsoft.com/sysinternals/downloads/handle)（B/C 路线原理参考；再分发许可需另核）
- [koffi — dynamic C FFI for Node.js](https://koffi.dev/)（MIT，prebuild 含 Electron x64 兼容记录）
- 项目内既有基础：`packages/node-kit/src/precheck.ts`（占用分类）、`packages/tools/dev-toolbox/src/node.ts`（taskkill 数组传参）、`scripts/fetch-binaries.mjs`（外部二进制钉版惯例）
