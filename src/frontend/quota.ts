// Local quota data is read on this device only: parsing keeps unknown values unknown and never
// invents percentages, so a missing figure can never be drawn as 0.
import type { Tone } from 'orca'
import type {
  LocalQuotaAccount,
  LocalQuotaIssue,
  LocalQuotaPool,
  LocalQuotaResult,
  LocalQuotaSource,
  LocalQuotaWindow
} from '../protocol'
import { clip, formatAgo } from './format'

export const quotaSources: readonly LocalQuotaSource[] = ['codex', 'antigravity']

export const quotaSourceName: Record<LocalQuotaSource, string> = {
  codex: 'Codex',
  antigravity: 'Antigravity'
}

const knownIssues: readonly LocalQuotaIssue[] = [
  'cli_unavailable',
  'snapshot_missing',
  'snapshot_invalid',
  'refresh_unavailable',
  'auth_required',
  'expired',
  'forbidden',
  'unsupported',
  'quota_unknown',
  'unavailable'
]

const maxAccounts = 12
const maxPools = 8
const maxWindows = 8

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function optionalNumber(value: unknown): number | null | undefined {
  if (value === null) return null
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined
}

function readPercent(value: unknown): number | null | undefined {
  const parsed = optionalNumber(value)
  if (parsed === undefined || parsed === null) return parsed
  return parsed >= 0 && parsed <= 100 ? parsed : undefined
}

function readWindow(value: unknown): LocalQuotaWindow | null {
  if (!isRecord(value)) return null
  const durationMins = optionalNumber(value.durationMins) ?? null
  return {
    durationMins: durationMins !== null && durationMins > 0 ? durationMins : null,
    usedPercent: readPercent(value.usedPercent) ?? null,
    remainingPercent: readPercent(value.remainingPercent) ?? null,
    resetsAt: optionalNumber(value.resetsAt) ?? null
  }
}

function readPool(value: unknown): LocalQuotaPool | null {
  if (!isRecord(value) || typeof value.id !== 'string' || value.id.trim() === '') return null
  const origin = value.origin === 'first_party' || value.origin === 'third_party' ? value.origin : null
  const label = typeof value.label === 'string' ? value.label.trim() || null : value.label === null ? null : undefined
  if (label === undefined || !Array.isArray(value.windows)) return null
  const windows: LocalQuotaWindow[] = []
  for (const entry of value.windows.slice(0, maxWindows)) {
    const window = readWindow(entry)
    if (window) windows.push(window)
  }
  return { id: value.id, label, origin, windows }
}

function readIssue(value: unknown): LocalQuotaIssue | null | undefined {
  if (value === null) return null
  if (typeof value !== 'string') return undefined
  // A newer worker may report a code this panel does not know; keep the card readable.
  return knownIssues.includes(value as LocalQuotaIssue) ? (value as LocalQuotaIssue) : 'unavailable'
}

function readAccountDisplayName(value: unknown): string | null {
  return typeof value === 'string' ? clip(value.replace(/[\p{Cc}\p{Bidi_Control}]/gu, ' '), 80) || null : null
}

function readAccount(value: unknown, source: LocalQuotaSource): LocalQuotaAccount | null {
  if (!isRecord(value) || typeof value.id !== 'string' || value.id.trim() === '') return null
  const label = typeof value.label === 'string' ? value.label.trim() || null : value.label === null ? null : undefined
  const observedAt = optionalNumber(value.observedAt)
  const issue = readIssue(value.issue)
  if (label === undefined || observedAt === undefined || issue === undefined || typeof value.stale !== 'boolean') return null
  if (!Array.isArray(value.pools)) return null
  const pools: LocalQuotaPool[] = []
  const seen = new Set<string>()
  for (const entry of value.pools.slice(0, maxPools)) {
    const pool = readPool(entry)
    // One shared pool is drawn once, however many models the source reports for it.
    if (!pool || seen.has(pool.id)) continue
    seen.add(pool.id)
    pools.push(pool)
  }
  const displayName = source === 'antigravity' ? readAccountDisplayName(value.displayName) : null
  // Only a verified flag counts: any other value keeps the state unknown instead of guessed.
  const active = source === 'antigravity' && typeof value.active === 'boolean' ? value.active : undefined
  return {
    id: value.id, label, ...(displayName ? { displayName } : {}), ...(active === undefined ? {} : { active }),
    observedAt, stale: value.stale, issue, pools
  }
}

