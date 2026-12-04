<!--
  @file 桌面整理工具页（spec/desktop-tidy.md §6 三态 + 预览表 + 规则编辑器）
  @author cuilanchao
  @date 2026-12-04
  @description 空态（扫描引导）→ 预览态（统计 + 多选表 + 确认）→ 执行进度（可取消）→
               结果态（汇总 + 撤销）；报错态 = DESK_* 中文文案 + 重试。样式仅 Tailwind + tokens
-->
<script setup lang="ts">
import { computed, onMounted, onUnmounted, ref } from 'vue'
import {
  NAlert,
  NButton,
  NDataTable,
  NEmpty,
  NForm,
  NFormItem,
  NInput,
  NPopconfirm,
  NProgress,
  NRadio,
  NRadioGroup,
  NSelect,
  NSwitch,
  NTag
} from 'naive-ui'
import type { DataTableColumns } from 'naive-ui'
import { FolderOpen, LayoutGrid, Plus, RefreshCw, RotateCcw, Trash2 } from '@lucide/vue'
import * as api from './client'
import {
  DEFAULT_OPTIONS,
  type MoveFailure,
  type MovePlan,
  type ScanEntry,
  type TidyOptions
} from '../schema'
import { isRetryable } from '../errors'

type Phase = 'idle' | 'scanning' | 'preview' | 'executing' | 'undoing' | 'result'

/** 页面状态机 */
const phase = ref<Phase>('idle')
/** 轻量提示（壳无 n-message-provider，按仓库惯例用行内 notice 文案） */
const notice = ref('')

/** 扫描结果（预览表数据源） */
const entries = ref<ScanEntry[]>([])
const excludedCount = ref(0)
const desktopPath = ref('')
/** 当前计划（confirm 后提交 execute） */
const moves = ref<MovePlan[]>([])
const skipped = ref(0)
/** 预览表勾选的行 key（文件名） */
const selectedKeys = ref<string[]>([])
/** 执行进度 */
const progress = ref({ current: 0, total: 0, file: '' })
/** 执行/撤销结果 */
const result = ref<{ kind: 'execute' | 'undo'; moved: number; failures: MoveFailure[] } | null>(
  null
)
/** 结构化错误（报错态） */
const error = ref<{ code: string; message: string; detail?: string } | null>(null)
/** 规则选项（未保存的编辑态） */
const options = ref<TidyOptions>({ ...DEFAULT_OPTIONS })
/** 是否存在可撤销日志 */
const hasJournal = ref(false)
/** 自定义规则编辑缓冲（显式 [保存规则] 落库） */
const ruleDraft = ref<Array<{ exts: string; target: string; enabled: boolean }>>([])

let currentTaskId: string | null = null
let unsubscribe: (() => void) | null = null
/** 当前任务种类（事件回调区分 execute/undo 结果语义） */
let lastKind: 'execute' | 'undo' = 'execute'

/** 是否在任务执行中（禁用防重入） */
const busy = computed(() => phase.value === 'executing' || phase.value === 'undoing')

/** 预览表行数据（含勾选态） */
const tableRows = computed(() =>
  moves.value.map((move) => ({
    key: move.name,
    name: move.name,
    folder: move.folder,
    target: move.target,
    size: entries.value.find((entry) => entry.name === move.name)?.size ?? 0,
    mtimeMs: entries.value.find((entry) => entry.name === move.name)?.mtimeMs ?? 0
  }))
)

const columns: DataTableColumns<(typeof tableRows.value)[number]> = [
  { type: 'selection', width: 40 },
  { title: '文件名', key: 'name', ellipsis: { tooltip: true } },
  {
    title: '大小',
    key: 'size',
    width: 96,
    render: (row) => formatSize(row.size)
  },
  {
    title: '修改时间',
    key: 'mtimeMs',
    width: 160,
    render: (row) => formatDate(row.mtimeMs)
  },
  { title: '→ 目标', key: 'target', ellipsis: { tooltip: true } }
]

/** 格式化体积 */
function formatSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / 1024 / 1024).toFixed(1)} MB`
  return `${(bytes / 1024 / 1024 / 1024).toFixed(2)} GB`
}

/** 格式化时间 */
function formatDate(ms: number): string {
  const d = new Date(ms)
  const pad = (n: number) => String(n).padStart(2, '0')
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`
}

/** 设置错误（报错态） */
function setError(err: unknown): void {
  const e = err as { code?: string; message?: string; detail?: string }
  error.value = {
    code: e.code ?? 'UNKNOWN',
    message: e.message ?? '操作失败',
    detail: e.detail
  }
}

