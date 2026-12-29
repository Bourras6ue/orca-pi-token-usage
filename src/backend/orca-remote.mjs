import { execFile } from 'node:child_process'
import { accessSync, constants, statSync } from 'node:fs'
import { posix, win32 } from 'node:path'
import {
  CONTENT_BLOCK_BYTES, CONTENT_BLOCK_LIMIT, MODEL_KEY_LIMIT, OUTPUT_PREVIEW_LIMIT,
  PREVIEW_LIMIT, REQUEST_LIMIT, RESPONSE_BYTES, SNAPSHOT_LENGTH_LIMIT, TOOL_CALL_LIMIT, TURN_LIMIT, UsageError, VERSION,
} from './pi-usage.mjs'

const ENVIRONMENT_TTL = 45_000
const OWNER_TTL = 60_000
const OFFLINE_TTL = 20_000
const CLI_STDOUT_BYTES = 1024 * 1024
const PLUGIN = 'local.pi-token-usage'
const CONTROL = /[\u0000-\u001f\u007f-\u009f]/u
const MESSAGES = {
  cli_unavailable: '无法启动本机 Orca CLI，请检查插件设置中的 orcaCliPath。',
  remote_offline: '无法连接已配对的 Orca 主机，请确认远端 Orca 在线。',
  remote_plugin_missing: '远端未加载本插件，请在远端本机执行 orca plugin dev load。',
  remote_plugin_not_dev: '远端插件必须以 orca plugin dev load 模式加载，才能跨机读取。',
  remote_plugin_outdated: '远端插件的接口版本不一致，请更新至 v0.3 并重新以开发模式加载。',
  remote_unresolved: '未在已配对的 Orca 主机中找到当前工作区。',
  remote_timeout: '远端 Orca 请求超时，请重试。',
  remote_error: '无法读取远端 Orca 数据。',
}

class RemoteError extends Error {
  constructor(code, message = MESSAGES[code]) {
    super(message)
    this.code = code
  }
}

export function focusIssue(error) {
  // Keep errors from the host and CLI out of the focus UI unless mapped here.
  if (!(error instanceof RemoteError) || !Object.hasOwn(MESSAGES, error.code)) {
    return { code: 'remote_error', message: MESSAGES.remote_error }
  }
  return { code: error.code, message: error.message }
}

function cliPath(value) {
  return typeof value === 'string' && !CONTROL.test(value) ? value.trim() : ''
}

function fileAvailable(file, executable) {
  try {
    accessSync(file, executable ? constants.X_OK : constants.R_OK)
    return statSync(file).isFile()
  } catch {
    return false
  }
}

export function resolveOrcaCli({ orcaCliPath, platform = process.platform, env = process.env,
  execPath = process.execPath, argv1 = process.argv[1], available = fileAvailable } = {}) {
  const path = platform === 'win32' ? win32 : posix
  const executableDir = path.dirname(execPath)
  const launch = (file) => ({ file, prefix: [], electron: false })
  const electron = (file, entry) => ({ file, prefix: [entry], electron: true })
  const configured = cliPath(orcaCliPath)
  if (configured) {
    if (platform !== 'win32' || !/\.(?:cmd|bat)$/iu.test(configured)) return launch(configured)
    // cmd.exe would interpret untrusted JSON and selectors. Use the packaged executable or JS entry instead.
    if (path.isAbsolute(configured) && path.basename(configured).toLowerCase() === 'orca.cmd' && available(configured, false)) {
      const binary = path.resolve(path.dirname(configured), 'orca.exe')
      if (available(binary, true)) return launch(binary)
      const resources = path.resolve(path.dirname(configured), '..')
      const host = path.resolve(resources, '../Orca.exe')
      const entry = path.join(resources, 'app.asar.unpacked', 'out', 'cli', 'index.js')
      if (available(host, true) && available(entry, false)) return electron(host, entry)
    }
  }

  const resources = platform === 'darwin' ? path.resolve(executableDir, '../Resources') :
    path.resolve(executableDir, 'resources')
  const bin = path.join(resources, 'bin')
  const launcher = path.join(bin, platform === 'win32' ? 'orca.exe' : 'orca')
  if (available(launcher, true)) return launch(launcher)

  const argvDir = argv1 && path.dirname(argv1)
  const entries = [
    ...(argvDir ? [path.resolve(argvDir, '../../cli/index.js'), path.resolve(argvDir, '../cli/index.js')] : []),
    path.join(resources, 'app.asar.unpacked', 'out', 'cli', 'index.js'),
  ]
  for (const entry of entries) {
    if (available(entry, false)) return electron(execPath, entry)
  }

  const localAppData = platform === 'win32'
    ? (env.LOCALAPPDATA || (env.USERPROFILE && win32.join(env.USERPROFILE, 'AppData', 'Local')))
    : undefined
  const fixed = platform === 'darwin' ? [
    '/Applications/Orca.app/Contents/Resources/bin/orca', '/opt/homebrew/bin/orca', '/usr/local/bin/orca',
  ] : platform === 'win32' ? [localAppData && path.join(localAppData, 'Programs', 'Orca'),
    env.ProgramFiles && path.join(env.ProgramFiles, 'Orca')].filter(Boolean) : [
    '/usr/local/bin/orca-ide', '/usr/bin/orca-ide', '/opt/Orca/resources/bin/orca',
  ]
  for (const location of fixed) {
    if (platform !== 'win32') {
      if (available(location, true)) return launch(location)
      continue
    }
    const binary = path.join(location, 'resources', 'bin', 'orca.exe')
    if (available(binary, true)) return launch(binary)
    const host = path.join(location, 'Orca.exe')
    const entry = path.join(location, 'resources', 'app.asar.unpacked', 'out', 'cli', 'index.js')
    if (available(host, true) && available(entry, false)) return electron(host, entry)
  }
  return launch(platform === 'linux' ? 'orca-ide' : 'orca')
}

