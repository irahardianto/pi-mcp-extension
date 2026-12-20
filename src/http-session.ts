/**
 * Stateful Streamable HTTP session-expiry classification, single-flight recovery
 * coordination, bounded recovery wait, and best-effort session termination (`HTTP DELETE`).
 *
 * Per MCP 2025-03-26 Streamable HTTP Session Management, a stateful server assigns an
 * `Mcp-Session-Id` header and answers HTTP 404 when that session expires (TTL, server
 * restart, rolling deploy, or scale-to-zero). Because session lookup fails before
 * JSON-RPC dispatch, replaying the rejected request once on a fresh session is safe
 * even for non-idempotent tools — strictly when the transport had a non-empty `sessionId`.
 */

import type { Client } from "@modelcontextprotocol/sdk/client/index.js";
import {
  StreamableHTTPClientTransport,
  StreamableHTTPError,
} from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import type { Transport } from "@modelcontextprotocol/sdk/shared/transport.js";
import { ErrorCode, McpError as SdkMcpError } from "@modelcontextprotocol/sdk/types.js";
import { AuthCancelledError } from "./errors.js";

/** Maximum time shutdown waits for the advisory Streamable HTTP `DELETE` request. */
export const HTTP_SESSION_DELETE_TIMEOUT_MS = 1_000;

/** The SDK's optional standalone-SSE GET probe error text (not an expired POST session). */
const POST_ONLY_SSE_PROBE = /Failed to open SSE stream:/i;

/** Injectable timer surface so unit tests can drive deadlines deterministically. */
export interface SessionTimerDeps {
  setTimeout: typeof setTimeout;
  clearTimeout: typeof clearTimeout;
}

/** Per-caller abort and deadline options when awaiting a shared session recovery. */
export interface SessionExpiredRecoveryOptions {
  signal?: AbortSignal | undefined;
  timeoutMs?: number | undefined;
}

/**
 * Callback invoked by `ToolBridge` / `ResourceBridge` when a request fails and may need
 * single-flight stateful Streamable HTTP 404 recovery.
 *
 * Returns the fresh `ready` `Client` when the error was a recoverable stateful HTTP 404,
 * or `undefined` when the caller should rethrow the original error unchanged.
 */
export type SessionExpiredHandler = (
  serverName: string,
  staleClient: Client,
  error: unknown,
  options?: SessionExpiredRecoveryOptions,
) => Promise<Client | undefined>;

export interface AwaitSessionRecoveryOptions {
  signal?: AbortSignal | undefined;
  timeoutMs: number;
  serverName: string;
}

/** Minimal server-state view needed by {@link HttpSessionTracker}. */
export interface SessionRecoveryTarget {
  name: string;
  state: "stopped" | "starting" | "ready";
  client: Client | null;
  generation?: number | undefined;
  cwd?: string | undefined;
}

/** Dependencies for one single-flight expired-session recovery attempt. */
export interface RecoverHttpSessionDeps {
  server: SessionRecoveryTarget;
  staleClient: Client;
  error: unknown;
  options?: SessionExpiredRecoveryOptions | undefined;
  resolveTimeoutMs: () => number;
  shutdownForRecovery: () => Promise<void>;
  startServer: (cwd: string) => Promise<void>;
  onRecoveryFailure: (err: unknown) => void;
}

interface ActiveSessionRecovery {
  staleClient: Client;
  promise: Promise<Client>;
}

type SessionRecoveryLookup =
  | { kind: "ready"; client: Client }
  | { kind: "pending"; promise: Promise<Client> }
  | null;

function hasStatefulHttpSession(transport: Transport | undefined): boolean {
  return transport instanceof StreamableHTTPClientTransport && Boolean(transport.sessionId);
}

function isHttp404PostError(err: unknown): boolean {
  return (
    err instanceof StreamableHTTPError &&
    err.code === 404 &&
    !POST_ONLY_SSE_PROBE.test(err.message)
  );
}

/**
 * Whether `err` is an HTTP 404 session-expired rejection on a stateful Streamable HTTP
 * transport.
 *
 * WHY: Requiring `transport instanceof StreamableHTTPClientTransport` AND a non-empty
 * `transport.sessionId` guarantees a stateless HTTP 404 is never retried. Excluding
 * `Failed to open SSE stream:` avoids misclassifying a POST-only server's optional GET
 * probe answering 404.
 */
export function isStreamableHttpSessionExpiredError(
  err: unknown,
  transport: Transport | undefined,
): boolean {
  return hasStatefulHttpSession(transport) && isHttp404PostError(err);
}

/**
 * Wait for a shared expired-session recovery without letting one caller hang past its own
 * abort signal or request timeout.
 *
 * Aborting `signal` ends only this caller's wait (`AuthCancelledError`) and never cancels
 * the shared recovery promise, which concurrent callers may also be awaiting.
 */