/** 早到事件缓冲（先订阅后提交，小任务可能瞬间完成——参照 use-task 模式） */
let pendingEvents: Array<Record<string, unknown>> = []

/** 订阅任务事件（进度 + 终态；先订阅再提交，replay 早到事件） */
function subscribe(taskId: string, kind: 'execute' | 'undo'): void {
  currentTaskId = taskId
  lastKind = kind
  for (const event of pendingEvents.splice(0)) {
    if (event.taskId === taskId) handleTaskEvent(event, kind)
  }
}

/** 处理单条任务事件 */
function handleTaskEvent(event: Record<string, unknown>, kind: 'execute' | 'undo'): void {
  if (event.taskId !== currentTaskId) return
  if (event.kind === 'progress') {
    progress.value = {
      current: Number(event.current ?? 0),
      total: Number(event.total ?? 0),
      file: String(event.message ?? '')
    }
    return
  }
  if (event.kind === 'log') return
  // 终态：done / error
  cleanupTask()
  if (event.kind === 'done') {
    const data = event.result as { moved?: unknown[]; failures?: MoveFailure[] } | undefined
    result.value = {
      kind,
      moved: Array.isArray(data?.moved) ? data.moved.length : 0,
      failures: data?.failures ?? []
    }
    phase.value = 'result'
    void refreshJournalState()
    return
  }
  const err = (event.error ?? {}) as { code?: string; message?: string; detail?: string }
  if (err.code === 'CANCELLED') {
    // 取消 → 回预览态，已移动部分保留（可重新扫描/撤销）
    notice.value = '已取消，已移动部分保留'
    phase.value = 'preview'
    void refreshJournalState()
    return
  }
  error.value = {
    code: err.code ?? 'UNKNOWN',
    message: err.message ?? '任务失败',
    detail: err.detail
  }
  phase.value = 'preview'
}

/** 退订并复位任务态 */
function cleanupTask(): void {
  currentTaskId = null
  pendingEvents = []
}

/** 刷新 hasJournal（撤销按钮可用性） */
async function refreshJournalState(): Promise<void> {
  try {
    const conf = await api.config()
    hasJournal.value = conf.hasJournal
    options.value = {
      mode: conf.mode,
      dateGranularity: conf.dateGranularity,
      includeOthers: conf.includeOthers,
      customRules: conf.customRules
    }
    ruleDraft.value = conf.customRules.map((rule) => ({
      exts: rule.exts.join(', '),
      target: rule.target,
      enabled: rule.enabled
    }))
  } catch {
    // 配置读取失败不阻塞主流程（下次进入重试）
  }
}

/** 报错态重试（清错误后重新扫描） */
function retryScan(): void {
  error.value = null
  void runScan()
}

/** 扫描 + 生成计划（空态主操作与重新扫描共用） */
async function runScan(): Promise<void> {
  error.value = null
  result.value = null
  notice.value = ''
  phase.value = 'scanning'
  try {
    const scanResult = await api.scan()
    entries.value = scanResult.entries
    excludedCount.value = scanResult.excluded
    desktopPath.value = scanResult.desktop
    const planResult = await api.plan({ entries: scanResult.entries, options: options.value })
    moves.value = planResult.moves
    skipped.value = planResult.skipped
    selectedKeys.value = planResult.moves.map((move) => move.name)
    phase.value = 'preview'
  } catch (err) {
    setError(err)
    phase.value = 'idle'
  }
}

/** 选项变更 → 重新生成计划（预览态） */
async function replan(): Promise<void> {
  if (phase.value !== 'preview' || entries.value.length === 0) return
  try {
    const planResult = await api.plan({ entries: entries.value, options: options.value })
    moves.value = planResult.moves
    skipped.value = planResult.skipped
    selectedKeys.value = planResult.moves.map((move) => move.name)
    error.value = null
  } catch (err) {
    setError(err)
  }
}

/** 模式/粒度/其他 开关变更 → 保存 + 重排 */
async function onOptionChange(): Promise<void> {
  try {
    await api.setConfig(options.value)
  } catch (err) {
    setError(err)
    return
  }
  await replan()
}

/** 保存自定义规则（显式落库） */
async function saveRules(): Promise<void> {
  const customRules = ruleDraft.value
    .map((row) => ({
      exts: row.exts
        .split(/[,，\s]+/)
        .map((ext) => ext.replace(/^\./, '').toLowerCase())
        .filter((ext) => ext.length > 0),
      target: row.target.trim(),
      enabled: row.enabled
    }))
    .filter((rule) => rule.exts.length > 0 && rule.target.length > 0)
  try {
    options.value = { ...options.value, customRules }
    await api.setConfig(options.value)
    notice.value = '规则已保存'
    await replan()
  } catch (err) {
    setError(err)
  }
}

