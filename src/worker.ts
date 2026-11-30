import type { OrcaWorkerApi } from 'orca/worker'
import { antigravityAgentDirectory, createAntigravityQuotaReader } from './backend/antigravity-quota.mjs'
import { createAntigravityRefresher, readAntigravityAccounts, switchLocalAntigravityAccount } from './backend/antigravity-refresh.mjs'
import { createCodexQuotaReader } from './backend/codex-quota.mjs'
import { readOrcaChatTitles } from './backend/orca-chat-titles.mjs'
import { createOrcaRemote, focusIssue, type RemoteTarget } from './backend/orca-remote.mjs'
import { decodeRequest, normalizePiSessionId, runUsage } from './backend/pi-usage.mjs'
import { protocolVersion, type FocusAgent, type FocusState, type LocalQuotaResult } from './protocol'

function setting(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() ? value.trim() : undefined
}

function priority(state: FocusAgent['state']): number {
  return state === 'working' || state === 'blocked' ? 1 : 0
}

function localFocus(workspaceId: string | null, workspaceName: string | null, activeSessions: FocusAgent[] = []): FocusState {
  return {
    version: protocolVersion, environmentId: null, hostName: '本机', workspaceId, workspaceName, activeSessions,
    kind: activeSessions.length === 0 ? 'none' : activeSessions.length === 1 ? 'single' : 'multiple', issue: null,
  }
}

function listAgents(orca: OrcaWorkerApi, workspaceId: string | null, signal: AbortSignal) {
  return orca.host.call('agents.list', workspaceId ? { workspaceId } : undefined, { signal })
}

// Orca 1.4.279 names a Git worktree by identity while its session records keep the
// older <projectId>::<path> form, so a title lookup needs both spellings.
async function workspaceScopes(orca: OrcaWorkerApi, workspaceId: string | null, signal: AbortSignal): Promise<string[]> {
  if (!workspaceId) return []
  const scopes = [workspaceId]
  let row: { id: string; projectId?: string | null; path?: string } | undefined
  try {
    const { workspaces } = await orca.host.call('workspace.list', undefined, { signal })
    row = workspaces.find((workspace) => workspace.id === workspaceId)
  } catch (error) {
    signal.throwIfAborted()
    // A host without workspace.list, or a failed listing, keeps the id it already gave us.
    void error
  }
  const recorded = row?.projectId && row.path ? `${row.projectId}::${row.path}` : null
  if (recorded && recorded !== workspaceId) scopes.push(recorded)
  return scopes
}

async function matchAgents(orca: OrcaWorkerApi, { agents }: Awaited<ReturnType<typeof listAgents>>,
  workspaceId: string | null, workspaceName: string | null, signal: AbortSignal): Promise<FocusState> {
  const nativeIds = new Set<string>()
  const candidates = agents.flatMap(({ agent, sessionId: raw, state, stateStartedAt, terminalId }) => {
    const sessionId = agent === 'pi' ? normalizePiSessionId(raw) : null
    if (!sessionId) return []
    if (terminalId === null) nativeIds.add(sessionId)
    return [{ sessionId, state, stateStartedAt }]
  }).sort((a, b) => priority(b.state) - priority(a.state) || b.stateStartedAt - a.stateStartedAt)
  if (!candidates.length) return localFocus(workspaceId, workspaceName)

  const sessionsDir = setting(await orca.settings.get('localSessionsDir'))
  signal.throwIfAborted()
  const sessionTitles = readOrcaChatTitles(await workspaceScopes(orca, workspaceId, signal), nativeIds)
  const sessionIds = new Set(candidates.map(({ sessionId }) => sessionId))
  const { sessions } = await runUsage({ action: 'sessions', sessionsDir }, { signal, sessionIds, sessionTitles })
  const available = new Map(sessions.map((session) => [session.id, session]))
  const matches = new Map<string, FocusAgent>()
  for (const candidate of candidates) {
    const session = available.get(candidate.sessionId)
    if (session && !matches.has(candidate.sessionId)) {
      const { title, lastPrompt, turnCount, updatedAt } = session
      matches.set(candidate.sessionId, { ...candidate, title, lastPrompt, turnCount, updatedAt })
    }
  }
  return localFocus(workspaceId, workspaceName, [...matches.values()])
}

function workspaceNotFound(error: unknown): boolean {
  if (typeof error !== 'object' || error === null) return false
  return ('code' in error && error.code === 'selector_not_found') ||
    ('message' in error && typeof error.message === 'string' && /no workspace has this id|selector_not_found/iu.test(error.message))
}

function invalidParams(message: string): Error {
  return Object.assign(new Error(message), { code: 'invalid_params' })
}

