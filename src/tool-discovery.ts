/**
 * Paginated tools/list discovery for pi-mcp.
 *
 * Owns cursor-based pagination loop, max-page guard diagnostics, cooperative
 * abort handling, and connect/refresh discovery error classification for MCP
 * tools/list requests.
 */

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { ListToolsResultSchema, type ListToolsResult } from "@modelcontextprotocol/sdk/types.js";
import { isCancellationError, isOAuthUnauthorizedError, isSdkTimeoutError } from "./connect-policy.js";
import { AuthCancelledError, McpError } from "./errors.js";
import { reportDiagnostic } from "./debug-log.js";

// ─── Tool Listing ─────────────────────────────────────────────────────────────

export interface McpToolDefinition {
  name: string;
  description?: string;
  inputSchema: Record<string, unknown>;
  outputSchema?: Record<string, unknown>;
  annotations?: {
    readOnlyHint?: boolean;
    destructiveHint?: boolean;
    idempotentHint?: boolean;
    openWorldHint?: boolean;
    title?: string;
  };
}

/** Upper bound on tools/list pages, so a malfunctioning server cannot page us forever. */
const MAX_PAGES = 100;

/** Report the max-page guard tripping, then let the caller stop paginating. */
function reportPaginationLimit(serverName: string, pageCount: number): void {
  reportDiagnostic({
    level: "warn",
    event: "tools.pagination_limit",
    server: serverName,
    message: `tools/list pagination for ${serverName} exceeded ${MAX_PAGES} pages, stopping. The server may be malfunctioning.`,
    fields: { pages: pageCount },
    notify: true,
  });
}

/**
 * Race a tools/list request against an abort signal.
 * Abort wins as {@link AuthCancelledError}; the in-flight request is left to
 * settle on its own (its rejection is suppressed).
 */
async function raceWithAbort(
  callPromise: Promise<ListToolsResult>,
  signal: AbortSignal,
  serverName: string,
): Promise<ListToolsResult> {
  callPromise.catch(() => {
    // WHY: Suppress unhandled rejection if in-flight listTools rejects after abort wins the race.
  });
  let onAbort: (() => void) | undefined;
  const abortPromise = new Promise<never>((_resolve, reject) => {
    if (signal.aborted) {
      reject(new AuthCancelledError(serverName));
      return;
    }
    onAbort = () => reject(new AuthCancelledError(serverName));
    signal.addEventListener("abort", onAbort, { once: true });
  });
  try {
    return await Promise.race([callPromise, abortPromise]);
  } finally {
    if (onAbort) {
      signal.removeEventListener("abort", onAbort);
    }
  }
}

/**
 * Request one tools/list page: use the SDK's typed `listTools()` helper when the
 * client provides it, and fall back to a raw JSON-RPC request otherwise.
 */
function fetchToolsPage(
  client: Client,
  cursor: string | undefined,
  requestTimeoutMs: number,
  signal: AbortSignal | undefined,
): Promise<ListToolsResult> {
  const requestOptions = {
    timeout: requestTimeoutMs,
    ...(signal ? { signal } : {}),
  };
  if (typeof client.listTools === "function") {
    return client.listTools(cursor ? { cursor } : undefined, requestOptions);
  }
  return client.request(
    { method: "tools/list", params: cursor ? { cursor } : {} },
    ListToolsResultSchema,
    requestOptions,
  );
}

/** Fetch one page, cooperating with `signal` when the caller passed one. */
function fetchToolsPageAbortable(
  client: Client,
  cursor: string | undefined,
  requestTimeoutMs: number,
  signal: AbortSignal | undefined,
  serverName: string,
): Promise<ListToolsResult> {
  const page = fetchToolsPage(client, cursor, requestTimeoutMs, signal);
  if (!signal) return page;
  return raceWithAbort(page, signal, serverName);
}

/**
 * Fetch all tools from a server using cursor-based pagination.
 * The MCP spec mandates clients follow nextCursor until exhausted.
 * Includes a max-page guard to prevent infinite loops from broken servers.
 */
export async function listAllTools(
  client: Client,
  requestTimeoutMs: number,
  signal?: AbortSignal,
  serverName = "<unknown>",
): Promise<McpToolDefinition[]> {
  const tools: McpToolDefinition[] = [];
  const seenCursors = new Set<string>();
  let cursor: string | undefined;
  let pageCount = 0;

  do {
    if (signal?.aborted) {
      throw new AuthCancelledError(serverName);
    }
    if (pageCount >= MAX_PAGES) {
      reportPaginationLimit(serverName, pageCount);
      break;
    }

    const result = await fetchToolsPageAbortable(
      client,
      cursor,
      requestTimeoutMs,
      signal,
      serverName,
    );
    tools.push(...(result.tools as McpToolDefinition[]));
    cursor = result.nextCursor;
    if (cursor && seenCursors.has(cursor)) {
      throw new McpError("tools/list pagination cursor repeated; server may be malfunctioning", serverName, "protocol");
    }
    if (cursor) seenCursors.add(cursor);
    pageCount++;
  } while (cursor);

  return tools;
}

