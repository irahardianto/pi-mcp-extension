import assert from "node:assert/strict";
import { getEventListeners } from "node:events";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { it, type TestContext } from "node:test";
import { setImmediate } from "node:timers/promises";
import type { Transport } from "@modelcontextprotocol/sdk/shared/transport.js";
import {
  StreamableHTTPClientTransport,
  StreamableHTTPError,
} from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import extension from "../src/index.js";
import { ServerManager } from "../src/server-manager.js";
import { buildToolName } from "../src/tool-names.js";
import {
  matchesToolPrefix,
  mayReachAnyMcpServer,
  reachedServerNames,
} from "../src/tool-namespace.js";
import { createMockContext, createMockExtension } from "./helpers/mock-extension.js";

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => { resolve = done; });
  return { promise, resolve };
}

// Keep the real SDK handshake and ToolBridge registration on either side of a held tools/list.
function connection(label: string, options?: { statefulHttp?: boolean }) {
  const listing = deferred();
  const release = deferred();
  const baseTransport: Transport = options?.statefulHttp
    ? new StreamableHTTPClientTransport(new URL("http://127.0.0.1:9/mcp"), {
        sessionId: `sess-${label}`,
      })
    : {
        start: async () => {},
        close: async () => {},
        send: async () => {},
      };
  baseTransport.start = async () => {};
  baseTransport.close = async () => {
    baseTransport.onclose?.();
  };
  baseTransport.send = async (message) => {
    if (!("id" in message && "method" in message)) return;
    const reply = (result: Record<string, unknown>) =>
      baseTransport.onmessage?.({ jsonrpc: "2.0", id: message.id, result });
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
  };
  return { transport: baseTransport, listing: listing.promise, release: release.resolve };
}

