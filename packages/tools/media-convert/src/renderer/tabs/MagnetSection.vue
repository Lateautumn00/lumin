<script setup lang="ts">
// 媒体工具箱 - 磁力链接分区（M3 M-U 三态：空态/加载可取消/报错；Q86/M87 方案 §5.1 M-U）
// 作者：cuilanchao · 修改时间：2026-12-04
// 模式由 DownloadTab 懒挂载；[播放] 经 emit 交 ToolView 切播放页签（lumin-media://magnet/ 出流）
// M4 合规三重呈现（#1 首次弹窗 + #2 常驻 banner；#3 关于页声明在壳层，spec magnet-m4-spec D1）
import { computed, onMounted, onUnmounted, ref } from 'vue'
import { NButton, NCheckbox, NEmpty, NInput, NModal, NSpace, NTag, NText } from 'naive-ui'
import { Download, Image as ImageIcon, Play, RotateCcw, ShieldCheck, Sparkles } from '@lucide/vue'
import { toStructuredError, type StructuredError, type TaskEvent } from '@lumin/shared'
import TaskProgress from '@lumin/ui/TaskProgress.vue'
import { play, probe, release, start } from '../clients/magnet'
import type { MagnetProbeResult } from '../../download/magnet/schema'

/** 示例磁力（Sintel CC-BY 自由影片，infohash 经 M1 PoC 实测；M-U 空态示例） */
const SAMPLE_MAGNET =
  'magnet:?xt=urn:btih:08ada5a7a6183aae1e09d831df6748d566095a10&dn=Sintel&tr=udp%3A%2F%2Ftracker.opentrackr.org%3A1337%2Fannounce&tr=udp%3A%2F%2Fopen.demonii.com%3A1337%2Fannounce'

/** 磁力免责文案（M4 D1，R8 定稿 2026-12-04，plan §4.87；修改须重走 R8） */
const MAGNET_DISCLAIMER_TEXT =
  '本功能基于点对点（P2P）协议传输：在获取内容的同时，可能自动向其他用户上传您已下载的数据。您应确保：① 仅获取您拥有合法权利或法律法规及平台条款允许获取的内容；② 不利用本功能下载、传播侵权或违法内容；③ 本工具不提供任何资源搜索、索引或推荐能力，仅解析您主动粘贴的链接；④ 请合理设置上传限速，避免影响正常网络使用；⑤ 因使用本功能（含上传行为）产生的法律责任由使用者自行承担。'

/** 磁力 banner 一句（M4 D1 #2，R8 定稿同上） */
const MAGNET_BANNER_TEXT = 'P2P 点对点传输（会自动上传已下载数据），请仅获取您拥有合法权利的内容'

/** 免责已确认 settings 键（完整键 tools.media-convert.magnet.disclaimerAccepted，独立于视频模式） */
const DISCLAIMER_KEY = 'tools.media-convert.magnet.disclaimerAccepted'

const uri = ref('')
const phase = ref<'idle' | 'probing' | 'ready' | 'running'>('idle')
const probeResult = ref<MagnetProbeResult | null>(null)
const progress = ref<{ current: number; total?: number; message?: string } | null>(null)
const error = ref<StructuredError | null>(null)
const errorDetail = ref('')

// —— M4 D1 免责三重呈现（未同意时主功能区置灰） ——
const disclaimerAccepted = ref(false)
const disclaimerVisible = ref(false)
const dontShowAgain = ref(true)

// —— 弹窗查看器（2026-12-04 用户拍板：[播放]/[查看] 在当前窗口弹窗，不再切播放页签） ——
/** 本次探测所用磁力（查看/播放以探测时 URI 为准，防输入框后续被改） */
const probedUri = ref('')
const viewerVisible = ref(false)
const viewer = ref<{
  token: string
  url: string
  name: string
  kind: 'video' | 'audio' | 'image'
} | null>(null)

let unsubscribe: (() => void) | null = null
let currentTaskId = ''

/** 空态判定：无结果、无错误、非加载 */
const isEmpty = computed(
  () => phase.value === 'idle' && probeResult.value === null && error.value === null
)
const inputDisabled = computed(() => phase.value === 'probing' || phase.value === 'running')
/** 未同意免责 → 主功能区整体置灰（pointer-events 拦截 + 视觉降权，同视频模式） */
const mainDisabled = computed(() => !disclaimerAccepted.value)

function detach(): void {
  if (unsubscribe) {
    unsubscribe()
    unsubscribe = null
  }
  currentTaskId = ''
}