export interface DiscoverServerToolsOptions {
  client: Client;
  serverName: string;
  requestTimeoutMs: number;
  signal?: AbortSignal | undefined;
  onAuthError?: ((serverName: string, error: unknown) => Promise<void> | void) | undefined;
}

async function rethrowToolDiscoveryError(
  err: unknown,
  options: Pick<DiscoverServerToolsOptions, "serverName" | "signal" | "onAuthError">,
): Promise<never> {
  const { serverName, signal, onAuthError } = options;
  if (isCancellationError(err, signal)) {
    throw err instanceof AuthCancelledError ? err : new AuthCancelledError(serverName);
  }
  if (isOAuthUnauthorizedError(err)) {
    await onAuthError?.(serverName, err);
  }
  // WHY: an SDK request timeout is retryable — `classifyConnectFailure` fast-fails on
  // "protocol", so mislabelling it would skip `maxRetries` and report a discovery
  // timeout as a protocol violation (#209).
  const code = isSdkTimeoutError(err) ? "timeout" : "protocol";
  throw new McpError(
    `Failed to list tools from ${serverName}: ${err instanceof Error ? err.message : String(err)}`,
    serverName,
    code,
    err,
  );
}

/**
 * Discover a server's tools, normalizing aborts into {@link AuthCancelledError},
 * SDK request timeouts into `McpError("timeout")`, and every other failure into
 * `McpError("protocol")`.
 */
export async function discoverServerTools(
  options: DiscoverServerToolsOptions,
): Promise<McpToolDefinition[]> {
  const { client, serverName, requestTimeoutMs, signal } = options;
  try {
    return await listAllTools(client, requestTimeoutMs, signal, serverName);
  } catch (err) {
    return await rethrowToolDiscoveryError(err, options);
  }
}

/** Read MCP initialize-handshake `instructions` when the SDK client exposes `getInstructions()`. */
export function readClientInstructions(client: Client): string | undefined {
  return typeof client.getInstructions === "function" ? client.getInstructions() : undefined;
}

/** Upper bound on initial `tools/list` passes when `notifications/tools/list_changed` arrives during startup (#345). */
export const MAX_STARTUP_TOOL_REFRESHES = 5;

export interface RunInitialToolDiscoveryOptions {
  serverName: string;
  signal: AbortSignal;
  /** Perform one refresh pass; returning `undefined` means no refresh callback is registered. */
  runRefresh: () => Promise<void> | undefined;
  /** Read and atomically clear the server's `pendingToolRefresh` flag. */
  consumePending: () => boolean;
  /**
   * Invoked after each refresh pass resolves cleanly, before checking whether a coalesced
   * notification requires another pass. Lets callers track that tools were registered if a
   * later pass fails (#345).
   */
  onPassComplete?: () => void;
  /**
   * Invoked synchronously once initial discovery finishes with no pending refresh
   * (or hits the pass limit), closing any microtask gap before transitioning to `"ready"`.
   */
  onSettled?: () => void;
}

/**
 * Run initial `tools/list` discovery during startup, repeating while
 * `notifications/tools/list_changed` arrived mid-discovery.
 * Bounded so a server emitting `list_changed` on every `tools/list` cannot livelock connect (#345).
 */
export async function runInitialToolDiscovery(options: RunInitialToolDiscoveryOptions): Promise<void> {
  const { serverName, signal, runRefresh, consumePending, onPassComplete, onSettled } = options;
  const settle = (): void => {
    onSettled?.();
    if (signal.aborted) throw new AuthCancelledError(serverName);
  };
  for (let pass = 0; pass < MAX_STARTUP_TOOL_REFRESHES; pass++) {
    if (signal.aborted) throw new AuthCancelledError(serverName);
    consumePending();
    const pending = runRefresh();
    if (!pending) {
      settle();
      return;
    }
    await pending;
    if (signal.aborted) throw new AuthCancelledError(serverName);
    onPassComplete?.();
    if (!consumePending()) {
      settle();
      return;
    }
  }
  reportDiagnostic({
    level: "warn",
    event: "server.startup_tools_refresh_limit",
    server: serverName,
    message: `Initial tool discovery for ${serverName} reached the ${MAX_STARTUP_TOOL_REFRESHES}-pass refresh limit while notifications/tools/list_changed kept arriving`,
    fields: { maxPasses: MAX_STARTUP_TOOL_REFRESHES },
  });
  settle();
}

