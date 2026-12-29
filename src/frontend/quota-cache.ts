import type { FocusState, LocalQuotaAccount, LocalQuotaIssue, LocalQuotaResult, LocalQuotaSource } from '../protocol'
import { hasQuotaObservation } from './quota'

export const maxCachedQuotaDevices = 16

export type CachedQuotaEntry = {
  result: LocalQuotaResult
  expired: boolean
}

export type QuotaDeviceCache = Map<string, Partial<Record<LocalQuotaSource, CachedQuotaEntry>>>

export function hasSourceObservation(result: LocalQuotaResult): boolean {
  return result.observedAt !== null || result.accounts.some(hasQuotaObservation)
}

/**
 * Only a confirmed workspace host yields a cache key: local host has its own key and paired
 * remote hosts are keyed strictly by pairing environment ID and workspace ID, never by display name.
 * If a paired focus omits workspaceId, fail closed so quota requests never fall back to local.
 */
export function quotaDeviceKey(state: FocusState | null): string | null {
  if (!state || state.kind === 'remote_unavailable') return null
  if (state.environmentId === null) return 'local'
  if (!state.workspaceId) return null
  return `device:${state.environmentId}`
}

export function getCachedQuota(
  cache: QuotaDeviceCache,
  deviceKey: string,
  source: LocalQuotaSource
): CachedQuotaEntry | undefined {
  const entry = cache.get(deviceKey)
  if (!entry) return undefined
  const cached = entry[source]
  if (!cached) return undefined
  // Touch LRU order only when this device actually holds a cached entry for the requested source.
  cache.delete(deviceKey)
  cache.set(deviceKey, entry)
  return cached
}

export function setCachedQuota(
  cache: QuotaDeviceCache,
  deviceKey: string,
  source: LocalQuotaSource,
  result: LocalQuotaResult
): void {
  const entry = cache.get(deviceKey) ?? {}
  cache.delete(deviceKey)
  entry[source] = { result, expired: result.stale && hasSourceObservation(result) }
  cache.set(deviceKey, entry)
  if (cache.size > maxCachedQuotaDevices) {
    const oldest = cache.keys().next().value
    if (oldest !== undefined) cache.delete(oldest)
  }
}

export function clearCachedQuota(
  cache: QuotaDeviceCache,
  deviceKey: string,
  source: LocalQuotaSource
): void {
  const entry = cache.get(deviceKey)
  if (!entry) return
  delete entry[source]
  if (!entry.codex && !entry.antigravity) cache.delete(deviceKey)
}

const authoritativeAntigravityEmptyIssues: ReadonlySet<LocalQuotaIssue> = new Set([
  'cli_unavailable',
  'snapshot_missing',
  'snapshot_invalid',
  'auth_required',
  'expired',
  'forbidden',
  'unsupported'
])

export function isAuthoritativeAntigravityEmptyIssue(issue: LocalQuotaIssue | null): boolean {
  return issue !== null && authoritativeAntigravityEmptyIssues.has(issue)
}

export function isTransientQuotaIssue(issue: LocalQuotaIssue | null): boolean {
  return issue === 'unavailable' || issue === 'refresh_unavailable'
}

function newestObservedAt(accounts: readonly LocalQuotaAccount[]): number | null {
  let latest: number | null = null
  for (const account of accounts) {
    if (account.observedAt !== null && (latest === null || account.observedAt > latest)) {
      latest = account.observedAt
    }
  }
  return latest
}

/**
 * Reconciles a worker response with the same device's previous result.
 * Only rows present in `result.accounts` survive; backfill matches strictly by `account.id`
 * (never by position or label/displayName) and only for transient `unavailable`/`refresh_unavailable` rows.
 */
