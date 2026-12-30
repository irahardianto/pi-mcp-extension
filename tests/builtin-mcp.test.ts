import { after, describe, it } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { minimatch } from "minimatch";
import extension from "../src/index.js";
import {
  builtinMcpActionCompletions,
  hasBuiltinMcpPreference,
  patchBuiltinMcp,
} from "../src/builtin-mcp.js";
import {
  BuiltinMcpSetup,
  createBuiltinMcpSetupDeps,
  disableBuiltinOption,
  keepBuiltinOption,
} from "../src/builtin-mcp-setup.js";
import { ConnectionCoordinator } from "../src/connection-coordinator.js";
import { DEBUG_LOG_FILE_NAME, DebugLog, setDebugLog } from "../src/debug-log.js";
import { ServerManager } from "../src/server-manager.js";
import { OptionalDialogSlot } from "../src/startup-auth.js";
import { ToolBridge } from "../src/tool-bridge.js";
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

interface StartOptions {
  answer?: string;
  hasUI?: boolean;
  pi1x?: boolean;
  servers?: object;
  scope?: string;
  getCommands?: (() => unknown[]) | null;
  settingsSubdir?: string;
}

/** The real extension entry and Pi's real SettingsManager, on a temporary agent directory. */
async function start(settings: unknown, opts: StartOptions = {}) {
  const rootDir = await mkdtemp(join(tmpdir(), "pi-mcp-builtin-"));
  dirs.push(rootDir);
  const dir = opts.settingsSubdir ? join(rootDir, opts.settingsSubdir) : rootDir;
  const file = join(dir, "settings.json");
  if (settings !== undefined) {
    await writeFile(file, typeof settings === "string" ? settings : JSON.stringify(settings));
  }
  if (opts.servers) await writeFile(join(rootDir, "mcp.json"), JSON.stringify({ mcpServers: opts.servers }));
  const asks: string[][] = [];
  const notes: string[] = [];
  const ctx = createMockContext({
    cwd: rootDir,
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
    if (opts.getCommands === null) {
      Object.assign(mock.api, { getCommands: undefined });
    } else if (opts.getCommands) {
      Object.assign(mock.api, { getCommands: opts.getCommands });
    } else {
      Object.assign(mock.api, {
        getCommands: () => [
          { name: "mcp:builtin", source: "extension", sourceInfo: { scope: opts.scope ?? "user" } },
        ],
      });
    }
    await extension(mock.api, {
      bootstrapCwd: rootDir,
      globalConfigPath: join(rootDir, "mcp.json"),
      authStorageDir: join(rootDir, "auth"),
      settingsDir: dir,
      argv: [],
    });
    return mock;
  };
  const mock = await launch();
  return {
    dir,
    ctx,
    asks,
    notes,
    mock,
    launch,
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
  it("matches exact entries and only ! exclude globs that actually cover builtin:mcp", () => {
    for (const entry of [
      "builtin:mcp",
      "-builtin:mcp",
      "+builtin:mcp",
      "!builtin:mcp",
      "-./builtin:mcp",
      "!builtin:*",
      "!builtin:m*",
      "!builtin:???",
      "!builtin:{mcp,codemode}",
      "!builtin:{l..n}cp",
      "!builtin:{z..a}cp",
      "!builtin:[lm]cp",
      "!builtin:[^x]cp",
      "!builtin:[!x]cp",
      "!*",
      "!**",
      "!**/*",
      "!**/builtin:mcp",
      "!**/builtin:*",
      "!!old.ts",
      "!builtin\\:mcp",
      "!{builtin:mcp,other.ts}",
      "!builtin:!(codemode)",
      "!builtin:+([a-z])",
      "!builtin:*(m|c|p)",
      "!builtin:?(x)mcp",
      "!builtin:@(mcp|codemode)",
    ]) {
      assert.equal(hasBuiltinMcpPreference(["./a.ts", entry], { isWindows: false }), true, entry);
    }

    for (const entry of [
      "-builtin:codemode",
      "./builtin:mcp-notes.ts",
      "!./builtin:mcp",
      "!old.ts",
      "!./experimental/*.ts",
      "!*.draft.ts",
      "!*.ts",
      "!**/*.test.ts",
      "!extensions/*.ts",
      "!foo/*",
      "!builtin:codemode*",
      "!builtin:tool-*",
      "!builtin:{codemode,tool-search}",
      "!builtin:{a..l}cp",
      "!builtin:!(mcp)",
      "!builtin:@(codemode|tool-search)",
      "!",
      "!!",
      "!!builtin:mcp",
    ]) {
      assert.equal(hasBuiltinMcpPreference(["./a.ts", entry], { isWindows: false }), false, entry);
    }

    // Windows backslash path-separator normalization matches Pi's toPosixPath() before minimatch.
    for (const entry of ["!**\\builtin:mcp", "!**\\builtin:*", "!**\\*", "-.\\builtin:mcp", "+.\\builtin:mcp"]) {
      assert.equal(hasBuiltinMcpPreference([entry], { isWindows: true }), true, `win32 true: ${entry}`);
    }
    for (const entry of ["!.\\experimental\\*.ts", "!foo\\builtin:mcp", "!**\\*.test.ts", "!builtin\\:mcp"]) {
      assert.equal(hasBuiltinMcpPreference([entry], { isWindows: true }), false, `win32 false: ${entry}`);
    }

    // Verify glob patterns stay aligned with Pi's real minimatch behavior on "builtin:mcp".
    for (const glob of [
      "builtin:*",
      "builtin:m*",
      "builtin:???",
      "builtin:{mcp,codemode}",
      "builtin:{l..n}cp",
      "builtin:{a..l}cp",
      "builtin:[lm]cp",
      "*",
      "**",
      "**/*",
      "**/builtin:mcp",
      "!old.ts",
      "!builtin:mcp",
      "builtin\\:mcp",
      "./builtin:mcp",
      "./experimental/*.ts",
      "*.draft.ts",
      "**/*.test.ts",
      "builtin:codemode*",
      "builtin:{codemode,tool-search}",
      "builtin:!(codemode)",
      "builtin:!(mcp)",
    ]) {
      assert.equal(
        hasBuiltinMcpPreference([`!${glob}`], { isWindows: false }),
        minimatch("builtin:mcp", glob),
        `minimatch parity for !${glob}`,
      );
    }

    // Excessive brace expansion fails closed as a preference without exponential blowup,
    // and deeply nested extglob repetition stays memoized and fast.
    assert.equal(hasBuiltinMcpPreference(["!{a,b}{a,b}{a,b}{a,b}{a,b}{a,b}{a,b}"]), true);
    let nested = "*";
    for (let i = 0; i < 6; i++) nested = `+(${nested})y`;
    assert.equal(hasBuiltinMcpPreference([`!+(${nested}|*)x`]), false);
  });

  it("writes one explicit entry, keeps the rest in order, and is idempotent", () => {
    const disabled = patchBuiltinMcp(["./a.ts", "+builtin:mcp", "-./builtin:mcp", "-builtin:codemode"], "disable");
    assert.deepEqual(disabled, ["./a.ts", "-builtin:codemode", "-builtin:mcp"]);
    assert.deepEqual(patchBuiltinMcp(disabled, "disable"), disabled);
    assert.deepEqual(patchBuiltinMcp(disabled, "enable"), ["./a.ts", "-builtin:codemode", "+builtin:mcp"]);
    assert.deepEqual(patchBuiltinMcp(["!builtin:m*"], "enable"), ["!builtin:m*", "+builtin:mcp"]);
  });

  it("provides /mcp:builtin tab completions with trimStart and null on no matches", () => {
    assert.deepEqual(builtinMcpActionCompletions(""), [
      { value: "enable", label: "enable" },
      { value: "disable", label: "disable" },
    ]);
    assert.deepEqual(builtinMcpActionCompletions("  "), [
      { value: "enable", label: "enable" },
      { value: "disable", label: "disable" },
    ]);
    assert.deepEqual(builtinMcpActionCompletions("  dis"), [{ value: "disable", label: "disable" }]);
    assert.deepEqual(builtinMcpActionCompletions("en"), [{ value: "enable", label: "enable" }]);
    assert.equal(builtinMcpActionCompletions("enable "), null);
    assert.equal(builtinMcpActionCompletions("off"), null);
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

  it("still prompts when settings.json only excludes unrelated local extension globs", async () => {
    const settings = { ...INSTALLED, extensions: ["!./experimental/*.ts", "!*.draft.ts"] };
    const t = await start(settings, { answer: disableBuiltinOption });
    assert.match(await t.status(), /Run \/mcp:builtin disable/);
    await t.mock.events.get("session_start")({ reason: "startup" }, t.ctx);
    assert.equal(t.asks.length, 1);
    assert.deepEqual((await t.read()).extensions, ["!./experimental/*.ts", "!*.draft.ts", "-builtin:mcp"]);
  });

  it("works when settings.json does not exist yet and creates agentDir on dismiss", async () => {
    const t = await start(undefined, { answer: keepBuiltinOption, settingsSubdir: "missing-agent-dir" });
    assert.equal(existsSync(t.dir), false);
    await t.mock.events.get("session_start")({ reason: "startup" }, t.ctx);
    assert.equal(t.asks.length, 1);
    assert.equal(existsSync(join(t.dir, "pi-mcp-builtin-prompt-dismissed")), true);
    assert.equal(existsSync(join(t.dir, "settings.json")), false);

    const next = await t.launch();
    await next.events.get("session_start")({ reason: "startup" }, t.ctx);
    assert.equal(t.asks.length, 1);

    await t.builtin("disable");
    assert.deepEqual((await t.read()).extensions, ["-builtin:mcp"]);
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

  it("detects element-wise changes in updateExtensions even when entries contain newlines", async () => {
    const dir = await mkdtemp(join(tmpdir(), "pi-mcp-builtin-newline-"));
    dirs.push(dir);
    await writeFile(join(dir, "settings.json"), JSON.stringify({ extensions: ["a\nb"] }));
    const deps = createBuiltinMcpSetupDeps(dir, () => true);
    const changed = await deps.updateExtensions(() => ["a", "b"]);
    assert.equal(changed, true);
    const saved = JSON.parse(await readFile(join(dir, "settings.json"), "utf8")) as { extensions: string[] };
    assert.deepEqual(saved.extensions, ["a", "b"]);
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
        answer = () => {
          open = 0;
          resolve(undefined);
        };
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

  it("does not hold up RPC startup, aborts on non-startup session_start, and ignores duplicate startup events", async () => {
    const t = await start(INSTALLED);
    Object.assign(t.ctx, { mode: "rpc" });
    const signals: AbortSignal[] = [];
    t.ctx.ui.select = (_title, _options, dialog) =>
      new Promise((resolve) => {
        if (dialog?.signal) {
          signals.push(dialog.signal);
          dialog.signal.addEventListener("abort", () => resolve(undefined), { once: true });
        }
      });

    // Pi 1.3.0 RPC rebindSession() can deliver the exact same startup event object twice (#344).
    const startupEvent = { reason: "startup" };
    await t.mock.events.get("session_start")(startupEvent, t.ctx);
    await until(() => signals.length === 1, "the initial RPC question");
    await t.mock.events.get("session_start")(startupEvent, t.ctx);
    await new Promise(setImmediate);
    assert.equal(signals.length, 1, "duplicate startup event must not re-open the prompt");
    assert.equal(signals[0]?.aborted, false, "duplicate startup event must not abort the active prompt");

    // Non-startup session_start (without session_shutdown) must abort the open startup prompt.
    await t.mock.events.get("session_start")({ reason: "new" }, t.ctx);
    assert.equal(signals[0]?.aborted, true, "non-startup session_start must abort the open prompt");
    assert.equal(signals.length, 1);
    // Overlapping duplicate startup event (second arrives before the first finishes) also stays single.
    const overlapping = await start(INSTALLED);
    Object.assign(overlapping.ctx, { mode: "rpc" });
    const overlapSignals: AbortSignal[] = [];
    overlapping.ctx.ui.select = (_title, _options, dialog) =>
      new Promise((resolve) => {
        if (dialog?.signal) {
          overlapSignals.push(dialog.signal);
          dialog.signal.addEventListener("abort", () => resolve(undefined), { once: true });
        }
      });
    const overlapEvent = { reason: "startup" };
    await Promise.all([
      overlapping.mock.events.get("session_start")(overlapEvent, overlapping.ctx),
      overlapping.mock.events.get("session_start")(overlapEvent, overlapping.ctx),
    ]);
    await until(() => overlapSignals.length === 1, "single prompt for overlapping duplicate startup");
    await new Promise(setImmediate);
    assert.equal(overlapSignals.length, 1);
    assert.equal(overlapSignals[0]?.aborted, false);
    await overlapping.mock.events.get("session_shutdown")({}, overlapping.ctx);
    assert.equal(overlapSignals[0]?.aborted, true);
  });

  it("creates missing agentDir and settings.json when choosing disable directly from the prompt", async () => {
    const t = await start(undefined, { answer: disableBuiltinOption, settingsSubdir: "fresh-agent-dir" });
    assert.equal(existsSync(t.dir), false);
    await t.mock.events.get("session_start")({ reason: "startup" }, t.ctx);
    assert.equal(t.asks.length, 1);
    assert.deepEqual((await t.read()).extensions, ["-builtin:mcp"]);
  });

  it("does not call stale ctx.ui.notify or log setup_failed when aborted during updateExtensions or select", async () => {
    const logDir = await mkdtemp(join(tmpdir(), "pi-mcp-builtin-log-"));
    dirs.push(logDir);
    const debugLog = new DebugLog(logDir);
    setDebugLog(debugLog);
    after(() => setDebugLog(null));

    // Case 1: aborted while updateExtensions is in-flight — must not call throwing stale ctx.ui.notify.
    let notifyCalls = 0;
    const staleCtx = createMockContext({
      hasUI: true,
      ui: {
        notify: () => {
          notifyCalls++;
          throw new Error("stale session ctx");
        },
        select: async () => disableBuiltinOption,
      },
    });
    const controller1 = new AbortController();
    const setup1 = new BuiltinMcpSetup({
      isInstalledGlobally: () => true,
      readExtensions: async () => [],
      updateExtensions: async () => {
        controller1.abort();
        return true;
      },
      isDismissed: () => false,
      dismiss: async () => {},
    });
    await setup1.offer(staleCtx, controller1.signal);
    assert.equal(notifyCalls, 0);

    // Case 2: aborted just as select settles — must not mutate settings or dismiss.
    let updated = false;
    let dismissed = false;
    const controller2 = new AbortController();
    const selectAbortCtx = createMockContext({
      hasUI: true,
      ui: {
        select: async () => {
          controller2.abort();
          return disableBuiltinOption;
        },
      },
    });
    const setup2 = new BuiltinMcpSetup({
      isInstalledGlobally: () => true,
      readExtensions: async () => [],
      updateExtensions: async () => {
        updated = true;
        return true;
      },
      isDismissed: () => false,
      dismiss: async () => {
        dismissed = true;
      },
    });
    await setup2.offer(selectAbortCtx, controller2.signal);
    assert.equal(updated, false);
    assert.equal(dismissed, false);

    // Case 3: select rejects with an error when signal aborts — treated as clean cancellation, not setup_failed.
    const controller3 = new AbortController();
    const rejectOnAbortCtx = createMockContext({
      hasUI: true,
      ui: {
        notify: () => {
          notifyCalls++;
        },
        select: (_title, _options, dialog) =>
          new Promise((_resolve, reject) => {
            dialog?.signal?.addEventListener("abort", () => reject(new Error("dialog cancelled")), { once: true });
          }),
      },
    });
    const pendingReject = setup2.offer(rejectOnAbortCtx, controller3.signal);
    await new Promise(setImmediate);
    controller3.abort();
    await pendingReject;
    assert.equal(notifyCalls, 0);

    // Case 4: host select ignores { signal } and never settles — offer() still resolves on abort.
    const controller4 = new AbortController();
    const hangingSelectCtx = createMockContext({
      hasUI: true,
      ui: {
        select: () => new Promise(() => {}),
      },
    });
    const pendingHang = setup2.offer(hangingSelectCtx, controller4.signal);
    await new Promise(setImmediate);
    controller4.abort();
    await pendingHang;

    await debugLog.flush();
    assert.equal(existsSync(join(logDir, DEBUG_LOG_FILE_NAME)), false);

    // Case 5: genuine failure while not aborted logs builtin_mcp.setup_failed and notifies the user.
    const failureNotes: string[] = [];
    const failingCtx = createMockContext({
      hasUI: true,
      ui: {
        notify: (msg: string) => failureNotes.push(msg),
        select: async () => {
          throw new Error("dialog backend error");
        },
      },
    });
    await setup2.offer(failingCtx, new AbortController().signal);
    assert.equal(failureNotes.length, 1);
    assert.match(failureNotes[0] ?? "", /Could not set up Pi's built-in MCP: dialog backend error/);
    await debugLog.flush();
    const logContent = await readFile(join(logDir, DEBUG_LOG_FILE_NAME), "utf8");
    assert.match(logContent, /"event":"builtin_mcp\.setup_failed"/);
  });

  it("aborts prior optional dialogs, clears slot on busy/completion, and aborts on coordinator.teardown()", async () => {
    const slot = new OptionalDialogSlot();
    const signals: AbortSignal[] = [];
    const first = slot.runIfIdle(Promise.resolve(), new AbortController().signal, (signal) => {
      signals.push(signal);
      return new Promise((resolve) => {
        signal.addEventListener("abort", () => resolve(), { once: true });
      });
    });
    await until(() => signals.length === 1, "first optional dialog");

    // Overlapping optional dialog must abort the first one.
    let secondRan = false;
    await slot.runIfIdle(Promise.resolve(), new AbortController().signal, async (signal) => {
      secondRan = true;
      assert.equal(signal.aborted, false);
    });
    await first;
    assert.equal(signals[0]?.aborted, true);
    assert.equal(secondRan, true);

    // Busy authQueue returns early and leaves the slot clean for subsequent idle calls.
    let releaseQueue!: () => void;
    const busyQueue = new Promise<void>((resolve) => {
      releaseQueue = resolve;
    });
    let busyShowCalled = false;
    await slot.runIfIdle(busyQueue, new AbortController().signal, async () => {
      busyShowCalled = true;
    });
    assert.equal(busyShowCalled, false);
    releaseQueue();

    // Caller signal aborting during the authQueue microtask race must skip show cleanly.
    const abortDuringRace = new AbortController();
    let abortedShowCalled = false;
    const raceRun = slot.runIfIdle(Promise.resolve(), abortDuringRace.signal, async () => {
      abortedShowCalled = true;
    });
    abortDuringRace.abort();
    await raceRun;
    assert.equal(abortedShowCalled, false);

    // ConnectionCoordinator.teardown() must abort an active runIfAuthIdle dialog.
    const mock = createMockExtension();
    const config = { settings: { toolPrefix: "mcp", requestTimeoutMs: 5000, maxRetries: 1 }, mcpServers: {} };
    const manager = new ServerManager(config);
    const bridge = new ToolBridge(config.settings, mock.api);
    const coordinator = new ConnectionCoordinator({
      manager,
      bridge,
      getConfig: () => config,
      authorize: async () => {},
      stopCallbackServer: async () => {},
    });
    let dialogSignal: AbortSignal | undefined;
    const running = coordinator.runIfAuthIdle(new AbortController().signal, (signal) => {
      dialogSignal = signal;
      return new Promise((resolve) => {
        signal.addEventListener("abort", () => resolve(), { once: true });
      });
    });
    await until(() => dialogSignal !== undefined, "coordinator optional dialog");
    await coordinator.teardown();
    await running;
    assert.equal(dialogSignal?.aborted, true);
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

  it("guards missing getCommands, missing sourceInfo, nullish entries, and non-extension mcp:builtin commands", async () => {
    const cases: StartOptions[] = [
      { getCommands: null, answer: disableBuiltinOption },
      { getCommands: () => [null, undefined, { name: "mcp:builtin", source: "extension" }], answer: disableBuiltinOption },
      {
        getCommands: () => [
          { name: "mcp:builtin", source: "prompt", sourceInfo: { scope: "user" } },
          { name: "mcp:builtin", source: "skill", sourceInfo: { scope: "user" } },
          { name: "mcp:builtin", source: "extension", sourceInfo: { scope: "project" } },
        ],
        answer: disableBuiltinOption,
      },
    ];
    for (const opts of cases) {
      const t = await start(INSTALLED, opts);
      const before = await t.raw();
      await t.mock.events.get("session_start")({ reason: "startup" }, t.ctx);
      assert.doesNotMatch(await t.status(), /built-in MCP/);
      assert.equal(t.asks.length, 0);
      assert.equal(await t.raw(), before);
    }

    // Nullish entries before the valid user-scoped extension command are safely skipped.
    const validWithNull = await start(INSTALLED, {
      getCommands: () => [null, { name: "mcp:builtin", source: "extension", sourceInfo: { scope: "user" } }],
      answer: disableBuiltinOption,
    });
    await validWithNull.mock.events.get("session_start")({ reason: "startup" }, validWithNull.ctx);
    assert.equal(validWithNull.asks.length, 1);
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
  it("disables, restores, exposes tab completions, and rejects anything else", async () => {
    const t = await start({ extensions: ["./mine.ts"] });
    const command = t.mock.commands.get("mcp:builtin");
    assert.deepEqual(command.getArgumentCompletions?.("  en"), [{ value: "enable", label: "enable" }]);
    assert.equal(command.getArgumentCompletions?.("enable "), null);
    assert.equal(command.getArgumentCompletions?.("unknown"), null);

    await t.builtin("disable");
    assert.deepEqual((await t.read()).extensions, ["./mine.ts", "-builtin:mcp"]);
    await t.builtin("enable");
    assert.deepEqual((await t.read()).extensions, ["./mine.ts", "+builtin:mcp"]);
    await t.builtin("off");
    assert.equal(t.notes.at(-1), "Usage: /mcp:builtin <enable|disable>");
  });

  it("reports a malformed settings.json instead of rewriting it or claiming success, and keeps /mcp working", async () => {
    for (const text of ['{ "extensions": [', '[{ "theme": "dark" }]', '{ "extensions": "x" }']) {
      const t = await start(text);
      const status = await t.status();
      assert.match(status, /No servers configured/);
      assert.match(status, /Could not check Pi's built-in MCP setting:/);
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
