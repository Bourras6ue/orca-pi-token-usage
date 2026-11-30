import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { test } from 'node:test'
import { cleanEnvironment, createOrcaRemote, focusIssue, mapOrcaError, resolveOrcaCli, toWorktreeSelector } from './orca-remote.mjs'
import { CONTENT_BLOCK_BYTES, UsageError } from './pi-usage.mjs'
import { withMockOrca } from './test-fixture.mjs'

const envList = (...ids) => ({ environments: ids.map((id) => ({ id, name: `Host ${id}` })) })
const envelope = (method, result) => ({ pluginKey: 'local.pi-token-usage', name: method, result })
const usage = { input: 0, output: 1, cacheRead: 0, cacheWrite: 0, total: 1, cost: null }
const workspaceId = 'identity:wt2:local:fixture'
const scope = { sessionId: 'session', snapshot: 'snapshot' }
const turnScope = { ...scope, turnId: 'user:u' }
const focus = { version: 3, environmentId: null, hostName: '本机', workspaceId, workspaceName: 'Fixture',
  kind: 'single', activeSessions: [{ sessionId: 'session', title: '标题', lastPrompt: '副标题', turnCount: 2,
    updatedAt: null, state: 'working', stateStartedAt: 0 }], issue: null }
const report = { version: 3, ...scope, usage, requestCount: 1, measuredRequests: 1, turnCount: 1, hasOlder: false,
  partial: false, models: [{ key: 'p/m', provider: 'p', model: 'm', usage, requestCount: 1, measuredRequests: 1 }],
  turns: [{ id: turnScope.turnId, number: 1, at: null, usage, requestCount: 1, measuredRequests: 1,
    promptPreview: null, answerPreview: 'answer', hasContent: true }] }
const requests = { version: 3, ...turnScope, requests: [{ id: 'a', at: 0, model: 'model', provider: null, stopReason: null,
  durationMs: null, usage, outputPreview: 'answer', toolCalls: ['read'], hasContent: true }], hasMore: false }
const content = { version: 3, ...turnScope, requestId: 'a', blocks: [{ kind: 'assistant', label: null, text: 'answer',
  truncated: false }], truncated: false }

const resolveWith = (options, ...files) => resolveOrcaCli({ env: {}, ...options, available: (file) => files.includes(file) })

test('CLI resolution ignores inherited commands and prefers explicit settings and package paths', () => {
  const mac = { platform: 'darwin', execPath: '/Fixture/Orca.app/Contents/MacOS/Orca',
    argv1: '/Fixture/Orca.app/Contents/Resources/app.asar.unpacked/out/main/plugin-host-entry.js' }
  const launcher = '/Fixture/Orca.app/Contents/Resources/bin/orca'
  const fromEnv = { ...mac, env: { ORCA_CLI_COMMAND: '/from-env/orca' } }
  assert.equal(resolveWith({ ...fromEnv, orcaCliPath: ' /configured/orca ' }, launcher).file, '/configured/orca')
  assert.equal(resolveWith({ ...fromEnv, orcaCliPath: '/unsafe\r' }, launcher, '/from-env/orca').file, launcher)
  for (const entry of ['app.asar.unpacked/cli/index.js', 'app.asar.unpacked/out/cli/index.js']) {
    const full = `/Fixture/Orca.app/Contents/Resources/${entry}`
    assert.deepEqual(resolveWith(mac, full), { file: mac.execPath, prefix: [full], electron: true })
  }
  const fixed = '/Applications/Orca.app/Contents/Resources/bin/orca'
  assert.equal(resolveWith(mac, fixed).file, fixed)
  assert.equal(resolveWith(mac).file, 'orca')

  const windows = { platform: 'win32', execPath: 'C:\\Orca\\Orca.exe',
    argv1: 'C:\\Orca\\resources\\app.asar.unpacked\\out\\main\\plugin-host-entry.js' }
  const exe = 'C:\\Orca\\resources\\bin\\orca.exe'
  const cmd = 'C:\\Orca\\resources\\bin\\orca.cmd'
  const js = 'C:\\Orca\\resources\\app.asar.unpacked\\out\\cli\\index.js'
  assert.equal(resolveWith(windows, exe, cmd).file, exe)
  assert.deepEqual(resolveWith(windows, cmd, js), { file: windows.execPath, prefix: [js], electron: true })
  assert.deepEqual(resolveWith({ ...windows, orcaCliPath: cmd }, cmd, js, windows.execPath),
    { file: windows.execPath, prefix: [js], electron: true })
  assert.equal(resolveWith(windows).file, 'orca')

  const linux = { platform: 'linux', execPath: '/fixture/Orca/orca',
    argv1: '/fixture/Orca/resources/app.asar.unpacked/out/main/plugin-host-entry.js',
    env: { ORCA_CLI_COMMAND: '/usr/bin/orca' } }
  const linuxEntry = '/fixture/Orca/resources/app.asar.unpacked/out/cli/index.js'
  assert.deepEqual(resolveWith(linux, linuxEntry, '/usr/bin/orca-ide'),
    { file: linux.execPath, prefix: [linuxEntry], electron: true })
  assert.equal(resolveWith(linux, '/usr/bin/orca-ide', '/usr/bin/orca').file, '/usr/bin/orca-ide')
  assert.equal(resolveWith(linux, '/usr/bin/orca').file, 'orca-ide')
})

