import assert from 'node:assert/strict'
import { chmod, readFile, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { createCodexQuotaReader, resolveCodexCommand } from './codex-quota.mjs'
import { QUOTA_PROXY_FILE } from './quota-proxy.mjs'
import { withFixture, withTestEnv } from './test-fixture.mjs'

// A device directory without a quota proxy file, so nothing under this machine's ~/.pi/agent can
// change what a test observes.
process.env.PI_CODING_AGENT_DIR = join(tmpdir(), `orca-pi-quota-proxy-none-${process.pid}`)

// Synthetic snapshots mirror the shape Codex CLI 0.172.0 returns from account/rateLimits/read.
const WINDOW_5H = { usedPercent: 25, windowDurationMins: 300, resetsAt: 1_800_000_000 }
const WINDOW_7D = { usedPercent: 60, windowDurationMins: 10_080, resetsAt: 1_800_600_000 }
const snapshot = (extra = {}) => ({
  limitId: 'codex', limitName: null, normalModelSlug: null,
  primary: { ...WINDOW_5H }, secondary: { ...WINDOW_7D },
  credits: { hasCredits: true, unlimited: false, balance: '2' },
  individualLimit: null, spendControlReached: false, planType: 'plus', rateLimitReachedType: null, ...extra,
})
const response = (extra = {}) => ({
  ordinaryUsageAllowed: true, rateLimits: snapshot(), rateLimitsByLimitId: { codex: snapshot() },
  rateLimitResetCredits: null, accountId: 'acct-synthetic-should-not-leak', rateLimitUpsell: null, ...extra,
})

function mockTransport(read) {
  const calls = []
  const launches = []
  const transport = (launch) => {
    launches.push(launch)
    return {
      request(method, params) {
        calls.push({ method, params })
        return read(method, params, launch)
      },
      notify(method, params) {
        calls.push({ method, params })
      },
      close() {
        calls.push({ method: 'close' })
      },
    }
  }
  return { transport, calls, launches }
}

function readerOf(read, options = {}) {
  const mock = mockTransport(read)
  const reader = createCodexQuotaReader({ transport: mock.transport, ...options })
  return { reader, ...mock }
}

test('reads the multi-bucket view and converts reset seconds to milliseconds', async () => {
  const { reader, calls } = readerOf((method) => (method === 'account/rateLimits/read' ? response() : { userAgent: 'mock' }))
  const result = await reader()
  assert.equal(result.version, 1)
  assert.equal(result.source, 'codex')
  assert.equal(result.stale, false)
  assert.equal(result.issue, null)
  assert.equal(result.accounts.length, 1)
  const [account] = result.accounts
  assert.equal(account.id, 'codex')
  assert.equal(account.label, null)
  assert.deepEqual(account.pools, [{
    id: 'codex', label: null, origin: null,
    windows: [
      { durationMins: 300, usedPercent: 25, remainingPercent: 75, resetsAt: 1_800_000_000_000 },
      { durationMins: 10_080, usedPercent: 60, remainingPercent: 40, resetsAt: 1_800_600_000_000 },
    ],
  }])
  assert.equal(account.observedAt, result.observedAt)
  // Account identity, credits and backend messages stay out of the result.
  const serialized = JSON.stringify(result)
  for (const leaked of ['acct-synthetic-should-not-leak', 'balance', 'planType', 'plus', 'hasCredits']) {
    assert.ok(!serialized.includes(leaked), `result must not carry ${leaked}`)
  }
  assert.deepEqual(calls.map((call) => call.method), ['initialize', 'initialized', 'account/rateLimits/read', 'close'])
  assert.equal(calls[0].params.clientInfo.name, 'orca-pi-token-usage')
})

test('falls back to the compatibility snapshot only when the multi-bucket view is absent', async () => {
  for (const byLimitId of [null, undefined, {}]) {
    const { reader } = readerOf(() => response({ rateLimitsByLimitId: byLimitId }))
    const result = await reader()
    assert.equal(result.accounts[0].pools.length, 1)
    assert.equal(result.accounts[0].pools[0].windows.length, 2)
  }
})

test('does not count one window twice when both views carry it', async () => {
  const { reader } = readerOf(() => response())
  const [pool] = (await reader()).accounts[0].pools
  assert.equal(pool.windows.length, 2)
})

test('keeps unreported window fields null', async () => {
  const { reader } = readerOf(() => response({
    rateLimitsByLimitId: { codex: snapshot({ primary: { usedPercent: 12 }, secondary: null }) },
  }))
  const [pool] = (await reader()).accounts[0].pools
  assert.deepEqual(pool.windows, [{ durationMins: null, usedPercent: 12, remainingPercent: 88, resetsAt: null }])
})

test('clamps percentages and drops implausible reset times to null', async () => {
  const { reader } = readerOf(() => response({
    rateLimitsByLimitId: { codex: snapshot({ primary: { usedPercent: 140, windowDurationMins: 300, resetsAt: 1_800_000_000_000 }, secondary: null }) },
  }))
  const [pool] = (await reader()).accounts[0].pools
  assert.deepEqual(pool.windows, [{ durationMins: 300, usedPercent: 100, remainingPercent: 0, resetsAt: null }])
})

test('reports quota_unknown when the snapshot carries no windows', async () => {
  const at = 1_700_000_000_000
  const { reader } = readerOf(() => response({
    rateLimitsByLimitId: { codex: snapshot({ primary: null, secondary: null }) },
  }), { now: () => at })
  const result = await reader()
  assert.equal(result.issue, 'quota_unknown')
  assert.equal(result.stale, false)
  assert.equal(result.observedAt, at)
  assert.equal(result.accounts[0].pools[0].windows.length, 0)
})

test('reports snapshot_missing when the CLI returns no snapshot at all', async () => {
  const { reader } = readerOf(() => ({ ordinaryUsageAllowed: null, rateLimits: null, rateLimitsByLimitId: null }))
  const result = await reader()
  assert.equal(result.issue, 'snapshot_missing')
  assert.equal(result.observedAt, null)
  assert.deepEqual(result.accounts, [])
})

test('reports snapshot_invalid for unusable buckets and a non-object response', async () => {
  for (const reply of [response({ rateLimitsByLimitId: { codex: 42 }, rateLimits: null }), null, 'text']) {
    const { reader } = readerOf(() => reply)
    const result = await reader()
    assert.equal(result.issue, 'snapshot_invalid')
    assert.deepEqual(result.accounts, [])
  }
})

test('merges buckets that share one explicit quota id', async () => {
  const { reader } = readerOf(() => response({
    rateLimitsByLimitId: {
      first: snapshot({ limitId: 'shared', limitName: 'Codex', primary: { ...WINDOW_5H }, secondary: null }),
      second: snapshot({ limitId: 'shared', primary: { ...WINDOW_5H }, secondary: { ...WINDOW_7D } }),
    },
  }))
  const pools = (await reader()).accounts[0].pools
  assert.equal(pools.length, 1)
  assert.equal(pools[0].id, 'shared')
  assert.equal(pools[0].label, 'Codex')
  assert.equal(pools[0].windows.length, 2)
})

test('keeps primary and secondary as time windows instead of guessing an origin', async () => {
  const { reader } = readerOf(() => response({
    rateLimitsByLimitId: { codex: snapshot({ primary: { usedPercent: 5, windowDurationMins: 60, resetsAt: null } }) },
  }))
  const [pool] = (await reader()).accounts[0].pools
  assert.equal(pool.origin, null)
  assert.deepEqual(pool.windows.map((window) => window.durationMins), [60, 10_080])
})

test('replaces ids with control characters and drops unsafe labels', async () => {
  const { reader } = readerOf(() => response({
    rateLimitsByLimitId: { 'bad\u0000key': snapshot({ limitId: 'codex\u0007', limitName: 'line\nbreak' }) },
  }))
  const [pool] = (await reader()).accounts[0].pools
  assert.equal(pool.id, 'codex')
  assert.equal(pool.label, null)
})

test('caches one successful read per source within the ttl', async () => {
  let at = 1_000_000
  let reads = 0
  const { reader, launches } = readerOf((method) => {
    if (method === 'account/rateLimits/read') reads++
    return response()
  }, { now: () => at })
  const first = await reader()
  at += 30_000
  const second = await reader()
  assert.equal(launches.length, 1)
  assert.equal(reads, 1)
  assert.equal(second.observedAt, first.observedAt)
  at += 60_000
  const third = await reader()
  assert.equal(launches.length, 2)
  assert.equal(third.observedAt, at)
  // Callers get their own copy and cannot disturb the cache.
  third.accounts[0].pools[0].windows[0].usedPercent = 99
  assert.equal((await reader({ forceRefresh: true })).accounts[0].pools[0].windows[0].usedPercent, 25)
})

test('forceRefresh always asks the CLI regardless of the ttl', async () => {
  const { reader, launches } = readerOf(() => response())
  await reader()
  await reader()
  await reader({ forceRefresh: true })
  assert.equal(launches.length, 2)
})

test('a failed refresh keeps the last good observation and marks it stale', async () => {
  let fail = false
  const { reader } = readerOf(() => {
    if (fail) throw new Error('SYNTHETIC PRIVATE FAILURE')
    return response()
  }, { now: () => 1_000 })
  const first = await reader()
  fail = true
  const second = await reader({ forceRefresh: true })
  assert.equal(second.stale, true)
  assert.equal(second.issue, 'unavailable')
  assert.equal(second.observedAt, first.observedAt)
  assert.deepEqual(second.accounts[0].pools, first.accounts[0].pools)
  assert.equal(second.accounts[0].stale, true)
  // The failure text itself is never carried into the result.
  assert.ok(!JSON.stringify(second).includes('SYNTHETIC PRIVATE FAILURE'))
})

test('a failed first read reports the issue without data', async () => {
  const { reader } = readerOf(() => {
    throw new Error('nope')
  })
  const result = await reader()
  assert.equal(result.observedAt, null)
  assert.equal(result.stale, true)
  assert.equal(result.issue, 'unavailable')
  assert.deepEqual(result.accounts, [])
})

test('concurrent callers in one cancellation scope share a single CLI read', async () => {
  let release
  const gate = new Promise((resolve) => {
    release = resolve
  })
  const { reader, launches } = readerOf(async () => {
    await gate
    return response()
  })
  const signal = new AbortController().signal
  const first = reader({ signal })
  const second = reader({ signal })
  release()
  const [a, b] = await Promise.all([first, second])
  assert.equal(launches.length, 1)
  assert.deepEqual(a, b)
})

test('callers with different signals do not share a read', async () => {
  const { reader, launches } = readerOf(() => response())
  await Promise.all([reader({ signal: new AbortController().signal }), reader({ signal: new AbortController().signal })])
  assert.equal(launches.length, 2)
})

test('launches the codex CLI with app-server defaults and a bounded timeout', async () => {
  const { reader, launches } = readerOf(() => response())
  await reader()
  assert.equal(launches[0].command, 'codex')
  assert.deepEqual(launches[0].args, ['app-server'])
  assert.equal(launches[0].timeoutMs, 15_000)
  assert.equal(launches[0].signal, undefined)
})

// The npm package ships the native binary inside an optional dependency; these are the layouts a
// global npm install produces on Windows, where the shims beside them need a shell to start.
const ROAMING = 'C:\\Users\\DMCQ\\AppData\\Roaming'
const NPM_PREFIX = `${ROAMING}\\npm`
const CODEX_ROOT = `${NPM_PREFIX}\\node_modules\\@openai\\codex`
const WIN_X64 = { package: '@openai/codex-win32-x64', triple: 'x86_64-pc-windows-msvc' }
const WIN_ARM64 = { package: '@openai/codex-win32-arm64', triple: 'aarch64-pc-windows-msvc' }
const vendorTail = (target) => `${target.package.replace('/', '\\')}\\vendor\\${target.triple}\\bin\\codex.exe`
const nestedExe = `${CODEX_ROOT}\\node_modules\\${vendorTail(WIN_X64)}`
const hoistedExe = `${NPM_PREFIX}\\node_modules\\${vendorTail(WIN_X64)}`
const vendoredExe = `${CODEX_ROOT}\\vendor\\${WIN_X64.triple}\\bin\\codex.exe`
const arm64Exe = `${CODEX_ROOT}\\node_modules\\${vendorTail(WIN_ARM64)}`

function resolveOnWindows({ arch = 'x64', env = {}, files = [] } = {}) {
  const existing = new Set(files.map((file) => file.toLowerCase()))
  const asked = []
  const command = resolveCodexCommand({
    platform: 'win32', arch, env,
    available: (file) => {
      asked.push(file)
      return existing.has(file.toLowerCase())
    },
  })
  return { command, asked }
}

test('resolves the native Windows executable instead of the npm shim', () => {
  const { command } = resolveOnWindows({ env: { Path: `${NPM_PREFIX};C:\\Windows\\system32` }, files: [nestedExe] })
  assert.equal(command, nestedExe)
})

test('finds the package under the npm prefix when PATH does not carry it', () => {
  const { command } = resolveOnWindows({ env: { Path: 'C:\\Windows\\system32', APPDATA: ROAMING }, files: [nestedExe] })
  assert.equal(command, nestedExe)
})

test('uses a hoisted or in-package platform binary when the nested one is absent', () => {
  assert.equal(resolveOnWindows({ env: { Path: NPM_PREFIX }, files: [hoistedExe] }).command, hoistedExe)
  assert.equal(resolveOnWindows({ env: { Path: NPM_PREFIX }, files: [vendoredExe] }).command, vendoredExe)
})

test('prefers a native codex.exe on PATH over the npm package layouts', () => {
  const direct = 'C:\\tools\\codex\\codex.exe'
  const { command } = resolveOnWindows({ env: { Path: `C:\\tools\\codex;${NPM_PREFIX}` }, files: [nestedExe, direct] })
  assert.equal(command, direct)
})

test('selects the platform package that matches the architecture', () => {
  const { command } = resolveOnWindows({ arch: 'arm64', env: { Path: NPM_PREFIX }, files: [nestedExe, arm64Exe] })
  assert.equal(command, arm64Exe)
})

test('tries both Windows triples for an architecture without a published package', () => {
  const { command } = resolveOnWindows({ arch: 'ia32', env: { Path: NPM_PREFIX }, files: [arm64Exe] })
  assert.equal(command, arm64Exe)
})

test('keeps the plain command when no native executable is installed', () => {
  const { command } = resolveOnWindows({ env: { Path: NPM_PREFIX, APPDATA: ROAMING } })
  assert.equal(command, 'codex')
})

test('only accepts absolute PATH entries and unquotes them', () => {
  const quoted = resolveOnWindows({ env: { Path: `"${NPM_PREFIX}"` }, files: [nestedExe] })
  assert.equal(quoted.command, nestedExe)
  const relative = resolveOnWindows({ env: { Path: 'npm;.\\bin' }, files: [`npm\\node_modules\\${vendorTail(WIN_X64)}`] })
  assert.equal(relative.command, 'codex')
  assert.deepEqual(relative.asked, [], 'a relative PATH entry is never joined into a launch path')
})

test('leaves non-Windows entry points untouched without reading the filesystem', () => {
  for (const platform of ['darwin', 'linux']) {
    const asked = []
    const command = resolveCodexCommand({ platform, arch: 'arm64', env: { PATH: '/usr/bin' }, available: (file) => {
      asked.push(file)
      return true
    } })
    assert.equal(command, 'codex')
    assert.deepEqual(asked, [])
  }
})

test('resolves the default entry point on every start before the CLI is launched', async () => {
  const resolved = []
  const executable = 'C:\\npm\\node_modules\\@openai\\codex\\vendor\\x86_64-pc-windows-msvc\\bin\\codex.exe'
  const { reader, launches } = readerOf(() => response(), {
    resolve: ({ command, env }) => {
      resolved.push({ command, env })
      return executable
    },
  })
  await reader()
  await reader({ forceRefresh: true })
  assert.equal(resolved.length, 2, 'a CLI installed after the plugin loaded is still found')
  assert.deepEqual(resolved[0], { command: 'codex', env: undefined })
  assert.equal(launches[0].command, executable)
  assert.deepEqual(launches[0].args, ['app-server'])
})

test('never resolves a command the caller injected', async () => {
  let resolutions = 0
  const { reader, launches } = readerOf(() => response(), {
    command: process.execPath,
    resolve: () => {
      resolutions++
      return 'ignored'
    },
  })
  await reader()
  assert.equal(resolutions, 0)
  assert.equal(launches[0].command, process.execPath)
})

test('leaves CLI routing untouched unless a system proxy policy is chosen', async () => {
  for (const [requested, args] of [
    [undefined, ['app-server']],
    ['inherit', ['app-server']],
    ['disable', ['-c', 'features.respect_system_proxy=false', 'app-server']],
    ['enable', ['-c', 'features.respect_system_proxy=true', 'app-server']],
    // An unrecognised value never turns into an implicit bypass or an explicit flag.
    ['bypass', ['app-server']],
    ['', ['app-server']],
  ]) {
    const { reader, launches } = readerOf(() => response())
    await reader({ systemProxy: requested })
    assert.deepEqual(launches[0].args, args, String(requested))
  }
})

test('places an explicit proxy flag before a custom subcommand', async () => {
  const { reader, launches } = readerOf(() => response(), { args: ['app-server', '--verbose'] })
  await reader({ systemProxy: 'disable' })
  assert.deepEqual(launches[0].args, ['-c', 'features.respect_system_proxy=false', 'app-server', '--verbose'])
})

test('keeps one cache per proxy policy so switching reads again', async () => {
  const { reader, launches } = readerOf(() => response())
  await reader()
  await reader({ systemProxy: 'inherit' })
  assert.equal(launches.length, 1)
  await reader({ systemProxy: 'disable' })
  assert.equal(launches.length, 2)
  await reader({ systemProxy: 'disable' })
  assert.equal(launches.length, 2)
  await reader()
  assert.equal(launches.length, 2)
  await reader({ systemProxy: 'enable', forceRefresh: true })
  assert.equal(launches.length, 3)
})

test('a late result from the previous policy cannot replace the new policy result', async () => {
  let releaseInherit
  const inheritGate = new Promise((resolve) => {
    releaseInherit = resolve
  })
  const disabled = ['-c', 'features.respect_system_proxy=false']
  const { reader, launches } = readerOf(async (method, params, launch) => {
    if (method !== 'account/rateLimits/read') return { userAgent: 'mock' }
    if (!launch.args.includes(disabled[1])) await inheritGate
    return launch.args[0] === '-c'
      ? response({ rateLimitsByLimitId: { codex: snapshot({ primary: { ...WINDOW_5H, usedPercent: 80 }, secondary: null }) } })
      : response()
  })
  const inherited = reader()
  const switched = await reader({ systemProxy: 'disable' })
  assert.equal(switched.accounts[0].pools[0].windows[0].usedPercent, 80)
  releaseInherit()
  assert.equal((await inherited).accounts[0].pools[0].windows[0].usedPercent, 25)
  assert.equal(launches.length, 2)
  const again = await reader({ systemProxy: 'disable' })
  assert.equal(again.accounts[0].pools[0].windows[0].usedPercent, 80)
  assert.equal(launches.length, 2)
})

test('shares an in-flight read only within one policy and signal', async () => {
  let release
  const gate = new Promise((resolve) => {
    release = resolve
  })
  const { reader, launches } = readerOf(async (method) => {
    if (method === 'account/rateLimits/read') await gate
    return response()
  })
  const signal = new AbortController().signal
  const pending = [reader({ signal }), reader({ signal, systemProxy: 'inherit' }), reader({ signal, systemProxy: 'disable' })]
  release()
  await Promise.all(pending)
  assert.equal(launches.length, 2)
})

test('a policy change never borrows another policy last good data', async () => {
  let fail = false
  const { reader } = readerOf((method) => {
    if (method !== 'account/rateLimits/read') return { userAgent: 'mock' }
    if (fail) throw new Error('nope')
    return response()
  })
  await reader()
  fail = true
  const switched = await reader({ systemProxy: 'disable' })
  assert.equal(switched.issue, 'unavailable')
  assert.equal(switched.observedAt, null)
  assert.deepEqual(switched.accounts, [])
  const back = await reader()
  assert.equal(back.issue, null)
  assert.equal(back.stale, false)
})

// Real child processes running a simulated app-server, so the stdio protocol, timeouts and
// process cleanup are covered rather than mocked away.
function serverSource(onRead) {  return `let buffer = ''
const fs = require('node:fs')
function send(message) { process.stdout.write(JSON.stringify(message) + '\\n') }
if (process.argv[2]) fs.writeFileSync(process.argv[2], String(process.pid))
function onRead(message) { ${onRead} }
process.stdin.on('data', (chunk) => {
  buffer += chunk
  let index
  while ((index = buffer.indexOf('\\n')) >= 0) {
    const line = buffer.slice(0, index)
    buffer = buffer.slice(index + 1)
    if (!line.trim()) continue
    const message = JSON.parse(line)
    if (message.method === 'initialize') send({ jsonrpc: '2.0', id: message.id, result: { userAgent: 'mock-codex/0.172.0' } })
    else if (message.method === 'initialized') continue
    else if (message.method === 'account/rateLimits/read') onRead(message)
    else send({ jsonrpc: '2.0', id: message.id, error: { code: -32601, message: 'unknown method' } })
  }
})
`
}

async function withMockCli(onRead, use) {
  return withFixture({ 'mock-app-server.cjs': serverSource(onRead) }, async (dir) => {
    const script = join(dir, 'mock-app-server.cjs')
    const pidFile = join(dir, 'pid')
    const launcher = { command: process.execPath, args: [script, pidFile] }
    return use({ ...launcher, pidFile, dir })
  })
}

// The same mock app-server, but each process start uses the next scripted step, so a sequence of
// reads can move from success to failure.
async function withMockSteps(steps, use) {
  return withFixture({ 'mock-app-server.cjs': sequenceSource(steps) }, async (dir) => {
    const script = join(dir, 'mock-app-server.cjs')
    const pidFile = join(dir, 'pid')
    const stepFile = join(dir, 'step')
    return use({ command: process.execPath, args: [script, pidFile, stepFile], pidFile, dir })
  })
}

function sequenceSource(steps) {
  return `let buffer = ''
const fs = require('node:fs')
function send(message) { process.stdout.write(JSON.stringify(message) + '\\n') }
if (process.argv[2]) fs.writeFileSync(process.argv[2], String(process.pid))
const stepFile = process.argv[3]
let index = 0
try { index = Number(fs.readFileSync(stepFile, 'utf8')) || 0 } catch {}
fs.writeFileSync(stepFile, String(index + 1))
const steps = [${steps.map((body) => `(message) => { ${body} }`).join(',')}]
function onRead(message) { steps[Math.min(index, steps.length - 1)](message) }
process.stdin.on('data', (chunk) => {
  buffer += chunk
  let at
  while ((at = buffer.indexOf('\\n')) >= 0) {
    const line = buffer.slice(0, at)
    buffer = buffer.slice(at + 1)
    if (!line.trim()) continue
    const message = JSON.parse(line)
    if (message.method === 'initialize') send({ jsonrpc: '2.0', id: message.id, result: { userAgent: 'mock-codex/0.172.0' } })
    else if (message.method === 'initialized') continue
    else if (message.method === 'account/rateLimits/read') onRead(message)
  }
})
`
}

const success = `send({ jsonrpc: '2.0', id: message.id, result: ${JSON.stringify(response())} })`

test('tolerates notifications and CLI log lines around the response', async () => {
  await withMockCli(`process.stdout.write('a log line\\n'); send({ jsonrpc: '2.0', method: 'remoteControl/status/changed', params: {} }); ${success}`, async (launch) => {
    const reader = createCodexQuotaReader(launch)
    const result = await reader()
    assert.equal(result.issue, null)
    assert.equal(result.accounts[0].pools[0].windows.length, 2)
  })
})

test('maps a login-required JSON-RPC error to auth_required', async () => {
  await withMockCli(`send({ jsonrpc: '2.0', id: message.id, error: { code: -32600, message: 'codex account authentication required to read rate limits' } })`, async (launch) => {
    const result = await createCodexQuotaReader(launch)()
    assert.equal(result.issue, 'auth_required')
    assert.equal(result.observedAt, null)
    assert.ok(!JSON.stringify(result).includes('authentication required'))
  })
})

test('maps forbidden, expired and unsupported errors', async () => {
  const cases = [
    ["{ code: -32000, message: 'forbidden' }", 'forbidden'],
    ["{ code: -32600, message: 'chatgpt authentication required to read rate limits' }", 'auth_required'],
    ["{ code: -32600, message: 'token expired' }", 'expired'],
    ["{ code: -32601, message: 'method not found' }", 'unsupported'],
    ["{ code: -32603, message: 'failed to fetch codex rate limits: no snapshots returned' }", 'snapshot_missing'],
    ["{ code: -32603, message: 'socket closed' }", 'unavailable'],
  ]
  for (const [error, issue] of cases) {
    await withMockCli(`send({ jsonrpc: '2.0', id: message.id, error: ${error} })`, async (launch) => {
      const result = await createCodexQuotaReader(launch)()
      assert.equal(result.issue, issue, error)
    })
  }
})

test('maps a missing CLI executable to cli_unavailable', async () => {
  await withFixture({}, async (dir) => {
    const result = await createCodexQuotaReader({ command: join(dir, 'absent-codex'), args: ['app-server'] })()
    assert.equal(result.issue, 'cli_unavailable')
    assert.equal(result.stale, true)
    assert.deepEqual(result.accounts, [])
  })
})

test('maps a CLI that exits before answering to unavailable', async () => {
  await withMockCli('process.exit(3)', async (launch) => {
    // The mock exits on the first read request instead of answering it.
    const result = await createCodexQuotaReader(launch)()
    assert.equal(result.issue, 'unavailable')
  })
})

test('bounds a silent CLI with the timeout and stops the process', async () => {
  await withMockCli('void message', async (launch) => {
    const reader = createCodexQuotaReader({ ...launch, timeoutMs: 300 })
    const started = Date.now()
    const result = await reader()
    assert.equal(result.issue, 'unavailable')
    assert.ok(Date.now() - started < 5000)
    await assertStopped(launch.pidFile)
  })
})

test('rejects with the caller abort reason and stops the process', async () => {
  await withMockCli('void message', async (launch) => {
    const controller = new AbortController()
    const reader = createCodexQuotaReader({ ...launch, timeoutMs: 10_000 })
    const pending = reader({ signal: controller.signal })
    const rejected = assert.rejects(pending, /cancelled by caller/u)
    // Cancel only once the mock CLI is running: starting a process takes longer than a fixed
    // delay on Windows, and a kill before it writes its pid would test nothing.
    await waitForPid(launch.pidFile)
    controller.abort(new Error('cancelled by caller'))
    await rejected
    await assertStopped(launch.pidFile)
  })
})

test('rejects oversized protocol output', async () => {
  await withMockCli("process.stdout.write('x'.repeat(300 * 1024) + '\\n')", async (launch) => {
    const result = await createCodexQuotaReader(launch)()
    assert.equal(result.issue, 'snapshot_invalid')
    await assertStopped(launch.pidFile)
  })
})

async function assertStopped(pidFile) {
  const { readFile } = await import('node:fs/promises')
  let pid
  for (let attempt = 0; attempt < 40 && !pid; attempt++) {
    try {
      pid = Number(await readFile(pidFile, 'utf8'))
    } catch {
      await new Promise((resolve) => setTimeout(resolve, 25))
    }
  }
  assert.ok(pid > 0, 'the mock CLI should have started')
  for (let attempt = 0; attempt < 40; attempt++) {
    try {
      process.kill(pid, 0)
    } catch {
      return
    }
    await new Promise((resolve) => setTimeout(resolve, 25))
  }
  assert.fail(`the CLI process ${pid} was left running`)
}
// Cache state: the last correct observation and the state of the latest attempt are kept
// separately per policy, so a failed attempt never re-degrades into "fresh" numbers.
test('a plain read after a failed refresh keeps the failure instead of fresh numbers', async () => {
  let fail = false
  let at = 1_000
  const { reader, launches } = readerOf((method) => {
    if (method !== 'account/rateLimits/read') return { userAgent: 'mock' }
    if (fail) throw new Error('nope')
    return response()
  }, { now: () => at })
  const first = await reader()
  fail = true
  const failed = await reader({ forceRefresh: true })
  assert.equal(failed.stale, true)
  assert.equal(failed.issue, 'unavailable')
  at += 1_000
  const plain = await reader()
  assert.equal(launches.length, 2, 'the plain read stays inside the ttl')
  assert.equal(plain.stale, true)
  assert.equal(plain.issue, 'unavailable')
  assert.equal(plain.observedAt, first.observedAt)
  assert.deepEqual(plain.accounts[0].pools, first.accounts[0].pools)
  assert.equal(plain.accounts[0].stale, true)
  assert.equal(plain.accounts[0].issue, 'unavailable')
  fail = false
  at += 120_000
  const recovered = await reader()
  assert.equal(recovered.stale, false)
  assert.equal(recovered.issue, null)
})

test('a login that no longer holds stops showing the previous numbers', async () => {
  const authError = "send({ jsonrpc: '2.0', id: message.id, error: { code: -32600, message: 'codex account authentication required to read rate limits' } })"
  await withMockSteps([success, authError], async (launch) => {
    let at = 1_000_000
    const reader = createCodexQuotaReader({ ...launch, now: () => at })
    assert.equal((await reader()).issue, null)
    const failed = await reader({ forceRefresh: true })
    assert.equal(failed.issue, 'auth_required')
    assert.equal(failed.observedAt, null)
    assert.deepEqual(failed.accounts, [])
    at += 5_000
    const cached = await reader()
    assert.equal(cached.issue, 'auth_required')
    assert.deepEqual(cached.accounts, [])
    at += 120_000
    const retried = await reader()
    assert.equal(retried.issue, 'auth_required')
    assert.equal(retried.observedAt, null)
    assert.deepEqual(retried.accounts, [])
  })
})

test('windows with a period but no percentage stay unknown, cached or not', async () => {
  let at = 1_000
  const { reader, launches } = readerOf(() => response({
    rateLimitsByLimitId: { codex: snapshot({ primary: { windowDurationMins: 300, resetsAt: 1_800_000_000 }, secondary: null }) },
  }), { now: () => at })
  const first = await reader()
  assert.equal(first.issue, 'quota_unknown')
  assert.equal(first.stale, false)
  assert.deepEqual(first.accounts[0].pools[0].windows, [
    { durationMins: 300, usedPercent: null, remainingPercent: null, resetsAt: 1_800_000_000_000 },
  ])
  at += 10_000
  const cached = await reader()
  assert.equal(launches.length, 1)
  assert.equal(cached.issue, 'quota_unknown')
  assert.deepEqual(cached.accounts[0].pools[0].windows, first.accounts[0].pools[0].windows)
})

test('a slow attempt cannot overwrite a newer one for the same policy', async () => {
  const gates = []
  let reads = 0
  const { reader } = readerOf(async (method) => {
    if (method !== 'account/rateLimits/read') return { userAgent: 'mock' }
    const index = reads++
    await new Promise((resolve) => {
      gates[index] = resolve
    })
    return response({
      rateLimitsByLimitId: { codex: snapshot({ primary: { ...WINDOW_5H, usedPercent: index === 0 ? 25 : 80 }, secondary: null }) },
    })
  })
  const older = reader({ signal: new AbortController().signal })
  const newer = reader({ signal: new AbortController().signal })
  await until(() => gates[0] && gates[1])
  gates[1]()
  assert.equal((await newer).accounts[0].pools[0].windows[0].usedPercent, 80)
  gates[0]()
  assert.equal((await older).accounts[0].pools[0].windows[0].usedPercent, 25)
  const plain = await reader()
  assert.equal(plain.accounts[0].pools[0].windows[0].usedPercent, 80)
  assert.equal(plain.stale, false)
})

test('a cancelled attempt publishes nothing', async () => {
  const gates = []
  let reads = 0
  const { reader } = readerOf(async (method) => {
    if (method !== 'account/rateLimits/read') return { userAgent: 'mock' }
    const index = reads++
    await new Promise((resolve) => {
      gates[index] = resolve
    })
    return response({
      rateLimitsByLimitId: { codex: snapshot({ primary: { ...WINDOW_5H, usedPercent: index === 0 ? 25 : 80 }, secondary: null }) },
    })
  })
  const controller = new AbortController()
  const cancelled = reader({ signal: controller.signal })
  const newer = reader({ signal: new AbortController().signal })
  await until(() => gates[0] && gates[1])
  gates[1]()
  assert.equal((await newer).accounts[0].pools[0].windows[0].usedPercent, 80)
  controller.abort(new Error('cancelled by caller'))
  gates[0]()
  await assert.rejects(cancelled, /cancelled by caller/u)
  const plain = await reader()
  assert.equal(plain.accounts[0].pools[0].windows[0].usedPercent, 80)
  assert.equal(plain.stale, false)
})

// The default `codex` entry point is a launcher that may run the native binary as its own child.
// These checks use a POSIX process group; Windows process handling is not verified.
const launcherSource = `const { spawn } = require('node:child_process')
const fs = require('node:fs')
const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' })
fs.writeFileSync(process.argv[2], String(process.pid))
fs.writeFileSync(process.argv[3], String(child.pid))
process.stdin.on('data', () => {})
`

async function withMockLauncher(use) {
  return withFixture({ 'mock-launcher.cjs': launcherSource }, async (dir) => {
    const files = { launcher: join(dir, 'launcher.pid'), child: join(dir, 'child.pid') }
    try {
      return await use({
        command: process.execPath,
        args: [join(dir, 'mock-launcher.cjs'), files.launcher, files.child],
        files,
      })
    } finally {
      for (const file of Object.values(files)) {
        const pid = await readPid(file)
        if (pid) killPid(pid)
      }
    }
  })
}

const groupOnly = { skip: process.platform === 'win32' ? 'POSIX process groups only' : false }

test('cancel reaps the children a mock launcher started', groupOnly, async () => {
  await withMockLauncher(async (launch) => {
    const controller = new AbortController()
    const reader = createCodexQuotaReader({ ...launch, timeoutMs: 10_000 })
    const pending = reader({ signal: controller.signal })
    const childPid = await waitForPid(launch.files.child)
    controller.abort(new Error('cancelled by caller'))
    await assert.rejects(pending, /cancelled by caller/u)
    assert.ok(await waitGone(childPid), `the launcher child ${childPid} was left running`)
    assert.ok(await waitGone(await readPid(launch.files.launcher)), 'the launcher was left running')
  })
})

test('a timeout reaps the children a mock launcher started', groupOnly, async () => {
  await withMockLauncher(async (launch) => {
    const reader = createCodexQuotaReader({ ...launch, timeoutMs: 800 })
    const pending = reader()
    const childPid = await waitForPid(launch.files.child)
    assert.equal((await pending).issue, 'unavailable')
    assert.ok(await waitGone(childPid), `the launcher child ${childPid} was left running`)
  })
})

async function readPid(file) {
  try {
    const pid = Number(await readFile(file, 'utf8'))
    return Number.isSafeInteger(pid) && pid > 0 ? pid : null
  } catch {
    return null
  }
}

async function waitForPid(file) {
  for (let attempt = 0; attempt < 200; attempt++) {
    const pid = await readPid(file)
    if (pid) return pid
    await new Promise((resolve) => setTimeout(resolve, 25))
  }
  assert.fail(`${file} was never written`)
}

const alive = (pid) => {
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}

function killPid(pid) {
  try {
    process.kill(pid, 'SIGKILL')
  } catch {
    // Already gone.
  }
}

async function waitGone(pid, timeoutMs = 4000) {
  for (let attempt = 0; attempt < timeoutMs / 25; attempt++) {
    if (!alive(pid)) return true
    await new Promise((resolve) => setTimeout(resolve, 25))
  }
  return !alive(pid)
}

async function until(condition, label = 'condition was never met') {
  for (let attempt = 0; attempt < 200; attempt++) {
    if (condition()) return
    await new Promise((resolve) => setTimeout(resolve, 5))
  }
  assert.fail(label)
}

// A confirmed failure of the CLI login is a property of this machine, not of one proxy route: the
// numbers read under that session are void for every policy until the CLI accepts a login again.
// These checks drive a real mock CLI because the login errors come from the JSON-RPC layer.
function identitySource(behaviors) {
  return `#!/usr/bin/env node
const fs = require('node:fs')
const argv = process.argv.slice(2)
const flag = argv.find((arg) => arg.startsWith('features.respect_system_proxy='))
const policy = flag ? flag.split('=')[1] : 'inherit'
const files = argv.filter((arg) => arg !== '-c' && !arg.startsWith('features.'))
const [pidFile, stepFile, logFile] = files
const behaviors = ${JSON.stringify(behaviors)}
let index = 0
try { index = Number(fs.readFileSync(stepFile, 'utf8')) || 0 } catch {}
fs.writeFileSync(stepFile, String(index + 1))
fs.writeFileSync(pidFile, String(process.pid))
fs.appendFileSync(logFile, policy + '\\n')
const behavior = behaviors[Math.min(index, behaviors.length - 1)]
const send = (message) => process.stdout.write(JSON.stringify(message) + '\\n')
let buffer = ''
process.stdin.on('data', (chunk) => {
  buffer += chunk
  let at
  while ((at = buffer.indexOf('\\n')) >= 0) {
    const line = buffer.slice(0, at)
    buffer = buffer.slice(at + 1)
    if (!line.trim()) continue
    const message = JSON.parse(line)
    if (message.method === 'initialize') send({ jsonrpc: '2.0', id: message.id, result: { userAgent: 'mock-codex/0.172.0' } })
    else if (message.method === 'initialized') continue
    else if (message.method === 'account/rateLimits/read') answer(message)
  }
})
function answer(message) {
  if (behavior.mode === 'silent') return
  setTimeout(() => {
    if (behavior.mode === 'auth') {
      send({ jsonrpc: '2.0', id: message.id, error: { code: -32600, message: 'codex account authentication required to read rate limits' } })
    } else if (behavior.mode === 'expired') {
      send({ jsonrpc: '2.0', id: message.id, error: { code: -32600, message: 'auth token expired' } })
    } else {
      send({ jsonrpc: '2.0', id: message.id, result: behavior.result })
    }
  }, behavior.delayMs ?? 0)
}
`
}

async function withIdentityCli(behaviors, use) {
  return withFixture({ 'mock-codex': identitySource(behaviors) }, async (dir) => {
    const script = join(dir, 'mock-codex')
    await chmod(script, 0o700)
    const files = { step: join(dir, 'step'), log: join(dir, 'policy.log') }
    return use({ command: script, args: [join(dir, 'run.pid'), files.step, files.log], files })
  })
}

const quotaResult = (usedPercent) => response({
  rateLimitsByLimitId: { codex: snapshot({ primary: { ...WINDOW_5H, usedPercent }, secondary: null }) },
})

async function readLines(file) {
  try {
    return (await readFile(file, 'utf8')).split('\n').filter(Boolean)
  } catch {
    return []
  }
}

async function waitFor(predicate, label) {
  for (let attempt = 0; attempt < 400; attempt++) {
    if (await predicate()) return
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
  assert.fail(label ?? 'condition was never met')
}

const startedReads = (launch) => readLines(launch.files.log)
const shellCli = { skip: process.platform === 'win32' ? 'the mock CLI is a POSIX launcher script' : false }

for (const mode of ['auth', 'expired']) {
  test(`a confirmed ${mode === 'auth' ? 'logout' : 'expired login'} clears the numbers of every proxy policy`, shellCli, async () => {
    const behaviors = [{ result: quotaResult(25) }, { mode }, { result: quotaResult(80) }]
    await withIdentityCli(behaviors, async (launch) => {
      let at = 1_000_000
      const reader = createCodexQuotaReader({ ...launch, now: () => at })
      const enabled = await reader({ systemProxy: 'enable', forceRefresh: true })
      assert.equal(enabled.accounts[0].pools[0].windows[0].usedPercent, 25)
      const failed = await reader({ systemProxy: 'disable', forceRefresh: true })
      assert.equal(failed.issue, mode === 'auth' ? 'auth_required' : 'expired')
      assert.deepEqual(failed.accounts, [])
      at += 5_000
      // Switching back inside the ttl must not show the old numbers and must not reach the CLI.
      const back = await reader({ systemProxy: 'enable' })
      assert.equal(back.issue, mode === 'auth' ? 'auth_required' : 'expired')
      assert.equal(back.observedAt, null)
      assert.equal(back.stale, true)
      assert.deepEqual(back.accounts, [])
      assert.deepEqual(await startedReads(launch), ['true', 'false'])
      at += 120_000
      const recovered = await reader({ systemProxy: 'enable' })
      assert.equal(recovered.issue, null)
      assert.equal(recovered.stale, false)
      assert.equal(recovered.accounts[0].pools[0].windows[0].usedPercent, 80)
      assert.deepEqual(await startedReads(launch), ['true', 'false', 'true'])
    })
  })
}

test('a read that was in flight cannot bring numbers back after the login was rejected', shellCli, async () => {
  const behaviors = [{ result: quotaResult(25), delayMs: 600 }, { mode: 'auth' }, { result: quotaResult(80) }]
  await withIdentityCli(behaviors, async (launch) => {
    const reader = createCodexQuotaReader(launch)
    const slow = reader({ systemProxy: 'enable', forceRefresh: true })
    await waitFor(async () => (await startedReads(launch)).length >= 1, 'the slow read never started')
    const failed = await reader({ systemProxy: 'disable', forceRefresh: true })
    assert.equal(failed.issue, 'auth_required')
    const late = await slow
    assert.equal(late.issue, 'auth_required')
    assert.equal(late.observedAt, null)
    assert.deepEqual(late.accounts, [])
    const recovered = await reader({ systemProxy: 'enable', forceRefresh: true })
    assert.equal(recovered.issue, null)
    assert.equal(recovered.accounts[0].pools[0].windows[0].usedPercent, 80)
  })
})

test('a cancelled read neither publishes nor clears valid numbers', shellCli, async () => {
  const behaviors = [{ result: quotaResult(25) }, { mode: 'auth', delayMs: 600 }, { result: quotaResult(80) }]
  await withIdentityCli(behaviors, async (launch) => {
    const reader = createCodexQuotaReader(launch)
    const first = await reader({ systemProxy: 'enable', forceRefresh: true })
    assert.equal(first.accounts[0].pools[0].windows[0].usedPercent, 25)
    const controller = new AbortController()
    const cancelled = reader({ systemProxy: 'disable', forceRefresh: true, signal: controller.signal })
    await waitFor(async () => (await startedReads(launch)).length >= 2, 'the cancelled read never started')
    controller.abort(new Error('cancelled by caller'))
    await assert.rejects(cancelled, /cancelled by caller/u)
    const stillThere = await reader({ systemProxy: 'enable' })
    assert.equal(stillThere.issue, null)
    assert.equal(stillThere.stale, false)
    assert.equal(stillThere.accounts[0].pools[0].windows[0].usedPercent, 25)
  })
})

test('an older failure cannot clear numbers a newer success already refreshed', shellCli, async () => {
  const behaviors = [{ result: quotaResult(25) }, { mode: 'auth', delayMs: 700 }, { result: quotaResult(80) }]
  await withIdentityCli(behaviors, async (launch) => {
    const reader = createCodexQuotaReader(launch)
    await reader({ systemProxy: 'enable', forceRefresh: true })
    const slowFailure = reader({ systemProxy: 'disable', forceRefresh: true })
    await waitFor(async () => (await startedReads(launch)).length >= 2, 'the slow failure never started')
    const refreshed = await reader({ systemProxy: 'enable', forceRefresh: true })
    assert.equal(refreshed.accounts[0].pools[0].windows[0].usedPercent, 80)
    const late = await slowFailure
    assert.equal(late.issue, 'auth_required')
    assert.deepEqual(late.accounts, [])
    const kept = await reader({ systemProxy: 'enable' })
    assert.equal(kept.issue, null)
    assert.equal(kept.accounts[0].pools[0].windows[0].usedPercent, 80)
    const disable = await reader({ systemProxy: 'disable' })
    assert.equal(disable.issue, 'auth_required')
    assert.deepEqual(disable.accounts, [])
  })
})

// Device quota proxy: an explicit, opt-in route for the quota subprocess on a headless device
// whose GUI worker never inherited the terminal's proxy environment.
const deviceProxy = (config) => JSON.stringify(config)

test('keeps the inherited environment when the device names no proxy', async () => {
  const { reader, launches } = readerOf(() => response())
  await reader()
  assert.equal(launches[0].env, undefined)
})

test('starts the CLI with the device proxy as its whole proxy environment', async () => {
  const config = { HTTPS_PROXY: 'http://127.0.0.1:3128', NO_PROXY: 'localhost,*.local' }
  await withTestEnv('ALL_PROXY', 'socks5://inherited.invalid:1', async () => {
    await withFixture({ [QUOTA_PROXY_FILE]: deviceProxy(config) }, async (directory) => {
      await withTestEnv('PI_CODING_AGENT_DIR', directory, async () => {
        const { reader, launches } = readerOf(() => response())
        const result = await reader()
        assert.equal(result.issue, null)
        const env = launches[0].env
        assert.equal(env.HTTPS_PROXY, 'http://127.0.0.1:3128/')
        assert.equal(env.https_proxy, 'http://127.0.0.1:3128/')
        assert.equal(env.NO_PROXY, 'localhost,*.local')
        assert.equal(env.no_proxy, 'localhost,*.local')
        assert.equal(env.ALL_PROXY, undefined)
        assert.equal(env.all_proxy, undefined)
        // Routing is still the CLI's own decision; this adapter never adds a bypass flag.
        assert.deepEqual(launches[0].args, ['app-server'])
      })
    })
  })
})

test('a device proxy file that cannot be used fails the read instead of connecting directly', async () => {
  for (const content of ['{', deviceProxy({ HTTPS_PROXY: 'http://127.0.0.1:3128/path' }), deviceProxy({ NO_PROXY: 'localhost' })]) {
    await withFixture({ [QUOTA_PROXY_FILE]: content }, async (directory) => {
      await withTestEnv('PI_CODING_AGENT_DIR', directory, async () => {
        const { reader, launches } = readerOf(() => response())
        const result = await reader()
        assert.equal(result.issue, 'unavailable')
        assert.equal(result.stale, true)
        assert.equal(result.observedAt, null)
        assert.deepEqual(result.accounts, [])
        assert.equal(launches.length, 0, 'the CLI must not be started without the configured route')
        assert.ok(!JSON.stringify(result).includes('127.0.0.1:3128'))
      })
    })
  }
})

test('a real CLI process receives the device proxy in both cases', shellCli, async () => {
  await withFixture({ [QUOTA_PROXY_FILE]: deviceProxy({ HTTPS_PROXY: 'http://127.0.0.1:3128' }) }, async (device) => {
    await withTestEnv('PI_CODING_AGENT_DIR', device, async () => {
      await withTestEnv('ALL_PROXY', 'socks5://inherited.invalid:1', async () => {
        await withFixture({}, async (dir) => {
          const record = join(dir, 'child-env.json')
          const dump = `require('node:fs').writeFileSync(${JSON.stringify(record)}, JSON.stringify({\n` +
            '  HTTPS_PROXY: process.env.HTTPS_PROXY, https_proxy: process.env.https_proxy, ALL_PROXY: process.env.ALL_PROXY }))\n'
          const script = join(dir, 'mock-app-server.cjs')
          await writeFile(script, dump + serverSource(success))
          const reader = createCodexQuotaReader({ command: process.execPath, args: [script] })
          assert.equal((await reader()).issue, null)
          const env = JSON.parse(await readFile(record, 'utf8'))
          assert.equal(env.HTTPS_PROXY, 'http://127.0.0.1:3128/')
          assert.equal(env.https_proxy, 'http://127.0.0.1:3128/')
          assert.equal(env.ALL_PROXY, undefined)
        })
      })
    })
  })
})
