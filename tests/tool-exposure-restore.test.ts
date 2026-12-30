import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { it } from "node:test";
import { fileURLToPath } from "node:url";
import {
  createAgentSession,
  DefaultResourceLoader,
  SessionManager,
  SettingsManager,
  type ExtensionFactory,
} from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import extension from "../src/index.js";
import { EXPOSURE_SNAPSHOT_ENTRY, ToolExposureRestore } from "../src/tool-exposure-restore.js";
import type { McpExposure } from "../src/tool-exposure.js";
import { createMockContext, createMockExtension } from "./helpers/mock-extension.js";

interface Entry {
  type: "custom";
  customType: string;
  data: unknown;
}

const MOCK_SERVER_ARGS = [
  "--import",
  import.meta.resolve("tsx/esm"),
  fileURLToPath(new URL("./mock-server.ts", import.meta.url)),
];

function runner(branch: Entry[], pending: Set<string>, options?: { legacyPi?: boolean }) {
  const legacyPi = options?.legacyPi ?? false;
  const mock = createMockExtension({
    activeTools: ["read", "bash"],
    tools: legacyPi
      ? [
          {
            name: "read",
            description: "read",
            execute: async () => ({ content: [{ type: "text", text: "ok" }], details: undefined }),
          },
        ]
      : ["tool_search", "codemode"].map((name) => ({
          name,
          description: name,
          exposure: "direct" as const,
          reachesTools: true,
          execute: async () => ({ content: [{ type: "text", text: "ok" }], details: undefined }),
        })),
  });
  mock.api.appendEntry = (customType, data) => branch.push({ type: "custom", customType, data });
  const register = mock.api.registerTool;
  mock.api.registerTool = (tool) => {
    const registered = legacyPi
      ? { ...tool, exposure: undefined }
      : { ...tool, exposure: tool.exposure ?? "direct" };
    register(registered as Parameters<typeof register>[0]);
    if (!legacyPi && registered.exposure !== "hidden" && pending.delete(tool.name)) {
      mock.activeTools = [...mock.activeTools, tool.name];
    }
  };
  // WHY: Pi 1.3.0 clears *all* pending names as soon as one active tool is removed.
  mock.api.setActiveTools = (names) => {
    if (mock.activeTools.some((name) => !names.includes(name))) pending.clear();
    mock.activeTools = names;
  };
  return mock;
}

function makeCtx(dir: string, branch: Entry[]) {
  const ctx = createMockContext({ cwd: dir });
  Object.assign(ctx.sessionManager, { getBranch: () => [...branch] });
  return ctx;
}

it("does not carry a stale snapshot, corrupt entry, or queued removal across branches (#343)", () => {
  const branch: Entry[] = [];
  const mock = runner(branch, new Set());
  const ctx = createMockContext();
  Object.assign(ctx.sessionManager, { getBranch: () => branch });
  const bindings = new Map<string, { exposure: McpExposure }>([["echo", { exposure: "direct" }]]);
  const restore = new ToolExposureRestore(mock.api, bindings);

  restore.begin(ctx);
  restore.finish();
  restore.save(ctx);
  restore.save(ctx);
  assert.equal(branch.length, 1);
  assert.equal(branch[0]?.customType, EXPOSURE_SNAPSHOT_ENTRY);
  assert.deepEqual(branch[0]?.data, { direct: ["echo"], active: ["bash", "read"] });

  bindings.set("echo", { exposure: "deferred" });
  mock.activeTools = ["read", "bash", "echo"];
  restore.begin(ctx);
  restore.restored("echo");
  restore.flush();
  assert.deepEqual(mock.activeTools, ["read", "bash", "echo"]);

  // Corrupt latest entry stops lookup instead of falling through to the prior snapshot.
  branch.push({ type: "custom", customType: EXPOSURE_SNAPSHOT_ENTRY, data: { direct: ["echo", 42] } });
  restore.begin(ctx);
  restore.restored("echo");
  restore.finish();
  assert.deepEqual(mock.activeTools, ["read", "bash", "echo"]);

  branch.pop();
  restore.readBranch(ctx);
  restore.restored("echo");
  restore.flush();
  assert.deepEqual(mock.activeTools, ["read", "bash"]);

  restore.save(ctx);
  assert.deepEqual(branch.at(-1)?.data, { direct: [] });
  // Subsequent save with 0 direct tools writes nothing more.
  restore.save(ctx);
  assert.equal(branch.length, 2);

  for (const entries of [branch, []]) {
    Object.assign(ctx.sessionManager, { getBranch: () => entries });
    mock.activeTools = ["read", "bash", "echo"];
    restore.begin(ctx);
    restore.restored("echo");
    restore.finish();
    assert.deepEqual(mock.activeTools, ["read", "bash", "echo"]);
  }
});

it("gates snapshot writes for 0 direct tools and Pi < 1.3.0 runtimes (#343)", () => {
  const branch: Entry[] = [];
  const ctx = createMockContext();
  Object.assign(ctx.sessionManager, { getBranch: () => branch });

  // Pi 1.3.0 with 0 direct tools (empty or indirect-only): writes nothing.
  const modern = runner(branch, new Set());
  const indirectBindings = new Map<string, { exposure: McpExposure }>([
    ["echo", { exposure: "deferred" }],
    ["add", { exposure: "codemode" }],
  ]);
  const modernRestore = new ToolExposureRestore(modern.api, indirectBindings);
  modernRestore.begin(ctx);
  modernRestore.finish();
  modernRestore.save(ctx);
  assert.equal(branch.length, 0);

  // Pi < 1.3.0 with direct tools: writes nothing.
  const legacy = runner(branch, new Set(), { legacyPi: true });
  const directBindings = new Map<string, { exposure: McpExposure }>([["echo", { exposure: "direct" }]]);
  const legacyRestore = new ToolExposureRestore(legacy.api, directBindings);
  legacyRestore.begin(ctx);
  legacyRestore.finish();
  legacyRestore.save(ctx);
  assert.equal(branch.length, 0);
});

