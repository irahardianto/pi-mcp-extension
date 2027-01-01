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
import { createWaitDeadline, type WaitDeadline } from "./mcp-client.js";
import { ToolBridge } from "./tool-bridge.js";
import { MANAGEMENT_TOOL_NAMES, RESERVED_MANAGEMENT_TOOL_NAMES } from "./tool-names.js";
import {
  matchesToolPrefix,
  mayReachAnyMcpServer,
  normalizeReachWords,
  reachedServerNames,
} from "./tool-namespace.js";
import { ResourceBridge } from "./resource-bridge.js";
import { ConnectionCoordinator } from "./connection-coordinator.js";
import { CallbackServer } from "./callback-server.js";
import { authorize as runAuthorize } from "./authorize-flow.js";
import { describeError } from "./debug-log-format.js";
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
  pi.on("tool_call", (event, ctx) =>
    waitForReachedServers(
      { pi, lifecycle, manager, bridge },
      { toolName: event?.toolName, input: event?.input, signal: ctx?.signal },
    ),
  );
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

interface ToolReadinessDeps {
  pi: ExtensionAPI;
  lifecycle: SessionLifecycle;
  manager: ServerManager;
  bridge: ToolBridge;
}

interface ToolCallTarget {
  toolName: unknown;
  input: unknown;
  signal: AbortSignal | undefined;
}

type ToolCallReachPlan =
  | { kind: "owner"; serverName: string }
  | { kind: "resource"; serverName: string | undefined }
  | { kind: "reach"; reach: readonly string[] | "all" }
  | { kind: "direct-prefix"; toolName: string };

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function findRegisteredTool(
  pi: ExtensionAPI,
  toolName: string,
): { name: string; reachesTools?: ((input: Record<string, unknown>) => unknown) | undefined } | undefined {
  const allTools = typeof pi.getAllTools === "function" ? pi.getAllTools() : undefined;
  return Array.isArray(allTools)
    ? allTools.find((candidate) => candidate.name === toolName)
    : undefined;
}

function isResourceManagementTool(toolName: string): boolean {
  return (
    toolName === MANAGEMENT_TOOL_NAMES.listResources ||
    toolName === MANAGEMENT_TOOL_NAMES.readResource
  );
}

function readToolReach(
  tool: { name: string; reachesTools: (input: Record<string, unknown>) => unknown },
  input: Record<string, unknown>,
): readonly string[] | "all" {
  // WHY: Pi's emitToolCall does not catch handler exceptions — a misbehaving third-party
  // reachesTools() implementation or broken iterable must never throw and block tool execution.
  try {
    return normalizeReachWords(tool.reachesTools(input));
  } catch (err) {
    const { kind, message } = describeError(err);
    reportDiagnostic({
      level: "warn",
      event: "tool_call.reaches_tools_error",
      message: `reachesTools() failed for tool "${tool.name}": ${message}`,
      fields: { tool: tool.name, kind },
    });
    return [];
  }
}

function planNonDirectToolReach(
  pi: ExtensionAPI,
  bridge: ToolBridge,
  toolName: string,
  input: Record<string, unknown>,
): ToolCallReachPlan | null {
  if (RESERVED_MANAGEMENT_TOOL_NAMES.has(toolName)) return null;
  const tool = findRegisteredTool(pi, toolName);
  if (typeof tool?.reachesTools === "function") {
    const reach = readToolReach({ name: tool.name, reachesTools: tool.reachesTools }, input);
    const canReach = mayReachAnyMcpServer(reach, bridge.getToolPrefix(), (word) =>
      bridge.getToolOwner(word),
    );
    return canReach ? { kind: "reach", reach } : null;
  }
  // WHY: When mcp_servers_change replaces a server config, removeServer() clears toolOwners
  // before the replacement finishes discovery; match by tool-name prefix (including >55-char
  // truncated prefixes) so prepared direct calls still wait for the replacement server.
  return matchesToolPrefix(toolName, bridge.getToolPrefix())
    ? { kind: "direct-prefix", toolName }
    : null;
}

