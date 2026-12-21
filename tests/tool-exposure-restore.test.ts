import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { it } from "node:test";
import { fileURLToPath } from "node:url";
import extension from "../src/index.js";
import { ToolExposureRestore } from "../src/tool-exposure-restore.js";
import type { McpExposure } from "../src/tool-exposure.js";
import { createMockContext, createMockExtension } from "./helpers/mock-extension.js";

interface Entry {
  type: "custom";
  customType: string;
  data: unknown;
}

function runner(branch: Entry[], pending: Set<string>) {
  const mock = createMockExtension({
    activeTools: ["read"],
    tools: ["tool_search", "codemode"].map((name) => ({
      name, description: name, reachesTools: true,
      execute: async () => ({ content: [{ type: "text", text: "ok" }] }),
    })),
  });
  mock.api.appendEntry = (customType, data) => branch.push({ type: "custom", customType, data });
  const register = mock.api.registerTool;
  mock.api.registerTool = (tool) => {
    register(tool);
    if (tool.exposure !== "hidden" && pending.delete(tool.name)) {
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

it("does not carry a stale snapshot or a queued removal across branches (#343)", () => {
  const branch: Entry[] = [];
  const mock = runner(branch, new Set());
  const ctx = createMockContext();
  Object.assign(ctx.sessionManager, { getBranch: () => branch });
  const bindings = new Map<string, { exposure: McpExposure }>([["echo", { exposure: "direct" }]]);
  const restore = new ToolExposureRestore(mock.api, bindings);
  restore.begin(ctx);
  restore.finish();
  restore.save();
  restore.save();
  assert.equal(branch.length, 1);
  bindings.set("echo", { exposure: "deferred" });
  mock.activeTools = ["read", "echo"];
  restore.begin(ctx);
  restore.restored("echo");
  restore.flush();
  assert.deepEqual(mock.activeTools, ["read", "echo"]);
  branch.push({ type: "custom", customType: "pi-mcp:direct-tools", data: ["echo", 42] });
  restore.begin(ctx);
  restore.restored("echo");
  restore.finish();
  assert.deepEqual(mock.activeTools, ["read", "echo"]);
  branch.pop();
  restore.readBranch(ctx);
  restore.restored("echo");
  restore.flush();
  assert.deepEqual(mock.activeTools, ["read"]);
  restore.save();
  assert.deepEqual(branch.at(-1)?.data, []);
  for (const entries of [branch, []]) {
    Object.assign(ctx.sessionManager, { getBranch: () => entries });
    mock.activeTools = ["read", "echo"];
    restore.begin(ctx);
    restore.restored("echo");
    restore.finish();
    assert.deepEqual(mock.activeTools, ["read", "echo"]);
  }
});

for (const [reason, exposure] of [["reload", "deferred"], ["resume", "codemode"]] as const) {
  it(`drops only previously direct tools on ${reason} with ${exposure} exposure (#343)`, async () => {
    const dir = await mkdtemp(join(tmpdir(), "pi-mcp-narrow-"));
    const branch: Entry[] = [];
    const ctx = { ...createMockContext({ cwd: dir }), sessionManager: { getBranch: () => [...branch] } };
    const options = { bootstrapCwd: dir, globalConfigPath: join(dir, "absent.json") };
    const servers = ["alpha", "beta"];
    const echo = servers.map((name) => `mcp_${name}_echo`);
    const searched = servers.map((name) => `mcp_${name}_add`);
    const config = async (direct: boolean) => {
      const server = {
        command: "node",
        args: ["--import", import.meta.resolve("tsx/esm"), fileURLToPath(new URL("./mock-server.ts", import.meta.url))],
        lifecycle: "eager",
        exposure,
        toolExposure: direct ? { echo: "direct" } : {},
      };
      await writeFile(join(dir, ".pi", "mcp.json"), JSON.stringify({
        settings: { maxRetries: 0 },
        mcpServers: { alpha: server, beta: server },
      }));
    };
    let mock = runner(branch, new Set());
    try {
      await mkdir(join(dir, ".pi"));
      await config(true);
      await extension(mock.api, options);
      await mock.events.get("session_start")({ reason: "new" }, ctx);
      assert.deepEqual(mock.activeTools.filter((name) => name.startsWith("mcp_")), echo);
      await mock.events.get("before_agent_start")({}, ctx);
      mock.activeTools = [...mock.activeTools, ...searched];
      const pending = new Set([...echo, ...searched]);
      await mock.events.get("session_shutdown")({ reason: reason === "reload" ? "reload" : "quit" }, ctx);

      // Both servers narrow one tool and restore one. Whichever connects first must
      // leave the other server's pending search result intact.
      await config(false);
      mock = runner(branch, pending);
      await extension(mock.api, options);
      await mock.events.get("session_start")({ reason }, ctx);
      assert.deepEqual(mock.activeTools.filter((name) => name.startsWith("mcp_")), searched);
      assert.ok(mock.activeTools.includes(exposure === "deferred" ? "tool_search" : "codemode"));
      assert.ok(mock.activeTools.includes("read"));
    } finally {
      await mock.events.get("session_shutdown")?.({ reason: "quit" }, ctx);
      await rm(dir, { recursive: true, force: true });
    }
  });
}
