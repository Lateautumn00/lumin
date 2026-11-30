<script setup lang="ts">
// 文件扫描 - 占用查询页签（M86 文件/文件夹占用查询与解除）
// 作者：cuilanchao · 修改时间：2026-11-30
// 三态强制（空引导 / 加载可取消 / 报错码 + 重试）、目录批量枚举查询、逐项确认结束进程、
// 结束后标记「已结束」并自动重查（spec §9）
import { computed, ref } from 'vue'
import { NButton, NEmpty, NPopconfirm, NSpin, NTag, NText } from 'naive-ui'
import { CircleAlert, Copy, FolderOpen, RotateCcw, Search, Square, X } from '@lucide/vue'
import { toStructuredError, type StructuredError } from '@lumin/shared'
import DropZone from '@lumin/ui/DropZone.vue'
import { killUnlock, queryUnlock } from '../../unlock/renderer/client'
import { isRetryable } from '../../unlock/errors'
import { appTypeLabel, displayProcessName } from '../../unlock/contract'
import type { QueryResult, RmProcess } from '../../unlock/schema'

/** 行级结束状态（成功标记「已结束」，失败行内错误 + 重试） */
interface RowState {
  status: 'killed' | 'failed'
  code?: string
  message?: string
}

const target = ref('')
const result = ref<QueryResult | null>(null)
const error = ref<StructuredError | null>(null)
const errorDetail = ref('')
const notice = ref('')
const phase = ref<'idle' | 'querying'>('idle')
const rowStates = ref<Record<number, RowState>>({})
const killingPid = ref<number | null>(null)

/** 查询令牌：取消/重发起后丢弃在途结果（同步 invoke 无法中断主进程枚举，取消 = 放弃本次结果） */
let querySeq = 0

const querying = computed(() => phase.value === 'querying')
const processes = computed(() => result.value?.processes ?? [])

/** 结果概览（扫描量 / 跳过 / 耗时） */
const summary = computed(() => {
  const current = result.value
  if (current === null) return ''
  const skipped = current.skipped > 0 ? ` · 跳过 ${current.skipped}` : ''
  return `扫描 ${current.scanned} 个文件${skipped} · 耗时 ${current.elapsedMs}ms`
})

function resetState(): void {
  result.value = null
  rowStates.value = {}
  error.value = null
  errorDetail.value = ''
  notice.value = ''
}

function setTarget(path: string): void {
  if (path === target.value) return
  target.value = path
  resetState()
}

function onDrop(payload: { file: File; path: string }): void {
  setTarget(payload.path)
}

async function pickFolder(): Promise<void> {
  const path = await window.lumin.pickDirectory('选择文件夹')
  if (path !== null && path !== '') setTarget(path)
}

function clearAll(): void {
  querySeq += 1
  phase.value = 'idle'
  target.value = ''
  resetState()
}

/** 查询占用（可传 keepMarks 保留 kill 后的行标记） */
async function runQuery(options: { keepMarks?: boolean } = {}): Promise<void> {
  if (target.value === '') return
  const token = ++querySeq
  phase.value = 'querying'
  error.value = null
  errorDetail.value = ''
  notice.value = ''
  if (!options.keepMarks) rowStates.value = {}
  try {
    const outcome = await queryUnlock({ path: target.value })
    if (token !== querySeq) return
    result.value = outcome
  } catch (err) {
    if (token !== querySeq) return
    const structured = toStructuredError(err)
    error.value = structured
    errorDetail.value = structured.detail ?? ''
    result.value = null
  } finally {
    if (token === querySeq) phase.value = 'idle'
  }
}

function cancelQuery(): void {
  querySeq += 1
  phase.value = 'idle'
  notice.value = '已取消查询'
}

function retryQuery(): void {
  void runQuery()
}

/** 结束进程（逐项确认后调用；成功标记 + 自动重查，失败行内错误 + 重试） */
async function doKill(process: RmProcess): Promise<void> {
  if (killingPid.value !== null) return
  killingPid.value = process.pid
  try {
    await killUnlock({ pid: process.pid })
    rowStates.value = { ...rowStates.value, [process.pid]: { status: 'killed' } }
    notice.value = `已结束「${displayProcessName(process)}」（PID ${process.pid}），正在重新查询`
    await runQuery({ keepMarks: true })
  } catch (err) {
    const structured = toStructuredError(err)
    rowStates.value = {
      ...rowStates.value,
      [process.pid]: {
        status: 'failed',
        code: structured.code,
        message: structured.message
      }
    }
  } finally {
    killingPid.value = null
  }
}

