import type { LocalQuotaResult } from '../protocol'

type CredentialEnv = Record<string, string | undefined>

/** One live app-server connection; injected by tests to simulate the JSON-RPC protocol. */
export interface CodexQuotaConnection {
  request(method: string, params: unknown): Promise<unknown>
  notify(method: string, params: unknown): void
  close(): void
}

export interface CodexQuotaLaunch {
  command: string
  args: string[]
  env: CredentialEnv | undefined
  timeoutMs: number
  signal: AbortSignal | undefined
}

export interface CodexQuotaReaderOptions {
  /** Clock used for cache age and observedAt; defaults to Date.now. */
  now?: () => number
  /** How long a successful observation is served without asking the CLI again. */
  cacheTtlMs?: number
  /** Bound on one CLI read, including process start. */
  timeoutMs?: number
  /**
   * CLI executable; defaults to `codex` on PATH. The default entry point is resolved on every
   * start (`resolve`), which on Windows turns the npm `codex.cmd`/`codex.ps1` shim into the native
   * executable it would run. A command passed here is started exactly as given.
   */
  command?: string
  /** CLI arguments; defaults to `['app-server']`. */
  args?: string[]
  /** Base environment for the child process; API-key credentials are removed. */
  env?: CredentialEnv
  /** Executable resolution for the default entry point; defaults to the native Windows lookup. */
  resolve?: (options: { command: string; env: CredentialEnv | undefined }) => string
  transport?: (launch: CodexQuotaLaunch) => CodexQuotaConnection
}

/**
 * Resolves the executable to start for a Codex CLI command and returns an absolute path.
 *
 * Windows npm installs `codex.cmd`, `codex.ps1` and a POSIX shim, none of which can be started
 * without a shell, so the native `codex.exe` of the platform package (`@openai/codex-win32-x64` or
 * `-arm64`) is looked up through PATH entries and the npm global prefixes that hold
 * `@openai/codex`. Only a file path is chosen: no shell is involved, and PATH order decides when
 * several installs exist. Any other platform returns `command` untouched.
 */
export function resolveCodexCommand(options?: {
  command?: string
  platform?: string
  arch?: string
  env?: CredentialEnv
  available?: (file: string) => boolean
}): string

/**
 * `inherit` (default) leaves the CLI's own ~/.codex/config.toml routing untouched; `enable` and
 * `disable` pass one explicit `-c features.respect_system_proxy=` flag. No fallback route is tried.
 */
export type CodexSystemProxy = 'inherit' | 'enable' | 'disable'

export interface CodexQuotaReadOptions {
  forceRefresh?: boolean
  signal?: AbortSignal
  /** Cache and CLI routing are kept apart per policy; unknown values behave like `inherit`. */
  systemProxy?: CodexSystemProxy
}

/**
 * Reads Codex ChatGPT quota through the CLI's own app-server session. Never returns raw
 * responses, backend messages or account identifiers. Rejects with the caller's abort reason
 * when the signal fires.
 *
 * Each CLI start reads the device quota proxy file (`$PI_CODING_AGENT_DIR` or `~/.pi/agent`,
 * file `orca-model-quota-proxy.json`). When that file exists its `HTTP_PROXY`, `HTTPS_PROXY`,
 * `ALL_PROXY` and `NO_PROXY` values become the child's whole proxy environment, in both
 * upper- and lower-case form, and it has to name an http(s) `HTTPS_PROXY` so an https quota read
 * cannot silently go out directly; the CLI still decides whether it honours a proxy through its
 * own `features.respect_system_proxy` setting, which the `systemProxy` policy above can force. A
 * file that exists but cannot be used reports `unavailable` instead of connecting directly, and
 * a device without the file keeps its inherited environment.
 *
 * Each policy keeps the last correct observation plus the state of the latest attempt: inside the
 * cache ttl a plain read repeats that state, so a failed refresh never turns the same numbers back
 * into a fresh result and an unknown quota stays unknown. A confirmed `auth_required`/`expired`
 * from the CLI voids the numbers of every policy at once, and attempts started before it cannot
 * publish afterwards.
 */
export function createCodexQuotaReader(options?: CodexQuotaReaderOptions):
  (options?: CodexQuotaReadOptions) => Promise<LocalQuotaResult>