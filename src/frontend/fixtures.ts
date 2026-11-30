import { protocolVersion, type ContentResponse, type FocusAgent, type FocusIssue, type FocusState, type LocalQuotaResult, type LocalQuotaSource, type Report, type RequestPage, type Session, type Turn, type UsageRequest } from '../protocol'

/** Extra untyped fields must not reach the panel, even in an expanded card. */
export const decoyText = 'UNRECOGNIZED_FIELD_DO_NOT_SHOW'
export const turnOriginal = '这是用户的合成完整提问。\n第二行保持原样。'
export const requestOriginal = '这是助手的合成完整答复。\n这里没有真实记录。'

export function snapshotFor(sessionId: string): string {
  return `snap-${sessionId}`
}

const at = Date.UTC(2026, 10, 26, 8, 30, 0)
export const localWorkspace = { environmentId: null, hostName: '本机', workspaceId: 'ws-a', workspaceName: '侧栏测试工作区' }
export const remoteWorkspace = { environmentId: 'paired-fixture', hostName: 'workstation', workspaceId: 'ws-remote', workspaceName: '远端测试工作区' }

export const sessionAlpha: Session = { id: 'sess-alpha', title: '修侧栏用量', lastPrompt: '保留当前展开的原文', turnCount: 3, cwd: '/fixture/project', updatedAt: at }
export const sessionBeta: Session = { id: 'sess-beta', title: '另一段会话', lastPrompt: null, turnCount: 1, cwd: '/fixture/other', updatedAt: null }
export const sessionGamma: Session = { id: 'sess-gamma', title: '第三条会话', lastPrompt: null, turnCount: null, cwd: '/fixture/gamma', updatedAt: at - 172_800_000 }

export function focusFor(sessions: Session[], workspace: Pick<FocusState, 'environmentId' | 'hostName' | 'workspaceId' | 'workspaceName'> = localWorkspace): FocusState {
  const states: FocusAgent['state'][] = ['working', 'waiting', 'blocked', 'done']
  return {
    version: protocolVersion,
    ...workspace,
    kind: sessions.length === 0 ? 'none' : sessions.length === 1 ? 'single' : 'multiple',
    activeSessions: sessions.map(({ id, title, lastPrompt, turnCount, updatedAt }, index) => ({
      sessionId: id, title, lastPrompt, turnCount, updatedAt, state: states[index % states.length]!, stateStartedAt: at - 60_000
    })),
    issue: null
  }
}

export function remoteUnavailable(issue: FocusIssue | null = { code: 'remote_offline', message: '合成连接错误' }): FocusState {
  return { ...focusFor([], remoteWorkspace), kind: 'remote_unavailable', issue }
}

const noContent = { promptPreview: null, answerPreview: null, hasContent: false }

export const turn3: Turn = {
  id: 'turn-3', number: 3, at, requestCount: 3, measuredRequests: 1,
  usage: { input: 50000, output: 30000, cacheRead: 0, cacheWrite: 100, total: 80100, cost: 0.5 },
  promptPreview: '这是合成提问预览', answerPreview: '这是合成回答预览', hasContent: true
}
const turn2: Turn = {
  ...noContent, id: 'turn-2', number: 2, at: at - 60_000, requestCount: 1, measuredRequests: 0,
  usage: { input: null, output: 0, cacheRead: null, cacheWrite: null, total: null, cost: null }
}
const turn1: Turn = {
  ...noContent, id: 'turn-1', number: 1, at: at - 120_000, requestCount: 1, measuredRequests: 1,
  usage: { input: 800, output: 100, cacheRead: 0, cacheWrite: 0, total: 900, cost: 0.02 }
}
const turn0: Turn = {
  ...noContent, id: 'turn-0', number: 0, at: at - 180_000, requestCount: 1, measuredRequests: 1,
  usage: { input: 40, output: 10, cacheRead: 0, cacheWrite: 0, total: 50, cost: 0.001 }
}

