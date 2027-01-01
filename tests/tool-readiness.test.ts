import assert from "node:assert/strict";
import { getEventListeners } from "node:events";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { it, type TestContext } from "node:test";
import { setImmediate } from "node:timers/promises";
import type { Transport } from "@modelcontextprotocol/sdk/shared/transport.js";
import extension from "../src/index.js";
import { ServerManager } from "../src/server-manager.js";
import { createMockContext, createMockExtension } from "./helpers/mock-extension.js";

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => { resolve = done; });
  return { promise, resolve };
}

// Keep the real SDK handshake and ToolBridge registration on either side of a held tools/list.
function connection(label: string) {
  const listing = deferred();
  const release = deferred();
  const transport: Transport = {
    start: async () => {},
    close: async () => transport.onclose?.(),
    async send(message) {
      if (!("id" in message && "method" in message)) return;
      const reply = (result: Record<string, unknown>) =>
        transport.onmessage?.({ jsonrpc: "2.0", id: message.id, result });
      if (message.method === "initialize") {
        reply({
          protocolVersion: "2025-03-26", capabilities: { tools: {} },
          serverInfo: { name: label, version: "1" },
        });
      } else if (message.method === "tools/list") {
        listing.resolve();
        await release.promise;
        reply({ tools: [{ name: "echo", inputSchema: { type: "object" } }] });
      } else if (message.method === "tools/call") {
        reply({ content: [{ type: "text", text: label }] });
      }
    },
  };
  return { transport, listing: listing.promise, release: release.resolve };
}

async function setup(t: TestContext) {
  const dir = await mkdtemp(join(tmpdir(), "pi-mcp-readiness-"));
  const globalConfigPath = join(dir, "mcp.json");
  await writeFile(globalConfigPath, JSON.stringify({
    settings: { toolPrefix: "ext", maxRetries: 0 },
    mcpServers: { lazy: { command: "mock" } },
  }));
  const ctx = createMockContext({ cwd: dir, hasUI: true });
  const pi = createMockExtension();
  for (const name of ["codemode", "tool_search"]) {
    pi.tools.set(name, {
      name, description: name, execute: async () => ({ content: [{ type: "text", text: "" }] }),
      reachesTools: ({ code }: { code?: string }) =>
        name === "tool_search" || code === "searchTools()" ? "all" : code?.match(/\w+/g) ?? [],
    });
  }
  const connections = new Map<string, ReturnType<typeof connection>>();
  const create = t.mock.method(ServerManager.prototype, "createTransport", (name: string) => {
    const next = connection(connections.has(name) ? "replacement" : name);
    connections.set(name, next);
    return next.transport;
  });
  t.after(async () => {
    for (const next of connections.values()) next.release();
    await pi.events.get("session_shutdown")({}, ctx);
    await rm(dir, { recursive: true, force: true });
  });
  await extension(pi.api, { globalConfigPath, bootstrapCwd: dir });
  await pi.events.get("session_start")({}, ctx);
  const add = (...names: string[]) => {
    for (const name of names) pi.mcpServers.push({ name, config: { url: "http://localhost/mcp" }, extensionPath: "/ext.ts" });
    return pi.events.get("mcp_servers_change")({ servers: pi.mcpServers }, ctx);
  };
  const call = async (toolName: string, input = {}, signal?: AbortSignal) =>
    pi.events.get("tool_call")?.({ type: "tool_call", toolName, input }, { ...ctx, signal });
  return { pi, connections, create, add, call };
}

async function connected(t: TestContext) {
  const harness = await setup(t);
  const registering = harness.add("docs");
  await setImmediate();
  const first = harness.connections.get("docs")!;
  first.release();
  await registering;
  const manager = harness.create.mock.calls[0]!.this;
  assert.ok(manager instanceof ServerManager);
  return { ...harness, first, manager };
}

