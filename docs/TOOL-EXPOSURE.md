# Tool Exposure, Naming, Ordering & Readiness

This guide explains how `pi-mcp-extension` exposes MCP tools to Pi, keeps names and tool ordering deterministic for prompt-cache stability, and respects active tool policies.

## Tool Exposure (`exposure` & `toolExposure`)

Large MCP servers advertise 30–80 tools (GitHub, Supabase, Linear, Playwright, Notion, Jira). Declaring all of them to the model on every turn costs 10k–30k tokens of tool declarations and degrades tool selection when a task only needs a few. `pi-mcp-extension` honors Pi 1.3.0's `exposure` and `toolExposure` keys:

```jsonc
{
  "mcpServers": {
    "github": {
      "command": "npx",
      "args": ["-y", "@modelcontextprotocol/server-github"],
      "description": "GitHub repository and pull-request read tools",
      // Hide everything, then expose only the read-only tools the agent needs directly:
      "exposure": "hidden",
      "toolExposure": {
        "get_*": "direct",
        "list_*": "direct",
        "search_*": "direct"
      }
    }
  }
}
```

| Exposure | What Pi does with the tool |
|---|---|
| `direct` | Registers it active: declared to the model like any other tool (**default** in `pi-mcp-extension`, preserving backwards compatibility for existing `mcp.json` files). |
| `deferred` | Registers it inactive with server `namespace` metadata (`description` + MCP handshake `instructions`) and auto-activates Pi's `tool_search` tool when available so the model can load and call it on demand. |
| `codemode` | Registers it as Pi `deferred` with server `namespace` metadata and a `CallToolResult` `outputSchema` (keeping `codemode`'s own tool description stable across connects for prompt caching) and auto-activates Pi's `codemode` tool unless `autoEnableCodemode: false` is set. Reachable from `codemode` scripts (`searchTools()` / `describeTool()` inspect input/output schemas, and on Pi 1.3.0+ calls — including MCP `isError: true` errors — resolve to `{ content, structuredContent, isError }`) and loadable by `tool_search`. `codemode-deferred` is an accepted alias. |
| `hidden` | Registers it inactive with `exposure: "hidden"`: it stays in `/mcp` counts and keeps its Pi tool name, yet neither the model, `tool_search`, nor `codemode` can see or call it. |

### Pattern Matching Rules

Resolution follows Pi:
1. An exact `toolExposure` key wins.
2. Otherwise, the first matching `*` pattern in declaration order wins.
3. Otherwise, the server's `exposure` applies (defaulting to `direct`).

Patterns match the **raw MCP tool name** from `tools/list` (not the Pi identifier). `*` is the only wildcard (`get_*` matches `get_users`, while `.`, `+`, `(` are literal). Matching is strictly linear, so pathological patterns in a shared `mcp.json` cannot stall a session.

### System-Prompt Discovery (`<mcp_servers>`)

Because `codemode` and `tool_search` do not inline MCP server lists in their own tool descriptions, `before_agent_start` populates `systemPromptOptions.sections["mcp_servers"]` (capped at 4,096 characters) with:
- Enabled or connected indirect servers (`codemode` / `deferred`) and how to reach each (`codemode` vs `tool_search`, falling back symmetrically when only one is active and omitting the section when neither is active).
- `not connected — mcp_connect "<name>"` hints for lazy/stopped servers (omitted if `mcp_connect` itself is inactive). The literal server name is emitted only when sanitization leaves the configured name unchanged; otherwise, the hint points the model at `mcp_status` for the exact configured name (or simply advises connecting via `mcp_connect` when `mcp_status` is inactive).
- A sanitized, secret-redacted one-line summary (`description`, or the connected server's first handshake `instructions` line).
- Deterministically disambiguated server `namespace` identifiers and bullet headers when peer servers sanitize or project to the same script identifier (e.g., `my-srv` vs `my_srv`, `1srv` vs `_srv`, or `a` vs `_a`).

### Pre-Activation, Session Persistence & Disconnect Hiding

- **Pre-activation**: Reaching discovery tools (`codemode` / `tool_search`) are pre-activated at session start for all enabled or connected indirect servers (eager, lazy, and manually started `enabled: false`) so connecting a lazy server mid-session does not churn active tools.
- **Session/branch preservation & narrowed exposure**: Reaching discovery tools are restored after `/tree` (`session_tree`) without re-activating inactive `direct` tools, and indirect tools loaded through `tool_search` survive `--continue`, `/resume`, `/fork`, `/tree`, and `/reload`. Narrowing a previously `direct` tool to `deferred` or `codemode` stops declaring it after `/reload`, `/tree`, or session resume without dropping `tool_search`-loaded tools on sibling or lazy servers.
- **Disconnect hiding**: Stopping, removing, or withdrawing a server's tool re-registers it as `hidden` and rejects stale calls until the server reconnects, so `tool_search` and `codemode` never surface disconnected tools.
- **Unreachable warnings**: When Pi has registered tools and neither `tool_search` nor `codemode` ends up active, the extension warns that configured indirect tools are unreachable. If either discovery tool is registered and Pi's filter removes every indirect tool from a server, the extension shows a server-specific filter hint.
- **Memory note**: `deferred` and `codemode` tools still live in `tool_search` / `codemode`'s registry, and `hidden` tools remain registered — the saving is the per-turn model declaration budget and choice space, not process memory.
- **Pi `< 1.3.0` compatibility**: On Pi `< 1.3.0`, `isError: true` continues rejecting with `McpError`.

> [!NOTE]
> When using `--tools`, keep the discovery tool and the intended server's tools in the allowlist, for example `--tools read,codemode,mcp_docs_*` for a server named `docs`. The broad `mcp_*` pattern also activates management and resource tools and other servers' direct tools. If a server pattern overlaps other names (for example `mcp_list_*` matches `mcp_list_resources`, and `mcp_docs_*` also matches tools from `docs_internal`), list the intended tool names explicitly. Pi 1.3.0 auto-exempts `mcp__*` identifiers from `--tools`. Set `settings.toolPrefix` to `mcp_` to use that naming convention.

## Deterministic Tool Naming & Collision Safety

Tools are registered as `<prefix>_<server>_<tool>` (sanitized `[a-zA-Z0-9_]`, max 64 characters, with an 8-character SHA-256 suffix on truncation or collision):

- **Intra-server collisions**: When one server exposes two tools that sanitize to the same identifier, the raw name needing no substitution keeps the unhashed form (`my_tool` wins over `my-tool`), remaining ties break by raw-name code-point order, and assignment never depends on `tools/list` arrival order — so reconnects never swap which MCP tool a Pi name executes.
- **Cross-server stem collisions**: Configured peer servers sharing a sanitized stem (`my_srv` vs `my-srv`) deterministically award unhashed identifiers to the lossless/code-point winner while losing peers always hash.
- **Cross-server `_` boundary collisions**: Collisions like `a`/`b_c` vs `a_b`/`c` symmetrically settle both tools onto deterministic hashed identifiers without stealing names across `tools/list_changed` refreshes.
- **Reserved & peer tool protection**: Built-in management/resource tools (`mcp_status`, `mcp_connect`, `mcp_list_resources`, `mcp_read_resource`) and peer-extension tools are never overwritten or disabled.

## Deterministic Tool Ordering & Prompt-Cache Stability

Active MCP tools keep one deterministic order across session starts, `/tree` navigation, and idle or mid-turn `setActiveTools` updates (including `tool_search`):

- Each active owned tool is sorted by Pi name among the slots it occupies; inactive tools stay off, and other extensions' tools never move.
- The same order is applied to outgoing provider tool declarations in `before_provider_request`:
  - Top-level `tools` (Anthropic, OpenAI, etc.)
  - AWS Bedrock Converse `toolConfig.tools`
  - Google / Vertex `config.tools[].functionDeclarations`
  - `pi-messages` `context.messages[].toolsAdded`
- Because Pi otherwise rebuilds outgoing declarations from transcript first-appearance order, sorting both the active set and outgoing payloads keeps the system prompt and tool declarations byte-identical across restarts regardless of eager-server connection order or `tools/list` order — keeping server-side prompt prefix caches warm.
- A server that connects after an earlier turn is announced on that later turn through the provider's mid-conversation tool-addition channel, which cannot move back into earlier turns.

## Connection Readiness & Active Tool Policies

- **Calls during connection or recovery** wait up to two seconds for discovery already in progress. Direct calls and resource requests with a `server` wait only for their server. An unfiltered `mcp_list_resources`, Pi 1.3.0+ `tool_search`, or a `codemode` discovery script waits for all pending servers. Named scripts use Pi's `reachesTools` words to narrow the wait. A timeout leaves connection attempts running. Idle servers still need `mcp_connect` or `/mcp:start`.
- **`mcp_status` accounting**: Reports `tools: { discovered, active, expected, inactiveDirect?, indirectFiltered? }`:
  - `discovered`: total tools registered for the server
  - `active`: tools currently active in Pi
  - `expected`: tools configured as `direct`
  - `inactiveDirect`: set when configured `direct` tools on a `ready` server are missing from Pi's active set (even if `tool_search`-loaded deferred tools keep `active >= expected`)
  - `indirectFiltered: true`: set when `--tools` / `--exclude-tools` filtered out all of the server's indirect tools
- **`mcp_connect` verification**: Checks current tool activation before reporting success (including when already connected). A server whose tools are all `deferred`, `codemode`, or `hidden` succeeds normally, while missing `direct` tools or completely filtered indirect tools are reported instead of silently overriding another extension's tool restrictions.
- **Live `notifications/tools/list_changed` refreshes**: Only newly exposed `direct` tools are activated. Tools Pi currently has inactive stay inactive, a tool dropped and re-advertised on the same connection returns in the state it left in, a deferred tool activated by `tool_search` stays active, and a refresh that discovers nothing new does not touch the active set. Stopping a server (`/mcp:stop`, background recovery, or non-reload session teardown) forgets those remembered states so the next connect derives activation cleanly from `exposure` again (preserving restored session/reload indirect tools).
- **`/tree` restoration**: Navigating back with `/tree` and then running `mcp_connect` or `/mcp:start` on an already-connected server restores only the `direct` tools that `/tree` stripped, without overriding intentional restrictions applied by another extension or CLI filters.

## Rich Tool Results & Annotations

- **Content conversion**: Converts MCP `text`, `image` (`ImageContent`, with MIME canonicalization, UTF-8 `image/svg+xml` decoding, raster passthrough, and safe text degradation for invalid/unsupported payloads), `structuredContent`, embedded `resource` text/images/binary blobs (with MIME type and byte count), `resource_link` hints (pointing to `mcp_read_resource`), and `audio` fallback descriptions.
- **Tool annotations**: `readOnlyHint`, `destructiveHint`, `idempotentHint`, and `openWorldHint` are surfaced in tool descriptions and passed to Pi as structured tool `annotations` (strictly boolean hints only), so permission extensions can distinguish read-only tools from destructive ones.
- **Live progress**: `notifications/progress` events stream into Pi as sanitized, secret-redacted, deduplicated live tool-call updates and reset the per-request inactivity timeout on every tick.
