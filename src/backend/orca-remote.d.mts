import type { ContentResponse, FocusIssue, FocusQuery, FocusState, LocalQuotaQuery, LocalQuotaResult, Report, RequestPage, UsageQuery } from '../protocol'

type RemoteMethods = {
  'piTokens.localQuota': { input: LocalQuotaQuery; output: LocalQuotaResult }
  'piTokens.switchAntigravityAccount': { input: { accountId: string }; output: LocalQuotaResult }
  'piTokens.focus': { input: FocusQuery; output: FocusState }
  'piTokens.report': { input: UsageQuery; output: Report }
  'piTokens.requests': { input: UsageQuery & { turnId: string; snapshot: string }; output: RequestPage }
  'piTokens.content': { input: UsageQuery & { turnId: string; requestId?: string; snapshot: string }; output: ContentResponse }
}

type Options = { orcaCliPath?: string; signal?: AbortSignal }
export type RemoteTarget = { environmentId: string; hostName: string }
export function focusIssue(error: unknown): FocusIssue
export function createOrcaRemote(): {
  clear(): void
  resolveWorkspace(workspaceId: string, options?: Options): Promise<RemoteTarget>
  request<M extends keyof RemoteMethods>(
    id: string, method: M, input: RemoteMethods[M]['input'], options?: Options,
  ): Promise<RemoteMethods[M]['output']>
}
