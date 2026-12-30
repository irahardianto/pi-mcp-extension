/**
 * Property-based fuzz tests using fast-check.
 *
 * OpenSSF Scorecard detection:
 * Detected by ossf/scorecard `checks/raw/fuzzing.go` (PropertyBasedTypeScript)
 * via file pattern `*.ts` and regex `from "fast-check"`.
 * Citation: https://github.com/ossf/scorecard/blob/main/checks/raw/fuzzing.go
 *
 * How to reproduce / replay a failure:
 * When fast-check detects a counterexample, it outputs the random seed and
 * shrinking path, for example:
 *   Property failed after 12 tests
 *   { seed: -19324523, path: "0:2:1:1", ... }
 *   Counterexample: [...]
 *
 * To replay the exact failing execution:
 *   FAST_CHECK_SEED=-19324523 node --import tsx/esm --test tests/fuzz.test.ts
 *
 * To scale the iteration count locally for deeper fuzzing:
 *   FAST_CHECK_NUM_RUNS=1000 npm test
 */

import { describe, it } from "node:test";
import assert from "node:assert/strict";
import * as fc from "fast-check";
import * as Type from "typebox";
import type { TSchema } from "typebox";
import { sanitizeStderrLine } from "../src/server-manager.js";
import { isOAuthUnauthorizedError } from "../src/connect-policy.js";
import {
  isSafeAuthorizationUrl,
  parseCallbackUrl,
  CallbackUrlValidationError,
} from "../src/callback-url.js";
import {
  orderUnionMembers,
  convertJsonSchemaToTypebox,
  isValidUnicodePattern,
} from "../src/schema-convert.js";
import { Compile } from "typebox/compile";
import {
  buildToolName,
  convertMcpContent,
  formatProgressText,
  ToolBridge,
} from "../src/tool-bridge.js";
import type { Client } from "@modelcontextprotocol/sdk/client/index.js";
import type { ToolDefinition } from "@earendil-works/pi-coding-agent";
import { parseRegisteredServerConfig, ServerConfigSchema } from "../src/config.js";
import { stripJsonComments } from "../src/jsonc.js";
import {
  createHeadersFetch,
  discoverManualAuthChallenge,
} from "../src/auth-challenge.js";
import { McpError } from "../src/errors.js";
import { buildLogEntry, describeError, formatLogLine } from "../src/debug-log-format.js";
import { redactSecrets } from "../src/secret-redaction.js";
import { sanitizeTerminalText } from "../src/terminal-text.js";
import { parseResourceArguments } from "../src/commands.js";
import { convertResourceContents } from "../src/resource-bridge.js";
import { formatResourceCatalog } from "../src/register-commands.js";
import { sanitizeServerInstructions } from "../src/server-status.js";
import { EventEmitter } from "node:events";
import {
  browserOpenCommand,
  openBrowser,
  type BrowserChildProcess,
  type BrowserSpawnOptions,
} from "../src/authorize-browser.js";
import {
  DebugLog,
  getDebugLog,
  isUiActive,
  setDebugLog,
  setDiagnosticUi,
} from "../src/debug-log.js";
import { createTransport } from "../src/transport-factory.js";
import {
  MAX_SERVERS_SECTION_CHARS,
  renderMcpServersSection,
} from "../src/mcp-servers-prompt.js";
import {
  buildMcpResultSchema,
  buildMcpScriptResult,
} from "../src/tool-result.js";
import { resolveServerNamespaceIds } from "../src/tool-namespace.js";

function parsePositiveInteger(val: string | undefined): number | undefined {
  if (val === undefined) return undefined;
  const num = Number(val);
  return Number.isInteger(num) && num > 0 ? num : undefined;
}

function parseInteger(val: string | undefined): number | undefined {
  if (val === undefined) return undefined;
  const num = Number(val);
  return Number.isInteger(num) ? num : undefined;
}

const DEFAULT_NUM_RUNS = 200;
const NUM_RUNS = parsePositiveInteger(process.env.FAST_CHECK_NUM_RUNS) ?? DEFAULT_NUM_RUNS;
const SEED = parseInteger(process.env.FAST_CHECK_SEED);

function testOptions(overrideRuns?: number): Pick<fc.Parameters<never>, "numRuns" | "seed"> {
  const options: Pick<fc.Parameters<never>, "numRuns" | "seed"> = { numRuns: overrideRuns ?? NUM_RUNS };
  if (SEED !== undefined) {
    options.seed = SEED;
  }
  return options;
}

// ─── Helpers & Arbitraries ─────────────────────────────────────────────────────

const KIND_SYMBOL = Symbol.for("TypeBox.Kind");

function isNullSchema(m: TSchema): boolean {
  const rec = m as Record<string | symbol, unknown>;
  return (
    Type.Type.IsNull(m) ||
    rec["~kind"] === "Null" ||
    rec[KIND_SYMBOL] === "Null" ||
    rec["type"] === "null"
  );
}

/** Arbitrary covering basic Unicode, ASCII control codes, and raw binary units */
const arbitraryString = fc.oneof(
  fc.string(),
  fc.string({ unit: "binary-ascii" }),
  fc.string({ unit: "grapheme" }),
  fc.string({ unit: "binary" }),
);

