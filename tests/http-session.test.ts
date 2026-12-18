import { it, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { once } from "node:events";
import { JSONRPCMessageSchema } from "@modelcontextprotocol/sdk/types.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { ServerManager } from "../src/server-manager.js";
import { terminateHttpSession } from "../src/http-session.js";
import { ToolBridge } from "../src/tool-bridge.js";
import { createMockContext, createMockExtension } from "./helpers/mock-extension.js";
import { ResourceBridge } from "../src/resource-bridge.js";

async function fixture(t: TestContext) {
  const state = {
    initializes: 0, calls: 0, deletes: 0, failures: 0, status: 404,
    stateless: false, failInitialize: false, failMethod: "",
    holdReinitialize: undefined as Promise<void> | undefined, onReinitialize: undefined as (() => void) | undefined,
  };
  const expired = new Set<string>();
  const http = createServer((req, res) => {
    if (req.method === "DELETE") {
      state.deletes++;
      assert.ok(req.headers["mcp-session-id"]);
      res.writeHead(200).end();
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
      let result: unknown;
      if (message.method === "initialize") {
        state.initializes++;
        if (state.initializes > 1) state.onReinitialize?.();
        assert.equal(req.headers["mcp-session-id"], undefined);
        if (state.failInitialize) {
          res.writeHead(503).end("unavailable");
          return;
        }
        if (!state.stateless) res.setHeader("Mcp-Session-Id", `session-${state.initializes}`);
        result = { protocolVersion: "2025-03-26", capabilities: { tools: {}, resources: {} },
          serverInfo: { name: "expiry", version: "1" } };
      } else if (message.method === "tools/list") {
        result = { tools: [{ name: "echo", inputSchema: { type: "object" } }] };
      } else {
        state.calls++;
        const session = String(req.headers["mcp-session-id"] ?? "");
        const reject = (!state.failMethod || state.failMethod === message.method) && state.failures-- > 0;
        if (expired.has(session) || reject) {
          if (state.status === 404 && session) expired.add(session);
          res.writeHead(state.status).end("rejected");
          return;
        }
        result = message.method === "resources/read"
          ? { contents: [{ uri: "test:one", text: "ok" }] }
          : { content: [{ type: "text", text: "ok" }] };
        if (message.method === "resources/list") result = { resources: [] };
        if (message.method === "resources/templates/list") result = { resourceTemplates: [] };
      }
      const hold = message.method === "initialize" && state.initializes > 1 ? state.holdReinitialize : undefined;
      void (hold ?? Promise.resolve()).then(() => {
        res.setHeader("Content-Type", "application/json");
        res.end(JSON.stringify({ jsonrpc: "2.0", id: message.id, result }));
      });
    });
  });
  http.listen(0, "127.0.0.1");
  await once(http, "listening");
  const address = http.address();
  assert.ok(address && typeof address !== "string");
  const settings = { toolPrefix: "mcp", requestTimeoutMs: 2000, maxRetries: 0 };
  const manager = new ServerManager({ settings, mcpServers: { test: {
    transport: "streamable-http", args: [], url: `http://127.0.0.1:${address.port}/mcp`, lifecycle: "lazy",
  } } });
  const pi = createMockExtension();
  const bridge = new ToolBridge(settings, pi.api);
  manager.setToolRefreshCallback((name, client, options) => bridge.refreshTools(name, client, options));
  manager.setServerStoppedCallback((name) => bridge.deactivateServer(name));
  t.after(async () => {
    await manager.shutdownAll();
    http.closeAllConnections();
    await new Promise<void>((resolve) => http.close(() => resolve()));
  });
  return { state, manager, http, async connect() {
    await manager.startServer("test", process.cwd());
    const client = manager.getServer("test")?.client;
    assert.ok(client);
    const tool = pi.tools.get("mcp_test_echo");
    return {
      client,
      call: (signal?: AbortSignal) => tool.execute("id", {}, signal, undefined, createMockContext()),
    };
  } };
}

it("stateful 404 retries once on a new client, including a retained tool closure used twice", async (t) => {
  const f = await fixture(t);
  const { call } = await f.connect();
  for (let i = 0; i < 2; i++) {
    f.state.failures = 1;
    assert.deepEqual((await call()).content, [{ type: "text", text: "ok" }]);
  }
  assert.equal(f.state.initializes, 3);
  assert.equal(f.state.calls, 4);
});

