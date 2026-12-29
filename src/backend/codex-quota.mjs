import { spawn } from 'node:child_process'
import { statSync } from 'node:fs'
import { win32 } from 'node:path'
import { StringDecoder } from 'node:string_decoder'
import { QuotaProxyConfigError, quotaProxyEnvironment, readQuotaProxyEnv } from './quota-proxy.mjs'

// Codex CLI 0.172.0 reads ChatGPT quota through its own app-server session:
// initialize → initialized → account/rateLimits/read. Upstream handler:
// https://github.com/openai/codex/blob/rust-v0.172.0/codex-rs/app-server/src/request_processors/account_processor.rs#L1205-L1247
const SOURCE = 'codex'
const VERSION = 1
// A policy is only a routing preference the user picked; nothing here retries another route.
const POLICIES = new Set(['inherit', 'enable', 'disable'])
const PROXY_FLAG = 'features.respect_system_proxy'
// The npm package keeps the platform binary in an optional dependency, one target triple each.
const CODEX_PACKAGE = '@openai/codex'
const CODEX_WINDOWS_TARGETS = [
  { arch: 'x64', package: '@openai/codex-win32-x64', triple: 'x86_64-pc-windows-msvc' },
  { arch: 'arm64', package: '@openai/codex-win32-arm64', triple: 'aarch64-pc-windows-msvc' },
]
const WINDOWS_EXECUTABLE = 'codex.exe'
// A confirmed failure of this machine's CLI login is not a per-route problem: the numbers read with
// that session are void for every proxy policy until the CLI accepts a login again.
const IDENTITY_ISSUES = new Set(['auth_required', 'expired'])
const CLIENT_INFO = { name: 'orca-pi-token-usage', title: 'Pi Token 用量', version: '1' }
const RATE_LIMITS_METHOD = 'account/rateLimits/read'
const DEFAULT_TIMEOUT = 15_000
const DEFAULT_CACHE_TTL = 60_000
const ID_LIMIT = 64
const LABEL_LIMIT = 64
const MAX_POOLS = 16
const MAX_WINDOWS = 8
const MAX_LINE_BYTES = 256 * 1024
const MAX_RESPONSE_BYTES = 512 * 1024
// Unix seconds from 2001-09 to 2286; anything else is treated as unreported rather than guessed.
const MIN_UNIX_SECONDS = 1e9
const MAX_UNIX_SECONDS = 1e10
const CONTROL = /[\u0000-\u001f\u007f-\u009f]/u

class QuotaFailure extends Error {
  constructor(issue) {
    super(issue)
    this.issue = issue
  }
}

const object = (value) => value !== null && typeof value === 'object' && !Array.isArray(value)
const finite = (value) => typeof value === 'number' && Number.isFinite(value)
const round = (value) => Math.round(value * 100) / 100

function text(value, limit) {
  return typeof value === 'string' && value.trim() && value.length <= limit && !CONTROL.test(value) ? value.trim() : null
}

// Only the mapped issue leaves this module: no response topics, backend messages or account data.
function issueForRpcError(error) {
  if (!object(error)) return 'unavailable'
  const code = error.code
  const message = typeof error.message === 'string' ? error.message.toLowerCase() : ''
  // Order matters: "codex account authentication required" must not degrade into a generic failure.
  if (/authentication required|not logged in|login required|log in|sign in/.test(message)) return 'auth_required'
  if (/expired/.test(message)) return 'expired'
  if (/forbidden|unauthori[sz]ed|(?:\b401\b)|(?:\b403\b)/.test(message)) return 'forbidden'
  if (/no snapshots returned|rate limits? (?:are )?(?:not available|unavailable)/.test(message)) return 'snapshot_missing'
  if (code === -32601) return 'unsupported'
  if (code === -32602) return 'snapshot_invalid'
  if (code === -32600) return 'unsupported'
  return 'unavailable'
}

function spawnIssue(error) {
  switch (error?.code) {
    case 'ENOENT': case 'EACCES': case 'EPERM': case 'ENOEXEC': return 'cli_unavailable'
    default: return 'unavailable'
  }
}

// The read must use the CLI's own ChatGPT session: drop inherited API-key credentials that
// would authenticate it differently, plus this host's Orca pairing secrets.
function cleanEnvironment(base) {
  const env = { ...base }
  for (const key of Object.keys(env)) {
    if (/^(OPENAI_API_KEY|CODEX_API_KEY|ORCA_PAIRING_CODE|ORCA_REMOTE_PAIRING|ORCA_ENVIRONMENT|ORCA_CLI_COMMAND)$/iu.test(key)) {
      delete env[key]
    }
  }
  env.GIT_TERMINAL_PROMPT = '0'
  return env
}