const requestA: UsageRequest = {
  id: 'req-a', at: at - 1000, provider: 'anthropic', model: 'claude-sonnet', stopReason: 'toolUse', durationMs: 1500,
  usage: { input: 40000, output: 10000, cacheRead: 0, cacheWrite: 100, total: 50100, cost: 0.4 },
  outputPreview: '单次合成输出预览', toolCalls: ['read', 'read', 'grep', 'find', 'edit', 'write'], hasContent: true
}
const requestB: UsageRequest = {
  id: 'req-b', at: null, provider: null, model: null, stopReason: null, durationMs: 0,
  usage: { input: 0, output: null, cacheRead: null, cacheWrite: null, total: null, cost: 0 },
  outputPreview: null, toolCalls: [], hasContent: false
}
const requestC: UsageRequest = {
  id: 'req-c', at: at + 1000, provider: 'openai', model: 'gpt-5', stopReason: 'length', durationMs: 20,
  usage: { input: 10, output: 10, cacheRead: 0, cacheWrite: 0, total: 20, cost: 0.000001 },
  outputPreview: '第二页合成输出', toolCalls: [], hasContent: false
}

/** Newest page first. `offset` skips that many newest turns; requests stay chronological. */
export function reportFor(sessionId: string, offset = 0): Report {
  const base: Pick<Report, 'version' | 'sessionId' | 'snapshot'> =
    { version: protocolVersion, sessionId, snapshot: snapshotFor(sessionId) }
  if (sessionId === sessionAlpha.id) {
    return {
      ...base,
      usage: { input: 100000, output: 20000, cacheRead: 0, cacheWrite: null, total: 120000, cost: 1.25 },
      requestCount: 5, measuredRequests: 3, turnCount: 3,
      models: [
        { key: 'anthropic/claude-sonnet', provider: 'anthropic', model: 'claude-sonnet',
          usage: { input: 100000, output: 20000, cacheRead: 0, cacheWrite: null, total: 120000, cost: 1.25 },
          requestCount: 3, measuredRequests: 3 },
        { key: 'unknown', provider: null, model: null,
          usage: { input: null, output: 0, cacheRead: null, cacheWrite: null, total: null, cost: null },
          requestCount: 2, measuredRequests: 0 }
      ],
      turns: offset ? [turn1, turn0] : [turn3, turn2], hasOlder: offset === 0, partial: true
    }
  }
  const total = sessionId === sessionBeta.id ? 222222 : sessionId === sessionGamma.id ? 333333 : 1
  const usage = { input: total, output: 0, cacheRead: 0, cacheWrite: 0, total, cost: 0.01 }
  return {
    ...base, usage, requestCount: 1, measuredRequests: 1, turnCount: 1,
    models: [{ key: 'openai/gpt-5', provider: 'openai', model: 'gpt-5', usage, requestCount: 1, measuredRequests: 1 }],
    turns: [{ ...noContent, id: `${sessionId}-turn`, number: 1, at, requestCount: 1, measuredRequests: 1, usage }],
    hasOlder: false, partial: false
  }
}

export function requestsFor(turnId: string, offset = 0, sessionId = sessionAlpha.id): RequestPage {
  const page: Pick<RequestPage, 'version' | 'sessionId' | 'turnId' | 'snapshot'> =
    { version: protocolVersion, sessionId, turnId, snapshot: snapshotFor(sessionId) }
  if (turnId === turn3.id) {
    if (offset > 0) return { ...page, requests: [requestC], hasMore: false }
    return { ...page, requests: [requestA, requestB], hasMore: true }
  }
  if (turnId === turn2.id) {
    return { ...page, requests: [{ ...requestB, id: 'req-turn-2', model: 'missing-model', durationMs: null, usage: turn2.usage }], hasMore: false }
  }
  return { ...page, requests: [], hasMore: false }
}

/** Local quota fixtures: synthetic accounts only, with an opaque id and a safe alias. */
export const quotaObservedAt = at

export function quotaEmpty(source: LocalQuotaSource): LocalQuotaResult {
  return { version: 1, source, observedAt: at, stale: false, issue: null, accounts: [] }
}

