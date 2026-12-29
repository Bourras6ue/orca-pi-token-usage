import type { LocalQuotaResult } from '../protocol'
export function parseAgyAuthEmail(logText: unknown): string | null
export function parseAgyUsage(value: unknown, observedAt?: number, displayName?: string | null): LocalQuotaResult | null
export function queryAgy(options?: { signal?: AbortSignal; executable?: string }): Promise<LocalQuotaResult | null>
export function createAgyQuotaReader(options?: {
  cacheTtlMs?: number
  now?: () => number
  query?: typeof queryAgy
}): (options?: { forceRefresh?: boolean; signal?: AbortSignal }) => Promise<LocalQuotaResult>
