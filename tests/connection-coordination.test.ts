import { describe, it } from "node:test";
import type { IncomingMessage, ServerResponse } from "node:http";
import assert from "node:assert/strict";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import type { Socket } from "node:net";
import type { Client } from "@modelcontextprotocol/sdk/client/index.js";
import type { ToolDefinition } from "@earendil-works/pi-coding-agent";
import {
  asExtensionAPI,
  createMockContext,
  createStrictMap,
  type MockEventHandler,
  type MockTool,
} from "./helpers/mock-extension.js";
import { ServerManager } from "../src/server-manager.js";
import { ToolBridge, type PiExtensionAPI } from "../src/tool-bridge.js";
import { AuthRequiredError, McpOAuthProvider, acquireAuthLock, getAuthStatus, resetAuth } from "../src/oauth-provider.js";
import { ConnectionCoordinator } from "../src/connection-coordinator.js";
import { McpError, AuthCancelledError, AuthLockError } from "../src/errors.js";
import {
  collectServerStatus,
  formatServerDetail,
  toStatusRow,
} from "../src/server-status.js";
import { withExtensionServers } from "../src/server-provenance.js";
import { setDiagnosticUi } from "../src/debug-log.js";
import type { McpConfig } from "../src/config.js";

const mockServer = join(dirname(fileURLToPath(import.meta.url)), "mock-server.ts");
function config(command = "node", maxRetries = 0): McpConfig {
  return {
    settings: { toolPrefix: "mcp", requestTimeoutMs: 3000, maxRetries },
    mcpServers: { lazy: { lifecycle: "lazy", transport: "stdio", command, args: ["--import", "tsx/esm", mockServer] } },
  };
}
function gate() {
  let release!: () => void;
  const promise = new Promise<void>((resolve) => { release = resolve; });
  return { promise, release };
}

function makeBridgeApi(
  onRegister: (t: ToolDefinition) => void,
  getActive: () => string[],
  setActive: (names: string[]) => void,
): PiExtensionAPI {
  return {
    registerTool: (t) => {
      onRegister(t as ToolDefinition);
    },
    getActiveTools: getActive,
    setActiveTools: setActive,
  };
}

function makeLockedOAuthManager(): ServerManager {
  return new ServerManager({
    settings: { toolPrefix: "mcp", requestTimeoutMs: 1000, maxRetries: 0 },
    mcpServers: {
      locked: {
        lifecycle: "lazy",
        transport: "streamable-http",
        url: "https://example.invalid/mcp",
        args: [],
        auth: { type: "oauth" },
      },
    },
  });
}

describe("authorization lock status (issue #356)", () => {
  for (const reset of [false, true]) {
    it(`preserves lock contention in /mcp and mcp_status after ${reset ? "reset" : "normal"} auth`, async () => {
      const manager = makeLockedOAuthManager();
      const authRequired = new AuthRequiredError("locked");
      const authLocked = new AuthLockError("locked", "PID 4242");
      manager.startServer = async () => {
        manager.getServer("locked")!.lastError = authRequired;
        throw authRequired;
      };
      manager.stopServer = async () => {
        const server = manager.getServer("locked")!;
        server.state = "stopped";
        server.lastError = null;
      };

      const coordinator = new ConnectionCoordinator({
        manager,
        bridge: { deactivateServer: () => {} } as unknown as ToolBridge,
        getConfig: () => ({
          settings: { toolPrefix: "mcp", requestTimeoutMs: 1000, maxRetries: 0 },
          mcpServers: {},
        }),
        authorize: async () => { throw authLocked; },
        stopCallbackServer: async () => {},
      });
      const ctx = createMockContext({ cwd: process.cwd(), hasUI: true });
      await assert.rejects(coordinator.connect("locked", ctx, { reset }), (error: unknown) => error === authLocked);

      const server = manager.getServer("locked")!;
      assert.equal(server.lastError, authLocked, "lock error must remain available for /mcp and mcp_status");

      const provenance = withExtensionServers(
        {
          origins: { locked: "global" },
          projectConfigPath: "/work/.pi/mcp.json",
          projectConfigIncluded: true,
        },
        [],
      );
      const snapshot = await collectServerStatus({
        server,
        tools: { discovered: 0, active: 0, expected: 0 },
        source: "global",
        recentOutput: "(no stderr output from locked)",
        readAuthStatus: async () => null,
      });
      const detail = formatServerDetail(snapshot, provenance);
      assert.match(detail, /^Last error: Another Pi process \(PID 4242\) is authorizing locked\./m);
      assert.match(detail, /^Hint: another Pi process is authorizing locked; retry once it finishes$/m);
      assert.doesNotMatch(detail, /run \/mcp:auth locked/);

      const row = toStatusRow(snapshot);
      assert.equal(row.error, "Another Pi process is authorizing this server; retry after it finishes");
    });
  }

  it("does not write a stale AuthLockError after the connect attempt is cancelled", async () => {
    const manager = makeLockedOAuthManager();
    const authRequired = new AuthRequiredError("locked");
    const authLocked = new AuthLockError("locked", "PID 4242");
    const authEntered = gate();
    let rejectAuthorize!: (err: Error) => void;
    const authDeferred = new Promise<void>((_resolve, reject) => {
      rejectAuthorize = reject;
    });
    manager.startServer = async () => {
      manager.getServer("locked")!.lastError = authRequired;
      throw authRequired;
    };

    const coordinator = new ConnectionCoordinator({
      manager,
      bridge: { deactivateServer: () => {} } as unknown as ToolBridge,
      getConfig: () => ({
        settings: { toolPrefix: "mcp", requestTimeoutMs: 1000, maxRetries: 0 },
        mcpServers: {},
      }),
      authorize: async () => {
        authEntered.release();
        await authDeferred;
      },
      stopCallbackServer: async () => {},
    });

    const ctx = createMockContext({ cwd: process.cwd(), hasUI: true });
    const connectPromise = coordinator.connect("locked", ctx);
    await authEntered.promise;

    // Simulate `/mcp:stop` cancelling the attempt and clearing lastError before authorize() settles.
    coordinator.cancelServer("locked");
    manager.getServer("locked")!.lastError = null;
    rejectAuthorize(authLocked);

    await assert.rejects(connectPromise, AuthCancelledError);
    assert.equal(manager.getServer("locked")?.lastError, null);
  });

  it("keeps non-lock auth errors untouched and clears a stale AuthLockError on uncontended step-up retries", async () => {
    const manager = makeLockedOAuthManager();
    const server = manager.getServer("locked")!;
    const authRequired = new AuthRequiredError("locked");
    const authLocked = new AuthLockError("locked", "PID 4242");
    let authFailure: Error = new McpError("token exchange failed", "locked", "auth");

    manager.startServer = async () => {
      server.lastError = authRequired;
      throw authRequired;
    };

    const coordinator = new ConnectionCoordinator({
      manager,
      bridge: { deactivateServer: () => {} } as unknown as ToolBridge,
      getConfig: () => ({
        settings: { toolPrefix: "mcp", requestTimeoutMs: 1000, maxRetries: 0 },
        mcpServers: {},
      }),
      authorize: async () => { throw authFailure; },
      stopCallbackServer: async () => {},
    });
    const ctx = createMockContext({ cwd: process.cwd(), hasUI: true });

    // Normal auth failing with a non-lock error preserves the existing AuthRequiredError.
    await assert.rejects(coordinator.connect("locked", ctx), (err: unknown) => err === authFailure);
    assert.equal(server.lastError, authRequired);

    // Pending 403 insufficient_scope skips startServer() on retries: lock contention sets AuthLockError,
    // and a later uncontended dialog cancellation clears the stale lock error back to AuthRequiredError.
    server.pendingAuthChallenge = {
      serverUrl: "https://example.invalid/mcp",
      error: "insufficient_scope",
      scope: "write",
    };
    authFailure = authLocked;
    await assert.rejects(coordinator.connect("locked", ctx), (err: unknown) => err === authLocked);
    assert.equal(server.lastError, authLocked);

    authFailure = new AuthCancelledError("locked");
    await assert.rejects(coordinator.connect("locked", ctx), AuthCancelledError);
    assert.ok(server.lastError instanceof AuthRequiredError);
    assert.equal(server.lastError instanceof AuthLockError, false);
  });

  it("ServerManager.recordServerError only updates stopped servers", () => {
    const manager = makeLockedOAuthManager();
    const server = manager.getServer("locked")!;
    const authLocked = new AuthLockError("locked");

    manager.recordServerError("missing", authLocked);
    assert.equal(server.lastError, null);

    server.state = "starting";
    manager.recordServerError("locked", authLocked);
    assert.equal(server.lastError, null);

    server.state = "ready";
    manager.recordServerError("locked", authLocked);
    assert.equal(server.lastError, null);

    server.state = "stopped";
    manager.recordServerError("locked", authLocked);
    assert.equal(server.lastError, authLocked);
  });
});