/** 确认整理（提交 execute 任务；先订阅后提交防丢终态事件） */
async function confirmExecute(): Promise<void> {
  const selected = moves.value.filter((move) => selectedKeys.value.includes(move.name))
  if (selected.length === 0) {
    notice.value = '请先勾选要整理的文件'
    return
  }
  error.value = null
  result.value = null
  notice.value = ''
  pendingEvents = []
  phase.value = 'executing'
  progress.value = { current: 0, total: selected.length, file: '' }
  try {
    const { taskId } = await api.execute(selected)
    subscribe(taskId, 'execute')
  } catch (err) {
    phase.value = 'preview'
    setError(err)
  }
}

/** 撤销上次整理（先订阅后提交） */
async function startUndo(): Promise<void> {
  error.value = null
  result.value = null
  pendingEvents = []
  phase.value = 'undoing'
  progress.value = { current: 0, total: 0, file: '' }
  try {
    const { taskId } = await api.undo()
    subscribe(taskId, 'undo')
  } catch (err) {
    phase.value = 'preview'
    setError(err)
  }
}

/** 取消当前任务 */
async function cancelTask(): Promise<void> {
  if (currentTaskId === null) return
  try {
    await api.cancel(currentTaskId)
  } catch {
    // 取消失败 → 任务自然终止后由事件收尾
  }
}

/** 打开桌面 */
async function openDesktop(): Promise<void> {
  if (desktopPath.value === '') return
  try {
    await api.revealPath(desktopPath.value)
  } catch (err) {
    setError(err)
  }
}

/** 打开目标文件夹（结果态定位） */
async function openFolder(relative: string): Promise<void> {
  if (desktopPath.value === '') return
  try {
    await api.revealPath(`${desktopPath.value}/${relative}`)
  } catch (err) {
    setError(err)
  }
}

/** 进度百分比 */
const progressPercent = computed(() => {
  const { current, total } = progress.value
  if (total === 0) return 0
  return Math.min(100, Math.round((current / total) * 100))
})

onMounted(async () => {
  // 常驻订阅：事件先入缓冲，submit拿到 taskId 后 replay（先订阅后提交，防瞬间完成丢终态）
  unsubscribe = api.onTaskEvent((event) => {
    if (currentTaskId === null) {
      pendingEvents.push(event as Record<string, unknown>)
      return
    }
    handleTaskEvent(event as Record<string, unknown>, lastKind)
  })
  await refreshJournalState()
})

onUnmounted(() => {
  unsubscribe?.()
  unsubscribe = null
})
</script>