export function reconcileQuotaResult(
  source: LocalQuotaSource,
  result: LocalQuotaResult,
  previousResult: LocalQuotaResult | null,
  forceRefresh: boolean
): LocalQuotaResult {
  if (result.accounts.length === 0) return result
  const previousById = new Map<string, LocalQuotaAccount>()
  for (const account of previousResult?.accounts ?? []) {
    if (hasQuotaObservation(account)) previousById.set(account.id, account)
  }
  let backfilled = false
  const accounts = result.accounts.map((account) => {
    if (hasQuotaObservation(account)) return account
    if (source === 'codex' && forceRefresh) return account
    const rowIssue = account.issue ?? result.issue
    if (!isTransientQuotaIssue(rowIssue)) return account
    const prior = previousById.get(account.id)
    if (!prior) return account
    backfilled = true
    return {
      ...account,
      observedAt: prior.observedAt,
      stale: true,
      pools: prior.pools
    }
  })
  if (!backfilled) return { ...result, accounts }
  const hasFreshObserved = accounts.some((account) => !account.stale && hasQuotaObservation(account))
  const observedAt = result.observedAt ?? newestObservedAt(accounts)
  const issue = hasFreshObserved
    ? result.issue
    : result.issue ?? accounts.find((account) => isTransientQuotaIssue(account.issue))?.issue ?? 'unavailable'
  return {
    ...result,
    observedAt,
    stale: hasFreshObserved ? result.stale : true,
    issue,
    accounts
  }
}

/**
 * Updates or prunes the device's in-memory cache against an incoming worker reply.
 * - Never writes an untrusted failure reply into an empty cache.
 * - Any authoritative account list prunes removed IDs and clears invalidated accounts so they
 *   can never be resurrected on subsequent device switches.
 */
export function syncQuotaCache(
  cache: QuotaDeviceCache,
  deviceKey: string,
  source: LocalQuotaSource,
  rawResult: LocalQuotaResult,
  reconciledResult: LocalQuotaResult,
  forceRefresh: boolean
): void {
  const noAccounts = rawResult.accounts.length === 0
  const confirmedEmpty = source === 'antigravity' && noAccounts && !rawResult.issue && !rawResult.stale && rawResult.observedAt === null
  if (confirmedEmpty) {
    clearCachedQuota(cache, deviceKey, source)
    return
  }
  if (noAccounts) {
    if (source === 'codex' && !forceRefresh && rawResult.issue === 'unavailable') return
    if (source === 'antigravity' && !isAuthoritativeAntigravityEmptyIssue(rawResult.issue)) return
    clearCachedQuota(cache, deviceKey, source)
    return
  }
  if (rawResult.issue === 'auth_required' || rawResult.issue === 'expired') {
    clearCachedQuota(cache, deviceKey, source)
    return
  }
  if (rawResult.issue === null && !isTransientQuotaIssue(reconciledResult.issue)) {
    if (hasSourceObservation(reconciledResult)) setCachedQuota(cache, deviceKey, source, reconciledResult)
    else clearCachedQuota(cache, deviceKey, source)
    return
  }
  // Non-null issue with an account list: prune removed IDs and invalidate non-transient failures
  // in any existing cache without promoting untrusted numbers from a failure reply.
  const existing = cache.get(deviceKey)?.[source]
  if (!existing) return
  const existingById = new Map(existing.result.accounts.map((account) => [account.id, account]))
  const prunedAccounts: LocalQuotaAccount[] = rawResult.accounts.map((incoming) => {
    const rowIssue = incoming.issue ?? rawResult.issue
    const prior = existingById.get(incoming.id)
    if (isTransientQuotaIssue(rowIssue)) {
      if (prior && hasQuotaObservation(prior)) {
        return { ...incoming, observedAt: prior.observedAt, stale: true, pools: prior.pools }
      }
      return { ...incoming, observedAt: null, stale: true, pools: [] }
    }
    if (hasQuotaObservation(incoming)) return incoming
    // Non-transient issue without observation overwrites/drops any previously cached numbers.
    return { ...incoming, observedAt: null, pools: [] }
  })
  const prunedResult: LocalQuotaResult = {
    ...existing.result,
    observedAt: newestObservedAt(prunedAccounts),
    stale: existing.result.stale || rawResult.stale,
    issue: null,
    accounts: prunedAccounts
  }
  if (!hasSourceObservation(prunedResult)) clearCachedQuota(cache, deviceKey, source)
  else setCachedQuota(cache, deviceKey, source, prunedResult)
}
