# MCP Spec Compliance, Runtime Overview & Testing

## MCP Spec Compliance

`pi-mcp-extension` implements the **MCP 2025-03-26** specification for tool and resource clients:

| Feature | Status |
|---|---|
| Protocol version `2025-03-26` (+ `2024-11-05` fallback) | ✅ |
| `stdio` transport | ✅ |
| `streamable-http` transport (including `"http"` / URL-only shorthand) | ✅ |
| `sse` transport (legacy backwards compatibility) | ✅ |
| OAuth 2.1 authorization (PKCE S256, RFC 9728 Protected Resource Metadata, RFC 7591 DCR) | ✅ |
| Cursor-based `tools/list` pagination (with repeated-cursor cycle protection) | ✅ |
| Cursor-based `resources/list` and `resources/templates/list` pagination | ✅ |
| `resources/read` with text, image blobs, and binary size summaries | ✅ |
| `notifications/resources/list_changed` (catalog invalidation) | ✅ |
| `tools/call` with parameters, `image` (`ImageContent`), `structuredContent`, `resource`, and `resource_link` conversion | ✅ |
| `roots/list` capability (workspace root) | ✅ |
| `notifications/tools/list_changed` (live refresh) | ✅ |
| `notifications/cancelled` (`AbortSignal` propagation) | ✅ |
| `notifications/progress` (live sanitized tool updates + inactivity timeout reset) | ✅ |
| `notifications/message` (structured logging) | ✅ |
| `isError: true` distinction (protocol vs tool errors, non-text filtered on error, Pi 1.3.0+ structured error outcomes) | ✅ |
| Tool annotations (`readOnlyHint`, `destructiveHint`, `idempotentHint`, `openWorldHint`) in descriptions and structured Pi `annotations` | ✅ |

## How It Works

For the full behavioral architecture (state machines, coordination invariants, trust boundary, and credential storage), see [`ARCHITECTURE.md`](./ARCHITECTURE.md).

```mermaid
flowchart TD
    subgraph Pi["Pi Coding Agent (TUI / RPC, ExtensionAPI)"]
        Entry["index.ts (extension entry)"]
        Life["session-lifecycle (bootstrap, reload, mcp_servers_change)"]
        Cmds["register-commands (/mcp, :start, :stop, :auth, :resources, :builtin)"]
        Tools["register-tools (mcp_* agent tools)"]
        Config["config (Zod + JSONC)"]
        Coord["connection-coordinator (in-flight connects, authQueue, teardown)"]
        Mgr["server-manager (stopped -> starting -> ready lifecycle)"]
        Bridge["tool-bridge (MCP -> Pi tools)"]
        Res["resource-bridge (MCP resources & catalog cache)"]
        Schema["schema-convert (JSON Schema -> TypeBox)"]
        Transport["transport-factory & oauth-provider (MCP SDK)"]

        Entry --> Life
        Entry --> Cmds
        Entry --> Tools
        Life --> Config
        Life --> Coord
        Cmds --> Coord
        Cmds --> Res
        Tools --> Coord
        Tools --> Res
        Coord --> Mgr
        Mgr --> Bridge
        Mgr --> Res
        Bridge --> Schema
        Mgr --> Transport
    end

    Sources[("Global & Project mcp.json + Registered Extensions")]
    Servers["MCP Servers (stdio / streamable-http / sse)"]

    Config --> Sources
    Transport <--> Servers
```

1. **Config loads** from global `<agent dir>/mcp.json`, trusted project `.pi/mcp.json` (`ctx.isProjectTrusted()` on `session_start`), and extension-registered servers (`pi.getMcpServers()` / `mcp_servers_change`), with per-server error isolation.
2. **Eager servers connect** at `session_start` via `ConnectionCoordinator` (offering sequential `Authorize now` / `Not now` prompts when an eager OAuth server needs authorization); lazy servers wait for `mcp_connect`, `/mcp:start`, or `/mcp:auth`.
3. **Tools are discovered** via paginated `tools/list` calls (cursor-based, up to 100 pages, rejecting repeated cursors) before a server enters `ready`.
4. **JSON Schema → TypeBox** conversion registers tools with Pi-compatible parameter schemas (nullable union ordering, cycle-safe `$ref` resolution, recursive `allOf` object flattening, non-Unicode regex guards, and `Object.prototype` key safety).
5. **Pi tools register** as `<prefix>_<server>_<tool>` with deterministic collision resolution and rich MCP content conversion (`text`, `image`, `structuredContent`, `resource`, `resource_link`, `audio`).
6. **Tools activate/deactivate** in one deterministic order across Pi's active set and outgoing provider tool declarations, keeping server-side prompt prefix caches warm.
7. **`AbortSignal` and progress** propagate through `notifications/cancelled` and `notifications/progress` (streaming sanitized updates and resetting the inactivity timeout).
8. **Reconnection & recovery** runs a fixed delay schedule (`1s → 3s → 5s → 10s → 30s`, configurable `maxRetries`) on initial failure, health-check failure, or unexpected transport close/error, while mid-session HTTP `401` / `403 insufficient_scope` invalidates stale tokens and surfaces re-authorization hints.
9. **`list_changed` notifications** trigger live tool re-discovery (preserving existing active/inactive policies) and invalidate the cached resource catalog.
10. **Session shutdown** cancels pending flows, stops the callback server, deactivates tools (preserving active state on `/reload`), flushes the debug log, and terminates stdio child process trees (`SIGTERM → SIGKILL` with pipe cleanup and unhandled `SIGINT`/`exit` protection).