<template>
  <section class="flex h-full flex-col gap-4 p-6">
    <!-- 标题 -->
    <header class="flex items-center justify-between">
      <div class="flex items-center gap-2">
        <LayoutGrid :size="22" aria-hidden="true" />
        <h1 class="text-lg font-semibold">桌面整理</h1>
        <NTag size="small" :bordered="false">仅移动 · 可撤销</NTag>
      </div>
      <NButton size="small" quaternary :disabled="desktopPath === ''" @click="openDesktop">
        <template #icon>
          <FolderOpen :size="14" aria-hidden="true" />
        </template>
        打开桌面
      </NButton>
    </header>

    <!-- 报错态 -->
    <NAlert v-if="error" type="error" role="alert" :title="`${error.code}：${error.message}`">
      <div class="flex flex-col gap-2">
        <p v-if="error.detail" class="text-xs opacity-80">{{ error.detail }}</p>
        <div>
          <NButton
            v-if="isRetryable(error.code)"
            size="small"
            type="primary"
            @click="retryScan"
          >
            重试
          </NButton>
        </div>
      </div>
    </NAlert>

    <!-- 选项区（常驻） -->
    <NForm
      label-placement="left"
      label-width="auto"
      class="shrink-0 rounded-md border border-[var(--lumin-border)] p-3"
      :show-require-mark="false"
    >
      <div class="flex flex-wrap items-center gap-4">
        <NFormItem label="整理模式" class="mb-0">
          <NRadioGroup
            :value="options.mode"
            :disabled="busy"
            @update:value="
              (v: 'type' | 'date') => {
                options.mode = v
                void onOptionChange()
              }
            "
          >
            <NRadio value="type">按类型</NRadio>
            <NRadio value="date">按日期</NRadio>
          </NRadioGroup>
        </NFormItem>
        <NFormItem v-if="options.mode === 'date'" label="日期粒度" class="mb-0">
          <NSelect
            :value="options.dateGranularity"
            :disabled="busy"
            :options="[
              { label: '按月（2026/09）', value: 'month' },
              { label: '按年（2026）', value: 'year' }
            ]"
            class="w-44"
            @update:value="
              (v: 'year' | 'month') => {
                options.dateGranularity = v
                void onOptionChange()
              }
            "
          />
        </NFormItem>
        <NFormItem v-if="options.mode === 'type'" label="包含「其他」" class="mb-0">
          <NSwitch
            :value="options.includeOthers"
            :disabled="busy"
            @update:value="
              (v: boolean) => {
                options.includeOthers = v
                void onOptionChange()
              }
            "
          />
        </NFormItem>
        <div class="ml-auto flex items-center gap-2">
          <NButton size="small" :loading="phase === 'scanning'" :disabled="busy" @click="runScan">
            <template #icon>
              <RefreshCw :size="14" aria-hidden="true" />
            </template>
            {{ phase === 'idle' ? '扫描桌面' : '重新扫描' }}
          </NButton>
        </div>
      </div>

      <!-- 自定义规则编辑器（type 模式） -->
      <div v-if="options.mode === 'type'" class="mt-3 border-t border-[var(--lumin-border)] pt-3">
        <div class="mb-2 flex items-center justify-between">
          <span class="text-xs text-[var(--lumin-text-secondary)]">
            自定义规则（优先于预设类型，扩展名用逗号分隔，如 pdf, doc → 合同）
          </span>
          <div class="flex gap-2">
            <NButton
              size="tiny"
              :disabled="busy"
              @click="ruleDraft.push({ exts: '', target: '', enabled: true })"
            >
              <template #icon>
                <Plus :size="12" aria-hidden="true" />
              </template>
              添加规则
            </NButton>
            <NButton size="tiny" type="primary" :disabled="busy" @click="saveRules">
              保存规则
            </NButton>
          </div>
        </div>
        <div v-if="ruleDraft.length === 0" class="text-xs text-[var(--lumin-text-tertiary)]">
          暂无自定义规则（使用内置：文档 / 图片 / 视频 / 音频 / 压缩包 / 代码 / 其他）
        </div>
        <div v-for="(row, index) in ruleDraft" :key="index" class="mb-1 flex items-center gap-2">
          <NInput
            v-model:value="row.exts"
            size="small"
            placeholder="扩展名，逗号分隔"
            class="w-56"
            :disabled="busy"
          />
          <span aria-hidden="true">→</span>
          <NInput
            v-model:value="row.target"
            size="small"
            placeholder="目标文件夹"
            class="w-40"
            :disabled="busy"
          />
          <NSwitch v-model:value="row.enabled" size="small" :disabled="busy" />
          <NButton
            size="tiny"
            quaternary
            :disabled="busy"
            aria-label="删除该规则"
            @click="ruleDraft.splice(index, 1)"
          >
            <template #icon>
              <Trash2 :size="12" aria-hidden="true" />
            </template>
          </NButton>
        </div>
      </div>
    </NForm>

    <!-- 空态 -->
    <div v-if="phase === 'idle'" class="flex flex-1 flex-col items-center justify-center gap-3">
      <NEmpty
        description="按类型 / 日期把桌面根目录的散落文件归类到子文件夹 · 仅移动不删除 · 执行前预览确认 · 随时可撤销"
      >
        <template #extra>
          <div class="flex flex-col items-center gap-1">
            <p class="text-sm font-medium">整理你的桌面</p>
            <NButton type="primary" @click="runScan">扫描桌面</NButton>
          </div>
        </template>
      </NEmpty>
    </div>

    <!-- 加载态（扫描中，无既有预览） -->
    <div
      v-else-if="phase === 'scanning' && moves.length === 0"
      class="flex flex-1 items-center justify-center"
    >
      <NButton :loading="true" quaternary>正在扫描桌面…</NButton>
    </div>

    <!-- 预览态 -->
    <div
      v-else-if="phase === 'preview' || phase === 'executing' || phase === 'undoing'"
      class="flex min-h-0 flex-1 flex-col gap-3"
    >
      <!-- 统计条 -->
      <div class="flex flex-wrap items-center gap-3 text-sm">
        <span>
          共 <b>{{ tableRows.length }}</b> 项可整理
        </span>
        <span v-if="notice" class="text-[var(--lumin-color-primary)]" role="status">
          {{ notice }}
        </span>
        <span v-if="excludedCount > 0" class="text-[var(--lumin-text-secondary)]">
          已排除 {{ excludedCount }} 个系统/快捷方式文件
        </span>
        <span v-if="skipped > 0" class="text-[var(--lumin-text-secondary)]">
          跳过 {{ skipped }} 个未分类
        </span>
        <span class="ml-auto text-xs text-[var(--lumin-text-tertiary)]">
          勾选后确认执行，目标目录自动创建
        </span>
      </div>

      <!-- 空计划（非报错） -->
      <div v-if="moves.length === 0" class="flex flex-1 items-center justify-center">
        <NEmpty description="没有可整理的文件" />
      </div>

      <!-- 执行进度 -->
      <div
        v-else-if="busy"
        class="flex flex-col gap-2 rounded-md border border-[var(--lumin-border)] p-4"
      >
        <div class="flex items-center justify-between text-sm">
          <span>
            {{ phase === 'undoing' ? '正在撤销…' : '正在整理…' }}
            {{ progress.file }}
          </span>
          <span>{{ progress.current }} / {{ progress.total }}</span>
        </div>
        <NProgress
          type="line"
          :percentage="progressPercent"
          indicator-placement="inside"
          processing
        />
        <div class="flex justify-end">
          <NButton size="small" @click="cancelTask">取消</NButton>
        </div>
      </div>

      <!-- 预览表 + 操作 -->
      <template v-else-if="moves.length > 0">
        <NDataTable
          v-model:checked-row-keys="selectedKeys"
          :columns="columns"
          :data="tableRows"
          :max-height="360"
          size="small"
          :row-key="(row) => row.key"
        />
        <div class="flex items-center gap-2">
          <span class="text-sm text-[var(--lumin-text-secondary)]">
            已选 {{ selectedKeys.length }} / {{ tableRows.length }} 项
          </span>
          <div class="ml-auto flex gap-2">
            <NButton size="small" :disabled="busy" @click="runScan">重新扫描</NButton>
            <NPopconfirm
              positive-text="确认整理"
              negative-text="取消"
              @positive-click="confirmExecute"
            >
              <template #trigger>
                <NButton type="primary" :disabled="busy || selectedKeys.length === 0">
                  确认整理（{{ selectedKeys.length }}）
                </NButton>
              </template>
              文件将被移动到子文件夹，可随时撤销
            </NPopconfirm>
          </div>
        </div>
      </template>
    </div>

    <!-- 结果态（execute/undo 完成） -->
    <div v-else-if="phase === 'result' && result" class="flex min-h-0 flex-1 flex-col gap-3">
      <NAlert
        :type="result.failures.length > 0 ? 'warning' : 'success'"
        :title="
          result.kind === 'undo'
            ? `撤销完成：恢复 ${result.moved} 项`
            : `整理完成：移动 ${result.moved} 项`
        "
      >
        <div v-if="result.failures.length > 0" class="flex flex-col gap-1">
          <p>失败 {{ result.failures.length }} 项：</p>
          <ul class="list-inside list-disc text-xs">
            <li v-for="failure in result.failures" :key="failure.name">
              {{ failure.name }} — {{ failure.message }}
            </li>
          </ul>
        </div>
      </NAlert>
      <div class="flex gap-2">
        <NButton size="small" @click="runScan">重新扫描</NButton>
        <NButton v-if="result.kind === 'execute' && hasJournal" size="small" @click="startUndo">
          <template #icon>
            <RotateCcw :size="14" aria-hidden="true" />
          </template>
          撤销上次整理
        </NButton>
        <NButton v-if="result.kind === 'undo'" size="small" @click="openDesktop">
          <template #icon>
            <FolderOpen :size="14" aria-hidden="true" />
          </template>
          打开桌面
        </NButton>
      </div>
      <!-- 失败明细定位 -->
      <div v-if="result.failures.length > 0" class="flex flex-wrap gap-2">
        <NButton
          v-for="failure in result.failures"
          :key="failure.name"
          size="tiny"
          quaternary
          @click="openFolder(failure.name)"
        >
          定位 {{ failure.name }}
        </NButton>
      </div>
    </div>

    <!-- 兜底（扫描后无计划等） -->
    <div v-else class="flex flex-1 items-center justify-center">
      <NEmpty description="没有可整理的文件">
        <template #extra>
          <NButton size="small" @click="runScan">重新扫描</NButton>
        </template>
      </NEmpty>
    </div>
  </section>
</template>
