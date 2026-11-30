import { assert, hostError, mockHost, mountWorker, test } from 'orca/testing'
import { fixtureSession, fixtureSessionId, sessionFilename, withFixture, withMockOrca, withOrcaChatRecords, withTestEnv, writeFixtureFile } from './backend/test-fixture.mjs'
import * as main from './worker'

const capabilities = ['settings:own', 'agent:read', 'workspace:read']
const agent = { terminalId: null, title: null, agent: 'pi', state: 'waiting', stateStartedAt: 0 }
const context = { workspaceId: 'folder:mock', displayName: 'Mock workspace', branch: '', terminals: [] }
const empty = {
  version: 3, environmentId: null, hostName: '本机', workspaceId: null, workspaceName: null,
  kind: 'none', activeSessions: [], issue: null,
}

test('local quota reads the panel device even when the workspace cannot be resolved locally', async () => {
  const observedAt = Date.now()
  const result = { version: 1, source: 'antigravity', observedAt, stale: false, issue: null, accounts: [{
    id: 'acct-0123456789abcdef', label: 'account-1', observedAt, stale: false, issue: null, pools: [{
      id: 'pool-fedcba9876543210', label: null, origin: null,
      windows: [{ durationMins: 300, usedPercent: 25, remainingPercent: 75, resetsAt: observedAt + 300_000 }],
    }],
  }] }
  const updated = structuredClone(result)
  updated.observedAt += 1
  updated.accounts[0]!.observedAt += 1
  Object.assign(updated.accounts[0]!.pools[0]!.windows[0]!, { usedPercent: 40, remainingPercent: 60 })
  const firstId = result.accounts[0]!.id
  const secondId = 'acct-0123456789abcdee'
  const migratedFirst = 'acct-0123456789abcd01'
  const migratedSecond = 'acct-0123456789abcd02'
  const producer = `import { existsSync, writeFileSync } from 'node:fs';
    const migrated = existsSync('switched');
    if (process.argv[2] === '--account-names') console.log(JSON.stringify([
      { id: migrated ? '${migratedFirst}' : '${firstId}', displayName: 'quota-fixture@example.test', active: !migrated, extra: 'must not be passed through' },
      { id: migrated ? '${migratedSecond}' : '${secondId}', active: migrated }
    ]));
    else if (process.argv[2] === '--switch-account') {
      if (process.argv[3] !== '${secondId}' || migrated) process.exit(1);
      writeFileSync('switched', 'fixture');
      console.log(JSON.stringify({ activeAccountId: '${migratedSecond}', idRemap: [
        { before: '${firstId}', after: '${migratedFirst}' }, { before: '${secondId}', after: '${migratedSecond}' }
      ] }));
    } else writeFileSync('antigravity-quota-v1.json', ${JSON.stringify(JSON.stringify(updated))});`
  const withAccountNames = (quota: typeof result, switched = false) => ({ ...quota, accounts: [{
    ...quota.accounts[0], id: switched ? migratedFirst : firstId, displayName: 'quota-fixture@example.test', active: !switched,
  }, { id: switched ? migratedSecond : secondId, label: 'account-2', active: switched, observedAt: null, issue: null, stale: false, pools: [] }] })
  await withFixture({
    'antigravity-quota-v1.json': JSON.stringify(result),
    'antigravity-quota-provider/src/usage/refresh-quota.mjs': producer,
  }, async (dir) => {
    await withTestEnv('PI_CODING_AGENT_DIR', dir, async () => {
      const host = mockHost({ capabilities, results: {
        'workspace.readContext': { ...context, workspaceId: 'identity:paired-remote' },
        'agents.list': hostError('selector_not_found', 'no workspace has this id'),
      } })
      const worker = await mountWorker(main, { host })
      try {
        const remote = { source: 'antigravity' as const, environmentId: 'paired' }
        await assert.rejects(worker.request('piTokens.localQuota', remote), /本机额度请求无效/)
        assert.deepEqual(await worker.request('piTokens.localQuota', { source: 'antigravity' }), withAccountNames(result))
        assert.deepEqual(await worker.request('piTokens.localQuota', { source: 'antigravity', forceRefresh: true }), withAccountNames(updated))
        await assert.rejects(worker.request('piTokens.switchAntigravityAccount', { accountId: 'foo@example.test' }), /账户 ID 无效/)
        await assert.rejects(worker.request('piTokens.switchAntigravityAccount', { accountId: firstId }), /无法确认/)
        assert.deepEqual(await worker.request('piTokens.switchAntigravityAccount', { accountId: secondId }), withAccountNames(updated, true))
        assert.deepEqual(await worker.request('piTokens.localQuota', { source: 'antigravity' }), withAccountNames(updated, true))
        assert.deepEqual(host.callsOf('workspace.readContext'), [])
        assert.deepEqual(host.callsOf('agents.list'), [])
      } finally { await worker.deactivate() }
    })
  })
})

