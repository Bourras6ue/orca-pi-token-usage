import { afterEach, assert, hostError, mockHost, mount, test, type MockRequests, type MountOptions, type PanelModule, type TestPanel, type TreeSnapshot } from 'orca/testing'
import type { ContentResponse, FocusIssueCode, FocusQuery, FocusState, LocalQuotaQuery, LocalQuotaResult, LocalQuotaSource, PairedLocalQuotaQuery, Report, RequestPage, UsageQuery } from './protocol'
import {
  antigravityActiveAccounts, antigravitySwitched, antigravityThreeAccounts, contentFor, decoyText, focusFor, localWorkspace, quotaEmpty, quotaFor, quotaObservedAt, remoteUnavailable, remoteWorkspace, reportFor, requestOriginal, requestsFor,
  sessionAlpha, sessionBeta, sessionGamma, snapshotFor, turn3, turnOriginal
} from './frontend/fixtures'
import { readLocalQuota } from './frontend/quota'
import * as panel from './panel'

let view: TestPanel | undefined

afterEach(async () => {
  await view?.unmount()
  view = undefined
})

async function show(requests: MockRequests = {}, persisted?: MountOptions['persisted'], results?: Record<string, unknown>, module: PanelModule = panel): Promise<TestPanel> {
  view = await mount(module, {
    host: mockHost({
      capabilities: ['workspace:read', 'agent:read'],
      results,
      requests: {
        'piTokens.focus': focusFor([sessionAlpha]),
        'piTokens.report': ({ sessionId, offset }) => reportFor(sessionId, offset),
        'piTokens.requests': ({ turnId, offset, sessionId }) => requestsFor(turnId, offset, sessionId),
        'piTokens.content': ({ turnId, requestId, sessionId }) => ({ ...contentFor(turnId, requestId, sessionId), reply: decoyText }),
        // Both sources answer on either device by default; individual tests override them.
        'piTokens.localQuota': ({ source }) => quotaEmpty(source),
        'piTokens.pairedLocalQuota': ({ source }) => quotaEmpty(source),
        ...requests
      }
    }),
    persisted
  })
  return view
}

function expectClean(v: TestPanel): void {
  assert.deepEqual(v.errors, [])
  assert.deepEqual(v.warnings, [])
  assert.deepEqual(v.refusals, [])
  assert.equal(v.find({ text: decoyText }), null)
}

function deferred<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>((done) => { resolve = done })
  return { promise, resolve }
}

async function waitFor(predicate: () => unknown, message: string): Promise<void> {
  const deadline = Date.now() + 1500
  while (!predicate() && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 10))
  assert.ok(predicate(), message)
}

const turnButton = { testId: `requests:${turn3.id}` }
const turnContent = { type: 'Button', testId: 'content:turn' }
const requestContent = { type: 'Button', testId: 'content:request' }
const refresh = { label: '刷新工作区与会话用量' }
const thirdTurn = { type: 'Text', text: /^第 3 轮 ·/ }
const alphaTokens = { text: '120,000 tok' }
const betaTokens = { text: '222,222 tok' }
const focusEmpty = { type: 'EmptyState', text: /当前工作区无活跃 Pi 会话/ }
const noWorkspace = { type: 'EmptyState', text: /未聚焦工作区/ }

function workspace(id: string, displayName = '侧栏测试工作区') {
  return { context: { workspaceId: id, displayName, branch: 'main', terminals: [] } }
}

function agentStatus(state: 'working' | 'waiting' = 'waiting', workspaceId = 'ws-a', receivedAt = 1) {
  return { workspaceId, paneKey: 'tab:leaf', state, sessionId: sessionAlpha.id, receivedAt }
}

async function settleEvents(v: TestPanel): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, 130))
  await v.settled()
}

test('automatically follows a single workspace session without a picker or any content request', async () => {
  const seen: UsageQuery[] = []
  const v = await show({
    'piTokens.focus': () => ({ ...focusFor([sessionAlpha]), reply: decoyText }),
    'piTokens.report': (input) => { seen.push(input); return { ...reportFor(input.sessionId), reply: decoyText } },
    'piTokens.content': () => { throw new Error('must not fetch a collapsed original') }
  })
  assert.deepEqual(seen, [{ environmentId: null, sessionId: sessionAlpha.id }])
  assert.ok(v.find({ type: 'Text', text: '已跟随：修侧栏用量' }))
  assert.ok(v.find({ type: 'Text', text: localWorkspace.workspaceName }))
  assert.ok(v.find({ type: 'Badge', text: '运行中' }))
  assert.ok(v.find({ type: 'Badge', text: '本机' }))
  assert.equal(v.find({ type: 'Select' }), null)
  assert.equal(v.find({ type: 'ListItem' }), null)
  assert.equal(v.find({ type: 'Heading' })?.text, '120K')
  assert.ok(v.find(alphaTokens))
  assert.ok(v.find({ type: 'Badge', text: '含 2 次未计入' }))
  assert.ok(v.find({ type: 'Callout', text: /部分日志跳过/ }))
  assert.ok(v.find({ type: 'Text', text: '这是合成提问预览' }))
  assert.ok(v.find({ type: 'Text', text: '这是合成回答预览' }))
  assert.ok(v.find({ type: 'Text', text: '第 2 轮 · —' }))
  assert.equal(v.find({ type: 'Text', text: /合成完整提问/ }), null)
  assert.equal(v.find({ type: 'Text', text: 'claude-sonnet' }), null)
  await v.press({ text: '精确' })
  assert.ok(v.find({ type: 'Text', text: '第 3 轮 · 80,100' }))
  assert.ok(v.find({ type: 'Text', text: '100,000' }))
  assert.equal(v.find({ type: 'Heading' })?.text, '120K')
  expectClean(v)
})

test('keeps a manual active pick across status refreshes, coalesces duplicates, and drops the pick once absent', async () => {
  let focus = focusFor([sessionAlpha, sessionBeta])
  let focusCalls = 0
  const ids: string[] = []
  const v = await show({
    'piTokens.focus': () => { focusCalls += 1; return focus },
    'piTokens.report': ({ sessionId }) => { ids.push(sessionId); return reportFor(sessionId) }
  })
  await v.emit('workspace.changed', workspace('ws-a'))
  assert.ok(v.find({ text: /当前工作区有 2 个 Pi 会话（无法感知标签页焦点）/ }))
  assert.ok(v.find({ type: 'ListItem', label: sessionBeta.title, text: /等待/ }))
  await v.press({ type: 'ListItem', label: sessionBeta.title })
  assert.ok(v.find(betaTokens))
  focus = focusFor([sessionAlpha, sessionBeta, sessionGamma])
  await Promise.all([
    v.emit('agent.status.changed', agentStatus('working')),
    v.emit('agent.status.changed', agentStatus('waiting')),
    v.emit('agent.status.changed', agentStatus('waiting', 'ws-a', 2)),
    v.emit('agent.status.changed', agentStatus('working', 'other'))
  ])
  await settleEvents(v)
  assert.equal(focusCalls, 2)
  assert.deepEqual(ids, [sessionAlpha.id, sessionBeta.id, sessionBeta.id])
  assert.ok(v.find(betaTokens))
  await v.emit('agent.status.changed', agentStatus('waiting', 'ws-a', 3))
  await settleEvents(v)
  assert.equal(focusCalls, 2)
  focus = focusFor([sessionGamma])
  await v.emit('agent.status.changed', agentStatus('working'))
  await settleEvents(v)
  assert.ok(v.find({ text: '333,333 tok' }))
  assert.equal(v.find(betaTokens), null)
  expectClean(v)
})

test('event refresh keeps expanded details on the same snapshot and closes them on a new snapshot', async () => {
  let snapshot = snapshotFor(sessionAlpha.id)
  const focusInputs: (FocusQuery | null)[] = []
  let reportCalls = 0
  let requestCalls = 0
  let contentCalls = 0
  const v = await show({
    'piTokens.focus': (input) => { focusInputs.push(input); return focusFor([sessionAlpha]) },
    'piTokens.report': ({ sessionId }) => { reportCalls += 1; return { ...reportFor(sessionId), snapshot } },
    'piTokens.requests': ({ turnId, offset, sessionId }) => {
      requestCalls += 1
      return { ...requestsFor(turnId, offset, sessionId), snapshot }
    },
    'piTokens.content': ({ turnId, requestId, sessionId }) => {
      contentCalls += 1
      return { ...contentFor(turnId, requestId, sessionId), snapshot }
    }
  })
  const original = { type: 'Text', text: turnOriginal.replace('\n', ' ') }
  const request = { text: '单次合成输出预览' }
  await v.emit('workspace.changed', workspace('ws-a'))
  await v.press(turnButton)
  await v.press(turnContent)
  assert.ok(v.find(original))
  assert.ok(v.find(request))

  await v.emit('agent.status.changed', agentStatus('working'))
  await settleEvents(v)
  assert.equal(reportCalls, 2)
  assert.ok(v.find(original))
  assert.ok(v.find(request))
  assert.equal(requestCalls, 1)
  assert.equal(contentCalls, 1)

  snapshot = 'new-snapshot'
  await v.emit('agent.status.changed', agentStatus('waiting'))
  await settleEvents(v)
  assert.equal(reportCalls, 3)
  assert.ok(v.find(thirdTurn))
  assert.equal(v.find(original), null)
  assert.equal(v.find(request), null)
  assert.equal(v.find({ text: '收起原文' }), null)

  await v.press(turnButton)
  await v.press(turnContent)
  assert.ok(v.find(original))
  assert.ok(v.find(request))
  await v.press(refresh)
  assert.equal(reportCalls, 4)
  assert.deepEqual(focusInputs, [null, null, null, { forceRefresh: true }])
  assert.equal(v.find(original), null)
  assert.equal(v.find(request), null)
  expectClean(v)
})

test('same-snapshot events let pending original and request loads finish', async () => {
  const original = deferred<ContentResponse>()
  const requests = deferred<RequestPage>()
  const refreshed = deferred<void>()
  let reportCalls = 0
  const v = await show({
    'piTokens.report': ({ sessionId }) => {
      if (++reportCalls === 2) refreshed.resolve(undefined)
      return reportFor(sessionId)
    },
    'piTokens.content': () => original.promise,
    'piTokens.requests': () => requests.promise
  })
  await v.emit('workspace.changed', workspace('ws-a'))
  const openingTurn = v.press(turnContent)
  const openingRequests = v.press(turnButton)
  const change = v.emit('agent.status.changed', agentStatus())
  await refreshed.promise
  // Drain the report's continuation without waiting for the held detail requests.
  await new Promise((resolve) => setTimeout(resolve, 0))
  original.resolve(contentFor(turn3.id))
  requests.resolve(requestsFor(turn3.id))
  await Promise.all([openingTurn, openingRequests, change])
  assert.ok(v.find({ text: turnOriginal.replace('\n', ' ') }))
  assert.ok(v.find({ text: '单次合成输出预览' }))
  expectClean(v)
})

test('discards a manual pick and late original on workspace identity change, even with identical names and sessions', async () => {
  const old = deferred<ContentResponse>()
  let focus = focusFor([sessionBeta, sessionAlpha])
  const v = await show({ 'piTokens.focus': () => focus, 'piTokens.content': () => old.promise })
  await v.emit('workspace.changed', workspace('ws-a'))
  await v.press({ type: 'ListItem', label: sessionAlpha.title })
  const pending = v.press(turnContent)
  focus = { ...focus, workspaceId: 'ws-b' }
  const switched = v.emit('workspace.changed', workspace('ws-b'))
  old.resolve(contentFor(turn3.id))
  await Promise.all([pending, switched])
  assert.equal(v.find(alphaTokens), null)
  assert.equal(v.find({ text: /合成完整提问/ }), null)
  await settleEvents(v)
  assert.ok(v.find(betaTokens))
  assert.equal(v.find({ text: /加载原文/ }), null)
  expectClean(v)
})

test('clears totals, models and originals when focus returns none and when the workspace disappears', async () => {
  let focus = focusFor([sessionAlpha])
  const v = await show({ 'piTokens.focus': () => focus })
  await v.emit('workspace.changed', workspace('ws-a'))
  await v.press(turnContent)
  assert.ok(v.find({ type: 'Text', text: /合成完整提问/ }))
  focus = focusFor([])
  await v.emit('agent.status.changed', agentStatus())
  await settleEvents(v)
  assert.ok(v.find(focusEmpty))
  assert.equal(v.find({ type: 'Heading' }), null)
  assert.equal(v.find({ text: '活跃模型总用量' }), null)
  assert.equal(v.find(turnContent), null)
  assert.equal(v.find({ type: 'Text', text: /合成完整提问/ }), null)
  focus = focusFor([sessionAlpha])
  await v.emit('agent.status.changed', agentStatus('working'))
  await settleEvents(v)
  assert.ok(v.find(alphaTokens))
  await v.emit('workspace.changed', { context: null })
  assert.ok(v.find(noWorkspace))
  assert.equal(v.find(alphaTokens), null)
  await settleEvents(v)
  assert.ok(v.find(noWorkspace))
  expectClean(v)
})

