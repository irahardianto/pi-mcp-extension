# Configuration Reference

`pi-mcp-extension` loads server definitions from JSON/JSONC files (a UTF-8 BOM at the start of the file, `//` line and `/* */` block comments are supported) and from Pi 1.x extensions calling `pi.registerMcpServer()`.

## Config Sources & Precedence

| Priority | Source | Scope & Trust Rules |
|---|---|---|
| 1 (Highest) | `<cwd>/.pi/mcp.json` | **Project** — Overrides per server and per explicitly stated `settings` key. Loaded on `session_start` **only when the project is trusted** (`ctx.isProjectTrusted()`); never read at bootstrap or in untrusted projects. |
| 2 | `<agent dir>/mcp.json` | **Global** — Applies to all projects. Resolves `$PI_CODING_AGENT_DIR` like Pi's `getAgentDir()` (`~` / `~/` expansion, `file://` URLs, and on Windows `~\` plus `/c/...`, `/mnt/c/...`, `/cygdrive/c/...` drive paths) when set, falling back to `~/.pi/agent/mcp.json`. |
| 3 | `pi.registerMcpServer()` | **Extension-registered** — Discovered via `pi.getMcpServers()` and updated live on `mcp_servers_change` events when replacing `builtin:mcp`. Any server with the same name in `mcp.json` takes precedence. |

### Per-Server Error Isolation

Validation errors are isolated per server during session loading: one invalid server entry (or invalid project override) is reported naming its file and server without wiping healthy servers in the same or lower-precedence config file.

### Disabling MCP for One Run

`pi --no-mcp` disables `pi-mcp-extension` for that invocation even when it replaces `builtin:mcp`. No MCP config is loaded, no servers connect, and no MCP commands or tools are registered. As with Pi itself, `--no-mcp` has no effect when it appears after `--` or as another option's value.

## Full Example

See also [`examples/mcp.json.example`](../examples/mcp.json.example) for a copy-ready template.

```jsonc
{
  "settings": {
    "toolPrefix": "mcp",         // Tools appear as mcp_<server>_<tool> (default: "mcp")
    "requestTimeoutMs": 30000,   // Per-request timeout in ms (default: 30000)
    "maxRetries": 5              // Max reconnection attempts, 0-10 (default: 5)
  },
  "autoEnableCodemode": true,    // Auto-activate Pi's codemode tool when any codemode server/tool is configured
  "mcpServers": {

    // ── HTTP servers with OAuth 2.1 ──────────────────────────────────────────
    "supabase": {
      "transport": "streamable-http",
      "url": "https://mcp.supabase.com/mcp",
      "auth": {
        "type": "oauth"
      },
      "lifecycle": "eager"
    },
    "deepsource": {
      "url": "https://mcp.deepsource.com/mcp", // "transport" defaults to "streamable-http" when "url" is set
      "auth": {
        "type": "oauth"
      },
      "lifecycle": "eager"
    },

    // ── HTTP servers with static API key / Bearer headers ────────────────────
    "zai-web-search": {
      "transport": "streamable-http",
      "url": "https://api.z.ai/api/mcp/web_search_prime/mcp",
      "headers": {
        "Authorization": "Bearer YOUR_ZAI_API_KEY"
      },
      "lifecycle": "lazy"
    },

    // ── Legacy SSE servers ───────────────────────────────────────────────────
    "legacy-server": {
      "transport": "sse",
      "url": "https://example.com/sse",
      "lifecycle": "lazy"
    },

    // ── stdio subprocess servers ─────────────────────────────────────────────
    "pathfinder": {
      "command": "/path/to/pathfinder-mcp",
      "transport": "stdio",
      "lifecycle": "eager"
    },
    "context7": {
      "command": "npx",
      "args": ["-y", "@context7/mcp"],
      "cwd": "./",
      "transport": "stdio",
      "lifecycle": "lazy"
    },
    "filesystem": {
      "command": "npx",
      "args": ["-y", "@modelcontextprotocol/server-filesystem", "/workspace"],
      "transport": "stdio",
      "lifecycle": "lazy",
      "env": {
        "NODE_ENV": "production"
      }
    }
  }
}
```

## Global Settings

In project-level `.pi/mcp.json`, `settings` keys carry no defaults — only the keys explicitly stated in the project file override global settings.

| Field | Type | Default | Description |
|---|---|---|---|
| `settings.toolPrefix` | `string` | `"mcp"` | Prefix for registered tools: `<prefix>_<server>_<tool>`. Must match `^[a-zA-Z][a-zA-Z0-9_]*$`. |
| `settings.requestTimeoutMs` | `number` | `30000` | Default per-request timeout in ms. For `tools/call`, this is an inactivity deadline: every `notifications/progress` event from the server restarts it. A server reporting progress indefinitely has no wall-clock cap — cancel the tool to stop it. |
| `settings.maxRetries` | `number` | `5` | Max reconnection attempts (`0`–`10`) before giving up. |
| `autoEnableCodemode` | `boolean` | `true` | Top-level key (alongside `settings` and `mcpServers`). Controls whether configuring any `"codemode"` server or tool automatically activates Pi's built-in `codemode` tool. Project `.pi/mcp.json` overrides global when set. |

## Per-Server Config

For Pi 1.x / 1.3.0 config compatibility, server entries also accept:
- `type` as an alias for `transport`, and `"http"` as an alias for `"streamable-http"`
- `oauth` as an alias for `auth`
- `timeout` (in seconds) as an alias for `requestTimeoutMs`
- `enabled: false` to keep the server configured but out of the eager set (normalized to `lifecycle: "lazy"`, even if `lifecycle: "eager"` is also set)