function clearError(): void {
  error.value = null
  errorDetail.value = ''
}

function showError(err: unknown): void {
  const structured = toStructuredError(err)
  error.value = structured
  errorDetail.value = structured.detail ?? ''
  if (phase.value === 'probing') phase.value = 'idle'
  if (phase.value === 'running') {
    phase.value = probeResult.value !== null ? 'ready' : 'idle'
    progress.value = null
    detach()
  }
}

/** 体积人性化（文件列表/信息卡展示） */
function formatBytes(bytes: number): string {
  if (bytes >= 1024 ** 3) return `${(bytes / 1024 ** 3).toFixed(1)} GB`
  if (bytes >= 1024 ** 2) return `${(bytes / 1024 ** 2).toFixed(1)} MB`
  if (bytes >= 1024) return `${(bytes / 1024).toFixed(1)} KB`
  return `${bytes} B`
}

/**
 * 文件可查看类型判定（非空文件）
 * @param file 探测出的文件行
 * @returns video=播放、audio=播放、image=查看；null=不展示按钮
 */
function viewerKind(file: MagnetProbeResult['files'][number]): 'video' | 'audio' | 'image' | null {
  if (file.length <= 0) return null
  if (file.type.startsWith('image/')) return 'image'
  if (file.type.startsWith('audio/')) return 'audio'
  if (file.type.startsWith('video/')) return 'video'
  return null
}

async function runProbe(): Promise<void> {
  clearError()
  const target = uri.value.trim()
  if (target === '') return
  probeResult.value = null
  phase.value = 'probing'
  try {
    probeResult.value = await probe({ uri: target })
    probedUri.value = target
    phase.value = 'ready'
  } catch (err) {
    showError(err)
  }
}

function onEvent(event: TaskEvent): void {
  if (event.taskId !== currentTaskId) return
  if (event.kind === 'progress') {
    progress.value = { current: event.current, total: event.total, message: event.message }
    return
  }
  if (event.kind === 'log') return
  detach()
  progress.value = null
  if (event.kind === 'done' || event.error.code === 'CANCELLED') {
    // 完成/取消：保留文件列表回 ready（R4：取消后无残留）
    phase.value = 'ready'
  } else {
    phase.value = probeResult.value !== null ? 'ready' : 'idle'
    error.value = event.error
    errorDetail.value = event.error.detail ?? ''
  }
}

async function runDownload(): Promise<void> {
  clearError()
  phase.value = 'running'
  progress.value = { current: 0, message: '提交任务…' }
  try {
    const { taskId } = await start({ uri: uri.value.trim() })
    currentTaskId = taskId
    unsubscribe = window.lumin.onTaskEvent(onEvent)
  } catch (err) {
    showError(err)
  }
}

async function cancelTask(): Promise<void> {
  if (currentTaskId === '') return
  try {
    await window.lumin.invoke('lumin:task:cancel', { taskId: currentTaskId })
  } catch (err) {
    showError(err)
  }
}

/**
 * 打开弹窗查看器（video/audio 弹窗播放、image 弹窗查看）——
 * 磁力会话经 magnet-play 出流 lumin-media://magnet/，关闭即幂等 release
 * @param file 目标文件行
 * @param fileIndex 文件在 torrent 中的数组下标（magnet-play 入参）
 */
async function openViewer(
  file: MagnetProbeResult['files'][number],
  fileIndex: number
): Promise<void> {
  const kind = viewerKind(file)
  if (kind === null || probedUri.value === '') return
  clearError()
  closeViewer()
  try {
    const result = await play({ uri: probedUri.value, fileIndex })
    viewer.value = { token: result.token, url: result.url, name: result.name, kind }
    viewerVisible.value = true
  } catch (err) {
    showError(err)
  }
}

/** 关闭查看器并释放磁力会话（幂等；fire-and-forget，会话由引用计数兜底） */
function closeViewer(): void {
  const current = viewer.value
  viewer.value = null
  viewerVisible.value = false
  if (current !== null) void release({ token: current.token }).catch(() => undefined)
}

function retry(): void {
  void runProbe()
}

/** 空态示例：回填 Sintel 磁力并直接探测 */
function fillSample(): void {
  uri.value = SAMPLE_MAGNET
  void runProbe()
}

