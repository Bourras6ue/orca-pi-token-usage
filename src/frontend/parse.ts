import {
  protocolVersion,
  type ContentBlock,
  type ContentResponse,
  type FocusAgent,
  type FocusIssue,
  type FocusState,
  type ModelUsage,
  type Report,
  type RequestPage,
  type Turn,
  type Usage,
  type UsageRequest
} from '../protocol'

export type Failure = { kind: 'abort' | 'unsupported' | 'error'; message: string }

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function errorCode(error: unknown): string {
  return isRecord(error) && typeof error.code === 'string' ? error.code : ''
}

export function isStaleSnapshot(error: unknown): boolean {
  return errorCode(error) === 'stale_snapshot'
}

export function describeFailure(error: unknown): Failure {
  if (error instanceof Error && error.name === 'AbortError') return { kind: 'abort', message: '' }
  const code = errorCode(error)
  if (code === 'cancelled') return { kind: 'abort', message: '' }
  if (code === 'stale_snapshot') return { kind: 'error', message: '会话日志已变化，请刷新后再读取。' }
  if (code === 'unknown_method') return { kind: 'unsupported', message: '工作进程还没有提供用量接口。' }
  if (code === 'timeout') return { kind: 'error', message: '读取超时。' }
  if (code === 'unavailable') return { kind: 'error', message: '用量服务暂时不可用。' }
  if (code === 'rate_limited') return { kind: 'error', message: '读取过于频繁，请稍后再试。' }
  if (error instanceof Error && error.message.trim() && error.message.trim() !== code) {
    return { kind: 'error', message: error.message.trim() }
  }
  return { kind: 'error', message: '读取用量失败。' }
}

/** Version skew is unsupported; a broken shape is an error. */
export function payloadProblem(value: unknown): Failure {
  if (isRecord(value) && 'version' in value && value.version !== protocolVersion) {
    return { kind: 'unsupported', message: '用量接口版本和这个面板不一致。' }
  }
  return { kind: 'error', message: '返回的用量无法识别。' }
}

function isCount(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0
}

function isId(value: unknown): value is string {
  return typeof value === 'string' && value.trim() !== ''
}

function nullableNumber(value: unknown): number | null | undefined {
  if (value === null) return null
  if (typeof value === 'number' && Number.isFinite(value)) return value
  return undefined
}

function nullableString(value: unknown): string | null | undefined {
  if (value === null) return null
  return typeof value === 'string' ? value.trim() || null : undefined
}

function readStrings(value: unknown): string[] | null {
  return Array.isArray(value) && value.every((item) => typeof item === 'string') ? value : null
}

function uniqueItems<T>(value: unknown, parse: (item: unknown) => T | null, key: (item: T) => string, limit = Infinity): T[] | null {
  if (!Array.isArray(value) || value.length > limit) return null
  const items: T[] = []
  const seen = new Set<string>()
  for (const entry of value) {
    const item = parse(entry)
    if (!item || seen.has(key(item))) return null
    seen.add(key(item))
    items.push(item)
  }
  return items
}

const usageKeys = ['input', 'output', 'cacheRead', 'cacheWrite', 'total', 'cost'] as const

export function readUsage(value: unknown): Usage | null {
  if (!isRecord(value)) return null
  const usage = {} as Usage
  for (const key of usageKeys) {
    const parsed = nullableNumber(value[key])
    if (parsed === undefined) return null
    usage[key] = parsed
  }
  return usage
}

function readAgent(value: unknown): FocusAgent | null {
  if (!isRecord(value)) return null
  const { sessionId, title, state, stateStartedAt, turnCount } = value
  const updatedAt = nullableNumber(value.updatedAt)
  const lastPrompt = nullableString(value.lastPrompt)
  if (!isId(sessionId) || typeof title !== 'string' || updatedAt === undefined || lastPrompt === undefined ||
      (turnCount !== null && !isCount(turnCount)) ||
      (state !== 'working' && state !== 'blocked' && state !== 'waiting' && state !== 'done') ||
      typeof stateStartedAt !== 'number' || !Number.isFinite(stateStartedAt)) return null
  return { sessionId, title, state, stateStartedAt, turnCount, updatedAt, lastPrompt }
}

function readFocusIssue(value: unknown): FocusIssue | null {
  if (!isRecord(value)) return null
  const code = value.code
  const message = nullableString(value.message) ?? ''
  const detail = nullableString(value.detail) ?? null
  switch (code) {
    case 'cli_unavailable':
    case 'remote_offline':
    case 'remote_plugin_missing':
    case 'remote_plugin_not_dev':
    case 'remote_plugin_outdated':
    case 'remote_unresolved':
    case 'remote_timeout':
    case 'remote_error':
      return { code, message, detail }
    default:
      return { code: 'remote_error', message, detail }
  }
}