> [!NOTE]
> Pi's `auth.provider` (`/login` provider token) is **rejected** at load time with a `config` error instead of being silently downgraded to OAuth 2.1 — use `auth` (OAuth 2.1) or static `headers`.

| Field | Type | Default | Description |
|---|---|---|---|
| `transport` (or `type`) | `"stdio" \| "streamable-http" \| "http" \| "sse"` | `"stdio"` (`"streamable-http"` when `url` is set without `command`) | Transport protocol (`"http"` is normalized to `"streamable-http"`). |
| `command` | `string` | — | Executable to spawn (**required** for `stdio`). |
| `args` | `string[]` | `[]` | Arguments for the command. |
| `cwd` | `string` | session working directory | Working directory for a `stdio` server (rejected on `streamable-http` / `sse`). Relative paths resolve against the session working directory; a leading `~` expands to your home directory. |
| `env` | `Record<string, string>` | — | Extra environment variables for the child process (**literal values**, no `${VAR}` or `!cmd` interpolation — WYSIWYG config). |
| `url` | `string` | — | Server URL (**required** for `streamable-http` and `sse`). |
| `headers` | `Record<string, string>` | — | Static headers sent with `streamable-http` and `sse` requests. When `auth` is set, OAuth owns `Authorization`, so an `Authorization` entry here is ignored (other headers still apply). |
| `auth` (or `oauth`) | `object` | — | OAuth 2.1 configuration described below and in [`OAUTH.md`](../OAUTH.md) (`streamable-http` / `sse` only). |
| `description` | `string` | — | Optional server summary attached to each registered tool's `namespace` and shown in Pi's `mcp_servers` system-prompt section for indirect servers (sanitized and secret-redacted, bounded to 250 characters; connected servers fall back to the first line of handshake `instructions` when omitted). |
| `lifecycle` | `"eager" \| "lazy"` | `"lazy"` (`"eager"` for `pi.registerMcpServer()` unless `enabled: false`) | `eager` = auto-start on `session_start`; `lazy` = connect on demand via `mcp_connect`, `/mcp:start`, or `/mcp:auth`. |
| `enabled` | `boolean` | `true` | Pi 1.3.0 switch: `false` keeps the entry configured but out of the eager set (normalized to `lifecycle: "lazy"`, even when `lifecycle: "eager"` is also set). |
| `exposure` | `"direct" \| "deferred" \| "codemode" \| "hidden"` | `"direct"` | Pi 1.3.0 tool exposure for every tool of this server (see [`TOOL-EXPOSURE.md`](./TOOL-EXPOSURE.md)). `"codemode-deferred"` is accepted as an alias for `"codemode"`. |
| `toolExposure` | `Record<string, "direct" \| "deferred" \| "codemode" \| "hidden">` | — | Per-tool exposure overrides keyed by the raw MCP tool name or a `*` wildcard pattern; an exact key wins, then the first matching pattern in declaration order, then `exposure`. |
| `requestTimeoutMs` (or `timeout`) | `number` | global setting | Per-server timeout override in ms (`timeout` is in seconds and multiplied by `1000`). |
| `healthCheckIntervalMs` | `number` | disabled | Opt-in periodic ping interval in ms for proactive connection health monitoring. |

## Project Override Entries

A trusted project's `.pi/mcp.json` may carry a Pi 1.3.0 **partial override** for a global server: an entry with no `command`, `url`, `type`, or `transport` changes only per-project settings and keeps the rest of the global entry, including credentials the project cannot set itself.

```jsonc
// ~/.pi/agent/mcp.json
{ "mcpServers": { "internal-tools": { "command": "internal-mcp", "lifecycle": "eager" } } }

// <project>/.pi/mcp.json — turn it off for this project only
{ "mcpServers": { "internal-tools": { "enabled": false } } }
```

An override may set `enabled`, `lifecycle`, `exposure`, and `toolExposure` — narrowing or widening what the agent sees in that project without copying the global server's credentials. Any other key, or an override for a name no global entry defines, is reported as a per-server config error naming the file and server.

## OAuth Config

Configured under `auth` (or `oauth`). Token and client state are persisted per server in `<agent dir>/mcp-auth/<hash>.json` (`0700` directory, `0600` files on POSIX) with atomic writes, origin (`serverUrl`) and authorization-server (`issuer`) binding, and automatic backup of corrupt state files. See [`OAUTH.md`](../OAUTH.md) for architecture and troubleshooting details.

| Field | Type | Default | Description |
|---|---|---|---|
| `type` | `"oauth"` | `"oauth"` | Authentication type. |
| `scope` | `string` | discovered | Requested scope when the server does not advertise one in `WWW-Authenticate`. |
| `clientId` | `string` | dynamic registration | Pre-registered OAuth client ID (skips Dynamic Client Registration). |
| `clientSecret` | `string` | — | Secret for a pre-registered confidential client (used in memory; never written to disk). |
| `clientName` (or `oauth.clientName`) | `string` | `pi-mcp/<server name>` | `client_name` sent with Dynamic Client Registration, for servers that only accept known clients. |
| `redirectUrl` (or `oauth.callbackUrl` / `oauth.callbackPort`) | `string` | `http://127.0.0.1:19876/callback` | Local HTTP loopback callback (`localhost`, `127.0.0.1`, or `::1` with path `/callback` and an explicit non-zero port; `callbackPort` maps to `http://127.0.0.1:<port>/callback`). Scans forward from `19876` when omitted; binds the exact host and port when configured. |

When both aliases are set, `oauth.callbackPort` (an integer from `1` to `65535`) fills in a missing port in `oauth.callbackUrl` (`http://localhost/callback` plus `19877` becomes `http://localhost:19877/callback`); an invalid `callbackPort` or a conflicting explicit port in the URL is a config error. Port `80` is HTTP's default and counts as missing.
