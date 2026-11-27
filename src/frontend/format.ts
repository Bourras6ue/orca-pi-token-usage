import type { IconName } from 'orca'
import type { ContentBlock, ContentResponse, FocusState, ModelUsage, Report } from '../protocol'

const tokenFormat = new Intl.NumberFormat('zh-CN', {
  maximumFractionDigits: 20,
  useGrouping: true
})

/** Exact grouped tokens. `null` stays an em dash and never becomes 0. */
export function formatExact(value: number | null): string {
  if (value === null || !Number.isFinite(value)) return '—'
  return tokenFormat.format(value)
}

function trimScale(value: number, digits: number): string {
  return value
    .toFixed(digits)
    .replace(/(\.\d*?)0+$/, '$1')
    .replace(/\.$/, '')
}

/** Glanceable magnitude. Thousands use one decimal; millions and above use two. */
export function formatCompact(value: number | null): string {
  if (value === null || !Number.isFinite(value)) return '—'
  const sign = value < 0 ? '-' : ''
  const abs = Math.abs(value)
  if (abs < 1000) return `${sign}${formatExact(abs)}`
  if (abs < 1_000_000) return `${sign}${trimScale(abs / 1000, 1)}K`
  if (abs < 1_000_000_000) return `${sign}${trimScale(abs / 1_000_000, 2)}M`
  return `${sign}${trimScale(abs / 1_000_000_000, 2)}B`
}

/**
 * Estimated USD. `null` means there is no figure to show.
 * Amounts under one cent stay visible instead of collapsing to $0.00.
 */
export function formatCost(value: number | null, exact = false): string | null {
  if (value === null || !Number.isFinite(value)) return null
  if (value === 0) return '≈ $0.00'
  const sign = value < 0 ? '-' : ''
  const abs = Math.abs(value)
  if (abs < 0.01) {
    if (!exact) return '≈ <$0.01'
    return Number(abs.toFixed(4)) === 0 ? `≈ ${sign}$${trimScale(abs, 8)}` : `≈ ${sign}$${trimScale(abs, 4)}`
  }
  if (!exact && abs >= 100) return `≈ ${sign}$${trimScale(abs, 1)}`
  return `≈ ${sign}$${abs.toFixed(2)}`
}

/** Compact duration. `null` is omitted by the caller. */
export function formatDuration(value: number | null): string | null {
  if (value === null || !Number.isFinite(value)) return null
  if (value === 0) return '0ms'
  const abs = Math.abs(value)
  const sign = value < 0 ? '-' : ''
  if (abs < 1000) return `${sign}${Math.round(abs)}ms`
  if (abs < 60_000) return `${sign}${trimScale(abs / 1000, 1)}s`
  const totalSeconds = Math.round(abs / 1000)
  const minutes = Math.floor(totalSeconds / 60)
  const seconds = totalSeconds % 60
  return seconds === 0 ? `${sign}${minutes}m` : `${sign}${minutes}m ${seconds}s`
}

export function formatRequestTime(value: number | null): string {
  if (value === null) return '时间 —'
  const date = new Date(value)
  if (!Number.isFinite(date.getTime())) return '时间 —'
  return date.toISOString().replace('T', ' ').replace('Z', ' UTC')
}

/** Short relative time for a collapsible description, which only accepts a string. */
export function formatAgo(value: number, now = Date.now()): string {
  const minutes = Math.round(Math.max(0, now - value) / 60_000)
  if (minutes < 1) return '刚刚'
  if (minutes < 60) return `${minutes}分钟前`
  const hours = Math.round(minutes / 60)
  if (hours < 24) return `${hours}小时前`
  return `${Math.round(hours / 24)}天前`
}

export function clip(value: string, max: number): string {
  const flat = value.replace(/\s+/g, ' ').trim()
  if (flat.length <= max) return flat
  const end = max - 1
  const tail = flat.charCodeAt(end - 1)
  return `${flat.slice(0, tail >= 0xd800 && tail <= 0xdbff ? end - 1 : end)}…`
}

