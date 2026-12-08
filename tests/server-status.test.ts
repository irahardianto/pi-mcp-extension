import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import type { ServerConfig } from "../src/config.js";
import { McpError } from "../src/errors.js";
import { AuthLockError, AuthRequiredError } from "../src/oauth-provider.js";
import type { ManagedServer } from "../src/server-manager.js";
import {
  formatProjectConfigNote,
  formatServerSource,
  lookupServerSource,
  withExtensionServers,
  type ConfigProvenanceInput,
} from "../src/server-provenance.js";
import {
  classifyFailure,
  collectServerStatus,
  formatFailureHint,
  formatServerDetail,
  formatStatusAuth,
  formatStatusError,
  getServerInstructions,
  sanitizeServerInstructions,
  toStatusRow,
  type ServerStatusSnapshot,
} from "../src/server-status.js";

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

function serverConfig(overrides: Partial<ServerConfig> = {}): ServerConfig {
  return { args: [], transport: "stdio", lifecycle: "lazy", ...overrides };
}

function managedServer(overrides: Partial<ManagedServer> = {}): ManagedServer {
  return {
    name: "srv",
    config: serverConfig({ command: "node" }),
    state: "stopped",
    client: null,
    childPid: null,
    retryCount: 0,
    lastError: null,
    stderrLog: [],
    healthCheckTimer: null,
    retryTimer: null,
    ...overrides,
  };
}

function provenanceInput(overrides: Partial<ConfigProvenanceInput> = {}): ConfigProvenanceInput {
  return {
    origins: {},
    projectConfigPath: "/work/proj/.pi/mcp.json",
    projectConfigIncluded: true,
    ...overrides,
  };
}

function snapshot(overrides: Partial<ServerStatusSnapshot> = {}): ServerStatusSnapshot {
  return {
    name: "srv",
    state: "stopped",
    transport: "stdio",
    lifecycle: "lazy",
    retryCount: 0,
    source: "global",
    tools: { discovered: 0, active: 0, expected: 0 },
    auth: undefined,
    lastError: null,
    recentOutput: "(no stderr output from srv)",
    ...overrides,
  };
}

describe("config provenance", () => {
  it("records extension servers while file origins stay authoritative and ignores Object.prototype keys", () => {
    const provenance = withExtensionServers(
      provenanceInput({ origins: { shared: "project", "global-only": "global" } }),
      ["shared", "ext-only", "toString"],
    );

    assert.equal(formatServerSource(lookupServerSource(provenance, "ext-only")), "extension");
    assert.equal(formatServerSource(lookupServerSource(provenance, "toString")), "extension");
    assert.equal(lookupServerSource(provenance, "constructor"), undefined);
    assert.equal(formatServerSource(lookupServerSource(provenance, "constructor")), "unknown");
    assert.equal(formatProjectConfigNote(provenance), undefined);
    assert.deepEqual(provenance.sources, {
      shared: "project",
      "global-only": "global",
      "ext-only": "extension",
      toString: "extension",
    });
  });

  it("explains a skipped project config instead of silently omitting it and sanitizes the path", () => {
    const provenance = withExtensionServers(
      provenanceInput({
        projectConfigPath: "/work/evil\u001b[31mproj/.pi/mcp.json",
        projectConfigIncluded: false,
      }),
      [],
    );

    const note = formatProjectConfigNote(provenance);
    assert.ok(note);
    assert.equal(note.includes("\u001b"), false);
    assert.match(note, /Project config: not loaded \(\/work\/evilproj\/\.pi\/mcp\.json\)/);
    assert.match(note, /not trusted/);
  });
});

