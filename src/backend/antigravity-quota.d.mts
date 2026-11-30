import type { LocalQuotaResult } from '../protocol'

/** File the Pi Antigravity plugin writes under the Pi agent directory. */
export const SNAPSHOT_FILE: string
export const DEFAULT_MAX_AGE_MS: number
export const DEFAULT_CACHE_MS: number
export function antigravityAgentDirectory(): string

export interface AntigravityQuotaReaderOptions {
  /** Directory holding the snapshot; defaults to PI_CODING_AGENT_DIR or ~/.pi/agent. */
  agentDir?: string
  /** Clock in Unix milliseconds, injectable for staleness tests. */
  now?: () => number
  /** Age after which an observation is reported stale; defaults to 6 hours. */
  maxAgeMs?: number
  /** How long a successful read is reused without forceRefresh; defaults to 30s. */
  cacheMs?: number
  /** Runs the Pi-side query on explicit refresh. A fixed issue code indicates failure. */
  refreshSnapshot?: (request: { agentDir: string; signal?: AbortSignal }) => Promise<'refresh_unavailable' | 'unavailable' | null>
  /** Test seam: replaces the snapshot file read. */
  readSnapshot?: (file: string) => Promise<string | null>
}

export interface AntigravityQuotaReadRequest {
  forceRefresh?: boolean
  signal?: AbortSignal
}

export type AntigravityQuotaReader = (request?: AntigravityQuotaReadRequest) => Promise<LocalQuotaResult>

export function createAntigravityQuotaReader(options?: AntigravityQuotaReaderOptions): AntigravityQuotaReader