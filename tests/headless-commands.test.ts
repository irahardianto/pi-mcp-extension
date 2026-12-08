import { it } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import extension from "../src/index.js";
import { createMockExtension, createMockContext } from "./helpers/mock-extension.js";

it("writes slash-command output to stderr when no UI is active", async () => {
  const dir = await mkdtemp(join(tmpdir(), "pi-mcp-headless-cmd-"));
  const mockExt = createMockExtension();
  const notified: string[] = [];
  const ctx = createMockContext({
    cwd: dir,
    hasUI: false,
    ui: { notify: (message: string) => notified.push(message) },
  });
  const stderrLines: string[] = [];
  const originalError = console.error;
  console.error = (...args: unknown[]) => {
    stderrLines.push(args.map(String).join(" "));
  };

  try {
    await extension(mockExt.api, {
      bootstrapCwd: dir,
      globalConfigPath: join(dir, "no-global.json"),
      authStorageDir: join(dir, "auth"),
    });
    await mockExt.commands.get("mcp:start").handler("", ctx);
  } finally {
    console.error = originalError;
    await rm(dir, { recursive: true, force: true });
  }

  assert.deepEqual(notified, ["Usage: /mcp:start <server-name>"]);
  assert.deepEqual(stderrLines, ["Usage: /mcp:start <server-name>"]);
});