test('follows paired workspaces without sharing state even for identical session and snapshot IDs', async () => {
  let workspaceFocus = focusFor([sessionAlpha])
  const reports: UsageQuery[] = []
  const requests: UsageQuery[] = []
  const originals: UsageQuery[] = []
  const v = await show({
    'piTokens.focus': () => workspaceFocus,
    'piTokens.report': (input) => {
      reports.push(input)
      const page = reportFor(input.sessionId, input.offset)
      return input.environmentId ? { ...page, usage: { ...page.usage, total: 40901 } } : page
    },
    'piTokens.requests': (input) => { requests.push(input); return requestsFor(input.turnId, input.offset, input.sessionId) },
    'piTokens.content': (input) => {
      originals.push(input)
      const reply = contentFor(input.turnId, input.requestId, input.sessionId)
      return input.environmentId ? { ...reply, blocks: [{ kind: 'user', label: null, text: '远端合成原文', truncated: false }] } : reply
    }
  })
  const local = workspace(localWorkspace.workspaceId)
  const remote = workspace(remoteWorkspace.workspaceId, remoteWorkspace.workspaceName)
  await v.emit('workspace.changed', local)
  await v.press(turnButton)
  await v.press(turnContent)
  assert.ok(v.find({ text: /合成完整提问/ }))
  assert.ok(v.find(alphaTokens))
  workspaceFocus = focusFor([sessionAlpha], remoteWorkspace)
  await v.emit('workspace.changed', remote)
  assert.equal(v.find(alphaTokens), null)
  assert.equal(v.find({ text: '活跃模型总用量' }), null)
  assert.equal(v.find({ text: /合成完整提问/ }), null)
  await settleEvents(v)
  assert.ok(v.find({ type: 'Badge', text: '远端 · workstation' }))
  assert.ok(v.find({ type: 'Text', text: remoteWorkspace.workspaceName }))
  assert.ok(v.find({ text: '40,901 tok' }))
  assert.equal(v.find({ text: '单次合成输出预览' }), null)
  await v.press(turnButton)
  await v.press(turnContent)
  assert.ok(v.find({ text: '远端合成原文' }))
  await v.press({ text: '加载更早轮次' })
  assert.ok(v.find({ text: '首条消息前 · 50' }))
  workspaceFocus = focusFor([sessionAlpha])
  await v.emit('workspace.changed', local)
  assert.equal(v.find({ text: '40,901 tok' }), null)
  await settleEvents(v)
  assert.ok(v.find(alphaTokens))
  assert.equal(v.find({ text: '收起原文' }), null)
  assert.equal(v.find({ type: 'Select' }), null)
  assert.deepEqual(reports.map((input) => [input.environmentId, input.offset ?? 0]), [
    [null, 0], [remoteWorkspace.environmentId, 0], [remoteWorkspace.environmentId, 2], [null, 0]
  ])
  for (const calls of [requests, originals]) {
    assert.deepEqual(calls.map((input) => input.environmentId), [null, remoteWorkspace.environmentId])
    assert.ok(calls.every((input) => input.sessionId === sessionAlpha.id && input.snapshot === snapshotFor(sessionAlpha.id)))
  }
  expectClean(v)
})

test('uses first and last prompts as distinct card lines, with no redundant single-turn subtitle', async () => {
  const long = { ...sessionGamma, title: '首次提问\n' + '文'.repeat(90), lastPrompt: '最后一次提问\n' + '字'.repeat(90) }
  const state = focusFor([sessionAlpha, sessionBeta, long])
  const v = await show({ 'piTokens.focus': state })
  const items = v.findAll({ type: 'ListItem' })
  assert.equal(items[0]?.label, sessionAlpha.title)
  assert.equal(items[0]?.props.description, `最新：${sessionAlpha.lastPrompt}`)
  assert.equal(items[0]?.props.current, true)
  assert.match(items[0]?.text ?? '', /运行中.*3 轮/)
  assert.equal(items[1]?.label, sessionBeta.title)
  assert.equal(items[1]?.props.description, undefined)
  assert.match(items[1]?.text ?? '', /等待.*1 轮/)
  assert.match(items[2]?.label ?? '', /^首次提问 文+…$/)
  assert.match(String(items[2]?.props.description), /^最新：最后一次提问 字+…$/)
  assert.equal(items[2]?.label?.length, 80)
  assert.equal(String(items[2]?.props.description).length, 83)
  assert.ok(!/\d+ 轮/u.test(items[2]?.text ?? ''))
  assert.deepEqual(v.findAll({ type: 'RelativeTime' }).map((item) => item.props.at), state.activeSessions.map((agent) => agent.updatedAt ?? agent.stateStartedAt))
  await v.press(items[1]!)
  assert.equal(v.find({ label: sessionBeta.title })?.props.current, true)
  expectClean(v)
})

test('keeps large active switchers bounded and retains the selected session when collapsed', async () => {
  const many = Array.from({ length: 45 }, (_, index) => ({ ...sessionAlpha, id: `synthetic-${index}`, title: `合成会话 ${index}` }))
  const v = await show({ 'piTokens.focus': focusFor(many) })
  assert.equal(v.findAll({ type: 'ListItem' }).length, 4)
  assert.ok(v.find({ text: /当前工作区有 45 个 Pi 会话/ }))
  await v.press({ text: '展开其余 41 个会话' })
  assert.equal(v.findAll({ type: 'ListItem' }).length, 20)
  await v.press({ text: '下一组会话' })
  await v.press({ text: '下一组会话' })
  await v.press({ type: 'ListItem', label: many[44]!.title })
  await v.press({ text: '收起会话列表' })
  assert.equal(v.findAll({ type: 'ListItem' }).length, 4)
  assert.equal(v.find({ type: 'ListItem', label: many[44]!.title })?.props.current, true)
  assert.equal(v.find({ type: 'Select' }), null)
  expectClean(v)
})

test('same workspace event still rechecks its environment and discards late content and remote reports', async () => {
  const same = workspace(localWorkspace.workspaceId)
  const paired = { ...localWorkspace, environmentId: remoteWorkspace.environmentId, hostName: remoteWorkspace.hostName }
  let focus = focusFor([sessionAlpha])
  const contact = deferred<Report>()
  const contacted = deferred<void>()
  const returned = deferred<void>()
  const content = deferred<ContentResponse>()
  const opened = deferred<void>()
  let returning = false
  const v = await show({
    'piTokens.focus': () => focus,
    'piTokens.report': ({ environmentId, sessionId }) => {
      if (!environmentId) {
        if (returning) returned.resolve(undefined)
        return reportFor(sessionId)
      }
      contacted.resolve(undefined)
      return contact.promise
    },
    'piTokens.content': () => { opened.resolve(undefined); return content.promise }
  })
  await v.emit('workspace.changed', same)
  const opening = v.press(turnContent)
  await opened.promise
  focus = focusFor([sessionAlpha], paired)
  const change = v.emit('workspace.changed', same)
  await contacted.promise
  content.resolve(contentFor(turn3.id))
  focus = focusFor([sessionAlpha])
  returning = true
  const back = v.emit('workspace.changed', same)
  await returned.promise
  const latePage = reportFor(sessionAlpha.id)
  contact.resolve({ ...latePage, usage: { ...latePage.usage, total: 40901 } })
  await Promise.all([opening, change, back])
  await v.settled()
  assert.ok(v.find(alphaTokens))
  assert.equal(v.find({ text: '40,901 tok' }), null)
  assert.equal(v.find({ text: /合成完整提问/ }), null)
  expectClean(v)
})

for (const outcome of ['same snapshot', 'new snapshot', 'paired host', 'remote unavailable', 'no session'] as const) {
  test(`hides expanded data during same-ID workspace confirmation: ${outcome}`, async () => {
    const same = workspace(localWorkspace.workspaceId, localWorkspace.workspaceName)
    const paired = { ...localWorkspace, environmentId: remoteWorkspace.environmentId, hostName: remoteWorkspace.hostName }
    const probe = deferred<FocusState>()
    const probeStarted = deferred<void>()
    const nextReport = deferred<Report>()
    const reportStarted = deferred<void>()
    const original = { text: turnOriginal.replace('\n', ' ') }
    const request = { text: '单次合成输出预览' }
    const model = { text: 'anthropic / claude-sonnet' }
    let rechecking = false
    let requestCalls = 0
    let contentCalls = 0
    const v = await show({
      'piTokens.focus': () => {
        if (!rechecking) return focusFor([sessionAlpha])
        probeStarted.resolve(undefined)
        return probe.promise
      },
      'piTokens.report': ({ sessionId }) => {
        if (!rechecking) return reportFor(sessionId)
        reportStarted.resolve(undefined)
        return nextReport.promise
      },
      'piTokens.requests': ({ turnId }) => { requestCalls += 1; return requestsFor(turnId) },
      'piTokens.content': ({ turnId }) => { contentCalls += 1; return contentFor(turnId) }
    })
    await v.emit('workspace.changed', same)
    await v.toggle({ type: 'Collapsible', text: /^claude-sonnet/ })
    await v.press(turnButton)
    await v.press(turnContent)
    for (const item of [alphaTokens, model, request, original]) assert.ok(v.find(item))

    const assertHidden = () => {
      for (const item of [alphaTokens, model, request, original]) assert.equal(v.find(item), null)
    }
    rechecking = true
    const change = v.emit('workspace.changed', same)
    // The debounced probe has not started yet; the old data must already be hidden.
    await change
    assertHidden()
    await probeStarted.promise
    assertHidden()
    const nextFocus = outcome === 'remote unavailable' ? { ...remoteUnavailable(), ...paired }
      : outcome === 'no session' ? focusFor([])
        : focusFor([sessionAlpha], outcome === 'paired host' ? paired : localWorkspace)
    probe.resolve(nextFocus)
    if (nextFocus.kind === 'single') {
      await reportStarted.promise
      assertHidden() // Focus alone does not confirm the snapshot.
      const page = reportFor(sessionAlpha.id)
      nextReport.resolve(outcome === 'paired host' ? { ...page, usage: { ...page.usage, total: 40901 } }
        : outcome === 'new snapshot' ? { ...page, snapshot: 'new-snapshot' } : page)
    }
    await v.settled()

    if (outcome === 'same snapshot') {
      for (const item of [alphaTokens, model, request, original]) assert.ok(v.find(item))
    } else {
      for (const item of [model, request, original]) assert.equal(v.find(item), null)
      assert.equal(v.find(alphaTokens) !== null, outcome === 'new snapshot')
      if (outcome === 'remote unavailable') assert.ok(v.find({ type: 'EmptyState', label: '远端主机离线' }))
      if (outcome === 'no session') assert.ok(v.find(focusEmpty))
      if (outcome === 'paired host') assert.ok(v.find({ text: '40,901 tok' }))
    }
    assert.equal(requestCalls, 1)
    assert.equal(contentCalls, 1)
    expectClean(v)
  })
}

const problemCases: [FocusIssueCode, string, RegExp, boolean?][] = [
  ['cli_unavailable', '本机 Orca CLI 不可用', /orcaCliPath/],
  ['remote_offline', '远端主机离线', /配对连接正常/],
  ['remote_plugin_missing', '远端未加载本插件', /远端本机执行/, true],
  ['remote_plugin_not_dev', '远端插件未以开发模式加载', /远端本机/, true],
  ['remote_plugin_outdated', '远端插件版本过旧', /v0\.3/],
  ['remote_unresolved', '未找到工作区归属主机', /确认远端在线/],
  ['remote_timeout', '远端响应超时', /稍后重试/],
  ['remote_error', '远端读取失败', /合成错误摘要/]
]

