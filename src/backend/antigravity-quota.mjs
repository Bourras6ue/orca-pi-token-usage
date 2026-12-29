import { constants } from 'node:fs'
import { open, stat } from 'node:fs/promises'
import { homedir } from 'node:os'
import { dirname, join, resolve } from 'node:path'

/** Written by the Pi Antigravity plugin; this module only ever reads it. */
export const SNAPSHOT_FILE = 'antigravity-quota-v1.json'
/** Older than this, an observation no longer describes the current quota state. */
export const DEFAULT_MAX_AGE_MS = 6 * 60 * 60 * 1000
export const DEFAULT_CACHE_MS = 30 * 1000

const SNAPSHOT_BYTES = 256 * 1024
const ACCOUNT_LIMIT = 64
const POOL_LIMIT = 32
const WINDOW_LIMIT = 16
// Only shapes the writer generates are accepted, so a hand-edited or carried-over value
// cannot smuggle a path, an address, or a credential through a whitelisted field.
const ACCOUNT_ID = /^acct-[a-f0-9]{16}$/u
const POOL_ID = /^pool-[a-f0-9]{16}$/u
const ALIAS = /^account-\d{1,3}$/u
const POOL_LABEL = /^[\p{L}\p{N}][\p{L}\p{N} ._+()-]{0,39}$/u
const CREDENTIAL_SHAPE = /\b(?:ya29\.|AIza|1\/\/|4\/0)/u
const SNAPSHOT_KEYS = ['version', 'source', 'observedAt', 'stale', 'issue', 'accounts']
const ACCOUNT_KEYS = ['id', 'label', 'observedAt', 'stale', 'issue', 'pools']
const POOL_KEYS = ['id', 'label', 'origin', 'windows']
const WINDOW_KEYS = ['durationMins', 'usedPercent', 'remainingPercent', 'resetsAt']
const ISSUES = new Set([
  'cli_unavailable', 'snapshot_missing', 'snapshot_invalid', 'auth_required', 'expired',
  'forbidden', 'unsupported', 'quota_unknown', 'unavailable',
])
const ORIGINS = new Set(['first_party', 'third_party'])

class SnapshotError extends Error {
  constructor(reason) {
    super(`Antigravity quota snapshot is ${reason}`)
    this.reason = reason
  }
}

function record(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? value : null
}

function finite(value) {
  return typeof value === 'number' && Number.isFinite(value)
}

function hasKeys(value, keys) {
  return keys.every((key) => Object.hasOwn(value, key))
}

/** Timestamps, percentages, and periods return `undefined` when the value is unusable. */
function millis(value) {
  if (value === null) return null
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : undefined
}

function percent(value) {
  if (value === null) return null
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 && value <= 100
    ? Math.round(value * 10) / 10
    : undefined
}

function minutes(value) {
  if (value === null) return null
  return typeof value === 'number' && Number.isFinite(value) && value > 0
    ? Math.round(value * 10) / 10
    : undefined
}

function issueOrNull(value) {
  if (value === null) return null
  return typeof value === 'string' && ISSUES.has(value) ? value : undefined
}

function aliasOrNull(value) {
  return value === null ? null : typeof value === 'string' && ALIAS.test(value) ? value : undefined
}

/**
 * A source pool name is display text: names only, never a path, an address, or a token.
 * An unusable name is dropped, not fatal, because it carries no numbers.
 */
function labelOrNull(value) {
  if (typeof value !== 'string') return null
  const trimmed = value.normalize('NFC').trim()
  if (trimmed === 'Claude/GPT') return trimmed
  if (!POOL_LABEL.test(trimmed) || CREDENTIAL_SHAPE.test(trimmed)) return null
  return trimmed
}

function readWindow(raw) {
  const entry = record(raw)
  if (!entry || !hasKeys(entry, WINDOW_KEYS)) return null
  const durationMins = minutes(entry.durationMins)
  const usedPercent = percent(entry.usedPercent)
  const remainingPercent = percent(entry.remainingPercent)
  const resetsAt = millis(entry.resetsAt)
  if ([durationMins, usedPercent, remainingPercent, resetsAt].includes(undefined)) return null
  return { durationMins, usedPercent, remainingPercent, resetsAt }
}