function validWorkspaceId(value: unknown): value is string {
  return typeof value === 'string' && !!value.trim() && value.length <= 4096 && !/[\u0000-\u001f\u007f-\u009f]/u.test(value)
}

function validAntigravityAccountId(value: unknown): value is string {
  return typeof value === 'string' && /^acct-[a-f0-9]{16}$/u.test(value)
}

function environment(value: unknown): string | undefined {
  if (value === undefined || value === null || value === '') return undefined
  if (typeof value !== 'string' || !value.trim()) throw invalidParams('Orca 配对主机 ID 无效。')
  return value
}

export default function activate(orca: OrcaWorkerApi): void {
  const remote = createOrcaRemote()
  const quotaReaders = {
    codex: createCodexQuotaReader(),
    antigravity: createAntigravityQuotaReader({ refreshSnapshot: createAntigravityRefresher() }),
  }
  const idRemap = new Map<string, string>()
  let switching: Promise<LocalQuotaResult> | undefined
  let refreshingAntigravity = 0
  async function withCurrentAccounts(result: LocalQuotaResult, signal?: AbortSignal): Promise<LocalQuotaResult> {
    const metadata = await readAntigravityAccounts(antigravityAgentDirectory(), signal)
    if (!metadata) return result
    const observed = new Map(result.accounts.map((account) => [idRemap.get(account.id) ?? account.id, account]))
    return { ...result, accounts: [...metadata].map(([id, identity], index) => ({
      ...(observed.get(id) ?? { observedAt: null, stale: result.stale, issue: result.issue, pools: [] }),
      id, label: `account-${index + 1}`, ...identity,
    })) }
  }
  // Run the explicit switch on the device handling this request, never forward it again.
  orca.panels.handle('piTokens.switchAntigravityAccount', async (input, { signal }) => {
    if (!input || Object.keys(input).length !== 1 || !validAntigravityAccountId(input.accountId)) {
      throw invalidParams('Antigravity 账户 ID 无效。')
    }
    if (switching || refreshingAntigravity) throw Object.assign(new Error('Antigravity 正在刷新或切换。'), { code: 'busy' })
    const task = (async () => {
      const switched = await switchLocalAntigravityAccount(antigravityAgentDirectory(), input.accountId, signal)
      if (!switched) throw Object.assign(new Error('无法确认 Antigravity 账户已切换。'), { code: 'switch_failed' })
      for (const [before, after] of switched.idRemap) idRemap.set(before, after)
      const result = await withCurrentAccounts(await quotaReaders.antigravity())
      if (!result.accounts.some((account) => account.id === switched.activeAccountId && account.active === true)) {
        throw Object.assign(new Error('无法确认 Antigravity 账户已切换。'), { code: 'switch_failed' })
      }
      return result
    })()
    switching = task
    try { return await task } finally { switching = undefined }
  })
  // This request must never use UI workspace context or the paired-host bridge.
  orca.panels.handle('piTokens.localQuota', async (input, { signal }) => {
    if (!input || (input.source !== 'codex' && input.source !== 'antigravity') ||
        (input.forceRefresh !== undefined && typeof input.forceRefresh !== 'boolean') ||
        Object.keys(input).some((key) => key !== 'source' && key !== 'forceRefresh')) {
      throw invalidParams('本机额度请求无效。')
    }
    const options = { forceRefresh: input.forceRefresh, signal }
    if (input.source === 'antigravity') {
      if (switching) {
        try { await switching } catch { /* Read current state after a failed operation. */ }
        signal.throwIfAborted()
      }
      if (input.forceRefresh) refreshingAntigravity++
      try { return await withCurrentAccounts(await quotaReaders.antigravity(options), signal) }
      finally { if (input.forceRefresh) refreshingAntigravity-- }
    }
    const setting = await orca.settings.get('codexSystemProxy')
    signal.throwIfAborted()
    const systemProxy = setting === 'enable' || setting === 'disable' ? setting : 'inherit'
    return quotaReaders.codex({ ...options, systemProxy })
  })
  const bridgeOptions = async (signal: AbortSignal) => {
    const orcaCliPath = await orca.settings.get('orcaCliPath')
    // The bridge validates the original string before trimming; controls must not be stripped first.
    return { orcaCliPath: typeof orcaCliPath === 'string' ? orcaCliPath : undefined, signal }
  }
  orca.panels.handle('piTokens.pairedSwitchAntigravityAccount', async (input, { signal }) => {
    if (!input || !validWorkspaceId(input.workspaceId) || !environment(input.environmentId) ||
        !validAntigravityAccountId(input.accountId) || Object.keys(input).length !== 3) {
      throw invalidParams('远端 Antigravity 切换请求无效。')
    }
    const options = await bridgeOptions(signal)
    const owner = await remote.resolveWorkspace(input.workspaceId, options)
    if (owner.environmentId !== input.environmentId) throw invalidParams('工作区的配对设备已变化。')
    signal.throwIfAborted()
    return remote.request(owner.environmentId, 'piTokens.switchAntigravityAccount', { accountId: input.accountId }, options)
  })
  orca.panels.handle('piTokens.pairedLocalQuota', async (input, { signal }) => {
    if (!input || (input.source !== 'codex' && input.source !== 'antigravity') ||
        !validWorkspaceId(input.workspaceId) || !environment(input.environmentId) ||
        (input.forceRefresh !== undefined && typeof input.forceRefresh !== 'boolean') ||
        Object.keys(input).some((key) => !['source', 'workspaceId', 'environmentId', 'forceRefresh'].includes(key))) {
      throw invalidParams('远端额度请求无效。')
    }
    const options = await bridgeOptions(signal)
    const owner = await remote.resolveWorkspace(input.workspaceId, options)
    if (owner.environmentId !== input.environmentId) throw invalidParams('工作区的配对设备已变化。')
    return remote.request(owner.environmentId, 'piTokens.localQuota', { source: input.source, forceRefresh: input.forceRefresh }, options)
  })
  const sessionsDir = async () => setting(await orca.settings.get('localSessionsDir'))

  orca.panels.handle('piTokens.focus', async (input, { signal }) => {
    if (input?.workspaceId !== undefined) {
      const workspaceId = input.workspaceId
      if (typeof workspaceId !== 'string' || !workspaceId.trim() || workspaceId.length > 4096 ||
          /[\u0000-\u001f\u007f-\u009f]/u.test(workspaceId)) throw invalidParams('Orca 工作区 ID 无效。')
      const workspaceName = setting(input.workspaceName) ?? null
      return matchAgents(orca, await listAgents(orca, workspaceId, signal), workspaceId, workspaceName, signal)
    }

    if (input?.forceRefresh === true) remote.clear()
    const context = await orca.host.call('workspace.readContext', undefined, { signal })
    if (!context) return localFocus(null, null)
    const workspaceId = context.workspaceId || null
    const workspaceName = context.displayName || null
    let result: Awaited<ReturnType<typeof listAgents>>
    try {
      result = await listAgents(orca, workspaceId, signal)
    } catch (error) {
      signal.throwIfAborted()
      if (!workspaceId || !workspaceNotFound(error)) throw error
      let target: RemoteTarget | undefined
      try {
        const options = await bridgeOptions(signal)
        target = await remote.resolveWorkspace(workspaceId, options)
        const focus = await remote.request(target.environmentId, 'piTokens.focus',
          { workspaceId, workspaceName: workspaceName ?? undefined }, options)
        return { ...focus, ...target }
      } catch (remoteError) {
        signal.throwIfAborted()
        return {
          ...localFocus(workspaceId, workspaceName), ...target,
          kind: 'remote_unavailable' as const, issue: focusIssue(remoteError),
        }
      }
    }
    return matchAgents(orca, result, workspaceId, workspaceName, signal)
  })

  orca.panels.handle('piTokens.report', async (input, { signal }) => {
    const query = { sessionId: input?.sessionId, offset: input?.offset, snapshot: input?.snapshot }
    const request = { action: 'report' as const, ...query }
    const id = environment(input?.environmentId)
    if (!id) return runUsage({ ...request, sessionsDir: await sessionsDir() }, { signal })
    decodeRequest(request)
    return remote.request(id, 'piTokens.report', query, await bridgeOptions(signal))
  })

  orca.panels.handle('piTokens.requests', async (input, { signal }) => {
    const query = { sessionId: input?.sessionId, turnId: input?.turnId, offset: input?.offset, snapshot: input?.snapshot }
    const request = { action: 'requests' as const, ...query }
    const id = environment(input?.environmentId)
    if (!id) return runUsage({ ...request, sessionsDir: await sessionsDir() }, { signal })
    decodeRequest(request)
    return remote.request(id, 'piTokens.requests', query, await bridgeOptions(signal))
  })

  orca.panels.handle('piTokens.content', async (input, { signal }) => {
    const query = { sessionId: input?.sessionId, turnId: input?.turnId, requestId: input?.requestId, snapshot: input?.snapshot }
    const request = { action: 'content' as const, ...query }
    const id = environment(input?.environmentId)
    if (!id) return runUsage({ ...request, sessionsDir: await sessionsDir() }, { signal })
    decodeRequest(request)
    return remote.request(id, 'piTokens.content', query, await bridgeOptions(signal))
  })
}
