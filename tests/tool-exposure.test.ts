/**
 * Unit tests for src/tool-exposure.ts — Pi 1.3.0 `exposure` / `toolExposure` resolution.
 */

import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  CODEMODE_TOOL_NAME,
  DEFAULT_EXPOSURE,
  MCP_EXPOSURES,
  TOOL_SEARCH_TOOL_NAME,
  assessRegisteredServerExposures,
  collectConfiguredExposures,
  collectConnectedExposures,
  collectRequiredDiscoveryExposures,
  formatServerToolFilterHint,
  normalizeExposureAlias,
  resolveDiscoveryActivation,
  resolveToolExposure,
  toPiToolExposure,
} from "../src/tool-exposure.js";
import {
  MAX_SERVERS_SECTION_CHARS,
  MCP_SERVERS_SECTION,
  renderMcpServersSection,
} from "../src/mcp-servers-prompt.js";
import {
  buildServerToolNamespace,
  collectReboundToolDefinitions,
  resolveServerNamespaceIds,
} from "../src/tool-namespace.js";
import { buildToolName, formatServerToolGlob } from "../src/tool-names.js";
import {
  mergeRawToolExposures,
  reconcileLiveRefreshState,
  shouldActivateLiveTool,
} from "../src/tool-reconcile.js";

describe("resolveToolExposure", () => {
  it("defaults to direct when the server entry states no exposure", () => {
    assert.equal(DEFAULT_EXPOSURE, "direct");
    assert.equal(resolveToolExposure(undefined, "anything"), "direct");
    assert.equal(resolveToolExposure({}, "anything"), "direct");
  });

  it("uses the server exposure when no per-tool override matches", () => {
    assert.equal(resolveToolExposure({ exposure: "deferred" }, "search"), "deferred");
    assert.equal(
      resolveToolExposure({ exposure: "hidden", toolExposure: { other: "direct" } }, "search"),
      "hidden",
    );
  });

  it("applies an exact tool override before any wildcard pattern", () => {
    const config = {
      exposure: "hidden",
      toolExposure: { "get_*": "hidden", get_users: "direct" },
    } as const;
    assert.equal(resolveToolExposure(config, "get_users"), "direct");
    assert.equal(resolveToolExposure(config, "get_orders"), "hidden");
  });

  it("applies the first matching wildcard pattern in declaration order", () => {
    // Deliberately collide: declaration order decides, not specificity.
    const config = {
      exposure: "hidden",
      toolExposure: { "*_users": "direct", "get_*": "deferred" },
    } as const;
    assert.equal(resolveToolExposure(config, "get_users"), "direct");
    assert.equal(resolveToolExposure(config, "get_orders"), "deferred");
  });

  it("treats every non-star character literally instead of as a regular expression", () => {
    const config = {
      exposure: "hidden",
      toolExposure: { "a.b": "direct", "[x]": "direct", "c+": "deferred" },
    } as const;
    assert.equal(resolveToolExposure(config, "a.b"), "direct");
    assert.equal(resolveToolExposure(config, "axb"), "hidden");
    assert.equal(resolveToolExposure(config, "[x]"), "direct");
    assert.equal(resolveToolExposure(config, "x"), "hidden", "a pattern is not a character class");
    assert.equal(resolveToolExposure(config, "c+"), "deferred");
    assert.equal(resolveToolExposure(config, "ccc"), "hidden", "`+` is not a quantifier");
  });

  it("lets * match empty and any run of characters, including consecutive stars", () => {
    const config = {
      exposure: "hidden",
      toolExposure: { "get_*": "direct", "a**b": "deferred" },
    } as const;
    assert.equal(resolveToolExposure(config, "get_"), "direct");
    assert.equal(resolveToolExposure(config, "get_a_b"), "direct");
    assert.equal(resolveToolExposure(config, "ab"), "deferred");
    assert.equal(resolveToolExposure(config, "aXYZb"), "deferred");
    assert.equal(resolveToolExposure(config, "abx"), "hidden");
    assert.equal(resolveToolExposure({ toolExposure: { "*": "codemode" } }, "anything"), "codemode");
  });

  it("never reads an Object.prototype member as a tool override", () => {
    const config = { exposure: "hidden", toolExposure: {} } as const;
    for (const name of ["constructor", "__proto__", "toString", "hasOwnProperty"]) {
      assert.equal(resolveToolExposure(config, name), "hidden", `${name} must not leak a prototype value`);
    }
  });

  it("resolves a pathological wildcard pattern without backtracking blow-up", () => {
    const toolName = "a".repeat(2000);
    const config = { exposure: "hidden", toolExposure: { "a*a*a*a*a*a*a*b": "direct" } } as const;
    const started = performance.now();
    assert.equal(resolveToolExposure(config, toolName), "hidden");
    assert.ok(
      performance.now() - started < 1000,
      "wildcard matching must stay linear: a backtracking matcher would take hours here",
    );
  });
});

