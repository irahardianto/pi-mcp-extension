import type { RegisteredMcpServer } from "@earendil-works/pi-coding-agent";
import { it } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import extension from "../src/index.js";
import { statePath } from "../src/auth-lock.js";
import { McpOAuthProvider } from "../src/oauth-provider.js";
import { createMockExtension, createMockContext } from "./helpers/mock-extension.js";

const mockServerPath = join(dirname(fileURLToPath(import.meta.url)), "mock-server.ts");
const tsxEsmLoader = import.meta.resolve("tsx/esm");

function stdioServer(): RegisteredMcpServer["config"] {
  return { command: "node", args: ["--import", tsxEsmLoader, mockServerPath] };
}

/** Silence the headless diagnostic fallback (`console.error`) around an expected failure. */
async function withoutStderr<T>(run: () => Promise<T>): Promise<T> {
  const original = console.error;
  console.error = () => {};
  try {
    return await run();
  } finally {
    console.error = original;
  }
}

/** The `/mcp <name>` detail notification, ignoring unrelated diagnostics. */
function detailFor(messages: string[], serverName: string): string {
  return messages.find((message) => message.includes(`Server: ${serverName}\n`)) ?? "";
}

async function readStatusRows(
  tools: ReturnType<typeof createMockExtension>["tools"],
  ctx: ReturnType<typeof createMockContext>,
): Promise<Array<{ name: string; source?: string; auth?: string; error?: string; instructions?: string }>> {
  const result = await tools.get("mcp_status").execute("", {}, undefined, undefined, ctx);
  return JSON.parse(result.content[0].text);
}

it("reports config provenance, tool activation, and an untrusted project in /mcp <name> and mcp_status", async () => {
  const dir = await mkdtemp(join(tmpdir(), "pi-mcp-status-provenance-"));
  const mockExt = createMockExtension({
    mcpServers: [
      { name: "ext-srv", config: stdioServer(), extensionPath: "/ext/a.ts" },
      { name: "shared-srv", config: stdioServer(), extensionPath: "/ext/a.ts" },
    ],
  });
  const commands = mockExt.commands;
  const tools = mockExt.tools;
  const events = mockExt.events;
  const messages: string[] = [];
  const ui = { notify: (message: string) => messages.push(message) };
  const ctx = createMockContext({ cwd: dir, hasUI: true, isProjectTrusted: true, ui });
  const detail = async (serverName: string, target: typeof ctx): Promise<string> => {
    messages.length = 0;
    await commands.get("mcp").handler(serverName, target);
    return detailFor(messages, serverName);
  };

  try {
    await mkdir(join(dir, ".pi"));
    await writeFile(
      join(dir, "global.json"),
      JSON.stringify({
        settings: { maxRetries: 0 },
        mcpServers: { "global-srv": stdioServer(), "shared-srv": stdioServer() },
      }),
    );
    await writeFile(
      join(dir, ".pi", "mcp.json"),
      JSON.stringify({
        settings: { maxRetries: 0 },
        mcpServers: { "project-srv": stdioServer(), "shared-srv": stdioServer() },
      }),
    );

    await extension(mockExt.api, { bootstrapCwd: dir, globalConfigPath: join(dir, "global.json") });
    await events.get("session_start")({}, ctx);

    const projectDetail = await detail("project-srv", ctx);
    assert.match(projectDetail, /^Source: project$/m);
    assert.match(projectDetail, /^Transport: stdio$/m);
    assert.match(projectDetail, /^Lifecycle: lazy$/m);
    assert.match(projectDetail, /^Tools: 0\/0 active$/m);
    assert.match(await detail("global-srv", ctx), /^Source: global$/m);
    assert.match(await detail("shared-srv", ctx), /^Source: project$/m);
    assert.match(await detail("ext-srv", ctx), /^Source: extension$/m);

    const rows = await readStatusRows(tools, ctx);
    assert.deepEqual(
      Object.fromEntries(rows.map((row) => [row.name, row.source])),
      {
        "global-srv": "global",
        "project-srv": "project",
        "shared-srv": "project",
        "ext-srv": "extension",
      },
    );

    // A connected server reports its live activation counts in the detail view.
    await tools.get("mcp_connect").execute("", { name: "ext-srv" }, undefined, undefined, ctx);
    const discovered = mockExt.activeTools.length;
    assert.ok(discovered > 0);
    const connectedDetail = await detail("ext-srv", ctx);
    assert.match(connectedDetail, new RegExp(`^Tools: ${discovered}/${discovered} active$`, "m"));
    assert.match(connectedDetail, /^State:  ready$/m);
    assert.doesNotMatch(connectedDetail, /^OAuth:/m);

    // An untrusted project drops its servers, falls back to the global entry for a shared name,
    // and explains in the detail view why .pi/mcp.json was not loaded.
    const untrusted = createMockContext({ cwd: dir, hasUI: true, isProjectTrusted: false, ui });
    await events.get("session_start")({}, untrusted);
    const untrustedDetail = await detail("global-srv", untrusted);
    assert.match(untrustedDetail, /^Project config: not loaded .*not trusted/m);
    assert.match(await detail("shared-srv", untrusted), /^Source: global$/m);

    messages.length = 0;
    await commands.get("mcp").handler("project-srv", untrusted);
    assert.ok(messages.some((message) => /No server named "project-srv"/.test(message)));
    const untrustedRows = await readStatusRows(tools, untrusted);
    assert.deepEqual(
      Object.fromEntries(untrustedRows.map((row) => [row.name, row.source])),
      { "global-srv": "global", "shared-srv": "global", "ext-srv": "extension" },
    );
  } finally {
    await events.get("session_shutdown")?.({}, ctx);
    await rm(dir, { recursive: true, force: true });
  }
});