## Test Suite Overview

- **Config & Pi 1.x / 1.3.0 compatibility** (`tests/config.test.ts`, `tests/jsonc-bom.test.ts`, `tests/pi-1x-compat.test.ts`, `tests/mcp-servers-change-lifecycle.test.ts`, `tests/no-mcp-flag.test.ts`, `tests/builtin-mcp.test.ts`) — Zod schema, JSONC comments & leading UTF-8 BOM, `$PI_CODING_AGENT_DIR`, global/project merge, project trust boundary, `enabled: false`, `autoEnableCodemode`, `exposure` / `toolExposure`, partial project overrides, `stdio` `cwd`, `oauth.clientName`, schema aliases, `--no-mcp` CLI flag handling, and `pi.getMcpServers()` / `mcp_servers_change`.
- **Server lifecycle & coordination** (`tests/server-manager.test.ts`, `tests/tool-readiness.test.ts`, `tests/mcp-client.test.ts`, `tests/connect-policy.test.ts`, `tests/stdio-process.test.ts`, `tests/transport-factory.test.ts`, `tests/transport-order.test.ts`, `tests/connection-coordinator.test.ts`, `tests/connection-coordination.test.ts`) — Connect, retry/backoff, connect-failure classification, unexpected close recovery, read-batch FIFO ordering, process-tree `SIGTERM`/`SIGKILL` + `SIGINT` exit guard, health checks, concurrent connect/reset coordination, and cancellation.
- **HTTP sessions** (`tests/http-session.test.ts`) — Stateful 404 recovery with single-flight re-initialization, one request replay with post-recovery tool/capability verification and fresh `outputSchema` validation, retained tool closures, resource catalog/read requests, abort & request-timeout wait bounds, stop/shutdown non-resurrection, OAuth/recovery-failure reporting, stateless/non-404/GET-probe controls, skipped `DELETE` on 404 recovery, and 1-second-bounded session `DELETE` (`200`/`404`/`405`/hung) on shutdown.
- **OAuth 2.1 & auth locks** (`tests/oauth-fixes.test.ts`, `tests/oauth-policy.test.ts`, `tests/authorize-flow.test.ts`, `tests/authorize-browser.test.ts`, `tests/auth-lock.test.ts`, `tests/auth-commands.test.ts`, `tests/auth-arguments.test.ts`, `tests/fake-oauth-server.test.ts`) — Challenge discovery, PKCE, DCR, origin & issuer binding, startup prompts, headless/SSH redirect paste-back, URL validation, cross-process lock heartbeat, stale-lock reclaim, and lock contention reporting.
- **Tool bridge, exposure, diagnostics & debug log** (`tests/tool-bridge.test.ts`, `tests/tool-execution.test.ts`, `tests/tool-reconcile.test.ts`, `tests/tool-exposure.test.ts`, `tests/mcp-servers-prompt.test.ts`, `tests/schema-allof.test.ts`, `tests/tool-progress.test.ts`, `tests/management-tools.test.ts`, `tests/server-status.test.ts`, `tests/status-commands.test.ts`, `tests/headless-commands.test.ts`, `tests/completions.test.ts`, `tests/secret-redaction.test.ts`, `tests/debug-log.test.ts`) — JSON Schema → TypeBox conversion (`allOf` flattening), deterministic naming & ordering, exposure & peer-disambiguated namespaces, `<mcp_servers>` prompt rendering, session/reload preservation, image/SVG handling, progress forwarding, `mcp_status` / `mcp_connect`, `/mcp <name>`, headless slash-command stderr output, completions, secret redaction, and redacted JSONL debug logs.
- **Resource bridge** (`tests/resource-bridge.test.ts`) — Paginated `resources/list` & `resources/templates/list` (with repeated-cursor protection), `-32601` degradation, catalog caching & invalidation, text/image/binary `resources/read`, `mcp_list_resources` / `mcp_read_resource`, and `/mcp:resources`.
- **Property-based fuzzing** (`tests/fuzz.test.ts`) — `fast-check` properties covering JSONC stripping, callback URL validation, `WWW-Authenticate` parsing, schema conversion, tool naming & linear wildcard matching, `<mcp_servers>` budget shrinking, secret redaction, header merging, and transport ordering.
- **Release flow & repository policy** (`tests/release.test.ts`, `tests/ruleset-audit.test.ts`, `tests/repo-policy.test.ts`, `tests/esm-boundaries.test.ts`) — Release PR orchestration, GitHub ruleset drift auditing, CI/ESLint/Qlty policy invariants, and ESM boundary checks.
- **End-to-end integration** — Real mock MCP and OAuth servers over `stdio` and HTTP with tool discovery and execution.