async function pending(call: Promise<unknown>): Promise<boolean> {
  return Promise.race([call.then(() => false), setImmediate(true)]);
}

it("waits for dynamic discovery only on servers reached by the call", async (t) => {
  const { pi, add, call, connections } = await setup(t);
  const registering = add("docs", "slow");
  await setImmediate();
  const docs = connections.get("docs")!;
  const slow = connections.get("slow")!;
  await Promise.all([docs.listing, slow.listing]);
  const targeted = [
    call("codemode", { code: "tools.ext_docs_echo()" }),
    call("mcp_list_resources", { server: "docs" }),
    call("mcp_read_resource", { server: "docs", uri: "file:///a" }),
  ];
  const all = [call("tool_search"), call("codemode", { code: "searchTools()" }), call("mcp_list_resources")];
  for (const result of [...targeted, ...all]) assert.equal(await pending(result), true);
  docs.release();
  for (const result of targeted) assert.equal(await pending(result), false);
  assert.ok(pi.tools.has("ext_docs_echo"));
  await pi.tools.get("mcp_list_resources").execute("", { server: "docs" });
  for (const result of all) assert.equal(await pending(result), true);
  slow.release();
  await Promise.all([registering, ...all]);
  assert.ok(pi.tools.has("ext_slow_echo"));
});

it("waits through recovery shutdown and discovery, including a direct call prepared by Pi", async (t) => {
  const { pi, call, connections, manager, first } = await connected(t);
  const saved = pi.tools.get("ext_docs_echo");
  const closing = deferred();
  first.transport.close = () => closing.promise;
  manager.getServer("docs")!.client!.onclose?.();
  const calls = [call("tool_search"), call("codemode", { code: "ext_docs_echo" }), call(saved.name)];
  for (const result of calls) assert.equal(await pending(result), true);
  closing.resolve();
  await setImmediate();
  const next = connections.get("docs")!;
  assert.notEqual(next, first);
  await next.listing;
  for (const result of calls) assert.equal(await pending(result), true);
  next.release();
  for (const result of calls) assert.equal(await pending(result), false);
  await Promise.all(calls);
  assert.equal((await saved.execute("", {})).content[0].text, "replacement");
});

it("does not start lazy or stopped servers, or revive a recovery cancelled during cleanup", async (t) => {
  const { call, create, manager, first } = await connected(t);
  const closing = deferred();
  first.transport.close = () => closing.promise;
  manager.getServer("docs")!.client!.onclose?.();
  const waiting = call("tool_search");
  assert.equal(await pending(waiting), true);
  await manager.stopServer("docs");
  closing.resolve();
  await waiting;
  assert.equal(await pending(call("tool_search")), false);
  assert.equal(await pending(call("mcp_list_resources")), false);
  assert.equal(create.mock.callCount(), 1);
});

it("releases independent callers on abort, timeout and success, and does not wait twice on a timed-out attempt", async (t) => {
  const { pi, add, call, connections, create } = await setup(t);
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const registering = add("docs");
  await setImmediate();
  const docs = connections.get("docs")!;
  await docs.listing;
  const clear = t.mock.method(globalThis, "clearTimeout");
  const scheduled = t.mock.method(globalThis, "setTimeout");
  const controller = new AbortController();
  const { signal } = controller;
  const aborted = call("tool_search", {}, signal);
  const other = new AbortController().signal;
  const timed = call("tool_search", {}, other);
  assert.equal(await pending(aborted), true);
  controller.abort();
  await aborted;
  assert.equal(getEventListeners(signal, "abort").length, 0);
  assert.equal(clear.mock.callCount(), 1);
  assert.equal(await pending(call("tool_search", {}, signal)), false);
  t.mock.timers.tick(1999);
  assert.equal(await pending(timed), true);
  t.mock.timers.tick(1);
  await timed;
  assert.equal(getEventListeners(other, "abort").length, 0);
  assert.equal(clear.mock.callCount(), 2);
  // The same attempt already cost one call the full bound: a later call goes straight through.
  const retry = call("tool_search", {}, other);
  assert.equal(await pending(retry), false);
  delete pi.tools.get("codemode").reachesTools;
  assert.equal(await pending(call("codemode")), false);
  assert.equal(await pending(call("mcp_status")), false);
  docs.release();
  await Promise.all([retry, registering]);
  assert.equal(getEventListeners(other, "abort").length, 0);
  assert.equal(scheduled.mock.callCount(), 2);
  for (const timer of scheduled.mock.calls) {
    assert.ok(clear.mock.calls.some((c) => c.arguments[0] === timer.result));
  }
  assert.equal(create.mock.callCount(), 1);
  assert.equal(await pending(call("tool_search")), false);
});

