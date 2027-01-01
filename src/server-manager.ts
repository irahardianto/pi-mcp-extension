/**
 * Server lifecycle manager for pi-mcp.
 *
 * Manages MCP server connections using the official SDK.
 * Deliberately thin: the SDK handles protocol state, transport, and process lifecycle,
 * `src/mcp-client.ts` handles the stateless client/ping adapter, and this module owns only
 * what needs a state machine:
 *   - 3-state lifecycle per server (stopped / starting / ready)
 *   - Retry with a fixed delay schedule
 *   - Background recovery on transport close, stream error, or a failed health-check ping
 *   - Stderr capture (circular buffer)
 *   - PID tracking for safety-net SIGKILL on shutdown failure
 */

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { setImmediate as nextTurn } from "node:timers/promises";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import type { Transport } from "@modelcontextprotocol/sdk/shared/transport.js";
import { AuthCancelledError, AuthRequiredError, McpError } from "./errors.js";
import type { McpConfig, ServerConfig, Settings } from "./config.js";
import { getAuthStatus, invalidateStoredTokens, resetAuth } from "./oauth-status.js";
import {
  applyPendingAuthChallenge,
  attachPendingGrantedScope,
  type CapturedAuthChallenge,
  type PendingAuthChallenge,
} from "./auth-challenge.js";
import type { ToolRefreshOptions } from "./tool-bridge.js";
import { redactSecrets } from "./secret-redaction.js";
import { sanitizeTerminalText } from "./terminal-text.js";
import { describeError, sanitizeLogText } from "./debug-log-format.js";
import { reportDiagnostic } from "./debug-log.js";
import {
  ensurePidTerminated,
  instrumentStdioTransport,
  resolveTransportPid,
  terminateStdioTree,
} from "./stdio-process.js";
import { createTransport } from "./transport-factory.js";
import {
  HttpSessionTracker,
  isStreamableHttpSessionExpiredError,
  planClientErrorRecovery,
  prepareHttpShutdownCloses,
  terminateFailedConnectSession,
  type SessionExpiredRecoveryOptions,
} from "./http-session.js";
import {
  classifyClientError,
  classifyConnectFailure,
  formatClientErrorMessage,
  planStdioStdoutParseError,
  type ClientErrorAction,
  type ConnectFailureAction,
} from "./connect-policy.js";
import {
  connectClientWithTimeout,
  createMcpClient,
  startHealthCheck,
  AttemptWaits,
  type AttemptWaitOptions,
  type FormattedServerLog,
} from "./mcp-client.js";
import { runInitialToolDiscovery } from "./tool-discovery.js";

/**
 * Strip carriage returns, ANSI CSI/OSC/DCS/PM/APC escape sequences, and C0/C1
 * control characters from a single server stderr line before storing or logging.
 */
export function sanitizeStderrLine(line: string): string {
  return sanitizeTerminalText(line);
}

// ─── Types ────────────────────────────────────────────────────────────────────

export type ServerState = "stopped" | "starting" | "ready";



/** Maximum stderr lines stored per server (circular). */
const STDERR_BUFFER_SIZE = 100;

export interface ManagedServer {
  name: string;
  config: ServerConfig;
  state: ServerState;
  client: Client | null;
  transport?: Transport | undefined;
  cwd?: string | undefined;
  /** PID of the child process (stdio transport only). Used for safety-net cleanup. */
  childPid: number | null;
  retryCount: number;
  lastError: Error | null;
  /** Recent stderr lines from the server subprocess. */
  stderrLog: string[];
  healthCheckTimer: ReturnType<typeof setInterval> | null;
  /** Pending retry timeout — cleared on shutdown to prevent ghost reconnects. */
  retryTimer: ReturnType<typeof setTimeout> | null;
  attempt?: Promise<void> | undefined;
  /** Includes the teardown before a background restart installs its attempt. */
  recovery?: Promise<void> | undefined;
  controller?: AbortController | undefined;
  generation?: number;
  /** Timestamp of the last state transition — used for the debug log's `ms` field. */
  stateSince?: number | undefined;
  /** Latest captured OAuth 401/403 WWW-Authenticate challenge for interactive step-up. */
  pendingAuthChallenge?: PendingAuthChallenge | undefined;
  /** Whether notifications/tools/list_changed arrived while initial discovery was running (#345). */
  pendingToolRefresh?: boolean;
  /** Recorded stdio stdout JSON-RPC parse errors for the current connection attempt (#349). */
  stdoutParseErrorCount?: number | undefined;
}

/** Called after tool list is refreshed for a server (e.g. on list_changed notification). */
export type ToolRefreshCallback = (
  serverName: string,
  client: Client,
  options?: ToolRefreshOptions,
) => Promise<void>;

/** Called when background auto-recovery after a disconnect or health check fails. */
export type RecoveryFailedCallback = (serverName: string, error: Error) => void;

/**
 * Called every time a server reaches `ready`, whether the transition came from an
 * explicit connect, an eager startup, or background `_recover()`.
 *
 * WHY: Readiness is the only state change that makes a previously declined
 * `run /mcp:auth <name>` footer hint obsolete, and eager starts plus background
 * recovery bypass `ConnectionCoordinator.connect()`, which is where the hint is
 * otherwise repainted.
 */
export type ServerReadyCallback = (serverName: string) => void;

interface HandshakeParams {
  server: ManagedServer;
  client: Client;
  transport: Transport;
  timeoutMs: number;
  signal: AbortSignal;
  currentCwd: string;
  onToolsDiscovered: () => void;
}

interface ConnectFailureContext {
  server: ManagedServer;
  client: Client;
  transport: Transport;
  cwd: string;
  signal: AbortSignal;
  corruptStateRecovered: boolean;
  discoveredTools: boolean;
  err: unknown;
}