function readPools(rawPools) {
  if (!Array.isArray(rawPools) || rawPools.length > POOL_LIMIT) return null
  const pools = []
  const seen = new Set()
  for (const raw of rawPools) {
    const entry = record(raw)
    if (!entry || !hasKeys(entry, POOL_KEYS)) return null
    // A repeated id or a foreign id means the file cannot be trusted as one report.
    if (typeof entry.id !== 'string' || !POOL_ID.test(entry.id) || seen.has(entry.id)) return null
    seen.add(entry.id)
    if (!Array.isArray(entry.windows) || entry.windows.length > WINDOW_LIMIT) return null
    const windows = []
    for (const window of entry.windows) {
      const parsed = readWindow(window)
      if (!parsed) return null
      windows.push(parsed)
    }
    const origin = entry.origin === null || ORIGINS.has(entry.origin) ? entry.origin : undefined
    if (origin === undefined) return null
    pools.push({ id: entry.id, label: labelOrNull(entry.label), origin, windows })
  }
  return pools
}

function readAccount(raw) {
  const entry = record(raw)
  if (!entry || !hasKeys(entry, ACCOUNT_KEYS)) return null
  if (typeof entry.id !== 'string' || !ACCOUNT_ID.test(entry.id)) return null
  if (typeof entry.stale !== 'boolean') return null
  const label = aliasOrNull(entry.label)
  const observedAt = millis(entry.observedAt)
  const issue = issueOrNull(entry.issue)
  const pools = readPools(entry.pools)
  if (label === undefined || observedAt === undefined || issue === undefined || !pools) return null
  return { id: entry.id, label, observedAt, stale: entry.stale, issue, pools }
}

/** Rebuilds the snapshot from whitelisted, typed fields, so no extra key reaches a caller. */
function parseSnapshot(text) {
  let value
  try {
    value = JSON.parse(text)
  } catch {
    return null
  }
  const snapshot = record(value)
  if (!snapshot || !hasKeys(snapshot, SNAPSHOT_KEYS)) return null
  if (snapshot.version !== 1 || snapshot.source !== 'antigravity') return null
  if (typeof snapshot.stale !== 'boolean') return null
  const observedAt = millis(snapshot.observedAt)
  const issue = issueOrNull(snapshot.issue)
  if (observedAt === undefined || issue === undefined) return null
  if (!Array.isArray(snapshot.accounts) || snapshot.accounts.length > ACCOUNT_LIMIT) return null
  const accounts = []
  const seen = new Set()
  for (const raw of snapshot.accounts) {
    const account = readAccount(raw)
    if (!account || seen.has(account.id)) return null
    seen.add(account.id)
    accounts.push(account)
  }
  // An empty list clears whatever the panel shows, so only the exact confirmed shape
  // may say that: no accounts, not stale, no issue, and nothing observed. Any other
  // empty list stays a failure with its own reason and never clears retained numbers.
  const emptyConfirmed = accounts.length === 0
    && snapshot.stale === false && issue === null && observedAt === null
  return {
    version: 1,
    source: 'antigravity',
    observedAt,
    stale: snapshot.stale,
    issue,
    accounts,
    emptyConfirmed,
  }
}

/**
 * Windows reports a path under a regular file as ENOENT where POSIX reports ENOTDIR, so an ENOENT
 * alone cannot say whether a snapshot was never written or cannot exist at all.
 */
async function parentIsNotDirectory(dir) {
  try {
    return !(await stat(dir)).isDirectory()
  } catch {
    return false
  }
}

async function readSnapshotText(file) {
  let handle
  try {
    handle = await open(file, constants.O_RDONLY | constants.O_NONBLOCK)
  } catch (error) {
    if (error?.code === 'ENOENT') {
      if (!(await parentIsNotDirectory(dirname(file)))) return null
    } else if (error?.code !== 'ENOTDIR') {
      throw error
    }
    // The agent directory is a file or the path runs through one: that is not "no snapshot".
    throw new SnapshotError('snapshot_invalid')
  }
  try {
    const stats = await handle.stat()
    if (!stats.isFile() || stats.size > SNAPSHOT_BYTES) throw new SnapshotError('snapshot_invalid')
    const buffer = Buffer.allocUnsafe(SNAPSHOT_BYTES + 1)
    let filled = 0
    while (filled < buffer.length) {
      const { bytesRead } = await handle.read(buffer, filled, buffer.length - filled, filled)
      if (!bytesRead) break
      filled += bytesRead
    }
    if (filled > SNAPSHOT_BYTES) throw new SnapshotError('snapshot_invalid')
    return buffer.toString('utf8', 0, filled)
  } finally {
    await handle.close()
  }
}