it("a rejected attempt releases the waiter without failing the hook or masking another attempt", async (t) => {
  const { add, call, connections } = await setup(t);
  const registering = add("bad", "slow");
  await setImmediate();
  const bad = connections.get("bad")!;
  await bad.listing;
  const waiting = call("tool_search");
  const single = call("mcp_list_resources", { server: "bad" });
  assert.equal(await pending(single), true);
  bad.transport.onclose?.();
  await single;
  assert.equal(await pending(waiting), true);
  connections.get("slow")!.release();
  await Promise.all([registering, waiting]);
});

it("matches a disambiguated namespace before either peer has registered tools", async (t) => {
  const { add, call, connections } = await setup(t);
  const registering = add("my-srv", "my_srv");
  const hashed = call("codemode", { code: "ext_my_srv_1f22ed7c" });
  const base = call("codemode", { code: "tools.ext_my_srv_echo()" });
  assert.equal(await pending(hashed), true);
  connections.get("my-srv")!.release();
  assert.equal(await pending(hashed), false);
  assert.equal(await pending(base), true);
  connections.get("my_srv")!.release();
  await Promise.all([base, registering]);
});

it("a queued stream error followed by close keeps existing waiters through the actual restart", async (t) => {
  const { connections, manager, first } = await connected(t);
  first.transport.onerror?.(new Error("SSE stream disconnected"));
  const waiting = manager.waitForInFlight(["docs"], { timeoutMs: 2000 });
  first.transport.onclose?.();
  assert.equal(await pending(waiting), true);
  connections.get("docs")!.release();
  await waiting;
  assert.equal(manager.getServer("docs")?.state, "ready");
});

it("follows a newer attempt while waiting for a peer without resetting the deadline", async (t) => {
  const { add, call, connections } = await setup(t);
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const registering = add("docs", "slow");
  const waiting = call("tool_search");
  assert.equal(await pending(waiting), true);
  const first = connections.get("docs")!;
  first.release();
  await setImmediate();
  t.mock.timers.tick(1500);
  first.transport.onclose?.();
  connections.get("slow")!.release();
  await registering;
  assert.equal(await pending(waiting), true);
  t.mock.timers.tick(500);
  assert.equal(await pending(waiting), false);
});

it("does not charge a search timeout to a recovery that began while it waited for another server", async (t) => {
  const { add, call, connections, first } = await connected(t);
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const registering = add("slow");
  await setImmediate();
  const slow = connections.get("slow")!;
  await slow.listing;
  const search = call("tool_search");
  assert.equal(await pending(search), true);
  t.mock.timers.tick(1999);

  first.transport.onclose?.();
  await setImmediate();
  const replacement = connections.get("docs")!;
  assert.notEqual(replacement, first);
  await replacement.listing;
  t.mock.timers.tick(1);
  await search;

  assert.equal(await pending(call("mcp_list_resources", { server: "slow" })), false);
  const targeted = call("mcp_list_resources", { server: "docs" });
  assert.equal(await pending(targeted), true);
  replacement.release();
  await targeted;
  slow.release();
  await registering;
});