describe("status formatting", () => {
  it("summarizes stored credentials for every auth state", () => {
    assert.equal(formatStatusAuth(undefined, false, undefined), "not configured");
    assert.equal(formatStatusAuth({ type: "oauth" }, true, true), "corrupt state file backed up (re-auth required)");
    assert.equal(formatStatusAuth({ type: "oauth" }, false, true), "credentials stored");
    assert.equal(formatStatusAuth({ type: "oauth" }, false, false), "authorization may be required");
  });

  it("keeps the mcp_status error hint short and actionable", () => {
    assert.equal(formatStatusError(null), undefined);
    assert.match(String(formatStatusError(new AuthRequiredError("srv"))), /Authorization required/);
    assert.equal(
      formatStatusError(new AuthLockError("srv", "PID 1234")),
      "Another Pi process is authorizing this server; retry after it finishes",
    );
    assert.equal(
      formatStatusError(new McpError("boom", "srv", "connection")),
      "Connection connection; use mcp_connect to retry",
    );
    assert.equal(formatStatusError(new Error("boom")), "Connection failed; use mcp_connect to retry");
  });

  it("classifies failures into the three troubleshooting paths", () => {
    assert.equal(classifyFailure(null), undefined);
    assert.equal(classifyFailure(new AuthRequiredError("srv")), "auth-required");
    assert.equal(classifyFailure(new AuthLockError("locked")), "auth-lock");
    assert.equal(classifyFailure(new McpError("boom", "srv", "timeout")), "connection");
    assert.equal(formatFailureHint(undefined, "srv"), undefined);
  });

  it("points each failure kind at the command that can fix it", () => {
    assert.match(String(formatFailureHint("auth-required", "srv")), /\/mcp:auth srv .*--reset/);
    assert.match(String(formatFailureHint("auth-lock", "srv")), /another Pi process is authorizing srv/);
    assert.match(String(formatFailureHint("connection", "srv")), /PI_MCP_DEBUG=1/);
    assert.match(String(formatFailureHint("connection", "srv")), /issues$/);
  });

  it("never lets a server-controlled name reach the terminal view unsanitized", () => {
    const hint = formatFailureHint("auth-required", "evil\u001b[31mname");
    assert.equal(hint?.includes("\u001b"), false);
    const detail = formatServerDetail(
      snapshot({ name: "evil\u001b[31mname", lastError: new Error("bad\u001b[0m") }),
      withExtensionServers(provenanceInput(), []),
    );
    assert.equal(detail.includes("\u001b"), false);
  });
});

describe("formatServerDetail", () => {
  it("masks a credential quoted by a connect failure, so the view is safe to paste into an issue", () => {
    const detail = formatServerDetail(
      snapshot({
        state: "stopped",
        lastError: new Error(
          "connect failed after GET https://mcp.example.com/sse?api_key=s3cr3t-VALUE",
        ),
        recentOutput: "(no stderr output from srv)",
      }),
      withExtensionServers(provenanceInput(), []),
    );
    const lastErrorLine = detail.split("\n").find((line) => line.startsWith("Last error: "));
    assert.ok(lastErrorLine, detail);
    assert.ok(!lastErrorLine.includes("s3cr3t-VALUE"), lastErrorLine);
    assert.ok(lastErrorLine.includes("?api_key=[REDACTED]"), lastErrorLine);
  });

  it("shows transport, lifecycle, provenance, tool counts, and recent output", () => {
    const detail = formatServerDetail(
      snapshot({
        name: "supabase",
        state: "ready",
        transport: "streamable-http",
        lifecycle: "eager",
        source: "project",
        tools: { discovered: 4, active: 3, expected: 4 },
        recentOutput: "listening",
      }),
      withExtensionServers(provenanceInput(), []),
    );

    assert.match(detail, /^Server: supabase$/m);
    assert.match(detail, /^State:  ready$/m);
    assert.match(detail, /^Retries: 0$/m);
    assert.match(detail, /^Transport: streamable-http$/m);
    assert.match(detail, /^Lifecycle: eager$/m);
    assert.match(detail, /^Source: project$/m);
    assert.match(detail, /^Tools: 3\/4 active$/m);
    assert.match(detail, /^Recent output:\nlistening$/m);
    // A healthy server gets no OAuth, error, or hint noise.
    assert.doesNotMatch(detail, /^OAuth:/m);
    assert.doesNotMatch(detail, /^Last error:/m);
    assert.doesNotMatch(detail, /^Hint:/m);
  });

  it("names the configured direct tools when exposure keeps the rest out of the active set", () => {
    const detail = formatServerDetail(
      snapshot({
        state: "ready",
        tools: { discovered: 24, active: 3, expected: 3 },
        recentOutput: "listening",
      }),
      withExtensionServers(provenanceInput(), []),
    );

    assert.match(detail, /^Tools: 3\/24 active \(3 configured direct\)$/m);

    const masked = formatServerDetail(
      snapshot({
        state: "ready",
        tools: { discovered: 3, active: 2, expected: 2 },
        inactiveDirectTools: 1,
        recentOutput: "listening",
      }),
      withExtensionServers(provenanceInput(), []),
    );

    assert.match(masked, /^Tools: 2\/3 active \(2 configured direct, 1 direct inactive\)$/m);

    const filtered = formatServerDetail(
      snapshot({
        state: "ready",
        tools: { discovered: 4, active: 0, expected: 0 },
        indirectToolsFiltered: true,
        recentOutput: "listening",
      }),
      withExtensionServers(provenanceInput(), []),
    );

    assert.match(
      filtered,
      /^Tools: 0\/4 active \(0 configured direct, indirect filtered by --tools \/ --exclude-tools\)$/m,
    );
  });

  it("adds OAuth, last error, hint, and the skipped-project note for a failed untrusted server", () => {
    const detail = formatServerDetail(
      snapshot({
        state: "stopped",
        retryCount: 5,
        source: "global",
        tools: { discovered: 2, active: 0, expected: 2 },
        auth: "credentials stored",
        lastError: new McpError("Connection timed out after 30000ms", "srv", "timeout"),
        recentOutput: "(no stderr output from srv)",
      }),
      withExtensionServers(provenanceInput({ projectConfigIncluded: false }), []),
    );

    assert.match(detail, /^OAuth: credentials stored$/m);
    assert.match(detail, /^Project config: not loaded .*not trusted/m);
    assert.match(detail, /^Last error: Connection timed out after 30000ms$/m);
    assert.match(detail, /^Hint: run with PI_MCP_DEBUG=1 pi/m);
  });
});

