import { execFile, spawn } from 'node:child_process'
import { stat } from 'node:fs/promises'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { quotaProxyEnvironment, readQuotaProxyEnv } from './quota-proxy.mjs'

const timeoutMs = 75_000 // Six accounts, two lanes, 20 seconds per account, plus startup and writing.
const entry = ['src', 'usage', 'refresh-quota.mjs']
const readSystemProxy = promisify(execFile)

async function isFile(path) {
  try { return (await stat(path)).isFile() } catch (error) {
    if (error?.code === 'ENOENT' || error?.code === 'ENOTDIR') return false
    throw error
  }
}

// macOS GUI workers need not inherit the terminal's proxy environment. Translate the
// configured static system proxy for the Node child; do not change system settings.
export function parseMacProxy(text) {
  const field = (key) => new RegExp(`^\\s*${key}\\s*:\\s*(.+?)\\s*$`, 'mu').exec(text)?.[1]
  // Node cannot evaluate PAC/WPAD; do not silently substitute another route.
  if (field('ProxyAutoConfigEnable') === '1' || field('ProxyAutoDiscoveryEnable') === '1') throw new Error('unsupported_system_proxy')
  const env = {}
  for (const protocol of ['HTTP', 'HTTPS']) {
    if (field(`${protocol}Enable`) !== '1') continue
    const host = field(`${protocol}Proxy`)
    const port = Number(field(`${protocol}Port`))
    if (!host || !/^[a-z\d.:-]+$/iu.test(host) || !Number.isInteger(port) || port < 1 || port > 65535) {
      throw new Error('invalid_system_proxy')
    }
    env[`${protocol}_PROXY`] = new URL(`http://${host.includes(':') ? `[${host}]` : host}:${port}`).href
  }
  const list = /ExceptionsList\s*:\s*<array>\s*\{([^}]+)\}/u.exec(text)?.[1]
  const exceptions = [...(list?.matchAll(/^\s*\d+\s*:\s*([\w*.:/-]+)\s*$/gmu) ?? [])].map((match) => match[1])
  if (exceptions.length > 0) env.NO_PROXY = exceptions.join(',')
  return env
}

export async function applySystemProxy(env, signal) {
  if (process.platform !== 'darwin' || Object.entries(env).some(([key, value]) =>
    /^(HTTP_PROXY|HTTPS_PROXY|ALL_PROXY|ANTIGRAVITY_PROXY)$/iu.test(key) && value?.trim())) return
  const { stdout } = await readSystemProxy('/usr/sbin/scutil', ['--proxy'], { signal, timeout: 2000, maxBuffer: 65536 })
  const system = parseMacProxy(stdout)
  if (env.NO_PROXY || env.no_proxy) delete system.NO_PROXY
  Object.assign(env, system)
}

async function findCompanion(agentDir) {
  const override = join(agentDir, 'antigravity-quota-provider', ...entry)
  const installed = join(agentDir, 'git', 'github.com', 'Rahularya01', 'pi-antigravity', ...entry)
  return await isFile(override) ? override : await isFile(installed) ? installed : null
}

function companionEnv(agentDir, online = false) {
  const env = Object.fromEntries(Object.entries(process.env).filter(([name]) =>
    /^(PATH|HOME|USERPROFILE|SYSTEMROOT|TEMP|TMP|TMPDIR)$/iu.test(name) || (online &&
      /^(HTTP_PROXY|HTTPS_PROXY|ALL_PROXY|NO_PROXY|ANTIGRAVITY_[A-Z0-9_]+|NODE_EXTRA_CA_CERTS|SSL_CERT_FILE|SSL_CERT_DIR)$/iu.test(name))))
  env.PI_CODING_AGENT_DIR = agentDir
  if (process.versions.electron) env.ELECTRON_RUN_AS_NODE = '1'
  return env
}

/**
 * Environment for a companion call that reaches the quota endpoint: the local profile variables,
 * the device proxy file when this device has one, and otherwise the macOS static system proxy.
 * The file is the whole proxy environment, so its explicit route wins over anything inherited by
 * the GUI process; a file that exists but cannot be used rejects instead of going out directly.
 */
export async function companionNetworkEnv(agentDir, { directory, signal } = {}) {
  signal?.throwIfAborted()
  const inherited = companionEnv(agentDir, true)
  const proxy = await readQuotaProxyEnv(directory)
  signal?.throwIfAborted()
  const env = proxy ? quotaProxyEnvironment(inherited, proxy) : inherited
  await applySystemProxy(env, signal)
  return env
}

const accountIdPattern = /^acct-[a-f0-9]{16}$/u