describe("coordinated connections", () => {
  it("shares readiness including discovery and activates a lazy server only when requested", async () => {
    const tools: ToolDefinition[] = [];
    let active: string[] = [];
    const pi = makeBridgeApi(
      (tool) => tools.push(tool),
      () => active,
      (names) => { active = names; },
    );
    const manager = new ServerManager(config());
    const bridge = new ToolBridge(config().settings, pi);
    const discovery = gate();
    manager.setToolRefreshCallback(async (name, client, options) => {
      await discovery.promise;
      await bridge.refreshTools(name, client, () => manager.getServer(name)?.state !== "stopped", options);
    });
    try {
      assert.equal(manager.getServer("lazy")?.state, "stopped");
      assert.equal(tools.length, 0);
      const first = manager.startServer("lazy", process.cwd());
      const second = manager.startServer("lazy", process.cwd());
      await new Promise((resolve) => setTimeout(resolve, 300));
      assert.equal(manager.getServer("lazy")?.state, "starting");
      assert.equal(active.length, 0);
      discovery.release();
      await Promise.all([first, second]);
      assert.equal(manager.getServer("lazy")?.state, "ready");
      assert.ok(active.some((name) => name.includes("echo")));
      assert.equal(tools.filter((tool) => tool.name.includes("echo")).length, 1);
    } finally { discovery.release(); await manager.shutdownAll(); }
  });

  it("reports exhausted retries and preserves failure status", async () => {
    const retryableConfig: McpConfig = {
      settings: { toolPrefix: "mcp", requestTimeoutMs: 3000, maxRetries: 0 },
      mcpServers: { lazy: { lifecycle: "lazy", transport: "stdio", command: process.execPath, args: ["-e", "process.exit(1)"] } },
    };
    const manager = new ServerManager(retryableConfig);
    await assert.rejects(manager.startServer("lazy", process.cwd()), /Connection failed after 0 retries/);
    assert.equal(manager.getServer("lazy")?.state, "stopped");
    assert.ok(manager.getServer("lazy")?.lastError);
  });

  it("stop during retry delay cancels the pending retry and rejects all waiters", async () => {
    const retryableConfig: McpConfig = {
      settings: { toolPrefix: "mcp", requestTimeoutMs: 3000, maxRetries: 1 },
      mcpServers: { lazy: { lifecycle: "lazy", transport: "stdio", command: process.execPath, args: ["-e", "process.exit(1)"] } },
    };
    const manager = new ServerManager(retryableConfig);
    const first = manager.startServer("lazy", process.cwd());
    const second = manager.startServer("lazy", process.cwd());
    const failures = Promise.allSettled([first, second]);
    for (let i = 0; i < 100 && !manager.getServer("lazy")?.retryTimer; i++) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    assert.ok(manager.getServer("lazy")?.retryTimer);
    await manager.stopServer("lazy");
    const results = await failures;
    assert.ok(results.every((result) => result.status === "rejected"));
    assert.equal(manager.getServer("lazy")?.retryTimer, null);
    assert.equal(manager.getServer("lazy")?.state, "stopped");
  });

  it("stop during discovery prevents late readiness and activation", async () => {
    const manager = new ServerManager(config());
    const discovery = gate();
    let activated = false;
    manager.setToolRefreshCallback(async () => { await discovery.promise; if (manager.getServer("lazy")?.state !== "stopped") activated = true; });
    const start = manager.startServer("lazy", process.cwd());
    const result = assert.rejects(start, /cancelled/);
    for (let i = 0; i < 100 && !manager.getServer("lazy")?.client; i++) await new Promise((resolve) => setTimeout(resolve, 10));
    assert.ok(manager.getServer("lazy")?.client);
    await manager.stopServer("lazy");
    discovery.release();
    await result;
    assert.equal(activated, false);
    assert.equal(manager.getServer("lazy")?.state, "stopped");
  });
});

describe("isolated OAuth storage", () => {
  it("silent attempts never replace PKCE and stored tokens survive until explicit reset", async () => {
    const dir = await mkdtemp(join(tmpdir(), "pi-mcp-auth-lock-"));
    try {
      const interactive = new McpOAuthProvider({ serverName: "test", authConfig: { clientId: "local" }, storageDir: dir, mode: "interactive" });
      const silent = new McpOAuthProvider({ serverName: "test", authConfig: { clientId: "local" }, storageDir: dir, mode: "silent" });
      await interactive.saveCodeVerifier("original");
      await interactive.saveTokens({ access_token: "stored", token_type: "Bearer" });
      await assert.rejects(silent.saveCodeVerifier("other"), AuthRequiredError);
      assert.equal(await interactive.codeVerifier(), "original");
      await assert.rejects(silent.codeVerifier(), /No PKCE code verifier/);
      assert.equal((await silent.tokens())?.access_token, "stored");
      const unlock = await acquireAuthLock("test", dir);
      await assert.rejects(acquireAuthLock("test", dir), /Another Pi process/);
      await silent.saveTokens({ access_token: "other", token_type: "Bearer" });
      assert.equal((await silent.tokens())?.access_token, "other");
      await unlock();
      assert.equal((await getAuthStatus("test", dir))?.hasTokens, true);
      await resetAuth("test", dir);
      assert.equal(await getAuthStatus("test", dir), null);
    } finally { await rm(dir, { recursive: true, force: true }); }
  });
});

it("does not retry an OAuth browser challenge or alter stored PKCE during a silent connect", async () => {
  const { createServer } = await import("node:http");
  const dir = await mkdtemp(join(tmpdir(), "pi-mcp-local-auth-"));
  let requests = 0;
  let base = "";
  const listener = createServer((req, res) => {
    if (req.url === "/.well-known/oauth-protected-resource/mcp" || req.url === "/.well-known/oauth-protected-resource") {
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify({ resource: `${base}/mcp`, authorization_servers: [base] }));
    } else if (req.url === "/.well-known/oauth-authorization-server") {
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify({ issuer: base, authorization_endpoint: `${base}/authorize`, token_endpoint: `${base}/token`, response_types_supported: ["code"], code_challenge_methods_supported: ["S256"] }));
    } else {
      requests++;
      res.writeHead(401, { "WWW-Authenticate": "Bearer" });
      res.end("auth required");
    }
  });
  await new Promise<void>((resolve) => listener.listen(0, "127.0.0.1", resolve));
  const address = listener.address();
  assert.ok(address && typeof address === "object");
  base = `http://127.0.0.1:${address.port}`;
  const manager = new ServerManager({
    settings: { toolPrefix: "mcp", requestTimeoutMs: 2000, maxRetries: 2 },
    mcpServers: { local: { lifecycle: "lazy", transport: "streamable-http", url: `${base}/mcp`, args: [], auth: { type: "oauth", clientId: "local-client" } } },
  }, dir);
  const provider = new McpOAuthProvider({ serverName: "local", authConfig: { clientId: "local-client" }, storageDir: dir });
  try {
    await provider.saveCodeVerifier("existing-flow");
    await assert.rejects(manager.startServer("local", process.cwd()), AuthRequiredError);
    assert.equal(requests, 1);
    assert.equal(manager.getServer("local")?.retryCount, 0);
    assert.equal(await provider.codeVerifier(), "existing-flow");
  } finally {
    await manager.shutdownAll();
    await new Promise<void>((resolve) => listener.close(() => resolve()));
    await rm(dir, { recursive: true, force: true });
  }
});

