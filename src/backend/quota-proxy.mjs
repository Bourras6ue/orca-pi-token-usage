import { constants } from 'node:fs'
import { open, stat } from 'node:fs/promises'
import { homedir } from 'node:os'
import { dirname, join, resolve } from 'node:path'

/** Device-local file that names the proxy the quota subprocesses have to use. */
export const QUOTA_PROXY_FILE = 'orca-model-quota-proxy.json'
/** The only keys the file may set; anything else is a visible configuration error. */
export const QUOTA_PROXY_KEYS = Object.freeze(['HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY', 'NO_PROXY'])
const MAX_BYTES = 8 * 1024
const MAX_VALUE_LENGTH = 512
const MAX_NO_PROXY_ENTRIES = 64
// Node's env proxy support cannot route an http(s) quota request through a SOCKS endpoint, so an
// http(s) route name only accepts http(s); ALL_PROXY may also name a SOCKS endpoint.
const HTTP_SCHEMES = new Set(['http:', 'https:'])
const ALL_PROXY_SCHEMES = new Set(['http:', 'https:', 'socks:', 'socks5:', 'socks5h:'])
// Hosts only: no whitespace, no credentials, and no URL syntax such as a scheme separator.
const NO_PROXY_ENTRY = /^[A-Za-z0-9*.:[\]_-][A-Za-z0-9*._:[\]/\-]*$/u
// Route variables carried by the child. The device file decides the route, including the
// Antigravity-specific override some companion versions read instead of HTTPS_PROXY.
const PROXY_VARIABLE = /^(?:HTTP_PROXY|HTTPS_PROXY|ALL_PROXY|NO_PROXY|ANTIGRAVITY_PROXY)$/iu
const CONTROL_OR_SPACE = /[\u0000-\u0020\u007f]/u

/**
 * A device proxy file that exists but cannot be used. The message names only a field of the
 * documented schema, never a value, so it is safe to show and to keep in a diagnostic.
 */
export class QuotaProxyConfigError extends Error {
  constructor(field) {
    super(`Device quota proxy configuration is unusable: ${field}`)
    this.name = 'QuotaProxyConfigError'
  }
}

function expandDirectory(path) {
  if (path === '~') return homedir()
  if (path.startsWith('~/') || (process.platform === 'win32' && path.startsWith('~\\'))) {
    return join(homedir(), path.slice(2))
  }
  return resolve(path)
}

/** The Pi agent directory of this device: `$PI_CODING_AGENT_DIR`, else `~/.pi/agent`. */
export function quotaProxyDirectory() {
  const configured = process.env.PI_CODING_AGENT_DIR
  return configured?.trim() ? expandDirectory(configured.trim()) : join(homedir(), '.pi', 'agent')
}

export function quotaProxyPath(directory = quotaProxyDirectory()) {
  return join(directory, QUOTA_PROXY_FILE)
}

async function readText(file) {
  let handle
  try {
    handle = await open(file, constants.O_RDONLY | constants.O_NONBLOCK)
  } catch (error) {
    if (error?.code !== 'ENOENT') throw new QuotaProxyConfigError('file')
    // Windows also reports ENOENT when the configuration's parent is a file.
    const parent = await stat(dirname(file)).catch((parentError) => {
      if (parentError?.code === 'ENOENT') return null
      throw new QuotaProxyConfigError('file')
    })
    if (parent && !parent.isDirectory()) throw new QuotaProxyConfigError('file')
    return null
  }
  try {
    const stats = await handle.stat()
    if (!stats.isFile() || stats.size > MAX_BYTES) throw new QuotaProxyConfigError('file')
    const buffer = Buffer.allocUnsafe(MAX_BYTES + 1)
    let filled = 0
    while (filled < buffer.length) {
      const { bytesRead } = await handle.read(buffer, filled, buffer.length - filled, filled)
      if (!bytesRead) break
      filled += bytesRead
    }
    if (filled > MAX_BYTES) throw new QuotaProxyConfigError('file')
    return buffer.toString('utf8', 0, filled)
  } catch (error) {
    if (error instanceof QuotaProxyConfigError) throw error
    throw new QuotaProxyConfigError('file')
  } finally {
    await handle.close()
  }
}

function proxyUrl(value, schemes) {
  if (typeof value !== 'string' || value.length > MAX_VALUE_LENGTH) return null
  const trimmed = value.trim()
  if (!trimmed || CONTROL_OR_SPACE.test(trimmed)) return null
  let url
  try {
    url = new URL(trimmed)
  } catch {
    return null
  }
  // A proxy endpoint has no path, query or fragment; those would be silently ignored instead.
  if (!schemes.has(url.protocol) || !url.hostname || url.search || url.hash) return null
  // An http(s) endpoint always normalises to "/"; other schemes have no path at all.
  if (url.pathname && url.pathname !== '/') return null
  return url.href
}

function noProxyList(value) {
  if (typeof value !== 'string' || value.length > MAX_VALUE_LENGTH) return null
  const entries = value.split(',').map((entry) => entry.trim())
  if (entries.length > MAX_NO_PROXY_ENTRIES || entries.some((entry) => !NO_PROXY_ENTRY.test(entry) || entry.includes('//'))) {
    return null
  }
  return entries.join(',')
}

/**
 * Reads the optional device quota proxy file and returns the proxy environment it names.
 *
 * `null` means the file is absent, so callers keep whatever environment they already had: this
 * is an explicit opt-in and never a new default. A file that exists but cannot be used throws,
 * because connecting directly instead would hide the route the user asked these subprocesses to
 * take; that includes naming no http(s) `HTTPS_PROXY`. The path comes from `$PI_CODING_AGENT_DIR`
 * (default `~/.pi/agent`); `directory` overrides it, which is how a test supplies its own device.
 */
export async function readQuotaProxyEnv(directory = quotaProxyDirectory()) {
  const text = await readText(quotaProxyPath(directory))
  if (text === null) return null
  let value
  try {
    value = JSON.parse(text)
  } catch {
    throw new QuotaProxyConfigError('json')
  }
  if (value === null || typeof value !== 'object' || Array.isArray(value)) throw new QuotaProxyConfigError('json')
  const env = {}
  for (const [key, raw] of Object.entries(value)) {
    if (!QUOTA_PROXY_KEYS.includes(key)) throw new QuotaProxyConfigError('keys')
    const parsed = key === 'NO_PROXY' ? noProxyList(raw) : proxyUrl(raw, key === 'ALL_PROXY' ? ALL_PROXY_SCHEMES : HTTP_SCHEMES)
    if (!parsed) throw new QuotaProxyConfigError(key)
    env[key] = parsed
  }
  // A quota read leaves over https, which only HTTPS_PROXY can route: without it the other names
  // would let the child go out directly, so this is the entry the file has to name.
  if (!Object.hasOwn(env, 'HTTPS_PROXY')) throw new QuotaProxyConfigError('HTTPS_PROXY')
  return Object.freeze(env)
}

/**
 * Child environment with the device proxy applied under the upper-case names the file uses and
 * the lower-case names some children read. When the file exists it is the child's whole proxy
 * environment: names it does not set, including an inherited ANTIGRAVITY_PROXY, are removed, so a
 * value inherited by the GUI process cannot override the explicit choice. A null overlay copies
 * the base unchanged.
 */
export function quotaProxyEnvironment(base, proxy) {
  const env = { ...base }
  if (!proxy) return env
  for (const key of Object.keys(env)) {
    if (PROXY_VARIABLE.test(key)) delete env[key]
  }
  for (const [key, value] of Object.entries(proxy)) {
    env[key] = value
    env[key.toLowerCase()] = value
  }
  return env
}