/**
 * Strict reader for `piTokens.localQuota`. `version` and `source` must match; unreadable entries are
 * dropped and a payload with no usable account is rejected instead of drawn as zero usage.
 */
export function readLocalQuota(value: unknown, source: LocalQuotaSource): LocalQuotaResult | null {
  if (!isRecord(value) || value.version !== 1 || value.source !== source) return null
  const observedAt = optionalNumber(value.observedAt)
  const issue = readIssue(value.issue)
  if (observedAt === undefined || issue === undefined || typeof value.stale !== 'boolean' || !Array.isArray(value.accounts)) return null
  const accounts: LocalQuotaAccount[] = []
  const seen = new Set<string>()
  for (const entry of value.accounts.slice(0, maxAccounts)) {
    const account = readAccount(entry, source)
    if (!account || seen.has(account.id)) continue
    seen.add(account.id)
    accounts.push(account)
  }
  if (accounts.length === 0 && value.accounts.length > 0) return null
  return { version: 1, source, observedAt, stale: value.stale, issue, accounts }
}

export type QuotaIssueCopy = { badge: string; tone: Tone; message: string; snapshotHelp?: boolean }

export function issueCopy(source: LocalQuotaSource, issue: LocalQuotaIssue | null): QuotaIssueCopy {
  const snapshot = source === 'antigravity'
  switch (issue) {
    case 'cli_unavailable':
      return snapshot
        ? { badge: '未装 CLI', tone: 'neutral', message: '未找到官方 agy CLI。请在该设备安装并登录后，再点右上角刷新。' }
        : { badge: '未装 CLI', tone: 'neutral', message: '未找到可执行的 codex CLI。安装并确认该设备终端可运行后点右上角刷新。' }
    case 'snapshot_missing':
      return snapshot
        ? { badge: '无快照', tone: 'neutral', message: '尚无 Antigravity 额度快照，无可用数据（不计为 0%）。', snapshotHelp: true }
        : { badge: '无快照', tone: 'neutral', message: '暂无 Codex 额度记录，无可用数据（不计为 0%）。' }
    case 'snapshot_invalid':
      return snapshot
        ? { badge: '快照损坏', tone: 'warning', message: '快照文件格式无效或版本不兼容。', snapshotHelp: true }
        : { badge: '快照损坏', tone: 'warning', message: '缓存的数据格式无效，请点右上角刷新重新探测。' }
    case 'refresh_unavailable':
      return { badge: '无法实时刷新', tone: 'warning', message: 'Pi Antigravity 未提供实时刷新入口。请配置支持额度刷新的版本。' }
    case 'auth_required':
      return snapshot
        ? { badge: '未登录', tone: 'warning', message: '快照显示 Antigravity 尚未登录账户。', snapshotHelp: true }
        : { badge: '未登录', tone: 'warning', message: 'Codex 尚未登录账户（只用 API Key 时没有套餐配额）。请在该设备终端执行 codex login 后刷新。' }
    case 'expired':
      return snapshot
        ? { badge: '登录过期', tone: 'warning', message: '快照记录的凭据已过期。', snapshotHelp: true }
        : { badge: '登录过期', tone: 'warning', message: 'Codex 登录凭据已过期，请重新执行 codex login 后刷新。' }
    case 'forbidden':
      return snapshot
        ? { badge: '无权限', tone: 'warning', message: '当前账户无权限读取 Antigravity 配额。' }
        : { badge: '无权限', tone: 'warning', message: '当前账户无权限读取套餐额度，或受团队策略限制。' }
    case 'unsupported':
      return { badge: '不支持', tone: 'neutral', message: snapshot ? '当前快照版本或账户类型暂不支持额度解析。' : '当前认证模式或账户类型暂不提供周期额度百分比。' }
    case 'quota_unknown':
      return {
        badge: '数值未知', tone: 'neutral',
        message: snapshot
          ? 'agy 没有返回可用额度（不计为 0%）。'
          : '已识别账户，但源端没有可用的已用/剩余百分比（显示 — ，不计为 0%）。',
        snapshotHelp: snapshot
      }
    case 'unavailable':
      return snapshot
        ? { badge: '暂不可用', tone: 'warning', message: '暂时无法读取 Antigravity 额度。请确认该设备 agy 已登录且能联网，再点右上角刷新。' }
        : { badge: '暂不可用', tone: 'warning', message: '暂时无法获取 Codex 额度，请稍后点右上角刷新重试。' }
    default:
      return { badge: '无数据', tone: 'neutral', message: '该来源暂未返回账户数据（无可用数据，不计为 0%）。' }
  }
}

