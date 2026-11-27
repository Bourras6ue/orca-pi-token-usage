import { afterEach, assert, hostError, mockHost, mount, test, type MockRequests, type MountOptions, type TestPanel, type TreeSnapshot } from 'orca/testing'
import type { ContentResponse, FocusIssueCode, FocusQuery, FocusState, Report, RequestPage, UsageQuery } from './protocol'
import {
  contentFor, decoyText, focusFor, localWorkspace, remoteUnavailable, remoteWorkspace, reportFor, requestOriginal, requestsFor,
  sessionAlpha, sessionBeta, sessionGamma, snapshotFor, turn3, turnOriginal
} from './frontend/fixtures'
import * as panel from './panel'

let view: TestPanel | undefined

afterEach(async () => {
  await view?.unmount()
  view = undefined
})

async function show(requests: MockRequests = {}, persisted?: MountOptions['persisted']): Promise<TestPanel> {
  view = await mount(panel, {
    host: mockHost({
      capabilities: ['workspace:read', 'agent:read'],
      requests: {
        'piTokens.focus': focusFor([sessionAlpha]),
        'piTokens.report': ({ sessionId, offset }) => reportFor(sessionId, offset),
        'piTokens.requests': ({ turnId, offset, sessionId }) => requestsFor(turnId, offset, sessionId),
        'piTokens.content': ({ turnId, requestId, sessionId }) => ({ ...contentFor(turnId, requestId, sessionId), reply: decoyText }),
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

const turnButton = { testId: `requests:${turn3.id}` }
const turnContent = { type: 'Button', testId: 'content:turn' }
const requestContent = { type: 'Button', testId: 'content:request' }
const refresh = { label: '刷新用量' }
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
  assert.doesNotMatch(items[2]?.text ?? '', /\d+ 轮/)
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