it("should fail immediately with AuthRequiredError and transition connectRequested into interactive OAuth when an OAuth server returns HTTP 401 after silent auth", async () => {
  // Arrange
  const { createServer } = await import("node:http");
  const { mkdir, writeFile } = await import("node:fs/promises");
  const { default: extension } = await import("../src/index.js");
  const dir = await mkdtemp(join(tmpdir(), "pi-mcp-issue1-auth-"));
  const authDir = join(dir, "auth");
  let base = "";
  let unauthorizedMcpPosts = 0;
  let allowNextRefresh = true;

  const listener = createServer((req, res) => {
    if (req.url === "/.well-known/oauth-protected-resource/mcp" || req.url === "/.well-known/oauth-protected-resource") {
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify({ resource: `${base}/mcp`, authorization_servers: [base] }));
      return;
    }
    if (req.url === "/.well-known/oauth-authorization-server") {
      res.setHeader("content-type", "application/json");
      res.end(
        JSON.stringify({
          issuer: base,
          authorization_endpoint: `${base}/authorize`,
          token_endpoint: `${base}/token`,
          response_types_supported: ["code"],
          grant_types_supported: ["authorization_code", "refresh_token"],
          code_challenge_methods_supported: ["S256"],
        }),
      );
      return;
    }
    if (req.url === "/token" && req.method === "POST") {
      let body = "";
      req.on("data", (chunk) => { body += chunk.toString(); });
      req.on("end", () => {
        const params = new URLSearchParams(body);
        res.setHeader("content-type", "application/json");
        if (params.get("grant_type") === "refresh_token") {
          if (allowNextRefresh) {
            allowNextRefresh = false;
            // Silent refresh succeeds at the token endpoint, but the resource server will still reject this token with 401
            res.end(JSON.stringify({ access_token: "still-rejected-token", token_type: "Bearer" }));
          } else {
            res.writeHead(400);
            res.end(JSON.stringify({ error: "invalid_grant" }));
          }
        } else {
          res.end(JSON.stringify({ access_token: "interactive-valid-token", token_type: "Bearer" }));
        }
      });
      return;
    }
    if (req.url === "/mcp") {
      if (req.method === "GET") {
        res.writeHead(405, { Allow: "POST" });
        res.end();
        return;
      }
      if (req.headers.authorization !== "Bearer interactive-valid-token") {
        unauthorizedMcpPosts++;
        res.writeHead(401, { "WWW-Authenticate": "Bearer" });
        res.end("Unauthorized");
        return;
      }
      let body = "";
      req.on("data", (chunk) => { body += chunk.toString(); });
      req.on("end", () => {
        const msg = JSON.parse(body);
        if (msg.method === "initialize") {
          res.writeHead(200, { "content-type": "application/json" });
          res.end(
            JSON.stringify({
              jsonrpc: "2.0",
              id: msg.id,
              result: {
                protocolVersion: "2025-03-26",
                capabilities: { tools: {} },
                serverInfo: { name: "mock-oauth", version: "1.0.0" },
              },
            }),
          );
        } else if (msg.method === "notifications/initialized") {
          res.writeHead(202);
          res.end();
        } else if (msg.method === "tools/list") {
          res.writeHead(200, { "content-type": "application/json" });
          res.end(
            JSON.stringify({
              jsonrpc: "2.0",
              id: msg.id,
              result: {
                tools: [
                  {
                    name: "ping_tool",
                    description: "Ping",
                    inputSchema: { type: "object", properties: {} },
                  },
                ],
              },
            }),
          );
        } else {
          res.writeHead(400);
          res.end();
        }
      });
      return;
    }
    res.writeHead(404);
    res.end();
  });

  await new Promise<void>((resolve) => listener.listen(0, "127.0.0.1", resolve));
  const address = listener.address();
  assert.ok(address && typeof address === "object");
  base = `http://127.0.0.1:${address.port}`;

  const manager = new ServerManager(
    {
      settings: { toolPrefix: "mcp", requestTimeoutMs: 2000, maxRetries: 2 },
      mcpServers: {
        local: {
          lifecycle: "lazy",
          transport: "streamable-http",
          url: `${base}/mcp`,
          args: [],
          auth: { type: "oauth", clientId: "local-client" },
        },
      },
    },
    authDir,
  );
  const provider = new McpOAuthProvider({ serverName: "local", authConfig: { clientId: "local-client" }, storageDir: authDir });
  const events = createStrictMap<string, MockEventHandler>();

  try {
    await provider.saveTokens({
      access_token: "initial-expired-token",
      refresh_token: "refresh-1",
      token_type: "Bearer",
    });

    // Act (Part 1: direct startServer fails fast with AuthRequiredError and retryCount === 0)
    await assert.rejects(manager.startServer("local", process.cwd()), AuthRequiredError);

    // Assert (Part 1)
    assert.equal(manager.getServer("local")?.retryCount, 0);
    assert.equal(manager.getServer("local")?.state, "stopped");
    assert.ok(manager.getServer("local")?.lastError instanceof AuthRequiredError);
    assert.equal(unauthorizedMcpPosts, 2);

    // Arrange (Part 2: seed refresh_token again so connectRequested hits the same post-silent-auth 401 and transitions to interactive OAuth)
    allowNextRefresh = true;
    await provider.saveTokens({
      access_token: "initial-expired-token",
      refresh_token: "refresh-1",
      token_type: "Bearer",
    });

    const tools = createStrictMap<string, MockTool>();
    let activeTools: string[] = [];
    let browserOpened = 0;
    const pi = asExtensionAPI({
      registerTool: (tool) => tools.set(tool.name, tool),
      registerCommand: () => {},
      on: (name, handler) => events.set(name, handler),
      getActiveTools: () => activeTools,
      setActiveTools: (names: string[]) => { activeTools = names; },
    });
    const ctx = createMockContext({
      cwd: dir,
      hasUI: true,
      ui: {
        notify: () => {},
        select: (_title: string, _options: string[], opts?: { signal?: AbortSignal }) =>
          new Promise<string | undefined>((resolve) => {
            opts?.signal?.addEventListener("abort", () => resolve(undefined));
          }),
      },
    });

    await mkdir(join(dir, ".pi"));
    await writeFile(
      join(dir, ".pi", "mcp.json"),
      JSON.stringify({
        settings: { maxRetries: 2 },
        mcpServers: {
          local: {
            lifecycle: "lazy",
            transport: "streamable-http",
            url: `${base}/mcp`,
            auth: { type: "oauth", clientId: "local-client" },
          },
        },
      }),
    );

    await extension(pi, {
      bootstrapCwd: dir,
      globalConfigPath: join(dir, "no-global.json"),
      authStorageDir: authDir,
      browserOpen: (url: string) => {
        browserOpened++;
        const authUrl = new URL(url);
        const state = authUrl.searchParams.get("state");
        const callbackTarget = authUrl.searchParams.get("redirect_uri");
        assert.ok(state && callbackTarget);
        void fetch(`${callbackTarget}?code=interactive-code&state=${encodeURIComponent(state)}`);
      },
    });
    await events.get("session_start")({}, ctx);

    // Act (Part 2: connectRequested transitions into interactive OAuth and completes connection)
    const connectResult = await tools.get("mcp_connect").execute("", { name: "local" }, undefined, undefined, ctx);

    // Assert (Part 2)
    assert.equal(browserOpened, 1);
    assert.match(connectResult.content[0].text, /MCP server local ready/);
    assert.ok(activeTools.some((name) => name.includes("ping_tool")));
  } finally {
    await events.get("session_shutdown")?.({}, { cwd: dir, hasUI: false, ui: { notify: () => {} } });
    await manager.shutdownAll();
    listener.closeAllConnections();
    await new Promise<void>((resolve) => listener.close(() => resolve()));
    await rm(dir, { recursive: true, force: true });
  }
});

it("stop during a pending handshake prevents late readiness", async () => {
  const { createServer } = await import("node:http");
  const entered = gate();
  const response = gate();
  const handleHandshake = async (_req: IncomingMessage, res: ServerResponse): Promise<void> => {
    entered.release();
    await response.promise;
    if (!res.destroyed) {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ jsonrpc: "2.0", id: 0, result: { protocolVersion: "2025-03-26", capabilities: {}, serverInfo: { name: "mock", version: "1" } } }));
    }
  };
  const listener = createServer((_req, res) => {
    void handleHandshake(_req, res);
  });
  await new Promise<void>((resolve) => listener.listen(0, "127.0.0.1", resolve));
  const address = listener.address();
  assert.ok(address && typeof address === "object");
  const manager = new ServerManager({
    settings: { toolPrefix: "mcp", requestTimeoutMs: 1000, maxRetries: 0 },
    mcpServers: { delayed: { lifecycle: "lazy", transport: "streamable-http", url: `http://127.0.0.1:${address.port}/mcp`, args: [] } },
  });
  try {
    const attempt = manager.startServer("delayed", process.cwd());
    const failure = assert.rejects(attempt, /cancelled/);
    await entered.promise;
    await manager.stopServer("delayed");
    response.release();
    await failure;
    assert.equal(manager.getServer("delayed")?.state, "stopped");
  } finally {
    response.release();
    await manager.shutdownAll();
    listener.closeAllConnections();
    await new Promise<void>((resolve) => listener.close(() => resolve()));
  }
});