function expandDirectory(path) {
  if (path === '~') return homedir()
  if (path.startsWith('~/') || (process.platform === 'win32' && path.startsWith('~\\'))) {
    return join(homedir(), path.slice(2))
  }
  return resolve(path)
}

export function antigravityAgentDirectory() {
  const configured = process.env.PI_CODING_AGENT_DIR
  if (configured?.trim()) return expandDirectory(configured.trim())
  return join(homedir(), '.pi', 'agent')
}

function expired(account, at, maxAgeMs) {
  if (account.observedAt !== null && at - account.observedAt > maxAgeMs) return true
  const resets = account.pools.flatMap((pool) => pool.windows).map((window) => window.resetsAt)
    .filter((value) => value !== null)
  // A record whose every reported reset has already happened no longer describes now.
  return resets.length > 0 && resets.every((value) => value <= at)
}

function copyAccount(account) {
  return {
    ...account,
    pools: account.pools.map((pool) => ({
      ...pool,
      windows: pool.windows.map((window) => ({ ...window })),
    })),
  }
}

function newest(accounts) {
  let best = null
  for (const account of accounts) {
    if (account.observedAt !== null && (best === null || account.observedAt > best)) {
      best = account.observedAt
    }
  }
  return best
}

function hasNumbers(account) {
  return account.pools.some((pool) => pool.windows.some(
    (window) => window.remainingPercent !== null || window.usedPercent !== null,
  ))
}

/**
 * A failing account reuses only its own earlier numbers: retention is keyed by the
 * opaque account id, so one account's values can never be shown for another, and an
 * account missing from the new snapshot is gone instead of being carried over.
 */
function carryAccounts(snapshot, previous) {
  if (!previous) return snapshot
  return {
    ...snapshot,
    accounts: snapshot.accounts.map((account) => {
      if (account.observedAt !== null || hasNumbers(account)) return account
      const earlier = previous.accounts.find((entry) => entry.id === account.id)
      if (!earlier || earlier.observedAt === null || !hasNumbers(earlier)) return account
      return {
        ...account,
        observedAt: earlier.observedAt,
        stale: true,
        pools: copyAccount(earlier).pools,
      }
    }),
  }
}

/** Applies current staleness to a stored result without mutating the cached copy. */
function present(result, at, maxAgeMs) {
  const accounts = result.accounts.map((account) => ({
    ...copyAccount(account),
    stale: account.stale || expired(account, at, maxAgeMs),
  }))
  const fresh = accounts.length === 0
    ? !result.stale && result.issue === null
    : accounts.some((account) => !account.stale)
  return {
    version: 1,
    source: 'antigravity',
    observedAt: result.observedAt ?? newest(accounts),
    stale: !fresh,
    // A record can be stale because a reset has passed rather than because a read
    // failed; that is reported through `stale` and leaves the issue unset.
    issue: fresh ? null : result.issue ?? accounts.find((account) => account.issue !== null)?.issue ?? null,
    accounts,
  }
}

function failedFrom(result, reason) {
  return {
    ...result,
    stale: true,
    issue: reason,
    accounts: result.accounts.map((account) => ({ ...account, stale: true })),
  }
}

function emptyResult(reason) {
  return {
    version: 1, source: 'antigravity', observedAt: null, stale: true, issue: reason, accounts: [],
  }
}

/**
 * Reads the Pi Antigravity quota snapshot this device already holds. The reader opens
 * one whitelisted JSON file and nothing else: no Pi credential store, no network call,
 * no workspace or paired-server path. Last successful values are held for the life of
 * the reader, so an unreadable file keeps the previous numbers and marks them stale.
 *
 * Caching is anchored on the last successful read, never on the last attempt: a failed
 * refresh must not look healthy to the next plain read, and must not extend the window.
 * Attempts commit in sequence order, so a slower request cannot replace a newer one.
 */
