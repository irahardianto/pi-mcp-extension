/**
 * Single-flight OAuth 401 refresh coordinator for HTTP MCP transports.
 *
 * Serializes concurrent HTTP 401 responses carrying an expired Bearer token
 * (such as Streamable HTTP's unawaited `GET /mcp` SSE probe racing with
 * `POST /mcp`, parallel `POST` tool calls, or overlapping transports sharing
 * the same OAuth state file) so at most one `POST /token` refresh executes for
 * a single-use rotating refresh token and every waiter retries once with the
 * rotated access token without tripping the SDK's `_hasCompletedAuthFlow`
 * circuit breaker.
 */

import {
  auth,
  extractWWWAuthenticateParams,
  UnauthorizedError,
  type OAuthClientProvider,
} from "@modelcontextprotocol/sdk/client/auth.js";
import { canonicalServerUrl } from "./oauth-policy.js";

export interface OAuthRefreshAttempt {
  readonly baseToken: string;
  readonly promise: Promise<string | undefined>;
}

export interface OAuthRefreshCoordinator {
  get(key: string): OAuthRefreshAttempt | undefined;
  set(key: string, attempt: OAuthRefreshAttempt): void;
  delete(key: string, attempt: OAuthRefreshAttempt): void;
}

export interface OAuthRefreshFetchOptions {
  serverUrl: string;
  authProvider: OAuthClientProvider;
  /** Resource fetch wrapped by this interceptor (e.g. challenge-capture fetch). */
  baseFetch?: typeof fetch | undefined;
  /**
   * Inner fetch passed to SDK `auth()` for discovery and `/token` requests so
   * refresh traffic never re-enters this 401 wrapper.
   */
  authFetch?: typeof fetch | undefined;
  /** Optional shared coordinator across transports sharing the same OAuth state. */
  coordinator?: OAuthRefreshCoordinator | undefined;
  /** Key within `coordinator` (defaults to canonical `serverUrl`). */
  coordinatorKey?: string | undefined;
  /**
   * When true, a failed refresh on an HTTP `GET` request returns the original
   * `401` response instead of throwing so `EventSource` closes with `code: 401`
   * and `SSEClientTransport._authThenStart()` rejects cleanly with `AuthRequiredError`.
   */
  return401OnGetFailure?: boolean | undefined;
  /** Override for SDK `auth()` (for deterministic tests). */
  runAuth?: typeof auth | undefined;
}

export function createOAuthRefreshCoordinator(): OAuthRefreshCoordinator {
  const inFlight = new Map<string, OAuthRefreshAttempt>();
  return {
    get: (key) => inFlight.get(key),
    set: (key, attempt) => {
      inFlight.set(key, attempt);
    },
    delete: (key, attempt) => {
      if (inFlight.get(key) === attempt) {
        inFlight.delete(key);
      }
    },
  };
}

function parseServerOrigin(canonicalUrl: string): string | undefined {
  try {
    return new URL(canonicalUrl).origin;
  } catch {
    // WHY: Malformed serverUrl cannot verify same-origin binding for Bearer token retries.
    return undefined;
  }
}

function extractRequestUrl(input: Parameters<typeof fetch>[0]): string {
  if (typeof input === "string") return input;
  if (input instanceof URL) return input.href;
  return input.url;
}

function isSameOriginRequest(input: Parameters<typeof fetch>[0], expectedOrigin: string): boolean {
  try {
    return new URL(extractRequestUrl(input)).origin === expectedOrigin;
  } catch {
    // WHY: Malformed or relative request URLs cannot verify origin binding.
    return false;
  }
}

function extractRequestMethod(
  input: Parameters<typeof fetch>[0],
  init?: RequestInit,
): string {
  if (init?.method) return init.method.toUpperCase();
  if (typeof Request !== "undefined" && input instanceof Request) {
    return input.method.toUpperCase();
  }
  return "GET";
}

function extractBearerToken(
  input: Parameters<typeof fetch>[0],
  init?: RequestInit,
): string | undefined {
  const headerSource =
    init?.headers ??
    (typeof Request !== "undefined" && input instanceof Request ? input.headers : undefined);
  if (!headerSource) return undefined;
  const authHeader = new Headers(headerSource).get("authorization");
  if (!authHeader) return undefined;
  const match = /^Bearer\s+(.+)$/i.exec(authHeader.trim());
  return match?.[1]?.trim() || undefined;
}

function isReplayableRequest(
  input: Parameters<typeof fetch>[0],
  init?: RequestInit,
): boolean {
  if (typeof Request !== "undefined" && input instanceof Request && input.body !== null) {
    return false;
  }
  return init?.body == null || typeof init.body === "string";
}

function extractRequestSignal(
  input: Parameters<typeof fetch>[0],
  init?: RequestInit,
): AbortSignal | null | undefined {
  if (init?.signal !== undefined) return init.signal;
  if (typeof Request !== "undefined" && input instanceof Request) return input.signal;
  return undefined;
}