interface ShutdownOptions {
  /** Skip HTTP DELETE when tearing down a session the server already rejected with 404. */
  skipSessionDelete?: boolean | undefined;
  /**
   * Leave the expired HTTP client open until session recovery finishes (or an external
   * shutdown closes it), so concurrent requests on the same expired session receive their
   * genuine HTTP 404 and join the shared recovery instead of being aborted with
   * "Connection closed".
   */
  deferClientClose?: boolean | undefined;
}

// ─── ServerManager ────────────────────────────────────────────────────────────

export class ServerManager {
  private readonly servers = new Map<string, ManagedServer>();
  private readonly httpSessions = new HttpSessionTracker();
  private readonly attemptWaits = new AttemptWaits();
  private settings: Settings;
  private onToolRefresh: ToolRefreshCallback | null = null;
  private onResourceListChanged: ((name: string) => void) | null = null;
  private onServerStopped: ((name: string) => void) | null = null;
  private onRecoveryFailed: RecoveryFailedCallback | null = null;
  private onServerReady: ServerReadyCallback | null = null;

  constructor(config: McpConfig, private readonly storageDir?: string) {
    this.settings = config.settings;
    for (const [name, serverConfig] of Object.entries(config.mcpServers)) {
      this.setServer(name, serverConfig);
    }
  }

  /** Register callback invoked after tool list changes for a server. */
  setToolRefreshCallback(cb: ToolRefreshCallback): void {
    this.onToolRefresh = cb;
  }

  /** Register callback invoked when a server reports `notifications/resources/list_changed`. */
  setResourceListChangedCallback(cb: (name: string) => void): void {
    this.onResourceListChanged = cb;
  }

  setServerStoppedCallback(cb: (name: string) => void): void {
    this.onServerStopped = cb;
  }

  setRecoveryFailedCallback(cb: RecoveryFailedCallback): void {
    this.onRecoveryFailed = cb;
  }

  /** Register callback invoked whenever a server reaches the `ready` state. */
  setServerReadyCallback(cb: ServerReadyCallback): void {
    this.onServerReady = cb;
  }

  /** Effective request timeout for a server: its own override, else the session default. */
  resolveRequestTimeoutMs(server: ManagedServer): number {
    return server.config.requestTimeoutMs ?? this.settings.requestTimeoutMs;
  }

  /**
   * Move a server to a new lifecycle state and record the transition.
   *
   * The transition is reported to the debug log (never to stderr while a UI is
   * active) so maintainers can see when a server started, became ready, or
   * was torn down.
   */
  private _setState(server: ManagedServer, next: ServerState, reason?: string): void {
    const from = server.state;
    if (from === next) return;
    const now = Date.now();
    const ms = server.stateSince !== undefined ? now - server.stateSince : undefined;
    server.state = next;
    server.stateSince = now;
    reportDiagnostic({
      level: "info",
      event: "server.state",
      server: server.name,
      message: `Server ${server.name} state ${from} -> ${next}`,
      fields: { from, to: next, ms, reason },
    });
  }

  createTransport(
    name: string,
    config: ServerConfig,
    cwd?: string,
    onAuthChallenge?: (challenge: CapturedAuthChallenge) => void,
  ): Transport {
    return createTransport(name, config, cwd, this.storageDir, { cwd, onAuthChallenge });
  }

  getPendingAuthChallenge(name: string): PendingAuthChallenge | undefined {
    return this.servers.get(name)?.pendingAuthChallenge;
  }

  clearPendingAuthChallenge(name: string): void {
    const server = this.servers.get(name);
    if (server) server.pendingAuthChallenge = undefined;
  }

  recordPendingAuthGrantedScope(name: string, scope: string | undefined): void {
    attachPendingGrantedScope(this.servers.get(name), scope);
  }

  getServer(name: string): ManagedServer | undefined {
    return this.servers.get(name);
  }

  getServerStatus(name: string): ManagedServer | undefined {
    return this.servers.get(name);
  }

  /** Retain an external auth failure only while the server remains stopped. */
  recordServerError(name: string, error: Error): void {
    const server = this.servers.get(name);
    if (server?.state === "stopped") server.lastError = error;
  }

  getAllServers(): ManagedServer[] {
    return Array.from(this.servers.values());
  }

  getReadyServers(): ManagedServer[] {
    return this.getAllServers().filter((s) => s.state === "ready");
  }

  private _updateServerCwd(server: ManagedServer, cwd: string): void {
    const prevCwd = server.cwd;
    server.cwd = cwd;
    if (prevCwd !== undefined && prevCwd !== cwd && server.state === "ready" && server.client) {
      void server.client.sendRootsListChanged().catch(() => {
        // WHY: Best-effort notification; some MCP servers ignore or do not support roots/list_changed.
      });
    }
  }

  /** Update workspace cwd for all managed servers and notify ready servers if cwd changed. */
  updateCwd(cwd: string): void {
    for (const server of this.servers.values()) {
      this._updateServerCwd(server, cwd);
    }
  }

  /** Status summary for /mcp command. */
  getStatusSummary(): string {
    const all = this.getAllServers();
    if (all.length === 0) return "pi-mcp: No servers configured (create ~/.pi/agent/mcp.json)";
    const lines = all.map((s) => {
      const icon = s.state === "ready" ? "✓" : s.state === "starting" ? "⟳" : "✗";
      const err = s.lastError ? ` — ${sanitizeLogText(s.lastError.message, 500)}` : "";
      return `  ${icon} ${sanitizeTerminalText(s.name)} (${s.state})${err}`;
    });
    const ready = all.filter((s) => s.state === "ready").length;
    return [`MCP: ${ready}/${all.length} servers ready`, ...lines].join("\n");
  }

