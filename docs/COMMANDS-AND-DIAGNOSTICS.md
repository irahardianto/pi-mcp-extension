# Commands, Agent Tools & Diagnostics

## Slash Commands

Server-name arguments provide tab autocomplete from configured MCP servers. `/mcp:auth` suggests only servers configured for OAuth (including after `--reset`).

| Slash Command | Description |
|---|---|
| `/mcp` | Show status summary of all configured servers. |
| `/mcp <name>` | Show detailed status for one server: config source, transport/lifecycle, tool activation, handshake instructions, OAuth credential status, failure hint, and stderr ring buffer. |
| `/mcp:start <name>` | Connect a server and wait for tool discovery. |
| `/mcp:stop <name>` | Cancel a pending connection, startup prompt, or authorization, or stop a running server and deactivate its tools. |
| `/mcp:auth <name>` | Connect (or force a fresh reconnect if already `ready`) using stored OAuth credentials and client registration; request browser authorization only if needed. |
| `/mcp:auth <name> --reset` | Discard stored tokens and client registration (re-running Dynamic Client Registration) and request fresh authorization (`--reset` may appear before or after `<name>`). |
| `/mcp:resources` | Show resource and template counts for every connected server. |
| `/mcp:resources <name>` | List one server's resources (`uri`, description, MIME type) and URI templates, capped at 50 rows plus an "and N more" line. |
| `/mcp:resources <name> <uri>` | Read one resource (template URIs filled in) and preview its text or image summary in a notification. |
| `/mcp:builtin disable` | (Pi 1.x) Add `"-builtin:mcp"` to `extensions` in the global `settings.json`, which silences Pi's startup warning unless a trusted project's settings add `"+builtin:mcp"`. Run `/reload` to apply. |
| `/mcp:builtin enable` | (Pi 1.x) Replace that entry with `"+builtin:mcp"`, for example before uninstalling this extension. |

### Pi's built-in MCP

When this extension is installed globally and `extensions` in the global `settings.json` has no `builtin:mcp` entry and no `!` exclude glob matching `builtin:mcp`, each launch with a UI (TUI or RPC) asks whether to disable Pi's built-in MCP. OAuth prompts come first: if one is waiting or arrives, the question is left for the next launch. It never asks in print or JSON mode, for one-run `pi -e` installs, or for project installs. `settings.json` changes only if you accept. "Keep as-is" is remembered in `<agentDir>/pi-mcp-builtin-prompt-dismissed`. While the global setting is undecided, `/mcp` ends with a one-line hint.

## Agent Tools

Built-in agent tools let the LLM inspect servers, connect them on demand, and read MCP resources directly. On Pi 1.3.0+, `mcp_status` and `mcp_connect` register with `exposure: "model-only"` so session-management tools stay out of `codemode` sandboxes, while `mcp_list_resources` and `mcp_read_resource` remain callable from both the model and `codemode` scripts and declare TypeBox `outputSchema` / `structuredContent` so `codemode` scripts receive typed objects and image blocks directly.

| Agent Tool | Parameters | Description |
|---|---|---|
| `mcp_status` | `{}` | List configured servers with `lifecycle`, `state`, `tools` (`discovered` / `active` / `expected`, plus optional `inactiveDirect` / `indirectFiltered`), `auth` credential summary, `source` (`"global"` / `"project"` / `"extension"` / `"unknown"`), optional `instructions` (when connected), and safe `error` action hints (never returns tokens, headers, or authorization URLs). |
| `mcp_connect` | `{ name: string }` | Connect one named server, run interactive OAuth if needed, and verify that configured `direct` tools are active before returning success (includes sanitized server `instructions` when provided; returns fixed actionable categories on failure instead of raw server response text). |
| `mcp_list_resources` | `{ server?: string }` | List `resources/list` entries (`uri`, `name`, `description`, `mimeType`) and `resources/templates/list` URI templates for connected servers, naming stopped servers (`stoppedServers`), servers without the `resources` capability (`resourcesUnsupported`), and per-server listing failures (`error`) without dropping healthy servers' rows (read-only; returns `{ servers, stoppedServers }` as `structuredContent` in `codemode`). |
| `mcp_read_resource` | `{ server: string, uri: string }` | Read one resource via `resources/read`: text resources return their text (including empty text), valid `image/svg+xml` blobs decode to UTF-8 SVG text, supported raster `image/*` blobs (`png`, `jpeg`, `gif`, `webp`, `bmp`, `tiff`) return an image block, and other binary blobs return a `[Binary resource: uri (mimeType, ...)]` summary instead of filling the context window or breaking provider adapters (read-only; returns `{ server, uri, content }` as `structuredContent` in `codemode`, where `png`, `jpeg`, `gif`, and `webp` image blocks work directly with `image(block)`). |

