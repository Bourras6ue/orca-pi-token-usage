# Pi Token Usage · Orca Sidebar Plugin

**[中文](./README.md)** · **English**

> **Archived / No longer maintained**: This repository is no longer maintained and will not receive further updates or fixes. The code is kept for reference only.

View [Pi Coding Agent](https://github.com/badlogic/pi-mono) token usage and cost breakdowns right inside [Orca](https://github.com/stablyai/orca)'s right sidebar. The panel automatically follows your focused workspace across your local machine and paired remote Orca servers—no SSH setup required.

## Screenshots

| Auto-Follow Overview | Multi-Session Switcher |
| :---: | :---: |
| <img src="./docs/images/overview.png" alt="Auto-follow overview" width="320" /> | <img src="./docs/images/multiple.png" alt="Multi-session switcher" width="320" /> |

| Turn Transcript Expansion | Exact Mode, Model Breakdown & Per-Request Details |
| :---: | :---: |
| <img src="./docs/images/transcript.png" alt="Turn transcript expansion" width="320" /> | <img src="./docs/images/expanded.png" alt="Exact mode, model breakdown and per-request details" width="320" /> |

## What You Get

- **Workspace-Level Auto-Follow (Local + Paired Remote)**
  - **Single Pi session**: Automatically follows the active Pi session in the focused workspace (both native chat and terminal modes) without a manual picker.
  - **Multiple Pi sessions**: Uses the Orca chat tab name when available, preferring one you set by hand over the generated one, then the Pi session name or a prompt preview. The latest prompt appears as a subtitle unless it would duplicate the title or the session has only one turn. The list also shows status, turn count, and relative activity time.
  - **No Pi session**: Clears previous session numbers immediately so stale data never leaks across workspaces.
  - **Event-driven + 10 s visibility polling**: Refreshes automatically on workspace switch or local agent status change (100 ms debounce), and polls quietly every 10 seconds while the panel is visible. If the session snapshot hasn't changed, your expanded transcript and request cards stay open.
- **Session Totals & Active Model Breakdown**
  - **Hero summary card**: Displays compact and exact token totals side by side with a one-click **Exact** toggle. Input, output, cache read, and cache write are laid out in a 2×2 semantic grid that distinguishes real `0` from unreported `—`.
  - **Active models**: Aggregates usage by `provider/model` on the active branch, sorted by total tokens descending, matching the session total directly for easy reconciliation.
- **Per-Turn Totals, Per-Request Details & Structured Transcripts**
  - Each turn sums all model requests made before and after tool calls so you can see what a full question actually cost.
  - Clicking **Expand original** on a turn always preserves the **user prompt** and **final assistant reply**, condensing intermediate thinking and tool calls/results into compact one-line steps (e.g., `Read ...`, `Edited ...`, `Ran ...`) so long tool chains never push out the final answer.
  - Clicking **Expand requests** reveals every individual model request (duration, model, stop reason, token breakdown), and lets you inspect full tool arguments and raw outputs on demand.

## Requirements

- **Orca Desktop**: `>= 1.4.261` (verified on `1.4.279`)
- **Pi Coding Agent**: Standard JSONL session logs (default `~/.pi/agent/sessions`)
- **Model quota (optional)**: a signed-in `codex` CLI on the workspace device, or a signed-in official `agy` CLI on this machine.

## Installation & Setup

### Local Usage

Clone the repository and load it as a development folder (recommended, as this also allows other paired machines to query this host):

```sh
git clone https://github.com/Bourras6ue/orca-pi-token-usage.git
orca plugin dev load ./orca-pi-token-usage --json
```

If you only need local viewing and never need other paired devices to query this machine, you can also install it directly:

```sh
orca plugin install https://github.com/Bourras6ue/orca-pi-token-usage
```

On first load, Orca will display the requested permissions for your approval. Approve it in **Settings → Plugins** or re-run with `--approve <fingerprint>`. Then open **Pi Token 用量** from the right activity bar.

`install` pins the newest version tag, so installed copies do not follow new releases automatically. To upgrade, run `orca plugin update local.pi-token-usage` on each machine that has it installed (or `orca plugin update --all` for every plugin). A `dev load` folder reloads by itself after `git pull`.

### Paired Remote Workspaces (Native Orca Channel, No SSH)

If you use Orca pairing across multiple machines (macOS, Windows, or Linux), load this plugin with `dev load` on each remote host you want to inspect. Switching to that host's workspace in your desktop Orca will automatically route queries over Orca's encrypted pairing channel—no SSH configuration or extra ports needed:

- **macOS / Linux**:
  ```sh
  orca plugin dev load /path/to/orca-pi-token-usage --json
  ```
- **Windows (run in local PowerShell on the Windows machine)**:
  ```powershell
  orca plugin dev load "C:\Users\<you>\Projects\orca-pi-token-usage" --json
  ```

> **Headless Linux servers**: Orca's lightweight Node-only headless runtime (`orcad`) does not include the plugin host service. To enable this plugin on a headless Linux server, run the full Linux Orca build with `xvfb-run` and `ORCA_SERVE_RUNTIME=electron`, then run `dev load`.

## Model quota: Codex and Antigravity

- Both **Codex** and **Antigravity** follow the workspace device. For paired workspaces, install or load this plugin on the paired device as well. When Orca cannot confirm the device, neither card will fall back to this machine.
- Switching back to a previously visited device shows its cached result with an updating badge while a fresh read runs. Both cards start collapsed.
- Use the card's top-right button to force a fresh query for its source. The remaining/used switch only changes display; missing values stay unknown.

### Codex

- **Needs**: a `codex` CLI on that device's `PATH`, signed in with a ChatGPT account (`codex login`). The plugin removes `OPENAI_API_KEY`, `CODEX_API_KEY`, and the Orca pairing variables from the CLI's environment, so only the CLI's own login counts; an API-key environment login yields no plan quota and the card shows **Not signed in**. Without a CLI the card shows **No CLI**.
- **How it starts on Windows**: a global npm install only provides `codex.cmd` and `codex.ps1`, which need a shell. The plugin looks in `PATH` and the npm global prefixes (such as `%APPDATA%\npm`) for the native `codex.exe` in the same install (the `@openai/codex` `vendor` directory) and starts that absolute path without a shell; only when no native executable exists does it fall back to `codex` on `PATH`. macOS and Linux still start `codex` from `PATH`.
- **Using it**: the quota is read after you switch workspace. When the login expired or is missing, sign in again on that device and press the card's refresh button. A confirmed login failure clears the figures shown before it, since those numbers came from the session that just failed.
- **Proxy policy**: the `codexSystemProxy` setting decides whether this read lets the CLI use the system proxy. The default follows the Codex configuration; the other two values force the system proxy on or off. With it off, the CLI may use an environment proxy or connect directly, which is its own behaviour. A failed read never retries another route and only reports **Unavailable**.
- **When a specific proxy is required**: write a local file as described in **Device-local quota proxy configuration** below.

### Antigravity

Install the official `agy` CLI and sign into the desired Antigravity account on that device. The plugin runs `agy -p /usage --output-format json --print-timeout 20s` on the workspace's owning device (reusing a 60-second in-memory cache on plain reads; clicking refresh forces a new query) and displays the signed-in account, model groups, reported quota windows, and reset times. Login and account selection stay in the official client; running the query while signed out may prompt for login.

### Device-local quota proxy configuration

File path (follows `PI_CODING_AGENT_DIR`):

- `$PI_CODING_AGENT_DIR/orca-model-quota-proxy.json`
- With the variable unset: `~/.pi/agent/orca-model-quota-proxy.json` (Windows: `%USERPROFILE%\.pi\agent\orca-model-quota-proxy.json`)

**When to use it**: Orca's plugin process does not necessarily inherit the terminal's proxy environment. Write this file when the quota subprocesses need a proxy, while the system proxy or a PAC file is not usable and you would rather not change system settings. The file being absent is the normal default, and the child keeps its inherited environment.

**Smallest usable content** (placeholder addresses; use your own):

```json
{ "HTTPS_PROXY": "http://127.0.0.1:8080" }
```

With a direct-connection exception list:

```json
{ "HTTPS_PROXY": "http://127.0.0.1:8080", "NO_PROXY": "localhost,127.0.0.1" }
```

Rules:

- Only the upper-case keys `HTTP_PROXY`, `HTTPS_PROXY`, `ALL_PROXY`, and `NO_PROXY` are accepted; any other key, including a lower-case spelling, counts as a configuration error.
- `HTTPS_PROXY` is required and must be `http://` or `https://`, because the quota read leaves over https; `ALL_PROXY` may name a `socks5://` endpoint. A proxy endpoint cannot carry a path, query, or fragment, and `NO_PROXY` is a host list without schemes.
- When the file exists it is the child's entire proxy environment, so inherited proxy variables (including `ANTIGRAVITY_PROXY`) are removed. If the file is wrong (JSON syntax, key name, missing `HTTPS_PROXY`), the panel only shows **Unavailable** without naming the cause, and the read does not fall back to a direct connection; check the file against the rules above.
- Treat the file as local configuration: keep it in your own device's Pi agent directory, readable by your user only (for example `chmod 600`), and keep it out of repositories, issues, and logs. If the proxy needs a user name and password, writing them into the URL stores them in this file on this machine and passes them to that child; use placeholders in docs, screenshots, and reports.
- It is separate from the `codexSystemProxy` setting: the file supplies the proxy endpoint, and the setting only decides whether the Codex CLI uses the system proxy.

## Settings

Configure optional settings under **Settings → Plugins → Pi Token 用量**:

| Setting | Purpose | Default |
|---|---|---|
| `localSessionsDir` | Absolute path to your Pi JSONL session directory (matches standard Pi filenames only) | Empty (Pi's default directory) |
| `orcaCliPath` | Path to the `orca` CLI executable used for cross-host queries | Empty (auto-derived from the running Orca app bundle) |
| `codexSystemProxy` | System proxy policy for Codex quota reads. Disable only if your network permits the CLI to use an environment proxy or connect directly. | Use Codex configuration |

## Permissions & Data Boundaries

- **`trusted-worker`**: Runs a separate Node process under your OS user account to read configured Pi session logs and invoke the local `orca` CLI for paired remote workspaces. Orca 1.4.279's plugin API does not return native chat tab names, so the plugin also queries the local Orca database for the names of matched Pi chats in the current workspace, preferring a hand-set name over the generated one and ignoring tabs whose names disagree. If the database is unavailable, it uses the Pi log title.
- **Quota reads**: the plugin starts the signed-in `codex` or `agy` CLI and reads quota fields from its reply. It does not read credential files or forward Antigravity data over pairing.
- **`settings:own`, `workspace:read`, `agent:read`**: Reads plugin settings, focused workspace context, and active Pi session metadata.
- **On-demand transcripts**: Collapsed lists transfer only counts, metadata, and short plain-text previews. Full recorded blocks are loaded only when you click expand, bound to the current log snapshot. Approving `dev load` on a remote host grants your paired devices read access to usage and on-demand transcripts for known `sessionId`s in that host's Pi session directory.

## Counting Rules & Known Limits

- **Active branch only**: Follows the JSONL `parentId` chain from the latest persisted leaf, excluding abandoned branches and nested tool-internal model usage.
- **Totals & missing metrics**: Prefers Pi's recorded `totalTokens`; falls back to summing the four token fields only when all four are present. Missing `cost` alone never triggers an incomplete warning or hides model token shares.
- **Snapshot consistency**: Pagination, request expansion, and transcript loading are bound to a single log snapshot; if new entries are appended or the branch changes, the panel prompts you to refresh.
- **Multiple tabs in one workspace**: Orca 1.4.277's plugin API does not expose which chat tab is active within a single workspace, so multi-session workspaces display a quick switcher instead of guessing.

## Development & Verification

No build step is required—Orca loads the TypeScript and TSX source directly:

```sh
orca plugin test . --json
orca plugin check . --json
orca plugin validate . --json
orca plugin inspect . --json
```

## Contributing

Forks, customizations, and derivative work are welcome. Feel free to open an [Issue](https://github.com/Bourras6ue/orca-pi-token-usage/issues) for bugs or feature ideas, or submit a [Pull Request](https://github.com/Bourras6ue/orca-pi-token-usage/pulls).

## License

[MIT](./LICENSE)
