import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, sep } from "node:path";
import {
  DEBUG_LOG_DIR_MODE,
  DEBUG_LOG_FILE_MODE,
  DEBUG_LOG_FILE_NAME,
  DEBUG_LOG_MAX_BYTES,
  DEBUG_LOG_ROTATED_FILE_NAME,
  DebugLog,
  getDebugLog,
  isDebugLogEnabled,
  reportDiagnostic,
  setDebugLog,
  setDiagnosticUi,
  writeHeadlessCommandOutput,
  type DebugLogFs,
} from "../src/debug-log.js";
import {
  buildLogEntry,
  describeError,
  formatLogLine,
  redactSecrets,
  sanitizeLogFields,
  sanitizeLogText,
} from "../src/debug-log-format.js";
import { McpError } from "../src/errors.js";
import { createMockContext, createMockExtension } from "./helpers/mock-extension.js";

// ─── Fake filesystem ──────────────────────────────────────────────────────────

interface FakeFile {
  content: string;
  mode: number;
}

/**
 * In-memory filesystem for the logger. Rotation is exercised without creating
 * a real 2 MB file.
 */
class FakeFs {
  readonly files = new Map<string, FakeFile>();
  readonly dirs = new Map<string, number>();
  readonly calls: string[] = [];
  /**
   * Optional hooks that run around an operation, so a test can model a second
   * Pi process touching the same log between two of this logger's calls. `before`
   * may mutate `files` and may throw to fail the operation itself; `after` sees
   * the operation's effect.
   */
  before?: ((call: string) => void) | undefined;
  after?: ((call: string) => void) | undefined;

  private record(call: string): void {
    this.before?.(call);
    this.calls.push(call);
  }

  private settle(call: string): void {
    this.after?.(call);
  }

  get fs(): DebugLogFs {
    return {
      mkdir: async (path, options) => {
        const call = `mkdir:${path}`;
        this.record(call);
        this.dirs.set(path, options?.mode ?? 0o777);
        this.settle(call);
        return undefined;
      },
      appendFile: async (path, data, options) => {
        const call = `append:${path}`;
        this.record(call);
        // Real `appendFile` cannot create the directory either. `dirname` returns
        // native separators, while the logger's fixture paths are POSIX-style, so
        // compare on one separator before the lookup.
        if (!this.dirs.has(dirname(path).split(sep).join("/"))) {
          const err = new Error("ENOENT") as NodeJS.ErrnoException;
          err.code = "ENOENT";
          throw err;
        }
        const existing = this.files.get(path);
        if (existing) {
          existing.content += data;
        } else {
          this.files.set(path, { content: data, mode: options?.mode ?? 0o666 });
        }
        this.settle(call);
      },
      stat: async (path) => {
        const call = `stat:${path}`;
        this.record(call);
        const file = this.files.get(path);
        if (!file) {
          const err = new Error("ENOENT") as NodeJS.ErrnoException;
          err.code = "ENOENT";
          throw err;
        }
        const size = Buffer.byteLength(file.content, "utf8");
        this.settle(call);
        return { size };
      },
      rename: async (oldPath, newPath) => {
        const call = `rename:${oldPath}->${newPath}`;
        this.record(call);
        const file = this.files.get(oldPath);
        if (!file) {
          const err = new Error("ENOENT") as NodeJS.ErrnoException;
          err.code = "ENOENT";
          throw err;
        }
        this.files.delete(oldPath);
        this.files.set(newPath, file);
        this.settle(call);
      },
      chmod: async (path, mode) => {
        const call = `chmod:${path}:${mode.toString(8)}`;
        this.record(call);
        const file = this.files.get(path);
        const dir = this.dirs.get(path);
        if (file) {
          file.mode = mode;
        } else if (dir !== undefined) {
          this.dirs.set(path, mode);
        } else {
          const err = new Error("ENOENT") as NodeJS.ErrnoException;
          err.code = "ENOENT";
          throw err;
        }
        this.settle(call);
      },
    };
  }
}

function makeLogger(fake: FakeFs, now = new Date("2026-01-01T00:00:00.000Z")): DebugLog {
  return new DebugLog("/logs", { fs: fake.fs, now: () => now });
}

/**
 * Capture the headless stderr fallback (`reportLoggerFailure`) during a test.
 *
 * `reportLoggerFailure` reports once per installed logger and stays silent while
 * a UI is active, so both are reset first: without that, a failure from an
 * earlier test would latch, or these assertions would pass vacuously because
 * `console.error` was never the reporting path.
 */
function captureLoggerFailure(): { messages: string[]; restore: () => void } {
  setDebugLog(null);
  setDiagnosticUi(null, false);
  const messages: string[] = [];
  const original = console.error;
  console.error = (...args: unknown[]) => {
    messages.push(args.map(String).join(" "));
  };
  return {
    messages,
    restore: () => {
      console.error = original;
      setDebugLog(null);
      setDiagnosticUi(null, false);
    },
  };
}

function errnoError(code: string): NodeJS.ErrnoException {
  const err = new Error(code) as NodeJS.ErrnoException;
  err.code = code;
  return err;
}

// ─── Tests ────────────────────────────────────────────────────────────────────