### `mcp_status` Output & Server Instructions

`mcp_status` returns a JSON array of [`ServerStatusRow`](../src/server-status.ts) objects:

```json
[
  {
    "name": "supabase",
    "lifecycle": "eager",
    "state": "ready",
    "tools": { "discovered": 12, "active": 12, "expected": 12 },
    "auth": "credentials stored",
    "source": "global"
  }
]
```

Connected servers that send MCP handshake instructions include an optional `instructions` field (also shown in `/mcp <name>` as `Instructions:` and included in `mcp_connect` success responses). Instructions are secret-redacted, stripped of terminal control characters, collapsed to one line, and capped at 500 UTF-16 code units. Blank instructions and stopped servers omit the field. Treat server instructions as untrusted server hints, not local policy.

## Inspecting One Server (`/mcp <name>`)

`/mcp <name>` answers "why is this server in this state?" without leaving Pi:

```text
Server: supabase
State:  stopped
Retries: 5
Transport: streamable-http
Lifecycle: lazy
Source: global
Tools: 0/0 active
OAuth: credentials stored
Last error: Connection timed out after 30000ms
Hint: run with PI_MCP_DEBUG=1 pi to log redacted diagnostics, or report server issues at https://github.com/irahardianto/pi-mcp-extension/issues

Recent output:
(no stderr output from supabase)
```

- **`Source`**: The winning entry — `global` (`<agent dir>/mcp.json`), `project` (`<cwd>/.pi/mcp.json`), or `extension` (`pi.registerMcpServer()`). `mcp_status` reports the same value as `source` (or `"unknown"` if unrecorded).
- **Untrusted project**: When the project is untrusted, `Source` never says `project` and a `Project config: not loaded (<path>)` line explains why `.pi/mcp.json` is not in effect.
- **`Tools`**: Compares discovered tools with active tools in Pi. When `exposure` / `toolExposure` narrows the discovered set, `/mcp <name>` appends `(N configured direct)` — plus `, M direct inactive` or `, indirect filtered by --tools / --exclude-tools` when applicable — so a deliberate `0/N active` is not misread as a failure.
- **`OAuth`**: Shown only for servers with an `auth` config: `credentials stored`, `authorization may be required`, or `corrupt state file backed up (re-auth required)` (`mcp_status` reports `"not configured"` when `auth` is unset).
- **`Hint`**: Actionable next step on failure — `/mcp:auth <name>` (or `--reset` when stored credentials expired), waiting for another Pi process holding the auth lock, or `PI_MCP_DEBUG=1 pi` plus the issue tracker for connection failures.

## OAuth Startup, Headless/SSH & Concurrency Behavior

See [`OAUTH.md`](../OAUTH.md) for full details and troubleshooting.

