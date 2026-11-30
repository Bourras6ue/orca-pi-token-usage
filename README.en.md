# Pi Token Usage · Orca Sidebar Plugin

**[中文](./README.md)** · **English**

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
- **Model quota (optional)**: the Codex quota needs a signed-in `codex` CLI on that device; the Antigravity quota needs a snapshot on that device, and live refresh plus account switching need the companion script described below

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

The **Model quota (follows workspace device)** section at the bottom of the panel reads the ChatGPT plan quota of Codex and the quota of linked Pi Antigravity accounts. Which machine is read follows the focused workspace, the same way the session usage above does.

> **What Antigravity needs**: a redacted snapshot on that device, plus a companion script for refresh and account switching. The released pi-antigravity 0.16.0 contains neither entry point, so an official install leaves the Antigravity card at **No snapshot** with **Live refresh unavailable** on refresh; Codex quota and the session usage above are unaffected. How to supply the missing piece is covered below.

### Where the panel lives

- Click the bar-chart icon in the right activity bar to open **Pi Token 用量**. The quota section sits below the session usage, titled **Model quota (follows workspace device)**; once collapsed, its header still carries a one-line summary.
- One card per source: **Codex** and **Antigravity**, each with its own refresh button in the top right corner. When the figures come from a paired device, the header shows that device's badge.
- The Codex card starts collapsed while the workspace has a Pi session; click its title to expand. The Antigravity card starts expanded.

### How workspaces and devices relate

| Focused workspace | Which device the quota is read from |
|---|---|
| Local workspace | The device that opened the panel |
| Paired remote workspace | The device that owns the workspace, read over the Orca pairing channel |
| Owner device unresolved | Both cards show **Device not confirmed**, their refresh buttons are unavailable, and neither falls back to this machine |

Quota is counted per account, so when one account was used on several devices the figures include all of that usage and are not split per device. Changing device clears and re-reads both cards; switching sessions inside the same device does not re-read quota.

### Pairing and installing remote devices

1. Pair the devices in Orca first. This plugin does not pair anything and needs no SSH, open port, or copied credential.
2. Load this plugin on the device you want to inspect: `orca plugin dev load <path> --json`, or `orca plugin install <repository>`. The quota read runs in that device's plugin process, so a remote host without the plugin, or with a version that lacks the quota methods, shows **Reload the plugin** or **Unavailable**.
3. Antigravity refresh and account switching also need the companion script on that device; see the next section.

### Codex

- **Needs**: a `codex` CLI on that device's `PATH`, signed in with a ChatGPT account (`codex login`). The plugin removes `OPENAI_API_KEY`, `CODEX_API_KEY`, and the Orca pairing variables from the CLI's environment, so only the CLI's own login counts; an API-key environment login yields no plan quota and the card shows **Not signed in**. Without a CLI the card shows **No CLI**.
- **Using it**: the quota is read after you switch workspace. When the login expired or is missing, sign in again on that device and press the card's refresh button. A confirmed login failure clears the figures shown before it, since those numbers came from the session that just failed.
- **Proxy policy**: the `codexSystemProxy` setting decides whether this read lets the CLI use the system proxy. The default follows the Codex configuration; the other two values force the system proxy on or off. With it off, the CLI may use an environment proxy or connect directly, which is its own behaviour. A failed read never retries another route and only reports **Unavailable**.
- **When a specific proxy is required**: write a local file as described in **Device-local quota proxy configuration** below.

### Antigravity

- **A plain read opens the snapshot only**: the panel reads the redacted snapshot `antigravity-quota-v1.json` in that device's Pi agent directory, where accounts appear as opaque `acct-` ids and positional aliases, and the file holds no credentials. A plain read makes no network call. To label the rows and find the current account, the plugin reads Pi Antigravity's account information when the companion is installed; this stays on the machine and no credential leaves it.
- **Refresh and switching need the companion script**: it is looked up in exactly two places (`$PI_CODING_AGENT_DIR` defaults to `~/.pi/agent`, on Windows `%USERPROFILE%\.pi\agent`):
  - `$PI_CODING_AGENT_DIR/antigravity-quota-provider/src/usage/refresh-quota.mjs` (a local development checkout; a symlink works)
  - `$PI_CODING_AGENT_DIR/git/github.com/Rahularya01/pi-antigravity/src/usage/refresh-quota.mjs` (Pi Antigravity installed from its git source)

  Other install locations, including the npm package directory, are not searched. Making Antigravity quota work therefore needs a build that can write the snapshot and carries the refresh entry point, with the first path above pointing at it.