/** A transport or protocol failure, phrased for one source card. */
export function quotaFailure(source: LocalQuotaSource, error: unknown): { badge: string; tone: Tone; message: string } {
  const name = quotaSourceName[source]
  const code = isRecord(error) && typeof error.code === 'string' ? error.code : ''
  if (code === 'unknown_method') {
    return {
      badge: '需重载插件', tone: 'warning',
      message: '工作进程还没有提供额度接口（v1），请重新加载本插件；下方会话统计不受影响。'
    }
  }
  if (code === 'timeout') return { badge: '暂不可用', tone: 'warning', message: `读取${name}额度超时，请稍后重试。` }
  if (code === 'unavailable') return { badge: '暂不可用', tone: 'warning', message: `${name} 额度服务暂时不可用，请稍后重试。` }
  if (code === 'rate_limited') return { badge: '暂不可用', tone: 'warning', message: '读取过于频繁，请稍后再试。' }
  if (code === 'capability_denied' || code === 'not_permitted') {
    return { badge: '暂不可用', tone: 'warning', message: '宿主拒绝了这次额度读取，请检查插件权限后重试。' }
  }
  // Do not surface arbitrary exception text from a quota adapter or CLI.
  return { badge: '暂不可用', tone: 'warning', message: `无法读取 ${name} 额度，请稍后重试。` }
}

export type QuotaPoolGroup = { key: string; title: string | null; pools: LocalQuotaPool[] }

/**
 * Group pools only when the source itself separates first- and third-party pools. A null origin is
 * never guessed from the pool label.
 */
export function groupPools(pools: LocalQuotaPool[]): QuotaPoolGroup[] {
  const hasFirst = pools.some((pool) => pool.origin === 'first_party')
  const hasThird = pools.some((pool) => pool.origin === 'third_party')
  const hasNull = pools.some((pool) => pool.origin === null)
  const distinguished = (hasFirst && (hasThird || hasNull)) || (hasThird && hasNull)
  if (!distinguished) return [{ key: 'all', title: null, pools }]
  return [
    hasFirst ? { key: 'first_party', title: '第一方模型', pools: pools.filter((pool) => pool.origin === 'first_party') } : null,
    hasThird ? { key: 'third_party', title: '第三方模型', pools: pools.filter((pool) => pool.origin === 'third_party') } : null,
    hasNull ? { key: 'unlabelled', title: '未标注归属', pools: pools.filter((pool) => pool.origin === null) } : null
  ].filter((group): group is NonNullable<typeof group> => group !== null)
}

/** Minutes as the source reports them; a missing period stays "当前周期" instead of a guess. */
export function quotaPeriod(durationMins: number | null): string {
  if (durationMins === null || !Number.isFinite(durationMins) || durationMins <= 0) return '当前周期'
  const mins = Math.round(durationMins)
  if (mins < 60) return `${mins}分钟`
  if (mins < 1440) {
    const hours = Math.floor(mins / 60)
    const rest = mins % 60
    return rest === 0 ? `${hours}小时` : `${hours}小时${rest}分`
  }
  const days = Math.floor(mins / 1440)
  const restHours = Math.round((mins % 1440) / 60)
  if (restHours === 0) return `${days}天`
  return restHours >= 24 ? `${days + 1}天` : `${days}天${restHours}小时`
}

