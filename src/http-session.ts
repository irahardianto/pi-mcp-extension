/** Stateful Streamable HTTP request replay and best-effort session termination. */
import type { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport, StreamableHTTPError } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { DEFAULT_REQUEST_TIMEOUT_MSEC } from "@modelcontextprotocol/sdk/shared/protocol.js";
import type { Transport } from "@modelcontextprotocol/sdk/shared/transport.js";
import { ErrorCode, McpError } from "@modelcontextprotocol/sdk/types.js";

const rawRequests = new WeakMap<Client, Client["request"]>();

interface SessionRequestDeps {
  getClient: () => Client | null;
  reconnect: () => Promise<void>;
}

function isExpiredSession(err: unknown, transport: StreamableHTTPClientTransport): boolean {
  return err instanceof StreamableHTTPError && err.code === 404 && Boolean(transport.sessionId);
}

/** Wait for the shared restart, but never past this caller's abort or request timeout; the caller checks the abort after. */
async function awaitRecovery(recovery: Promise<void>, signal: AbortSignal | undefined, timeoutMs: number): Promise<void> {
  signal?.throwIfAborted();
  let timer: ReturnType<typeof setTimeout> | undefined;
  let onAbort: (() => void) | undefined;
  try {
    await Promise.race([
      recovery,
      new Promise<void>((resolve, reject) => {
        timer = setTimeout(
          () => reject(new McpError(ErrorCode.RequestTimeout, "Request timed out", { timeout: timeoutMs })),
          timeoutMs,
        );
        // WHY: The caller rethrows the abort reason itself with signal.throwIfAborted().
        onAbort = resolve;
        signal?.addEventListener("abort", onAbort, { once: true });
      }),
    ]);
  } finally {
    clearTimeout(timer);
    if (onAbort) signal?.removeEventListener("abort", onAbort);
  }
}

/** Install after initialization; only an explicit HTTP 404 with a session permits replay. */
export function instrumentSessionRequests(client: Client, transport: Transport, deps: SessionRequestDeps): void {
  if (!(transport instanceof StreamableHTTPClientTransport)) return;
  const request = client.request.bind(client);
  rawRequests.set(client, request);
  let recovery: Promise<void> | undefined;
  client.request = async (message, schema, options) => {
    const current = deps.getClient();
    // WHY: Pi tool closures may retain the first client after a session replacement.
    if (current && current !== client) return current.request(message, schema, options);
    try {
      return await request(message, schema, options);
    } catch (err) {
      // WHY: A request in flight when the expired client closes fails with "Connection closed"
      // and is not replayed: the server may already have accepted it.
      if (!isExpiredSession(err, transport)) throw err;
      // WHY: The restart is shared by concurrent callers; one caller's abort must not cancel it.
      recovery ??= deps.reconnect();
      await awaitRecovery(recovery, options?.signal, options?.timeout ?? DEFAULT_REQUEST_TIMEOUT_MSEC);
      options?.signal?.throwIfAborted();
      const next = deps.getClient();
      if (!next) throw err;
      // WHY: Bypass the replacement's replay wrapper so a second 404 cannot loop.
      const retry = rawRequests.get(next) ?? next.request.bind(next);
      return retry(message, schema, options);
    }
  };
}

interface SessionRestart {
  server: { generation?: number };
  shutdown: () => Promise<void>;
  start: () => Promise<void>;
  cancelled: () => Error;
}

/** Shut down the expired session, then start fresh unless a stop raced the shutdown. */
export async function restartExpiredSession({ server, shutdown, start, cancelled }: SessionRestart): Promise<void> {
  const generation = (server.generation ?? 0) + 1;
  await shutdown();
  if (server.generation !== generation) throw cancelled();
  await start();
}

/** DELETE is advisory; closing the transport afterwards aborts a stalled SDK fetch. */
export async function terminateHttpSession(
  transport: Transport | undefined,
  deps = { setTimeout, clearTimeout },
): Promise<void> {
  if (!(transport instanceof StreamableHTTPClientTransport) || !transport.sessionId) return;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      transport.terminateSession(),
      new Promise<void>((resolve) => { timer = deps.setTimeout(resolve, 1000); }),
    ]);
  } catch {
    // WHY: Best-effort teardown; an expired/unreachable session must not prevent close.
  } finally {
    deps.clearTimeout(timer);
  }
}