for (const externalAction of ["stop", "shutdown"] as const) {
  it(`does not reconnect after external ${externalAction} during health cleanup`, async () => {
    const cfg = config();
    cfg.mcpServers.lazy!.healthCheckIntervalMs = 10;
    const manager = new ServerManager(cfg);
    const closeEntered = gate();
    const releaseClose = gate();
    const closeFinished = gate();
    try {
      await manager.startServer("lazy", process.cwd());
      const client = manager.getServer("lazy")!.client!;
      const originalClose = client.close.bind(client);
      client.ping = async () => { throw new Error("mock ping failed"); };
      client.close = async () => {
        closeEntered.release();
        await releaseClose.promise;
        try { await originalClose(); }
        finally { closeFinished.release(); }
      };
      let recoveryStarts = 0;
      const originalStart = manager.startServer.bind(manager);
      manager.startServer = async (...args) => { recoveryStarts++; return originalStart(...args); };
      await closeEntered.promise;
      if (externalAction === "stop") await manager.stopServer("lazy");
      else await manager.shutdownAll();
      releaseClose.release();
      await closeFinished.promise;
      await new Promise<void>((resolve) => setImmediate(resolve));
      assert.equal(recoveryStarts, 0);
      assert.equal(manager.getServer("lazy")?.state, "stopped");
    } finally {
      releaseClose.release();
      await manager.shutdownAll();
    }
  });
}

it("still reconnects after health failure when no external stop occurs", async () => {
  const cfg = config();
  cfg.mcpServers.lazy!.healthCheckIntervalMs = 10;
  const manager = new ServerManager(cfg);
  const recovered = gate();
  try {
    await manager.startServer("lazy", process.cwd());
    const client = manager.getServer("lazy")!.client!;
    client.ping = async () => { throw new Error("mock ping failed"); };
    let recoveryStarts = 0;
    const originalStart = manager.startServer.bind(manager);
    manager.startServer = async (...args) => {
      recoveryStarts++;
      recovered.release();
      return originalStart(...args);
    };
    await recovered.promise;
    assert.equal(recoveryStarts, 1);
  } finally { await manager.shutdownAll(); }
});

it("deactivates tools and reconnects when the server process dies unexpectedly", async () => {
  const manager = new ServerManager(config());
  const stopped = gate();
  let stoppedCalls = 0;
  manager.setServerStoppedCallback(() => { stoppedCalls++; stopped.release(); });
  try {
    await manager.startServer("lazy", process.cwd());
    const firstClient = manager.getServer("lazy")!.client!;
    const firstPid = (firstClient.transport as unknown as { pid?: number }).pid;
    assert.ok(firstPid);
    process.kill(firstPid, "SIGKILL");
    await stopped.promise;
    assert.equal(stoppedCalls, 1);
    for (let i = 0; i < 500 && manager.getServer("lazy")?.state !== "ready"; i++) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    assert.equal(manager.getServer("lazy")?.state, "ready");
    assert.notEqual(manager.getServer("lazy")?.client, firstClient);
  } finally { await manager.shutdownAll(); }
});

it("does not reconnect after a deliberate stop", async () => {
  const manager = new ServerManager(config());
  try {
    await manager.startServer("lazy", process.cwd());
    let recoveryStarts = 0;
    const originalStart = manager.startServer.bind(manager);
    manager.startServer = async (...args) => { recoveryStarts++; return originalStart(...args); };
    await manager.stopServer("lazy");
    await new Promise((resolve) => setTimeout(resolve, 100));
    assert.equal(recoveryStarts, 0);
    assert.equal(manager.getServer("lazy")?.state, "stopped");
  } finally { await manager.shutdownAll(); }
});

it("should clear server.attempt and server.controller on stopServer and unblock pending SSE start() so subsequent startServer does not reuse aborted attempt (Issues 19.2, 20.1)", async () => {
  const { createServer } = await import("node:http");
  let allowEndpoint = false;
  const sockets = new Set<Socket>();

  const listener = createServer((req, res) => {
    if (req.url === "/sse" && req.method === "GET") {
      res.writeHead(200, {
        "Content-Type": "text/event-stream",
        "Cache-Control": "no-cache",
        Connection: "keep-alive",
      });
      if (allowEndpoint) {
        res.write("event: endpoint\ndata: /messages\n\n");
      } else {
        res.write(": waiting\n\n");
      }
      return;
    }
    if (req.url === "/messages" && req.method === "POST") {
      let body = "";
      req.on("data", (c) => { body += c.toString(); });
      req.on("end", () => {
        const msg = JSON.parse(body);
        res.writeHead(202);
        res.end();
        // Send response over SSE stream if needed — or we can test stop during start()
        void msg;
      });
      return;
    }
    res.writeHead(404);
    res.end();
  });
  listener.on("connection", (socket) => {
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
  });
  await new Promise<void>((resolve) => listener.listen(0, "127.0.0.1", resolve));
  const address = listener.address();
  assert.ok(address && typeof address === "object");

  const manager = new ServerManager({
    settings: { toolPrefix: "mcp", requestTimeoutMs: 5000, maxRetries: 0 },
    mcpServers: {
      sse: {
        lifecycle: "lazy",
        transport: "sse",
        url: `http://127.0.0.1:${address.port}/sse`,
        args: [],
      },
    },
  });

  try {
    const firstAttempt = manager.startServer("sse", process.cwd());
    const rejection = assert.rejects(firstAttempt, /cancelled/i);

    // Wait briefly for SSE request to connect
    await new Promise((resolve) => setTimeout(resolve, 40));
    await manager.stopServer("sse");
    await rejection;

    const srv = manager.getServer("sse");
    assert.equal(srv?.attempt, undefined);
    assert.equal(srv?.controller, undefined);
    assert.equal(srv?.state, "stopped");
  } finally {
    await manager.shutdownAll();
    for (const s of sockets) s.destroy();
    await new Promise<void>((resolve) => listener.close(() => resolve()));
  }
});

it("should cancel listAllTools and refreshTools with AuthCancelledError instead of wrapping in McpError('protocol') (Issue 19.2)", async () => {
  const { AuthCancelledError } = await import("../src/authorize-flow.js");
  const mockPi = {
    registerTool: () => {},
    getActiveTools: () => [],
    setActiveTools: () => {},
  };
  const bridge = new ToolBridge({ toolPrefix: "mcp", requestTimeoutMs: 5000, maxRetries: 0 }, mockPi);
  const controller = new AbortController();
  const listToolsEntered = gate();

  const slowClient = {
    listTools: (_params?: unknown, options?: { signal?: AbortSignal; timeout?: number }) =>
      new Promise((_resolve, reject) => {
        listToolsEntered.release();
        options?.signal?.addEventListener("abort", () => {
          const abortErr = new Error("This operation was aborted");
          abortErr.name = "AbortError";
          reject(abortErr);
        });
      }),
  } as unknown as Client;

  const refreshPromise = bridge.refreshTools("cancel-srv", slowClient, {
    requestTimeoutMs: 1234,
    signal: controller.signal,
  });
  await listToolsEntered.promise;
  controller.abort();

  await assert.rejects(
    refreshPromise,
    (err: unknown) => err instanceof AuthCancelledError,
  );
});