for (const [code, title, hint, command] of problemCases) {
  test(`explains ${code} and retries through forced native focus`, async () => {
    const focusInputs: (FocusQuery | null)[] = []
    const seen: UsageQuery[] = []
    const v = await show({
      'piTokens.focus': (input) => {
        focusInputs.push(input)
        return input?.forceRefresh ? focusFor([sessionBeta], remoteWorkspace) : remoteUnavailable({ code, message: '合成错误摘要', detail: '合成错误详情' })
      },
      'piTokens.report': (input) => { seen.push(input); return reportFor(input.sessionId) }
    })
    assert.ok(v.find({ type: 'EmptyState', label: title, text: hint }))
    assert.ok(v.find({ type: 'Badge', text: '远端 · workstation' }))
    assert.equal(Boolean(v.find({ type: 'Code', text: 'orca plugin dev load <插件目录>' })), Boolean(command))
    assert.equal(Boolean(v.find({ type: 'Text', text: '合成错误详情' })), code === 'remote_error')
    assert.deepEqual(seen, [])
    await v.press({ text: '重试' })
    assert.deepEqual(focusInputs, [null, { forceRefresh: true }])
    assert.deepEqual(seen, [{ environmentId: remoteWorkspace.environmentId, sessionId: sessionBeta.id }])
    assert.ok(v.find(betaTokens))
    assert.equal(v.find({ type: 'EmptyState', label: title }), null)
    expectClean(v)
  })
}

test('an unresolved remote without an environment ID is not labelled as local', async () => {
  const state = remoteUnavailable({ code: 'remote_unresolved', message: '未匹配到已配对主机' })
  const v = await show({ 'piTokens.focus': { ...state, environmentId: null, hostName: '本机' } })
  assert.ok(v.find({ type: 'Badge', text: '远端 · 主机未确认' }))
  assert.ok(v.find({ type: 'EmptyState', label: '未找到工作区归属主机' }))
  assert.equal(v.find({ type: 'Badge', text: '本机' }), null)
  expectClean(v)
})

test('remote focus failures clear expanded data and tolerate absent or future issue codes', async () => {
  let focus = focusFor([sessionAlpha], remoteWorkspace)
  const v = await show({ 'piTokens.focus': () => focus })
  await v.emit('workspace.changed', workspace(remoteWorkspace.workspaceId, remoteWorkspace.workspaceName))
  await v.press(turnButton)
  await v.press(turnContent)
  assert.ok(v.find({ text: /合成完整提问/ }))
  focus = remoteUnavailable(null)
  await v.emit('agent.status.changed', agentStatus('waiting', remoteWorkspace.workspaceId))
  await settleEvents(v)
  assert.ok(v.find({ type: 'EmptyState', label: '远端读取失败', text: /无法从「workstation」获取/ }))
  assert.equal(v.find(alphaTokens), null)
  assert.equal(v.find({ text: '活跃模型总用量' }), null)
  assert.equal(v.find(turnContent), null)
  focus = { ...focus, issue: { code: 'future_code' as FocusIssueCode, message: '未知兼容错误' } }
  await v.press({ text: '重试' })
  assert.ok(v.find({ type: 'EmptyState', label: '远端读取失败', text: /未知兼容错误/ }))
  expectClean(v)
})

test('ignores an older report while switching active sessions', async () => {
  const old = deferred<Report>()
  const started = deferred<void>()
  const v = await show({
    'piTokens.focus': focusFor([sessionAlpha, sessionBeta, sessionGamma]),
    'piTokens.report': ({ sessionId }) => {
      if (sessionId !== sessionBeta.id) return reportFor(sessionId)
      started.resolve(undefined)
      return old.promise
    }
  })
  const first = v.press({ type: 'ListItem', label: sessionBeta.title })
  await started.promise
  const next = v.press({ type: 'ListItem', label: sessionGamma.title })
  old.resolve(reportFor(sessionBeta.id))
  await Promise.all([first, next])
  assert.ok(v.find({ text: '333,333 tok' }))
  assert.equal(v.find(betaTokens), null)
  expectClean(v)
})

test('models distinguish unknown, zero, missing and measured coverage; complete reports show real shares', async () => {
  const v = await show({ 'piTokens.focus': focusFor([sessionAlpha, sessionBeta]) })
  const unknown = { type: 'Collapsible', text: /^未知模型 · —/ }
  const known = { type: 'Collapsible', text: /^claude-sonnet · 120K/ }
  assert.match(v.find(unknown)?.text ?? '', /0\/2 次已测/)
  assert.match(v.find(known)?.text ?? '', /3\/3 次已测/)
  assert.equal(v.find({ text: /100\.0%/ }), null)
  await v.toggle(unknown)
  assert.ok(v.find({ type: 'Text', text: '估算费用 —' }))
  assert.ok(v.find({ type: 'Text', text: '0' }))
  assert.ok(v.find({ type: 'Text', text: '—' }))
  await v.toggle(known)
  assert.equal(v.find({ text: '估算费用 —' }), null)
  assert.ok(v.find({ type: 'Text', text: 'anthropic / claude-sonnet' }))
  assert.ok(v.find({ type: 'Text', text: '请求 3/3 次已测' }))
  await v.press({ type: 'ListItem', label: sessionBeta.title })
  assert.match(v.find({ type: 'Collapsible', text: /^gpt-5/ })?.text ?? '', /100\.0% · 1 次请求/)
  assert.equal(v.find({ text: 'anthropic / claude-sonnet' }), null)
  expectClean(v)
})

test('complete token usage without a cost shows model and category shares without a warning', async () => {
  const page = reportFor(sessionBeta.id)
  const usage = { input: 53, output: 23, cacheRead: 17, cacheWrite: 7, total: 100, cost: null }
  const v = await show({
    'piTokens.focus': focusFor([sessionBeta]),
    'piTokens.report': {
      ...page, usage,
      models: page.models.map((model) => ({ ...model, usage })),
      turns: page.turns.map((turn) => ({ ...turn, usage }))
    }
  })
  const model = { type: 'Collapsible', text: /^gpt-5/ }
  const categoryShares = ['53%', '23%', '17%', '7%'].map((text) => ({ type: 'Text', text }))
  assert.match(v.find(model)?.text ?? '', /100\.0% · 1 次请求/)
  const sharesBefore = categoryShares.map((selector) => v.findAll(selector).length)
  await v.toggle(model)
  categoryShares.forEach((selector, index) => assert.equal(v.findAll(selector).length, sharesBefore[index]! + 1))
  assert.ok(v.find({ type: 'Text', text: '估算费用 —' }))
  assert.equal(v.find({ type: 'Callout', text: /数据不完整|部分日志跳过/ }), null)
  expectClean(v)
})

test('fetches turn and request originals only when requested, with one slot and separate previews', async () => {
  const calls: unknown[] = []
  const v = await show({
    'piTokens.content': (input) => { calls.push(input); return { ...contentFor(input.turnId, input.requestId, input.sessionId), reply: decoyText } }
  })
  assert.deepEqual(calls, [])
  await v.press(turnContent)
  assert.equal(v.find({ text: '收起原文' })?.key, 'content:turn')
  assert.ok(v.find({ type: 'Text', text: turnOriginal.replace('\n', ' ') }))
  await v.press(turnButton)
  assert.ok(v.find({ text: '单次合成输出预览' }))
  assert.equal(v.findAll({ type: 'Badge', text: 'read' }).length, 1)
  assert.ok(v.find({ type: 'Badge', text: '+1' }))
  assert.equal(v.find({ type: 'Badge', text: 'write' }), null)
  assert.ok(v.find({ text: '50,100' }))
  assert.ok(v.find({ text: '0ms · ≈ $0.00' }))
  assert.equal(calls.length, 1)
  await v.press(requestContent)
  assert.equal(v.find({ text: '收起原文' })?.key, 'content:request')
  assert.equal(v.find({ type: 'Text', text: /合成完整提问/ }), null)
  assert.ok(v.find({ type: 'Text', text: requestOriginal.replace('\n', ' ') }))
  for (const text of ['助手', '思考', '调用 · read', '结果 · read']) assert.ok(v.find({ type: 'Badge', text }))
  assert.equal(v.findAll({ type: 'CodeView' }).length, 2)
  assert.ok(v.find({ text: '（此块内容已截断）' }))
  assert.ok(v.find({ text: '已达展示上限，部分记录未完整加载' }))
  await v.press(requestContent)
  assert.equal(v.find({ type: 'Text', text: /合成完整答复/ }), null)
  assert.deepEqual(calls, [
    { environmentId: null, sessionId: sessionAlpha.id, snapshot: snapshotFor(sessionAlpha.id), turnId: turn3.id },
    { environmentId: null, sessionId: sessionAlpha.id, snapshot: snapshotFor(sessionAlpha.id), turnId: turn3.id, requestId: 'req-a' }
  ])
  await v.press({ text: '精确' })
  assert.ok(v.find({ text: '2026-11-26 08:29:59.000 UTC' }))
  assert.ok(v.find({ text: '入 0 · 出 — · 读 — · 写 —' }))
  await v.press({ text: '下一页请求' })
  assert.ok(v.find({ type: 'Badge', text: '长度截断' }))
  assert.ok(v.find({ text: /≈ \$0\.000001/ }))
  await v.press({ text: '加载更早轮次' })
  assert.ok(v.find({ text: '首条消息前 · 50' }))
  assert.equal(v.find(thirdTurn), null)
  await v.press({ text: '较新轮次' })
  assert.ok(v.find(thirdTurn))
  assert.equal(v.find({ text: '单次合成输出预览' }), null)
  expectClean(v)
})

test('validates original identities and handles stale_snapshot with a refresh action', async () => {
  let attempt = 0
  const v = await show({
    'piTokens.content': ({ turnId }) => {
      attempt += 1
      if (attempt === 1) return contentFor(turnId, 'not-the-request')
      if (attempt === 2) throw hostError('stale_snapshot', 'stale')
      return contentFor(turnId)
    }
  })
  await v.press(turnContent)
  assert.ok(v.find({ text: /返回的原文与当前选择不一致/ }))
  assert.equal(v.find({ text: /合成完整答复/ }), null)
  assert.ok(v.find(thirdTurn))
  await v.press({ text: '重试原文' })
  assert.ok(v.find({ text: '刷新首页' }))
  assert.ok(v.find(alphaTokens))
  assert.equal(v.find(thirdTurn), null)
  await v.press({ text: '刷新首页' })
  assert.ok(v.find(thirdTurn))
  assert.equal(v.find({ text: '收起原文' }), null)
  await v.press(turnContent)
  assert.ok(v.find({ text: /合成完整提问/ }))
  expectClean(v)
})

test('ignores late content from an aborted slot and from a changed session', async () => {
  const old = deferred<ContentResponse>()
  const lateRequest = deferred<ContentResponse>()
  let count = 0
  const v = await show({
    'piTokens.focus': focusFor([sessionAlpha, sessionBeta]),
    'piTokens.content': ({ requestId }) => requestId ? lateRequest.promise : ++count === 1 ? old.promise : contentFor(turn3.id)
  })
  await v.press(turnButton)
  const a = v.press(turnContent)
  const b = v.press(requestContent)
  old.resolve(contentFor(turn3.id))
  const c = v.press({ type: 'ListItem', label: sessionBeta.title })
  lateRequest.resolve(contentFor(turn3.id, 'req-a'))
  await Promise.all([a, b, c])
  assert.ok(v.find(betaTokens))
  assert.equal(v.find({ type: 'Text', text: /合成完整/ }), null)
  await v.press({ type: 'ListItem', label: sessionAlpha.title })
  assert.equal(v.find({ text: '收起原文' }), null)
  assert.equal(v.find({ text: '单次合成输出预览' }), null)
  expectClean(v)
})

test('an expired report stays labelled on same-session refresh failure but is dropped for a different focus', async () => {
  let focus: FocusState = focusFor([sessionAlpha])
  let unavailable = false
  const v = await show({
    'piTokens.focus': () => focus,
    'piTokens.report': ({ sessionId }) => { if (unavailable) throw hostError('unavailable', 'down'); return reportFor(sessionId) }
  })
  unavailable = true
  await v.press(refresh)
  assert.ok(v.find(alphaTokens))
  assert.ok(v.find({ text: /数据已过期/ }))
  focus = focusFor([sessionBeta])
  await v.press(refresh)
  assert.equal(v.find(alphaTokens), null)
  assert.ok(v.find({ type: 'EmptyState', text: /无法读取用量/ }))
  unavailable = false
  await v.press({ text: '重试' })
  assert.ok(v.find(betaTokens))
  expectClean(v)
})

test('stale request snapshots clear the details', async () => {
  const v = await show({
    'piTokens.requests': (input) => ({ ...requestsFor(input.turnId), snapshot: 'wrong-generation' })
  })
  await v.press(turnButton)
  assert.ok(v.find({ text: '刷新首页' }))
  assert.equal(v.find(thirdTurn), null)
  expectClean(v)
})