it("flushes deferred narrowed tools when forced before a turn (#343)", () => {
  const branch: Entry[] = [
    {
      type: "custom",
      customType: EXPOSURE_SNAPSHOT_ENTRY,
      data: { direct: ["echo"], active: ["read", "bash", "echo", "late"] },
    },
  ];
  const mock = runner(branch, new Set());
  const ctx = createMockContext();
  Object.assign(ctx.sessionManager, { getBranch: () => branch });
  const restore = new ToolExposureRestore(
    mock.api,
    new Map([["echo", { exposure: "deferred" as const }]]),
  );
  mock.activeTools = ["read", "bash", "echo"];
  restore.begin(ctx);
  restore.restored("echo");
  restore.finish();
  assert.deepEqual(mock.activeTools, ["read", "bash", "echo"]);

  restore.flush(true);
  assert.deepEqual(mock.activeTools, ["read", "bash"]);
});

it("defers a snapshot without an active list until the next turn and preserves deferral across reload (#343)", () => {
  const branch: Entry[] = [
    { type: "custom", customType: EXPOSURE_SNAPSHOT_ENTRY, data: { direct: ["echo"] } },
  ];
  const mock = runner(branch, new Set(["late"]));
  const ctx = createMockContext();
  Object.assign(ctx.sessionManager, { getBranch: () => branch });
  const bindings = new Map([["echo", { exposure: "deferred" as const }]]);
  const restore = new ToolExposureRestore(mock.api, bindings);
  mock.activeTools = ["read", "echo"];
  restore.begin(ctx);
  restore.restored("echo");
  restore.finish();
  assert.deepEqual(mock.activeTools, ["read", "echo"]);

  // Reloading before a turn must keep conservative deferral when `active` was unknown.
  restore.captureReload(ctx);
  const reloaded = new ToolExposureRestore(mock.api, bindings);
  reloaded.begin(ctx, true);
  reloaded.restored("echo");
  reloaded.finish();
  assert.deepEqual(mock.activeTools, ["read", "echo"]);
  reloaded.flush(true);
  assert.deepEqual(mock.activeTools, ["read"]);
});

it("brackets nested batches and clears all state on reset() (#343)", () => {
  const branch: Entry[] = [
    {
      type: "custom",
      customType: EXPOSURE_SNAPSHOT_ENTRY,
      data: { direct: ["echo"], active: ["read", "echo"] },
    },
  ];
  const mock = runner(branch, new Set());
  const ctx = createMockContext();
  Object.assign(ctx.sessionManager, { getBranch: () => branch });
  const restore = new ToolExposureRestore(
    mock.api,
    new Map([["echo", { exposure: "deferred" as const }]]),
  );
  mock.activeTools = ["read", "echo"];
  restore.readBranch(ctx);
  restore.beginBatch();
  restore.beginBatch();
  restore.restored("echo");
  restore.endBatch();
  // Still inside outer batch: must not flush yet.
  assert.deepEqual(mock.activeTools, ["read", "echo"]);
  restore.endBatch();
  assert.deepEqual(mock.activeTools, ["read"]);

  // Re-arm and verify reset() wipes both pending removals and persisted knowledge.
  mock.activeTools = ["read", "echo"];
  restore.begin(ctx);
  restore.restored("echo");
  restore.reset();
  restore.flush(true);
  assert.deepEqual(mock.activeTools, ["read", "echo"]);
});

it("flushes narrowed tools on force=true during an in-flight batch while keeping save() deferred (#343)", () => {
  const branch: Entry[] = [
    {
      type: "custom",
      customType: EXPOSURE_SNAPSHOT_ENTRY,
      data: { direct: ["echo"], active: ["read", "bash", "echo"] },
    },
  ];
  const mock = runner(branch, new Set());
  const ctx = createMockContext();
  Object.assign(ctx.sessionManager, { getBranch: () => branch });
  const bindings = new Map<string, { exposure: McpExposure }>([["echo", { exposure: "deferred" }]]);
  const restore = new ToolExposureRestore(mock.api, bindings);
  mock.activeTools = ["read", "bash", "echo"];
  restore.readBranch(ctx);
  restore.beginBatch();
  restore.restored("echo");

  // Non-forced flush waits for the in-flight batch.
  restore.flush();
  assert.deepEqual(mock.activeTools, ["read", "bash", "echo"]);

  // A turn starting mid-batch forces flush (Pi clears _pendingToolNames at run start anyway),
  // while save() stays deferred so the persisted snapshot is not overwritten mid-batch.
  restore.flush(true);
  assert.deepEqual(mock.activeTools, ["read", "bash"]);
  restore.save(ctx);
  assert.equal(branch.length, 1);

  restore.endBatch();
  restore.save(ctx);
  assert.equal(branch.length, 2);
  assert.deepEqual(branch.at(-1)?.data, { direct: [] });
});

