import { autoUpdater } from 'electron-updater'
import { makeError, toStructuredError, type UpdateEvent } from '@lumin/shared'

export interface UpdateCheckResult {
  checked: boolean
  reason?: 'dev-mode' | 'check-failed'
  version?: string
}

/** GitHub Releases latest 版本信息（Q88 双通道更新之「查 GitHub 最新版」） */
export interface GitHubLatestInfo {
  /** 最新版本号（去掉 v 前缀，如 `0.1.6`） */
  version: string
  /** Release 页面地址（前往下载用） */
  url: string
}

/** GitHub Releases latest API 端点（Q88；api.github.com 公网可达，10s 超时） */
const GITHUB_LATEST_API = 'https://api.github.com/repos/Lateautumn00/lumin/releases/latest'
/** 兜底 Release 列表页（html_url 缺失时） */
const GITHUB_RELEASES_PAGE = 'https://github.com/Lateautumn00/lumin/releases/latest'

export interface UpdaterLogger {
  info(message: unknown): void
  warn(message: unknown): void
  error(message: unknown): void
}

export interface UpdaterDeps {
  onEvent: (event: UpdateEvent) => void
  logger?: UpdaterLogger
  /** dev 运行态判定（可注入；缺省取 process.defaultApp——Electron 45 起 `electron .` 的 isPackaged 恒为 true，不可再用） */
  isDev?: boolean
  /** fetch 注入（单测打桩；缺省全局 fetch） */
  fetchImpl?: typeof fetch
}

export interface UpdaterService {
  check(): Promise<UpdateCheckResult>
  /** 查 GitHub Releases 最新版（双通道之二；与 electron-updater feed 无关，dev 态也允许） */
  checkGitHub(): Promise<GitHubLatestInfo>
  install(): void
}

export function createUpdaterService(deps: UpdaterDeps): UpdaterService {
  // dev 判定单一真相源：Electron 主进程经默认入口（electron . / Playwright e2e）加载时
  // process.defaultApp === true，打包安装后为 undefined（electron.d.ts 官方语义）
  const isDev = deps.isDev ?? process.defaultApp === true
  if (deps.logger !== undefined) {
    autoUpdater.logger = deps.logger
  }
  autoUpdater.autoDownload = true
  autoUpdater.autoInstallOnAppQuit = true

  const emit = deps.onEvent
  autoUpdater.on('checking-for-update', () => {
    emit({ kind: 'checking' })
  })
  autoUpdater.on('update-available', (info) => {
    emit({ kind: 'available', version: info.version })
  })
  autoUpdater.on('update-not-available', () => {
    emit({ kind: 'not-available' })
  })
  autoUpdater.on('download-progress', (progress) => {
    emit({ kind: 'downloading', percent: progress.percent })
  })
  autoUpdater.on('update-downloaded', (info) => {
    emit({ kind: 'downloaded', version: info.version })
  })
  autoUpdater.on('error', (err) => {
    emit({ kind: 'error', error: toStructuredError(err) })
  })

  return {
    async check() {
      if (isDev) return { checked: false, reason: 'dev-mode' }
      try {
        const result = await autoUpdater.checkForUpdates()
        return { checked: true, version: result?.updateInfo?.version }
      } catch {
        return { checked: false, reason: 'check-failed' }
      }
    },
    async checkGitHub() {
      const doFetch = deps.fetchImpl ?? fetch
      let body: { tag_name?: unknown; html_url?: unknown }
      try {
        const response = await doFetch(GITHUB_LATEST_API, {
          signal: AbortSignal.timeout(10_000),
          headers: {
            accept: 'application/vnd.github+json',
            'user-agent': 'lumin-updater'
          }
        })
        if (!response.ok) {
          // 403/429 = 限流（BUSY）；其余 = 网关/服务异常（INTERNAL）——结构化中文文案，detail 留排查线索
          if (response.status === 403 || response.status === 429) {
            throw makeError('BUSY', 'GitHub 请求过于频繁，请稍后再试')
          }
          throw makeError('INTERNAL', `GitHub 服务异常（HTTP ${response.status}）`)
        }
        body = (await response.json()) as typeof body
      } catch (err) {
        // 已结构化错误（限流/HTTP）直接透传；网络层失败（超时/DNS）归一超时文案
        if (!(err instanceof Error)) throw err
        if ('code' in err) throw err
        throw makeError('TIMEOUT', '无法连接 GitHub，请检查网络后重试', err.message)
      }
      const version = typeof body.tag_name === 'string' ? body.tag_name.replace(/^v/, '') : ''
      if (!/^\d+\.\d+\.\d+(?:[-+].+)?$/.test(version)) {
        throw makeError('INTERNAL', 'GitHub 版本信息格式异常', String(body.tag_name ?? ''))
      }
      return {
        version,
        url:
          typeof body.html_url === 'string' && body.html_url.startsWith('https://')
            ? body.html_url
            : GITHUB_RELEASES_PAGE
      }
    },
    install() {
      if (isDev) return
      autoUpdater.quitAndInstall(true, true)
    }
  }
}