it("surfaces sanitized server instructions after connecting and drops them after stopping", async () => {
  const dir = await mkdtemp(join(tmpdir(), "pi-mcp-status-instructions-"));
  const mockExt = createMockExtension();
  const messages: string[] = [];
  const ctx = createMockContext({ cwd: dir, hasUI: true, ui: { notify: (message: string) => messages.push(message) } });
  const expected = "Search first. api_key=[REDACTED]; then read.";
  try {
    await writeFile(join(dir, "global.json"), JSON.stringify({
      mcpServers: {
        guided: {
          ...stdioServer(),
          lifecycle: "lazy",
          env: { MOCK_INSTRUCTIONS: "  Search\u001b[31m first\u001b[0m.\napi_key=fixture-value; then read.  " },
        },
      },
    }));
    await extension(mockExt.api, { bootstrapCwd: dir, globalConfigPath: join(dir, "global.json") });
    await mockExt.events.get("session_start")({}, ctx);
    assert.equal(Object.hasOwn((await readStatusRows(mockExt.tools, ctx))[0] ?? {}, "instructions"), false);
    const connected = await mockExt.tools.get("mcp_connect").execute("", { name: "guided" }, undefined, undefined, ctx);
    assert.ok(connected.content[0].text.endsWith(`\nInstructions: ${expected}`));
    assert.equal((await readStatusRows(mockExt.tools, ctx))[0]?.instructions, expected);
    await mockExt.commands.get("mcp").handler("guided", ctx);
    assert.ok(detailFor(messages, "guided").includes(`\nInstructions: ${expected}\n`));
    assert.equal(messages.join("\n").includes("fixture-value"), false);
    await mockExt.commands.get("mcp:stop").handler("guided", ctx);
    assert.equal(Object.hasOwn((await readStatusRows(mockExt.tools, ctx))[0] ?? {}, "instructions"), false);
  } finally {
    await mockExt.events.get("session_shutdown")?.({}, ctx);
    await rm(dir, { recursive: true, force: true });
  }
});