test('worktree selectors stay opaque and known prefixes are never doubled', () => {
  for (const id of ['folder:opaque', 'id:folder:opaque', workspaceId]) assert.equal(toWorktreeSelector(id), id)
  assert.equal(toWorktreeSelector('repo::H:/a b'), 'id:repo::H:/a b')
  assert.equal(toWorktreeSelector('--argument'), 'id:--argument')
  assert.throws(() => toWorktreeSelector(' \t '), { code: 'remote_unresolved' })
})

test('maps CLI failure, Orca errors, wrapped request errors and normalized business codes', () => {
  const expected = {
    ENOENT: 'cli_unavailable', remote_runtime_unavailable: 'remote_offline', selector_not_found: 'remote_unresolved',
    plugin_not_found: 'remote_plugin_missing', invalid_argument: 'remote_plugin_not_dev', unknown_method: 'remote_plugin_outdated',
    timeout: 'remote_timeout', stale_snapshot: 'stale_snapshot', branch_undetermined: 'branch_undetermined', too_large: 'too_large',
  }
  for (const [code, mapped] of Object.entries(expected)) {
    assert.equal(mapOrcaError({ code }).code, mapped)
    assert.equal(mapOrcaError({ code: 'plugin_request_failed', data: { requestCode: code } }).code, mapped)
  }
  for (const code of ['stale_snapshot', 'branch_undetermined']) {
    const original = new UsageError(code)
    assert.equal(mapOrcaError({ code: 'plugin_request_failed', message: original.message,
      data: { requestCode: 'action_failed' } }).code, code)
  }
  const missing = { code: 'plugin_request_failed', data: { requestCode: 'action_failed' }, message: 'Synthetic business error' }
  assert.throws(() => { throw mapOrcaError(missing) }, { code: 'action_failed', message: missing.message })
  assert.equal(mapOrcaError({ code: 'invalid_argument', message: 'is an installed plugin' }).code, 'remote_plugin_not_dev')
  assert.equal(mapOrcaError({ code: 'unrecognized' }).code, 'remote_error')
  assert.equal(focusIssue(mapOrcaError({ code: 'remote_runtime_unavailable' })).code, 'remote_offline')
  assert.equal(focusIssue(Error('no workspace has this id')).code, 'remote_error')
})