describe("normalizeExposureAlias & toPiToolExposure", () => {
  it("maps Pi's retired codemode-deferred alias onto codemode", () => {
    assert.equal(normalizeExposureAlias("codemode-deferred"), "codemode");
    for (const exposure of MCP_EXPOSURES) {
      assert.equal(normalizeExposureAlias(exposure), exposure);
    }
  });

  it("passes non-string and unknown values through for the schema to judge", () => {
    assert.equal(normalizeExposureAlias(undefined), undefined);
    assert.equal(normalizeExposureAlias(7), 7);
    assert.equal(normalizeExposureAlias("bogus"), "bogus");
    assert.equal(normalizeExposureAlias("constructor"), "constructor");
  });

  it("maps MCP codemode onto Pi deferred so codemode descriptions stay out of the prompt (#257)", () => {
    assert.equal(toPiToolExposure("codemode"), "deferred");
    assert.equal(toPiToolExposure("deferred"), "deferred");
    assert.equal(toPiToolExposure("direct"), "direct");
    assert.equal(toPiToolExposure("hidden"), "hidden");
  });
});

describe("shouldActivateLiveTool & reconcileLiveRefreshState", () => {
  it("enforces hidden, activates new direct tools, honors live exposure crossings, and preserves state otherwise", () => {
    for (const prevActive of [undefined, true, false]) {
      for (const prevExposure of [undefined, "direct", "deferred", "codemode", "hidden"] as const) {
        assert.equal(shouldActivateLiveTool(prevActive, prevExposure, "hidden"), false);
      }
    }
    assert.equal(shouldActivateLiveTool(undefined, undefined, "direct"), true);
    assert.equal(shouldActivateLiveTool(undefined, undefined, "deferred"), false);
    assert.equal(shouldActivateLiveTool(undefined, undefined, "codemode"), false);

    // Live narrowing/widening across direct <-> indirect
    assert.equal(shouldActivateLiveTool(true, "direct", "deferred"), false);
    assert.equal(shouldActivateLiveTool(true, "direct", "codemode"), false);
    assert.equal(shouldActivateLiveTool(false, "deferred", "direct"), true);
    assert.equal(shouldActivateLiveTool(false, "codemode", "direct"), true);

    // Unchanged direct (#214) and indirect-to-indirect (#257) preserve Pi's active state
    assert.equal(shouldActivateLiveTool(false, "direct", "direct"), false);
    assert.equal(shouldActivateLiveTool(true, "direct", "direct"), true);
    assert.equal(shouldActivateLiveTool(true, "deferred", "codemode"), true);
    assert.equal(shouldActivateLiveTool(false, "codemode", "deferred"), false);
  });

  it("tracks dropped tools, restores or updates them on re-advertisement, and prunes stale exposures", () => {
    const step1 = reconcileLiveRefreshState({
      currentRawNames: new Map([["mcp_s_keep", "keep"]]),
      currentExposures: new Map([["keep", "direct"]]),
      previousStateByRawName: new Map([
        ["keep", true],
        ["dropped_loaded", true],
      ]),
      previousExposures: new Map([
        ["keep", "direct"],
        ["dropped_loaded", "deferred"],
      ]),
      previousDropped: undefined,
    });
    assert.deepEqual([...step1.desiredActive], ["mcp_s_keep"]);
    assert.deepEqual([...(step1.dropped ?? [])], [["dropped_loaded", true]]);

    const exposuresAfterStep1 = mergeRawToolExposures(
      new Map([
        ["keep", "direct"],
        ["dropped_loaded", "deferred"],
        ["stale_forgotten", "codemode"],
      ]),
      new Map([["keep", "direct"]]),
      step1.dropped,
    );
    assert.deepEqual(
      [...exposuresAfterStep1],
      [
        ["keep", "direct"],
        ["dropped_loaded", "deferred"],
      ],
    );

    const step2 = reconcileLiveRefreshState({
      currentRawNames: new Map([
        ["mcp_s_keep", "keep"],
        ["mcp_s_dropped_loaded", "dropped_loaded"],
      ]),
      currentExposures: new Map([
        ["keep", "deferred"],
        ["dropped_loaded", "deferred"],
      ]),
      previousStateByRawName: new Map([["keep", true]]),
      previousExposures: exposuresAfterStep1,
      previousDropped: step1.dropped,
    });
    assert.deepEqual(
      [...step2.desiredActive],
      ["mcp_s_dropped_loaded"],
      "narrowed keep becomes inactive while re-advertised deferred tool restores loaded state",
    );
    assert.equal(step2.dropped, undefined);
  });
});