function fileAvailable(file) {
  try {
    return statSync(file).isFile()
  } catch {
    return false
  }
}

// Windows environment variables are case-insensitive, and PATH arrives under any casing.
function environmentValue(env, name) {
  const key = Object.keys(env).find((entry) => entry.toLowerCase() === name)
  const value = key === undefined ? undefined : env[key]
  return typeof value === 'string' ? value.trim() : ''
}

function windowsPathDirectories(env) {
  return environmentValue(env, 'path').split(';')
    .map((entry) => entry.trim().replace(/^"(.*)"$/u, '$1').trim())
    .filter((entry) => entry && win32.isAbsolute(entry))
}

// npm puts its `codex.cmd`/`codex.ps1` shims in the global prefix, beside the `node_modules` that
// holds the package. These are the prefixes npm uses when that prefix is not the PATH entry itself.
function windowsNpmPrefixes(env) {
  const prefixes = []
  const configured = environmentValue(env, 'npm_config_prefix')
  if (configured) prefixes.push(configured)
  const userProfile = environmentValue(env, 'userprofile')
  const roaming = environmentValue(env, 'appdata') || (userProfile && win32.join(userProfile, 'AppData', 'Roaming'))
  if (roaming) prefixes.push(win32.join(roaming, 'npm'))
  const programFiles = environmentValue(env, 'programfiles')
  if (programFiles) prefixes.push(win32.join(programFiles, 'nodejs'))
  return prefixes.filter((prefix) => win32.isAbsolute(prefix))
}

function windowsPackageBinaries(root, target) {
  const tail = ['vendor', target.triple, 'bin', WINDOWS_EXECUTABLE]
  const platform = target.package.split('/')
  return [
    // The layout npm creates for the optional dependency, nested under the installed package.
    win32.join(root, 'node_modules', ...platform, ...tail),
    // Hoisted next to `@openai/codex` when npm shares one node_modules.
    win32.join(win32.dirname(win32.dirname(root)), ...platform, ...tail),
    // The fallback `bin/codex.js` itself looks for.
    win32.join(root, ...tail),
  ]
}

// Windows cannot start the npm `codex.cmd`/`codex.ps1` shim with `shell: false`, so the default
// entry point is resolved to the native executable the shim would run. The resolution only picks a
// file: the child is still started without a shell, and login, proxy and RPC handling stay as they
// are. Everywhere else the entry point is already executable and is returned untouched.
export function resolveCodexCommand({ command = 'codex', platform = process.platform, arch = process.arch,
  env = process.env, available = fileAvailable } = {}) {
  if (platform !== 'win32') return command
  // An architecture without a published package leaves both known triples to the file check; a
  // binary of the wrong architecture would fail at start, which the read reports as unavailable.
  const targets = CODEX_WINDOWS_TARGETS.some((target) => target.arch === arch)
    ? CODEX_WINDOWS_TARGETS.filter((target) => target.arch === arch)
    : CODEX_WINDOWS_TARGETS
  const roots = [
    ...windowsPathDirectories(env).map((directory) => ({ directory, root: win32.join(directory, 'node_modules', CODEX_PACKAGE) })),
    ...windowsNpmPrefixes(env).map((prefix) => ({ directory: prefix, root: win32.join(prefix, 'node_modules', CODEX_PACKAGE) })),
  ]
  const seen = new Set()
  const found = (file) => {
    // Windows paths compare case-insensitively, so one candidate is checked once.
    const key = file.toLowerCase()
    if (seen.has(key)) return false
    seen.add(key)
    return available(file)
  }
  for (const { directory, root } of roots) {
    // A native install puts `codex.exe` on PATH directly; PATH order decides against a package.
    const direct = win32.join(directory, WINDOWS_EXECUTABLE)
    if (found(direct)) return direct
    for (const target of targets) {
      for (const file of windowsPackageBinaries(root, target)) if (found(file)) return file
    }
  }
  return command
}