export function remoteIssue(state: FocusState): { icon: IconName; title: string; description: string; command?: string; detail?: string } {
  const host = state.environmentId === null ? '远端主机' : `「${clip(state.hostName, 40)}」`
  const command = 'orca plugin dev load <插件目录>'
  switch (state.issue?.code) {
    case 'remote_plugin_not_dev':
      return { icon: 'plug', title: '远端插件未以开发模式加载', description: `跨机读取要求使用开发模式。请在远端本机的终端执行：`, command }
    case 'remote_plugin_missing':
      return { icon: 'plug', title: '远端未加载本插件', description: `${host}尚未加载 local.pi-token-usage。请在远端本机执行：`, command }
    case 'remote_offline':
      return { icon: 'cloud', title: '远端主机离线', description: `无法连接到${host}。请确认远端 Orca 正在运行且配对连接正常。` }
    case 'remote_timeout':
      return { icon: 'warning', title: '远端响应超时', description: `等待${host}的会话状态超时。若网络较慢或远端正在扫描日志，请稍后重试。` }
    case 'remote_unresolved':
      return { icon: 'warning', title: '未找到工作区归属主机', description: '本机和已配对的在线主机均未找到此工作区。请确认远端在线后重试。' }
    case 'remote_plugin_outdated':
      return { icon: 'warning', title: '远端插件版本过旧', description: `${host}上的插件需要更新到 v0.3 或更高版本。更新后请在远端本机重新 dev load。` }
    case 'cli_unavailable':
      return { icon: 'terminal', title: '本机 Orca CLI 不可用', description: '本机找不到可执行的 orca CLI，无法访问远端工作区。请在插件设置中检查 orcaCliPath。' }
    default:
      return {
        icon: 'error', title: '远端读取失败',
        description: clip(state.issue?.message ?? '', 160) || `无法从${host}获取 Pi 会话状态。`,
        detail: clip(state.issue?.detail ?? '', 160)
      }
  }
}

export function modelShare(report: Report, item: ModelUsage): string | null {
  const total = report.usage.total
  const tokens = item.usage.total
  if (report.partial || total === null || total <= 0 || tokens === null || tokens < 0 || tokens > total ||
      report.measuredRequests !== report.requestCount || item.measuredRequests !== item.requestCount) return null
  const percent = (tokens / total) * 100
  return percent > 0 && percent < 0.1 ? '<0.1%' : `${percent.toFixed(1)}%`
}

/** Bound both UTF-8 text size and its escaped JSON representation, without splitting surrogate pairs. */
function clipContent(text: string, budget: number): { text: string; size: number } {
  let size = 0
  let end = 0
  for (const char of text) {
    const cp = char.codePointAt(0)!
    const bytes = cp < 32 || (cp >= 0xd800 && cp <= 0xdfff) ? 6
      : char === '"' || char === '\\' ? 2 : cp < 128 ? 1 : cp < 2048 ? 2 : cp < 65536 ? 3 : 4
    if (size + bytes > budget) break
    end += char.length
    size += bytes
  }
  return { text: text.slice(0, end), size }
}

export function boundedContent(response: ContentResponse): { blocks: ContentBlock[]; truncated: boolean } {
  const maxBlocks = response.requestId === null ? 36 : 20
  const blocks: ContentBlock[] = []
  const remaining = 48 * 1024
  let truncated = response.truncated

  // In turn view, reserve slot and budget for the final assistant reply so middle steps never clip it.
  const last = response.requestId === null && response.blocks.length > 1 ? response.blocks[response.blocks.length - 1] : null
  const reserveFinal = last?.kind === 'assistant' ? last : null
  const finalClipped = reserveFinal ? clipContent(reserveFinal.text, 12_000) : null
  const headList = reserveFinal ? response.blocks.slice(0, -1) : response.blocks
  const headLimit = reserveFinal ? maxBlocks - 1 : maxBlocks
  let headBudget = reserveFinal && finalClipped ? Math.max(0, remaining - finalClipped.size) : remaining

  for (const block of headList) {
    if (blocks.length === headLimit || headBudget === 0) {
      truncated = true
      break
    }
    const clipped = clipContent(block.text, Math.min(12_000, headBudget))
    if (!clipped.text && block.text) {
      truncated = true
      break
    }
    headBudget -= clipped.size
    blocks.push({ ...block, text: clipped.text, truncated: block.truncated || clipped.text.length < block.text.length })
  }

  if (reserveFinal && finalClipped) {
    const finalBudget = Math.min(12_000, headBudget + finalClipped.size)
    const clipped = clipContent(reserveFinal.text, finalBudget)
    const cut = reserveFinal.truncated || clipped.text.length < reserveFinal.text.length
    if (cut) truncated = true
    blocks.push({ ...reserveFinal, text: clipped.text, truncated: cut })
  }
  return { blocks, truncated }
}
