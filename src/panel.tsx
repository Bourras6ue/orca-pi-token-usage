// Usage and recorded text come only from the worker; full content is requested on demand.
import {
  Badge,
  Box,
  Button,
  Callout,
  Code,
  CodeView,
  Collapsible,
  EmptyState,
  Grid,
  Heading,
  IconButton,
  List,
  ListItem,
  on,
  plugin,
  Progress,
  read,
  RelativeTime,
  Row,
  Separator,
  set,
  Skeleton,
  Spinner,
  Stack,
  Switch,
  Text,
  atom,
  type PanelContext,
  type Tone
} from 'orca'
import { protocolVersion, type ContentBlock, type FocusAgent, type FocusState, type LocalQuotaAccount, type LocalQuotaPool, type LocalQuotaResult, type LocalQuotaSource, type LocalQuotaWindow, type Report, type Turn, type Usage, type UsageRequest } from './protocol'
import { boundedContent, clip, formatAgo, formatCompact, formatCost, formatDuration, formatExact, formatRequestTime, modelShare, remoteIssue } from './frontend/format'
import {
  antigravityActive,
  antigravityModelQuotas,
  antigravityPoolName,
  antigravitySwitchable,
  groupPools,
  hasQuotaNumbers,
  hasQuotaObservation,
  issueCopy,
  quotaAccountName,
  quotaDataAge,
  quotaExhausted,
  quotaFailure,
  quotaHeadline,
  quotaModeLabel,
  quotaPeriod,
  quotaPoolsHeadline,
  quotaProgressLabel,
  quotaResetStamp,
  quotaSourceName,
  quotaSources,
  quotaSummaryAccount,
  quotaTone,
  quotaValue,
  quotaValueText,
  readLocalQuota,
  type QuotaDisplay
} from './frontend/quota'
import {
  describeFailure,
  isStaleSnapshot,
  payloadProblem,
  readContent,
  readFocus,
  readReport,
  readRequestPage,
  type Failure
} from './frontend/parse'

type Phase = 'loading' | 'ready' | 'empty' | 'remote_unavailable' | 'error' | 'unsupported'
type LoadMode = 'boot' | 'refresh' | 'event'
type Pager<T> = {
  pages: T[][]
  index: number
  hasMore: boolean
  loading: boolean
  error: string | null
}
type Target = { targetKey: string; environmentId: string | null; sessionId: string }
type ReportIdentity = Target & { snapshot: string }
type HeldReport = { report: Report; identity: ReportIdentity }
type OpenTurn = ReportIdentity & { turnId: string }
type ContentTarget = OpenTurn & { requestId: string | null }
type ContentView = { target: ContentTarget } & (
  { kind: 'loading' } | { kind: 'error'; message: string } | ({ kind: 'ready' } & ReturnType<typeof boundedContent>)
)
type Run = {
  controller: AbortController
  epoch: number
  update: AbortController | null
  disposed: boolean
  timer: ReturnType<typeof setTimeout> | undefined
  poll: ReturnType<typeof setInterval> | undefined
  workspaceKey?: string
  workspaceId?: string
  workspaceMissing: boolean
  agentEvents: Map<string, string>
}

const pollIntervalMs = 10_000

const cancelledMessage = '读取已取消，可重试。'
const staleMessage = '会话日志已变化，明细已清空。这些数字已过期，请刷新首页。'
const expiredMessage = '下方是当前会话上次读到的结果，数据已过期。'

const phase = atom<Phase>('loading')
const errorText = atom<string | null>(null)
const refreshing = atom(false)
const confirmingWorkspace = atom(false)
const focus = atom<FocusState | null>(null)
const target = atom<Target | null>(null)
const showMoreSessions = atom(false)
const sessionPage = atom(0)
const stale = atom(false)
const held = atom<HeldReport | null>(null)
const turnPager = atom<Pager<Turn>>(emptyPager())
const maxOpenTurns = 2
const openTurns = atom('piTokens.openTurns', [] as OpenTurn[], { persist: 'workspace' })
const requestState = atom<ReadonlyMap<string, Pager<UsageRequest>>>(new Map())
const openModel = atom('piTokens.openModel', null as (ReportIdentity & { key: string }) | null, { persist: 'workspace' })
const modelPage = atom(0)
// Only the explicit, snapshot-scoped view choice persists, never the content itself.
const contentTarget = atom('piTokens.openContent', null as ContentTarget | null, { persist: 'workspace' })
const contentView = atom<ContentView | null>(null)
let contentController: AbortController | null = null
const exactNumbers = atom('exactNumbers', false, { persist: 'plugin' })

type QuotaPhase = 'loading' | 'ready' | 'error'
type QuotaProblem = { badge: string; tone: Tone; message: string; snapshotHelp?: boolean }
type QuotaSlot = { phase: QuotaPhase; result: LocalQuotaResult | null; problem: QuotaProblem | null; expired: boolean }
type QuotaSlots = Record<LocalQuotaSource, QuotaSlot>

function freshQuota(): QuotaSlots {
  const slot = (): QuotaSlot => ({ phase: 'loading', result: null, problem: null, expired: false })
  return { codex: slot(), antigravity: slot() }
}

/** Both cards show one device's quotas: this panel's, or the device that owns the focused workspace. */
const quotaSlots = atom<QuotaSlots>(freshQuota())
const quotaDisplay = atom<QuotaDisplay>('piTokens.quotaDisplay', 'used', { persist: 'plugin' })
const quotaRefreshing = atom<Record<LocalQuotaSource, boolean>>({ codex: false, antigravity: false })
const quotaSectionOpen = atom('piTokens.quotaSectionOpen', null as boolean | null, { persist: 'plugin' })
const quotaCodexOpen = atom('piTokens.quotaCodexOpen', null as boolean | null, { persist: 'plugin' })
const antigravityOpenAccounts = atom<ReadonlySet<string>>(new Set())
const quotaAccountOpen = atom<Partial<Record<LocalQuotaSource, string | null>>>({})
const quotaShowMore = atom<Partial<Record<LocalQuotaSource, boolean>>>({})
// One switch at a time: the row that was pressed shows pending and every other switch waits.
type QuotaSwitchState = { accountId: string; pending: boolean; failed: boolean }
const antigravitySwitch = atom<QuotaSwitchState | null>(null)

/** Both quota sources read one device at a time: this panel's, or the focused workspace's paired device. */
type QuotaControls = {
  controllers: Record<LocalQuotaSource, AbortController>
  /** Device the cards show: 'local', 'device:<environmentId>' or 'unresolved'. Undefined until focus says which. */
  scope?: string
  disposed: boolean
  /** A local Antigravity account switch replaces identities, so reads started before it cannot publish. */
  activation: number
}
let quotaControls: QuotaControls | null = null

let run: Run | null = null

function emptyPager<T>(): Pager<T> {
  return { pages: [], index: 0, hasMore: true, loading: false, error: null }
}

function finishPage<T>(pager: Pager<T>, items: T[], hasMore: boolean): Pager<T> {
  return { pages: [...pager.pages, items], index: pager.pages.length, hasMore, loading: false, error: null }
}

// Two fully expanded 80-request worker pages can exceed Orca's 5000-node limit.
const requestDisplaySize = 40

function finishRequests(pager: Pager<UsageRequest>, page: UsageRequest[], hasMore: boolean): Pager<UsageRequest> {
  const next = finishPage(pager, page.slice(0, requestDisplaySize), hasMore)
  if (page.length > requestDisplaySize) next.pages.push(page.slice(requestDisplaySize))
  return next
}

function pageFailure<T>(pager: Pager<T>, message: string): Pager<T> {
  return { ...pager, loading: false, error: message }
}

function current(): Run {
  if (!run) throw new Error('panel is not ready')
  return run
}

function bump(mine: Run): void {
  mine.controller.abort()
  mine.controller = new AbortController()
  mine.epoch += 1
}

function live(mine: Run, ticket: number): boolean {
  return run === mine && mine.epoch === ticket && !mine.disposed && !mine.controller.signal.aborted
}

function writeQuota(source: LocalQuotaSource, slot: QuotaSlot): void {
  if (source === 'antigravity') {
    const open = read(antigravityOpenAccounts)
    const stillLinked = slot.result?.accounts.filter((account) => open.has(account.id)).map((account) => account.id) ?? []
    if (stillLinked.length !== open.size) set(antigravityOpenAccounts, new Set(stillLinked))
  }
  set(quotaSlots, { ...read(quotaSlots), [source]: slot })
}

function hasSourceObservation(result: LocalQuotaResult): boolean {
  return result.observedAt !== null || result.accounts.some(hasQuotaObservation)
}

/** Only the snapshot source may reuse the last panel result when the current list is unknown. */
function quotaUnavailable(source: LocalQuotaSource, previous: QuotaSlot, problem: QuotaProblem): void {
  // The panel cannot verify the current Codex login or proxy policy after a transport failure.
  if (source === 'antigravity' && previous.result && hasSourceObservation(previous.result)) {
    writeQuota(source, { phase: 'ready', result: previous.result, problem, expired: true })
    return
  }
  writeQuota(source, { phase: 'error', result: null, problem, expired: false })
}

// A workspace's quotas belong to the device that owns it, so only a device change replaces the cards.
const unresolvedQuota: QuotaProblem = {
  badge: '设备未确认', tone: 'warning', message: '无法确认当前工作区所属设备，请先刷新工作区；两个来源都不会改读本机账户。'
}

function followWorkspace(state: FocusState | null): void {
  const mine = quotaControls
  if (!mine || mine.disposed) return
  const scope = !state ? undefined : state.kind === 'remote_unavailable' ? 'unresolved'
    : state.environmentId ? `device:${state.environmentId}` : 'local'
  if (scope === mine.scope) return
  mine.scope = scope
  for (const source of quotaSources) {
    mine.controllers[source].abort()
    mine.controllers[source] = new AbortController()
    writeQuota(source, freshQuota()[source])
  }
  set(quotaRefreshing, { codex: false, antigravity: false })
  set(antigravitySwitch, null)
  set(antigravityOpenAccounts, new Set())
  if (!scope) return
  if (scope === 'unresolved') {
    for (const source of quotaSources) quotaUnavailable(source, freshQuota()[source], unresolvedQuota)
    return
  }
  for (const source of quotaSources) void loadQuota(source)
}