test('a missing Antigravity refresh companion does not present cached quota as fresh', async () => {
  await withFixture({}, async (dir) => withTestEnv('PI_CODING_AGENT_DIR', dir, async () => {
    const worker = await mountWorker(main, { host: mockHost({ capabilities }) })
    try {
      const result = await worker.request('piTokens.localQuota', { source: 'antigravity', forceRefresh: true })
      assert.equal(result.issue, 'refresh_unavailable')
      assert.equal(result.stale, true)
      assert.deepEqual(await worker.request('piTokens.localQuota', { source: 'antigravity' }), result)
    } finally { await worker.deactivate() }
  }))
})

test('matches native paths and terminal UUIDs, preferring persisted session metadata and deduplicating', async () => {
  const terminalId = '23e68f80-17a7-4e10-8add-e528a4720c84'
  const waitingId = '24e68f80-17a7-4e10-8add-e528a4720c84'
  const invalidHeaderId = '26e68f80-17a7-4e10-8add-e528a4720c84'
  const filename = sessionFilename(fixtureSessionId)
  await withFixture({
    [`--mock--/${filename}`]: fixtureSession,
    [sessionFilename(terminalId)]: fixtureSession.replace(fixtureSessionId, terminalId) +
      '{"type":"message","id":"u2","parentId":"a1","message":{"role":"user","content":"latest fixture question"}}\n',
    [sessionFilename(waitingId)]: fixtureSession.replace(fixtureSessionId, waitingId),
    [sessionFilename(invalidHeaderId)]: fixtureSession,
  }, async (sessionsDir) => {
    const host = mockHost({ capabilities, settings: { localSessionsDir: sessionsDir } })
    const worker = await mountWorker(main, { host })
    const native = { ...agent, sessionId: `/not/opened/${filename}`, state: 'working', stateStartedAt: 5 }
    const terminal = { ...agent, terminalId: 'terminal-pane', sessionId: terminalId, title: 'Ignored terminal title', state: 'blocked', stateStartedAt: 9 }
    try {
      host.respond('workspace.readContext', null)
      assert.deepEqual(await worker.request('piTokens.focus'), empty)
      assert.deepEqual(host.callsOf('agents.list'), [])

      host.respond('workspace.readContext', context)
      host.respond('agents.list', { agents: [
        { ...agent, sessionId: `/no-access/claude_${fixtureSessionId}.jsonl` },
        { ...agent, sessionId: invalidHeaderId },
        { ...agent, sessionId: fixtureSessionId.slice(0, -1) },
        { ...agent, agent: 'codex', sessionId: fixtureSessionId },
      ] })
      const workspace = { workspaceId: context.workspaceId, workspaceName: context.displayName }
      assert.deepEqual(await worker.request('piTokens.focus'), { ...empty, ...workspace })
      assert.deepEqual(host.callsOf('agents.list'), [{ workspaceId: context.workspaceId }])

      host.respond('agents.list', { agents: [native] })
      const single = await worker.request('piTokens.focus')
      assert.deepEqual({ ...single, activeSessions: [] }, { ...empty, ...workspace, kind: 'single' })
      assert.ok(typeof single.activeSessions[0].updatedAt === 'number')
      assert.deepEqual(single.activeSessions.map(({ updatedAt: _updatedAt, ...item }) => item), [{
        sessionId: fixtureSessionId, title: 'Synthetic session', lastPrompt: null, turnCount: 1, state: 'working', stateStartedAt: 5,
      }])

      host.respond('agents.list', { agents: [
        { ...native, state: 'done', sessionId: fixtureSessionId, stateStartedAt: 80 },
        { ...agent, sessionId: waitingId, stateStartedAt: 99 }, native,
        { ...terminal, stateStartedAt: 6 }, terminal,
      ] })
      const multiple = await worker.request('piTokens.focus')
      assert.equal(multiple.kind, 'multiple')
      assert.deepEqual(multiple.activeSessions.map(({ sessionId, title, lastPrompt, turnCount, state }) =>
        [sessionId, title, lastPrompt, turnCount, state]), [
        [terminalId, 'Synthetic session', 'latest fixture question', 2, 'blocked'],
        [fixtureSessionId, 'Synthetic session', null, 1, 'working'],
        [waitingId, 'Synthetic session', null, 1, 'waiting'],
      ])
      assert.deepEqual(worker.refusals, [])
    } finally {
      await worker.deactivate()
    }
  })
})