  /** Reset OAuth credentials for a server, forcing re-authorization on next connect. */
  async resetServerAuth(name: string): Promise<void> {
    this.clearPendingAuthChallenge(name);
    await resetAuth(name, this.storageDir);
  }

  /** Get auth status for a server. */
  async getServerAuthStatus(name: string): Promise<{
    hasTokens: boolean;
    hasClientInfo: boolean;
    savedAt: string | undefined;
    scope: string | undefined;
  } | null> {
    const serverUrl = this.servers.get(name)?.config.url;
    return getAuthStatus(name, this.storageDir, serverUrl);
  }

  /**
    * Mark an OAuth server as requiring re-authorization when a mid-session
    * request (tools/list or tools/call) fails with 401/403 insufficient_scope.
    *
    * Returns the {@link AuthRequiredError} when a server that was already `ready`
    * lost its credentials mid-session, and `undefined` otherwise (unknown server,
    * non-OAuth server, or a server that is not `ready` — see below).
    *
    * Only a `ready` server is handled here. For any other state this is a no-op and
    * must NOT touch the server: a 401/403 during a connect attempt (`initialize` ok,
    * `tools/list` 401 while `starting`) arrives while that attempt owns the
    * lifecycle, and shutting the server down here would abort the attempt's own
    * signal. `classifyConnectFailure` then sees `aborted` first and reports
    * `AuthCancelledError` instead of `auth-required`, which suppresses the startup
    * auth prompt, the interactive authorization, and the recovery failure alike.
    * Left alone, the attempt's `_raiseAuthRequired` invalidates the tokens, records
    * the `AuthRequiredError`, and reports it exactly once.
    */
  async handleUnauthorizedServerError(name: string): Promise<AuthRequiredError | undefined> {
    const server = this.servers.get(name);
    if (!server || !server.config.auth || server.config.transport === "stdio") {
      return undefined;
    }
    if (server.state !== "ready") {
      // WHY: See the JSDoc above — an in-flight connect attempt reports its own 401.
      return undefined;
    }
    const authError = new AuthRequiredError(name);
    // WHY: Shut down immediately before async disk I/O so server.generation increments
    // synchronously and cancels any concurrent _recover() microtask queued by client.onerror.
    await this._shutdown(server);
    server.lastError = authError;
    await invalidateStoredTokens(name, this.storageDir, server.config.url, (scope) => {
      attachPendingGrantedScope(server, scope);
    });
    server.lastError = authError;
    return authError;
  }

  /** Get recent stderr output for a server. */
  getServerLogs(name: string): string {
    const server = this.servers.get(name);
    if (!server) return `No server named "${name}"`;
    if (server.stderrLog.length === 0) return `(no stderr output from ${name})`;
    return server.stderrLog.join("\n");
  }

  // ─── Lifecycle ──────────────────────────────────────────────────────────────

  /**
   * Start a server and connect to it.
   * cwd is passed to roots/list — the workspace root exposed to the MCP server.
   */
  async startServer(name: string, cwd: string): Promise<void> {
    const server = this.servers.get(name);
    if (!server) {
      throw new McpError(`Unknown server "${name}"`, name, "config");
    }
    this._updateServerCwd(server, cwd);
    if (server.attempt && !server.controller?.signal.aborted) return server.attempt;
    if (server.state === "ready") return;
    server.retryCount = 0;
    const controller = new AbortController();
    server.controller = controller;
    this._setState(server, "starting");
    const attempt = this._connect(server, cwd, controller.signal);
    server.attempt = attempt;
    try {
      await attempt;
    } finally {
      if (server.attempt === attempt) {
        server.attempt = undefined;
      }
      if (server.controller === controller && (server.state as ServerState) !== "ready") {
        server.controller = undefined;
      }
    }
  }

  /** Whether any server currently has a connect, background recovery, or HTTP 404 recovery in flight. */
  hasInFlightWork(): boolean {
    return Array.from(this.servers.values()).some(
      (server) => this._getInFlightWork(server) !== undefined,
    );
  }

  /** Observe only work already in progress. Never initiate a connection or request auth. */
  async waitForInFlight(
    serverNames: Iterable<string>,
    options: AttemptWaitOptions,
  ): Promise<void> {
    // Keep the original entries across awaits, even if a later session reuses a name.
    const servers = Array.from(serverNames, (name) => this.servers.get(name)).filter(
      (server): server is ManagedServer => server !== undefined,
    );
    await this.attemptWaits.wait(
      () => servers.flatMap((server) => this._getInFlightWork(server) ?? []),
      options,
    );
  }

  private _getInFlightWork(server: ManagedServer): Promise<void> | undefined {
    return this.httpSessions.getActiveRecovery(server) ?? server.recovery ?? server.attempt;
  }

  async stopServer(name: string): Promise<void> {
    const server = this.servers.get(name);
    if (!server) return;
    await this._shutdown(server);
  }

  async shutdownAll(): Promise<void> {
    await Promise.allSettled(
      Array.from(this.servers.values()).map((s) => this._shutdown(s)),
    );
  }