/** A local workspace reads this device; a paired one reads its owning device and never this one instead. */
async function loadQuota(source: LocalQuotaSource, forceRefresh = false): Promise<void> {
  const mine = quotaControls
  if (!mine || mine.disposed || read(quotaRefreshing)[source]) return
  const scope = mine.scope
  if (!scope || scope === 'unresolved') return
  const state = scope === 'local' ? null : read(focus)
  const environmentId = state?.environmentId ?? null
  const workspaceId = state?.workspaceId ?? null
  const paired = environmentId && workspaceId ? { environmentId, workspaceId } : null
  const controller = mine.controllers[source]
  const activation = mine.activation
  // A reply for a device the panel has left must never be drawn, even if it arrives after the abort.
  const usable = () => quotaControls === mine && !mine.disposed && !controller.signal.aborted &&
    mine.scope === scope && (source === 'codex' || mine.activation === activation)
  const previous = read(quotaSlots)[source]
  set(quotaRefreshing, { ...read(quotaRefreshing), [source]: true })
  try {
    const refreshInput = forceRefresh ? { forceRefresh: true } : {}
    const raw = paired
      ? await plugin.request('piTokens.pairedLocalQuota', { source, ...paired, ...refreshInput },
        { signal: controller.signal, timeoutMs: forceRefresh ? 105_000 : 35_000 })
      : await plugin.request('piTokens.localQuota', { source, ...refreshInput }, {
        signal: controller.signal, ...(source === 'antigravity' && forceRefresh ? { timeoutMs: 90_000 } : {})
      })
    if (!usable()) return
    const result = readLocalQuota(raw, source)
    if (!result) {
      quotaUnavailable(source, previous, { badge: '版本不符', tone: 'warning', message: '工作进程返回的额度数据无法识别（需要 v1 契约），请重新加载本插件。' })
      return
    }
    const issue = result.issue ? issueCopy(source, result.issue) : null
    const noAccounts = result.accounts.length === 0
    // A fresh empty snapshot with no observation is the producer's explicit unlink result.
    const confirmedEmptySnapshot = source === 'antigravity' && noAccounts && !issue && !result.stale && result.observedAt === null
    if (noAccounts && !confirmedEmptySnapshot && (issue || (source === 'antigravity' && previous.result?.accounts.length))) {
      quotaUnavailable(source, previous, issue ?? issueCopy(source, null))
      return
    }
    // The worker owns the current account list and any per-account or per-policy cache.
    writeQuota(source, { phase: 'ready', result, problem: null, expired: result.stale && hasSourceObservation(result) })
  } catch (error) {
    if (!usable()) return
    quotaUnavailable(source, previous, quotaFailure(source, error))
  } finally {
    if (quotaControls === mine && !mine.disposed && !controller.signal.aborted) {
      set(quotaRefreshing, { ...read(quotaRefreshing), [source]: false })
    }
  }
}

/** Only an explicit press activates an account; mounting, expanding and refreshing never do. */
async function switchAntigravityAccount(account: LocalQuotaAccount): Promise<void> {
  const mine = quotaControls
  if (!mine || mine.disposed || !mine.scope || mine.scope === 'unresolved' || read(antigravitySwitch)?.pending) return
  const scope = mine.scope
  const focusState = read(focus)
  const paired = scope !== 'local' && focusState?.workspaceId && focusState.environmentId &&
    scope === `device:${focusState.environmentId}` ? { workspaceId: focusState.workspaceId, environmentId: focusState.environmentId } : null
  if ((!paired && scope !== 'local') || !antigravitySwitchable(account)) return
  const controller = mine.controllers.antigravity
  const state = () => quotaControls === mine && !mine.disposed && !controller.signal.aborted && mine.scope === scope
  set(antigravitySwitch, { accountId: account.id, pending: true, failed: false })
  try {
    const raw = paired
      ? await plugin.request('piTokens.pairedSwitchAntigravityAccount', { ...paired, accountId: account.id }, { signal: controller.signal, timeoutMs: 100_000 })
      : await plugin.request('piTokens.switchAntigravityAccount', { accountId: account.id }, { signal: controller.signal, timeoutMs: 60_000 })
    if (!state()) return
    const result = readLocalQuota(raw, 'antigravity')
    // The handling device confirms the new identity before it replaces the displayed one.
    if (!result) {
      set(antigravitySwitch, { accountId: account.id, pending: false, failed: true })
      return
    }
    mine.activation += 1
    writeQuota('antigravity', { phase: 'ready', result, problem: null, expired: result.stale && hasSourceObservation(result) })
    set(antigravitySwitch, null)
  } catch {
    if (!state()) return
    set(antigravitySwitch, { accountId: account.id, pending: false, failed: true })
  }
}

function makeTarget(environmentId: string | null, sessionId: string): Target {
  return { targetKey: `${environmentId ?? 'local'}:${sessionId}`, environmentId, sessionId }
}

function matchesTarget(value: Target | null, expected: Target): boolean {
  return value?.targetKey === expected.targetKey && value.environmentId === expected.environmentId && value.sessionId === expected.sessionId
}

function matchesReport(value: ReportIdentity | null, identity: ReportIdentity): boolean {
  return value !== null && matchesTarget(value, identity) && value.snapshot === identity.snapshot
}

function visibleHeld(): HeldReport | null {
  const entry = read(held)
  return entry && matchesTarget(read(target), entry.identity) ? entry : null
}

function openedIds(entry: HeldReport): string[] {
  const persisted = read(openTurns)
  if (!Array.isArray(persisted)) return []
  return [...new Set(persisted.filter((open) => open && matchesReport(open, entry.identity)).map((open) => open.turnId))].slice(-maxOpenTurns)
}

function clearContent(): void {
  contentController?.abort()
  contentController = null
  set(contentTarget, null)
  set(contentView, null)
}

function clearExpanded(): void {
  set(openTurns, [])
  set(requestState, new Map())
  clearContent()
}

function clearDetails(): void {
  set(turnPager, emptyPager())
  clearExpanded()
}

function clearReport(): void {
  set(held, null)
  set(stale, false)
  set(openModel, null)
  set(modelPage, 0)
  clearDetails()
}

function failureMessage(failure: Failure): string {
  return failure.kind === 'abort' ? cancelledMessage : failure.message
}

function showFailure(failure: Failure): void {
  set(refreshing, false)
  set(errorText, failureMessage(failure))
  if (!read(confirmingWorkspace) && visibleHeld() && failure.kind !== 'unsupported') {
    set(phase, 'ready')
    return
  }
  clearReport()
  set(phase, failure.kind === 'unsupported' ? 'unsupported' : 'error')
  set(confirmingWorkspace, false)
}

function markStale(mine: Run, ticket: number, fromUpdate = false): void {
  if (!live(mine, ticket)) return
  bump(mine)
  if (read(confirmingWorkspace) && !fromUpdate) {
    clearReport()
    return // A stale detail must not cancel the new workspace probe.
  }
  cancelUpdate(mine)
  if (read(confirmingWorkspace)) return showFailure({ kind: 'error', message: staleMessage })
  clearDetails()
  set(refreshing, false)
  if (visibleHeld()) {
    set(stale, true)
    set(phase, 'ready')
  } else {
    set(phase, 'error')
    set(errorText, staleMessage)
  }
}

const noWorkspace: FocusState = {
  version: protocolVersion, environmentId: null, hostName: '本机', workspaceId: null,
  workspaceName: null, kind: 'none', activeSessions: [], issue: null
}

function workspaceKey(id: string | null | undefined, name: string | null): string {
  return id ? `id:${id}` : name ? `name:${name}` : 'none'
}

function resetSessionList(): void {
  set(showMoreSessions, false)
  set(sessionPage, 0)
}

function applyFocus(mine: Run, next: FocusState): Target | null {
  const previous = read(focus)
  const sameWorkspace = previous && previous.environmentId === next.environmentId &&
    workspaceKey(previous.workspaceId, previous.workspaceName) === workspaceKey(next.workspaceId, next.workspaceName)
  const selected = read(target)
  const id = (sameWorkspace && next.activeSessions.find((agent) => agent.sessionId === selected?.sessionId)?.sessionId)
    || next.activeSessions[0]?.sessionId
  const destination = id ? makeTarget(next.environmentId, id) : null
  if (!sameWorkspace || next.kind !== 'multiple') resetSessionList()
  if (!sameWorkspace) mine.agentEvents.clear()
  if ((!sameWorkspace && previous) || !destination || (selected && !matchesTarget(selected, destination))) {
    bump(mine)
    clearReport()
  }
  set(target, destination)
  set(focus, next)
  followWorkspace(next)
  set(phase, destination ? visibleHeld() ? 'ready' : 'loading' : next.kind === 'remote_unavailable' ? 'remote_unavailable' : 'empty')
  if (!destination) set(confirmingWorkspace, false)
  return destination
}

function applyReport(page: Report, destination: Target, mine: Run, fromEvent: boolean): void {
  const previous = visibleHeld()
  const identity = { ...destination, snapshot: page.snapshot }
  const sameSnapshot = previous !== null && matchesReport(previous.identity, identity)
  const keepDetails = fromEvent && sameSnapshot && !read(stale)
  const entry = { report: page, identity: keepDetails ? previous.identity : identity }
  if (!matchesReport(read(openModel), identity)) set(openModel, null)
  if (!sameSnapshot) {
    set(modelPage, 0)
    if (previous) {
      bump(mine)
      clearExpanded()
    }
  }
  set(held, entry)
  if (!keepDetails) set(turnPager, finishPage(emptyPager<Turn>(), page.turns, page.hasOlder))
  set(stale, false)
  set(phase, 'ready')
  set(errorText, null)
  set(refreshing, false)
  set(confirmingWorkspace, false)
  if (keepDetails) return
  const open = openedIds(entry).flatMap((id) => page.turns.filter((turn) => turn.id === id && turn.requestCount > 0))
  set(openTurns, open.map((turn) => ({ ...identity, turnId: turn.id })))
  for (const turn of open) void loadRequests(mine, entry, turn)
  const original = read(contentTarget)
  const turn = original && matchesReport(original, identity) ? page.turns.find((item) => item.id === original.turnId) : undefined
  if (turn && original?.requestId === null && turn.hasContent) void loadContent(mine, entry, turn.id, null)
  else if (!turn || !original?.requestId || !open.includes(turn)) clearContent()
}

function isUpdate(mine: Run, update: AbortController): boolean {
  return run === mine && !mine.disposed && mine.update === update && !update.signal.aborted
}

function cancelUpdate(mine: Run): void {
  mine.update?.abort()
  mine.update = null
}

