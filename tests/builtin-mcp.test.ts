import { after, describe, it } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import extension from "../src/index.js";
import { hasBuiltinMcpPreference, patchBuiltinMcp } from "../src/builtin-mcp.js";
import { disableBuiltinOption, keepBuiltinOption } from "../src/builtin-mcp-setup.js";
import { createMockContext, createMockExtension } from "./helpers/mock-extension.js";

const INSTALLED = { theme: "dark", packages: ["npm:pi-mcp-extension"], extensions: ["./mine.ts"] };
const dirs: string[] = [];
async function until(done: () => boolean, what: string): Promise<void> {
  const deadline = Date.now() + 5_000;
  while (!done()) {
    assert.ok(Date.now() < deadline, `timed out waiting for ${what}`);
    await new Promise(setImmediate);
  }
}
after(() => Promise.all(dirs.map((dir) => rm(dir, { recursive: true, force: true }))));

/** The real extension entry and Pi's real SettingsManager, on a temporary agent directory. */
async function start(settings: unknown, opts: { answer?: string; hasUI?: boolean; pi1x?: boolean; servers?: object; scope?: string } = {}) {
  const dir = await mkdtemp(join(tmpdir(), "pi-mcp-builtin-"));
  dirs.push(dir);
  const file = join(dir, "settings.json");
  await writeFile(file, typeof settings === "string" ? settings : JSON.stringify(settings));
  if (opts.servers) await writeFile(join(dir, "mcp.json"), JSON.stringify({ mcpServers: opts.servers }));
  const asks: string[][] = [];
  const notes: string[] = [];
  const ctx = createMockContext({
    cwd: dir,
    hasUI: opts.hasUI ?? true,
    ui: {
      notify: (message: string) => {
        notes.push(message);
      },
      select: async (_title, options) => {
        asks.push(options);
        return opts.answer;
      },
    },
  });
  const launch = async () => {
    const mock = createMockExtension();
    if (opts.pi1x !== false) Object.assign(mock.api, { registerMcpServer: () => () => {} });
    Object.assign(mock.api, {
      getCommands: () => [{ name: "mcp:builtin", sourceInfo: { scope: opts.scope ?? "user" } }],
    });
    await extension(mock.api, {
      bootstrapCwd: dir,
      globalConfigPath: join(dir, "mcp.json"),
      authStorageDir: join(dir, "auth"),
      settingsDir: dir,
      argv: [],
    });
    return mock;
  };
  const mock = await launch();
  return {
    dir, ctx, asks, notes, mock, launch,
    read: async () => JSON.parse(await readFile(file, "utf8")) as Record<string, unknown>,
    raw: () => readFile(file, "utf8"),
    status: async (target = mock) => {
      await target.commands.get("mcp").handler("", ctx);
      return notes.at(-1) ?? "";
    },
    builtin: (args: string) => mock.commands.get("mcp:builtin").handler(args, ctx),
  };
}

describe("builtin:mcp settings policy (#400)", () => {
  it("treats every exact entry and any exclude glob as a preference", () => {
    for (const entry of [
      "builtin:mcp", "-builtin:mcp", "+builtin:mcp", "!builtin:mcp", "-./builtin:mcp",
      "!builtin:*", "!builtin:m*", "!builtin:???", "!builtin:{mcp,codemode}", "!*", "!!old.ts", "!builtin\\:mcp",
    ]) {
      assert.equal(hasBuiltinMcpPreference(["./a.ts", entry]), true, entry);
    }
    assert.equal(hasBuiltinMcpPreference(["-builtin:codemode", "./builtin:mcp-notes.ts", "!old.ts"]), false);
  });

  it("writes one explicit entry, keeps the rest in order, and is idempotent", () => {
    const disabled = patchBuiltinMcp(["./a.ts", "+builtin:mcp", "-./builtin:mcp", "-builtin:codemode"], "disable");
    assert.deepEqual(disabled, ["./a.ts", "-builtin:codemode", "-builtin:mcp"]);
    assert.deepEqual(patchBuiltinMcp(disabled, "disable"), disabled);
    assert.deepEqual(patchBuiltinMcp(disabled, "enable"), ["./a.ts", "-builtin:codemode", "+builtin:mcp"]);
    assert.deepEqual(patchBuiltinMcp(["!builtin:m*"], "enable"), ["!builtin:m*", "+builtin:mcp"]);
  });
});