function toAbortError(signal: AbortSignal): unknown {
  return signal.reason ?? new DOMException("The operation was aborted.", "AbortError");
}

function awaitWithAbort<T>(
  promise: Promise<T>,
  signal: AbortSignal | null | undefined,
): Promise<T> {
  if (!signal) return promise;
  if (signal.aborted) return Promise.reject(toAbortError(signal));
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(toAbortError(signal));
    signal.addEventListener("abort", onAbort, { once: true });
    promise.then(
      (value) => {
        signal.removeEventListener("abort", onAbort);
        resolve(value);
      },
      (err: unknown) => {
        signal.removeEventListener("abort", onAbort);
        reject(err);
      },
    );
  });
}

async function cancelResponseBody(response: Response): Promise<void> {
  await response.body?.cancel().catch(() => {
    // WHY: Discarding a 401 response body before retry or error propagation is best-effort.
  });
}

function buildRetriedRequest(
  input: Parameters<typeof fetch>[0],
  init: RequestInit | undefined,
  accessToken: string,
): { input: Parameters<typeof fetch>[0]; init: RequestInit | undefined } {
  const headerSource =
    init?.headers ??
    (typeof Request !== "undefined" && input instanceof Request ? input.headers : undefined);
  const headers = new Headers(headerSource);
  headers.set("Authorization", `Bearer ${accessToken}`);
  if (typeof Request !== "undefined" && input instanceof Request) {
    return { input: new Request(input, { ...init, headers }), init: undefined };
  }
  return { input, init: { ...init, headers } };
}

interface RefreshExecutionParams {
  sentBearer: string;
  serverUrl: string;
  response: Response;
  authProvider: OAuthClientProvider;
  authFetch: typeof fetch;
  runAuth: typeof auth;
}

async function performSingleRefresh(params: RefreshExecutionParams): Promise<string | undefined> {
  const { sentBearer, serverUrl, response, authProvider, authFetch, runAuth } = params;
  const current = await authProvider.tokens();
  if (current?.access_token && current.access_token !== sentBearer) {
    return current.access_token;
  }
  if (!current?.refresh_token) {
    return undefined;
  }
  const { resourceMetadataUrl, scope } = extractWWWAuthenticateParams(response);
  const result = await runAuth(authProvider, {
    serverUrl,
    ...(resourceMetadataUrl ? { resourceMetadataUrl } : {}),
    ...(scope ? { scope } : {}),
    fetchFn: authFetch,
  });
  return result === "AUTHORIZED" ? (await authProvider.tokens())?.access_token : undefined;
}

interface CoordinatedRefreshParams {
  sentBearer: string;
  response: Response;
  signal: AbortSignal | null | undefined;
  coordinator: OAuthRefreshCoordinator;
  coordinatorKey: string;
  authProvider: OAuthClientProvider;
  startRefresh: (sentBearer: string, response: Response) => Promise<string | undefined>;
}

type ExistingAttemptOutcome =
  | { kind: "done"; token: string | undefined }
  | { kind: "retry-next-round" };

async function joinExistingAttempt(
  existing: OAuthRefreshAttempt,
  sentBearer: string,
  signal: AbortSignal | null | undefined,
  authProvider: OAuthClientProvider,
): Promise<ExistingAttemptOutcome> {
  let awaited: string | undefined;
  try {
    awaited = await awaitWithAbort(existing.promise, signal);
  } catch (err) {
    // WHY: Propagate our own abort or a failure for our exact Bearer generation.
    // If an older token generation's refresh failed, loop once so this caller can
    // inspect disk or refresh its own token generation instead.
    if (signal?.aborted || existing.baseToken === sentBearer) {
      throw err;
    }
    return { kind: "retry-next-round" };
  }
  if (awaited && awaited !== sentBearer) {
    // WHY: Read through this transport's own provider so `_lastReadTokens` tracks
    // the rotated token's granted scope for any subsequent 403 step-up challenge,
    // while falling back to `awaited` if the writer only cached rotated tokens in memory.
    const providerToken = (await authProvider.tokens())?.access_token;
    return {
      kind: "done",
      token: providerToken && providerToken !== sentBearer ? providerToken : awaited,
    };
  }
  return existing.baseToken === sentBearer
    ? { kind: "done", token: awaited }
    : { kind: "retry-next-round" };
}

async function resolveRefreshedAccessToken(
  params: CoordinatedRefreshParams,
): Promise<string | undefined> {
  const { sentBearer, response, signal, coordinator, coordinatorKey, authProvider, startRefresh } =
    params;
  for (let round = 0; round < 2; round++) {
    const existing = coordinator.get(coordinatorKey);
    if (!existing) {
      const attempt: OAuthRefreshAttempt = {
        baseToken: sentBearer,
        promise: startRefresh(sentBearer, response),
      };
      coordinator.set(coordinatorKey, attempt);
      const clear = () => coordinator.delete(coordinatorKey, attempt);
      // WHY: Attach cleanup via `.then(clear, clear)` rather than `.finally(clear)`
      // so a rejected refresh does not create an unawaited rejecting derived promise.
      void attempt.promise.then(clear, clear);
      return awaitWithAbort(attempt.promise, signal);
    }
    const outcome = await joinExistingAttempt(existing, sentBearer, signal, authProvider);
    if (outcome.kind === "done") {
      return outcome.token;
    }
  }
  const latest = (await authProvider.tokens())?.access_token;
  return latest && latest !== sentBearer ? latest : undefined;
}