// Focus/report updates can supersede a slow probe without cancelling same-target details.
async function updateUsage(mine: Run, mode: LoadMode, choice?: Target): Promise<void> {
  cancelUpdate(mine)
  const update = new AbortController()
  mine.update = update
  const { signal } = update
  set(refreshing, read(phase) !== 'loading')
  set(errorText, null)
  try {
    let destination = choice
    if (!destination) {
      const raw = await plugin.request('piTokens.focus', mode === 'refresh' ? { forceRefresh: true } : null, { signal })
      if (!isUpdate(mine, update)) return
      const next = mine.workspaceMissing ? noWorkspace : readFocus(raw)
      if (!next) return showFailure(payloadProblem(raw))
      const selected = applyFocus(mine, next)
      if (!selected) return
      destination = selected
    }
    const { environmentId, sessionId } = destination
    const raw = await plugin.request('piTokens.report', { environmentId, sessionId }, { signal })
    if (!isUpdate(mine, update) || !matchesTarget(read(target), destination)) return
    if (isStaleSnapshot(raw)) return markStale(mine, mine.epoch, true)
    const page = readReport(raw)
    if (page && page.sessionId !== sessionId) {
      return showFailure({ kind: 'error', message: '返回的会话和当前选择不一致，已忽略这份数据。' })
    }
    if (!page || !fitsTurnPage(page, 0)) return showFailure(payloadProblem(raw))
    applyReport(page, destination, mine, mode === 'event')
  } catch (error) {
    if (!isUpdate(mine, update)) return
    if (isStaleSnapshot(error)) markStale(mine, mine.epoch, true)
    else showFailure(describeFailure(error))
  } finally {
    if (isUpdate(mine, update)) {
      mine.update = null
      set(refreshing, false)
    }
  }
}

function scheduleFocus(mine: Run): void {
  if (mine.timer !== undefined) return
  mine.timer = setTimeout(() => {
    mine.timer = undefined
    if (!mine.disposed) void updateUsage(mine, 'event')
  }, 100)
}

function pagedCount<T>(pager: Pager<T>): number {
  return pager.pages.reduce((count, page) => count + page.length, 0)
}

function overlaps<T extends { id: string }>(pages: T[][], incoming: T[]): boolean {
  const ids = new Set(incoming.map((item) => item.id))
  return pages.some((page) => page.some((item) => ids.has(item.id)))
}

function fitsTurnPage(page: Report, offset: number): boolean {
  // Turn 0 may follow the numbered turns. It consumes an offset without increasing turnCount.
  const remaining = page.turnCount - offset - page.turns.length
  return page.turns.every((turn, index) => turn.number === page.turnCount - offset - index) &&
    (page.hasOlder ? remaining >= 0 : remaining === 0 || remaining === -1)
}

async function loadOlder(mine: Run): Promise<void> {
  const entry = visibleHeld()
  const pager = read(turnPager)
  if (!entry || pager.loading || !pager.hasMore || read(stale) || read(refreshing)) return
  const { sessionId: id, snapshot, environmentId } = entry.identity
  const { epoch: ticket, controller: { signal } } = mine
  const offset = pagedCount(pager)
  set(turnPager, { ...pager, loading: true, error: null })
  try {
    const raw = await plugin.request('piTokens.report', { environmentId, sessionId: id, offset, snapshot }, { signal })
    if (!live(mine, ticket) || visibleHeld()?.identity !== entry.identity) return
    if (isStaleSnapshot(raw)) {
      markStale(mine, ticket)
      return
    }
    const page = readReport(raw)
    if (page?.sessionId === id && page.snapshot !== snapshot) {
      markStale(mine, ticket)
      return
    }
    if (!page || page.sessionId !== id || page.turnCount !== entry.report.turnCount ||
        page.requestCount !== entry.report.requestCount || page.measuredRequests !== entry.report.measuredRequests ||
        page.turns.length === 0 || !fitsTurnPage(page, offset) || overlaps(pager.pages, page.turns)) {
      set(turnPager, pageFailure(pager, '返回的轮次与当前报告不一致，可重试。'))
      return
    }
    clearExpanded()
    set(turnPager, finishPage(pager, page.turns, page.hasOlder))
  } catch (error) {
    if (!live(mine, ticket) || visibleHeld()?.identity !== entry.identity) return
    if (isStaleSnapshot(error)) markStale(mine, ticket)
    else set(turnPager, pageFailure(pager, failureMessage(describeFailure(error))))
  }
}

function requestView(turnId: string, view: Pager<UsageRequest>): void {
  set(requestState, new Map(read(requestState)).set(turnId, view))
}

async function loadRequests(mine: Run, entry: HeldReport, turn: Turn): Promise<void> {
  const pager = read(requestState).get(turn.id) ?? emptyPager<UsageRequest>()
  if (visibleHeld() !== entry || pager.loading || !pager.hasMore || read(stale) || read(refreshing)) return
  const { sessionId: id, snapshot, environmentId } = entry.identity
  const { epoch: ticket, controller: { signal } } = mine
  const offset = pagedCount(pager)
  const pending = { ...pager, loading: true, error: null }
  requestView(turn.id, pending)
  try {
    const raw = await plugin.request(
      'piTokens.requests',
      { environmentId, sessionId: id, turnId: turn.id, snapshot, ...(offset > 0 ? { offset } : {}) },
      { signal }
    )
    const currentEntry = visibleHeld()
    if (!live(mine, ticket) || currentEntry?.identity !== entry.identity || read(requestState).get(turn.id) !== pending) return
    if (isStaleSnapshot(raw)) {
      markStale(mine, ticket)
      return
    }
    const page = readRequestPage(raw)
    const matchesTurn = page?.sessionId === id && page.turnId === turn.id
    if (matchesTurn && page.snapshot !== snapshot) {
      markStale(mine, ticket)
      return
    }
    const loaded = offset + (page?.requests.length ?? 0)
    if (!matchesTurn || loaded > turn.requestCount || page.hasMore !== (loaded < turn.requestCount) ||
        overlaps(pager.pages, page.requests)) {
      requestView(turn.id, pageFailure(pager, '返回的请求明细与当前轮次不一致，可重试。'))
      return
    }
    const next = finishRequests(pager, page.requests, page.hasMore)
    requestView(turn.id, next)
    const target = read(contentTarget)
    if (!read(contentView) && target?.turnId === turn.id && target.requestId) {
      if (openedIds(currentEntry).includes(turn.id) && next.pages[next.index]?.some((request) => request.id === target.requestId && request.hasContent)) {
        void loadContent(mine, currentEntry, turn.id, target.requestId)
      } else clearContent()
    }
  } catch (error) {
    if (!live(mine, ticket) || visibleHeld()?.identity !== entry.identity || read(requestState).get(turn.id) !== pending) return
    if (isStaleSnapshot(error)) markStale(mine, ticket)
    else requestView(turn.id, pageFailure(pager, failureMessage(describeFailure(error))))
  }
}

async function loadContent(mine: Run, entry: HeldReport, turnId: string, requestId: string | null): Promise<void> {
  if (visibleHeld() !== entry || read(stale) || read(refreshing)) return
  clearContent()
  const controller = new AbortController()
  contentController = controller
  const ticket = mine.epoch
  const target = { ...entry.identity, turnId, requestId }
  const { environmentId, sessionId: id, snapshot } = target
  const isCurrent = () => live(mine, ticket) && contentController === controller && !controller.signal.aborted && visibleHeld()?.identity === entry.identity
  set(contentTarget, target)
  set(contentView, { target, kind: 'loading' })
  try {
    const raw = await plugin.request('piTokens.content', {
      environmentId, sessionId: id, snapshot, turnId, ...(requestId !== null ? { requestId } : {})
    }, { signal: controller.signal })
    if (!isCurrent()) return
    if (isStaleSnapshot(raw)) {
      markStale(mine, ticket)
      return
    }
    const reply = readContent(raw)
    if (!reply || reply.sessionId !== id || reply.turnId !== turnId || reply.requestId !== requestId) {
      set(contentView, { target, kind: 'error', message: reply ? '返回的原文与当前选择不一致。' : payloadProblem(raw).message })
    } else if (reply.snapshot !== snapshot) {
      markStale(mine, ticket)
    } else {
      set(contentView, { target, kind: 'ready', ...boundedContent(reply) })
    }
  } catch (error) {
    if (!isCurrent()) return
    if (isStaleSnapshot(error)) markStale(mine, ticket)
    else set(contentView, { target, kind: 'error', message: failureMessage(describeFailure(error)) })
  }
}

function moveRequestPage(entry: HeldReport, turn: Turn, delta: number): void {
  if (visibleHeld() !== entry) return
  const pager = read(requestState).get(turn.id)
  if (!pager || pager.loading || read(refreshing)) return
  const index = pager.index + delta
  const original = read(contentTarget)
  if (original?.requestId && original.turnId === turn.id) clearContent()
  if (index >= 0 && index < pager.pages.length) requestView(turn.id, { ...pager, index, error: null })
  else if (delta > 0) void loadRequests(current(), entry, turn)
}

function onRefresh(): void {
  const mine = current()
  clearTimeout(mine.timer)
  mine.timer = undefined
  bump(mine)
  clearExpanded()
  set(openModel, null)
  const pager = read(turnPager)
  if (pager.loading) set(turnPager, { ...pager, loading: false })
  void updateUsage(mine, 'refresh')
}

function onSession(state: FocusState, id: string): void {
  if (read(confirmingWorkspace) || state !== read(focus) || state.kind !== 'multiple' || read(target)?.sessionId === id) return
  const mine = current()
  const destination = makeTarget(state.environmentId, id)
  bump(mine)
  set(target, destination)
  clearReport()
  set(phase, 'loading')
  void updateUsage(mine, 'boot', destination)
}

function onTurn(entry: HeldReport, turn: Turn): void {
  if (visibleHeld() !== entry || read(stale) || read(refreshing)) return
  const ids = openedIds(entry)
  const opening = !ids.includes(turn.id)
  const next = opening ? [...ids, turn.id].slice(-maxOpenTurns) : ids.filter((id) => id !== turn.id)
  const original = read(contentTarget)
  if (original?.requestId && !next.includes(original.turnId)) clearContent()
  set(openTurns, next.map((turnId) => ({ ...entry.identity, turnId })))
  set(requestState, new Map([...read(requestState)].filter(([id]) => next.includes(id))))
  if (opening) void loadRequests(current(), entry, turn)
}

function moveTurnPage(entry: HeldReport, delta: number): void {
  if (visibleHeld() !== entry || read(stale)) return
  const pager = read(turnPager)
  if (pager.loading || read(refreshing)) return
  const index = pager.index + delta
  if (index >= 0 && index < pager.pages.length) {
    clearExpanded()
    set(turnPager, { ...pager, index, error: null })
  } else if (delta > 0) void loadOlder(current())
}

