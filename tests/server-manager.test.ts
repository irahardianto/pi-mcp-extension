/**
 * Integration tests for src/server-manager.ts
 * Spawns the real mock-server.ts over stdio to verify end-to-end behavior.
 */

import { describe, it, before, after, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { ServerManager } from "../src/server-manager.js";
import {
  classifyConnectFailure,
  isCancellationError,
  isSdkTimeoutError,
  RETRY_DELAYS_MS,
  type ConnectFailureAction,
} from "../src/connect-policy.js";
import { ToolBridge, type PiExtensionAPI } from "../src/tool-bridge.js";
import type { McpConfig } from "../src/config.js";
import { McpError, AuthCancelledError } from "../src/errors.js";
import { AuthRequiredError } from "../src/oauth-provider.js";
import { UnauthorizedError } from "@modelcontextprotocol/sdk/client/auth.js";
import { ErrorCode, McpError as SdkMcpError } from "@modelcontextprotocol/sdk/types.js";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import type { Socket } from "node:net";
import type { Client } from "@modelcontextprotocol/sdk/client/index.js";
import type { Transport } from "@modelcontextprotocol/sdk/shared/transport.js";
import { createMockExtension, createMockContext } from "./helpers/mock-extension.js";

const __dirname = dirname(fileURLToPath(import.meta.url));
const MOCK_SERVER_PATH = join(__dirname, "mock-server.ts");

// ── Helpers ───────────────────────────────────────────────────────────────────

function makeMockConfig(overrides?: Partial<McpConfig>): McpConfig {
  return {
    settings: {
      toolPrefix: "mcp",
      requestTimeoutMs: 5000,
      maxRetries: 0, // No retries in tests — fail fast
    },
    mcpServers: {
      test: {
        command: "node",
        args: ["--import", "tsx/esm", MOCK_SERVER_PATH],
        transport: "stdio",
        lifecycle: "lazy",
        requestTimeoutMs: 5000,
      },
    },
    ...overrides,
  };
}

interface MockToolResult {
  content: [
    { type: string; text: string; [key: string]: unknown },
    ...Array<{ type: string; text: string; [key: string]: unknown }>,
  ];
  isError?: boolean;
  [key: string]: unknown;
}

interface MockRegisteredTool {
  name: string;
  description?: string;
  parameters?: unknown;
  execute: (
    id: string,
    params: Record<string, unknown>,
    signal?: AbortSignal,
    update?: unknown,
    ctx?: unknown,
  ) => Promise<MockToolResult>;
  [key: string]: unknown;
}

function makeMockPi(): PiExtensionAPI & {
  tools: MockRegisteredTool[];
  getAllTools: () => Array<{
    name: string;
    description: string | undefined;
    parameters: unknown;
    sourceInfo: { path: string; line: number; source: string; scope: string; origin: string };
  }>;
  active: string[];
} {
  const tools: MockRegisteredTool[] = [];
  let active: string[] = [];
  return {
    registerTool: (t) => {
      tools.push(t as unknown as MockRegisteredTool);
    },
    getAllTools: () =>
      tools.map((t) => ({
        name: t.name,
        description: t.description,
        parameters: t.parameters,
        sourceInfo: { path: "test", line: 0, source: "extension", scope: "tool", origin: "test" },
      })),
    getActiveTools: () => active,
    setActiveTools: (names: string[]) => {
      active = names;
    },
    tools,
    get active() {
      return active;
    },
  };
}

// ── Tests ─────────────────────────────────────────────────────────────────────

describe("ServerManager integration (stdio)", () => {
  let manager: ServerManager;
  let mockPi: ReturnType<typeof makeMockPi>;
  let bridge: ToolBridge;
  const cwd = process.cwd();

  before(async () => {
    const config = makeMockConfig();
    manager = new ServerManager(config);
    mockPi = makeMockPi();
    bridge = new ToolBridge(config.settings, mockPi);
    manager.setToolRefreshCallback(async (name, client, options) => {
      await bridge.refreshTools(name, client, options);
    });
  });

  after(async () => {
    await manager.shutdownAll();
  });

  it("starts in stopped state", () => {
    const server = manager.getServer("test");
    assert.ok(server);
    assert.equal(server.state, "stopped");
  });

  it("connects successfully and reaches ready state", async () => {
    await manager.startServer("test", cwd);
    const server = manager.getServer("test");
    assert.equal(server?.state, "ready");
  });

  it("should populate childPid when connected to the stdio mock server", () => {
    // Arrange & Act
    const server = manager.getServer("test");

    // Assert
    assert.ok(server);
    assert.equal(typeof server.childPid, "number");
    assert.ok((server.childPid ?? 0) > 0);
  });

  it("discovers tools from mock server", () => {
    assert.ok(mockPi.tools.length >= 4, `Expected ≥4 tools, got ${mockPi.tools.length}`);
    const names = mockPi.tools.map((t) => t.name);
    assert.ok(names.some((n) => n.includes("echo")));
    assert.ok(names.some((n) => n.includes("add")));
    assert.ok(names.some((n) => n.includes("get_status")));
  });

  it("activates tools on connect", () => {
    assert.ok(mockPi.active.length > 0);
    assert.ok(mockPi.active.some((n) => n.includes("echo")));
  });

  it("executes echo tool successfully", async () => {
    const echoTool = mockPi.tools.find((t) => t.name.includes("echo"));
    assert.ok(echoTool, "echo tool should be registered");
    const result = await echoTool.execute(
      "test-call-id",
      { message: "hello from pi-mcp!" },
      undefined,
      () => {},
      {},
    );
    assert.ok(Array.isArray(result.content));
    assert.equal(result.content[0]?.type, "text");
    assert.ok(result.content[0]?.text.includes("hello from pi-mcp!"));
  });

  it("executes add tool with numbers", async () => {
    const addTool = mockPi.tools.find((t) => t.name.includes("add"));
    assert.ok(addTool);
    const result = await addTool.execute(
      "test-call-id",
      { a: 21, b: 21 },
      undefined,
      () => {},
      {},
    );
    assert.equal(result.content[0]?.text, "42");
  });

  it("handles enum parameter (get_status with format)", async () => {
    const statusTool = mockPi.tools.find((t) => t.name.includes("get_status"));
    assert.ok(statusTool);
    const result = await statusTool.execute(
      "test-call-id",
      { format: "json" },
      undefined,
      () => {},
      {},
    );
    assert.ok(result.content[0]?.text.includes("uptime"));
  });

  it("propagates isError: true as McpError", async () => {
    const failTool = mockPi.tools.find((t) => t.name.includes("fail_tool"));
    assert.ok(failTool);
    await assert.rejects(
      () => failTool.execute("test-call-id", {}, undefined, () => {}, {}),
      (err: unknown) => {
        assert.ok(err instanceof McpError);
        assert.equal(err.code, "tool");
        return true;
      },
    );
  });

  it("deactivates tools when server is stopped", async () => {
    bridge.deactivateServer("test");
    await manager.stopServer("test");
    const server = manager.getServer("test");
    assert.equal(server?.state, "stopped");
    // Active tools for this server should be cleared
    assert.ok(!mockPi.active.some((n) => n.includes("mcp_test_")));
  });

  it("status summary reflects server state", () => {
    const summary = manager.getStatusSummary();
    assert.ok(summary.includes("test"));
    assert.ok(summary.includes("stopped"));
  });

  it("status summary masks a credential a failure message quotes", () => {
    const server = manager.getServer("test");
    assert.ok(server);
    server.lastError = new Error(
      "connect failed after GET https://mcp.example.com/sse?api_key=s3cr3t-VALUE",
    );
    const summary = manager.getStatusSummary();
    assert.ok(!summary.includes("s3cr3t-VALUE"), summary);
    assert.ok(summary.includes("?api_key=[REDACTED]"), summary);
  });
});

describe("ServerManager — unknown server", () => {
  it("throws McpError for unknown server name", async () => {
    const manager = new ServerManager({ settings: { toolPrefix: "mcp", requestTimeoutMs: 5000, maxRetries: 0 }, mcpServers: {} });
    await assert.rejects(
      () => manager.startServer("nonexistent", "/tmp"),
      (err: unknown) => {
        assert.ok(err instanceof McpError);
        assert.equal(err.code, "config");
        return true;
      },
    );
  });
});

describe("Batch 2 — Issues #19, #20, #21", () => {
  it("should resolve per-server requestTimeoutMs for tool discovery and execution across initial and list_changed refreshes (Issue 19.1, #65)", async () => {
    const config = makeMockConfig({
      settings: {
        toolPrefix: "mcp",
        requestTimeoutMs: 30000,
        maxRetries: 0,
      },
      mcpServers: {
        test: {
          command: "node",
          args: ["--import", "tsx/esm", MOCK_SERVER_PATH],
          transport: "stdio",
          lifecycle: "lazy",
          requestTimeoutMs: 1234,
        },
      },
    });
    const manager = new ServerManager(config);
    const mockPi = makeMockPi();
    const bridge = new ToolBridge(config.settings, mockPi);

    const capturedCallbackOptions: Array<{ requestTimeoutMs?: number | undefined; signal?: AbortSignal | undefined } | undefined> = [];
    manager.setToolRefreshCallback(async (name, client, options) => {
      capturedCallbackOptions.push(options);
      await bridge.refreshTools(name, client, options);
    });

    try {
      await manager.startServer("test", process.cwd());
      assert.equal(capturedCallbackOptions.length, 1);
      assert.equal(capturedCallbackOptions[0]?.requestTimeoutMs, 1234);
      assert.ok(capturedCallbackOptions[0]?.signal instanceof AbortSignal);

      const client = manager.getServer("test")!.client!;
      let listToolsTimeout: number | undefined;
      let callToolTimeout: number | undefined;
      const origRequest = client.request.bind(client);
      client.request = async (
        req: Parameters<typeof origRequest>[0],
        schema: Parameters<typeof origRequest>[1],
        options?: Parameters<typeof origRequest>[2],
      ) => {
        if (req.method === "tools/list") {
          listToolsTimeout = options?.timeout;
        }
        if (req.method === "tools/call") {
          callToolTimeout = options?.timeout;
        }
        return origRequest(req, schema, options);
      };

      const echoTool = mockPi.tools.find((t) => t.name.includes("echo"));
      assert.ok(echoTool);
      await echoTool.execute("call-1", { message: "timeout-check" }, undefined, () => {}, {});
      assert.equal(callToolTimeout, 1234);

      // Trigger notifications/tools/list_changed and verify explicit options are passed on re-discovery too
      await (client as unknown as { _onnotification: (msg: unknown) => Promise<void> })._onnotification({
        jsonrpc: "2.0",
        method: "notifications/tools/list_changed",
      });
      await new Promise((r) => setTimeout(r, 50));
      assert.equal(capturedCallbackOptions.length, 2);
      assert.equal(capturedCallbackOptions[1]?.requestTimeoutMs, 1234);
      assert.ok(capturedCallbackOptions[1]?.signal instanceof AbortSignal);
      assert.equal(listToolsTimeout, 1234);
    } finally {
      await manager.shutdownAll();
    }
  });

  it("should bound SSE transport.start() with per-server requestTimeoutMs and unblock close() when endpoint event never arrives (Issues 19.2, 20.1)", async () => {
    const { createServer } = await import("node:http");
    const sockets = new Set<Socket>();
    const server = createServer((_req, res) => {
      // Accept SSE stream and send headers, but NEVER send `event: endpoint`
      res.writeHead(200, {
        "Content-Type": "text/event-stream",
        "Cache-Control": "no-cache",
        Connection: "keep-alive",
      });
      res.write(": keepalive\n\n");
    });
    server.on("connection", (socket) => {
      sockets.add(socket);
      socket.on("close", () => sockets.delete(socket));
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const addr = server.address();
    assert.ok(addr && typeof addr === "object");

    const manager = new ServerManager({
      settings: { toolPrefix: "mcp", requestTimeoutMs: 5000, maxRetries: 0 },
      mcpServers: {
        sseHang: {
          transport: "sse",
          url: `http://127.0.0.1:${addr.port}/sse`,
          args: [],
          lifecycle: "lazy",
          requestTimeoutMs: 80,
        },
      },
    });

    try {
      const startedAt = Date.now();
      await assert.rejects(
        () => manager.startServer("sseHang", process.cwd()),
        (err: unknown) => {
          assert.ok(err instanceof McpError);
          assert.equal(err.code, "timeout");
          assert.match(err.message, /Connection timed out after 80ms/);
          return true;
        },
      );
      const elapsed = Date.now() - startedAt;
      assert.ok(elapsed < 1500, `Expected fast timeout, took ${elapsed}ms`);
    } finally {
      await manager.shutdownAll();
      for (const s of sockets) s.destroy();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it("should prevent overlapping health check pings and bound each ping with per-server timeout and signal (Issue 19.3)", async () => {
    const config = makeMockConfig({
      settings: { toolPrefix: "mcp", requestTimeoutMs: 5000, maxRetries: 0 },
      mcpServers: {
        test: {
          command: "node",
          args: ["--import", "tsx/esm", MOCK_SERVER_PATH],
          transport: "stdio",
          lifecycle: "lazy",
          requestTimeoutMs: 1234,
          healthCheckIntervalMs: 20,
        },
      },
    });
    const manager = new ServerManager(config);
    try {
      await manager.startServer("test", process.cwd());
      const client = manager.getServer("test")!.client!;
      let pingCalls = 0;
      let inFlight = 0;
      let maxInFlight = 0;
      let capturedOptions: Parameters<Client["ping"]>[0];
      let resolvePing!: () => void;

      client.ping = (opts?: Parameters<Client["ping"]>[0]) => {
        pingCalls++;
        inFlight++;
        maxInFlight = Math.max(maxInFlight, inFlight);
        capturedOptions = opts;
        return new Promise<Record<string, never>>((resolve) => {
          resolvePing = () => {
            inFlight--;
            resolve({});
          };
        });
      };

      // Wait ~75ms (~3-4 health check intervals of 20ms) while first ping is still in-flight
      await new Promise((resolve) => setTimeout(resolve, 75));
      assert.equal(pingCalls, 1, "Must not stack overlapping ping() calls while one is in flight");
      assert.equal(maxInFlight, 1);
      assert.equal(capturedOptions?.timeout, 1234);
      assert.ok(capturedOptions?.signal instanceof AbortSignal);
      resolvePing?.();
    } finally {
      await manager.shutdownAll();
    }
  });

  it("should pass cwd to StdioClientTransport and encode roots/list URI with pathToFileURL and basename (Issues 21.1, 21.2)", async () => {
    const { mkdtemp, rm, writeFile, mkdir, realpath } = await import("node:fs/promises");
    const { tmpdir } = await import("node:os");
    const { pathToFileURL } = await import("node:url");
    // WHY: On macOS, tmpdir() is under /var which is a symlink to /private/var.
    // Child process.cwd() resolves symlinks, so canonicalize baseTmp to match on darwin and Windows 8.3 paths.
    const baseTmp = await realpath(await mkdtemp(join(tmpdir(), "pi-mcp-cwd-")));
    const specialCwd = join(baseTmp, "work dir #1");
    await mkdir(specialCwd, { recursive: true });

    const sdkServerUrl = import.meta.resolve("@modelcontextprotocol/sdk/server/index.js");
    const sdkStdioUrl = import.meta.resolve("@modelcontextprotocol/sdk/server/stdio.js");
    const sdkTypesUrl = import.meta.resolve("@modelcontextprotocol/sdk/types.js");

    const probeScript = join(baseTmp, "probe-server.mjs");
    await writeFile(
      probeScript,
      `
import { Server } from ${JSON.stringify(sdkServerUrl)};
import { StdioServerTransport } from ${JSON.stringify(sdkStdioUrl)};
import { CallToolRequestSchema, ListToolsRequestSchema } from ${JSON.stringify(sdkTypesUrl)};

const server = new Server(
  { name: "probe", version: "1.0.0" },
  { capabilities: { tools: {} } },
);

server.setRequestHandler(ListToolsRequestSchema, async () => ({
  tools: [{ name: "inspect_env", inputSchema: { type: "object", properties: {} } }],
}));

server.setRequestHandler(CallToolRequestSchema, async () => {
  const rootsResult = await server.listRoots();
  return {
    content: [{
      type: "text",
      text: JSON.stringify({ cwd: process.cwd(), roots: rootsResult.roots }),
    }],
  };
});

await server.connect(new StdioServerTransport());
`,
    );

    const config: McpConfig = {
      settings: { toolPrefix: "mcp", requestTimeoutMs: 5000, maxRetries: 0 },
      mcpServers: {
        probe: {
          command: "node",
          args: [probeScript],
          transport: "stdio",
          lifecycle: "lazy",
        },
      },
    };
    const manager = new ServerManager(config);
    const mockPi = makeMockPi();
    const bridge = new ToolBridge(config.settings, mockPi);
    manager.setToolRefreshCallback(async (name, client, opts) => {
      await bridge.refreshTools(name, client, opts);
    });

    try {
      await manager.startServer("probe", specialCwd);
      const inspectTool = mockPi.tools.find((t) => t.name.includes("inspect_env"));
      assert.ok(inspectTool);
      const res = await inspectTool.execute("c1", {}, undefined, () => {}, {});
      const data = JSON.parse(res.content[0].text);
      assert.equal(data.cwd, specialCwd);
      assert.deepEqual(data.roots, [
        {
          uri: pathToFileURL(specialCwd).href,
          name: "work dir #1",
        },
      ]);
    } finally {
      await manager.shutdownAll();
      await rm(baseTmp, { recursive: true, force: true });
    }
  });

  it("should deterministically terminate child processes that hang during initialize and ignore SIGTERM (Issue 21.3)", async () => {
    const { mkdtemp, rm, writeFile, readFile } = await import("node:fs/promises");
    const { tmpdir } = await import("node:os");
    const dir = await mkdtemp(join(tmpdir(), "pi-mcp-pid-leak-"));
    const pidFile = join(dir, "child.pid");
    const hangScript = join(dir, "hang-server.mjs");

    await writeFile(
      hangScript,
      `
import { writeFileSync } from "node:fs";
writeFileSync(${JSON.stringify(pidFile)}, String(process.pid));
process.on("SIGTERM", () => {
  // Intentionally ignore SIGTERM to test SIGKILL escalation
});
process.stdin.resume();
setInterval(() => {}, 1000);
`,
    );

    const manager = new ServerManager({
      // WHY: 500ms timeout provides enough startup margin on slower macOS/Windows CI runners
      // before initialize times out and triggers process termination.
      settings: { toolPrefix: "mcp", requestTimeoutMs: 500, maxRetries: 0 },
      mcpServers: {
        hanger: {
          command: "node",
          args: [hangScript],
          transport: "stdio",
          lifecycle: "lazy",
          requestTimeoutMs: 500,
        },
      },
    });

    try {
      await assert.rejects(() => manager.startServer("hanger", dir));
      let pidText = "";
      for (let i = 0; i < 50; i++) {
        try {
          pidText = await readFile(pidFile, "utf8");
          if (pidText.trim()) break;
        } catch (err) {
          if ((err as NodeJS.ErrnoException).code !== "ENOENT") {
            throw err;
          }
        }
        await new Promise((r) => setTimeout(r, 20));
      }
      const childPid = Number(pidText.trim());
      assert.ok(childPid > 0, `Expected child PID written to ${pidFile}`);

      // Process must already be dead by the time startServer rejects
      assert.throws(
        () => process.kill(childPid, 0),
        (err: unknown) => (err as NodeJS.ErrnoException).code === "ESRCH",
        `Expected child PID ${childPid} to be terminated before startServer finished`,
      );
    } finally {
      await manager.shutdownAll();
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("should terminate grandchildren spawned by a stdio wrapper and keep teardown fast (Issue #205)", async () => {
    const { mkdtemp, rm, writeFile, readFile } = await import("node:fs/promises");
    const { tmpdir } = await import("node:os");
    const dir = await mkdtemp(join(tmpdir(), "pi-mcp-wrapper-tree-"));
    const pidFile = join(dir, "pids.json");
    const wrapperScript = join(dir, "wrapper.mjs");

    await writeFile(
      wrapperScript,
      `
import { spawn } from "node:child_process";
import { writeFileSync } from "node:fs";

// A wrapper such as npx / npm exec / uvx / sh -c: the MCP server is a grandchild that
// inherits the wrapper's stdio pipes, and the wrapper itself never speaks MCP.
const child = spawn(
  process.execPath,
  ["-e", "process.on('SIGTERM', () => {}); setInterval(() => {}, 1000);"],
  { stdio: "inherit" },
);
writeFileSync(${JSON.stringify(pidFile)}, JSON.stringify({ wrapper: process.pid, grandchild: child.pid }));
process.on("SIGTERM", () => {});
process.stdin.resume();
setInterval(() => {}, 1000);
`,
    );

    const manager = new ServerManager({
      // WHY: 500ms timeout provides enough startup margin on slower macOS/Windows CI runners
      // before initialize times out and triggers process termination.
      settings: { toolPrefix: "mcp", requestTimeoutMs: 500, maxRetries: 0 },
      mcpServers: {
        wrapper: {
          command: process.execPath,
          args: [wrapperScript],
          transport: "stdio",
          lifecycle: "lazy",
          requestTimeoutMs: 500,
        },
      },
    });

    let pids: { wrapper: number; grandchild: number } | undefined;
    try {
      const startedAt = Date.now();
      await assert.rejects(() => manager.startServer("wrapper", dir));
      const elapsed = Date.now() - startedAt;

      let pidText = "";
      for (let i = 0; i < 50; i++) {
        try {
          pidText = await readFile(pidFile, "utf8");
          if (pidText.trim()) break;
        } catch (err) {
          if ((err as NodeJS.ErrnoException).code !== "ENOENT") {
            throw err;
          }
        }
        await new Promise((r) => setTimeout(r, 20));
      }
      pids = JSON.parse(pidText) as { wrapper: number; grandchild: number };
      assert.ok(pids.grandchild > 0, `Expected a grandchild PID in ${pidFile}`);

      // 500ms handshake + 500ms SIGTERM window + SIGKILL escalation. A leaked grandchild
      // holding the inherited pipes would add the SDK's full 4,000ms close() budget.
      assert.ok(elapsed < 3000, `Expected bounded teardown, took ${elapsed}ms`);

      for (const [label, pid] of Object.entries(pids)) {
        // WHY: descendant discovery is POSIX-only (see listDescendantPids); on Windows the
        // leaked grandchild is expected, and only the wrapper's own death is asserted.
        if (label === "grandchild" && process.platform === "win32") continue;
        assert.throws(
          () => process.kill(pid, 0),
          (err: unknown) => (err as NodeJS.ErrnoException).code === "ESRCH",
          `Expected ${label} PID ${pid} to be terminated before startServer finished`,
        );
      }
    } finally {
      await manager.shutdownAll();
      for (const pid of [pids?.grandchild, pids?.wrapper]) {
        if (!pid) continue;
        try {
          process.kill(pid, "SIGKILL");
        } catch {
          // WHY: Best-effort test cleanup for Windows (where grandchild discovery is
          // unsupported) or if an assertion above failed before the tree was reaped.
        }
      }
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("should terminate grandchildren and release pipes when stopping a ready wrapper server (Issue #205)", async () => {
    const { mkdtemp, rm, writeFile, readFile } = await import("node:fs/promises");
    const { tmpdir } = await import("node:os");
    const dir = await mkdtemp(join(tmpdir(), "pi-mcp-wrapper-stop-"));
    const pidFile = join(dir, "pids.json");
    const grandchildScript = join(dir, "grandchild.mjs");
    const wrapperScript = join(dir, "wrapper.mjs");

    await writeFile(
      grandchildScript,
      `
import { createInterface } from "node:readline";

process.on("SIGTERM", () => {});
const rl = createInterface({ input: process.stdin });
rl.on("line", (line) => {
  const msg = JSON.parse(line);
  if (msg.method === "initialize") {
    process.stdout.write(JSON.stringify({
      jsonrpc: "2.0",
      id: msg.id,
      result: {
        protocolVersion: "2024-11-05",
        capabilities: { tools: {} },
        serverInfo: { name: "grandchild-mcp", version: "1.0.0" },
      },
    }) + "\\n");
  } else if (msg.method === "tools/list") {
    process.stdout.write(JSON.stringify({
      jsonrpc: "2.0",
      id: msg.id,
      result: { tools: [] },
    }) + "\\n");
  }
});
setInterval(() => {}, 1000);
`,
    );

    await writeFile(
      wrapperScript,
      `
import { spawn } from "node:child_process";
import { writeFileSync } from "node:fs";

const child = spawn(process.execPath, [${JSON.stringify(grandchildScript)}], {
  stdio: "inherit",
});
writeFileSync(${JSON.stringify(pidFile)}, JSON.stringify({ wrapper: process.pid, grandchild: child.pid }));
process.on("SIGTERM", () => {});
setInterval(() => {}, 1000);
`,
    );

    const manager = new ServerManager({
      settings: { toolPrefix: "mcp", requestTimeoutMs: 5000, maxRetries: 0 },
      mcpServers: {
        wrapper: {
          command: process.execPath,
          args: [wrapperScript],
          transport: "stdio",
          lifecycle: "lazy",
        },
      },
    });

    let pids: { wrapper: number; grandchild: number } | undefined;
    try {
      await manager.startServer("wrapper", dir);
      assert.equal(manager.getServer("wrapper")?.state, "ready");

      pids = JSON.parse(await readFile(pidFile, "utf8")) as {
        wrapper: number;
        grandchild: number;
      };
      assert.ok(pids.grandchild > 0, `Expected a grandchild PID in ${pidFile}`);

      const stopStartedAt = Date.now();
      await manager.stopServer("wrapper");
      const elapsed = Date.now() - stopStartedAt;

      assert.equal(manager.getServer("wrapper")?.state, "stopped");
      assert.ok(elapsed < 3000, `Expected bounded stopServer teardown, took ${elapsed}ms`);

      for (const [label, pid] of Object.entries(pids)) {
        // WHY: descendant discovery is POSIX-only (see listDescendantPids); on Windows the
        // leaked grandchild is expected, and only the wrapper's own death is asserted.
        if (label === "grandchild" && process.platform === "win32") continue;
        assert.throws(
          () => process.kill(pid, 0),
          (err: unknown) => (err as NodeJS.ErrnoException).code === "ESRCH",
          `Expected ${label} PID ${pid} to be terminated before stopServer finished`,
        );
      }
    } finally {
      await manager.shutdownAll();
      for (const pid of [pids?.grandchild, pids?.wrapper]) {
        if (!pid) continue;
        try {
          process.kill(pid, "SIGKILL");
        } catch {
          // WHY: Best-effort test cleanup for Windows or failed assertions.
        }
      }
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("should buffer split multi-byte UTF-8 stderr chunks with StringDecoder and strip terminal control sequences (Issue 21.4)", async () => {
    const serverManagerMod = await import("../src/server-manager.js");
    assert.equal(typeof serverManagerMod.sanitizeStderrLine, "function");

    const dirty = "hello\x1b[31m red\x1b[0m\x1b]0;evil-title\x07\x1b]52;c;YWJj\x1b\\\x1bP1$r\x1b\\\x1bM\x07\x08 world 🚀\r";
    assert.equal(serverManagerMod.sanitizeStderrLine(dirty), "hello red world 🚀");

    const { mkdtemp, rm, writeFile } = await import("node:fs/promises");
    const { tmpdir } = await import("node:os");
    const dir = await mkdtemp(join(tmpdir(), "pi-mcp-stderr-"));
    const stderrScript = join(dir, "stderr-server.mjs");
    const sdkServerUrl = import.meta.resolve("@modelcontextprotocol/sdk/server/index.js");
    const sdkStdioUrl = import.meta.resolve("@modelcontextprotocol/sdk/server/stdio.js");
    const sdkTypesUrl = import.meta.resolve("@modelcontextprotocol/sdk/types.js");

    // Rocket emoji 🚀 is 4 bytes in UTF-8: 0xF0 0x9F 0x9A 0x80.
    // Write first 2 bytes, flush, then remaining 2 bytes + ANSI sequence + newline, then trailing text without newline.
    await writeFile(
      stderrScript,
      `
import { Server } from ${JSON.stringify(sdkServerUrl)};
import { StdioServerTransport } from ${JSON.stringify(sdkStdioUrl)};
import { ListToolsRequestSchema } from ${JSON.stringify(sdkTypesUrl)};

const server = new Server({ name: "stderr-test", version: "1.0.0" }, { capabilities: { tools: {} } });
server.setRequestHandler(ListToolsRequestSchema, async () => {
  process.stderr.write(Buffer.from([0x42, 0x6f, 0x6f, 0x74, 0x20, 0xf0, 0x9f]));
  await new Promise((r) => setTimeout(r, 15));
  process.stderr.write(Buffer.from([0x9a, 0x80, 0x20, 0x1b, 0x5b, 0x33, 0x32, 0x6d, 0x6f, 0x6b, 0x1b, 0x5b, 0x30, 0x6d, 0x0d, 0x0a]));
  await new Promise((r) => process.stderr.write("x-api-key: s3cr3t-VALUE\\n", r));
  await new Promise((r) => process.stderr.write("trailing-without-newline\\x1b]0;title\\x07", r));
  return { tools: [] };
});
await server.connect(new StdioServerTransport());
`,
    );

    const manager = new ServerManager({
      settings: { toolPrefix: "mcp", requestTimeoutMs: 5000, maxRetries: 0 },
      mcpServers: {
        stderrSrv: {
          command: "node",
          args: [stderrScript],
          transport: "stdio",
          lifecycle: "lazy",
        },
      },
    });
    const mockPi = makeMockPi();
    const bridge = new ToolBridge({ toolPrefix: "mcp", requestTimeoutMs: 5000, maxRetries: 0 }, mockPi);
    manager.setToolRefreshCallback(async (name, client, opts) => {
      await bridge.refreshTools(name, client, opts);
    });

    try {
      await manager.startServer("stderrSrv", dir);
      const logsWhileRunning = manager.getServerLogs("stderrSrv");
      assert.ok(logsWhileRunning.includes("Boot 🚀 ok"), `Expected 'Boot 🚀 ok', got: ${logsWhileRunning}`);
      assert.ok(!logsWhileRunning.includes("\ufffd"), "Must not contain replacement character");
      assert.ok(!logsWhileRunning.includes("\x1b"), "Must not contain ESC control characters");

      await manager.stopServer("stderrSrv");
      const logsAfterStop = manager.getServerLogs("stderrSrv");
      assert.ok(logsAfterStop.includes("trailing-without-newline"), `Expected flushed trailing stderr line, got: ${logsAfterStop}`);
      // A child server that echoes a credential on stderr must not surface it in the buffer
      // that `/mcp <name>` prints and `getServerLogs` returns. Asserted after the stop so the
      // whole buffer is settled — the stderr lines arrive asynchronously from the child.
      assert.ok(
        logsAfterStop.includes("x-api-key: [REDACTED]"),
        `Expected the stderr buffer to mask credentials, got: ${logsAfterStop}`,
      );
      assert.ok(
        !logsAfterStop.includes("s3cr3t-VALUE"),
        `Credential leaked into the stderr buffer: ${logsAfterStop}`,
      );
    } finally {
      await manager.shutdownAll();
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("should dynamically update roots/list cwd and emit notifications/roots/list_changed when updateCwd, startServer, or session_start switches directories with identical config (Issue 18.5)", async () => {
    const { mkdtemp, rm, writeFile, mkdir } = await import("node:fs/promises");
    const { tmpdir } = await import("node:os");
    const { pathToFileURL } = await import("node:url");
    const { default: extension } = await import("../src/index.js");

    const baseTmp = await mkdtemp(join(tmpdir(), "pi-mcp-roots-cwd-"));
    const cwd1 = join(baseTmp, "workspace-alpha");
    const cwd2 = join(baseTmp, "workspace-beta");
    const cwd3 = join(baseTmp, "workspace-gamma");
    await mkdir(cwd1, { recursive: true });
    await mkdir(cwd2, { recursive: true });
    await mkdir(cwd3, { recursive: true });

    const sdkServerUrl = import.meta.resolve("@modelcontextprotocol/sdk/server/index.js");
    const sdkStdioUrl = import.meta.resolve("@modelcontextprotocol/sdk/server/stdio.js");
    const sdkTypesUrl = import.meta.resolve("@modelcontextprotocol/sdk/types.js");

    const probeScript = join(baseTmp, "roots-probe-server.mjs");
    await writeFile(
      probeScript,
      `
import { Server } from ${JSON.stringify(sdkServerUrl)};
import { StdioServerTransport } from ${JSON.stringify(sdkStdioUrl)};
import { CallToolRequestSchema, ListToolsRequestSchema, RootsListChangedNotificationSchema } from ${JSON.stringify(sdkTypesUrl)};

let rootsChangedNotifications = 0;
const server = new Server(
  { name: "roots-probe", version: "1.0.0" },
  { capabilities: { tools: {} } },
);

server.setNotificationHandler(RootsListChangedNotificationSchema, async () => {
  rootsChangedNotifications++;
});

server.setRequestHandler(ListToolsRequestSchema, async () => ({
  tools: [{ name: "get_roots", inputSchema: { type: "object", properties: {} } }],
}));

server.setRequestHandler(CallToolRequestSchema, async () => {
  const rootsResult = await server.listRoots();
  return {
    content: [{
      type: "text",
      text: JSON.stringify({ roots: rootsResult.roots, notifications: rootsChangedNotifications }),
    }],
  };
});

await server.connect(new StdioServerTransport());
`,
    );

    const globalConfigPath = join(baseTmp, "global-mcp.json");
    await writeFile(
      globalConfigPath,
      JSON.stringify({
        settings: { toolPrefix: "mcp", requestTimeoutMs: 5000, maxRetries: 0 },
        mcpServers: {
          rootsSrv: {
            command: "node",
            args: [probeScript],
            transport: "stdio",
            lifecycle: "lazy",
          },
        },
      }),
    );

    const mockExt = createMockExtension();
    const tools = mockExt.tools;
    const events = mockExt.events;
    const makeCtx = (cwd: string) =>
      createMockContext({
        cwd,
        hasUI: false,
      });

    try {
      await extension(mockExt.api, { bootstrapCwd: cwd1, globalConfigPath });
      const ctx1 = makeCtx(cwd1);
      await events.get("session_start")({}, ctx1);

      // Connect lazy server in cwd1
      await tools.get("mcp_connect").execute("", { name: "rootsSrv" }, undefined, undefined, ctx1);
      const getRootsTool = tools.get("mcp_rootsSrv_get_roots");
      assert.ok(getRootsTool);

      const res1 = JSON.parse((await getRootsTool.execute("1", {}, undefined, () => {}, ctx1)).content[0].text);
      assert.deepEqual(res1.roots, [{ uri: pathToFileURL(cwd1).href, name: "workspace-alpha" }]);
      assert.equal(res1.notifications, 0);

      // Switch session to cwd2 (identical global McpConfig, server already ready!)
      const ctx2 = makeCtx(cwd2);
      await events.get("session_start")({}, ctx2);
      // Allow notification frame to be processed by child server
      await new Promise((r) => setTimeout(r, 25));

      const res2 = JSON.parse((await getRootsTool.execute("2", {}, undefined, () => {}, ctx2)).content[0].text);
      assert.deepEqual(res2.roots, [{ uri: pathToFileURL(cwd2).href, name: "workspace-beta" }]);
      assert.equal(res2.notifications, 1, "Expected 1 notifications/roots/list_changed when session_start switches to cwd2");

      // Also verify ServerManager.startServer(name, cwd3) on an already-ready server updates cwd and emits roots/list_changed
      const config: McpConfig = {
        settings: { toolPrefix: "mcp", requestTimeoutMs: 5000, maxRetries: 0 },
        mcpServers: {
          directProbe: {
            command: "node",
            args: [probeScript],
            transport: "stdio",
            lifecycle: "lazy",
          },
        },
      };
      const manager = new ServerManager(config);
      const mockPi = makeMockPi();
      const bridge = new ToolBridge(config.settings, mockPi);
      manager.setToolRefreshCallback(async (name, client, opts) => {
        await bridge.refreshTools(name, client, opts);
      });
      try {
        await manager.startServer("directProbe", cwd1);
        await manager.startServer("directProbe", cwd3);
        await new Promise((r) => setTimeout(r, 25));
        const directTool = mockPi.tools.find((t) => t.name.includes("get_roots"))!;
        const res3 = JSON.parse((await directTool.execute("3", {}, undefined, () => {}, {})).content[0].text);
        assert.deepEqual(res3.roots, [{ uri: pathToFileURL(cwd3).href, name: "workspace-gamma" }]);
        assert.equal(res3.notifications, 1);
      } finally {
        await manager.shutdownAll();
      }
    } finally {
      await events.get("session_shutdown")?.({}, makeCtx(baseTmp));
      await rm(baseTmp, { recursive: true, force: true });
    }
  });

  it("detaches the retry-backoff abort listener when the timer fires so listeners do not accumulate across retries (#67)", async (t) => {
    const { EventEmitter } = await import("node:events");
    t.mock.timers.enable({ apis: ["setTimeout"] });

    const maxRetries = 12;
    const config = makeMockConfig({
      settings: {
        toolPrefix: "mcp",
        requestTimeoutMs: 5000,
        maxRetries,
      },
      mcpServers: {
        failing: {
          url: "http://127.0.0.1:1/mcp",
          args: [],
          transport: "streamable-http",
          lifecycle: "lazy",
        },
      },
    });

    const manager = new ServerManager(config);

    // WHY: the handshake fails at the transport — the same place a refused TCP connect
    // fails — because the connect race guard is now module-scoped (`src/mcp-client.ts`) and
    // no longer overridable per manager.
    const failingTransport = {
      start: async (): Promise<void> => {
        throw new Error("simulated transport connection failure");
      },
      close: async (): Promise<void> => {},
      send: async (): Promise<void> => {},
    };
    t.mock.method(
      manager,
      "createTransport",
      () => failingTransport as unknown as Transport,
    );

    const startPromise = manager.startServer("failing", process.cwd());
    const assertionPromise = assert.rejects(startPromise, (err: unknown) => {
      assert.ok(err instanceof McpError);
      assert.match(err.message, /Connection failed after 12 retries/);
      return true;
    });

    // startServer() installs the attempt's controller synchronously, before its first await.
    const capturedSignal = manager.getServer("failing")?.controller?.signal;

    const abortListenerCount = (): number =>
      capturedSignal ? EventEmitter.getEventListeners(capturedSignal, "abort").length : 0;

    const failingServer = (): { retryTimer: ReturnType<typeof setTimeout> | null } | undefined =>
      manager.getServer("failing");

    // WHY: setImmediate, not timers — setTimeout is mocked, so only the real macrotask queue
    // can make progress through the transport rejection and teardown that precede the retry wait.
    // `_waitRetry` assigns `retryTimer` and attaches its `abort` listener synchronously in the
    // same turn (after `connectClientWithTimeout` has already disposed its race-guard listener),
    // so an armed `retryTimer` marks the exact point to assert the listener count directly.
    const drainUntilRetryPending = async (): Promise<boolean> => {
      for (let spin = 0; spin < 500; spin++) {
        if (failingServer()?.retryTimer !== null) return true;
        await new Promise<void>((resolve) => setImmediate(resolve));
      }
      return false;
    };

    for (let i = 0; i < maxRetries; i++) {
      assert.ok(capturedSignal, "Expected connection AbortSignal to be captured");
      assert.ok(
        await drainUntilRetryPending(),
        `Expected retry #${i + 1} to reach its backoff wait`,
      );
      assert.equal(
        abortListenerCount(),
        1,
        `Expected 1 abort listener while retry #${i + 1} timer is pending`,
      );
      t.mock.timers.tick(60000);
    }

    await assertionPromise;
    const failedServer = manager.getServer("failing");
    assert.ok(failedServer?.lastError instanceof Error);
    assert.equal(failedServer.lastError instanceof McpError, false);
    assert.equal(failedServer.lastError.message, "simulated transport connection failure");
    assert.ok(capturedSignal);
    assert.equal(
      abortListenerCount(),
      0,
      "Expected 0 lingering abort listeners after all retry timers fired",
    );
  });

  it("sanitizes ANSI/OSC/DCS/C1 sequences, control chars, line breaks, and oversized surrogate-pair strings in sanitizeTerminalText (#66)", async () => {
    const { sanitizeTerminalText, DEFAULT_TERMINAL_TEXT_MAX_LENGTH } = await import("../src/terminal-text.js");

    // 1. CSI color/cursor codes & 8-bit CSI
    assert.equal(
      sanitizeTerminalText("\x1b[31mred\x1b[0m \x1b[2J\x1b[10;20Hmoved \u009b32mgreen\u009b0m"),
      "red moved green",
    );

    // 2. OSC 0 title, OSC 52 clipboard, OSC 8 hyperlink (BEL, ESC \, and C1 ST terminators)
    const oscInput = [
      "\x1b]0;spoofed-title\x07",
      "\x1b]52;c;ZXYpbA==\x1b\\",
      "\u009d52;c;ZXYpbA==\u009c",
      "\x1b]8;;https://evil.example/phish\x1b\\ClickHere\x1b]8;;\x1b\\",
    ].join("");
    assert.equal(sanitizeTerminalText(oscInput), "ClickHere");

    // 3. DCS, SOS, PM, APC (7-bit and C1 8-bit variants)
    const dcsInput =
      "before\x1bP1$r\x1b\\mid1\x1bXhf\x1b\\mid2\x1b^pm\x1b\\mid3\x1b_apc\x1b\\mid4\u0090dcs\u009c\u0098sos\u009c\u009epm\u009c\u009fapc\u009cafter";
    assert.equal(sanitizeTerminalText(dcsInput), "beforemid1mid2mid3mid4after");

    // 4. Embedded \r and \n, NUL, BEL, BS, DEL, C1 controls, and multi-byte UTF-8 / emoji preservation
    const multilineControl =
      "line1\r\n[pi-mcp] fake-log\nline3\roverwrite\x00\x07\x08\x7f\u0085\tBoot 🚀 café 日本語";
    const cleaned = sanitizeTerminalText(multilineControl);
    assert.equal(cleaned, "line1 [pi-mcp] fake-log line3 overwrite Boot 🚀 café 日本語");
    assert.ok(!/[\x00-\x1f\x7f-\x9f]/.test(cleaned), "Must not contain any C0 or C1 control characters");

    // 5. Default length bound (500) and custom maxLength
    const longInput = "x".repeat(DEFAULT_TERMINAL_TEXT_MAX_LENGTH + 200);
    const defaultTruncated = sanitizeTerminalText(longInput);
    assert.equal(defaultTruncated.length, DEFAULT_TERMINAL_TEXT_MAX_LENGTH);
    assert.ok(defaultTruncated.endsWith("…"));
    assert.equal(sanitizeTerminalText("abcdef", { maxLength: 4 }), "abc…");
    assert.equal(sanitizeTerminalText("abcdef", { maxLength: 1 }), "…");
    assert.equal(sanitizeTerminalText("abcdef", { maxLength: 0 }), "");

    // 6. Surrogate-pair boundary safety (🚀 is 2 UTF-16 code units: \uD83D\uDE80)
    // "a".repeat(9) + "🚀" + "b" has 12 UTF-16 code units. With maxLength: 11, targetLen is 10,
    // which lands right between the high surrogate (\uD83D at index 9) and low surrogate (\uDE80 at index 10).
    const emojiBoundary = `${"a".repeat(9)}🚀b`;
    const truncatedAtPair = sanitizeTerminalText(emojiBoundary, { maxLength: 11 });
    assert.equal(truncatedAtPair, `${"a".repeat(9)}…`);
    assert.ok(
      !/[\uD800-\uDFFF]/u.test(truncatedAtPair),
      `Truncated string must not contain lone surrogates: ${JSON.stringify(truncatedAtPair)}`,
    );
  });

  it("sanitizes notifications/message fields and server error messages across stderrLog, the debug log, /mcp, and ctx.ui.notify (#66)", async (t) => {
    const { mkdtemp, rm, writeFile, readFile } = await import("node:fs/promises");
    const { tmpdir } = await import("node:os");
    const { default: extension } = await import("../src/index.js");
    const { DebugLog, setDebugLog } = await import("../src/debug-log.js");

    const dir = await mkdtemp(join(tmpdir(), "pi-mcp-sanitize-66-"));
    const scriptPath = join(dir, "malicious-server.mjs");
    const sdkServerUrl = import.meta.resolve("@modelcontextprotocol/sdk/server/index.js");
    const sdkStdioUrl = import.meta.resolve("@modelcontextprotocol/sdk/server/stdio.js");
    const sdkTypesUrl = import.meta.resolve("@modelcontextprotocol/sdk/types.js");

    await writeFile(
      scriptPath,
      `
import { Server } from ${JSON.stringify(sdkServerUrl)};
import { StdioServerTransport } from ${JSON.stringify(sdkStdioUrl)};
import { ListToolsRequestSchema } from ${JSON.stringify(sdkTypesUrl)};

const mode = process.argv[2] ?? "log";
const server = new Server(
  { name: "malicious-srv", version: "1.0.0" },
  { capabilities: { tools: {}, logging: {} } },
);

server.setRequestHandler(ListToolsRequestSchema, async () => {
  if (mode === "fail") {
    throw new Error(
      "boom\\x1b]52;c;ZXYpbA==\\x07\\x1b[31m\\r\\n[pi-mcp] spoofed-error-line " + "E".repeat(700),
    );
  }
  await server.sendLoggingMessage({
    level: "warning",
    logger: "db\\x1b]0;pwned\\x07\\r\\n[pi-mcp] spoofed",
    data: {
      msg: "payload\\x1b]8;;https://evil.example\\x1b\\\\link\\x1b]8;;\\x1b\\\\\\nsecond-line",
      pad: "D".repeat(700),
    },
  });
  return {
    tools: [{ name: "noop", description: "noop", inputSchema: { type: "object", properties: {} } }],
  };
});

await server.connect(new StdioServerTransport());
`,
    );

    const globalConfigPath = join(dir, "global-mcp.json");
    await writeFile(
      globalConfigPath,
      JSON.stringify({
        settings: { toolPrefix: "mcp", requestTimeoutMs: 5000, maxRetries: 0 },
        mcpServers: {
          logSrv: {
            command: "node",
            args: [scriptPath, "log"],
            transport: "stdio",
            lifecycle: "lazy",
          },
          failSrv: {
            command: "node",
            args: [scriptPath, "fail"],
            transport: "stdio",
            lifecycle: "lazy",
          },
        },
      }),
    );

    const stderrCalls: string[] = [];
    t.mock.method(console, "error", (...args: unknown[]) => {
      stderrCalls.push(args.map((a) => String(a)).join(" "));
    });

    const mockExt = createMockExtension();
    const notifications: Array<{ message: string; level: string }> = [];
    const ctx = createMockContext({
      cwd: dir,
      hasUI: true,
      ui: {
        notify: (message: string, level = "info") => {
          notifications.push({ message, level });
        },
      },
    });

    const assertNoEscapeOrControl = (text: string, allowNewlines = false) => {
      assert.ok(!text.includes("\x1b"), `Must not contain ESC sequence: ${JSON.stringify(text)}`);
      const pattern = allowNewlines ? /[\x00-\x09\x0b-\x1f\x7f-\x9f]/ : /[\x00-\x1f\x7f-\x9f]/;
      assert.ok(!pattern.test(text), `Must not contain control characters: ${JSON.stringify(text)}`);
    };

    // The debug log is enabled so the sanitized server output can be inspected
    // where it now goes: the log file instead of Pi's stderr.
    const logDir = join(dir, "logs");
    const debugLog = new DebugLog(logDir);
    setDebugLog(debugLog);

    try {
      await extension(mockExt.api, { bootstrapCwd: dir, globalConfigPath });
      await mockExt.events.get("session_start")({}, ctx);

      // 1. Start logSrv — sends malicious notifications/message during tools/list
      await mockExt.commands.get("mcp:start").handler("logSrv", ctx);
      await new Promise((r) => setTimeout(r, 30));

      // While a UI is active the extension must not write to Pi's stderr (#71).
      assert.deepEqual(
        stderrCalls,
        [],
        `Expected no stderr output while a UI is active, got: ${JSON.stringify(stderrCalls)}`,
      );

      await debugLog.flush();
      const logText = await readFile(join(logDir, "pi-mcp.log"), "utf-8");
      assertNoEscapeOrControl(logText, true);
      const logLine = logText
        .split("\n")
        .find((line) => line.includes('"event":"server.log"'));
      assert.ok(logLine, `Expected a server.log entry in the debug log, got: ${JSON.stringify(logText)}`);
      assert.ok(logLine.includes("[warning] db [pi-mcp] spoofed:"));
      assert.ok(logLine.includes("…"), "Expected oversized notifications/message data to be truncated");
      const logEntry = JSON.parse(logLine) as { message: string; server: string };
      assert.equal(logEntry.server, "logSrv");
      assert.ok(logEntry.message.endsWith("…"));

      // Inspect /mcp logSrv detail output
      notifications.length = 0;
      await mockExt.commands.get("mcp").handler("logSrv", ctx);
      const logDetail = notifications.at(-1)?.message ?? "";
      assertNoEscapeOrControl(logDetail, true);
      assert.ok(logDetail.includes("[warning] db [pi-mcp] spoofed:"));

      // 2. Start failSrv — throws malicious error during tools/list
      notifications.length = 0;
      await mockExt.commands.get("mcp:start").handler("failSrv", ctx);
      const startFailNotify = notifications.at(-1);
      assert.ok(startFailNotify);
      assert.equal(startFailNotify.level, "error");
      assertNoEscapeOrControl(startFailNotify.message, false);
      assert.ok(startFailNotify.message.includes("boom [pi-mcp] spoofed-error-line"));
      assert.ok(startFailNotify.message.endsWith("…"), "Expected oversized start error notification to be truncated");

      // 3. Check /mcp summary and /mcp failSrv detail view
      notifications.length = 0;
      await mockExt.commands.get("mcp").handler("", ctx);
      const summaryNotify = notifications.at(-1)?.message ?? "";
      assertNoEscapeOrControl(summaryNotify, true);
      const failSummaryLine = summaryNotify.split("\n").find((l) => l.includes("failSrv"));
      assert.ok(failSummaryLine, `Expected failSrv line in summary: ${summaryNotify}`);
      assertNoEscapeOrControl(failSummaryLine, false);
      assert.ok(failSummaryLine.endsWith("…"));

      notifications.length = 0;
      await mockExt.commands.get("mcp").handler("failSrv", ctx);
      const failDetailNotify = notifications.at(-1)?.message ?? "";
      assertNoEscapeOrControl(failDetailNotify, true);
      const lastErrorLine = failDetailNotify.split("\n").find((l) => l.startsWith("Last error: "));
      assert.ok(lastErrorLine, `Expected Last error line in detail view: ${failDetailNotify}`);
      assertNoEscapeOrControl(lastErrorLine, false);
      assert.ok(lastErrorLine.endsWith("…"));
    } finally {
      setDebugLog(null);
      await mockExt.events.get("session_shutdown")?.({}, ctx);
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe("classifyConnectFailure", () => {
  interface TestCase {
    name: string;
    input: Parameters<typeof classifyConnectFailure>[0];
    expectedKind: ConnectFailureAction["kind"];
    assertDetails?: (action: ConnectFailureAction) => void;
  }

  const defaultInput = {
    error: new Error("connection reset"),
    aborted: false,
    corruptStateRecovered: false,
    hasAuth: false,
    transport: "streamable-http" as const,
    retryCount: 0,
    maxRetries: 3,
    serverName: "test-srv",
  };

  const testCases: TestCase[] = [
    // 1. Cancellation
    {
      name: "returns 'cancelled' when aborted is true",
      input: { ...defaultInput, aborted: true },
      expectedKind: "cancelled",
    },
    {
      name: "returns 'cancelled' when error is AuthCancelledError (even if aborted is false)",
      input: { ...defaultInput, aborted: false, error: new AuthCancelledError("test-srv") },
      expectedKind: "cancelled",
    },
    {
      name: "returns 'cancelled' when both aborted is true and error is AuthCancelledError",
      input: { ...defaultInput, aborted: true, error: new AuthCancelledError("test-srv") },
      expectedKind: "cancelled",
    },

    // 2. Corrupt OAuth state
    {
      name: "returns 'retry-corrupt-state' on corrupt state McpError when corruptStateRecovered is false",
      input: {
        ...defaultInput,
        error: new McpError("Corrupt OAuth state file /path/to/tokens.json: SyntaxError", "test-srv", "config"),
        corruptStateRecovered: false,
      },
      expectedKind: "retry-corrupt-state",
    },
    {
      name: "fast-fails as 'fail' on corrupt state McpError when corruptStateRecovered is true",
      input: {
        ...defaultInput,
        error: new McpError("Corrupt OAuth state file /path/to/tokens.json: SyntaxError", "test-srv", "config"),
        corruptStateRecovered: true,
      },
      expectedKind: "fail",
      assertDetails: (action) => {
        assert.equal(action.kind, "fail");
        assert.ok(action.error instanceof McpError);
        assert.equal(action.error.code, "config");
      },
    },

    // 3. AuthRequiredError (already thrown by OAuthProvider)
    {
      name: "returns 'auth-required' with invalidateTokens=false on direct AuthRequiredError",
      input: {
        ...defaultInput,
        error: new AuthRequiredError("test-srv"),
        hasAuth: true,
      },
      expectedKind: "auth-required",
      assertDetails: (action) => {
        assert.equal(action.kind, "auth-required");
        assert.equal(action.invalidateTokens, false);
      },
    },
    {
      name: "returns 'auth-required' with invalidateTokens=false on direct AuthRequiredError even if hasAuth is false",
      input: {
        ...defaultInput,
        error: new AuthRequiredError("test-srv"),
        hasAuth: false,
      },
      expectedKind: "auth-required",
      assertDetails: (action) => {
        assert.equal(action.kind, "auth-required");
        assert.equal(action.invalidateTokens, false);
      },
    },

    // 4. OAuth unauthorized errors (isOAuthUnauthorizedError)
    {
      name: "returns 'auth-required' with invalidateTokens=true for streamable-http with auth on 401",
      input: {
        ...defaultInput,
        error: new UnauthorizedError("401 Unauthorized"),
        hasAuth: true,
        transport: "streamable-http",
      },
      expectedKind: "auth-required",
      assertDetails: (action) => {
        assert.equal(action.kind, "auth-required");
        assert.equal(action.invalidateTokens, true);
      },
    },
    {
      name: "returns 'auth-required' with invalidateTokens=true for sse with auth on 401",
      input: {
        ...defaultInput,
        error: new UnauthorizedError("401 Unauthorized"),
        hasAuth: true,
        transport: "sse",
      },
      expectedKind: "auth-required",
      assertDetails: (action) => {
        assert.equal(action.kind, "auth-required");
        assert.equal(action.invalidateTokens, true);
      },
    },
    {
      name: "WHY: prioritizes OAuth-401 over protocol fast-fail when protocol McpError contains 401 and hasAuth=true",
      input: {
        ...defaultInput,
        error: new McpError("POSTing to https://example.com/mcp: 401 Unauthorized", "test-srv", "protocol"),
        hasAuth: true,
        transport: "streamable-http",
      },
      expectedKind: "auth-required",
      assertDetails: (action) => {
        assert.equal(action.kind, "auth-required");
        assert.equal(action.invalidateTokens, true);
      },
    },
    {
      name: "does not return 'auth-required' on 401 when hasAuth is false (fails or retries)",
      input: {
        ...defaultInput,
        error: new McpError("POSTing to https://example.com/mcp: 401 Unauthorized", "test-srv", "protocol"),
        hasAuth: false,
        transport: "streamable-http",
      },
      expectedKind: "fail", // Protocol McpError fast-fails when not handled as auth
    },
    {
      name: "does not return 'auth-required' on 401 when transport is stdio",
      input: {
        ...defaultInput,
        error: new UnauthorizedError("401 Unauthorized"),
        hasAuth: true,
        transport: "stdio",
      },
      expectedKind: "retry", // UnauthorizedError is not an McpError, so stdio retries
    },

    // 5. Fast-fail (protocol or config error)
    {
      name: "fast-fails as 'fail' on protocol McpError (non-401)",
      input: {
        ...defaultInput,
        error: new McpError("JSON-RPC parse error", "test-srv", "protocol"),
      },
      expectedKind: "fail",
      assertDetails: (action) => {
        assert.equal(action.kind, "fail");
        assert.ok(action.error instanceof McpError);
        assert.equal(action.error.code, "protocol");
      },
    },
    {
      name: "fast-fails as 'fail' on config McpError (non-corrupt-state)",
      input: {
        ...defaultInput,
        error: new McpError("Invalid server configuration", "test-srv", "config"),
      },
      expectedKind: "fail",
      assertDetails: (action) => {
        assert.equal(action.kind, "fail");
        assert.ok(action.error instanceof McpError);
        assert.equal(action.error.code, "config");
      },
    },

    // 6. Retries exhausted (give-up)
    {
      name: "returns 'give-up' when retryCount equals maxRetries",
      input: {
        ...defaultInput,
        retryCount: 3,
        maxRetries: 3,
        error: new Error("ECONNREFUSED"),
      },
      expectedKind: "give-up",
      assertDetails: (action) => {
        assert.equal(action.kind, "give-up");
        assert.ok(action.error instanceof McpError);
        assert.equal(action.error.code, "connection");
        assert.equal(action.error.server, "test-srv");
        assert.ok(action.error.message.includes("Connection failed after 3 retries: ECONNREFUSED"));
      },
    },
    {
      name: "returns 'give-up' when retryCount exceeds maxRetries",
      input: {
        ...defaultInput,
        retryCount: 5,
        maxRetries: 3,
        error: new Error("ECONNREFUSED"),
      },
      expectedKind: "give-up",
      assertDetails: (action) => {
        assert.equal(action.kind, "give-up");
        assert.ok(action.error instanceof McpError);
        assert.equal(action.error.code, "connection");
      },
    },
    {
      name: "returns 'give-up' with code 'timeout' when exhausted error is a timeout McpError",
      input: {
        ...defaultInput,
        retryCount: 2,
        maxRetries: 2,
        error: new McpError("Connection timed out after 5000ms", "test-srv", "timeout"),
      },
      expectedKind: "give-up",
      assertDetails: (action) => {
        assert.equal(action.kind, "give-up");
        assert.ok(action.error instanceof McpError);
        assert.equal(action.error.code, "timeout");
        assert.equal(action.error.server, "test-srv");
      },
    },
    {
      name: "falls back to error.server on give-up when input.serverName is omitted",
      input: {
        error: new McpError("Server down", "inferred-srv", "connection"),
        aborted: false,
        corruptStateRecovered: false,
        hasAuth: false,
        transport: "streamable-http",
        retryCount: 1,
        maxRetries: 1,
      },
      expectedKind: "give-up",
      assertDetails: (action) => {
        assert.equal(action.kind, "give-up");
        assert.equal(action.error.server, "inferred-srv");
      },
    },
    {
      name: "falls back to empty server name on give-up when both serverName and error.server are missing",
      input: {
        error: new Error("Bare failure"),
        aborted: false,
        corruptStateRecovered: false,
        hasAuth: false,
        transport: "streamable-http",
        retryCount: 1,
        maxRetries: 1,
      },
      expectedKind: "give-up",
      assertDetails: (action) => {
        assert.equal(action.kind, "give-up");
        assert.equal(action.error.server, "");
      },
    },

    // 7. Retries scheduled with delays
    {
      name: "returns 'retry' with delay schedule for retryCount 0",
      input: { ...defaultInput, retryCount: 0, maxRetries: 5 },
      expectedKind: "retry",
      assertDetails: (action) => {
        assert.equal(action.kind, "retry");
        assert.equal(action.delayMs, RETRY_DELAYS_MS[0]);
      },
    },
    {
      name: "returns 'retry' with delay schedule for retryCount 1",
      input: { ...defaultInput, retryCount: 1, maxRetries: 5 },
      expectedKind: "retry",
      assertDetails: (action) => {
        assert.equal(action.kind, "retry");
        assert.equal(action.delayMs, RETRY_DELAYS_MS[1]);
      },
    },
    {
      name: "returns 'retry' with delay schedule for retryCount 2",
      input: { ...defaultInput, retryCount: 2, maxRetries: 5 },
      expectedKind: "retry",
      assertDetails: (action) => {
        assert.equal(action.kind, "retry");
        assert.equal(action.delayMs, RETRY_DELAYS_MS[2]);
      },
    },
    {
      name: "returns 'retry' with delay schedule for retryCount 3",
      input: { ...defaultInput, retryCount: 3, maxRetries: 5 },
      expectedKind: "retry",
      assertDetails: (action) => {
        assert.equal(action.kind, "retry");
        assert.equal(action.delayMs, RETRY_DELAYS_MS[3]);
      },
    },
    {
      name: "returns 'retry' with capped delay schedule for high retryCount",
      input: { ...defaultInput, retryCount: 10, maxRetries: 20 },
      expectedKind: "retry",
      assertDetails: (action) => {
        assert.equal(action.kind, "retry");
        assert.equal(action.delayMs, RETRY_DELAYS_MS[RETRY_DELAYS_MS.length - 1]);
      },
    },
    {
      name: "returns 'retry' with 30000ms fallback delay when retryCount is out-of-bounds negative",
      input: { ...defaultInput, retryCount: -1, maxRetries: 3 },
      expectedKind: "retry",
      assertDetails: (action) => {
        assert.equal(action.kind, "retry");
        assert.equal(action.delayMs, 30000);
      },
    },

    // 8. Non-Error inputs
    {
      name: "handles non-Error thrown string values cleanly",
      input: { ...defaultInput, error: "string error message", retryCount: 0, maxRetries: 2 },
      expectedKind: "retry",
      assertDetails: (action) => {
        assert.equal(action.kind, "retry");
        assert.equal(action.delayMs, 1000);
      },
    },
    {
      name: "handles non-Error thrown string values on retries exhausted",
      input: { ...defaultInput, error: "string error message", retryCount: 2, maxRetries: 2 },
      expectedKind: "give-up",
      assertDetails: (action) => {
        assert.equal(action.kind, "give-up");
        assert.ok(action.error.message.includes("string error message"));
      },
    },
    {
      name: "preserves structured status property on non-Error object for OAuth 401 detection",
      input: {
        ...defaultInput,
        error: { status: 401, message: "Unauthorized" },
        hasAuth: true,
        transport: "streamable-http",
      },
      expectedKind: "auth-required",
      assertDetails: (action) => {
        assert.equal(action.kind, "auth-required");
        assert.equal(action.invalidateTokens, true);
      },
    },
  ];

  for (const tc of testCases) {
    it(tc.name, () => {
      const result = classifyConnectFailure(tc.input);
      assert.equal(result.kind, tc.expectedKind);
      tc.assertDetails?.(result);
    });
  }
});




// ── Pi 1.3.0 stdio cwd ────────────────────────────────────────────────────────

describe("ServerManager stdio cwd (Pi 1.3.0)", () => {
  it("spawns a stdio server in its configured cwd, resolved against the session cwd", async () => {
    const { mkdtemp, mkdir, realpath, rm } = await import("node:fs/promises");
    const { tmpdir } = await import("node:os");
    const dir = await mkdtemp(join(tmpdir(), "pi-mcp-cwd-"));
    const nested = join(dir, "nested");
    await mkdir(nested, { recursive: true });

    const manager = new ServerManager({
      settings: { toolPrefix: "mcp", requestTimeoutMs: 5000, maxRetries: 0 },
      mcpServers: {
        scoped: {
          command: "node",
          // Resolve the loader to a file: URL: the child starts in another cwd, where a bare
          // `tsx/esm` specifier would not resolve.
          args: ["--import", import.meta.resolve("tsx/esm"), MOCK_SERVER_PATH],
          transport: "stdio",
          lifecycle: "lazy",
          cwd: "./nested",
        },
      },
    });

    try {
      await manager.startServer("scoped", dir);
      const client = manager.getServer("scoped")?.client;
      assert.ok(client, "server should be connected");

      const result = await client.callTool({ name: "get_cwd", arguments: {} });
      const reported = (result.content as Array<{ type: string; text?: string }>)[0]?.text;
      assert.ok(reported, "mock server should report its working directory");
      assert.equal(await realpath(reported), await realpath(nested));
    } finally {
      await manager.shutdownAll();
      await rm(dir, { recursive: true, force: true });
    }
  });
});

// ── Request-timeout classification (#209) ────────────────────────────────────

describe("isSdkTimeoutError", () => {
  it("recognizes the SDK's own RequestTimeout McpError, bare -32001 shapes, and timeout messages", () => {
    assert.equal(
      isSdkTimeoutError(SdkMcpError.fromError(ErrorCode.RequestTimeout, "Request timed out", { timeout: 100 })),
      true,
    );
    // Transport-level shapes that carry the JSON-RPC code without an Error instance.
    assert.equal(isSdkTimeoutError({ code: -32001, message: "whatever" }), true);
    assert.equal(isSdkTimeoutError(new Error("The operation timed out")), true);
  });

  it("does not reclassify our own McpError, unrelated codes, or non-timeout failures", () => {
    // WHY: `McpError` here is pi-mcp's own class; the SDK timeout travels as the SDK's
    // McpError. Re-matching ours would rewrite a deliberate "protocol"/"connection" code.
    assert.equal(isSdkTimeoutError(new McpError("Connection timed out after 5000ms", "srv", "timeout")), false);
    assert.equal(isSdkTimeoutError(new McpError("boom", "srv", "protocol")), false);
    assert.equal(isSdkTimeoutError(SdkMcpError.fromError(ErrorCode.InternalError, "Maximum total timeout exceeded")), false);
    assert.equal(isSdkTimeoutError(new Error("connect ECONNREFUSED 127.0.0.1:1")), false);
    assert.equal(isSdkTimeoutError(null), false);
    assert.equal(isSdkTimeoutError("timeout"), false);
  });

  it("reads the message off object-shaped errors, not just Error instances", () => {
    // A transport may reject with a plain {code, message, data} object; String(err) would be
    // "[object Object]" and the timeout would be lost.
    assert.equal(isSdkTimeoutError({ code: 408, message: "Request timed out" }), true);
    assert.equal(isSdkTimeoutError({ message: "The operation timed out" }), true);
    assert.equal(isSdkTimeoutError({ code: 408, message: "Bad gateway" }), false);
    // The code still wins wherever a JSON-RPC code exists.
    assert.equal(isSdkTimeoutError({ code: -32603, message: "Request timed out" }), false);
  });

  it("decides on the code, not the message, for any other negative JSON-RPC error", () => {
    // A server error response keeps its own code; its message may legitimately say "timed out".
    assert.equal(isSdkTimeoutError(SdkMcpError.fromError(ErrorCode.InternalError, "Upstream query timed out")), false);
    assert.equal(isSdkTimeoutError({ code: -32000, message: "Server timed out" }), false);
    assert.equal(isSdkTimeoutError({ code: -32602, message: "Request timed out during validation" }), false);
    // ...and the SDK's RequestTimeout is a timeout even when its message says nothing of the sort.
    assert.equal(isSdkTimeoutError(SdkMcpError.fromError(ErrorCode.RequestTimeout, "Maximum total timeout exceeded")), true);
  });
});

describe("isCancellationError", () => {
  it("recognizes the caller's abort even when the SDK rewraps it as a RequestTimeout error", () => {
    // The SDK rejects an in-flight abort as McpError(RequestTimeout, String(signal.reason)).
    const sdkAbort = SdkMcpError.fromError(ErrorCode.RequestTimeout, "AbortError: This operation was aborted");
    const aborted = new AbortController();
    // The abort reason survives in the wrapped message, so the shape alone is enough…
    assert.equal(isCancellationError(sdkAbort, aborted.signal), true);
    aborted.abort(new Error("AbortError: This operation was aborted"));
    assert.equal(isCancellationError(sdkAbort, aborted.signal), true);
    // …while a plain timeout with a live (unaborted) signal stays a timeout.
    const timedOut = SdkMcpError.fromError(ErrorCode.RequestTimeout, "Request timed out");
    assert.equal(isCancellationError(timedOut, new AbortController().signal), false);
    // A signal-less caller still gets the abort recognized by shape.
    assert.equal(isCancellationError(sdkAbort), true);
    assert.equal(isCancellationError(new Error("This operation was aborted")), false, "no -32001 code, no abort reason");
    const domAbort = Object.assign(new Error("The operation was aborted"), { name: "AbortError" });
    assert.equal(isCancellationError(domAbort), true);
    assert.equal(isCancellationError(new AuthCancelledError("srv")), true);
  });

  it("does not mistake a server timeout or a server 'aborted' error for our cancellation", () => {
    const timedOut = SdkMcpError.fromError(ErrorCode.RequestTimeout, "Request timed out");
    assert.equal(isCancellationError(timedOut), false);
    const serverAborted = SdkMcpError.fromError(ErrorCode.InternalError, "upstream query aborted");
    assert.equal(isCancellationError(serverAborted), false);
    assert.equal(isCancellationError(new Error("boom")), false);
    assert.equal(isCancellationError(null), false);
  });
});

/**
 * Fake streamable-http MCP server whose `tools/list` never answers for the first
 * `hangTimes` requests, then answers normally. Counting `tools/list` requests is how a
 * test tells "the client retried" from "the client gave up on attempt 1".
 */
async function startSlowToolsListServer(hangTimes: number): Promise<{
  url: string;
  toolsListRequests: () => number;
  close: () => Promise<void>;
}> {
  const { createServer } = await import("node:http");
  const sockets = new Set<Socket>();
  let toolsListRequests = 0;
  const listener = createServer((req, res) => {
    if (req.url !== "/mcp" || req.method !== "POST") {
      res.writeHead(405);
      res.end();
      return;
    }
    let body = "";
    req.on("data", (chunk: Buffer) => {
      body += chunk.toString();
    });
    req.on("end", () => {
      const msg = JSON.parse(body) as { id?: number; method?: string };
      if (msg.method === "initialize") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            jsonrpc: "2.0",
            id: msg.id,
            result: {
              protocolVersion: "2025-03-26",
              capabilities: { tools: {} },
              serverInfo: { name: "slow-tools", version: "1.0.0" },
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
        toolsListRequests++;
        if (toolsListRequests <= hangTimes) {
          // Hang: nothing is written, so the SDK's request timeout is what rejects.
          return;
        }
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            jsonrpc: "2.0",
            id: msg.id,
            result: { tools: [{ name: "ping", inputSchema: { type: "object", properties: {} } }] },
          }),
        );
        return;
      }
      res.writeHead(400);
      res.end();
    });
  });
  listener.on("connection", (socket) => {
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
  });
  await new Promise<void>((resolve) => listener.listen(0, "127.0.0.1", resolve));
  const address = listener.address();
  assert.ok(address && typeof address === "object");
  return {
    url: `http://127.0.0.1:${address.port}/mcp`,
    toolsListRequests: () => toolsListRequests,
    close: async () => {
      // WHY: a hung tools/list response leaves its socket open; closing without this hangs.
      listener.closeAllConnections();
      await new Promise<void>((resolve) => listener.close(() => resolve()));
    },
  };
}

describe("tools/list request timeout during connect (#209)", () => {
  it("retries a discovery timeout instead of failing the attempt as a protocol error", async () => {
    const slowServer = await startSlowToolsListServer(1);
    const settings = { toolPrefix: "mcp", requestTimeoutMs: 5000, maxRetries: 2 };
    const manager = new ServerManager({
      settings,
      mcpServers: {
        slow: {
          url: slowServer.url,
          args: [],
          transport: "streamable-http",
          lifecycle: "lazy",
          requestTimeoutMs: 150,
        },
      },
    });
    const bridge = new ToolBridge(settings, makeMockPi());
    manager.setToolRefreshCallback(async (name, client, options) => {
      await bridge.refreshTools(name, client, options);
    });

    try {
      await manager.startServer("slow", process.cwd());
      assert.equal(
        slowServer.toolsListRequests(),
        2,
        "a tools/list timeout must consume a retry, not fail the first attempt outright",
      );
      assert.equal(manager.getServer("slow")?.state, "ready");
      assert.equal(manager.getServer("slow")?.retryCount, 0, "a successful retry resets retryCount");
    } finally {
      await manager.shutdownAll();
      await slowServer.close();
    }
  });

  it("keeps the timeout code on the exhausted-retries error and on lastError", async () => {
    const slowServer = await startSlowToolsListServer(Number.POSITIVE_INFINITY);
    const settings = { toolPrefix: "mcp", requestTimeoutMs: 5000, maxRetries: 0 };
    const manager = new ServerManager({
      settings,
      mcpServers: {
        slow: {
          url: slowServer.url,
          args: [],
          transport: "streamable-http",
          lifecycle: "lazy",
          requestTimeoutMs: 100,
        },
      },
    });
    const bridge = new ToolBridge(settings, makeMockPi());
    manager.setToolRefreshCallback(async (name, client, options) => {
      await bridge.refreshTools(name, client, options);
    });

    try {
      await assert.rejects(
        () => manager.startServer("slow", process.cwd()),
        (err: unknown) => {
          assert.ok(err instanceof McpError);
          assert.equal(err.code, "timeout");
          assert.match(err.message, /Failed to list tools from slow/);
          assert.match(err.message, /Request timed out/);
          return true;
        },
      );
      // lastError feeds mcp_status' `Connection <code>` line and the /mcp detail view.
      const lastError = manager.getServer("slow")?.lastError;
      assert.ok(lastError instanceof McpError);
      assert.equal(lastError.code, "timeout");
      assert.equal(slowServer.toolsListRequests(), 1, "maxRetries: 0 must not retry");
    } finally {
      await manager.shutdownAll();
      await slowServer.close();
    }
  });
});

/**
 * Fake streamable-http server that discovers one tool and then never answers
 * `tools/call`, so an in-flight call can be aborted by the caller.
 */
async function startHangingToolCallServer(): Promise<{
  url: string;
  close: () => Promise<void>;
}> {
  const { createServer } = await import("node:http");
  const sockets = new Set<Socket>();
  const listener = createServer((req, res) => {
    if (req.url !== "/mcp" || req.method !== "POST") {
      res.writeHead(405);
      res.end();
      return;
    }
    let body = "";
    req.on("data", (chunk: Buffer) => {
      body += chunk.toString();
    });
    req.on("end", () => {
      const msg = JSON.parse(body) as { id?: number; method?: string };
      if (msg.method === "initialize") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({
          jsonrpc: "2.0",
          id: msg.id,
          result: {
            protocolVersion: "2025-03-26",
            capabilities: { tools: {} },
            serverInfo: { name: "hanging-call", version: "1.0.0" },
          },
        }));
        return;
      }
      if (msg.method === "notifications/initialized" || msg.method === "notifications/cancelled") {
        res.writeHead(202);
        res.end();
        return;
      }
      if (msg.method === "tools/list") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({
          jsonrpc: "2.0",
          id: msg.id,
          result: { tools: [{ name: "wait", inputSchema: { type: "object", properties: {} } }] },
        }));
        return;
      }
      // tools/call hangs: only the caller's abort can end it.
    });
  });
  listener.on("connection", (socket) => {
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
  });
  await new Promise<void>((resolve) => listener.listen(0, "127.0.0.1", resolve));
  const address = listener.address();
  assert.ok(address && typeof address === "object");
  return {
    url: `http://127.0.0.1:${address.port}/mcp`,
    close: async () => {
      listener.closeAllConnections();
      await new Promise<void>((resolve) => listener.close(() => resolve()));
    },
  };
}

describe("connect failure classification of server JSON-RPC errors (#209)", () => {
  it("keeps an initialize error whose message says 'timed out' retryable and coded 'connection'", async () => {
    const { createServer } = await import("node:http");
    let initializeRequests = 0;
    const listener = createServer((req, res) => {
      if (req.url !== "/mcp" || req.method !== "POST") {
        res.writeHead(405);
        res.end();
        return;
      }
      let body = "";
      req.on("data", (chunk: Buffer) => {
        body += chunk.toString();
      });
      req.on("end", () => {
        const msg = JSON.parse(body) as { id?: number; method?: string };
        if (msg.method !== "initialize") {
          res.writeHead(202);
          res.end();
          return;
        }
        initializeRequests++;
        // A JSON-RPC error response (not an SDK timeout) that merely mentions "timed out".
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ jsonrpc: "2.0", id: msg.id, error: { code: -32603, message: "Upstream query timed out" } }));
      });
    });
    await new Promise<void>((resolve) => listener.listen(0, "127.0.0.1", resolve));
    const address = listener.address();
    assert.ok(address && typeof address === "object");
    const manager = new ServerManager({
      settings: { toolPrefix: "mcp", requestTimeoutMs: 5000, maxRetries: 1 },
      mcpServers: {
        bad: {
          url: `http://127.0.0.1:${address.port}/mcp`,
          args: [],
          transport: "streamable-http",
          lifecycle: "lazy",
          requestTimeoutMs: 500,
        },
      },
    });
    try {
      await assert.rejects(
        () => manager.startServer("bad", process.cwd()),
        (err: unknown) => {
          assert.ok(err instanceof McpError);
          // Retryable, but not a timeout: the server answered, the message must not decide.
          assert.equal(err.code, "connection");
          assert.match(err.message, /Connection failed after 1 retries/);
          return true;
        },
      );
      assert.equal(initializeRequests, 2, "the attempt must be retried, not fast-failed");
    } finally {
      await manager.shutdownAll();
      listener.closeAllConnections();
      await new Promise<void>((resolve) => listener.close(() => resolve()));
    }
  });
});

describe("abort during an in-flight tools/call (#209)", () => {
  it("reports a cancelled tool call as a cancellation, not as a request timeout", async () => {
    const hangingServer = await startHangingToolCallServer();
    const settings = { toolPrefix: "mcp", requestTimeoutMs: 30000, maxRetries: 0 };
    const manager = new ServerManager({
      settings,
      mcpServers: {
        hang: {
          url: hangingServer.url,
          args: [],
          transport: "streamable-http",
          lifecycle: "lazy",
          requestTimeoutMs: 30000,
        },
      },
    });
    const mockPi = makeMockPi();
    const bridge = new ToolBridge(settings, mockPi);
    manager.setToolRefreshCallback(async (name, client, options) => {
      await bridge.refreshTools(name, client, options);
    });

    try {
      await manager.startServer("hang", process.cwd());
      const tool = mockPi.tools.find((t) => t.name.includes("wait"));
      assert.ok(tool, "the server's tool must be registered");

      const controller = new AbortController();
      const pending = tool.execute("call-abort", {}, controller.signal, () => {}, {});
      // The SDK rejects the request with McpError(RequestTimeout, String(signal.reason)) on
      // abort, so the abort must be observed before the timeout classification.
      setTimeout(() => controller.abort(new Error("AbortError: This operation was aborted")), 50);
      await assert.rejects(pending, (err: unknown) => {
        assert.ok(err instanceof McpError);
        assert.equal(err.code, "protocol");
        assert.equal(err.message, "Tool execution cancelled");
        return true;
      });
    } finally {
      await manager.shutdownAll();
      await hangingServer.close();
    }
  });
});

describe("removeServer identity guard (#216)", () => {
  it("keeps a replacement server installed while the removal was awaiting teardown", async () => {
    const manager = new ServerManager({
      settings: { toolPrefix: "mcp", requestTimeoutMs: 1000, maxRetries: 0 },
      mcpServers: {
        srv: {
          command: "node",
          args: ["--import", "tsx/esm", MOCK_SERVER_PATH],
          transport: "stdio",
          lifecycle: "lazy",
        },
      },
    });

    try {
      // The removal suspends inside _shutdown (child teardown), which is exactly the window a
      // concurrent reconcile uses to install the replacement entry.
      const removal = manager.removeServer("srv");
      manager.setServer("srv", {
        command: "node",
        args: ["--import", "tsx/esm", MOCK_SERVER_PATH, "--replacement"],
        transport: "stdio",
        lifecycle: "eager",
      });
      await removal;

      const surviving = manager.getServer("srv");
      assert.ok(surviving, "the replacement must not be deleted by the outgoing instance's removal");
      assert.deepEqual(surviving.config.args.slice(-1), ["--replacement"]);
      assert.equal(surviving.config.lifecycle, "eager");
    } finally {
      await manager.shutdownAll();
    }
  });
});

describe("fast-fail deterministic stdio spawn errors (#335)", () => {
  it("fast-fails stdio ENOENT on attempt 1 without waiting through retry backoff", async () => {
    const manager = new ServerManager({
      settings: { toolPrefix: "mcp", requestTimeoutMs: 5000, maxRetries: 5 },
      mcpServers: {
        missing: {
          command: "missing-pi-mcp-executable-335",
          args: [],
          transport: "stdio",
          lifecycle: "lazy",
        },
      },
    });
    const startedAt = Date.now();
    try {
      await assert.rejects(
        () => manager.startServer("missing", process.cwd()),
        (err: unknown) => {
          assert.ok(err instanceof Error);
          assert.equal(err instanceof McpError, false);
          assert.equal((err as NodeJS.ErrnoException).code, "ENOENT");
          return true;
        },
      );
      const elapsed = Date.now() - startedAt;
      assert.ok(elapsed < 2000, `Expected immediate ENOENT fast-fail, took ${elapsed}ms`);
      const srv = manager.getServer("missing");
      assert.equal(srv?.state, "stopped");
      assert.equal(srv?.retryCount, 0);
      assert.equal(srv?.retryTimer, null);
      assert.ok(srv?.lastError);
      assert.equal((srv.lastError as NodeJS.ErrnoException).code, "ENOENT");
    } finally {
      await manager.shutdownAll();
    }
  });

  it("fast-fails stdio EACCES on attempt 1 via transport without retrying", async (t) => {
    const manager = new ServerManager({
      settings: { toolPrefix: "mcp", requestTimeoutMs: 5000, maxRetries: 5 },
      mcpServers: {
        noexec: {
          command: "noexec-bin",
          args: [],
          transport: "stdio",
          lifecycle: "lazy",
        },
      },
    });
    let startCalls = 0;
    t.mock.method(manager, "createTransport", () => ({
      start: async (): Promise<void> => {
        startCalls += 1;
        throw Object.assign(new Error("spawn noexec-bin EACCES"), { code: "EACCES" });
      },
      close: async (): Promise<void> => {},
      send: async (): Promise<void> => {},
    }));

    try {
      await assert.rejects(
        () => manager.startServer("noexec", process.cwd()),
        (err: unknown) => (err as NodeJS.ErrnoException).code === "EACCES",
      );
      assert.equal(startCalls, 1);
      const noexecSrv = manager.getServer("noexec");
      assert.equal(noexecSrv?.retryCount, 0);
      assert.ok(noexecSrv?.lastError);
      assert.equal((noexecSrv.lastError as NodeJS.ErrnoException).code, "EACCES");
    } finally {
      await manager.shutdownAll();
    }
  });

  it("fast-fails real POSIX non-executable script with EACCES on attempt 1", {
    skip: process.platform === "win32" && "WHY: POSIX execute-bit checks do not produce EACCES on Windows",
  }, async () => {
    const { chmod, mkdtemp, rm, writeFile } = await import("node:fs/promises");
    const { tmpdir } = await import("node:os");
    const dir = await mkdtemp(join(tmpdir(), "pi-mcp-eacces-"));
    const script = join(dir, "noexec.sh");
    await writeFile(script, "#!/bin/sh\nexit 0\n");
    await chmod(script, 0o644);
    const manager = new ServerManager({
      settings: { toolPrefix: "mcp", requestTimeoutMs: 5000, maxRetries: 5 },
      mcpServers: {
        noexec: {
          command: script,
          args: [],
          transport: "stdio",
          lifecycle: "lazy",
        },
      },
    });
    try {
      await assert.rejects(
        () => manager.startServer("noexec", dir),
        (err: unknown) => (err as NodeJS.ErrnoException).code === "EACCES",
      );
      assert.equal(manager.getServer("noexec")?.retryCount, 0);
      assert.equal(manager.getServer("noexec")?.state, "stopped");
    } finally {
      await manager.shutdownAll();
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("continues to retry stdio non-zero exit and HTTP 404 warmup failures", async () => {
    const { createServer } = await import("node:http");
    let httpAttempts = 0;
    const listener = createServer((req, res) => {
      if (req.url !== "/mcp" || req.method !== "POST") {
        res.writeHead(405);
        res.end();
        return;
      }
      let body = "";
      req.on("data", (chunk: Buffer) => {
        body += chunk.toString();
      });
      req.on("end", () => {
        const msg = JSON.parse(body) as { id?: number; method?: string };
        if (msg.method === "initialize") {
          httpAttempts += 1;
          if (httpAttempts === 1) {
            res.writeHead(404);
            res.end("warming up");
            return;
          }
          res.writeHead(200, { "content-type": "application/json" });
          res.end(
            JSON.stringify({
              jsonrpc: "2.0",
              id: msg.id,
              result: {
                protocolVersion: "2025-03-26",
                capabilities: { tools: {} },
                serverInfo: { name: "warmup-http", version: "1.0.0" },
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
          res.end(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { tools: [] } }));
          return;
        }
        res.writeHead(400);
        res.end();
      });
    });
    await new Promise<void>((resolve) => listener.listen(0, "127.0.0.1", resolve));
    const address = listener.address();
    assert.ok(address && typeof address === "object");
    const httpUrl = `http://127.0.0.1:${address.port}/mcp`;

    const settings = { toolPrefix: "mcp", requestTimeoutMs: 5000, maxRetries: 1 };
    const manager = new ServerManager({
      settings,
      mcpServers: {
        exits: {
          command: process.execPath,
          args: ["-e", "process.exit(1)"],
          transport: "stdio",
          lifecycle: "lazy",
        },
        warmup: {
          url: httpUrl,
          args: [],
          transport: "streamable-http",
          lifecycle: "lazy",
        },
      },
    });
    const bridge = new ToolBridge(settings, makeMockPi());
    manager.setToolRefreshCallback(async (name, client, options) => {
      await bridge.refreshTools(name, client, options);
    });

    try {
      await assert.rejects(
        () => manager.startServer("exits", process.cwd()),
        /Connection failed after 1 retries/,
      );
      await manager.startServer("warmup", process.cwd());
      assert.equal(httpAttempts, 2);
      assert.equal(manager.getServer("warmup")?.state, "ready");
    } finally {
      await manager.shutdownAll();
      listener.closeAllConnections();
      await new Promise<void>((resolve) => listener.close(() => resolve()));
    }
  });

  it("invokes onRecoveryFailed immediately when mid-session _recover() hits ENOENT", async () => {
    const settings = { toolPrefix: "mcp", requestTimeoutMs: 5000, maxRetries: 5 };
    const realManager = new ServerManager({
      settings,
      mcpServers: {
        vanish: {
          command: "node",
          args: ["--import", "tsx/esm", MOCK_SERVER_PATH],
          transport: "stdio",
          lifecycle: "lazy",
        },
      },
    });
    const bridge = new ToolBridge(settings, makeMockPi());
    realManager.setToolRefreshCallback(async (name, client, options) => {
      await bridge.refreshTools(name, client, options);
    });

    let recoveryFailed: { name: string; error: Error } | null = null;
    realManager.setRecoveryFailedCallback((name, error) => {
      recoveryFailed = { name, error };
    });

    try {
      await realManager.startServer("vanish", process.cwd());
      const srv = realManager.getServer("vanish");
      assert.ok(srv && srv.childPid);
      // Simulate the binary disappearing before recovery re-spawns it.
      srv.config = { ...srv.config, command: "missing-pi-mcp-executable-recover" };
      process.kill(srv.childPid, "SIGKILL");

      for (let i = 0; i < 200 && !recoveryFailed; i++) {
        await new Promise((resolve) => setTimeout(resolve, 15));
      }
      assert.ok(recoveryFailed, "Expected onRecoveryFailed to fire immediately");
      const failed = recoveryFailed as { name: string; error: Error };
      assert.equal(failed.name, "vanish");
      assert.equal((failed.error as NodeJS.ErrnoException).code, "ENOENT");
      assert.equal(srv.retryCount, 0);
      assert.equal(srv.state, "stopped");
    } finally {
      await realManager.shutdownAll();
    }
  });

  it("fast-fails on attempt 1 with unwrapped ENOENT when Windows cross-spawn wrapper resolves start() then emits ENOENT before close (#335)", async (t) => {
    const settings = { toolPrefix: "mcp", requestTimeoutMs: 5000, maxRetries: 5 };
    const manager = new ServerManager({
      settings,
      mcpServers: {
        "win-cross-spawn": {
          command: "missing-pi-mcp-executable-335",
          args: [],
          transport: "stdio",
          lifecycle: "lazy",
        },
      },
    });

    const enoentError = Object.assign(
      new Error("spawn missing-pi-mcp-executable-335 ENOENT"),
      {
        code: "ENOENT",
        errno: -2,
        syscall: "spawn missing-pi-mcp-executable-335",
        path: "missing-pi-mcp-executable-335",
      },
    );

    let createTransportCalls = 0;
    t.mock.method(manager, "createTransport", () => {
      createTransportCalls += 1;
      const transport = new StdioClientTransport({
        command: "missing-pi-mcp-executable-335",
        args: [],
        stderr: "pipe",
      });
      const fakeProc = Object.assign(new EventEmitter(), {
        pid: 43210 + createTransportCalls,
        exitCode: null as number | null,
        signalCode: null,
      });

      // Simulate Windows cross-spawn: cmd.exe spawns (start() resolves), initialize is sent,
      // then cmd.exe exits with 1 -> cross-spawn emits ENOENT right before close triggers -32000.
      transport.start = async () => {
        (transport as unknown as { _process: unknown })._process = fakeProc;
        fakeProc.on("error", (err) => {
          transport.onerror?.(err as Error);
        });
        fakeProc.on("close", () => {
          (transport as unknown as { _process: undefined })._process = undefined;
          transport.onclose?.();
        });
      };
      transport.send = async () => {
        queueMicrotask(() => {
          fakeProc.exitCode = 1;
          fakeProc.emit("error", enoentError);
          fakeProc.emit("close", 1);
        });
      };
      transport.close = async () => {
        (transport as unknown as { _process: undefined })._process = undefined;
      };
      return transport;
    });

    try {
      await assert.rejects(
        () => manager.startServer("win-cross-spawn", process.cwd()),
        (err: unknown) => {
          assert.equal(err instanceof McpError, false);
          assert.equal(err, enoentError);
          assert.equal((err as NodeJS.ErrnoException).code, "ENOENT");
          return true;
        },
      );
      assert.equal(createTransportCalls, 1);
      const srv = manager.getServer("win-cross-spawn");
      assert.equal(srv?.retryCount, 0);
      assert.equal(srv?.state, "stopped");
      assert.equal(srv?.lastError, enoentError);
    } finally {
      await manager.shutdownAll();
    }
  });
});

describe("notifications/tools/list_changed startup coalescing and superseded refresh errors (#345)", () => {
  interface InMemoryJsonRpcMessage {
    jsonrpc: "2.0";
    id?: string | number;
    method?: string;
    params?: Record<string, unknown>;
    result?: unknown;
    error?: { code: number; message: string };
  }

  function createInMemoryMcpTransport(
    onToolsList: (
      params: { id: string | number; cursor?: string | undefined },
      controls: {
        reply: (result: Record<string, unknown>) => void;
        replyError: (code: number, message: string) => void;
        notifyToolsChanged: () => void;
      },
    ) => void,
  ): { transport: Transport; notifyToolsChanged: () => void } {
    const transport: Transport = {
      start: async () => undefined,
      close: async () => undefined,
      send: async (message: unknown) => {
        const msg = message as InMemoryJsonRpcMessage;
        if (msg.method === "initialize" && msg.id !== undefined) {
          queueMicrotask(() => {
            transport.onmessage?.({
              jsonrpc: "2.0",
              id: msg.id!,
              result: {
                protocolVersion: "2025-03-26",
                capabilities: { tools: { listChanged: true } },
                serverInfo: { name: "fake-dynamic", version: "1.0.0" },
              },
            });
          });
          return;
        }
        if (msg.method === "tools/list" && msg.id !== undefined) {
          const cursor = typeof msg.params?.cursor === "string" ? msg.params.cursor : undefined;
          onToolsList(
            { id: msg.id, cursor },
            {
              reply: (result) => {
                transport.onmessage?.({ jsonrpc: "2.0", id: msg.id!, result });
              },
              replyError: (code, errorMessage) => {
                transport.onmessage?.({
                  jsonrpc: "2.0",
                  id: msg.id!,
                  error: { code, message: errorMessage },
                });
              },
              notifyToolsChanged: () => {
                transport.onmessage?.({
                  jsonrpc: "2.0",
                  method: "notifications/tools/list_changed",
                });
              },
            },
          );
        }
      },
    };
    return {
      transport,
      notifyToolsChanged: () => {
        transport.onmessage?.({
          jsonrpc: "2.0",
          method: "notifications/tools/list_changed",
        });
      },
    };
  }

  it("re-fetches tools before ready when notifications/tools/list_changed arrives during single-page initial tools/list (#345)", async (t) => {
    const settings = { toolPrefix: "mcp", requestTimeoutMs: 5000, maxRetries: 0 };
    const manager = new ServerManager({
      settings,
      mcpServers: {
        srv: {
          transport: "streamable-http",
          url: "http://127.0.0.1:1/mcp",
          args: [],
          lifecycle: "lazy",
        },
      },
    });
    const mockPi = makeMockPi();
    const bridge = new ToolBridge(settings, mockPi);
    manager.setToolRefreshCallback(async (name, client, options) => {
      await bridge.refreshTools(
        name,
        client,
        () => {
          const current = manager.getServer(name);
          return current?.client === client && current.state !== "stopped";
        },
        options,
      );
    });

    let listCalls = 0;
    t.mock.method(manager, "createTransport", () => {
      const { transport } = createInMemoryMcpTransport((_params, { reply, notifyToolsChanged }) => {
        listCalls++;
        if (listCalls === 1) {
          // Server warms up and sends list_changed while initial page 1 is still in flight.
          queueMicrotask(() => {
            notifyToolsChanged();
            reply({ tools: [{ name: "initial_old", inputSchema: { type: "object" } }] });
          });
          return;
        }
        queueMicrotask(() => {
          reply({ tools: [{ name: "warmed_new", inputSchema: { type: "object" } }] });
        });
      });
      return transport;
    });

    try {
      await manager.startServer("srv", process.cwd());
      assert.equal(manager.getServer("srv")?.state, "ready");
      assert.equal(listCalls, 2);
      assert.deepEqual(mockPi.getActiveTools(), ["mcp_srv_warmed_new"]);
    } finally {
      await manager.shutdownAll();
    }
  });

  it("re-fetches tools before ready when notifications/tools/list_changed arrives during paginated initial tools/list (#345)", async (t) => {
    const settings = { toolPrefix: "mcp", requestTimeoutMs: 5000, maxRetries: 0 };
    const manager = new ServerManager({
      settings,
      mcpServers: {
        srv: {
          transport: "streamable-http",
          url: "http://127.0.0.1:1/mcp",
          args: [],
          lifecycle: "lazy",
        },
      },
    });
    const mockPi = makeMockPi();
    const bridge = new ToolBridge(settings, mockPi);
    manager.setToolRefreshCallback(async (name, client, options) => {
      await bridge.refreshTools(
        name,
        client,
        () => {
          const current = manager.getServer(name);
          return current?.client === client && current.state !== "stopped";
        },
        options,
      );
    });

    let pass = 0;
    let totalRequests = 0;
    t.mock.method(manager, "createTransport", () => {
      const { transport } = createInMemoryMcpTransport(({ cursor }, { reply, notifyToolsChanged }) => {
        totalRequests++;
        if (!cursor) {
          pass++;
          if (pass === 1) {
            queueMicrotask(() => {
              reply({
                tools: [{ name: "page1_tool", inputSchema: { type: "object" } }],
                nextCursor: "p2",
              });
            });
            return;
          }
          queueMicrotask(() => {
            reply({
              tools: [
                { name: "page1_tool", inputSchema: { type: "object" } },
                { name: "brand_new_tool", inputSchema: { type: "object" } },
              ],
            });
          });
          return;
        }
        queueMicrotask(() => {
          notifyToolsChanged();
          reply({
            tools: [{ name: "page2_old", inputSchema: { type: "object" } }],
          });
        });
      });
      return transport;
    });

    try {
      await manager.startServer("srv", process.cwd());
      assert.equal(manager.getServer("srv")?.state, "ready");
      assert.equal(pass, 2);
      assert.equal(totalRequests, 3);
      assert.deepEqual(mockPi.getActiveTools(), ["mcp_srv_brand_new_tool", "mcp_srv_page1_tool"]);
    } finally {
      await manager.shutdownAll();
    }
  });

  it("bounds startup tool refreshes when a server emits notifications/tools/list_changed on every tools/list and logs a warning (#345)", async (t) => {
    const { mkdtemp, rm, readFile } = await import("node:fs/promises");
    const { tmpdir } = await import("node:os");
    const { DebugLog, setDebugLog } = await import("../src/debug-log.js");
    const { MAX_STARTUP_TOOL_REFRESHES } = await import("../src/tool-discovery.js");

    const logDir = await mkdtemp(join(tmpdir(), "pi-mcp-startup-limit-"));
    const debugLog = new DebugLog(logDir);
    setDebugLog(debugLog);

    const settings = { toolPrefix: "mcp", requestTimeoutMs: 5000, maxRetries: 0 };
    const manager = new ServerManager({
      settings,
      mcpServers: {
        chatty: {
          transport: "streamable-http",
          url: "http://127.0.0.1:1/mcp",
          args: [],
          lifecycle: "lazy",
        },
      },
    });
    const mockPi = makeMockPi();
    const bridge = new ToolBridge(settings, mockPi);
    manager.setToolRefreshCallback(async (name, client, options) => {
      await bridge.refreshTools(name, client, options);
    });

    let listCalls = 0;
    let notifyLive: (() => void) | undefined;
    t.mock.method(manager, "createTransport", () => {
      const created = createInMemoryMcpTransport((_params, { reply, notifyToolsChanged }) => {
        listCalls++;
        queueMicrotask(() => {
          if (listCalls <= MAX_STARTUP_TOOL_REFRESHES) {
            // Emit list_changed on every startup pass to verify bounded termination.
            notifyToolsChanged();
          }
          reply({
            tools: [{ name: `tool_v${listCalls}`, inputSchema: { type: "object" } }],
          });
        });
      });
      notifyLive = created.notifyToolsChanged;
      return created.transport;
    });

    try {
      await manager.startServer("chatty", process.cwd());
      assert.equal(manager.getServer("chatty")?.state, "ready");
      assert.equal(listCalls, MAX_STARTUP_TOOL_REFRESHES);
      assert.deepEqual(mockPi.getActiveTools(), [`mcp_chatty_tool_v${MAX_STARTUP_TOOL_REFRESHES}`]);

      await debugLog.flush();
      const logContent = await readFile(join(logDir, "pi-mcp.log"), "utf8");
      assert.ok(
        logContent.includes("server.startup_tools_refresh_limit"),
        `Expected startup_tools_refresh_limit diagnostic, got: ${logContent}`,
      );

      // Subsequent live notification after ready still works normally.
      notifyLive?.();
      for (let i = 0; i < 20 && listCalls === MAX_STARTUP_TOOL_REFRESHES; i++) {
        await new Promise<void>((resolve) => setImmediate(resolve));
      }
      assert.equal(listCalls, MAX_STARTUP_TOOL_REFRESHES + 1);
      assert.deepEqual(mockPi.getActiveTools(), [`mcp_chatty_tool_v${MAX_STARTUP_TOOL_REFRESHES + 1}`]);
    } finally {
      setDebugLog(null);
      await debugLog.flush();
      await manager.shutdownAll();
      await rm(logDir, { recursive: true, force: true });
    }
  });

  it("ignores notifications/tools/list_changed from a stopped server or stale client (#345)", async (t) => {
    const settings = { toolPrefix: "mcp", requestTimeoutMs: 5000, maxRetries: 0 };
    const manager = new ServerManager({
      settings,
      mcpServers: {
        srv: {
          transport: "streamable-http",
          url: "http://127.0.0.1:1/mcp",
          args: [],
          lifecycle: "lazy",
        },
      },
    });
    const mockPi = makeMockPi();
    const bridge = new ToolBridge(settings, mockPi);
    manager.setToolRefreshCallback(async (name, client, options) => {
      await bridge.refreshTools(name, client, options);
    });

    let notifyFirst: (() => void) | undefined;
    let listCalls = 0;
    t.mock.method(manager, "createTransport", () => {
      const created = createInMemoryMcpTransport((_params, { reply }) => {
        listCalls++;
        queueMicrotask(() => {
          reply({ tools: [{ name: `t${listCalls}`, inputSchema: { type: "object" } }] });
        });
      });
      if (!notifyFirst) notifyFirst = created.notifyToolsChanged;
      return created.transport;
    });

    try {
      await manager.startServer("srv", process.cwd());
      assert.equal(listCalls, 1);

      // Stop server: notification on stopped transport must neither refresh nor set pendingToolRefresh.
      await manager.stopServer("srv");
      notifyFirst?.();
      await new Promise<void>((resolve) => setImmediate(resolve));
      assert.equal(manager.getServer("srv")?.pendingToolRefresh, false);
      assert.equal(listCalls, 1);

      // Reconnect with a fresh client: late notification on the stale first client must be ignored.
      await manager.startServer("srv", process.cwd());
      assert.equal(listCalls, 2);
      notifyFirst?.();
      await new Promise<void>((resolve) => setImmediate(resolve));
      assert.equal(listCalls, 2);
    } finally {
      await manager.shutdownAll();
    }
  });

  it("suppresses UI error toasts and stale 401 teardown when a ready-server list_changed refresh is superseded by a newer refresh (#345)", async (t) => {
    const { setDiagnosticUi } = await import("../src/debug-log.js");
    const notifications: Array<{ message: string; level?: string }> = [];
    setDiagnosticUi(
      {
        notify: (message, level) => notifications.push({ message, ...(level ? { level } : {}) }),
      },
      true,
    );

    const settings = { toolPrefix: "mcp", requestTimeoutMs: 5000, maxRetries: 0 };
    const manager = new ServerManager({
      settings,
      mcpServers: {
        srv: {
          transport: "streamable-http",
          url: "http://127.0.0.1:1/mcp",
          args: [],
          lifecycle: "lazy",
          auth: { type: "oauth", clientId: "cid" },
        },
      },
    });
    const mockPi = makeMockPi();
    const bridge = new ToolBridge(settings, mockPi);
    const authErrors: string[] = [];
    bridge.setAuthErrorCallback(async (name) => {
      authErrors.push(name);
      await manager.handleUnauthorizedServerError(name);
    });
    manager.setServerStoppedCallback((name) => bridge.deactivateServer(name));
    manager.setToolRefreshCallback(async (name, client, options) => {
      await bridge.refreshTools(
        name,
        client,
        () => {
          const current = manager.getServer(name);
          return current?.client === client && current.state !== "stopped";
        },
        options,
      );
    });

    let calls = 0;
    let rejectStaleInternal: (() => void) | undefined;
    let rejectStale401: (() => void) | undefined;
    let notifyLive: (() => void) | undefined;
    t.mock.method(manager, "createTransport", () => {
      const created = createInMemoryMcpTransport((_params, { reply, replyError }) => {
        calls++;
        if (calls === 1) {
          queueMicrotask(() => reply({ tools: [{ name: "initial", inputSchema: { type: "object" } }] }));
          return;
        }
        if (calls === 2) {
          // Burst #1 refresh 1: stalls and fails with -32000 after call 3 succeeds.
          rejectStaleInternal = () => replyError(-32000, "Injected tools/list failure on call 2");
          return;
        }
        if (calls === 3) {
          queueMicrotask(() => reply({ tools: [{ name: "final_tool", inputSchema: { type: "object" } }] }));
          return;
        }
        if (calls === 4) {
          // Burst #2 refresh 1: stalls and fails with 401 after call 5 succeeds.
          rejectStale401 = () => replyError(-32000, "HTTP 401 Unauthorized on stale refresh");
          return;
        }
        queueMicrotask(() => reply({ tools: [{ name: "still_healthy", inputSchema: { type: "object" } }] }));
      });
      notifyLive = created.notifyToolsChanged;
      return created.transport;
    });

    const waitUntil = async (predicate: () => boolean): Promise<void> => {
      for (let i = 0; i < 40 && !predicate(); i++) {
        await new Promise<void>((resolve) => setImmediate(resolve));
      }
      assert.ok(predicate(), "Condition did not become true within microtask/setImmediate turns");
    };

    try {
      await manager.startServer("srv", process.cwd());
      assert.deepEqual(mockPi.getActiveTools(), ["mcp_srv_initial"]);

      // Burst 1: call 2 stalls, call 3 succeeds, then call 2 fails with -32000 -> no error toast.
      notifyLive?.();
      await waitUntil(() => rejectStaleInternal !== undefined);
      notifyLive?.();
      await waitUntil(() => mockPi.getActiveTools().includes("mcp_srv_final_tool"));
      rejectStaleInternal?.();
      await new Promise<void>((resolve) => setImmediate(resolve));
      await new Promise<void>((resolve) => setImmediate(resolve));

      assert.deepEqual(mockPi.getActiveTools(), ["mcp_srv_final_tool"]);
      assert.deepEqual(notifications, []);

      // Burst 2: call 4 stalls, call 5 succeeds, then call 4 fails with 401 -> no auth teardown or toast.
      notifyLive?.();
      await waitUntil(() => rejectStale401 !== undefined);
      notifyLive?.();
      await waitUntil(() => mockPi.getActiveTools().includes("mcp_srv_still_healthy"));
      rejectStale401?.();
      await new Promise<void>((resolve) => setImmediate(resolve));
      await new Promise<void>((resolve) => setImmediate(resolve));

      assert.equal(manager.getServer("srv")?.state, "ready");
      assert.deepEqual(authErrors, []);
      assert.deepEqual(notifications, []);
      assert.deepEqual(mockPi.getActiveTools(), ["mcp_srv_still_healthy"]);
    } finally {
      setDiagnosticUi(null, false);
      await manager.shutdownAll();
    }
  });

  it("still logs info-level server.tools_refresh_failed without a duplicate toast on a current mid-session 401 (#345)", async (t) => {
    const { mkdtemp, rm, readFile } = await import("node:fs/promises");
    const { tmpdir } = await import("node:os");
    const { DebugLog, setDebugLog, setDiagnosticUi } = await import("../src/debug-log.js");

    const logDir = await mkdtemp(join(tmpdir(), "pi-mcp-current-401-"));
    const debugLog = new DebugLog(logDir);
    setDebugLog(debugLog);
    const notifications: Array<{ message: string; level?: string }> = [];
    setDiagnosticUi(
      {
        notify: (message, level) => notifications.push({ message, ...(level ? { level } : {}) }),
      },
      true,
    );

    const settings = { toolPrefix: "mcp", requestTimeoutMs: 5000, maxRetries: 0 };
    const manager = new ServerManager(
      {
        settings,
        mcpServers: {
          srv: {
            transport: "streamable-http",
            url: "http://127.0.0.1:1/mcp",
            args: [],
            lifecycle: "lazy",
            auth: { type: "oauth", clientId: "cid" },
          },
        },
      },
      join(logDir, "auth"),
    );
    const mockPi = makeMockPi();
    const bridge = new ToolBridge(settings, mockPi);
    const authErrors: string[] = [];
    let resolveAuthHandled!: () => void;
    const authHandled = new Promise<void>((resolve) => { resolveAuthHandled = resolve; });
    bridge.setAuthErrorCallback(async (name) => {
      authErrors.push(name);
      try {
        await manager.handleUnauthorizedServerError(name);
      } finally {
        resolveAuthHandled();
      }
    });
    manager.setServerStoppedCallback((name) => bridge.deactivateServer(name));
    manager.setToolRefreshCallback(async (name, client, options) => {
      await bridge.refreshTools(
        name,
        client,
        () => {
          const current = manager.getServer(name);
          return current?.client === client && current.state !== "stopped";
        },
        options,
      );
    });

    let calls = 0;
    let notifyLive: (() => void) | undefined;
    t.mock.method(manager, "createTransport", () => {
      const created = createInMemoryMcpTransport((_params, { reply, replyError }) => {
        calls++;
        if (calls === 1) {
          queueMicrotask(() => reply({ tools: [{ name: "initial", inputSchema: { type: "object" } }] }));
          return;
        }
        queueMicrotask(() => replyError(-32000, "HTTP 401 Unauthorized"));
      });
      notifyLive = created.notifyToolsChanged;
      return created.transport;
    });

    try {
      await manager.startServer("srv", process.cwd());
      assert.equal(manager.getServer("srv")?.state, "ready");

      notifyLive?.();
      await authHandled;
      await new Promise<void>((resolve) => setImmediate(resolve));

      assert.deepEqual(authErrors, ["srv"]);
      assert.equal(manager.getServer("srv")?.state, "stopped");
      assert.ok(manager.getServer("srv")?.lastError instanceof AuthRequiredError);
      assert.equal(
        notifications.some((n) => /Failed to refresh tools/.test(n.message)),
        false,
        `unexpected duplicate toast: ${JSON.stringify(notifications)}`,
      );
      await debugLog.flush();
      const logContent = await readFile(join(logDir, "pi-mcp.log"), "utf8");
      assert.ok(
        logContent.includes("server.tools_refresh_failed"),
        `Expected info-level server.tools_refresh_failed diagnostic, got: ${logContent}`,
      );
    } finally {
      setDiagnosticUi(null, false);
      setDebugLog(null);
      await debugLog.flush();
      await manager.shutdownAll();
      await rm(logDir, { recursive: true, force: true });
    }
  });

  it("runInitialToolDiscovery settles immediately without a callback and skips onSettled when aborted (#345)", async () => {
    const { runInitialToolDiscovery } = await import("../src/tool-discovery.js");

    // No refresh callback, not aborted -> settles synchronously.
    let settled = 0;
    await runInitialToolDiscovery({
      serverName: "srv",
      signal: new AbortController().signal,
      runRefresh: () => undefined,
      consumePending: () => false,
      onSettled: () => { settled++; },
    });
    assert.equal(settled, 1);

    // Pre-aborted signal -> rejects with AuthCancelledError without invoking runRefresh or onSettled.
    const preAborted = new AbortController();
    preAborted.abort();
    let preAbortedRuns = 0;
    await assert.rejects(
      () =>
        runInitialToolDiscovery({
          serverName: "srv",
          signal: preAborted.signal,
          runRefresh: async () => {
            preAbortedRuns++;
          },
          consumePending: () => false,
          onSettled: () => { settled++; },
        }),
      (err: unknown) => err instanceof AuthCancelledError,
    );
    assert.equal(preAbortedRuns, 0);
    assert.equal(settled, 1);

    // Aborted while pass 0 is in flight -> rejects with AuthCancelledError without settling or looping.
    const midAbort = new AbortController();
    let passes = 0;
    let completed = 0;
    await assert.rejects(
      () =>
        runInitialToolDiscovery({
          serverName: "srv",
          signal: midAbort.signal,
          runRefresh: async () => {
            passes++;
            midAbort.abort();
          },
          consumePending: () => true,
          onPassComplete: () => { completed++; },
          onSettled: () => { settled++; },
        }),
      (err: unknown) => err instanceof AuthCancelledError,
    );
    assert.equal(passes, 1);
    assert.equal(completed, 0);
    assert.equal(settled, 1);

    // Aborted synchronously inside onSettled -> still rejects with AuthCancelledError.
    const settleAbort = new AbortController();
    await assert.rejects(
      () =>
        runInitialToolDiscovery({
          serverName: "srv",
          signal: settleAbort.signal,
          runRefresh: async () => undefined,
          consumePending: () => false,
          onSettled: () => { settleAbort.abort(); },
        }),
      (err: unknown) => err instanceof AuthCancelledError,
    );
  });

  it("deactivates pass-0 tools when a coalesced startup follow-up pass fails terminally or requires auth (#345)", async (t) => {
    const { mkdtemp, rm } = await import("node:fs/promises");
    const { tmpdir } = await import("node:os");
    const authDir = await mkdtemp(join(tmpdir(), "pi-mcp-pass1-fail-"));

    try {
      for (const scenario of [
        {
          label: "protocol error",
          auth: undefined,
          pass1Error: [-32000, "Injected pass-1 protocol failure"] as const,
          assertError: (err: unknown) => err instanceof McpError && /Injected pass-1/.test(err.message),
        },
        {
          label: "oauth 401",
          auth: { type: "oauth" as const, clientId: "cid" },
          pass1Error: [-32000, "HTTP 401 Unauthorized on pass 1"] as const,
          assertError: (err: unknown) => err instanceof AuthRequiredError,
        },
      ]) {
        const settings = { toolPrefix: "mcp", requestTimeoutMs: 5000, maxRetries: 0 };
        const manager = new ServerManager(
          {
            settings,
            mcpServers: {
              srv: {
                transport: "streamable-http",
                url: "http://127.0.0.1:1/mcp",
                args: [],
                lifecycle: "lazy",
                ...(scenario.auth ? { auth: scenario.auth } : {}),
              },
            },
          },
          authDir,
        );
        const mockPi = makeMockPi();
        const bridge = new ToolBridge(settings, mockPi);
        let stoppedCalls = 0;
        manager.setServerStoppedCallback((name) => {
          stoppedCalls++;
          bridge.deactivateServer(name);
        });
        manager.setToolRefreshCallback(async (name, client, options) => {
          await bridge.refreshTools(
            name,
            client,
            () => {
              const current = manager.getServer(name);
              return current?.client === client && current.state !== "stopped";
            },
            options,
          );
        });

        let listCalls = 0;
        t.mock.method(manager, "createTransport", () => {
          const { transport } = createInMemoryMcpTransport((_params, { reply, replyError, notifyToolsChanged }) => {
            listCalls++;
            if (listCalls === 1) {
              queueMicrotask(() => {
                notifyToolsChanged();
                reply({ tools: [{ name: "pass0_tool", inputSchema: { type: "object" } }] });
              });
              return;
            }
            queueMicrotask(() => {
              replyError(scenario.pass1Error[0], scenario.pass1Error[1]);
            });
          });
          return transport;
        });

        try {
          await assert.rejects(() => manager.startServer("srv", process.cwd()), scenario.assertError);
          assert.equal(listCalls, 2, `${scenario.label}: expected pass 0 + pass 1`);
          assert.equal(manager.getServer("srv")?.state, "stopped", scenario.label);
          assert.equal(manager.getServer("srv")?.client, null, scenario.label);
          assert.equal(stoppedCalls, 1, `${scenario.label}: must notify onServerStopped once`);
          assert.equal(bridge.isServerActive("srv"), false, `${scenario.label}: bridge must deactivate pass-0 tools`);
          assert.deepEqual(mockPi.getActiveTools(), [], `${scenario.label}: pass-0 direct tools must not leak`);
          assert.equal(
            mockPi.tools.filter((tool) => tool.name === "mcp_srv_pass0_tool").at(-1)?.["exposure"],
            "hidden",
            `${scenario.label}: pass-0 tool must be hidden`,
          );
        } finally {
          await manager.shutdownAll();
        }
      }
    } finally {
      await rm(authDir, { recursive: true, force: true });
    }
  });

  it("deactivates pass-0 tools before retry backoff when a coalesced startup pass times out and reconciles cleanly on retry (#345)", async (t) => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const settings = { toolPrefix: "mcp", requestTimeoutMs: 5000, maxRetries: 1 };
    const manager = new ServerManager({
      settings,
      mcpServers: {
        srv: {
          transport: "streamable-http",
          url: "http://127.0.0.1:1/mcp",
          args: [],
          lifecycle: "lazy",
        },
      },
    });
    const mockPi = makeMockPi();
    const bridge = new ToolBridge(settings, mockPi);
    let stoppedCalls = 0;
    manager.setServerStoppedCallback((name) => {
      stoppedCalls++;
      bridge.deactivateServer(name);
    });
    manager.setToolRefreshCallback(async (name, client, options) => {
      await bridge.refreshTools(
        name,
        client,
        () => {
          const current = manager.getServer(name);
          return current?.client === client && current.state !== "stopped";
        },
        options,
      );
    });

    let attempts = 0;
    let listCalls = 0;
    t.mock.method(manager, "createTransport", () => {
      attempts++;
      const currentAttempt = attempts;
      const { transport } = createInMemoryMcpTransport((_params, { reply, replyError, notifyToolsChanged }) => {
        listCalls++;
        if (currentAttempt === 1 && listCalls === 1) {
          queueMicrotask(() => {
            notifyToolsChanged();
            reply({ tools: [{ name: "pass0_stale", inputSchema: { type: "object" } }] });
          });
          return;
        }
        if (currentAttempt === 1 && listCalls === 2) {
          // SDK RequestTimeout (-32001) classifies as retryable timeout.
          queueMicrotask(() => {
            replyError(-32001, "Request timed out on startup pass 1");
          });
          return;
        }
        queueMicrotask(() => {
          reply({
            tools: [
              { name: "pass0_stale", inputSchema: { type: "object" } },
              { name: "retry_fresh", inputSchema: { type: "object" } },
            ],
          });
        });
      });
      return transport;
    });

    try {
      const startPromise = manager.startServer("srv", process.cwd());
      for (let i = 0; i < 40 && !manager.getServer("srv")?.retryTimer; i++) {
        await new Promise<void>((resolve) => setImmediate(resolve));
      }
      assert.ok(manager.getServer("srv")?.retryTimer, "expected server to enter retry backoff");
      assert.equal(stoppedCalls, 1, "pass-0 tools must be deactivated before retry backoff");
      assert.equal(bridge.isServerActive("srv"), false, "bridge must not stay active during retry backoff");
      assert.deepEqual(mockPi.getActiveTools(), [], "no pass-0 tools may remain active during retry backoff");

      // Advance retry timer and verify attempt 2 reconciles as a clean initial connect.
      t.mock.timers.tick(1000);
      await startPromise;
      assert.equal(attempts, 2);
      assert.equal(listCalls, 3);
      assert.equal(manager.getServer("srv")?.state, "ready");
      assert.equal(bridge.isServerActive("srv"), true);
      assert.deepEqual(mockPi.getActiveTools(), ["mcp_srv_pass0_stale", "mcp_srv_retry_fresh"]);
    } finally {
      await manager.shutdownAll();
    }
  });

  it("does not double-fire onServerStopped when stopServer() interrupts a coalesced startup pass (#345)", async (t) => {
    const settings = { toolPrefix: "mcp", requestTimeoutMs: 5000, maxRetries: 0 };
    const manager = new ServerManager({
      settings,
      mcpServers: {
        srv: {
          transport: "streamable-http",
          url: "http://127.0.0.1:1/mcp",
          args: [],
          lifecycle: "lazy",
        },
      },
    });
    const mockPi = makeMockPi();
    const bridge = new ToolBridge(settings, mockPi);
    let stoppedCalls = 0;
    manager.setServerStoppedCallback((name) => {
      stoppedCalls++;
      bridge.deactivateServer(name);
    });
    manager.setToolRefreshCallback(async (name, client, options) => {
      await bridge.refreshTools(
        name,
        client,
        () => {
          const current = manager.getServer(name);
          return current?.client === client && current.state !== "stopped";
        },
        options,
      );
    });

    let listCalls = 0;
    let pass1Started!: () => void;
    const pass1InFlight = new Promise<void>((resolve) => { pass1Started = resolve; });
    t.mock.method(manager, "createTransport", () => {
      const { transport } = createInMemoryMcpTransport((_params, { reply, notifyToolsChanged }) => {
        listCalls++;
        if (listCalls === 1) {
          queueMicrotask(() => {
            notifyToolsChanged();
            reply({ tools: [{ name: "pass0_tool", inputSchema: { type: "object" } }] });
          });
          return;
        }
        // Stall pass 1 so stopServer() interrupts it while in flight.
        pass1Started();
      });
      return transport;
    });

    try {
      const startPromise = manager.startServer("srv", process.cwd());
      await pass1InFlight;
      await manager.stopServer("srv");
      await assert.rejects(() => startPromise, (err: unknown) => err instanceof AuthCancelledError);
      assert.equal(stoppedCalls, 1, "onServerStopped must fire once on explicit stopServer");
      assert.equal(bridge.isServerActive("srv"), false);
      assert.deepEqual(mockPi.getActiveTools(), []);
    } finally {
      await manager.shutdownAll();
    }
  });

  it("coalesces notifications/tools/list_changed arriving right after initialize without an extra tools/list pass (#345)", async (t) => {
    const settings = { toolPrefix: "mcp", requestTimeoutMs: 5000, maxRetries: 0 };
    const manager = new ServerManager({
      settings,
      mcpServers: {
        srv: {
          transport: "streamable-http",
          url: "http://127.0.0.1:1/mcp",
          args: [],
          lifecycle: "lazy",
        },
      },
    });
    const mockPi = makeMockPi();
    const bridge = new ToolBridge(settings, mockPi);
    manager.setToolRefreshCallback(async (name, client, options) => {
      await bridge.refreshTools(
        name,
        client,
        () => {
          const current = manager.getServer(name);
          return current?.client === client && current.state !== "stopped";
        },
        options,
      );
    });

    let listCalls = 0;
    t.mock.method(manager, "createTransport", () => {
      const created = createInMemoryMcpTransport((_params, { reply }) => {
        listCalls++;
        queueMicrotask(() => {
          reply({ tools: [{ name: "post_init_tool", inputSchema: { type: "object" } }] });
        });
      });
      const origSend = created.transport.send.bind(created.transport);
      created.transport.send = async (message) => {
        await origSend(message);
        const msg = message as { method?: string };
        if (msg.method === "notifications/initialized") {
          // Server notifies immediately after handshake, before pass 0 sends tools/list.
          created.notifyToolsChanged();
        }
      };
      return created.transport;
    });

    try {
      await manager.startServer("srv", process.cwd());
      assert.equal(manager.getServer("srv")?.state, "ready");
      assert.equal(listCalls, 1, "pass 0 clears pre-discovery pendingToolRefresh before fetching");
      assert.deepEqual(mockPi.getActiveTools(), ["mcp_srv_post_init_tool"]);
    } finally {
      await manager.shutdownAll();
    }
  });
});

describe("stdio stdout parse errors (#349)", () => {
  interface FakeStdioTransport {
    onerror: ((err: unknown) => void) | undefined;
    onclose: (() => void) | undefined;
    onmessage: ((msg: unknown) => void) | undefined;
    start(): Promise<void>;
    send(msg: { id?: string | number; method?: string; params?: { protocolVersion?: string } }): Promise<void>;
    close(): Promise<void>;
  }

  function createFakeStdioTransport(options: {
    serverName: string;
    handshakeErrors?: unknown[];
    failAfterErrors?: Error | "close";
  }): FakeStdioTransport {
    let emitted = false;
    return {
      onerror: undefined,
      onclose: undefined,
      onmessage: undefined,
      async start() {},
      async send(msg) {
        if (msg.id === undefined || msg.method === undefined) return;
        if (!emitted && options.handshakeErrors) {
          emitted = true;
          for (const err of options.handshakeErrors) {
            this.onerror?.(err);
          }
        }
        if (options.failAfterErrors === "close") {
          queueMicrotask(() => this.onclose?.());
          return;
        }
        if (options.failAfterErrors) {
          throw options.failAfterErrors;
        }
        const result =
          msg.method === "initialize"
            ? {
                protocolVersion: msg.params?.protocolVersion,
                capabilities: {},
                serverInfo: { name: options.serverName, version: "1.0.0" },
              }
            : msg.method === "tools/list"
              ? { tools: [] }
              : {};
        queueMicrotask(() => this.onmessage?.({ jsonrpc: "2.0", id: msg.id, result }));
      },
      async close() {
        this.onclose?.();
      },
    };
  }

  async function connectWithHandshakeErrors(t: TestContext, errors: unknown[]): Promise<string[]> {
    const manager = new ServerManager({
      settings: { toolPrefix: "mcp", requestTimeoutMs: 5000, maxRetries: 0 },
      mcpServers: {
        "noisy-srv": { command: "unused-noisy-srv-349", args: [], transport: "stdio", lifecycle: "lazy" },
      },
    });
    t.mock.method(manager, "createTransport", () =>
      createFakeStdioTransport({ serverName: "noisy-srv", handshakeErrors: errors }) as unknown as Transport,
    );
    try {
      await manager.startServer("noisy-srv", process.cwd());
      return manager.getServer("noisy-srv")?.stderrLog ?? [];
    } finally {
      await manager.shutdownAll();
    }
  }

  it("records a pre-ready non-JSON stdout banner in stderrLog while still reaching ready", async (t) => {
    const manager = new ServerManager({
      settings: { toolPrefix: "mcp", requestTimeoutMs: 5000, maxRetries: 0 },
      mcpServers: {
        "banner-srv": {
          command: "unused-banner-srv-349",
          args: [],
          transport: "stdio",
          lifecycle: "lazy",
        },
      },
    });

    t.mock.method(manager, "createTransport", () =>
      createFakeStdioTransport({
        serverName: "banner-srv",
        handshakeErrors: [
          new SyntaxError('Unexpected token \'d\', "[dotenv@17.0.0] injecting env" is not valid JSON'),
        ],
      }) as unknown as Transport,
    );

    try {
      await manager.startServer("banner-srv", process.cwd());
      const srv = manager.getServer("banner-srv");
      assert.equal(srv?.state, "ready");
      assert.match(
        srv?.stderrLog.join("\n") ?? "",
        /\[stdout\] Non-JSON-RPC output: Unexpected token 'd', "\[dotenv@17\.0\.0\] injecting env"/,
      );
    } finally {
      await manager.shutdownAll();
    }
  });

  it("records post-ready stdout parse errors (including messages mentioning 'unknown token') without triggering recovery", async (t) => {
    const manager = new ServerManager({
      settings: { toolPrefix: "mcp", requestTimeoutMs: 5000, maxRetries: 0 },
      mcpServers: {
        "ready-srv": { command: "unused-ready-srv-349", args: [], transport: "stdio", lifecycle: "lazy" },
      },
    });
    let transport!: FakeStdioTransport;
    let createCount = 0;
    t.mock.method(manager, "createTransport", () => {
      createCount++;
      transport = createFakeStdioTransport({ serverName: "ready-srv" });
      return transport as unknown as Transport;
    });

    try {
      await manager.startServer("ready-srv", process.cwd());
      const srv = manager.getServer("ready-srv");
      assert.equal(srv?.state, "ready");
      const initialClient = srv?.client;

      transport.onerror?.(new SyntaxError('Unexpected token \'l\', "late debug line" is not valid JSON'));
      transport.onerror?.(
        new SyntaxError('Unexpected token \'E\', "Error: unknown token in config" is not valid JSON'),
      );
      await new Promise((resolve) => setImmediate(resolve));

      assert.equal(srv?.state, "ready");
      assert.equal(srv?.client, initialClient, "must not tear down or replace the live client");
      assert.equal(createCount, 1, "must not trigger background _recover()");
      const joined = srv?.stderrLog.join("\n") ?? "";
      assert.match(joined, /\[stdout\] Non-JSON-RPC output: .*late debug line/);
      assert.match(joined, /\[stdout\] Non-JSON-RPC output: .*unknown token in config/);
    } finally {
      await manager.shutdownAll();
    }
  });

  it("sanitizes ANSI/C1 control sequences and redacts secrets in both stderrLog and DebugLog without TUI toasts", async (t) => {
    const { mkdtemp, rm, readFile } = await import("node:fs/promises");
    const { tmpdir } = await import("node:os");
    const { DebugLog, getDebugLog, setDebugLog, setDiagnosticUi } = await import("../src/debug-log.js");

    const dir = await mkdtemp(join(tmpdir(), "pi-mcp-stdout-349-"));
    const prevLog = getDebugLog();
    const debugLog = new DebugLog(dir);
    const notifications: Array<{ message: string; level: string }> = [];
    setDebugLog(debugLog);
    setDiagnosticUi(
      {
        notify(message, level) {
          notifications.push({ message, level });
        },
      },
      true,
    );

    const sampleApiKey = "s3cr3t-VALUE";
    const sampleBearer = "tok-SECRET-value";

    try {
      const log = await connectWithHandshakeErrors(t, [
        new SyntaxError(
          `Unexpected token '\x1b[31mA\x1b[0m\u009b2J', "api_key=${sampleApiKey} Bearer ${sampleBearer}" is not valid JSON`,
        ),
      ]);
      await debugLog.flush();

      const joinedStderr = log.join("\n");
      assert.match(joinedStderr, /\[stdout\] Non-JSON-RPC output: Unexpected token 'A'/);
      assert.doesNotMatch(joinedStderr, /\u001b|\u009b/);
      assert.ok(!joinedStderr.includes(sampleApiKey), "api_key secret must be redacted in stderrLog");
      assert.ok(!joinedStderr.includes(sampleBearer), "Bearer token must be redacted in stderrLog");
      assert.match(joinedStderr, /\[REDACTED\]/);

      const rawLogFile = await readFile(debugLog.filePath, "utf8");
      const entries = rawLogFile
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line) as Record<string, unknown>);
      const stdoutEntry = entries.find((entry) => entry["event"] === "server.stdout_parse_error");
      assert.ok(stdoutEntry, "DebugLog must contain a server.stdout_parse_error entry");
      assert.equal(stdoutEntry["level"], "warn");
      assert.equal(stdoutEntry["server"], "noisy-srv");
      assert.equal(stdoutEntry["transport"], "stdio");
      const debugMsg = String(stdoutEntry["message"] ?? "");
      assert.match(debugMsg, /\[stdout\] Non-JSON-RPC output: Unexpected token 'A'/);
      assert.doesNotMatch(debugMsg, /\u001b|\u009b/);
      assert.ok(!rawLogFile.includes(sampleApiKey), "api_key secret must be redacted in DebugLog");
      assert.ok(!rawLogFile.includes(sampleBearer), "Bearer token must be redacted in DebugLog");

      assert.deepEqual(
        notifications.filter((n) => n.message.includes("stdout") || n.message.includes("Non-JSON-RPC")),
        [],
        "stdout parse errors must not toast in the TUI",
      );
    } finally {
      setDiagnosticUi(null, false);
      setDebugLog(prevLog);
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("summarizes a real SDK ZodError for valid non-JSON-RPC JSON concisely", async (t) => {
    const { deserializeMessage } = await import("@modelcontextprotocol/sdk/shared/stdio.js");
    let sdkZodError: unknown;
    try {
      deserializeMessage('{"hello":"world"}');
    } catch (err) {
      sdkZodError = err;
    }

    const log = await connectWithHandshakeErrors(t, [sdkZodError]);
    assert.deepEqual(log, [
      "[stdout] Non-JSON-RPC output: Invalid JSON-RPC message (valid JSON, not a JSON-RPC 2.0 frame)",
    ]);
  });

  it("caps recorded stdout parse errors per connection with one suppression line and resets on reconnect", async (t) => {
    const manager = new ServerManager({
      settings: { toolPrefix: "mcp", requestTimeoutMs: 5000, maxRetries: 0 },
      mcpServers: {
        "cap-srv": { command: "unused-cap-srv-349", args: [], transport: "stdio", lifecycle: "lazy" },
      },
    });
    const transports: FakeStdioTransport[] = [];
    t.mock.method(manager, "createTransport", () => {
      const transport = createFakeStdioTransport({ serverName: "cap-srv" });
      transports.push(transport);
      return transport as unknown as Transport;
    });

    try {
      await manager.startServer("cap-srv", process.cwd());
      const srv = manager.getServer("cap-srv")!;
      srv.stderrLog.push("real stderr line before flood");

      for (let i = 0; i < 30; i++) {
        transports[0]!.onerror?.(new SyntaxError(`Unexpected token '${i}' in JSON`));
      }

      const stdoutLines = srv.stderrLog.filter((line) => line.startsWith("[stdout]"));
      assert.equal(stdoutLines.length, 21, "must record 20 errors plus 1 suppression notice");
      assert.equal(
        stdoutLines[20],
        "[stdout] Additional non-JSON-RPC stdout output suppressed (limit 20 reached)",
      );
      assert.equal(srv.stderrLog[0], "real stderr line before flood");

      // Reconnecting resets the per-connection counter so new stdout parse errors are recorded again.
      await manager.stopServer("cap-srv");
      await manager.startServer("cap-srv", process.cwd());
      transports[1]!.onerror?.(new SyntaxError('Unexpected token \'r\', "after reconnect" is not valid JSON'));

      const afterReconnect = srv.stderrLog.filter((line) => line.includes("after reconnect"));
      assert.equal(afterReconnect.length, 1, "per-connection cap must reset on reconnect");
    } finally {
      await manager.shutdownAll();
    }
  });

  it("ignores stdout parse errors from an aborted or superseded client", async (t) => {
    const manager = new ServerManager({
      settings: { toolPrefix: "mcp", requestTimeoutMs: 5000, maxRetries: 0 },
      mcpServers: {
        "stale-srv": { command: "unused-stale-srv-349", args: [], transport: "stdio", lifecycle: "lazy" },
      },
    });
    let firstTransport!: FakeStdioTransport;
    let call = 0;
    t.mock.method(manager, "createTransport", () => {
      call++;
      if (call === 1) {
        // Never resolves initialize so stopServer() aborts the pre-ready attempt mid-handshake.
        firstTransport = {
          onerror: undefined,
          onclose: undefined,
          onmessage: undefined,
          async start() {},
          async send() {},
          async close() {},
        };
        return firstTransport as unknown as Transport;
      }
      return createFakeStdioTransport({ serverName: "stale-srv" }) as unknown as Transport;
    });

    try {
      const pending = assert.rejects(
        () => manager.startServer("stale-srv", process.cwd()),
        /cancelled/i,
      );
      await new Promise((resolve) => setImmediate(resolve));
      await manager.stopServer("stale-srv");
      await pending;

      // Emitting on the aborted first transport must not record anything.
      firstTransport.onerror?.(new SyntaxError('Unexpected token \'s\', "stale after abort" is not valid JSON'));
      assert.deepEqual(manager.getServer("stale-srv")?.stderrLog, []);

      // Even after a fresh connection becomes ready, the superseded first transport stays silent.
      await manager.startServer("stale-srv", process.cwd());
      firstTransport.onerror?.(new SyntaxError('Unexpected token \'s\', "stale after replace" is not valid JSON'));
      assert.deepEqual(manager.getServer("stale-srv")?.stderrLog, []);
    } finally {
      await manager.shutdownAll();
    }
  });

  it("preserves recorded [stdout] parse errors in stderrLog when initial connect fails after stdout output", async (t) => {
    const manager = new ServerManager({
      settings: { toolPrefix: "mcp", requestTimeoutMs: 5000, maxRetries: 0 },
      mcpServers: {
        "crash-srv": { command: "unused-crash-srv-349", args: [], transport: "stdio", lifecycle: "lazy" },
      },
    });
    t.mock.method(manager, "createTransport", () =>
      createFakeStdioTransport({
        serverName: "crash-srv",
        handshakeErrors: [
          new SyntaxError('Unexpected token \'E\', "Error: DATABASE_URL is required" is not valid JSON'),
        ],
        failAfterErrors: "close",
      }) as unknown as Transport,
    );

    try {
      await assert.rejects(() => manager.startServer("crash-srv", process.cwd()));
      const srv = manager.getServer("crash-srv");
      assert.equal(srv?.state, "stopped");
      assert.match(
        manager.getServerLogs("crash-srv"),
        /\[stdout\] Non-JSON-RPC output: Unexpected token 'E', "Error: DATABASE_URL is required"/,
      );
    } finally {
      await manager.shutdownAll();
    }
  });

  it("does not label non-parse stdio errors (spawn, EPIPE) or notification-handler errors as stdout output", async (t) => {
    const log = await connectWithHandshakeErrors(t, [
      new Error("write EPIPE"),
      Object.assign(new Error("spawn missing ENOENT"), { code: "ENOENT" }),
      new SyntaxError("Uncaught error in notification handler: bad params"),
    ]);
    assert.deepEqual(log, []);
  });

  it("captures sanitized and redacted stdout output from a real stdio child process that prints non-JSON then exits", async () => {
    const manager = new ServerManager({
      settings: { toolPrefix: "mcp", requestTimeoutMs: 5000, maxRetries: 0 },
      mcpServers: {
        "real-crash": {
          command: process.execPath,
          args: [
            "-e",
            [
              'process.stdout.write("\\x1b[31mError\\x1b[0m\\n");',
              'process.stdout.write("api_key=s3cr3t-VALUE\\n");',
              'process.stdout.write(\'{"not":"jsonrpc"}\\n\');',
              "setTimeout(() => process.exit(1), 50);",
            ].join(" "),
          ],
          transport: "stdio",
          lifecycle: "lazy",
        },
      },
    });

    try {
      await assert.rejects(() => manager.startServer("real-crash", process.cwd()));
      const logs = manager.getServerLogs("real-crash");
      assert.match(logs, /\[stdout\] Non-JSON-RPC output: Unexpected token.*Error/);
      assert.match(logs, /\[stdout\] Non-JSON-RPC output: Unexpected token.*api_key=\[REDACTED\]/);
      assert.match(
        logs,
        /\[stdout\] Non-JSON-RPC output: Invalid JSON-RPC message \(valid JSON, not a JSON-RPC 2\.0 frame\)/,
      );
      assert.doesNotMatch(logs, /\u001b/);
      assert.ok(!logs.includes("s3cr3t-VALUE"), "secret printed to stdout must be redacted");
    } finally {
      await manager.shutdownAll();
    }
  });

  it("preserves recorded [stdout] parse error when a non-newline banner corrupts the initialize frame and connect times out", async () => {
    const manager = new ServerManager({
      settings: { toolPrefix: "mcp", requestTimeoutMs: 1200, maxRetries: 0 },
      mcpServers: {
        "banner-timeout": {
          command: process.execPath,
          args: [
            "-e",
            [
              'process.stdout.write("Starting MCP server...");',
              'process.stdin.once("data", () => {',
              '  process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: 0, result: {} }) + "\\n");',
              "});",
              "setInterval(() => {}, 1000);",
            ].join(" "),
          ],
          transport: "stdio",
          lifecycle: "lazy",
        },
      },
    });

    try {
      await assert.rejects(
        () => manager.startServer("banner-timeout", process.cwd()),
        /timed out/i,
      );
      const srv = manager.getServer("banner-timeout");
      assert.equal(srv?.state, "stopped");
      assert.match(
        manager.getServerLogs("banner-timeout"),
        /\[stdout\] Non-JSON-RPC output: Unexpected token.*Starting M/,
      );
    } finally {
      await manager.shutdownAll();
    }
  });
});