/** 拖放磁力文本（M-U 拖拽）：命中即回填探测，未命中进报错态 */
function onDrop(event: DragEvent): void {
  const text = event.dataTransfer?.getData('text/plain') ?? ''
  const match = /magnet:\?[^\s"'<>]+/i.exec(text)
  if (match === null) {
    clearError()
    error.value = { code: 'MAG_INVALID_URI', message: '拖入内容不是有效的磁力链接' }
    errorDetail.value = text.slice(0, 200)
    return
  }
  uri.value = match[0]
  void runProbe()
}

// —— M4 D1 免责弹窗（#1 首次进入展示；[同意并继续] 唯一主按钮） ——

/** 同意并继续（勾选「不再提示」时持久化） */
async function acceptDisclaimer(): Promise<void> {
  if (dontShowAgain.value) {
    try {
      await window.lumin.settings.set(DISCLAIMER_KEY, true)
    } catch {
      // 持久化失败不阻塞使用，仅下次仍弹窗
    }
  }
  disclaimerAccepted.value = true
  disclaimerVisible.value = false
}

/** 关闭弹窗未同意 → 主功能区保持置灰 */
function declineDisclaimer(): void {
  disclaimerVisible.value = false
}

/** 重新查看声明（可在此改「不再提示」） */
function openDisclaimer(): void {
  dontShowAgain.value = disclaimerAccepted.value
  disclaimerVisible.value = true
}

onMounted(() => {
  void window.lumin.settings
    .get<boolean>(DISCLAIMER_KEY, false)
    .then((accepted) => {
      disclaimerAccepted.value = accepted
      if (!accepted) disclaimerVisible.value = true
    })
    .catch(() => {
      // 读取失败按未同意处理：弹窗 + 置灰（合规保守）
      disclaimerVisible.value = true
    })
})

onUnmounted(() => {
  detach()
  closeViewer()
})
</script>

<template>
  <div class="flex flex-col gap-4" data-testid="magnet-section">
    <!-- 免责 banner（M4 三重呈现 #2，常驻不可关闭） -->
    <div
      class="rounded-[var(--lumin-radius-md)] border border-[var(--lumin-color-warning, #f0a020)] bg-[var(--lumin-color-surface)] px-3 py-2 text-xs text-[var(--lumin-color-text-secondary)]"
    >
      {{ MAGNET_BANNER_TEXT }}
      <button
        class="ml-2 inline-flex items-center gap-1 text-[var(--lumin-color-primary)] hover:underline"
        @click="openDisclaimer"
      >
        <ShieldCheck class="h-3.5 w-3.5" />查看声明
      </button>
    </div>

    <!-- 主功能区（未同意免责时整体置灰） -->
    <div class="flex flex-col gap-4" :class="{ 'pointer-events-none opacity-50': mainDisabled }">
      <!-- 输入区（空态主体操作） -->
      <div class="flex flex-col gap-2">
        <NInput
          v-model:value="uri"
          placeholder="magnet:?xt=urn:btih:…"
          :disabled="inputDisabled"
          @keydown.enter="runProbe"
        />
        <NSpace>
          <NButton
            :loading="phase === 'probing'"
            :disabled="uri.trim() === '' || inputDisabled"
            @click="runProbe"
          >
            获取信息
          </NButton>
          <NButton quaternary :disabled="inputDisabled" @click="fillSample">
            <Sparkles class="mr-1 h-3.5 w-3.5" />示例
          </NButton>
        </NSpace>
      </div>

      <!-- 拖放区（M-U 拖拽入口） -->
      <div
        class="rounded-[var(--lumin-radius-md)] border border-dashed border-[var(--lumin-color-border, #e0e0e6)] px-4 py-6 text-center text-xs text-[var(--lumin-color-text-secondary)]"
        @dragover.prevent
        @drop.prevent="onDrop"
      >
        可将浏览器分享的磁力链接文本拖放到此处
      </div>

      <!-- 空态：引导 + 无白屏 -->
      <NEmpty v-if="isEmpty" description="粘贴磁力链接，获取资源信息后播放或下载" />

      <!-- 加载态①：获取元数据（30s 上限，不可取消） -->
      <TaskProgress
        v-if="phase === 'probing'"
        message="正在获取元数据…（最长 30 秒）"
        :cancellable="false"
      />

      <!-- 加载态②：下载任务（进度可见 + 可取消） -->
      <TaskProgress
        v-else-if="phase === 'running' && progress !== null"
        :message="progress.message ?? '下载中…'"
        :current="progress.current"
        :total="progress.total"
        cancel-text="取消"
        @cancel="cancelTask"
      />

      <!-- ready：信息卡 + 操作 + 文件列表 -->
      <template v-if="probeResult !== null">
        <div
          class="rounded-[var(--lumin-radius-md)] border border-[var(--lumin-color-border, #e0e0e6)] p-3"
        >
          <NText class="text-sm font-medium">{{ probeResult.name }}</NText>
          <NText depth="3" class="mt-1 block text-xs">
            {{ formatBytes(probeResult.totalLength) }} · {{ probeResult.files.length }} 个文件 ·
            {{ probeResult.infoHash.slice(0, 8) }}…
          </NText>
          <NSpace class="mt-2">
            <NButton type="primary" size="small" :disabled="inputDisabled" @click="runDownload">
              <Download class="mr-1 h-3.5 w-3.5" />开始下载
            </NButton>
            <NButton size="small" :disabled="inputDisabled" @click="retry">
              <RotateCcw class="mr-1 h-3.5 w-3.5" />重新探测
            </NButton>
          </NSpace>
        </div>

        <div class="flex flex-col gap-1.5">
          <div
            v-for="(file, index) in probeResult.files"
            :key="file.path"
            class="flex items-center justify-between rounded-[var(--lumin-radius-md)] border border-[var(--lumin-color-border, #e0e0e6)] px-3 py-1.5"
          >
            <div class="min-w-0 flex-1">
              <div class="truncate text-sm">{{ file.path }}</div>
              <div
                class="mt-0.5 flex items-center gap-2 text-xs text-[var(--lumin-color-text-secondary)]"
              >
                <NTag size="tiny" :bordered="false">{{ file.type }}</NTag>
                <span>{{ formatBytes(file.length) }}</span>
              </div>
            </div>
            <NButton
              v-if="viewerKind(file) !== null"
              size="tiny"
              type="primary"
              quaternary
              :disabled="phase === 'probing'"
              @click="openViewer(file, index)"
            >
              <Play v-if="viewerKind(file) !== 'image'" class="mr-1 h-3.5 w-3.5" />
              <ImageIcon v-else class="mr-1 h-3.5 w-3.5" />
              {{ viewerKind(file) === 'image' ? '查看' : '播放' }}
            </NButton>
          </div>
        </div>
      </template>

      <!-- 报错态：结构化错误码 → 中文文案 + 详情 + 重试 -->
      <div v-if="error !== null" class="flex flex-col gap-1">
        <NText type="error" class="text-sm">{{ error.message }}</NText>
        <details v-if="errorDetail !== ''">
          <summary class="cursor-pointer text-xs text-[var(--lumin-color-text-secondary)]">
            详情
          </summary>
          <NText depth="3" class="block break-all text-xs">{{ errorDetail }}</NText>
        </details>
        <NButton size="small" class="w-fit" @click="retry">重试</NButton>
      </div>
    </div>

    <!-- 免责弹窗（M4 三重呈现 #1：首次进入展示；[同意并继续] 唯一主按钮） -->
    <NModal
      v-model:show="disclaimerVisible"
      preset="card"
      title="磁力链接使用须知"
      class="max-w-lg"
      :mask-closable="false"
      @after-leave="declineDisclaimer"
    >
      <p class="text-sm leading-relaxed text-[var(--lumin-color-text-secondary)]">
        {{ MAGNET_DISCLAIMER_TEXT }}
      </p>
      <div class="mt-4 flex items-center justify-between">
        <NCheckbox v-model:checked="dontShowAgain">不再提示</NCheckbox>
        <NButton type="primary" @click="acceptDisclaimer">同意并继续</NButton>
      </div>
    </NModal>

    <!-- 弹窗查看器（video/audio 播放、image 查看；关闭即 release 磁力会话） -->
    <NModal
      v-model:show="viewerVisible"
      preset="card"
      :title="viewer?.name ?? '查看'"
      class="max-w-4xl"
      @after-leave="closeViewer"
    >
      <video
        v-if="viewer?.kind === 'video'"
        :src="viewer.url"
        controls
        autoplay
        class="max-h-[70vh] w-full rounded-[var(--lumin-radius-md)] bg-black"
      />
      <audio
        v-else-if="viewer?.kind === 'audio'"
        :src="viewer.url"
        controls
        autoplay
        class="w-full"
      />
      <img
        v-else-if="viewer?.kind === 'image'"
        :src="viewer.url"
        :alt="viewer.name"
        class="mx-auto max-h-[70vh] rounded-[var(--lumin-radius-md)]"
      />
    </NModal>
  </div>
</template>