  /**
   * Recover a stateful Streamable HTTP server whose session expired (HTTP 404) while a
   * `tools/call` or `resources/*` request was in flight, coalescing concurrent 404s on the
   * same stale client into one reconnect and returning the fresh `ready` `Client`.
   *
   * Returns `undefined` when the error is not a stateful HTTP 404 or the server is no longer
   * running `staleClient` (e.g. explicitly stopped via `/mcp:stop` or `session_shutdown`),
   * so callers rethrow the original error without resurrecting a stopped server.
   */
  async recoverExpiredSession(
    name: string,
    staleClient: Client,
    error: unknown,
    options?: SessionExpiredRecoveryOptions,
  ): Promise<Client | undefined> {
    if (options?.signal?.aborted) {
      throw new AuthCancelledError(name);
    }
    const server = this.servers.get(name);
    if (!server) return undefined;
    return this.httpSessions.recover({
      server,
      staleClient,
      error,
      options,
      resolveTimeoutMs: () => this.resolveRequestTimeoutMs(server),
      shutdownForRecovery: () =>
        this._shutdown(server, { skipSessionDelete: true, deferClientClose: true }),
      startServer: (cwd) => this.startServer(server.name, cwd),
      onRecoveryFailure: (err) => this._reportBackgroundRecoveryFailure(server, err),
    });
  }

  /** Add or replace a stopped server entry in the manager. */
  setServer(name: string, serverConfig: ServerConfig): void {
    this.servers.set(name, {
      name,
      config: serverConfig,
      state: "stopped",
      client: null,
      childPid: null,
      retryCount: 0,
      lastError: null,
      stderrLog: [],
      healthCheckTimer: null,
      retryTimer: null,
      stateSince: Date.now(),
    });
  }

  /** Shut down and remove a server entry from the manager. */
  async removeServer(name: string): Promise<void> {
    const server = this.servers.get(name);
    if (!server) return;
    await this._shutdown(server);
    // WHY: _shutdown awaits child-process teardown, and the registration reconcile installs a
    // replacement right after removing the changed entry — it can land in that window. Deleting
    // by name alone would drop that live entry and orphan its stdio child, which nothing can
    // then terminate.
    if (this.servers.get(name) === server) {
      this.servers.delete(name);
    }
  }

  /**
   * Rebuild the server map from a new config.
   * Must only be called after shutdownAll() — old servers are discarded.
   * New servers that didn't exist before are added; servers removed from
   * config are dropped (their tools should already be deactivated).
   */
  rebuildServers(config: McpConfig): void {
    this.settings = config.settings;
    this.servers.clear();
    for (const [name, serverConfig] of Object.entries(config.mcpServers)) {
      this.setServer(name, serverConfig);
    }
  }

  /** Alias for rebuildServers when replacing configuration on session_start. */
  replaceConfig(config: McpConfig): void {
    this.rebuildServers(config);
  }

  // ─── Internal ───────────────────────────────────────────────────────────────

  private _appendStderr(server: ManagedServer, line: string): void {
    // WHY: this buffer is what `/mcp <name>` prints as "Recent output" and what
    // `getServerLogs` returns — text users paste into bug reports. A child server that echoes
    // its own key on stderr must not surface it there, so mask credentials exactly as the
    // debug log does. Redacting twice is a no-op.
    server.stderrLog.push(redactSecrets(line));
    if (server.stderrLog.length > STDERR_BUFFER_SIZE) {
      server.stderrLog.shift();
    }
  }

  private _createAndInstrumentTransport(
    server: ManagedServer,
    cwd: string,
    signal: AbortSignal,
  ): Transport {
    let transport: Transport;
    try {
      transport = this.createTransport(server.name, server.config, cwd, (challenge) => {
        // WHY: Ignore late-settling HTTP responses from a transport that was already shut down,
        // aborted, or replaced by a reconnect so they cannot pollute pendingAuthChallenge.
        applyPendingAuthChallenge(
          server,
          challenge,
          () => !signal.aborted && server.transport === transport,
        );
      });
    } catch (err) {
      this._setState(server, "stopped", "transport");
      server.lastError = err instanceof Error ? err : new Error(String(err));
      throw new McpError(
        `Failed to create transport: ${server.lastError.message}`,
        server.name,
        "connection",
        err,
      );
    }

    if (transport instanceof StdioClientTransport) {
      instrumentStdioTransport(transport, {
        onPid: (pid) => {
          server.childPid = pid;
        },
        onStderrLine: (rawLine) => {
          const clean = sanitizeStderrLine(rawLine);
          if (!clean) return;
          this._appendStderr(server, clean);
          reportDiagnostic({
            level: "info",
            event: "server.stderr",
            server: server.name,
            message: clean,
            // WHY: child-server stderr historically went to stderr; keep it
            // visible in headless runs, where there is no /mcp ring buffer UI.
            stderr: true,
          });
        },
      });
    }

    return transport;
  }

  private _createClient(
    server: ManagedServer,
    cwd: string,
    signal: AbortSignal,
  ): Client {
    return createMcpClient({
      serverName: server.name,
      // WHY: read `server.cwd` lazily: `updateCwd()` can move the workspace root while the
      // handshake is in flight, and roots/list must answer with the current one.
      getCwd: () => server.cwd ?? cwd,
      onToolsChanged: (client) => this._handleToolListChanged(server, client, signal),
      onResourcesChanged: (client) => this._handleResourceListChanged(server, client),
      onLogLine: (entry) => this._recordServerLog(server, entry),
    });
  }

  /**
   * Record one `notifications/message` entry from a server.
   *
   * WHY: server log messages historically went to stderr; keep them visible in headless runs,
   * where there is no /mcp ring buffer UI, and store the sanitized line for `/mcp <name>`.
   */
  private _recordServerLog(server: ManagedServer, entry: FormattedServerLog): void {
    reportDiagnostic({
      level: "info",
      event: "server.log",
      server: server.name,
      message: entry.formatted,
      fields: { logLevel: entry.safeLevel, logger: entry.safeLogger },
      stderr: true,
    });
    this._appendStderr(server, entry.formatted);
  }

