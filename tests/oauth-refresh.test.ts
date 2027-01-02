/**
 * Deterministic tests for concurrent OAuth 401 refresh serialization and
 * McpOAuthProvider same-process / cross-process token rotation safety.
 */

import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { UnauthorizedError, type OAuthClientProvider } from "@modelcontextprotocol/sdk/client/auth.js";
import type { OAuthTokens } from "@modelcontextprotocol/sdk/shared/auth.js";
import { createTransport } from "../src/transport-factory.js";
import { ServerManager } from "../src/server-manager.js";
import { AuthRequiredError, McpOAuthProvider } from "../src/oauth-provider.js";
import { decideLockedTokenInvalidation } from "../src/oauth-policy.js";
import { isOAuthUnauthorizedError } from "../src/connect-policy.js";
import {
  createOAuthRefreshCoordinator,
  createOAuthRefreshFetch,
} from "../src/oauth-refresh.js";
import { getAuthStatus } from "../src/oauth-status.js";
import { acquireAuthLock, statePath } from "../src/auth-lock.js";
import type { ServerConfig } from "../src/config.js";
import type { CapturedAuthChallenge } from "../src/auth-challenge.js";
import { loadState, type StoredTokens } from "../src/oauth-state-store.js";

interface Deferred<T = void> {
  promise: Promise<T>;
  resolve: (value: T | PromiseLike<T>) => void;
  reject: (err: unknown) => void;
}

function createDeferred<T = void>(): Deferred<T> {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (err: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function readBody(req: IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    let body = "";
    req.setEncoding("utf8");
    req.on("data", (chunk: string) => {
      body += chunk;
    });
    req.on("end", () => resolve(body));
    req.on("error", reject);
  });
}

interface RotatingRefreshServerOptions {
  transport: "streamable-http" | "sse";
  /** Optional hook called on each POST /token refresh_token request before responding. */
  onRefreshRequest?: (attemptNumber: number, refreshToken: string) => Promise<void> | void;
  /** Optional hook called on each valid POST /mcp (or /messages) tools/call before responding. */
  onToolCall?: (toolName: string, bearer: string) => Promise<void> | void;
  /** Optional hook called before sending 401 for an unauthorized Streamable HTTP POST. */
  onUnauthorizedPost?: (body: string, bearer: string | undefined) => Promise<void> | void;
  /** Optional hook called on GET /mcp (Streamable HTTP SSE probe) before checking auth. */
  onStreamableGet?: () => Promise<void> | void;
  /** Optional hook called on each GET /sse with its Bearer token, before checking auth. */
  onSseGet?: (bearer: string | undefined) => void;
  /** When true, /token refresh responses omit `scope` (RFC 6749 §6). */
  refreshOmitsScope?: boolean;
  /** When true, all refresh_token requests return 400 invalid_grant. */
  revokeAllRefreshTokens?: boolean;
  /** When set, POST /token returns this HTTP error status (e.g. 500) without invalidating tokens. */
  failRefreshWithStatus?: number;
  /** Optional OAuth error code for failRefreshWithStatus (default: "server_error"). */
  failRefreshErrorCode?: string;
  /** When true, resource requests return 401 even for freshly refreshed access tokens. */
  rejectAllAccessTokens?: boolean;
  /** When true, Streamable HTTP GET /mcp returns 401 even for freshly refreshed access tokens. */
  rejectStreamableGet?: boolean;
}