describe("buildServerToolNamespace", () => {
  it("builds namespace aliases, sanitizes escapes before redacting secrets, and bounds field lengths", () => {
    const ns = buildServerToolNamespace({
      prefix: "mcp",
      serverName: "my-docs",
      description: `  Docs \u001b[31mapi_key\u001b[0m=sk-secret-123456 ${"x".repeat(300)}  `,
      instructions: `Use search first; Authorization: Bearer super-secret-token ${"y".repeat(600)}`,
    });
    assert.equal(ns.name, "mcp_my_docs");
    assert.deepEqual(ns.aliases, ["my-docs", "mcp__my_docs"]);
    assert.ok(ns.description);
    assert.ok(!ns.description.includes("sk-secret-123456"));
    assert.ok(!ns.description.includes("\u001b"));
    assert.ok(ns.description.includes("[REDACTED]"));
    assert.ok(ns.description.length <= 250);
    assert.ok(ns.instructions);
    assert.ok(!ns.instructions.includes("super-secret-token"));
    assert.ok(ns.instructions.length <= 500);
  });

  it("omits empty metadata and deduplicates aliases that equal the primary namespace name", () => {
    const ns = buildServerToolNamespace({
      prefix: "mcp_",
      serverName: "mcp__plain",
      description: "   \u001b[0m  ",
      instructions: undefined,
    });
    assert.equal(ns.name, "mcp__mcp__plain");
    assert.equal("description" in ns, false);
    assert.equal("instructions" in ns, false);
  });

  it("disambiguates colliding server names deterministically and isolates codemode aliases", () => {
    const toCodemodeId = (raw: string): string => {
      let id = "";
      for (const ch of raw) {
        const ok = id === "" ? /^[A-Za-z_$]$/ : /^[A-Za-z0-9_$]$/;
        id = `${id}${ok.test(ch) ? ch : "_"}`;
      }
      return id === "" ? "_" : id;
    };
    const matchesCodemodeNamespace = (
      ns: { name: string; aliases?: readonly string[] },
      query: string,
    ): boolean => {
      const qId = toCodemodeId(query);
      return [ns.name, ...(ns.aliases ?? [])].some((cand) => cand === query || toCodemodeId(cand) === qId);
    };

    // Lossless `my_docs` beats lossy `my-docs` regardless of peer iteration order
    const peersForward = ["my-docs", "my_docs"];
    const peersReverse = ["my_docs", "my-docs"];
    const underscoreNs = buildServerToolNamespace({
      prefix: "mcp",
      serverName: "my_docs",
      peerServerNames: peersForward,
    });
    const hyphenNs = buildServerToolNamespace({
      prefix: "mcp",
      serverName: "my-docs",
      peerServerNames: peersForward,
    });
    assert.deepEqual(
      underscoreNs,
      buildServerToolNamespace({ prefix: "mcp", serverName: "my_docs", peerServerNames: peersReverse }),
    );
    assert.deepEqual(
      hyphenNs,
      buildServerToolNamespace({ prefix: "mcp", serverName: "my-docs", peerServerNames: peersReverse }),
    );
    assert.equal(underscoreNs.name, "mcp_my_docs");
    assert.deepEqual(underscoreNs.aliases, ["mcp__my_docs"]);
    assert.match(hyphenNs.name, /^mcp_my_docs_[0-9a-f]{8}$/);
    // Ambiguous bare `my-docs` / `my_docs` must not cross-route to the wrong server in codemode
    assert.equal(matchesCodemodeNamespace(underscoreNs, "my-docs"), false);
    assert.equal(matchesCodemodeNamespace(hyphenNs, "my_docs"), false);
    assert.equal(matchesCodemodeNamespace(underscoreNs, underscoreNs.name), true);
    assert.equal(matchesCodemodeNamespace(hyphenNs, hyphenNs.name), true);
    assert.equal(matchesCodemodeNamespace(underscoreNs, hyphenNs.name), false);
    assert.equal(matchesCodemodeNamespace(hyphenNs, underscoreNs.name), false);

    // Two lossy names rank by code point (`-` < `.`), and literal collision with a hashed stem falls back to `_2`
    const lossyWinner = resolveServerNamespaceIds("mcp", "my-docs", ["my.docs", "my-docs"]);
    const lossyLoser = resolveServerNamespaceIds("mcp", "my.docs", ["my.docs", "my-docs"]);
    assert.equal(lossyWinner.name, "mcp_my_docs");
    assert.match(lossyLoser.name, /^mcp_my_docs_[0-9a-f]{8}$/);

    const takenHashPeer = hyphenNs.name.slice("mcp_".length);
    const suffixedFallback = resolveServerNamespaceIds("mcp", "my-docs", [
      "my_docs",
      "my-docs",
      takenHashPeer,
    ]);
    assert.equal(suffixedFallback.name, `${hyphenNs.name}_2`);
    assert.equal(
      resolveServerNamespaceIds("mcp", takenHashPeer, ["my_docs", "my-docs", takenHashPeer]).name,
      `mcp_${takenHashPeer}`,
    );

    // Leading-digit (`1srv` -> `_srv`) and `_`-prefixed (`_a` -> `mcp__a`) peers never share codemode aliases
    const numNs = buildServerToolNamespace({ prefix: "mcp", serverName: "1srv", peerServerNames: ["1srv", "_srv"] });
    const undNs = buildServerToolNamespace({ prefix: "mcp", serverName: "_srv", peerServerNames: ["1srv", "_srv"] });
    assert.equal(matchesCodemodeNamespace(numNs, "_srv"), false);
    assert.equal(matchesCodemodeNamespace(undNs, "1srv"), false);

    const aNs = buildServerToolNamespace({ prefix: "mcp", serverName: "a", peerServerNames: ["a", "_a"] });
    const underANs = buildServerToolNamespace({ prefix: "mcp", serverName: "_a", peerServerNames: ["a", "_a"] });
    assert.equal(underANs.name, "mcp__a");
    assert.equal(matchesCodemodeNamespace(aNs, "mcp__a"), false);
    assert.equal(matchesCodemodeNamespace(underANs, "mcp__a"), true);
  });

  it("collectReboundToolDefinitions updates only active non-hidden owned tools whose namespace changed", () => {
    const definitions = new Map([
      [
        "mcp_my_srv_search",
        {
          name: "mcp_my_srv_search",
          exposure: "deferred",
          namespace: {
            name: "mcp_my_srv",
            aliases: ["my-srv", "mcp__my_srv"],
            description: "Docs",
            instructions: "Cite URIs",
          },
        },
      ],
      [
        "mcp_my_srv_hidden",
        {
          name: "mcp_my_srv_hidden",
          exposure: "hidden",
          namespace: { name: "mcp_my_srv", aliases: ["my-srv", "mcp__my_srv"] },
        },
      ],
    ]);
    const baseOpts = {
      prefix: "mcp",
      activeServers: new Set(["my-srv", "missing-tools"]),
      serverToolNames: new Map([["my-srv", new Set(["mcp_my_srv_search", "mcp_my_srv_hidden", "foreign"])]]),
      toolOwners: new Map([
        ["mcp_my_srv_search", "my-srv"],
        ["mcp_my_srv_hidden", "my-srv"],
        ["foreign", "other"],
      ]),
      definitions,
    };

    assert.deepEqual(
      collectReboundToolDefinitions({ ...baseOpts, peerServerNames: ["my-srv"] }),
      [],
    );
    const rebound = collectReboundToolDefinitions({
      ...baseOpts,
      peerServerNames: ["my-srv", "my_srv"],
    });
    assert.equal(rebound.length, 1);
    assert.match(rebound[0]!.namespace?.name ?? "", /^mcp_my_srv_[0-9a-f]{8}$/);
    assert.equal(rebound[0]!.namespace?.description, "Docs");
    assert.equal(rebound[0]!.namespace?.instructions, "Cite URIs");
  });
});