export function setup(ctx: PanelContext): void {
  const mine: Run = {
    controller: new AbortController(), epoch: 0, update: null, disposed: false,
    timer: undefined, poll: undefined, workspaceMissing: false, agentEvents: new Map()
  }
  run = mine
  const quota: QuotaControls = {
    controllers: { codex: new AbortController(), antigravity: new AbortController() }, disposed: false, activation: 0
  }
  quotaControls = quota
  ctx.signal.addEventListener('abort', () => {
    mine.disposed = true
    clearTimeout(mine.timer)
    clearInterval(mine.poll)
    mine.poll = undefined
    cancelUpdate(mine)
    mine.controller.abort()
    contentController?.abort()
    contentController = null
    quota.disposed = true
    for (const controller of Object.values(quota.controllers)) controller.abort()
    if (quotaControls === quota) quotaControls = null
  }, { once: true })
  mine.poll = setInterval(() => {
    if (mine.disposed || !read(ctx.visible) || mine.workspaceMissing) return
    if (mine.timer !== undefined || mine.update !== null || read(refreshing)) return
    const currentPhase = read(phase)
    if (currentPhase === 'unsupported' || read(focus)?.kind === 'remote_unavailable') return
    void updateUsage(mine, 'event')
  }, pollIntervalMs)
  ctx.subscriptions.push(
    on('workspace.changed', ({ context }) => {
      if (mine.disposed) return
      const key = workspaceKey(context?.workspaceId, context?.displayName ?? null)
      const first = mine.workspaceKey === undefined
      const previous = read(focus)
      const before = mine.workspaceKey ?? (previous ? workspaceKey(previous.workspaceId, previous.workspaceName) : undefined)
      const changed = (before !== undefined && before !== key) || (!context && !mine.workspaceMissing)
      mine.workspaceKey = key
      mine.workspaceId = context?.workspaceId
      mine.workspaceMissing = context === null
      if (changed) {
        cancelUpdate(mine)
        bump(mine)
        mine.agentEvents.clear()
        resetSessionList()
        set(target, null)
        set(focus, context ? null : noWorkspace)
        followWorkspace(context ? null : noWorkspace)
        clearReport()
        set(errorText, null)
        set(refreshing, false)
        set(phase, context ? 'loading' : 'empty')
        set(confirmingWorkspace, false)
      } else if (!first && context) {
        // The event has no host ID. Hide the cache until the new probe confirms the snapshot.
        set(confirmingWorkspace, true)
        followWorkspace(null)
        cancelUpdate(mine)
      }
      // The first event supplies the subscription's initial context, covered by boot.
      if (!first || changed) scheduleFocus(mine)
    }),
    on('agent.status.changed', (event) => {
      const workspaceId = mine.workspaceId ?? read(focus)?.workspaceId
      if (mine.disposed || mine.workspaceMissing ||
          (workspaceId && event.workspaceId && event.workspaceId !== workspaceId)) return
      const signature = JSON.stringify([event.sessionId, event.title, event.state, event.mainAgent?.state, event.mainAgent?.stateStartedAt])
      if (mine.agentEvents.get(event.paneKey) === signature) return
      mine.agentEvents.set(event.paneKey, signature)
      scheduleFocus(mine)
    })
  )
  // An initial null-context event may have arrived synchronously during subscription.
  if (mine.timer === undefined) void updateUsage(mine, 'boot')
}

const usageFields = [
  ['input', '输入', 'neutral'],
  ['output', '输出', 'accent'],
  ['cacheRead', '缓存读', 'success'],
  ['cacheWrite', '缓存写', 'warning']
] as const

type UsageKey = (typeof usageFields)[number][0]

function percentLabel(usage: Usage, key: UsageKey, exact: boolean): string | null {
  const value = usage[key]
  if (value === null || value === 0) return null
  if (exact && Math.abs(Math.trunc(value)) >= 1_000_000) return null
  if (usageFields.some(([name]) => usage[name] === null)) return null
  const sum = usageFields.reduce((total, [name]) => total + (usage[name] ?? 0), 0)
  if (sum <= 0) return null
  const rounded = Math.round((value / sum) * 1000) / 10
  if (rounded <= 0) return null
  return `${Number.isInteger(rounded) ? String(rounded) : rounded.toFixed(1)}%`
}

function cacheShare(usage: Usage): number | null {
  if (usage.cacheRead === null || usage.cacheRead <= 0 || usage.input === null) return null
  const total = usage.input + usage.cacheRead
  if (total <= 0) return null
  return Math.min(100, (usage.cacheRead / total) * 100)
}

/** A finished session with no requests has a known zero. Anything partial stays unknown. */
function confirmedTotal(page: Report): number | null {
  if (page.requestCount === 0) return page.partial ? null : 0
  return page.usage.total
}

const normalStops = new Set(['stop', 'end_turn', 'tool_use', 'toolUse', 'tool_calls'])

function stopBadge(reason: string | null): { label: string; tone: Tone } | null {
  if (!reason || normalStops.has(reason)) return null
  if (reason === 'length' || reason === 'max_tokens') return { label: '长度截断', tone: 'warning' }
  if (reason === 'error') return { label: '请求异常', tone: 'danger' }
  if (reason === 'aborted' || reason === 'cancelled') return { label: '已中止', tone: 'danger' }
  return { label: clip(reason, 12), tone: 'neutral' }
}

function turnHeading(turn: Turn, exact: boolean): string {
  const total = exact ? formatExact(turn.usage.total) : formatCompact(turn.usage.total)
  return turn.number === 0 ? `首条消息前 · ${total}` : `第 ${turn.number} 轮 · ${total}`
}

function turnDescription(turn: Turn, exact: boolean): string {
  const gap = turn.requestCount - turn.measuredRequests
  const count = gap > 0 ? `${turn.requestCount} 次请求(${gap}未计)` : `${turn.requestCount} 次请求`
  const parts = [count]
  const cost = formatCost(turn.usage.cost, exact)
  if (cost) parts.push(cost)
  if (turn.at !== null) parts.push(formatAgo(turn.at))
  return parts.join(' · ')
}

function requestParts(usage: Usage, exact: boolean): string {
  const fields = [
    ['input', '入'],
    ['output', '出'],
    ['cacheRead', '读'],
    ['cacheWrite', '写']
  ] as const
  const parts: string[] = []
  for (const [key, label] of fields) {
    const value = usage[key]
    if (!exact && (value === null || value === 0)) continue
    parts.push(`${label} ${formatExact(value)}`)
  }
  return parts.join(' · ')
}

function quadrant(usage: Usage, key: UsageKey, label: string, tone: Tone, exact: boolean, showShare: boolean) {
  const value = usage[key]
  const quiet = value === null || value === 0
  const percent = showShare ? percentLabel(usage, key, exact) : null
  return (
    <Box key={key} padding="xs" radius="sm" background="muted">
      <Stack gap="none">
        <Row justify="between" align="center" gap="xs">
          <Text size="xs" muted>
            {label}
          </Text>
          {percent ? (
            <Text size="xs" muted>
              {percent}
            </Text>
          ) : null}
        </Row>
        <Text size="sm" weight="semibold" tone={quiet ? 'neutral' : tone} muted={quiet}>
          {exact ? formatExact(value) : formatCompact(value)}
        </Text>
      </Stack>
    </Box>
  )
}

function quadrants(usage: Usage, exact: boolean, showShare = true) {
  return (
    <Grid columns={2} gap="xs">
      {usageFields.map(([key, label, tone]) => quadrant(usage, key, label, tone, exact, showShare))}
    </Grid>
  )
}

const modelPageSize = 5

function models(entry: HeldReport) {
  const { report } = entry
  if (report.requestCount === 0 || report.models.length === 0) return null
  const exact = read(exactNumbers)
  const opened = read(openModel)
  const offset = read(modelPage) * modelPageSize
  const remaining = report.models.length - offset - modelPageSize
  const nameCounts = new Map<string, number>()
  for (const { model } of report.models) if (model) nameCounts.set(model, (nameCounts.get(model) ?? 0) + 1)
  const move = (delta: number) => {
    if (visibleHeld() !== entry) return
    set(openModel, null)
    set(modelPage, read(modelPage) + delta)
  }
  return (
    <Stack gap="xs">
      <Row justify="between" align="center">
        <Text size="xs" muted>活跃模型总用量</Text>
        <Text size="xs" muted>{`${report.models.length} 个模型`}</Text>
      </Row>
      {report.models.slice(offset, offset + modelPageSize).map((item) => {
        const { key, provider, model, usage, requestCount, measuredRequests } = item
        const unknown = key === 'unknown' || model === null
        const full = unknown ? '未知模型' : provider ? `${provider} / ${model}` : model
        const short = !unknown && provider && (nameCounts.get(model) ?? 0) > 1 ? `${provider}/${model}` : unknown ? '未知模型' : model
        const total = exact ? formatExact(usage.total) : formatCompact(usage.total)
        const measured = `${measuredRequests}/${requestCount} 次已测`
        const share = modelShare(report, item)
        const cost = formatCost(usage.cost, exact)
        const desc = [share ?? measured, `${requestCount} 次请求`, cost].filter(Boolean).join(' · ')
        const isOpen = opened?.key === key && matchesReport(opened, entry.identity)
        return (
          <Collapsible key={key} title={`${clip(short, 46)} · ${total}`} description={desc}
            open={isOpen} onChange={(open) => {
              if (visibleHeld() === entry) set(openModel, open ? { ...entry.identity, key } : null)
            }}>
            {isOpen ? (
              <Box padding="xs" radius="sm" background="muted">
                <Stack gap="xs">
                  <Text size="xs" muted={unknown}>{clip(full, 1024)}</Text>
                  <Text size="xs" muted>{`请求 ${measured}`}</Text>
                  {quadrants(usage, exact, !report.partial && measuredRequests === requestCount)}
                  <Text size="xs" muted={usage.cost === null || usage.cost === 0}>{`估算费用 ${cost ?? '—'}`}</Text>
                </Stack>
              </Box>
            ) : null}
          </Collapsible>
        )
      })}
      {offset > 0 || remaining > 0 ? (
        <Row gap="xs" wrap>
          {offset > 0 ? <Button size="xs" variant="ghost" onPress={() => move(-1)}>上一组模型</Button> : null}
          {remaining > 0 ? <Button size="xs" variant="ghost" onPress={() => move(1)}>{offset === 0 ? `展开其余 ${remaining} 个模型` : '下一组模型'}</Button> : null}
        </Row>
      ) : null}
    </Stack>
  )
}

function turnSummary(turn: Turn, exact: boolean) {
  const fields: { label: string; key: UsageKey; tone: Tone }[] = [
    { label: '入', key: 'input', tone: 'neutral' },
    { label: '出', key: 'output', tone: 'accent' },
    { label: '读', key: 'cacheRead', tone: 'success' },
    { label: '写', key: 'cacheWrite', tone: 'warning' }
  ]
  return (
    <Row gap="xs" wrap>
      {fields.map((field, index) => {
        const value = turn.usage[field.key]
        const quiet = value === null || value === 0
        const text = `${index === 0 ? '' : '· '}${field.label} ${exact ? formatExact(value) : formatCompact(value)}`
        return (
          <Text key={field.key} size="xs" tone={quiet ? 'neutral' : field.tone} muted={quiet}>
            {text}
          </Text>
        )
      })}
    </Row>
  )
}