/** Codex answers for two accounts, one of them expired; Antigravity separates first- and third-party pools. */
export function quotaFor(source: LocalQuotaSource): LocalQuotaResult {
  if (source === 'codex') {
    return {
      version: 1, source, observedAt: at, stale: false, issue: null,
      accounts: [
        {
          id: 'acct-work', label: '工作账户（合成）', observedAt: at, stale: false, issue: null,
          pools: [{
            id: 'codex-rate', label: '速率池', origin: null,
            windows: [
              { durationMins: 300, usedPercent: 34, remainingPercent: 66, resetsAt: at + 3_600_000 },
              { durationMins: 10080, usedPercent: 82, remainingPercent: 18, resetsAt: at + 4 * 86_400_000 }
            ]
          }]
        },
        { id: 'acct-backup', label: null, observedAt: at - 3_600_000, stale: true, issue: 'expired', pools: [] }
      ]
    }
  }
  return {
    version: 1, source, observedAt: at - 600_000, stale: false, issue: null,
    accounts: [{
      id: 'acct-gemini', label: null, displayName: '合成 Antigravity 账户', observedAt: at - 600_000, stale: false, issue: null,
      pools: [
        { id: 'gemini-pool', label: 'Gemini 共享额度池', origin: 'first_party', windows: [{ durationMins: null, usedPercent: 20, remainingPercent: 80, resetsAt: null }] },
        { id: 'claude-pool', label: 'Claude 共享额度池', origin: 'third_party', windows: [
          { durationMins: 300, usedPercent: 55, remainingPercent: 45, resetsAt: null },
          { durationMins: 10080, usedPercent: 12, remainingPercent: 88, resetsAt: null }
        ] }
      ]
    }]
  }
}

export function antigravityThreeAccounts(): LocalQuotaResult {
  const result = quotaFor('antigravity')
  const account = result.accounts[0]!
  const gemini = account.pools[0]!
  const claude = account.pools[1]!
  return {
    ...result,
    accounts: [
      { ...account, label: '合成别名 A', displayName: '  合成\n显示\u202e账户 A  ', pools: [
        { ...gemini, windows: [...gemini.windows, { durationMins: 300, usedPercent: 25, remainingPercent: 75, resetsAt: null }] },
        claude,
        { id: 'unlabelled-pool', label: null, origin: null, windows: [{ durationMins: 300, usedPercent: null, remainingPercent: 30, resetsAt: null }] }
      ] },
      { ...account, id: 'acct-synthetic-b', label: '合成别名 B', displayName: '\t\n', pools: [{ ...claude, windows: [claude.windows[1]!] }] },
      { ...account, id: 'acct-synthetic-c', label: null, displayName: null, observedAt: null, issue: 'forbidden', pools: [] }
    ]
  }
}

/**
 * Four linked accounts with an opaque id each: one verified as the current local Pi account, two
 * verified as inactive, and one the companion could not confirm.
 */
export function antigravityActiveAccounts(): LocalQuotaResult {
  const result = quotaFor('antigravity')
  const account = result.accounts[0]!
  const gemini = account.pools[0]!
  const claude = account.pools[1]!
  return {
    ...result,
    accounts: [
      { ...account, id: 'acct-current-opaque', label: '合成别名 current', displayName: '合成当前账户', active: true, pools: [gemini] },
      { ...account, id: 'acct-idle-opaque', label: '合成别名 idle', displayName: '合成备用账户', active: false, pools: [claude] },
      { ...account, id: 'acct-spare-opaque', label: '合成别名 spare', displayName: '合成第三个账户', active: false, pools: [] },
      { ...account, id: 'acct-unverified-opaque', label: null, displayName: null, pools: [] }
    ]
  }
}

/** The authoritative answer to a switch: a fresh observation where only the chosen account is active. */
export function antigravitySwitched(current: LocalQuotaResult, accountId: string, observedAt = quotaObservedAt + 60_000): LocalQuotaResult {
  return {
    ...current,
    observedAt,
    accounts: current.accounts.map((account) => ({ ...account, active: account.id === accountId }))
  }
}

export function contentFor(turnId: string, requestId: string | null = null, sessionId = sessionAlpha.id): ContentResponse {
  return {
    version: protocolVersion, sessionId, turnId, requestId, snapshot: snapshotFor(sessionId),
    blocks: requestId === null ? [
      { kind: 'user', label: null, text: turnOriginal, truncated: false },
      { kind: 'assistant', label: null, text: '合成轮次的最终回答。', truncated: false }
    ] : [
      { kind: 'assistant', label: null, text: requestOriginal, truncated: false },
      { kind: 'thinking', label: null, text: '合成思考片段', truncated: false },
      { kind: 'tool_call', label: 'read', text: '{"path":"synthetic.txt"}', truncated: false },
      { kind: 'tool_result', label: 'read', text: '合成工具结果', truncated: true }
    ],
    truncated: requestId !== null
  }
}