it("should report readiness through setServerReadyCallback and only report a mid-session 401 for a server that was serving requests (Issue 207)", async () => {
  const { createServer } = await import("node:http");
  const dir = await mkdtemp(join(tmpdir(), "pi-mcp-issue207-ready-"));

  const listener = createServer((req, res) => {
    if (req.url !== "/mcp" || req.method !== "POST") {
      res.writeHead(405);
      res.end();
      return;
    }
    let body = "";
    req.on("data", (c) => { body += c.toString(); });
    req.on("end", () => {
      const msg = JSON.parse(body);
      if (msg.method === "initialize") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            jsonrpc: "2.0",
            id: msg.id,
            result: {
              protocolVersion: "2025-03-26",
              capabilities: { tools: {} },
              serverInfo: { name: "ready-srv", version: "1.0.0" },
            },
          }),
        );
        return;
      }
      if (msg.method === "notifications/initialized") {
        res.writeHead(202);
        res.end();
        return;
      }
      if (msg.method === "tools/list") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            jsonrpc: "2.0",
            id: msg.id,
            result: { tools: [{ name: "ready_ping", inputSchema: { type: "object", properties: {} } }] },
          }),
        );
        return;
      }
      res.writeHead(400);
      res.end();
    });
  });
  await new Promise<void>((resolve) => listener.listen(0, "127.0.0.1", resolve));
  const address = listener.address();
  assert.ok(address && typeof address === "object");
  const baseUrl = `http://127.0.0.1:${address.port}/mcp`;

  const manager = new ServerManager(
    {
      settings: { toolPrefix: "mcp", requestTimeoutMs: 1000, maxRetries: 0 },
      mcpServers: {
        readySrv: {
          lifecycle: "lazy",
          transport: "streamable-http",
          url: baseUrl,
          args: [],
          auth: { type: "oauth", clientId: "cid" },
        },
      },
    },
    join(dir, "auth"),
  );

  try {
    const readyCalls: string[] = [];
    manager.setServerReadyCallback((name: string) => readyCalls.push(name));

    await manager.startServer("readySrv", dir);
    assert.deepEqual(readyCalls, ["readySrv"], "an explicit connect reports readiness");
    assert.equal(manager.getServer("readySrv")?.state, "ready");

    // A server that was serving requests lost its credentials mid-session: report it.
    const midSessionError = await manager.handleUnauthorizedServerError("readySrv");
    assert.ok(midSessionError instanceof AuthRequiredError);
    assert.equal(manager.getServer("readySrv")?.state, "stopped");
    assert.equal(manager.getServer("readySrv")?.lastError, midSessionError);

    // Already reported and already stopped: a second 401 must not report again.
    assert.equal(await manager.handleUnauthorizedServerError("readySrv"), undefined);

    // Unknown and non-OAuth servers have nothing to report.
    assert.equal(await manager.handleUnauthorizedServerError("nope"), undefined);
  } finally {
    await manager.shutdownAll();
    listener.closeAllConnections();
    await new Promise<void>((resolve) => listener.close(() => resolve()));
    await rm(dir, { recursive: true, force: true });
  }
});

/**
 * Fake streamable-http MCP endpoint whose `tools/list` can be switched to 401 on demand.
 */
async function startToolListServer(): Promise<{
  url: string;
  setToolsListUnauthorized: (value: boolean) => void;
  close: () => Promise<void>;
}> {
  const { createServer } = await import("node:http");
  let toolsListUnauthorized = false;
  const listener = createServer((req, res) => {
    if (req.url !== "/mcp" || req.method !== "POST") {
      res.writeHead(405);
      res.end();
      return;
    }
    let body = "";
    req.on("data", (c) => { body += c.toString(); });
    req.on("end", () => {
      const msg = JSON.parse(body);
      if (msg.method === "initialize") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            jsonrpc: "2.0",
            id: msg.id,
            result: {
              protocolVersion: "2025-03-26",
              capabilities: { tools: {} },
              serverInfo: { name: "list-srv", version: "1.0.0" },
            },
          }),
        );
        return;
      }
      if (msg.method === "notifications/initialized") {
        res.writeHead(202);
        res.end();
        return;
      }
      if (msg.method === "tools/list") {
        if (toolsListUnauthorized) {
          res.writeHead(401, { "WWW-Authenticate": "Bearer" });
          res.end(JSON.stringify({ error: "unauthorized" }));
          return;
        }
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            jsonrpc: "2.0",
            id: msg.id,
            result: { tools: [{ name: "list_ping", inputSchema: { type: "object", properties: {} } }] },
          }),
        );
        return;
      }
      res.writeHead(400);
      res.end();
    });
  });
  await new Promise<void>((resolve) => listener.listen(0, "127.0.0.1", resolve));
  const address = listener.address();
  assert.ok(address && typeof address === "object");
  return {
    url: `http://127.0.0.1:${address.port}/mcp`,
    setToolsListUnauthorized: (value: boolean) => { toolsListUnauthorized = value; },
    close: async () => {
      listener.closeAllConnections();
      await new Promise<void>((resolve) => listener.close(() => resolve()));
    },
  };
}

it("should classify a 401 on the initial tools/list as AuthRequiredError and still offer startup authorization (Issue 207)", async () => {
  const dir = await mkdtemp(join(tmpdir(), "pi-mcp-issue207-toolslist-"));
  const authDir = join(dir, "auth");
  const fake = await startToolListServer();
  fake.setToolsListUnauthorized(true);

  const manager = new ServerManager(
    {
      settings: { toolPrefix: "mcp", requestTimeoutMs: 1000, maxRetries: 0 },
      mcpServers: {
        listSrv: {
          lifecycle: "eager",
          transport: "streamable-http",
          url: fake.url,
          args: [],
          auth: { type: "oauth", clientId: "cid" },
        },
      },
    },
    authDir,
  );

  const bridge = new ToolBridge(
    { toolPrefix: "mcp", requestTimeoutMs: 1000, maxRetries: 0 },
    makeBridgeApi(() => {}, () => [], () => {}),
  );
  const warnings: string[] = [];
  manager.setToolRefreshCallback((name, client, options) => bridge.refreshTools(name, client, options));
  bridge.setAuthErrorCallback(async (name) => {
    // Same wiring as src/index.ts.
    const authError = await manager.handleUnauthorizedServerError(name);
    if (authError) warnings.push(name);
  });

  try {
    // Stale credentials on disk must still be invalidated by the auth failure.
    const seeder = new McpOAuthProvider({
      serverName: "listSrv",
      authConfig: { type: "oauth", clientId: "cid" },
      storageDir: authDir,
      serverUrl: fake.url,
    });
    await seeder.saveTokens({ access_token: "stale", refresh_token: "stale-refresh", token_type: "Bearer" });
    assert.equal((await getAuthStatus("listSrv", authDir, fake.url))?.hasTokens, true);

    // A 401 during discovery runs while the attempt is still "starting": the attempt must
    // report AuthRequiredError, not a cancelled connect.
    await assert.rejects(
      () => manager.startServer("listSrv", dir),
      (err: unknown) => {
        assert.equal(err instanceof AuthCancelledError, false, "a 401 is not a cancellation");
        assert.ok(err instanceof AuthRequiredError, `expected AuthRequiredError, got ${String(err)}`);
        return true;
      },
    );
    assert.equal(manager.getServer("listSrv")?.state, "stopped");
    assert.ok(manager.getServer("listSrv")?.lastError instanceof AuthRequiredError);
    assert.equal(
      Boolean((await getAuthStatus("listSrv", authDir, fake.url))?.hasTokens),
      false,
      "stale tokens must still be invalidated by the connect failure path",
    );

    // Mid-attempt the handler is a no-op (the attempt already reported the failure), so the
    // user is warned once, by the startup prompt path below — not twice.
    assert.deepEqual(warnings, [], "a connect-time 401 must not be reported through the auth callback");

    // The eager start must still offer interactive authorization instead of silently
    // swallowing a cancelled connect.
    const prompts: string[] = [];
    const statuses: Array<string | undefined> = [];
    const coordinator = new ConnectionCoordinator({
      manager,
      bridge: { deactivateServer: () => {}, removeServer: () => {} } as unknown as ToolBridge,
      getConfig: () => ({ settings: { toolPrefix: "mcp", requestTimeoutMs: 1000, maxRetries: 0 }, mcpServers: {} }),
      authorize: async () => {},
      stopCallbackServer: async () => {},
    });
    const ctx = createMockContext({
      cwd: dir,
      hasUI: true,
      ui: {
        notify: () => {},
        setStatus: (_key: string, value?: string) => statuses.push(value),
        select: async (title: string) => {
          prompts.push(title);
          return "Not now";
        },
      },
    });

    await coordinator.startEagerServers(
      [["listSrv", manager.getServer("listSrv")!.config]],
      ctx,
    );
    // The startup prompt turn is queued asynchronously (authQueue).
    await new Promise((r) => setTimeout(r, 50));
    assert.deepEqual(prompts, ["listSrv needs authorization"], "a 401 on tools/list must still prompt");
    assert.equal(statuses.at(-1), "run /mcp:auth listSrv");
  } finally {
    await manager.shutdownAll();
    await fake.close();
    await rm(dir, { recursive: true, force: true });
  }
});