export function toWorktreeSelector(workspaceId) {
  if (!identifier(4096)(workspaceId)) throw new RemoteError('remote_unresolved')
  return /^(identity|folder|id):/u.test(workspaceId) ? workspaceId : `id:${workspaceId}`
}

export function cleanEnvironment(electron, { base = process.env, platform = process.platform } = {}) {
  const env = { ...base }
  for (const key of Object.keys(env)) {
    if (/^(ORCA_PAIRING_CODE|ORCA_REMOTE_PAIRING|ORCA_ENVIRONMENT|ORCA_CLI_COMMAND|GIT_TERMINAL_PROMPT)$/iu.test(key)) {
      delete env[key]
    }
  }
  if (platform === 'win32') {
    const findKey = (target) => Object.keys(env).find((key) => key.toLowerCase() === target)
    const userProfileKey = findKey('userprofile')
    const userProfile = userProfileKey ? env[userProfileKey]?.trim() : ''
    if (userProfile) {
      const appDataKey = findKey('appdata')
      if (!appDataKey || !env[appDataKey]?.trim()) env.APPDATA = win32.join(userProfile, 'AppData', 'Roaming')
      const localAppDataKey = findKey('localappdata')
      if (!localAppDataKey || !env[localAppDataKey]?.trim()) env.LOCALAPPDATA = win32.join(userProfile, 'AppData', 'Local')
    }
  }
  env.GIT_TERMINAL_PROMPT = '0'
  if (electron) env.ELECTRON_RUN_AS_NODE = '1'
  return env
}

const businessCodes = ['stale_snapshot', 'branch_undetermined', 'too_large']
const businessMessages = new Map(businessCodes.map((code) => [new UsageError(code).message, code]))

export function mapOrcaError(error) {
  const code = error?.code === 'plugin_request_failed' ? error.data?.requestCode : error?.code
  switch (code) {
    case 'ENOENT': case 'EACCES': case 'EPERM': case 'ENOEXEC':
      return new RemoteError('cli_unavailable')
    case 'remote_runtime_unavailable': return new RemoteError('remote_offline')
    case 'selector_not_found': return new RemoteError('remote_unresolved')
    case 'plugin_not_found': return new RemoteError('remote_plugin_missing')
    case 'invalid_argument': return new RemoteError('remote_plugin_not_dev')
    case 'unknown_method': return new RemoteError('remote_plugin_outdated')
    case 'timeout': return new RemoteError('remote_timeout')
    case 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER': return new UsageError('too_large')
    case 'stale_snapshot': case 'branch_undetermined': case 'too_large': case 'cancelled':
      return new UsageError(code)
    case 'action_failed': {
      // Orca versions with a closed error-code list wrap plugin business errors as action_failed.
      const business = businessMessages.get(error.message)
      if (business) return new UsageError(business)
      const message = typeof error.message === 'string' ? error.message.trim().slice(0, 1024) : ''
      return new RemoteError('action_failed', message || MESSAGES.remote_error)
    }
    default: return new RemoteError('remote_error')
  }
}

