import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import extension from "../src/index.js";
import { McpOAuthProvider, getAuthStatus } from "../src/oauth-provider.js";
import { createMockExtension, createMockContext } from "./helpers/mock-extension.js";

const MOCK_SERVER_PATH = join(dirname(fileURLToPath(import.meta.url)), "mock-server.ts");
const TSX_ESM_LOADER = import.meta.resolve("tsx/esm");

async function captureStderr(run: () => Promise<void>): Promise<string[]> {
  const stderrLines: string[] = [];
  const originalError = console.error;
  console.error = (...args: unknown[]) => {
    stderrLines.push(args.map(String).join(" "));
  };
  try {
    await run();
  } finally {
    console.error = originalError;
  }
  return stderrLines;
}

describe("headless slash-command stderr output (#351)", () => {
  it("writes multi-line /mcp, /mcp <name>, /mcp:start, /mcp:stop, and /mcp:resources output to stderr when no UI is active", async () => {
    const dir = await mkdtemp(join(tmpdir(), "pi-mcp-headless-cmd-"));
    const mockExt = createMockExtension();
    const notified: string[] = [];
    const ctx = createMockContext({
      cwd: dir,
      hasUI: false,
      ui: { notify: (message: string) => notified.push(message) },
    });

    try {
      await mkdir(join(dir, ".pi"));
      await writeFile(
        join(dir, ".pi", "mcp.json"),
        JSON.stringify({
          settings: { maxRetries: 0 },
          mcpServers: {
            mock: {
              command: "node",
              args: ["--import", TSX_ESM_LOADER, MOCK_SERVER_PATH],
              lifecycle: "lazy",
            },
          },
        }),
      );
      await extension(mockExt.api, {
        bootstrapCwd: dir,
        globalConfigPath: join(dir, "no-global.json"),
        authStorageDir: join(dir, "auth"),
      });
      await mockExt.events.get("session_start")({}, ctx);

      const stderrLines = await captureStderr(async () => {
        await mockExt.commands.get("mcp").handler("", ctx);
        await mockExt.commands.get("mcp:start").handler("", ctx);
        await mockExt.commands.get("mcp:start").handler("mock", ctx);
        await mockExt.commands.get("mcp").handler("mock", ctx);
        await mockExt.commands.get("mcp:resources").handler("", ctx);
        await mockExt.commands.get("mcp:resources").handler("mock", ctx);
        await mockExt.commands.get("mcp:stop").handler("mock", ctx);
      });

      assert.equal(stderrLines.length, notified.length);
      assert.deepEqual(stderrLines, notified);
      assert.match(stderrLines[0] ?? "", /^MCP: 0\/1 servers ready\n {2}✗ mock \(stopped\)$/);
      assert.equal(stderrLines[1], "Usage: /mcp:start <server-name>");
      assert.equal(stderrLines[2], "pi-mcp: Started mock");
      assert.match(stderrLines[3] ?? "", /^Server: mock\nState: {2}ready\n/m);
      assert.match(stderrLines[4] ?? "", /^pi-mcp: MCP resources\n {2}mock — 4 resource\(s\), 1 template\(s\)$/);
      assert.match(stderrLines[5] ?? "", /^pi-mcp: mock — 4 resource\(s\), 1 template\(s\)\n {2}mock:\/\//);
      assert.equal(stderrLines[6], "pi-mcp: Stopped mock");
    } finally {
      await mockExt.events.get("session_shutdown")?.({}, ctx);
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("reports interactive requirement on stderr for headless /mcp:auth and /mcp:auth --reset without wiping stored credentials", async () => {
    const dir = await mkdtemp(join(tmpdir(), "pi-mcp-headless-auth-"));
    const authDir = join(dir, "auth");
    const mockExt = createMockExtension();
    const notifications: Array<{ message: string; level?: string }> = [];
    const ctx = createMockContext({
      cwd: dir,
      hasUI: false,
      ui: {
        notify: (message: string, level?: string) => {
          notifications.push(level ? { message, level } : { message });
        },
      },
    });

    try {
      await mkdir(join(dir, ".pi"));
      await writeFile(
        join(dir, ".pi", "mcp.json"),
        JSON.stringify({
          settings: { maxRetries: 0 },
          mcpServers: {
            oauthSrv: {
              transport: "streamable-http",
              url: "https://example.invalid/mcp",
              auth: { type: "oauth", clientId: "local-client" },
              lifecycle: "lazy",
            },
          },
        }),
      );
      const provider = new McpOAuthProvider({
        serverName: "oauthSrv",
        authConfig: { clientId: "local-client" },
        storageDir: authDir,
      });
      await provider.saveTokens({ access_token: "stored-token", token_type: "Bearer" });

      await extension(mockExt.api, {
        bootstrapCwd: dir,
        globalConfigPath: join(dir, "no-global.json"),
        authStorageDir: authDir,
      });
      await mockExt.events.get("session_start")({}, ctx);

      const stderrLines = await captureStderr(async () => {
        await mockExt.commands.get("mcp:auth").handler("", ctx);
        await mockExt.commands.get("mcp:auth").handler("oauthSrv", ctx);
        await mockExt.commands.get("mcp:auth").handler("oauthSrv --reset", ctx);
      });

      assert.deepEqual(stderrLines, [
        "Usage: /mcp:auth <name> [--reset]",
        "pi-mcp: MCP authorization requires an interactive Pi session.",
        "pi-mcp: MCP authorization requires an interactive Pi session.",
      ]);
      assert.deepEqual(
        notifications.map((entry) => entry.message),
        stderrLines,
      );
      assert.equal(notifications[1]?.level, "error");
      assert.equal(notifications[2]?.level, "error");
      assert.equal((await getAuthStatus("oauthSrv", authDir))?.hasTokens, true);
    } finally {
      await mockExt.events.get("session_shutdown")?.({}, ctx);
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("sanitizes ANSI escape sequences from user arguments and server names on stderr", async () => {
    const dir = await mkdtemp(join(tmpdir(), "pi-mcp-headless-ansi-"));
    const mockExt = createMockExtension();
    const notified: string[] = [];
    const ctx = createMockContext({
      cwd: dir,
      hasUI: false,
      ui: { notify: (message: string) => notified.push(message) },
    });

    try {
      await mkdir(join(dir, ".pi"));
      await writeFile(
        join(dir, ".pi", "mcp.json"),
        JSON.stringify({
          settings: { maxRetries: 0 },
          mcpServers: {
            "srv\x1b[31m-bad\x1b[0m": {
              command: "node",
              args: ["--import", TSX_ESM_LOADER, MOCK_SERVER_PATH],
              lifecycle: "lazy",
            },
          },
        }),
      );
      await extension(mockExt.api, {
        bootstrapCwd: dir,
        globalConfigPath: join(dir, "no-global.json"),
        authStorageDir: join(dir, "auth"),
      });
      await mockExt.events.get("session_start")({}, ctx);

      const stderrLines = await captureStderr(async () => {
        await mockExt.commands.get("mcp").handler("", ctx);
        await mockExt.commands.get("mcp").handler("bad\x1b[31m-arg\x1b[0m", ctx);
        await mockExt.commands.get("mcp:start").handler("bad\x1b]0;pwn\x07", ctx);
        await mockExt.commands.get("mcp:stop").handler("bad\x1b[1m", ctx);
        await mockExt.commands.get("mcp:auth").handler("bad\x1b[31m", ctx);
      });

      assert.deepEqual(stderrLines, notified);
      for (const line of stderrLines) {
        assert.doesNotMatch(line, /\x1b|\x07/, `escape sequence leaked into output: ${JSON.stringify(line)}`);
      }
      assert.match(stderrLines[0] ?? "", /srv-bad \(stopped\)/);
      assert.equal(stderrLines[1], 'pi-mcp: No server named "bad-arg"');
      assert.equal(stderrLines[2], 'pi-mcp: No server named "bad"');
      assert.equal(stderrLines[3], 'pi-mcp: No server named "bad"');
      assert.equal(stderrLines[4], "No OAuth server named bad");
    } finally {
      await mockExt.events.get("session_shutdown")?.({}, ctx);
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("never writes slash-command output to stderr when a UI is active", async () => {
    const dir = await mkdtemp(join(tmpdir(), "pi-mcp-interactive-cmd-"));
    const mockExt = createMockExtension();
    const notified: string[] = [];
    const ctx = createMockContext({
      cwd: dir,
      hasUI: true,
      ui: { notify: (message: string) => notified.push(message) },
    });

    try {
      await extension(mockExt.api, {
        bootstrapCwd: dir,
        globalConfigPath: join(dir, "no-global.json"),
        authStorageDir: join(dir, "auth"),
      });
      await mockExt.events.get("session_start")({}, ctx);

      const stderrLines = await captureStderr(async () => {
        await mockExt.commands.get("mcp").handler("", ctx);
        await mockExt.commands.get("mcp:start").handler("", ctx);
        await mockExt.commands.get("mcp:stop").handler("", ctx);
        await mockExt.commands.get("mcp:auth").handler("", ctx);
        await mockExt.commands.get("mcp:resources").handler("", ctx);
      });

      assert.deepEqual(stderrLines, [], "stderr must stay clean while a UI is active");
      assert.equal(notified.length, 5);
    } finally {
      await mockExt.events.get("session_shutdown")?.({}, ctx);
      await rm(dir, { recursive: true, force: true });
    }
  });
});
