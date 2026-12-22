# <img src="https://raw.githubusercontent.com/irahardianto/pi-mcp-extension/main/docs/icon.svg" width="32" height="32" align="top" alt="" /> pi-mcp-extension

[![npm version](https://img.shields.io/npm/v/pi-mcp-extension.svg)](https://www.npmjs.com/package/pi-mcp-extension)
[![npm downloads](https://img.shields.io/npm/dm/pi-mcp-extension.svg)](https://www.npmjs.com/package/pi-mcp-extension)
[![license](https://img.shields.io/npm/l/pi-mcp-extension.svg)](https://github.com/irahardianto/pi-mcp-extension/blob/main/LICENSE)
[![CI](https://github.com/irahardianto/pi-mcp-extension/actions/workflows/ci.yml/badge.svg?branch=main)](https://github.com/irahardianto/pi-mcp-extension/actions/workflows/ci.yml)<br>
[![Code Coverage](https://qlty.sh/gh/irahardianto/projects/pi-mcp-extension/coverage.svg)](https://qlty.sh/gh/irahardianto/projects/pi-mcp-extension)
[![Maintainability](https://qlty.sh/gh/irahardianto/projects/pi-mcp-extension/maintainability.svg)](https://qlty.sh/gh/irahardianto/projects/pi-mcp-extension)
[![OpenSSF Scorecard](https://api.scorecard.dev/projects/github.com/irahardianto/pi-mcp-extension/badge)](https://scorecard.dev/viewer/?uri=github.com/irahardianto/pi-mcp-extension)
[![OpenSSF Best Practices](https://www.bestpractices.dev/projects/15659/badge)](https://www.bestpractices.dev/projects/15659)

**Production-hardened [Model Context Protocol (MCP)](https://modelcontextprotocol.io/) client extension for the [Pi coding agent](https://pi.dev).** Connect Pi to `stdio`, `streamable-http`, and legacy `sse` MCP servers with lazy/eager lifecycles, prompt-cache-stable tool ordering, OAuth 2.1 (PKCE + DCR), and redacted diagnostics.

[Why this over `builtin:mcp`?](#why-pi-mcp-extension-instead-of-builtinmcp) · [Quick Start](#quick-start) · [Configuration](#configuration-at-a-glance) · [Commands & Tools](#commands--agent-tools) · [Documentation](#documentation)

---

## Why `pi-mcp-extension` instead of `builtin:mcp`?

Pi 1.x ships a built-in MCP extension (`builtin:mcp`). `pi-mcp-extension` is a drop-in replacement focused on **reliability, prompt-cache stability, lazy server control, legacy transport compatibility, and deep diagnostics**:

| Capability | `pi-mcp-extension` | Pi `builtin:mcp` |
|---|---|---|
| **Transports** | `stdio`, `streamable-http` (`"http"`), **and legacy `sse`** | `stdio`, `streamable-http` (no `sse`) |
| **Lazy servers & agent connect** | Per-server `lifecycle: "lazy"` (default) or `"eager"`, plus **`mcp_status` / `mcp_connect` agent tools** and `/mcp:start` / `/mcp:stop` | Connects all enabled servers at session start; no `mcp_status` / `mcp_connect` agent tools |
| **Prompt-cache-safe tool order** | Deterministic ordering across active tools, `/tree`, and outgoing provider payloads (Anthropic, OpenAI, **Bedrock, Vertex, `pi-messages`**) | Default declaration order (no provider-payload reordering) |
| **Reconnect & health checks** | Fixed-delay backoff (`1s → 30s`, configurable `maxRetries`), automatic `onclose` recovery, and **opt-in periodic pings** (`healthCheckIntervalMs`) | 2 transient HTTP retries (`250ms`, `1s`), reconnects on next call; no periodic pings |
| **Tool exposure** | Full Pi 1.3.0 `exposure` / `toolExposure` (`direct`, `deferred`, `codemode`, `hidden`), defaulting to **`direct`** | Same exposure modes, defaulting to `codemode` |
| **Config format & safety** | **JSONC comments** (`//`, `/* */`), WYSIWYG `env`/`headers` (no hidden `!cmd` shell execution) | Strict JSON (no comments), supports `${VAR}` / `!cmd` interpolation |
| **OAuth 2.1 UX & isolation** | Sequential **startup prompts** (`Authorize now` / `Not now`), per-server `0600` origin- & issuer-bound files + **cross-process interactive auth lock** | Marks `needs-auth` until `/mcp` or `pi mcp login`, shared `mcp-auth.json` + refresh lock, plus CIMD & `/login` `auth.provider` |
| **Diagnostics & redaction** | `/mcp <name>` provenance + stderr buffer + failure hints, opt-in **`PI_MCP_DEBUG=1` redacted JSONL log**, **sanitized & redacted** `notifications/progress` | `/mcp` manager UI (with failed-connect stderr tail), unredacted `notifications/progress`, `mcp.log` for server log notifications |
| **Collision & process hardening** | Deterministic SHA-256 naming for colliding server stems (`my-srv` vs `my_srv`) and `_` boundaries; process-tree cleanup + unhandled `SIGINT` guard | Rejects peer servers with colliding stems; detached process-group kill |

> **When `builtin:mcp` may be enough:** If you want zero extra packages, rely on `pi mcp add/list` shell subcommands, or need `${VAR}` / `!cmd` interpolation or `/login` `auth.provider`, Pi's built-in MCP is a great fit.

---

## Quick Start

> **Prerequisite:** Node.js 22+ and the [Pi coding agent](https://pi.dev).

1. **Install the extension** (or try it for one run with `pi -e npm:pi-mcp-extension`):
   ```bash
   pi install npm:pi-mcp-extension
   ```

2. **(Pi 1.x) Disable `builtin:mcp`** to silence Pi's duplicate `/mcp` startup warning. After `pi install`, the extension offers this at each interactive launch until you answer, and your `settings.json` changes only if you accept. You can also run `/mcp:builtin disable`, run `pi config` and uncheck `mcp` under **Built-in extensions**, or add `"-builtin:mcp"` to `~/.pi/agent/settings.json`:
   ```jsonc
   {
     "extensions": ["-builtin:mcp"]
   }
   ```

3. **Create a config file** at `~/.pi/agent/mcp.json` (global) or `.pi/mcp.json` (trusted project). JSONC comments (`//` and `/* */`) and a UTF-8 byte order mark at the start of the file (as written by Windows editors) are supported:
   ```jsonc
   {
     "mcpServers": {
       // Remote Streamable HTTP server with OAuth 2.1 (prompts on startup)
       "supabase": {
         "url": "https://mcp.supabase.com/mcp",
         "auth": { "type": "oauth" },
         "lifecycle": "eager"
       },
       // Local stdio server (connects on demand via /mcp:start or mcp_connect)
       "context7": {
         "command": "npx",
         "args": ["-y", "@context7/mcp"],
         "lifecycle": "lazy"
       }
     }
   }
   ```

4. **Start Pi** and run `/mcp` to check server status, or `/mcp <name>` to inspect one server in detail.

> **Disable MCP for one run:** `pi --no-mcp` disables this extension completely (no config loaded, no servers connected, no commands or tools registered).

---

## Configuration at a Glance

| Precedence | Source | Scope |
|---|---|---|
| 1 (Highest) | `<cwd>/.pi/mcp.json` | Trusted projects only (`ctx.isProjectTrusted()`); supports per-server partial overrides (`enabled`, `lifecycle`, `exposure`, `toolExposure`). |
| 2 | `<agent dir>/mcp.json` | Global (`$PI_CODING_AGENT_DIR/mcp.json`, default `~/.pi/agent/mcp.json`). |
| 3 | `pi.registerMcpServer()` | Extension-registered servers via `pi.getMcpServers()` / `mcp_servers_change`. |

Key server options:
- **Transports**: `stdio` (`command`, `args`, `cwd`, `env`), `streamable-http` / `"http"` (`url`, `headers`, `auth`), and legacy `sse` (`transport: "sse"`, `url`).
- **Lifecycles**: `lifecycle: "lazy"` (default) or `"eager"`; `enabled: false` keeps a server configured without auto-starting.
- **Tool exposure** (Pi 1.3.0+): `exposure` (`"direct"` | `"deferred"` | `"codemode"` | `"hidden"`) and per-tool `toolExposure` `*` wildcards to keep 30–80-tool servers from bloating context.
- **Reliability**: `settings.requestTimeoutMs` (inactivity deadline reset by `notifications/progress`), `settings.maxRetries` (0–10), and per-server `healthCheckIntervalMs`.

For all fields, Pi 1.x aliases, partial project overrides, and full examples, see [`docs/CONFIGURATION.md`](https://github.com/irahardianto/pi-mcp-extension/blob/main/docs/CONFIGURATION.md) and [`examples/mcp.json.example`](https://github.com/irahardianto/pi-mcp-extension/blob/main/examples/mcp.json.example).

---

## Commands & Agent Tools

### Slash Commands

| Command | Action |
|---|---|
| `/mcp` | Status summary of all configured servers |
| `/mcp <name>` | Detailed diagnostics: config source, tools, instructions, OAuth state, failure hint, stderr log |
| `/mcp:start <name>` | Connect a server and wait for tool discovery |
| `/mcp:stop <name>` | Stop a server (or cancel pending connect/auth) and deactivate its tools |
| `/mcp:auth <name> [--reset]` | Authenticate an OAuth server (`--reset` clears cached tokens and DCR `client_id`) |
| `/mcp:resources [<name> [<uri>]]` | List or preview MCP resources and URI templates |
| `/mcp:builtin <enable\|disable>` | (Pi 1.x) Turn Pi's `builtin:mcp` on or off; run `enable` before uninstalling |

### Agent Tools

| Tool | Purpose |
|---|---|
| `mcp_status` | Inspect configured servers, tool counts, OAuth status, provenance, and safe error hints (`model-only`) |
| `mcp_connect` | Connect a named server on demand, run interactive OAuth if needed, and verify `direct` tools (`model-only`) |
| `mcp_list_resources` | List `resources/list` and `resources/templates/list` entries across connected servers |
| `mcp_read_resource` | Read a text, image, or binary resource by `server` and `uri` |

For JSON output shapes, `/mcp <name>` walkthroughs, RPC/headless OAuth flows, and `PI_MCP_DEBUG=1` redacted logging, see [`docs/COMMANDS-AND-DIAGNOSTICS.md`](https://github.com/irahardianto/pi-mcp-extension/blob/main/docs/COMMANDS-AND-DIAGNOSTICS.md).

---

## Documentation

| Guide | Covers |
|---|---|
| [`docs/CONFIGURATION.md`](https://github.com/irahardianto/pi-mcp-extension/blob/main/docs/CONFIGURATION.md) | Full `mcp.json` schema, global & per-server fields, Pi 1.x aliases, project trust & partial overrides, OAuth config fields |
| [`docs/TOOL-EXPOSURE.md`](https://github.com/irahardianto/pi-mcp-extension/blob/main/docs/TOOL-EXPOSURE.md) | `exposure` / `toolExposure` wildcards, `<mcp_servers>` prompt section, `--tools` allowlist note, deterministic naming & prompt-cache ordering, readiness & results |
| [`docs/COMMANDS-AND-DIAGNOSTICS.md`](https://github.com/irahardianto/pi-mcp-extension/blob/main/docs/COMMANDS-AND-DIAGNOSTICS.md) | Slash commands, agent tools, `/mcp <name>` inspection, OAuth startup/SSH/RPC/lock behavior, `PI_MCP_DEBUG=1` redacted debug log |
| [`OAUTH.md`](https://github.com/irahardianto/pi-mcp-extension/blob/main/OAUTH.md) | OAuth 2.1 architecture (PKCE, RFC 9728, DCR, step-up `403`, token storage, locks, troubleshooting) |
| [`docs/MCP-COMPLIANCE.md`](https://github.com/irahardianto/pi-mcp-extension/blob/main/docs/MCP-COMPLIANCE.md) | MCP 2025-03-26 spec compliance matrix, runtime overview diagram, test suite breakdown |
| [`docs/ARCHITECTURE.md`](https://github.com/irahardianto/pi-mcp-extension/blob/main/docs/ARCHITECTURE.md) | Deep runtime internals: state machines, coordination invariants, trust boundary, credential persistence |
| [`CONTRIBUTING.md`](https://github.com/irahardianto/pi-mcp-extension/blob/main/CONTRIBUTING.md) | Contributor setup, PR workflow, and headless RPC pre-merge smoke test |

---

## Development

Requires **Node.js 22+**.

```bash
npm ci                 # Clean lockfile install
npm run lint           # Type-aware ESLint + complexity checks
npm run typecheck      # Strict TypeScript check
npm test               # All test suites (including fast-check fuzzing)
npm run test:coverage  # Coverage floor (95% lines / 85% branches / 83% functions)
npm pack --dry-run     # Verify tarball contains only src/, README.md, CHANGELOG.md, LICENSE, package.json
```

## Security

Report vulnerabilities privately, not in public issues. See [`SECURITY.md`](https://github.com/irahardianto/pi-mcp-extension/blob/main/SECURITY.md) for scope, supported versions, and reporting instructions.

## License

[MIT](https://github.com/irahardianto/pi-mcp-extension/blob/main/LICENSE)
