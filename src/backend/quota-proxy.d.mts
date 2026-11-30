/** Device-local file that names the proxy the quota subprocesses have to use. */
export const QUOTA_PROXY_FILE: 'orca-model-quota-proxy.json'
/** The only keys the file may set: HTTP_PROXY, HTTPS_PROXY, ALL_PROXY, NO_PROXY. */
export const QUOTA_PROXY_KEYS: readonly ['HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY', 'NO_PROXY']

/**
 * A device proxy file that exists but cannot be used. The message names only a field of the
 * schema, never a value.
 */
export class QuotaProxyConfigError extends Error {
  constructor(field: string)
}

/** The Pi agent directory of this device: `$PI_CODING_AGENT_DIR`, else `~/.pi/agent`. */
export function quotaProxyDirectory(): string
export function quotaProxyPath(directory?: string): string

/**
 * The proxy environment named by the device file in `directory` (default
 * `$PI_CODING_AGENT_DIR` or `~/.pi/agent`). `null` when the file is absent; rejects with
 * `QuotaProxyConfigError` when the file exists but cannot be used. `HTTPS_PROXY` is required and
 * must be http(s), because that is the only name a Node child routes an https request through.
 */
export function readQuotaProxyEnv(directory?: string): Promise<Readonly<Partial<Record<'HTTP_PROXY' | 'HTTPS_PROXY' | 'ALL_PROXY' | 'NO_PROXY', string>>> | null>

/**
 * Child environment with the explicit device proxy applied under both upper- and lower-case
 * names, replacing every inherited route variable (including ANTIGRAVITY_PROXY); a null overlay
 * copies `base` unchanged.
 */
export function quotaProxyEnvironment(
  base: Record<string, string | undefined>,
  proxy: Readonly<Partial<Record<string, string>>> | null,
): Record<string, string | undefined>