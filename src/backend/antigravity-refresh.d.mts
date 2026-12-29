export function readAntigravityAccounts(agentDir: string, signal?: AbortSignal): Promise<ReadonlyMap<string, { displayName?: string; active?: boolean }> | null>
export function switchLocalAntigravityAccount(agentDir: string, id: string, signal?: AbortSignal): Promise<{ activeAccountId: string; idRemap: ReadonlyMap<string, string> } | null>

/**
 * Child environment for a companion call that reaches the quota endpoint. Uses the local profile
 * variables plus the device quota proxy file (`$PI_CODING_AGENT_DIR` or `~/.pi/agent`, file
 * `orca-model-quota-proxy.json`) under its upper- and lower-case names, replacing any inherited
 * route variable including ANTIGRAVITY_PROXY; a device without that file keeps the inherited
 * environment and the macOS static system proxy fallback. Rejects with `QuotaProxyConfigError`
 * when the file exists but cannot be used. `directory` overrides the device directory, which is
 * how a test supplies its own device.
 */
export function companionNetworkEnv(agentDir: string, options?: {
  directory?: string
  signal?: AbortSignal
}): Promise<Record<string, string | undefined>>

export function applySystemProxy(env: Record<string, string | undefined>, signal?: AbortSignal): Promise<void>

export function createAntigravityRefresher(): (request: {
  agentDir: string
  signal?: AbortSignal
}) => Promise<'refresh_unavailable' | 'unavailable' | null>