it("clears resolved direct history when a narrowed tool was already removed externally before flush (#343)", () => {
  const branch: Entry[] = [
    {
      type: "custom",
      customType: EXPOSURE_SNAPSHOT_ENTRY,
      data: { direct: ["echo"], active: ["read", "bash", "echo", "late"] },
    },
  ];
  const mock = runner(branch, new Set());
  const ctx = createMockContext();
  Object.assign(ctx.sessionManager, { getBranch: () => branch });
  const bindings = new Map<string, { exposure: McpExposure }>([["echo", { exposure: "deferred" }]]);
  const restore = new ToolExposureRestore(mock.api, bindings);
  mock.activeTools = ["read", "bash", "echo"];
  restore.begin(ctx);
  restore.restored("echo");
  restore.finish();

  // Another extension or command deactivates "echo" before the deferred flush runs.
  mock.activeTools = ["read", "bash", "late"];
  restore.flush();

  // Later, the user loads "echo" via tool_search and runs /reload before a turn:
  // the resolved narrowing must not resurface from stale `direct` history.
  mock.activeTools = ["read", "bash", "late", "echo"];
  restore.captureReload(ctx);
  const reloaded = new ToolExposureRestore(mock.api, bindings);
  reloaded.begin(ctx, true);
  reloaded.restored("echo");
  reloaded.finish();
  assert.deepEqual(mock.activeTools, ["read", "bash", "late", "echo"]);
});

for (const [reason, exposure] of [
  ["reload", "deferred"],
  ["resume", "codemode"],
] as const) {
  it(`drops only previously direct tools on ${reason} with ${exposure} exposure (#343)`, async () => {
    const dir = await mkdtemp(join(tmpdir(), "pi-mcp-narrow-"));
    const branch: Entry[] = [];
    const ctx = makeCtx(dir, branch);
    const options = { bootstrapCwd: dir, globalConfigPath: join(dir, "absent.json") };
    const servers = ["alpha", "beta"];
    const echo = servers.map((name) => `mcp_${name}_echo`);
    const searched = servers.map((name) => `mcp_${name}_add`);
    const config = async (direct: boolean) => {
      const server = {
        command: "node",
        args: MOCK_SERVER_ARGS,
        lifecycle: "eager",
        exposure,
        toolExposure: direct ? { echo: "direct" } : {},
      };
      await writeFile(
        join(dir, ".pi", "mcp.json"),
        JSON.stringify({
          settings: { maxRetries: 0 },
          mcpServers: { alpha: server, beta: server },
        }),
      );
    };
    let mock = runner(branch, new Set());
    try {
      await mkdir(join(dir, ".pi"));
      await config(true);
      await extension(mock.api, options);
      await mock.events.get("session_start")({ reason: "new" }, ctx);
      assert.deepEqual(
        mock.activeTools.filter((name) => name.startsWith("mcp_")),
        echo,
      );
      await mock.events.get("before_agent_start")({}, ctx);
      mock.activeTools = [...mock.activeTools, ...searched];
      await mock.events.get("tool_execution_end")({}, ctx);
      const pending = new Set([...echo, ...searched]);
      await mock.events.get("session_shutdown")(
        { reason: reason === "reload" ? "reload" : "quit" },
        ctx,
      );

      // Both servers narrow one tool and restore one. Whichever connects first must
      // leave the other server's pending search result intact.
      await config(false);
      mock = runner(branch, pending);
      await extension(mock.api, options);
      await mock.events.get("session_start")({ reason }, ctx);
      assert.deepEqual(
        mock.activeTools.filter((name) => name.startsWith("mcp_")),
        searched,
      );
      assert.ok(mock.activeTools.includes(exposure === "deferred" ? "tool_search" : "codemode"));
      assert.ok(mock.activeTools.includes("read"));
    } finally {
      await mock.events.get("session_shutdown")?.({ reason: "quit" }, ctx);
      await rm(dir, { recursive: true, force: true });
    }
  });
}

it("preserves persisted branch snapshot across double /reload -> quit -> resume (#343)", async () => {
  const dir = await mkdtemp(join(tmpdir(), "pi-mcp-double-reload-"));
  const branch: Entry[] = [];
  const ctx = makeCtx(dir, branch);
  const options = { bootstrapCwd: dir, globalConfigPath: join(dir, "absent.json") };
  const writeCfg = async (direct: boolean) => {
    await writeFile(
      join(dir, ".pi", "mcp.json"),
      JSON.stringify({
        settings: { maxRetries: 0 },
        mcpServers: {
          alpha: {
            command: "node",
            args: MOCK_SERVER_ARGS,
            lifecycle: "eager",
            exposure: "deferred",
            toolExposure: direct ? { echo: "direct" } : {},
          },
        },
      }),
    );
  };
  let mock = runner(branch, new Set());
  try {
    await mkdir(join(dir, ".pi"));
    await writeCfg(true);
    await extension(mock.api, options);
    await mock.events.get("session_start")({ reason: "new" }, ctx);
    await mock.events.get("before_agent_start")({}, ctx);
    mock.activeTools = [...mock.activeTools, "mcp_alpha_add"];
    await mock.events.get("tool_execution_end")({}, ctx);
    const branchAfterTurn1 = branch.length;

    // Narrow alpha and run TWO /reloads without running a turn.
    await writeCfg(false);
    let pending = new Set(["mcp_alpha_echo", "mcp_alpha_add"]);
    await mock.events.get("session_shutdown")({ reason: "reload" }, ctx);
    mock = runner(branch, pending);
    await extension(mock.api, options);
    await mock.events.get("session_start")({ reason: "reload" }, ctx);
    assert.deepEqual(
      mock.activeTools.filter((name) => name.startsWith("mcp_")),
      ["mcp_alpha_add"],
    );

    await mock.events.get("session_shutdown")({ reason: "reload" }, ctx);
    pending = new Set(mock.activeTools);
    mock = runner(branch, pending);
    await extension(mock.api, options);
    await mock.events.get("session_start")({ reason: "reload" }, ctx);
    assert.deepEqual(
      mock.activeTools.filter((name) => name.startsWith("mcp_")),
      ["mcp_alpha_add"],
    );
    // Neither reload may have overwritten the persisted branch snapshot.
    assert.equal(branch.length, branchAfterTurn1);

    // Quit and run `pi --continue` (fresh sessionManager; transcript still has Turn 1).
    await mock.events.get("session_shutdown")({ reason: "quit" }, ctx);
    const resumedCtx = makeCtx(dir, branch);
    mock = runner(branch, new Set(["mcp_alpha_echo", "mcp_alpha_add"]));
    await extension(mock.api, options);
    await mock.events.get("session_start")({ reason: "resume" }, resumedCtx);
    assert.deepEqual(
      mock.activeTools.filter((name) => name.startsWith("mcp_")),
      ["mcp_alpha_add"],
    );
  } finally {
    await mock.events.get("session_shutdown")?.({ reason: "quit" }, ctx);
    await rm(dir, { recursive: true, force: true });
  }
});