test('older turn requests use the current snapshot and stale pages cannot replace it', async () => {
  const v = await show({
    'piTokens.report': (input) => {
      if (!input.offset) return reportFor(input.sessionId)
      assert.deepEqual(input, { environmentId: null, sessionId: sessionAlpha.id, offset: 2, snapshot: snapshotFor(sessionAlpha.id) })
      return { ...reportFor(input.sessionId, input.offset), snapshot: 'different' }
    }
  })
  await v.press({ text: '加载更早轮次' })
  assert.ok(v.find({ text: '刷新首页' }))
  assert.equal(v.find(thirdTurn), null)
  expectClean(v)
})

test('distinguishes an unsupported worker version from an invalid v3 payload', async () => {
  let version = 2
  const v = await show({ 'piTokens.report': () => ({ version }) as unknown as Report })
  assert.ok(v.find({ text: /用量接口版本和这个面板不一致/ }))
  version = 3
  await v.press({ text: '重试' })
  assert.ok(v.find({ text: /返回的用量无法识别/ }))
  expectClean(v)
})

function nodeCount(node: TreeSnapshot | string | null): number {
  return node === null ? 0 : typeof node === 'string' ? 1 : 1 + (node.children ?? []).reduce((sum, child) => sum + nodeCount(child), 0)
}

test('fits 40 turns, two expanded request pages, 20 session cards, model details and original under host limits', async () => {
  const base = reportFor(sessionAlpha.id)
  const heavy = '🚀履歴"\\'.repeat(30)
  const toolLabel = heavy.slice(0, 32)
  const turns = Array.from({ length: 81 }, (_, index) => ({
    ...turn3, id: `large-${81 - index}`, number: 81 - index,
    requestCount: index < 2 ? 161 : index === 2 ? 1 : 0, measuredRequests: index < 2 ? 161 : index === 2 ? 1 : 0,
    promptPreview: heavy, answerPreview: heavy
  }))
  const offsets: number[] = []
  const active = [sessionAlpha, ...Array.from({ length: 23 }, (_, i) => ({ ...sessionAlpha, id: `slot-${i}`, title: heavy, lastPrompt: heavy }))]
  const v = await show({
    'piTokens.focus': focusFor(active),
    'piTokens.report': ({ offset = 0, snapshot }) => {
      if (offset) assert.equal(snapshot, base.snapshot)
      return { ...base, turnCount: turns.length, turns: turns.slice(offset, offset + 40), hasOlder: offset + 40 < turns.length }
    },
    'piTokens.requests': ({ sessionId, turnId, snapshot, offset = 0 }): RequestPage => {
      if (turnId === 'large-81') offsets.push(offset)
      const count = turns.find((turn) => turn.id === turnId)!.requestCount
      return {
        version: 3, sessionId, turnId, snapshot, hasMore: offset + 80 < count,
        requests: Array.from({ length: Math.min(80, count - offset) }, (_, index) => ({
          ...requestsFor(turn3.id).requests[0]!, id: `req-${offset + index}`, model: '合成长模型名' + heavy,
          stopReason: 'length', outputPreview: heavy.slice(0, 140), toolCalls: Array.from({ length: 5 }, (_, i) => `${i}-${toolLabel}`)
        }))
      }
    },
    'piTokens.content': ({ turnId }) => ({
      ...contentFor(turnId), blocks: Array.from({ length: 10 }, () => ({ kind: 'tool_result', label: 'long-tool', text: heavy.repeat(35), truncated: false }))
    })
  })
  await v.press({ text: '展开其余 20 个会话' })
  await v.press({ text: '精确' })
  await v.toggle({ type: 'Collapsible', text: /^claude-sonnet/ })
  await v.press({ testId: 'requests:large-81' })
  await v.press({ testId: 'requests:large-80' })
  await v.press(v.findAll(turnContent)[0]!)
  assert.equal(v.findAll({ type: 'Text', text: /^第 \d+ 轮 ·/ }).length, 40)
  const requestCards = { type: 'Text', text: /^合成长模型名/ }
  assert.equal(v.findAll(requestCards).length, 80, JSON.stringify(v.errors))
  assert.equal(v.findAll({ type: 'ListItem' }).length, 20)
  assert.ok(nodeCount(v.tree()) < 5000)
  const blocks = v.findAll({ type: 'CodeView' })
  assert.ok(blocks.length > 0)
  assert.ok(blocks.every((block) => new TextEncoder().encode(String(block.props.code)).length <= 16 * 1024))
  assert.ok(v.find({ text: '（此块内容已截断）' }))
  assert.ok(v.find({ text: '已达展示上限，部分记录未完整加载' }))
  expectClean(v)
  await v.press(v.findAll({ text: '下一页请求' })[0]!)
  assert.deepEqual(offsets, [0])
  for (let i = 0; i < 3; i += 1) await v.press(v.findAll({ text: '下一页请求' })[0]!)
  assert.equal(v.findAll(requestCards).length, 41)
  await v.press(v.findAll({ text: '上一页请求' })[0]!)
  await v.press(v.findAll({ text: '下一页请求' })[0]!)
  assert.deepEqual(offsets, [0, 80, 160])
  await v.press({ testId: 'requests:large-79' })
  assert.match(v.find({ testId: 'requests:large-81' })?.text ?? '', /^展开请求/)
  assert.match(v.find({ testId: 'requests:large-80' })?.text ?? '', /^收起请求/)
  assert.match(v.find({ testId: 'requests:large-79' })?.text ?? '', /^收起请求/)
  await v.press({ text: '加载更早轮次' })
  assert.equal(v.find({ text: '收起原文' }), null)
  assert.ok(v.find({ text: '显示 41–2 / 81 轮' }))
  await v.press({ text: '加载更早轮次' })
  assert.ok(v.find({ type: 'Text', text: /^第 1 轮 ·/ }))
  expectClean(v)
})

// ---- Local device quota (Codex / Antigravity) ----

const codexRefresh = { type: 'IconButton', label: '刷新 Codex 额度' }
const antigravityRefresh = { type: 'IconButton', label: '刷新 Antigravity 额度' }
const remainingToggle = { type: 'Switch', label: '显示剩余额度' }
const quotaSection = { type: 'Collapsible', text: /^模型额度（随工作区设备）/ }
const antigravityFixtureName = '合成 Antigravity 账户'
const antigravityDetail = (name = antigravityFixtureName, open = false) => ({
  type: 'IconButton', label: `${open ? '收起' : '展开'}账户详情：${name}`
})

function findTree(node: TreeSnapshot | string | null, matches: (node: TreeSnapshot) => boolean): TreeSnapshot | undefined {
  if (node === null || typeof node === 'string') return undefined
  if (matches(node)) return node
  for (const child of node.children ?? []) {
    const match = findTree(child, matches)
    if (match) return match
  }
}

/** One account's summary: the mode tag once, then one native Text row per model family. */
function antigravitySummary(node: TreeSnapshot | string | null | undefined): { mode: string | null; rows: string[]; rowTypes: string[] } {
  if (!node || typeof node === 'string') return { mode: null, rows: [], rowTypes: [] }
  if (node.type === 'Text') return { mode: null, rows: [String(node.children?.[0] ?? '')], rowTypes: [] }
  const [mode, list] = node.children ?? []
  const rowNodes = typeof list === 'object' ? list.children ?? [] : []
  return {
    mode: typeof mode === 'object' ? String(mode.children?.[0] ?? '') : null,
    rows: rowNodes.map((row) => typeof row === 'object' ? String(row.children?.[0] ?? '') : ''),
    rowTypes: rowNodes.map((row) => typeof row === 'object' ? row.type : '')
  }
}

function antigravityRow(card: TreeSnapshot | undefined, name: string): { header: TreeSnapshot | undefined; summary: ReturnType<typeof antigravitySummary> } {
  const header = findTree(card ?? null, (node) => {
    const first = node.children?.[0]
    return node.type === 'Stack' && typeof first === 'object' && first.type === 'Row' &&
      Boolean(findTree(first, (control) => control.props?.label === antigravityDetail(name).label))
  })
  return { header, summary: antigravitySummary(header?.children?.[1]) }
}

test('Antigravity shows three independent account rows without a source collapse or Cursor entry', async () => {
  let snapshot = antigravityThreeAccounts()
  const calls: LocalQuotaQuery[] = []
  const v = await show({
    'piTokens.localQuota': (input) => {
      calls.push(input)
      return input.source === 'antigravity' ? snapshot : quotaEmpty(input.source)
    }
  }, { plugin: { exactNumbers: true, 'piTokens.quotaAntigravityOpen': false } })
  const rows = ['合成 显示 账户 A', '合成别名 B', '账户 3']
  const summaries = [
    {
      mode: '已用',
      rows: ['Gemini: 5h 25% · 7d —', 'Claude/GPT: 5h 55% · 7d 12%', '未标注: 5h — · 7d —'],
      rowTypes: ['Text', 'Text', 'Text']
    },
    { mode: '已用', rows: ['Claude/GPT: 5h — · 7d 12%'], rowTypes: ['Text'] },
    { mode: null, rows: ['暂无已确认的 5 小时或 7 天额度'], rowTypes: [] }
  ]
  const card = () => findTree(v.tree(), (node) => node.key === 'quota:antigravity')
  const firstCard = card()
  assert.ok(firstCard)
  assert.equal(findTree(firstCard, (node) => node.type === 'Collapsible'), undefined)
  assert.ok(v.find({ type: 'Text', text: 'Antigravity' }))
  assert.ok(v.find(antigravityRefresh))
  assert.equal(v.find({ type: 'Progress', label: /Antigravity/ }), null)
  assert.equal(v.find({ type: 'Text', text: '合成别名 A' }), null)
  assert.ok(!JSON.stringify(v.tree()).includes('Cursor'))
  rows.forEach((name, index) => {
    const { header, summary } = antigravityRow(card(), name)
    assert.ok(header)
    const block = summaries[index]!.mode === null ? 'Text' : 'Row'
    assert.deepEqual(header.children?.map((node) => typeof node === 'string' ? node : node.type), ['Row', block, 'Text'])
    const [title, , time] = header.children ?? []
    assert.ok(JSON.stringify(title).includes(name))
    assert.deepEqual(summary, summaries[index])
    const observed = typeof time === 'object' ? String(time.children?.[0]) : ''
    if (index === 2) assert.equal(observed, '暂无观测时间')
    else assert.match(observed, /^数据于 .+ · \d{4}-\d{2}-\d{2} \d{2}:\d{2}$/)
    assert.ok(v.find(antigravityDetail(name)))
  })

  const [first, second, third] = rows
  await v.press(antigravityDetail(first))
  assert.ok(v.find({ type: 'Text', text: '当前周期' }))
  assert.ok(v.find({ type: 'Progress', label: /Antigravity 合成 显示 账户 A.*7天 已用 12%/ }))
  await v.press(antigravityDetail(second))
  assert.ok(v.find(antigravityDetail(first, true)))
  assert.ok(v.find(antigravityDetail(second, true)))
  await v.press(antigravityDetail(third))
  assert.ok(v.find({ type: 'Text', text: '当前账户无权限读取 Antigravity 配额。' }))
  await v.press(antigravityDetail(first, true))
  assert.equal(v.find({ type: 'Text', text: '当前周期' }), null)
  assert.ok(v.find(antigravityDetail(second, true)))
  assert.ok(v.find(antigravityDetail(third, true)))

  await v.toggle(remainingToggle)
  assert.deepEqual(antigravityRow(card(), rows[0]!).summary, {
    mode: '剩余',
    rows: ['Gemini: 5h 75% · 7d —', 'Claude/GPT: 5h 45% · 7d 88%', '未标注: 5h 30% · 7d —'],
    rowTypes: ['Text', 'Text', 'Text']
  })
  assert.ok(v.find({ type: 'Text', text: 'Claude/GPT: 5h — · 7d 88%' }))
  assert.ok(v.find({ type: 'Progress', label: /Antigravity 合成别名 B.*7天 剩余 88%/ }))
  assert.deepEqual(calls, [{ source: 'codex' }, { source: 'antigravity' }])

  const [a, b, c] = snapshot.accounts
  snapshot = { ...snapshot, accounts: [{ ...b!, displayName: '合成改名 B' }, a!, c!] }
  await v.press(antigravityRefresh)
  assert.ok(v.find(antigravityDetail('合成改名 B', true)))
  assert.ok(v.find(antigravityDetail(first)))
  assert.equal(v.find({ type: 'Text', text: second }), null)
  assert.deepEqual(calls[2], { source: 'antigravity', forceRefresh: true })
  await v.toggle(quotaSection)
  assert.ok(!String(v.find(quotaSection)?.props.description).includes('Cursor'))
  assert.deepEqual(v.host.callsOf('shell.openExternal'), [])
  expectClean(v)
})