  /**
   * Re-discover tools after a `notifications/tools/list_changed` from a ready server,
   * or coalesce notifications arriving during initial discovery (`state === "starting"`).
   *
   * Extracted from the notification handler so the handler registration stays a single
   * guarded call.
   */
  private async _handleToolListChanged(
    server: ManagedServer,
    client: Client,
    signal: AbortSignal,
  ): Promise<void> {
    const onToolRefresh = this.onToolRefresh;
    if (signal.aborted || !onToolRefresh || server.client !== client) {
      return;
    }
    if (server.state !== "ready") {
      // WHY: initial tools/list runs before the server transitions to "ready"; coalesce
      // notifications in that window so runInitialToolDiscovery re-fetches the updated catalog (#345).
      server.pendingToolRefresh ||= server.state === "starting";
      return;
    }
    try {
      const refreshTimeoutMs = this.resolveRequestTimeoutMs(server);
      await onToolRefresh(server.name, server.client, {
        requestTimeoutMs: refreshTimeoutMs,
        signal,
      });
    } catch (err) {
      const { kind, message } = describeError(err);
      // WHY: Two failures here are already accounted for and must not toast: a cancelled
      // refresh (/mcp:stop, session teardown) is expected, and a 401/403 was just reported
      // by handleUnauthorizedServerError as a re-authorization warning plus the footer hint
      // — a second "Failed to refresh tools" error would read as an unrelated problem.
      const alreadyReported =
        err instanceof AuthCancelledError ||
        signal.aborted ||
        server.lastError instanceof AuthRequiredError;
      reportDiagnostic({
        level: alreadyReported ? "info" : "error",
        event: "server.tools_refresh_failed",
        server: server.name,
        message: `Failed to refresh tools for ${server.name}: ${message}`,
        fields: { kind },
        notify: !alreadyReported,
      });
    }
  }

  /**
   * Invalidate a server's cached resource catalog after a
   * `notifications/resources/list_changed`.
   *
   * Only the current client of a ready server may invalidate: a notification from a
   * superseded client (reconnect race) or from a server that is being torn down must not
   * touch the cache the live connection owns.
   */
  private _handleResourceListChanged(server: ManagedServer, client: Client): void {
    if (server.state !== "ready" || server.client !== client) return;
    this.onResourceListChanged?.(server.name);
  }

  private _consumePendingToolRefresh(server: ManagedServer): boolean {
    const pending = server.pendingToolRefresh === true;
    server.pendingToolRefresh = false;
    return pending;
  }

  private _markServerReady(server: ManagedServer): void {
    this._setState(server, "ready");
    server.retryCount = 0;
    server.lastError = null;
    server.pendingAuthChallenge = undefined;
    // WHY: Once the replacement client is ready, the recovery that created it has succeeded;
    // clearing server.recovery before onServerReady/startServer return ensures an immediate
    // stream error on the new client is never suppressed by the unwinding previous recovery.
    server.recovery = undefined;
    // WHY: Fire only after the server is observably ready with a cleared lastError, so a
    // listener that repaints session state never sees a half-transitioned server.
    this.onServerReady?.(server.name);
  }

  private async _handshakeAndDiscover(params: HandshakeParams): Promise<void> {
    const { server, client, transport, timeoutMs, signal, currentCwd, onToolsDiscovered } = params;
    await connectClientWithTimeout({
      client,
      transport,
      timeoutMs,
      signal,
      serverName: server.name,
    });
    if (transport instanceof StdioClientTransport && !server.childPid) {
      server.childPid = transport.pid;
    }
    // Readiness includes tool discovery, not just the MCP handshake.
    await runInitialToolDiscovery({
      serverName: server.name,
      signal,
      runRefresh: () =>
        this.onToolRefresh?.(server.name, client, { requestTimeoutMs: timeoutMs, signal }),
      consumePending: () => this._consumePendingToolRefresh(server),
      onPassComplete: onToolsDiscovered,
      onSettled: () => this._markServerReady(server),
    });
    if (server.cwd && server.cwd !== currentCwd) {
      void client.sendRootsListChanged().catch(() => {
        // WHY: Best-effort notification if cwd was updated while handshake was in flight.
      });
    }
  }

  private _startHealthCheck(
    server: ManagedServer,
    timeoutMs: number,
    signal: AbortSignal,
    cwd: string,
  ): void {
    server.healthCheckTimer = startHealthCheck({
      serverName: server.name,
      intervalMs: server.config.healthCheckIntervalMs ?? 0,
      timeoutMs,
      signal,
      getClient: () => server.client,
      isReady: () => server.state === "ready",
      // WHY: Ping failure triggers background recovery if the server is still ready.
      // The ping error is intentionally not kept on lastError because _recover() →
      // _shutdown() synchronously resets lastError during teardown before any reader
      // observes it; if reconnection fails, _recover() records the failure there.
      onPingFailure: (err) => {
        void this._recover(server, server.cwd ?? cwd, {
          skipSessionDelete: isStreamableHttpSessionExpiredError(err, server.transport),
        });
      },
    });
  }

  // WHY: SSEClientTransport and StreamableHTTPClientTransport report unexpected
  // stream drops via transport.onerror (forwarded to client.onerror) rather than
  // transport.onclose. Crucially, StreamableHTTPClientTransport.send() invokes
  // this.onerror(error) synchronously BEFORE `throw error` rejects the send()
  // promise; deferring _recover() via setImmediate lets Protocol.request() and
  // ToolBridge.execute() observe the original transport/401 error (and run
  // handleUnauthorizedServerError if applicable) before client.close() rejects
  // pending requests with "Connection closed".
  private _clearRecovery(server: ManagedServer, target: Promise<void>): void {
    if (server.recovery === target) {
      server.recovery = undefined;
    }
  }