it("surfaces a failure hint and keeps a corrupt OAuth state file isolated in /mcp <name>", async () => {
  const { startFakeOAuthServer } = await import("./helpers/fake-oauth-server.js");
  const dir = await mkdtemp(join(tmpdir(), "pi-mcp-status-failure-"));
  const authDir = join(dir, "auth");
  const fakeServer = await startFakeOAuthServer({ serverName: "oauth-srv", toolName: "oauth_echo" });
  const mockExt = createMockExtension();
  const commands = mockExt.commands;
  const tools = mockExt.tools;
  const events = mockExt.events;
  const messages: string[] = [];
  const ctx = createMockContext({
    cwd: dir,
    hasUI: true,
    ui: {
      notify: (message: string) => messages.push(message),
      select: (_title: string, _options: string[], opts?: { signal?: AbortSignal }) =>
        new Promise<string | undefined>((resolve) => {
          opts?.signal?.addEventListener("abort", () => resolve(undefined), { once: true });
        }),
    },
  });
  const detail = async (serverName: string): Promise<string> => {
    messages.length = 0;
    await commands.get("mcp").handler(serverName, ctx);
    return detailFor(messages, serverName);
  };

  try {
    await mkdir(join(dir, ".pi"));
    await mkdir(authDir, { recursive: true });
    await writeFile(
      join(dir, ".pi", "mcp.json"),
      JSON.stringify({
        settings: { maxRetries: 0 },
        mcpServers: {
          broken: { command: "missing-pi-mcp-executable", lifecycle: "lazy" },
          "oauth-srv": { transport: "streamable-http", url: fakeServer.mcpUrl, auth: { type: "oauth" }, lifecycle: "lazy" },
          "oauth-good": { transport: "streamable-http", url: fakeServer.mcpUrl, auth: { type: "oauth" }, lifecycle: "lazy" },
        },
      }),
    );

    // Corrupt stored state for one server, valid stored tokens for another.
    await writeFile(statePath("oauth-srv", authDir), "{corrupt-json-state", "utf8");
    const provider = new McpOAuthProvider({ serverName: "oauth-good", authConfig: { type: "oauth" }, storageDir: authDir });
    await provider.saveTokens({ access_token: "stored-token", token_type: "Bearer" });

    await extension(mockExt.api, {
      bootstrapCwd: dir,
      globalConfigPath: join(dir, "no-global.json"),
      authStorageDir: authDir,
      browserOpen: fakeServer.browserOpen,
    });
    await events.get("session_start")({}, ctx);

    await assert.rejects(
      tools.get("mcp_connect").execute("", { name: "broken" }, undefined, undefined, ctx),
      /MCP connection failed/,
    );
    const brokenDetail = await detail("broken");
    assert.match(brokenDetail, /^Last error: .+$/m);
    assert.match(brokenDetail, /^Hint: run with PI_MCP_DEBUG=1 pi/m);
    assert.match(brokenDetail, /^Source: project$/m);

    // A corrupt state file is reported as backed up, and never breaks the view.
    const corruptDetail = await detail("oauth-srv");
    assert.match(corruptDetail, /^OAuth: corrupt state file backed up \(re-auth required\)$/m);
    assert.match(await detail("oauth-good"), /^OAuth: credentials stored$/m);

    // Reading the corrupt file backs it up and deletes it, so re-seed it before
    // asserting that the same isolation holds for the mcp_status tool.
    await writeFile(statePath("oauth-srv", authDir), "{corrupt-json-state", "utf8");
    const rows = await readStatusRows(tools, ctx);
    const byName = new Map(rows.map((row) => [row.name, row]));
    assert.equal(byName.get("oauth-srv")?.auth, "corrupt state file backed up (re-auth required)");
    assert.equal(byName.get("oauth-good")?.auth, "credentials stored");
    assert.equal(byName.get("broken")?.error, "Connection failed; use mcp_connect to retry");
  } finally {
    await events.get("session_shutdown")?.({}, ctx);
    await fakeServer.close();
    await rm(dir, { recursive: true, force: true });
  }
});