async function startRotatingRefreshServer(opts: RotatingRefreshServerOptions) {
  let base = "";
  let tokenSeq = 1;
  let closing = false;
  let rejectAllAccessTokens = opts.rejectAllAccessTokens === true;
  const validAccessTokens = new Map<string, string>();
  const validRefreshTokens = new Map<string, string>();
  const refreshTokensReceived: string[] = [];
  const requestCounts = { get: 0, post: 0 };
  const sseClients = new Set<ServerResponse>();
  const customHeadersSeen: Array<string | undefined> = [];
  const isResponseClosed = (res: ServerResponse): boolean =>
    res.destroyed || res.writableEnded || !res.socket || res.socket.destroyed;

  validAccessTokens.set("tok-1", "read admin");
  validRefreshTokens.set("rt-1", "read admin");

  const server = createServer((req, res) => {
    void (async () => {
      const url = new URL(req.url ?? "/", base || "http://127.0.0.1");
      const { pathname } = url;

      if (
        req.method === "GET" &&
        (pathname === "/.well-known/oauth-protected-resource" ||
          pathname === "/.well-known/oauth-protected-resource/mcp" ||
          pathname === "/.well-known/oauth-protected-resource/sse")
      ) {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            resource: opts.transport === "sse" ? `${base}/sse` : `${base}/mcp`,
            authorization_servers: [base],
            scopes_supported: ["read"],
          }),
        );
        return;
      }

      if (
        req.method === "GET" &&
        (pathname === "/.well-known/oauth-authorization-server" ||
          pathname === "/.well-known/openid-configuration")
      ) {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            issuer: base,
            authorization_endpoint: `${base}/authorize`,
            token_endpoint: `${base}/token`,
            registration_endpoint: `${base}/register`,
            response_types_supported: ["code"],
            grant_types_supported: ["authorization_code", "refresh_token"],
            token_endpoint_auth_methods_supported: ["none"],
            code_challenge_methods_supported: ["S256"],
          }),
        );
        return;
      }

      if (req.method === "POST" && pathname === "/token") {
        customHeadersSeen.push(
          typeof req.headers["x-tenant-id"] === "string" ? req.headers["x-tenant-id"] : undefined,
        );
        const params = new URLSearchParams(await readBody(req));
        const rt = params.get("refresh_token") ?? "";
        refreshTokensReceived.push(rt);
        await opts.onRefreshRequest?.(refreshTokensReceived.length, rt);
        if (closing || isResponseClosed(res)) return;

        if (opts.failRefreshWithStatus !== undefined) {
          res.writeHead(opts.failRefreshWithStatus, { "content-type": "application/json" });
          res.end(
            JSON.stringify({
              error: opts.failRefreshErrorCode ?? "server_error",
              error_description: "upstream failure",
            }),
          );
          return;
        }
        const scope = validRefreshTokens.get(rt);
        if (opts.revokeAllRefreshTokens || scope === undefined) {
          res.writeHead(400, { "content-type": "application/json" });
          res.end(JSON.stringify({ error: "invalid_grant" }));
          return;
        }
        // Single-use refresh token rotation
        validRefreshTokens.delete(rt);
        const nextAccess = `tok-${++tokenSeq}`;
        const nextRefresh = `rt-${tokenSeq}`;
        validAccessTokens.set(nextAccess, scope);
        validRefreshTokens.set(nextRefresh, scope);
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            access_token: nextAccess,
            token_type: "Bearer",
            expires_in: 3600,
            refresh_token: nextRefresh,
            ...(!opts.refreshOmitsScope ? { scope } : {}),
          }),
        );
        return;
      }

      if (opts.transport === "streamable-http" && pathname === "/mcp" && req.method === "GET") {
        await opts.onStreamableGet?.();
      }

      const authHeader = req.headers.authorization;
      const bearer = authHeader?.startsWith("Bearer ")
        ? authHeader.slice("Bearer ".length).trim()
        : undefined;
      const isValidToken = Boolean(bearer && validAccessTokens.has(bearer));

      const send401 = () => {
        res.writeHead(401, {
          "WWW-Authenticate": `Bearer resource_metadata="${base}/.well-known/oauth-protected-resource", scope="read"`,
          "content-type": "text/plain",
        });
        res.end("Unauthorized");
      };

      const dispatchJsonRpc = async (msg: {
        id?: unknown;
        method?: string;
        params?: { name?: string };
      }) => {
        if (msg.method === "initialize") {
          return {
            status: 200,
            result: {
              protocolVersion: "2025-03-26",
              capabilities: { tools: {} },
              serverInfo: { name: "refresh-srv", version: "1.0.0" },
            },
          };
        }
        if (msg.method === "notifications/initialized") {
          return { status: 202 };
        }
        if (msg.method === "tools/list") {
          return {
            status: 200,
            result: {
              tools: [
                {
                  name: "echo",
                  description: "Echo tool",
                  inputSchema: { type: "object", properties: {} },
                },
              ],
            },
          };
        }
        if (msg.method === "tools/call") {
          const toolName = msg.params?.name ?? "echo";
          await opts.onToolCall?.(toolName, bearer ?? "");
          return {
            status: 200,
            result: { content: [{ type: "text", text: `${toolName}:${bearer}` }] },
          };
        }
        return { status: 200, result: {} };
      };

      if (opts.transport === "streamable-http" && pathname === "/mcp") {
        if (req.method === "GET") requestCounts.get += 1;
        if (req.method === "POST") requestCounts.post += 1;
        const rejectGet = req.method === "GET" && opts.rejectStreamableGet === true;
        if (!isValidToken || rejectAllAccessTokens || rejectGet) {
          if (req.method === "POST" && opts.onUnauthorizedPost) {
            const raw = await readBody(req);
            await opts.onUnauthorizedPost(raw, bearer);
          }
          send401();
          return;
        }
        if (req.method === "GET") {
          res.writeHead(405, { Allow: "POST" });
          res.end();
          return;
        }
        if (req.method === "DELETE") {
          res.writeHead(200);
          res.end();
          return;
        }
        if (req.method === "POST") {
          const msg = JSON.parse(await readBody(req)) as {
            id?: unknown;
            method?: string;
            params?: { name?: string };
          };
          const handled = await dispatchJsonRpc(msg);
          if (handled.status === 202) {
            res.writeHead(202);
            res.end();
            return;
          }
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: handled.result }));
          return;
        }
      }

      if (opts.transport === "sse" && pathname === "/sse" && req.method === "GET") {
        requestCounts.get += 1;
        opts.onSseGet?.(bearer);
        if (!isValidToken || rejectAllAccessTokens) {
          send401();
          return;
        }
        res.writeHead(200, {
          "content-type": "text/event-stream",
          "cache-control": "no-cache",
          connection: "keep-alive",
        });
        sseClients.add(res);
        res.on("close", () => sseClients.delete(res));
        res.write("event: endpoint\ndata: /messages\n\n");
        return;
      }

      if (opts.transport === "sse" && pathname === "/messages" && req.method === "POST") {
        requestCounts.post += 1;
        if (!isValidToken || rejectAllAccessTokens) {
          send401();
          return;
        }
        const msg = JSON.parse(await readBody(req)) as {
          id?: unknown;
          method?: string;
          params?: { name?: string };
        };
        const handled = await dispatchJsonRpc(msg);
        res.writeHead(202);
        res.end();
        if (handled.status === 200 && msg.id !== undefined) {
          const payload = JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: handled.result });
          for (const client of sseClients) {
            client.write(`event: message\ndata: ${payload}\n\n`);
          }
        }
        return;
      }

      res.writeHead(404);
      res.end("Not found");
    })().catch((err: unknown) => {
      if (closing || req.destroyed || isResponseClosed(res)) {
        // WHY: server.closeAllConnections() aborts in-flight sockets (e.g., mid-readBody during
        // failure-path teardown); ignore expected teardown aborts while surfacing real handler bugs.
        return;
      }
      throw err instanceof Error ? err : new Error(String(err));
    });
  });

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  const address = server.address();
  assert.ok(address && typeof address === "object");
  base = `http://127.0.0.1:${address.port}`;

  return {
    base,
    mcpUrl: opts.transport === "sse" ? `${base}/sse` : `${base}/mcp`,
    refreshTokensReceived,
    requestCounts,
    customHeadersSeen,
    revokeAccessTokens: () => validAccessTokens.clear(),
    revokeRefreshTokens: () => validRefreshTokens.clear(),
    dropSseStreams: (retryMs?: number) => {
      for (const client of sseClients) {
        if (retryMs !== undefined) {
          client.write(`retry: ${retryMs}\n\n`);
        }
        client.end();
      }
      sseClients.clear();
    },
    setRejectAllAccessTokens: (flag: boolean) => {
      rejectAllAccessTokens = flag;
    },
    close: async () => {
      closing = true;
      for (const client of sseClients) {
        client.end();
      }
      sseClients.clear();
      server.closeAllConnections?.();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

async function seedOAuthState(params: {
  storageDir: string;
  serverName: string;
  serverUrl: string;
  issuer: string;
  accessToken?: string;
  refreshToken?: string;
  scope?: string;
}): Promise<void> {
  const seeder = new McpOAuthProvider({
    serverName: params.serverName,
    authConfig: { type: "oauth", clientId: "refresh-client" },
    storageDir: params.storageDir,
    serverUrl: params.serverUrl,
    mode: "interactive",
  });
  await seeder.saveClientInformation({
    client_id: "refresh-client",
    issuer: params.issuer,
  });
  await seeder.saveTokens({
    access_token: params.accessToken ?? "tok-1",
    refresh_token: params.refreshToken ?? "rt-1",
    token_type: "Bearer",
    scope: params.scope ?? "read admin",
    issuer: params.issuer,
  });
}

describe("concurrent OAuth 401 refresh serialization & provider rotation safety", () => {
  it("deduplicates concurrent GET /mcp (_startOrAuthSse) and POST /mcp 401s against a single-use rotating refresh_token", async () => {
    const dir = await mkdtemp(join(tmpdir(), "pi-mcp-oauth-get-post-race-"));
    const getReached = createDeferred<void>();
    const releaseGet = createDeferred<void>();
    let firstGet = true;

    const server = await startRotatingRefreshServer({
      transport: "streamable-http",
      refreshOmitsScope: true,
      onStreamableGet: async () => {
        if (!firstGet) return;
        firstGet = false;
        getReached.resolve();
        await releaseGet.promise;
      },
    });

    const config: ServerConfig = {
      transport: "streamable-http",
      url: server.mcpUrl,
      args: [],
      lifecycle: "lazy",
      headers: { "X-Tenant-Id": "tenant-42" },
      auth: { type: "oauth", clientId: "refresh-client" },
    };

    try {
      await seedOAuthState({
        storageDir: dir,
        serverName: "srv",
        serverUrl: server.mcpUrl,
        issuer: server.base,
      });

      const transport = createTransport("srv", config, undefined, dir, {
        onAuthChallenge: () => undefined,
      });
      const client = new Client({ name: "test-client", version: "1.0.0" });
      await client.connect(transport);

      // Wait deterministically for the unawaited background GET /mcp (_startOrAuthSse) to arrive
      await getReached.promise;

      // Revoke access tokens right before BOTH GET /mcp and POST /mcp hit auth validation
      server.revokeAccessTokens();
      releaseGet.resolve();

      const res = await client.callTool({ name: "echo", arguments: {} });
      const content = res.content as Array<{ type: string; text: string }>;
      assert.equal(content[0]?.text, "echo:tok-2");

      // Only ONE refresh_token grant must have been sent to /token
      assert.deepEqual(server.refreshTokensReceived, ["rt-1"]);
      assert.equal(server.customHeadersSeen[0], "tenant-42");

      // Persisted tokens on disk must be the rotated pair with preserved scope
      const reader = new McpOAuthProvider({
        serverName: "srv",
        authConfig: { type: "oauth", clientId: "refresh-client" },
        storageDir: dir,
        serverUrl: server.mcpUrl,
        mode: "silent",
      });
      const stored = await reader.tokens();
      assert.equal(stored?.access_token, "tok-2");
      assert.equal(stored?.refresh_token, "rt-2");
      assert.equal(stored?.scope, "read admin");

      await client.close();
    } finally {
      await server.close();
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("handles two concurrent POST /mcp 401s (including when the second 401 arrives while the first retry is still in flight)", async () => {
    const dir = await mkdtemp(join(tmpdir(), "pi-mcp-oauth-post-post-race-"));
    const firstRetryArrived = createDeferred<void>();
    const releaseFirstRetry = createDeferred<void>();
    const secondUnauthorizedArrived = createDeferred<void>();

    const server = await startRotatingRefreshServer({
      transport: "streamable-http",
      onUnauthorizedPost: async (body) => {
        if (body.includes('"second"')) {
          secondUnauthorizedArrived.resolve();
          // Hold second's 401 until first has already completed refresh and started its tok-2 retry
          await firstRetryArrived.promise;
        }
      },
      onToolCall: async (toolName, bearer) => {
        if (toolName === "first" && bearer === "tok-2") {
          firstRetryArrived.resolve();
          await releaseFirstRetry.promise;
        }
      },
    });

    const config: ServerConfig = {
      transport: "streamable-http",
      url: server.mcpUrl,
      args: [],
      lifecycle: "lazy",
      auth: { type: "oauth", clientId: "refresh-client" },
    };

    try {
      await seedOAuthState({
        storageDir: dir,
        serverName: "srv",
        serverUrl: server.mcpUrl,
        issuer: server.base,
      });

      const transport = createTransport("srv", config, undefined, dir, {
        onAuthChallenge: () => undefined,
      });
      const client = new Client({ name: "test-client", version: "1.0.0" });
      await client.connect(transport);

      server.revokeAccessTokens();

      // Fire BOTH tools/call requests while disk still holds expired tok-1.
      // `second`'s 401 is held until `first` finishes refresh and has its tok-2 retry in flight,
      // then released while `first`'s retry is STILL pending.
      const firstCall = client.callTool({ name: "first", arguments: {} });
      const secondCall = client.callTool({ name: "second", arguments: {} });
      await Promise.all([secondUnauthorizedArrived.promise, firstRetryArrived.promise]);
      releaseFirstRetry.resolve();

      const [res1, res2] = await Promise.all([firstCall, secondCall]);
      assert.equal((res1.content as Array<{ text: string }>)[0]?.text, "first:tok-2");
      assert.equal((res2.content as Array<{ text: string }>)[0]?.text, "second:tok-2");
      assert.deepEqual(server.refreshTokensReceived, ["rt-1"]);

      await client.close();
    } finally {
      await server.close();
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("deduplicates two simultaneous POST /mcp 401s while the first POST /token refresh is in flight", async () => {
    const dir = await mkdtemp(join(tmpdir(), "pi-mcp-oauth-inflight-post-"));
    const refreshStarted = createDeferred<void>();
    const releaseRefresh = createDeferred<void>();

    const server = await startRotatingRefreshServer({
      transport: "streamable-http",
      onRefreshRequest: async (attemptNumber) => {
        if (attemptNumber === 1) {
          refreshStarted.resolve();
          await releaseRefresh.promise;
        }
      },
    });

    const config: ServerConfig = {
      transport: "streamable-http",
      url: server.mcpUrl,
      args: [],
      lifecycle: "lazy",
      auth: { type: "oauth", clientId: "refresh-client" },
    };

    try {
      await seedOAuthState({
        storageDir: dir,
        serverName: "srv",
        serverUrl: server.mcpUrl,
        issuer: server.base,
      });

      const transport = createTransport("srv", config, undefined, dir, {
        onAuthChallenge: () => undefined,
      });
      const client = new Client({ name: "test-client", version: "1.0.0" });
      await client.connect(transport);

      server.revokeAccessTokens();

      const callA = client.callTool({ name: "a", arguments: {} });
      const callB = client.callTool({ name: "b", arguments: {} });
      await refreshStarted.promise;
      releaseRefresh.resolve();

      const [resA, resB] = await Promise.all([callA, callB]);
      assert.equal((resA.content as Array<{ text: string }>)[0]?.text, "a:tok-2");
      assert.equal((resB.content as Array<{ text: string }>)[0]?.text, "b:tok-2");
      assert.deepEqual(server.refreshTokensReceived, ["rt-1"]);

      await client.close();
    } finally {
      await server.close();
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("deduplicates concurrent POST /messages 401s on SSE transport and fails cleanly on revoked GET /sse refresh", async () => {
    const dir = await mkdtemp(join(tmpdir(), "pi-mcp-oauth-sse-race-"));
    const refreshStarted = createDeferred<void>();
    const releaseRefresh = createDeferred<void>();

    const server = await startRotatingRefreshServer({
      transport: "sse",
      onRefreshRequest: async (attemptNumber) => {
        if (attemptNumber === 1) {
          refreshStarted.resolve();
          await releaseRefresh.promise;
        }
      },
    });

    const config: ServerConfig = {
      transport: "sse",
      url: server.mcpUrl,
      args: [],
      lifecycle: "lazy",
      auth: { type: "oauth", clientId: "refresh-client" },
    };

    try {
      await seedOAuthState({
        storageDir: dir,
        serverName: "srv",
        serverUrl: server.mcpUrl,
        issuer: server.base,
      });

      const transport = createTransport("srv", config, undefined, dir, {
        onAuthChallenge: () => undefined,
      });
      const client = new Client({ name: "test-client", version: "1.0.0" });
      await client.connect(transport);

      server.revokeAccessTokens();
      const callA = client.callTool({ name: "a", arguments: {} });
      const callB = client.callTool({ name: "b", arguments: {} });
      await refreshStarted.promise;
      releaseRefresh.resolve();

      const [resA, resB] = await Promise.all([callA, callB]);
      assert.equal((resA.content as Array<{ text: string }>)[0]?.text, "a:tok-2");
      assert.equal((resB.content as Array<{ text: string }>)[0]?.text, "b:tok-2");
      assert.deepEqual(server.refreshTokensReceived, ["rt-1"]);

      await client.close();
    } finally {
      await server.close();
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("rejects SSE GET /sse cleanly with AuthRequiredError (no extra /token request) when refresh_token is revoked", async () => {
    const dir = await mkdtemp(join(tmpdir(), "pi-mcp-oauth-sse-revoked-"));
    const server = await startRotatingRefreshServer({
      transport: "sse",
      revokeAllRefreshTokens: true,
    });

    const config: ServerConfig = {
      transport: "sse",
      url: server.mcpUrl,
      args: [],
      lifecycle: "lazy",
      auth: { type: "oauth", clientId: "refresh-client" },
    };

    try {
      await seedOAuthState({
        storageDir: dir,
        serverName: "srv",
        serverUrl: server.mcpUrl,
        issuer: server.base,
      });
      server.revokeAccessTokens();

      const challenges: CapturedAuthChallenge[] = [];
      const transport = createTransport("srv", config, undefined, dir, {
        onAuthChallenge: (c) => challenges.push(c),
      });
      const client = new Client({ name: "test-client", version: "1.0.0" });

      await assert.rejects(
        () => client.connect(transport),
        (err: unknown) => err instanceof AuthRequiredError,
      );
      await client.close();
      assert.deepEqual(server.refreshTokensReceived, ["rt-1"]);
      assert.ok(challenges.some((c) => c.status === 401));
      assert.equal((await getAuthStatus("srv", dir))?.hasTokens, false);
      assert.equal((await getAuthStatus("srv", dir))?.hasClientInfo, true);
    } finally {
      await server.close();
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("fails both concurrent Streamable HTTP requests with AuthRequiredError and clears tokens when refresh_token is revoked", async () => {
    const dir = await mkdtemp(join(tmpdir(), "pi-mcp-oauth-revoked-concurrent-"));
    const refreshStarted = createDeferred<void>();
    const releaseRefresh = createDeferred<void>();

    const server = await startRotatingRefreshServer({
      transport: "streamable-http",
      revokeAllRefreshTokens: true,
      onRefreshRequest: async (attemptNumber) => {
        if (attemptNumber === 1) {
          refreshStarted.resolve();
          await releaseRefresh.promise;
        }
      },
    });

    const config: ServerConfig = {
      transport: "streamable-http",
      url: server.mcpUrl,
      args: [],
      lifecycle: "lazy",
      auth: { type: "oauth", clientId: "refresh-client" },
    };

    try {
      await seedOAuthState({
        storageDir: dir,
        serverName: "srv",
        serverUrl: server.mcpUrl,
        issuer: server.base,
      });

      const challenges: CapturedAuthChallenge[] = [];
      const transport = createTransport("srv", config, undefined, dir, {
        onAuthChallenge: (c) => challenges.push(c),
      });
      const client = new Client({ name: "test-client", version: "1.0.0" });
      await client.connect(transport);

      server.revokeAccessTokens();

      const callA = client.callTool({ name: "a", arguments: {} });
      const callB = client.callTool({ name: "b", arguments: {} });
      await refreshStarted.promise;
      releaseRefresh.resolve();

      const [resA, resB] = await Promise.allSettled([callA, callB]);
      assert.equal(resA.status, "rejected");
      assert.equal(resB.status, "rejected");
      assert.ok(resA.reason instanceof AuthRequiredError);
      assert.ok(resB.reason instanceof AuthRequiredError);
      assert.deepEqual(server.refreshTokensReceived, ["rt-1"]);
      assert.ok(challenges.some((c) => c.status === 401));
      assert.equal((await getAuthStatus("srv", dir))?.hasTokens, false);
      assert.equal((await getAuthStatus("srv", dir))?.hasClientInfo, true);

      await client.close();
    } finally {
      await server.close();
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("McpOAuthProvider preserves same-provider silently rotated tokens if a stale caller invokes invalidateCredentials('tokens') before tokens() reads them", async () => {
    const dir = await mkdtemp(join(tmpdir(), "pi-mcp-oauth-same-provider-"));
    try {
      await seedOAuthState({
        storageDir: dir,
        serverName: "srv",
        serverUrl: "https://example.com/mcp",
        issuer: "https://auth.example.com",
      });

      const provider = new McpOAuthProvider({
        serverName: "srv",
        authConfig: { type: "oauth", clientId: "refresh-client" },
        storageDir: dir,
        serverUrl: "https://example.com/mcp",
        mode: "silent",
      });

      // Two callers on the same provider read tok-1/rt-1
      assert.equal((await provider.tokens())?.refresh_token, "rt-1");

      // Caller A wins the refresh and saves tok-2/rt-2
      await provider.saveTokens({
        access_token: "tok-2",
        refresh_token: "rt-2",
        token_type: "Bearer",
        issuer: "https://auth.example.com",
      });

      // Caller B's stale refresh of rt-1 fails with invalid_grant and calls invalidateCredentials("tokens")
      // before any caller has read tok-2 via tokens().
      await provider.invalidateCredentials("tokens");

      // tok-2/rt-2 MUST survive on disk and be returned by tokens()
      const current = await provider.tokens();
      assert.equal(current?.access_token, "tok-2");
      assert.equal(current?.refresh_token, "rt-2");
      assert.equal((await getAuthStatus("srv", dir))?.hasTokens, true);

      // Once tok-2 HAS been read via tokens(), a subsequent genuine invalidation MUST clear disk and throw
      await assert.rejects(
        () => provider.invalidateCredentials("tokens"),
        (err: unknown) => err instanceof AuthRequiredError,
      );
      assert.equal((await getAuthStatus("srv", dir))?.hasTokens, false);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("McpOAuthProvider preserves in-memory cached rotated tokens when saveTokens hit AuthLockError and a stale caller invalidates before tokens() reads them", async () => {
    const dir = await mkdtemp(join(tmpdir(), "pi-mcp-oauth-same-provider-cached-"));
    let unlock: Awaited<ReturnType<typeof acquireAuthLock>> | undefined;
    try {
      await seedOAuthState({
        storageDir: dir,
        serverName: "srv",
        serverUrl: "https://example.com/mcp",
        issuer: "https://auth.example.com",
      });

      const provider = new McpOAuthProvider({
        serverName: "srv",
        authConfig: { type: "oauth", clientId: "refresh-client" },
        storageDir: dir,
        serverUrl: "https://example.com/mcp",
        mode: "silent",
      });

      assert.equal((await provider.tokens())?.refresh_token, "rt-1");

      // Hold the cross-process lock so saveTokens caches tok-2/rt-2 in memory only
      unlock = await acquireAuthLock("srv", dir);
      await provider.saveTokens({
        access_token: "tok-2",
        refresh_token: "rt-2",
        token_type: "Bearer",
        issuer: "https://auth.example.com",
      });

      // Stale caller calls invalidateCredentials("tokens") before tok-2 is read
      await provider.invalidateCredentials("tokens");

      // In-memory cached tok-2/rt-2 must still be returned!
      const current = await provider.tokens();
      assert.equal(current?.access_token, "tok-2");
      assert.equal(current?.refresh_token, "rt-2");
    } finally {
      await unlock?.();
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("decideLockedTokenInvalidation distinguishes unchanged tokens, allowed peer reload, and bounded keep-and-fail", () => {
    const base = (overrides: Partial<StoredTokens> = {}): StoredTokens => ({
      access_token: "tok-1",
      token_type: "Bearer",
      refresh_token: "rt-1",
      expires_in: 3600,
      scope: "read",
      saved_at: "2026-01-01T00:00:00.000Z",
      issuer: "https://auth.example.com",
      ...overrides,
    });

    assert.equal(decideLockedTokenInvalidation(undefined, base(), true), "delete");
    assert.equal(decideLockedTokenInvalidation(base(), base(), true), "delete");
    assert.equal(
      decideLockedTokenInvalidation(base({ refresh_token: "rt-2" }), base(), true),
      "keep-and-retry",
    );
    assert.equal(
      decideLockedTokenInvalidation(base({ access_token: "tok-2" }), base(), false),
      "keep-and-fail",
    );
  });

  it("McpOAuthProvider does not wipe a peer's newly rotated disk tokens even after one-shot peer reload was already consumed", async () => {
    const dir = await mkdtemp(join(tmpdir(), "pi-mcp-oauth-locked-keep-"));
    try {
      await seedOAuthState({
        storageDir: dir,
        serverName: "srv",
        serverUrl: "https://example.com/mcp",
        issuer: "https://auth.example.com",
      });

      const processA = new McpOAuthProvider({
        serverName: "srv",
        authConfig: { type: "oauth", clientId: "refresh-client" },
        storageDir: dir,
        serverUrl: "https://example.com/mcp",
        mode: "silent",
      });
      const processB = new McpOAuthProvider({
        serverName: "srv",
        authConfig: { type: "oauth", clientId: "refresh-client" },
        storageDir: dir,
        serverUrl: "https://example.com/mcp",
        mode: "silent",
      });

      assert.equal((await processB.tokens())?.refresh_token, "rt-1");

      // Peer A rotates tok-1 -> tok-2; Process B consumes its one-shot peer reload
      await processA.saveTokens({
        access_token: "tok-2",
        refresh_token: "rt-2",
        token_type: "Bearer",
        issuer: "https://auth.example.com",
      });
      await processB.invalidateCredentials("tokens");
      assert.equal((await processB.tokens())?.access_token, "tok-2");

      // Peer A rotates again tok-2 -> tok-3 before Process B's second invalidation runs
      await processA.saveTokens({
        access_token: "tok-3",
        refresh_token: "rt-3",
        token_type: "Bearer",
        issuer: "https://auth.example.com",
      });

      // Process B already used its one-shot reload so it MUST throw AuthRequiredError
      // (bounding retries), while leaving Peer A's tok-3/rt-3 intact on disk!
      await assert.rejects(
        () => processB.invalidateCredentials("tokens"),
        (err: unknown) => err instanceof AuthRequiredError,
      );

      // A subsequent invalidation on Process B must STILL stay bounded (never re-enabling
      // one-shot peer reload after keep-and-fail) and leave Peer A's tok-3/rt-3 untouched.
      await assert.rejects(
        () => processB.invalidateCredentials("tokens"),
        (err: unknown) => err instanceof AuthRequiredError,
      );

      const reader = new McpOAuthProvider({
        serverName: "srv",
        authConfig: { type: "oauth", clientId: "refresh-client" },
        storageDir: dir,
        serverUrl: "https://example.com/mcp",
        mode: "silent",
      });
      const onDisk = await reader.tokens();
      assert.equal(onDisk?.access_token, "tok-3");
      assert.equal(onDisk?.refresh_token, "rt-3");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("McpOAuthProvider.tokens() racing with _saveTokensSilent() (disk & AuthLockError cache paths) never regresses _lastReadTokens or disarms _unobservedSilentSave", async () => {
    const dir = await mkdtemp(join(tmpdir(), "pi-mcp-oauth-tokens-save-race-"));
    let unlock: Awaited<ReturnType<typeof acquireAuthLock>> | undefined;
    try {
      await seedOAuthState({
        storageDir: dir,
        serverName: "srv",
        serverUrl: "https://example.com/mcp",
        issuer: "https://auth.example.com",
        scope: "read",
      });

      // 1. AuthLockError fallback path: tokens() starts loadState() -> _saveTokensSilent() caches tok-2/rt-2
      //    -> stale loadState() resolves with tok-1/rt-1
      {
        const readGate = createDeferred<void>();
        const readStarted = createDeferred<void>();
        let gateNextRead = true;

        const provider = new McpOAuthProvider({
          serverName: "srv",
          authConfig: { type: "oauth", clientId: "refresh-client" },
          storageDir: dir,
          serverUrl: "https://example.com/mcp",
          mode: "silent",
          loadStateFn: async (name, storageDir, url) => {
            const snapshot = await loadState(name, storageDir, url);
            if (gateNextRead) {
              gateNextRead = false;
              readStarted.resolve();
              await readGate.promise;
            }
            return snapshot;
          },
        });

        const racedRead = provider.tokens();
        await readStarted.promise;

        // Hold lock so saveTokens falls back to in-memory _cachedTokens
        unlock = await acquireAuthLock("srv", dir);
        await provider.saveTokens({
          access_token: "tok-2",
          refresh_token: "rt-2",
          token_type: "Bearer",
          scope: "read write",
          issuer: "https://auth.example.com",
        });

        // Now release the stale pre-rotation read of tok-1/rt-1
        readGate.resolve();
        const staleRead = await racedRead;
        assert.equal(staleRead?.access_token, "tok-1");

        // _lastReadTokens (scope) must NOT regress to "read", and _unobservedSilentSave
        // must remain armed so a stale invalidation preserves cached tok-2/rt-2!
        assert.equal(provider.getLastTokenScope(), "read write");
        await provider.invalidateCredentials("tokens");

        const current = await provider.tokens();
        assert.equal(current?.access_token, "tok-2");
        assert.equal(current?.refresh_token, "rt-2");
        assert.equal(provider.getLastTokenScope(), "read write");
        await unlock();
        unlock = undefined;
      }

      // 2. Normal disk-save path: stale tok-1 read keeps _unobservedSilentSave armed, while a
      //    raced read that actually observes post-rotation tok-2 disarms it cleanly.
      {
        const staleGate = createDeferred<void>();
        const staleStarted = createDeferred<void>();
        let mode: "stale" | "fresh" | "pass" = "stale";
        const freshGate = createDeferred<void>();
        const freshStarted = createDeferred<void>();

        const provider = new McpOAuthProvider({
          serverName: "srv",
          authConfig: { type: "oauth", clientId: "refresh-client" },
          storageDir: dir,
          serverUrl: "https://example.com/mcp",
          mode: "silent",
          loadStateFn: async (name, storageDir, url) => {
            if (mode === "stale") {
              mode = "pass";
              const snapshot = await loadState(name, storageDir, url);
              staleStarted.resolve();
              await staleGate.promise;
              return snapshot;
            }
            if (mode === "fresh") {
              mode = "pass";
              freshStarted.resolve();
              await freshGate.promise;
              return loadState(name, storageDir, url);
            }
            return loadState(name, storageDir, url);
          },
        });

        const racedStale = provider.tokens();
        await staleStarted.promise;
        await provider.saveTokens({
          access_token: "tok-2",
          refresh_token: "rt-2",
          token_type: "Bearer",
          scope: "read write",
          issuer: "https://auth.example.com",
        });
        staleGate.resolve();
        assert.equal((await racedStale)?.access_token, "tok-1");
        assert.equal(provider.getLastTokenScope(), "read write");

        // Stale invalidation must still preserve tok-2 on disk
        await provider.invalidateCredentials("tokens");
        assert.equal((await getAuthStatus("srv", dir))?.hasTokens, true);

        // Now race a tokens() call that starts BEFORE saveTokens(tok-3) but reads disk AFTER it
        mode = "fresh";
        const racedFresh = provider.tokens();
        await freshStarted.promise;
        await provider.saveTokens({
          access_token: "tok-3",
          refresh_token: "rt-3",
          token_type: "Bearer",
          scope: "read write",
          issuer: "https://auth.example.com",
        });
        freshGate.resolve();
        const observed = await racedFresh;
        assert.equal(observed?.access_token, "tok-3");

        // Because the caller actually observed tok-3, _unobservedSilentSave was disarmed
        // and a subsequent genuine invalidation clears disk and throws AuthRequiredError.
        await assert.rejects(
          () => provider.invalidateCredentials("tokens"),
          (err: unknown) => err instanceof AuthRequiredError,
        );
        assert.equal((await getAuthStatus("srv", dir))?.hasTokens, false);
      }

      // 3. Empty-disk raced read resolving with undefined after saveTokens(tok-4) must not disarm
      {
        const emptyGate = createDeferred<void>();
        const emptyStarted = createDeferred<void>();
        let gateOnce = true;

        const provider = new McpOAuthProvider({
          serverName: "srv",
          authConfig: { type: "oauth", clientId: "refresh-client" },
          storageDir: dir,
          serverUrl: "https://example.com/mcp",
          mode: "silent",
          loadStateFn: async (name, storageDir, url) => {
            const snapshot = await loadState(name, storageDir, url);
            if (gateOnce) {
              gateOnce = false;
              emptyStarted.resolve();
              await emptyGate.promise;
            }
            return snapshot;
          },
        });

        const racedEmpty = provider.tokens();
        await emptyStarted.promise;
        await provider.saveTokens({
          access_token: "tok-4",
          refresh_token: "rt-4",
          token_type: "Bearer",
          scope: "read",
          issuer: "https://auth.example.com",
        });
        emptyGate.resolve();
        assert.equal(await racedEmpty, undefined);

        // Stale invalidation must still preserve tok-4 on disk
        await provider.invalidateCredentials("tokens");
        assert.equal((await provider.tokens())?.access_token, "tok-4");
      }
    } finally {
      await unlock?.();
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("McpOAuthProvider preserves rotated tokens across multiple stale invalidateCredentials('tokens') calls before tokens(), and does not arm preservation on unchanged saves or deleted disk state", async () => {
    const dir = await mkdtemp(join(tmpdir(), "pi-mcp-oauth-multi-stale-"));
    try {
      await seedOAuthState({
        storageDir: dir,
        serverName: "srv",
        serverUrl: "https://example.com/mcp",
        issuer: "https://auth.example.com",
      });

      const provider = new McpOAuthProvider({
        serverName: "srv",
        authConfig: { type: "oauth", clientId: "refresh-client" },
        storageDir: dir,
        serverUrl: "https://example.com/mcp",
        mode: "silent",
      });

      // 1. Multiple stale callers calling invalidateCredentials("tokens") before tokens() reads tok-2
      assert.equal((await provider.tokens())?.refresh_token, "rt-1");
      await provider.saveTokens({
        access_token: "tok-2",
        refresh_token: "rt-2",
        token_type: "Bearer",
        issuer: "https://auth.example.com",
      });
      await provider.invalidateCredentials("tokens"); // stale caller #1
      await provider.invalidateCredentials("tokens"); // stale caller #2
      assert.equal((await getAuthStatus("srv", dir))?.hasTokens, true);

      // Once tokens() reads tok-2/rt-2, _unobservedSilentSave disarms
      const observed = await provider.tokens();
      assert.equal(observed?.access_token, "tok-2");
      assert.equal(observed?.refresh_token, "rt-2");

      // 2. Saving the exact same unchanged token pair must NOT suppress invalidation
      await provider.saveTokens({
        access_token: "tok-2",
        refresh_token: "rt-2",
        token_type: "Bearer",
        issuer: "https://auth.example.com",
      });
      await assert.rejects(
        () => provider.invalidateCredentials("tokens"),
        (err: unknown) => err instanceof AuthRequiredError,
      );
      assert.equal((await getAuthStatus("srv", dir))?.hasTokens, false);

      // 3. If disk state is externally removed after a rotated silent save, tokens() returns undefined and disarms
      await provider.saveTokens({
        access_token: "tok-3",
        refresh_token: "rt-3",
        token_type: "Bearer",
        issuer: "https://auth.example.com",
      });
      await rm(statePath("srv", dir), { force: true });
      assert.equal(await provider.tokens(), undefined);
      await assert.rejects(
        () => provider.invalidateCredentials("tokens"),
        (err: unknown) => err instanceof AuthRequiredError,
      );
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("stops after 1 refresh without looping on Streamable HTTP POST/GET and SSE GET/POST when server keeps returning 401 after refresh", async () => {
    // 1. Streamable HTTP POST /mcp always 401 -> 1 refresh, 2 POSTs, UnauthorizedError
    {
      const dir = await mkdtemp(join(tmpdir(), "pi-mcp-oauth-post-loop-"));
      const server = await startRotatingRefreshServer({
        transport: "streamable-http",
        rejectAllAccessTokens: true,
      });
      const config: ServerConfig = {
        transport: "streamable-http",
        url: server.mcpUrl,
        args: [],
        lifecycle: "lazy",
        auth: { type: "oauth", clientId: "refresh-client" },
      };
      try {
        await seedOAuthState({
          storageDir: dir,
          serverName: "srv",
          serverUrl: server.mcpUrl,
          issuer: server.base,
        });
        const transport = createTransport("srv", config, undefined, dir);
        const client = new Client({ name: "test-client", version: "1.0.0" });
        await assert.rejects(
          () => client.connect(transport),
          (err: unknown) => err instanceof UnauthorizedError && isOAuthUnauthorizedError(err),
        );
        await client.close();
        assert.deepEqual(server.refreshTokensReceived, ["rt-1"]);
        assert.equal(server.requestCounts.post, 2);
      } finally {
        await server.close();
        await rm(dir, { recursive: true, force: true });
      }
    }

    // 2. Streamable HTTP background GET /mcp (_startOrAuthSse) always 401 -> 1 refresh, 2 GETs, no loop
    {
      const dir = await mkdtemp(join(tmpdir(), "pi-mcp-oauth-get-loop-"));
      const getErrReceived = createDeferred<unknown>();
      const server = await startRotatingRefreshServer({
        transport: "streamable-http",
        rejectStreamableGet: true,
      });
      const config: ServerConfig = {
        transport: "streamable-http",
        url: server.mcpUrl,
        args: [],
        lifecycle: "lazy",
        auth: { type: "oauth", clientId: "refresh-client" },
      };
      try {
        await seedOAuthState({
          storageDir: dir,
          serverName: "srv",
          serverUrl: server.mcpUrl,
          issuer: server.base,
        });
        const transport = createTransport("srv", config, undefined, dir);
        const client = new Client({ name: "test-client", version: "1.0.0" });
        client.onerror = (err) => {
          getErrReceived.resolve(err);
        };
        await client.connect(transport);
        const getErr = await getErrReceived.promise;
        assert.ok(getErr instanceof UnauthorizedError);
        assert.equal(isOAuthUnauthorizedError(getErr), true);
        assert.deepEqual(server.refreshTokensReceived, ["rt-1"]);
        assert.equal(server.requestCounts.get, 2);
        await client.close();
      } finally {
        await server.close();
        await rm(dir, { recursive: true, force: true });
      }
    }

    // 3. SSE GET /sse always 401 -> 1 refresh, 2 GETs, exact UnauthorizedError, no loop / reconnect
    {
      const dir = await mkdtemp(join(tmpdir(), "pi-mcp-oauth-sse-get-loop-"));
      const server = await startRotatingRefreshServer({
        transport: "sse",
        rejectAllAccessTokens: true,
      });
      const config: ServerConfig = {
        transport: "sse",
        url: server.mcpUrl,
        args: [],
        lifecycle: "lazy",
        auth: { type: "oauth", clientId: "refresh-client" },
      };
      try {
        await seedOAuthState({
          storageDir: dir,
          serverName: "srv",
          serverUrl: server.mcpUrl,
          issuer: server.base,
        });
        const transport = createTransport("srv", config, undefined, dir);
        const client = new Client({ name: "test-client", version: "1.0.0" });
        await assert.rejects(
          () => client.connect(transport),
          (err: unknown) => err instanceof UnauthorizedError && isOAuthUnauthorizedError(err),
        );
        await client.close();
        assert.deepEqual(server.refreshTokensReceived, ["rt-1"]);
        assert.equal(server.requestCounts.get, 2);
      } finally {
        await server.close();
        await rm(dir, { recursive: true, force: true });
      }
    }

    // 4. SSE POST /messages always 401 -> 1 refresh, 2 POSTs, UnauthorizedError, no loop
    {
      const dir = await mkdtemp(join(tmpdir(), "pi-mcp-oauth-sse-post-loop-"));
      const server = await startRotatingRefreshServer({
        transport: "sse",
      });
      const config: ServerConfig = {
        transport: "sse",
        url: server.mcpUrl,
        args: [],
        lifecycle: "lazy",
        auth: { type: "oauth", clientId: "refresh-client" },
      };
      try {
        await seedOAuthState({
          storageDir: dir,
          serverName: "srv",
          serverUrl: server.mcpUrl,
          issuer: server.base,
        });
        const transport = createTransport("srv", config, undefined, dir);
        const client = new Client({ name: "test-client", version: "1.0.0" });
        await client.connect(transport);
        const postsBefore = server.requestCounts.post;
        server.setRejectAllAccessTokens(true);
        await assert.rejects(
          () => client.callTool({ name: "echo", arguments: {} }),
          (err: unknown) => err instanceof UnauthorizedError && isOAuthUnauthorizedError(err),
        );
        await client.close();
        assert.deepEqual(server.refreshTokensReceived, ["rt-1"]);
        assert.equal(server.requestCounts.post - postsBefore, 2);
      } finally {
        await server.close();
        await rm(dir, { recursive: true, force: true });
      }
    }
  });

  it("does not fire a duplicate POST /token on SSE GET /sse when refresh fails without deleting disk tokens (HTTP 500, invalid_scope, or held auth lock)", async () => {
    // 1. Transient HTTP 500 (ServerError): SDK auth() falls through to provider.state() -> AuthRequiredError
    //    without deleting disk tokens; SSE must NOT trigger a second POST /token via _authThenStart().
    {
      const dir = await mkdtemp(join(tmpdir(), "pi-mcp-oauth-sse-500-"));
      const server = await startRotatingRefreshServer({
        transport: "sse",
        failRefreshWithStatus: 500,
      });
      const config: ServerConfig = {
        transport: "sse",
        url: server.mcpUrl,
        args: [],
        lifecycle: "lazy",
        auth: { type: "oauth", clientId: "refresh-client" },
      };
      try {
        await seedOAuthState({
          storageDir: dir,
          serverName: "srv",
          serverUrl: server.mcpUrl,
          issuer: server.base,
        });
        server.revokeAccessTokens();

        const transport = createTransport("srv", config, undefined, dir);
        const client = new Client({ name: "test-client", version: "1.0.0" });
        await assert.rejects(
          () => client.connect(transport),
          (err: unknown) => err instanceof AuthRequiredError,
        );
        await client.close();
        // Exactly ONE POST /token — SSEClientTransport._authThenStart() must NOT re-run auth()
        assert.deepEqual(server.refreshTokensReceived, ["rt-1"]);
        assert.equal(server.requestCounts.get, 1);
        assert.equal((await getAuthStatus("srv", dir))?.hasTokens, true);
      } finally {
        await server.close();
        await rm(dir, { recursive: true, force: true });
      }
    }

    // 2. Non-invalidating OAuthError (400 invalid_scope): SDK auth() rethrows the OAuthError directly
    //    without deleting disk tokens; SSE surfaces it directly with exactly ONE POST /token.
    {
      const dir = await mkdtemp(join(tmpdir(), "pi-mcp-oauth-sse-invalid-scope-"));
      const server = await startRotatingRefreshServer({
        transport: "sse",
        failRefreshWithStatus: 400,
        failRefreshErrorCode: "invalid_scope",
      });
      const config: ServerConfig = {
        transport: "sse",
        url: server.mcpUrl,
        args: [],
        lifecycle: "lazy",
        auth: { type: "oauth", clientId: "refresh-client" },
      };
      try {
        await seedOAuthState({
          storageDir: dir,
          serverName: "srv",
          serverUrl: server.mcpUrl,
          issuer: server.base,
        });
        server.revokeAccessTokens();

        const transport = createTransport("srv", config, undefined, dir);
        const client = new Client({ name: "test-client", version: "1.0.0" });
        await assert.rejects(
          () => client.connect(transport),
          (err: unknown) =>
            err instanceof Error &&
            !(err instanceof AuthRequiredError) &&
            /upstream failure/i.test(err.message),
        );
        await client.close();
        assert.deepEqual(server.refreshTokensReceived, ["rt-1"]);
        assert.equal(server.requestCounts.get, 1);
        assert.equal((await getAuthStatus("srv", dir))?.hasTokens, true);
      } finally {
        await server.close();
        await rm(dir, { recursive: true, force: true });
      }
    }

    // 3. Revoked refresh_token while auth lock is held (so disk tokens cannot be deleted)
    //    still rejects cleanly with AuthRequiredError and only ONE POST /token
    {
      const dir = await mkdtemp(join(tmpdir(), "pi-mcp-oauth-sse-locked-invalid-"));
      const server = await startRotatingRefreshServer({
        transport: "sse",
        revokeAllRefreshTokens: true,
      });
      const config: ServerConfig = {
        transport: "sse",
        url: server.mcpUrl,
        args: [],
        lifecycle: "lazy",
        auth: { type: "oauth", clientId: "refresh-client" },
      };
      let unlock: Awaited<ReturnType<typeof acquireAuthLock>> | undefined;
      try {
        await seedOAuthState({
          storageDir: dir,
          serverName: "srv",
          serverUrl: server.mcpUrl,
          issuer: server.base,
        });
        server.revokeAccessTokens();
        unlock = await acquireAuthLock("srv", dir);

        const transport = createTransport("srv", config, undefined, dir);
        const client = new Client({ name: "test-client", version: "1.0.0" });
        await assert.rejects(
          () => client.connect(transport),
          (err: unknown) => err instanceof AuthRequiredError,
        );
        await client.close();
        assert.deepEqual(server.refreshTokensReceived, ["rt-1"]);
        assert.equal(server.requestCounts.get, 1);
        assert.equal((await getAuthStatus("srv", dir))?.hasTokens, true);
      } finally {
        await unlock?.();
        await server.close();
        await rm(dir, { recursive: true, force: true });
      }
    }
  });

  it("McpOAuthProvider.invalidateCredentials('tokens') racing with _saveTokensSilent() never adopts stale pre-rotation disk tokens or wipes newly saved/cached tokens", async () => {
    const dir = await mkdtemp(join(tmpdir(), "pi-mcp-oauth-inv-save-race-"));
    let unlock: Awaited<ReturnType<typeof acquireAuthLock>> | undefined;
    try {
      // 1. Disk-save path: stale _readDiskStateForPeerReload returning tok-1 after saveTokens(tok-2)
      //    must preserve tok-2 (never poison _cachedTokens with stale tok-1).
      {
        await seedOAuthState({
          storageDir: dir,
          serverName: "srv",
          serverUrl: "https://example.com/mcp",
          issuer: "https://auth.example.com",
        });
        const invReadStarted = createDeferred<void>();
        const releaseInvRead = createDeferred<void>();
        let gateNextRead = false;

        const provider = new McpOAuthProvider({
          serverName: "srv",
          authConfig: { type: "oauth", clientId: "refresh-client" },
          storageDir: dir,
          serverUrl: "https://example.com/mcp",
          mode: "silent",
          loadStateFn: async (name, storageDir, url) => {
            const snapshot = await loadState(name, storageDir, url);
            if (gateNextRead) {
              gateNextRead = false;
              invReadStarted.resolve();
              await releaseInvRead.promise;
            }
            return snapshot;
          },
        });

        assert.equal((await provider.tokens())?.access_token, "tok-1");
        gateNextRead = true;

        const staleInvalidation = provider.invalidateCredentials("tokens");
        await invReadStarted.promise;

        await provider.saveTokens({
          access_token: "tok-2",
          refresh_token: "rt-2",
          token_type: "Bearer",
          issuer: "https://auth.example.com",
        });

        releaseInvRead.resolve();
        await staleInvalidation;

        const after = await provider.tokens();
        assert.equal(after?.access_token, "tok-2");
        assert.equal(after?.refresh_token, "rt-2");
      }

      // 2. Disk-save path where another caller ALREADY observed tok-2 via tokens() before stale
      //    invalidation resumes: baselineTokens is still tok-1 so locked re-check preserves tok-2 on disk.
      {
        await seedOAuthState({
          storageDir: dir,
          serverName: "srv",
          serverUrl: "https://example.com/mcp",
          issuer: "https://auth.example.com",
        });
        const invReadStarted = createDeferred<void>();
        const releaseInvRead = createDeferred<void>();
        let gateNextRead = false;

        const provider = new McpOAuthProvider({
          serverName: "srv",
          authConfig: { type: "oauth", clientId: "refresh-client" },
          storageDir: dir,
          serverUrl: "https://example.com/mcp",
          mode: "silent",
          loadStateFn: async (name, storageDir, url) => {
            const snapshot = await loadState(name, storageDir, url);
            if (gateNextRead) {
              gateNextRead = false;
              invReadStarted.resolve();
              await releaseInvRead.promise;
            }
            return snapshot;
          },
        });

        assert.equal((await provider.tokens())?.access_token, "tok-1");
        gateNextRead = true;

        const staleInvalidation = provider.invalidateCredentials("tokens");
        await invReadStarted.promise;

        await provider.saveTokens({
          access_token: "tok-2",
          refresh_token: "rt-2",
          token_type: "Bearer",
          issuer: "https://auth.example.com",
        });
        // Disarm _unobservedSilentSave before stale invalidation resumes
        assert.equal((await provider.tokens())?.access_token, "tok-2");

        releaseInvRead.resolve();
        await staleInvalidation;

        assert.equal((await provider.tokens())?.access_token, "tok-2");
        assert.equal((await getAuthStatus("srv", dir))?.hasTokens, true);
      }

      // 3. AuthLockError cache path where another caller already observed cached tok-2 via tokens()
      //    before stale invalidation resumes: must preserve cached tok-2 without wiping _cachedTokens.
      {
        await seedOAuthState({
          storageDir: dir,
          serverName: "srv",
          serverUrl: "https://example.com/mcp",
          issuer: "https://auth.example.com",
        });
        const invReadStarted = createDeferred<void>();
        const releaseInvRead = createDeferred<void>();
        let gateNextRead = false;

        const provider = new McpOAuthProvider({
          serverName: "srv",
          authConfig: { type: "oauth", clientId: "refresh-client" },
          storageDir: dir,
          serverUrl: "https://example.com/mcp",
          mode: "silent",
          loadStateFn: async (name, storageDir, url) => {
            const snapshot = await loadState(name, storageDir, url);
            if (gateNextRead) {
              gateNextRead = false;
              invReadStarted.resolve();
              await releaseInvRead.promise;
            }
            return snapshot;
          },
        });

        assert.equal((await provider.tokens())?.access_token, "tok-1");
        gateNextRead = true;

        const staleInvalidation = provider.invalidateCredentials("tokens");
        await invReadStarted.promise;

        unlock = await acquireAuthLock("srv", dir);
        await provider.saveTokens({
          access_token: "tok-2",
          refresh_token: "rt-2",
          token_type: "Bearer",
          issuer: "https://auth.example.com",
        });
        assert.equal((await provider.tokens())?.access_token, "tok-2");

        releaseInvRead.resolve();
        await staleInvalidation;

        assert.equal((await provider.tokens())?.access_token, "tok-2");
        await unlock();
        unlock = undefined;
      }
    } finally {
      await unlock?.();
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("handles mid-session SSE EventSource auto-reconnect 401 refresh failures cleanly on both Client and ServerManager without background reconnect loops", async () => {
    // 1. Direct Client: start() resolves (rejectPendingStart === null), server drops SSE stream with retry: 20,
    //    EventSource reconnects, gets 401 -> revoked refresh -> exact AuthRequiredError via client.onerror, 1 POST /token, no further reconnects.
    {
      const dir = await mkdtemp(join(tmpdir(), "pi-mcp-oauth-sse-reconnect-client-"));
      const server = await startRotatingRefreshServer({
        transport: "sse",
      });
      const config: ServerConfig = {
        transport: "sse",
        url: server.mcpUrl,
        args: [],
        lifecycle: "lazy",
        auth: { type: "oauth", clientId: "refresh-client" },
      };
      try {
        await seedOAuthState({
          storageDir: dir,
          serverName: "srv",
          serverUrl: server.mcpUrl,
          issuer: server.base,
        });
        const transport = createTransport("srv", config, undefined, dir);
        const client = new Client({ name: "test-client", version: "1.0.0" });
        const authErrReceived = createDeferred<unknown>();
        client.onerror = (err) => {
          if (err instanceof AuthRequiredError) {
            authErrReceived.resolve(err);
          }
        };
        await client.connect(transport);
        assert.equal(server.requestCounts.get, 1);

        // Revoke access + refresh tokens and drop the SSE stream with a fast 20ms retry hint
        server.revokeAccessTokens();
        server.revokeRefreshTokens();
        server.dropSseStreams(20);

        const err = await authErrReceived.promise;
        assert.ok(err instanceof AuthRequiredError);
        // Wait past multiple 20ms retry intervals to verify EventSource stopped reconnecting
        await new Promise((r) => setTimeout(r, 80));
        assert.deepEqual(server.refreshTokensReceived, ["rt-1"]);
        assert.equal(server.requestCounts.get, 2);
        await client.close();
      } finally {
        await server.close();
        await rm(dir, { recursive: true, force: true });
      }
    }

    // 2. ServerManager: mid-session SSE drop + revoked tokens transitions server to stopped and reports AuthRequiredError via onRecoveryFailed.
    {
      const dir = await mkdtemp(join(tmpdir(), "pi-mcp-oauth-sse-reconnect-sm-"));
      const server = await startRotatingRefreshServer({
        transport: "sse",
      });
      const config: ServerConfig = {
        transport: "sse",
        url: server.mcpUrl,
        args: [],
        lifecycle: "lazy",
        auth: { type: "oauth", clientId: "refresh-client" },
      };
      const manager = new ServerManager(
        {
          mcpServers: { srv: config },
          settings: { toolPrefix: "mcp", requestTimeoutMs: 5000, maxRetries: 1 },
        },
        dir,
      );
      const recoveryFailed = createDeferred<Error>();
      manager.setRecoveryFailedCallback((_name, err) => {
        recoveryFailed.resolve(err);
      });
      try {
        await seedOAuthState({
          storageDir: dir,
          serverName: "srv",
          serverUrl: server.mcpUrl,
          issuer: server.base,
        });
        await manager.startServer("srv", dir);
        assert.equal(manager.getServer("srv")?.state, "ready");

        server.revokeAccessTokens();
        server.revokeRefreshTokens();
        server.dropSseStreams(20);

        const err = await recoveryFailed.promise;
        assert.ok(err instanceof AuthRequiredError);
        assert.equal(manager.getServer("srv")?.state, "stopped");
        await new Promise((r) => setTimeout(r, 80));
        assert.deepEqual(server.refreshTokensReceived, ["rt-1"]);
      } finally {
        await manager.shutdownAll();
        await server.close();
        await rm(dir, { recursive: true, force: true });
      }
    }
  });

  it("ignores late SSE GET refresh failures after transport.close() while POST /token is still in flight", async () => {
    const dir = await mkdtemp(join(tmpdir(), "pi-mcp-oauth-sse-close-race-"));
    const refreshStarted = createDeferred<void>();
    const releaseRefresh = createDeferred<void>();
    const secondGetReached = createDeferred<string | undefined>();
    let sseGets = 0;
    let server: Awaited<ReturnType<typeof startRotatingRefreshServer>> | undefined;
    let transport: ReturnType<typeof createTransport> | undefined;
    let startPromise: Promise<void> | undefined;
    let observer: ReturnType<typeof createTransport> | undefined;
    let observerStart: Promise<void> | undefined;
    let hasPrimaryError = false;
    try {
      server = await startRotatingRefreshServer({
        transport: "sse",
        revokeAllRefreshTokens: true,
        onSseGet: (bearer) => {
          sseGets += 1;
          if (sseGets === 2) secondGetReached.resolve(bearer);
        },
        onRefreshRequest: async () => {
          refreshStarted.resolve();
          await releaseRefresh.promise;
        },
      });
      const config: ServerConfig = {
        transport: "sse",
        url: server.mcpUrl,
        args: [],
        lifecycle: "lazy",
        auth: { type: "oauth", clientId: "refresh-client" },
      };
      await seedOAuthState({
        storageDir: dir,
        serverName: "srv",
        serverUrl: server.mcpUrl,
        issuer: server.base,
      });
      server.revokeAccessTokens();

      transport = createTransport("srv", config, undefined, dir);
      const errorsAfterClose: unknown[] = [];
      let closed = false;
      transport.onerror = (err) => {
        if (closed) errorsAfterClose.push(err);
      };

      const initialStart = transport.start();
      startPromise = initialStart;
      const initialRace = await Promise.race([
        refreshStarted.promise.then(() => ({ kind: "refresh-started" as const })),
        initialStart.then(
          () => ({ kind: "started" as const }),
          (err: unknown) => ({ kind: "rejected" as const, err }),
        ),
      ]);
      assert.deepEqual(initialRace, { kind: "refresh-started" });

      closed = true;
      await transport.close();
      await assert.rejects(() => initialStart, /SSE transport closed before endpoint event/);
      assert.equal(server.requestCounts.get, 1);

      // WHY: close() does not stop the shared refresh, which still rewrites the state file in `dir`.
      // A second transport sending the same Bearer token cannot fail with AuthRequiredError before that
      // refresh has settled, so its rejection signals that `dir` is no longer being written.
      const second = createTransport("srv", config, undefined, dir);
      observer = second;
      const secondStart = second.start();
      observerStart = secondStart;
      const observerRace = await Promise.race([
        secondGetReached.promise.then((bearer) => ({ kind: "get" as const, bearer })),
        secondStart.then(
          () => ({ kind: "started" as const }),
          (err: unknown) => ({ kind: "rejected" as const, err }),
        ),
      ]);
      assert.deepEqual(observerRace, { kind: "get", bearer: "tok-1" });

      // Now let the in-flight POST /token reject; closed guard & aborted signal must suppress onerror
      releaseRefresh.resolve();
      await assert.rejects(() => secondStart, AuthRequiredError);
      assert.equal(server.requestCounts.get, 2);
      assert.deepEqual(server.refreshTokensReceived, ["rt-1"]);
      assert.equal((await getAuthStatus("srv", dir))?.hasTokens, false);
      assert.deepEqual(errorsAfterClose, []);
    } catch (err) {
      hasPrimaryError = true;
      throw err;
    } finally {
      const cleanupErrors: Error[] = [];
      const runCleanup = async (step: () => Promise<void> | void): Promise<void> => {
        try {
          await step();
        } catch (err) {
          cleanupErrors.push(err instanceof Error ? err : new Error(String(err)));
        }
      };
      await runCleanup(() => transport?.close());
      await runCleanup(() => observer?.close());
      await Promise.allSettled([startPromise, observerStart]);
      await runCleanup(() => server?.close());
      releaseRefresh.resolve();
      await runCleanup(() => rm(dir, { recursive: true, force: true }));
      if (!hasPrimaryError && cleanupErrors.length > 0) {
        const firstCleanupError = cleanupErrors[0];
        if (cleanupErrors.length === 1 && firstCleanupError) {
          throw firstCleanupError;
        }
        throw new AggregateError(cleanupErrors, "Teardown failed");
      }
    }
  });
});

function createFakeAuthProvider(initial: OAuthTokens | undefined): {
  provider: OAuthClientProvider;
  setTokens: (next: OAuthTokens | undefined) => void;
  getTokensCalls: () => number;
} {
  let current = initial;
  let tokensCalls = 0;
  const provider: OAuthClientProvider = {
    get redirectUrl() {
      return "http://127.0.0.1:19876/callback";
    },
    get clientMetadata() {
      return {
        client_name: "test",
        redirect_uris: ["http://127.0.0.1:19876/callback"],
      };
    },
    clientInformation: () => ({ client_id: "cid" }),
    tokens: () => {
      tokensCalls += 1;
      return current;
    },
    saveTokens: (next) => {
      current = next;
    },
    redirectToAuthorization: () => undefined,
    saveCodeVerifier: () => undefined,
    codeVerifier: () => "verifier",
  };
  return {
    provider,
    setTokens: (next) => {
      current = next;
    },
    getTokensCalls: () => tokensCalls,
  };
}

describe("createOAuthRefreshFetch unit edge cases", () => {
  it("passes through non-401, no-Bearer, Basic auth, cross-origin, DELETE, streaming Request, and malformed serverUrl without refreshing", async () => {
    const fake = createFakeAuthProvider({
      access_token: "tok-1",
      refresh_token: "rt-1",
      token_type: "Bearer",
    });
    let authCalls = 0;
    const baseFetch: typeof fetch = async () => new Response("Unauthorized", { status: 401 });
    const wrapped = createOAuthRefreshFetch({
      serverUrl: "https://mcp.example.com/mcp",
      authProvider: fake.provider,
      baseFetch,
      runAuth: async () => {
        authCalls += 1;
        return "AUTHORIZED";
      },
    });

    // 1. No Authorization header
    const rNoAuth = await wrapped("https://mcp.example.com/mcp", { method: "POST" });
    assert.equal(rNoAuth.status, 401);

    // 2. Basic auth (not Bearer)
    const rBasic = await wrapped("https://mcp.example.com/mcp", {
      method: "POST",
      headers: { Authorization: "Basic dXNlcjpwYXNz" },
    });
    assert.equal(rBasic.status, 401);

    // 3. Cross-origin request must never refresh or leak Bearer
    const rCross = await wrapped("https://evil.example.org/mcp", {
      method: "POST",
      headers: { Authorization: "Bearer tok-1" },
    });
    assert.equal(rCross.status, 401);

    // 4. Malformed request URL
    const rBadUrl = await wrapped("not-a-valid-url", {
      method: "POST",
      headers: { Authorization: "Bearer tok-1" },
    });
    assert.equal(rBadUrl.status, 401);

    // 5. DELETE teardown request
    const rDelete = await wrapped("https://mcp.example.com/mcp", {
      method: "DELETE",
      headers: { Authorization: "Bearer tok-1" },
    });
    assert.equal(rDelete.status, 401);

    // 6. Request object with non-null body
    const reqWithBody = new Request("https://mcp.example.com/mcp", {
      method: "POST",
      headers: { Authorization: "Bearer tok-1" },
      body: "{}",
    });
    const rReqBody = await wrapped(reqWithBody);
    assert.equal(rReqBody.status, 401);

    // 7. Malformed serverUrl falls back to baseFetch directly
    const badServerWrapped = createOAuthRefreshFetch({
      serverUrl: "not-a-url",
      authProvider: fake.provider,
      baseFetch,
      runAuth: async () => {
        authCalls += 1;
        return "AUTHORIZED";
      },
    });
    const rBadServer = await badServerWrapped("https://mcp.example.com/mcp", {
      method: "POST",
      headers: { Authorization: "Bearer tok-1" },
    });
    assert.equal(rBadServer.status, 401);

    assert.equal(authCalls, 0);
  });

  it("retries directly without calling runAuth when tokens on disk were already rotated past sentBearer", async () => {
    const fake = createFakeAuthProvider({
      access_token: "tok-2",
      refresh_token: "rt-2",
      token_type: "Bearer",
    });
    let authCalls = 0;
    const seenHeaders: string[] = [];
    const baseFetch: typeof fetch = async (input, init) => {
      const headers = new Headers(
        init?.headers ?? (input instanceof Request ? input.headers : undefined),
      );
      const auth = headers.get("authorization") ?? "";
      seenHeaders.push(auth);
      if (auth === "Bearer tok-1") {
        return new Response("Unauthorized", { status: 401 });
      }
      return new Response("ok", { status: 200 });
    };

    const wrapped = createOAuthRefreshFetch({
      serverUrl: "https://mcp.example.com/mcp",
      authProvider: fake.provider,
      baseFetch,
      runAuth: async () => {
        authCalls += 1;
        return "AUTHORIZED";
      },
    });

    // Also verifies Request object with body === null is replayable
    const req = new Request("https://mcp.example.com/mcp", {
      method: "GET",
      headers: { Authorization: "Bearer tok-1" },
    });
    const res = await wrapped(req);
    assert.equal(res.status, 200);
    assert.equal(authCalls, 0);
    assert.deepEqual(seenHeaders, ["Bearer tok-1", "Bearer tok-2"]);
  });

  it("passes through 401 when no refresh_token exists or runAuth returns REDIRECT, and bounds retries to 1 when refreshed token still gets 401", async () => {
    // No refresh_token
    const noRt = createFakeAuthProvider({ access_token: "tok-1", token_type: "Bearer" });
    let authCalls = 0;
    const always401: typeof fetch = async () => new Response("Unauthorized", { status: 401 });
    const wrappedNoRt = createOAuthRefreshFetch({
      serverUrl: "https://mcp.example.com/mcp",
      authProvider: noRt.provider,
      baseFetch: always401,
      runAuth: async () => {
        authCalls += 1;
        return "AUTHORIZED";
      },
    });
    assert.equal(
      (
        await wrappedNoRt("https://mcp.example.com/mcp", {
          method: "POST",
          headers: { Authorization: "Bearer tok-1" },
        })
      ).status,
      401,
    );
    assert.equal(authCalls, 0);

    // runAuth returns REDIRECT
    const redirectProvider = createFakeAuthProvider({
      access_token: "tok-1",
      refresh_token: "rt-1",
      token_type: "Bearer",
    });
    let fetchCalls = 0;
    const wrappedRedirect = createOAuthRefreshFetch({
      serverUrl: "https://mcp.example.com/mcp",
      authProvider: redirectProvider.provider,
      baseFetch: async () => {
        fetchCalls += 1;
        return new Response("Unauthorized", { status: 401 });
      },
      runAuth: async () => "REDIRECT",
    });
    assert.equal(
      (
        await wrappedRedirect("https://mcp.example.com/mcp", {
          method: "POST",
          headers: { Authorization: "Bearer tok-1" },
        })
      ).status,
      401,
    );
    assert.equal(fetchCalls, 1);

    // Refreshed token STILL gets 401 -> bounded to 1 retry (2 total fetches, 1 auth)
    const boundedProvider = createFakeAuthProvider({
      access_token: "tok-1",
      refresh_token: "rt-1",
      token_type: "Bearer",
    });
    let boundedFetches = 0;
    let boundedAuths = 0;
    const wrappedBounded = createOAuthRefreshFetch({
      serverUrl: "https://mcp.example.com/mcp",
      authProvider: boundedProvider.provider,
      baseFetch: async () => {
        boundedFetches += 1;
        return new Response("Unauthorized", { status: 401 });
      },
      runAuth: async () => {
        boundedAuths += 1;
        boundedProvider.setTokens({
          access_token: "tok-2",
          refresh_token: "rt-2",
          token_type: "Bearer",
        });
        return "AUTHORIZED";
      },
    });
    await assert.rejects(
      () =>
        wrappedBounded("https://mcp.example.com/mcp", {
          method: "POST",
          headers: { Authorization: "Bearer tok-1" },
        }),
      (err: unknown) => err instanceof UnauthorizedError && isOAuthUnauthorizedError(err),
    );
    assert.equal(boundedFetches, 2);
    assert.equal(boundedAuths, 1);
  });

  it("aborts waiting and pre-aborted callers without launching POST /token, and bridges GET failures via onGetFailure", async () => {
    // 1. Pre-aborted signal with NO in-flight refresh must NOT call runAuth or tokens()
    {
      const idleCoordinator = createOAuthRefreshCoordinator();
      const idleProvider = createFakeAuthProvider({
        access_token: "tok-1",
        refresh_token: "rt-1",
        token_type: "Bearer",
      });
      let idleAuthCalls = 0;
      const idleWrapped = createOAuthRefreshFetch({
        serverUrl: "https://mcp.example.com/mcp",
        authProvider: idleProvider.provider,
        coordinator: idleCoordinator,
        coordinatorKey: "idle-abort",
        baseFetch: async () => new Response("Unauthorized", { status: 401 }),
        runAuth: async () => {
          idleAuthCalls += 1;
          return "AUTHORIZED";
        },
      });

      const alreadyAborted = new AbortController();
      alreadyAborted.abort(new Error("already-aborted"));
      await assert.rejects(
        () =>
          idleWrapped("https://mcp.example.com/mcp", {
            method: "POST",
            headers: { Authorization: "Bearer tok-1" },
            signal: alreadyAborted.signal,
          }),
        /already-aborted/,
      );
      assert.equal(idleAuthCalls, 0);
      assert.equal(idleProvider.getTokensCalls(), 0);
      assert.equal(idleCoordinator.get("idle-abort"), undefined);
    }

    // 2. Aborting a waiting peer does not fail a non-aborted peer, and aborting during
    //    joinExistingAttempt's provider.tokens() read aborts before retrying baseFetch
    {
      const fake = createFakeAuthProvider({
        access_token: "tok-1",
        refresh_token: "rt-1",
        token_type: "Bearer",
      });
      const gate = createDeferred<void>();
      let tok2Fetches = 0;
      const wrapped = createOAuthRefreshFetch({
        serverUrl: "https://mcp.example.com/mcp",
        authProvider: fake.provider,
        baseFetch: async (_input, init) => {
          const auth = new Headers(init?.headers).get("authorization");
          if (auth === "Bearer tok-2") {
            tok2Fetches += 1;
            return new Response("ok", { status: 200 });
          }
          return new Response("Unauthorized", { status: 401 });
        },
        runAuth: async () => {
          await gate.promise;
          fake.setTokens({
            access_token: "tok-2",
            refresh_token: "rt-2",
            token_type: "Bearer",
          });
          return "AUTHORIZED";
        },
      });

      const controller = new AbortController();
      const p1 = wrapped("https://mcp.example.com/mcp", {
        method: "POST",
        headers: { Authorization: "Bearer tok-1" },
      });
      const p2 = wrapped("https://mcp.example.com/mcp", {
        method: "POST",
        headers: { Authorization: "Bearer tok-1" },
        signal: controller.signal,
      });

      controller.abort(new Error("caller-aborted"));
      await assert.rejects(() => p2, /caller-aborted/);

      // Pre-aborted signal while a refresh is in flight rejects immediately
      const preAborted = new AbortController();
      preAborted.abort();
      await assert.rejects(
        () =>
          wrapped("https://mcp.example.com/mcp", {
            method: "POST",
            headers: { Authorization: "Bearer tok-1" },
            signal: preAborted.signal,
          }),
        (err: unknown) => err instanceof Error && err.name === "AbortError",
      );

      gate.resolve();
      const res1 = await p1;
      assert.equal(res1.status, 200);
      assert.equal(tok2Fetches, 1);

      // Abort during joinExistingAttempt's post-wait provider.tokens() read
      const joinCoordinator = createOAuthRefreshCoordinator();
      const joinGate = createDeferred<void>();
      const tokensReadStarted = createDeferred<void>();
      const releaseTokensRead = createDeferred<void>();
      const leaderProvider = createFakeAuthProvider({
        access_token: "tok-1",
        refresh_token: "rt-1",
        token_type: "Bearer",
      });
      const waiterProvider: OAuthClientProvider = {
        ...leaderProvider.provider,
        tokens: async () => {
          tokensReadStarted.resolve();
          await releaseTokensRead.promise;
          return { access_token: "tok-2", refresh_token: "rt-2", token_type: "Bearer" };
        },
      };
      let waiterRetries = 0;
      const leaderFetch = createOAuthRefreshFetch({
        serverUrl: "https://mcp.example.com/mcp",
        authProvider: leaderProvider.provider,
        coordinator: joinCoordinator,
        coordinatorKey: "join-tokens-abort",
        baseFetch: async (_input, init) =>
          new Headers(init?.headers).get("authorization") === "Bearer tok-2"
            ? new Response("ok", { status: 200 })
            : new Response("Unauthorized", { status: 401 }),
        runAuth: async () => {
          await joinGate.promise;
          leaderProvider.setTokens({
            access_token: "tok-2",
            refresh_token: "rt-2",
            token_type: "Bearer",
          });
          return "AUTHORIZED";
        },
      });
      const waiterFetch = createOAuthRefreshFetch({
        serverUrl: "https://mcp.example.com/mcp",
        authProvider: waiterProvider,
        coordinator: joinCoordinator,
        coordinatorKey: "join-tokens-abort",
        baseFetch: async (_input, init) => {
          if (new Headers(init?.headers).get("authorization") === "Bearer tok-2") {
            waiterRetries += 1;
            return new Response("ok", { status: 200 });
          }
          return new Response("Unauthorized", { status: 401 });
        },
      });

      const waiterAbort = new AbortController();
      const leaderReq = leaderFetch("https://mcp.example.com/mcp", {
        method: "POST",
        headers: { Authorization: "Bearer tok-1" },
      });
      const waiterReq = waiterFetch("https://mcp.example.com/mcp", {
        method: "POST",
        headers: { Authorization: "Bearer tok-1" },
        signal: waiterAbort.signal,
      });
      joinGate.resolve();
      await tokensReadStarted.promise;
      waiterAbort.abort(new Error("aborted-during-tokens-read"));
      // Must reject immediately without waiting for releaseTokensRead.resolve()!
      await assert.rejects(() => waiterReq, /aborted-during-tokens-read/);
      releaseTokensRead.resolve();
      assert.equal((await leaderReq).status, 200);
      assert.equal(waiterRetries, 0);

      // Abort during cancelResponseBody(response) must skip retry baseFetch completely
      const cancelAbort = new AbortController();
      const cancelProvider = createFakeAuthProvider({
        access_token: "tok-1",
        refresh_token: "rt-1",
        token_type: "Bearer",
      });
      let cancelRetryCalls = 0;
      const cancelWrapped = createOAuthRefreshFetch({
        serverUrl: "https://mcp.example.com/mcp",
        authProvider: cancelProvider.provider,
        baseFetch: async (_input, init) => {
          if (new Headers(init?.headers).get("authorization") === "Bearer tok-2") {
            cancelRetryCalls += 1;
            return new Response("ok", { status: 200 });
          }
          const stream = new ReadableStream({
            cancel() {
              cancelAbort.abort(new Error("aborted-during-cancel"));
            },
          });
          return new Response(stream, { status: 401 });
        },
        runAuth: async () => {
          cancelProvider.setTokens({
            access_token: "tok-2",
            refresh_token: "rt-2",
            token_type: "Bearer",
          });
          return "AUTHORIZED";
        },
      });
      await assert.rejects(
        () =>
          cancelWrapped("https://mcp.example.com/mcp", {
            method: "POST",
            headers: { Authorization: "Bearer tok-1" },
            signal: cancelAbort.signal,
          }),
        /aborted-during-cancel/,
      );
      assert.equal(cancelRetryCalls, 0);
    }

    // 3. onGetFailure: delivers exact error and throws AbortError on GET refresh failure and
    //    GET post-refresh 401; throws directly on POST failure; ignores pre-aborted GET;
    //    isolates throwing onGetFailure hooks so EventSource still receives AbortError.
    {
      const failing = createFakeAuthProvider({
        access_token: "tok-1",
        refresh_token: "rt-1",
        token_type: "Bearer",
      });
      const reported: unknown[] = [];
      let authCalls = 0;
      const sseWrapped = createOAuthRefreshFetch({
        serverUrl: "https://mcp.example.com/sse",
        authProvider: failing.provider,
        onGetFailure: (err) => reported.push(err),
        baseFetch: async () => new Response("Unauthorized", { status: 401 }),
        runAuth: async () => {
          authCalls += 1;
          throw new AuthRequiredError("srv");
        },
      });

      await assert.rejects(
        () =>
          sseWrapped("https://mcp.example.com/sse", {
            method: "GET",
            headers: { Authorization: "Bearer tok-1" },
          }),
        (err: unknown) => err instanceof Error && err.name === "AbortError",
      );
      assert.equal(reported.length, 1);
      assert.ok(reported[0] instanceof AuthRequiredError);

      // POST throws original error directly without invoking onGetFailure
      await assert.rejects(
        () =>
          sseWrapped("https://mcp.example.com/messages", {
            method: "POST",
            headers: { Authorization: "Bearer tok-1" },
          }),
        (err: unknown) => err instanceof AuthRequiredError,
      );
      assert.equal(reported.length, 1);

      // Pre-aborted GET does not call runAuth or onGetFailure
      const abortedGet = new AbortController();
      abortedGet.abort(new Error("get-aborted"));
      const authBeforeAbort = authCalls;
      await assert.rejects(
        () =>
          sseWrapped("https://mcp.example.com/sse", {
            method: "GET",
            headers: { Authorization: "Bearer tok-1" },
            signal: abortedGet.signal,
          }),
        /get-aborted/,
      );
      assert.equal(authCalls, authBeforeAbort);
      assert.equal(reported.length, 1);

      // Throwing onGetFailure hook must still propagate AbortError to EventSource
      const throwingHookWrapped = createOAuthRefreshFetch({
        serverUrl: "https://mcp.example.com/sse",
        authProvider: failing.provider,
        onGetFailure: () => {
          throw new Error("onerror exploded");
        },
        baseFetch: async () => new Response("Unauthorized", { status: 401 }),
        runAuth: async () => {
          throw new AuthRequiredError("srv");
        },
      });
      await assert.rejects(
        () =>
          throwingHookWrapped("https://mcp.example.com/sse", {
            method: "GET",
            headers: { Authorization: "Bearer tok-1" },
          }),
        (err: unknown) => err instanceof Error && err.name === "AbortError",
      );

      // Post-refresh 401 on GET reports UnauthorizedError via onGetFailure and throws AbortError
      const always401Provider = createFakeAuthProvider({
        access_token: "tok-1",
        refresh_token: "rt-1",
        token_type: "Bearer",
      });
      const postRefreshReported: unknown[] = [];
      const ssePostRefresh401 = createOAuthRefreshFetch({
        serverUrl: "https://mcp.example.com/sse",
        authProvider: always401Provider.provider,
        onGetFailure: (err) => postRefreshReported.push(err),
        baseFetch: async () => new Response("Unauthorized", { status: 401 }),
        runAuth: async () => {
          always401Provider.setTokens({
            access_token: "tok-2",
            refresh_token: "rt-2",
            token_type: "Bearer",
          });
          return "AUTHORIZED";
        },
      });
      await assert.rejects(
        () =>
          ssePostRefresh401("https://mcp.example.com/sse", {
            method: "GET",
            headers: { Authorization: "Bearer tok-1" },
          }),
        (err: unknown) => err instanceof Error && err.name === "AbortError",
      );
      assert.equal(postRefreshReported.length, 1);
      assert.ok(postRefreshReported[0] instanceof UnauthorizedError);
    }
  });

  it("handles 3-way token-generation handoff and falls back to awaited token when peer cached rotated token in memory only", async () => {
    const coordinator = createOAuthRefreshCoordinator();
    const key = "shared-key";
    const provider1 = createFakeAuthProvider({
      access_token: "tok-1",
      refresh_token: "rt-1",
      token_type: "Bearer",
    });
    // Provider 2 still sees tok-1 from disk (simulating provider1 having cached tok-2 in memory under AuthLockError)
    const provider2 = createFakeAuthProvider({
      access_token: "tok-1",
      refresh_token: "rt-1",
      token_type: "Bearer",
    });

    const gate1 = createDeferred<void>();
    const gate2 = createDeferred<void>();
    let authCount = 0;

    const makeFetch = (fake: ReturnType<typeof createFakeAuthProvider>) =>
      createOAuthRefreshFetch({
        serverUrl: "https://mcp.example.com/mcp",
        authProvider: fake.provider,
        coordinator,
        coordinatorKey: key,
        baseFetch: async (_input, init) => {
          const auth = new Headers(init?.headers).get("authorization");
          if (auth === "Bearer tok-2" || auth === "Bearer tok-3") {
            return new Response(auth, { status: 200 });
          }
          return new Response("Unauthorized", { status: 401 });
        },
        runAuth: async () => {
          authCount += 1;
          if (authCount === 1) {
            await gate1.promise;
            fake.setTokens({
              access_token: "tok-2",
              refresh_token: "rt-2",
              token_type: "Bearer",
            });
          } else {
            await gate2.promise;
            fake.setTokens({
              access_token: "tok-3",
              refresh_token: "rt-3",
              token_type: "Bearer",
            });
          }
          return "AUTHORIZED";
        },
      });

    const fetch1 = makeFetch(provider1);
    const fetch2 = makeFetch(provider2);

    // 1. Provider 1 starts tok-1 -> tok-2; Provider 2 (whose disk still shows tok-1) joins it
    const p1 = fetch1("https://mcp.example.com/mcp", {
      method: "POST",
      headers: { Authorization: "Bearer tok-1" },
    });
    const p2 = fetch2("https://mcp.example.com/mcp", {
      method: "POST",
      headers: { Authorization: "Bearer tok-1" },
    });

    // Also simulate two callers with tok-2 arriving while tok-1 -> tok-2 is STILL in flight
    const fetch3 = createOAuthRefreshFetch({
      serverUrl: "https://mcp.example.com/mcp",
      authProvider: provider1.provider,
      coordinator,
      coordinatorKey: key,
      baseFetch: async (_input, init) => {
        const auth = new Headers(init?.headers).get("authorization");
        return auth === "Bearer tok-3"
          ? new Response("tok-3-ok", { status: 200 })
          : new Response("Unauthorized", { status: 401 });
      },
      runAuth: async () => {
        authCount += 1;
        await gate2.promise;
        provider1.setTokens({
          access_token: "tok-3",
          refresh_token: "rt-3",
          token_type: "Bearer",
        });
        return "AUTHORIZED";
      },
    });
    const p3 = fetch3("https://mcp.example.com/mcp", {
      method: "POST",
      headers: { Authorization: "Bearer tok-2" },
    });
    const p4 = fetch3("https://mcp.example.com/mcp", {
      method: "POST",
      headers: { Authorization: "Bearer tok-2" },
    });

    gate1.resolve();
    const [r1, r2] = await Promise.all([p1, p2]);
    assert.equal(await r1.text(), "Bearer tok-2");
    // Provider 2 fell back to awaited "tok-2" instead of stale disk "tok-1"!
    assert.equal(await r2.text(), "Bearer tok-2");

    gate2.resolve();
    const [r3, r4] = await Promise.all([p3, p4]);
    assert.equal(await r3.text(), "tok-3-ok");
    assert.equal(await r4.text(), "tok-3-ok");
    // Exactly 1 refresh for tok-1 -> tok-2 and 1 shared refresh for tok-2 -> tok-3
    assert.equal(authCount, 2);
  });

  it("lets a newer-generation caller recover when an older-generation in-flight refresh rejects, and treats body: null as replayable", async () => {
    const coordinator = createOAuthRefreshCoordinator();
    const key = "reject-handoff";
    const tok1Started = createDeferred<void>();
    const rejectTok1 = createDeferred<void>();
    const provider1 = createFakeAuthProvider({
      access_token: "tok-1",
      refresh_token: "rt-1",
      token_type: "Bearer",
    });
    const provider2 = createFakeAuthProvider({
      access_token: "tok-2",
      refresh_token: "rt-2",
      token_type: "Bearer",
    });

    let tok1AuthCalls = 0;
    let tok2AuthCalls = 0;

    const fetch1 = createOAuthRefreshFetch({
      serverUrl: "https://mcp.example.com/mcp",
      authProvider: provider1.provider,
      coordinator,
      coordinatorKey: key,
      baseFetch: async () => new Response("Unauthorized", { status: 401 }),
      runAuth: async () => {
        tok1AuthCalls += 1;
        tok1Started.resolve();
        await rejectTok1.promise;
        throw new AuthRequiredError("srv");
      },
    });
    const fetch2 = createOAuthRefreshFetch({
      serverUrl: "https://mcp.example.com/mcp",
      authProvider: provider2.provider,
      coordinator,
      coordinatorKey: key,
      baseFetch: async (_input, init) => {
        const auth = new Headers(init?.headers).get("authorization");
        return auth === "Bearer tok-3"
          ? new Response("tok-3-recovered", { status: 200 })
          : new Response("Unauthorized", { status: 401 });
      },
      runAuth: async () => {
        tok2AuthCalls += 1;
        provider2.setTokens({
          access_token: "tok-3",
          refresh_token: "rt-3",
          token_type: "Bearer",
        });
        return "AUTHORIZED";
      },
    });

    const p1a = fetch1("https://mcp.example.com/mcp", {
      method: "POST",
      headers: { Authorization: "Bearer tok-1" },
    });
    await tok1Started.promise;
    // Same-generation peer should propagate the tok-1 failure without calling runAuth again
    const p1b = fetch1("https://mcp.example.com/mcp", {
      method: "POST",
      headers: { Authorization: "Bearer tok-1" },
    });
    // Newer-generation caller with body: null should survive tok-1's rejection and refresh tok-2 -> tok-3
    const p2 = fetch2("https://mcp.example.com/mcp", {
      method: "GET",
      body: null,
      headers: { Authorization: "Bearer tok-2" },
    });
    // Aborted newer-generation caller should propagate its own abort immediately
    const abortCtrl = new AbortController();
    const p2Aborted = fetch2("https://mcp.example.com/mcp", {
      method: "GET",
      headers: { Authorization: "Bearer tok-2" },
      signal: abortCtrl.signal,
    });
    abortCtrl.abort(new Error("tok2-aborted"));
    await assert.rejects(() => p2Aborted, /tok2-aborted/);

    rejectTok1.resolve();
    await assert.rejects(() => p1a, (err: unknown) => err instanceof AuthRequiredError);
    await assert.rejects(() => p1b, (err: unknown) => err instanceof AuthRequiredError);
    const res2 = await p2;
    assert.equal(res2.status, 200);
    assert.equal(await res2.text(), "tok-3-recovered");
    assert.equal(tok1AuthCalls, 1);
    assert.equal(tok2AuthCalls, 1);
  });
});

