/**
 * pi-mcp — MCP client extension for the Pi coding agent.
 *
 * Entry point registered in package.json under "pi.extensions".
 * Pi loads this file via jiti (TypeScript executed directly, no build step).
 *
 * Wires together: config → server manager → tool bridge → Pi API.
 */

import type {
  ExtensionAPI,
  ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import { join } from "node:path";
import { BuiltinMcpSetup, createBuiltinMcpSetupDeps } from "./builtin-mcp-setup.js";
import { agentDir } from "./config.js";
import type { ConfigProvenance } from "./server-provenance.js";
import {
  SessionLifecycle,
  loadBootstrapConfigState,
} from "./session-lifecycle.js";
import { registerCommands } from "./register-commands.js";
import { hasNoMcpFlag } from "./commands.js";
import { registerManagementTools } from "./register-tools.js";
import { ServerManager, type ManagedServer } from "./server-manager.js";
import type { SessionExpiredHandler } from "./http-session.js";
import { ToolBridge } from "./tool-bridge.js";
import { MANAGEMENT_TOOL_NAMES } from "./tool-names.js";
import { reachedServerNames } from "./tool-namespace.js";
import { ResourceBridge } from "./resource-bridge.js";
import { ConnectionCoordinator } from "./connection-coordinator.js";
import { CallbackServer } from "./callback-server.js";
import { authorize as runAuthorize } from "./authorize-flow.js";
import {
  DebugLog,
  isDebugLogEnabled,
  reportDiagnostic,
  setDebugLog,
} from "./debug-log.js";
import {
  MCP_SERVERS_SECTION,
  renderMcpServersSection,
  type McpPromptServerEntry,
} from "./mcp-servers-prompt.js";
import { readClientInstructions } from "./tool-discovery.js";
import {
  collectConfiguredExposures,
  collectRequiredDiscoveryExposures,
} from "./tool-exposure.js";
import { formatErrorMessage } from "./startup-auth.js";

export {
  startupAuthNowOption,
  startupAuthLaterOption,
} from "./startup-auth.js";

// Let quick reconnects finish discovery without holding a turn through the retry schedule.
const TOOL_CALL_WAIT_MS = 2_000;

export default async function (
  pi: ExtensionAPI,
  paths: {
    bootstrapCwd?: string;
    globalConfigPath?: string;
    authStorageDir?: string;
    settingsDir?: string;
    browserOpen?: (url: string) => void | Promise<void>;
    callbackServer?: CallbackServer;
    argv?: readonly string[];
  } = {},
): Promise<void> {
  // WHY: Pi's --no-mcp only disables builtin:mcp, not installed replacements.
  // Exit before logs, config reads, server setup, event handlers, commands, or tools.
  if (hasNoMcpFlag(paths.argv ?? process.argv.slice(2))) return;

  // ── 0. Opt-in diagnostic log ───────────────────────────────────────────────
  // WHY: The debug log is created before anything else so bootstrap failures
  // are captured too. The file is only touched when the first event is written.
  if (isDebugLogEnabled()) {
    setDebugLog(new DebugLog(join(agentDir(), "logs")));
  }

  // ── 1. Load and validate config ──────────────────────────────────────────
  const initialState = await loadBootstrapConfigState(pi, paths);

  // ── 2. Initialize bridge components ──────────────────────────────────────
  const manager = new ServerManager(initialState.config, paths.authStorageDir);
  const bridge = new ToolBridge(
    initialState.config.settings,
    pi,
    initialState.config.autoEnableCodemode,
  );
  const resources = new ResourceBridge();
  const callbackServer = paths.callbackServer ?? new CallbackServer();
  const coordinator: ConnectionCoordinator = new ConnectionCoordinator({
    manager,
    bridge,
    getConfig: () => lifecycle.getConfig(),
    authorize: (name, ctx, signal, reset) => authorize(name, ctx, signal, reset),
    stopCallbackServer: () => callbackServer.stop(),
  });
  const seenDiscoveryWarnings = new Set<string>();
  // WHY: registerMcpServer is how this extension detects a Pi that also ships builtin:mcp.
  const builtinMcp =
    typeof pi.registerMcpServer === "function"
      ? new BuiltinMcpSetup(
          createBuiltinMcpSetupDeps(paths.settingsDir ?? agentDir(), () =>
            isBuiltinMcpInstalledGlobally(pi),
          ),
        )
      : undefined;
  let acceptedBuiltinSignal: AbortSignal | undefined;
  const takeAcceptedBuiltinSignal = (): AbortSignal | undefined => {
    const next = acceptedBuiltinSignal;
    acceptedBuiltinSignal = undefined;
    return next;
  };
  const lifecycle: SessionLifecycle = new SessionLifecycle({
    pi,
    globalConfigPath: paths.globalConfigPath,
    initialState,
    manager,
    coordinator,
    bridge,
    resources,
    onSessionStart: (event?: unknown) => {
      bridge.clearPreTreeSnapshot();
      seenDiscoveryWarnings.clear();
      if ((event as { reason?: unknown } | undefined)?.reason === "startup") {
        acceptedBuiltinSignal = builtinMcp?.beginSession();
      } else {
        builtinMcp?.endSession();
      }
    },
  });

  manager.setToolRefreshCallback(async (serverName, client, options) => {
    const server = manager.getServer(serverName);
    const requestTimeoutMs =
      options?.requestTimeoutMs ??
      server?.config.requestTimeoutMs ??
      lifecycle.getConfig().settings.requestTimeoutMs;
    // WHY: exposure lives on the server entry, and the manager's refresh options carry only
    // timeouts — resolve it here so a config reload that changes `exposure` / `toolExposure`
    // takes effect on the next discovery instead of being frozen at construction.
    await bridge.refreshTools(
      serverName,
      client,
      () => isClientActive(manager, serverName, client),
      {
        ...options,
        requestTimeoutMs,
        exposure: server?.config.exposure,
        toolExposure: server?.config.toolExposure,
        description: server?.config.description,
        peerServerNames: manager.getAllServers().map((entry) => entry.name),
      },
    );
  });
  manager.setServerStoppedCallback((name) => {
    bridge.deactivateServer(name);
    resources.forget(name);
  });
  manager.setRecoveryFailedCallback((serverName, error) => {
    coordinator.handleRecoveryFailed(serverName, error);
  });
  manager.setServerReadyCallback(() => {
    // WHY: Eager starts and background _recover() reconnects never pass through
    // coordinator.connect(), so without this the "run /mcp:auth <name>" footer hint
    // survives a server that has since connected cleanly.
    coordinator.syncStatus();
  });
  manager.setResourceListChangedCallback((name) => {
    // WHY: resources are listed on demand, so a notification only has to make the cached
    // catalog stale; the next read re-fetches it from the same client.
    resources.invalidate(name);
  });
  const handleAuthError = async (serverName: string): Promise<void> => {
    const authError = await manager.handleUnauthorizedServerError(serverName);
    if (authError) {
      // WHY: A mid-session 401/403 stops the server synchronously, which cancels the
      // deferred _recover() that would have called onRecoveryFailed — so report the
      // failure here or the re-auth warning and the footer hint never appear.
      coordinator.handleRecoveryFailed(serverName, authError);
    }
  };
  bridge.setAuthErrorCallback(handleAuthError);
  bridge.setDiscoveryWarningCallback((warning) => {
    if (seenDiscoveryWarnings.has(warning)) return;
    seenDiscoveryWarnings.add(warning);
    reportDiagnostic({
      level: "info",
      event: "tools.discovery_unreachable",
      message: warning,
    });
    const ctx = coordinator.getActiveContext();
    if (ctx?.hasUI) {
      ctx.ui.notify(`pi-mcp: ${warning}`, "warning");
    }
  });
  // WHY: a resources/* request can be the first call to hit an expired token, so it needs
  // the same re-authorization path as tools/call.
  resources.setAuthErrorCallback(handleAuthError);
  const handleSessionExpired: SessionExpiredHandler = (serverName, staleClient, error, options) =>
    manager.recoverExpiredSession(serverName, staleClient, error, options);
  bridge.setSessionExpiredCallback(handleSessionExpired);
  resources.setSessionExpiredCallback(handleSessionExpired);

  // ── 3. Session lifecycle ──────────────────────────────────────────────────
  pi.on("session_start", async (event, ctx: ExtensionContext) => {
    acceptedBuiltinSignal = undefined;
    const started = lifecycle.handleSessionStart(ctx, event);
    const signal = takeAcceptedBuiltinSignal();
    await started;
    if (!signal || signal.aborted) return;
    // WHY: Pi's TUI shows one extension dialog at a time and never settles a displaced one. Awaiting
    // the offer keeps it apart from other extensions' startup dialogs, and it gives way to sign-ins.
    // RPC has no such slot and reads replies only after startup, so awaiting there would deadlock.
    const offer = coordinator
      .runIfAuthIdle(signal, async (idle) => builtinMcp?.offer(ctx, idle))
      .catch((err: unknown) => {
        reportDiagnostic({
          level: "warn",
          event: "builtin_mcp.setup_failed",
          message: `Could not set up Pi's built-in MCP: ${formatErrorMessage(err)}`,
        });
      });
    if (ctx.mode === "tui") await offer;
  });
  // Connect or disconnect MCP servers registered dynamically via pi.registerMcpServer().
  pi.on("mcp_servers_change", (event, ctx: ExtensionContext) =>
    lifecycle.handleServersChange(event, ctx),
  );

  // Keep active and outgoing tool order independent of connect timing, `/tree` transcript
  // restoration, idle/mid-turn external `setActiveTools` reorderings (e.g. `tool_search` before
  // continuation `sections.tools`, or idle shortcuts before `before_agent_start` snapshots
  // `systemPromptOptions`), and first-appearance transcript replay (#278).
  const normalizeActiveTools = (): void => {
    bridge.orderActiveTools();
  };
  pi.on("session_before_tree", () => {
    bridge.snapshotPreTreeActiveTools();
  });
  pi.on("session_tree", (_event, ctx) => {
    restoreSessionTreeTools(manager, bridge);
    bridge.exposureRestore.reconcileTreeBranch(ctx);
  });
  pi.on("input", normalizeActiveTools);
  pi.on("before_agent_start", (event, ctx) => {
    // WHY: update active tools via `pi.setActiveTools(...)` without mutating
    // `event.systemPromptOptions.selectedTools` — in Pi 1.3.0 `_prepareRun()`, editing
    // `selectedTools` flips `handlerEditedTools` and makes Pi ignore `bridge.orderActiveTools()`
    // as well as earlier/later handlers' `pi.setActiveTools(...)` calls.
    bridge.exposureRestore.flush(true);
    // WHY: a resume or reload without a turn must not overwrite the previous transcript's loadout.
    bridge.exposureRestore.save(ctx);
    bridge.clearPreTreeSnapshot();
    bridge.orderActiveTools();
    // WHY: read `pi.getActiveTools()` rather than `event.systemPromptOptions?.selectedTools` — an
    // earlier `before_agent_start` handler may have called `pi.setActiveTools(...)`, which Pi only
    // folds back into `systemPromptOptions.selectedTools` after all handlers finish.
    syncMcpServersPromptSection(event?.systemPromptOptions?.sections, manager, bridge, pi);
  });
  pi.on("tool_call", (event, ctx) => waitForReachedServers(pi, manager, bridge, { ...event, signal: ctx.signal }));
  pi.on("tool_execution_end", (_event, ctx) => {
    bridge.exposureRestore.save(ctx);
    normalizeActiveTools();
  });
  pi.on("before_provider_request", (event) => bridge.orderPayloadTools(event.payload));

  pi.on("session_shutdown", async (event, ctx: ExtensionContext) => {
    const isReload = event?.reason === "reload";
    builtinMcp?.endSession();
    if (isReload) {
      bridge.exposureRestore.captureReload(ctx);
    } else {
      bridge.exposureRestore.clearReloadCarryover(ctx);
    }
    bridge.clearPreTreeSnapshot();
    bridge.setReloadShutdown(isReload);
    try {
      await lifecycle.handleSessionShutdown(ctx);
      if (!isReload) {
        bridge.resetSessionState();
      }
    } finally {
      bridge.setReloadShutdown(false);
    }
  });

  // ── 4. Slash commands ───────────────────────────────────────────────────
  const getProvenance = (): ConfigProvenance => lifecycle.getProvenance();
  registerCommands(pi, { manager, coordinator, bridge, resources, getProvenance, builtinMcp });

  const authorize = (serverName: string, ctx: ExtensionContext, signal: AbortSignal, reset: boolean) =>
    runAuthorize(
      {
        manager,
        getServerConfig: (name) => manager.getServer(name)?.config,
        authStorageDir: paths.authStorageDir,
        openBrowser: paths.browserOpen,
        callbackServer,
      },
      serverName,
      ctx,
      signal,
      reset,
    );

  registerManagementTools(pi, { manager, coordinator, bridge, resources, getProvenance });
}

async function waitForReachedServers(
  pi: ExtensionAPI,
  manager: ServerManager,
  bridge: ToolBridge,
  call: { toolName: string; input: Record<string, unknown>; signal: AbortSignal | undefined },
): Promise<void> {
  // Let a just-enqueued mcp_servers_change stage its eager starts first.
  await Promise.resolve();
  const servers = manager.getAllServers();
  if (call.signal?.aborted || !servers.some((s) => (s.recovery ?? s.attempt) !== undefined)) return;
  const names = serversForToolCall(pi, bridge, servers, call);
  await manager.waitForInFlight(names, { signal: call.signal, timeoutMs: TOOL_CALL_WAIT_MS });
}

function serversForToolCall(
  pi: ExtensionAPI,
  bridge: ToolBridge,
  servers: readonly ManagedServer[],
  { toolName, input }: { toolName: string; input: Record<string, unknown> },
): readonly string[] {
  const owner = bridge.getToolOwner(toolName);
  if (owner !== undefined) return [owner];
  if (toolName === MANAGEMENT_TOOL_NAMES.listResources || toolName === MANAGEMENT_TOOL_NAMES.readResource) {
    return typeof input.server === "string" && input.server ? [input.server] : servers.map((s) => s.name);
  }
  const tool = pi.getAllTools?.().find((candidate) => candidate.name === toolName);
  if (typeof tool?.reachesTools !== "function") return [];
  return reachedServerNames(
    tool.reachesTools(input),
    bridge.getToolPrefix(),
    servers.map((s) => s.name),
    (word) => bridge.getToolOwner(word),
  );
}

function restoreSessionTreeTools(manager: ServerManager, bridge: ToolBridge): void {
  // WHY: `/tree` runs `AgentSession._restoreToolsFromTranscript()`, which resets `activeTools` to
  // the target turn's declared loadout. Record which `direct` tools `/tree` stripped before
  // re-ensuring reaching discovery tools so `mcp_connect` / `/mcp:start` can restore only those
  // tools later without overriding another extension's restrictions (#257, #278, #333).
  bridge.recordTreeDeactivations();
  bridge.ensureDiscoveryTools(
    collectRequiredDiscoveryExposures(
      manager.getAllServers().map((server) => server.config),
      bridge.getConnectedExposures(),
    ),
  );
  bridge.orderActiveTools();
}

function buildPromptServerEntry(server: ManagedServer, bridge: ToolBridge): McpPromptServerEntry {
  const connected = server.state === "ready" && bridge.isServerActive(server.name);
  const instructions = connected && server.client ? readClientInstructions(server.client) : undefined;
  return {
    name: server.name,
    enabled: server.config.enabled,
    connected,
    exposures: connected
      ? bridge.getServerExposures(server.name)
      : collectConfiguredExposures([server.config]),
    description: server.config.description,
    instructions,
  };
}

function syncMcpServersPromptSection(
  sections: Record<string, string> | undefined,
  manager: ServerManager,
  bridge: ToolBridge,
  pi: ExtensionAPI,
): void {
  if (!sections) return;
  const allTools = typeof pi.getAllTools === "function" ? pi.getAllTools() : undefined;
  const section = renderMcpServersSection({
    servers: manager.getAllServers().map((server) => buildPromptServerEntry(server, bridge)),
    toolPrefix: bridge.getToolPrefix(),
    activeTools: pi.getActiveTools(),
    allTools,
  });
  if (section !== undefined) {
    sections[MCP_SERVERS_SECTION] = section;
  } else {
    delete sections[MCP_SERVERS_SECTION];
  }
}

function isBuiltinMcpInstalledGlobally(pi: ExtensionAPI): boolean {
  const commands = (pi as { getCommands?: ExtensionAPI["getCommands"] }).getCommands?.();
  if (!Array.isArray(commands)) return false;
  const command = (commands as readonly unknown[]).find((entry): entry is { sourceInfo?: { scope?: unknown } } => {
    const candidate = entry as { name?: unknown; source?: unknown } | null | undefined;
    return candidate?.name === "mcp:builtin" && candidate?.source === "extension";
  });
  return command?.sourceInfo?.scope === "user";
}

function isClientActive(
  manager: ServerManager,
  serverName: string,
  client: ManagedServer["client"],
): boolean {
  const current = manager.getServer(serverName);
  return current?.client === client && current.state !== "stopped";
}