describe("collectServerStatus", () => {
  async function statusWithInstructions(raw: string | undefined, state: ManagedServer["state"] = "ready") {
    const client = new Client({ name: "status-test", version: "1.0.0" });
    client.getInstructions = () => raw;
    return collectServerStatus({
      server: managedServer({ state, client }),
      tools: { discovered: 1, active: 1, expected: 1 },
      source: "global",
      readAuthStatus: async () => null,
    });
  }

  it("surfaces sanitized handshake instructions in both status views", async () => {
    const status = await statusWithInstructions("  Call search\u001b[31m first\u001b[0m.\nThen read.  ");
    const row = JSON.parse(JSON.stringify(toStatusRow(status)));
    assert.equal(row.instructions, "Call search first. Then read.");
    const detail = formatServerDetail(status, withExtensionServers(provenanceInput(), []));
    assert.match(detail, /^Instructions: Call search first\. Then read\.$/m);
  });

  it("redacts credentials after removing terminal escapes and before bounding instructions", async () => {
    const status = await statusWithInstructions(
      "api_\u001b[31mkey=fixture-value; https://example.test/?token=fixture-query\n" + "x".repeat(600),
    );
    const row = JSON.parse(JSON.stringify(toStatusRow(status)));
    assert.match(row.instructions, /^api_key=\[REDACTED\]; https:\/\/example.test\/\?token=\[REDACTED\]/);
    assert.equal(row.instructions.length, 500);
    assert.ok(row.instructions.endsWith("…"));
    assert.doesNotMatch(JSON.stringify(status), /fixture-value|fixture-query|\\u001b/);
  });

  it("bounds instructions without cutting an emoji in half", async () => {
    const status = await statusWithInstructions("x".repeat(498) + "😀" + "more");
    const row = JSON.parse(JSON.stringify(toStatusRow(status)));
    assert.equal(row.instructions, "x".repeat(498) + "…");
  });

  it("trims padding before applying the instruction budget", async () => {
    const status = await statusWithInstructions(" ".repeat(600) + "Search first." + " ".repeat(600));
    assert.equal(JSON.parse(JSON.stringify(toStatusRow(status))).instructions, "Search first.");
  });

  it("omits absent, blank, control-only, and disconnected instructions", async () => {
    for (const raw of [undefined, "", " \n\t ", "\u001b[31m\u001b[0m\u0007"]) {
      const status = await statusWithInstructions(raw);
      assert.equal(Object.hasOwn(status, "instructions"), false);
      assert.equal(Object.hasOwn(toStatusRow(status), "instructions"), false);
      assert.doesNotMatch(formatServerDetail(status, withExtensionServers(provenanceInput(), [])), /^Instructions:/m);
    }
    for (const state of ["stopped", "starting"] as const) {
      assert.equal(Object.hasOwn(await statusWithInstructions("stale instructions", state), "instructions"), false);
    }
    assert.equal(getServerInstructions(undefined), undefined);
    for (const nonString of [null, 42, {}, []]) {
      assert.equal(sanitizeServerInstructions(nonString), undefined);
    }
  });

  it("sanitizes and redacts raw snapshot.instructions when formatServerDetail or toStatusRow is called directly", () => {
    const rawSnapshot = snapshot({
      state: "ready",
      instructions: "  Use \u001b[31msearch\u001b[0m; api_key=raw-secret  ",
    });
    const row = toStatusRow(rawSnapshot);
    assert.equal(row.instructions, "Use search; api_key=[REDACTED]");
    const detail = formatServerDetail(rawSnapshot, withExtensionServers(provenanceInput(), []));
    assert.match(detail, /^Instructions: Use search; api_key=\[REDACTED\]$/m);
    assert.doesNotMatch(detail, /raw-secret|\u001b/);
  });

  it("skips the credential probe entirely for a server without auth config and gates exposure flags on ready state", async () => {
    let probes = 0;
    const status = await collectServerStatus({
      server: managedServer({ state: "ready" }),
      tools: { discovered: 2, active: 0, expected: 0 },
      source: "extension",
      recentOutput: "out",
      inactiveDirectTools: 1,
      indirectToolsFiltered: true,
      readAuthStatus: async () => {
        probes++;
        return null;
      },
    });

    assert.equal(probes, 0);
    assert.equal(status.auth, undefined);
    assert.equal(status.tools.discovered, 2);
    assert.equal(status.inactiveDirectTools, 1);
    assert.equal(status.indirectToolsFiltered, true);
    assert.deepEqual(status.recentOutput, "out");
    assert.equal(status.transport, "stdio");

    for (const nonReady of ["stopped", "starting"] as const) {
      const stale = await collectServerStatus({
        server: managedServer({ state: nonReady }),
        tools: { discovered: 2, active: 0, expected: 1 },
        source: "extension",
        inactiveDirectTools: 1,
        indirectToolsFiltered: true,
        readAuthStatus: async () => null,
      });
      assert.equal(Object.hasOwn(stale, "inactiveDirectTools"), false);
      assert.equal(Object.hasOwn(stale, "indirectToolsFiltered"), false);
    }
  });

  it("reports credential presence from the injected stored-state reader", async () => {
    const server = managedServer({
      name: "oauth",
      config: serverConfig({ transport: "streamable-http", url: "https://example.test/mcp", auth: { type: "oauth" } }),
    });
    const withTokens = await collectServerStatus({
      server,
      tools: { discovered: 0, active: 0, expected: 0 },
      source: "global",
      recentOutput: "",
      readAuthStatus: async () => ({ hasTokens: true }),
    });
    const withoutState = await collectServerStatus({
      server,
      tools: { discovered: 0, active: 0, expected: 0 },
      source: "global",
      readAuthStatus: async () => null,
    });

    assert.equal(withTokens.auth, "credentials stored");
    assert.equal(withoutState.auth, "authorization may be required");
    assert.equal(withoutState.recentOutput, "");
  });

  it("isolates a corrupt stored-state file instead of rejecting the status view", async () => {
    const server = managedServer({
      name: "corrupt",
      config: serverConfig({ transport: "streamable-http", url: "https://example.test/mcp", auth: { type: "oauth" } }),
    });

    const status = await withoutStderr(() => collectServerStatus({
      server,
      tools: { discovered: 0, active: 0, expected: 0 },
      source: "project",
      recentOutput: "",
      readAuthStatus: async () => {
        throw new McpError("corrupt state", "corrupt", "config");
      },
    }));

    assert.equal(status.auth, "corrupt state file backed up (re-auth required)");
  });
});

describe("toStatusRow", () => {
  it("renders the mcp_status row including the config source and optional exposure diagnostics", () => {
    const row = toStatusRow(
      snapshot({
        name: "srv",
        lifecycle: "eager",
        state: "ready",
        tools: { discovered: 3, active: 2, expected: 3 },
        lastError: null,
        source: "project",
      }),
    );

    assert.deepEqual(row, {
      name: "srv",
      lifecycle: "eager",
      state: "ready",
      tools: { discovered: 3, active: 2, expected: 3 },
      auth: "not configured",
      error: undefined,
      source: "project",
    });

    const maskedAndFiltered = toStatusRow(
      snapshot({
        name: "srv",
        lifecycle: "eager",
        state: "ready",
        tools: { discovered: 6, active: 1, expected: 1 },
        inactiveDirectTools: 1,
        indirectToolsFiltered: true,
        lastError: null,
        source: "project",
      }),
    );
    assert.deepEqual(maskedAndFiltered.tools, {
      discovered: 6,
      active: 1,
      expected: 1,
      inactiveDirect: 1,
      indirectFiltered: true,
    });
  });

  it("reports an unknown source rather than inventing one", () => {
    assert.equal(toStatusRow(snapshot({ source: undefined })).source, "unknown");
  });
});