- **Using it**: pressing the card's refresh button runs the companion on that device, which queries each account with its own stored credential and rewrites the snapshot. The query never switches the current account.
- **Expiry**: **Login invalid** is the header badge and covers two states: no usable credential, or the server rejected this read (**Not signed in**), and a token that expired or is about to expire (**Login expired**). Only **Login expired** means the access token expired or is about to expire. Neither state means the account must be signed in again: let Pi verify or renew the current account first (for example by making one normal call with that account on that device), and sign in only if that fails. The snapshot reports credential status and holds no token; a quota refresh does not renew tokens.

### Account switching: scope and steps

Scope:

- Switching changes the current Pi Antigravity account on the device that owns the focused workspace: a local workspace switches this machine, a paired workspace switches that device. There is no switch control when the owner device is unresolved or the companion is missing.
- Switching runs only on an explicit press; opening the panel, expanding an account, and refreshing never switch. A refresh in progress blocks switching.
- It affects which account Pi Antigravity uses on that device afterwards. It does not touch the Codex account, the Orca workspace, sessions, or logs, and it does not touch other devices.

Steps:

1. Open the Antigravity card in **Model quota (follows workspace device)** and check the header reads **Current account …**.
2. Only a row the companion verified as not current carries a **Switch** button. Without a current-account flag the panel neither guesses the account nor offers a switch.
3. Press **Switch**; that row shows **Switching…**.
4. On success the owning device confirms the new account and the list is read again. On failure the row shows **Switch did not complete. The previous account and figures stay on screen; refresh to confirm the device's current account.** Refresh to confirm instead of pressing repeatedly.

### Quota windows and the display switch

- **Codex card**: lists the reported pools with their period windows, each showing duration, used or remaining percentage, a progress bar, and the reset time; several pools on one account are told apart by the reported name or **Shared pool n**. A window that carries only a period or reset time stays **Value unknown**.
- **Antigravity card**: each account starts with one summary line per model family listing 5 hours and 7 days (for example `Gemini: 5h … · 7d …`); windows of other lengths sit in the pool detail behind the expand control. A window the source did not report shows — and is never derived from another window.
- **Show remaining quota** applies to percentages, progress bars, and summaries for both sources together. With it off, used quota is shown, and the choice is remembered.
- **Exact mode** (the switch on the totals card) covers quota too: by default values below 1% and above 99% read `<1%` and `>99%`, and exact mode prints two decimals with a full date and time. A missing percentage always prints — and never counts as 0%.

### Refresh, expiry, and unavailability

Quota is read automatically once, when the panel resolves the workspace's owning device. The panel refresh in the top right only re-probes the workspace and session usage, and the foreground poll does not query quota either; use a card's refresh button to re-read quota.

Four situations, kept apart:

| What you see | What it means | What to do |
|---|---|---|
| **Live refresh unavailable**, **No snapshot**, **Snapshot invalid** | The companion is missing, no snapshot has been written, or the snapshot has a bad shape | Provide the companion as described above and refresh; rerun the snapshot write when the file is invalid |
| **Not signed in**, **Login invalid** | The Codex CLI is not signed in; Antigravity has no usable credential, or the server rejected this read | For Codex, run `codex login` on that device and refresh; for Antigravity, let Pi verify the current account and sign in only if that fails |
| **Login expired** | Login credentials expired: the CLI login for Codex, the access token for Antigravity, which may also be about to expire | For Antigravity, let Pi renew or verify first and sign in only if that fails; for Codex, run `codex login` and refresh |
| **Expired**, with the earlier figures and observation time | Stale data: the snapshot is too old, or every reported reset time has passed | The figures remain readable; refresh for current values |
| **Unavailable**, **Device not confirmed** | A failed read, an unusable proxy configuration, or an unresolved owning device | Refresh the workspace when the device is unresolved; otherwise retry later and check the proxy configuration against the rules below |

What survives a failed refresh: Antigravity keeps the last result and adds **Refresh did not succeed; the previous result is still shown** inside the card. A confirmed Codex login failure clears the figures instead, because those numbers belong to the session that just failed.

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
- **Quota reads start child processes**: a Codex read starts the `codex` CLI on that device, and an Antigravity refresh or account switch starts the companion script in the Pi agent directory. Those two make the network requests; the panel itself does not reach the network. The plugin makes no model calls and writes nothing to Pi logs or the Orca database.
- **Credentials**: plain reads and quota refreshes do not modify Pi's credential files; a refresh only uses each account's stored credential to query quota and writes the redacted snapshot. After an explicit **Switch**, the companion updates `antigravity-accounts.json` and `auth.json` on the target device, and renews the target account's token when it is about to expire.
- **Snapshot and cross-device data**: Antigravity is read from the redacted snapshot Pi Antigravity writes, where accounts appear as opaque `acct-` ids and positional aliases. To label accounts, the companion reads local account information and login state on that machine and returns names, opaque ids, and a current-account flag only; credential contents never leave the machine. What crosses the pairing channel is display names when an account has one, quota numbers and status, and on-demand transcript text, never tokens or credentials.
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