function spawnConnection({ command, args, env, timeoutMs, signal }) {
  signal?.throwIfAborted()
  // On POSIX the `codex` entry point is the npm launcher, which runs the native binary as its own
  // child. A new POSIX process group lets cancellation reach those children; nothing walks a wider
  // process tree, and Windows has no equivalent here. Detaching also means no terminal signal
  // reaches the CLI, so cleanup depends on close() below.
  const detached = process.platform !== 'win32'
  const child = spawn(command, args, {
    stdio: ['pipe', 'pipe', 'ignore'], shell: false, windowsHide: true, detached,
    env: cleanEnvironment(env ?? process.env),
  })
  const decoder = new StringDecoder('utf8')
  const pending = new Map()
  let buffer = ''
  let bytes = 0
  let nextId = 1
  let failure
  let killed = false

  const kill = () => {
    // One kill per connection: the exit handler must not aim a second group signal at a pid that
    // may already have been reused.
    if (killed) return
    killed = true
    if (detached && child.pid) {
      try {
        process.kill(-child.pid, 'SIGKILL')
        return
      } catch {
        // The group never formed (an early spawn error) or is already empty.
      }
    }
    if (child.exitCode !== null || child.signalCode !== null) return
    try {
      child.kill('SIGKILL')
    } catch {
      // The process is already gone; nothing else to release.
    }
  }
  const timer = setTimeout(() => stop(new QuotaFailure('unavailable')), timeoutMs)

  function stop(error) {
    if (failure) return
    failure = error
    clearTimeout(timer)
    signal?.removeEventListener('abort', onAbort)
    for (const { reject } of pending.values()) reject(error)
    pending.clear()
    kill()
  }
  function onAbort() {
    stop(signal.reason instanceof Error ? signal.reason : new QuotaFailure('unavailable'))
  }
  signal?.addEventListener('abort', onAbort, { once: true })

  function receive(line) {
    let message
    try {
      message = JSON.parse(line)
    } catch {
      return // CLI log lines on stdout are not part of the protocol.
    }
    if (!object(message) || message.id === undefined || message.id === null) return
    const entry = pending.get(message.id)
    if (!entry) return
    pending.delete(message.id)
    if (message.error !== undefined && message.error !== null) entry.reject(new QuotaFailure(issueForRpcError(message.error)))
    else entry.resolve(message.result)
  }

  child.on('error', (error) => stop(new QuotaFailure(spawnIssue(error))))
  child.on('exit', () => stop(new QuotaFailure('unavailable')))
  child.stdin.on('error', () => stop(new QuotaFailure('unavailable')))
  child.stdout.on('data', (chunk) => {
    bytes += chunk.length
    if (bytes > MAX_RESPONSE_BYTES) return stop(new QuotaFailure('snapshot_invalid'))
    buffer += decoder.write(chunk)
    let index
    while ((index = buffer.indexOf('\n')) >= 0) {
      const line = buffer.slice(0, index)
      buffer = buffer.slice(index + 1)
      if (line.length > MAX_LINE_BYTES) return stop(new QuotaFailure('snapshot_invalid'))
      if (line.trim()) receive(line)
    }
  })
  child.stdout.on('end', () => {
    const tail = buffer + decoder.end()
    buffer = ''
    if (tail.trim()) receive(tail)
    stop(new QuotaFailure('unavailable'))
  })

  function write(message) {
    if (failure) return
    try {
      child.stdin.write(`${JSON.stringify(message)}\n`)
    } catch {
      stop(new QuotaFailure('unavailable'))
    }
  }

  return {
    request(method, params) {
      if (failure) return Promise.reject(failure)
      const id = nextId++
      return new Promise((resolve, reject) => {
        pending.set(id, { resolve, reject })
        write({ jsonrpc: '2.0', id, method, params })
      })
    },
    notify(method, params) {
      write({ jsonrpc: '2.0', method, params })
    },
    close() {
      clearTimeout(timer)
      signal?.removeEventListener('abort', onAbort)
      try {
        child.stdin.end()
      } catch {
        // The pipe is already closed after an early exit.
      }
      kill()
    },
  }
}

function readWindow(value) {
  if (!object(value)) return null
  const durationMins = finite(value.windowDurationMins) && value.windowDurationMins >= 0 ? round(value.windowDurationMins) : null
  const usedPercent = finite(value.usedPercent) ? round(Math.min(100, Math.max(0, value.usedPercent))) : null
  const resetsAt = finite(value.resetsAt) && value.resetsAt >= MIN_UNIX_SECONDS && value.resetsAt < MAX_UNIX_SECONDS
    ? Math.round(value.resetsAt * 1000) : null
  if (durationMins === null && usedPercent === null && resetsAt === null) return null
  return { durationMins, usedPercent, remainingPercent: usedPercent === null ? null : round(100 - usedPercent), resetsAt }
}

// primary/secondary only name different window lengths; they carry no origin information.
function readWindows(snapshot) {
  return [snapshot.primary, snapshot.secondary].map(readWindow).filter(Boolean)
}