function runCli(args, { orcaCliPath, signal, timeout }) {
  const { file, prefix, electron } = resolveOrcaCli({ orcaCliPath })
  return new Promise((resolve, reject) => {
    signal?.throwIfAborted()
    const child = execFile(file, [...prefix, ...args], {
      timeout, killSignal: 'SIGKILL', maxBuffer: CLI_STDOUT_BYTES,
      encoding: 'buffer', shell: false, windowsHide: true, env: cleanEnvironment(electron),
    }, (error, stdout) => {
      signal?.removeEventListener('abort', abort)
      if (signal?.aborted) return reject(signal.reason)
      if (error?.code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER') return reject(mapOrcaError(error))
      if (error?.killed) return reject(new RemoteError('remote_timeout'))
      if (stdout.length > CLI_STDOUT_BYTES) return reject(new UsageError('too_large'))
      let response
      try {
        response = JSON.parse(stdout.toString('utf8'))
      } catch {
        return reject(mapOrcaError(error))
      }
      if (response?.ok === false) return reject(mapOrcaError(response.error))
      if (response?.ok !== true || error) return reject(mapOrcaError(error))
      resolve(response.result)
    })
    // execFile's native AbortSignal path sends SIGTERM, independently of its timeout killSignal.
    const abort = () => child.kill('SIGKILL')
    signal?.addEventListener('abort', abort, { once: true })
  })
}

const obj = (value) => value !== null && typeof value === 'object' && !Array.isArray(value)
const nullable = (validate) => (value) => value === null || validate(value)
const optional = (validate) => (value) => value === undefined || validate(value)
const string = (max) => (value) => typeof value === 'string' && value.length <= max
const identifier = (max) => (value) => string(max)(value) && value.trim() !== '' && !CONTROL.test(value)
const count = (value) => Number.isSafeInteger(value) && value >= 0
const number = (value) => Number.isFinite(value) && value >= 0
const bool = (value) => typeof value === 'boolean'
const oneOf = (...options) => (value) => options.includes(value)
const array = (validate, max = Infinity) => (value) => Array.isArray(value) && value.length <= max && value.every(validate)
const shape = (fields) => (value) => obj(value) && Object.keys(value).every((key) => Object.hasOwn(fields, key)) &&
  Object.entries(fields).every(([key, validate]) => validate(value[key]))

const version = oneOf(VERSION)
const id = identifier(256)
const turnId = identifier(261)
const snapshot = identifier(SNAPSHOT_LENGTH_LIMIT)
const name = nullable(id)
const time = nullable(number)
const lastPrompt = nullable((value) => identifier(160)(value) && [...value].length <= 80)
const environmentId = (value) => typeof value === 'string' && /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/.test(value) &&
  value.toLowerCase() !== 'local'
const usage = shape({ input: nullable(count), output: nullable(count), cacheRead: nullable(count), cacheWrite: nullable(count),
  total: nullable(count), cost: nullable(number) })
const totals = { usage, requestCount: count, measuredRequests: count }
const model = shape({ ...totals, key: identifier(MODEL_KEY_LIMIT), provider: name, model: name })
const turn = shape({ ...totals, id: turnId, number: count, at: time,
  promptPreview: nullable(identifier(PREVIEW_LIMIT)), answerPreview: nullable(identifier(OUTPUT_PREVIEW_LIMIT)), hasContent: bool })
const request = shape({ id, at: time, provider: name, model: name, stopReason: name, durationMs: time,
  usage, outputPreview: nullable(identifier(OUTPUT_PREVIEW_LIMIT)), toolCalls: array(id, TOOL_CALL_LIMIT), hasContent: bool })
const block = shape({ kind: oneOf('user', 'assistant', 'thinking', 'tool_call', 'tool_result'), label: name,
  text: (value) => typeof value === 'string' && Buffer.byteLength(value) <= CONTENT_BLOCK_BYTES, truncated: bool })
const agent = shape({ sessionId: id, title: id, lastPrompt, turnCount: nullable(count), updatedAt: time,
  state: oneOf('working', 'blocked', 'waiting', 'done'), stateStartedAt: number })
const issue = shape({ code: oneOf(...Object.keys(MESSAGES)), message: identifier(1024), detail: optional(nullable(string(1024))) })
const percent = nullable((value) => number(value) && value <= 100)
const quotaIssue = nullable(oneOf('cli_unavailable', 'snapshot_missing', 'snapshot_invalid', 'refresh_unavailable',
  'auth_required', 'expired', 'forbidden', 'unsupported', 'quota_unknown', 'unavailable'))
const quotaWindow = shape({ durationMins: nullable(number), usedPercent: percent, remainingPercent: percent, resetsAt: time })
const quotaPool = shape({ id, label: name, origin: nullable(oneOf('first_party', 'third_party')), windows: array(quotaWindow, 16) })
const quotaAccount = shape({ id, label: name, displayName: optional(nullable(identifier(256))), active: optional(bool),
  observedAt: time, stale: bool, issue: quotaIssue, pools: array(quotaPool, 32) })
const quotaSource = oneOf('codex', 'antigravity')
const quotaResult = shape({ version: oneOf(1), source: quotaSource, observedAt: time, stale: bool,
  issue: quotaIssue, accounts: array(quotaAccount, 64) })
const validators = {
  'piTokens.localQuota': quotaResult,
  'piTokens.switchAntigravityAccount': quotaResult,
  'piTokens.focus': shape({ version, environmentId: nullable(environmentId), hostName: id,
    workspaceId: nullable(identifier(4096)), workspaceName: nullable(identifier(1024)),
    kind: oneOf('single', 'multiple', 'none', 'remote_unavailable'), activeSessions: array(agent), issue: nullable(issue) }),
  'piTokens.report': shape({ version, sessionId: id, snapshot, ...totals,
    turnCount: count, models: array(model), turns: array(turn, TURN_LIMIT), hasOlder: bool, partial: bool }),
  'piTokens.requests': shape({ version, sessionId: id, turnId, snapshot, requests: array(request, REQUEST_LIMIT), hasMore: bool }),
  'piTokens.content': shape({ version, sessionId: id, turnId, requestId: nullable(id), snapshot,
    blocks: array(block, CONTENT_BLOCK_LIMIT), truncated: bool }),
}

function unpack(method, input, envelope) {
  const value = envelope?.result
  if (envelope?.name !== method || envelope?.pluginKey !== PLUGIN) throw new RemoteError('remote_error')
  const switchAccount = method === 'piTokens.switchAntigravityAccount'
  if (typeof value?.version === 'number' && value.version !== (method === 'piTokens.localQuota' || switchAccount ? 1 : VERSION)) throw new RemoteError('remote_plugin_outdated')
  if (!validators[method](value)) throw new RemoteError('remote_error')
  if (Buffer.byteLength(JSON.stringify(value)) > RESPONSE_BYTES) throw new UsageError('too_large')
  if (method === 'piTokens.localQuota') {
    // A device may answer only for the source that was asked: never show one source's figures as another's.
    if (value.source !== input.source) throw new RemoteError('remote_error')
    return value
  }
  if (switchAccount) {
    if (value.source !== 'antigravity' || value.accounts.filter((account) => account.active === true).length !== 1) throw new RemoteError('remote_error')
    return value
  }
  if (method === 'piTokens.focus') {
    const { kind, activeSessions, issue } = value
    const valid = kind === 'remote_unavailable' ? issue !== null && activeSessions.length === 0 :
      issue === null && (kind === 'none' ? activeSessions.length === 0 : kind === 'single' ?
        activeSessions.length === 1 : activeSessions.length >= 2)
    if (!valid || value.workspaceId !== input.workspaceId || value.environmentId !== null) throw new RemoteError('remote_error')
  } else if (value.sessionId !== input.sessionId || (input.snapshot !== undefined && value.snapshot !== input.snapshot) ||
      (method !== 'piTokens.report' && value.turnId !== input.turnId) ||
      (method === 'piTokens.content' && value.requestId !== (input.requestId ?? null))) {
    throw new RemoteError('remote_error')
  }
  return value
}

export function createOrcaRemote({ run = runCli, now = Date.now } = {}) {
  let environmentsCache
  let generation = 0
  const owners = new Map()
  const offline = new Map()

  function clear() {
    generation++
    environmentsCache = undefined
    owners.clear()
    offline.clear()
  }

  function recent(cache, key) {
    const entry = cache.get(key)
    if (entry?.expires > now()) return entry.value
    cache.delete(key)
    return undefined
  }

  async function environments(options, epoch) {
    options.signal?.throwIfAborted()
    if (environmentsCache?.expires > now()) return environmentsCache.value
    const result = await run(['environment', 'list', '--json'], { ...options, timeout: 3000 })
    options.signal?.throwIfAborted()
    if (!Array.isArray(result?.environments)) throw new RemoteError('remote_error')
    const value = new Map()
    for (const entry of result.environments) {
      if (environmentId(entry?.id) && identifier(256)(entry.name)) {
        value.set(entry.id, { environmentId: entry.id, hostName: entry.name })
      }
    }
    if (epoch === generation) environmentsCache = { value, expires: now() + ENVIRONMENT_TTL }
    return value
  }

  return {
    clear,
    async resolveWorkspace(workspaceId, options = {}) {
      const selector = toWorktreeSelector(workspaceId)
      const epoch = generation
      const paired = await environments(options, epoch)
      const cached = recent(owners, workspaceId)
      if (cached && paired.has(cached)) return paired.get(cached)
      const controller = new AbortController()
      const signal = options.signal ? AbortSignal.any([options.signal, controller.signal]) : controller.signal
      try {
        const owner = await Promise.any([...paired.values()].map(async (target) => {
          const id = target.environmentId
          if (recent(offline, id)) throw new RemoteError('remote_offline')
          try {
            await run(['worktree', 'show', '--environment', id, '--worktree', selector, '--json'],
              { ...options, signal, timeout: 5000 })
            signal.throwIfAborted()
            return target
          } catch (error) {
            if (!signal.aborted && epoch === generation && error?.code === 'remote_offline') {
              offline.set(id, { expires: now() + OFFLINE_TTL, value: true })
            }
            throw error
          }
        }))
        if (epoch === generation) owners.set(workspaceId, { expires: now() + OWNER_TTL, value: owner.environmentId })
        return owner
      } catch (error) {
        options.signal?.throwIfAborted()
        const errors = error.errors ?? [error]
        const failure = errors.find((item) => item?.code === 'cli_unavailable') ??
          errors.find((item) => item?.code === 'remote_timeout') ??
          errors.find((item) => !['remote_unresolved', 'remote_offline'].includes(item?.code))
        if (failure) throw failure
        if (errors.length && errors.every((item) => item?.code === 'remote_offline')) throw new RemoteError('remote_offline')
        if (errors.some((item) => item?.code === 'remote_offline')) {
          throw new RemoteError('remote_unresolved', '在线的已配对 Orca 主机均未找到当前工作区，仍有离线服务器未能排查。')
        }
        throw new RemoteError('remote_unresolved')
      } finally {
        controller.abort()
      }
    },
    async request(id, method, input, options = {}) {
      if (!Object.hasOwn(validators, method) || !environmentId(id)) throw new RemoteError('remote_unresolved')
      const epoch = generation
      const paired = await environments(options, epoch)
      if (!paired.has(id)) throw new RemoteError('remote_unresolved')
      if (recent(offline, id)) throw new RemoteError('remote_offline')
      const timeout = method === 'piTokens.focus' ? 8000 : method === 'piTokens.switchAntigravityAccount' ||
        (method === 'piTokens.localQuota' && input.forceRefresh) ? 90_000 :
        (method === 'piTokens.localQuota' && input.source === 'antigravity') ? 35_000 : 25_000
      try {
        const envelope = await run(['plugin', 'dev', 'request', PLUGIN, method, '--environment', id,
          '--data', JSON.stringify(input), '--timeout-ms', String(timeout), '--json'], { ...options, timeout: timeout + 2000 })
        return unpack(method, input, envelope)
      } catch (error) {
        if (!options.signal?.aborted && epoch === generation && error?.code === 'remote_offline') {
          offline.set(id, { expires: now() + OFFLINE_TTL, value: true })
        }
        throw error
      }
    },
  }
}