test('summarises each Antigravity model in its own row with dashes for a missing window', async () => {
  const snapshot: LocalQuotaResult = {
    version: 1, source: 'antigravity', observedAt: quotaObservedAt, stale: false, issue: null,
    accounts: [{
      id: 'acct-model-rows', label: null, displayName: '合成模型行账户', observedAt: quotaObservedAt, stale: false, issue: null,
      // Source order is not the row order: rows stay Gemini, Claude/GPT, then an explicit origin.
      pools: [
        {
          id: 'pool-claude', label: 'Claude 共享额度池', origin: 'third_party',
          windows: [
            { durationMins: 300, usedPercent: 100, remainingPercent: 0, resetsAt: null },
            // Not a 5h/7d window: it must not stand in for the absent 7天 figure.
            { durationMins: 1440, usedPercent: 40, remainingPercent: 60, resetsAt: null }
          ]
        },
        {
          id: 'pool-other', label: '其他模型共享额度池', origin: 'third_party',
          windows: [{ durationMins: 300, usedPercent: 60, remainingPercent: 40, resetsAt: null }]
        },
        {
          id: 'pool-gemini', label: 'Gemini 共享额度池', origin: 'first_party',
          windows: [
            { durationMins: 300, usedPercent: 22.6, remainingPercent: 77.4, resetsAt: null },
            { durationMins: 10080, usedPercent: 26, remainingPercent: 74, resetsAt: null }
          ]
        }
      ]
    }]
  }
  const v = await show({
    'piTokens.focus': focusFor([]),
    'piTokens.localQuota': ({ source }) => source === 'antigravity' ? snapshot : quotaEmpty(source)
  })
  const card = () => findTree(v.tree(), (node) => node.key === 'quota:antigravity')
  const name = '合成模型行账户'
  assert.deepEqual(antigravityRow(card(), name).summary, {
    mode: '已用',
    rows: ['Gemini: 5h 22.6% · 7d 26%', 'Claude/GPT: 5h 100% · 7d —', '第三方: 5h 60% · 7d —'],
    rowTypes: ['Text', 'Text', 'Text']
  })
  assert.equal(findTree(card() ?? null, (node) => node.type === 'Text' && String(node.children?.[0] ?? '').includes('\n')), undefined)
  assert.ok(v.find({ type: 'Text', text: 'Gemini: 5h 22.6% · 7d 26%' }))

  await v.toggle(remainingToggle)
  assert.deepEqual(antigravityRow(card(), name).summary, {
    mode: '剩余',
    rows: ['Gemini: 5h 77.4% · 7d 74%', 'Claude/GPT: 5h 0% · 7d —', '第三方: 5h 40% · 7d —'],
    rowTypes: ['Text', 'Text', 'Text']
  })
  assert.ok(v.find({ type: 'Text', text: 'Claude/GPT: 5h 0% · 7d —' }))
  expectClean(v)
})

test('readLocalQuota keeps displayName bounded and Antigravity-only without changing the opaque ID', () => {
  const displayName = `  合成\u0000\u2028\r\n${'名'.repeat(95)}  `
  const withName = (source: LocalQuotaQuery['source'], value: unknown) => {
    const result = quotaFor(source)
    const id = '  __proto__ synthetic  '
    const parsed = readLocalQuota({ ...result, accounts: [{ ...result.accounts[0], id, displayName: value }] }, source)
    assert.equal(parsed?.accounts[0]?.id, id)
    return parsed?.accounts[0]
  }
  assert.equal(withName('antigravity', displayName)?.displayName, `合成 ${'名'.repeat(76)}…`)
  assert.equal(withName('antigravity', 123)?.displayName, undefined)
  assert.equal(withName('codex', displayName)?.displayName, undefined)
})

test('routes both quota sources and their refresh to the device that owns the paired workspace', async () => {
  const calls: LocalQuotaQuery[] = []
  const paired: PairedLocalQuotaQuery[] = []
  const reports: UsageQuery[] = []
  const switches: { workspaceId: string; environmentId: string; accountId: string }[] = []
  const v = await show({
    'piTokens.focus': focusFor([sessionAlpha], remoteWorkspace),
    'piTokens.pairedSwitchAntigravityAccount': (input) => {
      switches.push(input)
      return antigravitySwitched(antigravityActiveAccounts(), input.accountId)
    },
    'piTokens.report': (input) => { reports.push(input); return reportFor(input.sessionId) },
    'piTokens.localQuota': (input) => { calls.push(input); return quotaFor(input.source) },
    'piTokens.pairedLocalQuota': (input) => {
      paired.push(input)
      if (input.source === 'codex') return quotaFor('codex')
      const snapshot = antigravityActiveAccounts()
      return { ...snapshot, accounts: snapshot.accounts.map((account) => ({ ...account, displayName: '远端合成账户' })) }
    }
  })
  const route = { workspaceId: remoteWorkspace.workspaceId, environmentId: remoteWorkspace.environmentId }
  // The paired device is read for both sources; this device is never read instead.
  assert.deepEqual(calls, [])
  assert.deepEqual(paired, [{ source: 'codex', ...route }, { source: 'antigravity', ...route }])
  assert.ok(v.find({ type: 'Text', text: '远端合成账户' }))
  assert.equal(v.findAll({ type: 'Badge', text: 'workstation' }).length, 2)
  assert.ok(v.find({ testId: 'switch:acct-idle-opaque' }))
  assert.equal(v.find({ testId: 'switch:acct-current-opaque' }), null)
  assert.deepEqual(switches, [])
  await v.press({ testId: 'switch:acct-idle-opaque' })
  assert.deepEqual(switches, [{ ...route, accountId: 'acct-idle-opaque' }])
  assert.ok(v.find(activeHeader('合成备用账户')))
  await v.press(codexRefresh)
  await v.press(antigravityRefresh)
  assert.deepEqual(paired.slice(2), [
    { source: 'codex', ...route, forceRefresh: true }, { source: 'antigravity', ...route, forceRefresh: true }
  ])
  assert.ok(v.find(quotaSection))
  assert.ok(v.find({ text: /已用 34%/ }))
  assert.ok(v.find({ text: /Codex 与 Antigravity 随工作区读取「workstation」上的账户/ }))
  const tree = JSON.stringify(v.tree())
  assert.ok(tree.indexOf('模型额度（随工作区设备）') < tree.indexOf('活跃分支总用量'))
  assert.ok(tree.includes('已跟随：') && tree.indexOf('已跟随：') < tree.indexOf('模型额度（随工作区设备）'))
  assert.deepEqual(reports, [{ environmentId: remoteWorkspace.environmentId, sessionId: sessionAlpha.id }])
  expectClean(v)
})

test('refuses a paired reply that answers for the other source', async () => {
  const paired: PairedLocalQuotaQuery[] = []
  const v = await show({
    'piTokens.focus': focusFor([], remoteWorkspace),
    'piTokens.pairedLocalQuota': (input) => {
      paired.push(input)
      // A source's figures may never be drawn under another source's name.
      return input.source === 'codex' ? antigravityActiveAccounts() : quotaFor('antigravity')
    }
  })
  assert.deepEqual(paired.map((input) => input.source), ['codex', 'antigravity'])
  assert.equal(v.findAll({ type: 'Badge', text: '版本不符' }).length, 1)
  assert.equal(v.find({ type: 'Progress', label: /^Codex/ }), null)
  assert.ok(v.find({ type: 'Text', text: '工作进程返回的额度数据无法识别（需要 v1 契约），请重新加载本插件。' }))
  // The other source's own reply is still shown.
  assert.ok(v.find({ type: 'Text', text: '合成 Antigravity 账户' }))
  expectClean(v)
})

test('clears both cards and disables their refresh while the workspace device is unresolved', async () => {
  const calls: { route: string; input: LocalQuotaQuery | PairedLocalQuotaQuery }[] = []
  let focus: FocusState = focusFor([])
  const v = await show({
    'piTokens.focus': () => focus,
    'piTokens.localQuota': (input) => { calls.push({ route: 'local', input }); return quotaFor(input.source) },
    'piTokens.pairedLocalQuota': (input) => { calls.push({ route: 'paired', input }); return quotaFor(input.source) }
  })
  await v.emit('workspace.changed', workspace('ws-a'))
  assert.ok(v.find(focusEmpty))
  assert.ok(v.find({ text: /已用 34%/ }))
  assert.deepEqual(calls.map(({ route, input }) => [route, input.source]),
    [['local', 'codex'], ['local', 'antigravity']])
  focus = remoteUnavailable({ code: 'remote_offline', message: '合成连接错误' })
  await v.emit('workspace.changed', workspace(remoteWorkspace.workspaceId, remoteWorkspace.workspaceName))
  await settleEvents(v)
  assert.ok(v.find({ type: 'EmptyState', label: '远端主机离线' }))
  // Neither device is known, so both cards say so instead of showing this device's figures.
  assert.equal(v.find({ text: /已用 34%/ }), null)
  assert.equal(v.findAll({ type: 'Badge', text: '设备未确认' }).length, 2)
  assert.equal(v.find(codexRefresh)?.disabled, true)
  assert.equal(v.find(antigravityRefresh)?.disabled, true)
  assert.equal(calls.length, 2)
  focus = focusFor([])
  await v.emit('workspace.changed', { context: null })
  await settleEvents(v)
  assert.ok(v.find(noWorkspace))
  assert.ok(v.find({ text: /已用 34%/ }))
  assert.equal(v.find(codexRefresh)?.disabled, false)
  assert.deepEqual(calls.slice(2).map(({ route, input }) => [route, input.source]),
    [['local', 'codex'], ['local', 'antigravity']])
  expectClean(v)
})

test('never turns unknown percentages into 0%, keeps real zeros, and draws a bar only for a reported value', async () => {
  const codex: LocalQuotaResult = {
    version: 1, source: 'codex', observedAt: quotaObservedAt, stale: false, issue: null,
    accounts: [{
      id: 'acct-unknown', label: '合成账户', observedAt: quotaObservedAt, stale: false, issue: null,
      pools: [{
        id: 'mixed-pool', label: '合成共享池', origin: null,
        windows: [
          { durationMins: 300, usedPercent: null, remainingPercent: null, resetsAt: null },
          { durationMins: 1440, usedPercent: 0, remainingPercent: 100, resetsAt: null },
          { durationMins: 10080, usedPercent: 100, remainingPercent: 0, resetsAt: null },
          { durationMins: 60, usedPercent: null, remainingPercent: 23, resetsAt: null }
        ]
      }]
    }]
  }
  const v = await show({
    'piTokens.focus': focusFor([]),
    'piTokens.localQuota': ({ source }) => source === 'codex' ? codex : quotaEmpty('antigravity')
  })
  assert.ok(v.find({ type: 'Text', text: '5小时' }))
  assert.ok(v.find({ type: 'Text', text: '1天' }))
  assert.ok(v.find({ type: 'Text', text: '7天' }))
  assert.ok(v.find({ type: 'Text', text: '已用 —' }))
  assert.ok(v.find({ text: '已用 0%' }))
  assert.ok(v.find({ text: '已用 100%' }))
  assert.equal(v.find({ type: 'Text', text: /^剩余 / }), null)
  assert.ok(v.find({ type: 'Badge', text: '已耗尽' }))
  const values = () => v.findAll({ type: 'Progress' }).map((bar) => [bar.props.label, bar.props.value])
  assert.deepEqual(values(), [
    ['Codex 合成账户 合成共享池 1天 已用 0%', 0],
    ['Codex 合成账户 合成共享池 7天 已用 100%', 100]
  ])
  await v.toggle(remainingToggle)
  assert.ok(v.find({ type: 'Text', text: '剩余 —' }))
  assert.equal(v.find({ type: 'Text', text: /^已用 / }), null)
  assert.deepEqual(values(), [
    ['Codex 合成账户 合成共享池 1天 剩余 100%', 100],
    ['Codex 合成账户 合成共享池 7天 剩余 0%', 0],
    ['Codex 合成账户 合成共享池 1小时 剩余 23%', 23]
  ])
  assert.ok(v.find({ type: 'Text', text: '重置 —' }))
  expectClean(v)
})