  private async _runScheduledRecovery(params: {
    server: ManagedServer;
    errorGeneration: number;
    client: Client;
    signal: AbortSignal;
    cwd: string;
    shutdownOptions?: ShutdownOptions | undefined;
    getTracked: () => Promise<void>;
  }): Promise<void> {
    const { server, errorGeneration, client, signal, cwd, shutdownOptions, getTracked } = params;
    await nextTurn();
    if (
      (server.generation ?? 0) !== errorGeneration ||
      server.state !== "ready" ||
      signal.aborted ||
      server.client !== client
    ) {
      return;
    }
    const restarting = this._restart(server, server.cwd ?? cwd, shutdownOptions);
    // WHY: _restart()'s synchronous _shutdown() clears server.recovery; restore the same
    // scheduled promise identity so callers waiting since before nextTurn() share
    // AttemptWaits expiry with callers arriving during teardown or reconnect.
    server.recovery = getTracked();
    await restarting;
  }

  private _scheduleErrorRecovery(
    server: ManagedServer,
    client: Client,
    signal: AbortSignal,
    cwd: string,
    shutdownOptions?: ShutdownOptions,
  ): void {
    // WHY: Multiple stream errors on the same tick (e.g. concurrent POST + GET failure)
    // must not schedule duplicate recoveries or overwrite the tracked recovery promise.
    if (server.recovery !== undefined) return;
    const errorGeneration = server.generation ?? 0;
    let scheduled!: Promise<void>;
    scheduled = this._runScheduledRecovery({
      server,
      errorGeneration,
      client,
      signal,
      cwd,
      shutdownOptions,
      getTracked: () => scheduled,
    }).finally(() => {
      // WHY: Clear even when the guard above bails out (e.g. superseded by abort or
      // HTTP 404 recovery), so a settled promise never lingers and shadows later attempts.
      this._clearRecovery(server, scheduled);
    });
    server.recovery = scheduled;
  }

  private _handleClientError(
    server: ManagedServer,
    client: Client,
    signal: AbortSignal,
    cwd: string,
    err: unknown,
  ): void {
    if (server.state !== "ready" || signal.aborted || server.client !== client) {
      return;
    }
    const action = classifyClientError(server.config.transport, err);
    if (action.kind === "ignore") {
      this._reportIgnoredClientError(server, client, signal, action, err);
      return;
    }
    const plan = planClientErrorRecovery({
      serverName: server.name,
      actionEvent: action.event,
      actionReason: action.reason,
      formattedError: formatClientErrorMessage(err),
      err,
      transport: server.transport,
    });
    // WHY: deferred recovery — see the note on _scheduleErrorRecovery. For a stateful HTTP 404,
    // an in-flight tool/resource caller will usually claim single-flight recovery on the next
    // microtask and bump server.generation (cancelling this fallback); if the 404 came from a
    // notification or ping, the deferred _recover() still restores the session without sending
    // a redundant HTTP DELETE for the already-expired session.
    reportDiagnostic({
      level: plan.level,
      event: plan.event,
      server: server.name,
      message: plan.message,
      fields: { transport: action.transport },
    });
    this._scheduleErrorRecovery(server, client, signal, cwd, {
      skipSessionDelete: plan.skipSessionDelete,
    });
  }

  /**
   * Log the one ignorable client error that is worth a line: a server notification whose
   * handler threw (`notifications/progress` with malformed parameters, typically), or record
   * a stdio stdout JSON-RPC parse failure in `stderrLog` and diagnostics.
   */
  private _reportIgnoredClientError(
    server: ManagedServer,
    client: Client,
    signal: AbortSignal,
    action: Extract<ClientErrorAction, { kind: "ignore" }>,
    err: unknown,
  ): void {
    if (action.diagnostic !== "server.notification_error") {
      this._recordStdioStdoutError(server, client, signal, err);
      return;
    }
    reportDiagnostic({
      level: "info",
      event: "server.notification_error",
      server: server.name,
      message: formatClientErrorMessage(err),
      fields: { transport: server.config.transport },
    });
  }

  /**
   * Record a stdio `client.onerror` that is a JSON-RPC parse failure: non-JSON text or
   * non-JSON-RPC JSON the child wrote to stdout, which the SDK skips after reporting it.
   * Guarded against stale/aborted clients, capped per connection attempt, terminal-sanitized,
   * and secret-redacted by `_appendStderr` and `reportDiagnostic`.
   */
  private _recordStdioStdoutError(
    server: ManagedServer,
    client: Client,
    signal: AbortSignal,
    err: unknown,
  ): void {
    const plan = planStdioStdoutParseError({
      serverName: server.name,
      transport: server.config.transport,
      error: err,
      recordedCount: server.stdoutParseErrorCount,
      aborted: signal.aborted,
      isCurrentClient: server.client === client,
    });
    if (!plan) return;
    server.stdoutParseErrorCount = plan.nextCount;
    this._appendStderr(server, plan.stderrLine);
    reportDiagnostic({
      level: "warn",
      event: "server.stdout_parse_error",
      server: server.name,
      message: plan.diagnosticMessage,
      fields: plan.fields,
    });
  }

  private _wireDisconnectRecovery(
    server: ManagedServer,
    client: Client,
    signal: AbortSignal,
    cwd: string,
  ): void {
    // Unexpected transport close (e.g. the server subprocess crashes
    // mid-session). Without this the state would stay "ready" and tools
    // would remain active against a dead server. Deliberate closes abort
    // the signal first, so they are ignored here.
    client.onclose = () => {
      if (signal.aborted || server.client !== client) return;
      reportDiagnostic({
        level: "warn",
        event: "server.disconnected",
        server: server.name,
        message: `Server ${server.name} closed unexpectedly, reconnecting`,
        fields: { transport: server.config.transport },
      });
      void this._recover(server, server.cwd ?? cwd);
    };

    client.onerror = (err) => {
      this._handleClientError(server, client, signal, cwd, err);
    };
  }