it("drops narrowed direct tools on /reload before Turn 1 without writing a branch entry (#343)", async () => {
  const dir = await mkdtemp(join(tmpdir(), "pi-mcp-preturn-reload-"));
  const branch: Entry[] = [];
  const ctx = makeCtx(dir, branch);
  const options = { bootstrapCwd: dir, globalConfigPath: join(dir, "absent.json") };
  const writeCfg = async (direct: boolean) => {
    await writeFile(
      join(dir, ".pi", "mcp.json"),
      JSON.stringify({
        settings: { maxRetries: 0 },
        mcpServers: {
          alpha: {
            command: "node",
            args: MOCK_SERVER_ARGS,
            lifecycle: "eager",
            exposure: "deferred",
            toolExposure: direct ? { echo: "direct" } : {},
          },
        },
      }),
    );
  };
  let mock = runner(branch, new Set());
  try {
    await mkdir(join(dir, ".pi"));
    await writeCfg(true);
    await extension(mock.api, options);
    await mock.events.get("session_start")({ reason: "new" }, ctx);
    assert.deepEqual(
      mock.activeTools.filter((name) => name.startsWith("mcp_")),
      ["mcp_alpha_echo"],
    );

    // Reload before any turn runs.
    const pending = new Set(mock.activeTools);
    await mock.events.get("session_shutdown")({ reason: "reload" }, ctx);
    assert.equal(branch.length, 0);

    await writeCfg(false);
    mock = runner(branch, pending);
    await extension(mock.api, options);
    await mock.events.get("session_start")({ reason: "reload" }, ctx);
    assert.deepEqual(
      mock.activeTools.filter((name) => name.startsWith("mcp_")),
      [],
    );
    assert.equal(branch.length, 0);
  } finally {
    await mock.events.get("session_shutdown")?.({ reason: "quit" }, ctx);
    await rm(dir, { recursive: true, force: true });
  }
});

it("preserves pending search-loaded tools when a lazy server starts via /mcp:start after eager narrowing (#343)", async () => {
  const dir = await mkdtemp(join(tmpdir(), "pi-mcp-narrow-lazy-"));
  const branch: Entry[] = [];
  const ctx = makeCtx(dir, branch);
  const options = { bootstrapCwd: dir, globalConfigPath: join(dir, "absent.json") };
  const server = {
    command: "node",
    args: MOCK_SERVER_ARGS,
    lifecycle: "eager",
    exposure: "deferred",
    toolExposure: { echo: "direct" },
  };
  const config = async (narrowed: boolean) => {
    await writeFile(
      join(dir, ".pi", "mcp.json"),
      JSON.stringify({
        settings: { maxRetries: 0 },
        mcpServers: {
          alpha: narrowed ? { ...server, toolExposure: {} } : server,
          beta: narrowed ? { ...server, lifecycle: "lazy", toolExposure: {} } : server,
        },
      }),
    );
  };
  let mock = runner(branch, new Set());
  try {
    await mkdir(join(dir, ".pi"));
    await config(false);
    await extension(mock.api, options);
    await mock.events.get("session_start")({ reason: "new" }, ctx);
    mock.activeTools = [...mock.activeTools, "mcp_beta_add", "peer_later"];
    await mock.events.get("before_agent_start")({}, ctx);
    const pending = new Set(["mcp_alpha_echo", "mcp_beta_echo", "mcp_beta_add", "peer_later"]);
    await mock.events.get("session_shutdown")({ reason: "reload" }, ctx);

    await config(true);
    mock = runner(branch, pending);
    await extension(mock.api, options);
    await mock.events.get("session_start")({ reason: "reload" }, ctx);
    assert.ok(mock.activeTools.includes("mcp_alpha_echo"));
    await mock.events.get("session_shutdown")({ reason: "reload" }, ctx);
    for (const name of mock.activeTools) pending.add(name);
    mock = runner(branch, pending);
    await extension(mock.api, options);
    await mock.events.get("session_start")({ reason: "reload" }, ctx);
    assert.ok(mock.activeTools.includes("mcp_alpha_echo"));

    mock.api.registerTool({
      name: "peer_later",
      label: "peer",
      description: "peer",
      exposure: "deferred",
      parameters: { type: "object", properties: {} },
      execute: async () => ({ content: [{ type: "text", text: "ok" }], details: undefined }),
    });
    assert.ok(mock.activeTools.includes("peer_later"));
    // Start lazy server before a turn via /mcp:start (not model-only mcp_connect).
    await mock.commands.get("mcp:start").handler("beta", ctx);
    assert.ok(!mock.activeTools.includes("mcp_alpha_echo"));
    assert.ok(!mock.activeTools.includes("mcp_beta_echo"));
    assert.ok(mock.activeTools.includes("mcp_beta_add"));
  } finally {
    await mock.events.get("session_shutdown")?.({ reason: "quit" }, ctx);
    await rm(dir, { recursive: true, force: true });
  }
});