export async function awaitSessionRecovery<T>(
  recovery: Promise<T>,
  options: AwaitSessionRecoveryOptions,
  deps?: Partial<SessionTimerDeps> | undefined,
): Promise<T> {
  const { signal, timeoutMs, serverName } = options;
  if (signal?.aborted) {
    throw new AuthCancelledError(serverName);
  }
  const setTimer = deps?.setTimeout ?? setTimeout;
  const clearTimer = deps?.clearTimeout ?? clearTimeout;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let onAbort: (() => void) | undefined;
  try {
    return await Promise.race([
      recovery,
      new Promise<never>((_resolve, reject) => {
        timer = setTimer(
          () =>
            reject(
              new SdkMcpError(ErrorCode.RequestTimeout, "Request timed out", {
                timeout: timeoutMs,
              }),
            ),
          timeoutMs,
        );
        if (signal) {
          onAbort = () => reject(new AuthCancelledError(serverName));
          signal.addEventListener("abort", onAbort, { once: true });
        }
      }),
    ]);
  } finally {
    if (timer !== undefined) clearTimer(timer);
    if (onAbort) signal?.removeEventListener("abort", onAbort);
  }
}

function isReplacementReady(
  server: SessionRecoveryTarget,
  expectedGeneration: number,
  staleClient: Client,
): Client | null {
  if (server.generation !== expectedGeneration || server.state !== "ready") {
    return null;
  }
  return server.client && server.client !== staleClient ? server.client : null;
}

/**
 * Tracks client→transport identity and coordinates single-flight stateful Streamable HTTP
 * 404 session recovery per server without resurrecting explicitly stopped servers.
 */
export class HttpSessionTracker {
  private readonly clientTransports = new WeakMap<Client, Transport>();
  private readonly replacedClients = new WeakMap<Client, Client>();
  private readonly activeRecoveries = new WeakMap<SessionRecoveryTarget, ActiveSessionRecovery>();

  /** Associate a newly created `Client` with its underlying `Transport`. */
  trackClient(client: Client, transport: Transport): void {
    this.clientTransports.set(client, transport);
  }

  /** Return the stale client awaiting deferred close for `server`, if recovery is in flight. */
  getDeferredStaleClient(server: SessionRecoveryTarget): Client | undefined {
    return this.activeRecoveries.get(server)?.staleClient;
  }

  /**
   * Coalesce concurrent HTTP 404s for `deps.staleClient` into one fresh session initialization
   * and wait for it up to the caller's abort signal or request timeout.
   */
  async recover(deps: RecoverHttpSessionDeps): Promise<Client | undefined> {
    const { server, staleClient, error, options } = deps;
    if (options?.signal?.aborted) {
      throw new AuthCancelledError(server.name);
    }
    const transport = this.clientTransports.get(staleClient);
    const lookup = isStreamableHttpSessionExpiredError(error, transport)
      ? this._getOrStart(deps)
      : null;
    if (!lookup) return undefined;
    if (lookup.kind === "ready") return lookup.client;
    return awaitSessionRecovery(lookup.promise, {
      signal: options?.signal,
      timeoutMs: options?.timeoutMs ?? deps.resolveTimeoutMs(),
      serverName: server.name,
    });
  }

  private _getOrStart(deps: RecoverHttpSessionDeps): SessionRecoveryLookup {
    const { server, staleClient } = deps;
    const active = this.activeRecoveries.get(server);
    if (active?.staleClient === staleClient) {
      return { kind: "pending", promise: active.promise };
    }
    const replaced = this.replacedClients.get(staleClient);
    if (replaced && server.state === "ready" && server.client === replaced) {
      return { kind: "ready", client: replaced };
    }
    // WHY: Only recover when staleClient is still the active ready client. If /mcp:stop,
    // session_shutdown, or another recovery already stopped or replaced it, never resurrect.
    if (server.state !== "ready" || server.client !== staleClient) {
      return null;
    }
    const promise = this._runRecovery(deps);
    this.activeRecoveries.set(server, { staleClient, promise });
    return { kind: "pending", promise };
  }

  private _runRecovery(deps: RecoverHttpSessionDeps): Promise<Client> {
    const { server, staleClient } = deps;
    const expectedGeneration = (server.generation ?? 0) + 1;
    const cwd = server.cwd ?? process.cwd();
    const promise = (async (): Promise<Client> => {
      try {
        await deps.shutdownForRecovery();
        if (server.generation !== expectedGeneration) {
          throw new AuthCancelledError(server.name);
        }
        await deps.startServer(server.cwd ?? cwd);
        const nextClient = isReplacementReady(server, expectedGeneration, staleClient);
        if (!nextClient) {
          throw new AuthCancelledError(server.name);
        }
        this.replacedClients.set(staleClient, nextClient);
        return nextClient;
      } catch (err) {
        deps.onRecoveryFailure(err);
        throw err;
      } finally {
        if (this.activeRecoveries.get(server)?.staleClient === staleClient) {
          this.activeRecoveries.delete(server);
        }
        await staleClient.close().catch(() => {
          // WHY: Best-effort close of the already-expired HTTP client after recovery settles.
        });
      }
    })();
    promise.catch(() => {
      // WHY: Callers may abort or time out before the shared recovery settles; its failure
      // is already reported by onRecoveryFailure and must never go unhandled.
    });
    return promise;
  }
}