  private async _cleanupFailedConnect(
    context: Pick<ConnectFailureContext, "server" | "client" | "transport" | "discoveredTools" | "err">,
  ): Promise<void> {
    const { server, client, transport, discoveredTools, err } = context;
    if (discoveredTools && server.client === client) {
      // WHY: Pass 0 of multi-pass initial discovery already registered and activated tools on
      // ToolBridge; if a coalesced follow-up pass fails (or schedules a retry), deactivate them
      // immediately so they never remain active against the closed client (#345).
      this.onServerStopped?.(server.name);
    }
    const ownedTransport = server.transport === transport ? transport : undefined;
    if (ownedTransport) {
      // WHY: Claim the transport synchronously before awaiting DELETE so a racing _shutdown()
      // cannot send a duplicate HTTP DELETE for the same session.
      server.transport = undefined;
    }
    const pid = resolveTransportPid(server.childPid, transport);
    server.childPid = null;
    await terminateFailedConnectSession(ownedTransport, err);
    await Promise.allSettled([
      client.close(),
      terminateStdioTree(pid, transport),
    ]);
    // WHY: Secondary safety check to guarantee PID termination even if transport.close()
    // or child process exit raced during the initial Promise.allSettled.
    await ensurePidTerminated(pid);
    if (server.client === client) {
      server.client = null;
      server.transport = undefined;
      server.pendingToolRefresh = false;
    }
  }

  private async _waitRetry(
    server: ManagedServer,
    signal: AbortSignal,
    delayMs: number,
  ): Promise<void> {
    await new Promise<void>((resolve) => {
      if (signal.aborted) {
        resolve();
        return;
      }
      const onAbort = () => {
        if (server.retryTimer) {
          clearTimeout(server.retryTimer);
          server.retryTimer = null;
        }
        resolve();
      };
      const timer = setTimeout(() => {
        signal.removeEventListener("abort", onAbort);
        server.retryTimer = null;
        resolve();
      }, delayMs);
      server.retryTimer = timer;
      signal.addEventListener("abort", onAbort, { once: true });
    });
  }

  private async _connect(
    server: ManagedServer,
    cwd: string,
    signal: AbortSignal,
    corruptStateRecovered = false,
  ): Promise<void> {
    server.lastError = null;
    server.pendingToolRefresh = false;
    server.stdoutParseErrorCount = 0;
    const currentCwd = server.cwd ?? cwd;
    server.cwd = currentCwd;
    const timeoutMs = this.resolveRequestTimeoutMs(server);
    // Note: retryCount is NOT reset here — it's only reset after successful connect.
    // This ensures the retry limit is respected across reconnection attempts.
    // It IS reset when startServer() is called explicitly (e.g. /mcp:start)
    // via the caller having already set retryCount = 0 before calling _connect.

    const transport = this._createAndInstrumentTransport(server, currentCwd, signal);
    server.transport = transport;

    const client = this._createClient(server, cwd, signal);
    this.httpSessions.trackClient(client, transport);
    server.client = client;
    // WHY: stdio JSON-RPC parse errors (non-JSON text written to the child's stdout) surface
    // through client.onerror, which is only wired after the handshake. Attach a recorder now
    // so they reach stderrLog and the debug log; _wireDisconnectRecovery replaces it on success.
    client.onerror = (err) => {
      this._recordStdioStdoutError(server, client, signal, err);
    };

    let discoveredTools = false;
    try {
      await this._handshakeAndDiscover({
        server,
        client,
        transport,
        timeoutMs,
        signal,
        currentCwd,
        onToolsDiscovered: () => {
          discoveredTools = true;
        },
      });
      this._startHealthCheck(server, timeoutMs, signal, cwd);
      this._wireDisconnectRecovery(server, client, signal, cwd);
    } catch (err) {
      await this._handleConnectFailure({
        server,
        client,
        transport,
        cwd,
        signal,
        corruptStateRecovered,
        discoveredTools,
        err,
      });
    }
  }

  private async _handleConnectFailure(context: ConnectFailureContext): Promise<void> {
    const { server, signal, corruptStateRecovered, err } = context;
    await this._cleanupFailedConnect(context);

    const action = classifyConnectFailure({
      error: err,
      aborted: signal.aborted,
      corruptStateRecovered,
      hasAuth: Boolean(server.config.auth),
      transport: server.config.transport,
      retryCount: server.retryCount,
      maxRetries: this.settings.maxRetries,
      serverName: server.name,
    });

    this._reportConnectFailure(server, action.kind, err);
    return this._applyConnectFailureAction(context, action);
  }

  private _reportConnectFailure(
    server: ManagedServer,
    outcome: ConnectFailureAction["kind"],
    err: unknown,
  ): void {
    const { kind: errorKind, message: errorMessage } = describeError(err);
    reportDiagnostic({
      level: outcome === "cancelled" ? "info" : "warn",
      event: "server.connect_failure",
      server: server.name,
      message: `Connection attempt for ${server.name} failed: ${errorMessage}`,
      fields: { outcome, kind: errorKind, attempt: server.retryCount },
    });
  }