it("retains narrowed lazy server's direct history across two reloads when eager sibling stays direct (#343)", async () => {
  const dir = await mkdtemp(join(tmpdir(), "pi-mcp-unchanged-eager-"));
  const branch: Entry[] = [];
  const ctx = makeCtx(dir, branch);
  const options = { bootstrapCwd: dir, globalConfigPath: join(dir, "absent.json") };
  const baseServer = {
    command: "node",
    args: MOCK_SERVER_ARGS,
    lifecycle: "eager",
    exposure: "deferred",
    toolExposure: { echo: "direct" },
  };
  const writeCfg = async (narrowBeta: boolean) => {
    await writeFile(
      join(dir, ".pi", "mcp.json"),
      JSON.stringify({
        settings: { maxRetries: 0 },
        mcpServers: {
          alpha: baseServer,
          beta: narrowBeta ? { ...baseServer, lifecycle: "lazy", toolExposure: {} } : baseServer,
        },
      }),
    );
  };
  let mock = runner(branch, new Set());
  try {
    await mkdir(join(dir, ".pi"));
    await writeCfg(false);
    await extension(mock.api, options);
    await mock.events.get("session_start")({ reason: "new" }, ctx);
    mock.activeTools = [...mock.activeTools, "mcp_beta_add"];
    await mock.events.get("before_agent_start")({}, ctx);
    const pending = new Set(["mcp_alpha_echo", "mcp_beta_echo", "mcp_beta_add"]);

    await writeCfg(true);
    for (let reload = 0; reload < 2; reload += 1) {
      await mock.events.get("session_shutdown")({ reason: "reload" }, ctx);
      for (const name of mock.activeTools) pending.add(name);
      mock = runner(branch, pending);
      await extension(mock.api, options);
      await mock.events.get("session_start")({ reason: "reload" }, ctx);
      assert.ok(mock.activeTools.includes("mcp_alpha_echo"));
    }

    await mock.commands.get("mcp:start").handler("beta", ctx);
    assert.ok(mock.activeTools.includes("mcp_alpha_echo"));
    assert.ok(!mock.activeTools.includes("mcp_beta_echo"));
    assert.ok(mock.activeTools.includes("mcp_beta_add"));
  } finally {
    await mock.events.get("session_shutdown")?.({ reason: "quit" }, ctx);
    await rm(dir, { recursive: true, force: true });
  }
});

it("does not lose direct snapshot when an eager server fails to connect before a second /reload (#343)", async () => {
  const dir = await mkdtemp(join(tmpdir(), "pi-mcp-failed-reload-"));
  const branch: Entry[] = [];
  const ctx = makeCtx(dir, branch);
  const options = { bootstrapCwd: dir, globalConfigPath: join(dir, "absent.json") };
  const writeCfg = async (mode: "direct" | "broken" | "deferred") => {
    await writeFile(
      join(dir, ".pi", "mcp.json"),
      JSON.stringify({
        settings: { maxRetries: 0 },
        mcpServers: {
          alpha: {
            command: mode === "broken" ? "definitely-missing-binary-pi-mcp-343" : "node",
            args: mode === "broken" ? [] : MOCK_SERVER_ARGS,
            lifecycle: "eager",
            exposure: "deferred",
            toolExposure: mode === "direct" ? { echo: "direct" } : {},
          },
        },
      }),
    );
  };
  let mock = runner(branch, new Set());
  try {
    await mkdir(join(dir, ".pi"));
    await writeCfg("direct");
    await extension(mock.api, options);
    await mock.events.get("session_start")({ reason: "new" }, ctx);
    await mock.events.get("before_agent_start")({}, ctx);
    const pending = new Set(["mcp_alpha_echo"]);

    // Reload #1: server fails to connect while mcp_alpha_echo stays pending.
    await writeCfg("broken");
    await mock.events.get("session_shutdown")({ reason: "reload" }, ctx);
    mock = runner(branch, pending);
    await extension(mock.api, options);
    await mock.events.get("session_start")({ reason: "reload" }, ctx);
    assert.ok(!mock.activeTools.includes("mcp_alpha_echo"));

    // Reload #2: server is fixed and connects as deferred; mcp_alpha_echo must be dropped.
    await writeCfg("deferred");
    await mock.events.get("session_shutdown")({ reason: "reload" }, ctx);
    mock = runner(branch, pending);
    await extension(mock.api, options);
    await mock.events.get("session_start")({ reason: "reload" }, ctx);
    assert.ok(!mock.activeTools.includes("mcp_alpha_echo"));
  } finally {
    await mock.events.get("session_shutdown")?.({ reason: "quit" }, ctx);
    await rm(dir, { recursive: true, force: true });
  }
});

