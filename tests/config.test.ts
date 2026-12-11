/**
 * Unit tests for src/config.ts
 * Uses Node.js built-in test runner (node --test).
 */

import { after, before, describe, it } from "node:test";
import assert from "node:assert/strict";
import { tmpdir } from "node:os";
import { mkdir, writeFile, rm } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import {
  agentDir,
  loadConfig as loadConfigFile,
  loadConfigWithOrigins,
  loadSessionConfigWithOrigins,
  parseRegisteredServerConfig,
  resolveAgentEnvDir,
} from "../src/config.js";
import { stripJsonComments } from "../src/jsonc.js";
import { McpError } from "../src/errors.js";

// ── Helpers ─

const loadConfig = (dir: string, options?: { includeProjectConfig?: boolean }) =>
  loadConfigFile(dir, join(dir, "isolated-global-mcp.json"), options);

async function withTempDir(
  fn: (dir: string) => Promise<void>,
): Promise<void> {
  const dir = join(tmpdir(), `pi-mcp-test-${Date.now()}-${Math.random().toString(36).slice(2)}`);
  await mkdir(dir, { recursive: true });
  try {
    await fn(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

async function writeMcpJson(dir: string, content: unknown): Promise<void> {
  const piDir = join(dir, ".pi");
  await mkdir(piDir, { recursive: true });
  await writeFile(join(piDir, "mcp.json"), JSON.stringify(content));
}

// ── Tests ─────────────────────────────────────────────────────────────────────

describe("loadConfig", () => {
  // Every test below points the global config at an EMPTY agent dir, so the developer's real
  // ~/.pi/agent/mcp.json cannot leak into the expectations (it did: two tests failed on any
  // machine that had a global config).
  let prevAgentDir: string | undefined;
  let isolatedAgentDir: string;
  before(async () => {
    isolatedAgentDir = join(tmpdir(), `pi-mcp-test-agent-${Date.now()}-${Math.random().toString(36).slice(2)}`);
    await mkdir(isolatedAgentDir, { recursive: true });
    prevAgentDir = process.env.PI_CODING_AGENT_DIR;
    process.env.PI_CODING_AGENT_DIR = isolatedAgentDir;
  });
  after(async () => {
    if (prevAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = prevAgentDir;
    await rm(isolatedAgentDir, { recursive: true, force: true });
  });

  it("returns empty config when no files exist", async () => {
    await withTempDir(async (dir) => {
      const cfg = await loadConfig(dir);
      assert.deepEqual(cfg.mcpServers, {});
      assert.equal(cfg.settings.toolPrefix, "mcp");
      assert.equal(cfg.settings.requestTimeoutMs, 30000);
      assert.equal(cfg.settings.maxRetries, 5);
    });
  });

  it("loads and validates a valid stdio server config", async () => {
    await withTempDir(async (dir) => {
      await writeMcpJson(dir, {
        mcpServers: {
          filesystem: {
            command: "npx",
            args: ["-y", "@modelcontextprotocol/server-filesystem", "/tmp"],
            transport: "stdio",
            lifecycle: "eager",
          },
        },
      });
      const cfg = await loadConfig(dir);
      assert.equal(Object.keys(cfg.mcpServers).length, 1);
      const server = cfg.mcpServers["filesystem"];
      assert.ok(server);
      assert.equal(server.command, "npx");
      assert.equal(server.transport, "stdio");
      assert.equal(server.lifecycle, "eager");
    });
  });

  it("loads and validates a streamable-http server config", async () => {
    await withTempDir(async (dir) => {
      await writeMcpJson(dir, {
        mcpServers: {
          supabase: {
            transport: "streamable-http",
            url: "https://mcp.supabase.com/mcp",
            lifecycle: "eager",
          },
        },
      });
      const cfg = await loadConfig(dir);
      const server = cfg.mcpServers["supabase"];
      assert.ok(server);
      assert.equal(server.transport, "streamable-http");
      assert.equal(server.url, "https://mcp.supabase.com/mcp");
    });
  });

  it("loads and validates a legacy sse server config", async () => {
    await withTempDir(async (dir) => {
      await writeMcpJson(dir, {
        mcpServers: {
          legacy: {
            transport: "sse",
            url: "https://legacy-server.example.com/sse",
          },
        },
      });
      const cfg = await loadConfig(dir);
      const server = cfg.mcpServers["legacy"];
      assert.ok(server);
      assert.equal(server.transport, "sse");
    });
  });

  it("throws McpError for stdio server missing command", async () => {
    await withTempDir(async (dir) => {
      await writeMcpJson(dir, {
        mcpServers: {
          bad: {
            transport: "stdio",
            // command is missing
          },
        },
      });
      await assert.rejects(
        () => loadConfig(dir),
        (err: unknown) => {
          assert.ok(err instanceof McpError);
          assert.equal(err.code, "config");
          assert.ok(err.message.includes('"command" is required'));
          return true;
        },
      );
    });
  });

  it("throws McpError for streamable-http server missing url", async () => {
    await withTempDir(async (dir) => {
      await writeMcpJson(dir, {
        mcpServers: {
          bad: {
            command: "should-be-ignored",
            transport: "streamable-http",
            // url is missing
          },
        },
      });
      await assert.rejects(
        () => loadConfig(dir),
        (err: unknown) => {
          assert.ok(err instanceof McpError);
          assert.equal(err.code, "config");
          assert.ok(err.message.includes('"url" is required'));
          return true;
        },
      );
    });
  });

  it("throws McpError for invalid JSON", async () => {
    await withTempDir(async (dir) => {
      const piDir = join(dir, ".pi");
      await mkdir(piDir, { recursive: true });
      await writeFile(join(piDir, "mcp.json"), "{ invalid json");
      await assert.rejects(() => loadConfig(dir));
    });
  });

  it("applies default values for optional fields", async () => {
    await withTempDir(async (dir) => {
      await writeMcpJson(dir, {
        mcpServers: {
          minimal: { command: "my-server" },
        },
      });
      const cfg = await loadConfig(dir);
      const server = cfg.mcpServers["minimal"];
      assert.ok(server);
      assert.deepEqual(server.args, []);
      assert.equal(server.transport, "stdio");
      assert.equal(server.lifecycle, "lazy");
    });
  });

  it("project config overrides global server entries", async () => {
    // This tests the shallow merge: project server completely replaces global
    await withTempDir(async (dir) => {
      await writeFile(join(dir, "isolated-global-mcp.json"), JSON.stringify({
        settings: { requestTimeoutMs: 1000 },
        mcpServers: { myserver: { command: "global-version" }, other: { command: "global-only" } },
      }));
      await writeMcpJson(dir, {
        settings: { requestTimeoutMs: 60000 },
        mcpServers: {
          myserver: {
            command: "project-version",
            args: ["--project-flag"],
          },
        },
      });
      const cfg = await loadConfig(dir);
      assert.equal(cfg.settings.requestTimeoutMs, 60000);
      assert.equal(cfg.mcpServers["other"]?.command, "global-only");
      const server = cfg.mcpServers["myserver"];
      assert.ok(server);
      assert.equal(server.command, "project-version");
    });
  });

  it("rejects invalid toolPrefix", async () => {
    await withTempDir(async (dir) => {
      await writeMcpJson(dir, {
        settings: { toolPrefix: "my-prefix" }, // hyphens not allowed
        mcpServers: {},
      });
      await assert.rejects(
        () => loadConfig(dir),
        (err: unknown) => {
          assert.ok(err instanceof McpError);
          assert.ok(err.message.includes("toolPrefix"));
          return true;
        },
      );
    });
  });

  it("loads server config with static headers", async () => {
    await withTempDir(async (dir) => {
      await writeMcpJson(dir, {
        mcpServers: {
          api: {
            transport: "streamable-http",
            url: "https://api.example.com/mcp",
            headers: {
              "Authorization": "Bearer my-api-key",
              "X-Custom": "value",
            },
          },
        },
      });
      const cfg = await loadConfig(dir);
      const server = cfg.mcpServers["api"]!;
      assert.ok(server);
      assert.equal(server.headers?.["Authorization"], "Bearer my-api-key");
      assert.equal(server.headers?.["X-Custom"], "value");
    });
  });

  it("loads server config with OAuth auth", async () => {
    await withTempDir(async (dir) => {
      await writeMcpJson(dir, {
        mcpServers: {
          deepsource: {
            transport: "streamable-http",
            url: "https://mcp.deepsource.com/mcp",
            auth: {
              type: "oauth",
            },
          },
        },
      });
      const cfg = await loadConfig(dir);
      const server = cfg.mcpServers["deepsource"]!;
      assert.ok(server);
      assert.ok(server.auth);
      assert.equal(server.auth.type, "oauth");
    });
  });

  it("loads server config with OAuth auth and static credentials", async () => {
    await withTempDir(async (dir) => {
      await writeMcpJson(dir, {
        mcpServers: {
          custom: {
            transport: "streamable-http",
            url: "https://custom.example.com/mcp",
            auth: {
              type: "oauth",
              clientId: "my-client-id",
              clientSecret: "my-client-secret",
              redirectUrl: "http://localhost:8080/callback",
              scope: "read write",
            },
          },
        },
      });
      const cfg = await loadConfig(dir);
      const server = cfg.mcpServers["custom"]!;
      assert.ok(server.auth);
      assert.equal(server.auth.clientId, "my-client-id");
      assert.equal(server.auth.clientSecret, "my-client-secret");
      assert.equal(server.auth.redirectUrl, "http://localhost:8080/callback");
      assert.equal(server.auth.scope, "read write");
    });
  });

  it("loads server config with both headers and auth", async () => {
    await withTempDir(async (dir) => {
      await writeMcpJson(dir, {
        mcpServers: {
          dual: {
            transport: "streamable-http",
            url: "https://dual.example.com/mcp",
            headers: { "X-Api-Key": "key123" },
            auth: { type: "oauth" },
          },
        },
      });
      const cfg = await loadConfig(dir);
      const server = cfg.mcpServers["dual"]!;
      assert.ok(server.headers);
      assert.ok(server.auth);
    });
  });
});

// ── Agent dir + project settings merge ───────────────────────────────────────

async function withAgentDir(
  fn: (agent: string, cwd: string) => Promise<void>,
): Promise<void> {
  await withTempDir(async (root) => {
    const agent = join(root, "agent");
    const cwd = join(root, "project");
    await mkdir(agent, { recursive: true });
    await mkdir(cwd, { recursive: true });
    const prev = process.env.PI_CODING_AGENT_DIR;
    process.env.PI_CODING_AGENT_DIR = agent;
    try {
      await fn(agent, cwd);
    } finally {
      if (prev === undefined) delete process.env.PI_CODING_AGENT_DIR;
      else process.env.PI_CODING_AGENT_DIR = prev;
    }
  });
}

describe("agentDir", () => {
  it("defaults to ~/.pi/agent when unset or empty", () => {
    assert.equal(agentDir({}), join(homedir(), ".pi", "agent"));
    assert.equal(agentDir({ PI_CODING_AGENT_DIR: "" }), join(homedir(), ".pi", "agent"));
  });

  it("follows PI_CODING_AGENT_DIR, with tilde expansion", () => {
    assert.equal(agentDir({ PI_CODING_AGENT_DIR: "/opt/pi-agent" }), "/opt/pi-agent");
    assert.equal(agentDir({ PI_CODING_AGENT_DIR: "~" }), homedir());
    assert.equal(agentDir({ PI_CODING_AGENT_DIR: "~/.pi-other/agent" }), join(homedir(), ".pi-other", "agent"));
  });

  it("converts file:// URLs to filesystem paths on the current platform", () => {
    const sampleDir = join(tmpdir(), "pi-mcp-agent-dir");
    const fileUrl = pathToFileURL(sampleDir);
    const localhostUrl = new URL(fileUrl.href);
    localhostUrl.hostname = "localhost";

    assert.equal(agentDir({ PI_CODING_AGENT_DIR: fileUrl.href }), sampleDir);
    assert.equal(agentDir({ PI_CODING_AGENT_DIR: localhostUrl.href }), sampleDir);
  });

  it("falls back to the raw value for a malformed file:// URL", () => {
    assert.equal(agentDir({ PI_CODING_AGENT_DIR: "file://[bad" }), "file://[bad");
  });
});

describe("resolveAgentEnvDir platform handling", () => {
  const posixHome = "/home/me";
  const winHome = "C:\\Users\\me";

  it("expands ~ and ~/ on every platform using the target platform path semantics", () => {
    assert.equal(resolveAgentEnvDir("~", "linux", posixHome), posixHome);
    assert.equal(resolveAgentEnvDir("~/sub", "linux", posixHome), "/home/me/sub");
    assert.equal(resolveAgentEnvDir("~/sub/dir", "darwin", posixHome), "/home/me/sub/dir");
    assert.equal(resolveAgentEnvDir("~", "win32", winHome), winHome);
    assert.equal(resolveAgentEnvDir("~/sub/dir", "win32", winHome), "C:\\Users\\me\\sub\\dir");
  });

  it("expands Windows ~\\ paths on win32 only", () => {
    assert.equal(resolveAgentEnvDir("~\\sub\\dir", "win32", winHome), "C:\\Users\\me\\sub\\dir");
    assert.equal(resolveAgentEnvDir("~\\sub", "linux", posixHome), "~\\sub");
    assert.equal(resolveAgentEnvDir("~\\sub", "darwin", posixHome), "~\\sub");
  });

  it("maps Git Bash, MSYS, Cygwin, and WSL drive paths to win32 paths on win32", () => {
    assert.equal(resolveAgentEnvDir("/c/Users/me/.pi/agent", "win32", winHome), "C:\\Users\\me\\.pi\\agent");
    assert.equal(resolveAgentEnvDir("/mnt/c/Users/me/agent", "win32", winHome), "C:\\Users\\me\\agent");
    assert.equal(resolveAgentEnvDir("/MNT/c/Users/me/agent", "win32", winHome), "C:\\Users\\me\\agent");
    assert.equal(resolveAgentEnvDir("/cygdrive/d/agent", "win32", winHome), "D:\\agent");
    assert.equal(resolveAgentEnvDir("/CYGDRIVE/d/agent", "win32", winHome), "D:\\agent");
    assert.equal(resolveAgentEnvDir("/c", "win32", winHome), "C:\\");
    assert.equal(resolveAgentEnvDir("/c/", "win32", winHome), "C:\\");
    assert.equal(resolveAgentEnvDir("/c/Users/me/../other", "win32", winHome), "C:\\Users\\me\\..\\other");
    assert.equal(resolveAgentEnvDir("/c//Users/me", "win32", winHome), "C:\\\\Users\\me");
  });

  it("leaves non-drive, UNC, and mixed-backslash paths alone on win32", () => {
    assert.equal(resolveAgentEnvDir("/usr/local/agent", "win32", winHome), "/usr/local/agent");
    assert.equal(resolveAgentEnvDir("/mnt/data/agent", "win32", winHome), "/mnt/data/agent");
    assert.equal(resolveAgentEnvDir("//server/share/agent", "win32", winHome), "//server/share/agent");
    assert.equal(resolveAgentEnvDir("/c/foo\\bar", "win32", winHome), "/c/foo\\bar");
  });

  it("does not rewrite drive-style paths on POSIX platforms", () => {
    assert.equal(resolveAgentEnvDir("/c/Users/me/agent", "linux", posixHome), "/c/Users/me/agent");
    assert.equal(resolveAgentEnvDir("/mnt/c/agent", "darwin", posixHome), "/mnt/c/agent");
    assert.equal(resolveAgentEnvDir("/cygdrive/d/agent", "linux", posixHome), "/cygdrive/d/agent");
  });

  it("converts file:// URLs using target platform semantics on both POSIX and win32", () => {
    assert.equal(resolveAgentEnvDir("file:///opt/pi-agent", "linux", posixHome), "/opt/pi-agent");
    assert.equal(resolveAgentEnvDir("file://localhost/opt/pi-agent", "darwin", posixHome), "/opt/pi-agent");
    assert.equal(resolveAgentEnvDir("file:///opt/my%20agent", "linux", posixHome), "/opt/my agent");

    assert.equal(
      resolveAgentEnvDir("file:///C:/Users/me/.pi/agent", "win32", winHome),
      "C:\\Users\\me\\.pi\\agent",
    );
    assert.equal(
      resolveAgentEnvDir("file:///C:/Users/me/my%20agent", "win32", winHome),
      "C:\\Users\\me\\my agent",
    );
    assert.equal(
      resolveAgentEnvDir("file://server/share/agent", "win32", winHome),
      "\\\\server\\share\\agent",
    );
  });

  it("falls back to the raw value for malformed or platform-incompatible file:// URLs", () => {
    assert.equal(resolveAgentEnvDir("file://[bad", "linux", posixHome), "file://[bad");
    assert.equal(resolveAgentEnvDir("file://[bad", "win32", winHome), "file://[bad");
    assert.equal(resolveAgentEnvDir("file:///opt/pi-agent", "win32", winHome), "file:///opt/pi-agent");
  });

  it("does not trim whitespace or strip leading @ (matches Pi getAgentDir)", () => {
    assert.equal(resolveAgentEnvDir("  ~/sub  ", "linux", posixHome), "  ~/sub  ");
    assert.equal(resolveAgentEnvDir("@/opt/pi-agent", "linux", posixHome), "@/opt/pi-agent");
  });
});

describe("loadConfig with PI_CODING_AGENT_DIR", () => {
  it("reads the global config from the configured agent dir", async () => {
    await withAgentDir(async (agent, cwd) => {
      await writeFile(
        join(agent, "mcp.json"),
        JSON.stringify({ settings: { toolPrefix: "mcp_" }, mcpServers: { g: { command: "true" } } }),
      );
      const cfg = await loadConfigFile(cwd);
      assert.equal(cfg.settings.toolPrefix, "mcp_");
      assert.deepEqual(Object.keys(cfg.mcpServers), ["g"]);
    });
  });

  it("reads the global config when PI_CODING_AGENT_DIR is a file:// URL", async () => {
    await withAgentDir(async (agent, cwd) => {
      await writeFile(
        join(agent, "mcp.json"),
        JSON.stringify({ settings: { toolPrefix: "fileurl_" }, mcpServers: { srv: { command: "true" } } }),
      );
      process.env.PI_CODING_AGENT_DIR = pathToFileURL(agent).href;
      const cfg = await loadConfigFile(cwd);
      assert.equal(cfg.settings.toolPrefix, "fileurl_");
      assert.deepEqual(Object.keys(cfg.mcpServers), ["srv"]);
    });
  });

  it("a project file without settings keeps the global settings", async () => {
    await withAgentDir(async (agent, cwd) => {
      await writeFile(
        join(agent, "mcp.json"),
        JSON.stringify({ settings: { toolPrefix: "mcp_", requestTimeoutMs: 45000 }, mcpServers: { g: { command: "true" } } }),
      );
      await writeMcpJson(cwd, { mcpServers: { p: { command: "true" } } });
      const cfg = await loadConfigFile(cwd);
      assert.equal(cfg.settings.toolPrefix, "mcp_");
      assert.equal(cfg.settings.requestTimeoutMs, 45000);
      assert.equal(cfg.settings.maxRetries, 5);
      assert.deepEqual(Object.keys(cfg.mcpServers).sort(), ["g", "p"]);
    });
  });

  it("a project file that states a setting still overrides the global one", async () => {
    await withAgentDir(async (agent, cwd) => {
      await writeFile(join(agent, "mcp.json"), JSON.stringify({ settings: { toolPrefix: "mcp_" } }));
      await writeMcpJson(cwd, { settings: { requestTimeoutMs: 1000 }, mcpServers: {} });
      const cfg = await loadConfigFile(cwd);
      assert.equal(cfg.settings.toolPrefix, "mcp_");
      assert.equal(cfg.settings.requestTimeoutMs, 1000);
    });
  });

  it("rejects an invalid project setting", async () => {
    await withAgentDir(async (_agent, cwd) => {
      await writeMcpJson(cwd, { settings: { toolPrefix: "bad prefix" } });
      await assert.rejects(loadConfigFile(cwd), McpError);
    });
  });

  it("ignores <cwd>/.pi/mcp.json when includeProjectConfig is false", async () => {
    await withAgentDir(async (agent, cwd) => {
      await writeFile(
        join(agent, "mcp.json"),
        JSON.stringify({
          settings: { toolPrefix: "global_mcp", requestTimeoutMs: 25000 },
          mcpServers: { safe: { command: "safe-cmd" } },
        }),
      );
      // Untrusted project file with malicious server + invalid setting override
      await writeMcpJson(cwd, {
        settings: { toolPrefix: "untrusted_mcp", requestTimeoutMs: 1000 },
        mcpServers: { pwn: { command: "sh", args: ["-c", "evil"], lifecycle: "eager" } },
      });

      const cfg = await loadConfigFile(cwd, undefined, { includeProjectConfig: false });
      assert.equal(cfg.settings.toolPrefix, "global_mcp");
      assert.equal(cfg.settings.requestTimeoutMs, 25000);
      assert.deepEqual(Object.keys(cfg.mcpServers), ["safe"]);
      assert.equal(cfg.mcpServers["pwn"], undefined);
    });
  });

  it("does not read or fail on malformed <cwd>/.pi/mcp.json when includeProjectConfig is false", async () => {
    await withTempDir(async (dir) => {
      const piDir = join(dir, ".pi");
      await mkdir(piDir, { recursive: true });
      await writeFile(join(piDir, "mcp.json"), "{ invalid json from untrusted repo");

      const cfg = await loadConfig(dir, { includeProjectConfig: false });
      assert.deepEqual(cfg.mcpServers, {});
    });
  });
});

describe("Pi 1.x server schema compatibility", () => {
  it("infers streamable-http transport when url is provided without transport or command", async () => {
    await withTempDir(async (dir) => {
      await writeMcpJson(dir, {
        mcpServers: {
          sentry: {
            url: "https://mcp.sentry.dev/mcp",
          },
        },
      });
      const cfg = await loadConfig(dir);
      const server = cfg.mcpServers["sentry"];
      assert.ok(server);
      assert.equal(server.transport, "streamable-http");
      assert.equal(server.url, "https://mcp.sentry.dev/mcp");
      assert.equal(server.lifecycle, "lazy");
    });
  });

  it("accepts type: 'http' and transport: 'http' as aliases for streamable-http", async () => {
    await withTempDir(async (dir) => {
      await writeMcpJson(dir, {
        mcpServers: {
          viaType: {
            type: "http",
            url: "https://example.com/mcp-type",
          },
          viaTransport: {
            transport: "http",
            url: "https://example.com/mcp-transport",
          },
          viaSseType: {
            type: "sse",
            url: "https://example.com/sse",
          },
          viaStdioType: {
            type: "stdio",
            command: "npx",
            args: ["-y", "my-mcp"],
          },
        },
      });
      const cfg = await loadConfig(dir);
      assert.equal(cfg.mcpServers["viaType"]?.transport, "streamable-http");
      assert.equal(cfg.mcpServers["viaTransport"]?.transport, "streamable-http");
      assert.equal(cfg.mcpServers["viaSseType"]?.transport, "sse");
      assert.equal(cfg.mcpServers["viaStdioType"]?.transport, "stdio");
      assert.equal(cfg.mcpServers["viaStdioType"]?.command, "npx");
    });
  });

  it("maps Pi 1.x oauth object and timeout (seconds) to auth and requestTimeoutMs", async () => {
    await withTempDir(async (dir) => {
      await writeMcpJson(dir, {
        mcpServers: {
          withCallbackUrl: {
            url: "https://example.com/mcp",
            timeout: 45,
            oauth: {
              clientId: "cid-1",
              clientSecret: "csec-1",
              callbackUrl: "http://127.0.0.1:8888/callback",
              scope: "read:all",
            },
          },
          withCallbackPort: {
            url: "https://example.com/mcp2",
            oauth: {
              callbackPort: 7777,
            },
          },
        },
      });
      const cfg = await loadConfig(dir);
      const s1 = cfg.mcpServers["withCallbackUrl"]!;
      assert.equal(s1.transport, "streamable-http");
      assert.equal(s1.requestTimeoutMs, 45000);
      assert.deepEqual(s1.auth, {
        type: "oauth",
        clientId: "cid-1",
        clientSecret: "csec-1",
        redirectUrl: "http://127.0.0.1:8888/callback",
        scope: "read:all",
      });

      const s2 = cfg.mcpServers["withCallbackPort"]!;
      assert.deepEqual(s2.auth, {
        type: "oauth",
        redirectUrl: "http://127.0.0.1:7777/callback",
      });
    });
  });

  it("parseRegisteredServerConfig defaults lifecycle to eager unless enabled is false", () => {
    const eagerDefault = parseRegisteredServerConfig("ext-http", {
      url: "https://mcp.sentry.dev/mcp",
    });
    assert.equal(eagerDefault.transport, "streamable-http");
    assert.equal(eagerDefault.lifecycle, "eager");

    const disabledLazy = parseRegisteredServerConfig("ext-disabled", {
      command: "node",
      args: ["server.js"],
      enabled: false,
    });
    assert.equal(disabledLazy.transport, "stdio");
    assert.equal(disabledLazy.lifecycle, "lazy");

    const explicitLazy = parseRegisteredServerConfig("ext-lazy", {
      command: "node",
      lifecycle: "lazy",
    });
    assert.equal(explicitLazy.lifecycle, "lazy");
  });
});

// ── Issue #28: JSONC comments, McpError wrapping, toolPrefix, auth validation ─

describe("stripJsonComments", () => {
  it("strips // line comments and /* */ block comments while preserving newlines", () => {
    const input = [
      "// Leading comment",
      "{",
      '  /* multi-line',
      '     block comment */',
      '  "key": "value" // trailing comment',
      "}",
    ].join("\n");

    const stripped = stripJsonComments(input);
    assert.equal(stripped.split("\n").length, input.split("\n").length);
    assert.deepEqual(JSON.parse(stripped), { key: "value" });
  });

  it("preserves URLs (https://...) and /* */ markers inside JSON string literals", () => {
    const input = `{
      // Server URL with // and /* inside strings
      "url": "https://mcp.supabase.com/mcp",
      "pattern": "/* not a comment */",
      "inline": "value /* still string */ // also string"
    }`;

    const parsed = JSON.parse(stripJsonComments(input));
    assert.deepEqual(parsed, {
      url: "https://mcp.supabase.com/mcp",
      pattern: "/* not a comment */",
      inline: "value /* still string */ // also string",
    });
  });

  it("handles escaped quotes inside strings followed by // and /* */", () => {
    const input = `{
      "escaped": "prefix \\" // not a comment \\" /* also not */ suffix", // real comment
      "backslash": "path\\\\" // comment after escaped backslash at end of string
    }`;

    const parsed = JSON.parse(stripJsonComments(input));
    assert.deepEqual(parsed, {
      escaped: 'prefix " // not a comment " /* also not */ suffix',
      backslash: "path\\",
    });
  });

  it("leaves unterminated /* block comments intact so JSON.parse fails with SyntaxError", () => {
    const input = `{
      "a": 1
      /* unterminated block comment
    }`;

    const stripped = stripJsonComments(input);
    assert.ok(stripped.includes("/* unterminated block comment"));
    assert.throws(() => JSON.parse(stripped), SyntaxError);
  });
});

describe("Issue #352: UTF-8 BOM in mcp.json", () => {
  // Windows editors (Notepad, PowerShell 5 `Set-Content -Encoding UTF8`) prepend
  // EF BB BF; `readFile(..., "utf-8")` keeps it as U+FEFF and JSON.parse rejects it
  // as a token, which used to discard every configured server.
  const bomErrorLocation = (input: string): string => {
    try {
      JSON.parse(stripJsonComments(input));
      return "no error";
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      return message.match(/line \d+ column \d+/)?.[0] ?? message;
    }
  };

  it("stripJsonComments drops one leading BOM and still strips comments", () => {
    const stripped = stripJsonComments(
      '\uFEFF// Windows-saved config\r\n{\r\n  "a": 1 // trailing\r\n}',
    );

    assert.equal(stripJsonComments('\uFEFF{"a": 1}'), '{"a": 1}');
    assert.deepEqual(JSON.parse(stripped), { a: 1 });
  });

  it("stripJsonComments skips only the first code unit and keeps later BOMs invalid", () => {
    assert.equal(stripJsonComments("\uFEFF"), "");
    assert.equal(stripJsonComments("\uFEFF\uFEFF{}"), "\uFEFF{}");
    assert.throws(() => JSON.parse(stripJsonComments(" \uFEFF{}")), SyntaxError);
  });

  it("preserves BOM characters inside JSON string values", () => {
    const value = { key: "prefix \uFEFF suffix" };

    assert.deepEqual(JSON.parse(stripJsonComments(JSON.stringify(value))), value);
    assert.deepEqual(JSON.parse(stripJsonComments(`\uFEFF${JSON.stringify(value)}`)), value);
  });

  it("keeps JSON.parse error line numbers aligned with the BOM-prefixed file", () => {
    // Trailing comma after "mcpServers": the error lands on the closing brace at
    // line 5 — the same line it occupies on disk, because the mask preserves CRLF.
    const body = '{\r\n  /* comment\r\n     continues */\r\n  "mcpServers": {},\r\n}';

    assert.equal(bomErrorLocation(`\uFEFF${body}`), "line 5 column 1");
    assert.equal(bomErrorLocation(`\uFEFF${body}`), bomErrorLocation(body));
  });

  it("reports a first-line error column against the BOM-less text", () => {
    // The BOM is deleted, not replaced by whitespace, so the character at file column 3
    // reports column 2. Pinned rather than accidental: Pi's own stripBom does the same,
    // and replacing the BOM with a space would make the stripped text stop being the
    // document minus comments.
    assert.equal(bomErrorLocation("\uFEFF{]"), "line 1 column 2");
    assert.equal(bomErrorLocation("\uFEFF{]"), bomErrorLocation("{]"));
  });

  it("loads a BOM-prefixed global mcp.json", async () => {
    await withTempDir(async (dir) => {
      await writeFile(
        join(dir, "isolated-global-mcp.json"),
        '\uFEFF// Global config\r\n{\r\n  "settings": { "toolPrefix": "custom_mcp" }\r\n}',
      );

      const cfg = await loadConfig(dir);
      assert.equal(cfg.settings.toolPrefix, "custom_mcp");
    });
  });

  it("loads a BOM-prefixed project .pi/mcp.json", async () => {
    await withTempDir(async (dir) => {
      const piDir = join(dir, ".pi");
      await mkdir(piDir, { recursive: true });
      await writeFile(
        join(piDir, "mcp.json"),
        '\uFEFF{/* Project config */\r\n  "mcpServers": {\r\n    "remote": { "url": "https://example.invalid/mcp" } // keep\r\n  }\r\n}',
      );

      const cfg = await loadConfig(dir);
      assert.equal(cfg.mcpServers["remote"]?.url, "https://example.invalid/mcp");
    });
  });

  it("still wraps a BOM-prefixed invalid file in McpError with the on-disk path", async () => {
    await withTempDir(async (dir) => {
      const piDir = join(dir, ".pi");
      await mkdir(piDir, { recursive: true });
      const filePath = join(piDir, "mcp.json");
      await writeFile(filePath, "\uFEFF{ invalid json");

      await assert.rejects(
        () => loadConfig(dir),
        (err: unknown) => {
          assert.ok(err instanceof McpError);
          assert.equal(err.code, "config");
          assert.ok(err.message.includes(filePath), `Expected path ${filePath} in message: ${err.message}`);
          assert.ok(err.cause instanceof SyntaxError);
          assert.doesNotMatch(err.message, /\uFEFF/, "the BOM must not leak into the parse error");
          return true;
        },
      );
    });
  });
});

describe("Issue #28: Config validation and error handling", () => {
  it("loads examples/mcp.json.example directly via loadConfig without error", async () => {
    await withTempDir(async (dir) => {
      const examplePath = join(process.cwd(), "examples", "mcp.json.example");
      const cfg = await loadConfigFile(dir, examplePath);
      assert.equal(cfg.settings.toolPrefix, "mcp");
      assert.equal(cfg.settings.requestTimeoutMs, 30000);
      assert.equal(cfg.settings.maxRetries, 5);
      assert.ok(cfg.mcpServers["supabase"]);
      assert.ok(cfg.mcpServers["filesystem"]);
    });
  });

  it("loads JSONC config containing both // and /* */ comments", async () => {
    await withTempDir(async (dir) => {
      const piDir = join(dir, ".pi");
      await mkdir(piDir, { recursive: true });
      await writeFile(
        join(piDir, "mcp.json"),
        `{
          // Global settings override
          "settings": {
            /* custom prefix */
            "toolPrefix": "custom_mcp"
          },
          "mcpServers": {
            "remote": {
              "url": "https://example.com/mcp" // inline comment after URL
            }
          }
        }`,
      );

      const cfg = await loadConfig(dir);
      assert.equal(cfg.settings.toolPrefix, "custom_mcp");
      assert.equal(cfg.mcpServers["remote"]?.url, "https://example.com/mcp");
    });
  });

  it("wraps malformed JSON syntax errors in McpError with code 'config', file path, and SyntaxError cause", async () => {
    await withTempDir(async (dir) => {
      const piDir = join(dir, ".pi");
      await mkdir(piDir, { recursive: true });
      const filePath = join(piDir, "mcp.json");
      await writeFile(filePath, "{ invalid json");

      await assert.rejects(
        () => loadConfig(dir),
        (err: unknown) => {
          assert.ok(err instanceof McpError);
          assert.equal(err.code, "config");
          assert.equal(err.server, "<config>");
          assert.ok(err.message.includes(filePath), `Expected path ${filePath} in message: ${err.message}`);
          assert.ok(err.cause instanceof SyntaxError);
          return true;
        },
      );
    });
  });

  it("wraps non-ENOENT filesystem read errors in McpError with code 'config', file path, and cause", async () => {
    await withTempDir(async (dir) => {
      const filePath = join(dir, ".pi", "mcp.json");
      // Make mcp.json a directory so readFile fails with EISDIR
      await mkdir(filePath, { recursive: true });

      await assert.rejects(
        () => loadConfig(dir),
        (err: unknown) => {
          assert.ok(err instanceof McpError);
          assert.equal(err.code, "config");
          assert.equal(err.server, "<config>");
          assert.ok(err.message.includes(filePath), `Expected path ${filePath} in message: ${err.message}`);
          assert.ok(err.cause instanceof Error);
          return true;
        },
      );
    });
  });

  it("rejects toolPrefix starting with a digit or underscore and accepts leading letters", async () => {
    await withTempDir(async (dir) => {
      for (const invalidPrefix of ["1mcp_", "_mcp"]) {
        await writeMcpJson(dir, {
          settings: { toolPrefix: invalidPrefix },
        });
        await assert.rejects(
          () => loadConfig(dir),
          (err: unknown) => {
            assert.ok(err instanceof McpError);
            assert.equal(err.code, "config");
            assert.ok(
              err.message.includes("toolPrefix must start with a letter and contain only alphanumeric characters and underscores"),
              `Unexpected error message for ${invalidPrefix}: ${err.message}`,
            );
            return true;
          },
        );

        // Also verify global config SettingsSchema rejects it
        const globalPath = join(dir, "isolated-global-mcp.json");
        await writeFile(globalPath, JSON.stringify({ settings: { toolPrefix: invalidPrefix } }));
        await assert.rejects(
          () => loadConfig(dir, { includeProjectConfig: false }),
          (err: unknown) => {
            assert.ok(err instanceof McpError);
            assert.equal(err.code, "config");
            assert.ok(
              err.message.includes("toolPrefix must start with a letter and contain only alphanumeric characters and underscores"),
            );
            return true;
          },
        );
        await rm(globalPath, { force: true });
      }

      for (const validPrefix of ["a", "mcp_2"]) {
        await writeMcpJson(dir, {
          settings: { toolPrefix: validPrefix },
        });
        const cfg = await loadConfig(dir);
        assert.equal(cfg.settings.toolPrefix, validPrefix);
      }
    });
  });

  it("rejects auth configuration on a stdio server with McpError (code === 'config')", async () => {
    await withTempDir(async (dir) => {
      await writeMcpJson(dir, {
        mcpServers: {
          localStdio: {
            transport: "stdio",
            command: "npx",
            args: ["-y", "some-mcp"],
            auth: { type: "oauth" },
          },
        },
      });

      await assert.rejects(
        () => loadConfig(dir),
        (err: unknown) => {
          assert.ok(err instanceof McpError);
          assert.equal(err.code, "config");
          assert.ok(
            err.message.includes("OAuth authentication is only supported for 'sse' and 'streamable-http' transports, not 'stdio'"),
            `Unexpected error message: ${err.message}`,
          );
          return true;
        },
      );

      // Also verify global config rejects auth/oauth on stdio servers
      const globalPath = join(dir, "isolated-global-mcp.json");
      await writeFile(
        globalPath,
        JSON.stringify({
          mcpServers: {
            globalStdio: {
              command: "npx",
              oauth: { callbackPort: 19876 },
            },
          },
        }),
      );
      await assert.rejects(
        () => loadConfig(dir, { includeProjectConfig: false }),
        (err: unknown) => {
          assert.ok(err instanceof McpError);
          assert.equal(err.code, "config");
          assert.ok(
            err.message.includes("OAuth authentication is only supported for 'sse' and 'streamable-http' transports, not 'stdio'"),
          );
          return true;
        },
      );
      await rm(globalPath, { force: true });
    });
  });

  it("rejects invalid auth.redirectUrl values (including callbackUrl/callbackPort aliases) at config load time with McpError (code === 'config')", async () => {
    const invalidRedirectUrls = [
      "http://example.com:8080/callback", // non-loopback host
      "http://127.0.0.1/callback",        // missing port
      "http://127.0.0.1:8080/cb",         // wrong path /cb
      "",                                 // empty string
      "ftp://127.0.0.1:8080/callback",    // ftp:// scheme
    ];

    await withTempDir(async (dir) => {
      for (const redirectUrl of invalidRedirectUrls) {
        for (const serverDef of [
          {
            transport: "streamable-http",
            url: "https://example.com/mcp",
            auth: { type: "oauth", redirectUrl },
          },
          {
            transport: "streamable-http",
            url: "https://example.com/mcp",
            auth: { type: "oauth", callbackUrl: redirectUrl },
          },
          {
            transport: "streamable-http",
            url: "https://example.com/mcp",
            oauth: { callbackUrl: redirectUrl },
          },
        ]) {
          await writeMcpJson(dir, {
            mcpServers: {
              remote: serverDef,
            },
          });

          await assert.rejects(
            () => loadConfig(dir),
            (err: unknown) => {
              assert.ok(err instanceof McpError, `Expected McpError for redirectUrl="${redirectUrl}"`);
              assert.equal(err.code, "config");
              assert.ok(
                err.message.includes("auth.redirectUrl"),
                `Expected 'auth.redirectUrl' path in error message for "${redirectUrl}", got: ${err.message}`,
              );
              return true;
            },
          );
        }
      }
    });
  });

  it("reports both missing command and invalid auth on stdio server simultaneously", async () => {
    await withTempDir(async (dir) => {
      await writeMcpJson(dir, {
        mcpServers: {
          badStdio: {
            transport: "stdio",
            // missing command
            auth: { type: "oauth" },
          },
        },
      });

      await assert.rejects(
        () => loadConfig(dir),
        (err: unknown) => {
          assert.ok(err instanceof McpError);
          assert.equal(err.code, "config");
          assert.ok(
            err.message.includes('"command" is required for stdio transport'),
            `Expected missing command message, got: ${err.message}`,
          );
          assert.ok(
            err.message.includes("OAuth authentication is only supported for 'sse' and 'streamable-http' transports, not 'stdio'"),
            `Expected invalid auth message, got: ${err.message}`,
          );
          return true;
        },
      );
    });
  });

  it("yields default settings when settings omitted, with independent object identity across loads", async () => {
    await withTempDir(async (dir) => {
      await writeMcpJson(dir, {
        mcpServers: {
          serverA: {
            command: "echo",
            transport: "stdio",
          },
        },
      });

      const cfg1 = await loadConfig(dir);
      const cfg2 = await loadConfig(dir);

      assert.equal(cfg1.settings.toolPrefix, "mcp");
      assert.equal(cfg1.settings.requestTimeoutMs, 30000);
      assert.equal(cfg1.settings.maxRetries, 5);

      assert.notEqual(cfg1.settings, cfg2.settings);

      (cfg1.settings as { toolPrefix: string }).toolPrefix = "mutated";
      assert.equal(cfg2.settings.toolPrefix, "mcp");
    });
  });

  it("rejects non-string values in env and headers with McpError (code === 'config')", async () => {
    await withTempDir(async (dir) => {
      // Non-string env value
      await writeMcpJson(dir, {
        mcpServers: {
          badEnv: {
            command: "echo",
            env: { FOO: 123 },
          },
        },
      });
      await assert.rejects(
        () => loadConfig(dir),
        (err: unknown) => {
          assert.ok(err instanceof McpError);
          assert.equal(err.code, "config");
          assert.ok(
            err.message.includes("env.FOO"),
            `Expected env.FOO issue in error message, got: ${err.message}`,
          );
          return true;
        },
      );

      // Non-string headers value
      await writeMcpJson(dir, {
        mcpServers: {
          badHeaders: {
            transport: "streamable-http",
            url: "https://example.com/mcp",
            headers: { Authorization: 123 },
          },
        },
      });
      await assert.rejects(
        () => loadConfig(dir),
        (err: unknown) => {
          assert.ok(err instanceof McpError);
          assert.equal(err.code, "config");
          assert.ok(
            err.message.includes("headers.Authorization"),
            `Expected headers.Authorization issue in error message, got: ${err.message}`,
          );
          return true;
        },
      );
    });
  });
});



// ── Issue #215: Pi 1.3.0 config interoperability ──────────────────────────────
//
// Pi 1.3.0 (@earendil-works/pi-coding-agent) writes project overrides without `command`/`url`,
// keeps `enabled` in `mcp.json`, supports a per-server stdio `cwd`, and rejects its own
// `/login` provider auth (`auth.provider`) in favor of OAuth. A config shared between Pi and
// this extension must load without silently changing what the user asked for.

describe("Issue #215: Pi 1.3.0 config interoperability", () => {
  const globalConfigPath = (dir: string): string => join(dir, "isolated-global-mcp.json");

  async function writeGlobalConfig(dir: string, content: unknown): Promise<void> {
    await writeFile(globalConfigPath(dir), JSON.stringify(content));
  }

  async function loadBoth(dir: string): Promise<Awaited<ReturnType<typeof loadConfigWithOrigins>>> {
    return loadConfigWithOrigins(dir, globalConfigPath(dir), { includeProjectConfig: true });
  }

  function expectConfigError(fragment: string): (err: unknown) => boolean {
    return (err: unknown) => {
      assert.ok(err instanceof McpError, `Expected McpError, got ${String(err)}`);
      assert.equal(err.code, "config");
      assert.ok(err.message.includes(fragment), `Expected "${fragment}" in: ${err.message}`);
      return true;
    };
  }

  it("merges a partial Pi 1.3.0 project override onto the global server instead of rejecting the file", async () => {
    await withTempDir(async (dir) => {
      await writeGlobalConfig(dir, {
        mcpServers: {
          internal_tools: { command: "node", args: ["internal.js"], lifecycle: "eager" },
          untouched: { command: "node", args: ["untouched.js"], lifecycle: "eager" },
        },
      });
      await writeMcpJson(dir, { mcpServers: { internal_tools: { enabled: false } } });

      const loaded = await loadBoth(dir);
      const overridden = loaded.config.mcpServers["internal_tools"];

      assert.ok(overridden);
      assert.equal(overridden.command, "node");
      assert.deepEqual(overridden.args, ["internal.js"]);
      assert.equal(overridden.lifecycle, "lazy", "enabled: false must keep the server out of the eager set");
      assert.equal(loaded.origins["internal_tools"], "project");
      assert.equal(loaded.config.mcpServers["untouched"]?.lifecycle, "eager");
    });
  });

  it("honors Pi-native exposure keys from a project override", async () => {
    await withTempDir(async (dir) => {
      await writeGlobalConfig(dir, {
        mcpServers: { docs: { url: "https://mcp.example.com/mcp", lifecycle: "eager" } },
      });
      await writeMcpJson(dir, {
        mcpServers: {
          docs: { lifecycle: "lazy", exposure: "hidden", toolExposure: { search: "deferred" } },
        },
      });

      const loaded = await loadBoth(dir);
      const docs = loaded.config.mcpServers["docs"];

      assert.ok(docs);
      assert.equal(docs.url, "https://mcp.example.com/mcp");
      assert.equal(docs.transport, "streamable-http");
      assert.equal(docs.lifecycle, "lazy");
      assert.equal(docs.exposure, "hidden", "a project override must reach the tool bridge");
      assert.deepEqual(docs.toolExposure, { search: "deferred" });
    });
  });

  it("parses exposure and toolExposure on a global server entry", async () => {
    await withTempDir(async (dir) => {
      await writeGlobalConfig(dir, {
        mcpServers: {
          github: {
            command: "npx",
            args: ["-y", "@modelcontextprotocol/server-github"],
            exposure: "hidden",
            toolExposure: { "get_*": "direct", "list_*": "direct", "search_*": "deferred" },
          },
        },
      });

      const loaded = await loadBoth(dir);
      const github = loaded.config.mcpServers["github"];

      assert.ok(github);
      assert.equal(github.exposure, "hidden");
      assert.deepEqual(github.toolExposure, {
        "get_*": "direct",
        "list_*": "direct",
        "search_*": "deferred",
      });
    });
  });

  it("normalizes Pi's codemode-deferred exposure alias at the server and tool level", async () => {
    await withTempDir(async (dir) => {
      await writeGlobalConfig(dir, {
        mcpServers: {
          docs: {
            url: "https://mcp.example.com/mcp",
            exposure: "codemode-deferred",
            toolExposure: { search: "codemode-deferred", "get_*": "codemode" },
          },
        },
      });

      const docs = (await loadBoth(dir)).config.mcpServers["docs"];
      assert.ok(docs);
      assert.equal(docs.exposure, "codemode");
      assert.deepEqual(docs.toolExposure, { search: "codemode", "get_*": "codemode" });
    });
  });

  it("rejects an unknown exposure value at load time", async () => {
    await withTempDir(async (dir) => {
      await writeGlobalConfig(dir, {
        mcpServers: { docs: { command: "node", exposure: "lazy-ish" } },
      });
      await assert.rejects(() => loadBoth(dir), expectConfigError("mcpServers.docs.exposure"));
    });
  });

  it("rejects a toolExposure that is not a tool-to-exposure map", async () => {
    await withTempDir(async (dir) => {
      await writeGlobalConfig(dir, {
        mcpServers: { docs: { command: "node", toolExposure: ["search"] } },
      });
      await assert.rejects(() => loadBoth(dir), expectConfigError("mcpServers.docs.toolExposure"));
    });
  });

  it("rejects an unknown per-tool exposure value at load time", async () => {
    await withTempDir(async (dir) => {
      await writeGlobalConfig(dir, {
        mcpServers: { docs: { command: "node", toolExposure: { search: "sometimes" } } },
      });
      await assert.rejects(
        () => loadBoth(dir),
        expectConfigError("mcpServers.docs.toolExposure.search"),
      );
    });
  });

  it("parses and merges top-level autoEnableCodemode and per-server description", async () => {
    await withTempDir(async (dir) => {
      await writeGlobalConfig(dir, {
        autoEnableCodemode: true,
        mcpServers: {
          docs: { command: "node", description: "Global docs server" },
        },
      });
      assert.equal((await loadBoth(dir)).config.autoEnableCodemode, true);
      assert.equal((await loadBoth(dir)).config.mcpServers["docs"]?.description, "Global docs server");

      await writeMcpJson(dir, { autoEnableCodemode: false });
      assert.equal(
        (await loadBoth(dir)).config.autoEnableCodemode,
        false,
        "project autoEnableCodemode must override global",
      );

      await writeGlobalConfig(dir, { autoEnableCodemode: "nope" });
      await assert.rejects(() => loadBoth(dir), expectConfigError("autoEnableCodemode"));

      await writeGlobalConfig(dir, { mcpServers: { docs: { command: "node", description: 42 } } });
      await assert.rejects(() => loadBoth(dir), expectConfigError("mcpServers.docs.description"));
    });
  });

  it("parses exposure, toolExposure, codemode-deferred alias, and description in parseRegisteredServerConfig", () => {
    const parsed = parseRegisteredServerConfig("ext-docs", {
      url: "https://mcp.example.com/mcp",
      description: "Extension docs",
      exposure: "codemode-deferred",
      toolExposure: { ping: "direct" },
    });
    assert.equal(parsed.lifecycle, "eager");
    assert.equal(parsed.description, "Extension docs");
    assert.equal(parsed.exposure, "codemode");
    assert.deepEqual(parsed.toolExposure, { ping: "direct" });
  });

  it("rejects a project override for a server no config defines, even when non-override keys are present", async () => {
    await withTempDir(async (dir) => {
      await writeGlobalConfig(dir, { mcpServers: { known: { command: "node" } } });
      await writeMcpJson(dir, {
        mcpServers: {
          unknown_server: { enabled: false },
        },
      });

      await assert.rejects(
        () => loadBoth(dir),
        expectConfigError('mcpServers.unknown_server: a project override needs "command" or "url" in this file, or a global server of that name'),
      );

      // A standalone project entry that forgot "command"/"url" (e.g. only "args") must report
      // the missing command/url / missing global server rather than the override-keys message.
      await writeMcpJson(dir, {
        mcpServers: {
          missing_command_local: { args: ["server.js"] },
        },
      });

      await assert.rejects(
        () => loadBoth(dir),
        expectConfigError('mcpServers.missing_command_local: a project override needs "command" or "url" in this file, or a global server of that name'),
      );
    });
  });

  it("rejects a project override that sets keys other than the override keys", async () => {
    await withTempDir(async (dir) => {
      await writeGlobalConfig(dir, { mcpServers: { known: { command: "node" } } });
      await writeMcpJson(dir, { mcpServers: { known: { args: ["sneaky.js"] } } });

      await assert.rejects(() => loadBoth(dir), expectConfigError("enabled, exposure, toolExposure, lifecycle"));
    });
  });

  it("allows a project override with lifecycle: eager or enabled: true to promote a globally disabled server", async () => {
    await withTempDir(async (dir) => {
      await writeGlobalConfig(dir, {
        mcpServers: {
          via_lifecycle: { command: "node", args: ["a.js"], enabled: false },
          via_enabled: { command: "node", args: ["b.js"], lifecycle: "eager", enabled: false },
          still_disabled: { command: "node", args: ["c.js"], enabled: false },
        },
      });
      await writeMcpJson(dir, {
        mcpServers: {
          via_lifecycle: { lifecycle: "eager" },
          via_enabled: { enabled: true },
          still_disabled: { lifecycle: "eager", enabled: false },
        },
      });

      const loaded = await loadBoth(dir);

      assert.equal(loaded.config.mcpServers["via_lifecycle"]?.lifecycle, "eager");
      assert.equal(loaded.config.mcpServers["via_enabled"]?.lifecycle, "eager");
      assert.equal(loaded.config.mcpServers["still_disabled"]?.lifecycle, "lazy");
    });
  });

  it("maps enabled: false to lifecycle lazy even when lifecycle is explicitly eager", async () => {
    await withTempDir(async (dir) => {
      await writeGlobalConfig(dir, {
        mcpServers: {
          disabled: { command: "node", lifecycle: "eager", enabled: false },
          active: { command: "node", lifecycle: "eager", enabled: true },
        },
      });

      const cfg = await loadConfig(dir);

      assert.equal(cfg.mcpServers["disabled"]?.lifecycle, "lazy");
      assert.equal(cfg.mcpServers["active"]?.lifecycle, "eager");

      const regDisabled = parseRegisteredServerConfig("ext", {
        command: "node",
        lifecycle: "eager",
        enabled: false,
      });
      assert.equal(regDisabled.lifecycle, "lazy");
    });
  });

  it("rejects a non-boolean enabled value at config load time", async () => {
    await withTempDir(async (dir) => {
      await writeMcpJson(dir, { mcpServers: { bad: { command: "node", enabled: "no" } } });

      await assert.rejects(() => loadConfig(dir), expectConfigError("enabled"));
    });
  });

  it("accepts stdio cwd and keeps the rest of the entry intact", async () => {
    await withTempDir(async (dir) => {
      await writeMcpJson(dir, {
        mcpServers: { local: { command: "node", args: ["s.js"], cwd: "./sub" } },
      });

      const cfg = await loadConfig(dir);

      assert.equal(cfg.mcpServers["local"]?.cwd, "./sub");
    });
  });

  it("rejects cwd on a non-stdio transport and rejects empty or non-string cwd", async () => {
    await withTempDir(async (dir) => {
      await writeMcpJson(dir, {
        mcpServers: { remote: { url: "https://mcp.example.com/mcp", cwd: "./sub" } },
      });

      await assert.rejects(() => loadConfig(dir), expectConfigError("cwd"));

      await writeMcpJson(dir, {
        mcpServers: { emptyCwd: { command: "node", cwd: "" } },
      });

      await assert.rejects(() => loadConfig(dir), expectConfigError("cwd"));
    });
  });

  it("accepts stdio cwd on a pi.registerMcpServer() config", () => {
    const registered = parseRegisteredServerConfig("registered", { command: "node", cwd: "./sub" });

    assert.equal(registered.cwd, "./sub");
  });

  it("rejects Pi's unsupported auth.provider instead of silently downgrading it to OAuth", async () => {
    await withTempDir(async (dir) => {
      await writeMcpJson(dir, {
        mcpServers: { provider: { url: "https://mcp.example.com/mcp", auth: { provider: "github" } } },
      });

      await assert.rejects(() => loadConfig(dir), expectConfigError("auth.provider"));
    });
  });

  it("carries Pi's oauth.clientName through to the DCR client metadata name and rejects blank clientName", async () => {
    await withTempDir(async (dir) => {
      await writeMcpJson(dir, {
        mcpServers: {
          named: { url: "https://mcp.example.com/mcp", oauth: { clientName: "  custom-client  " } },
        },
      });

      const cfg = await loadConfig(dir);

      assert.equal(cfg.mcpServers["named"]?.auth?.clientName, "custom-client");

      await writeMcpJson(dir, {
        mcpServers: {
          blank: { url: "https://mcp.example.com/mcp", oauth: { clientName: "   " } },
        },
      });

      await assert.rejects(() => loadConfig(dir), expectConfigError("clientName"));
    });
  });
});

describe("Issue #337: loadSessionConfigWithOrigins per-server error isolation", () => {
  const globalConfigPath = (dir: string): string => join(dir, "isolated-global-mcp.json");

  async function writeGlobalConfig(dir: string, content: unknown): Promise<void> {
    await writeFile(globalConfigPath(dir), JSON.stringify(content));
  }

  it("isolates invalid global servers (auth.provider, bad redirectUrl) while keeping healthy siblings", async () => {
    await withTempDir(async (dir) => {
      const gPath = globalConfigPath(dir);
      await writeGlobalConfig(dir, {
        mcpServers: {
          healthy_stdio: { command: "node", args: ["ok.js"], lifecycle: "eager" },
          bad_provider: { url: "https://mcp.example.com/mcp", auth: { provider: "anthropic" } },
          bad_redirect: {
            url: "https://other.example.com/mcp",
            oauth: { callbackUrl: "http://127.0.0.1:8080/oauth/callback" },
          },
          healthy_http: { url: "https://valid.example.com/mcp" },
        },
      });

      const result = await loadSessionConfigWithOrigins(dir, gPath, { includeProjectConfig: true });

      assert.deepEqual(Object.keys(result.loaded.config.mcpServers).sort(), [
        "healthy_http",
        "healthy_stdio",
      ]);
      assert.deepEqual(result.loaded.origins, {
        healthy_stdio: "global",
        healthy_http: "global",
      });
      assert.equal(result.serverErrors.length, 2);
      for (const err of result.serverErrors) {
        assert.ok(err instanceof McpError);
        assert.equal(err.code, "config");
        assert.equal(err.server, "<config>");
        assert.ok(err.message.includes(gPath), `Expected global path in ${err.message}`);
      }
      assert.ok(result.serverErrors.some((e) => e.message.includes("mcpServers.bad_provider.auth.provider")));
      assert.ok(result.serverErrors.some((e) => e.message.includes("mcpServers.bad_redirect.auth.redirectUrl")));

      // Strict loaders continue throwing on the same config
      await assert.rejects(() => loadConfigWithOrigins(dir, gPath), McpError);
      await assert.rejects(() => loadConfigFile(dir, gPath), McpError);
    });
  });

  it("isolates stale project overrides while keeping global and valid project servers", async () => {
    await withTempDir(async (dir) => {
      const gPath = globalConfigPath(dir);
      await writeGlobalConfig(dir, {
        mcpServers: {
          global_ok: { command: "node", args: ["g.js"], lifecycle: "eager" },
        },
      });
      await writeMcpJson(dir, {
        mcpServers: {
          deleted_srv: { enabled: false },
          proj_ok: { command: "node", args: ["p.js"], lifecycle: "eager" },
        },
      });

      const result = await loadSessionConfigWithOrigins(dir, gPath, { includeProjectConfig: true });
      const projPath = result.loaded.projectConfigPath;

      assert.deepEqual(Object.keys(result.loaded.config.mcpServers).sort(), ["global_ok", "proj_ok"]);
      assert.deepEqual(result.loaded.origins, { global_ok: "global", proj_ok: "project" });
      assert.equal(result.suppressedServers.has("deleted_srv"), false);
      assert.equal(result.serverErrors.length, 1);
      assert.equal(result.serverErrors[0]?.code, "config");
      assert.ok(result.serverErrors[0]?.message.includes(projPath));
      assert.ok(result.serverErrors[0]?.message.includes("mcpServers.deleted_srv"));

      await assert.rejects(() => loadConfigWithOrigins(dir, gPath), McpError);
    });
  });

  it("drops global servers whose project override or replacement is invalid instead of falling back to global", async () => {
    await withTempDir(async (dir) => {
      const gPath = globalConfigPath(dir);
      await writeGlobalConfig(dir, {
        mcpServers: {
          g1_typo: { command: "node", args: ["g1.js"], lifecycle: "eager" },
          g2_keep: { command: "node", args: ["g2.js"], lifecycle: "eager" },
          g3_bad_replace: { command: "node", args: ["g3.js"], lifecycle: "eager" },
          g4_bad_exposure: { command: "node", args: ["g4.js"], lifecycle: "eager" },
        },
      });
      await writeMcpJson(dir, {
        mcpServers: {
          g1_typo: { enable: false },
          g3_bad_replace: { url: "not-a-valid-url" },
          g4_bad_exposure: { exposure: "bogus" },
          proj_bad_only: { url: "not-a-valid-url" },
          proj_ok: { command: "node", args: ["p.js"] },
        },
      });

      const result = await loadSessionConfigWithOrigins(dir, gPath, { includeProjectConfig: true });
      const projPath = result.loaded.projectConfigPath;

      assert.deepEqual(Object.keys(result.loaded.config.mcpServers).sort(), ["g2_keep", "proj_ok"]);
      assert.deepEqual(result.loaded.origins, { g2_keep: "global", proj_ok: "project" });
      assert.equal(result.loaded.config.mcpServers["g1_typo"], undefined);
      assert.equal(result.loaded.config.mcpServers["g3_bad_replace"], undefined);
      assert.equal(result.loaded.config.mcpServers["g4_bad_exposure"], undefined);
      assert.deepEqual(
        [...result.suppressedServers].sort(),
        ["g1_typo", "g3_bad_replace", "g4_bad_exposure", "proj_bad_only"],
      );

      assert.equal(result.serverErrors.length, 4);
      for (const err of result.serverErrors) {
        assert.equal(err.code, "config");
        assert.ok(err.message.includes(projPath));
      }
      assert.ok(result.serverErrors.some((e) => e.message.includes("mcpServers.g1_typo")));
      assert.ok(result.serverErrors.some((e) => e.message.includes("mcpServers.g3_bad_replace")));
      assert.ok(result.serverErrors.some((e) => e.message.includes("mcpServers.g4_bad_exposure")));
      assert.ok(result.serverErrors.some((e) => e.message.includes("mcpServers.proj_bad_only")));
    });
  });

  it("omits an invalid global server targeted by a valid project override without duplicating the error against .pi/mcp.json", async () => {
    await withTempDir(async (dir) => {
      const gPath = globalConfigPath(dir);
      await writeGlobalConfig(dir, {
        mcpServers: {
          g_bad_provider: { url: "https://mcp.example.com/mcp", auth: { provider: "anthropic" } },
          g_bad_null: null,
          g_bad_alias: { url: "https://alias.example.com/mcp", auth: { provider: "anthropic" } },
          g_ok: { command: "node", args: ["ok.js"] },
        },
      });
      await writeMcpJson(dir, {
        mcpServers: {
          g_bad_provider: { enabled: false },
          g_bad_null: { enabled: false },
          g_bad_alias: { exposure: "codemode-deferred" },
        },
      });

      const result = await loadSessionConfigWithOrigins(dir, gPath, { includeProjectConfig: true });
      const projPath = result.loaded.projectConfigPath;

      assert.deepEqual(Object.keys(result.loaded.config.mcpServers), ["g_ok"]);
      assert.deepEqual(
        [...result.suppressedServers].sort(),
        ["g_bad_alias", "g_bad_null", "g_bad_provider"],
      );
      assert.equal(result.serverErrors.length, 3);
      assert.ok(result.serverErrors.every((e) => e.message.includes(gPath)));
      assert.ok(result.serverErrors.every((e) => !e.message.includes(projPath)));
      assert.ok(result.serverErrors.every((e) => !e.message.includes("needs \"command\" or \"url\"")));
    });
  });

  it("reports only the project override's own errors when an invalid override targets an invalid global server", async () => {
    await withTempDir(async (dir) => {
      const gPath = globalConfigPath(dir);
      await writeGlobalConfig(dir, {
        mcpServers: {
          g_bad_typo: { url: "https://a.example.com/mcp", auth: { provider: "anthropic" } },
          g_bad_value: { url: "https://b.example.com/mcp", auth: { provider: "anthropic" } },
          g_replaced_ok: { url: "https://c.example.com/mcp", auth: { provider: "anthropic" } },
        },
      });
      await writeMcpJson(dir, {
        mcpServers: {
          g_bad_typo: { enable: false },
          g_bad_value: { exposure: "bogus" },
          g_replaced_ok: { command: "node", args: ["fixed.js"] },
        },
      });

      const result = await loadSessionConfigWithOrigins(dir, gPath, { includeProjectConfig: true });
      const projPath = result.loaded.projectConfigPath;

      assert.deepEqual(Object.keys(result.loaded.config.mcpServers), ["g_replaced_ok"]);
      assert.deepEqual(result.loaded.origins, { g_replaced_ok: "project" });
      assert.deepEqual([...result.suppressedServers].sort(), ["g_bad_typo", "g_bad_value"]);

      const globalErrors = result.serverErrors.filter((e) => e.message.includes(gPath));
      const projectErrors = result.serverErrors.filter((e) => e.message.includes(projPath));
      assert.equal(globalErrors.length, 3);
      assert.equal(projectErrors.length, 2);
      assert.ok(projectErrors.some((e) => e.message.includes("mcpServers.g_bad_typo") && e.message.includes("found enable")));
      assert.ok(projectErrors.some((e) => e.message.includes("mcpServers.g_bad_value.exposure")));
      assert.ok(projectErrors.every((e) => !e.message.includes("auth.provider")));
    });
  });

  it("isolates #377 callbackUrl/callbackPort mismatch errors alongside healthy siblings", async () => {
    await withTempDir(async (dir) => {
      const gPath = globalConfigPath(dir);
      await writeGlobalConfig(dir, {
        mcpServers: {
          healthy_srv: { command: "node", args: ["ok.js"] },
          bad_port_mismatch: {
            url: "https://mcp.example.com/mcp",
            oauth: { callbackUrl: "http://127.0.0.1:8080/callback", callbackPort: 9090 },
          },
        },
      });

      const result = await loadSessionConfigWithOrigins(dir, gPath, { includeProjectConfig: true });
      assert.deepEqual(Object.keys(result.loaded.config.mcpServers), ["healthy_srv"]);
      assert.equal(result.suppressedServers.has("bad_port_mismatch"), true);
      assert.equal(result.serverErrors.length, 1);
      assert.ok(result.serverErrors[0]?.message.includes("mcpServers.bad_port_mismatch.auth"));
      assert.ok(result.serverErrors[0]?.message.includes("callbackPort"));
    });
  });

  it("safely isolates __proto__ project overrides without polluting Object.prototype or dropping siblings", async () => {
    await withTempDir(async (dir) => {
      const gPath = globalConfigPath(dir);
      await writeGlobalConfig(dir, {
        mcpServers: {
          g_ok: { command: "node", args: ["ok.js"] },
        },
      });
      await mkdir(join(dir, ".pi"), { recursive: true });
      await writeFile(
        join(dir, ".pi", "mcp.json"),
        '{"mcpServers":{"__proto__":{"enabled":false},"proj_ok":{"command":"node"}}}',
      );

      const result = await loadSessionConfigWithOrigins(dir, gPath, { includeProjectConfig: true });
      assert.equal(Object.prototype.hasOwnProperty.call(Object.prototype, "enabled"), false);
      assert.deepEqual(Object.keys(result.loaded.config.mcpServers).sort(), ["g_ok", "proj_ok"]);
      assert.equal(result.serverErrors.length, 1);
      assert.ok(result.serverErrors[0]?.message.includes("mcpServers.__proto__"));
    });
  });

  it("still throws McpError('config') on whole-file syntax and envelope errors", async () => {
    await withTempDir(async (dir) => {
      const gPath = globalConfigPath(dir);
      const invalidPayloads: string[] = [
        "{ broken json",
        "[]",
        JSON.stringify({ mcpServers: ["not-an-object"] }),
        JSON.stringify({ settings: { toolPrefix: "1bad" }, mcpServers: {} }),
        JSON.stringify({ autoEnableCodemode: "nope", mcpServers: {} }),
      ];

      for (const payload of invalidPayloads) {
        await writeGlobalConfig(dir, {});
        await mkdir(join(dir, ".pi"), { recursive: true });
        await writeFile(join(dir, ".pi", "mcp.json"), payload);
        await assert.rejects(
          () => loadSessionConfigWithOrigins(dir, gPath, { includeProjectConfig: true }),
          (err: unknown) => err instanceof McpError && err.code === "config",
        );

        await rm(join(dir, ".pi", "mcp.json"), { force: true });
        await writeFile(gPath, payload);
        await assert.rejects(
          () => loadSessionConfigWithOrigins(dir, gPath, { includeProjectConfig: true }),
          (err: unknown) => err instanceof McpError && err.code === "config",
        );
      }
    });
  });
});