  private async _applyConnectFailureAction(
    context: ConnectFailureContext,
    action: ConnectFailureAction,
  ): Promise<void> {
    const { server, cwd, signal, corruptStateRecovered, err } = context;
    const error = err instanceof Error ? err : new Error(String(err));
    switch (action.kind) {
      case "cancelled":
        throw err instanceof AuthCancelledError ? err : new AuthCancelledError(server.name);
      case "retry-corrupt-state":
        return this._retryCorruptState(server, cwd, signal, err);
      case "auth-required":
        return this._raiseAuthRequired(server, err, action.invalidateTokens);
      case "fail":
        server.lastError = action.error;
        this._setState(server, "stopped", "failed");
        throw action.error;
      case "give-up":
        server.lastError = error;
        this._setState(server, "stopped", "give-up");
        throw action.error;
      case "retry":
        server.lastError = error;
        return this._scheduleReconnect(server, cwd, signal, corruptStateRecovered, action.delayMs);
    }
  }

  private _retryCorruptState(
    server: ManagedServer,
    cwd: string,
    signal: AbortSignal,
    err: unknown,
  ): Promise<void> {
    const { kind: errorKind, message: errorMessage } = describeError(err);
    reportDiagnostic({
      level: "warn",
      event: "oauth.state_corrupt",
      server: server.name,
      message: errorMessage,
      fields: { kind: errorKind },
    });
    if (signal.aborted) throw new AuthCancelledError(server.name);
    return this._connect(server, server.cwd ?? cwd, signal, true);
  }

  private async _raiseAuthRequired(
    server: ManagedServer,
    err: unknown,
    invalidateTokens: boolean,
  ): Promise<never> {
    server.lastError = err instanceof Error ? err : new Error(String(err));
    if (invalidateTokens) {
      await invalidateStoredTokens(server.name, this.storageDir, server.config.url, (scope) => {
        attachPendingGrantedScope(server, scope);
      });
    }
    const authError = err instanceof AuthRequiredError ? err : new AuthRequiredError(server.name);
    server.lastError = authError;
    this._setState(server, "stopped", "auth-required");
    throw authError;
  }

  private async _scheduleReconnect(
    server: ManagedServer,
    cwd: string,
    signal: AbortSignal,
    corruptStateRecovered: boolean,
    delayMs: number,
  ): Promise<void> {
    server.retryCount++;
    reportDiagnostic({
      level: "warn",
      event: "server.retry",
      server: server.name,
      message: `Retrying ${server.name} in ${delayMs}ms (attempt ${server.retryCount})`,
      fields: { attempt: server.retryCount, delayMs },
    });
    await this._waitRetry(server, signal, delayMs);
    if (signal.aborted) throw new AuthCancelledError(server.name);
    return this._connect(server, server.cwd ?? cwd, signal, corruptStateRecovered);
  }

  private _reportBackgroundRecoveryFailure(server: ManagedServer, err: unknown): void {
    if (err instanceof AuthCancelledError) return;
    const error = err instanceof Error ? err : new Error(String(err));
    server.lastError = error;
    const { kind, message } = describeError(err);
    reportDiagnostic({
      level: "error",
      event: "server.recovery_failed",
      server: server.name,
      message: `Background recovery failed for ${server.name}: ${message}`,
      fields: { kind },
    });
    this.onRecoveryFailed?.(server.name, error);
  }

  /** Tear down a server that died or stopped responding, then reconnect. */
  private async _recover(
    server: ManagedServer,
    cwd: string,
    shutdownOptions?: ShutdownOptions,
  ): Promise<void> {
    const recovery = this._restart(server, cwd, shutdownOptions);
    server.recovery = recovery;
    try {
      await recovery;
    } finally {
      this._clearRecovery(server, recovery);
    }
  }

  private async _restart(
    server: ManagedServer,
    cwd: string,
    shutdownOptions?: ShutdownOptions,
  ): Promise<void> {
    const recoveryGeneration = (server.generation ?? 0) + 1;
    await this._shutdown(server, shutdownOptions);
    // Preserve the microtask handoff so an external stop can supersede this recovery.
    await Promise.resolve();
    if (server.generation !== recoveryGeneration) return;
    try {
      await this.startServer(server.name, cwd);
    } catch (err) {
      this._reportBackgroundRecoveryFailure(server, err);
    }
  }

  private async _teardownShutdownHandles(
    client: Client | null,
    transport: Transport | undefined,
    pid: number | null,
    deferredStaleClient: Client | undefined,
    options?: ShutdownOptions,
  ): Promise<void> {
    const httpCloses = await prepareHttpShutdownCloses({
      client,
      deferredStaleClient,
      transport,
      skipSessionDelete: options?.skipSessionDelete,
      deferClientClose: options?.deferClientClose,
    });
    await Promise.allSettled([
      ...httpCloses,
      terminateStdioTree(pid, transport),
    ]);
    await ensurePidTerminated(pid);
  }

  private async _shutdown(server: ManagedServer, options?: ShutdownOptions): Promise<void> {
    server.controller?.abort();
    server.controller = undefined;
    server.attempt = undefined;
    server.recovery = undefined;
    server.generation = (server.generation ?? 0) + 1;

    if (server.retryTimer) {
      clearTimeout(server.retryTimer);
      server.retryTimer = null;
    }
    if (server.healthCheckTimer) {
      clearInterval(server.healthCheckTimer);
      server.healthCheckTimer = null;
    }

    this._setState(server, "stopped", "shutdown");
    server.lastError = null;
    server.pendingToolRefresh = false;
    this.onServerStopped?.(server.name);
    const client = server.client;
    const deferredStaleClient = options?.deferClientClose
      ? undefined
      : this.httpSessions.getDeferredStaleClient(server);
    // WHY: shared with _cleanupFailedConnect so a PID only visible through the transport
    // (childPid already cleared, `_process` gone after close) is still terminated.
    const pid = resolveTransportPid(server.childPid, server.transport);
    const transport = server.transport;
    server.client = null;
    server.transport = undefined;
    server.childPid = null;

    await this._teardownShutdownHandles(client, transport, pid, deferredStaleClient, options);
  }
}