describe("debug log", () => {
  describe("isDebugLogEnabled", () => {
    it("is off unless PI_MCP_DEBUG is set to a truthy value", () => {
      assert.equal(isDebugLogEnabled({}), false);
      assert.equal(isDebugLogEnabled({ PI_MCP_DEBUG: "" }), false);
      assert.equal(isDebugLogEnabled({ PI_MCP_DEBUG: "0" }), false);
      assert.equal(isDebugLogEnabled({ PI_MCP_DEBUG: "false" }), false);
      assert.equal(isDebugLogEnabled({ PI_MCP_DEBUG: "no" }), false);
      assert.equal(isDebugLogEnabled({ PI_MCP_DEBUG: "1" }), true);
      assert.equal(isDebugLogEnabled({ PI_MCP_DEBUG: "true" }), true);
      assert.equal(isDebugLogEnabled({ PI_MCP_DEBUG: "YES" }), true);
      assert.equal(isDebugLogEnabled({ PI_MCP_DEBUG: " on " }), true);
    });
  });

  describe("redactSecrets", () => {
    it("masks tokens, client secrets, authorization codes, PKCE verifiers, and Authorization headers", () => {
      const cases: Array<[string, string]> = [
        ["access_token=abc123SECRET", "abc123SECRET"],
        ["refresh_token=rt-SECRET-value", "rt-SECRET-value"],
        ['"client_secret":"cs-SECRET-value"', "cs-SECRET-value"],
        ["clientSecret=cs-SECRET-value", "cs-SECRET-value"],
        ["code_verifier=verifier-SECRET", "verifier-SECRET"],
        ["codeVerifier=verifier-SECRET", "verifier-SECRET"],
        ["?code=authcode-SECRET&state=abc", "authcode-SECRET"],
        ["Authorization: Bearer tok-SECRET-value", "tok-SECRET-value"],
        ["authorization=Basic dXNlcjpwYXNz", "dXNlcjpwYXNz"],
        ["sent Bearer tok-SECRET-value to server", "tok-SECRET-value"],
      ];
      for (const [input, secret] of cases) {
        const redacted = redactSecrets(input);
        assert.ok(
          !redacted.includes(secret),
          `Secret leaked for ${JSON.stringify(input)}: ${JSON.stringify(redacted)}`,
        );
        assert.ok(redacted.includes("[REDACTED]"), `Expected a mask in ${JSON.stringify(redacted)}`);
      }
    });

    it("leaves harmless text untouched", () => {
      const text = "Server github closed unexpectedly, reconnecting in 1000ms";
      assert.equal(redactSecrets(text), text);
    });

    // A child server's stderr, an MCP `notifications/message` log line, or a
    // transport error can echo any of these credential shapes.
    const apiKey = "s3cr3t-VALUE";

    function assertRedacted(cases: Array<[string, string]>): void {
      for (const [input, secret] of cases) {
        const redacted = redactSecrets(input);
        assert.ok(
          !redacted.includes(secret),
          `Secret leaked for ${JSON.stringify(input)}: ${JSON.stringify(redacted)}`,
        );
        assert.ok(redacted.includes("[REDACTED]"), `Expected a mask in ${JSON.stringify(redacted)}`);
      }
    }

    it("masks api keys, passwords, secrets, and tokens in key-value, JSON, and header text", () => {
      assertRedacted([
        [`{"api_key":"${apiKey}"}`, apiKey],
        [`apiKey=${apiKey}`, apiKey],
        [`{"x-api-key":"${apiKey}"}`, apiKey],
        [`x-api-key: ${apiKey}`, apiKey],
        [`x_api_key: ${apiKey}`, apiKey],
        [`{"private_key":"${apiKey}"}`, apiKey],
        [`secret_access_key=${apiKey}`, apiKey],
        [`{"password":"${apiKey}"}`, apiKey],
        [`passwd: ${apiKey}`, apiKey],
        [`{"secret":"${apiKey}"}`, apiKey],
        [`{"token":"${apiKey}"}`, apiKey],
        [`token=${apiKey}`, apiKey],
        [`'client_secret': '${apiKey}'`, apiKey],
        [`{\\"api_key\\":\\"${apiKey}\\"}`, apiKey],
      ]);
    });

    it("masks query-string secrets on MCP server URLs, including apostrophes and surrounding JSON or brackets", () => {
      assertRedacted(
        [
          "api_key",
          "apiKey",
          "token",
          "key",
          "secret",
          "password",
          "clientSecret",
          "accessToken",
          "refreshToken",
          "id_token",
          "code",
          "auth",
        ].map((name): [string, string] => [
          `https://mcp.example.com/sse?${name}=ab'cd${apiKey}&mode=fast`,
          `ab'cd${apiKey}`,
        ]),
      );
      assert.equal(
        redactSecrets(`https://mcp.example.com/sse?key=ab'cd${apiKey}&mode=fast`),
        "https://mcp.example.com/sse?key=[REDACTED]&mode=fast",
      );
      assert.equal(
        redactSecrets(`{"url":"https://mcp.example.com/sse?api_key=${apiKey}"}`),
        '{"url":"https://mcp.example.com/sse?api_key=[REDACTED]"}',
      );
      assert.equal(
        redactSecrets(`{"url":"https://mcp.example.com/sse?token=${apiKey}","status":401}`),
        '{"url":"https://mcp.example.com/sse?token=[REDACTED]","status":401}',
      );
      assert.equal(
        redactSecrets(`connect failed (https://mcp.example.com/sse?api_key=${apiKey})`),
        "connect failed (https://mcp.example.com/sse?api_key=[REDACTED])",
      );
      assert.equal(
        redactSecrets(`connect failed (https://mcp.example.com/sse?key=${apiKey})`),
        "connect failed (https://mcp.example.com/sse?key=[REDACTED])",
      );
      assert.equal(
        redactSecrets(`connect failed: https://mcp.example.com/sse?api_key=${apiKey}, retrying`),
        "connect failed: https://mcp.example.com/sse?api_key=[REDACTED], retrying",
      );
    });

    it("leaves an empty credential value alone, like the key/value path does", () => {
      assert.equal(redactSecrets("?token="), "?token=");
      assert.equal(redactSecrets("token="), "token=");
    });

    it("masks Authorization headers with any scheme, quoting, or none", () => {
      assertRedacted(
        ["Token", "ApiKey", "DPoP", "OAuth", "Bearer"].map((scheme): [string, string] => [
          `Authorization: ${scheme} ${apiKey}`,
          apiKey,
        ]),
      );
      assertRedacted([
        [`Authorization: ${apiKey}`, apiKey],
        [`{"Authorization": "Token ${apiKey}"}`, apiKey],
        [`"authorization":"Basic ${apiKey}"`, apiKey],
        [`authorization = ${apiKey}`, apiKey],
      ]);
    });

    it("masks the whole value when it is quoted with an apostrophe or is a structure", () => {
      assertRedacted([
        // An apostrophe inside the secret must not end the mask early.
        [`client_secret=ab'cd${apiKey}`, `ab'cd${apiKey}`],
        [`{"password":"it's ${apiKey}"}`, `it's ${apiKey}`],
        // A nested credential object/array is masked as one unit, not one character.
        [`{"token":{"value":"${apiKey}"}}`, apiKey],
        [`{"api_key":["${apiKey}"]}`, apiKey],
        [
          `{"headers":{"authorization":{"scheme":"Bearer","value":"${apiKey}"}}}`,
          apiKey,
        ],
      ]);
      assert.equal(redactSecrets(`{"token":{"value":"${apiKey}"}}`), '{"token":[REDACTED]}');
      assert.equal(redactSecrets(`{"password":"it's ${apiKey}"}`), '{"password":"[REDACTED]"}');
      assert.equal(
        redactSecrets(`{\\"token\\":{\\"value\\":\\"${apiKey}\\"},\\"ok\\":true}`),
        '{\\"token\\":[REDACTED],\\"ok\\":true}',
      );
    });

    it("masks compound credential names such as db_password and aws_secret_access_key", () => {
      assertRedacted([
        [`{"db_password":"${apiKey}"}`, apiKey],
        [`{"user_password":"${apiKey}"}`, apiKey],
        [`{"app_secret":"${apiKey}"}`, apiKey],
        [`{"my_access_token":"${apiKey}"}`, apiKey],
        [`{"aws_secret_access_key":"${apiKey}"}`, apiKey],
        [`https://mcp.example.com/sse?my_api_key=${apiKey}&mode=fast`, apiKey],
      ]);
    });

    it("masks an Authorization value that contains an ampersand or an unknown scheme", () => {
      assertRedacted([
        [`Authorization: Bearer abc&def${apiKey}`, `abc&def${apiKey}`],
        [`{"Authorization": "Token abc&def${apiKey}"}`, `abc&def${apiKey}`],
        [`Authorization: MyScheme ${apiKey}`, apiKey],
      ]);
      // A known scheme stays readable; only the credential after it is masked.
      assert.equal(
        redactSecrets(`Authorization: Bearer ${apiKey}`),
        "Authorization: Bearer [REDACTED]",
      );
    });

    it("masks URL userinfo passwords", () => {
      const redacted = redactSecrets(`https://user:${apiKey}@mcp.example.com/mcp`);
      assert.equal(redacted, "https://user:[REDACTED]@mcp.example.com/mcp");
    });

    it("keeps prose that merely mentions a credential word intact", () => {
      const texts = [
        "Unexpected token < in JSON at position 0",
        "Error: Unexpected token 'o', \"ok\" is not valid JSON",
        "GET https://mcp.example.com/sse?mode=fast",
        "tokens: 42 input, 7 output",
        "keyboard interrupt",
        "server github closed unexpectedly, reconnecting in 1000ms",
      ];
      for (const text of texts) assert.equal(redactSecrets(text), text);
    });

    it("masks a word after a credential key even in a prose line, and keeps surrounding syntax", () => {
      // Deliberate over-redaction: `secret: check` is indistinguishable from a real
      // assignment, so the word after the key is masked — the sentence still reads.
      assert.equal(
        redactSecrets("Invalid secret: check your keys"),
        "Invalid secret: [REDACTED] your keys",
      );
      // An Authorization value runs to the end of the line, so an unquoted prose tail is
      // masked with it rather than left behind.
      assert.equal(
        redactSecrets("missing authorization: ask an admin"),
        "missing authorization: [REDACTED]",
      );
      // A closing bracket terminates the value, so the status code after it survives.
      assert.equal(
        redactSecrets("failed (Authorization: ApiKey abc123) 401"),
        "failed (Authorization: ApiKey [REDACTED]) 401",
      );
      assert.equal(
        redactSecrets("failed [Authorization: Bearer abc123] 401"),
        "failed [Authorization: Bearer [REDACTED]] 401",
      );
      assert.equal(
        redactSecrets("[Authorization: ApiKey =.0_==0.+] 401"),
        "[Authorization: ApiKey [REDACTED]] 401",
      );
      assert.equal(
        redactSecrets("[x-api-key: abc123]"),
        "[x-api-key: [REDACTED]]",
      );
      // Brackets are paired: the mask never leaves an orphaned closing delimiter.
      assert.equal(redactSecrets("token=abc(x)"), "token=[REDACTED](x)");
    });

    it("is idempotent, so re-sanitizing an already redacted line changes nothing", () => {
      const once = redactSecrets(
        `x-api-key: ${apiKey} https://user:${apiKey}@host/mcp?token=${apiKey} Authorization: Token ${apiKey}`,
      );
      assert.equal(redactSecrets(once), once);
    });

    it("preserves already-redacted masks and Authorization schemes truncated with '…' without sparing real secrets", () => {
      const truncated = [
        "[Authorization: Token [REDACTED…",
        '{"token":"[REDACTED…',
        "'client_secret': '[RED…",
        '{\\"api_key\\":\\"[REDACTED…',
        "Authorization: Bea…",
        "Authorization: Token…",
        "token=…",
      ];
      for (const sample of truncated) {
        assert.equal(redactSecrets(sample), sample);
      }

      // Any character outside the fixed mask/scheme prefix — with or without trailing `…` —
      // is still treated as a credential value and masked.
      assertRedacted([
        [`token=[REDACTED_${apiKey}`, apiKey],
        [`token=[RED${apiKey}…`, apiKey],
        [`{"token":"[RED${apiKey}…`, apiKey],
        [`Authorization: Bearer${apiKey}…`, apiKey],
        [`token=…${apiKey}`, apiKey],
      ]);
    });
  });

  describe("sanitizeLogText", () => {
    it("strips terminal escapes, bounds the length, and masks secrets", () => {
      const cleaned = sanitizeLogText("a\x1b[31mred\x1b[0m");
      assert.equal(cleaned, "ared");
      assert.equal(sanitizeLogText("x".repeat(400)).length, 300);
      assert.ok(sanitizeLogText("x".repeat(400)).endsWith("…"));
      assert.ok(!sanitizeLogText("access_token=secret").includes("secret"));
    });
  });

  describe("sanitizeLogFields", () => {
    it("keeps only allow-listed field names", () => {
      const fields = sanitizeLogFields({
        server: "github",
        from: "starting",
        to: "ready",
        ms: 412,
        peerReloaded: true,
        access_token: "should-not-appear",
        authorization: "Bearer should-not-appear",
        // A nested object is not a valid field value; the runtime check drops it too.
        headers: { Authorization: "Bearer should-not-appear" } as unknown as string,
      });
      assert.deepEqual(fields, {
        server: "github",
        from: "starting",
        to: "ready",
        ms: 412,
        peerReloaded: true,
      });
    });

    it("drops undefined and non-finite numbers", () => {
      const fields = sanitizeLogFields({ attempt: undefined, delayMs: Number.NaN, count: 3 });
      assert.deepEqual(fields, { count: 3 });
    });
  });

  describe("describeError", () => {
    it("reports the McpError kind and a sanitized message", () => {
      const described = describeError(new McpError("boom access_token=leak", "github", "auth"));
      assert.equal(described.kind, "auth");
      assert.ok(!described.message.includes("leak"));
    });

    it("falls back to the error name and to 'unknown'", () => {
      assert.equal(describeError(new TypeError("nope")).kind, "TypeError");
      assert.equal(describeError("plain").kind, "unknown");
    });

    it("never throws on null-prototype objects or throwing message/toString getters", () => {
      const nullProto = describeError(Object.create(null));
      assert.equal(nullProto.kind, "unknown");
      assert.ok(nullProto.message.length > 0);

      const hostileErr = new Error("initial");
      Object.defineProperty(hostileErr, "message", {
        get() {
          throw new Error("getter exploded");
        },
      });
      const describedHostile = describeError(hostileErr);
      assert.equal(describedHostile.kind, "Error");
      assert.ok(describedHostile.message.length > 0);
    });

    it("coerces non-string error kinds, sanitizes names, and tolerates revoked proxies", () => {
      const names: unknown[] = [Object.create(null), 123, "", undefined, null, "   ", "\u001b[31m\r\n"];
      for (const name of names) {
        const err = Object.assign(new Error("boom"), { name });
        const described = describeError(err);
        assert.equal(typeof described.kind, "string");
        assert.equal(typeof described.message, "string");
        assert.equal(described.kind, name === 123 ? "123" : "error");
      }

      const hostile = new Error("boom");
      Object.defineProperty(hostile, "name", {
        get() { throw Object.create(null); },
      });
      assert.equal(describeError(hostile).kind, "error");

      const escaped = new Error("boom");
      escaped.name = "Bearer sk-secret-token\u001b[31m\n";
      const described = describeError(escaped);
      assert.equal(described.kind, "Bearer [REDACTED]");
      assert.equal(described.kind.includes("sk-secret-token"), false);
      assert.equal(described.kind.includes("\u001b"), false);
      assert.equal(described.kind.includes("\n"), false);

      for (const code of [123, Object.create(null), "", undefined, null, "\u001b[31m\n"] as unknown[]) {
        const mcp = Object.assign(new McpError("boom", "github", "auth"), { code });
        assert.equal(describeError(mcp).kind, code === 123 ? "123" : "error");
      }

      const { proxy, revoke } = Proxy.revocable(new Error("boom"), {});
      revoke();
      assert.deepEqual(describeError(proxy), {
        kind: "unknown",
        message: "[unreadable error]",
      });
    });

    it("writes valid JSONL diagnostics for an Error with an uncoercible name", async () => {
      const fake = new FakeFs();
      const logger = makeLogger(fake);
      setDebugLog(logger);
      setDiagnosticUi({ notify: () => {} }, true);
      try {
        const err = Object.assign(new Error("boom"), { name: Object.create(null) });
        const { kind } = describeError(err);
        assert.doesNotThrow(() => reportDiagnostic({
          level: "info",
          event: "transport.onerror_error",
          message: "test",
          fields: { kind },
        }));
        await logger.flush();
        const raw = fake.files.get(join("/logs", DEBUG_LOG_FILE_NAME))?.content;
        assert.ok(raw);
        const entry = JSON.parse(raw.trim()) as { kind: string; message: string };
        assert.equal(entry.kind, "error");
        assert.equal(entry.message, "test");
      } finally {
        setDebugLog(null);
        setDiagnosticUi(null, false);
      }
    });
  });

  describe("buildLogEntry / formatLogLine", () => {
    it("produces one JSON object per line with a stable shape", () => {
      const entry = buildLogEntry({
        ts: new Date("2026-01-01T00:00:00.000Z"),
        level: "info",
        event: "server.state",
        server: "github",
        message: "Server github state starting -> ready",
        fields: { from: "starting", to: "ready", ms: 412, secret: "drop-me" },
      });
      assert.equal(entry.ts, "2026-01-01T00:00:00.000Z");
      assert.equal(entry.level, "info");
      assert.equal(entry.event, "server.state");
      assert.equal(entry.server, "github");
      assert.equal(entry.message, "Server github state starting -> ready");
      assert.equal(entry.ms, 412);
      assert.equal(entry.secret, undefined);

      const line = formatLogLine(entry);
      assert.ok(line.endsWith("\n"));
      assert.equal(line.indexOf("\n"), line.length - 1);
      assert.deepEqual(JSON.parse(line), entry);
    });

    it("keeps a single line even when the message contains newlines", () => {
      const entry = buildLogEntry({
        ts: new Date(0),
        level: "warn",
        event: "server.stderr",
        message: "line1\nline2",
      });
      const line = formatLogLine(entry);
      assert.equal(line.split("\n").filter(Boolean).length, 1);
      assert.ok(!entry.message?.includes("\n"));
    });
  });

  describe("DebugLog", () => {
    it("writes JSON Lines to <dir>/pi-mcp.log with 0o600 in a 0o700 directory", async () => {
      const fake = new FakeFs();
      const logger = makeLogger(fake);
      logger.write({ level: "info", event: "server.state", server: "github", message: "ready" });
      await logger.flush();

      const file = fake.files.get(join("/logs", DEBUG_LOG_FILE_NAME));
      assert.ok(file, "Expected the log file to be created");
      assert.equal(file.mode, DEBUG_LOG_FILE_MODE);
      assert.equal(fake.dirs.get("/logs"), DEBUG_LOG_DIR_MODE);
      const parsed = JSON.parse(file.content) as { event: string; server: string };
      assert.equal(parsed.event, "server.state");
      assert.equal(parsed.server, "github");
    });

    it("rotates to a single backup when the size cap is reached and re-enforces 0o600", async () => {
      const fake = new FakeFs();
      const logger = makeLogger(fake);
      const filePath = join("/logs", DEBUG_LOG_FILE_NAME);
      const rotatedPath = join("/logs", DEBUG_LOG_ROTATED_FILE_NAME);
      const chmodCall = `chmod:${filePath}:${DEBUG_LOG_FILE_MODE.toString(8)}`;

      // First write sets `fileModeEnsured = true` on the initial file.
      logger.write({ level: "info", event: "server.state", message: "initial" });
      await logger.flush();

      fake.files.set(filePath, { content: "x".repeat(DEBUG_LOG_MAX_BYTES), mode: DEBUG_LOG_FILE_MODE });
      fake.files.set(rotatedPath, { content: "old backup", mode: DEBUG_LOG_FILE_MODE });

      logger.write({ level: "info", event: "server.state", message: "after rotation" });
      await logger.flush();

      assert.ok(
        fake.calls.includes(`rename:${filePath}->${rotatedPath}`),
        `Expected the log to be rotated, got: ${JSON.stringify(fake.calls)}`,
      );
      // One backup, replaced by the rename: the old one is gone, not deleted
      // first (an unlink ahead of the rename is what could destroy a peer's).
      assert.deepEqual([...fake.files.keys()].sort(), [filePath, rotatedPath].sort());
      assert.equal(fake.files.get(rotatedPath)?.content, "x".repeat(DEBUG_LOG_MAX_BYTES));
      const current = fake.files.get(filePath);
      assert.ok(current?.content.includes("after rotation"));
      assert.ok(!current?.content.includes("xxxxxxxx"));
      assert.equal(
        fake.calls.filter((call) => call === chmodCall).length,
        2,
        `Expected 0o600 to be re-enforced on the post-rotation file, got: ${JSON.stringify(fake.calls)}`,
      );
    });

    it("does not rotate while the file stays below the cap", async () => {
      const fake = new FakeFs();
      const logger = makeLogger(fake);
      const filePath = join("/logs", DEBUG_LOG_FILE_NAME);
      fake.files.set(filePath, { content: "x".repeat(10), mode: DEBUG_LOG_FILE_MODE });

      logger.write({ level: "info", event: "server.state", message: "small" });
      await logger.flush();

      assert.ok(!fake.calls.some((call) => call.startsWith("rename:")));
      assert.equal(fake.files.get(filePath)?.content.includes("small"), true);
    });

    // Two Pi processes share one `<agentDir>/logs/pi-mcp.log`. When both decide
    // to rotate, the peer's rotation lands between this process's calls: the
    // log file is gone by the time this process renames it.
    it("appends the incoming line when a peer process rotates the log before this process renames it", async () => {
      const fake = new FakeFs();
      const logger = makeLogger(fake);
      const filePath = join("/logs", DEBUG_LOG_FILE_NAME);
      const rotatedPath = join("/logs", DEBUG_LOG_ROTATED_FILE_NAME);
      const chmodCall = `chmod:${filePath}:${DEBUG_LOG_FILE_MODE.toString(8)}`;

      logger.write({ level: "info", event: "server.state", message: "initial" });
      await logger.flush();

      fake.files.set(filePath, { content: "x".repeat(DEBUG_LOG_MAX_BYTES), mode: DEBUG_LOG_FILE_MODE });
      fake.before = (call) => {
        if (call !== `rename:${filePath}->${rotatedPath}`) return;
        fake.before = undefined;
        const rotating = fake.files.get(filePath);
        assert.ok(rotating, "Expected this process to still see the log before the peer rotates it");
        fake.files.set(rotatedPath, rotating);
        fake.files.delete(filePath);
      };

      const errors = captureLoggerFailure();
      try {
        logger.write({ level: "info", event: "server.state", message: "after peer rotation" });
        await logger.flush();

        // A peer rotating `pi-mcp.log` away between writes (first `stat` sees ENOENT)
        // must also reset `fileModeEnsured` so the recreated file gets 0o600.
        fake.files.delete(filePath);
        logger.write({ level: "info", event: "server.state", message: "after between-write rotation" });
        await logger.flush();
      } finally {
        errors.restore();
      }

      assert.deepEqual(errors.messages, [], "A lost rotation race is not a logger failure");
      assert.ok(
        fake.files.get(filePath)?.content.includes("after between-write rotation"),
        "The line must still be appended when a peer rotated the log away between writes",
      );
      assert.ok(!fake.files.get(rotatedPath)?.content.includes("after peer rotation"));
      assert.equal(
        fake.calls.filter((call) => call === chmodCall).length,
        3,
        `Expected 0o600 to be re-enforced after each peer rotation, got: ${JSON.stringify(fake.calls)}`,
      );
    });

    it("appends the incoming line when a peer process rotates the log between the append and the chmod", async () => {
      const fake = new FakeFs();
      const logger = makeLogger(fake);
      const filePath = join("/logs", DEBUG_LOG_FILE_NAME);
      const rotatedPath = join("/logs", DEBUG_LOG_ROTATED_FILE_NAME);
      const chmodCall = `chmod:${filePath}:${DEBUG_LOG_FILE_MODE.toString(8)}`;
      fake.files.set(filePath, { content: "x".repeat(10), mode: DEBUG_LOG_FILE_MODE });
      fake.before = (call) => {
        if (call !== chmodCall) return;
        fake.before = undefined;
        const rotated = fake.files.get(filePath);
        assert.ok(rotated, "Expected the appended file to exist when the peer rotates it");
        fake.files.set(rotatedPath, rotated);
        fake.files.delete(filePath);
      };

      const errors = captureLoggerFailure();
      try {
        logger.write({ level: "info", event: "server.state", message: "after peer chmod race" });
        await logger.flush();

        assert.deepEqual(errors.messages, [], "A lost chmod race is not a logger failure");
        assert.ok(
          fake.files.get(rotatedPath)?.content.includes("after peer chmod race"),
          "The appended line must be in the backup the peer took",
        );

        // The mode was never confirmed on that file, so the next write enforces
        // it again on the file it creates.
        logger.write({ level: "info", event: "server.state", message: "next write" });
        await logger.flush();
      } finally {
        errors.restore();
      }

      assert.equal(fake.files.get(filePath)?.mode, DEBUG_LOG_FILE_MODE);
      assert.equal(
        fake.calls.filter((call) => call === chmodCall).length,
        2,
        `Expected the mode to be enforced again after the lost race, got: ${JSON.stringify(fake.calls)}`,
      );
    });

    // The destructive half of the same race: the peer rotates right after this
    // process read the size, so its 2 MB of history is the backup this process
    // is about to rotate into. Deleting the backup before renaming (as the
    // logger used to) destroys that history for good.
    it("keeps the backup a peer process just created when this process loses the rotation race", async () => {
      const fake = new FakeFs();
      const logger = makeLogger(fake);
      const filePath = join("/logs", DEBUG_LOG_FILE_NAME);
      const rotatedPath = join("/logs", DEBUG_LOG_ROTATED_FILE_NAME);
      const chmodCall = `chmod:${filePath}:${DEBUG_LOG_FILE_MODE.toString(8)}`;

      // First write sets `fileModeEnsured = true` before the peer rotates.
      logger.write({ level: "info", event: "server.state", message: "initial" });
      await logger.flush();

      fake.files.set(filePath, { content: "x".repeat(DEBUG_LOG_MAX_BYTES), mode: 0o644 });
      const peerHistory = "-".repeat(DEBUG_LOG_MAX_BYTES);
      fake.after = (call) => {
        if (call !== `stat:${filePath}`) return;
        fake.after = undefined;
        // The peer's rotation completes between this process's stat and rename.
        fake.files.set(rotatedPath, { content: peerHistory, mode: DEBUG_LOG_FILE_MODE });
        fake.files.delete(filePath);
      };

      const errors = captureLoggerFailure();
      try {
        logger.write({ level: "info", event: "server.state", message: "after peer rotation" });
        await logger.flush();
      } finally {
        errors.restore();
      }

      assert.deepEqual(errors.messages, [], "A lost rotation race is not a logger failure");
      assert.equal(
        fake.files.get(rotatedPath)?.content,
        peerHistory,
        "The peer's rotated history must survive this process's rotation attempt",
      );
      assert.ok(fake.files.get(filePath)?.content.includes("after peer rotation"));
      assert.equal(
        fake.calls.filter((call) => call === chmodCall).length,
        2,
        `Expected 0o600 to be re-enforced when this process recreates the rotated file, got: ${JSON.stringify(fake.calls)}`,
      );
    });

    it("recreates the log directory when something removes it mid-write", async () => {
      const fake = new FakeFs();
      const logger = makeLogger(fake);
      const filePath = join("/logs", DEBUG_LOG_FILE_NAME);
      const dirChmod = `chmod:/logs:${DEBUG_LOG_DIR_MODE.toString(8)}`;
      fake.before = (call) => {
        if (call !== dirChmod) return;
        fake.before = undefined;
        // The directory disappears between the mkdir and the chmod.
        fake.dirs.delete("/logs");
        throw errnoError("ENOENT");
      };

      const errors = captureLoggerFailure();
      try {
        logger.write({ level: "info", event: "server.state", message: "after dir vanish" });
        await logger.flush();
      } finally {
        errors.restore();
      }

      assert.deepEqual(errors.messages, []);
      assert.equal(fake.dirs.get("/logs"), DEBUG_LOG_DIR_MODE);
      assert.ok(fake.files.get(filePath)?.content.includes("after dir vanish"));
    });

    it("recreates the log directory on the same write when it disappears between writes", async () => {
      const fake = new FakeFs();
      const logger = makeLogger(fake);
      const filePath = join("/logs", DEBUG_LOG_FILE_NAME);
      const chmodCall = `chmod:${filePath}:${DEBUG_LOG_FILE_MODE.toString(8)}`;
      logger.write({ level: "info", event: "server.state", message: "first" });
      await logger.flush();

      // Something removes the whole directory between writes.
      fake.files.clear();
      fake.dirs.clear();

      const errors = captureLoggerFailure();
      try {
        logger.write({ level: "info", event: "server.state", message: "recovered without drop" });
        await logger.flush();
      } finally {
        errors.restore();
      }

      assert.deepEqual(errors.messages, [], "Recreating a vanished directory must not report a logger failure");
      assert.equal(fake.dirs.get("/logs"), DEBUG_LOG_DIR_MODE);
      assert.equal(fake.files.get(filePath)?.mode, DEBUG_LOG_FILE_MODE);
      assert.ok(fake.files.get(filePath)?.content.includes("recovered without drop"));
      assert.equal(
        fake.calls.filter((call) => call === chmodCall).length,
        2,
        `Expected 0o600 to be re-enforced on the recreated file, got: ${JSON.stringify(fake.calls)}`,
      );
    });

    // The other direction of the same race: the peer's rotation completes and
    // its own append recreates a small log. Renaming that log would replace the
    // 2 MB backup the peer just produced, so the rotation must be dropped.
    it("does not rotate a log a peer process replaced after the size was read", async () => {
      const fake = new FakeFs();
      const logger = makeLogger(fake);
      const filePath = join("/logs", DEBUG_LOG_FILE_NAME);
      const rotatedPath = join("/logs", DEBUG_LOG_ROTATED_FILE_NAME);
      const chmodCall = `chmod:${filePath}:${DEBUG_LOG_FILE_MODE.toString(8)}`;
      const peerHistory = "-".repeat(DEBUG_LOG_MAX_BYTES);

      // First write sets `fileModeEnsured = true` before the peer replaces the file.
      logger.write({ level: "info", event: "server.state", message: "initial" });
      await logger.flush();

      fake.files.set(filePath, { content: "x".repeat(DEBUG_LOG_MAX_BYTES), mode: DEBUG_LOG_FILE_MODE });
      fake.after = (call) => {
        if (call !== `stat:${filePath}`) return;
        fake.after = undefined;
        // The peer rotates, then recreates the log with its own line.
        fake.files.set(rotatedPath, { content: peerHistory, mode: DEBUG_LOG_FILE_MODE });
        fake.files.set(filePath, { content: "peer line\n", mode: 0o644 });
      };

      const errors = captureLoggerFailure();
      try {
        logger.write({ level: "info", event: "server.state", message: "after peer clobber" });
        await logger.flush();
      } finally {
        errors.restore();
      }

      assert.deepEqual(errors.messages, []);
      assert.equal(
        fake.files.get(rotatedPath)?.content,
        peerHistory,
        "The recreated log must not replace the backup the peer just produced",
      );
      assert.ok(fake.files.get(filePath)?.content.includes("after peer clobber"));
      assert.equal(fake.files.get(filePath)?.content.startsWith("peer line"), true);
      assert.equal(fake.files.get(filePath)?.mode, DEBUG_LOG_FILE_MODE);
      assert.equal(
        fake.calls.filter((call) => call === chmodCall).length,
        2,
        `Expected 0o600 to be re-enforced on the replacement file, got: ${JSON.stringify(fake.calls)}`,
      );
    });

    it("still rotates when a peer process merely appends between the two size reads", async () => {
      const fake = new FakeFs();
      const logger = makeLogger(fake);
      const filePath = join("/logs", DEBUG_LOG_FILE_NAME);
      const rotatedPath = join("/logs", DEBUG_LOG_ROTATED_FILE_NAME);
      fake.files.set(filePath, { content: "x".repeat(DEBUG_LOG_MAX_BYTES), mode: DEBUG_LOG_FILE_MODE });
      fake.after = (call) => {
        if (call !== `stat:${filePath}`) return;
        fake.after = undefined;
        const current = fake.files.get(filePath);
        assert.ok(current);
        current.content += "peer appended\n";
      };

      const errors = captureLoggerFailure();
      try {
        logger.write({ level: "info", event: "server.state", message: "after peer append" });
        await logger.flush();
      } finally {
        errors.restore();
      }

      assert.deepEqual(errors.messages, []);
      assert.ok(
        fake.files.get(rotatedPath)?.content.endsWith("peer appended\n"),
        "The oversized log (including the peer's append) must be rotated to the backup",
      );
      assert.ok(fake.files.get(filePath)?.content.includes("after peer append"));
      assert.ok(!fake.files.get(filePath)?.content.includes("peer appended"));
    });

    it("still appends without rotating or reporting a failure when stat fails with a non-ENOENT error", async () => {
      const fake = new FakeFs();
      const logger = makeLogger(fake);
      const filePath = join("/logs", DEBUG_LOG_FILE_NAME);
      fake.files.set(filePath, { content: "x".repeat(DEBUG_LOG_MAX_BYTES), mode: DEBUG_LOG_FILE_MODE });

      let statCalls = 0;
      fake.before = (call) => {
        if (call !== `stat:${filePath}`) return;
        statCalls++;
        // Write 1 fails on the first stat; Write 2 succeeds on the first stat
        // and fails on the pre-rename re-read stat.
        if (statCalls === 1 || statCalls === 3) {
          throw errnoError("EACCES");
        }
      };

      const errors = captureLoggerFailure();
      try {
        logger.write({ level: "info", event: "server.state", message: "first stat failed" });
        await logger.flush();
        logger.write({ level: "info", event: "server.state", message: "second stat failed" });
        await logger.flush();
      } finally {
        errors.restore();
      }

      assert.deepEqual(errors.messages, []);
      assert.ok(!fake.calls.some((call) => call.startsWith("rename:")));
      assert.ok(fake.files.get(filePath)?.content.includes("first stat failed"));
      assert.ok(fake.files.get(filePath)?.content.includes("second stat failed"));
    });

    it("never throws when the filesystem fails", async () => {
      const failing: DebugLogFs = {
        mkdir: async () => {
          throw new Error("EACCES");
        },
        appendFile: async () => {
          throw new Error("EACCES");
        },
        stat: async () => ({ size: 0 }),
        rename: async () => {},
        chmod: async () => {},
      };
      const logger = new DebugLog("/logs", { fs: failing, now: () => new Date(0) });
      const errors = captureLoggerFailure();
      try {
        logger.write({ level: "info", event: "server.state", message: "x" });
        await logger.flush();
        logger.write({ level: "info", event: "server.state", message: "y" });
        await logger.flush();

        // The failure is reported once, and never more than once.
        assert.equal(errors.messages.length, 1);
        assert.ok(errors.messages[0]?.includes("Debug log write failed"));
      } finally {
        errors.restore();
      }
    });
  });

  describe("reportDiagnostic", () => {
    it("writes to the log file when a debug log is installed", async () => {
      const fake = new FakeFs();
      const logger = makeLogger(fake);
      setDebugLog(logger);
      setDiagnosticUi({ notify: () => {} }, true);
      const errors: string[] = [];
      const original = console.error;
      console.error = (...args: unknown[]) => {
        errors.push(args.map(String).join(" "));
      };
      try {
        reportDiagnostic({
          level: "warn",
          event: "server.state",
          server: "github",
          message: "state changed",
          fields: { from: "starting", to: "ready" },
        });
        await logger.flush();
      } finally {
        console.error = original;
        setDebugLog(null);
        setDiagnosticUi(null, false);
      }

      assert.deepEqual(errors, []);
      const file = fake.files.get(join("/logs", DEBUG_LOG_FILE_NAME));
      assert.ok(file);
      const entry = JSON.parse(file.content) as { level: string; event: string; server: string };
      assert.equal(entry.level, "warn");
      assert.equal(entry.event, "server.state");
      assert.equal(entry.server, "github");
    });

    it("still reports to stderr in headless runs, even with a log installed", async () => {
      const fake = new FakeFs();
      const logger = makeLogger(fake);
      setDebugLog(logger);
      setDiagnosticUi(null, false);
      const errors: string[] = [];
      const original = console.error;
      console.error = (...args: unknown[]) => {
        errors.push(args.map(String).join(" "));
      };
      try {
        reportDiagnostic({ level: "error", event: "config.error", message: "Config error" });
        await logger.flush();
      } finally {
        console.error = original;
        setDebugLog(null);
      }

      assert.deepEqual(errors, ["[pi-mcp] Config error"]);
      const file = fake.files.get(join("/logs", DEBUG_LOG_FILE_NAME));
      assert.ok(file);
      assert.ok(file.content.includes("Config error"));
    });

    it("drops the event while a UI is active and notifies only user-actionable ones", () => {
      const errors: string[] = [];
      const notifications: Array<{ message: string; level: string }> = [];
      const original = console.error;
      console.error = (...args: unknown[]) => {
        errors.push(args.map(String).join(" "));
      };
      try {
        setDiagnosticUi(
          {
            notify: (message, level) => {
              notifications.push({ message, level });
            },
          },
          true,
        );
        reportDiagnostic({ level: "info", event: "server.stderr", message: "child noise" });
        reportDiagnostic({
          level: "error",
          event: "server.tools_refresh_failed",
          message: "Failed to refresh tools",
          notify: true,
        });
      } finally {
        console.error = original;
        setDiagnosticUi(null, false);
      }

      assert.deepEqual(errors, [], "Nothing may be written to stderr while a UI is active");
      assert.equal(notifications.length, 1);
      assert.equal(notifications[0]?.message, "pi-mcp: Failed to refresh tools");
      assert.equal(notifications[0]?.level, "error");
    });

    it("falls back to stderr when no UI is available", () => {
      const errors: string[] = [];
      const original = console.error;
      console.error = (...args: unknown[]) => {
        errors.push(args.map(String).join(" "));
      };
      try {
        setDiagnosticUi(null, false);
        reportDiagnostic({ level: "error", event: "config.error", message: "Config error: bad json" });
      } finally {
        console.error = original;
      }
      assert.deepEqual(errors, ["[pi-mcp] Config error: bad json"]);
    });

    it("keeps info-level telemetry off stderr in headless runs", () => {
      const errors: string[] = [];
      const original = console.error;
      console.error = (...args: unknown[]) => {
        errors.push(args.map(String).join(" "));
      };
      try {
        setDiagnosticUi(null, false);
        reportDiagnostic({
          level: "info",
          event: "server.state",
          server: "github",
          message: "Server github state starting -> ready",
        });
        reportDiagnostic({ level: "info", event: "session.started", message: "pi-mcp session started" });
      } finally {
        console.error = original;
      }
      assert.deepEqual(errors, [], "info-level telemetry must stay off headless stderr");
    });

    it("still writes info events flagged stderr to headless stderr (child-server output)", () => {
      const errors: string[] = [];
      const original = console.error;
      console.error = (...args: unknown[]) => {
        errors.push(args.map(String).join(" "));
      };
      try {
        setDiagnosticUi(null, false);
        reportDiagnostic({
          level: "info",
          event: "server.stderr",
          server: "github",
          message: "boot finished",
          stderr: true,
        });
      } finally {
        console.error = original;
      }
      assert.deepEqual(errors, ["[pi-mcp] boot finished"]);
    });

    it("keeps info telemetry off stderr in headless runs even when a log is installed", async () => {
      const fake = new FakeFs();
      const logger = makeLogger(fake);
      setDebugLog(logger);
      setDiagnosticUi(null, false);
      const errors: string[] = [];
      const original = console.error;
      console.error = (...args: unknown[]) => {
        errors.push(args.map(String).join(" "));
      };
      try {
        reportDiagnostic({
          level: "info",
          event: "server.state",
          server: "github",
          message: "Server github state starting -> ready",
        });
        await logger.flush();
      } finally {
        console.error = original;
        setDebugLog(null);
      }

      assert.deepEqual(errors, []);
      const file = fake.files.get(join("/logs", DEBUG_LOG_FILE_NAME));
      assert.ok(file, "The event must still reach the log file");
      assert.ok(file.content.includes("starting -> ready"));
    });
  });

  describe("writeHeadlessCommandOutput", () => {
    it("preserves multi-line output beyond 500 characters on stderr when no UI is active", () => {
      const errors: string[] = [];
      const original = console.error;
      console.error = (...args: unknown[]) => {
        errors.push(args.map(String).join(" "));
      };
      const longLine = "a".repeat(600);
      const multiLine = `MCP: 1/1 servers ready\n  ✓ alpha (ready)\n${longLine}`;
      try {
        setDiagnosticUi(null, false);
        writeHeadlessCommandOutput(multiLine);
      } finally {
        console.error = original;
      }
      assert.deepEqual(errors, [multiLine]);
    });

    it("suppresses stderr writes while a UI is active", () => {
      const errors: string[] = [];
      const original = console.error;
      console.error = (...args: unknown[]) => {
        errors.push(args.map(String).join(" "));
      };
      try {
        setDiagnosticUi({ notify: () => {} }, true);
        writeHeadlessCommandOutput("MCP: 0/0 servers ready");
      } finally {
        console.error = original;
        setDiagnosticUi(null, false);
      }
      assert.deepEqual(errors, []);
    });

    it("strips ANSI/OSC escape sequences per line without collapsing newlines", () => {
      const errors: string[] = [];
      const original = console.error;
      console.error = (...args: unknown[]) => {
        errors.push(args.map(String).join(" "));
      };
      try {
        setDiagnosticUi(null, false);
        writeHeadlessCommandOutput("header \x1b[31mred\x1b[0m\r\n  row \x1b]0;title\x07ok");
      } finally {
        console.error = original;
      }
      assert.deepEqual(errors, ["header red\n  row ok"]);
    });
  });

  describe("extension integration", () => {
    interface DebugLogSession {
      mockExt: ReturnType<typeof createMockExtension>;
      ctx: ReturnType<typeof createMockContext>;
      agentDir: string;
    }

    /**
     * Boots the real extension with `PI_MCP_DEBUG` and `PI_CODING_AGENT_DIR`
     * pointed at a temp agent dir, runs `body` between session_start and
     * session_shutdown, and always restores the environment.
     */
    async function withDebugLogSession(
      options: { debug: boolean; prefix: string },
      body: (session: DebugLogSession) => Promise<void>,
    ): Promise<void> {
      const dir = await mkdtemp(join(tmpdir(), options.prefix));
      const agentDir = join(dir, "agent");
      const previousDebug = process.env.PI_MCP_DEBUG;
      const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
      if (options.debug) process.env.PI_MCP_DEBUG = "1";
      else delete process.env.PI_MCP_DEBUG;
      process.env.PI_CODING_AGENT_DIR = agentDir;
      try {
        const { default: extension } = await import("../src/index.js");
        const mockExt = createMockExtension();
        const ctx = createMockContext({ cwd: dir, hasUI: false });
        await extension(mockExt.api, { bootstrapCwd: dir, globalConfigPath: join(dir, "mcp.json") });
        await mockExt.events.get("session_start")({}, ctx);
        try {
          await body({ mockExt, ctx, agentDir });
        } finally {
          await mockExt.events.get("session_shutdown")?.({}, ctx);
        }
      } finally {
        setDebugLog(null);
        if (previousDebug === undefined) delete process.env.PI_MCP_DEBUG;
        else process.env.PI_MCP_DEBUG = previousDebug;
        if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
        else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
        await rm(dir, { recursive: true, force: true });
      }
    }

    it("creates <agentDir>/logs/pi-mcp.log when PI_MCP_DEBUG=1", async () => {
      await withDebugLogSession({ debug: true, prefix: "pi-mcp-debug-log-" }, async ({ agentDir }) => {
        const logger = getDebugLog();
        assert.ok(logger, "Expected a debug log to be installed");
        await logger.flush();

        const logPath = join(agentDir, "logs", DEBUG_LOG_FILE_NAME);
        const contents = await readFile(logPath, "utf-8");
        const entries = contents
          .split("\n")
          .filter(Boolean)
          .map((line) => JSON.parse(line) as { event: string });
        assert.ok(
          entries.some((entry) => entry.event === "session.started"),
          `Expected a session.started entry, got: ${JSON.stringify(entries)}`,
        );
      });
    });

    it("writes the log file 0o600 inside a 0o700 directory", { skip: process.platform === "win32" && "WHY: file modes are POSIX-only by design; Windows fs.stat reports 0o666" }, async () => {
      await withDebugLogSession({ debug: true, prefix: "pi-mcp-debug-log-mode-" }, async ({ agentDir }) => {
        const logger = getDebugLog();
        assert.ok(logger, "Expected a debug log to be installed");
        await logger.flush();

        const logStat = await stat(join(agentDir, "logs", DEBUG_LOG_FILE_NAME));
        assert.equal(logStat.mode & 0o777, DEBUG_LOG_FILE_MODE);
        const dirStat = await stat(join(agentDir, "logs"));
        assert.equal(dirStat.mode & 0o777, DEBUG_LOG_DIR_MODE);
      });
    });

    it("creates no log file when PI_MCP_DEBUG is not set", async () => {
      await withDebugLogSession({ debug: false, prefix: "pi-mcp-no-debug-log-" }, async ({ agentDir }) => {
        assert.equal(getDebugLog(), null);
        await assert.rejects(() => stat(join(agentDir, "logs", DEBUG_LOG_FILE_NAME)), {
          code: "ENOENT",
        });
      });
    });

    it("never writes a secret to the log file, even when a caller passes one by mistake", async () => {
      await withDebugLogSession({ debug: true, prefix: "pi-mcp-debug-secret-" }, async ({ agentDir }) => {
        const logger = getDebugLog();
        assert.ok(logger);
        const secret = "s3cr3t-value";
        logger.write({
          level: "error",
          event: "oauth.refresh",
          server: "github",
          message: `token refresh failed access_token=${secret}`,
          fields: {
            kind: "auth",
            outcome: "rotated",
            peerReloaded: true,
            access_token: secret,
            client_secret: secret,
          },
        });
        await logger.flush();

        const contents = await readFile(
          join(agentDir, "logs", DEBUG_LOG_FILE_NAME),
          "utf-8",
        );
        assert.ok(!contents.includes(secret), `Secret leaked into the log: ${contents}`);
        assert.ok(contents.includes("[REDACTED]"));
        assert.ok(contents.includes('"peerReloaded":true'));
      });
    });
  });
});
