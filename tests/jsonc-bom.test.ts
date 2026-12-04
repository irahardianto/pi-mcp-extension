import { after, before, describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadConfig } from "../src/config.js";
import { stripJsonComments } from "../src/jsonc.js";

describe("leading UTF-8 BOM in JSONC", () => {
  it("strips only the initial BOM and retains comments and line breaks", () => {
    const input = '\uFEFF{\n  // Windows-saved config\n  "url": "https://example.test",\n  /* comment\n     continues */ "enabled": true\n}\n';
    const stripped = stripJsonComments(input);
    assert.equal(stripped.charCodeAt(0), "{".charCodeAt(0));
    assert.equal((stripped.match(/\n/g) ?? []).length, (input.match(/\n/g) ?? []).length);
    assert.deepEqual(JSON.parse(stripped), {
      url: "https://example.test",
      enabled: true,
    });
  });

  it("does not silently accept a BOM after the beginning", () => {
    assert.throws(() => JSON.parse(stripJsonComments(' {\uFEFF"name": 1}')), SyntaxError);
  });

  it("preserves the line number of malformed JSON after the BOM", () => {
    const text = '\uFEFF{\n  "valid": true,\n  "broken": ,\n}\n';
    const stripped = stripJsonComments(text);
    assert.equal((stripped.match(/\n/g) ?? []).length, (text.match(/\n/g) ?? []).length);
    assert.throws(() => JSON.parse(stripped), SyntaxError);
    assert.equal(stripped.split("\n")[2]?.trim(), '"broken": ,');
  });

  it("loads a BOM-prefixed project mcp.json with comments", async () => {
    const dir = await mkdtemp(join(tmpdir(), "pi-mcp-bom-"));
    const prior = process.env.PI_CODING_AGENT_DIR;
    const agentDir = join(dir, "agent");
    try {
      await mkdir(join(dir, ".pi"), { recursive: true });
      await mkdir(agentDir, { recursive: true });
      process.env.PI_CODING_AGENT_DIR = agentDir;
      await writeFile(
        join(dir, ".pi", "mcp.json"),
        '\uFEFF{\n // explanatory comment\n "mcpServers": {\n  "example": { "command": "node", "args": ["server.js"] }\n }\n}\n',
      );
      const config = await loadConfig(dir, join(agentDir, "mcp.json"));
      assert.equal(config.mcpServers.example?.command, "node");
    } finally {
      if (prior === undefined) delete process.env.PI_CODING_AGENT_DIR;
      else process.env.PI_CODING_AGENT_DIR = prior;
      await rm(dir, { recursive: true, force: true });
    }
  });
});