test('prefers manual Orca chat names, then generated ones, with the latest prompt as subtitle', async () => {
  const largeId = '28e68f80-17a7-4e10-8add-e528a4720c84'
  const fallbackId = '29e68f80-17a7-4e10-8add-e528a4720c84'
  const terminalId = '30e68f80-17a7-4e10-8add-e528a4720c84'
  const conflictId = '31e68f80-17a7-4e10-8add-e528a4720c84'
  const generatedId = '32e68f80-17a7-4e10-8add-e528a4720c84'
  const namedOverGeneratedId = '33e68f80-17a7-4e10-8add-e528a4720c84'
  const largeFile = sessionFilename(largeId)
  const [header, , ...messages] = fixtureSession.replace(fixtureSessionId, largeId).split('\n')
  const largeSession = [header, JSON.stringify({ type: 'custom', id: 'name', parentId: null, data: 'x'.repeat(270 * 1024) }),
    ...messages.slice(0, -1), '{"type":"message","id":"u2","parentId":"a1","message":{"role":"user","content":"Latest question"}}', ''].join('\n')
  await withFixture({
    [sessionFilename(fixtureSessionId)]: fixtureSession,
    [largeFile]: largeSession,
    [sessionFilename(fallbackId)]: fixtureSession.replace(fixtureSessionId, fallbackId),
    [sessionFilename(terminalId)]: fixtureSession.replace(fixtureSessionId, terminalId),
    [sessionFilename(conflictId)]: fixtureSession.replace(fixtureSessionId, conflictId),
    [sessionFilename(generatedId)]: fixtureSession.replace(fixtureSessionId, generatedId),
    [sessionFilename(namedOverGeneratedId)]: fixtureSession.replace(fixtureSessionId, namedOverGeneratedId),
  }, async (dir) => {
    const { workspaceId } = context
    const record = (nativeId: string, title: string) => ({ nativeId, title, workspaceId })
    await withOrcaChatRecords(dir, [
      record(fixtureSessionId, 'Single-turn tab'),
      record(`C:\\pi\\${largeFile}`, 'Long chat tab'),
      record(terminalId, 'Do not apply to a terminal'),
      { ...record(fallbackId, 'Automatic title'), source: 'generated' },
      { ...record(generatedId, 'Generated one'), source: 'generated' },
      { ...record(generatedId, 'Generated two'), source: 'generated' },
      record(namedOverGeneratedId, 'Hand named'),
      { ...record(namedOverGeneratedId, 'Generated later'), source: 'generated' },
      { ...record(fallbackId, 'Other workspace'), workspaceId: 'folder:other' },
      { ...record(fallbackId, 'Closed chat'), open: false },
      { ...record('34e68f80-17a7-4e10-8add-e528a4720c84', 'Previous handle'), previousIds: [fallbackId] },
      record(conflictId, 'First tab with shared session'), record(conflictId, 'Second tab with shared session'),
    ], async () => {
      const host = mockHost({ capabilities, settings: { localSessionsDir: dir }, results: {
        'workspace.readContext': context,
        'agents.list': { agents: [
          ...[fixtureSessionId, largeId, fallbackId, conflictId, generatedId, namedOverGeneratedId].map((sessionId) => ({ ...agent, sessionId })),
          { ...agent, sessionId: terminalId, terminalId: 'terminal-pane' },
        ] },
      } })
      const worker = await mountWorker(main, { host })
      try {
        const { activeSessions } = await worker.request('piTokens.focus')
        assert.deepEqual(activeSessions.map(({ title, lastPrompt }) => [title, lastPrompt]), [
          ['Single-turn tab', null], ['Long chat tab', 'Latest question'], ['Automatic title', null],
          ['Synthetic session', null], ['Synthetic session', null], ['Hand named', null], ['Synthetic session', null],
        ])
      } finally {
        await worker.deactivate()
      }
    })
  })
})