it("points a headless authorization failure at /mcp:auth", async () => {
  const { createServer } = await import("node:http");
  const dir = await mkdtemp(join(tmpdir(), "pi-mcp-status-auth-"));
  let base = "";
  const listener = createServer((req, res) => {
    if (req.url?.startsWith("/.well-known/oauth-protected-resource")) {
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify({ resource: `${base}/mcp`, authorization_servers: [base] }));
    } else if (req.url === "/.well-known/oauth-authorization-server") {
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify({ issuer: base, authorization_endpoint: `${base}/authorize`, token_endpoint: `${base}/token`, response_types_supported: ["code"], code_challenge_methods_supported: ["S256"] }));
    } else {
      res.writeHead(401, { "WWW-Authenticate": "Bearer" });
      res.end("auth required");
    }
  });
  await new Promise<void>((resolve) => listener.listen(0, "127.0.0.1", resolve));
  const address = listener.address();
  assert.ok(address && typeof address === "object");
  base = `http://127.0.0.1:${address.port}`;
  const mockExt = createMockExtension();
  const commands = mockExt.commands;
  const tools = mockExt.tools;
  const events = mockExt.events;
  const messages: string[] = [];
  const ctx = createMockContext({
    cwd: dir,
    hasUI: false,
    ui: { notify: (message: string) => messages.push(message) },
  });

  try {
    await mkdir(join(dir, ".pi"));
    await writeFile(
      join(dir, ".pi", "mcp.json"),
      JSON.stringify({
        settings: { maxRetries: 0 },
        mcpServers: {
          headless: { transport: "streamable-http", url: `${base}/mcp`, auth: { type: "oauth", clientId: "local" }, lifecycle: "lazy" },
        },
      }),
    );
    await extension(mockExt.api, {
      bootstrapCwd: dir,
      globalConfigPath: join(dir, "no-global.json"),
      authStorageDir: join(dir, "auth"),
    });
    await events.get("session_start")({}, ctx);
    await withoutStderr(() => assert.rejects(
      tools.get("mcp_connect").execute("", { name: "headless" }, undefined, undefined, ctx),
      /requires an interactive Pi session/,
    ));

    messages.length = 0;
    await withoutStderr(() => commands.get("mcp").handler("headless", ctx));
    const detail = detailFor(messages, "headless");
    assert.match(detail, /^OAuth: authorization may be required$/m);
    assert.match(detail, /^Hint: run \/mcp:auth headless \(or \/mcp:auth headless --reset if stored credentials expired\)$/m);
  } finally {
    await events.get("session_shutdown")?.({}, ctx);
    await new Promise<void>((resolve) => listener.close(() => resolve()));
    await rm(dir, { recursive: true, force: true });
  }
});

for (const { label, name, buildServer } of [
  {
    label: "non-OAuth streamable-http server",
    name: "plain http server",
    buildServer: (port: number) => ({ transport: "streamable-http", url: `http://127.0.0.1:${port}/mcp` }),
  },
  {
    label: "non-OAuth sse server",
    name: "plain sse server",
    buildServer: (port: number) => ({ transport: "sse", url: `http://127.0.0.1:${port}/sse` }),
  },
  {
    label: "non-OAuth stdio server",
    name: "plain stdio server",
    buildServer: (port: number) => ({
      transport: "stdio",
      command: process.execPath,
      args: [
        "-e",
        "import('node:http').then((h) => h.get(process.argv[1]).on('error', () => {})); setInterval(() => {}, 1000);",
        `http://127.0.0.1:${port}/stdio-ready`,
      ],
    }),
  },
  {
    label: "OAuth server cancelled before interactive authorization starts",
    name: "OAuth server",
    buildServer: (port: number) => ({
      transport: "streamable-http",
      url: `http://127.0.0.1:${port}/mcp`,
      auth: { type: "oauth" },
    }),
  },
] as const) {
  it(`reports an informational connection cancelled notification when /mcp:stop cancels /mcp:start for ${label}`, async () => {
    const { createServer } = await import("node:http");
    const dir = await mkdtemp(join(tmpdir(), "pi-mcp-status-cancel-"));
    let markRequestReached!: () => void;
    const requestReached = new Promise<void>((resolve) => { markRequestReached = resolve; });
    const listener = createServer(() => markRequestReached());
    const { api, commands, events } = createMockExtension();
    const notifications: { message: string; level: string | undefined }[] = [];
    const ctx = createMockContext({
      cwd: dir,
      hasUI: true,
      ui: { notify: (message, level) => notifications.push({ message, level }) },
    });

    try {
      await new Promise<void>((resolve) => listener.listen(0, "127.0.0.1", resolve));
      const address = listener.address();
      assert.ok(address && typeof address === "object");
      const configPath = join(dir, "mcp.json");
      await writeFile(configPath, JSON.stringify({
        settings: { maxRetries: 0, requestTimeoutMs: 5000 },
        mcpServers: { [name]: buildServer(address.port) },
      }));
      await extension(api, { bootstrapCwd: dir, globalConfigPath: configPath, authStorageDir: join(dir, "auth") });
      await events.get("session_start")({}, ctx);

      const start = commands.get("mcp:start").handler(name, ctx);
      const inFlight = await Promise.race([
        requestReached.then(() => true),
        start.then(() => false),
      ]);
      assert.ok(inFlight, "The connection must still be in flight when stopped");
      await commands.get("mcp:stop").handler(name, ctx);
      await start;

      assert.deepEqual(notifications.sort((a, b) => a.message.localeCompare(b.message)), [
        { message: `pi-mcp: Connection cancelled for ${name}`, level: "info" },
        { message: `pi-mcp: Stopped ${name}`, level: "info" },
      ]);
    } finally {
      await events.get("session_shutdown")?.({}, ctx);
      listener.closeAllConnections();
      await new Promise<void>((resolve) => listener.close(() => resolve()));
      await rm(dir, { recursive: true, force: true });
    }
  });
}