interface InterceptCandidate {
  method: string;
  sentBearer: string;
}

function matchInterceptCandidate(
  input: Parameters<typeof fetch>[0],
  init: RequestInit | undefined,
  expectedOrigin: string,
): InterceptCandidate | undefined {
  if (!isSameOriginRequest(input, expectedOrigin)) return undefined;
  const method = extractRequestMethod(input, init);
  // WHY: Session teardown DELETE is bounded to a short timeout and must never
  // kick off an OAuth refresh round-trip on a 401 response.
  if (method === "DELETE" || !isReplayableRequest(input, init)) return undefined;
  const sentBearer = extractBearerToken(input, init);
  return sentBearer ? { method, sentBearer } : undefined;
}

interface HandleUnauthorizedParams {
  input: Parameters<typeof fetch>[0];
  init: RequestInit | undefined;
  response: Response;
  candidate: InterceptCandidate;
  baseFetch: typeof fetch;
  coordinator: OAuthRefreshCoordinator;
  coordinatorKey: string;
  authProvider: OAuthClientProvider;
  return401OnGetFailure: boolean;
  startRefresh: (sentBearer: string, response: Response) => Promise<string | undefined>;
}

async function handleUnauthorizedResponse(params: HandleUnauthorizedParams): Promise<Response> {
  const {
    input,
    init,
    response,
    candidate,
    baseFetch,
    coordinator,
    coordinatorKey,
    authProvider,
    return401OnGetFailure,
    startRefresh,
  } = params;
  const signal = extractRequestSignal(input, init);
  let nextToken: string | undefined;
  try {
    nextToken = await resolveRefreshedAccessToken({
      sentBearer: candidate.sentBearer,
      response,
      signal,
      coordinator,
      coordinatorKey,
      authProvider,
      startRefresh,
    });
  } catch (err) {
    if (return401OnGetFailure && candidate.method === "GET" && !signal?.aborted) {
      return response;
    }
    await cancelResponseBody(response);
    throw err;
  }
  if (!nextToken) return response;
  await cancelResponseBody(response);
  const retried = buildRetriedRequest(input, init, nextToken);
  const retriedResponse = await baseFetch(retried.input, retried.init);
  if (retriedResponse.status === 401) {
    // WHY: We already refreshed (or adopted a rotated token) and retried this request once.
    // Returning HTTP 401 to the SDK transport would trigger the SDK's own `auth()` retry
    // (a 3x refresh storm on Streamable HTTP POST, and an infinite loop on Streamable HTTP
    // `_startOrAuthSse` GET and SSE GET/POST which lack `_hasCompletedAuthFlow` guards).
    await cancelResponseBody(retriedResponse);
    throw new UnauthorizedError("Server returned 401 after OAuth token refresh");
  }
  return retriedResponse;
}

/**
 * Wrap a resource `fetch` implementation so concurrent HTTP `401` responses
 * carrying a `Bearer` token share a single silent OAuth refresh and retry once
 * with the rotated access token.
 */
export function createOAuthRefreshFetch(options: OAuthRefreshFetchOptions): typeof fetch {
  const baseFetch = options.baseFetch ?? fetch;
  const canonicalUrl = canonicalServerUrl(options.serverUrl);
  const expectedOrigin = parseServerOrigin(canonicalUrl);
  if (!expectedOrigin) return baseFetch;

  const authFetch = options.authFetch ?? fetch;
  const coordinator = options.coordinator ?? createOAuthRefreshCoordinator();
  const coordinatorKey = options.coordinatorKey ?? canonicalUrl;
  const return401OnGetFailure = options.return401OnGetFailure === true;
  const runAuth = options.runAuth ?? auth;

  const startRefresh = (sentBearer: string, response: Response) =>
    performSingleRefresh({
      sentBearer,
      serverUrl: options.serverUrl,
      response,
      authProvider: options.authProvider,
      authFetch,
      runAuth,
    });

  return async (input, init) => {
    const response = await baseFetch(input, init);
    const candidate =
      response.status === 401 ? matchInterceptCandidate(input, init, expectedOrigin) : undefined;
    if (!candidate) return response;
    return handleUnauthorizedResponse({
      input,
      init,
      response,
      candidate,
      baseFetch,
      coordinator,
      coordinatorKey,
      authProvider: options.authProvider,
      return401OnGetFailure,
      startRefresh,
    });
  };
}