describe("builtin:mcp setup prompt (#400)", () => {
  it("disables after consent, keeps other settings, and does not ask again", async () => {
    const t = await start(INSTALLED, { answer: disableBuiltinOption });
    await t.mock.events.get("session_start")({ reason: "startup" }, t.ctx);
    assert.match(t.notes[0] ?? "", /disabled in settings\.json\. Run \/reload/);
    assert.deepEqual(await t.read(), { ...INSTALLED, extensions: ["./mine.ts", "-builtin:mcp"] });

    const next = await t.launch();
    await next.events.get("session_start")({ reason: "startup" }, t.ctx);
    assert.equal(t.asks.length, 1);
  });

  it("remembers 'keep as-is' without touching settings.json", async () => {
    const t = await start(INSTALLED, { answer: keepBuiltinOption });
    const before = await t.raw();
    await t.mock.events.get("session_start")({ reason: "startup" }, t.ctx);
    assert.equal(await t.raw(), before);

    const next = await t.launch();
    await next.events.get("session_start")({ reason: "startup" }, t.ctx);
    assert.doesNotMatch(await t.status(next), /built-in MCP/);
    assert.equal(t.asks.length, 1);
  });

  it("changes nothing when the dialog is closed, and asks once per launch", async () => {
    const t = await start(INSTALLED);
    const before = await t.raw();
    await t.mock.events.get("session_start")({ reason: "startup" }, t.ctx);
    await t.mock.events.get("session_start")({ reason: "new" }, t.ctx);
    assert.match(await t.status(), /Run \/mcp:builtin disable/);
    assert.equal(t.asks.length, 1);
    assert.equal(await t.raw(), before);
  });

  it("never shares the screen with a sign-in prompt, whichever comes first", async () => {
    const unauthorized = createServer((_req, res) => res.writeHead(401, { "WWW-Authenticate": "Bearer" }).end());
    await new Promise<void>((resolve) => unauthorized.listen(0, "127.0.0.1", resolve));
    after(() => unauthorized.close());
    const url = `http://127.0.0.1:${(unauthorized.address() as AddressInfo).port}/mcp`;
    const remote = { url, auth: { type: "oauth" }, lifecycle: "eager" };
    const t = await start(INSTALLED, { servers: { first: remote } });
    const shown: string[] = [];
    let open = 0;
    let answer = (): void => {};
    // Like Pi: one slot, and only an answer or the dialog's own signal settles it.
    t.ctx.ui.select = (title, _options, dialog) => {
      shown.push(title);
      assert.equal(++open, 1, `${title} displaced an open dialog`);
      return new Promise((resolve) => {
        answer = () => { open = 0; resolve(undefined); };
        dialog?.signal?.addEventListener("abort", answer, { once: true });
      });
    };
    const started = t.mock.events.get("session_start")({ reason: "startup" }, t.ctx);
    await until(() => shown.length === 1, "the first sign-in");
    assert.match(shown[0] ?? "", /first/);
    answer();
    await started;
    assert.equal(shown.length, 1);
    void t.mock.events.get("session_start")({ reason: "startup" }, t.ctx);
    await until(() => shown.length === 2, "the question");
    assert.match(shown[1] ?? "", /built-in MCP/);

    const servers = [{ name: "second", config: remote, extensionPath: "/ext/a.ts" }];
    Object.assign(t.mock.api, { getMcpServers: () => servers });
    void t.mock.events.get("mcp_servers_change")({ servers }, t.ctx);
    await until(() => shown.some((title) => title.includes("second")), "the late sign-in");
    await t.mock.events.get("session_shutdown")({}, t.ctx);
  });

  it("does not hold up RPC startup, where replies are read only afterwards", async () => {
    const t = await start(INSTALLED);
    Object.assign(t.ctx, { mode: "rpc" });
    let shown = false;
    t.ctx.ui.select = () => new Promise(() => { shown = true; });
    await t.mock.events.get("session_start")({ reason: "startup" }, t.ctx);
    await until(() => shown, "the question");
  });

  it("keeps a preference written while the question was open", async () => {
    const t = await start(INSTALLED);
    t.ctx.ui.select = async () => {
      await writeFile(join(t.dir, "settings.json"), JSON.stringify({ extensions: ["+builtin:mcp", "./peer.ts"] }));
      return disableBuiltinOption;
    };
    await t.mock.events.get("session_start")({ reason: "startup" }, t.ctx);
    assert.deepEqual(t.notes, []);
    assert.deepEqual((await t.read()).extensions, ["+builtin:mcp", "./peer.ts"]);
  });

  it("never asks headless runs, one-run trials, or users with an explicit entry", async () => {
    const cases = [
      { settings: INSTALLED, hasUI: false },
      { settings: INSTALLED, hasUI: true, scope: "temporary" },
      { settings: INSTALLED, hasUI: true, scope: "project" },
      { settings: { ...INSTALLED, extensions: ["+builtin:mcp"] }, hasUI: true },
    ];
    for (const { settings, ...opts } of cases) {
      const t = await start(settings, { ...opts, answer: disableBuiltinOption });
      const before = await t.raw();
      await t.mock.events.get("session_start")({ reason: "startup" }, t.ctx);
      await t.status();
      assert.equal(t.asks.length, 0);
      assert.equal(await t.raw(), before);
    }
  });
});

describe("/mcp:builtin (#400)", () => {
  it("disables, restores, and rejects anything else", async () => {
    const t = await start({ extensions: ["./mine.ts"] });
    await t.builtin("disable");
    assert.deepEqual((await t.read()).extensions, ["./mine.ts", "-builtin:mcp"]);
    await t.builtin("enable");
    assert.deepEqual((await t.read()).extensions, ["./mine.ts", "+builtin:mcp"]);
    await t.builtin("off");
    assert.equal(t.notes.at(-1), "Usage: /mcp:builtin <enable|disable>");
  });

  it("reports a malformed settings.json instead of rewriting it or claiming success", async () => {
    for (const text of ['{ "extensions": [', '[{ "theme": "dark" }]', '{ "extensions": "x" }']) {
      const t = await start(text);
      await t.builtin("disable");
      assert.match(t.notes.at(-1) ?? "", /Could not disable Pi's built-in MCP: .*settings\.json/, text);
      assert.equal(await t.raw(), text);
    }
  });

  it("is absent before Pi 1.x", async () => {
    const t = await start(INSTALLED, { pi1x: false });
    assert.equal(t.mock.commands.has("mcp:builtin"), false);
    await t.mock.events.get("session_start")({ reason: "startup" }, t.ctx);
    assert.doesNotMatch(await t.status(), /built-in MCP/);
    assert.equal(t.asks.length, 0);
  });
});