test('resolves an identity workspace id to the recorded <projectId>::<path> form', async () => {
  await withFixture({ [sessionFilename(fixtureSessionId)]: fixtureSession }, async (dir) => {
    const recorded = 'repo-1::/fixture/project'
    await withOrcaChatRecords(dir, [{ nativeId: `\\pi\\${sessionFilename(fixtureSessionId)}`, title: 'Named on a worktree', workspaceId: recorded }], async () => {
      const workspaceId = 'identity:wt2:local:fixture-instance'
      const host = mockHost({ capabilities, settings: { localSessionsDir: dir }, results: {
        'workspace.readContext': { workspaceId, branch: 'main', displayName: 'main', terminals: [] },
        'workspace.list': { workspaces: [{ id: workspaceId, kind: 'worktree', name: 'main', projectId: 'repo-1', path: '/fixture/project', branch: 'main', hostId: 'local' }], truncated: false },
        'agents.list': { agents: [{ ...agent, sessionId: fixtureSessionId }] },
      } })
      const worker = await mountWorker(main, { host })
      try {
        const { activeSessions } = await worker.request('piTokens.focus')
        assert.deepEqual(activeSessions.map(({ title }) => title), ['Named on a worktree'])
        assert.deepEqual(host.callsOf('workspace.list'), [undefined])
      } finally {
        await worker.deactivate()
      }
    })
  })
})

test('explicit focus passes workspaceId to agents.list and never consults UI focus', async () => {
  const host = mockHost({ capabilities, results: { 'agents.list': { agents: [] } } })
  const worker = await mountWorker(main, { host })
  try {
    const workspaceId = 'identity:wt2:local:fixture'
    const workspaceName = 'Incoming workspace'
    assert.deepEqual(await worker.request('piTokens.focus', { workspaceId, workspaceName }), { ...empty, workspaceId, workspaceName })
    assert.deepEqual(host.callsOf('workspace.readContext'), [])
    assert.deepEqual(host.callsOf('agents.list'), [{ workspaceId }])
    await assert.rejects(worker.request('piTokens.focus', { workspaceId: '   ' }), /工作区 ID 无效/)
    assert.deepEqual(worker.refusals, [])
  } finally {
    await worker.deactivate()
  }
})

test('serves snapshot-bound local reports, requests and on-demand content', async () => {
  await withFixture({ [sessionFilename(fixtureSessionId)]: fixtureSession }, async (sessionsDir) => {
    const worker = await mountWorker(main, { host: mockHost({ capabilities, settings: { localSessionsDir: sessionsDir } }) })
    try {
      const query = { sessionId: fixtureSessionId }
      const report = await worker.request('piTokens.report', query)
      assert.equal(report.version, 3)
      assert.equal(report.usage.total, 5)
      assert.equal(report.models[0].usage.cost, 0)
      assert.equal(report.turns[0].promptPreview, 'SYNTHETIC PRIVATE PROMPT')
      const turnQuery = { ...query, turnId: report.turns[0].id, snapshot: report.snapshot }
      const page = await worker.request('piTokens.requests', turnQuery)
      assert.equal(page.sessionId, fixtureSessionId)
      assert.equal(page.turnId, turnQuery.turnId)
      assert.equal(page.snapshot, report.snapshot)
      assert.equal(page.requests[0].usage.cacheRead, 0)
      assert.equal(page.requests[0].outputPreview, 'SYNTHETIC PRIVATE ANSWER')
      const requestId = page.requests[0].id
      const content = await worker.request('piTokens.content', { ...turnQuery, requestId })
      assert.equal(content.snapshot, page.snapshot)
      assert.deepEqual(content.blocks, [{ kind: 'assistant', label: null, text: 'SYNTHETIC PRIVATE ANSWER', truncated: false }])
      const next = await worker.request('piTokens.report', { ...query, offset: 1, snapshot: report.snapshot })
      assert.equal(next.snapshot, report.snapshot)
      await assert.rejects(worker.request('piTokens.report', { ...query, offset: 1 }), /请求无效/)
      for (const method of ['piTokens.requests', 'piTokens.content'] as const) {
        await assert.rejects(worker.request(method, { ...turnQuery, snapshot: 'wrong-snapshot' }), /请刷新/)
      }
      await assert.rejects(worker.request('piTokens.report', { ...query, sessionId: fixtureSessionId.slice(0, -1) }), /找不到这个会话/)
      await assert.rejects(worker.request('piTokens.report', { ...query, environmentId: '   ' }), /配对主机 ID 无效/)
      assert.deepEqual(worker.refusals, [])
    } finally {
      await worker.deactivate()
    }
  })
})