test('one persisted display choice switches Codex, Antigravity and the collapsed quota summary without a fetch', async () => {
  const calls: LocalQuotaQuery[] = []
  const v = await show({
    'piTokens.focus': focusFor([]),
    'piTokens.localQuota': (input) => { calls.push(input); return quotaFor(input.source) }
  })
  await v.toggle(remainingToggle)
  assert.equal(v.find({ type: 'Progress', label: /Codex.*剩余 66%/ })?.props.value, 66)
  assert.ok(v.find({ type: 'Text', text: 'Claude/GPT: 5h 45% · 7d 88%' }))
  await v.press(antigravityDetail())
  assert.equal(v.find({ type: 'Progress', label: /Antigravity.*剩余 80%/ })?.props.value, 80)
  assert.ok(v.find({ type: 'Collapsible', text: /^5小时 剩余 66%/ }))
  await v.toggle(quotaSection)
  const summary = String(v.find(quotaSection)?.props.description)
  assert.match(summary, /Codex.*剩余 66%.*Antigravity.*剩余 80%/)
  assert.equal(calls.length, 2)
  await view?.unmount()
  view = undefined
  const loaded = await show({ 'piTokens.focus': focusFor([]), 'piTokens.localQuota': ({ source }) => quotaFor(source) }, {
    plugin: { 'piTokens.quotaDisplay': 'remaining' }
  })
  assert.ok(loaded.find({ type: 'Text', text: 'Claude/GPT: 5h 45% · 7d 88%' }))
  assert.ok(loaded.find(antigravityDetail()))
  assert.equal(loaded.find({ type: 'Progress', label: /Antigravity/ }), null)
  expectClean(loaded)
})

test('a Codex transport failure drops unverified figures without refreshing the other source', async () => {
  const calls: LocalQuotaQuery[] = []
  let failRefresh = false
  const v = await show({
    'piTokens.focus': focusFor([]),
    'piTokens.localQuota': (input) => {
      calls.push(input)
      if (input.source === 'antigravity') throw hostError('unknown_method', 'no panel handler named piTokens.localQuota')
      if (input.forceRefresh && failRefresh) throw hostError('unavailable', 'down')
      return quotaFor('codex')
    }
  })
  assert.ok(v.find({ type: 'Badge', text: '需重载插件' }))
  const card = () => v.find({ type: 'Collapsible', text: /^5小时 已用 34%/ })
  const before = String(card()?.props.description)
  assert.match(before, /^数据于 /)
  failRefresh = true
  await v.press(codexRefresh)
  assert.equal(v.find({ text: /已用 34%/ }), null)
  assert.equal(v.find({ type: 'Badge', text: '已过期' }), null)
  assert.equal(v.find({ type: 'Callout', text: /仍显示上次结果/ }), null)
  assert.ok(v.find({ text: /Codex 额度服务暂时不可用/ }))
  // The Antigravity card keeps its own failure, untouched by the Codex refresh.
  assert.ok(v.find({ type: 'Badge', text: '需重载插件' }))
  assert.deepEqual(calls.map((input) => [input.source, input.forceRefresh === true]), [
    ['codex', false], ['antigravity', false], ['codex', true]
  ])
  failRefresh = false
  await v.press(codexRefresh)
  assert.equal(v.find({ type: 'Badge', text: '已过期' }), null)
  assert.equal(v.find({ type: 'Callout', text: /仍显示上次结果/ }), null)
  expectClean(v)
})

test('a confirmed empty Antigravity snapshot clears only that source and removed accounts do not return on failure', async () => {
  const initial = quotaFor('antigravity')
  const empty: LocalQuotaResult = { ...initial, observedAt: null, stale: false, issue: null, accounts: [] }
  let snapshot = initial
  const calls: LocalQuotaQuery[] = []
  const v = await show({
    'piTokens.focus': focusFor([]),
    'piTokens.localQuota': (input) => {
      calls.push(input)
      return input.source === 'antigravity' ? snapshot : quotaFor(input.source)
    }
  })
  const codexBar = { type: 'Progress', label: /Codex.*已用 34%/ }
  const snapshotBar = { type: 'Progress', label: /Antigravity.*已用 20%/ }
  const oldPool = { type: 'Text', text: 'Gemini' }
  await v.press(antigravityDetail())
  assert.ok(v.find(codexBar))
  assert.ok(v.find(snapshotBar))
  assert.ok(v.find(oldPool))

  const failed: LocalQuotaResult = { ...empty, stale: true, issue: 'unavailable' }
  for (const ambiguousEmpty of [{ ...empty, stale: true }, { ...empty, observedAt: initial.observedAt }, failed]) {
    snapshot = ambiguousEmpty
    await v.press(antigravityRefresh)
    assert.ok(v.find(snapshotBar))
    assert.ok(v.find({ type: 'Badge', text: '已过期' }))
  }
  snapshot = empty
  await v.press(antigravityRefresh)
  assert.equal(v.find(snapshotBar), null)
  assert.equal(v.find(oldPool), null)
  assert.equal(v.find(antigravityDetail()), null)
  assert.equal(v.find({ type: 'Badge', text: '已过期' }), null)
  assert.ok(v.find(codexBar))

  snapshot = failed
  await v.press(antigravityRefresh)
  assert.equal(v.find(snapshotBar), null)
  assert.equal(v.find({ type: 'Badge', text: '已过期' }), null)
  assert.ok(v.find(codexBar))
  assert.deepEqual(calls, [
    { source: 'codex' }, { source: 'antigravity' },
    ...Array.from({ length: 5 }, () => ({ source: 'antigravity', forceRefresh: true }))
  ])

  snapshot = initial
  await v.press(antigravityRefresh)
  assert.ok(v.find(antigravityDetail()))
  assert.equal(v.find(snapshotBar), null)
  expectClean(v)
})

test('shows a structured Codex cache fallback once and keeps its observation time', async () => {
  const initial = { ...quotaFor('codex'), accounts: [quotaFor('codex').accounts[0]!] }
  const cached: LocalQuotaResult = {
    ...initial, issue: 'unavailable', stale: true,
    accounts: initial.accounts.map((account) => ({ ...account, issue: 'unavailable', stale: true }))
  }
  const v = await show({
    'piTokens.focus': focusFor([]),
    'piTokens.localQuota': ({ source, forceRefresh }) => source === 'codex' ? (forceRefresh ? cached : initial) : quotaEmpty(source)
  }, { plugin: { exactNumbers: true } })
  const summary = () => String(v.find({ type: 'Collapsible', text: /^5小时 已用 34%/ })?.props.description)
  const originalTime = summary()
  await v.press(codexRefresh)
  assert.equal(v.findAll({ type: 'Text', text: /^暂时无法获取 Codex 额度/ }).length, 1)
  assert.ok(v.find({ type: 'Badge', text: '已过期' }))
  assert.ok(v.find({ type: 'Progress', label: /Codex.*已用 34%/ }))
  assert.equal(summary(), `${originalTime} · 数据已过期`)
  expectClean(v)
})

for (const [issue, hasAccount] of [['unsupported', true], ['unsupported', false], ['forbidden', false]] as const) {
  test(`shows unobserved Antigravity ${issue} (${hasAccount ? 'one account' : 'no accounts'}) without a stale badge or snapshot command`, async () => {
    const snapshot: LocalQuotaResult = {
      version: 1, source: 'antigravity', observedAt: null, stale: true, issue,
      accounts: hasAccount ? [{ id: 'synthetic', label: 'account-1', observedAt: null, stale: true, issue, pools: [] }] : []
    }
    const v = await show({
      'piTokens.focus': focusFor([]),
      'piTokens.localQuota': ({ source }) => source === 'antigravity' ? snapshot : quotaEmpty(source)
    })
    const assertUnobserved = () => {
      assert.equal(v.findAll({ type: 'Text', text: issue === 'unsupported'
        ? '当前快照版本或账户类型暂不支持额度解析。' : '当前账户无权限读取 Antigravity 配额。' }).length, 1)
      assert.ok(v.find({ type: 'Badge', text: issue === 'unsupported' ? '不支持' : '无权限' }))
      assert.equal(v.find({ type: 'Badge', text: '已过期' }), null)
      assert.equal(v.find({ type: 'Text', text: /该账户数据已过期/ }), null)
      assert.equal(v.find({ type: 'Code', text: '/antigravity.quota-snapshot' }), null)
      assert.equal(v.find({ type: 'Progress' }), null)
    }
    assertUnobserved()
    await v.press(antigravityRefresh)
    assertUnobserved()
    expectClean(v)
  })
}

test('shows stale Antigravity data and explains how to update the local snapshot', async () => {
  const original = quotaFor('antigravity')
  const snapshot: LocalQuotaResult = {
    ...original, issue: 'unsupported', stale: true,
    accounts: original.accounts.map((account) => ({ ...account, issue: 'unsupported', stale: true }))
  }
  const v = await show({
    'piTokens.focus': focusFor([]),
    'piTokens.localQuota': ({ source }) => source === 'antigravity' ? snapshot : quotaEmpty(source)
  })
  assert.equal(v.findAll({ type: 'Text', text: '当前快照版本或账户类型暂不支持额度解析。' }).length, 1)
  assert.ok(v.find({ type: 'Badge', text: '已过期' }))
  await v.press(antigravityDetail())
  assert.ok(v.find({ type: 'Text', text: /该账户数据已过期/ }))
  assert.ok(v.find({ type: 'Progress', label: /Antigravity.*已用 20%/ }))
  assert.ok(v.find({ type: 'Text', text: /点击右上角刷新，查询本机 Pi Antigravity 已链接账户/ }))
  assert.equal(v.find({ type: 'Code', text: '/antigravity.quota-snapshot' }), null)
  expectClean(v)
})

test('a newer Antigravity account list replaces removed accounts even if the new account has no figures', async () => {
  const initial = quotaFor('antigravity')
  const remaining = { ...initial.accounts[0]!, id: 'different-opaque-id', label: '合成账户 B', displayName: null,
    observedAt: null, stale: true, issue: 'unsupported' as const, pools: [] }
  const next: LocalQuotaResult = { ...initial, issue: 'unsupported', stale: true, observedAt: null, accounts: [remaining] }
  let result = initial
  let transportFailed = false
  const v = await show({
    'piTokens.focus': focusFor([]),
    'piTokens.localQuota': ({ source }) => {
      if (source === 'codex') return quotaFor(source)
      if (transportFailed) throw hostError('unavailable')
      return result
    }
  })
  const oldBar = { type: 'Progress', label: /Antigravity.*已用 20%/ }
  await v.press(antigravityDetail())
  assert.ok(v.find(oldBar))
  transportFailed = true
  await v.press(antigravityRefresh)
  assert.ok(v.find(oldBar))
  assert.ok(v.find({ type: 'Badge', text: '已过期' }))

  transportFailed = false
  result = next
  await v.press(antigravityRefresh)
  assert.equal(v.find(oldBar), null)
  assert.equal(v.find({ type: 'Text', text: 'Gemini' }), null)
  assert.ok(v.find(antigravityDetail('合成账户 B')))
  assert.equal(v.find(antigravityDetail(antigravityFixtureName, true)), null)
  assert.ok(v.find({ type: 'Badge', text: '不支持' }))
  transportFailed = true
  await v.press(antigravityRefresh)
  assert.equal(v.find(oldBar), null)
  assert.ok(v.find({ type: 'Progress', label: /Codex.*已用 34%/ }))
  expectClean(v)
})

for (const issue of ['unavailable', 'auth_required', 'expired'] as const) {
  test(`a structured Codex ${issue} failure without accounts does not restore figures from the previous login or proxy policy`, async () => {
    const v = await show({
      'piTokens.focus': focusFor([]),
      'piTokens.localQuota': ({ source, forceRefresh }) => source === 'codex' && forceRefresh
        ? { version: 1, source, observedAt: null, stale: true, issue, accounts: [] }
        : quotaFor(source)
    })
    const codexBar = { type: 'Progress', label: /Codex.*已用 34%/ }
    assert.ok(v.find(codexBar))
    await v.press(antigravityDetail())
    await v.press(codexRefresh)
    assert.equal(v.find(codexBar), null)
    assert.equal(v.find({ text: /工作账户（合成）/ }), null)
    assert.ok(v.find({ type: 'Progress', label: /Antigravity.*已用 20%/ }))
    expectClean(v)
  })
}

