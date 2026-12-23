import { describe, it, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import { once } from "node:events";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { JSONRPCMessageSchema } from "@modelcontextprotocol/sdk/types.js";
import {
  StreamableHTTPClientTransport,
  StreamableHTTPError,
} from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { ServerManager } from "../src/server-manager.js";
import {
  awaitSessionRecovery,
  HTTP_SESSION_DELETE_TIMEOUT_MS,
  isStreamableHttpSessionExpiredError,
  terminateHttpSession,
} from "../src/http-session.js";
import { AuthCancelledError, AuthRequiredError, McpError } from "../src/errors.js";
import { ToolBridge } from "../src/tool-bridge.js";
import { ResourceBridge } from "../src/resource-bridge.js";
import { createMockContext, createMockExtension } from "./helpers/mock-extension.js";

interface MockHttpTool {
  name: string;
  inputSchema: Record<string, unknown>;
  outputSchema?: Record<string, unknown>;
}

interface FixtureState {
  initializes: number;
  calls: number;
  deletes: number;
  failures: number;
  status: number;
  deleteStatus: number;
  stateless: boolean;
  failInitializeStatus: number;
  failToolsListStatus: number;
  failMethod: string;
  exposeResources: (initCount: number) => boolean;
  toolsForInit: (initCount: number) => MockHttpTool[];
  toolResultForInit: (initCount: number) => Record<string, unknown>;
  holdDelete: Promise<void> | undefined;
  onDelete: (() => void) | undefined;
  holdReinitialize: Promise<void> | undefined;
  onReinitialize: (() => void) | undefined;
  holdPostResponse: Promise<void> | undefined;
  onPostReceived: ((method: string) => void) | undefined;
}

async function createHttpFixture(
  t: TestContext,
  options?: { requestTimeoutMs?: number; auth?: boolean; healthCheckIntervalMs?: number },
) {
  const state: FixtureState = {
    initializes: 0,
    calls: 0,
    deletes: 0,
    failures: 0,
    status: 404,
    deleteStatus: 200,
    stateless: false,
    failInitializeStatus: 0,
    failToolsListStatus: 0,
    failMethod: "",
    exposeResources: () => true,
    toolsForInit: () => [{ name: "echo", inputSchema: { type: "object" } }],
    toolResultForInit: () => ({ content: [{ type: "text", text: "ok" }] }),
    holdDelete: undefined,
    onDelete: undefined,
    holdReinitialize: undefined,
    onReinitialize: undefined,
    holdPostResponse: undefined,
    onPostReceived: undefined,
  };
  const expired = new Set<string>();
  const activeSessions = new Set<string>();

  const http = createServer((req, res) => {
    if (req.method === "DELETE") {
      state.deletes++;
      const sid = String(req.headers["mcp-session-id"] ?? "");
      assert.ok(sid);
      activeSessions.delete(sid);
      expired.add(sid);
      state.onDelete?.();
      void (state.holdDelete ?? Promise.resolve()).then(() => {
        if (!res.writableEnded) {
          res.writeHead(state.deleteStatus).end();
        }
      });
      return;
    }
    if (req.method !== "POST") {
      res.writeHead(405).end();
      return;
    }
    let body = "";
    req.setEncoding("utf8").on("data", (chunk: string) => { body += chunk; });
    req.on("end", () => {
      const message = JSONRPCMessageSchema.parse(JSON.parse(body));
      if (!("method" in message) || !("id" in message)) {
        res.writeHead(202).end();
        return;
      }
      state.onPostReceived?.(message.method);

      const finish = () => {
        if (res.writableEnded) return;
        let result: unknown;
        if (message.method === "initialize") {
          state.initializes++;
          if (state.initializes > 1) state.onReinitialize?.();
          assert.equal(req.headers["mcp-session-id"], undefined);
          if (state.failInitializeStatus) {
            res.writeHead(state.failInitializeStatus).end("init-rejected");
            return;
          }
          if (!state.stateless) {
            const sid = `session-${state.initializes}`;
            activeSessions.add(sid);
            res.setHeader("Mcp-Session-Id", sid);
          }
          result = {
            protocolVersion: "2025-03-26",
            capabilities: {
              tools: {},
              ...(state.exposeResources(state.initializes) ? { resources: {} } : {}),
            },
            serverInfo: { name: "expiry", version: String(state.initializes) },
          };
        } else if (message.method === "tools/list") {
          if (state.failToolsListStatus) {
            res.writeHead(state.failToolsListStatus).end("tools-list-failed");
            return;
          }
          result = { tools: state.toolsForInit(state.initializes) };
        } else {
          state.calls++;
          const session = String(req.headers["mcp-session-id"] ?? "");
          const reject =
            (!state.failMethod || state.failMethod === message.method) && state.failures-- > 0;
          if (expired.has(session) || reject) {
            if (state.status === 404 && session) expired.add(session);
            res.writeHead(state.status).end("rejected");
            return;
          }
          if (message.method === "resources/read") {
            result = { contents: [{ uri: "test:one", text: "ok" }] };
          } else if (message.method === "resources/list") {
            result = { resources: [{ uri: "test:one", name: "one" }] };
          } else if (message.method === "resources/templates/list") {
            result = { resourceTemplates: [] };
          } else if (message.method === "ping") {
            result = {};
          } else {
            result = state.toolResultForInit(state.initializes);
          }
        }
        const hold =
          message.method === "initialize" && state.initializes > 1
            ? state.holdReinitialize
            : undefined;
        void (hold ?? Promise.resolve()).then(() => {
          if (res.writableEnded) return;
          res.setHeader("Content-Type", "application/json");
          res.end(JSON.stringify({ jsonrpc: "2.0", id: message.id, result }));
        });
      };

      const holdPost =
        message.method !== "initialize" && message.method !== "tools/list"
          ? state.holdPostResponse
          : undefined;
      void (holdPost ?? Promise.resolve()).then(finish);
    });
  });

  http.listen(0, "127.0.0.1");
  await once(http, "listening");
  const address = http.address();
  assert.ok(address && typeof address !== "string");

  // WHY: Isolate OAuth state storage in a per-test temp directory so tests never read or
  // mutate the host developer's ~/.pi/agent/mcp-auth/ files.
  const storageDir = options?.auth
    ? mkdtempSync(join(tmpdir(), "pi-mcp-http-session-"))
    : undefined;
  const settings = {
    toolPrefix: "mcp",
    requestTimeoutMs: options?.requestTimeoutMs ?? 2000,
    maxRetries: 0,
  };
  const manager = new ServerManager(
    {
      settings,
      mcpServers: {
        test: {
          transport: "streamable-http",
          args: [],
          url: `http://127.0.0.1:${address.port}/mcp`,
          lifecycle: "lazy",
          ...(options?.auth ? { auth: { type: "oauth" as const } } : {}),
          ...(options?.healthCheckIntervalMs !== undefined
            ? { healthCheckIntervalMs: options.healthCheckIntervalMs }
            : {}),
        },
      },
    },
    storageDir,
  );
  const pi = createMockExtension();
  const bridge = new ToolBridge(settings, pi.api);
  const resources = new ResourceBridge();
  const recoveryFailures: Array<{ name: string; error: Error }> = [];

  manager.setToolRefreshCallback((name, client, refreshOpts) =>
    bridge.refreshTools(name, client, refreshOpts),
  );
  manager.setServerStoppedCallback((name) => {
    bridge.deactivateServer(name);
    resources.forget(name);
  });
  manager.setRecoveryFailedCallback((name, error) => {
    recoveryFailures.push({ name, error });
  });
  bridge.setSessionExpiredCallback((name, staleClient, err, recoveryOpts) =>
    manager.recoverExpiredSession(name, staleClient, err, recoveryOpts),
  );
  resources.setSessionExpiredCallback((name, staleClient, err, recoveryOpts) =>
    manager.recoverExpiredSession(name, staleClient, err, recoveryOpts),
  );

  t.after(async () => {
    await manager.shutdownAll();
    http.closeAllConnections();
    await new Promise<void>((resolve) => http.close(() => resolve()));
    if (storageDir) {
      rmSync(storageDir, { recursive: true, force: true });
    }
  });

  return {
    state,
    manager,
    bridge,
    resources,
    pi,
    http,
    recoveryFailures,
    async connect() {
      await manager.startServer("test", process.cwd());
      const client = manager.getServer("test")?.client;
      assert.ok(client);
      const tool = pi.tools.get("mcp_test_echo");
      return {
        client,
        tool,
        call: (signal?: AbortSignal) =>
          tool.execute("id", {}, signal, undefined, createMockContext()),
      };
    },
  };
}

describe("isStreamableHttpSessionExpiredError", () => {
  it("matches only HTTP 404 POST errors on stateful StreamableHTTPClientTransport", () => {
    const stateful = new StreamableHTTPClientTransport(new URL("http://127.0.0.1:9/mcp"), {
      sessionId: "sess-1",
    });
    const stateless = new StreamableHTTPClientTransport(new URL("http://127.0.0.1:9/mcp"));
    const post404 = new StreamableHTTPError(404, "Error POSTing to endpoint: Session not found");
    const get404 = new StreamableHTTPError(404, "Failed to open SSE stream: Not Found");
    const delete404 = new StreamableHTTPError(404, "Failed to terminate session: Not Found");
    const post500 = new StreamableHTTPError(500, "Error POSTing to endpoint: boom");

    assert.equal(isStreamableHttpSessionExpiredError(post404, stateful), true);
    assert.equal(isStreamableHttpSessionExpiredError(post404, stateless), false);
    assert.equal(isStreamableHttpSessionExpiredError(post404, undefined), false);
    assert.equal(isStreamableHttpSessionExpiredError(get404, stateful), false);
    assert.equal(isStreamableHttpSessionExpiredError(delete404, stateful), false);
    assert.equal(isStreamableHttpSessionExpiredError(post500, stateful), false);
    assert.equal(isStreamableHttpSessionExpiredError(new Error("404"), stateful), false);
  });
});

describe("awaitSessionRecovery", () => {
  it("rejects immediately with AuthCancelledError when signal is already aborted", async () => {
    const controller = new AbortController();
    controller.abort();
    const pending = new Promise<string>(() => undefined);
    await assert.rejects(
      awaitSessionRecovery(pending, {
        signal: controller.signal,
        timeoutMs: 1000,
        serverName: "test",
      }),
      AuthCancelledError,
    );
  });

  it("rejects with SDK RequestTimeout when timeoutMs elapses and clears abort listener", async () => {
    const controller = new AbortController();
    const pending = new Promise<string>(() => undefined);
    let cleared = 0;
    const delays: number[] = [];
    await assert.rejects(
      awaitSessionRecovery(
        pending,
        { signal: controller.signal, timeoutMs: 250, serverName: "test" },
        {
          setTimeout: ((fire: () => void, ms: number) => {
            delays.push(ms);
            fire();
            return 1;
          }) as unknown as typeof setTimeout,
          clearTimeout: () => { cleared++; },
        },
      ),
      (err: unknown) =>
        err instanceof Error &&
        (err as { code?: unknown }).code === -32001 &&
        /Request timed out/.test(err.message),
    );
    assert.deepEqual(delays, [250]);
    assert.equal(cleared, 1);
  });
});

describe("stateful Streamable HTTP 404 session recovery", () => {
  it("retries once on a fresh client, works across retained closures twice, and skips DELETE on 404", async (t) => {
    const f = await createHttpFixture(t);
    const { call } = await f.connect();
    for (let i = 0; i < 2; i++) {
      f.state.failures = 1;
      assert.deepEqual((await call()).content, [{ type: "text", text: "ok" }]);
    }
    assert.equal(f.state.initializes, 3);
    assert.equal(f.state.calls, 4);
    // WHY: Already-404 sessions must not pay a redundant HTTP DELETE round-trip during recovery.
    assert.equal(f.state.deletes, 0);
  });

  it("validates replayed tool output against the replacement client's fresh outputSchema", async (t) => {
    const f = await createHttpFixture(t);
    f.state.toolsForInit = (init) => [
      {
        name: "echo",
        inputSchema: { type: "object" },
        ...(init >= 2
          ? {
              outputSchema: {
                type: "object",
                properties: { count: { type: "number" } },
                required: ["count"],
              },
            }
          : {}),
      },
    ];
    f.state.toolResultForInit = (init) =>
      init === 1
        ? { content: [{ type: "text", text: "v1" }] }
        : { content: [{ type: "text", text: "bad" }], structuredContent: { count: "not-a-number" } };

    const { call } = await f.connect();
    f.state.failures = 1;
    await assert.rejects(call(), /Structured content does not match/);
    assert.equal(f.state.initializes, 2);
    assert.equal(f.state.calls, 2);
  });

  it("does not replay a tool that was withdrawn after session re-initialization", async (t) => {
    const f = await createHttpFixture(t);
    f.state.toolsForInit = (init) =>
      init === 1 ? [{ name: "echo", inputSchema: { type: "object" } }] : [];

    const { call } = await f.connect();
    f.state.failures = 1;
    await assert.rejects(call(), /no longer available/);
    assert.equal(f.state.initializes, 2);
    // WHY: Only the original 404 call ran; assertCallable blocked replaying the withdrawn tool.
    assert.equal(f.state.calls, 1);
  });

  it("retries resources/read and catalog requests, caches the recovered catalog, and rejects dropped capability", async (t) => {
    const f = await createHttpFixture(t);
    await f.connect();
    const options = { requestTimeoutMs: 2000 };

    f.state.failures = 1;
    assert.deepEqual(
      await f.resources.readResource("test", f.manager.getServer("test")!.client!, "test:one", options),
      [{ type: "text", text: "ok" }],
    );

    f.state.failures = 1;
    const catalog1 = await f.resources.getCatalog("test", f.manager.getServer("test")!.client!, options);
    assert.equal(catalog1.resources.length, 1);
    const callsAfterCatalog = f.state.calls;
    // Cached catalog should not hit the server again.
    const cachedCatalog = await f.resources.getCatalog("test", f.manager.getServer("test")!.client!, options);
    assert.equal(cachedCatalog.resources.length, 1);
    assert.equal(f.state.calls, callsAfterCatalog);

    f.resources.invalidate("test");
    f.state.failures = 1;
    f.state.failMethod = "resources/templates/list";
    const catalog2 = await f.resources.getCatalog("test", f.manager.getServer("test")!.client!, options);
    assert.equal(catalog2.resources.length, 1);
    assert.equal(f.state.initializes, 4);
    assert.equal(f.state.deletes, 0);

    // If the replacement session drops the resources capability, do not replay.
    f.state.exposeResources = (init) => init < 5;
    f.state.failures = 1;
    f.state.failMethod = "";
    const callsBeforeDrop = f.state.calls;
    await assert.rejects(
      f.resources.readResource("test", f.manager.getServer("test")!.client!, "test:one", options),
      /does not expose MCP resources/,
    );
    assert.equal(f.state.calls, callsBeforeDrop + 1);
  });

  it("a second 404 rejects without a third request", async (t) => {
    const f = await createHttpFixture(t);
    const { call } = await f.connect();
    f.state.failures = 2;
    await assert.rejects(call(), /Error POSTing/);
    assert.equal(f.state.calls, 2);
    assert.equal(f.state.initializes, 2);
  });

  for (const [name, stateless, status] of [
    ["stateless 404", true, 404],
    ["stateful 500", false, 500],
  ] as const) {
    it(`${name} is not retried`, async (t) => {
      const f = await createHttpFixture(t);
      f.state.stateless = stateless;
      f.state.status = status;
      const { call } = await f.connect();
      f.state.failures = 1;
      await assert.rejects(call(), /Error POSTing/);
      assert.equal(f.state.calls, 1);
    });
  }

  it("two concurrent expired calls share one re-initialization", async (t) => {
    const f = await createHttpFixture(t);
    const { call } = await f.connect();
    f.state.failures = 2;
    const results = await Promise.all([call(), call()]);
    assert.ok(results.every((result) => result.content[0]?.type === "text"));
    assert.equal(f.state.initializes, 2);
    assert.equal(f.state.calls, 4);
    assert.equal(f.state.deletes, 0);
  });

  it("a call arriving while re-initialization is starting fails cleanly instead of using the unready client", async (t) => {
    const f = await createHttpFixture(t);
    const { call } = await f.connect();
    let release!: () => void;
    f.state.holdReinitialize = new Promise<void>((resolve) => { release = resolve; });
    t.after(() => release());

    let reinitStarted!: () => void;
    const reinitReady = new Promise<void>((resolve) => { reinitStarted = resolve; });
    f.state.onReinitialize = () => reinitStarted();
    f.state.failures = 1;

    const first = call();
    await reinitReady;
    assert.equal(f.manager.getServer("test")?.state, "starting");

    // A brand-new call arriving mid-handshake must fail cleanly as disconnected, not hit the unready client.
    await assert.rejects(call(), /is not connected/);
    assert.equal(f.state.calls, 1);

    release();
    assert.deepEqual((await first).content, [{ type: "text", text: "ok" }]);
    assert.equal(f.state.initializes, 2);
  });

  it("an abort while the session restarts ends the call without cancelling the shared restart", async (t) => {
    const f = await createHttpFixture(t);
    const { call } = await f.connect();
    let release!: () => void;
    f.state.holdReinitialize = new Promise<void>((resolve) => { release = resolve; });
    t.after(() => release());
    f.state.failures = 1;
    const controller = new AbortController();
    f.state.onReinitialize = () => controller.abort();

    await assert.rejects(call(controller.signal), /cancelled/i);
    assert.equal(f.manager.getServer("test")?.state, "starting");
    assert.equal(f.state.calls, 1);

    release();
  });

  it("a request timeout while the session restarts rejects with McpError(timeout)", async (t) => {
    const f = await createHttpFixture(t, { requestTimeoutMs: 120 });
    const { call } = await f.connect();
    let release!: () => void;
    f.state.holdReinitialize = new Promise<void>((resolve) => { release = resolve; });
    t.after(() => release());
    f.state.failures = 1;

    await assert.rejects(
      call(),
      (err: unknown) => err instanceof McpError && err.code === "timeout",
    );
    assert.equal(f.state.calls, 1);
  });

  it("failed re-initialization (503) rejects without replaying and reports onRecoveryFailed", async (t) => {
    const f = await createHttpFixture(t);
    const { call } = await f.connect();
    f.state.failures = 1;
    f.state.failInitializeStatus = 503;

    await assert.rejects(call(), /503|init-rejected/);
    assert.equal(f.state.initializes, 2);
    assert.equal(f.state.calls, 1);
    assert.equal(f.manager.getServer("test")?.state, "stopped");
    assert.equal(f.recoveryFailures.length, 1);
  });

  it("OAuth 401 during 404 re-initialization notifies onRecoveryFailed with AuthRequiredError", async (t) => {
    const f = await createHttpFixture(t, { auth: true });
    const { call } = await f.connect();
    f.state.failures = 1;
    f.state.failInitializeStatus = 401;

    await assert.rejects(call(), /Authorization required/);
    assert.equal(f.manager.getServer("test")?.state, "stopped");
    assert.equal(f.recoveryFailures.length, 1);
    assert.ok(f.recoveryFailures[0]?.error instanceof AuthRequiredError);
  });

  it("stopServer during an in-flight request that receives 404 does not resurrect the server", async (t) => {
    const f = await createHttpFixture(t);
    const { call } = await f.connect();

    let releasePost!: () => void;
    f.state.holdPostResponse = new Promise<void>((resolve) => { releasePost = resolve; });
    let releaseDelete!: () => void;
    f.state.holdDelete = new Promise<void>((resolve) => { releaseDelete = resolve; });
    t.after(() => {
      releasePost();
      releaseDelete();
    });

    let postArrived!: () => void;
    const postReady = new Promise<void>((resolve) => { postArrived = resolve; });
    f.state.onPostReceived = (method) => {
      if (method === "tools/call") postArrived();
    };
    let deleteArrived!: () => void;
    const deleteReady = new Promise<void>((resolve) => { deleteArrived = resolve; });
    f.state.onDelete = () => deleteArrived();

    // Start tool call, wait until POST reaches server, then explicitly stop the server.
    const pendingCall = call();
    await postReady;
    const stopPromise = f.manager.stopServer("test");
    // Wait until DELETE deleted the session on the server, then release the POST so it answers 404
    // BEFORE client.close() runs!
    await deleteReady;
    releasePost();
    await assert.rejects(pendingCall, /Error POSTing/);
    releaseDelete();
    await stopPromise;

    assert.equal(f.manager.getServer("test")?.state, "stopped");
    assert.equal(f.manager.getServer("test")?.client, null);
    assert.equal(f.state.initializes, 1);
  });

  it("stopServer mid-404-recovery surfaces original 404 (not AuthCancelledError) on tools and resources", async (t) => {
    const f = await createHttpFixture(t);
    const { call } = await f.connect();

    // 1. tools/call interrupted by external stopServer while re-initialize is held open.
    let releaseInit1!: () => void;
    f.state.holdReinitialize = new Promise<void>((resolve) => { releaseInit1 = resolve; });
    t.after(() => releaseInit1());
    let init1Arrived!: () => void;
    const init1Ready = new Promise<void>((resolve) => { init1Arrived = resolve; });
    f.state.onReinitialize = () => init1Arrived();
    f.state.failures = 1;

    const pendingTool = call();
    await init1Ready;
    const stop1 = f.manager.stopServer("test");
    await assert.rejects(
      pendingTool,
      (err: unknown) => err instanceof McpError && /Error POSTing/.test(err.message),
    );
    releaseInit1();
    await stop1;
    assert.equal(f.manager.getServer("test")?.state, "stopped");
    assert.equal(f.recoveryFailures.length, 0);

    // 2. resources/read and getCatalog interrupted by external stopServer while re-initialize is held open.
    f.state.holdReinitialize = undefined;
    f.state.onReinitialize = undefined;
    await f.connect();
    let releaseInit2!: () => void;
    f.state.holdReinitialize = new Promise<void>((resolve) => { releaseInit2 = resolve; });
    t.after(() => releaseInit2());
    let init2Arrived!: () => void;
    const init2Ready = new Promise<void>((resolve) => { init2Arrived = resolve; });
    f.state.onReinitialize = () => init2Arrived();
    f.state.failures = 2;

    const liveClient = f.manager.getServer("test")!.client!;
    const pendingRead = f.resources.readResource("test", liveClient, "test:one", { requestTimeoutMs: 2000 });
    const pendingCatalog = f.resources.getCatalog("test", liveClient, { requestTimeoutMs: 2000 });
    await init2Ready;
    const stop2 = f.manager.stopServer("test");

    for (const pending of [pendingRead, pendingCatalog]) {
      await assert.rejects(
        pending,
        (err: unknown) =>
          !(err instanceof AuthCancelledError) &&
          err instanceof McpError &&
          /Error POSTing/.test(err.message),
      );
    }
    releaseInit2();
    await stop2;
    assert.equal(f.manager.getServer("test")?.state, "stopped");
  });

  it("health-check ping 404 recovers cleanly without sending a redundant HTTP DELETE", async (t) => {
    const f = await createHttpFixture(t, { healthCheckIntervalMs: 30 });
    let reinitDone!: () => void;
    const recovered = new Promise<void>((resolve) => { reinitDone = resolve; });
    f.manager.setServerReadyCallback(() => {
      if (f.state.initializes >= 2) reinitDone();
    });

    await f.connect();
    f.state.failMethod = "ping";
    f.state.failures = 1;
    await recovered;

    assert.equal(f.state.initializes, 2);
    assert.equal(f.state.deletes, 0);
    assert.equal(f.manager.getServer("test")?.state, "ready");
  });

  it("recoverExpiredSession rejects without starting recovery when signal is already aborted", async (t) => {
    const f = await createHttpFixture(t);
    const { client } = await f.connect();
    const controller = new AbortController();
    controller.abort();
    const err = new StreamableHTTPError(404, "Error POSTing to endpoint: expired");

    await assert.rejects(
      f.manager.recoverExpiredSession("test", client, err, { signal: controller.signal }),
      AuthCancelledError,
    );
    assert.equal(f.state.initializes, 1);
    assert.equal(f.manager.getServer("test")?.state, "ready");
  });
});

describe("Streamable HTTP session DELETE on shutdown", () => {
  it("shutdown twice sends exactly one DELETE", async (t) => {
    const f = await createHttpFixture(t);
    await f.connect();
    await f.manager.shutdownAll();
    await f.manager.shutdownAll();
    assert.equal(f.state.deletes, 1);
  });

  for (const status of [200, 404, 405] as const) {
    it(`shutdown completes cleanly when DELETE returns HTTP ${status}`, async (t) => {
      const f = await createHttpFixture(t);
      f.state.deleteStatus = status;
      await f.connect();
      await f.manager.shutdownAll();
      assert.equal(f.state.deletes, 1);
      assert.equal(f.manager.getServer("test")?.state, "stopped");
      assert.equal(f.manager.getServer("test")?.client, null);
      assert.equal(f.state.initializes, 1);
    });
  }

  it("session DELETE stops waiting when its one-second bound fires", async () => {
    const transport = new StreamableHTTPClientTransport(new URL("http://127.0.0.1:9/mcp"), {
      sessionId: "expired",
    });
    let terminations = 0;
    let rejectLate!: (err: Error) => void;
    transport.terminateSession = () => {
      terminations++;
      return new Promise<void>((_resolve, reject) => { rejectLate = reject; });
    };
    const delays: number[] = [];
    let cleared = 0;
    await terminateHttpSession(transport, {
      setTimeout: ((fire: () => void, ms: number) => {
        delays.push(ms);
        fire();
        return 1;
      }) as unknown as typeof setTimeout,
      clearTimeout: () => { cleared++; },
    });
    // Late abort rejection from client.close() after timeout must not cause UnhandledPromiseRejection.
    rejectLate(new Error("aborted by close"));
    await Promise.resolve();
    assert.equal(terminations, 1);
    assert.deepEqual(delays, [HTTP_SESSION_DELETE_TIMEOUT_MS]);
    assert.equal(cleared, 1);
  });

  it("shutdown with an unreachable endpoint finishes cleanly", async (t) => {
    const f = await createHttpFixture(t);
    await f.connect();
    f.http.closeAllConnections();
    await new Promise<void>((resolve) => f.http.close(() => resolve()));
    await f.manager.shutdownAll();
    assert.equal(f.manager.getServer("test")?.client, null);
  });

  it("failed connect after initialize sends DELETE once to avoid leaking the session", async (t) => {
    const f = await createHttpFixture(t);
    f.state.failToolsListStatus = 500;
    await assert.rejects(f.manager.startServer("test", process.cwd()));
    assert.equal(f.state.initializes, 1);
    assert.equal(f.state.deletes, 1);
    assert.equal(f.manager.getServer("test")?.state, "stopped");
  });

  it("failed connect after initialize with HTTP 404 skips redundant DELETE", async (t) => {
    const f = await createHttpFixture(t);
    f.state.failToolsListStatus = 404;
    await assert.rejects(f.manager.startServer("test", process.cwd()));
    assert.equal(f.state.initializes, 1);
    assert.equal(f.state.deletes, 0);
    assert.equal(f.manager.getServer("test")?.state, "stopped");
  });
});