it("should not toast a duplicate tools refresh failure when the refresh was a 401 or a cancellation (Issue 207)", async () => {
  const dir = await mkdtemp(join(tmpdir(), "pi-mcp-issue207-refresh-"));
  const fake = await startToolListServer();

  const manager = new ServerManager(
    {
      settings: { toolPrefix: "mcp", requestTimeoutMs: 1000, maxRetries: 0 },
      mcpServers: {
        listSrv: {
          lifecycle: "lazy",
          transport: "streamable-http",
          url: fake.url,
          args: [],
          auth: { type: "oauth", clientId: "cid" },
        },
      },
    },
    join(dir, "auth"),
  );

  const notifications: Array<{ message: string; level?: string }> = [];
  setDiagnosticUi({ notify: (message: string, level?: string) => notifications.push({ message, ...(level ? { level } : {}) }) }, true);
  let refreshMode: "401" | "cancelled" | "protocol" = "protocol";

  try {
    await manager.startServer("listSrv", dir);
    manager.setToolRefreshCallback(async (name: string) => {
      if (refreshMode === "cancelled") throw new AuthCancelledError(name);
      if (refreshMode === "protocol") throw new McpError("Failed to list tools", name, "protocol");
      // Mirror ToolBridge on a 401/403: report the auth failure, then surface the protocol error.
      await manager.handleUnauthorizedServerError(name);
      throw new McpError("Failed to list tools from listSrv: HTTP 401", name, "protocol");
    });

    const client = manager.getServer("listSrv")!.client!;
    const triggerListChanged = () =>
      (client as unknown as { _onnotification: (msg: unknown) => Promise<void> })._onnotification({
        jsonrpc: "2.0",
        method: "notifications/tools/list_changed",
      });

    // A cancelled refresh (e.g. /mcp:stop) must not toast.
    refreshMode = "cancelled";
    await triggerListChanged();
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(notifications.length, 0, "a cancelled refresh is not a failure");

    // A genuine refresh failure is still reported.
    refreshMode = "protocol";
    await triggerListChanged();
    await new Promise((r) => setTimeout(r, 20));
    assert.ok(
      notifications.some((n) => /Failed to refresh tools/.test(n.message)),
      `expected a refresh failure toast, got ${JSON.stringify(notifications)}`,
    );

    // A 401 during list_changed is covered by the re-auth warning; no second toast.
    notifications.length = 0;
    refreshMode = "401";
    await triggerListChanged();
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(manager.getServer("listSrv")?.state, "stopped");
    assert.ok(manager.getServer("listSrv")?.lastError instanceof AuthRequiredError);
    assert.equal(
      notifications.some((n) => /Failed to refresh tools/.test(n.message)),
      false,
      `unexpected duplicate toast: ${JSON.stringify(notifications)}`,
    );
  } finally {
    setDiagnosticUi(null, false);
    await manager.shutdownAll();
    await fake.close();
    await rm(dir, { recursive: true, force: true });
  }
});

it("should recover SSE and StreamableHTTP servers on unexpected transport errors while ignoring benign protocol warnings, and surface recovery failures via callback and UI notifications (Issue 20.2)", async () => {
  const { createServer } = await import("node:http");
  const { mkdir, writeFile } = await import("node:fs/promises");
  const { default: extension } = await import("../src/index.js");
  const dir = await mkdtemp(join(tmpdir(), "pi-mcp-issue20-2-"));

  let shouldFailConnect = false;
  let shouldRequireAuth = false;

  const listener = createServer((req, res) => {
    if (req.url === "/mcp") {
      if (req.method === "GET") {
        // Simulate a POST-only HTTP server (e.g. Express/Fastify app.post('/mcp')) returning 404 on GET
        res.writeHead(404);
        res.end("Not Found");
        return;
      }
      if (shouldRequireAuth) {
        res.writeHead(401, { "WWW-Authenticate": "Bearer" });
        res.end("Unauthorized");
        return;
      }
      if (shouldFailConnect) {
        res.writeHead(500);
        res.end("Internal Server Error");
        return;
      }
      let body = "";
      req.on("data", (c) => { body += c.toString(); });
      req.on("end", () => {
        const msg = JSON.parse(body);
        if (msg.method === "initialize") {
          res.writeHead(200, { "content-type": "application/json" });
          res.end(
            JSON.stringify({
              jsonrpc: "2.0",
              id: msg.id,
              result: {
                protocolVersion: "2025-03-26",
                capabilities: { tools: {} },
                serverInfo: { name: "http-srv", version: "1.0.0" },
              },
            }),
          );
        } else if (msg.method === "notifications/initialized") {
          res.writeHead(202);
          res.end();
        } else if (msg.method === "tools/list") {
          res.writeHead(200, { "content-type": "application/json" });
          res.end(
            JSON.stringify({
              jsonrpc: "2.0",
              id: msg.id,
              result: {
                tools: [{ name: "http_ping", inputSchema: { type: "object", properties: {} } }],
              },
            }),
          );
        } else if (msg.method === "ping") {
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: {} }));
        } else {
          res.writeHead(400);
          res.end();
        }
      });
      return;
    }
    res.writeHead(404);
    res.end();
  });

  await new Promise<void>((resolve) => listener.listen(0, "127.0.0.1", resolve));
  const address = listener.address();
  assert.ok(address && typeof address === "object");
  const baseUrl = `http://127.0.0.1:${address.port}/mcp`;

  const manager = new ServerManager({
    settings: { toolPrefix: "mcp", requestTimeoutMs: 1000, maxRetries: 0 },
    mcpServers: {
      httpSrv: {
        lifecycle: "lazy",
        transport: "streamable-http",
        url: baseUrl,
        args: [],
        auth: { type: "oauth", clientId: "cid" },
      },
    },
  }, join(dir, "auth"));

  try {
    await manager.startServer("httpSrv", dir);
    assert.equal(manager.getServer("httpSrv")?.state, "ready");
    const firstClient = manager.getServer("httpSrv")!.client!;

    // 1. Benign protocol errors and optional GET SSE probe failures must NOT trigger recovery
    let recoveryStarts = 0;
    const origStart = manager.startServer.bind(manager);
    const reconnected = gate();
    manager.startServer = async (...args) => {
      recoveryStarts++;
      const res = await origStart(...args);
      reconnected.release();
      return res;
    };

    firstClient.onerror?.(new Error("Received a response for an unknown message ID: 99"));
    firstClient.onerror?.(new Error("Uncaught error in notification handler: ZodError"));
    firstClient.onerror?.(new Error("Failed to open SSE stream: Method Not Allowed"));
    firstClient.onerror?.(new Error("Streamable HTTP error: Failed to open SSE stream: Bad Request"));
    await new Promise((r) => setTimeout(r, 30));
    assert.equal(recoveryStarts, 0, "Benign errors must not trigger recovery");
    assert.equal(manager.getServer("httpSrv")?.client, firstClient);

    // 2. Real stream disconnect error on ready streamable-http server triggers recovery
    firstClient.onerror?.(new Error("SSE stream disconnected: TypeError: terminated"));
    await reconnected.promise;
    assert.equal(recoveryStarts, 1);
    assert.equal(manager.getServer("httpSrv")?.state, "ready");

    // 3. Recovery failure invokes setRecoveryFailedCallback
    const recoveryFailedGate = gate();
    let failedServer = "";
    let failedErr: Error | undefined;
    manager.setRecoveryFailedCallback((srvName: string, err: Error) => {
      failedServer = srvName;
      failedErr = err;
      recoveryFailedGate.release();
    });

    shouldFailConnect = true;
    const secondClient = manager.getServer("httpSrv")!.client!;
    secondClient.onerror?.(new Error("Maximum reconnection attempts (0) exceeded."));
    await recoveryFailedGate.promise;
    assert.equal(failedServer, "httpSrv");
    assert.ok(failedErr);

    // 4. Verify src/index.ts wires setRecoveryFailedCallback to notify on auth vs connection errors
    shouldFailConnect = false;
    shouldRequireAuth = false;
    const events = createStrictMap<string, (event: unknown, ctx: unknown) => unknown>();
    const notifications: Array<{ msg: string; level?: string | undefined }> = [];
    const statuses: Array<string | undefined> = [];
    const authNotified = gate();
    const connNotified = gate();
    const pi = asExtensionAPI({
      registerTool: () => {},
      registerCommand: () => {},
      on: (name: string, fn: (event: unknown, ctx: unknown) => unknown) => events.set(name, fn),
      getActiveTools: () => [],
      setActiveTools: () => {},
    });
    const ctx = createMockContext({
      cwd: dir,
      hasUI: true,
      ui: {
        notify: (msg: string, level?: string) => {
          notifications.push({ msg, level });
          if (msg.includes("requires re-authorization")) authNotified.release();
          if (msg.includes("Lost connection to")) connNotified.release();
        },
        setStatus: (_key: string, text?: string) => statuses.push(text),
        select: async () => "Not now",
      },
    });
    await mkdir(join(dir, ".pi"), { recursive: true });
    await writeFile(
      join(dir, ".pi", "mcp.json"),
      JSON.stringify({
        settings: { maxRetries: 0, requestTimeoutMs: 1000 },
        mcpServers: {
          httpSrv: {
            lifecycle: "eager",
            transport: "streamable-http",
            url: baseUrl,
            healthCheckIntervalMs: 25,
            auth: { type: "oauth", clientId: "cid" },
          },
        },
      }),
    );

    await extension(pi, {
      bootstrapCwd: dir,
      globalConfigPath: join(dir, "no-global.json"),
      authStorageDir: join(dir, "auth2"),
    });
    await events.get("session_start")({}, ctx);

    // Trigger background 401 failure on health check -> _recover -> AuthRequiredError
    shouldRequireAuth = true;
    await authNotified.promise;
    assert.ok(
      notifications.some(
        (n) =>
          n.msg === "pi-mcp: httpSrv requires re-authorization — run /mcp:auth httpSrv" &&
          n.level === "warning",
      ),
    );
    assert.ok(statuses.includes("run /mcp:auth httpSrv"));

    await events.get("session_shutdown")({}, ctx);
  } finally {
    await manager.shutdownAll();
    listener.closeAllConnections();
    await new Promise<void>((resolve) => listener.close(() => resolve()));
    await rm(dir, { recursive: true, force: true });
  }
});