test('probes paired environments concurrently, aborts losers, and expires ownership independently', async () => {
  let clock = 0, lists = 0, probes = 0, aborted = 0
  const remote = createOrcaRemote({ now: () => clock, run: async (args, { signal, timeout }) => {
    if (args[0] === 'environment') {
      assert.equal(timeout, 3000)
      lists++
      return envList('loser', 'winner')
    }
    assert.equal(timeout, 5000)
    assert.equal(args[5], workspaceId)
    probes++
    if (args[3] === 'winner') return { worktree: {} }
    return new Promise((_resolve, reject) => signal.addEventListener('abort', () => {
      aborted++
      reject(signal.reason)
    }, { once: true }))
  } })
  const winner = { environmentId: 'winner', hostName: 'Host winner' }
  assert.deepEqual(await remote.resolveWorkspace(workspaceId), winner)
  assert.deepEqual([lists, probes, aborted], [1, 2, 1])
  clock = 45_000
  assert.deepEqual(await remote.resolveWorkspace(workspaceId), winner)
  assert.deepEqual([lists, probes, aborted], [2, 2, 1])
  clock = 60_000
  await remote.resolveWorkspace(workspaceId)
  assert.deepEqual([lists, probes, aborted], [2, 4, 2])
  remote.clear()
  await remote.resolveWorkspace(workspaceId)
  assert.deepEqual([lists, probes, aborted], [3, 6, 3])
})

test('caches offline probes and requests for 20s and clears them on refresh', async () => {
  let clock = 0, online = false, probes = 0, requests = 0, lists = 0
  const offline = mapOrcaError({ code: 'remote_runtime_unavailable' })
  const remote = createOrcaRemote({ now: () => clock, run: async (args) => {
    if (args[0] === 'environment') { lists++; return envList('paired') }
    if (args[0] === 'worktree') {
      probes++
      if (!online) throw offline
      return {}
    }
    requests++
    throw offline
  } })
  await assert.rejects(remote.resolveWorkspace(workspaceId), { code: 'remote_offline' })
  online = true
  clock = 19_999
  await assert.rejects(remote.resolveWorkspace(workspaceId), { code: 'remote_offline' })
  assert.equal(probes, 1)
  clock = 20_000
  await remote.resolveWorkspace(workspaceId)
  assert.equal(probes, 2)
  await assert.rejects(remote.request('paired', 'piTokens.focus', { workspaceId }), { code: 'remote_offline' })
  await assert.rejects(remote.request('paired', 'piTokens.focus', { workspaceId }), { code: 'remote_offline' })
  assert.equal(requests, 1)
  remote.clear()
  await remote.resolveWorkspace(workspaceId)
  await assert.rejects(remote.request('paired', 'piTokens.focus', { workspaceId }), { code: 'remote_offline' })
  assert.deepEqual([lists, probes, requests], [2, 3, 2])
})

test('mentions offline servers when online probes cannot find the workspace', async () => {
  const remote = createOrcaRemote({ run: async (args) => {
    if (args[0] === 'environment') return envList('online', 'offline')
    throw mapOrcaError({ code: args[3] === 'online' ? 'selector_not_found' : 'remote_runtime_unavailable' })
  } })
  for (let probe = 0; probe < 2; probe++) {
    await assert.rejects(remote.resolveWorkspace(workspaceId), (error) => {
      const issue = focusIssue(error)
      assert.equal(issue.code, 'remote_unresolved')
      assert.match(issue.message, /离线服务器未能排查/)
      return true
    })
  }
})