export function readFocus(value: unknown): FocusState | null {
  if (!isRecord(value) || value.version !== protocolVersion) return null
  const { kind, environmentId, hostName, workspaceId } = value
  const workspaceName = nullableString(value.workspaceName)
  if ((environmentId !== null && !isId(environmentId)) || !isId(hostName) ||
      (workspaceId !== null && !isId(workspaceId)) || workspaceName === undefined ||
      (kind !== 'none' && kind !== 'single' && kind !== 'multiple' && kind !== 'remote_unavailable')) return null
  const activeSessions = uniqueItems(value.activeSessions, readAgent, (item) => item.sessionId)
  if (!activeSessions) return null
  const count = activeSessions.length
  if (kind === 'single' ? count !== 1 : kind === 'multiple' ? count < 2 : count !== 0) return null
  const issue = kind === 'remote_unavailable' ? readFocusIssue(value.issue) : null
  return { version: protocolVersion, kind, environmentId, hostName, workspaceId, workspaceName, activeSessions, issue }
}

function readTurn(value: unknown): Turn | null {
  if (!isRecord(value)) return null
  const { id, number, requestCount, measuredRequests, hasContent } = value
  if (!isId(id) || !isCount(number) || !isCount(requestCount) || !isCount(measuredRequests) ||
      measuredRequests > requestCount || typeof hasContent !== 'boolean') return null
  const at = nullableNumber(value.at)
  const usage = readUsage(value.usage)
  const promptPreview = nullableString(value.promptPreview)
  const answerPreview = nullableString(value.answerPreview)
  if (at === undefined || !usage || promptPreview === undefined || answerPreview === undefined) return null
  return { id, number, at, usage, requestCount, measuredRequests, promptPreview, answerPreview, hasContent }
}

function readModel(value: unknown): ModelUsage | null {
  if (!isRecord(value)) return null
  const { key, requestCount, measuredRequests } = value
  const provider = nullableString(value.provider)
  const model = nullableString(value.model)
  const usage = readUsage(value.usage)
  if (!isId(key) || provider === undefined || model === undefined || !usage ||
      !isCount(requestCount) || !isCount(measuredRequests) || measuredRequests > requestCount) return null
  return { key, provider, model, usage, requestCount, measuredRequests }
}

export function readReport(value: unknown): Report | null {
  if (!isRecord(value) || value.version !== protocolVersion) return null
  const { sessionId, snapshot, requestCount, measuredRequests, turnCount, hasOlder, partial } = value
  if (!isId(sessionId) || !isId(snapshot) || !isCount(requestCount) || !isCount(measuredRequests) ||
      !isCount(turnCount) || measuredRequests > requestCount || typeof hasOlder !== 'boolean' || typeof partial !== 'boolean') return null
  const usage = readUsage(value.usage)
  const models = uniqueItems(value.models, readModel, (item) => item.key)
  const turns = uniqueItems(value.turns, readTurn, (item) => item.id, 40)
  if (!usage || !models || !turns || (hasOlder && turns.length === 0)) return null
  return { version: protocolVersion, sessionId, snapshot, usage, requestCount, measuredRequests, turnCount, models, turns, hasOlder, partial }
}

function readRequest(value: unknown): UsageRequest | null {
  if (!isRecord(value) || !isId(value.id) || typeof value.hasContent !== 'boolean') return null
  const at = nullableNumber(value.at)
  const provider = nullableString(value.provider)
  const model = nullableString(value.model)
  const stopReason = nullableString(value.stopReason)
  const durationMs = nullableNumber(value.durationMs)
  const usage = readUsage(value.usage)
  const outputPreview = nullableString(value.outputPreview)
  const toolCalls = readStrings(value.toolCalls)
  if (at === undefined || provider === undefined || model === undefined || stopReason === undefined ||
      durationMs === undefined || !usage || outputPreview === undefined || !toolCalls) return null
  return { id: value.id, at, provider, model, stopReason, durationMs, usage, outputPreview, toolCalls, hasContent: value.hasContent }
}

export function readRequestPage(value: unknown): RequestPage | null {
  if (!isRecord(value) || value.version !== protocolVersion) return null
  const { sessionId, turnId, snapshot, hasMore } = value
  if (!isId(sessionId) || !isId(turnId) || !isId(snapshot) || typeof hasMore !== 'boolean') return null
  const requests = uniqueItems(value.requests, readRequest, (item) => item.id, 80)
  if (!requests || (hasMore && requests.length === 0)) return null
  return { version: protocolVersion, sessionId, turnId, snapshot, requests, hasMore }
}

export function readContent(value: unknown): ContentResponse | null {
  if (!isRecord(value) || value.version !== protocolVersion || typeof value.truncated !== 'boolean' || !Array.isArray(value.blocks)) return null
  const { sessionId, turnId, requestId, snapshot } = value
  if (!isId(sessionId) || !isId(turnId) || (requestId !== null && !isId(requestId)) || !isId(snapshot)) return null
  const blocks: ContentBlock[] = []
  for (const block of value.blocks) {
    if (!isRecord(block)) return null
    const { kind, text, truncated } = block
    const label = nullableString(block.label)
    if ((kind !== 'user' && kind !== 'assistant' && kind !== 'thinking' && kind !== 'tool_call' && kind !== 'tool_result') ||
        typeof text !== 'string' || typeof truncated !== 'boolean' || label === undefined) return null
    blocks.push({ kind, label, text, truncated })
  }
  return { version: protocolVersion, sessionId, turnId, requestId, snapshot, blocks, truncated: value.truncated }
}