it("should immediately wake aborted authQueue waiters, remove zombie connectAttempts so subsequent connects succeed, and preserve strict authQueue serialization for later waiters (Issue 24.1)", async () => {
  const { startFakeOAuthServer } = await import("./helpers/fake-oauth-server.js");
  const { mkdir, writeFile } = await import("node:fs/promises");
  const { default: extension } = await import("../src/index.js");

  const dir = await mkdtemp(join(tmpdir(), "pi-mcp-issue24-1-"));
  const authDir = join(dir, "auth");
  const srvA = await startFakeOAuthServer({ serverName: "srvA", toolName: "tool_a" });
  const srvB = await startFakeOAuthServer({ serverName: "srvB", toolName: "tool_b" });
  const srvC = await startFakeOAuthServer({ serverName: "srvC", toolName: "tool_c" });

  const tools = createStrictMap<string, MockTool>();
  const commands = createStrictMap<string, unknown>();
  const events = createStrictMap<string, (event: unknown, ctx: unknown) => unknown>();
  let activeTools: string[] = [];
  const browserTimeline: string[] = [];

  let releaseSrvABrowser!: () => void;
  const srvABrowserGate = new Promise<void>((resolve) => {
    releaseSrvABrowser = resolve;
  });
  let markSrvABrowserOpen!: () => void;
  const srvABrowserOpen = new Promise<void>((resolve) => {
    markSrvABrowserOpen = resolve;
  });

  const pi = asExtensionAPI({
    registerTool: (t: MockTool) => tools.set(t.name, t),
    registerCommand: (n: string, c: unknown) => commands.set(n, c),
    on: (n: string, h: (event: unknown, ctx: unknown) => unknown) => events.set(n, h),
    getActiveTools: () => activeTools,
    setActiveTools: (names: string[]) => {
      activeTools = names;
    },
  });

  const ctx = createMockContext({
    cwd: dir,
    hasUI: true,
    ui: {
      notify: () => {},
      select: (_title: string, _options: string[], opts?: { signal?: AbortSignal }) =>
        new Promise<string | undefined>((resolve) => {
          opts?.signal?.addEventListener("abort", () => resolve(undefined), { once: true });
        }),
    },
  });

  try {
    await mkdir(join(dir, ".pi"), { recursive: true });
    await writeFile(
      join(dir, ".pi", "mcp.json"),
      JSON.stringify({
        settings: { maxRetries: 0 },
        mcpServers: {
          srvA: { lifecycle: "lazy", transport: "streamable-http", url: srvA.mcpUrl, auth: { type: "oauth" } },
          srvB: { lifecycle: "lazy", transport: "streamable-http", url: srvB.mcpUrl, auth: { type: "oauth" } },
          srvC: { lifecycle: "lazy", transport: "streamable-http", url: srvC.mcpUrl, auth: { type: "oauth" } },
        },
      }),
    );

    await extension(pi, {
      bootstrapCwd: dir,
      globalConfigPath: join(dir, "no-global.json"),
      authStorageDir: authDir,
      browserOpen: async (url: string) => {
        if (url.startsWith(srvA.baseUrl)) {
          browserTimeline.push("srvA");
          markSrvABrowserOpen();
          await srvABrowserGate;
          await srvA.browserOpen(url);
        } else if (url.startsWith(srvB.baseUrl)) {
          browserTimeline.push("srvB");
          await srvB.browserOpen(url);
        } else {
          browserTimeline.push("srvC");
          await srvC.browserOpen(url);
        }
      },
    });
    await events.get("session_start")({}, ctx);

    // 1. Start srvA interactive auth and hold it at the browser prompt
    const connectA = tools.get("mcp_connect").execute("", { name: "srvA" }, undefined, undefined, ctx);
    await srvABrowserOpen;

    // 2. Queue srvB and srvC behind srvA on authQueue
    const abortB = new AbortController();
    const connectB1 = tools.get("mcp_connect").execute("", { name: "srvB" }, abortB.signal, undefined, ctx);
    // Give srvB and srvC time to fail silent connect and enter authQueue
    await new Promise((r) => setTimeout(r, 40));
    const connectC = tools.get("mcp_connect").execute("", { name: "srvC" }, undefined, undefined, ctx);
    await new Promise((r) => setTimeout(r, 40));

    // 3. Abort srvB while srvA is still holding authQueue!
    abortB.abort();
    await assert.rejects(connectB1, /cancelled/i);

    // 4. Verify srvC has NOT prematurely started while srvA is still holding authQueue!
    await new Promise((r) => setTimeout(r, 30));
    assert.deepEqual(browserTimeline, ["srvA"], "Aborting middle waiter srvB must not wake srvC while srvA is still running");

    // 5. Immediately start a fresh un-aborted mcp_connect for srvB (must NOT join a zombie aborted connectAttempt!)
    const connectB2 = tools.get("mcp_connect").execute("", { name: "srvB" }, undefined, undefined, ctx);

    // 6. Now release srvA and wait for srvA, srvC, and srvB2 to finish in serialized order
    releaseSrvABrowser();
    const [resA, resC, resB2] = await Promise.all([connectA, connectC, connectB2]);

    assert.match(resA.content[0].text, /srvA ready/);
    assert.match(resC.content[0].text, /srvC ready/);
    assert.match(resB2.content[0].text, /srvB ready/);
    assert.deepEqual(browserTimeline, ["srvA", "srvC", "srvB"]);
  } finally {
    releaseSrvABrowser();
    await events.get("session_shutdown")({}, ctx);
    await srvA.close();
    await srvB.close();
    await srvC.close();
    await rm(dir, { recursive: true, force: true });
  }
});