async function setup(t: TestContext, options?: { statefulHttp?: boolean; toolPrefix?: string }) {
  const dir = await mkdtemp(join(tmpdir(), "pi-mcp-readiness-"));
  const globalConfigPath = join(dir, "mcp.json");
  await writeFile(globalConfigPath, JSON.stringify({
    settings: { toolPrefix: options?.toolPrefix ?? "ext", maxRetries: 0 },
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
    const next = connection(connections.has(name) ? "replacement" : name, options);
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
  const update = (name: string, url: string) => {
    const idx = pi.mcpServers.findIndex((entry) => entry.name === name);
    const nextEntry = { name, config: { url }, extensionPath: "/ext.ts" };
    if (idx >= 0) pi.mcpServers[idx] = nextEntry;
    else pi.mcpServers.push(nextEntry);
    return pi.events.get("mcp_servers_change")({ servers: pi.mcpServers }, ctx);
  };
  const call = async (toolName: string, input: unknown = {}, signal?: AbortSignal) =>
    pi.events.get("tool_call")?.({ type: "tool_call", toolName, input }, { ...ctx, signal });
  return { pi, ctx, connections, create, add, update, call };
}

async function connected(t: TestContext, options?: { statefulHttp?: boolean; toolPrefix?: string }) {
  const harness = await setup(t, options);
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

it("never throws when event input is null/undefined or reachesTools throws or returns invalid values", async (t) => {
  const { pi, add, call, connections } = await setup(t);
  const registering = add("docs");
  await setImmediate();
  const docs = connections.get("docs")!;
  await docs.listing;

  const badReturns: unknown[] = [
    undefined,
    null,
    42,
    { bad: true },
    "none",
    [123, null, ""],
    {
      [Symbol.iterator]() {
        throw new Error("broken iterator");
      },
    },
  ];
  for (const returned of badReturns) {
    pi.tools.set("custom_reach", {
      name: "custom_reach",
      description: "custom_reach",
      execute: async () => ({ content: [{ type: "text", text: "" }] }),
      reachesTools: () => returned,
    });
    assert.equal(await pending(call("custom_reach", null)), false);
  }

  pi.tools.set("throwing_reach", {
    name: "throwing_reach",
    description: "throwing_reach",
    execute: async () => ({ content: [{ type: "text", text: "" }] }),
    reachesTools: () => {
      throw new Error("boom in reachesTools");
    },
  });
  assert.equal(await pending(call("throwing_reach", undefined)), false);
  assert.equal(await pending(call("codemode", null)), false);
  assert.equal(await pending(call("codemode", undefined)), false);

  // Resource tools with null/undefined input fall back to waiting on all in-flight servers without throwing.
  const listNull = call("mcp_list_resources", null);
  const readUndef = call("mcp_read_resource", undefined);
  assert.equal(await pending(listNull), true);
  assert.equal(await pending(readUndef), true);
  docs.release();
  await Promise.all([registering, listNull, readUndef]);
});

it("does not poison newly started peer attempts when an earlier slow attempt times out", async (t) => {
  const { add, call, connections } = await setup(t);
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const registering = add("docs", "slow");
  await setImmediate();
  const docsFirst = connections.get("docs")!;
  const slow = connections.get("slow")!;
  await Promise.all([docsFirst.listing, slow.listing]);
  docsFirst.release();
  await setImmediate();

  // Caller 1 starts waiting on `slow` (already in flight at t=0).
  const firstWait = call("tool_search");
  assert.equal(await pending(firstWait), true);
  // At t=1500ms, healthy `docs` crashes and starts a brand-new recovery.
  t.mock.timers.tick(1500);
  docsFirst.transport.onclose?.();
  await setImmediate();
  const docsNext = connections.get("docs")!;
  assert.notEqual(docsNext, docsFirst);
  await docsNext.listing;

  // At t=2000ms, Caller 1 times out on `slow`. Only `slow` waited the full bound.
  t.mock.timers.tick(500);
  await firstWait;

  // Subsequent call targeting `slow` skips the already-expired attempt immediately.
  assert.equal(await pending(call("mcp_list_resources", { server: "slow" })), false);
  // Subsequent call targeting `docs` STILL waits for `docs`'s fresh recovery!
  const docsCall = call("codemode", { code: "tools.ext_docs_echo()" });
  assert.equal(await pending(docsCall), true);
  docsNext.release();
  assert.equal(await pending(docsCall), false);
  await docsCall;
  slow.release();
  await registering;
});

it("waits through mcp_servers_change removeServer teardown and replacement discovery under one shared deadline", async (t) => {
  const { pi, call, update, connections, first } = await connected(t);
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const saved = pi.tools.get("ext_docs_echo");
  const closing = deferred();
  first.transport.close = () => closing.promise;

  // Update `docs` config so reconcileRegisteredServers awaits removeServer() before staging v2.
  const updating = update("docs", "http://localhost/mcp-v2");
  // Unrelated tools never block on pending mcp_servers_change staging.
  assert.equal(await pending(call("mcp_status")), false);

  const codemodeCall = call("codemode", { code: "tools.ext_docs_echo()" });
  const directCall = call(saved.name);
  const searchCall = call("tool_search");
  assert.equal(await pending(codemodeCall), true);
  assert.equal(await pending(directCall), true);
  assert.equal(await pending(searchCall), true);

  // Spend 1500ms in teardown, then finish close so v2 starts discovery.
  t.mock.timers.tick(1500);
  closing.resolve();
  await setImmediate();
  const next = connections.get("docs")!;
  assert.notEqual(next, first);
  await next.listing;
  assert.equal(await pending(codemodeCall), true);
  assert.equal(await pending(directCall), true);

  // Remaining budget is 500ms (total 2000ms, not a fresh 2000ms).
  t.mock.timers.tick(499);
  assert.equal(await pending(codemodeCall), true);
  t.mock.timers.tick(1);
  await Promise.all([codemodeCall, directCall, searchCall]);

  // Because v2 only got a partial budget after teardown, a new call still waits for v2!
  const followUp = call("codemode", { code: "tools.ext_docs_echo()" });
  assert.equal(await pending(followUp), true);
  next.release();
  await Promise.all([updating, followUp]);
  assert.equal((await saved.execute("", {})).content[0].text, "replacement");
});

it("waits for a mcp_servers_change turn queued behind an earlier reconcile turn", async (t) => {
  const { add, call, connections } = await setup(t);
  const firstTurn = add("slow");
  await setImmediate();
  const slow = connections.get("slow")!;
  await slow.listing;

  // Enqueue a second mcp_servers_change while turn 1 is still awaiting `slow`'s eager start.
  const secondTurn = add("docs");
  const waitingForDocs = call("codemode", { code: "tools.ext_docs_echo()" });
  assert.equal(await pending(waitingForDocs), true);

  slow.release();
  await firstTurn;
  await setImmediate();
  const docs = connections.get("docs")!;
  await docs.listing;
  assert.equal(await pending(waitingForDocs), true);

  docs.release();
  await Promise.all([secondTurn, waitingForDocs]);
});

it("clears server.recovery when a deferred error recovery bails out and deduplicates same-tick errors", async (t) => {
  const { connections, create, manager, first } = await connected(t);
  const server = manager.getServer("docs")!;

  // Duplicate same-tick stream errors keep one tracked recovery promise and spawn one replacement.
  first.transport.onerror?.(new Error("SSE stream disconnected 1"));
  const tracked = server.recovery;
  assert.ok(tracked);
  first.transport.onerror?.(new Error("SSE stream disconnected 2"));
  assert.equal(server.recovery, tracked);

  // If the server transitions out of ready before nextTurn runs, recovery bails out and clears server.recovery.
  server.state = "stopped";
  await setImmediate();
  await setImmediate();
  assert.equal(server.recovery, undefined);
  assert.equal(manager.hasInFlightWork(), false);
  assert.equal(create.mock.callCount(), 1);
  assert.equal(connections.get("docs"), first);
});

it("waits through stateful Streamable HTTP 404 recovery before startServer installs server.attempt", async (t) => {
  const { pi, call, connections, manager, first } = await connected(t, { statefulHttp: true });
  const server = manager.getServer("docs")!;
  const staleClient = server.client!;
  const saved = pi.tools.get("ext_docs_echo");

  // Trigger stateful HTTP 404 recovery; HttpSessionTracker schedules _executeRecovery on a microtask.
  const recovering = manager.recoverExpiredSession(
    "docs",
    staleClient,
    new StreamableHTTPError(404, "Session not found"),
  );
  // Immediately (before microtask / startServer), manager already reports in-flight work.
  assert.equal(manager.hasInFlightWork(), true);
  assert.equal(server.attempt, undefined);

  const calls = [
    call("tool_search"),
    call("codemode", { code: "tools.ext_docs_echo()" }),
    call(saved.name),
  ];
  for (const result of calls) assert.equal(await pending(result), true);

  await setImmediate();
  const next = connections.get("docs")!;
  assert.notEqual(next, first);
  await next.listing;
  for (const result of calls) assert.equal(await pending(result), true);

  next.release();
  const replacementClient = await recovering;
  assert.ok(replacementClient);
  assert.notEqual(replacementClient, staleClient);
  await Promise.all(calls);
  assert.equal(manager.hasInFlightWork(), false);
});

it("reachedServerNames enforces boundaries, skips bare aliases, and matches colliding/truncated pre-registration tools", () => {
  const noOwner = () => undefined;

  // Boundary checks: `s` (`mcp_s`) must not match `mcp_status` or substring occurrences.
  assert.deepEqual(reachedServerNames(["mcp_status", "mcp_search", "foo_mcp_s_bar"], "mcp", ["s"], noOwner), []);
  assert.deepEqual(reachedServerNames(["mcp_s", "mcp_s_ping", "mcp_s_"], "mcp", ["s"], noOwner), ["s"]);
  assert.deepEqual(reachedServerNames(["mcp_docs_echo"], "mcp", ["doc"], noOwner), []);
  assert.deepEqual(reachedServerNames(["mcp_doc_echo"], "mcp", ["doc"], noOwner), ["doc"]);

  // Bare server names like `tools` / `data` must not falsely match ordinary JS script words.
  assert.deepEqual(
    reachedServerNames(["const", "data", "await", "tools", "ext_docs_echo"], "ext", ["tools", "data", "docs"], noOwner),
    ["docs"],
  );
  // Prefixed `mcp__<stem>` aliases enforce double-underscore boundaries (`mcp__docs` must not match `mcp__docs_v2`).
  assert.deepEqual(reachedServerNames(["mcp__docs__echo"], "ext", ["docs", "doc"], noOwner), ["docs"]);
  assert.deepEqual(reachedServerNames(["mcp__docs__"], "ext", ["docs", "docs_v2"], noOwner), ["docs"]);
  assert.deepEqual(reachedServerNames(["mcp__docs_v2__echo"], "ext", ["docs", "docs_v2"], noOwner), ["docs_v2"]);
  assert.deepEqual(reachedServerNames(["mcp__docs_v2"], "ext", ["docs", "docs_v2"], noOwner), ["docs_v2"]);

  // Pre-registration colliding peers (`my-srv` loser vs `my_srv` winner).
  const loserTool = buildToolName("ext", "my-srv", "echo", true);
  assert.deepEqual(
    new Set(reachedServerNames([loserTool], "ext", ["my-srv", "my_srv"], noOwner)),
    new Set(["my-srv", "my_srv"]),
  );
  assert.deepEqual(reachedServerNames(["ext_my_srv_echo"], "ext", ["my-srv", "my_srv"], noOwner), ["my_srv"]);
  assert.deepEqual(reachedServerNames(["ext_my_srv_1f22ed7c"], "ext", ["my-srv", "my_srv"], noOwner), ["my-srv"]);
  assert.deepEqual(
    reachedServerNames([loserTool], "ext", ["my-srv", "my_srv"], (tool) => (tool === loserTool ? "my-srv" : undefined)),
    ["my-srv"],
  );

  // Pre-registration cross-server prefix overlap (`foo` vs `foo_bar`).
  assert.deepEqual(
    new Set(reachedServerNames(["mcp_foo_bar_baz"], "mcp", ["foo", "foo_bar"], noOwner)),
    new Set(["foo", "foo_bar"]),
  );

  // Pre-registration truncated long server name (> 55 chars) requires a hashed suffix.
  const longServer = "very_long_mcp_server_name_exceeding_fifty_five_characters_total";
  const truncatedTool = buildToolName("mcp", longServer, "echo");
  assert.equal(truncatedTool.length, 64);
  assert.deepEqual(reachedServerNames([truncatedTool], "mcp", [longServer], noOwner), [longServer]);
  const nonHashed64 = `${truncatedTool.slice(0, 56)}zzzzzzzz`;
  assert.equal(nonHashed64.length, 64);
  assert.deepEqual(reachedServerNames([nonHashed64], "mcp", [longServer], noOwner), []);

  // >55-char toolPrefix matches truncated hashed tools via matchesToolPrefix and mayReachAnyMcpServer.
  const longPrefix = `p${"x".repeat(56)}`;
  const longPrefixTool = buildToolName(longPrefix, "docs", "echo");
  assert.equal(longPrefixTool.length, 64);
  assert.equal(matchesToolPrefix(longPrefixTool, longPrefix), true);
  assert.equal(matchesToolPrefix("read", longPrefix), false);
  assert.equal(mayReachAnyMcpServer([longPrefixTool], longPrefix, noOwner), true);
  assert.equal(mayReachAnyMcpServer(["tools", "read"], "ext", noOwner), false);
  assert.equal(mayReachAnyMcpServer(["mcp__docs__echo"], "ext", noOwner), true);
  assert.equal(mayReachAnyMcpServer("all", "ext", noOwner), true);

  // Invalid reach values never throw.
  for (const invalid of [undefined, null, 42, {}, "none", [null, 123, ""]]) {
    assert.deepEqual(reachedServerNames(invalid, "mcp", ["docs"], noOwner), []);
  }
});

it("waits for a >55-char toolPrefix direct MCP call during mcp_servers_change replacement", async (t) => {
  const longPrefix = `p${"x".repeat(56)}`;
  const { pi, call, update, connections, first } = await connected(t, { toolPrefix: longPrefix });
  const expectedToolName = buildToolName(longPrefix, "docs", "echo");
  const saved = pi.tools.get(expectedToolName);
  assert.ok(saved);
  const closing = deferred();
  first.transport.close = () => closing.promise;

  const updating = update("docs", "http://localhost/mcp-v2");
  const directCall = call(saved.name);
  assert.equal(await pending(directCall), true);

  closing.resolve();
  await setImmediate();
  const next = connections.get("docs")!;
  assert.notEqual(next, first);
  await next.listing;
  assert.equal(await pending(directCall), true);

  next.release();
  await Promise.all([updating, directCall]);
  assert.equal((await saved.execute("", {})).content[0].text, "replacement");
});

it("expires a timed-out attempt after microtask-only mcp_servers_change staging without double-waiting", async (t) => {
  const { add, call, connections } = await setup(t);
  t.mock.timers.enable({ apis: ["setTimeout"] });
  // Call tool_search on the same tick as add("docs") so it enters waitForStagedServers
  // with microtask-only staging (0 ms elapsed before startServer installs server.attempt).
  const registering = add("docs");
  const firstWait = call("tool_search");
  assert.equal(await pending(firstWait), true);

  t.mock.timers.tick(2000);
  await firstWait;

  // The attempt waited a full 2000 ms bound, so a follow-up call must not pay another 2000 ms.
  assert.equal(await pending(call("tool_search")), false);
  connections.get("docs")!.release();
  await registering;
});

it("does not stall non-MCP codemode scripts or throwing reachesTools on queued mcp_servers_change staging", async (t) => {
  const { pi, add, call, connections } = await setup(t);
  const firstTurn = add("slow");
  await setImmediate();
  const slow = connections.get("slow")!;
  await slow.listing;

  // Turn 2 is queued behind Turn 1's slow eager start, keeping pendingStaging active.
  const secondTurn = add("docs");
  let reachInvocations = 0;
  pi.tools.set("throwing_reach", {
    name: "throwing_reach",
    description: "throwing_reach",
    execute: async () => ({ content: [{ type: "text", text: "" }] }),
    reachesTools: () => {
      reachInvocations += 1;
      throw new Error("boom");
    },
  });

  assert.equal(await pending(call("codemode", { code: "return tools.read({ path: 'README.md' })" })), false);
  assert.equal(await pending(call("codemode", { code: "" })), false);
  assert.equal(await pending(call("throwing_reach", {})), false);
  assert.equal(reachInvocations, 1);

  slow.release();
  await firstTurn;
  await setImmediate();
  connections.get("docs")!.release();
  await secondTurn;
});

it("releases pending staging waiters cleanly on concurrent session reload or shutdown without leaking timers", async (t) => {
  const { pi, ctx, call, update, connections, first } = await connected(t);
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const closing = deferred();
  first.transport.close = () => closing.promise;

  const updating = update("docs", "http://localhost/mcp-v2");
  const clear = t.mock.method(globalThis, "clearTimeout");
  const scheduled = t.mock.method(globalThis, "setTimeout");
  const waiting = call("tool_search");
  assert.equal(await pending(waiting), true);

  // Trigger a reload while removeServer() is still holding pendingStaging.
  const reloading = pi.events.get("session_start")({ reason: "reload" }, ctx);
  await waiting;
  for (const timer of scheduled.mock.calls) {
    assert.ok(clear.mock.calls.some((c) => c.arguments[0] === timer.result));
  }

  closing.resolve();
  await updating;
  // Reload re-stages extension-registered `docs` and starts eager discovery; wait for its
  // replacement transport to reach tools/list and release it so the reload turn completes.
  let reloaded = connections.get("docs");
  while (!reloaded || reloaded === first) {
    await setImmediate();
    reloaded = connections.get("docs");
  }
  await reloaded.listing;
  reloaded.release();
  await reloading;
});

it("shares AttemptWaits timeout expiry across _scheduleErrorRecovery nextTurn handoff into _restart", async (t) => {
  const { connections, manager, first } = await connected(t);
  t.mock.timers.enable({ apis: ["setTimeout"] });

  // Fire transport.onerror and start waiting BEFORE nextTurn() transitions into _restart().
  first.transport.onerror?.(new Error("SSE stream disconnected"));
  const firstWait = manager.waitForInFlight(["docs"], { timeoutMs: 2000 });
  await setImmediate();
  const next = connections.get("docs")!;
  assert.notEqual(next, first);
  await next.listing;
  assert.equal(await pending(firstWait), true);

  // Timeout at 2000 ms must mark the active server.recovery promise expired for subsequent callers.
  t.mock.timers.tick(2000);
  await firstWait;
  assert.equal(await pending(manager.waitForInFlight(["docs"], { timeoutMs: 2000 })), false);

  next.release();
  await setImmediate();
  assert.equal(manager.getServer("docs")?.state, "ready");
});

it("clears recovery state without resurrection when stopServer races HTTP 404 onerror and recoverExpiredSession", async (t) => {
  const { create, manager, first } = await connected(t, { statefulHttp: true });
  const server = manager.getServer("docs")!;
  const staleClient = server.client!;
  const error404 = new StreamableHTTPError(404, "Session not found");

  // Same tick: transport.onerror schedules fallback recovery AND caller invokes recoverExpiredSession.
  first.transport.onerror?.(error404);
  const recovering = manager.recoverExpiredSession("docs", staleClient, error404);
  assert.equal(manager.hasInFlightWork(), true);

  // External stop arrives before either the recovery microtask or setImmediate fallback runs.
  await manager.stopServer("docs");
  const recovered = await recovering;
  await setImmediate();
  await setImmediate();

  assert.equal(recovered, undefined);
  assert.equal(server.state, "stopped");
  assert.equal(server.recovery, undefined);
  assert.equal(server.attempt, undefined);
  assert.equal(manager.hasInFlightWork(), false);
  assert.equal(create.mock.callCount(), 1);
});

