# Architecture

A behavioral overview of how the pi-mcp-extension runtime fits together. This page
describes **responsibilities and flows**, not file names — the module that owns each
piece is listed in the [AGENTS.md Repository map](../AGENTS.md#repository-map). Class and
function names are used directly; everything here is checked against the current `main`
branch, and the invariants called out in [AGENTS.md](../AGENTS.md) are cited where they
apply.

The extension has no build step: Pi loads the entry module as TypeScript directly. The
entry wires six collaborators — a **session lifecycle**, a **connection coordinator**, a
**server manager**, a **tool bridge**, a **resource bridge**, and an **OAuth provider** —
around the Pi `ExtensionAPI`. Configuration, credentials, and child processes are the only
places that touch the filesystem, the network, the clock, or PIDs; policy and transforms
stay as pure functions.

---

## 1. Big picture

```mermaid
flowchart TD
    Pi["Pi coding agent<br/>(TUI / RPC, ExtensionAPI)"]

    subgraph Entry["Extension entry (default export)"]
        Life["SessionLifecycle<br/>bootstrap, trust-gated reload, mcp_servers_change"]
        Coord["ConnectionCoordinator<br/>in-flight connects, authQueue, startup prompts, teardown"]
        Bridge["ToolBridge<br/>discovery, naming, activation"]
        Res["ResourceBridge<br/>paginated catalog cache, resources/read"]
    end

    Mgr["ServerManager<br/>per-server lifecycle"]
    Tp["Transport factory<br/>stdio / streamable-http / sse"]
    Provider["McpOAuthProvider<br/>silent and interactive"]
    Cb["CallbackServer<br/>loopback /callback"]

    Registry["Pi tool registry"]
    State[("OAuth state<br/>hash.json")]
    Lock[("Cross-process lock<br/>hash.json.lock")]
    Servers["MCP servers"]

    Pi <-->|session events and tools| Entry
    Life --> Coord
    Life --> Mgr
    Life --> Bridge
    Life --> Res
    Coord --> Mgr
    Mgr --> Tp
    Mgr --> Bridge
    Mgr --> Res
    Tp --> Servers
    Tp --> Provider
    Provider <--> State
    Provider <--> Lock
    Provider --> Cb
    Bridge <--> Registry
```

- The **entry** runs untrusted-safe bootstrap config loading (`loadBootstrapConfigState()`),
  constructs the collaborators, and registers
  `session_start` / `mcp_servers_change` / `session_before_tree` / `session_tree` / `input` /
  `before_agent_start` / `tool_execution_end` / `before_provider_request` / `session_shutdown`,
  the `/mcp*` commands, and the `mcp_status` / `mcp_connect` (`exposure: "model-only"`) and
  `mcp_list_resources` / `mcp_read_resource` tools. It registers them even when bootstrap
  config loading fails, so a later `session_start` in another directory can still load a
  valid project config.
- **SessionLifecycle** owns the epoch-guarded state machine and serialized reconcile queue
  for `session_start`, `mcp_servers_change`, and `session_shutdown`, merging global and
  trusted project `mcp.json` files with dynamically registered extension servers and tracking
  per-server config provenance.
- **ServerManager** owns one 3-state lifecycle per configured server and hands each
  connection to a transport built by the **transport factory**.
- **ToolBridge** turns `tools/list` (`discoverServerTools()`) into Pi tools
  (`createPiToolDefinition()`, `executeMcpToolCall()`) and keeps them active/inactive as the
  server connects and disconnects (`planServerToolBatch()`, `reconcileLiveRefreshState()`,
  `mergePendingRestoredTools()`, `planActiveToolReconciliation()`). Tool names are resolved
  deterministically across both intra-server and cross-server collisions: peer servers sharing
  a sanitized stem (`isCollidingServerStemLoser()`) award unhashed names only to the
  lossless/code-point winner, cross-server `_` boundary collisions symmetrically hide the
  ambiguous base name and move both tools to their deterministic hashed identifiers (tracking
  `baseNameOwners` across transient `tools/list_changed` withdrawals, rebinding live
  incumbents via `liveToolBindings`, promoting displaced `direct` tools when `--tools` /
  `--exclude-tools` excluded only the unhashed base name, and resetting session-scoped
  collision/ownership state via `resetSessionState()` on non-reload `session_shutdown`), and
  `RESERVED_MANAGEMENT_TOOL_NAMES` plus foreign `pi.getAllTools()` entries
  (`!bridgeRegisteredNames.has(name)`) keep built-in resource and peer-extension tools
  protected without blocking retired MCP tools from reclaiming their names. Each tool's exposure is
  resolved from the server entry's `exposure` / `toolExposure` (`src/tool-exposure.ts`: exact
  raw-name key, then the first `*` pattern in declaration order, then the server default
  `direct`), attached to a sanitized, peer-disambiguated per-server `ToolNamespace`
  (`src/tool-namespace.ts`: `description` + MCP handshake `instructions`, re-synced across
  connected peers via `syncServerNamespaces()` when servers are added or removed), and given
  a `CallToolResult` `outputSchema` (`src/tool-result.ts`: `buildMcpResultSchema()` with
  relocated `#/properties/structuredContent` `$ref`s) plus `structuredContent`
  (`buildMcpScriptResult()` without `_meta`) so `codemode` scripts receive raw MCP content
  blocks, typed return values, and on Pi 1.3.0+ (`supportsToolErrorResult(ctx)`) structured
  `{ content, structuredContent, isError: true }` tool-error envelopes while older Pi `< 1.3.0`
  runtimes still reject with `McpError(..., "tool")`. Only `direct` tools enter the active set by default, plus any
  non-`hidden` indirect tools (`deferred` / `codemode`) that Pi 1.3.0 activated out of
  `AgentSession._pendingToolNames` during `registerTool` (`mergePendingRestoredTools()`, so
  sequential multi-server connects preserve restored active tools across `--continue`,
  `/resume`, `/fork`, `/tree`, and `/reload`). `ToolExposureRestore` records a gated,
  branch-local `pi-mcp:exposure-snapshot` entry on committed turns (skipped when no `direct`
  MCP tools exist or on Pi `< 1.3.0`) plus per-`sessionManager` in-memory `/reload` carryover,
  so narrowing a previously `direct` tool to `deferred` or `codemode` drops it across
  `/reload`, `/tree` (including already-connected servers via `reconcileTreeBranch()`), and
  session resume without overwriting the transcript snapshot on idle reloads or clearing
  `_pendingToolNames` mid-batch before sibling eager, lazy, or `mcp_servers_change` servers
  reconnect, and flushing any remaining narrowed names via `pi.setActiveTools()` in
  `before_agent_start` without mutating `event.systemPromptOptions.selectedTools` (#343); `deferred` and `codemode` both register on Pi
  as `deferred` so `codemode`'s own tool description never mutates mid-session with inlined
  MCP schemas, while reaching `codemode` (when `autoEnableCodemode !== false`) and
  `tool_search` tools are pre-activated at session start / server-config change across
  enabled and connected indirect servers (`collectRequiredDiscoveryExposures()`), assessed
  against Pi's `--tools` / `--exclude-tools` filter (`assessRegisteredServerExposures()`),
  ensured on tool refreshes (`ensureDiscoveryTools()`), and restored on `session_tree`
  without re-activating inactive `direct` tools (`session_before_tree` + `session_tree` record
  only `/tree`-stripped `direct` tools into `treeDeactivatedDirectTools` across multi-hop
  navigation so `mcp_connect` and `/mcp:start` can restore them once without overriding
  another extension's restrictions); `before_agent_start` populates
  `systemPromptOptions.sections["mcp_servers"]` (`renderMcpServersSection()`) with matching
  peer-disambiguated namespace headers and symmetric `codemode` ↔ `tool_search` fallback (or
  omits it when neither reaching tool is active) so the model sees indirect MCP domains,
  reach modes, and `mcp_connect` hints for disconnected servers whose configured name
  survives sanitization unchanged (an altered name is never emitted as the argument: the
  hint points at `mcp_status` for the exact name when that tool is active and only tells
  the model to connect with `mcp_connect` when it is not, and disconnected servers are
  omitted when `mcp_connect` itself is filtered out of active tools). `hidden` tools are
  registered inactive and never exposed; stopping/removing/withdrawing a tool snapshots
  `activeTools` before re-registering it as `hidden` (`toHiddenToolDefinition()`) and guards
  `execute` against stale calls, except during `session_shutdown` with `reason === "reload"`
  (`setReloadShutdown()`), where the outgoing runner keeps active MCP tools and non-`hidden`
  definitions intact so `AgentSession.reload()` snapshots them into `_pendingToolNames` while
  still rejecting stale calls (#257). Each reconcile writes the active set once, with the
  bridge's tools sorted by Pi name among the slots they occupy and every other extension's
  tool left at its position; `orderActiveTools()` re-applies that order without re-activating
  inactive tools on `session_tree` (when `/tree` restores active tools from transcript
  first-appearance order), `input` (before `_prepareRun` snapshots `systemPromptOptions`),
  `before_agent_start`, and `tool_execution_end` (when a tool such as `tool_search` calls
  `setActiveTools` mid-turn before continuation `sections.tools`), and `orderPayloadTools()`
  applies the same order in `before_provider_request` across top-level `tools`, AWS Bedrock
  Converse `toolConfig.tools`, Google/Vertex `config.tools[].functionDeclarations`,
  `pi-messages` `context.messages[]` (`toolsAdded` / `toolsRemoved`), `openai-completions`
  mid-conversation `messages[].tools`, `anthropic-messages` `messages[].content[]`
  (`tool_addition` / `tool_removal`), and Responses `input[]` (`additional_tools` and paired
  `tool_search_call` / `tool_search_output` preserving shared `call_id`), normalizing top-level
  and mid-conversation channels in the same request and retaining session-scoped tool ownership
  until `resetSessionState()` so historical declarations and mid-conversation removals stay
  ordered even after withdrawal, collision displacement, or server removal (keeping any slot-level
  `cache_control` breakpoint, trailing `cachePoint`, non-function Gemini tool groups, and
  non-system messages in place) — Pi builds outgoing tool declarations from the transcript's
  first-appearance order, which a pure reorder never updates. The order is therefore a
  function of the tool set rather than eager-connect timing (#278, #346).
- **ResourceBridge** lazily caches each server's `resources/list` + `resources/templates/list`
  catalog (invalidated by `notifications/resources/list_changed`, dropped on stop or removal, and
  never cached when the page limit cut it short) and converts `resources/read` payloads into Pi text/image content blocks.
- **McpOAuthProvider** is the SDK `OAuthClientProvider`. It reads and writes per-server
  state on disk and is serialized against other Pi processes by a lock file. The
  **CallbackServer** is a loopback HTTP listener used only by the interactive flow.

---

## 2. Server lifecycle

Each server is one of `stopped`, `starting`, or `ready`. `startServer()` moves it to
`starting` and runs `_connect()`; readiness means the MCP handshake **and** `tools/list`
discovery both succeeded, not just the handshake.

```mermaid
stateDiagram-v2
    [*] --> stopped

    stopped --> starting : "startServer() / background recovery"
    starting --> ready : "handshake + tools/list discovery"
    starting --> starting : "retry after fixed delay (1s 3s 5s 10s 30s)"
    starting --> stopped : "fail: config or protocol"
    starting --> stopped : "auth-required (raise AuthRequiredError)"
    starting --> stopped : "give-up: retries exhausted"
    starting --> stopped : "cancelled (stop / abort / reload)"
    ready --> ready : "tools/list_changed refresh / resources/list_changed invalidate"
    ready --> starting : "onclose / onerror / health-check failure (_recover)"
    ready --> stopped : "stop / abort / reload (_shutdown)"

    note right of starting
        Invariant: server.attempt is cleared in
        startServer's finally, and the coordinator's
        connectAttempts entry is cleared in the
        attempt's finally; _shutdown clears both.
    end note
```

Failure handling is classified by a pure `classifyConnectFailure()` before it decides
what to do:

- **cancelled** — an `AbortSignal` fired or an `AuthCancelledError`; rethrow, no retry.
- **retry-corrupt-state** — the OAuth state file was corrupt and already backed up and
  removed by the provider; retry once immediately without consuming a retry slot.
- **auth-required** — `AuthRequiredError`, or a genuine 401 (during `initialize` and
  `tools/list`) / 403 `insufficient_scope`; invalidates stale tokens when applicable and
  raises `AuthRequiredError` so the coordinator can offer interactive authorization.
- **fail** — a fast-fail `config` or `protocol` `McpError`, or a deterministic local `stdio` spawn errno (`ENOENT`, `EACCES`, `ENOEXEC`, `ENOTDIR`, `EISDIR`); no retry.
- **give-up** — `retryCount >= maxRetries`; wrap in an `McpError` (`timeout` or
  `connection`).
- **retry** — wait `RETRY_DELAYS_MS[retryCount]` (capped at the last entry) and reconnect.

While `ready`, three independent recovery paths exist:

- `notifications/tools/list_changed` → `ToolBridge.refreshTools()` re-discovers tools via
  `discoverServerTools()`, re-registers the server's current tools (`planServerToolBatch()`,
  `createPiToolDefinition()`), hides and deactivates tools the server no longer advertises
  (`toHiddenToolDefinition()`, remembering whether Pi had each active), and reconciles live
  activation via `reconcileLiveRefreshState()` and `planActiveToolReconciliation()` —
  activating newly discovered `direct` tools and existing tools promoted into `direct`,
  deactivating tools narrowed out of `direct` or set `hidden`, preserving the
  active/inactive state of tools whose exposure class did not cross `direct` (such as
  policies that deactivated a `direct` tool or `tool_search` loading a `deferred` tool), and
  restoring a re-advertised tool when compatible with its current exposure;
  `notifications/resources/list_changed` → `ResourceBridge.invalidate()` marks the
  server's cached resource catalog stale so the next listing re-fetches it.
- an opt-in **health check** timer pings at `healthCheckIntervalMs`; pings never overlap,
  each is time-bounded by the effective timeout, and a failure triggers `_recover()`
  (`startHealthCheck()` in `src/mcp-client.ts` owns only the schedule; the manager supplies
  `isReady()` and the recovery callback).
- an unexpected transport close (`client.onclose`) or a fatal stream error triggers
  `_recover()`; deliberate closes abort the signal first and are ignored. Transports built
  by `createTransport()` (`src/transport-factory.ts`) are instrumented by
  `instrumentTransportMessageOrder()` (`src/transport-order.ts`) to preserve FIFO wire
  order across read-batch notifications, responses/requests, and close events, deduplicate
  `onclose` / concurrent `close()` dispatches, and drain queued turns before `close()`
  settles so trailing `notifications/progress` updates are never dropped ahead of a
  coalesced response or stream close (#300). `client.onerror` is
  routed by the pure `classifyClientError()` (`src/connect-policy.ts`), which drops benign
  unknown-ID/token diagnostics and the SDK's POST-only SSE probe, logs uncaught
  notification-handler errors without reconnecting, and recovers everything else.

`_recover()` shuts the server down, bumps its `generation`, and reconnects on a
microtask; the generation guard prevents a stop during cleanup from being resurrected.
`ServerManager.waitForInFlight()` observes pending background recoveries (including
the old transport's teardown), active stateful HTTP 404 recoveries
(`HttpSessionTracker.getActiveRecovery()`), and ordinary `server.attempt` promises,
including eager starts from `mcp_servers_change`. When a `mcp_servers_change` reconcile
is still tearing down replaced servers or queued behind an earlier turn, the `tool_call`
hook in `src/index.ts` first awaits `SessionLifecycle.getPendingServerStaging()` under
the same shared two-second deadline (`createWaitDeadline()`). It selects servers by tool
ownership, the resource call's `server`, or Pi's optional `reachesTools` metadata
(guarded against missing inputs and misbehaving `reachesTools` callbacks).
`reachedServerNames()` matches script words against known tool owners, boundary-aware
peer-resolved namespaces and `mcp__` aliases (excluding bare server names), and
pre-registration colliding or truncated tool names. All selected servers share one
two-second wait per call; abort or timeout ends only that wait, and only initial
attempts that actually ran the full bound are remembered as timed out in `AttemptWaits`.
Connection failures stay with the lifecycle that started the work. Pi selects a direct
tool's definition before the hook runs; that definition reads its client from
`ToolBridge`'s live bindings, so a call that waited uses the new client.
Stateful Streamable HTTP `tools/call` and `resources/*` requests rejected with HTTP 404
coordinate through `ServerManager.recoverExpiredSession()` (`src/http-session.ts`
`isStreamableHttpSessionExpiredError()` / `awaitSessionRecovery()`): concurrent 404s on the
same stale client share one fresh initialization (skipping the redundant `DELETE` for the
already-expired session), the wait ends on the caller's abort or request timeout without
cancelling the shared reconnect, and once `ready` the caller re-verifies tool/resource
availability before replaying once on the replacement `Client` (using its fresh
`outputSchema` cache). A second 404, a stateless 404, or a 404 racing an explicit stop is
returned to the caller without resurrecting a stopped server. Retained tool closures read
the current `Client` from `ToolBridge`'s live bindings. A request still in flight on the old
client when it closes fails with "Connection closed" and is not replayed, because the
server may already have accepted it.

`_shutdown()` aborts the controller, clears the retry and health timers, resets `state`,
deactivates tools, sends a best-effort session DELETE for stateful Streamable HTTP
(bounded to one second via `terminateHttpSession()`, skipped when tearing down an
already-404 session), closes the client, and — for stdio — runs
`ensurePidTerminated()` (SIGTERM → bounded wait → SIGKILL, for the PIDs that accept a signal)
and then `destroyStdioStreams()`.
While any live `stdio` `ChildProcess` is running, `instrumentStdioTransport()` also tracks its PID
in the process-level `StdioExitGuard` (`src/stdio-exit-guard.ts`, untracked on `exit`, `close`, and
`destroyStdioStreams()`), attaching `SIGINT` and `exit` listeners only while live PIDs exist so
unhandled `SIGINT` or unexpected process exit in headless modes (`--mode rpc`, `--mode json`,
`--print`) terminates tracked trees synchronously while yielding to active host `SIGINT` handlers
(such as interactive TUI `Ctrl+Z` suspend) and discounting passive `signal-exit` wrappers.

`ensurePidTerminated()` snapshots the child's descendant tree first
(`/proc/<pid>/task/*/children` on Linux, `ps -A -o pid=,ppid=` on other POSIX systems — e.g. an
`npx`/`npm exec`/`uvx`/`sh -c` wrapper that spawns the real server as a grandchild) and signals
it deepest-generation-first, so a wrapper death cannot re-parent a still-running server out of
reach. Windows has no portable parent/child enumeration, so it keeps single-PID termination.
A PID the kernel refuses to signal (`EPERM`) is never waited on, and never read as already
exited either: when a liveness probe still finds it signalable, the refusal came from that signal
rather than the process (SELinux/AppArmor/seccomp can deny SIGTERM and allow SIGKILL), so the
SIGKILL escalation runs immediately. An out-of-reach root is dropped from the target list, but its
descendants are still snapshotted and signalled — a privileged wrapper can own a server that runs
under our uid.
`destroyStdioStreams()` then destroys the child's `stdout`/`stderr` read ends: a survivor that
inherited those pipes would otherwise keep the `'close'` event from ever firing and stall
`StdioClientTransport.close()` for its full 2 × 2,000ms escalation budget. Both
`_cleanupFailedConnect()` and `_shutdown()` resolve the PID through `resolveTransportPid()`
(recorded PID → instrumented child record → `_process.pid` → `transport.pid`) and go through
`terminateStdioTree()` in `src/stdio-process.ts`, so a timed-out handshake and an explicit stop
behave identically.

---

## 3. Session events

`SessionLifecycle` handles `session_start`, `mcp_servers_change`, and `session_shutdown`
under a monotonically increasing `sessionEpoch` and serialized `reconcileQueue`,
distinguishing a first start from a reload by comparing the freshly loaded config against
the in-memory one.

```mermaid
sequenceDiagram
    autonumber
    participant Pi as Pi
    participant Entry as Extension entry
    participant Life as SessionLifecycle
    participant Cfg as Config loader
    participant Coord as Coordinator
    participant Mgr as ServerManager
    participant Bridge as ToolBridge
    participant CB as CallbackServer

    Note over Pi,CB: Phase A — session_start (first start or reload)
    Pi->>Entry: session_start(ctx)
    Entry->>Life: handleSessionStart(ctx)
    Life->>Coord: setActiveContext(ctx)
    Life->>Cfg: loadSessionConfigWithOrigins(cwd, globalPath, includeProjectConfig = isProjectTrusted())
    Cfg-->>Life: merged McpConfig + origins + serverErrors + suppressedServers or McpError
    alt config invalid
        Life->>Coord: teardown(ctx)
        Life->>Bridge: updateSettings(default settings)
        Life->>Mgr: rebuildServers(empty defaults)
        Life->>Coord: startEagerServers(eager, ctx)
    else config changed
        Life->>Coord: teardown(ctx)
        Life->>Bridge: updateSettings(settings)
        Life->>Mgr: rebuildServers(new config)
        Life->>Coord: startEagerServers(eager, ctx)
    else config identical
        Life->>Mgr: updateCwd(ctx.cwd)
        Life->>Coord: syncStatus(ctx)
        Life->>Coord: startEagerServers(eager, ctx)
    end

    Note over Pi,CB: Phase B — mcp_servers_change (dynamic registration)
    Pi->>Entry: mcp_servers_change(event, ctx)
    Entry->>Life: handleServersChange(event, ctx)
    Life->>Coord: setActiveContext(ctx)
    Life->>Life: collectRegisteredServers(entries, fileConfig, onError, suppressedFileServers)
    loop removed or changed servers
        Life->>Coord: cancelServer(name)
        Life->>Bridge: removeServer(name)
        Life->>Mgr: removeServer(name)
    end
    loop newly added servers
        Life->>Mgr: setServer(name, cfg)
    end
    Life->>Coord: startEagerServers(addedEager, ctx)

    Note over Pi,CB: Phase C — session_shutdown
    Pi->>Entry: session_shutdown(ctx)
    Entry->>Life: handleSessionShutdown(ctx)
    Life->>Coord: teardown(ctx, removeServers = false)
    Coord->>Coord: abort startup prompts and in-flight attempts
    Coord->>CB: stop()
    Coord->>Bridge: deactivateServer(name) per server
    Coord->>Mgr: shutdownAll()
    Life->>Coord: setActiveContext(undefined)
```

Key behaviors:

- **Project trust.** `includeProjectConfig` is `ctx.isProjectTrusted()` on
  `session_start`; bootstrap and untrusted projects never read `<cwd>/.pi/mcp.json`.
- **Invalid config.** Whole-file failures (I/O, JSON/JSONC syntax, non-object root or
  `mcpServers`, or invalid `settings` / `autoEnableCodemode`) still tear down the previous
  session's servers, tools, prompts, and status, then rebuild from empty defaults rather
  than leaving stale state active. Individual `mcpServers.<name>` validation errors and
  invalid/unknown project overrides are isolated into per-server `Config error`
  notifications (`loadSessionConfigWithOrigins`), dropping any global or full project entry
  whose validation fails (`suppressedServers`) rather than falling back to global or
  same-named extension registrations, while keeping all healthy sibling servers (and
  extension-only servers targeted by a stale partial project override) active.
- **Config changed** tears everything down, applies `ToolBridge.updateSettings`, and
  rebuilds the server map from the new config.
- **Config identical** still refreshes roots: `ServerManager.updateCwd()` notifies ready
  servers whose `cwd` changed (root URIs are `pathToFileURL(cwd).href`) and re-syncs the
  status footer.
- **`mcp_servers_change`** reconciles dynamically registered servers on a serialized queue
  that re-reads the live registry so rapid register/unregister bursts collapse into the
  latest state: removed/changed ones (including superseded in-flight eager starts) are
  cancelled and dropped; new ones are added and started eagerly if configured.
- **Teardown** (`coordinator.teardown`) aborts startup prompts, aborts and awaits in-flight
  connect attempts, stops the callback server, deactivates (session reload) or removes
  (config change) each server's tools, and calls `shutdownAll()`. `session_shutdown`
  passes `removeServers: false` so tools stay registered but inactive.

---

## 4. Connect and auth coordination

The coordinator serializes the concurrency-sensitive parts: concurrent connect requests
join one in-flight attempt (a `--reset` supersedes a normal connect and shares one
pending reset), and interactive OAuth runs one server at a time through a promise-chain
`authQueue`.

```mermaid
sequenceDiagram
    autonumber
    participant Caller as mcp_connect / /mcp:auth / eager start
    participant Coord as Coordinator
    participant Queue as authQueue
    participant Mgr as ServerManager
    participant Bridge as ToolBridge
    participant Authz as authorize()
    participant CB as CallbackServer
    participant Ui as Pi UI

    Caller->>Coord: connect(name, ctx)
    alt existing in-flight attempt with same reset state
        Coord-->>Caller: join existing attempt
    else reset supersedes a normal connect
        Coord->>Mgr: abort + stopServer()
    end

    alt reset requested
        Coord->>Bridge: deactivateServer(name)
        Coord->>Mgr: stopServer(name)
    else normal connect
        Coord->>Mgr: startServer(name, cwd)  [silent]
        Mgr-->>Coord: AuthRequiredError
    end

    alt no UI available
        Coord-->>Caller: AuthRequiredError
    else interactive session
        Coord->>Queue: enqueue serialized auth turn
        alt eager startup prompt pending
            Queue->>Ui: select "name needs authorization" [Authorize now / Not now]
            alt Not now
                Ui-->>Coord: decline remembered + status hint
            else Authorize now
                Ui-->>Coord: proceed
            end
        end
        Queue->>Authz: authorize(name, ctx, signal, reset)
        Authz->>CB: ensure(loopback callback)
        Authz->>Ui: open browser or paste redirect URL
        CB-->>Authz: validated code and state
        Authz-->>Coord: tokens persisted
        Coord->>Mgr: startServer(name, cwd)  [reconnect]
        Mgr-->>Coord: ready and tools activated
    end
```

Details:

- A silent connect never opens a browser or runs Dynamic Client Registration. If it
  ends in `AuthRequiredError` and the server is configured for OAuth, the coordinator
  offers interactive authorization.
- Interactive authorization goes through `authorize()`, which acquires the auth lock,
  optionally `--reset`s credentials, starts the callback server, generates the CSRF
  state, discovers the protected-resource challenge, and drives the SDK `auth()` flow.
  See [OAUTH.md](../OAUTH.md) for the browser and paste-back details.
- Eager OAuth servers that need authorization during `session_start` are queued behind
  `authQueue` and prompt sequentially (`Authorize now` / `Not now`) in an interactive
  session. Choosing **Not now** records the decline for the rest of the session and
  leaves a `run /mcp:auth <name>` status hint.
- The `run /mcp:auth <name>` footer hint is derived state, not a latch: the declined set
  keeps only servers whose last recorded failure is still an `AuthRequiredError`. The hint
  clears when the server becomes `ready` again — through an explicit connect, an eager
  start, or a background `_recover()` (`ServerManager.onServerReady` → `syncStatus()`) —
  and it clears when a later failure replaces that error with a connection error
  (`ECONNREFUSED`, timeout), so it never points at authorization for a server whose
  actual problem is the network. A cancelled eager start (`/mcp:stop` while connecting)
  is not reported as a start failure.
- A mid-session 401/403 on `tools/call` or `tools/list` stops the server before the
  deferred `_recover()` can report anything, so `handleUnauthorizedServerError()` returns
  the `AuthRequiredError` it recorded and `src/index.ts` routes it to
  `coordinator.handleRecoveryFailed()` — the same path background recovery uses — which
  warns the user and repaints the hint.
- `handleUnauthorizedServerError()` acts **only** on a `ready` server. For any other
  state it is a no-op that leaves the server untouched: a 401/403 during connect
  (`initialize` succeeds, `tools/list` 401s while `starting`) belongs to that attempt, and
  shutting the server down there would abort the attempt's own signal — `classifyConnectFailure`
  checks `aborted` first and would report `AuthCancelledError` instead of `auth-required`,
  suppressing the startup prompt, the interactive authorization, and the recovery
  failure. Left alone, `_raiseAuthRequired` invalidates the stale tokens, records and
  throws the `AuthRequiredError`, and the eager-start / coordinator path reports it once.
- A `tools/list_changed` refresh that fails is a `notify`-level error, except when the
  refresh was superseded by a newer refresh/stop/removal (dropped silently in
  `ToolBridge.refreshTools()`), cancelled (abort or `AuthCancelledError`), or the 401/403
  was already reported as a re-authorization warning — then it is logged at `info` without
  a toast, so it never reads as a second, unrelated problem. Notifications arriving while
  initial `tools/list` discovery is still running (`state === "starting"`) are coalesced
  into bounded follow-up passes (`runInitialToolDiscovery()`) before marking the server
  `ready`.
- A declined server whose `/mcp:auth` succeeds but whose post-authorization reconnect
  then fails for a non-auth reason (connection refused, timeout) drops the hint: the
  user authorized, and `lastError` now names the new failure.
- `cancelServer()` aborts the startup prompt and the in-flight attempt; an aborted
  waiter wakes immediately and rejects with `AuthCancelledError` without breaking the
  queue for later waiters.

---

## 5. Config loading and project trust

```mermaid
flowchart TD
    Start["loadConfig(cwd, globalPath, includeProjectConfig)"]
    Trust{"includeProjectConfig?"}
    Global["Read global agentDir/mcp.json as JSONC<br/>(PI_CODING_AGENT_DIR or ~/.pi/agent)"]
    Project["Read cwd/.pi/mcp.json as JSONC"]
    Skip["Project config skipped<br/>(bootstrap or untrusted project)"]
    GParse{"Global validates?<br/>(missing → empty defaults)"}
    PParse{"Project validates?<br/>(missing → skipped)"}
    Merge["Merge: project settings override only stated keys;<br/>a project server entry replaces the global one by name"]
    Config["Validated McpConfig"]
    Err["McpError config with file path"]

    Start --> Trust
    Trust -->|false| Skip
    Trust -->|true| Project
    Start --> Global
    Global --> GParse
    GParse -->|no| Err
    GParse -->|yes| Merge
    Project --> PParse
    PParse -->|no| Err
    PParse -->|yes| Merge
    Skip --> Merge
    Merge --> Config
```

Behavior:

- **Bootstrap** calls the loader with `includeProjectConfig: false`, so the global
  file is read but a project file never is, before trust is resolved.
- **`session_start`** sets `includeProjectConfig` from `ctx.isProjectTrusted()`.
- **JSONC.** A UTF-8 byte order mark at the very start of the file is skipped before the
  scan; `//` and `/* ... */` comments are then stripped in a single pass that preserves
  newlines, so `JSON.parse` error messages keep accurate line numbers.
- **Merge.** Project `settings` override only the keys they state (project settings
  carry no defaults), and a project server entry replaces the global entry with the same
  name entirely. If neither file exists, `loadConfig()` returns an empty valid config
  with default settings. There is no deep merge and **no `${VAR}` interpolation** —
  config is WYSIWYG.
- **Pi 1.3.0 project overrides.** An entry without `command`, `url`, `type`, or
  `transport` is a partial override of the global server with the same name, exactly as
  Pi's `/mcp` writes it (`{ "internal-tools": { "enabled": false } }`). The override is
  applied to the **raw** global entry before validation, so the global `command`/`url`,
  headers, and OAuth config are kept and the project only changes `enabled`,
  `lifecycle`, `exposure`, or `toolExposure` (the two Pi-native exposure keys are honored
  by the tool bridge, so a project can narrow what the agent sees without restating the
  global credentials). An override with any other key, or for a name no global file
  defines, is a config error naming the file and the server.
- **Pi 1.x aliases** are normalized before validation: `type` → `transport`, `"http"` →
  `"streamable-http"`, `oauth` → `auth`, `timeout` (seconds) → `requestTimeoutMs`, and
  `enabled: false` → `lifecycle: "lazy"` (a disabled server never joins the eager set,
  even when `lifecycle` says `eager`). Defaults: `transport` is `stdio` (or
  `streamable-http` when `url` is set), `lifecycle` is `lazy` (eager for
  extension-registered servers unless `enabled: false`), `toolPrefix` is `mcp`,
  `requestTimeoutMs` is `30000`, and `maxRetries` is `5`.
- **Load-time validation.** `toolPrefix` must match `^[a-zA-Z][a-zA-Z0-9_]*$`; `exposure`
  and every `toolExposure` value must be `direct`, `deferred`, `codemode`, or `hidden`
  (Pi's retired `codemode-deferred` alias is normalized to `codemode` before validation, on
  the server value and on every per-tool value); `auth` is
  rejected on `stdio`; `auth.provider` (Pi's `/login` provider token, which this
  extension cannot forward) is rejected instead of being silently downgraded to OAuth;
  `auth.redirectUrl` (including the `callbackUrl` / `callbackPort` aliases) is validated
  when the config loads; `stdio` requires `command` and URL-based transports require
  `url`; `cwd` is stdio-only. Failures are `McpError` of kind `config` and include the
  file path.
- **Extension-registered servers** from `pi.registerMcpServer()` are collected on
  bootstrap and on every `mcp_servers_change`; a same-named `mcp.json` entry takes
  precedence.
- **Provenance & per-server isolation.** `loadSessionConfigWithOrigins()` isolates individual `mcpServers.<name>` validation errors and invalid/unknown project overrides into `serverErrors` (without duplicating an already-reported global error against `.pi/mcp.json` when a valid partial project override targets an invalid global server, and dropping failed global or full project entries via `suppressedServers` rather than falling back to global or same-named extension servers), while throwing `McpError("config")` only on whole-file errors; `loadConfigWithOrigins()` returns the merged config plus the winning file origin per server (`global` or `project`) and keeps the strict throwing contract. `SessionLifecycle` merges in the registered extension server names (`withExtensionServers`) and keeps that record for the current session. `/mcp <name>` and `mcp_status` report it as `Source` / `source`, and a skipped project config renders as `Project config: not loaded (<path>)` instead of silently missing servers. `loadConfig()` remains the thin wrapper that returns only the strictly validated merged config.

---

## 6. Credential storage

OAuth credentials are stored per server, keyed by a hash of the server name, inside the
auth directory (`<agent dir>/mcp-auth/`, or `<storageDir>` when injected). The state file
is `<hash>.json`; the interactive lock is `<hash>.json.lock`.

```mermaid
flowchart TD
    subgraph WritePath["Write path — acquireAuthLock and saveState"]
        W1{"Another process holds<br/>hash.json.lock?"}
        W2["acquireAuthLock: create 0600 with<br/>pid, hostname, nonce, createdAt"]
        W3{"30s heartbeat stale (>90s)<br/>or same-host PID dead?"}
        W4["AuthLockError, caller retries later"]
        W5["loadState + update state:<br/>verify serverUrl and issuer binding"]
        W6["saveState: write temp file 0600 then rename;<br/>chmod dir 0700 and file 0600"]
        W1 -->|no| W2
        W1 -->|yes| W3
        W3 -->|stale: nonce-verified reclaim| W2
        W3 -->|not stale| W4
        W2 --> W5
        W5 --> W6
    end

    subgraph ReadPath["Read path — loadState"]
        R1["read hash.json"]
        R2{"parse or schema<br/>validate fails?"}
        R3["rename to hash.json.corrupt-timestamp<br/>and raise McpError config"]
        R4{"stored serverUrl<br/>matches expected?"}
        R5["return empty state;<br/>another origin is never reused"]
        R6["return state:<br/>clientInfo, tokens, discoveryState"]
        R1 --> R2
        R2 -->|yes| R3
        R2 -->|no| R4
        R4 -->|no| R5
        R4 -->|yes| R6
    end

    subgraph RefreshPath["Single-use refresh — createOAuthRefreshFetch and invalidateCredentials(tokens)"]
        T0["Concurrent 401s with expired Bearer<br/>share one single-flight POST /token<br/>(src/oauth-refresh.ts) and retry once"]
        T1["Refresh rejected → preserve unobserved<br/>same-provider save or reload hash.json once"]
        T2{"Peer process already<br/>rotated tokens on disk?"}
        T3["Adopt peer tokens in memory<br/>instead of deleting"]
        T4["Acquire lock, re-check rotation<br/>(decideLockedTokenInvalidation)"]
        T5["Keep peer tokens or clear stale<br/>tokens, then raise AuthRequiredError"]
        T0 --> T1
        T1 --> T2
        T2 -->|yes| T3
        T2 -->|no| T4
        T4 --> T5
    end
```

Behavior:

- **Origin binding.** The state file records a canonical `serverUrl`. `loadState()`
  returns an empty state when the stored URL does not match the configured URL, so a
  project server that reuses a global server's name cannot inherit its tokens. A legacy
  file without `serverUrl` is also checked against the cached resource metadata.
- **Authorization-server binding.** The SDK's `issuer` is persisted and returned
  unchanged (including in silent mode and peer reloads); a stamped client is never
  re-bound to another issuer, and a config-supplied `client_secret` is never written to
  disk.
- **File safety.** Directories are created and forced to `0700`; files are written `0600`
  via a temp file plus `rename` (atomic on the same filesystem) and re-`chmod`ed.
- **Corrupt files.** A state file that fails schema validation is renamed to
  `<hash>.json.corrupt-<timestamp>` and raises an `McpError` of kind `config`; callers
  retry once so OAuth can proceed cleanly. A corrupt file for one server never breaks
  `mcp_status` for the others.
- **Interactive lock.** The lock file is created with `wx` and `0600` and holds a
  versioned JSON record (`pid`, `hostname`, `nonce`, `createdAt`). A 30s heartbeat
  updates its `mtime`; a lock is stale when the heartbeat is older than 90s or when it
  is on the same host and its PID is dead. Reclamation renames the candidate aside,
  verifies the nonce, then deletes it or restores a contender's fresh lock. A held lock
  that is lost mid-flow aborts the authorization with a retry error.
- **Refresh tokens are single-use.** Within a Pi process, HTTP transports wrap resource
  fetches in `createOAuthRefreshFetch()` (`src/oauth-refresh.ts`), backed by a shared
  `OAuthRefreshCoordinator` keyed by `<statePath>\0<canonicalServerUrl>`. Concurrent
  `401` responses carrying an expired Bearer token (e.g. Streamable HTTP's background
  `GET /mcp` SSE probe racing with `POST /mcp`, parallel `POST` calls, or overlapping
  transports) join a single `POST /token` refresh and retry once with the rotated token
  without tripping the SDK's `_hasCompletedAuthFlow` circuit breaker or looping on a
  post-refresh `401`. Already-aborted `AbortSignal` callers reject immediately without
  launching a refresh, and SSE `GET` failures bridge directly to `createSseTransport()`
  via `onGetFailure` so `EventSource` stops cleanly without reconnecting or invoking a
  duplicate `SSEClientTransport._authThenStart()` `POST /token`. In `McpOAuthProvider`,
  a silent `invalidateCredentials("tokens")` preserves an unobserved same-provider silent
  save (guarded by a monotonic `_tokenEpoch` so an overlapping `tokens()` read cannot
  regress `_lastReadTokens` or disarm the guard), reloads peer-rotated tokens from disk
  once, and re-checks disk rotation under the auth lock via
  `decideLockedTokenInvalidation()` (`src/oauth-policy.ts`) so a stale invalidation
  never wipes a peer process's newer tokens even after the one-shot reload is exhausted.
  Interactive writes are coordinated through the lock.

---

## See also

- [AGENTS.md Repository map](../AGENTS.md#repository-map) — which module owns what.
- [CONTRIBUTING.md](../CONTRIBUTING.md) — setup, workflow, and the pre-merge smoke-test checklist.
- [OAUTH.md](../OAUTH.md) — the user-facing OAuth flow and troubleshooting.
- [README.md](../README.md) — overview, `builtin:mcp` comparison, quick start, and documentation index.
- [CONFIGURATION.md](./CONFIGURATION.md) · [TOOL-EXPOSURE.md](./TOOL-EXPOSURE.md) · [COMMANDS-AND-DIAGNOSTICS.md](./COMMANDS-AND-DIAGNOSTICS.md) · [MCP-COMPLIANCE.md](./MCP-COMPLIANCE.md) — detailed user guides and spec compliance.