it("reports an informational authentication cancelled notification when /mcp:stop cancels /mcp:start during interactive OAuth", async () => {
  const { createServer } = await import("node:http");
  const dir = await mkdtemp(join(tmpdir(), "pi-mcp-status-cancel-oauth-"));
  let base = "";
  const listener = createServer((req, res) => {
    res.setHeader("content-type", "application/json");
    if (req.url?.startsWith("/.well-known/oauth-protected-resource")) {
      res.end(JSON.stringify({ resource: `${base}/mcp`, authorization_servers: [base] }));
    } else if (req.url === "/.well-known/oauth-authorization-server") {
      res.end(JSON.stringify({
        issuer: base,
        authorization_endpoint: `${base}/authorize`,
        token_endpoint: `${base}/token`,
        response_types_supported: ["code"],
        code_challenge_methods_supported: ["S256"],
      }));
    } else {
      res.writeHead(401, { "WWW-Authenticate": "Bearer" });
      res.end();
    }
  });
  let markAuthOpened!: () => void;
  const authOpened = new Promise<void>((resolve) => { markAuthOpened = resolve; });
  const { api, commands, events } = createMockExtension();
  const notifications: { message: string; level: string | undefined }[] = [];
  const ctx = createMockContext({
    cwd: dir,
    hasUI: true,
    ui: {
      notify: (message, level) => notifications.push({ message, level }),
      select: () => new Promise(() => {}),
    },
  });

  try {
    await new Promise<void>((resolve) => listener.listen(0, "127.0.0.1", resolve));
    const address = listener.address();
    assert.ok(address && typeof address === "object");
    base = `http://127.0.0.1:${address.port}`;
    const configPath = join(dir, "mcp.json");
    await writeFile(configPath, JSON.stringify({
      settings: { maxRetries: 0, requestTimeoutMs: 5000 },
      mcpServers: {
        "OAuth server": {
          transport: "streamable-http",
          url: `${base}/mcp`,
          auth: { type: "oauth", clientId: "test-client" },
        },
      },
    }));
    await extension(api, {
      bootstrapCwd: dir,
      globalConfigPath: configPath,
      authStorageDir: join(dir, "auth"),
      browserOpen: () => markAuthOpened(),
    });
    await events.get("session_start")({}, ctx);

    const start = commands.get("mcp:start").handler("OAuth server", ctx);
    const inAuth = await Promise.race([
      authOpened.then(() => true),
      start.then(() => false),
    ]);
    assert.ok(inAuth, "Interactive OAuth must be in flight when stopped");
    notifications.length = 0;
    await commands.get("mcp:stop").handler("OAuth server", ctx);
    await start;

    assert.deepEqual(notifications.sort((a, b) => a.message.localeCompare(b.message)), [
      { message: "pi-mcp: Authentication cancelled for OAuth server", level: "info" },
      { message: "pi-mcp: Stopped OAuth server", level: "info" },
    ]);
  } finally {
    await events.get("session_shutdown")?.({}, ctx);
    listener.closeAllConnections();
    await new Promise<void>((resolve) => listener.close(() => resolve()));
    await rm(dir, { recursive: true, force: true });
  }
});