/** `null` prints an em dash: an unreported percentage is never shown as 0%. */
export function quotaPercent(value: number | null, exact: boolean): string {
  if (value === null || !Number.isFinite(value)) return '—'
  if (value === 0) return '0%'
  if (value === 100) return '100%'
  if (!exact && value < 1) return '<1%'
  if (!exact && value > 99) return '>99%'
  const digits = exact ? 2 : 1
  const rounded = Number(value.toFixed(digits))
  if (rounded === 0) return exact ? '<0.01%' : '<1%'
  if (rounded === 100) return exact ? '>99.99%' : '>99%'
  return `${rounded}%`
}

function pad(value: number): string {
  return String(value).padStart(2, '0')
}

/** Local wall clock of a moment; exact mode shows the full date. */
export function quotaMoment(at: number, exact: boolean): string {
  const date = new Date(at)
  if (!Number.isFinite(date.getTime())) return '—'
  const clock = `${pad(date.getHours())}:${pad(date.getMinutes())}`
  if (!exact) return clock
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${clock}`
}

export function quotaDataAge(observedAt: number | null, exact: boolean, now = Date.now()): string {
  if (observedAt === null) return '暂无观测时间'
  const moment = quotaMoment(observedAt, exact)
  return exact ? `数据于 ${formatAgo(observedAt, now)} · ${moment}` : `数据于 ${formatAgo(observedAt, now)}`
}

/** Reset moment: same-day resets read as a clock time, later ones keep the date. */
export function quotaResetStamp(at: number, exact: boolean, now = Date.now()): string {
  const date = new Date(at)
  if (!Number.isFinite(date.getTime())) return '—'
  if (exact) return quotaMoment(at, true)
  const sameDay = new Date(now)
  if (date.getFullYear() === sameDay.getFullYear() && date.getMonth() === sameDay.getMonth() && date.getDate() === sameDay.getDate()) {
    return quotaMoment(at, false)
  }
  return `${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`
}

export function quotaTone(used: number | null, remaining: number | null): Tone {
  if ((used !== null && used >= 100) || remaining === 0) return 'danger'
  if ((used !== null && used >= 80) || (remaining !== null && remaining > 0 && remaining <= 20)) return 'warning'
  return 'neutral'
}

export function quotaExhausted(used: number | null, remaining: number | null): boolean {
  return (used !== null && used >= 100) || remaining === 0
}

export type QuotaDisplay = 'used' | 'remaining'

export function quotaValue(window: LocalQuotaWindow, mode: QuotaDisplay): number | null {
  return mode === 'remaining' ? window.remainingPercent : window.usedPercent
}

export function quotaModeLabel(mode: QuotaDisplay): string {
  return mode === 'remaining' ? '剩余' : '已用'
}

export function quotaValueText(value: number | null, mode: QuotaDisplay, exact: boolean): string {
  return `${quotaModeLabel(mode)} ${quotaPercent(value, exact)}`
}

/** Two-window glance for one account's pools; missing figures stay em dashes. */
export function quotaPoolsHeadline(pools: LocalQuotaPool[], exact: boolean, mode: QuotaDisplay, limit = 2): string {
  const pool = pools.find((entry) => entry.windows.some((window) => quotaValue(window, mode) !== null))
    ?? pools.find((entry) => entry.windows.length > 0)
  if (!pool) return '暂无可用额度数据（不计为 0%）'
  return pool.windows.slice(0, limit).map((window) =>
    `${quotaPeriod(window.durationMins)} ${quotaValueText(quotaValue(window, mode), mode, exact)}`).join(' · ')
}

/** Use source-provided family names or origin, never a numbered pool. */
export function antigravityPoolName(pool: LocalQuotaPool): string | null {
  const words = pool.label?.toLowerCase().split(/[^a-z0-9]+/u) ?? []
  const gemini = words.includes('gemini')
  const other = words.some((word) => word === 'claude' || word === 'gpt' || word === 'codex')
  if (gemini !== other) return gemini ? 'Gemini' : 'Claude/GPT'
  return pool.origin === 'first_party' ? '第一方' : pool.origin === 'third_party' ? '第三方' : null
}

const antigravitySummaryPeriods = [
  { durationMins: 300, label: '5h' },
  { durationMins: 10080, label: '7d' }
] as const

/** Canonical row order: model family first, then an explicit origin, and unknown last. */
const antigravitySummaryOrder = ['Gemini', 'Claude/GPT', '第一方', '第三方', '未标注'] as const

export type AntigravityModelQuota = { key: string; text: string }

/**
 * One compact row per model family, each listing the source's own 5h/7d windows. A window the
 * source did not report prints an em dash: it is never derived from the other window or from
 * another pool, and a repeated window keeps its first reported figure while the expanded pool
 * list still shows every one.
 */
export function antigravityModelQuotas(pools: LocalQuotaPool[], exact: boolean, mode: QuotaDisplay): AntigravityModelQuota[] {
  const figures = new Map<string, Map<number, string>>()
  for (const pool of pools) {
    const name = antigravityPoolName(pool) ?? '未标注'
    const periods = figures.get(name) ?? new Map<number, string>()
    figures.set(name, periods)
    for (const window of pool.windows) {
      const period = antigravitySummaryPeriods.find((entry) => entry.durationMins === window.durationMins)
      if (!period || periods.has(period.durationMins)) continue
      periods.set(period.durationMins, quotaPercent(quotaValue(window, mode), exact))
    }
  }
  const rank = (name: string): number => {
    const index = antigravitySummaryOrder.indexOf(name as (typeof antigravitySummaryOrder)[number])
    return index === -1 ? antigravitySummaryOrder.length : index
  }
  return [...figures]
    .filter(([, periods]) => periods.size > 0)
    .sort(([left], [right]) => rank(left) - rank(right))
    .map(([name, periods]) => ({
      key: name,
      text: `${name}: ${antigravitySummaryPeriods.map((period) => `${period.label} ${periods.get(period.durationMins) ?? '—'}`).join(' · ')}`
    }))
}

export function quotaSummaryAccount(result: LocalQuotaResult): LocalQuotaAccount | undefined {
  return result.accounts.find((entry) => !entry.stale && hasQuotaNumbers(entry)) ?? result.accounts.find(hasQuotaNumbers)
}

/** Two-window glance for a source card; missing figures stay em dashes. */
export function quotaHeadline(result: LocalQuotaResult, exact: boolean, mode: QuotaDisplay, limit = 2): string {
  const account = quotaSummaryAccount(result)
  const pools = account?.pools ?? result.accounts.flatMap((entry) => entry.pools)
  const headline = quotaPoolsHeadline(pools, exact, mode, limit)
  return account?.stale && !result.stale ? `${headline}（该账户数据已过期）` : headline
}

export function quotaAccountName(account: LocalQuotaAccount, index: number): string {
  return account.label ?? `账户 ${index + 1}`
}

export type AntigravityActive = { kind: 'known'; name: string } | { kind: 'none' } | { kind: 'unknown' }

/**
 * Which linked account the companion reported as the current local Pi account. Only a verified
 * `active: true` is shown by name; without one the header says so instead of guessing from the
 * account order.
 */
export function antigravityActive(result: LocalQuotaResult): AntigravityActive {
  const verified = result.accounts.filter((account) => typeof account.active === 'boolean')
  const current = verified.find((account) => account.active === true)
  if (current) return { kind: 'known', name: current.displayName ?? quotaAccountName(current, result.accounts.indexOf(current)) }
  return verified.length > 0 ? { kind: 'none' } : { kind: 'unknown' }
}

/** Switching is offered only where the companion verified this account is not the current one. */
export function antigravitySwitchable(account: LocalQuotaAccount): boolean {
  return account.active === false
}

export function hasQuotaNumbers(account: LocalQuotaAccount): boolean {
  return account.pools.some((pool) => pool.windows.some((window) => window.usedPercent !== null || window.remainingPercent !== null))
}

export function hasQuotaObservation(account: LocalQuotaAccount): boolean {
  return account.observedAt !== null || hasQuotaNumbers(account)
}

export function quotaProgressLabel(source: LocalQuotaSource, account: string | null, pool: string | null, period: string, valueText: string): string {
  const parts = [quotaSourceName[source]]
  if (account) parts.push(account)
  if (pool) parts.push(pool)
  return [...parts, period, valueText].join(' ')
}