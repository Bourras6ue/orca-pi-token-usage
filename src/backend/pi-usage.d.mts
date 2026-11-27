import type { ContentResponse, Report, RequestPage, Session } from '../protocol'

type Sessions = { action: 'sessions' }
type SessionReport = { action: 'report'; sessionId: string; offset?: number; snapshot?: string }
type Requests = { action: 'requests'; sessionId: string; turnId: string; offset?: number; snapshot: string }
type Content = { action: 'content'; sessionId: string; turnId: string; requestId?: string; snapshot: string }
export type UsageAction = Sessions | SessionReport | Requests | Content
export type UsageResult<T extends UsageAction> = T extends Sessions
  ? { version: 3; sessions: Session[]; truncated: boolean }
  : T extends SessionReport ? Report : T extends Requests ? RequestPage : ContentResponse

export function normalizePiSessionId(raw: unknown): string | null
export function decodeRequest(input: unknown): { action: UsageAction['action']; offset: number }

export function runUsage<T extends UsageAction>(
  request: T & { sessionsDir?: string },
  options?: { signal?: AbortSignal; sessionIds?: ReadonlySet<string>; sessionTitles?: ReadonlyMap<string, string> },
): Promise<UsageResult<T>>