it("resources read and both catalog requests retry expired sessions", async (t) => {
  const f = await fixture(t);
  const { client } = await f.connect();
  const resources = new ResourceBridge();
  const options = { requestTimeoutMs: 2000 };
  f.state.failures = 1;
  assert.deepEqual(await resources.readResource("test", client, "test:one", options), [{ type: "text", text: "ok" }]);
  f.state.failures = 1;
  assert.deepEqual(await resources.getCatalog("test", client, options), { resources: [], templates: [] });
  resources.invalidate("test");
  f.state.failures = 1;
  f.state.failMethod = "resources/templates/list";
  assert.deepEqual(await resources.getCatalog("test", client, options), { resources: [], templates: [] });
  assert.equal(f.state.initializes, 4);
  assert.equal(f.state.calls, 8);
});

it("a second 404 rejects without a third request", async (t) => {
  const f = await fixture(t);
  const { call } = await f.connect();
  f.state.failures = 2;
  await assert.rejects(call(), /Error POSTing/);
  assert.equal(f.state.calls, 2);
  assert.equal(f.state.initializes, 2);
});

for (const [name, stateless, status] of [["stateless 404", true, 404], ["stateful 500", false, 500]] as const) {
  it(`${name} is not retried`, async (t) => {
    const f = await fixture(t);
    f.state.stateless = stateless;
    f.state.status = status;
    const { call } = await f.connect();
    f.state.failures = 1;
    await assert.rejects(call(), /Error POSTing/);
    assert.equal(f.state.calls, 1);
  });
}

it("two expired calls share one re-initialization", async (t) => {
  const f = await fixture(t);
  const { call } = await f.connect();
  f.state.failures = 2;
  const results = await Promise.all([call(), call()]);
  assert.ok(results.every((result) => result.content[0]?.type === "text"));
  assert.equal(f.state.initializes, 2);
  assert.equal(f.state.calls, 4);
});

it("an abort while the session restarts ends the call without waiting for it", async (t) => {
  const f = await fixture(t);
  const { call } = await f.connect();
  let release!: () => void;
  f.state.holdReinitialize = new Promise<void>((resolve) => { release = resolve; });
  t.after(() => release());
  f.state.failures = 1;
  const controller = new AbortController();
  // WHY: Abort while the replacement's initialize is held open by the fake server.
  f.state.onReinitialize = () => controller.abort();
  const outcome = await call(controller.signal).then(() => "resolved", () => "rejected");
  assert.equal(outcome, "rejected");
  // WHY: The call ended while the shared restart was still waiting on initialize.
  assert.equal(f.manager.getServer("test")?.state, "starting");
  assert.equal(f.state.calls, 1);
});

it("failed re-initialization rejects without replaying the tool", async (t) => {
  const f = await fixture(t);
  const { call } = await f.connect();
  f.state.failures = 1;
  f.state.failInitialize = true;
  await assert.rejects(call(), /503|unavailable/);
  assert.equal(f.state.initializes, 2);
  assert.equal(f.state.calls, 1);
  assert.equal(f.manager.getServer("test")?.state, "stopped");
});

it("shutdown twice sends exactly one DELETE", async (t) => {
  const f = await fixture(t);
  await f.connect();
  await f.manager.shutdownAll();
  await f.manager.shutdownAll();
  assert.equal(f.state.deletes, 1);
});

it("session DELETE stops waiting when its one-second bound fires", async () => {
  const transport = new StreamableHTTPClientTransport(new URL("http://127.0.0.1:9/mcp"), { sessionId: "expired" });
  let terminations = 0;
  transport.terminateSession = () => { terminations++; return new Promise<void>(() => undefined); };
  const delays: number[] = [];
  let cleared = 0;
  await terminateHttpSession(transport, {
    setTimeout: ((fire: () => void, ms: number) => { delays.push(ms); fire(); return 1; }) as unknown as typeof setTimeout,
    clearTimeout: () => { cleared++; },
  });
  assert.equal(terminations, 1);
  assert.deepEqual(delays, [1000]);
  assert.equal(cleared, 1);
});

it("shutdown with an unreachable endpoint finishes within the bound", async (t) => {
  const f = await fixture(t);
  await f.connect();
  f.http.closeAllConnections();
  await new Promise<void>((resolve) => f.http.close(() => resolve()));
  await f.manager.shutdownAll();
  assert.equal(f.manager.getServer("test")?.client, null);
});