test('continues past selector_not_found and excludes unpaired, revoked and unsafe environment arguments', async () => {
  let clock = 0
  const invalidIds = ['--unsafe', 'local', 'LoCaL', 'Kelvin', 'ſerver', 'server\n']
  let paired = envList('unmatched', 'Matched-1._:x', ...invalidIds)
  const observed = []
  const remote = createOrcaRemote({ now: () => clock, run: async (args) => {
    if (args[0] === 'environment') return paired
    if (args[0] === 'worktree') {
      observed.push(args[3])
      if (args[3] !== 'Matched-1._:x') throw mapOrcaError({ code: 'selector_not_found' })
      return {}
    }
    throw Error('should never invoke a plugin for invalid IDs')
  } })
  assert.equal((await remote.resolveWorkspace(workspaceId)).environmentId, 'Matched-1._:x')
  for (const id of [...invalidIds, 'unpaired', ' Matched-1._:x']) {
    await assert.rejects(remote.request(id, 'piTokens.focus', { workspaceId }), { code: 'remote_unresolved' })
  }
  await assert.rejects(remote.request('Matched-1._:x', 'unknown', {}), { code: 'remote_unresolved' })
  clock = 45_000
  paired = envList('unmatched')
  await assert.rejects(remote.resolveWorkspace(workspaceId), { code: 'remote_unresolved' })
  await assert.rejects(remote.request('Matched-1._:x', 'piTokens.focus', { workspaceId }), { code: 'remote_unresolved' })
  assert.deepEqual(observed, ['unmatched', 'Matched-1._:x', 'unmatched'])
})

test('validates all four response shapes, nested whitelist fields and response identities', async () => {
  let envelopeResult
  const remote = createOrcaRemote({ run: async (args) => args[0] === 'environment' ? envList('paired') : envelopeResult })
  const cases = [
    ['piTokens.focus', { workspaceId }, focus, { activeSessions: [{ ...focus.activeSessions[0], lastPrompt: 13 }] }],
    ['piTokens.report', scope, report, { models: [{ ...report.models[0], usage: { ...usage, trace: 'hidden' } }] }],
    ['piTokens.requests', turnScope, requests, { requests: [{ ...requests.requests[0], toolCalls: [13] }] }],
    ['piTokens.content', { ...turnScope, requestId: 'a' }, content, { blocks: [{ ...content.blocks[0], kind: 'system' }] }],
  ]
  for (const [method, query, value, invalid] of cases) {
    const request = () => remote.request('paired', method, query)
    envelopeResult = envelope(method, value)
    assert.deepEqual(await request(), value)
    for (const changes of [invalid, { hidden: 'excess field' }, { version: undefined }]) {
      envelopeResult = envelope(method, { ...value, ...changes })
      await assert.rejects(request(), { code: 'remote_error' })
    }
    envelopeResult = envelope(method, { ...value, version: 2 })
    await assert.rejects(request(), { code: 'remote_plugin_outdated' })
    envelopeResult = { ...envelope(method, value), pluginKey: 'unrelated' }
    await assert.rejects(request(), { code: 'remote_error' })
  }
  envelopeResult = envelope('piTokens.content', { ...content, requestId: 'different' })
  await assert.rejects(remote.request('paired', 'piTokens.content', { ...turnScope, requestId: 'a' }), { code: 'remote_error' })
})

test('validates paired quota replies and never accepts one source as another', async () => {
  let envelopeResult
  const timeouts = []
  const remote = createOrcaRemote({ run: async (args) => {
    if (args[0] === 'environment') return envList('paired')
    const flag = args.indexOf('--timeout-ms')
    timeouts.push(args[flag + 1])
    return envelopeResult
  } })
  const figures = (source) => ({ version: 1, source, observedAt: 0, stale: false, issue: null, accounts: [] })
  for (const source of ['codex', 'antigravity']) {
    const value = figures(source)
    envelopeResult = envelope('piTokens.localQuota', value)
    assert.deepEqual(await remote.request('paired', 'piTokens.localQuota', { source }), value)
    // Another source's figures, an unreadable issue, an excess field or a wrong version are refused.
    envelopeResult = envelope('piTokens.localQuota', figures(source === 'codex' ? 'antigravity' : 'codex'))
    await assert.rejects(remote.request('paired', 'piTokens.localQuota', { source }), { code: 'remote_error' })
    for (const changes of [{ source: 'cursor' }, { issue: 'future_issue' }, { accounts: [{ id: 'a', label: null,
      observedAt: null, stale: false, issue: null, pools: [], extra: true }] }]) {
      envelopeResult = envelope('piTokens.localQuota', { ...value, ...changes })
      await assert.rejects(remote.request('paired', 'piTokens.localQuota', { source }), { code: 'remote_error' })
    }
    envelopeResult = envelope('piTokens.localQuota', { ...value, version: 2 })
    await assert.rejects(remote.request('paired', 'piTokens.localQuota', { source }), { code: 'remote_plugin_outdated' })
  }
  // A refresh keeps the long timeout this read needs.
  envelopeResult = envelope('piTokens.localQuota', figures('codex'))
  await remote.request('paired', 'piTokens.localQuota', { source: 'codex', forceRefresh: true })
  assert.deepEqual(timeouts.slice(-2), ['25000', '90000'])
})