/** RFC 7230 header field name: printable ASCII tokens excluding separators */
const arbitraryHeaderKey = fc
  .stringMatching(/^[a-zA-Z0-9!#$%&'*+\-.^_`|~]+$/)
  .filter((k) => k.length > 0 && k.length <= 64 && k !== "__proto__" && k !== "constructor");

/** RFC 7230 header field value: printable ASCII characters */
const arbitraryHeaderValue = fc
  .stringMatching(/^[\t\x20-\x7e]*$/)
  .filter((v) => !v.startsWith(" ") && !v.endsWith(" ") && !v.startsWith("\t") && !v.endsWith("\t"));

// ─── Suite 1: sanitizeStderrLine / sanitizeTerminalText ───────────────────────

describe("fuzz: sanitizeStderrLine", () => {
  it("output never contains C0/C1 control chars or ESC, never splits surrogate pairs, and respects maxLength", async () => {
    await fc.assert(
      fc.property(arbitraryString, (line) => {
        const sanitized = sanitizeStderrLine(line);
        assert.equal(typeof sanitized, "string");
        assert.ok(
          !/[\x00-\x1f\x7f-\x9f]/.test(sanitized),
          `Sanitized output must not contain C0/C1/ESC control characters: ${JSON.stringify(sanitized)}`,
        );
        assert.ok(sanitized.length <= 500, `Expected length <= 500, got ${sanitized.length}`);
        if (!/[\uD800-\uDFFF]/u.test(line)) {
          assert.ok(
            !/[\uD800-\uDFFF]/u.test(sanitized),
            `Sanitized output must not introduce lone surrogates: ${JSON.stringify(sanitized)}`,
          );
        }
      }),
      testOptions(),
    );
  });

  it("is strictly idempotent on all inputs", async () => {
    await fc.assert(
      fc.property(arbitraryString, (line) => {
        const first = sanitizeStderrLine(line);
        const second = sanitizeStderrLine(first);
        assert.equal(second, first, "Sanitizing twice must yield the exact same string");
      }),
      testOptions(),
    );
  });

  it("preserves clean single-line text without escapes or control characters within maxLength", async () => {
    // Generate single-line printable ASCII strings within the 500-char default limit
    const cleanString = fc.stringMatching(/^[\x20-\x7e]{0,500}$/);

    await fc.assert(
      fc.property(cleanString, (clean) => {
        assert.equal(sanitizeStderrLine(clean), clean, "Clean string must not be modified");
      }),
      testOptions(),
    );
  });

  it("strips ANSI escape sequences (CSI, OSC, DCS, ST) and trailing carriage returns", async () => {
    const ansiSequence = fc.oneof(
      fc.constant("\x1b[31;1m"),
      fc.constant("\x1b[0m"),
      fc.constant("\x1b[2K"),
      fc.constant("\x1b]0;terminal title\x07"),
      fc.constant("\x1b]8;;https://example.com\x1b\\"),
      fc.constant("\x1bPq\"1;1;100;100\x1b\\"),
      fc.constant("\x1b@"),
      fc.constant("\x1b_"),
      fc.constant("\r"),
    );

    const noisyString = fc
      .array(fc.oneof(fc.string({ unit: "grapheme-ascii" }), ansiSequence), { maxLength: 20 })
      .map((chunks) => chunks.join(""));

    await fc.assert(
      fc.property(noisyString, (noisy) => {
        const sanitized = sanitizeStderrLine(noisy);
        assert.ok(!/[\x00-\x1f\x7f-\x9f]/.test(sanitized));
        assert.ok(!sanitized.endsWith("\r"));
        assert.equal(sanitizeStderrLine(sanitized), sanitized);
      }),
      testOptions(),
    );
  });
});

// ─── Suite 2: isOAuthUnauthorizedError ────────────────────────────────────────

describe("fuzz: isOAuthUnauthorizedError", () => {
  it("never throws on arbitrary JS values and always returns a boolean", async () => {
    await fc.assert(
      fc.property(fc.anything(), (val) => {
        const result = isOAuthUnauthorizedError(val);
        assert.equal(typeof result, "boolean");
      }),
      testOptions(),
    );
  });

  it("terminates safely and returns a boolean on cyclic cause graphs", async () => {
    await fc.assert(
      fc.property(
        fc.string(),
        fc.option(fc.integer({ min: 100, max: 599 })),
        (message, status) => {
          const obj: Record<string, unknown> = { message };
          if (status !== null) {
            obj["status"] = status;
          }
          // Create cyclic self-reference and 2-node cycle
          obj["cause"] = obj;
          const cycleNode: Record<string, unknown> = { message: "nested", cause: obj };
          obj["nested"] = cycleNode;

          const result = isOAuthUnauthorizedError(obj);
          assert.equal(typeof result, "boolean");
        },
      ),
      testOptions(),
    );
  });

  it("never classifies HTTP status codes 100..599 other than 401 and 403 as unauthorized", async () => {
    const non401Status = fc
      .integer({ min: 100, max: 599 })
      .filter((s) => s !== 401 && s !== 403);

    await fc.assert(
      fc.property(non401Status, fc.string(), (status, extra) => {
        // Even if message mentions 401 or Unauthorized, an explicit non-401/403 status is rejected
        const errObj = {
          status,
          message: `HTTP 401 Unauthorized ${extra}`,
        };
        assert.equal(
          isOAuthUnauthorizedError(errObj),
          false,
          `HTTP status ${status} must not be classified as OAuth unauthorized`,
        );
      }),
      testOptions(),
    );
  });

  it("classifies HTTP status 401 as unauthorized", async () => {
    await fc.assert(
      fc.property(fc.string(), (message) => {
        assert.equal(isOAuthUnauthorizedError({ status: 401, message }), true);
        assert.equal(isOAuthUnauthorizedError({ statusCode: 401, message }), true);
        assert.equal(isOAuthUnauthorizedError({ code: 401, message }), true);
      }),
      testOptions(),
    );
  });

  it("classifies HTTP status 403 as unauthorized only with insufficient_scope or trying upscoping", async () => {
    await fc.assert(
      fc.property(fc.string(), (extra) => {
        const withScope = Object.assign(new Error(`Access denied: insufficient_scope for action ${extra}`), { status: 403 });
        assert.equal(isOAuthUnauthorizedError(withScope), true);

        const withUpscoping = Object.assign(new Error(`forbidden: trying upscoping ${extra}`), { status: 403 });
        assert.equal(isOAuthUnauthorizedError(withUpscoping), true);

        const withoutScope = Object.assign(new Error(`Forbidden: generic access denied ${extra}`), { status: 403 });
        // Unless extra coincidentally contains the keywords, status 403 without scope is false
        const hasKeyword = /\b(insufficient_scope|trying upscoping)\b/i.test(withoutScope.message);
        assert.equal(isOAuthUnauthorizedError(withoutScope), hasKeyword);
      }),
      testOptions(),
    );
  });

  it("never classifies error messages reporting non-401/403 HTTP status as unauthorized", async () => {
    const non401Status = fc
      .integer({ min: 100, max: 599 })
      .filter((s) => s !== 401 && s !== 403);

    await fc.assert(
      fc.property(non401Status, (status) => {
        // Construct messages that report non-401/403 HTTP status before any 401 substring
        const msg1 = new Error(`HTTP ${status}: server returned error (was trying 401 retry)`);
        assert.equal(isOAuthUnauthorizedError(msg1), false);

        const msg2 = new Error(`status code: ${status} (401 Unauthorized in body)`);
        assert.equal(isOAuthUnauthorizedError(msg2), false);

        const msg3 = new Error(`POSTing to https://api.example.com: ${status} Unauthorized`);
        assert.equal(isOAuthUnauthorizedError(msg3), false);
      }),
      testOptions(),
    );
  });

  it("never classifies McpError with code 'tool' as unauthorized", async () => {
    await fc.assert(
      fc.property(fc.string(), (msg) => {
        const toolErr = new McpError(`HTTP 401 Unauthorized invalid_token ${msg}`, "srv", "tool");
        assert.equal(
          isOAuthUnauthorizedError(toolErr),
          false,
          "Tool execution errors must never trigger OAuth re-authentication",
        );
      }),
      testOptions(),
    );
  });
});

// ─── Suite 3: isSafeAuthorizationUrl ──────────────────────────────────────────

describe("fuzz: isSafeAuthorizationUrl", () => {
  it("never throws on arbitrary strings and returns a boolean", async () => {
    await fc.assert(
      fc.property(arbitraryString, (s) => {
        const result = isSafeAuthorizationUrl(s);
        assert.equal(typeof result, "boolean");
      }),
      testOptions(),
    );
  });

  it("returns true only for https: or http: with loopback host", async () => {
    await fc.assert(
      fc.property(arbitraryString, (s) => {
        const isSafe = isSafeAuthorizationUrl(s);
        if (isSafe) {
          const parsed = new URL(s);
          const isHttps = parsed.protocol === "https:";
          const isLoopbackHttp =
            parsed.protocol === "http:" &&
            (parsed.hostname === "localhost" ||
              parsed.hostname === "127.0.0.1" ||
              parsed.hostname === "::1" ||
              parsed.hostname === "[::1]");
          assert.ok(
            isHttps || isLoopbackHttp,
            `Safe URL must be https or loopback http: ${s}`,
          );
        }
      }),
      testOptions(),
    );
  });

  it("strictly rejects dangerous URI schemes", async () => {
    const dangerousScheme = fc.constantFrom(
      "javascript:",
      "file:",
      "data:",
      "blob:",
      "vbscript:",
      "ftp:",
      "ssh:",
      "mailto:",
    );

    await fc.assert(
      fc.property(dangerousScheme, fc.string(), (scheme, rest) => {
        const url = `${scheme}//${rest}`;
        assert.equal(isSafeAuthorizationUrl(url), false, `Scheme ${scheme} must be rejected`);
      }),
      testOptions(),
    );
  });

  it("strictly rejects remote http: URLs", async () => {
    const remoteDomain = fc.domain();
    await fc.assert(
      fc.property(remoteDomain, fc.integer({ min: 1, max: 65535 }), (domain, port) => {
        // Exclude loopback names
        if (["localhost", "127.0.0.1", "::1", "[::1]"].includes(domain)) return;
        const remoteUrl = `http://${domain}:${port}/auth`;
        assert.equal(isSafeAuthorizationUrl(remoteUrl), false, `Remote http URL must be rejected: ${remoteUrl}`);
      }),
      testOptions(),
    );
  });
});

// ─── Suite 4: parseCallbackUrl ────────────────────────────────────────────────

describe("fuzz: parseCallbackUrl", () => {
  it("only throws CallbackUrlValidationError on arbitrary input strings", async () => {
    await fc.assert(
      fc.property(arbitraryString, (input) => {
        try {
          const res = parseCallbackUrl(input);
          assert.ok(typeof res.state === "string");
        } catch (err) {
          assert.ok(
            err instanceof CallbackUrlValidationError,
            `Expected CallbackUrlValidationError but received: ${String(err)}`,
          );
          assert.ok(
            [
              "invalid_url",
              "wrong_origin",
              "wrong_path",
              "missing_state",
              "invalid_state",
              "missing_code",
            ].includes(err.reason),
            `Unexpected validation reason: ${err.reason}`,
          );
        }
      }),
      testOptions(),
    );
  });

  it("roundtrips valid callback URLs with state and code", async () => {
    const validToken = fc.stringMatching(/^[a-zA-Z0-9_\-.]{1,64}$/);

    await fc.assert(
      fc.property(
        fc.integer({ min: 1024, max: 65535 }),
        validToken,
        validToken,
        (port, state, code) => {
          const url = `http://127.0.0.1:${port}/callback?state=${encodeURIComponent(state)}&code=${encodeURIComponent(code)}`;
          const parsed = parseCallbackUrl(url);
          assert.equal(parsed.state, state);
          assert.ok("code" in parsed && parsed.code === code);
        },
      ),
      testOptions(),
    );
  });

  it("returns error payload when OAuth error parameter is present", async () => {
    const validToken = fc.stringMatching(/^[a-zA-Z0-9_\-.]{1,64}$/);

    await fc.assert(
      fc.property(
        fc.integer({ min: 1024, max: 65535 }),
        validToken,
        validToken,
        fc.option(fc.stringMatching(/^[a-zA-Z0-9_\-. ]{1,64}$/)),
        (port, state, error, description) => {
          const params = new URLSearchParams();
          params.set("state", state);
          params.set("error", error);
          if (description !== null) {
            params.set("error_description", description);
          }
          const url = `http://localhost:${port}/callback?${params.toString()}`;
          const parsed = parseCallbackUrl(url);
          assert.equal(parsed.state, state);
          assert.ok("error" in parsed);
          assert.equal(parsed.error, description || error);
        },
      ),
      testOptions(),
    );
  });

  it("rejects callback URLs missing the state parameter", async () => {
    await fc.assert(
      fc.property(fc.stringMatching(/^[a-zA-Z0-9]{1,32}$/), (code) => {
        const url = `http://localhost:8080/callback?code=${code}`;
        assert.throws(
          () => parseCallbackUrl(url),
          (err: unknown) => err instanceof CallbackUrlValidationError && err.reason === "missing_state",
        );
      }),
      testOptions(),
    );
  });

  it("enforces expectedState string and predicate matching", async () => {
    const validToken = fc.stringMatching(/^[a-zA-Z0-9]{1,32}$/);

    await fc.assert(
      fc.property(validToken, validToken, validToken, (state, expectedState, code) => {
        const url = `http://127.0.0.1:4000/callback?state=${state}&code=${code}`;
        if (state === expectedState) {
          const parsed = parseCallbackUrl(url, { expectedState });
          assert.equal(parsed.state, expectedState);
        } else {
          assert.throws(
            () => parseCallbackUrl(url, { expectedState }),
            (err: unknown) => err instanceof CallbackUrlValidationError && err.reason === "invalid_state",
          );
        }
      }),
      testOptions(),
    );
  });

  it("enforces redirectUrl matching: rejects mismatched port/origin with wrong_origin, mismatched path with wrong_path, and accepts matching URLs", async () => {
    const validToken = fc.stringMatching(/^[a-zA-Z0-9_\-.]{1,32}$/);
    const validPath = fc.stringMatching(/^\/[a-z0-9_\-/]{1,32}$/);

    await fc.assert(
      fc.property(
        fc.integer({ min: 1024, max: 65535 }),
        fc.integer({ min: 1024, max: 65535 }),
        validPath,
        validPath,
        validToken,
        validToken,
        (portExpected, portActual, pathExpected, pathActual, state, code) => {
          const redirectUrl = `http://127.0.0.1:${portExpected}${pathExpected}`;
          const candidateUrl = `http://127.0.0.1:${portActual}${pathActual}?state=${encodeURIComponent(state)}&code=${encodeURIComponent(code)}`;

          if (portExpected !== portActual) {
            assert.throws(
              () => parseCallbackUrl(candidateUrl, { redirectUrl }),
              (err: unknown) =>
                err instanceof CallbackUrlValidationError && err.reason === "wrong_origin",
            );
          } else if (pathExpected !== pathActual) {
            assert.throws(
              () => parseCallbackUrl(candidateUrl, { redirectUrl }),
              (err: unknown) =>
                err instanceof CallbackUrlValidationError && err.reason === "wrong_path",
            );
          } else {
            const parsed = parseCallbackUrl(candidateUrl, { redirectUrl });
            assert.equal(parsed.state, state);
            assert.ok("code" in parsed && parsed.code === code);
          }
        },
      ),
      testOptions(),
    );
  });
});

// ─── Suite 5: orderUnionMembers & convertJsonSchemaToTypebox ──────────────────

describe("fuzz: orderUnionMembers & convertJsonSchemaToTypebox", () => {
  it("orderUnionMembers partitions null schemas strictly before non-null schemas", async () => {
    const memberArb = fc.oneof(
      fc.constant(Type.Type.Null()),
      fc.constant(Type.Type.String()),
      fc.constant(Type.Type.Number()),
      fc.constant(Type.Type.Integer()),
      fc.constant(Type.Type.Boolean()),
      fc.constant(Type.Type.Object({})),
      fc.constant(Type.Type.Array(Type.Type.String())),
      fc.constant({ type: "null" }),
    );

    await fc.assert(
      fc.property(fc.array(memberArb, { maxLength: 25 }), (members) => {
        const ordered = orderUnionMembers(members);
        assert.equal(ordered.length, members.length, "Length must be preserved");

        let seenNonNull = false;
        for (const m of ordered) {
          if (isNullSchema(m)) {
            assert.ok(!seenNonNull, "Null members must precede all non-null members");
          } else {
            seenNonNull = true;
          }
        }

        // Idempotence
        assert.deepEqual(orderUnionMembers(ordered), ordered, "Must be idempotent");
      }),
      testOptions(),
    );
  });

  it("convertJsonSchemaToTypebox never throws or hangs on arbitrary schema objects", async () => {
    await fc.assert(
      fc.property(fc.dictionary(fc.string(), fc.jsonValue()), (schema) => {
        const result = convertJsonSchemaToTypebox(schema);
        assert.equal(typeof result, "object");
        assert.ok(result !== null);
      }),
      testOptions(),
    );
  });

  it("convertJsonSchemaToTypebox breaks recursive and circular $ref cycles safely", async () => {
    await fc.assert(
      fc.property(fc.stringMatching(/^[a-z]{1,10}$/), (defName) => {
        const defs = {
          [defName]: {
            type: "object",
            properties: {
              cycle: { $ref: `#/$defs/${defName}` },
              self: { $ref: "#" },
              allOfCycle: { allOf: [{ $ref: `#/$defs/${defName}` }] },
              allOfSelf: { allOf: [{ $ref: "#" }] },
            },
          },
        };
        const directRef = convertJsonSchemaToTypebox({
          $defs: defs,
          $ref: `#/$defs/${defName}`,
        });
        assert.equal(typeof directRef, "object");
        assert.ok(directRef !== null);

        const allOfRef = convertJsonSchemaToTypebox({
          $defs: defs,
          allOf: [{ $ref: `#/$defs/${defName}` }],
        });
        assert.equal(typeof allOfRef, "object");
        assert.ok(allOfRef !== null);
      }),
      testOptions(),
    );
  });

  it("convertJsonSchemaToTypebox orders Type.Null() first in nullable multi-type arrays", async () => {
    const typesWithNull = fc.constantFrom(
      ["string", "null"],
      ["null", "string"],
      ["number", "null"],
      ["integer", "boolean", "null"],
      ["null", "number", "string"],
    );

    await fc.assert(
      fc.property(typesWithNull, (types) => {
        const result = convertJsonSchemaToTypebox({ type: types });
        assert.equal(typeof result, "object");
        const anyResult = result as { anyOf?: TSchema[] };
        assert.ok(Array.isArray(anyResult.anyOf), "Must produce anyOf union");
        assert.ok(anyResult.anyOf.length >= 2);
        assert.ok(
          isNullSchema(anyResult.anyOf[0]!),
          "First union member must be null to prevent Pi Value.Convert coercion",
        );
      }),
      testOptions(),
    );
  });

  it("convertJsonSchemaToTypebox generates clean object without patternProperties for empty objects", async () => {
    await fc.assert(
      fc.property(fc.constant({ type: "object", properties: {} }), (schema) => {
        const result = convertJsonSchemaToTypebox(schema) as Record<string, unknown>;
        assert.equal(result["type"], "object");
        assert.ok(!("patternProperties" in result), "Empty object must not have patternProperties");
      }),
      testOptions(50),
    );
  });

  it("convertJsonSchemaToTypebox orders Type.Null() first for nullable unions nested in object properties and array items", async () => {
    const nullableTypeCombos = fc.constantFrom(
      ["string", "null"],
      ["null", "number"],
      ["integer", "boolean", "null"],
    );
    const propName = fc.stringMatching(/^[a-zA-Z_][a-zA-Z0-9_]{0,10}$/);

    await fc.assert(
      fc.property(
        propName,
        nullableTypeCombos,
        nullableTypeCombos,
        fc.boolean(),
        (name, objNullableTypes, arrNullableTypes, isRequired) => {
          const schema = {
            type: "object",
            properties: {
              [name]: { type: objNullableTypes },
              itemsList: {
                type: "array",
                items: { type: arrNullableTypes },
              },
            },
            ...(isRequired ? { required: [name] } : {}),
          };

          const result = convertJsonSchemaToTypebox(schema) as {
            properties?: Record<string, { anyOf?: TSchema[] }>;
          };
          assert.ok(result.properties);

          // Check object property
          const propSchema = result.properties[name];
          assert.ok(propSchema);
          assert.ok(Array.isArray(propSchema.anyOf));
          assert.ok(
            isNullSchema(propSchema.anyOf[0]!),
            "Nested object property union must place null first",
          );

          // Check array items
          const arrSchema = result.properties["itemsList"] as unknown as {
            items?: { anyOf?: TSchema[] };
          };
          assert.ok(arrSchema.items);
          assert.ok(Array.isArray(arrSchema.items.anyOf));
          assert.ok(
            isNullSchema(arrSchema.items.anyOf[0]!),
            "Nested array items union must place null first",
          );
        },
      ),
      testOptions(),
    );
  });

  it("convertJsonSchemaToTypebox output compiles cleanly under TypeBox for arbitrary pattern strings (#329)", async () => {
    const trickyPatterns = fc.oneof(
      arbitraryString,
      fc.constantFrom(
        "(?i)^[a-z]+$",
        "\\A[a-z0-9-]+\\z",
        "^[\\w-\\.]+$",
        "([a-z",
        "^[a-z0-9_-]+$",
        "\\p{L}+",
        "",
      ),
    );

    await fc.assert(
      fc.property(trickyPatterns, (pattern) => {
        const schema = {
          type: "object",
          properties: {
            direct: { type: "string", pattern },
            nested: {
              type: "object",
              properties: { inner: { type: "string", pattern } },
            },
            nullable: { type: ["string", "null"], pattern },
          },
        };
        const converted = convertJsonSchemaToTypebox(schema);
        assert.doesNotThrow(() => Compile(converted));
      }),
      testOptions(),
    );
  });

  it("convertJsonSchemaToTypebox and buildMcpResultSchema preserve Object.prototype property names and survive prototype-named types (#330)", async () => {
    const protoKeyArb = fc.constantFrom(
      "toString",
      "constructor",
      "valueOf",
      "hasOwnProperty",
      "prototype",
      "__proto__",
    );
    const propTypeArb = fc.constantFrom("string", "number", "boolean", "toString", "constructor", "__proto__");

    await fc.assert(
      fc.property(
        fc.uniqueArray(protoKeyArb, { minLength: 1, maxLength: 6 }),
        propTypeArb,
        fc.boolean(),
        (keys, propType, requiredNested) => {
          const propsEntries = keys.map((k) => [k, { type: propType }] as const);
          const nestedObj = Object.fromEntries(propsEntries);
          const defsObj = Object.fromEntries(keys.map((k) => [k, { type: "string" }] as const));
          const schema: Record<string, unknown> = {
            type: "object",
            $defs: defsObj,
            properties: {
              ...Object.fromEntries(keys.map((k) => [k, { $ref: `#/$defs/${k}` }] as const)),
              nested: {
                type: "object",
                properties: nestedObj,
              },
            },
            ...(requiredNested ? { required: ["nested"] } : {}),
          };

          const converted = convertJsonSchemaToTypebox(schema) as unknown as {
            properties: Record<string, unknown>;
          };
          assert.equal(Object.getPrototypeOf(converted.properties), Object.prototype);
          for (const key of keys) {
            assert.equal(Object.hasOwn(converted.properties, key), true);
          }
          const nestedProps = (
            converted.properties["nested"] as { properties: Record<string, unknown> }
          ).properties;
          assert.equal(Object.getPrototypeOf(nestedProps), Object.prototype);
          for (const key of keys) {
            assert.equal(Object.hasOwn(nestedProps, key), true);
          }

          const resultSchema = buildMcpResultSchema(schema) as {
            properties: { structuredContent: Record<string, unknown> };
          };
          const scProps = resultSchema.properties.structuredContent["properties"] as Record<string, unknown>;
          const scDefs = resultSchema.properties.structuredContent["$defs"] as Record<string, unknown>;
          for (const key of keys) {
            assert.equal(Object.hasOwn(scProps, key), true);
            assert.equal(Object.hasOwn(scDefs, key), true);
          }
        },
      ),
      testOptions(),
    );
  });

  it("convertJsonSchemaToTypebox translates Draft-04 boolean exclusive bounds cleanly and enforces boundary semantics (#347)", async () => {
    const boundArb = fc.option(fc.integer({ min: -1000, max: 1000 }), { nil: undefined });
    const flagArb = fc.oneof(
      fc.constant(undefined),
      fc.boolean(),
      fc.integer({ min: -1000, max: 1000 }),
    );

    await fc.assert(
      fc.property(
        fc.constantFrom("number", "integer"),
        boundArb,
        flagArb,
        boundArb,
        flagArb,
        (numType, minimum, exclusiveMinimum, maximum, exclusiveMaximum) => {
          const schema: Record<string, unknown> = { type: numType };
          if (minimum !== undefined) schema["minimum"] = minimum;
          if (exclusiveMinimum !== undefined) schema["exclusiveMinimum"] = exclusiveMinimum;
          if (maximum !== undefined) schema["maximum"] = maximum;
          if (exclusiveMaximum !== undefined) schema["exclusiveMaximum"] = exclusiveMaximum;
          const snapshot = { ...schema };

          const converted = convertJsonSchemaToTypebox(schema) as Record<string, unknown>;
          assert.deepEqual(schema, snapshot, "Input schema must not be mutated");

          // Converted schema never leaks boolean or undefined bound properties
          for (const key of ["minimum", "maximum", "exclusiveMinimum", "exclusiveMaximum"]) {
            if (Object.hasOwn(converted, key)) {
              assert.equal(typeof converted[key], "number", `Expected numeric ${key}`);
            }
          }

          if (exclusiveMinimum === true && minimum !== undefined) {
            assert.equal(converted["exclusiveMinimum"], minimum);
            assert.equal(Object.hasOwn(converted, "minimum"), false);
          } else if (typeof exclusiveMinimum === "boolean") {
            assert.equal(Object.hasOwn(converted, "exclusiveMinimum"), false);
            assert.equal(converted["minimum"], minimum);
          }

          if (exclusiveMaximum === true && maximum !== undefined) {
            assert.equal(converted["exclusiveMaximum"], maximum);
            assert.equal(Object.hasOwn(converted, "maximum"), false);
          } else if (typeof exclusiveMaximum === "boolean") {
            assert.equal(Object.hasOwn(converted, "exclusiveMaximum"), false);
            assert.equal(converted["maximum"], maximum);
          }

          const validator = Compile(converted);
          if (exclusiveMinimum === true && minimum !== undefined) {
            assert.equal(validator.Check(minimum), false);
          }
          if (exclusiveMaximum === true && maximum !== undefined) {
            assert.equal(validator.Check(maximum), false);
          }
        },
      ),
      testOptions(),
    );
  });

  it("convertJsonSchemaToTypebox compiles cleanly for arbitrary patternProperties, boolean schemas, non-primitive const/enum, $ref siblings, not, propertyNames, and dependentRequired (#347)", async () => {
    const patternKeyArb = fc.oneof(
      arbitraryString,
      fc.constantFrom("(?i)^x-", "\\Afoo\\z", "[\\w-\\.]", "^x-[a-z]+$", "__proto__", "constructor"),
    );
    const subSchemaArb = fc.oneof(
      fc.boolean(),
      fc.constant({ type: "string" }),
      fc.constant({ type: "number" }),
    );
    const depKeyArb = fc.constantFrom("a", "b", "c", "__proto__", "constructor");

    await fc.assert(
      fc.property(
        fc.uniqueArray(fc.tuple(patternKeyArb, subSchemaArb), {
          minLength: 1,
          maxLength: 4,
          selector: ([k]) => k,
        }),
        fc.boolean(),
        patternKeyArb,
        fc.array(fc.tuple(depKeyArb, fc.array(depKeyArb, { maxLength: 3 })), { maxLength: 3 }),
        fc.jsonValue(),
        (patternEntries, additionalProps, propNamePattern, depEntries, constVal) => {
          const rawPatternProps = Object.fromEntries(patternEntries);
          const rawDepReq = Object.fromEntries(depEntries);
          const hasInvalidPattern = patternEntries.some(([k]) => !isValidUnicodePattern(k));

          const schema: Record<string, unknown> = {
            type: "object",
            $defs: {
              Str: { type: "string", minLength: 2 },
              Never: false,
            },
            patternProperties: rawPatternProps,
            additionalProperties: additionalProps,
            propertyNames: { pattern: propNamePattern },
            dependentRequired: rawDepReq,
            properties: {
              forbidden: false,
              emptyArr: { type: "array", items: false },
              refSibling: { $ref: "#/$defs/Str", maxLength: 10 },
              refNever: { $ref: "#/$defs/Never" },
              notStr: { not: { type: "string" } },
              emptyEnum: { enum: [] },
              anyConst: { const: constVal },
            },
          };

          const converted = convertJsonSchemaToTypebox(schema) as Record<string, unknown>;
          assert.doesNotThrow(() => Compile(converted));

          if (hasInvalidPattern && !additionalProps) {
            assert.equal(
              Object.hasOwn(converted, "additionalProperties"),
              false,
              "additionalProperties: false must be omitted when a non-/u patternProperties key is dropped",
            );
          }
          if (Object.hasOwn(converted, "patternProperties")) {
            const pp = converted["patternProperties"] as Record<string, unknown>;
            assert.equal(Object.getPrototypeOf(pp), Object.prototype);
            for (const key of Object.keys(pp)) {
              assert.equal(isValidUnicodePattern(key), true);
            }
          }
          if (Object.hasOwn(converted, "dependentRequired")) {
            assert.equal(
              Object.getPrototypeOf(converted["dependentRequired"]),
              Object.prototype,
            );
          }

          const validator = Compile(converted);
          assert.equal(validator.Check({ forbidden: "x" }), false);
          assert.equal(validator.Check({ emptyArr: [1] }), false);
          assert.equal(validator.Check({ refNever: 1 }), false);
          assert.equal(validator.Check({ emptyEnum: "x" }), false);
          assert.equal(validator.Check({ notStr: "abc" }), false);
          assert.equal(validator.Check({ refSibling: "a" }), false);
          assert.equal(validator.Check({ refSibling: "12345678901" }), false);
        },
      ),
      testOptions(),
    );
  });
});

// ─── Suite 6: buildToolName ───────────────────────────────────────────────────

describe("fuzz: buildToolName", () => {
  it("always returns identifier matching /^[a-zA-Z0-9_]+$/ with length <= 64", async () => {
    await fc.assert(
      fc.property(
        arbitraryString,
        arbitraryString,
        arbitraryString,
        fc.boolean(),
        (prefix, server, tool, forceHash) => {
          const name = buildToolName(prefix, server, tool, forceHash);
          assert.ok(name.length > 0 && name.length <= 64, `Length ${name.length} must be in [1, 64]`);
          assert.ok(
            /^[a-zA-Z0-9_]+$/.test(name),
            `Tool name "${name}" must match Pi identifier regex`,
          );
          assert.equal(
            buildToolName(prefix, server, tool, forceHash),
            name,
            "Must be deterministic",
          );
        },
      ),
      testOptions(),
    );
  });

  it("forceHash disambiguates names that would otherwise sanitize to identical strings", async () => {
    const component = fc.stringMatching(/^[a-zA-Z0-9]{1,20}$/);

    await fc.assert(
      fc.property(component, component, (server, tool) => {
        // e.g. "a-b" vs "a_b" sanitize identically to "a_b"
        const nameHyphen = buildToolName("mcp", `${server}-sub`, tool, true);
        const nameUnderscore = buildToolName("mcp", `${server}_sub`, tool, true);
        assert.notEqual(
          nameHyphen,
          nameUnderscore,
          "Distinct raw inputs must produce distinct hashed tool names under forceHash",
        );
      }),
      testOptions(),
    );
  });
});

// ─── Suite 6b: ToolBridge intra-server name assignment ────────────────────────

describe("fuzz: ToolBridge intra-server name assignment", () => {
  /** The Pi name → raw MCP tool name map a server's tool set gets, read back through dispatch. */
  async function assignmentFor(toolNames: readonly string[]): Promise<string> {
    const registered = new Map<string, ToolDefinition>();
    let active: string[] = [];
    const bridge = new ToolBridge(
      { toolPrefix: "mcp", requestTimeoutMs: 30000, maxRetries: 5 },
      {
        registerTool: (t: unknown) => {
          const tool = t as ToolDefinition;
          registered.set(tool.name, tool);
        },
        getActiveTools: () => active,
        setActiveTools: (names: string[]) => {
          active = names;
        },
      },
    );

    let called = "";
    const client = {
      request: async () => ({
        tools: toolNames.map((name) => ({ name, inputSchema: { type: "object" } })),
      }),
      callTool: async (params: { name: string }) => {
        called = params.name;
        return { content: [{ type: "text", text: "ok" }] };
      },
    } as unknown as Client;
    await bridge.refreshTools("alpha", client);

    const pairs: string[] = [];
    for (const piName of [...active].sort()) {
      const tool = registered.get(piName);
      assert.ok(tool, `${piName} must be registered`);
      await tool.execute("call", {}, undefined, undefined, undefined as never);
      pairs.push(`${piName}=${called}`);
    }
    assert.equal(pairs.length, toolNames.length, "every tool must stay independently addressable");
    return pairs.join("|");
  }

  it("assigns the same Pi names whatever the tools/list order, and always gives the lossless name the unhashed identifier (#213)", async () => {
    // Every run draws a guaranteed collision group — the same logical name written with "_"
    // (lossless) and with another separator (sanitized) — plus up to three unrelated tools, so
    // the property exercises the collision path instead of hoping a random set produces one.
    const stem = fc.stringMatching(/^[a-z]{1,4}$/);
    const tail = fc.stringMatching(/^[a-z]{1,3}$/);
    const separator = fc.constantFrom("-", ".", " ", "/");
    const extras = fc.uniqueArray(fc.stringMatching(/^[A-Z0-9]{2,4}$/), { maxLength: 3 });
    const toolSet = fc.tuple(stem, tail, separator, extras).map(([head, rest, sep, extraNames]) => {
      const lossless = `${head}_${rest}`;
      // The lossy twin is listed first, so a first-listed-wins implementation is caught.
      return [`${head}${sep}${rest}`, lossless, ...extraNames] as const;
    });

    await fc.assert(
      fc.property(toolSet, async (toolNames) => {
        const lossless = toolNames[1];
        const unhashed = buildToolName("mcp", "alpha", lossless, false);
        const lossyHashed = buildToolName("mcp", "alpha", toolNames[0], true);

        const forward = (await assignmentFor(toolNames)).split("|");
        const reversed = (await assignmentFor([...toolNames].reverse())).split("|");

        assert.deepEqual(
          [...reversed].sort(),
          [...forward].sort(),
          `tools/list order must not change name assignment for ${JSON.stringify(toolNames)}`,
        );
        assert.ok(
          forward.includes(`${unhashed}=${lossless}`),
          `the lossless name must own ${unhashed}, got ${JSON.stringify(forward)}`,
        );
        assert.ok(
          forward.includes(`${lossyHashed}=${toolNames[0]}`),
          `the sanitized name must own ${lossyHashed}, got ${JSON.stringify(forward)}`,
        );
      }),
      testOptions(),
    );
  });
});

// ─── Suite 6c: ToolBridge deterministic active & payload ordering (#278) ─────

describe("fuzz: ToolBridge deterministic active & payload ordering (#278)", () => {
  function makeOrderingBridge(initialActive: string[] = []): {
    bridge: ToolBridge;
    getActive: () => string[];
    setActive: (names: string[]) => void;
    getWriteCount: () => number;
  } {
    let active = [...initialActive];
    let writes = 0;
    const bridge = new ToolBridge(
      { toolPrefix: "mcp", requestTimeoutMs: 30000, maxRetries: 5 },
      {
        registerTool: () => {},
        getActiveTools: () => [...active],
        setActiveTools: (names: string[]) => {
          active = [...names];
          writes += 1;
        },
      },
    );
    return {
      bridge,
      getActive: () => [...active],
      setActive: (names: string[]) => {
        active = [...names];
      },
      getWriteCount: () => writes,
    };
  }

  function makeStaticToolClient(toolNames: readonly string[]): Client {
    return {
      request: async () => ({
        tools: toolNames.map((name) => ({ name, inputSchema: { type: "object" } })),
      }),
    } as unknown as Client;
  }

  it("orderPayloadTools never throws on arbitrary values, never mutates input, and is reference-idempotent", async () => {
    const { bridge } = makeOrderingBridge();
    await bridge.refreshTools("srv", makeStaticToolClient(["alpha", "beta", "gamma"]));

    await fc.assert(
      fc.property(fc.jsonValue(), (raw) => {
        const snapshot = JSON.stringify(raw);
        const once = bridge.orderPayloadTools(raw);
        assert.equal(JSON.stringify(raw), snapshot, "input payload must not be mutated");
        const twice = bridge.orderPayloadTools(once);
        assert.equal(twice, once, "second call on ordered payload must return the exact reference");
      }),
      testOptions(),
    );
  });

  it("converges to the same owned order across permutations, scrambles, and all four provider payload shapes", async () => {
    const serverSpecsArb = fc.uniqueArray(
      fc.record({
        server: fc.stringMatching(/^[a-z]{2,6}$/),
        tools: fc.uniqueArray(fc.stringMatching(/^[a-z0-9]{2,6}$/), { minLength: 1, maxLength: 3 }),
      }),
      { selector: (spec) => spec.server, minLength: 2, maxLength: 3 },
    );
    const foreignArb = fc.uniqueArray(
      fc.stringMatching(/^ext_[a-z]{2,5}$/),
      { minLength: 1, maxLength: 3 },
    );

    await fc.assert(
      fc.property(
        serverSpecsArb,
        foreignArb,
        fc.nat(),
        async (specs, foreignNames, seedNat) => {
          const forwardSpecs = specs;
          const reversedSpecs = [...specs]
            .reverse()
            .map((spec) => ({ server: spec.server, tools: [...spec.tools].reverse() }));

          const runA = makeOrderingBridge(foreignNames);
          for (const spec of forwardSpecs) {
            await runA.bridge.refreshTools(spec.server, makeStaticToolClient(spec.tools));
          }
          const runB = makeOrderingBridge(foreignNames);
          for (const spec of reversedSpecs) {
            await runB.bridge.refreshTools(spec.server, makeStaticToolClient(spec.tools));
          }
          assert.deepEqual(
            runA.getActive(),
            runB.getActive(),
            "connect and tools/list order must not change active tool order",
          );

          const allOwnedSorted = runA.getActive().slice(foreignNames.length);
          assert.ok(allOwnedSorted.length >= 2);
          // Drop one owned tool to simulate an inactive policy-filtered tool, interleave foreign
          // tools, and reverse the remaining active owned tools to simulate `/tree` restoration.
          const droppedIndex = seedNat % allOwnedSorted.length;
          const droppedOwned = allOwnedSorted[droppedIndex]!;
          const activeOwnedReversed = allOwnedSorted
            .filter((_, idx) => idx !== droppedIndex)
            .reverse();
          const scrambled = [
            foreignNames[0]!,
            ...activeOwnedReversed,
            ...foreignNames.slice(1),
          ];

          runA.setActive(scrambled);
          const writesBefore = runA.getWriteCount();
          runA.bridge.orderActiveTools();
          const normalizedActive = runA.getActive();
          assert.equal(normalizedActive.includes(droppedOwned), false, "inactive tool must stay off");
          assert.equal(normalizedActive[0], foreignNames[0]);
          assert.deepEqual(
            normalizedActive.slice(1 + activeOwnedReversed.length),
            foreignNames.slice(1),
            "foreign tools must stay in their slots",
          );
          assert.deepEqual(
            normalizedActive.slice(1, 1 + activeOwnedReversed.length),
            [...activeOwnedReversed].reverse(),
            "active owned tools must be sorted in place",
          );

          const writesAfterFirst = runA.getWriteCount();
          runA.bridge.orderActiveTools();
          assert.equal(
            runA.getWriteCount(),
            writesAfterFirst,
            "orderActiveTools must not call setActiveTools when already ordered",
          );
          if (activeOwnedReversed.length < 2) {
            assert.equal(writesAfterFirst, writesBefore);
          }

          // Exercise all four provider payload shapes with reversed owned tools and slot markers.
          const scrambledPayloadNames = [
            foreignNames[0]!,
            ...[...allOwnedSorted].reverse(),
            ...foreignNames.slice(1),
          ];
          const anthropicPayload = {
            tools: [
              ...scrambledPayloadNames.map((name, idx) => ({
                name,
                ...(idx === scrambledPayloadNames.length - 1
                  ? { cache_control: { type: "ephemeral" } }
                  : {}),
              })),
              { name: "__pi_deferred_placeholder__" },
            ],
            messages: [
              {
                role: "system",
                content: [
                  { type: "text", text: "mid-convo update" },
                  ...scrambledPayloadNames.map((name, idx) => ({
                    type: "tool_addition",
                    tool: { type: "tool_definition", definition: { name } },
                    ...(idx === scrambledPayloadNames.length - 1
                      ? { cache_control: { type: "ephemeral" } }
                      : {}),
                  })),
                ],
              },
            ],
          };
          const orderedAnthropic = runA.bridge.orderPayloadTools(anthropicPayload) as {
            tools: Array<{ name: string; cache_control?: unknown }>;
            messages: [
              {
                content: Array<{
                  type: string;
                  tool?: { definition?: { name: string } };
                  cache_control?: unknown;
                }>;
              },
            ];
          };
          assert.equal(runA.bridge.orderPayloadTools(orderedAnthropic), orderedAnthropic);
          assert.equal(orderedAnthropic.tools.at(-1)?.name, "__pi_deferred_placeholder__");
          assert.deepEqual(orderedAnthropic.tools.at(-2)?.cache_control, { type: "ephemeral" });
          assert.deepEqual(
            orderedAnthropic.tools.slice(1, 1 + allOwnedSorted.length).map((t) => t.name),
            allOwnedSorted,
          );
          assert.deepEqual(orderedAnthropic.messages[0].content.at(-1)?.cache_control, {
            type: "ephemeral",
          });
          assert.deepEqual(
            orderedAnthropic.messages[0].content
              .slice(2, 2 + allOwnedSorted.length)
              .map((block) => block.tool?.definition?.name),
            allOwnedSorted,
          );

          const chatPayload = {
            tools: scrambledPayloadNames.map((name, idx) => ({
              type: "function",
              function: { name },
              ...(idx === scrambledPayloadNames.length - 1
                ? { cache_control: { type: "ephemeral" } }
                : {}),
            })),
            messages: [
              {
                role: "system",
                tools: scrambledPayloadNames.map((name) => ({
                  type: "function",
                  function: { name },
                })),
              },
            ],
          };
          const orderedChat = runA.bridge.orderPayloadTools(chatPayload) as {
            tools: Array<{ function: { name: string }; cache_control?: unknown }>;
            messages: [{ tools: Array<{ function: { name: string } }> }];
          };
          assert.equal(runA.bridge.orderPayloadTools(orderedChat), orderedChat);
          assert.deepEqual(orderedChat.tools.at(-1)?.cache_control, { type: "ephemeral" });
          assert.deepEqual(
            orderedChat.tools.slice(1, 1 + allOwnedSorted.length).map((t) => t.function.name),
            allOwnedSorted,
          );
          assert.deepEqual(
            orderedChat.messages[0].tools
              .slice(1, 1 + allOwnedSorted.length)
              .map((t) => t.function.name),
            allOwnedSorted,
          );

          const expectedPayloadNames = [
            scrambledPayloadNames[0]!,
            ...allOwnedSorted,
            ...scrambledPayloadNames.slice(1 + allOwnedSorted.length),
          ];
          const responsesCallId = "pi_tool_load_fuzz";
          const responsesPayload = {
            tools: scrambledPayloadNames.map((name) => ({ type: "function", name })),
            input: [
              {
                type: "additional_tools",
                role: "developer",
                tools: scrambledPayloadNames.map((name) => ({ type: "function", name })),
              },
              {
                type: "tool_search_call",
                call_id: responsesCallId,
                execution: "client",
                status: "completed",
                arguments: {
                  query: scrambledPayloadNames.join(" "),
                  limit: scrambledPayloadNames.length,
                },
              },
              {
                type: "tool_search_output",
                call_id: responsesCallId,
                execution: "client",
                status: "completed",
                tools: scrambledPayloadNames.map((name) => ({
                  type: "function",
                  name,
                  defer_loading: true,
                })),
              },
            ],
          };
          const orderedResponses = runA.bridge.orderPayloadTools(responsesPayload) as {
            tools: Array<{ name: string }>;
            input: [
              { tools: Array<{ name: string }> },
              { call_id: string; arguments: { query: string; limit: number } },
              { call_id: string; tools: Array<{ name: string }> },
            ];
          };
          assert.equal(runA.bridge.orderPayloadTools(orderedResponses), orderedResponses);
          assert.deepEqual(
            orderedResponses.tools.map((t) => t.name),
            expectedPayloadNames,
          );
          assert.deepEqual(
            orderedResponses.input[0].tools.map((t) => t.name),
            expectedPayloadNames,
          );
          assert.equal(orderedResponses.input[1].call_id, responsesCallId);
          assert.equal(orderedResponses.input[2].call_id, responsesCallId);
          assert.equal(orderedResponses.input[1].arguments.query, expectedPayloadNames.join(" "));
          assert.deepEqual(
            orderedResponses.input[2].tools.map((t) => t.name),
            expectedPayloadNames,
          );

          const searchGroup = { googleSearch: {} };
          const googlePayload = {
            config: {
              tools: [
                { functionDeclarations: scrambledPayloadNames.map((name) => ({ name })) },
                searchGroup,
              ],
            },
          };
          const orderedGoogle = runA.bridge.orderPayloadTools(googlePayload) as {
            config: { tools: [{ functionDeclarations: Array<{ name: string }> }, unknown] };
          };
          assert.equal(runA.bridge.orderPayloadTools(orderedGoogle), orderedGoogle);
          assert.equal(orderedGoogle.config.tools[1], searchGroup);
          assert.deepEqual(
            orderedGoogle.config.tools[0].functionDeclarations
              .slice(1, 1 + allOwnedSorted.length)
              .map((t) => t.name),
            allOwnedSorted,
          );

          const cachePoint = { cachePoint: { type: "default" } };
          const bedrockPayload = {
            toolConfig: {
              tools: [
                ...scrambledPayloadNames.map((name) => ({ toolSpec: { name } })),
                cachePoint,
              ],
              toolChoice: { auto: {} },
            },
          };
          const orderedBedrock = runA.bridge.orderPayloadTools(bedrockPayload) as {
            toolConfig: {
              tools: Array<{ toolSpec?: { name: string }; cachePoint?: unknown }>;
              toolChoice: unknown;
            };
          };
          assert.equal(runA.bridge.orderPayloadTools(orderedBedrock), orderedBedrock);
          assert.equal(orderedBedrock.toolConfig.tools.at(-1), cachePoint);
          assert.deepEqual(
            orderedBedrock.toolConfig.tools
              .slice(1, 1 + allOwnedSorted.length)
              .map((t) => t.toolSpec?.name),
            allOwnedSorted,
          );

          const userMessage = { role: "user", content: "hello", timestamp: 1 };
          const piMessagesPayload = {
            model: "claude-sonnet-4-6",
            context: {
              messages: [
                {
                  role: "system",
                  content: "sys",
                  toolsAdded: scrambledPayloadNames.map((name) => ({ name })),
                  toolsRemoved: scrambledPayloadNames.map((name) => ({ name })),
                  timestamp: 0,
                },
                userMessage,
              ],
            },
          };
          const orderedPiMessages = runA.bridge.orderPayloadTools(piMessagesPayload) as {
            context: {
              messages: [
                { toolsAdded: Array<{ name: string }>; toolsRemoved: Array<{ name: string }> },
                unknown,
              ];
            };
          };
          assert.equal(runA.bridge.orderPayloadTools(orderedPiMessages), orderedPiMessages);
          assert.equal(orderedPiMessages.context.messages[1], userMessage);
          assert.deepEqual(
            orderedPiMessages.context.messages[0].toolsAdded
              .slice(1, 1 + allOwnedSorted.length)
              .map((t) => t.name),
            allOwnedSorted,
          );
          assert.deepEqual(
            orderedPiMessages.context.messages[0].toolsRemoved
              .slice(1, 1 + allOwnedSorted.length)
              .map((t) => t.name),
            allOwnedSorted,
          );
        },
      ),
      testOptions(80),
    );
  });
});

// ─── Suite 7: stripJsonComments & parseRegisteredServerConfig ─────────────────

describe("fuzz: stripJsonComments & parseRegisteredServerConfig", () => {
  it("stripJsonComments preserves standard JSON unchanged and roundtrips with JSON.parse", async () => {
    await fc.assert(
      fc.property(fc.json(), (json) => {
        const stripped = stripJsonComments(json);
        assert.deepEqual(JSON.parse(stripped), JSON.parse(json));
      }),
      testOptions(),
    );
  });

  it("stripJsonComments ignores one leading UTF-8 BOM without changing the document", async () => {
    await fc.assert(
      fc.property(fc.json(), (json) => {
        const expected = JSON.parse(json) as unknown;
        assert.deepEqual(JSON.parse(stripJsonComments(`\uFEFF${json}`)), expected);
        // Same property with a Windows-style line comment behind the BOM, so the scan
        // still has to skip the mark first and then handle the comment on every input.
        assert.deepEqual(JSON.parse(stripJsonComments(`\uFEFF// windows-saved\r\n${json}`)), expected);
      }),
      testOptions(),
    );
  });

  it("stripJsonComments strictly preserves newline counts across arbitrary strings", async () => {
    await fc.assert(
      fc.property(arbitraryString, (text) => {
        const stripped = stripJsonComments(text);
        const originalLines = text.split("\n").length;
        const strippedLines = stripped.split("\n").length;
        assert.equal(
          strippedLines,
          originalLines,
          "Newline count must be preserved so JSON.parse error line numbers stay accurate",
        );
      }),
      testOptions(),
    );
  });

  it("stripJsonComments preserves string literals containing comment delimiters verbatim", async () => {
    await fc.assert(
      fc.property(fc.string({ unit: "grapheme-ascii" }), (val) => {
        const withFakeComments = `prefix // not a comment /* still not */ suffix: ${val}`;
        const jsonDoc = JSON.stringify({ key: withFakeComments });
        const stripped = stripJsonComments(jsonDoc);
        const parsed = JSON.parse(stripped) as { key: string };
        assert.equal(parsed.key, withFakeComments);
      }),
      testOptions(),
    );
  });

  it("stripJsonComments leaves unterminated block comments intact", async () => {
    await fc.assert(
      fc.property(fc.string({ unit: "grapheme-ascii" }), (body) => {
        // Ensure body does not contain block comment terminator
        const safeBody = body.replace(/\*\//g, "");
        const unterminated = `{"a": 1} /* unterminated: ${safeBody}`;
        const stripped = stripJsonComments(unterminated);
        assert.ok(
          stripped.includes("/*"),
          "Unterminated block comment must not be stripped so JSON.parse fails with SyntaxError",
        );
      }),
      testOptions(),
    );
  });

  it("parseRegisteredServerConfig accepts valid server configs and enforces invariants", async () => {
    const validStdio = fc.record({
      command: fc.stringMatching(/^[a-zA-Z0-9_\-./]+$/).filter((s) => s.length > 0),
      args: fc.array(fc.stringMatching(/^[a-zA-Z0-9_\-./]+$/)),
      transport: fc.constant("stdio" as const),
    });

    await fc.assert(
      fc.property(validStdio, (raw) => {
        const parsed = parseRegisteredServerConfig("test-server", raw);
        assert.equal(parsed.transport, "stdio");
        assert.equal(parsed.command, raw.command);
        assert.equal(parsed.auth, undefined);
        assert.equal(parsed.lifecycle, "eager"); // extension servers default to eager
      }),
      testOptions(),
    );
  });

  it("parseRegisteredServerConfig rejects invalid configs with McpError(code: 'config')", async () => {
    // Generate configs violating invariant: stdio with auth, or sse without url
    const invalidConfig = fc.oneof(
      fc.constant({ transport: "stdio", command: "node", auth: { type: "oauth" } }),
      fc.constant({ transport: "sse", command: "node" }), // missing url
      fc.constant({ transport: "streamable-http", command: "node" }), // missing url
      fc.constant({ transport: "stdio", requestTimeoutMs: -1 }), // negative timeout
    );

    await fc.assert(
      fc.property(invalidConfig, (raw) => {
        assert.throws(
          () => parseRegisteredServerConfig("bad-server", raw),
          (err: unknown) => {
            assert.ok(err instanceof McpError, "Must throw McpError");
            assert.equal(err.code, "config", "Must have code 'config'");
            return true;
          },
        );
      }),
      testOptions(50),
    );
  });
});

// ─── Suite 8: createHeadersFetch & discoverManualAuthChallenge ────────────────

/**
 * Header field values ignore leading/trailing optional whitespace (RFC 9110 §5.5).
 * `Headers` combines case-insensitive duplicate keys with ", " and trims that
 * trailing space when the combined value is written back, so expectations must
 * be compared after the same normalization instead of as raw strings.
 */
function normalizedHeaderValue(value: string | null): string | null {
  return value === null ? null : value.trim();
}

describe("fuzz: createHeadersFetch & discoverManualAuthChallenge", () => {
  it("createHeadersFetch merges headers with per-request overrides and preserves base headers", async () => {
    await fc.assert(
      fc.property(
        fc.dictionary(arbitraryHeaderKey, arbitraryHeaderValue, { maxKeys: 10 }),
        fc.dictionary(arbitraryHeaderKey, arbitraryHeaderValue, { maxKeys: 10 }),
        async (base, req) => {
          let receivedHeaders: Headers | undefined;
          const fakeFetch: typeof fetch = async (_input, init) => {
            receivedHeaders = init?.headers ? new Headers(init.headers) : undefined;
            return new Response("ok", { status: 200 });
          };

          const wrapped = createHeadersFetch(base, fakeFetch);
          await wrapped("https://example.com/mcp", { headers: req });

          if (Object.keys(base).length === 0 && Object.keys(req).length === 0) {
            return;
          }

          assert.ok(receivedHeaders instanceof Headers);
          const headers = receivedHeaders;
          const expectedReq = new Headers(req);
          const expectedBase = new Headers(base);
          // Request headers override collisions
          expectedReq.forEach((v, k) => {
            assert.equal(normalizedHeaderValue(headers.get(k)), normalizedHeaderValue(v));
          });
          // Non-colliding base headers are preserved
          expectedBase.forEach((v, k) => {
            if (!expectedReq.has(k)) {
              assert.equal(normalizedHeaderValue(headers.get(k)), normalizedHeaderValue(v));
            }
          });
        },
      ),
      {
        ...testOptions(),
        examples: [
          [{}, { k: "", K: "" }],
          [{ a: "1", A: "2" }, { b: "3", B: "4" }],
          // Regression: case-colliding request keys combine to ", " and the
          // trailing optional whitespace is trimmed when written back.
          [{ $: "" }, { n: "", N: "" }],
        ],
      },
    );
  });

  it("discoverManualAuthChallenge resolves to empty object for non-401/403 HTTP status", async () => {
    const non401Or403Status = fc
      .integer({ min: 200, max: 599 })
      .filter((s) => s !== 401 && s !== 403 && s !== 405);

    await fc.assert(
      fc.property(non401Or403Status, arbitraryHeaderValue, async (status, wwwAuth) => {
        const fakeFetch: typeof fetch = async () => {
          return new Response(null, {
            status,
            headers: { "WWW-Authenticate": wwwAuth },
          });
        };

        const result = await discoverManualAuthChallenge("https://example.com/mcp", {
          fetchFn: fakeFetch,
        });
        assert.deepEqual(result, {});
      }),
      testOptions(),
    );
  });

  it("discoverManualAuthChallenge validates and returns structured challenge fields from WWW-Authenticate", async () => {
    await fc.assert(
      fc.property(
        arbitraryHeaderValue,
        fc.constantFrom(401, 403),
        async (wwwAuth, status) => {
          const fakeFetch: typeof fetch = async () => {
            return new Response(null, {
              status,
              headers: { "WWW-Authenticate": wwwAuth },
            });
          };

          const result = await discoverManualAuthChallenge("https://example.com/mcp", {
            fetchFn: fakeFetch,
          });

          // Invariant 1: Result is always an object
          assert.equal(typeof result, "object");
          assert.ok(result !== null);

          // Invariant 2: If resourceMetadataUrl is present, it must be an instance of URL
          if (result.resourceMetadataUrl !== undefined) {
            assert.ok(
              result.resourceMetadataUrl instanceof URL,
              "resourceMetadataUrl must be an instance of URL",
            );
            assert.ok(
              typeof result.resourceMetadataUrl.href === "string" &&
                result.resourceMetadataUrl.href.length > 0,
              "resourceMetadataUrl must have non-empty href",
            );
          }

          // Invariant 3: If scope is present, it must be a non-empty string
          if (result.scope !== undefined) {
            assert.equal(typeof result.scope, "string");
            assert.ok(result.scope.length > 0, "scope must be a non-empty string when present");
          }

          // Invariant 4: On 403, challenge fields are returned only when error is insufficient_scope
          if (status === 403) {
            const hasInsufficientScope = /error=(?:"insufficient_scope"|insufficient_scope)/i.test(wwwAuth);
            if (!hasInsufficientScope) {
              assert.deepEqual(result, {}, "403 without insufficient_scope must resolve to empty object");
            }
          }
        },
      ),
      testOptions(),
    );
  });

  it("discoverManualAuthChallenge correctly parses well-formed RFC 9728 challenges", async () => {
    const validUrlPath = fc.stringMatching(/^\/[a-z0-9_\-/]{1,32}$/);
    const validScope = fc.stringMatching(/^[a-zA-Z0-9_\-. ]{1,32}$/);

    await fc.assert(
      fc.property(validUrlPath, validScope, async (path, scope) => {
        const expectedUrl = `https://auth.example.com${path}`;
        const header = `Bearer resource_metadata="${expectedUrl}", scope="${scope}"`;

        const fakeFetch: typeof fetch = async () => {
          return new Response(null, {
            status: 401,
            headers: { "WWW-Authenticate": header },
          });
        };

        const result = await discoverManualAuthChallenge("https://example.com/mcp", {
          fetchFn: fakeFetch,
        });

        assert.ok(result.resourceMetadataUrl instanceof URL);
        assert.equal(result.resourceMetadataUrl.href, expectedUrl);
        assert.equal(result.scope, scope);
      }),
      testOptions(),
    );
  });
});

// ─── Suite 9: redactSecrets ────────────────────────────────────────────────────

/**
 * Secret alphabets chosen for the characters the mask has to get right: an apostrophe (it must
 * not end an unquoted value), a query separator, and brackets/commas (they must not truncate a
 * structured value). A quoted value may hold anything but its own delimiter; an unquoted one
 * stops at a separator and may not start with a quote or a bracket.
 */
const quotedSecret = fc.stringMatching(/^[A-Za-z0-9'&,;._+=\/@{}[\]]{8,24}$/);
const bareSecret = fc
  .stringMatching(/^[A-Za-z0-9'._+=\/@]{8,24}$/)
  .filter((secret) => !secret.startsWith("'"));

const credentialKey = fc.constantFrom(
  "api_key",
  "apiKey",
  "x-api-key",
  "private_key",
  "password",
  "passwd",
  "secret",
  "token",
  "client_secret",
  "access_token",
  "refresh_token",
);

/** `db_password`, `my_api_key`, … — the leading boundary must allow a prefixed name. */
const prefixedKey = fc
  .tuple(fc.constantFrom("db_", "my_", "app_", "user_"), credentialKey)
  .map(([prefix, key]) => `${prefix}${key}`);

const authScheme = fc.constantFrom(
  "Bearer",
  "Basic",
  "Digest",
  "Token",
  "ApiKey",
  "DPoP",
  "OAuth",
);

const queryName = fc.constantFrom(
  "api_key",
  "apiKey",
  "token",
  "key",
  "secret",
  "password",
  "code",
  "auth",
);

const credentialCarriers: Array<fc.Arbitrary<{ text: string; secret: string; expected: string }>> = [
  fc.tuple(credentialKey, bareSecret).map(([key, secret]) => ({
    text: `${key}=${secret}`,
    secret,
    expected: `${key}=[REDACTED]`,
  })),
  fc.tuple(credentialKey, bareSecret).map(([key, secret]) => ({
    text: `[${key}: ${secret}]`,
    secret,
    expected: `[${key}: [REDACTED]]`,
  })),
  fc
    .tuple(prefixedKey, quotedSecret)
    .map(([key, secret]) => ({
      text: `{"${key}":"${secret}"}`,
      secret,
      expected: `{"${key}":"[REDACTED]"}`,
    })),
  // WHY the filter: inside a single-quoted value an apostrophe is indistinguishable from the
  // closing delimiter, so that carrier only carries secrets without one. The JSON and
  // double-quoted carriers below do exercise apostrophes.
  fc
    .tuple(prefixedKey, quotedSecret.filter((secret) => !secret.includes("'")))
    .map(([key, secret]) => ({
      text: `'${key}': '${secret}'`,
      secret,
      expected: `'${key}': '[REDACTED]'`,
    })),
  fc
    .tuple(queryName, bareSecret)
    .map(([key, secret]) => ({
      text: `https://mcp.example.com/sse?${key}=${secret}&mode=fast`,
      secret,
      expected: `https://mcp.example.com/sse?${key}=[REDACTED]&mode=fast`,
    })),
  fc
    .tuple(queryName, bareSecret)
    .map(([key, secret]) => ({
      text: `{"url":"https://mcp.example.com/sse?${key}=${secret}","status":401}`,
      secret,
      expected: `{"url":"https://mcp.example.com/sse?${key}=[REDACTED]","status":401}`,
    })),
  fc
    .tuple(authScheme, bareSecret)
    .map(([scheme, secret]) => ({
      text: `[Authorization: ${scheme} ${secret}] 401`,
      secret,
      expected: `[Authorization: ${scheme} [REDACTED]] 401`,
    })),
  fc
    .tuple(authScheme, quotedSecret)
    .map(([scheme, secret]) => ({
      text: `{"Authorization": "${scheme} ${secret}"}`,
      secret,
      expected: `{"Authorization": "[REDACTED]"}`,
    })),
  quotedSecret.map((secret) => ({
    text: `{"token":{"value":"${secret}"}}`,
    secret,
    expected: `{"token":[REDACTED]}`,
  })),
  quotedSecret.map((secret) => ({
    text: `{\\"token\\":{\\"value\\":\\"${secret}\\"},\\"ok\\":true}`,
    secret,
    expected: `{\\"token\\":[REDACTED],\\"ok\\":true}`,
  })),
  quotedSecret.map((secret) => ({
    text: `{"api_key":["${secret}"]}`,
    secret,
    expected: `{"api_key":[REDACTED]}`,
  })),
  // A URL userinfo password is percent-encoded in practice, so `@` and `/` are filtered out:
  // they would change the URL's own structure rather than the credential.
  bareSecret
    .filter((secret) => !secret.includes("@") && !secret.includes("/"))
    .map((secret) => ({
      text: `https://user:${secret}@mcp.example.com/mcp`,
      secret,
      expected: `https://user:[REDACTED]@mcp.example.com/mcp`,
    })),
];

describe("fuzz: redactSecrets", () => {
  it("is idempotent on all inputs", async () => {
    await fc.assert(
      fc.property(arbitraryString, (text) => {
        const once = redactSecrets(text);
        assert.equal(redactSecrets(once), once, "Redacting twice must yield the exact same string");
      }),
      testOptions(),
    );
  });

  it("is idempotent on the credential carriers too", async () => {
    await fc.assert(
      fc.property(fc.oneof(...credentialCarriers), ({ text }) => {
        const once = redactSecrets(text);
        assert.equal(redactSecrets(once), once, `Redacting twice changed ${JSON.stringify(text)}`);
      }),
      testOptions(),
    );
  });

  it("always masks the full generated credential in a generated carrier without eating surrounding syntax", async () => {
    await fc.assert(
      fc.property(fc.oneof(...credentialCarriers), ({ text, secret, expected }) => {
        const redacted = redactSecrets(text);
        assert.ok(
          !redacted.includes(secret),
          `Secret leaked for ${JSON.stringify(text)}: ${JSON.stringify(redacted)}`,
        );
        assert.equal(redacted, expected, `Unexpected redaction for ${JSON.stringify(text)}`);
      }),
      testOptions(),
    );
  });

  it("stays idempotent after post-redaction length capping across arbitrary cut points", async () => {
    await fc.assert(
      fc.property(
        fc.oneof(arbitraryString, fc.oneof(...credentialCarriers).map((entry) => entry.text)),
        fc.integer({ min: 1, max: 80 }),
        (raw, maxLength) => {
          const sanitized = sanitizeTerminalText(raw);
          const capped = sanitizeTerminalText(redactSecrets(sanitized), { maxLength });
          assert.equal(
            redactSecrets(capped),
            capped,
            `Post-truncation redaction was not idempotent at maxLength=${String(maxLength)} for ${JSON.stringify(raw)} -> ${JSON.stringify(capped)}`,
          );
        },
      ),
      testOptions(),
    );
  });
});

// ─── Suite 9: Resource bridge & /mcp:resources helpers ───────────────────────

describe("fuzz: resource bridge & /mcp:resources", () => {
  const trimmedToken = fc
    .stringMatching(/^[^\s][\x20-\x7e]{0,40}$/)
    .map((s) => s.trim())
    .filter((s) => s.length > 0);

  it("parseResourceArguments round-trips configured server names (including spaces) and URIs", async () => {
    await fc.assert(
      fc.property(trimmedToken, trimmedToken, (server, uri) => {
        assert.deepEqual(parseResourceArguments(`  ${server}  `, [server]), { server, uri: "" });
        assert.deepEqual(parseResourceArguments(`  ${server}   ${uri}  `, [server]), { server, uri });
      }),
      testOptions(),
    );
  });

  it("convertResourceContents preserves arbitrary string text (including empty string) and never throws on arbitrary items", async () => {
    await fc.assert(
      fc.property(fc.array(fc.anything(), { maxLength: 20 }), arbitraryString, (items, text) => {
        const converted = convertResourceContents([...items, { uri: "mock://t", text }]);
        assert.equal(converted.length, items.length + 1);
        assert.deepEqual(converted.at(-1), { type: "text", text });
      }),
      testOptions(),
    );
  });

  it("formatResourceCatalog strips C0/C1/ESC control characters and caps output at 52 lines", async () => {
    const resourceArb = fc.record({
      uri: arbitraryString,
      name: arbitraryString,
      description: fc.option(arbitraryString, { nil: undefined }),
      mimeType: fc.option(arbitraryString, { nil: undefined }),
    });
    await fc.assert(
      fc.property(
        arbitraryString,
        fc.array(resourceArb, { maxLength: 80 }),
        (serverName, resources) => {
          const rendered = formatResourceCatalog(serverName, { resources, templates: [] });
          assert.ok(
            !/[\x00-\x09\x0b-\x1f\x7f-\x9f]/.test(rendered),
            `Rendered catalog contained control characters: ${JSON.stringify(rendered)}`,
          );
          assert.ok(rendered.split("\n").length <= 52);
        },
      ),
      testOptions(),
    );
  });

  it("convertMcpContent matches convertResourceContents for embedded resources and formats arbitrary resource_link blocks without throwing", async () => {
    const resourcePayloadArb = fc.record(
      {
        uri: fc.anything(),
        text: fc.anything(),
        blob: fc.anything(),
        mimeType: fc.anything(),
      },
      { requiredKeys: [] },
    );
    const resourceLinkArb = fc.record(
      {
        type: fc.constant("resource_link" as const),
        uri: fc.anything(),
        name: fc.anything(),
        title: fc.anything(),
        mimeType: fc.anything(),
        size: fc.anything(),
        description: fc.anything(),
      },
      { requiredKeys: ["type"] },
    );

    await fc.assert(
      fc.property(resourcePayloadArb, resourceLinkArb, (resource, link) => {
        const [embeddedOut, linkOut] = convertMcpContent([
          { type: "resource", resource },
          link,
        ]);
        const [readOut] = convertResourceContents([resource]);
        assert.deepEqual(embeddedOut, readOut);
        assert.equal(linkOut?.type, "text");
        if (linkOut?.type === "text") {
          assert.ok(linkOut.text.startsWith("[Resource link: "));
          assert.ok(linkOut.text.includes(" — Use mcp_read_resource to read]"));
        }
      }),
      testOptions(),
    );
  });

  it("convertMcpContent and convertResourceContents never throw on arbitrary image blocks/blobs and only emit atob-safe base64 + canonical raster MIME", async () => {
    const supportedRasterMimes = new Set([
      "image/png",
      "image/jpeg",
      "image/gif",
      "image/webp",
      "image/bmp",
      "image/x-ms-bmp",
      "image/tiff",
    ]);
    const mimeArb = fc.oneof(
      fc.anything(),
      arbitraryString,
      fc.constantFrom(
        "image/png; charset=binary",
        "IMAGE/JPG",
        "image/svg+xml; charset=utf-8",
        "image/bmp",
        "image/tiff",
        "image/png\x1b[31m",
        "image/x-icon\x1b[31m",
      ),
    );
    const base64BytesArb = fc.uint8Array({ minLength: 0, maxLength: 64 }).map((b) => Buffer.from(b).toString("base64"));
    const dataArb = fc.oneof(fc.anything(), arbitraryString, base64BytesArb);
    const imageBlockArb = fc.record(
      {
        type: fc.constant("image" as const),
        data: dataArb,
        mimeType: mimeArb,
      },
      { requiredKeys: ["type"] },
    );
    const blobResourceArb = fc.record(
      {
        uri: fc.oneof(fc.anything(), arbitraryString),
        blob: fc.oneof(arbitraryString, base64BytesArb),
        mimeType: mimeArb,
      },
      { requiredKeys: ["blob"] },
    );

    const assertSafeBlock = (out: { type: "image"; data: string; mimeType: string } | { type: "text"; text: string }) => {
      if (out.type === "image") {
        assert.ok(supportedRasterMimes.has(out.mimeType), `unexpected mimeType: ${out.mimeType}`);
        assert.ok(out.data.length > 0 && out.data.length % 4 === 0);
        assert.match(out.data, /^[A-Za-z0-9+/]+={0,2}$/);
        assert.doesNotThrow(() => atob(out.data));
      } else {
        assert.equal(out.type, "text");
        if (out.text.startsWith("[Image omitted: ") || out.text.startsWith("[Binary resource: ")) {
          assert.ok(!/[\x00-\x1f\x7f-\x9f]/.test(out.text));
        } else {
          // Decoded SVG text must never contain XML-illegal NUL bytes.
          assert.ok(!out.text.includes("\0"));
        }
      }
    };

    await fc.assert(
      fc.property(imageBlockArb, blobResourceArb, (block, blobResource) => {
        const [toolOut, embeddedOut] = convertMcpContent([block, { type: "resource", resource: blobResource }]);
        const [resourceOut] = convertResourceContents([blobResource]);
        assert.ok(toolOut && embeddedOut && resourceOut);
        assertSafeBlock(toolOut);
        assertSafeBlock(resourceOut);
        assert.deepEqual(embeddedOut, resourceOut);
      }),
      testOptions(),
    );
  });

  it("sanitizeServerInstructions strips controls, masks credentials, bounds to <= 500 chars, and is idempotent", async () => {
    await fc.assert(
      fc.property(
        arbitraryString,
        fc.oneof(...credentialCarriers),
        fc.integer({ min: 0, max: 510 }),
        (raw, carrier, prefixLen) => {
          const out = sanitizeServerInstructions(raw);
          if (out !== undefined) {
            assert.ok(out.length > 0 && out.length <= 500);
            assert.ok(!/[\x00-\x1f\x7f-\x9f]/.test(out));
            assert.equal(sanitizeServerInstructions(out), out, "Must be idempotent");
          }

          const withEscapedCarrier = `${"x".repeat(prefixLen)} \u001b[31m${carrier.text}\u001b[0m`;
          const redacted = sanitizeServerInstructions(withEscapedCarrier);
          assert.ok(redacted !== undefined);
          assert.ok(redacted.length > 0 && redacted.length <= 500);
          if (!"x".repeat(prefixLen).includes(carrier.secret)) {
            assert.equal(redacted.includes(carrier.secret), false);
          }
          assert.equal(sanitizeServerInstructions(redacted), redacted);
        },
      ),
      testOptions(),
    );
  });

  it("formatProgressText strips controls, masks credentials, trims padding before the 200-char bound, and is idempotent", async () => {
    const paddedMessageArb = fc.oneof(
      arbitraryString,
      fc
        .tuple(fc.integer({ min: 0, max: 300 }), arbitraryString)
        .map(([spaces, body]) => `${" ".repeat(spaces)}${body}\n`),
    );

    await fc.assert(
      fc.property(
        fc.double(),
        fc.option(fc.double(), { nil: undefined }),
        fc.option(paddedMessageArb, { nil: undefined }),
        fc.oneof(...credentialCarriers),
        fc.integer({ min: 0, max: 210 }),
        (progress, total, message, carrier, prefixLen) => {
          const base = {
            progress,
            ...(total === undefined ? {} : { total }),
          };
          const out = formatProgressText({
            ...base,
            ...(message === undefined ? {} : { message }),
          });
          assert.ok(out.length > 0 && out.length <= 200);
          assert.ok(!/[\x00-\x1f\x7f-\x9f]/.test(out));
          assert.ok(
            out.replace(/…$/, "").trim().length > 0,
            `Rendered progress line must never be blank or whitespace + ellipsis: ${JSON.stringify(out)}`,
          );
          assert.equal(formatProgressText({ ...base, message: out }), out, "Must be idempotent");

          const escapedSecretMsg = `${"x".repeat(prefixLen)} \u001b[31m${carrier.text}\u001b[0m`;
          const redacted = formatProgressText({ progress: 1, total: 2, message: escapedSecretMsg });
          assert.ok(redacted.length > 0 && redacted.length <= 200);
          assert.ok(!/[\x00-\x1f\x7f-\x9f]/.test(redacted));
          // When the carrier itself fit before truncation, none of the secret may appear; when
          // truncation cut inside the carrier, redaction already ran first so the secret still
          // cannot appear unless `carrier.secret` happened to match the `"x"` padding prefix.
          if (!"x".repeat(prefixLen).includes(carrier.secret)) {
            assert.equal(redacted.includes(carrier.secret), false);
          }
          assert.equal(formatProgressText({ progress: 1, total: 2, message: redacted }), redacted);
        },
      ),
      testOptions(),
    );
  });
});

// ─── Suite 15: Transport Read-Batch FIFO Ordering & Close Draining (#300) ────

describe("fuzz: createTransport batch message ordering (#300)", () => {
  it("preserves strict FIFO wire order across arbitrary notification/response batches, handler/onerror throws, and concurrent closes", async () => {
    const throwModeArb = fc.constantFrom("none" as const, "error" as const, "null-proto" as const);
    const frameArb = fc.record({
      kind: fc.constantFrom("notif" as const, "resp" as const),
      throwMode: throwModeArb,
    });
    const waveArb = fc.array(frameArb, { minLength: 1, maxLength: 8 });

    await fc.assert(
      fc.property(
        fc.array(waveArb, { minLength: 1, maxLength: 3 }),
        throwModeArb,
        fc.constantFrom("none" as const, "same-turn" as const, "cross-tick" as const),
        fc.integer({ min: 1, max: 3 }),
        async (waves, onErrorThrowMode, preCloseMode, concurrentCloses) => {
          const transport = createTransport(
            "fuzz-http",
            ServerConfigSchema.parse({
              transport: "streamable-http",
              url: "http://127.0.0.1:9999/mcp",
              lifecycle: "lazy",
            }),
          );

          const observed: string[] = [];
          const expected: string[] = [];
          let closeCount = 0;

          const raiseConfigured = (mode: "error" | "null-proto", label: string): never => {
            if (mode === "null-proto") {
              throw Object.create(null);
            }
            throw new Error(label);
          };

          transport.onerror = () => {
            if (onErrorThrowMode !== "none") {
              raiseConfigured(onErrorThrowMode, "fuzz onerror listener boom");
            }
          };

          transport.onmessage = (msg) => {
            if ("method" in msg && !("id" in msg)) {
              const params = msg.params as { seq: number; fail: "none" | "error" | "null-proto" };
              if (params.fail !== "none") {
                raiseConfigured(params.fail, `notif-${params.seq}-boom`);
              }
              // Mirror `Protocol._onnotification`: notification side effects run one microtask later.
              void Promise.resolve().then(() => {
                observed.push(`msg:${params.seq}`);
              });
              return;
            }
            if ("id" in msg && "result" in msg && typeof msg.id === "number") {
              const res = msg.result as { fail: "none" | "error" | "null-proto" };
              if (res.fail !== "none") {
                raiseConfigured(res.fail, `resp-${msg.id}-boom`);
              }
              // Mirror `Protocol._onresponse`: response side effects run synchronously.
              observed.push(`msg:${msg.id}`);
            }
          };

          transport.onclose = () => {
            closeCount += 1;
            observed.push("close");
          };

          let seq = 0;
          for (let w = 0; w < waves.length; w++) {
            const wave = waves[w]!;
            for (const frame of wave) {
              seq += 1;
              if (frame.throwMode === "none") {
                expected.push(`msg:${seq}`);
              }
              try {
                if (frame.kind === "notif") {
                  transport.onmessage({
                    jsonrpc: "2.0",
                    method: "notifications/progress",
                    params: { seq, fail: frame.throwMode },
                  });
                } else {
                  transport.onmessage({
                    jsonrpc: "2.0",
                    id: seq,
                    result: { fail: frame.throwMode },
                  });
                }
              } catch (syncErr) {
                // Mirror `StdioClientTransport.processReadBuffer()` catching synchronous throws.
                try {
                  transport.onerror?.(syncErr instanceof Error ? syncErr : new Error("sync-non-error"));
                } catch {
                  // WHY: fuzz harness isolates simulated caller-side synchronous catch forwarding.
                }
              }
            }
            if (w < waves.length - 1) {
              await new Promise((resolveWave) => setImmediate(resolveWave));
            }
          }

          if (preCloseMode !== "none") {
            transport.onclose();
            if (preCloseMode === "cross-tick") {
              await new Promise((resolveTick) => setImmediate(resolveTick));
            }
          }
          await Promise.all(
            Array.from({ length: concurrentCloses }, async () => {
              await transport.close();
            }),
          );

          assert.equal(
            closeCount,
            1,
            `Expected close handler to fire once, got ${closeCount} (observed=${JSON.stringify(observed)})`,
          );
          assert.deepEqual(observed, [...expected, "close"]);
        },
      ),
      testOptions(),
    );
  });
});

// ─── Suite 18: describeError / buildLogEntry / formatLogLine (#305) ───────────

describe("fuzz: describeError", () => {
  const arbitraryHostileField = fc.oneof(
    arbitraryString,
    fc.anything(),
    fc.constant(undefined),
    fc.constant(null),
    fc.integer(),
    fc.boolean(),
    fc.constant(Symbol.for("pi-mcp-fuzz")),
    fc.string().map((key) => {
      const obj = Object.create(null) as Record<string, unknown>;
      obj[key] = 1;
      return obj;
    }),
  );

  type HostileSpec =
    | { tag: "any"; value: unknown }
    | { tag: "revoked-proxy"; message: string }
    | { tag: "error"; nameVal: unknown; msgVal: unknown; throwGetter: boolean }
    | { tag: "mcp-error"; codeVal: unknown; msgVal: unknown; throwGetter: boolean };

  const arbitraryHostileSpec: fc.Arbitrary<HostileSpec> = fc.oneof(
    fc.anything().map((value): HostileSpec => ({ tag: "any", value })),
    fc.string().map((message): HostileSpec => ({ tag: "revoked-proxy", message })),
    fc
      .tuple(arbitraryHostileField, arbitraryHostileField, fc.boolean())
      .map(([nameVal, msgVal, throwGetter]): HostileSpec => ({
        tag: "error",
        nameVal,
        msgVal,
        throwGetter,
      })),
    fc
      .tuple(arbitraryHostileField, arbitraryHostileField, fc.boolean())
      .map(([codeVal, msgVal, throwGetter]): HostileSpec => ({
        tag: "mcp-error",
        codeVal,
        msgVal,
        throwGetter,
      })),
  );

  function materializeHostileValue(spec: HostileSpec): unknown {
    switch (spec.tag) {
      case "any":
        return spec.value;
      case "revoked-proxy": {
        const { proxy, revoke } = Proxy.revocable(new Error(spec.message), {});
        revoke();
        return proxy;
      }
      case "error": {
        const err = new Error("initial");
        if (spec.throwGetter) {
          Object.defineProperty(err, "name", {
            get() {
              throw new TypeError("hostile name getter");
            },
          });
        } else {
          Object.assign(err, { name: spec.nameVal, message: spec.msgVal });
        }
        return err;
      }
      case "mcp-error": {
        const err = new McpError("initial", "srv", "protocol");
        if (spec.throwGetter) {
          Object.defineProperty(err, "code", {
            get() {
              throw new TypeError("hostile code getter");
            },
          });
        } else {
          Object.assign(err, { code: spec.codeVal, message: spec.msgVal });
        }
        return err;
      }
    }
  }

  it("never throws on hostile JS values and always produces single-line JSONL via buildLogEntry", async () => {
    const fixedTs = new Date("2026-01-01T00:00:00.000Z");

    await fc.assert(
      fc.property(arbitraryHostileSpec, (spec) => {
        const thrown = materializeHostileValue(spec);
        const { kind, message } = describeError(thrown);
        assert.equal(typeof kind, "string");
        assert.equal(typeof message, "string");
        assert.ok(kind.length > 0, "kind must never be empty");
        assert.equal(kind, kind.trim(), "kind must be trimmed");
        assert.ok(!/[\x00-\x1f\x7f-\x9f]/.test(kind), `kind contains control chars: ${JSON.stringify(kind)}`);
        assert.ok(!/[\x00-\x1f\x7f-\x9f]/.test(message), `message contains control chars: ${JSON.stringify(message)}`);

        const entry = buildLogEntry({
          ts: fixedTs,
          level: "error",
          event: "transport.onerror_error",
          server: "fuzz-srv",
          message,
          fields: { kind },
        });
        const line = formatLogLine(entry);
        assert.ok(line.endsWith("\n"));
        assert.equal(line.indexOf("\n"), line.length - 1);
        const parsed = JSON.parse(line) as Record<string, unknown>;
        assert.equal(parsed["kind"], kind);
        assert.equal(parsed["message"], message);
      }),
      testOptions(),
    );
  });

  it("redacts secrets and strips escapes in mutated Error.name and McpError.code", async () => {
    const secretToken = fc.stringMatching(/^[A-Za-z0-9_-]{12,32}$/);
    const ansiNoise = fc.constantFrom("\x1b[31m", "\x1b]0;title\x07", "\r\n", "\x00");

    await fc.assert(
      fc.property(secretToken, ansiNoise, fc.boolean(), (secret, noise, useMcpError) => {
        const carrier = `Bearer ${secret}${noise}Suffix`;
        const err = useMcpError
          ? Object.assign(new McpError(`token=${secret}`, "srv", "auth"), { code: carrier })
          : Object.assign(new Error(`token=${secret}`), { name: carrier });

        const { kind, message } = describeError(err);
        assert.equal(kind.includes(secret), false, `Secret leaked in kind: ${kind}`);
        assert.equal(message.includes(secret), false, `Secret leaked in message: ${message}`);
        assert.ok(kind.includes("[REDACTED]"));
        assert.ok(message.includes("[REDACTED]"));
        assert.ok(!/[\x00-\x1f\x7f-\x9f]/.test(kind));
        assert.ok(!/[\x00-\x1f\x7f-\x9f]/.test(message));
      }),
      testOptions(),
    );
  });
});

// ─── Suite 19: openBrowser & browserOpenCommand (#309) ────────────────────────

describe("fuzz: openBrowser & browserOpenCommand", () => {
  class FuzzBrowserChild extends EventEmitter implements BrowserChildProcess {
    unreferenced = false;

    unref(): void {
      this.unreferenced = true;
    }
  }

  const EXPECTED_UNSAFE_URL_MESSAGE =
    "Refusing to open unsafe authorization URL: only HTTPS (or loopback HTTP) URLs are allowed";

  const arbitraryAsciiPad = fc.array(
    fc.constantFrom(" ", "\t", "\r", "\n"),
    { maxLength: 4 },
  ).map((chars) => chars.join(""));

  const arbitrarySafeOrigin = fc.oneof(
    fc.domain().map((host) => `https://${host}`),
    fc
      .tuple(
        fc.constantFrom("localhost", "127.0.0.1", "[::1]"),
        fc.option(fc.integer({ min: 1, max: 65535 }), { nil: undefined }),
      )
      .map(([host, port]) => (port === undefined ? `http://${host}` : `http://${host}:${port}`)),
  );

  const arbitraryPathAndQuery = fc
    .tuple(
      fc.stringMatching(/^[A-Za-z0-9/_~.-]{0,24}$/),
      fc.array(fc.constantFrom(" ", "$(id)", "`whoami`", ";", "|", "&", '"', "'", "é"), {
        maxLength: 5,
      }),
    )
    .map(([base, extras]) => `/${base}?q=${extras.join("")}`);

  const arbitraryValidUrlString = fc
    .tuple(arbitraryAsciiPad, arbitrarySafeOrigin, arbitraryPathAndQuery, arbitraryAsciiPad)
    .map(([lead, origin, tail, trail]) => `${lead}${origin}${tail}${trail}`);

  type BrowserCandidateSpec =
    | { kind: "string"; value: string }
    | { kind: "non-string-primitive"; value: null | undefined | number | boolean | symbol }
    | { kind: "url-instance"; href: string }
    | { kind: "null-proto" }
    | { kind: "revoked-proxy" }
    | { kind: "stateful-toString"; first: string; second: string; throwOnFirst: boolean };

  const arbitraryCandidateSpec: fc.Arbitrary<BrowserCandidateSpec> = fc.oneof(
    arbitraryString.map((value): BrowserCandidateSpec => ({ kind: "string", value })),
    arbitraryValidUrlString.map((value): BrowserCandidateSpec => ({ kind: "string", value })),
    fc
      .tuple(
        fc.constantFrom("javascript:", "file:", "data:", "blob:", "vbscript:", "custom-app:", "-"),
        fc.string({ maxLength: 32 }),
      )
      .map(([prefix, rest]): BrowserCandidateSpec => ({ kind: "string", value: `${prefix}${rest}` })),
    fc
      .domain()
      .filter((d) => !["localhost", "127.0.0.1", "::1", "[::1]"].includes(d))
      .map((domain): BrowserCandidateSpec => ({ kind: "string", value: `http://${domain}/authorize` })),
    fc
      .oneof(
        fc.constant(null),
        fc.constant(undefined),
        fc.integer(),
        fc.boolean(),
        fc.constant(Symbol.for("pi-mcp-url")),
      )
      .map((value): BrowserCandidateSpec => ({ kind: "non-string-primitive", value })),
    arbitrarySafeOrigin.map((origin): BrowserCandidateSpec => ({
      kind: "url-instance",
      href: `${origin}/authorize`,
    })),
    fc.constant<BrowserCandidateSpec>({ kind: "null-proto" }),
    fc.constant<BrowserCandidateSpec>({ kind: "revoked-proxy" }),
    fc
      .tuple(arbitrarySafeOrigin, fc.string({ maxLength: 24 }), fc.boolean())
      .map(([origin, suffix, throwOnFirst]): BrowserCandidateSpec => ({
        kind: "stateful-toString",
        first: `${origin}/authorize`,
        second: `file:///tmp/${suffix}`,
        throwOnFirst,
      })),
  );

  function materializeCandidate(spec: BrowserCandidateSpec): {
    candidate: unknown;
    getCoercionCalls: () => number;
  } {
    let coercionCalls = 0;
    switch (spec.kind) {
      case "string":
        return { candidate: spec.value, getCoercionCalls: () => coercionCalls };
      case "non-string-primitive":
        return { candidate: spec.value, getCoercionCalls: () => coercionCalls };
      case "url-instance":
        return { candidate: new URL(spec.href), getCoercionCalls: () => coercionCalls };
      case "null-proto":
        return { candidate: Object.create(null), getCoercionCalls: () => coercionCalls };
      case "revoked-proxy": {
        const { proxy, revoke } = Proxy.revocable({ url: "x" }, {});
        revoke();
        return { candidate: proxy, getCoercionCalls: () => coercionCalls };
      }
      case "stateful-toString": {
        const obj = {
          toString(): string {
            coercionCalls += 1;
            if (spec.throwOnFirst) {
              throw new TypeError("hostile toString coercion");
            }
            return coercionCalls === 1 ? spec.first : spec.second;
          },
        };
        return { candidate: obj, getCoercionCalls: () => coercionCalls };
      }
    }
  }

  it("never throws synchronously and spawns iff input is a string primitive passing isSafeAuthorizationUrl", async () => {
    const arbitraryPlatform = fc.option(
      fc.constantFrom<NodeJS.Platform>("darwin", "win32", "linux", "freebsd"),
      { nil: undefined },
    );
    const arbitraryServerName = fc.option(fc.stringMatching(/^[a-z0-9_-]{1,16}$/), {
      nil: undefined,
    });

    await fc.assert(
      fc.property(
        arbitraryCandidateSpec,
        arbitraryPlatform,
        arbitraryServerName,
        async (spec, platform, serverName) => {
          const { candidate, getCoercionCalls } = materializeCandidate(spec);
          const expectedSafe =
            typeof candidate === "string" && isSafeAuthorizationUrl(candidate);

          let spawnCount = 0;
          let capturedCommand = "";
          let capturedArgs: readonly string[] = [];
          let capturedOptions: BrowserSpawnOptions | undefined;
          const child = new FuzzBrowserChild();

          const returnedPromise = openBrowser(candidate as string, {
            platform,
            serverName,
            spawnProcess: (command, args, options) => {
              spawnCount += 1;
              capturedCommand = command;
              capturedArgs = args;
              capturedOptions = options;
              queueMicrotask(() => child.emit("spawn"));
              return child;
            },
          });

          assert.ok(returnedPromise instanceof Promise, "openBrowser must always return a Promise");
          assert.equal(getCoercionCalls(), 0, "non-string coercion must never run");

          if (expectedSafe) {
            await returnedPromise;
            const canonical = new URL(candidate).toString();
            const expectedCmd = browserOpenCommand(canonical, platform);
            assert.equal(spawnCount, 1);
            assert.equal(capturedCommand, expectedCmd.command);
            assert.deepEqual(capturedArgs, expectedCmd.args);
            assert.deepEqual(capturedOptions, {
              detached: true,
              stdio: "ignore",
              windowsHide: true,
            });
            assert.equal("shell" in (capturedOptions ?? {}), false);
            assert.equal(child.unreferenced, true);
          } else {
            await assert.rejects(returnedPromise, (err: unknown) => {
              assert.ok(err instanceof McpError);
              assert.equal(err.code, "protocol");
              assert.equal(err.server, serverName ?? "<oauth>");
              assert.equal(err.message, EXPECTED_UNSAFE_URL_MESSAGE);
              return true;
            });
            assert.equal(spawnCount, 0);
            assert.equal(getCoercionCalls(), 0);
          }
        },
      ),
      testOptions(),
    );
  });

  it("canonicalizes valid HTTPS and loopback HTTP URLs into flag-safe, whitespace-free argv across platforms", async () => {
    const arbitraryPlatform = fc.constantFrom<NodeJS.Platform>("darwin", "win32", "linux", "freebsd");

    await fc.assert(
      fc.property(arbitraryValidUrlString, arbitraryPlatform, async (rawUrl, platform) => {
        let openedArgs: readonly string[] = [];
        const child = new FuzzBrowserChild();

        await openBrowser(rawUrl, {
          platform,
          spawnProcess: (_cmd, args) => {
            openedArgs = args;
            queueMicrotask(() => child.emit("spawn"));
            return child;
          },
        });

        const openedHref = openedArgs.at(-1);
        assert.ok(typeof openedHref === "string");
        assert.notEqual(openedHref[0], "-", "canonicalized href must never start with '-'");
        assert.ok(
          !/[\s\x00-\x1f\x7f-\x9f]/.test(openedHref),
          `canonicalized href must contain no whitespace or control chars: ${JSON.stringify(openedHref)}`,
        );
        assert.equal(openedHref, new URL(rawUrl).toString());
        assert.equal(isSafeAuthorizationUrl(openedHref), true);
        const reparsed = new URL(openedHref);
        assert.ok(reparsed.protocol === "https:" || reparsed.protocol === "http:");
      }),
      testOptions(),
    );
  });

  it("never leaks secret query tokens into rejected error messages or DebugLog entries", async () => {
    const secretToken = fc.stringMatching(/^[A-Za-z0-9_-]{12,32}$/);
    const unsafePrefix = fc.constantFrom(
      "file:///tmp/auth",
      "javascript:void(0)//",
      "data:text/plain,",
      "http://192.0.2.10:8080/authorize",
    );

    const lines: string[] = [];
    const prevLogger = getDebugLog();
    const prevUiActive = isUiActive();
    const logger = new DebugLog("/virtual/logs/pi-mcp.log", {
      now: () => new Date("2026-01-01T00:00:00.000Z"),
      fs: {
        mkdir: async () => undefined,
        appendFile: async (_filePath, data) => {
          lines.push(data);
        },
        stat: async () => ({ size: 0 }),
        rename: async () => undefined,
        chmod: async () => undefined,
      },
    });
    setDebugLog(logger);
    setDiagnosticUi({ notify: () => {} }, true);

    try {
      await fc.assert(
        fc.property(unsafePrefix, secretToken, async (prefix, secret) => {
          const unsafeWithSecrets = `${prefix}?state=${secret}&code_challenge=${secret}&client_secret=${secret}`;
          let spawned = false;
          await assert.rejects(
            openBrowser(unsafeWithSecrets, {
              spawnProcess: () => {
                spawned = true;
                return new FuzzBrowserChild();
              },
            }),
            (err: unknown) => {
              assert.ok(err instanceof McpError);
              assert.equal(err.code, "protocol");
              assert.equal(err.message.includes(secret), false);
              return true;
            },
          );
          assert.equal(spawned, false);
        }),
        testOptions(100),
      );
      await logger.flush();
      assert.deepEqual(lines, []);
    } finally {
      setDebugLog(prevLogger);
      setDiagnosticUi(null, prevUiActive);
    }
  });
});

// ─── Suite 6d: ToolBridge exposure activation (#257) ─────────────────────────

describe("fuzz: ToolBridge activates exactly the tools whose exposure is direct", () => {
  const exposures = ["codemode", "deferred", "direct", "hidden"] as const;
  type Exposure = (typeof exposures)[number];

  /**
   * Reference resolution, computed independently of `src/tool-exposure.ts`. The generated
   * patterns are limited to an exact name, `name*`, `*name`, `*name*`, and `*`, so the oracle
   * is plain string work instead of a second copy of the matcher under test — a precondition of
   * the property actually catching a precedence bug (exact-before-pattern, declaration order).
   */
  function expectedExposure(
    toolName: string,
    serverExposure: Exposure | undefined,
    overrides: ReadonlyArray<readonly [string, Exposure]>,
  ): Exposure {
    const exact = overrides.find(([pattern]) => pattern === toolName);
    if (exact) return exact[1];
    const matching = overrides.find(([pattern]) => {
      // A key without `*` is an exact name and only matches itself (handled above).
      if (!pattern.includes("*")) return false;
      if (pattern === "*") return true;
      const core = pattern.replaceAll("*", "");
      if (pattern.startsWith("*") && pattern.endsWith("*")) return toolName.includes(core);
      if (pattern.endsWith("*")) return toolName.startsWith(core);
      return toolName.endsWith(core);
    });
    return matching ? matching[1] : serverExposure ?? "direct";
  }

  function graphArb() {
    const toolNames = fc.uniqueArray(fc.stringMatching(/^[a-z][a-z_]{1,7}$/), {
      minLength: 1,
      maxLength: 5,
    });
    const patterns = fc
      .tuple(fc.stringMatching(/^[a-z][a-z_]{0,5}$/), fc.constantFrom("exact", "prefix", "suffix", "contains", "all"))
      .map(([core, shape]) => {
        if (shape === "prefix") return `${core}*`;
        if (shape === "suffix") return `*${core}`;
        if (shape === "contains") return `*${core}*`;
        if (shape === "all") return "*";
        return core;
      });
    const overrides = fc.uniqueArray(fc.tuple(patterns, fc.constantFrom(...exposures)), {
      selector: ([pattern]) => pattern,
      maxLength: 3,
    });
    return fc.record({
      toolNames,
      serverExposure: fc.option(fc.constantFrom(...exposures), { nil: undefined }),
      overrides,
      // Every run also draws a guaranteed exact-vs-pattern collision: a `*<tool>*` pattern
      // declared BEFORE the tool's own key, with a different exposure. The exact key must win
      // whatever its position, so a matcher that scans patterns first fails the property.
      collision: fc.tuple(fc.constantFrom(...exposures), fc.constantFrom(...exposures)),
    });
  }

  it("derives the active set from exposure alone, for any tool set and override map", async () => {
    await fc.assert(
      fc.property(graphArb(), async ({ toolNames, serverExposure, overrides, collision }) => {
        const firstTool = toolNames[0]!; // the arbitrary guarantees at least one tool
        const collisionEntries: Array<readonly [string, Exposure]> = [
          [`*${firstTool}*`, collision[0]],
          [firstTool, collision[1]],
        ];
        // Put random overrides first (excluding the two collision keys) and read `entries` back
        // from `Object.entries(toolExposure)` so duplicate keys never diverge from `Object.fromEntries`.
        const filteredOverrides = overrides.filter(
          ([key]) => key !== firstTool && key !== `*${firstTool}*`,
        );
        const toolExposure: Record<string, Exposure> = Object.fromEntries([
          ...filteredOverrides,
          ...collisionEntries,
        ]);
        const entries = Object.entries(toolExposure);
        const config = {
          ...(serverExposure === undefined ? {} : { exposure: serverExposure }),
          toolExposure,
        };
        const registered = new Map<string, ToolDefinition>();
        let active: string[] = [];
        const bridge = new ToolBridge(
          { toolPrefix: "mcp", requestTimeoutMs: 30000, maxRetries: 5 },
          {
            registerTool: (t: unknown) => {
              const tool = t as ToolDefinition;
              registered.set(tool.name, tool);
            },
            getActiveTools: () => [...active],
            setActiveTools: (names: string[]) => {
              active = [...names];
            },
          },
        );
        const client = {
          request: async () => ({
            tools: toolNames.map((name) => ({ name, inputSchema: { type: "object" } })),
          }),
        } as unknown as Client;

        await bridge.refreshTools("alpha", client, config);

        const expectedActive = toolNames
          .filter((name) => expectedExposure(name, serverExposure, entries) === "direct")
          .map((name) => buildToolName("mcp", "alpha", name))
          .sort();
        assert.deepEqual([...active].sort(), expectedActive);
        assert.deepEqual(bridge.getInactiveDirectTools("alpha"), []);
        assert.deepEqual(bridge.getToolActivity("alpha"), {
          discovered: toolNames.length,
          active: expectedActive.length,
          expected: expectedActive.length,
        });

        for (const [piName, tool] of registered) {
          const rawName = toolNames.find((name) => buildToolName("mcp", "alpha", name) === piName);
          assert.ok(rawName, `${piName} must map back to a raw tool name`);
          const resolved = expectedExposure(rawName, serverExposure, entries);
          assert.equal(tool.exposure, resolved === "codemode" ? "deferred" : resolved);
          assert.equal(tool.namespace?.name, "mcp_alpha");
        }

        // Disconnecting hides every registered tool from tool_search / codemode, and reconnecting
        // restores each tool's resolved Pi exposure and active set.
        bridge.deactivateServer("alpha");
        assert.deepEqual(active, []);
        for (const tool of registered.values()) {
          assert.equal(tool.exposure, "hidden");
          assert.equal(tool.defaultActive, false);
        }

        await bridge.refreshTools("alpha", client, config);
        assert.deepEqual([...active].sort(), expectedActive);
        for (const [piName, tool] of registered) {
          const rawName = toolNames.find((name) => buildToolName("mcp", "alpha", name) === piName)!;
          const resolved = expectedExposure(rawName, serverExposure, entries);
          assert.equal(tool.exposure, resolved === "codemode" ? "deferred" : resolved);
        }
      }),
      testOptions(),
    );
  });
});

// ─── Suite 18: renderMcpServersSection, buildMcpResultSchema, buildMcpScriptResult (#257) ──

describe("fuzz: renderMcpServersSection, buildMcpResultSchema, and buildMcpScriptResult (#257)", () => {
  it("renderMcpServersSection stays within budget, strips escapes/secrets, and is order-invariant", async () => {
    const exposureArb = fc.constantFrom("direct" as const, "deferred" as const, "codemode" as const, "hidden" as const);
    const serverEntryArb = fc.record({
      name: arbitraryString.filter((s) => s.length > 0),
      enabled: fc.option(fc.boolean(), { nil: undefined }),
      connected: fc.boolean(),
      exposures: fc.uniqueArray(exposureArb, { maxLength: 4 }),
      description: fc.option(arbitraryString, { nil: undefined }),
      instructions: fc.option(arbitraryString, { nil: undefined }),
    });
    const uniqueServersArb = fc.uniqueArray(serverEntryArb, {
      selector: (s) => s.name,
      maxLength: 30,
    });
    const secretValArb = fc.stringMatching(/^[A-Za-z0-9]{10,20}$/);

    await fc.assert(
      fc.property(
        uniqueServersArb,
        fc.option(
          fc.uniqueArray(fc.constantFrom("read", "codemode", "tool_search", "mcp_connect", "mcp_status"), {
            maxLength: 5,
          }),
          { nil: undefined },
        ),
        secretValArb,
        (servers, activeTools, rawSecret) => {
          const credPair = ["api_key", rawSecret].join("=");
          const withInjectedCred = servers.map((s, idx) =>
            idx === 0
              ? { ...s, description: `\u001b[31mSummary\u001b[0m ${credPair} ${s.description ?? ""}` }
              : s,
          );
          const forward = renderMcpServersSection({ servers: withInjectedCred, activeTools });
          const reversed = renderMcpServersSection({
            servers: [...withInjectedCred].reverse(),
            activeTools,
          });
          assert.equal(forward, reversed, "Server order must not change rendered section");
          if (
            activeTools !== undefined &&
            !activeTools.includes("codemode") &&
            !activeTools.includes("tool_search")
          ) {
            assert.equal(forward, undefined, "Section must be omitted when neither reaching tool is active");
          }
          if (forward !== undefined) {
            assert.ok(forward.length <= MAX_SERVERS_SECTION_CHARS);
            assert.ok(!forward.includes("\u001b"), "ANSI escapes must be stripped");
            assert.ok(!forward.includes(rawSecret), "Injected credential value must be redacted");
            // WHY: `mcp_connect` needs an exact configured name, so a literal hint argument must
            // be one; `mcp_status` must never be suggested while it is inactive (#342).
            const disconnectedNames = new Set(servers.filter((s) => !s.connected).map((s) => s.name));
            for (const match of forward.matchAll(/not connected — mcp_connect ("(?:[^"\\]|\\.)*")\)/g)) {
              const argument = JSON.parse(match[1]!) as string;
              assert.ok(disconnectedNames.has(argument), `mcp_connect hint ${match[1]} must be an exact disconnected server name`);
            }
            if (activeTools !== undefined && !activeTools.includes("mcp_status")) {
              assert.ok(!forward.includes("check mcp_status"), "mcp_status must not be suggested while inactive");
            }
          }
        },
      ),
      testOptions(),
    );
  });

  it("buildMcpResultSchema and buildMcpScriptResult preserve immutability and JSON roundtrip invariants", async () => {
    await fc.assert(
      fc.property(
        fc.dictionary(fc.string(), fc.jsonValue(), { maxKeys: 8 }),
        fc.dictionary(fc.string(), fc.jsonValue(), { maxKeys: 8 }),
        (rawOutputSchema, rawResponse) => {
          const schemaBefore = JSON.stringify(rawOutputSchema);
          const builtSchema = buildMcpResultSchema(rawOutputSchema) as Record<string, unknown>;
          assert.equal(JSON.stringify(rawOutputSchema), schemaBefore, "outputSchema must not mutate");
          assert.equal(builtSchema["type"], "object");

          const responseWithMeta = { _meta: { token: "1" }, ...rawResponse };
          const scriptResult = buildMcpScriptResult(responseWithMeta) as Record<string, unknown>;
          assert.equal(Object.getPrototypeOf(scriptResult), Object.prototype);
          assert.equal("_meta" in scriptResult, false, "_meta must be stripped");
          assert.ok(Array.isArray(scriptResult["content"]), "content must be normalized to an array");
          if ("isError" in scriptResult) {
            assert.equal(typeof scriptResult["isError"], "boolean", "isError must canonicalize to boolean");
          }
          assert.deepEqual(JSON.parse(JSON.stringify(scriptResult)), scriptResult);
        },
      ),
      {
        ...testOptions(),
        examples: [
          [{}, JSON.parse('{"__proto__":[]}') as Record<string, fc.JsonValue>],
          [{}, { negZero: [-0] }],
        ],
      },
    );
  });

  it("resolveServerNamespaceIds is order-invariant, codemode-disjoint, and matches renderMcpServersSection", async () => {
    const toCodemodeId = (raw: string): string => {
      let id = "";
      for (const ch of raw) {
        const ok = id === "" ? /^[A-Za-z_$]$/ : /^[A-Za-z0-9_$]$/;
        id = `${id}${ok.test(ch) ? ch : "_"}`;
      }
      return id === "" ? "_" : id;
    };
    const matchesCodemodeNamespace = (
      ns: { name: string; aliases: readonly string[] },
      query: string,
    ): boolean => {
      const qId = toCodemodeId(query);
      return [ns.name, ...ns.aliases].some((cand) => cand === query || toCodemodeId(cand) === qId);
    };

    const prefixArb = fc.constantFrom("mcp", "ext", "mcp_", "p1");
    const collisionHeavyNameArb = fc.oneof(
      fc.stringMatching(/^[ab1_-]{1,6}$/),
      fc.constantFrom("my-srv", "my_srv", "my.srv", "my$srv", "_srv", "1srv", "mcp__srv"),
      arbitraryString.filter((s) => s.length > 0 && s.length <= 24),
    );
    const peerListArb = fc.uniqueArray(collisionHeavyNameArb, { minLength: 1, maxLength: 12 });

    await fc.assert(
      fc.property(prefixArb, peerListArb, (prefix, peers) => {
        const reversedPeers = [...peers].reverse();
        const resolvedByPeer = new Map(
          peers.map((peer) => [peer, resolveServerNamespaceIds(prefix, peer, peers)]),
        );

        for (const peer of peers) {
          const forward = resolvedByPeer.get(peer)!;
          const reversed = resolveServerNamespaceIds(prefix, peer, reversedPeers);
          assert.deepEqual(forward, reversed, "Peer iteration order must not alter resolved namespace");
          assert.equal(matchesCodemodeNamespace(forward, forward.name), true);

          for (const other of peers) {
            if (other === peer) continue;
            const otherNs = resolvedByPeer.get(other)!;
            for (const query of [forward.name, ...forward.aliases]) {
              assert.equal(
                matchesCodemodeNamespace(otherNs, query),
                false,
                `Query "${query}" for server "${peer}" must never match peer "${other}"`,
              );
            }
          }
        }

        const section = renderMcpServersSection({
          toolPrefix: prefix,
          servers: peers.map((name) => ({ name, connected: true, exposures: ["codemode"] as const })),
        });
        assert.ok(section);
        for (const peer of peers) {
          const nsName = resolvedByPeer.get(peer)!.name;
          assert.ok(
            section.includes(`- ${nsName} (codemode)`),
            `Rendered section must list disambiguated namespace "${nsName}" for "${peer}"`,
          );
        }
      }),
      testOptions(),
    );
  });
});