const blockLabels: Record<ContentBlock['kind'], { label: string; tone: Tone }> = {
  user: { label: '用户', tone: 'neutral' },
  assistant: { label: '助手', tone: 'accent' },
  thinking: { label: '思考', tone: 'neutral' },
  tool_call: { label: '调用', tone: 'warning' },
  tool_result: { label: '结果', tone: 'success' }
}

function contentMatches(target: ContentTarget | null, entry: HeldReport, turnId: string, requestId: string | null): boolean {
  return !!target && matchesReport(target, entry.identity) && target.turnId === turnId && target.requestId === requestId
}

function contentButton(entry: HeldReport, turnId: string, requestId: string | null) {
  const open = contentMatches(read(contentTarget), entry, turnId, requestId)
  return (
    <Button key={`content:${requestId === null ? 'turn' : 'request'}`} size="xs" variant="ghost" onPress={() => {
      if (visibleHeld() !== entry) return
      if (contentMatches(read(contentTarget), entry, turnId, requestId)) clearContent()
      else void loadContent(current(), entry, turnId, requestId)
    }}>{open ? '收起原文' : '展开原文'}</Button>
  )
}

function contentSection(entry: HeldReport, turnId: string, requestId: string | null) {
  const view = read(contentView)
  if (!view || !contentMatches(view.target, entry, turnId, requestId)) return null
  if (view.kind === 'loading') return (
    <Row gap="xs" align="center">
      <Spinner label="加载原文" labelHidden />
      <Text size="xs" muted>加载已记录内容…</Text>
    </Row>
  )
  if (view.kind === 'error') return (
    <Callout tone="danger" icon="error" title="原文读取失败">
      <Stack gap="xs">
        <Text size="xs">{view.message}</Text>
        <Button size="xs" variant="outline" onPress={() => void loadContent(current(), entry, turnId, requestId)}>重试原文</Button>
      </Stack>
    </Callout>
  )
  return (
    <Box padding="xs" radius="sm" background="muted" border maxHeight={280} scroll="y">
      <Stack gap="xs">
        {view.blocks.length === 0 ? <Text size="xs" muted>日志中未记录可展示的文本内容。</Text> : null}
        {view.blocks.map((block, index) => {
          const isTurnView = requestId === null
          const isFinalReply = isTurnView && block.kind === 'assistant' && index === view.blocks.length - 1
          const { label, tone } = isFinalReply ? { label: '最终回复', tone: 'accent' as Tone } : blockLabels[block.kind]
          const tool = block.kind === 'tool_call' || block.kind === 'tool_result'
          if (isTurnView && block.kind === 'tool_call') {
            return (
              <Row key={index} gap="xs" align="center">
                <Badge tone="neutral">{block.label ? clip(block.label, 20) : '步骤'}</Badge>
                <Box grow shrink>
                  <Text size="xs" muted truncate>{block.text}</Text>
                </Box>
              </Row>
            )
          }
          const title = tool && block.label ? `${label} · ${clip(block.label, 60)}` : label
          return (
            <Stack gap="xs" key={index}>
              {index > 0 ? <Separator /> : null}
              <Row><Badge tone={tone}>{title}</Badge></Row>
              {tool ? <CodeView code={block.text} wrap maxHeight="sm" /> : <Text size="xs" muted={block.kind === 'thinking'}>{block.text}</Text>}
              {block.truncated ? <Text size="xs" tone="warning">（此块内容已截断）</Text> : null}
            </Stack>
          )
        })}
        {view.truncated ? <Text size="xs" tone="warning">已达展示上限，部分记录未完整加载</Text> : null}
      </Stack>
    </Box>
  )
}

function requestCard(entry: HeldReport, turn: Turn, request: UsageRequest, exact: boolean) {
  const parts = requestParts(request.usage, exact)
  const duration = formatDuration(request.durationMs)
  const cost = formatCost(request.usage.cost, true)
  const stop = stopBadge(request.stopReason)
  const total = request.usage.total
  const toolNames = [...new Set(request.toolCalls.map((name) => name.trim()).filter(Boolean))]
  const meta = exact
    ? [duration ?? '耗时 —', cost ?? '费用 —'].join(' · ')
    : [duration, cost].filter((item) => item !== null).join(' · ')
  return (
    <Box key={request.id} padding="xs" radius="sm" background="muted">
      <Stack gap="xs">
        <Row justify="between" align="center" gap="xs">
          <Box grow shrink>
            <Text size="xs" truncate muted={!request.model}>
              {request.model ? clip(request.model, 96) : '未知模型'}
            </Text>
          </Box>
          <Text size="xs" muted={total === null}>
            {total === null ? '—' : formatExact(total)}
          </Text>
        </Row>
        {parts ? (
          <Text size="xs" muted>
            {parts}
          </Text>
        ) : null}
        {exact ? (
          <Text size="xs" muted>
            {formatRequestTime(request.at)}
          </Text>
        ) : null}
        {meta || stop ? (
          <Row justify="between" align="center" gap="xs">
            {meta ? (
              <Text size="xs" muted>
                {meta}
              </Text>
            ) : null}
            {stop ? <Badge tone={stop.tone}>{stop.label}</Badge> : null}
          </Row>
        ) : null}
        {toolNames.length > 0 ? (
          <Row gap="xs" wrap>
            {toolNames.slice(0, 4).map((name) => <Badge key={name}>{clip(name, 32)}</Badge>)}
            {toolNames.length > 4 ? <Badge>{`+${toolNames.length - 4}`}</Badge> : null}
          </Row>
        ) : null}
        {request.outputPreview ? <Text size="xs" muted truncate>{clip(request.outputPreview, 90)}</Text> : null}
        {request.hasContent ? <Row>{contentButton(entry, turn.id, request.id)}</Row> : null}
        {contentSection(entry, turn.id, request.id)}
      </Stack>
    </Box>
  )
}

function requestPager(entry: HeldReport, turn: Turn, pager: Pager<UsageRequest>) {
  const canPrev = pager.index > 0
  const canNext = pager.index + 1 < pager.pages.length || pager.hasMore
  if ((!canPrev && !canNext) || pager.pages.length === 0) return null
  return (
    <Row gap="xs" align="center" wrap>
      {canPrev ? (
        <Button size="xs" variant="ghost" disabled={pager.loading} onPress={() => moveRequestPage(entry, turn, -1)}>
          上一页请求
        </Button>
      ) : null}
      <Text size="xs" muted>
        {pager.loading ? '加载更多请求…' : '请求第 ' + (pager.index + 1) + ' 页'}
      </Text>
      {canNext ? (
        <Button size="xs" variant="ghost" disabled={pager.loading} onPress={() => moveRequestPage(entry, turn, 1)}>
          下一页请求
        </Button>
      ) : null}
    </Row>
  )
}

function turnBody(entry: HeldReport, turn: Turn) {
  const pager = read(requestState).get(turn.id)
  const exact = read(exactNumbers)
  const loading = !pager || (pager.loading && pager.pages.length === 0)
  return (
    <Stack gap="sm">
      {turnSummary(turn, exact)}
      {loading ? (
        <Row gap="xs" align="center">
          <Spinner label="加载请求" labelHidden />
          <Text size="xs" muted>
            加载逐请求明细…
          </Text>
        </Row>
      ) : null}
      {pager?.error ? (
        <Callout tone="danger" icon="error" title="请求明细失败">
          <Stack gap="xs">
            <Text size="xs">{pager.error}</Text>
            <Button
              size="xs"
              variant="outline"
              disabled={pager.loading}
              onPress={() => void loadRequests(current(), entry, turn)}
            >
              重试请求
            </Button>
          </Stack>
        </Callout>
      ) : null}
      {pager?.pages[pager.index]?.map((item) => requestCard(entry, turn, item, exact))}
      {pager ? requestPager(entry, turn, pager) : null}
    </Stack>
  )
}

function tools(locked: boolean) {
  const exact = read(exactNumbers)
  const hasSession = visibleHeld() !== null
  const slots = read(quotaSlots)
  // Exact mode also drives local quota figures once either source has answered.
  const hasQuota = slots.codex.result !== null || slots.antigravity.result !== null
  return (
    <Row gap="xs" align="center">
      <Button
        size="xs"
        variant={exact ? 'outline' : 'ghost'}
        tone={exact ? 'accent' : 'neutral'}
        disabled={!hasSession && !hasQuota}
        onPress={() => set(exactNumbers, !read(exactNumbers))}
      >
        精确
      </Button>
      {read(refreshing) ? <Spinner label="刷新中" labelHidden /> : (
        <IconButton
          icon="refresh"
          label="刷新工作区与会话用量"
          tooltip="重新探测当前工作区并刷新 Pi 会话用量"
          size="xs"
          variant="ghost"
          disabled={locked || !hasSession}
          onPress={onRefresh}
        />
      )}
    </Row>
  )
}

const agentStatus: Record<FocusAgent['state'], { label: string; tone: Tone }> = {
  working: { label: '运行中', tone: 'accent' },
  waiting: { label: '等待', tone: 'warning' },
  blocked: { label: '待确认', tone: 'danger' },
  done: { label: '已完成', tone: 'neutral' }
}

function agentTitle(agent: FocusAgent): string {
  return clip(agent.title, 80) || `Pi · ${clip(agent.sessionId, 8)}`
}

function switcher(state: FocusState) {
  const agents = state.activeSessions
  const selected = read(target)?.sessionId
  const expanded = read(showMoreSessions)
  const size = 20
  const pages = Math.ceil(agents.length / size)
  const index = Math.min(read(sessionPage), pages - 1)
  const shown = expanded ? agents.slice(index * size, (index + 1) * size) : agents.slice(0, 4)
  const chosen = agents.find((agent) => agent.sessionId === selected)
  if (!expanded && chosen && !shown.includes(chosen)) shown[3] = chosen
  return (
    <Stack gap="xs">
      <Text size="xs" muted>{`当前工作区有 ${agents.length} 个 Pi 会话（无法感知标签页焦点）`}</Text>
      <List label="活跃 Pi 会话">
        {shown.map((agent) => {
          const status = agentStatus[agent.state]
          const last = agent.lastPrompt && clip(agent.lastPrompt, 80)
          return (
            <ListItem key={agent.sessionId} title={agentTitle(agent)}
              description={last ? `最新：${last}` : undefined} current={agent.sessionId === selected}
              onPress={() => onSession(state, agent.sessionId)}>
              <Row gap="xs" align="center" wrap>
                <Badge tone={status.tone}>{status.label}</Badge>
                {agent.turnCount !== null ? <Text size="xs" muted>{`${agent.turnCount} 轮 ·`}</Text> : null}
                <RelativeTime at={agent.updatedAt ?? agent.stateStartedAt} muted />
              </Row>
            </ListItem>
          )
        })}
      </List>
      {agents.length > 4 ? (
        <Row gap="xs" wrap>
          {expanded && index > 0 ? <Button size="xs" variant="ghost" onPress={() => set(sessionPage, index - 1)}>上一组会话</Button> : null}
          {expanded && index + 1 < pages ? <Button size="xs" variant="ghost" onPress={() => set(sessionPage, index + 1)}>下一组会话</Button> : null}
          <Button size="xs" variant="ghost" onPress={() => {
            set(showMoreSessions, !expanded)
            set(sessionPage, 0)
          }}>{expanded ? '收起会话列表' : `展开其余 ${agents.length - 4} 个会话`}</Button>
        </Row>
      ) : null}
    </Stack>
  )
}