test('uses the fresh worker account in the summary and does not repopulate a failed Codex account', async () => {
  const initial = quotaFor('codex')
  const primary = initial.accounts[0]!
  const other = { ...initial.accounts[1]!, issue: null, stale: false, pools: [{
    ...primary.pools[0]!, windows: [{ durationMins: 300, usedPercent: 8, remainingPercent: 92, resetsAt: null }]
  }] }
  const newer = quotaObservedAt + 1000
  const v = await show({
    'piTokens.focus': focusFor([]),
    'piTokens.localQuota': (input) => input.source === 'antigravity' ? quotaEmpty(input.source) : input.forceRefresh
      ? { ...initial, observedAt: newer, accounts: [
          { ...primary, observedAt: null, issue: 'expired', pools: [] },
          { ...other, observedAt: newer }
        ] }
      : { ...initial, accounts: [primary, other] }
  }, { plugin: { exactNumbers: true } })
  const account = () => v.find({ type: 'Collapsible', text: /^工作账户（合成）/ })
  await v.press(codexRefresh)
  assert.match(account()?.text ?? '', /登录过期/)
  assert.match(String(account()?.props.description), /暂无观测时间/)
  assert.ok(v.find({ type: 'Collapsible', text: /^5小时 已用 8%/ }))
  assert.ok(v.find({ type: 'Badge', text: '部分异常' }))
  assert.ok(v.find({ type: 'Progress', label: /Codex 账户 2.*已用 8%/ }))
  assert.equal(v.find({ type: 'Progress', label: /Codex 工作账户/ }), null)
  expectClean(v)
})

test('Antigravity prioritizes a fresh account and labels worker-supplied stale figures when no fresh figures remain', async () => {
  const initial = quotaFor('antigravity')
  const account = { ...initial.accounts[0]!, displayName: '历史账户', stale: true }
  const fresh = { ...account, id: 'new-account', displayName: '新鲜账户', stale: false, observedAt: quotaObservedAt,
    pools: [{ ...account.pools[0]!, windows: [{ durationMins: 300, usedPercent: 8, remainingPercent: 92, resetsAt: null }] }] }
  let result = { ...initial, observedAt: quotaObservedAt, accounts: [account, fresh] }
  const v = await show({
    'piTokens.focus': focusFor([]),
    'piTokens.localQuota': ({ source }) => source === 'antigravity' ? result : quotaEmpty(source)
  })
  const summary = () => String(v.find(quotaSection)?.props.description)
  assert.ok(v.find({ type: 'Text', text: 'Gemini: 5h 8% · 7d —' }))
  await v.toggle(quotaSection)
  assert.match(summary(), /Antigravity 5小时 已用 8%/)
  await v.toggle(quotaSection)
  await v.press(antigravityDetail('新鲜账户'))
  assert.ok(v.find({ type: 'Progress', label: /Antigravity 新鲜账户.*已用 8%/ }))
  result = { ...result, accounts: [account, { ...fresh, pools: [] }] }
  await v.press(antigravityRefresh)
  assert.ok(v.find(antigravityDetail('新鲜账户', true)))
  await v.toggle(quotaSection)
  assert.match(summary(), /Antigravity 当前周期 已用 20%（该账户数据已过期）/)
  await v.toggle(quotaSection)
  await v.press(antigravityDetail('历史账户'))
  assert.ok(v.find({ type: 'Progress', label: /Antigravity 历史账户.*已用 20%/ }))
  expectClean(v)
})

test('session and same-device focus changes never refetch quota, and a device change resets both cards', async () => {
  const local: LocalQuotaQuery[] = []
  const paired: PairedLocalQuotaQuery[] = []
  let focus: FocusState = focusFor([sessionAlpha])
  const v = await show({
    'piTokens.focus': () => focus,
    'piTokens.localQuota': (input) => { local.push(input); return quotaFor(input.source) },
    'piTokens.pairedLocalQuota': (input) => {
      paired.push(input)
      const base = quotaFor(input.source)
      return { ...base, accounts: base.accounts.map((account) => ({
        ...account, pools: account.pools.map((pool) => ({
          ...pool, windows: pool.windows.map((window) => ({ ...window, usedPercent: 12, remainingPercent: 88 }))
        }))
      })) }
    }
  })
  await v.emit('workspace.changed', workspace('ws-a'))
  assert.ok(v.find({ text: /已用 34%/ }))
  // Another session on the same device: no read, no cleared card.
  focus = focusFor([sessionAlpha, sessionBeta])
  await v.emit('agent.status.changed', agentStatus())
  await settleEvents(v)
  assert.ok(v.find({ type: 'ListItem', label: sessionBeta.title }))
  assert.ok(v.find({ text: /已用 34%/ }))
  assert.deepEqual(local.map((input) => input.source), ['codex', 'antigravity'])
  assert.equal(paired.length, 0)
  // Another device: its own figures replace this device's, and this device is not read instead.
  focus = focusFor([], remoteWorkspace)
  await v.emit('workspace.changed', workspace(remoteWorkspace.workspaceId, remoteWorkspace.workspaceName))
  await settleEvents(v)
  assert.equal(v.find({ text: /已用 34%/ }), null)
  assert.ok(v.find({ text: /已用 12%/ }))
  assert.deepEqual(paired.map((input) => [input.source, input.workspaceId, input.environmentId, input.forceRefresh]),
    [['codex', remoteWorkspace.workspaceId, remoteWorkspace.environmentId, undefined],
      ['antigravity', remoteWorkspace.workspaceId, remoteWorkspace.environmentId, undefined]])
  assert.equal(local.length, 2)
  expectClean(v)
})

test('never draws a reply from the previous device after the panel moved on', async () => {
  const device = { environmentId: 'paired-other', hostName: 'gpu-server', workspaceId: 'ws-other', workspaceName: '第二台配对设备' }
  const held = new Map<string, (value: LocalQuotaResult) => void>()
  const codexFigures = (used: number): LocalQuotaResult => {
    const base = quotaFor('codex')
    return { ...base, accounts: base.accounts.map((account) => ({
      ...account, pools: account.pools.map((pool) => ({
        ...pool, windows: pool.windows.map((window) => ({ ...window, usedPercent: used, remainingPercent: 100 - used }))
      }))
    })) }
  }
  let focus: FocusState = focusFor([], remoteWorkspace)
  const frames: string[] = []
  const v = await show({
    'piTokens.focus': () => focus,
    'piTokens.pairedLocalQuota': (input) => {
      if (input.source === 'antigravity') return quotaFor('antigravity')
      // Only the later reads are held: the first one settles so the panel mounts.
      if (input.environmentId === remoteWorkspace.environmentId && input.forceRefresh !== true) return codexFigures(34)
      const key = `${input.environmentId}:${input.forceRefresh === true ? 'refresh' : 'read'}`
      return new Promise<LocalQuotaResult>((resolve) => held.set(key, resolve))
    }
  }, undefined, undefined, {
    ...panel,
    default: () => {
      const node = panel.default()
      frames.push(JSON.stringify(node))
      return node
    }
  })
  // A slow explicit refresh for device A stays in flight while the panel moves to device B.
  const pressing = v.press(codexRefresh)
  await waitFor(() => held.has(`${remoteWorkspace.environmentId}:refresh`), 'the refresh is in flight')
  focus = focusFor([], device)
  const leaving = v.emit('workspace.changed', workspace(device.workspaceId, device.workspaceName))
  await waitFor(() => held.has(`${device.environmentId}:read`), 'the new device is read')
  // The abandoned reply arrives after the panel has already switched devices.
  held.get(`${remoteWorkspace.environmentId}:refresh`)!(codexFigures(34))
  await new Promise((resolve) => setTimeout(resolve, 150))
  // A frame drawn now must still wait for the new device, never show the old one's figures.
  const waiting = JSON.stringify(panel.default())
  assert.ok(!waiting.includes('已用 34%'), 'the old device answer is dropped')
  assert.ok(waiting.includes('加载 Codex 额度'), 'the new device read is still pending')
  held.get(`${device.environmentId}:read`)!(codexFigures(12))
  await pressing
  await leaving
  await v.settled()
  assert.equal(v.find({ text: /已用 34%/ }), null)
  assert.ok(v.find({ text: /已用 12%/ }))
  assert.ok(v.find({ type: 'Badge', text: 'gpu-server' }))
  expectClean(v)
})

test('groups first- and third-party pools only when the source separates them, and draws a shared pool once', async () => {
  const v = await show({
    'piTokens.focus': focusFor([]),
    'piTokens.localQuota': ({ source }) => quotaFor(source)
  })
  await v.press(antigravityDetail())
  assert.ok(v.find({ type: 'Text', text: '第一方模型' }))
  assert.ok(v.find({ type: 'Text', text: '第三方模型' }))
  assert.equal(v.find({ type: 'Text', text: '未标注归属' }), null)
  assert.equal(v.findAll({ type: 'Text', text: 'Gemini' }).length, 1)
  assert.equal(v.findAll({ type: 'Text', text: 'Claude/GPT' }).length, 1)
  assert.equal(v.find({ type: 'Text', text: /共享池 \d|池 \d/ }), null)
  assert.ok(v.find({ type: 'Text', text: '当前周期' }))
  // Codex reports only unlabelled pools, so it gets no group titles at all.
  assert.equal(v.findAll({ type: 'Text', text: '第一方模型' }).length, 1)
  expectClean(v)

  const duplicated: LocalQuotaResult = {
    version: 1, source: 'codex', observedAt: quotaObservedAt, stale: false, issue: null,
    accounts: [{
      id: 'acct-dup', label: '合成账户', observedAt: quotaObservedAt, stale: false, issue: null,
      pools: [
        { id: 'rate', label: '速率池', origin: null, windows: [{ durationMins: 300, usedPercent: 34, remainingPercent: 66, resetsAt: null }] },
        { id: 'rate', label: '速率池', origin: null, windows: [{ durationMins: 300, usedPercent: 34, remainingPercent: 66, resetsAt: null }] }
      ]
    }]
  }
  await view?.unmount()
  view = undefined
  const second = await show({
    'piTokens.focus': focusFor([]),
    'piTokens.localQuota': ({ source }) => source === 'codex' ? duplicated : quotaEmpty('antigravity')
  })
  assert.equal(second.findAll({ type: 'Text', text: '已用 34%' }).length, 1)
  assert.equal(second.findAll({ type: 'Progress' }).filter((bar) => String(bar.props.label).startsWith('Codex')).length, 1)
  expectClean(second)
})

test('explains the missing Antigravity snapshot and requests a fresh query on click', async () => {
  const calls: LocalQuotaQuery[] = []
  let missing = true
  const v = await show({
    'piTokens.focus': focusFor([]),
    'piTokens.localQuota': (input) => {
      calls.push(input)
      if (input.source === 'antigravity' && missing) {
        return { version: 1, source: 'antigravity', observedAt: null, stale: false, issue: 'snapshot_missing', accounts: [] }
      }
      return quotaFor(input.source)
    }
  })
  assert.ok(v.find({ type: 'Badge', text: '无快照' }))
  assert.ok(v.find({ type: 'Text', text: /点击右上角刷新，查询本机 Pi Antigravity 已链接账户/ }))
  assert.equal(v.find({ type: 'Code', text: '/antigravity.quota-snapshot' }), null)
  assert.ok(v.find({ text: /无可用数据（不计为 0%）/ }))
  assert.equal(v.findAll({ type: 'Progress' }).filter((bar) => String(bar.props.label).startsWith('Antigravity')).length, 0)
  missing = false
  await v.press(antigravityRefresh)
  assert.ok(v.find({ type: 'Text', text: 'Claude/GPT: 5h 55% · 7d 12%' }))
  assert.equal(v.find({ type: 'Text', text: /点击右上角刷新，查询本机 Pi Antigravity 已链接账户/ }), null)
  assert.deepEqual(calls.map((input) => [input.source, input.forceRefresh === true]), [
    ['codex', false], ['antigravity', false], ['antigravity', true]
  ])
  expectClean(v)
})

test('labels each source skeleton while its own first read is still pending', async () => {
  const codex = deferred<LocalQuotaResult>()
  const antigravity = deferred<LocalQuotaResult>()
  // Mount waits for all host work. Observe frames before it settles, and release
  // both mock reads even if an assertion fails.
  let frame = ''
  const mounted = show({
    'piTokens.focus': focusFor([sessionAlpha]),
    'piTokens.localQuota': ({ source }) => source === 'codex' ? codex.promise : antigravity.promise
  }, undefined, undefined, {
    ...panel,
    default: () => {
      const node = panel.default()
      frame = JSON.stringify(node)
      return node
    }
  })
  try {
    await waitFor(() => frame.includes('加载 Codex 额度') && frame.includes('加载 Antigravity 快照'), 'both first reads start')
    codex.resolve(quotaFor('codex'))
    // The mock scheduler is blocked in host.idle(); read a fresh component frame
    // directly to observe state before it flushes the queued render.
    const snapshot = () => JSON.stringify(panel.default())
    await waitFor(() => snapshot().includes('已用 34%'), 'Codex ready before Antigravity completes')
    assert.ok(snapshot().includes('加载 Antigravity 快照'))
    assert.ok(!snapshot().includes('加载 Codex 额度'))
  } finally {
    codex.resolve(quotaFor('codex'))
    antigravity.resolve(quotaFor('antigravity'))
    await mounted
  }
  const v = await mounted
  assert.equal(v.find({ type: 'Skeleton', label: '加载 Antigravity 快照' }), null)
  assert.ok(v.find({ type: 'Text', text: 'Claude/GPT: 5h 55% · 7d 12%' }))
  expectClean(v)
})

