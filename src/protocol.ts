/** Version 3 of the sidebar ↔ worker contract. Native Orca pairing channel (no SSH), full content on demand. */
export const protocolVersion = 3

export interface Usage {
  input: number | null
  output: number | null
  cacheRead: number | null
  cacheWrite: number | null
  /** Prefer Pi's recorded total per request; fall back to sum only with all four counts. */
  total: number | null
  /** Pi's recorded cost in USD, an estimate rather than an invoice. */
  cost: number | null
}

export interface ModelUsage {
  /** Stable grouping key: "provider/model", "model", or "unknown". */
  key: string
  provider: string | null
  model: string | null
  usage: Usage
  requestCount: number
  measuredRequests: number
}

export interface UsageRequest {
  id: string
  at: number | null
  provider: string | null
  model: string | null
  stopReason: string | null
  durationMs: number | null
  usage: Usage
  /** Short plain-text preview of this request's assistant output (for collapsed card). */
  outputPreview: string | null
  /** Tool names invoked in this model request, kept distinct from assistant prose. */
  toolCalls: string[]
  /** True when full recorded content can be expanded via piTokens.content. */
  hasContent: boolean
}

export interface Turn {
  id: string
  /** 1-based real user turn, or 0 for requests before the first recorded user message. */
  number: number
  at: number | null
  usage: Usage
  requestCount: number
  /** Model requests with an available total. */
  measuredRequests: number
  /** Short plain-text preview of the user prompt (null for prelude turn 0). */
  promptPreview: string | null
  /** Short plain-text preview of the final assistant answer in this turn. */
  answerPreview: string | null
  /** True when full recorded turn content can be expanded via piTokens.content. */
  hasContent: boolean
}

export interface Session {
  id: string
  /** Manual Orca chat title, Pi session name, prompt preview or "Pi · <shortId>". */
  title: string
  /** Latest user prompt when distinct from title; null on single-turn or empty sessions. */
  lastPrompt: string | null
  /** Number of user turns when known from bounded metadata scan; null if unknown. */
  turnCount: number | null
  cwd: string | null
  updatedAt: number | null
}

export interface FocusAgent {
  sessionId: string
  /** Manual Orca chat title, Pi session name, prompt preview or "Pi · <shortId>". */
  title: string
  /** Latest user prompt when distinct from title; null on single-turn or empty sessions. */
  lastPrompt: string | null
  turnCount: number | null
  updatedAt: number | null
  state: 'working' | 'blocked' | 'waiting' | 'done'
  stateStartedAt: number
}

export type FocusIssueCode =
  | 'cli_unavailable'
  | 'remote_offline'
  | 'remote_plugin_missing'
  | 'remote_plugin_not_dev'
  | 'remote_plugin_outdated'
  | 'remote_unresolved'
  | 'remote_timeout'
  | 'remote_error'

export interface FocusIssue {
  code: FocusIssueCode
  message: string
  detail?: string | null
}

export interface FocusState {
  version: 3
  /** null for the local Orca host; paired environment id when focused on a remote server workspace. */
  environmentId: string | null
  /** Display label for the host: "本机" or paired environment name (e.g. "workstation", "gpu-server"). */
  hostName: string
  workspaceId: string | null
  workspaceName: string | null
  /**
   * - 'single': focused workspace (local or remote) has exactly 1 matched Pi session -> auto-follow
   * - 'multiple': focused workspace has >=2 matched Pi sessions -> show disambiguated switcher
   * - 'none': no focused workspace or no matched Pi session -> clear old data
   * - 'remote_unavailable': focused on a remote workspace, but remote channel/plugin is unavailable
   */
  kind: 'single' | 'multiple' | 'none' | 'remote_unavailable'
  activeSessions: FocusAgent[]
  /** Present when kind === 'remote_unavailable'. */
  issue: FocusIssue | null
}

export interface FocusQuery {
  /** Provided by remote bridge so the remote worker queries that workspace directly instead of its UI focus. */
  workspaceId?: string
  workspaceName?: string
  /** When true on the local host, clears environment/ownership/offline caches before probing. */
  forceRefresh?: boolean
}

export interface Report {
  version: 3
  sessionId: string
  /** Opaque identity of the persisted log snapshot used across report, requests and content. */
  snapshot: string
  /** Counts cover the active branch, not just the current page. */
  usage: Usage
  requestCount: number
  measuredRequests: number
  turnCount: number
  /** Per-model totals on the active branch, sorted by total tokens descending. */
  models: ModelUsage[]
  /** Newest first. */
  turns: Turn[]
  hasOlder: boolean
  /** Parser skipped data or could not assemble the whole active branch. */
  partial: boolean
}