const sameWindow = (left, right) =>
  left.durationMins === right.durationMins && left.usedPercent === right.usedPercent && left.resetsAt === right.resetsAt

function addPool(pools, key, snapshot) {
  if (!object(snapshot)) return
  const id = text(snapshot.limitId, ID_LIMIT) ?? text(key, ID_LIMIT) ?? SOURCE
  // A quota reported under two explicit ids is one pool; merging keeps the windows from doubling up.
  const pool = pools.get(id) ?? { id, label: text(snapshot.limitName, LABEL_LIMIT), origin: null, windows: [] }
  pools.set(id, pool)
  for (const window of readWindows(snapshot)) {
    if (pool.windows.length >= MAX_WINDOWS) break
    if (!pool.windows.some((existing) => sameWindow(existing, window))) pool.windows.push(window)
  }
}

function collectPools(response) {
  const pools = new Map()
  const byLimitId = object(response.rateLimitsByLimitId) ? response.rateLimitsByLimitId : null
  for (const [key, snapshot] of Object.entries(byLimitId ?? {})) addPool(pools, key, snapshot)
  // Compatibility field: used only when the multi-bucket view is absent, so one window is never
  // counted twice.
  if (!pools.size && object(response.rateLimits)) addPool(pools, response.rateLimits.limitId, response.rateLimits)
  return [...pools.values()].slice(0, MAX_POOLS)
}

function parseRateLimits(response) {
  if (!object(response)) throw new QuotaFailure('snapshot_invalid')
  const pools = collectPools(response)
  if (!pools.length) {
    const buckets = object(response.rateLimitsByLimitId) && Object.keys(response.rateLimitsByLimitId).length > 0
    const compatible = object(response.rateLimits)
    throw new QuotaFailure(buckets || compatible ? 'snapshot_invalid' : 'snapshot_missing')
  }
  // A period or a reset time alone does not say how much is used, so the quota stays unknown.
  const measured = pools.some((pool) => pool.windows.some((window) => window.usedPercent !== null))
  return { pools, issue: measured ? null : 'quota_unknown' }
}

async function queryRateLimits({ transport, launch, timeoutMs, signal }) {
  signal?.throwIfAborted()
  const connection = transport({ ...launch, timeoutMs, signal })
  try {
    await connection.request('initialize', { clientInfo: CLIENT_INFO, capabilities: null })
    connection.notify('initialized', {})
    return await connection.request(RATE_LIMITS_METHOD, {})
  } finally {
    connection.close()
  }
}