test('bridges a remote focus after agents.list reports a missing workspace, then routes all three reads', async () => {
  const workspaceId = 'identity:wt2:local:remote-fixture'
  const focused = { ...context, workspaceId }
  const cli = `
    const assert = require('node:assert/strict')
    const args = process.argv.slice(2)
    const ok = result => process.stdout.write(JSON.stringify({ ok: true, result }))
    if (args[0] === 'environment') ok({ environments: [{ id: 'paired', name: 'Fixture host' }] })
    else if (args[0] === 'worktree') {
      assert.deepEqual(args, ['worktree', 'show', '--environment', 'paired', '--worktree', ${JSON.stringify(workspaceId)}, '--json'])
      ok({ worktree: {} })
    } else {
      const method = args[4]
      assert.deepEqual(args.slice(5, 7), ['--environment', 'paired'])
      const data = JSON.parse(args[8]); assert.equal(data.environmentId, undefined)
      const { sessionId, snapshot = 'test-snapshot', turnId } = data
      let result = { version: 3, sessionId, snapshot }
      if (method === 'piTokens.focus') {
        assert.deepEqual(data, { workspaceId: ${JSON.stringify(workspaceId)}, workspaceName: ${JSON.stringify(context.displayName)} })
        result = { ...${JSON.stringify(empty)}, ...data }
      } else if (method === 'piTokens.report') {
        result = { ...result, usage: { input: 2, output: 0, cacheRead: 0, cacheWrite: 0, total: 2, cost: null },
          requestCount: 0, measuredRequests: 0, turnCount: 0, models: [], turns: [], hasOlder: false, partial: false }
      } else if (method === 'piTokens.requests') result = { ...result, turnId, requests: [], hasMore: false }
      else if (method === 'piTokens.content') result = { ...result, turnId, requestId: data.requestId ?? null, blocks: [], truncated: false }
      else throw new Error('unexpected method')
      ok({ pluginKey: 'local.pi-token-usage', name: method, result })
    }
  `
  await withMockOrca(cli, async (orcaCliPath) => {
    const host = mockHost({ capabilities, settings: { orcaCliPath }, results: { 'workspace.readContext': focused } })
    const worker = await mountWorker(main, { host })
    try {
      const resolved = { ...empty, environmentId: 'paired', hostName: 'Fixture host', workspaceId, workspaceName: context.displayName }
      for (const error of [hostError('action_failed', 'no workspace has this id'), hostError('selector_not_found')]) {
        host.respond('agents.list', () => { throw error })
        assert.deepEqual(await worker.request('piTokens.focus'), resolved)
      }
      const params = { environmentId: 'paired', sessionId: fixtureSessionId }
      const report = await worker.request('piTokens.report', params)
      const turn = { ...params, snapshot: report.snapshot, turnId: 'user:remote' }
      assert.equal(report.usage.total, 2)
      assert.equal((await worker.request('piTokens.requests', turn)).turnId, turn.turnId)
      assert.equal((await worker.request('piTokens.content', { ...turn, requestId: 'remote-request' })).requestId, 'remote-request')
      await assert.rejects(worker.request('piTokens.report', { ...params, environmentId: 'unpaired' }), /未在已配对/)
      assert.deepEqual(host.callsOf('agents.list'), [{ workspaceId }, { workspaceId }])
      assert.deepEqual(worker.refusals, [])
    } finally {
      await worker.deactivate()
    }
  })
})