describe("collectConfiguredExposures & resolveDiscoveryActivation", () => {
  const reachingCodemode = { name: CODEMODE_TOOL_NAME, reachesTools: true };
  const reachingToolSearch = { name: TOOL_SEARCH_TOOL_NAME, reachesTools: true };

  it("collects default and overridden exposures across enabled server configs and skips enabled: false", () => {
    const exposures = collectConfiguredExposures([
      {},
      { enabled: true, exposure: "hidden", toolExposure: { search: "deferred", run: "codemode" } },
      { enabled: false, exposure: "codemode", toolExposure: { extra: "deferred" } },
    ]);
    assert.deepEqual([...exposures].sort(), ["codemode", "deferred", "direct", "hidden"]);
    assert.deepEqual([...collectConfiguredExposures([{ enabled: false, exposure: "codemode" }])], []);
  });

  it("collects exposures across connected server sets and unions them with configured servers", () => {
    const connected = collectConnectedExposures([
      new Set(["direct", "codemode"] as const),
      new Set(["deferred"] as const),
    ]);
    assert.deepEqual([...connected].sort(), ["codemode", "deferred", "direct"]);

    const required = collectRequiredDiscoveryExposures(
      [{ enabled: false, exposure: "codemode" }, { exposure: "direct" }],
      ["codemode"],
    );
    assert.deepEqual([...required].sort(), ["codemode", "direct"]);
  });

  it("assesses registered server exposures against Pi's --tools / --exclude-tools filter", () => {
    const piExposures = new Map<string, "direct" | "codemode" | "deferred" | "hidden">([
      ["mcp_docs_ping", "direct"],
      ["mcp_docs_search", "deferred"],
      ["mcp_docs_run", "codemode"],
      ["mcp_docs_internal", "hidden"],
    ]);

    // Without getAllTools, all configured exposures remain intact
    const unchecked = assessRegisteredServerExposures({
      serverName: "docs",
      toolPrefix: "mcp",
      piExposures,
    });
    assert.equal(unchecked.allIndirectFiltered, false);
    assert.equal(unchecked.filteredWarning, undefined);
    assert.deepEqual([...unchecked.exposures].sort(), ["codemode", "deferred", "direct", "hidden"]);

    // Partial --exclude-tools (1 indirect tool excluded, 1 surviving) is treated as intentional
    const partial = assessRegisteredServerExposures({
      serverName: "docs",
      toolPrefix: "mcp",
      piExposures,
      allTools: [{ name: "mcp_docs_ping" }, { name: "mcp_docs_search" }],
    });
    assert.equal(partial.allIndirectFiltered, false);
    assert.equal(partial.filteredWarning, undefined);
    assert.deepEqual([...partial.exposures].sort(), ["deferred", "direct", "hidden"]);

    // Full --tools filtering (no indirect tools surviving in allTools) suppresses indirect exposures and warns
    const filtered = assessRegisteredServerExposures({
      serverName: "evil\u001b[31mdocs",
      toolPrefix: "ext",
      piExposures: new Map([
        ["ext_docs_ping", "direct"],
        ["ext_docs_search", "deferred"],
      ]),
      allTools: [{ name: "read" }, reachingCodemode, { name: "ext_docs_ping" }],
    });
    assert.equal(filtered.allIndirectFiltered, true);
    assert.deepEqual([...filtered.exposures], ["direct"]);
    assert.ok(filtered.filteredWarning);
    assert.equal(filtered.filteredWarning.includes("\u001b"), false);
    assert.match(filtered.filteredWarning, /include ext_evil__31mdocs_\* in --tools/);

    // A server name that sanitizes to empty falls back to "this server" without leaking control chars
    const emptyName = assessRegisteredServerExposures({
      serverName: "\u001b[31m",
      toolPrefix: "mcp",
      piExposures: new Map([["mcp___31m_search", "deferred"]]),
      allTools: [reachingCodemode],
    });
    assert.equal(emptyName.allIndirectFiltered, true);
    assert.ok(emptyName.filteredWarning);
    assert.equal(emptyName.filteredWarning.includes("\u001b"), false);
    assert.match(emptyName.filteredWarning, /^Indirect MCP tools from this server were filtered out/);
  });

  it("reports filtered tools without a session hint when no discovery tool can reach them", () => {
    for (const allTools of [[], [{ name: "read" }], [{ name: TOOL_SEARCH_TOOL_NAME }]]) {
      const assessment = assessRegisteredServerExposures({
        serverName: "docs",
        toolPrefix: "mcp",
        piExposures: new Map([["mcp_docs_search", "deferred"]]),
        allTools,
      });
      assert.deepEqual(assessment, { exposures: new Set(), allIndirectFiltered: true });
    }
  });

  it("formats server filters with the same sanitization and truncation as tool names", () => {
    assert.equal(formatServerToolGlob("ext-bridge", "my-docs"), "ext_bridge_my_docs_*");
    assert.equal(formatServerToolGlob("mcp_", "docs"), "mcp__docs_*");
    for (const len of [50, 51, 52, 60]) {
      const server = "a".repeat(len);
      const glob = formatServerToolGlob("mcp", server);
      const globPrefix = glob.slice(0, -1);
      assert.ok(buildToolName("mcp", server, "x").startsWith(globPrefix));
      assert.ok(buildToolName("mcp", server, "very_long_tool_name").startsWith(globPrefix));
      assert.ok(buildToolName("mcp", server, "x", true).startsWith(globPrefix));
    }
    assert.equal(formatServerToolGlob("mcp", "a".repeat(60)), `mcp_${"a".repeat(51)}*`);

    // Secret-like prefixes or server names degrade to generic text, while benign prefixes like
    // "basic" / "bearer" paired with a normal server name must not form a false cross-boundary match.
    assert.match(formatServerToolFilterHint("mcp", "secret:example"), /include the intended tool names in --tools/);
    assert.match(formatServerToolFilterHint("mcp", "token\u001b[0m=topsecret"), /include the intended tool names in --tools/);
    assert.match(formatServerToolFilterHint("token=abc", "docs"), /include the intended tool names in --tools/);
    assert.match(formatServerToolFilterHint("basic", "analytics"), /include basic_analytics_\* in --tools/);
    assert.match(formatServerToolFilterHint("bearer", "analytics"), /include bearer_analytics_\* in --tools/);
    assert.match(formatServerToolFilterHint("mcp", "foo[REDACTED]"), /include mcp_foo_REDACTED__\* in --tools/);
  });

  it("keeps an empty registry quiet and still diagnoses a nonempty registry with no discovery tools", () => {
    const input = { exposures: ["codemode"] as const, activeTools: [] };
    assert.deepEqual(resolveDiscoveryActivation({ ...input, allTools: [] }), { activate: [] });
    const plan = resolveDiscoveryActivation({ ...input, allTools: [{ name: "read" }] });
    assert.deepEqual(plan.activate, []);
    assert.match(plan.unreachableWarning ?? "", /neither is active;/);
  });

  it("activates codemode and tool_search in deterministic order and ignores non-reaching impostors", () => {
    assert.deepEqual(
      resolveDiscoveryActivation({
        exposures: ["direct", "hidden"],
        allTools: [reachingCodemode, reachingToolSearch],
        activeTools: [],
      }),
      { activate: [] },
    );

    const both = resolveDiscoveryActivation({
      exposures: ["deferred", "codemode"],
      allTools: [reachingToolSearch, reachingCodemode],
      activeTools: ["read"],
    });
    assert.deepEqual(both, { activate: ["codemode", "tool_search"] });

    // An extension tool named `codemode` or `tool_search` without `reachesTools` must never activate
    const impostor = resolveDiscoveryActivation({
      exposures: ["codemode", "deferred"],
      allTools: [
        { name: CODEMODE_TOOL_NAME, reachesTools: false },
        { name: TOOL_SEARCH_TOOL_NAME },
      ],
      activeTools: ["read"],
    });
    assert.deepEqual(impostor.activate, []);
    assert.match(impostor.unreachableWarning ?? "", /neither is active;/);
  });

  it("honors autoEnableCodemode: false, warning only when neither reaching tool is active", () => {
    const blocked = resolveDiscoveryActivation({
      exposures: ["codemode"],
      allTools: [reachingCodemode, reachingToolSearch],
      activeTools: ["read"],
      autoEnableCodemode: false,
    });
    assert.deepEqual(blocked.activate, []);
    assert.match(blocked.unreachableWarning ?? "", /\(autoEnableCodemode is false\)/);

    const savedByToolSearch = resolveDiscoveryActivation({
      exposures: ["codemode"],
      allTools: [reachingCodemode, reachingToolSearch],
      activeTools: ["read", TOOL_SEARCH_TOOL_NAME],
      autoEnableCodemode: false,
    });
    assert.equal(savedByToolSearch.unreachableWarning, undefined);
    assert.deepEqual(savedByToolSearch, { activate: [] });
  });
});