const quotaLabels: Record<LocalQuotaSource, { idle: string; active: string; tip: string; loading: string }> = {
  codex: { idle: '刷新 Codex 额度', active: '正在刷新 Codex 额度', tip: '重新读取工作区所属设备的 Codex 账户额度', loading: '加载 Codex 额度' },
  antigravity: { idle: '刷新 Antigravity 额度', active: '正在刷新 Antigravity 额度', tip: '查询工作区所属设备上 Pi Antigravity 已链接账户的最新额度', loading: '加载 Antigravity 快照' }
}

function quotaStatus(source: LocalQuotaSource, slot: QuotaSlot): { label: string; tone: Tone } | null {
  if (slot.problem) return { label: slot.problem.badge, tone: slot.problem.tone }
  const result = slot.result
  if (!result) return null
  if (result.issue) {
    const copy = issueCopy(source, result.issue)
    return { label: copy.badge, tone: copy.tone }
  }
  const broken = result.accounts.filter((account) => account.issue !== null)
  if (broken.length > 0 && broken.length < result.accounts.length) return { label: '部分异常', tone: 'warning' }
  if (broken.length > 0 && broken.length === result.accounts.length) {
    const copy = issueCopy(source, broken[0]!.issue)
    return { label: copy.badge, tone: copy.tone }
  }
  if (slot.expired) return { label: '已过期', tone: 'warning' }
  if (!result.accounts.some(hasQuotaNumbers)) return { label: '数值未知', tone: 'neutral' }
  if (result.accounts.length >= 2) return { label: `${result.accounts.length} 个账户`, tone: 'neutral' }
  return null
}

function quotaSectionSummary(slots: QuotaSlots, exact: boolean, mode: QuotaDisplay): string {
  const parts = quotaSources.map((source) => {
    const slot = slots[source]
    const name = quotaSourceName[source]
    const result = slot.result
    if (!result) return `${name} ${slot.problem?.badge ?? '读取中'}`
    const badge = slot.expired ? '（已过期）' : ''
    if (!result.accounts.some(hasQuotaNumbers)) return `${name} ${quotaStatus(source, slot)?.label ?? '数值未知'}`
    return `${name}${badge} ${quotaHeadline(result, exact, mode, 1)}`
  })
  return clip(parts.join(' · '), 400)
}

function snapshotHelp() {
  return <Text size="xs" muted>{read(focus)?.environmentId
    ? '点击右上角刷新，查询工作区所属设备的 Antigravity 账户。若登录过期，请在该设备更新登录。'
    : '点击右上角刷新，查询本机 Pi Antigravity 已链接账户。若登录已过期，先更新该账户的登录。'}</Text>
}

function quotaReset(source: LocalQuotaSource, at: number | null, exact: boolean) {
  if (at === null) return (
    <Text size="xs" muted>重置 —</Text>
  )
  if (at <= Date.now()) return (
    <Text size="xs" tone="warning">
      原定重置时刻已过（<RelativeTime at={at} format="short" tone="warning" />{exact ? ` · ${quotaResetStamp(at, true)}` : ''}）{source === 'codex' ? '，请刷新确认' : ''}
    </Text>
  )
  return (
    <Text size="xs" muted>
      重置于 <RelativeTime at={at} format="short" muted />（{quotaResetStamp(at, exact)}）
    </Text>
  )
}

function quotaWindow(source: LocalQuotaSource, accountLabel: string | null, pool: LocalQuotaPool, poolName: string | null, window: LocalQuotaWindow, index: number, exact: boolean, mode: QuotaDisplay) {
  const period = quotaPeriod(window.durationMins)
  const used = window.usedPercent
  const remaining = window.remainingPercent
  const exhausted = quotaExhausted(used, remaining)
  const tone = quotaTone(used, remaining)
  const repeatedPeriod = pool.windows.filter((entry) => quotaPeriod(entry.durationMins) === period).length > 1
  const cycle = repeatedPeriod ? `${period}（窗口 ${index + 1}）` : period
  const value = quotaValue(window, mode)
  const text = quotaValueText(value, mode, exact)
  const label = quotaProgressLabel(source, accountLabel, poolName, cycle, text)
  return (
    <Stack key={`${pool.id}:${index}:${period}`} gap="xs">
      <Row justify="between" align="center" gap="xs" wrap>
        <Text size="xs" weight="medium">{period}</Text>
        <Row gap="xs" align="center" wrap>
          <Text size="xs" tone={tone} muted={value === null}>{text}</Text>
          {exhausted ? <Badge tone="danger">已耗尽</Badge> : null}
        </Row>
      </Row>
      {value === null ? null : <Progress label={label} labelHidden value={value} />}
      {quotaReset(source, window.resetsAt, exact)}
    </Stack>
  )
}

function quotaPool(source: LocalQuotaSource, account: LocalQuotaAccount, accountLabel: string | null, pool: LocalQuotaPool, exact: boolean, mode: QuotaDisplay, showThird: boolean) {
  const number = account.pools.indexOf(pool) + 1
  const title = source === 'antigravity' ? antigravityPoolName(pool) ?? '未标注' :
    pool.label ? clip(pool.label, 48) : account.pools.length > 1 ? `共享池 ${number}` : null
  const clippedName = title ? clip(title, 24) : null
  const name = source !== 'antigravity' && pool.label && account.pools.filter((entry) => entry.label && clip(entry.label, 24) === clippedName).length > 1
    ? `${clippedName}（池 ${number}）` : clippedName
  return (
    <Stack key={pool.id} gap="xs">
      {title || showThird ? (
        <Row gap="xs" align="center" wrap>
          {title ? <Box grow shrink><Text size="xs" weight="medium">{title}</Text></Box> : null}
          {showThird ? <Badge tone="neutral">第三方</Badge> : null}
        </Row>
      ) : null}
      {pool.windows.length === 0
        ? <Text size="xs" muted>该共享池暂无可用周期数据（—）</Text>
        : pool.windows.map((window, index) => quotaWindow(source, accountLabel, pool, name, window, index, exact, mode))}
    </Stack>
  )
}

function quotaPools(source: LocalQuotaSource, account: LocalQuotaAccount, accountLabel: string | null, exact: boolean, mode: QuotaDisplay) {
  if (account.pools.length === 0) return <Text size="xs" muted>该账户暂无共享池数据（—）</Text>
  const groups = groupPools(account.pools)
  const grouped = groups[0]?.title !== null
  const singlePool = account.pools.length === 1 && account.pools[0]!.label === null && account.pools[0]!.origin === null
  return (
    <Stack gap="xs">
      {groups.map((group) => group.title === null ? (
        <Stack key={group.key} gap="xs">
          {group.pools.map((pool) => quotaPool(source, account, accountLabel, pool, exact, mode, !grouped && pool.origin === 'third_party' && !singlePool))}
        </Stack>
      ) : (
        <Box key={group.key} padding="xs" radius="sm" background="muted">
          <Stack gap="xs">
            <Text size="xs" weight="medium" muted>{group.title}</Text>
            <Stack gap="xs">
              {group.pools.map((pool) => quotaPool(source, account, accountLabel, pool, exact, mode, false))}
            </Stack>
          </Stack>
        </Box>
      ))}
    </Stack>
  )
}

function quotaAccountExpired(account: LocalQuotaAccount): boolean {
  return account.stale && hasQuotaObservation(account)
}

/** Separate native Text rows per model: a compact glance must never merge two model families. */
function antigravityQuotaSummary(account: LocalQuotaAccount, exact: boolean, mode: QuotaDisplay) {
  const rows = antigravityModelQuotas(account.pools, exact, mode)
  if (rows.length === 0) return <Text size="xs" muted>暂无已确认的 5 小时或 7 天额度</Text>
  return (
    <Row gap="xs" align="start">
      <Text size="xs" muted>{quotaModeLabel(mode)}</Text>
      <Stack gap="none">
        {rows.map((row) => <Text key={row.key} size="xs">{row.text}</Text>)}
      </Stack>
    </Row>
  )
}

function quotaAccountIssue(source: LocalQuotaSource, account: LocalQuotaAccount, exact: boolean, sourceIssue?: LocalQuotaResult['issue']) {
  const expired = quotaAccountExpired(account)
  const copy = account.issue && account.issue !== sourceIssue ? issueCopy(source, account.issue) : null
  if (!copy && !expired) return null
  return (
    <Stack gap="xs">
      {copy && <Text size="xs" tone={copy.tone} muted={copy.tone === 'neutral'}>{copy.message}</Text>}
      {expired ? <Text size="xs" tone="warning">{`该账户数据已过期 · ${quotaDataAge(account.observedAt, exact)}`}</Text> : null}
    </Stack>
  )
}