/**
 * Send a best-effort MCP Streamable HTTP session termination (`HTTP DELETE`), bounded to
 * {@link HTTP_SESSION_DELETE_TIMEOUT_MS}.
 *
 * WHY: `@modelcontextprotocol/sdk`'s `StreamableHTTPClientTransport.close()` does not send
 * `DELETE`, and `terminateSession()` has no built-in timeout. Bounding the wait ensures a
 * stalled or unreachable endpoint cannot block shutdown; the caller's `client.close()`
 * afterwards aborts the transport's internal `AbortController` to cancel any hung fetch.
 */
export async function terminateHttpSession(
  transport: Transport | undefined,
  deps?: Partial<SessionTimerDeps> | undefined,
): Promise<void> {
  if (!hasStatefulHttpSession(transport)) {
    return;
  }
  const httpTransport = transport as StreamableHTTPClientTransport;
  const setTimer = deps?.setTimeout ?? setTimeout;
  const clearTimer = deps?.clearTimeout ?? clearTimeout;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const termination = httpTransport.terminateSession();
  termination.catch(() => {
    // WHY: Best-effort HTTP DELETE during teardown; client.close() aborts any hung request
    // after the timeout wins the race, so a late rejection must never become unhandled.
  });
  try {
    await Promise.race([
      termination,
      new Promise<void>((resolve) => {
        timer = setTimer(resolve, HTTP_SESSION_DELETE_TIMEOUT_MS);
      }),
    ]);
  } catch {
    // WHY: Best-effort teardown; an expired, unsupported, or unreachable session must not
    // prevent client.close() from running.
  } finally {
    if (timer !== undefined) clearTimer(timer);
  }
}

/** Release a newly established HTTP session when post-initialize startup (e.g. tools/list) fails. */
export async function terminateFailedConnectSession(
  transport: Transport | undefined,
  err: unknown,
): Promise<void> {
  if (!isStreamableHttpSessionExpiredError(err, transport)) {
    await terminateHttpSession(transport);
  }
}

export interface HttpShutdownHandles {
  client: Client | null;
  deferredStaleClient: Client | undefined;
  transport: Transport | undefined;
  skipSessionDelete?: boolean | undefined;
  deferClientClose?: boolean | undefined;
}

/**
 * Tear down HTTP session handles during `ServerManager._shutdown()`:
 * sends a bounded `DELETE` unless skipped for an already-404 session, then returns
 * the client close promises to settle alongside stdio process-tree cleanup.
 */
export async function prepareHttpShutdownCloses(
  handles: HttpShutdownHandles,
): Promise<Array<Promise<void>>> {
  const { client, deferredStaleClient, transport, skipSessionDelete, deferClientClose } = handles;
  if (!skipSessionDelete) {
    await terminateHttpSession(transport);
  }
  const closes: Array<Promise<void>> = [];
  if (!deferClientClose && client) {
    closes.push(client.close());
  }
  if (deferredStaleClient && deferredStaleClient !== client) {
    closes.push(deferredStaleClient.close());
  }
  return closes;
}

/** Diagnostic and shutdown plan for a recoverable `client.onerror` event. */
export interface ClientErrorRecoveryPlan {
  level: "info" | "warn";
  event: string;
  message: string;
  skipSessionDelete: boolean;
}

/**
 * Distinguish a stateful Streamable HTTP 404 session expiry from other recoverable
 * stream errors so `ServerManager._handleClientError` logs it as info and skips the
 * redundant `HTTP DELETE` during fallback recovery.
 */
export function planClientErrorRecovery(params: {
  serverName: string;
  actionEvent: string;
  actionReason: string;
  formattedError: string;
  err: unknown;
  transport: Transport | undefined;
}): ClientErrorRecoveryPlan {
  if (isStreamableHttpSessionExpiredError(params.err, params.transport)) {
    return {
      level: "info",
      event: "server.session_expired",
      message: `Server ${params.serverName} HTTP session expired (404), recovering`,
      skipSessionDelete: true,
    };
  }
  return {
    level: "warn",
    event: params.actionEvent,
    message: `Server ${params.serverName} ${params.actionReason}: ${params.formattedError}`,
    skipSessionDelete: false,
  };
}