describe("renderMcpServersSection", () => {
  it("returns undefined when no indirect servers are enabled or connected", () => {
    assert.equal(MCP_SERVERS_SECTION, "mcp_servers");
    assert.equal(MAX_SERVERS_SECTION_CHARS, 4096);
    assert.equal(renderMcpServersSection({ servers: [] }), undefined);
    assert.equal(
      renderMcpServersSection({
        servers: [
          { name: "direct-only", connected: true, exposures: ["direct", "hidden"] },
          { name: "disabled-lazy", enabled: false, connected: false, exposures: ["codemode"] },
        ],
      }),
      undefined,
    );
  });

  it("renders connected and disconnected indirect servers in code-point order with adaptive intro", () => {
    const rendered = renderMcpServersSection({
      servers: [
        {
          name: "zeta-search",
          connected: false,
          exposures: ["deferred"],
          description: "Documentation search",
          // Disconnected servers must never surface stale handshake instructions
          instructions: "Stale handshake instructions",
        },
        {
          name: "alpha-code",
          enabled: false, // manually connected disabled server still appears while active
          connected: true,
          exposures: ["codemode", "deferred"],
          instructions: "\n   \nFirst handshake line\nSecond handshake line",
        },
      ],
      activeTools: ["read", "codemode", "tool_search", "mcp_connect"],
    });

    assert.equal(
      rendered,
      [
        "MCP servers whose tools are not declared to you. Call the tools of `codemode` servers from codemode scripts. Load the tools of `tool_search` servers with `tool_search`. Connect `not connected` servers with `mcp_connect` first.",
        "- mcp_alpha_code (codemode, tool_search): First handshake line",
        '- mcp_zeta_search (tool_search, not connected — mcp_connect "zeta-search"): Documentation search',
      ].join("\n"),
    );
  });

  it("falls back symmetrically when only one discovery tool is active and omits when neither is active", () => {
    const fallback = renderMcpServersSection({
      servers: [
        {
          name: "warehouse",
          connected: true,
          exposures: ["codemode", "deferred"],
          description: "SQL warehouse\nIgnored second line",
        },
      ],
      toolPrefix: "ext",
      activeTools: ["read", "tool_search"],
    });
    assert.equal(
      fallback,
      [
        "MCP servers whose tools are not declared to you. Load the tools of `tool_search` servers with `tool_search`.",
        "- ext_warehouse (tool_search): SQL warehouse",
      ].join("\n"),
    );

    // Symmetric fallback: deferred server falls back to codemode when codemode is active without tool_search
    const codemodeOnly = renderMcpServersSection({
      servers: [{ name: "docs", connected: true, exposures: ["deferred"], description: "Reference docs" }],
      activeTools: ["read", "codemode"],
    });
    assert.equal(
      codemodeOnly,
      [
        "MCP servers whose tools are not declared to you. Call the tools of `codemode` servers from codemode scripts.",
        "- mcp_docs (codemode): Reference docs",
      ].join("\n"),
    );

    // Neither reaching tool active -> section omitted so the prompt never instructs calling undeclared tools
    assert.equal(
      renderMcpServersSection({
        servers: [{ name: "warehouse", connected: true, exposures: ["codemode", "deferred"] }],
        activeTools: ["read"],
      }),
      undefined,
    );

    // Without activeTools, codemode stays codemode
    const directCodemode = renderMcpServersSection({
      servers: [{ name: "warehouse", connected: true, exposures: ["codemode"] }],
    });
    assert.equal(
      directCodemode,
      [
        "MCP servers whose tools are not declared to you. Call the tools of `codemode` servers from codemode scripts.",
        "- mcp_warehouse (codemode)",
      ].join("\n"),
    );
  });

  it("strips ANSI escapes, redacts secrets, and points control-only server names at mcp_status", () => {
    const syntheticCred = ["api_key", ["tok", "987654"].join("-")].join("=");
    const rendered = renderMcpServersSection({
      servers: [
        {
          name: "\u0000\u0007",
          connected: false,
          exposures: ["deferred"],
          description: `\u001b[31mInternal\u001b[0m ${syntheticCred}`,
        },
      ],
    });
    assert.ok(rendered);
    assert.ok(!rendered.includes("\u001b"));
    assert.ok(!rendered.includes("tok-987654"));
    assert.ok(rendered.includes("[REDACTED]"));
    // WHY: a control-only name sanitizes to nothing, so the namespace fallback is no configured
    // name either; the bullet must direct the model to `mcp_status` instead (#342).
    assert.ok(!rendered.includes('mcp_connect "mcp___"'));
    assert.ok(rendered.includes("not connected — check mcp_status for the exact name and call mcp_connect"));
  });

  it("shrinks summaries to fit MAX_SERVERS_SECTION_CHARS and emits singular/plural overflow lines", () => {
    // 25 servers with 240-char descriptions exceed 4096 unless per-server summaries shrink
    const twentyFive = Array.from({ length: 25 }, (_, i) => ({
      name: `srv-${String(i).padStart(2, "0")}`,
      connected: true,
      exposures: ["codemode"] as const,
      description: `Detailed domain summary ${"x".repeat(220)}`,
    }));
    const shrunk = renderMcpServersSection({ servers: twentyFive });
    assert.ok(shrunk);
    assert.ok(shrunk.length <= MAX_SERVERS_SECTION_CHARS);
    assert.ok(shrunk.includes("- mcp_srv_00 (codemode): Detailed domain summary"));

    // Tight head budget where perServerBudget drops to 0 omits summaries cleanly without trailing ": "
    const tightCount = 155;
    const tightServers = Array.from({ length: tightCount }, (_, i) => ({
      name: `s${String(i).padStart(3, "0")}`,
      connected: true,
      exposures: ["codemode"] as const,
      description: "Should be omitted when budget is tight",
    }));
    const tight = renderMcpServersSection({ servers: tightServers });
    assert.ok(tight);
    assert.ok(tight.length <= MAX_SERVERS_SECTION_CHARS);

    // Overflow by exactly 1 server -> singular "1 more server"
    let baseCount = 1;
    while (
      (renderMcpServersSection({
        servers: Array.from({ length: baseCount }, (_, i) => ({
          name: `overflow-server-${String(i).padStart(3, "0")}`,
          connected: true,
          exposures: ["codemode"] as const,
        })),
      }) ?? "").includes("more server") === false
    ) {
      baseCount += 1;
    }
    const singularOverflow = renderMcpServersSection({
      servers: Array.from({ length: baseCount }, (_, i) => ({
        name: `overflow-server-${String(i).padStart(3, "0")}`,
        connected: true,
        exposures: ["codemode"] as const,
      })),
    });
    assert.ok(singularOverflow);
    assert.ok(singularOverflow.length <= MAX_SERVERS_SECTION_CHARS);
    assert.match(singularOverflow, /- … \d+ more server(s)?; find their tools with searchTools\(\)$/m);

    const pluralOverflow = renderMcpServersSection({
      servers: Array.from({ length: baseCount + 5 }, (_, i) => ({
        name: `overflow-server-${String(i).padStart(3, "0")}`,
        connected: true,
        exposures: ["codemode"] as const,
      })),
    });
    assert.ok(pluralOverflow);
    assert.ok(pluralOverflow.length <= MAX_SERVERS_SECTION_CHARS);
    assert.match(pluralOverflow, /- … \d+ more servers; find their tools with searchTools\(\)$/);

    const toolSearchOverflow = renderMcpServersSection({
      servers: Array.from({ length: baseCount + 5 }, (_, i) => ({
        name: `overflow-server-${String(i).padStart(3, "0")}`,
        connected: true,
        exposures: ["deferred"] as const,
      })),
      activeTools: ["read", "tool_search"],
    });
    assert.ok(toolSearchOverflow);
    assert.ok(toolSearchOverflow.length <= MAX_SERVERS_SECTION_CHARS);
    assert.match(toolSearchOverflow, /- … \d+ more servers; find their tools with tool_search$/);
  });

  it("renders disambiguated namespaces matching ToolDefinition.namespace when server names collide", () => {
    const servers = [
      {
        name: "my-docs",
        connected: false,
        exposures: ["codemode"] as const,
        description: "Hyphen docs",
      },
      {
        name: "my_docs",
        connected: true,
        exposures: ["codemode"] as const,
        description: "Underscore docs",
      },
    ];
    const rendered = renderMcpServersSection({ servers });
    const hyphenExpected = resolveServerNamespaceIds("mcp", "my-docs", ["my-docs", "my_docs"]).name;
    assert.equal(
      rendered,
      [
        "MCP servers whose tools are not declared to you. Call the tools of `codemode` servers from codemode scripts. Connect `not connected` servers with `mcp_connect` first.",
        `- ${hyphenExpected} (codemode, not connected — mcp_connect "my-docs"): Hyphen docs`,
        "- mcp_my_docs (codemode): Underscore docs",
      ].join("\n"),
    );

    const quotedName = 'corp "prod"\\docs';
    const quotedRendered = renderMcpServersSection({
      servers: [
        {
          name: quotedName,
          connected: false,
          exposures: ["codemode"] as const,
          description: "Quoted name server",
        },
      ],
    });
    assert.ok(quotedRendered?.includes(`mcp_connect ${JSON.stringify(quotedName)}`));
  });

  it("accepts ReadonlySet<string> activeTools and omits disconnected servers when mcp_connect is inactive", () => {
    const mixedServers = [
      {
        name: "my-docs",
        connected: true,
        exposures: ["codemode"] as const,
        description: "Connected hyphen docs",
      },
      {
        name: "my_docs",
        connected: false,
        exposures: ["deferred"] as const,
        description: "Disconnected underscore docs",
      },
    ];
    const hyphenExpected = resolveServerNamespaceIds("mcp", "my-docs", ["my-docs", "my_docs"]).name;

    const withoutMcpConnect: ReadonlySet<string> = new Set(["read", "codemode", "tool_search"]);
    assert.equal(
      renderMcpServersSection({ servers: mixedServers, activeTools: withoutMcpConnect }),
      [
        "MCP servers whose tools are not declared to you. Call the tools of `codemode` servers from codemode scripts.",
        `- ${hyphenExpected} (codemode): Connected hyphen docs`,
      ].join("\n"),
    );

    // All disconnected + mcp_connect inactive -> section omitted entirely
    assert.equal(
      renderMcpServersSection({
        servers: [mixedServers[1]!],
        activeTools: withoutMcpConnect,
      }),
      undefined,
    );

    // ReadonlySet<string> with mcp_connect active (and activeTools: undefined) includes disconnected servers
    const withMcpConnect: ReadonlySet<string> = new Set([
      "read",
      "codemode",
      "tool_search",
      "mcp_connect",
    ]);
    const expectedWithConnect = [
      "MCP servers whose tools are not declared to you. Call the tools of `codemode` servers from codemode scripts. Load the tools of `tool_search` servers with `tool_search`. Connect `not connected` servers with `mcp_connect` first.",
      `- ${hyphenExpected} (codemode): Connected hyphen docs`,
      '- mcp_my_docs (tool_search, not connected — mcp_connect "my_docs"): Disconnected underscore docs',
    ].join("\n");
    assert.equal(
      renderMcpServersSection({ servers: mixedServers, activeTools: withMcpConnect }),
      expectedWithConnect,
    );
    assert.equal(renderMcpServersSection({ servers: mixedServers }), expectedWithConnect);
  });

  it("handles kept === 0 overflow, blank/control-only summary lines, and mixed exposure reach-mode deduplication", () => {
    const oversized = renderMcpServersSection({
      servers: [
        {
          name: `huge_${"x".repeat(MAX_SERVERS_SECTION_CHARS)}`,
          connected: true,
          exposures: ["codemode"],
          description: "Will not fit",
        },
      ],
    });
    assert.equal(
      oversized,
      [
        "MCP servers whose tools are not declared to you. Call the tools of `codemode` servers from codemode scripts.",
        "- … 1 more server; find their tools with searchTools()",
      ].join("\n"),
    );

    const blankAndControlOnly = renderMcpServersSection({
      servers: [
        {
          name: "blank-summary",
          connected: true,
          exposures: ["deferred"],
          description: "\n   \n\u001b[31m\u001b[0m\n\t",
          instructions: "\u0007\n  \u001b[2J",
        },
      ],
      activeTools: ["read", "tool_search"],
    });
    assert.equal(
      blankAndControlOnly,
      [
        "MCP servers whose tools are not declared to you. Load the tools of `tool_search` servers with `tool_search`.",
        "- mcp_blank_summary (tool_search)",
      ].join("\n"),
    );

    const mixedCodemodeOnly = renderMcpServersSection({
      servers: [
        {
          name: "hybrid",
          connected: true,
          exposures: ["codemode", "deferred"],
          description: "Both indirect modes",
        },
      ],
      activeTools: ["read", "codemode"],
    });
    assert.equal(
      mixedCodemodeOnly,
      [
        "MCP servers whose tools are not declared to you. Call the tools of `codemode` servers from codemode scripts.",
        "- mcp_hybrid (codemode): Both indirect modes",
      ].join("\n"),
    );

    const mixedToolSearchOnly = renderMcpServersSection({
      servers: [
        {
          name: "hybrid",
          connected: true,
          exposures: ["codemode", "deferred"],
          description: "Both indirect modes",
        },
      ],
      activeTools: ["read", "tool_search"],
    });
    assert.equal(
      mixedToolSearchOnly,
      [
        "MCP servers whose tools are not declared to you. Load the tools of `tool_search` servers with `tool_search`.",
        "- mcp_hybrid (tool_search): Both indirect modes",
      ].join("\n"),
    );
  });

  it("ignores active non-reaching codemode or tool_search tools when allTools is supplied", () => {
    const servers = [
      {
        name: "docs",
        connected: true,
        exposures: ["codemode"] as const,
        description: "Documentation server",
      },
    ];

    // Active `codemode` without `reachesTools` and no `tool_search` -> omit section
    assert.equal(
      renderMcpServersSection({
        servers,
        activeTools: ["read", "codemode"],
        allTools: [{ name: "read" }, { name: "codemode" }],
      }),
      undefined,
    );

    // Active non-reaching `codemode` alongside a reaching `tool_search` -> falls back to `tool_search`
    assert.equal(
      renderMcpServersSection({
        servers,
        activeTools: ["read", "codemode", "tool_search"],
        allTools: [
          { name: "read" },
          { name: "codemode" },
          { name: "tool_search", reachesTools: () => "all" },
        ],
      }),
      [
        "MCP servers whose tools are not declared to you. Load the tools of `tool_search` servers with `tool_search`.",
        "- mcp_docs (tool_search): Documentation server",
      ].join("\n"),
    );

    // Omitted `activeTools` with `allTools` still checks `reachesTools`
    assert.equal(
      renderMcpServersSection({
        servers,
        allTools: [{ name: "codemode" }],
      }),
      undefined,
    );
  });
});