function quotaAccounts(source: LocalQuotaSource, result: LocalQuotaResult, exact: boolean, mode: QuotaDisplay) {
  const accounts = result.accounts
  if (accounts.length === 0) return <Text size="xs" muted>该来源暂未返回账户数据（无可用数据，不计为 0%）。</Text>
  if (accounts.length === 1) {
    const account = accounts[0]!
    return (
      <Stack gap="xs">
        {quotaAccountIssue(source, account, exact, result.issue)}
        {quotaPools(source, account, account.label ? clip(account.label, 24) : null, exact, mode)}
      </Stack>
    )
  }
  const selected = read(quotaAccountOpen)[source]
  const defaultAccount = quotaSummaryAccount(result) ?? accounts[0]!
  const shown = read(quotaShowMore)[source] ? accounts : accounts.slice(0, 4)
  const expanded = selected === null ? null : shown.some((account) => account.id === selected) ? selected
    : shown.includes(defaultAccount) ? defaultAccount.id : shown[0]?.id
  const remaining = accounts.length - 4
  return (
    <Stack gap="xs">
      {shown.map((account, index) => {
        const open = expanded === account.id
        const name = clip(quotaAccountName(account, index), 32)
        const copy = account.issue ? issueCopy(source, account.issue) : null
        const title = [name, copy?.badge, quotaAccountExpired(account) ? '已过期' : null].filter(Boolean).join(' · ')
        const description = `${quotaPoolsHeadline(account.pools, exact, mode)} · ${quotaDataAge(account.observedAt, exact)}`
        return (
          <Collapsible key={account.id} title={title} description={clip(description, 240)} open={open}
            onChange={(next) => set(quotaAccountOpen, { ...read(quotaAccountOpen), [source]: next ? account.id : null })}>
            {open && (
              <Stack gap="xs">
                {quotaAccountIssue(source, account, exact)}
                {quotaPools(source, account, name, exact, mode)}
              </Stack>
            )}
          </Collapsible>
        )
      })}
      {remaining > 0 && (
        <Button size="xs" variant="ghost" onPress={() => set(quotaShowMore, { ...read(quotaShowMore), [source]: !read(quotaShowMore)[source] })}>
          {shown.length === accounts.length ? '收起其余账户' : `展开其余 ${remaining} 个账户`}
        </Button>
      )}
    </Stack>
  )
}

function antigravityAccounts(result: LocalQuotaResult, exact: boolean, mode: QuotaDisplay) {
  const source = 'antigravity'
  const accounts = result.accounts
  if (accounts.length === 0) return <Text size="xs" muted>该来源暂未返回账户数据（无可用数据，不计为 0%）。</Text>
  const shown = read(quotaShowMore)[source] ? accounts : accounts.slice(0, 4)
  const openAccounts = read(antigravityOpenAccounts)
  const switching = read(antigravitySwitch)
  const busy = switching !== null && switching.pending
  const remaining = accounts.length - 4
  return (
    <Stack gap="xs">
      {shown.map((account, index) => {
        const name = account.displayName ?? clip(quotaAccountName(account, index), 32)
        const open = openAccounts.has(account.id)
        const issue = account.issue && issueCopy(source, account.issue)
        const pending = switching !== null && switching.pending && switching.accountId === account.id
        return (
          <Stack key={account.id} gap="xs">
            <Stack gap="none">
              <Row justify="between" align="center" gap="xs">
                <Box grow shrink minWidth={0}>
                  <Row align="center" gap="xs" wrap>
                    <Text size="xs" weight="medium" truncate>{name}</Text>
                    {issue ? <Badge tone={issue.tone}>{issue.badge}</Badge> : null}
                    {quotaAccountExpired(account) ? <Badge tone="warning">已过期</Badge> : null}
                  </Row>
                </Box>
                {quotaControls?.scope && quotaControls.scope !== 'unresolved' && antigravitySwitchable(account) ? (
                  <Row gap="xs" align="center">
                    {pending ? <Spinner label="正在切换 Antigravity 账户" labelHidden /> : null}
                    <Button key={`switch:${account.id}`} size="xs" variant="ghost" disabled={busy} tooltip="把这个账户设为当前工作区设备上 Pi Antigravity 的当前账户"
                      onPress={() => void switchAntigravityAccount(account)}>
                      {pending ? '切换中…' : '切换'}
                    </Button>
                  </Row>
                ) : null}
                <IconButton icon={open ? 'collapse' : 'expand'} label={`${open ? '收起' : '展开'}账户详情：${name}`}
                  size="xs" variant="ghost" onPress={() => {
                    const next = new Set(read(antigravityOpenAccounts))
                    if (next.has(account.id)) next.delete(account.id)
                    else next.add(account.id)
                    set(antigravityOpenAccounts, next)
                  }} />
              </Row>
              {antigravityQuotaSummary(account, exact, mode)}
              <Text size="xs" muted>{quotaDataAge(account.observedAt, exact)}</Text>
            </Stack>
            {open ? (
              <Stack gap="xs">
                {quotaAccountIssue(source, account, exact, result.issue)}
                {quotaPools(source, account, name, exact, mode)}
              </Stack>
            ) : null}
            {switching?.failed && switching.accountId === account.id ? (
              <Text size="xs" tone="warning">切换未完成，仍显示原账户与上次结果。请刷新以确认设备上的当前账户。</Text>
            ) : null}
          </Stack>
        )
      })}
      {remaining > 0 && (
        <Button size="xs" variant="ghost" onPress={() => set(quotaShowMore, { ...read(quotaShowMore), [source]: !read(quotaShowMore)[source] })}>
          {shown.length === accounts.length ? '收起其余账户' : `展开其余 ${remaining} 个账户`}
        </Button>
      )}
    </Stack>
  )
}

function quotaSubline(slot: QuotaSlot, refreshing: boolean, exact: boolean): string {
  const result = slot.result
  const parts: string[] = []
  if (result) {
    const account = quotaSummaryAccount(result)
    parts.push(quotaDataAge(account ? account.observedAt : result.observedAt, exact))
    if (result.accounts.length > 1 && account) {
      parts.push(clip(quotaAccountName(account, result.accounts.indexOf(account)), 24))
    } else if (result.accounts[0]?.label) {
      parts.push(clip(result.accounts[0].label, 24))
    }
  }
  if (refreshing) parts.push('正在刷新…')
  if (slot.problem && result) parts.push('刷新未成功，仍显示上次结果')
  else if (slot.expired) parts.push('数据已过期')
  return clip(parts.join(' · ') || '当前设备读取 · 额度按账户共享', 240)
}

/** The card header names the account this device reports as current, or says it is unconfirmed. */
function antigravityActiveLine(result: LocalQuotaResult | null) {
  if (!result) return null
  const active = antigravityActive(result)
  if (active.kind === 'known') {
    const account = result.accounts.find((entry) => entry.active === true)
    const needsLogin = account?.issue === 'auth_required' || account?.issue === 'expired'
    const unverified = !needsLogin && (account?.observedAt == null || account.stale)
    return (
      <Box grow shrink minWidth={0}>
        <Row gap="xs" align="center" wrap>
          <Text size="xs" muted truncate>{`当前账户 ${clip(active.name, 40)}`}</Text>
          {needsLogin ? <Badge tone="warning">登录已失效</Badge> : unverified ? <Badge tone="neutral">登录未验证</Badge> : null}
        </Row>
      </Box>
    )
  }
  // Without a verified flag the order of the rows says nothing about which account is current.
  return <Text size="xs" muted>{active.kind === 'none' ? '当前账户未识别' : '当前账户未确认'}</Text>
}

function quotaSourceCard(source: LocalQuotaSource, hasSession: boolean, mode: QuotaDisplay) {
  const slot = read(quotaSlots)[source]
  const refreshing = read(quotaRefreshing)[source]
  const exact = read(exactNumbers)
  const state = read(focus)
  // The owning device is unknown, so a refresh here could only read this machine instead.
  const unresolved = state?.kind === 'remote_unavailable'
  const labels = quotaLabels[source]
  const open = source === 'codex' && (read(quotaCodexOpen) ?? !hasSession)
  const result = slot.result
  const status = quotaStatus(source, slot)
  const expired = slot.expired && status?.label !== '已过期'
  const resultIssue = result?.issue ? issueCopy(source, result.issue) : null
  const showSnapshotHelp = source === 'antigravity' && (slot.problem?.snapshotHelp || slot.expired || resultIssue?.snapshotHelp || result?.accounts.some((account) =>
    quotaAccountExpired(account) || (account.issue !== null && issueCopy(source, account.issue).snapshotHelp) || (hasQuotaObservation(account) && account.pools.some((pool) =>
      pool.windows.some((window) => window.resetsAt !== null && window.resetsAt <= Date.now())))))
  const resultContent = result && (source === 'antigravity' || open) ? (
    <Stack gap="xs">
      {slot.problem && (
        <Callout tone="warning" icon="warning" title="刷新未成功，仍显示上次结果">
          <Text size="xs">{slot.problem.message}</Text>
        </Callout>
      )}
      {resultIssue && <Text size="xs" tone={resultIssue.tone} muted={resultIssue.tone === 'neutral'}>{resultIssue.message}</Text>}
      {source === 'antigravity' ? antigravityAccounts(result, exact, mode) : quotaAccounts(source, result, exact, mode)}
      {showSnapshotHelp && snapshotHelp()}
    </Stack>
  ) : null
  return (
    <Box key={`quota:${source}`} padding="xs" radius="sm" background="card" border>
      <Stack gap="xs">
        <Row justify="between" align="center" gap="xs">
          <Box grow shrink>
            <Row gap="xs" align="center" wrap>
              <Text size="xs" weight="semibold">{quotaSourceName[source]}</Text>
              {state?.environmentId ? <Badge tone="accent">{clip(state.hostName, 24)}</Badge> : null}
              {source === 'antigravity' ? antigravityActiveLine(result) : null}
              {status ? <Badge tone={status.tone}>{status.label}</Badge> : null}
              {expired ? <Badge tone="warning">已过期</Badge> : null}
            </Row>
          </Box>
          <Row gap="xs" align="center">
            {refreshing ? <Spinner key="activity" label={labels.active} labelHidden /> : null}
            <IconButton key="refresh" icon="refresh" label={refreshing ? labels.active : labels.idle}
              tooltip={unresolved ? '工作区设备未确认，请先刷新工作区' : labels.tip}
              size="xs" variant="ghost" disabled={unresolved} onPress={() => void loadQuota(source, true)} />
          </Row>
        </Row>
        {result === null && slot.phase === 'loading' ? <Skeleton shape="text" lines={2} label={labels.loading} /> : null}
        {result === null && slot.phase === 'error' && slot.problem ? (
          <Stack gap="xs">
            <Text size="xs" tone={slot.problem.tone} muted={slot.problem.tone === 'neutral'}>{slot.problem.message}</Text>
            {showSnapshotHelp ? snapshotHelp() : null}
          </Stack>
        ) : null}
        {result && source === 'codex' ? (
          <Collapsible title={clip(quotaHeadline(result, exact, mode), 200)} description={quotaSubline(slot, refreshing, exact)}
            open={open} onChange={(next) => set(quotaCodexOpen, next)}>
            {resultContent}
          </Collapsible>
        ) : resultContent}
      </Stack>
    </Box>
  )
}