test('execFile sends JSON as one argument, sanitizes routing env, unwraps two results and decodes nonzero CLI errors',
  { skip: process.platform === 'win32' }, async () => {
    const keys = ['ORCA_PAIRING_CODE', 'ORCA_REMOTE_PAIRING', 'ORCA_ENVIRONMENT', 'ORCA_CLI_COMMAND', 'GIT_TERMINAL_PROMPT']
    const saved = keys.map((key) => process.env[key])
    const workspaceName = 'fixture ; "hello" $(printf shell)'
    const script = `
      const assert = require('node:assert/strict')
      for (const key of ${JSON.stringify(keys.slice(0, -1))}) assert.equal(process.env[key], undefined)
      assert.equal(process.env.GIT_TERMINAL_PROMPT, '0')
      const args = process.argv.slice(2)
      const ok = result => console.log(JSON.stringify({ ok: true, result }))
      if (args[0] === 'environment') ok(${JSON.stringify(envList('paired', 'installed'))})
      else {
        const method = 'piTokens.focus'
        assert.deepEqual(args.slice(0, 6), ['plugin', 'dev', 'request', 'local.pi-token-usage', method, '--environment'])
        assert.deepEqual(args.slice(9), ['--timeout-ms', '8000', '--json'])
        assert.deepEqual(JSON.parse(args[8]), { workspaceId: ${JSON.stringify(workspaceId)}, workspaceName: ${JSON.stringify(workspaceName)} })
        if (args[6] === 'paired') ok(${JSON.stringify(envelope('piTokens.focus', focus))})
        else {
          console.log(JSON.stringify({ ok: false, error: { code: 'invalid_argument', message: 'is an installed plugin' } }))
          process.exitCode = 1
        }
      }
    `
    try {
      for (const key of keys) process.env[key] = 'synthetic'
      await withMockOrca(script, async (orcaCliPath) => {
        const remote = createOrcaRemote()
        const input = { workspaceId, workspaceName }
        assert.deepEqual(await remote.request('paired', 'piTokens.focus', input, { orcaCliPath }), focus)
        await assert.rejects(remote.request('installed', 'piTokens.focus', input, { orcaCliPath }), { code: 'remote_plugin_not_dev' })
      })
    } finally {
      for (const [index, key] of keys.entries()) {
        if (saved[index] === undefined) delete process.env[key]
        else process.env[key] = saved[index]
      }
    }
  })