test('exact mode works from local quota alone and refines its percentages and timestamps', async () => {
  const codex: LocalQuotaResult = {
    version: 1, source: 'codex', observedAt: quotaObservedAt, stale: false, issue: null,
    accounts: [{
      id: 'acct-exact', label: '合成账户', observedAt: quotaObservedAt, stale: false, issue: null,
      pools: [{
        id: 'exact-pool', label: '速率池', origin: null,
        windows: [{ durationMins: 90, usedPercent: 34.06, remainingPercent: 65.94, resetsAt: quotaObservedAt + 3_600_000 }]
      }]
    }]
  }
  const v = await show({
    'piTokens.focus': focusFor([]),
    'piTokens.localQuota': ({ source }) => source === 'codex' ? codex : quotaEmpty('antigravity')
  })
  assert.equal(v.find({ type: 'Heading' }), null)
  assert.equal(v.find({ type: 'Button', text: '精确' })?.disabled, false)
  assert.ok(v.find({ type: 'Text', text: '已用 34.1%' }))
  assert.ok(v.find({ type: 'Text', text: '1小时30分' }))
  const subline = () => String(v.find({ type: 'Collapsible', text: /^1小时30分/ })?.props.description)
  assert.match(subline(), /^数据于 [^·]+ · 合成账户$/)
  await v.press({ text: '精确' })
  assert.ok(v.find({ type: 'Text', text: '已用 34.06%' }))
  await v.toggle(remainingToggle)
  assert.ok(v.find({ type: 'Text', text: '剩余 65.94%' }))
  assert.match(subline(), /\d{4}-\d{2}-\d{2} \d{2}:\d{2}/)
  expectClean(v)
})

test('fits large quota payloads in the dark panel without expanding Antigravity by default', async () => {
  const largeQuota = (source: LocalQuotaQuery['source']): LocalQuotaResult => ({
    ...quotaFor(source),
    accounts: Array.from({ length: 12 }, (_, i) => ({
      id: `acct-${i}`, label: null, observedAt: quotaObservedAt, stale: false, issue: null,
      pools: Array.from({ length: 8 }, (_, j) => ({
        id: `pool-${j}`, label: `合成额度池 ${j}`, origin: j % 2 ? 'first_party' : 'third_party',
        windows: Array.from({ length: 8 }, (_, k) => ({ durationMins: k + 1, usedPercent: 34, remainingPercent: 66, resetsAt: null }))
      }))
    }))
  })
  view = await mount(panel, {
    theme: 'dark',
    host: mockHost({
      capabilities: ['workspace:read', 'agent:read'],
      requests: {
        'piTokens.focus': focusFor([]),
        'piTokens.localQuota': ({ source }) => largeQuota(source)
      }
    })
  })
  assert.ok(view.find(quotaSection))
  assert.equal(view.findAll({ type: 'Progress' }).length, 64)
  const more = view.findAll({ text: '展开其余 8 个账户' })[0]!
  await view.press(more)
  await view.toggle({ type: 'Collapsible', text: /^账户 12\b/ })
  assert.ok(view.find({ type: 'Progress', label: /Codex 账户 12/ }))
  assert.equal(view.findAll({ type: 'Progress' }).length, 64)
  await view.press(antigravityDetail('账户 1'))
  assert.equal(view.findAll({ type: 'Progress' }).length, 128)
  assert.ok(nodeCount(view.tree()) < 2200)
  expectClean(view)
})

// ---- Antigravity account switch (front-end only) ----

const switchButton = { type: 'Button', text: '切换' }
const switchPending = { type: 'Button', text: '切换中…' }
const activeHeader = (name: string) => ({ type: 'Text', text: `当前账户 ${name}` })

test('refresh shows a rejected active login without removing the locally saved account', async () => {
  const initial = antigravityActiveAccounts()
  const revoked: LocalQuotaResult = { ...initial, accounts: initial.accounts.map((account) =>
    account.active ? { ...account, issue: 'auth_required', stale: true } : account) }
  const v = await show({
    'piTokens.focus': focusFor([]),
    'piTokens.localQuota': ({ source, forceRefresh }) => source === 'antigravity' ? (forceRefresh ? revoked : initial) : quotaEmpty(source),
  })
  assert.equal(v.find({ type: 'Badge', text: '登录已失效' }), null)
  await v.press(antigravityRefresh)
  assert.ok(v.find(activeHeader('合成当前账户')))
  assert.ok(v.find({ type: 'Badge', text: '登录已失效' }))
  assert.ok(v.find(antigravityDetail('合成备用账户')))
})

/** Both texts are drawn inside one Row, so the account name shares the source's title line. */
function sameRow(tree: TreeSnapshot | string | null, first: string, second: string): boolean {
  return Boolean(findTree(tree, (node) => node.type === 'Row'
    && Boolean(findTree(node, (child) => child.type === 'Text' && String(child.children?.[0] ?? '') === first))
    && Boolean(findTree(node, (child) => child.type === 'Text' && String(child.children?.[0] ?? '').startsWith(second)))))
}

/** The row that draws the account name also carries its switch action, so both stay one line. */
function accountSwitchRow(card: TreeSnapshot | undefined, name: string): boolean {
  const row = findTree(card ?? null, (node) => node.type === 'Row'
    && Boolean(findTree(node, (child) => child.type === 'Text' && String(child.children?.[0] ?? '') === name)))
  return Boolean(findTree(row ?? null, (child) => child.type === 'Button' && String(child.children?.[0] ?? '') === '切换'))
}

test('names the verified active Antigravity account on the title line and offers a switch only on inactive rows', async () => {
  const snapshot = antigravityActiveAccounts()
  const switches: unknown[] = []
  const v = await show({
    'piTokens.focus': focusFor([]),
    'piTokens.localQuota': ({ source }) => source === 'antigravity' ? snapshot : quotaEmpty(source),
    'piTokens.switchAntigravityAccount': (input) => { switches.push(input); return antigravitySwitched(snapshot, input.accountId) }
  })
  const card = () => findTree(v.tree(), (node) => node.key === 'quota:antigravity')
  // The account sits on the source's own title line, beside the name and the refresh control.
  assert.ok(v.find(activeHeader('合成当前账户')))
  assert.ok(sameRow(v.tree(), 'Antigravity', '当前账户 合成当前账户'))
  assert.ok(v.find(antigravityRefresh))
  assert.equal(v.find(activeHeader('合成备用账户')), null)
  assert.equal(v.find({ type: 'Text', text: '当前账户未确认' }), null)
  // Only verified inactive accounts offer a switch; the current and the unconfirmed one never do.
  assert.equal(accountSwitchRow(card(), '合成当前账户'), false)
  assert.equal(accountSwitchRow(card(), '合成备用账户'), true)
  assert.equal(accountSwitchRow(card(), '合成第三个账户'), true)
  assert.equal(accountSwitchRow(card(), '账户 4'), false)
  assert.equal(v.findAll(switchButton).length, 2)
  assert.ok(v.findAll({ type: 'Button', text: '切换' }).every((button) => !button.disabled))
  // Expanding a row and refreshing never activate an account.
  await v.press(antigravityDetail('合成当前账户'))
  await v.press(antigravityRefresh)
  assert.ok(v.find(activeHeader('合成当前账户')))
  assert.deepEqual(switches, [])
  expectClean(v)
})

test('switches only on an explicit press with the opaque id, waits while pending, and applies the confirmed answer', async () => {
  const snapshot = antigravityActiveAccounts()
  const answer = deferred<LocalQuotaResult>()
  const asked: { accountId: string }[] = []
  const quotaCalls: LocalQuotaQuery[] = []
  const v = await show({
    'piTokens.focus': focusFor([]),
    'piTokens.localQuota': (input) => {
      quotaCalls.push(input)
      return input.source === 'antigravity' ? snapshot : quotaFor('codex')
    },
    'piTokens.switchAntigravityAccount': (input) => { asked.push(input); return answer.promise }
  })
  const codexSubline = () => String(v.find({ type: 'Collapsible', text: /^5小时 已用 34%/ })?.props.description)
  const before = codexSubline()
  assert.deepEqual(asked, [])
  assert.deepEqual(quotaCalls, [{ source: 'codex' }, { source: 'antigravity' }])
  const pressing = v.press({ testId: 'switch:acct-idle-opaque' })
  // The worker receives the opaque id, and nothing else.
  await waitFor(() => v.find(switchPending), 'the pressed row waits in a pending state')
  assert.deepEqual(asked, [{ accountId: 'acct-idle-opaque' }])
  assert.ok(v.findAll(switchButton).every((button) => button.disabled))
  // The shown account changes only with the confirmed response.
  assert.ok(v.find(activeHeader('合成当前账户')))
  answer.resolve(antigravitySwitched(snapshot, 'acct-idle-opaque'))
  await pressing
  assert.ok(v.find(activeHeader('合成备用账户')))
  assert.equal(v.find(activeHeader('合成当前账户')), null)
  assert.equal(v.find(switchPending), null)
  const card = () => findTree(v.tree(), (node) => node.key === 'quota:antigravity')
  assert.equal(accountSwitchRow(card(), '合成当前账户'), true)
  assert.equal(accountSwitchRow(card(), '合成备用账户'), false)
  // The confirmed answer replaced every account's verified flag, so all three non-current rows switch.
  assert.equal(v.findAll(switchButton).length, 3)
  assert.ok(v.findAll(switchButton).every((button) => !button.disabled))
  // One switch request, no extra local reads, and Codex is untouched.
  assert.deepEqual(asked, [{ accountId: 'acct-idle-opaque' }])
  assert.deepEqual(quotaCalls, [{ source: 'codex' }, { source: 'antigravity' }])
  assert.equal(codexSubline(), before)
  expectClean(v)
})

test('a failed switch keeps the shown account and figures, shows a fixed message and hides the raw error', async () => {
  const snapshot = antigravityActiveAccounts()
  const v = await show({
    'piTokens.focus': focusFor([]),
    'piTokens.localQuota': ({ source }) => source === 'antigravity' ? snapshot : quotaEmpty(source),
    'piTokens.switchAntigravityAccount': ({ accountId }) => {
      throw hostError('unavailable', `合成切换失败 ${accountId}`)
    }
  })
  await v.press({ testId: 'switch:acct-idle-opaque' })
  assert.ok(v.find({ type: 'Text', text: /^切换未完成，仍显示原账户与上次结果。/ }))
  assert.equal(v.find({ text: /合成切换失败/ }), null)
  assert.equal(v.find({ text: /acct-idle-opaque/ }), null)
  assert.ok(v.find(activeHeader('合成当前账户')))
  assert.equal(v.find(activeHeader('合成备用账户')), null)
  assert.ok(v.find({ type: 'Text', text: 'Claude/GPT: 5h 55% · 7d 12%' }))
  // The failed attempt is over: every switch can be pressed again.
  assert.equal(v.find(switchPending), null)
  assert.ok(v.findAll(switchButton).every((button) => !button.disabled))
  assert.equal(v.findAll(switchButton).length, 2)
  expectClean(v)
})

test('a refresh that answers after a switch cannot restore the previous active account', async () => {
  const snapshot = antigravityActiveAccounts()
  const late = deferred<LocalQuotaResult>()
  let refreshes = 0
  const v = await show({
    'piTokens.focus': focusFor([]),
    'piTokens.localQuota': ({ source, forceRefresh }) => {
      if (source === 'codex') return quotaEmpty(source)
      if (forceRefresh) { refreshes += 1; return late.promise }
      return snapshot
    },
    'piTokens.switchAntigravityAccount': ({ accountId }) => antigravitySwitched(snapshot, accountId)
  })
  const refreshing = v.press(antigravityRefresh)
  await waitFor(() => refreshes, 'the refresh reaches the worker')
  // The switch answers first; this read was started before it and is still waiting.
  const switching = v.press({ testId: 'switch:acct-idle-opaque' })
  await waitFor(() => v.find(activeHeader('合成备用账户')), 'the confirmed answer is drawn')
  late.resolve(snapshot)
  await Promise.all([refreshing, switching])
  assert.ok(v.find(activeHeader('合成备用账户')))
  assert.equal(v.find(activeHeader('合成当前账户')), null)
  assert.ok(v.find({ testId: 'switch:acct-current-opaque' }))
  assert.equal(v.find({ testId: 'switch:acct-idle-opaque' }), null)
  expectClean(v)
})