it("drops resurrected narrowed tools on /tree back to a direct turn for already-connected servers (#343)", async () => {
  const dir = await mkdtemp(join(tmpdir(), "pi-mcp-tree-narrow-"));
  const branch: Entry[] = [];
  const ctx = makeCtx(dir, branch);
  const options = { bootstrapCwd: dir, globalConfigPath: join(dir, "absent.json") };
  const writeCfg = async (direct: boolean) => {
    await writeFile(
      join(dir, ".pi", "mcp.json"),
      JSON.stringify({
        settings: { maxRetries: 0 },
        mcpServers: {
          alpha: {
            command: "node",
            args: MOCK_SERVER_ARGS,
            lifecycle: "eager",
            exposure: "deferred",
            toolExposure: direct ? { echo: "direct" } : {},
          },
        },
      }),
    );
  };
  let mock = runner(branch, new Set());
  try {
    await mkdir(join(dir, ".pi"));
    await writeCfg(true);
    await extension(mock.api, options);
    await mock.events.get("session_start")({ reason: "new" }, ctx);
    mock.activeTools = [...mock.activeTools, "mcp_alpha_add"];
    await mock.events.get("before_agent_start")({}, ctx);
    const turn1Branch = [...branch];

    // Narrow alpha, reload, and run Turn 2 (now alpha is connected as deferred).
    await writeCfg(false);
    await mock.events.get("session_shutdown")({ reason: "reload" }, ctx);
    mock = runner(branch, new Set(["mcp_alpha_echo", "mcp_alpha_add"]));
    await extension(mock.api, options);
    await mock.events.get("session_start")({ reason: "reload" }, ctx);
    await mock.events.get("before_agent_start")({}, ctx);
    assert.deepEqual(
      mock.activeTools.filter((name) => name.startsWith("mcp_")),
      ["mcp_alpha_add"],
    );

    // Navigate /tree back to Turn 1: Pi's _restoreToolsFromTranscript() activates Turn 1's tools
    // directly for already-connected alpha without calling refreshTools().
    await mock.events.get("session_before_tree")({}, ctx);
    branch.splice(0, branch.length, ...turn1Branch);
    mock.activeTools = ["read", "bash", "mcp_alpha_echo", "mcp_alpha_add"];
    await mock.events.get("session_tree")({}, ctx);
    assert.deepEqual(
      mock.activeTools.filter((name) => name.startsWith("mcp_")),
      ["mcp_alpha_add"],
    );
    assert.ok(mock.activeTools.includes("tool_search"));
  } finally {
    await mock.events.get("session_shutdown")?.({ reason: "quit" }, ctx);
    await rm(dir, { recursive: true, force: true });
  }
});

it("defers /tree narrowing when a stopped server still has pending searched tools until /mcp:start (#343)", async () => {
  const dir = await mkdtemp(join(tmpdir(), "pi-mcp-tree-deferred-"));
  const branch: Entry[] = [];
  const ctx = makeCtx(dir, branch);
  const options = { bootstrapCwd: dir, globalConfigPath: join(dir, "absent.json") };
  const server = {
    command: "node",
    args: MOCK_SERVER_ARGS,
    lifecycle: "eager",
    exposure: "deferred",
    toolExposure: { echo: "direct" },
  };
  let mock = runner(branch, new Set());
  try {
    await mkdir(join(dir, ".pi"));
    await writeFile(
      join(dir, ".pi", "mcp.json"),
      JSON.stringify({
        settings: { maxRetries: 0 },
        mcpServers: { alpha: server, beta: server },
      }),
    );
    await extension(mock.api, options);
    await mock.events.get("session_start")({ reason: "new" }, ctx);
    mock.activeTools = [...mock.activeTools, "mcp_beta_add"];
    await mock.events.get("before_agent_start")({}, ctx);
    const turn1Branch = [...branch];

    // Reload with alpha narrowed (eager) and beta narrowed (lazy, stopped).
    await writeFile(
      join(dir, ".pi", "mcp.json"),
      JSON.stringify({
        settings: { maxRetries: 0 },
        mcpServers: {
          alpha: { ...server, toolExposure: {} },
          beta: { ...server, lifecycle: "lazy", toolExposure: {} },
        },
      }),
    );
    await mock.events.get("session_shutdown")({ reason: "reload" }, ctx);
    const pending = new Set<string>();
    mock = runner(branch, pending);
    await extension(mock.api, options);
    await mock.events.get("session_start")({ reason: "reload" }, ctx);
    await mock.events.get("before_agent_start")({}, ctx);

    // /tree back to Turn 1: alpha is already connected (so mcp_alpha_echo activates immediately),
    // while beta is stopped (so mcp_beta_echo and mcp_beta_add sit in Pi's _pendingToolNames).
    await mock.events.get("session_before_tree")({}, ctx);
    branch.splice(0, branch.length, ...turn1Branch);
    pending.clear();
    pending.add("mcp_beta_echo");
    pending.add("mcp_beta_add");
    mock.activeTools = ["read", "bash", "mcp_alpha_echo"];
    await mock.events.get("session_tree")({}, ctx);
    // Must defer dropping mcp_alpha_echo so beta's pending mcp_beta_add is not wiped.
    assert.ok(mock.activeTools.includes("mcp_alpha_echo"));
    assert.ok(pending.has("mcp_beta_add"));

    await mock.commands.get("mcp:start").handler("beta", ctx);
    assert.ok(!mock.activeTools.includes("mcp_alpha_echo"));
    assert.ok(!mock.activeTools.includes("mcp_beta_echo"));
    assert.ok(mock.activeTools.includes("mcp_beta_add"));
  } finally {
    await mock.events.get("session_shutdown")?.({ reason: "quit" }, ctx);
    await rm(dir, { recursive: true, force: true });
  }
});