- **Pi modes**: TUI and RPC (`--mode rpc`) support interactive OAuth authorization. In RPC mode, Pi emits `extension_ui_request` (`select` / `input`) events that the host answers or cancels via `extension_ui_response` (`{"value": "..."}` or `{"cancelled": true}`). Print (`-p` / `--print`) and JSON (`--mode json`) cannot show interactive dialogs and fail promptly when browser authorization is required.
- **Serialized OAuth dialogs in RPC**: An unanswered startup prompt holds the interactive authorization queue for subsequent OAuth flows until the RPC host answers/cancels the dialog or stops that server with `/mcp:stop <name>`. Non-OAuth servers and OAuth servers with valid stored tokens connect without waiting.
- **Startup prompt for eager OAuth servers**: Silent startup and background reconnects never open a browser unprompted or trigger Dynamic Client Registration when no client credentials are stored. In an interactive session, an eager OAuth server that needs authorization presents a sequential `<name> needs authorization` prompt (`Authorize now` / `Not now`). Declining leaves the server stopped, shows a `run /mcp:auth <name>` hint, and remembers the decline for the session.
- **Headless & SSH**: While authorization is pending, Pi displays the authorization URL and offers `Retry: open browser again`, `Paste redirect URL`, and `Cancel authentication`. Over SSH, open the URL locally and either forward the callback port (`ssh -L <port>:127.0.0.1:<port>`) or paste the browser's final `http://127.0.0.1:<port>/callback?code=...&state=...` URL into `Paste redirect URL`. Only `https:` (or loopback `http:`) authorization URLs reach the system browser opener.
- **Coordinated connects & cross-process locks**: Concurrent connect requests join an in-flight attempt; `--reset` supersedes a normal connect and shares one pending reset. Cross-process interactive flows serialize per server via `<agent dir>/mcp-auth/<hash>.json.lock` with a 30s heartbeat and automatic reclamation of dead local PIDs or stale heartbeats (>90s), while silent token refreshes can still persist rotated tokens.
- **Resetting stale client registrations (`--reset`)**: `/mcp:auth <name>` reuses cached Dynamic Client Registration (`clientInfo.client_id`). If an OAuth provider expires or purges a registered client (e.g., `Unrecognized client_id` or `invalid_client` in the browser), run `/mcp:auth <name> --reset` to discard the cached registration and re-register cleanly.

## Debug Log

Set `PI_MCP_DEBUG=1` before starting Pi to record extension diagnostics — server state transitions, retries and backoff, OAuth refresh and lock contention, 401/403 classification, and session reloads:

```bash
PI_MCP_DEBUG=1 pi
```

The log is written to `<agent dir>/logs/pi-mcp.log` (JSON Lines, one event per line):

```json
{"ts":"2026-01-01T00:00:00.000Z","level":"info","event":"server.state","server":"github","message":"Server github state starting -> ready","from":"starting","to":"ready","ms":412}
```

- **Off by default**: Without `PI_MCP_DEBUG=1`, no log file is created.
- **Private**: `0o700` directory and `0o600` file on POSIX, matching OAuth credential files.
- **Bounded & concurrent-safe**: Rotated to `pi-mcp.log.1` at ~2 MB (single backup kept). Concurrent Pi processes share the log without locking: a lost rotation race is non-fatal (entries are still appended), and size re-checks avoid clobbering a peer's fresh backup.
- **Redacted**: Only allow-listed field names are recorded, and a delimiter-aware pass masks credential-shaped substrings:
  - OAuth tokens, authorization codes, and PKCE verifiers
  - API keys and other JSON or key/value secrets (`api_key`, `x-api-key`, `private_key`, `password`, `secret`, `token`, and prefixed forms like `db_password` or `aws_secret_access_key`)
  - Credential-bearing URL query parameters (`?api_key=…`, `?token=…`, `?code=…`)
  - `Authorization` headers in any scheme or quoting, and URL userinfo passwords (`https://user:password@host`)
  - The same redactor protects `Recent output:` (`stderr`), handshake `instructions`, `notifications/progress` updates, `Last error:` lines, and start/auth/recovery failure notifications.
- **Best-effort**: A failed log write never breaks a connection or tool call.
- **Zero TUI stderr noise**: While a Pi UI is active, the extension never writes diagnostics to Pi's stderr — events go to the log file and user-actionable events surface as Pi notifications. Headless runs without a UI keep stderr output for warnings, errors, and child-server output.

Attach `<agent dir>/logs/pi-mcp.log` to bug reports; it contains no credentials.