test('limits CLI stdout to 1 MiB of UTF-8 bytes, including the outer envelope',
  { skip: process.platform === 'win32' }, async () => {
    const script = `
      if (process.argv[2] === 'environment') {
        process.stdout.write(JSON.stringify({ ok: true, result: ${JSON.stringify(envList('paired'))} }))
      } else {
        const { workspaceName } = JSON.parse(process.argv[10])
        const response = { ok: true, result: ${JSON.stringify(envelope('piTokens.focus', focus))}, padding: '' }
        const extra = 1024 * 1024 + Number(workspaceName) - Buffer.byteLength(JSON.stringify(response))
        response.padding = '猫'.repeat(Math.floor(extra / 3)) + 'x'.repeat(extra % 3)
        process.stdout.write(JSON.stringify(response))
      }
    `
    await withMockOrca(script, async (orcaCliPath) => {
      const remote = createOrcaRemote()
      const request = (workspaceName) => remote.request('paired', 'piTokens.focus', { workspaceId, workspaceName }, { orcaCliPath })
      assert.deepEqual(await request('0'), focus)
      await assert.rejects(request('1'), { code: 'too_large' })
    })
  })

test('keeps the business payload limit at 768 KiB', async () => {
  const block = content.blocks[0]
  const blocks = Array.from({ length: 64 }, () => ({ ...block, text: 'x'.repeat(CONTENT_BLOCK_BYTES) }))
  blocks.at(-1).text = ''
  const result = { ...content, blocks }
  const atLimit = 768 * 1024 - Buffer.byteLength(JSON.stringify(result))
  blocks.at(-1).text = 'x'.repeat(atLimit)
  const remote = createOrcaRemote({ run: async (args) => args[0] === 'environment'
    ? envList('paired') : envelope('piTokens.content', result) })
  const request = () => remote.request('paired', 'piTokens.content', { ...turnScope, requestId: 'a' })
  assert.deepEqual(await request(), result)
  blocks.at(-1).text += 'x'
  await assert.rejects(request(), { code: 'too_large' })
})

test('aborting a live CLI invocation kills and reaps the child', { skip: process.platform === 'win32', timeout: 5000 }, async () => {
  const script = `
    require('node:fs').writeFileSync(require('node:path').join(__dirname, 'pid'), String(process.pid));
    process.on('SIGTERM', () => {});
    setInterval(() => {}, 100);
  `
  await withMockOrca(script, async (orcaCliPath, dir) => {
    const controller = new AbortController()
    const pending = createOrcaRemote().resolveWorkspace(workspaceId, { orcaCliPath, signal: controller.signal })
    const settled = assert.rejects(pending, { name: 'AbortError' })
    let pid
    try {
      for (let attempt = 0; attempt < 100 && !pid; attempt++) {
        pid = Number(await readFile(join(dir, 'pid'), 'utf8').catch(() => ''))
        if (!pid) await delay(10)
      }
      assert.ok(pid, 'CLI must be running before cancellation')
    } finally {
      controller.abort()
      await settled
    }
    assert.throws(() => process.kill(pid, 0), { code: 'ESRCH' })
  })
})

test('restores Windows APPDATA and LOCALAPPDATA from USERPROFILE without overriding existing values', () => {
  const filled = cleanEnvironment(false, {
    platform: 'win32',
    base: { USERPROFILE: 'C:\\Users\\demo', ORCA_ENVIRONMENT: 'remote' },
  })
  assert.equal(filled.ORCA_ENVIRONMENT, undefined)
  assert.equal(filled.APPDATA, 'C:\\Users\\demo\\AppData\\Roaming')
  assert.equal(filled.LOCALAPPDATA, 'C:\\Users\\demo\\AppData\\Local')
  assert.equal(filled.GIT_TERMINAL_PROMPT, '0')

  const preserved = cleanEnvironment(true, {
    platform: 'win32',
    base: { UserProfile: 'C:\\Users\\demo', AppData: 'D:\\Roaming', LocalAppData: 'D:\\Local' },
  })
  assert.equal(preserved.AppData, 'D:\\Roaming')
  assert.equal(preserved.LocalAppData, 'D:\\Local')
  assert.equal(preserved.APPDATA, undefined)
  assert.equal(preserved.LOCALAPPDATA, undefined)
  assert.equal(preserved.ELECTRON_RUN_AS_NODE, '1')
})