it("brackets parallel eager starts from mcp_servers_change so sibling pending searched tools survive (#343)", async () => {
  const dir = await mkdtemp(join(tmpdir(), "pi-mcp-servers-change-"));
  const branch: Entry[] = [
    {
      type: "custom",
      customType: EXPOSURE_SNAPSHOT_ENTRY,
      data: {
        direct: ["mcp_alpha_echo"],
        // Omit beta's searched tool to prove batch bracketing (not only previousActive) protects beta.
        active: ["read", "bash", "tool_search", "mcp_alpha_echo"],
      },
    },
  ];
  const ctx = makeCtx(dir, branch);
  const options = { bootstrapCwd: dir, globalConfigPath: join(dir, "absent.json") };
  const pending = new Set(["mcp_alpha_echo", "mcp_beta_add"]);
  const mock = runner(branch, pending);
  try {
    await mkdir(join(dir, ".pi"));
    await writeFile(
      join(dir, ".pi", "mcp.json"),
      JSON.stringify({ settings: { maxRetries: 0 }, mcpServers: {} }),
    );
    await extension(mock.api, options);
    await mock.events.get("session_start")({ reason: "resume" }, ctx);

    const registered = [
      {
        name: "alpha",
        extensionPath: "/ext/a.ts",
        config: {
          command: "node",
          args: MOCK_SERVER_ARGS,
          lifecycle: "eager",
          exposure: "deferred",
        },
      },
      {
        name: "beta",
        extensionPath: "/ext/b.ts",
        config: {
          command: "node",
          args: MOCK_SERVER_ARGS,
          lifecycle: "eager",
          exposure: "deferred",
        },
      },
    ];
    mock.mcpServers.push(...(registered as typeof mock.mcpServers));
    await mock.events.get("mcp_servers_change")({ servers: registered }, ctx);

    assert.ok(!mock.activeTools.includes("mcp_alpha_echo"));
    assert.ok(mock.activeTools.includes("mcp_beta_add"));
  } finally {
    await mock.events.get("session_shutdown")?.({ reason: "quit" }, ctx);
    await rm(dir, { recursive: true, force: true });
  }
});

it("resets exposureRestore state on non-reload session_shutdown and leaves selectedTools untouched on before_agent_start (#343)", async () => {
  const dir = await mkdtemp(join(tmpdir(), "pi-mcp-reset-selected-"));
  const branch: Entry[] = [
    {
      type: "custom",
      customType: EXPOSURE_SNAPSHOT_ENTRY,
      data: { direct: ["mcp_alpha_echo"], active: ["read", "bash", "mcp_alpha_echo", "missing_peer"] },
    },
  ];
  const ctx = makeCtx(dir, branch);
  const options = { bootstrapCwd: dir, globalConfigPath: join(dir, "absent.json") };
  const mock = runner(branch, new Set(["mcp_alpha_echo"]));
  try {
    await mkdir(join(dir, ".pi"));
    await writeFile(
      join(dir, ".pi", "mcp.json"),
      JSON.stringify({
        settings: { maxRetries: 0 },
        mcpServers: {
          alpha: {
            command: "node",
            args: MOCK_SERVER_ARGS,
            lifecycle: "eager",
            exposure: "deferred",
          },
        },
      }),
    );
    await extension(mock.api, options);
    await mock.events.get("session_start")({ reason: "resume" }, ctx);
    assert.ok(mock.activeTools.includes("mcp_alpha_echo"));

    // Leaving event.systemPromptOptions.selectedTools untouched keeps Pi 1.3.0's live loadout
    // (`pi.setActiveTools`) authoritative across all before_agent_start handlers.
    const selectedTools = ["read", "bash", "tool_search", "mcp_alpha_echo"];
    await mock.events.get("before_agent_start")(
      { systemPromptOptions: { selectedTools, sections: {} } },
      ctx,
    );
    assert.ok(!mock.activeTools.includes("mcp_alpha_echo"));
    assert.deepEqual(selectedTools, ["read", "bash", "tool_search", "mcp_alpha_echo"]);

    // Non-reload shutdown (new_session) resets restore state so a fresh empty branch does not carry
    // over stale narrowed/persisted entries.
    const branchCountBeforeNew = branch.length;
    await mock.events.get("session_shutdown")({ reason: "new_session" }, ctx);
    branch.length = 0;
    await mock.events.get("session_start")({ reason: "new" }, ctx);
    await mock.events.get("before_agent_start")({}, ctx);
    // New session has 0 direct tools and empty branch -> writes 0 snapshot entries.
    assert.equal(branch.length, 0);
    assert.ok(branchCountBeforeNew >= 1);
  } finally {
    await mock.events.get("session_shutdown")?.({ reason: "quit" }, ctx);
    await rm(dir, { recursive: true, force: true });
  }
});