/** 复制文本（优先 Clipboard API，失败降级 execCommand） */
async function copyText(text: string): Promise<void> {
  try {
    await navigator.clipboard.writeText(text)
    notice.value = '已复制到剪贴板'
  } catch {
    const area = document.createElement('textarea')
    area.value = text
    document.body.appendChild(area)
    area.select()
    const ok = document.execCommand('copy')
    area.remove()
    notice.value = ok ? '已复制到剪贴板' : '复制失败，请手动选择文本'
  }
}

/** 打开文件位置（壳 shell.showItemInFolder） */
async function revealTarget(): Promise<void> {
  if (target.value === '') return
  await window.lumin.revealPath(target.value).catch(() => undefined)
}
</script>

<template>
  <div class="flex max-w-4xl flex-col gap-4">
    <div>
      <p class="text-sm text-[var(--lumin-color-text-secondary)]">
        查询哪些进程正在占用文件或文件夹；识别后可打开文件位置、复制 PID，或在确认后结束进程。
        全部离线本地执行（Windows Restart Manager）。
      </p>
    </div>

    <!-- 输入区：拖拽 / 点击选择文件（任务中禁用） -->
    <DropZone
      :disabled="querying"
      hint="拖拽文件或文件夹到此处，或点击选择文件"
      @select="onDrop"
      @invalid="notice = $event"
    />

    <!-- 文件夹选择 + 清空 -->
    <div class="flex items-center gap-2">
      <NButton :disabled="querying" @click="pickFolder">
        <FolderOpen class="mr-1 h-3.5 w-3.5" />选择文件夹
      </NButton>
      <NButton v-if="target !== ''" quaternary :disabled="querying" @click="clearAll">
        <X class="mr-1 h-3.5 w-3.5" />清空
      </NButton>
    </div>

    <!-- 已选目标 + 查询 -->
    <div v-if="target !== ''" class="flex flex-col gap-2">
      <div class="flex items-center gap-2">
        <NText depth="3" class="shrink-0 text-xs">目标</NText>
        <span class="min-w-0 flex-1 truncate text-sm" :title="target">{{ target }}</span>
        <NButton type="primary" size="small" :disabled="querying" @click="runQuery()">
          <Search class="mr-1 h-3.5 w-3.5" />开始查询
        </NButton>
      </div>
    </div>

    <!-- 空态：未选择目标（R4 三态） -->
    <NEmpty
      v-if="target === ''"
      description="查询哪些进程正在占用文件或文件夹"
    />
    <NEmpty
      v-else-if="result === null && error === null && !querying"
      description="点击「开始查询」识别占用进程"
    />

    <!-- 加载态：进度可见 + 可取消（R4 三态） -->
    <div
      v-if="querying"
      class="flex items-center gap-3 rounded-[var(--lumin-radius-md)] border border-[var(--lumin-color-border, #e0e0e6)] px-3 py-2"
      role="status"
    >
      <NSpin :size="16" />
      <NText depth="3" class="flex-1 text-sm">
        正在查询占用进程{{ result === null ? '（文件夹先枚举内部文件）' : '' }}…
      </NText>
      <NButton size="tiny" quaternary @click="cancelQuery">取消</NButton>
    </div>

    <!-- 提示（复制 / 结束后重查） -->
    <NText v-if="notice !== ''" depth="3" class="text-sm">{{ notice }}</NText>

    <!-- 报错态：结构化错误码 → 中文文案 + 重试/详情（R4 三态） -->
    <div v-if="error !== null" class="flex flex-col gap-1" role="alert">
      <div class="flex items-center gap-2">
        <NText type="error" class="text-sm">
          <CircleAlert class="mr-1 inline h-3.5 w-3.5" />{{ error.message }}
        </NText>
        <NButton
          v-if="isRetryable(error.code) && target !== ''"
          size="tiny"
          quaternary
          @click="retryQuery"
        >
          <RotateCcw class="mr-1 h-3.5 w-3.5" />重试
        </NButton>
      </div>
      <details v-if="errorDetail !== ''">
        <summary class="cursor-pointer text-xs text-[var(--lumin-color-text-secondary)]">
          详情
        </summary>
        <NText depth="3" class="block break-all text-xs">{{ errorDetail }}</NText>
      </details>
    </div>

    <!-- 结果区 -->
    <template v-if="result !== null && error === null && !querying">
      <NText depth="3" class="text-xs">{{ summary }}</NText>

      <!-- 未被占用：结果态，非报错态（spec §9.2） -->
      <NEmpty
        v-if="processes.length === 0"
        :description="
          result.kind === 'dir' ? '文件夹内文件均未被占用' : '该文件未被占用'
        "
      />

      <template v-else>
        <div class="overflow-x-auto rounded-[var(--lumin-radius-md)] border border-[var(--lumin-color-border, #e0e0e6)]">
          <table class="w-full min-w-[40rem] text-left text-sm">
            <thead>
              <tr class="border-b border-[var(--lumin-color-border, #e0e0e6)]">
                <th class="px-3 py-2 font-medium">应用名</th>
                <th class="px-3 py-2 font-medium">PID</th>
                <th class="px-3 py-2 font-medium">进程类型</th>
                <th class="px-3 py-2 font-medium">操作</th>
              </tr>
            </thead>
            <tbody>
              <tr
                v-for="process in processes"
                :key="process.pid"
                class="border-b border-[var(--lumin-color-border, #e0e0e6)] last:border-b-0"
              >
                <td class="max-w-56 px-3 py-2">
                  <div class="truncate" :title="process.name">
                    {{ displayProcessName(process) }}
                  </div>
                </td>
                <td class="whitespace-nowrap px-3 py-2 font-mono text-xs">{{ process.pid }}</td>
                <td class="whitespace-nowrap px-3 py-2">
                  <NTag size="tiny" :bordered="false">
                    {{ appTypeLabel(process.appType) }}
                  </NTag>
                </td>
                <td class="whitespace-nowrap px-3 py-2">
                  <div class="flex items-center gap-1">
                    <template v-if="rowStates[process.pid]?.status === 'killed'">
                      <NTag size="tiny" type="success" :bordered="false">已结束</NTag>
                    </template>
                    <template v-else>
                      <NButton
                        size="tiny"
                        quaternary
                        :disabled="killingPid !== null"
                        @click="revealTarget"
                      >
                        <FolderOpen class="h-3.5 w-3.5" aria-label="打开文件位置" />
                      </NButton>
                      <NButton size="tiny" quaternary @click="copyText(String(process.pid))">
                        <Copy class="h-3.5 w-3.5" aria-label="复制 PID" />
                      </NButton>
                      <NPopconfirm
                        :disabled="killingPid !== null"
                        @positive-click="doKill(process)"
                      >
                        <template #trigger>
                          <NButton
                            size="tiny"
                            type="error"
                            quaternary
                            :loading="killingPid === process.pid"
                            :disabled="killingPid !== null && killingPid !== process.pid"
                          >
                            <Square class="mr-1 h-3 w-3" />结束进程
                          </NButton>
                        </template>
                        结束「{{ displayProcessName(process) }}」（PID {{ process.pid }}）？
                        进程未保存的数据将丢失，且无法撤销。
                      </NPopconfirm>
                    </template>
                  </div>
                  <div
                    v-if="rowStates[process.pid]?.status === 'failed'"
                    class="mt-0.5 flex items-center gap-1 text-xs text-[var(--lumin-color-error, #d03050)]"
                  >
                    <span>{{ rowStates[process.pid]?.message }}</span>
                    <NButton
                      v-if="isRetryable(rowStates[process.pid]?.code ?? '')"
                      size="tiny"
                      quaternary
                      :disabled="killingPid !== null"
                      @click="doKill(process)"
                    >
                      重试
                    </NButton>
                  </div>
                </td>
              </tr>
            </tbody>
          </table>
        </div>
        <NText depth="3" class="text-xs">
          逐项确认结束进程；结束后自动重新查询刷新占用状态。无法结束的进程（系统进程或本应用自身）会被拒绝。
        </NText>
      </template>
    </template>
  </div>
</template>