export function createCodexQuotaReader(options = {}) {
  const now = options.now ?? Date.now
  const cacheTtlMs = options.cacheTtlMs ?? DEFAULT_CACHE_TTL
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT
  const transport = options.transport ?? spawnConnection
  const resolveCommand = options.resolve ?? (options.transport ? ({ command }) => command : resolveCodexCommand)
  const baseArgs = options.args ?? ['app-server']
  // An injected command is started exactly as given. The default entry point is resolved on every
  // start, so a CLI installed after the plugin loaded is still found.
  const injectedCommand = options.command !== undefined && options.command !== null
  const command = injectedCommand ? options.command : 'codex'
  const baseEnv = options.env
  // Per policy: the last correct observation and the state of the latest attempt. The identity
  // fields are shared by all policies, because one CLI login serves all of them.
  const caches = new Map()
  const attempts = new Map()
  const operations = new Map()
  let sequence = 0
  let lastSuccessSeq = 0
  let identity = 0
  let identityIssue = 'auth_required'

  // inherit keeps whatever ~/.codex/config.toml says; enable/disable pass one explicit -c flag
  // before the subcommand, and an unrecognised value never becomes a silent bypass.
  function policyArgs(systemProxy) {
    const policy = POLICIES.has(systemProxy) ? systemProxy : 'inherit'
    return policy === 'inherit'
      ? { key: `${SOURCE}:inherit`, args: baseArgs }
      : { key: `${SOURCE}:${policy}`, args: ['-c', `${PROXY_FLAG}=${policy === 'enable'}`, ...baseArgs] }
  }

  function present(entry) {
    // No usable observation: either nothing was read yet, or the login no longer vouches for it.
    if (entry.observedAt === null) {
      return { version: VERSION, source: SOURCE, observedAt: null, stale: true, issue: entry.issue, accounts: [] }
    }
    const pools = entry.pools.map((pool) => ({ ...pool, windows: pool.windows.map((window) => ({ ...window })) }))
    return {
      version: VERSION, source: SOURCE, observedAt: entry.observedAt, stale: entry.stale, issue: entry.issue,
      accounts: [{ id: SOURCE, label: null, observedAt: entry.observedAt, stale: entry.stale, issue: entry.issue, pools }],
    }
  }

  // An attempt only publishes if it is still the newest one started for this policy and the local
  // identity it read under is still the current one, so a slow answer from an older request cannot
  // overwrite a newer one. Aborted attempts publish nothing.
  function settle({ key, attempt, seq, epoch, signal, parsed, issue }) {
    const at = now()
    const superseded = attempts.get(key) !== attempt
    const previous = caches.get(key)
    const keepNumbers = previous?.observedAt != null
    const failedEntry = () => ({
      at, stale: true, issue,
      observedAt: keepNumbers ? previous.observedAt : null,
      pools: keepNumbers ? previous.pools : [],
    })
    if (parsed) {
      const entry = { at, stale: false, issue: parsed.issue, observedAt: at, pools: parsed.pools }
      // Numbers read before a confirmed failure may come from the session that just failed.
      if (identity !== epoch) return caches.get(key) ?? { at, stale: true, issue: identityIssue, observedAt: null, pools: [] }
      if (superseded || signal?.aborted) return entry
      lastSuccessSeq = Math.max(lastSuccessSeq, seq)
      caches.set(key, entry)
      return entry
    }
    // One confirmed local login failure clears every policy's numbers. A failure that a newer
    // attempt already superseded, or that a newer success contradicts, never clears anything.
    if (IDENTITY_ISSUES.has(issue) && !superseded && seq > lastSuccessSeq) {
      identity += 1
      identityIssue = issue
      const cleared = { at, stale: true, issue, observedAt: null, pools: [] }
      for (const existing of [...caches.keys()]) caches.set(existing, cleared)
      caches.set(key, cleared)
      return cleared
    }
    // A failed attempt is published as a failed attempt: the cached state keeps its issue and its
    // staleness, so a later plain read inside the ttl cannot present the same numbers as fresh.
    const entry = failedEntry()
    if (!superseded && !signal?.aborted) caches.set(key, entry)
    return entry
  }

  // A device proxy file that exists has to be usable: a malformed one fails the read instead of
  // letting the CLI connect directly. A device without the file keeps the inherited environment.
  async function proxyEnvironment(signal) {
    let proxy
    try {
      proxy = await readQuotaProxyEnv()
    } catch (error) {
      if (error instanceof QuotaProxyConfigError) throw new QuotaFailure('unavailable')
      throw error
    }
    signal?.throwIfAborted()
    return proxy ? quotaProxyEnvironment(baseEnv ?? process.env, proxy) : baseEnv
  }

  async function perform({ key, args, signal }) {
    const attempt = (attempts.get(key) ?? 0) + 1
    attempts.set(key, attempt)
    const seq = ++sequence
    const epoch = identity
    try {
      const env = await proxyEnvironment(signal)
      const executable = injectedCommand ? command : resolveCommand({ command, env: baseEnv })
      const response = await queryRateLimits({ transport, launch: { command: executable, args, env }, timeoutMs, signal })
      if (signal?.aborted) throw signal.reason instanceof Error ? signal.reason : new Error('aborted')
      const parsed = parseRateLimits(response)
      return settle({ key, attempt, seq, epoch, signal, parsed })
    } catch (error) {
      if (signal?.aborted) throw signal.reason instanceof Error ? signal.reason : error
      const issue = error instanceof QuotaFailure ? error.issue : 'unavailable'
      return settle({ key, attempt, seq, epoch, signal, issue })
    }
  }

  return async function readLocalQuota({ forceRefresh = false, signal, systemProxy } = {}) {
    signal?.throwIfAborted()
    const { key, args } = policyArgs(systemProxy)
    const cached = caches.get(key)
    if (!forceRefresh && cached && now() - cached.at < cacheTtlMs) return present(cached)
    // A concurrent read with the same policy and cancellation scope shares one CLI process; a
    // different policy or signal keeps its own, so a late result from the previous policy can
    // never be handed to callers who already switched, and no abort cancels another read.
    let pending = operations.get(key)
    if (!pending || pending.signal !== signal) {
      const promise = perform({ key, args, signal })
      const started = { signal, promise }
      pending = started
      operations.set(key, started)
      const done = () => {
        if (operations.get(key) === started) operations.delete(key)
      }
      promise.then(done, done)
    }
    const entry = await pending.promise
    signal?.throwIfAborted()
    return present(entry)
  }
}