test('bridges a paired quota read for either source and refuses another device or source', async () => {
  const workspaceId = 'identity:wt2:local:quota-fixture'
  const observedAt = 1_700_000_000_000
  const cli = `
    const assert = require('node:assert/strict')
    const fs = require('node:fs')
    const path = require('node:path')
    const args = process.argv.slice(2)
    const ok = result => process.stdout.write(JSON.stringify({ ok: true, result }))
    if (args[0] === 'environment') ok({ environments: [{ id: 'paired', name: 'Gpu host' }] })
    else if (args[0] === 'worktree') {
      assert.deepEqual(args, ['worktree', 'show', '--environment', 'paired', '--worktree', ${JSON.stringify(workspaceId)}, '--json'])
      ok({ worktree: {} })
    } else {
      assert.deepEqual(args.slice(5, 7), ['--environment', 'paired'])
      if (args[4] === 'piTokens.switchAntigravityAccount') {
        assert.deepEqual(JSON.parse(args[8]), { accountId: 'acct-0123456789abcdef' })
        const wrong = fs.readFileSync(path.join(__dirname, 'mode'), 'utf8').trim() === 'wrong'
        return ok({ pluginKey: 'local.pi-token-usage', name: args[4], result: {
          version: 1, source: 'antigravity', observedAt: ${observedAt}, stale: false, issue: null,
          accounts: [{ id: 'acct-0123456789abcdef', label: 'account-1', active: !wrong,
            observedAt: null, stale: false, issue: null, pools: [] }]
        } })
      }
      assert.equal(args[4], 'piTokens.localQuota')
      const data = JSON.parse(args[8])
      assert.equal(data.workspaceId, undefined)
      assert.deepEqual(args.slice(9), ['--timeout-ms', data.forceRefresh ? '90000' : '25000', '--json'])
      const wrong = fs.readFileSync(path.join(__dirname, 'mode'), 'utf8').trim() === 'wrong'
      const source = wrong ? (data.source === 'codex' ? 'antigravity' : 'codex') : data.source
      ok({ pluginKey: 'local.pi-token-usage', name: 'piTokens.localQuota',
        result: { version: 1, source, observedAt: ${observedAt}, stale: false, issue: null, accounts: [] } })
    }
  `
  await withMockOrca(cli, async (orcaCliPath, dir) => {
    await writeFixtureFile(dir, 'mode', 'ok')
    const host = mockHost({ capabilities, settings: { orcaCliPath } })
    const worker = await mountWorker(main, { host })
    const route = { workspaceId, environmentId: 'paired' }
    const figures = (source: 'codex' | 'antigravity') =>
      ({ version: 1, source, observedAt, stale: false, issue: null, accounts: [] })
    try {
      assert.deepEqual(await worker.request('piTokens.pairedLocalQuota', { source: 'codex', ...route }), figures('codex'))
      assert.deepEqual(await worker.request('piTokens.pairedLocalQuota', { source: 'antigravity', ...route }),
        figures('antigravity'))
      assert.deepEqual(await worker.request('piTokens.pairedLocalQuota', { source: 'codex', ...route, forceRefresh: true }),
        figures('codex'))
      // The workspace must still belong to the named device, and the request shape is checked.
      await assert.rejects(worker.request('piTokens.pairedLocalQuota', { source: 'codex', workspaceId, environmentId: 'other' }),
        /配对设备已变化/)
      for (const invalid of [
        { source: 'cursor' }, { source: 'codex', workspaceId: '   ' }, { source: 'codex', ...route, extra: true },
      ]) {
        await assert.rejects(worker.request('piTokens.pairedLocalQuota', invalid as never), /远端额度请求无效/)
      }
      const switchInput = { ...route, accountId: 'acct-0123456789abcdef' }
      assert.equal((await worker.request('piTokens.pairedSwitchAntigravityAccount', switchInput)).accounts[0]?.active, true)
      await assert.rejects(worker.request('piTokens.pairedSwitchAntigravityAccount', { ...switchInput, environmentId: 'other' }), /配对设备已变化/)
      await assert.rejects(worker.request('piTokens.pairedSwitchAntigravityAccount', { ...switchInput, accountId: 'synthetic@example.test' }), /切换请求无效/)
      // A device may not answer for the other source or report an unconfirmed switch.
      await writeFixtureFile(dir, 'mode', 'wrong')
      await assert.rejects(worker.request('piTokens.pairedSwitchAntigravityAccount', switchInput), /无法读取远端 Orca 数据/)
      await assert.rejects(worker.request('piTokens.pairedLocalQuota', { source: 'codex', ...route }), /无法读取远端 Orca 数据/)
      // The route never consults this window's focus or a local quota reader instead.
      assert.deepEqual(host.callsOf('workspace.readContext'), [])
      assert.deepEqual(host.callsOf('agents.list'), [])
      assert.deepEqual(worker.refusals, [])
    } finally {
      await worker.deactivate()
    }
  })
})

test('returns a structured remote_unavailable focus instead of the host selector error', async () => {
  const host = mockHost({ capabilities, settings: { orcaCliPath: '/non-existent-test-orca' }, results: {
    'workspace.readContext': context,
    'agents.list': () => { throw hostError('action_failed', 'no workspace has this id') },
  } })
  const worker = await mountWorker(main, { host })
  try {
    const result = await worker.request('piTokens.focus', { forceRefresh: true })
    assert.equal(result.kind, 'remote_unavailable')
    assert.equal(result.workspaceId, context.workspaceId)
    assert.deepEqual(result.activeSessions, [])
    assert.equal(result.issue?.code, 'cli_unavailable')
  } finally {
    await worker.deactivate()
  }
})