/** Local-only metadata. Do not put the output in a quota snapshot or diagnostic. */
export async function readAntigravityAccounts(agentDir, signal) {
  signal?.throwIfAborted()
  try {
    const script = await findCompanion(agentDir)
    if (!script) return null
    const { stdout } = await readSystemProxy(process.execPath, [script, '--account-names'], {
      cwd: agentDir, env: companionEnv(agentDir), signal, timeout: 4000, maxBuffer: 32768, windowsHide: true,
    })
    const rows = JSON.parse(stdout)
    if (!Array.isArray(rows) || rows.length > 64) return null
    const accounts = new Map()
    for (const row of rows) {
      if (!row || typeof row.id !== 'string' || !accountIdPattern.test(row.id) || accounts.has(row.id)) return null
      const raw = row.displayName
      const name = typeof raw === 'string' && !/[\u0000-\u001f\u007f-\u009f\u2028\u2029]/u.test(raw) ? raw.trim() : ''
      accounts.set(row.id, {
        ...(name && name.length <= 256 ? { displayName: name } : {}),
        ...(typeof row.active === 'boolean' ? { active: row.active } : {}),
      })
    }
    const flags = [...accounts.values()]
    if (flags.filter(({ active }) => active === true).length !== 1 || flags.some(({ active }) => active === undefined)) {
      for (const row of flags) delete row.active
    }
    return accounts
  } catch {
    signal?.throwIfAborted()
    return null
  }
}

/** The companion resolves this exact opaque id and verifies the persisted switch. */
export async function switchLocalAntigravityAccount(agentDir, id, signal) {
  if (!accountIdPattern.test(id)) return null
  try {
    const script = await findCompanion(agentDir)
    if (!script) return null
    const env = await companionNetworkEnv(agentDir, { signal })
    signal?.throwIfAborted()
    // After starting, let the two-file write finish even if the panel has closed.
    const { stdout } = await readSystemProxy(process.execPath, ['--use-env-proxy', script, '--switch-account', id], {
      cwd: agentDir, env, timeout: 30_000, maxBuffer: 32768, windowsHide: true,
    })
    const raw = JSON.parse(stdout)
    if (typeof raw?.activeAccountId !== 'string' || !accountIdPattern.test(raw.activeAccountId)) return null
    const remap = new Map()
    if (raw.idRemap !== undefined) {
      if (!Array.isArray(raw.idRemap) || raw.idRemap.length > 64) return null
      const destinations = new Set()
      for (const row of raw.idRemap) {
        if (typeof row?.before !== 'string' || typeof row.after !== 'string' || !accountIdPattern.test(row.before) ||
            !accountIdPattern.test(row.after) || remap.has(row.before) || destinations.has(row.after)) return null
        remap.set(row.before, row.after)
        destinations.add(row.after)
      }
    }
    if ((remap.get(id) ?? id) !== raw.activeAccountId) return null
    return { idRemap: remap, activeAccountId: raw.activeAccountId }
  } catch {
    return null
  }
}

export function createAntigravityRefresher() {
  let active

  async function run(agentDir, signal) {
    const script = await findCompanion(agentDir)
    signal.throwIfAborted()
    if (!script) return 'refresh_unavailable'

    // No shell or focused workspace inputs. Only the exit code crosses back.
    let env
    try {
      env = await companionNetworkEnv(agentDir, { signal })
    } catch {
      // A device proxy file that cannot be used is a configuration failure to show, not a reason
      // to reach the quota endpoint through an inherited or direct route.
      signal.throwIfAborted()
      return 'unavailable'
    }
    signal.throwIfAborted()
    return new Promise((resolve, reject) => {
      const child = spawn(process.execPath, ['--use-env-proxy', script], {
        cwd: agentDir, env, stdio: 'ignore', shell: false, windowsHide: true,
      })
      let timedOut = false
      const stop = () => child.kill('SIGKILL')
      const timer = setTimeout(() => { timedOut = true; stop() }, timeoutMs)
      signal.addEventListener('abort', stop, { once: true })
      if (signal.aborted) stop()
      const finish = (issue) => {
        clearTimeout(timer)
        signal.removeEventListener('abort', stop)
        if (signal.aborted) reject(signal.reason)
        else resolve(issue)
      }
      child.once('error', () => finish('unavailable'))
      child.once('close', (code) => finish(code === 0 && !timedOut ? null : 'unavailable'))
    })
  }

  return async (request) => {
    const signal = request?.signal
    signal?.throwIfAborted()
    const agentDir = request.agentDir
    // All active callers in this worker share one live refresh; an aborted run detaches as soon as
    // its last waiter leaves so a returning switch never inherits a cancelled request.
    if (!active || active.agentDir !== agentDir || active.controller.signal.aborted) {
      const controller = new AbortController()
      const entry = { agentDir, controller, waiters: 0, promise: null }
      entry.promise = run(agentDir, controller.signal).finally(() => {
        if (active === entry) active = undefined
      })
      entry.promise.catch(() => {})
      active = entry
    }
    const current = active
    current.waiters += 1
    if (!signal) {
      try {
        return await current.promise
      } finally {
        current.waiters -= 1
      }
    }
    return new Promise((resolve, reject) => {
      let settled = false
      const release = () => {
        if (settled) return false
        settled = true
        signal.removeEventListener('abort', onAbort)
        current.waiters -= 1
        return true
      }
      const onAbort = () => {
        if (!release()) return
        if (current.waiters === 0) {
          if (active === current) active = undefined
          current.controller.abort(signal.reason)
        }
        reject(signal.reason)
      }
      signal.addEventListener('abort', onAbort, { once: true })
      if (signal.aborted) {
        onAbort()
        return
      }
      current.promise.then(
        (value) => { if (release()) resolve(value) },
        (error) => { if (release()) reject(error) },
      )
    })
  }
}
