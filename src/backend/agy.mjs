import { execFile } from 'node:child_process'
import { constants, existsSync } from 'node:fs'
import { mkdtemp, open, rm } from 'node:fs/promises'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { applySystemProxy } from './antigravity-refresh.mjs'
import { quotaProxyEnvironment, readQuotaProxyEnv } from './quota-proxy.mjs'

const run = promisify(execFile)
const DEFAULT_CACHE_TTL = 60_000
const timeoutMs = 25_000, outputLimit = 1024 * 1024
const AUTH_RESULT_RE = /\bapplyAuthResult:\s*email=([^,\r\n]*)/
const OAUTH_SUCCESS_RE = /\bOAuth:\s*authenticated successfully as ([^\r\n]*)/
const safeText = (x, max = 128) => typeof x === 'string' && x.length <= max && !/[\u0000-\u001f\u007f-\u009f]/u.test(x) ? x : null
const cleanDisplayName = raw => {
  if (typeof raw !== 'string' || /[\u0000-\u001f\u007f-\u009f]/u.test(raw)) return null
  const trimmed = raw.trim()
  return trimmed && safeText(trimmed) ? trimmed : null
}
const cleanAuthEmail = raw => {
  const name = cleanDisplayName(raw)
  return name && !/[\s,]/u.test(name) ? name : null
}
// agy uses the Unix epoch for some windows without a reset time.
const timestamp = x => {
  const at = typeof x === 'number' ? x : typeof x === 'string' ? Date.parse(x) : NaN
  return Number.isFinite(at) && at > 0 ? at : null
}

/** Extract the last valid signed-in account email from an agy runtime log. */
export function parseAgyAuthEmail(logText) {
  if (typeof logText !== 'string' || !logText) return null
  let email = null
  for (const line of logText.split(/\r?\n/)) {
    for (const pattern of [AUTH_RESULT_RE, OAUTH_SUCCESS_RE]) {
      const match = pattern.exec(line)
      const candidate = match ? cleanAuthEmail(match[1]) : null
      if (candidate) email = candidate
    }
  }
  return email
}

async function readAgyLog(logPath) {
  let handle
  try {
    handle = await open(logPath, constants.O_RDONLY | constants.O_NONBLOCK)
    const stats = await handle.stat()
    if (!stats.isFile()) return null
    const limit = Math.min(stats.size, outputLimit)
    if (limit <= 0) return ''
    const buffer = Buffer.allocUnsafe(limit)
    let filled = 0
    while (filled < limit) {
      const { bytesRead } = await handle.read(buffer, filled, limit - filled, filled)
      if (!bytesRead) break
      filled += bytesRead
    }
    return buffer.toString('utf8', 0, filled)
  } catch {
    return null
  } finally {
    await handle?.close().catch(() => {})
  }
}

export function parseAgyUsage(value, observedAt = Date.now(), displayName = null) {
  const data = value?.command?.data
  if (value?.command?.name !== 'usage' || value?.status !== 'SUCCESS' || !Array.isArray(data?.groups) || data.groups.length > 64) return null
  const pools = []
  for (const group of data.groups) {
    if (!safeText(group?.name) || !Array.isArray(group.buckets) || group.buckets.length > 64) throw new Error('invalid agy usage response')
    const windows = new Map()
    for (const b of group.buckets) {
      if (!safeText(b?.id) || !safeText(b.name) || !['5h', 'weekly'].includes(b.window)) throw new Error('invalid agy usage bucket')
      const f = b.remaining_fraction
      const remaining = typeof f === 'number' && Number.isFinite(f) && f >= 0 && f <= 1 ? f * 100 : null
      windows.set(b.window, { durationMins: b.window === '5h' ? 300 : 10080, usedPercent: remaining === null ? null : 100 - remaining, remainingPercent: remaining, resetsAt: timestamp(b.reset_time) })
    }
    if (windows.size) pools.push({ id: `agy-group-${pools.length + 1}`, label: group.name, origin: null, windows: [...windows.values()] })
  }
  if (!pools.length) return null
  const accountName = cleanDisplayName(displayName)
  return {
    version: 1,
    source: 'antigravity',
    observedAt,
    stale: false,
    issue: null,
    accounts: [{
      id: 'agy-local',
      label: '本机 agy',
      ...(accountName ? { displayName: accountName } : {}),
      observedAt,
      stale: false,
      issue: null,
      pools,
    }],
  }
}
export async function queryAgy({ signal, executable } = {}) {
  signal?.throwIfAborted()
  const localBin = join(homedir(), '.local', 'bin', 'agy')
  const command = executable ?? (process.platform === 'win32' ? 'agy.exe' : existsSync(localBin) ? localBin : 'agy')
  const proxy = await readQuotaProxyEnv()
  const env = proxy ? quotaProxyEnvironment(process.env, proxy) : { ...process.env }
  await applySystemProxy(env, signal)
  signal?.throwIfAborted()
  const tempDir = await mkdtemp(join(tmpdir(), 'orca-agy-log-'))
  const logPath = join(tempDir, 'agy.log')
  try {
    const pending = run(command, ['-p', '/usage', '--output-format', 'json', '--print-timeout', '20s', '--log-file', logPath], {
      shell: false, windowsHide: true, signal, env, timeout: timeoutMs, maxBuffer: outputLimit, killSignal: 'SIGKILL',
    })
    pending.child.stdin?.end()
    const { stdout } = await pending
    signal?.throwIfAborted()
    const parsed = JSON.parse(stdout)
    const logText = await readAgyLog(logPath)
    const displayName = logText === null ? null : parseAgyAuthEmail(logText)
    return parseAgyUsage(parsed, Date.now(), displayName)
  } finally {
    await rm(tempDir, { recursive: true, force: true }).catch(() => {})
  }
}

export function createAgyQuotaReader({ cacheTtlMs = DEFAULT_CACHE_TTL, now = () => Date.now(), query = queryAgy } = {}) {
  let cached = null
  const empty = issue => ({ version: 1, source: 'antigravity', observedAt: null, stale: false, issue, accounts: [] })
  return async function readAgyQuota({ forceRefresh = false, signal } = {}) {
    signal?.throwIfAborted()
    if (!forceRefresh && cached && now() - cached.at < cacheTtlMs) return cached.result
    try {
      const result = await query({ signal })
      signal?.throwIfAborted()
      if (result && result.accounts.length > 0 && !result.issue) {
        cached = { at: now(), result }
        return result
      }
      cached = null
      return empty('quota_unknown')
    } catch (error) {
      signal?.throwIfAborted()
      if (forceRefresh) cached = null
      return empty(error?.code === 'ENOENT' ? 'cli_unavailable' : 'unavailable')
    }
  }
}