export function createAntigravityQuotaReader(options = {}) {
  const now = typeof options.now === 'function' ? options.now : Date.now
  const maxAgeMs = finite(options.maxAgeMs) && options.maxAgeMs >= 0 ? options.maxAgeMs : DEFAULT_MAX_AGE_MS
  const cacheMs = finite(options.cacheMs) && options.cacheMs >= 0 ? options.cacheMs : DEFAULT_CACHE_MS
  const directory = typeof options.agentDir === 'string' && options.agentDir.trim() ? options.agentDir : null
  // Test seam: the file read is the only I/O this module performs.
  const readFile = typeof options.readSnapshot === 'function' ? options.readSnapshot : readSnapshotText
  const refresh = options.refreshSnapshot
  let lastGood = null
  let lastGoodAt = Number.NEGATIVE_INFINITY
  let lastAttempt = null
  let attemptSeq = 0
  let committedSeq = 0

  function commit(sequence, outcome) {
    if (sequence < committedSeq) return false
    committedSeq = sequence
    lastAttempt = outcome
    return true
  }

  /** The committed state: the newest observation plus the newest attempt's outcome. */
  function serveCommitted(at) {
    if (!lastGood) return emptyResult(lastAttempt?.issue ?? 'snapshot_missing')
    const base = present(lastGood, at, maxAgeMs)
    return lastAttempt && lastAttempt.ok === false ? failedFrom(base, lastAttempt.issue) : base
  }

  function lastResult(reason, at) {
    if (!lastGood) return emptyResult(reason)
    // Keep the last successful values and their times, but report them as expired.
    return failedFrom(present(lastGood, at, maxAgeMs), reason)
  }

  return async function read(request = {}) {
    const signal = request?.signal
    signal?.throwIfAborted?.()
    const at = now()
    const sequence = ++attemptSeq
    if (request?.forceRefresh !== true && (lastAttempt?.refreshFailure || (lastGood && at - lastGoodAt < cacheMs))) {
      return serveCommitted(at)
    }
    const agentDir = directory ? expandDirectory(directory) : antigravityAgentDirectory()
    const file = join(agentDir, SNAPSHOT_FILE)
    let refreshIssue = null
    if (request?.forceRefresh === true && refresh) {
      try {
        refreshIssue = await refresh({ agentDir, signal })
      } catch (error) {
        if (signal?.aborted || error?.name === 'AbortError') throw error
        refreshIssue = 'unavailable'
      }
      signal?.throwIfAborted?.()
    }
    let text
    let outcome = null
    try {
      text = await readFile(file)
    } catch (error) {
      if (signal?.aborted || error?.name === 'AbortError') throw error
      outcome = { ok: false, reason: error instanceof SnapshotError ? error.reason : 'unavailable' }
    }
    signal?.throwIfAborted?.()
    if (!outcome) {
      if (text === null) {
        outcome = { ok: false, reason: 'snapshot_missing' }
      } else {
        const snapshot = parseSnapshot(text)
        if (!snapshot) {
          outcome = { ok: false, reason: 'snapshot_invalid' }
        } else if (!snapshot.accounts.length && !snapshot.emptyConfirmed) {
          // An empty list without the confirmed shape is a failed read, not an unlink.
          // It has to settle as a failure before the commit, so a plain read inside the
          // cache window keeps reporting it instead of republishing the old numbers.
          outcome = { ok: false, reason: snapshot.issue ?? 'unavailable' }
        } else {
          outcome = { ok: true, snapshot }
        }
      }
    }
    if (refreshIssue !== null) {
      if (!commit(sequence, { ok: false, issue: refreshIssue, refreshFailure: true })) return serveCommitted(at)
      // A fresh worker can still show the persisted observation, but never as a successful refresh.
      if (!lastGood && outcome.ok) lastGood = outcome.snapshot
      return lastResult(refreshIssue, at)
    }
    const newestAttempt = commit(sequence, outcome.ok
      ? { ok: true, issue: null }
      : { ok: false, issue: outcome.reason })
    if (!newestAttempt) return serveCommitted(at)
    if (!outcome.ok) return lastResult(outcome.reason, at)
    // `emptyConfirmed` is a parse-time flag, not part of the stored snapshot.
    const snapshot = { ...outcome.snapshot }
    delete snapshot.emptyConfirmed
    lastGood = snapshot.accounts.length ? carryAccounts(snapshot, lastGood) : snapshot
    lastGoodAt = at
    return present(lastGood, at, maxAgeMs)
  }
}