it("should perform full teardown on session_start config reload or config load failure, and update ToolBridge settings (Issues 18.1, 18.2, 18.3, 18.4)", async () => {
  const { startFakeOAuthServer } = await import("./helpers/fake-oauth-server.js");
  const { CallbackServer } = await import("../src/callback-server.js");
  const { mkdir, writeFile } = await import("node:fs/promises");
  const { default: extension } = await import("../src/index.js");
  const tsxEsmLoader = import.meta.resolve("tsx/esm");

  const baseDir = await mkdtemp(join(tmpdir(), "pi-mcp-issue18-teardown-"));
  const cwd1 = join(baseDir, "proj1");
  const cwd2 = join(baseDir, "proj2-broken");
  const cwd3 = join(baseDir, "proj3-new");
  const authDir = join(baseDir, "auth");
  const fakeOAuth = await startFakeOAuthServer({ serverName: "oauth1", toolName: "oauth_tool" });

  const tools = createStrictMap<string, MockTool>();
  const commands = createStrictMap<string, unknown>();
  const events = createStrictMap<string, (event: unknown, ctx: unknown) => unknown>();
  let activeTools: string[] = [];
  const statuses: Array<string | undefined> = [];
  const notifications: Array<{ msg: string; level?: string | undefined }> = [];

  let markBrowserWaiting!: () => void;
  const browserWaiting = new Promise<void>((resolve) => {
    markBrowserWaiting = resolve;
  });

  const pi = asExtensionAPI({
    registerTool: (t: MockTool) => tools.set(t.name, t),
    registerCommand: (n: string, c: unknown) => commands.set(n, c),
    on: (n: string, h: (event: unknown, ctx: unknown) => unknown) => events.set(n, h),
    getActiveTools: () => activeTools,
    setActiveTools: (names: string[]) => {
      activeTools = names;
    },
  });

  const makeCtx = (cwd: string) =>
    createMockContext({
      cwd,
      hasUI: true,
      isProjectTrusted: () => true,
      ui: {
        notify: (msg: string, level?: string) => notifications.push({ msg, level }),
        setStatus: (_key: string, val?: string) => statuses.push(val),
        select: async (title: string, _opts: string[], opts?: { signal?: AbortSignal }) => {
          if (title.includes("needs authorization")) {
            return "Not now";
          }
          markBrowserWaiting();
          return new Promise<string | undefined>((resolve) => {
            opts?.signal?.addEventListener("abort", () => resolve(undefined), { once: true });
          });
        },
      },
    });

  try {
    await mkdir(join(cwd1, ".pi"), { recursive: true });
    await mkdir(join(cwd2, ".pi"), { recursive: true });
    await mkdir(join(cwd3, ".pi"), { recursive: true });

    // cwd1: has an eager stdio server and an eager OAuth server (which will be declined at startup, setting status bar)
    await writeFile(
      join(cwd1, ".pi", "mcp.json"),
      JSON.stringify({
        settings: { toolPrefix: "p1", maxRetries: 0 },
        mcpServers: {
          stdio1: {
            lifecycle: "eager",
            transport: "stdio",
            command: "node",
            args: ["--import", tsxEsmLoader, mockServer],
          },
          oauth1: {
            lifecycle: "eager",
            transport: "streamable-http",
            url: fakeOAuth.mcpUrl,
            auth: { type: "oauth" },
          },
        },
      }),
    );

    // cwd2: has broken JSON in .pi/mcp.json
    await writeFile(join(cwd2, ".pi", "mcp.json"), "{ invalid json ", "utf8");

    // cwd3: has a valid project config with custom toolPrefix "p3"
    await writeFile(
      join(cwd3, ".pi", "mcp.json"),
      JSON.stringify({
        settings: { toolPrefix: "p3", maxRetries: 0 },
        mcpServers: {
          stdio3: {
            lifecycle: "eager",
            transport: "stdio",
            command: "node",
            args: ["--import", tsxEsmLoader, mockServer],
          },
        },
      }),
    );

    const callbackServer = new CallbackServer();
    await extension(pi, {
      bootstrapCwd: cwd1,
      globalConfigPath: join(baseDir, "absent-global.json"),
      authStorageDir: authDir,
      browserOpen: () => {},
      callbackServer,
    });

    // Start Session 1 in cwd1
    const ctx1 = makeCtx(cwd1);
    await events.get("session_start")({}, ctx1);
    assert.ok(activeTools.includes("p1_stdio1_echo"));
    assert.equal(statuses.at(-1), "run /mcp:auth oauth1");

    // Start an in-flight /mcp:auth oauth1 so callback server is running and connectAttempt is in flight
    const inFlightAuth = tools.get("mcp_connect").execute("", { name: "oauth1" }, undefined, undefined, ctx1);
    const inFlightRejected = assert.rejects(inFlightAuth, /cancelled/i);
    await browserWaiting;
    assert.equal(callbackServer.isRunning(), true);

    // Switch to Session 2 (cwd2 with broken .pi/mcp.json):
    // Must tear down stdio1, deactivate/remove its tools, abort inFlightAuth, stop callback server, clear status bar, and reset manager!
    const ctx2 = makeCtx(cwd2);
    await events.get("session_start")({}, ctx2);
    await inFlightRejected;

    assert.equal(activeTools.length, 0, "Stale tools from previous session must be removed when new session config fails to load");
    assert.equal(callbackServer.isRunning(), false, "Callback server must be stopped on session teardown");
    assert.equal(statuses.at(-1), undefined, "Status bar must be cleared on session teardown");
    const statusInCwd2 = JSON.parse(
      (await tools.get("mcp_status").execute("", {}, undefined, undefined, ctx2)).content[0].text,
    );
    assert.deepEqual(statusInCwd2, [], "ServerManager must not retain stale servers after config load failure");
    assert.ok(notifications.some((n) => n.level === "error" && /Config error/.test(n.msg)));

    // Switch to Session 3 (cwd3 with valid .pi/mcp.json and toolPrefix "p3"):
    const ctx3 = makeCtx(cwd3);
    await events.get("session_start")({}, ctx3);
    assert.ok(activeTools.includes("p3_stdio3_echo"), `Expected p3_stdio3_echo, got: ${activeTools.join(", ")}`);

    // Also verify ToolBridge.updateSettings updates tool-call timeouts for servers using global default
    // while preserving explicit per-server requestTimeoutMs overrides
    const unitPiTools = createStrictMap<string, ToolDefinition>();
    const unitPi = makeBridgeApi(
      (t: ToolDefinition) => unitPiTools.set(t.name, t),
      () => [],
      () => {},
    );
    const initialSettings = { toolPrefix: "mcp", requestTimeoutMs: 30000, maxRetries: 0 };
    const unitManager = new ServerManager({
      settings: initialSettings,
      mcpServers: {
        defaultTimeoutSrv: {
          lifecycle: "lazy",
          transport: "stdio",
          command: "node",
          args: ["--import", tsxEsmLoader, mockServer],
        },
        explicitTimeoutSrv: {
          lifecycle: "lazy",
          transport: "stdio",
          command: "node",
          args: ["--import", tsxEsmLoader, mockServer],
          requestTimeoutMs: 1234,
        },
      },
    });
    const unitBridge = new ToolBridge(initialSettings, unitPi);
    unitManager.setToolRefreshCallback((name, client, opts) => unitBridge.refreshTools(name, client, opts));
    try {
      await unitManager.startServer("defaultTimeoutSrv", cwd3);
      await unitManager.startServer("explicitTimeoutSrv", cwd3);

      unitBridge.updateSettings({ toolPrefix: "mcp", requestTimeoutMs: 7777, maxRetries: 0 });

      const defaultClient = unitManager.getServer("defaultTimeoutSrv")!.client!;
      let defaultCallTimeout: number | undefined;
      const origDefaultReq = defaultClient.request.bind(defaultClient);
      defaultClient.request = async (
        req: Parameters<Client["request"]>[0],
        schema: Parameters<Client["request"]>[1],
        opts?: Parameters<Client["request"]>[2],
      ) => {
        if (req.method === "tools/call") defaultCallTimeout = opts?.timeout;
        return origDefaultReq(req, schema, opts);
      };

      const explicitClient = unitManager.getServer("explicitTimeoutSrv")!.client!;
      let explicitCallTimeout: number | undefined;
      const origExplicitReq = explicitClient.request.bind(explicitClient);
      explicitClient.request = async (
        req: Parameters<Client["request"]>[0],
        schema: Parameters<Client["request"]>[1],
        opts?: Parameters<Client["request"]>[2],
      ) => {
        if (req.method === "tools/call") explicitCallTimeout = opts?.timeout;
        return origExplicitReq(req, schema, opts);
      };

      await unitPiTools.get("mcp_defaultTimeoutSrv_echo").execute("1", { message: "a" }, undefined, () => {}, ctx3);
      await unitPiTools.get("mcp_explicitTimeoutSrv_echo").execute("2", { message: "b" }, undefined, () => {}, ctx3);

      assert.equal(defaultCallTimeout, 7777, "Server without explicit requestTimeoutMs must use updated settings.requestTimeoutMs");
      assert.equal(explicitCallTimeout, 1234, "Server with explicit requestTimeoutMs must retain its per-server timeout");
    } finally {
      await unitManager.shutdownAll();
    }
  } finally {
    await events.get("session_shutdown")({}, makeCtx(baseDir));
    await fakeOAuth.close();
    await rm(baseDir, { recursive: true, force: true });
  }
});