function planToolCallReach(
  pi: ExtensionAPI,
  bridge: ToolBridge,
  call: { toolName: unknown; input: unknown },
): ToolCallReachPlan | null {
  if (typeof call.toolName !== "string" || call.toolName.length === 0) return null;
  const owner = bridge.getToolOwner(call.toolName);
  if (owner !== undefined) return { kind: "owner", serverName: owner };
  const input = isRecord(call.input) ? call.input : {};
  if (isResourceManagementTool(call.toolName)) {
    const serverName = typeof input.server === "string" && input.server ? input.server : undefined;
    return { kind: "resource", serverName };
  }
  return planNonDirectToolReach(pi, bridge, call.toolName, input);
}

function resolvePlanServers(
  plan: ToolCallReachPlan,
  bridge: ToolBridge,
  servers: readonly ManagedServer[],
): readonly string[] {
  if (plan.kind === "owner") return [plan.serverName];
  const serverNames = servers.map((s) => s.name);
  if (plan.kind === "resource") return plan.serverName ? [plan.serverName] : serverNames;
  const reach = plan.kind === "reach" ? plan.reach : [plan.toolName];
  return reachedServerNames(reach, bridge.getToolPrefix(), serverNames, (word) =>
    bridge.getToolOwner(word),
  );
}

async function awaitPendingStaging(
  lifecycle: SessionLifecycle,
  initialStaging: Promise<void>,
  deadline: WaitDeadline,
): Promise<boolean> {
  // WHY: Distinguish microtask-only staging (0 ms elapsed, so the newly started attempt receives
  // the full 2 s bound and should expire on timeout) from async teardown/queued waits (> 1 ms,
  // where the freshly started attempt only got a partial budget and must not be marked expired).
  let spentTime = false;
  const probe = setTimeout(() => {
    spentTime = true;
  }, 1);
  try {
    let staging: Promise<void> | undefined = initialStaging;
    while (staging) {
      await Promise.race([staging, deadline.done]);
      if (deadline.aborted || deadline.timedOut) return spentTime;
      staging = lifecycle.getPendingServerStaging();
    }
    return spentTime;
  } finally {
    clearTimeout(probe);
  }
}

async function waitForStagedServers(
  deps: ToolReadinessDeps,
  call: ToolCallTarget,
  plan: ToolCallReachPlan,
  initialStaging: Promise<void>,
): Promise<void> {
  const deadline = createWaitDeadline({ signal: call.signal, timeoutMs: TOOL_CALL_WAIT_MS });
  try {
    const stagingSpentTime = await awaitPendingStaging(deps.lifecycle, initialStaging, deadline);
    if (deadline.aborted || deadline.timedOut || !deps.lifecycle.isSessionActive()) return;
    if (!deps.manager.hasInFlightWork()) return;
    const names = resolvePlanServers(plan, deps.bridge, deps.manager.getAllServers());
    if (names.length === 0) return;
    await deps.manager.waitForInFlight(names, {
      signal: call.signal,
      timeoutMs: TOOL_CALL_WAIT_MS,
      deadline,
      markExpiredOnTimeout: !stagingSpentTime,
    });
  } finally {
    deadline.dispose();
  }
}

async function waitForReachedServers(
  deps: ToolReadinessDeps,
  call: ToolCallTarget,
): Promise<void> {
  if (call.signal?.aborted) return;
  const initialStaging = deps.lifecycle.getPendingServerStaging();
  if (!initialStaging && !deps.manager.hasInFlightWork()) return;
  const plan = planToolCallReach(deps.pi, deps.bridge, call);
  if (!plan) return;
  if (initialStaging) {
    await waitForStagedServers(deps, call, plan, initialStaging);
    return;
  }
  const names = resolvePlanServers(plan, deps.bridge, deps.manager.getAllServers());
  if (names.length > 0) {
    await deps.manager.waitForInFlight(names, { signal: call.signal, timeoutMs: TOOL_CALL_WAIT_MS });
  }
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