function quotaSection(hasSession: boolean) {
  const slots = read(quotaSlots)
  const exact = read(exactNumbers)
  const mode = read(quotaDisplay)
  const state = read(focus)
  const open = read(quotaSectionOpen) ?? true
  const paired = state !== null && (state.environmentId !== null || state.kind === 'remote_unavailable')
  const named = state !== null && state.environmentId !== null
  const note = named
    ? `Codex 与 Antigravity 随工作区读取「${clip(state.hostName, 40)}」上的账户。切换 Antigravity 账户也会在该设备上执行。`
    : '工作区设备未确认时，Codex 与 Antigravity 都不会改读本机账户。'
  return (
    <Collapsible title="模型额度（随工作区设备）" description={open ? undefined : quotaSectionSummary(slots, exact, mode)} open={open}
      onChange={(next) => set(quotaSectionOpen, next)}>
      {open && <Stack gap="xs">
        {paired ? (
          <Box padding="xs" radius="sm" background="muted">
            <Text size="xs" muted>{note}</Text>
          </Box>
        ) : <Text size="xs" muted>在当前设备读取 Codex 与 Antigravity 账户额度，可能包含其他设备的消耗。</Text>}
        <Switch label="显示剩余额度" checked={mode === 'remaining'}
          onChange={(remaining) => set(quotaDisplay, remaining ? 'remaining' : 'used')} />
        {quotaSourceCard('codex', hasSession, mode)}
        {quotaSourceCard('antigravity', hasSession, mode)}
      </Stack>}
    </Collapsible>
  )
}

function chrome(state: FocusState | null) {
  const remote = state?.environmentId != null || state?.kind === 'remote_unavailable'
  const host = state?.environmentId != null ? clip(state.hostName, 24) : '主机未确认'
  const agent = state?.kind === 'single' ? state.activeSessions[0]! : null
  const status = agent && agentStatus[agent.state]
  return (
    <Stack gap="xs">
      <Row justify="between" align="center" gap="xs">
        <Box grow shrink>
          <Row align="center" gap="xs">
            {state ? <Badge tone={remote ? 'accent' : 'neutral'}>{remote ? `远端 · ${host}` : '本机'}</Badge> : null}
            {state?.workspaceName ? <Box grow shrink><Text size="xs" weight="medium" truncate>{clip(state.workspaceName, 80)}</Text></Box> : null}
          </Row>
        </Box>
        {tools(read(phase) === 'loading' && !visibleHeld())}
      </Row>
      {agent && status ? (
        <Row justify="between" align="center" gap="xs">
          <Box grow shrink><Text size="xs" muted truncate>{`已跟随：${agentTitle(agent)}`}</Text></Box>
          {agent.state !== 'done' ? <Badge tone={status.tone}>{status.label}</Badge> : null}
        </Row>
      ) : null}
      {state?.kind === 'multiple' ? switcher(state) : null}
    </Stack>
  )
}

function hero(page: Report) {
  const exact = read(exactNumbers)
  const usage = page.usage
  const total = confirmedTotal(page)
  const missing = total === null
  const gap = page.requestCount - page.measuredRequests
  const cost = formatCost(usage.cost, exact)
  const progress = cacheShare(usage)
  return (
    <Box padding="sm" radius="md" background="card" border>
      <Stack gap="xs">
        <Row justify="between" align="center" gap="xs">
          <Text size="xs" muted>
            活跃分支总用量
          </Text>
          {cost ? <Badge tone="accent">{cost}</Badge> : null}
        </Row>
        <Row justify="between" align="end" gap="xs">
          <Heading level={1}>{missing ? '—' : formatCompact(total)}</Heading>
          <Text size="xs" muted>
            {missing ? '无总计' : `${formatExact(total)} tok`}
          </Text>
        </Row>
        <Row justify="between" align="center" gap="xs">
          <Text size="xs" muted>
            {`${page.turnCount} 轮 · ${page.requestCount} 次请求`}
          </Text>
          {gap > 0 ? <Badge tone="warning">{`含 ${gap} 次未计入`}</Badge> : null}
        </Row>
        <Separator />
        {progress === null ? null : (
          <Stack gap="xs">
            <Row justify="between" align="center">
              <Text size="xs" muted>
                缓存读占比
              </Text>
              <Text size="xs">{`${Math.round(progress * 10) / 10}%`}</Text>
            </Row>
            <Progress label="缓存读占比" labelHidden value={progress} />
          </Stack>
        )}
        {quadrants(usage, exact)}
      </Stack>
    </Box>
  )
}

function preview(label: string, tone: Tone, text: string | null) {
  return text ? (
    <Row gap="xs" align="start">
      <Badge tone={tone}>{label}</Badge>
      <Box grow shrink><Text size="xs" muted truncate>{clip(text, 90)}</Text></Box>
    </Row>
  ) : null
}

function turnCard(entry: HeldReport, turn: Turn, exact: boolean, open: boolean) {
  const title = turnHeading(turn, exact)
  return (
    <Box key={turn.id} padding="xs" radius="sm" background="card" border>
      <Stack gap="xs">
        <Text size="sm" weight="semibold">{title}</Text>
        <Text size="xs" muted>{turnDescription(turn, exact)}</Text>
        {preview('问', 'neutral', turn.promptPreview)}
        {preview('答', 'accent', turn.answerPreview)}
        {turn.hasContent || turn.requestCount > 0 ? (
          <Row justify="between" gap="xs" wrap>
            {turn.hasContent ? contentButton(entry, turn.id, null) : null}
            {turn.requestCount > 0 ? (
              <Button key={`requests:${turn.id}`} size="xs" variant="ghost" tooltip={title} onPress={() => onTurn(entry, turn)}>
                {`${open ? '收起' : '展开'}请求 (${turn.requestCount})`}
              </Button>
            ) : null}
          </Row>
        ) : null}
        {contentSection(entry, turn.id, null)}
        {open ? turnBody(entry, turn) : null}
      </Stack>
    </Box>
  )
}

function turnList(entry: HeldReport) {
  const page = entry.report
  const exact = read(exactNumbers)
  const pager = read(turnPager)
  const shown = pager.pages[pager.index] ?? []
  const numbered = shown.filter((turn) => turn.number > 0).length
  const start = shown[0]?.number ?? 0
  const range = numbered > 1 ? `${start}–${start - numbered + 1}` : String(start)
  const position = numbered > 0 ? '显示 ' + range + ' / ' + page.turnCount + ' 轮' : '共 ' + page.turnCount + ' 轮'
  const open = openedIds(entry)
  const hasNewer = pager.index > 0
  const hasOlder = pager.index + 1 < pager.pages.length || pager.hasMore
  if (page.requestCount === 0) {
    return (
      <EmptyState
        icon="activity"
        title={page.partial ? '暂无可确认的模型请求' : '暂无模型请求'}
        description={page.partial ? '当前读取结果不完整。' : '该会话尚未记录到模型调用。'}
      />
    )
  }
  return (
    <Stack gap="sm">
      <Row justify="between" align="center" gap="xs">
        <Text size="xs" muted>
          按轮次（最新在前）
        </Text>
        <Text size="xs" muted>
          {position}
        </Text>
      </Row>
      {shown.map((turn) => turnCard(entry, turn, exact, open.includes(turn.id)))}
      {hasNewer || hasOlder ? (
        <Row gap="xs" wrap>
          {hasNewer ? (
            <Button size="sm" variant="ghost" disabled={pager.loading} onPress={() => moveTurnPage(entry, -1)}>
              较新轮次
            </Button>
          ) : null}
          {hasOlder ? (
            <Button size="sm" variant="outline" disabled={pager.loading} onPress={() => moveTurnPage(entry, 1)}>
              {pager.loading ? '加载中…' : '加载更早轮次'}
            </Button>
          ) : null}
        </Row>
      ) : null}
      {pager.error ? (
        <Text size="xs" tone="danger">
          {pager.error}
        </Text>
      ) : null}
    </Stack>
  )
}

function ready(entry: HeldReport) {
  const page = entry.report
  const snapshotChanged = read(stale)
  const error = read(errorText)
  return (
    <Stack gap="sm">
      {snapshotChanged || error ? (
        <Callout tone={error ? 'danger' : 'warning'} icon={error ? 'error' : 'warning'} title={error ? '刷新失败' : '请刷新'}>
          <Stack gap="xs">
            {error ? <Text size="xs">{error}</Text> : null}
            <Text size="xs">{snapshotChanged ? staleMessage : expiredMessage}</Text>
            <Button size="xs" variant="outline" onPress={onRefresh}>
              {snapshotChanged ? '刷新首页' : '重试'}
            </Button>
          </Stack>
        </Callout>
      ) : null}
      {page.partial ? (
        <Callout tone="warning" icon="warning" title="数据不完整">
          <Text size="xs">部分日志跳过或活跃分支未完整组装。</Text>
        </Callout>
      ) : null}
      {hero(page)}
      {models(entry)}
      {snapshotChanged ? null : turnList(entry)}
      <Text size="xs" muted>
        仅统计活跃分支 · 费用为 Pi 记录估算 · 原文仅含日志记录
      </Text>
    </Stack>
  )
}

function failure(title: string) {
  return (
    <EmptyState icon="error" title={title} description={read(errorText) ?? '读取用量失败。'}>
      <Button size="sm" variant="outline" onPress={onRefresh}>
        重试
      </Button>
    </EmptyState>
  )
}

function unavailable(state: FocusState) {
  const { icon, title, description, command, detail } = remoteIssue(state)
  return (
    <EmptyState icon={icon} title={title} description={description}>
      <Stack gap="xs">
        {command ? <Code block>{command}</Code> : null}
        {detail ? <Text size="xs" muted truncate>{detail}</Text> : null}
        <Button size="sm" variant="outline" onPress={onRefresh}>重试</Button>
      </Stack>
    </EmptyState>
  )
}

export default function Panel() {
  const status = read(phase)
  const state = read(focus)
  const currentHeld = visibleHeld()
  const confirming = read(confirmingWorkspace)
  const hasSession = state?.kind === 'single' || state?.kind === 'multiple'
  // Local quota stays mounted through workspace rechecks; only the session region is replaced.
  return (
    <Stack gap="sm">
      {chrome(state)}
      {quotaSection(hasSession)}
      {confirming ? <Skeleton shape="block" lines={3} label="重新确认工作区用量" /> : (
        <Stack gap="sm">
          {status === 'loading' && !currentHeld ? (
            <Stack gap="sm">
              <Skeleton shape="block" lines={3} label="加载用量" />
              <Skeleton shape="text" lines={3} label="加载轮次" />
            </Stack>
          ) : null}
          {status === 'unsupported' ? failure('暂不可用') : null}
          {status === 'error' && !currentHeld ? failure('无法读取用量') : null}
          {status === 'empty' ? (
            <EmptyState icon="activity" title={state?.workspaceId || state?.workspaceName ? '当前工作区无活跃 Pi 会话' : '未聚焦工作区'}
              description="切换到有 Pi 会话的工作区后将自动跟随会话用量；上方模型额度可随时查看。" />
          ) : null}
          {status === 'remote_unavailable' && state ? unavailable(state) : null}
          {currentHeld ? ready(currentHeld) : null}
        </Stack>
      )}
    </Stack>
  )
}