for (const messageType of ["user", "custom"] as const) {
  it(`preserves orderActiveTools and earlier/later setActiveTools in real Pi 1.3.0 _prepareRun() (${messageType} trigger) when flushing narrowed tools (#343)`, async () => {
    const dir = await mkdtemp(join(tmpdir(), `pi-mcp-real-prepare-run-${messageType}-`));
    const globalConfigPath = join(dir, "mcp.json");
    await writeFile(
      globalConfigPath,
      JSON.stringify({
        settings: { maxRetries: 0 },
        mcpServers: {
          alpha: {
            command: "node",
            args: MOCK_SERVER_ARGS,
            lifecycle: "eager",
            exposure: "deferred",
          },
        },
      }),
    );

    const sessionManager = SessionManager.inMemory(dir);
    const emptyParams = Type.Object({});
    sessionManager.appendMessage({
      role: "system",
      content: "",
      toolsAdded: [
        "read",
        "bash",
        "edit",
        "write",
        "tool_search",
        "mcp_alpha_echo",
        "mcp_alpha_get_status",
        "mcp_alpha_add",
      ].map((name) => ({ name, description: name, parameters: emptyParams })),
      timestamp: Date.now(),
    });
    sessionManager.appendCustomEntry(EXPOSURE_SNAPSHOT_ENTRY, {
      direct: ["mcp_alpha_echo"],
      // Include an unregistered peer tool so flushing mcp_alpha_echo is deferred until before_agent_start.
      active: [
        "read",
        "bash",
        "edit",
        "write",
        "tool_search",
        "mcp_alpha_echo",
        "mcp_alpha_get_status",
        "mcp_alpha_add",
        "missing_peer",
      ],
    });

    const earlierExtension: ExtensionFactory = (pi) => {
      pi.on("before_agent_start", () => {
        // Remove "bash" via setActiveTools only, leaving event.systemPromptOptions.selectedTools untouched.
        pi.setActiveTools(pi.getActiveTools().filter((name) => name !== "bash"));
      });
    };
    const mcpExtension: ExtensionFactory = async (pi) => {
      await extension(pi, { bootstrapCwd: dir, globalConfigPath });
    };
    const laterExtension: ExtensionFactory = (pi) => {
      pi.registerTool({
        name: "peer_late",
        label: "peer_late",
        description: "late peer tool",
        exposure: "deferred",
        parameters: emptyParams,
        execute: async () => ({ content: [{ type: "text", text: "ok" }], details: undefined }),
      });
      pi.on("before_agent_start", () => {
        const current = pi.getActiveTools();
        if (!current.includes("peer_late")) {
          pi.setActiveTools([...current, "peer_late"]);
        }
      });
    };

    const settingsManager = SettingsManager.inMemory();
    const resourceLoader = new DefaultResourceLoader({
      cwd: dir,
      agentDir: join(dir, "agent"),
      settingsManager,
      noExtensions: true,
      disabledBuiltinExtensions: ["mcp"],
      noSkills: true,
      noPromptTemplates: true,
      noThemes: true,
      noContextFiles: true,
      extensionFactories: [earlierExtension, mcpExtension, laterExtension],
    });
    await resourceLoader.reload();

    const { session } = await createAgentSession({
      cwd: dir,
      agentDir: join(dir, "agent"),
      resourceLoader,
      sessionManager,
      settingsManager,
      sessionStartEvent: { type: "session_start", reason: "resume" },
    });

    try {
      await session.bindExtensions({});
      // Before the turn starts, mcp_alpha_echo is still active because missing_peer kept flush deferred.
      // Reorder MCP tools while idle so selectedToolsBefore itself has mcp_alpha_get_status before mcp_alpha_add.
      const initialActive = session.getActiveToolNames();
      assert.ok(initialActive.includes("bash"));
      assert.ok(!initialActive.includes("peer_late"));
      assert.ok(initialActive.includes("mcp_alpha_echo"), `expected deferred narrowing before turn: ${initialActive.join(", ")}`);
      assert.ok(initialActive.includes("mcp_alpha_add"));
      assert.ok(initialActive.includes("mcp_alpha_get_status"));
      const nonMcp = initialActive.filter((name) => !name.startsWith("mcp_alpha_"));
      session.setActiveToolsByName([...nonMcp, "mcp_alpha_echo", "mcp_alpha_get_status", "mcp_alpha_add"]);
      assert.ok(
        session.getActiveToolNames().indexOf("mcp_alpha_get_status") <
          session.getActiveToolNames().indexOf("mcp_alpha_add"),
      );

      // Run real Pi 1.3.0 AgentSession._prepareRun() (no LLM network call).
      const trigger =
        messageType === "user"
          ? { messageType: "user" as const, prompt: "hello" }
          : {
              messageType: "custom" as const,
              message: {
                role: "custom" as const,
                customType: "test",
                content: [{ type: "text" as const, text: "hello" }],
                display: true,
                timestamp: Date.now(),
              },
            };
      await (
        session as unknown as {
          _prepareRun(runTrigger: typeof trigger): Promise<unknown>;
        }
      )._prepareRun(trigger);

      const activeAfterPrepare = session.getActiveToolNames();
      assert.ok(!activeAfterPrepare.includes("mcp_alpha_echo"), "narrowed previously-direct tool must be dropped");
      assert.ok(!activeAfterPrepare.includes("bash"), "earlier before_agent_start setActiveTools() must not be reverted");
      assert.ok(activeAfterPrepare.includes("peer_late"), "later before_agent_start setActiveTools() must not be ignored");
      assert.ok(activeAfterPrepare.includes("mcp_alpha_add"), "search-loaded tool must be preserved");
      assert.ok(activeAfterPrepare.includes("mcp_alpha_get_status"), "search-loaded tool must be preserved");
      assert.ok(
        activeAfterPrepare.indexOf("mcp_alpha_add") < activeAfterPrepare.indexOf("mcp_alpha_get_status"),
        `bridge.orderActiveTools() must take effect in _prepareRun(): ${activeAfterPrepare.join(", ")}`,
      );
      assert.match(session.systemPrompt, /alpha/);
    } finally {
      await session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" });
      session.dispose();
      await rm(dir, { recursive: true, force: true });
    }
  });
}