export interface RequestPage {
  version: 3
  sessionId: string
  turnId: string
  snapshot: string
  /** Chronological within this turn. */
  requests: UsageRequest[]
  hasMore: boolean
}

export interface ContentBlock {
  kind: 'user' | 'assistant' | 'thinking' | 'tool_call' | 'tool_result'
  label: string | null
  text: string
  truncated: boolean
}

export interface ContentResponse {
  version: 3
  sessionId: string
  turnId: string
  requestId: string | null
  snapshot: string
  /** Recorded text blocks in chronological order; never reconstructs unrecorded system prompts. */
  blocks: ContentBlock[]
  truncated: boolean
}

export interface UsageQuery {
  /** null or omitted for local Orca host; paired environment id for remote Orca server. */
  environmentId?: string | null
  sessionId: string
  offset?: number
  /** Required for all request/content queries and for report offsets greater than zero. */
  snapshot?: string
}

/** Quotas are read per device: on this panel's device for a local workspace, on the owning device when paired. */
export type LocalQuotaSource = 'codex' | 'antigravity'
export type LocalQuotaIssue =
  | 'cli_unavailable'
  | 'snapshot_missing'
  | 'snapshot_invalid'
  | 'refresh_unavailable'
  | 'auth_required'
  | 'expired'
  | 'forbidden'
  | 'unsupported'
  | 'quota_unknown'
  | 'unavailable'

export interface LocalQuotaWindow {
  /** Minutes as reported by the source; null when the period is not given. */
  durationMins: number | null
  /** Percentages in [0, 100]; null when not reported or not derivable. */
  usedPercent: number | null
  remainingPercent: number | null
  /** Unix milliseconds, or null when not reported. */
  resetsAt: number | null
}

export interface LocalQuotaPool {
  /** Opaque, stable within the account; never derived from personally identifying data. */
  id: string
  /** Optional source-reported label, excluding account details. */
  label: string | null
  origin: 'first_party' | 'third_party' | null
  windows: LocalQuotaWindow[]
}

export interface LocalQuotaAccount {
  /** Opaque id or fixed source alias; never an email or credential. */
  id: string
  /** Optional safe alias generated by the adapter, not an account profile name. */
  label: string | null
  /** Local Antigravity identity for display only; never persisted in a quota snapshot. */
  displayName?: string | null
  /** Current local Pi account state. Omitted if the companion cannot confirm it. */
  active?: boolean
  /** Unix milliseconds of the last successful observation for this account. */
  observedAt: number | null
  stale: boolean
  issue: LocalQuotaIssue | null
  pools: LocalQuotaPool[]
}

export interface LocalQuotaResult {
  version: 1
  source: LocalQuotaSource
  /** Unix milliseconds of the last successful source observation, or null. */
  observedAt: number | null
  stale: boolean
  issue: LocalQuotaIssue | null
  accounts: LocalQuotaAccount[]
}

export interface LocalQuotaQuery {
  source: LocalQuotaSource
  forceRefresh?: boolean
}

/**
 * A quota read on the device that owns the focused workspace. The bridge checks that the workspace
 * still belongs to the named pairing environment and that the reply is for the requested source;
 * it never falls back to reading this device instead.
 */
export interface PairedLocalQuotaQuery extends LocalQuotaQuery {
  workspaceId: string
  environmentId: string
}

declare module 'orca' {
  interface PluginRequests {
    'piTokens.localQuota': { input: LocalQuotaQuery; output: LocalQuotaResult }
    'piTokens.pairedLocalQuota': { input: PairedLocalQuotaQuery; output: LocalQuotaResult }
    'piTokens.switchAntigravityAccount': { input: { accountId: string }; output: LocalQuotaResult }
    'piTokens.pairedSwitchAntigravityAccount': { input: Pick<PairedLocalQuotaQuery, 'workspaceId' | 'environmentId'> & { accountId: string }; output: LocalQuotaResult }
    'piTokens.focus': { input: FocusQuery | null; output: FocusState }
    'piTokens.report': { input: UsageQuery; output: Report }
    'piTokens.requests': { input: UsageQuery & { turnId: string; snapshot: string }; output: RequestPage }
    'piTokens.content': {
      input: UsageQuery & { turnId: string; requestId?: string; snapshot: string }
      output: ContentResponse
    }
  }
}
