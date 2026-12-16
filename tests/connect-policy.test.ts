/**
 * Unit tests for the pure `client.onerror` classifier in src/connect-policy.ts.
 *
 * This is the routing decision that keeps a healthy SSE / Streamable HTTP session from being
 * torn down over protocol noise, so every branch of the policy gets one assertion.
 */

import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  classifyClientError,
  classifyConnectFailure,
  formatClientErrorMessage,
  formatStdoutParseErrorMessage,
  isNonRetryableStdioSpawnError,
  isStdoutParseError,
  MAX_STDIO_STDOUT_PARSE_ERRORS,
  planStdioStdoutParseError,
} from "../src/connect-policy.js";

describe("classifyClientError — benign JSON-RPC noise", () => {
  const benignMessages = [
    "unknown message ID: 42",
    "Received a response for an unknown message ID: 7",
    "notifications/progress: unknown token",
    "Invalid message: unknown token abc",
  ];

  for (const message of benignMessages) {
    it(`ignores "${message}" on every transport`, () => {
      for (const transport of ["sse", "streamable-http", "stdio"] as const) {
        assert.deepEqual(classifyClientError(transport, new Error(message)), { kind: "ignore" });
      }
    });
  }

  it("keeps an info-level diagnostic for a throwing notification handler", () => {
    assert.deepEqual(
      classifyClientError("sse", new Error("Uncaught error in notification handler: total must be a number")),
      { kind: "ignore", diagnostic: "server.notification_error" },
    );
  });

  it("classifies a plain JSON-RPC race without the notification diagnostic", () => {
    const action = classifyClientError("streamable-http", new Error("unknown message ID: 12"));
    assert.equal(action.kind, "ignore");
    assert.equal("diagnostic" in action ? action.diagnostic : undefined, undefined);
  });
});

describe("classifyClientError — sse", () => {
  it("recovers from a dropped SSE stream", () => {
    assert.deepEqual(classifyClientError("sse", new Error("SSE stream disconnected")), {
      kind: "recover",
      event: "server.stream_error",
      transport: "sse",
      reason: "SSE stream error, reconnecting",
    });
  });

  it("classifies an SSE OAuth 403 insufficient_scope as an auth error", async () => {
    const { UnauthorizedError } = await import("@modelcontextprotocol/sdk/client/auth.js");
    assert.deepEqual(
      classifyClientError("sse", new UnauthorizedError("HTTP 403 insufficient_scope")),
      {
        kind: "recover",
        event: "server.auth_error",
        transport: "sse",
        reason: "SSE auth error, recovering",
      },
    );
  });
});

describe("classifyClientError — streamable-http", () => {
  it("recovers an OAuth 401 as an auth error", () => {
    const err = Object.assign(new Error("Streamable HTTP error"), { code: 401 });
    assert.deepEqual(classifyClientError("streamable-http", err), {
      kind: "recover",
      event: "server.auth_error",
      transport: "streamable-http",
      reason: "HTTP auth error, recovering",
    });
  });

  it("recovers a 403 insufficient_scope as an auth error", () => {
    const err = Object.assign(
      new Error("Streamable HTTP error: Server returned 403 after trying upscoping"),
      { code: 403 },
    );
    assert.deepEqual(classifyClientError("streamable-http", err), {
      kind: "recover",
      event: "server.auth_error",
      transport: "streamable-http",
      reason: "HTTP auth error, recovering",
    });
  });

  it("ignores the POST-only SSE probe answering with a non-405 status", () => {
    const action = classifyClientError(
      "streamable-http",
      new Error("Failed to open SSE stream: Not Found"),
    );
    assert.deepEqual(action, { kind: "ignore" });
  });

  it("recovers a genuine stream drop on an established stream", () => {
    assert.deepEqual(
      classifyClientError("streamable-http", new Error("Maximum reconnection attempts (0) exceeded.")),
      {
        kind: "recover",
        event: "server.stream_error",
        transport: "streamable-http",
        reason: "HTTP stream error, reconnecting",
      },
    );
  });

  it("still treats the SSE probe as ignorable when the probe text is wrapped", () => {
    const action = classifyClientError(
      "streamable-http",
      Object.assign(new Error("Failed to open SSE stream: 400 Bad Request"), { status: 400 }),
    );
    assert.deepEqual(action, { kind: "ignore" });
  });
});

describe("classifyClientError — stdio and odd payloads", () => {
  it("ignores stdio transport errors (a dead child is reported through onclose)", () => {
    assert.deepEqual(classifyClientError("stdio", new Error("write EPIPE")), { kind: "ignore" });
  });

  it("reads a plain-object rejection as String(...), like the pre-extraction branch", () => {
    assert.deepEqual(classifyClientError("sse", { code: -32000, message: "stream closed" }), {
      kind: "recover",
      event: "server.stream_error",
      transport: "sse",
      reason: "SSE stream error, reconnecting",
    });
    // A benign-looking message on a non-Error payload is NOT ignored: only an Error's own
    // `message` is inspected, so a real dropped stream can never be swallowed by object text.
    assert.deepEqual(classifyClientError("sse", { message: "unknown message ID: 1" }), {
      kind: "recover",
      event: "server.stream_error",
      transport: "sse",
      reason: "SSE stream error, reconnecting",
    });
  });

  it("handles a thrown non-Error value", () => {
    assert.deepEqual(classifyClientError("streamable-http", "stream closed"), {
      kind: "recover",
      event: "server.stream_error",
      transport: "streamable-http",
      reason: "HTTP stream error, reconnecting",
    });
  });
});

describe("isNonRetryableStdioSpawnError and classifyConnectFailure (#335)", () => {
  const nonRetryableCodes = ["ENOENT", "EACCES", "ENOEXEC", "ENOTDIR", "EISDIR"] as const;

  for (const code of nonRetryableCodes) {
    it(`fast-fails stdio ${code} with the unwrapped ErrnoException`, () => {
      const err = Object.assign(new Error(`spawn missing ${code}`), { code });
      assert.equal(isNonRetryableStdioSpawnError("stdio", err), true);

      const action = classifyConnectFailure({
        error: err,
        aborted: false,
        corruptStateRecovered: false,
        hasAuth: false,
        transport: "stdio",
        retryCount: 0,
        maxRetries: 5,
        serverName: "broken",
      });
      assert.deepEqual(action, { kind: "fail", error: err });
      assert.equal(action.kind === "fail" && action.error, err);
    });

    it(`does not fast-fail ${code} on streamable-http or sse`, () => {
      const err = Object.assign(new Error(`error ${code}`), { code });
      for (const transport of ["streamable-http", "sse"] as const) {
        assert.equal(isNonRetryableStdioSpawnError(transport, err), false);
        assert.deepEqual(
          classifyConnectFailure({
            error: err,
            aborted: false,
            corruptStateRecovered: false,
            hasAuth: false,
            transport,
            retryCount: 0,
            maxRetries: 1,
            serverName: "remote",
          }),
          { kind: "retry", delayMs: 1000 },
        );
      }
    });
  }

  it("keeps transient stdio errors and HTTP 404 retryable", () => {
    for (const code of ["EPIPE", "ECONNRESET", "EAGAIN"]) {
      const err = Object.assign(new Error(`spawn ${code}`), { code });
      assert.equal(isNonRetryableStdioSpawnError("stdio", err), false);
      assert.deepEqual(
        classifyConnectFailure({
          error: err,
          aborted: false,
          corruptStateRecovered: false,
          hasAuth: false,
          transport: "stdio",
          retryCount: 0,
          maxRetries: 1,
        }),
        { kind: "retry", delayMs: 1000 },
      );
    }

    for (const transport of ["streamable-http", "sse"] as const) {
      const http404 = Object.assign(new Error("HTTP 404 Not Found"), { status: 404 });
      assert.deepEqual(
        classifyConnectFailure({
          error: http404,
          aborted: false,
          corruptStateRecovered: false,
          hasAuth: false,
          transport,
          retryCount: 0,
          maxRetries: 1,
        }),
        { kind: "retry", delayMs: 1000 },
      );
    }
  });

  it("keeps aborted cancellation ahead of stdio spawn errors and handles non-Error objects", () => {
    const enoent = Object.assign(new Error("spawn missing ENOENT"), { code: "ENOENT" });
    assert.deepEqual(
      classifyConnectFailure({
        error: enoent,
        aborted: true,
        corruptStateRecovered: false,
        hasAuth: false,
        transport: "stdio",
        retryCount: 0,
        maxRetries: 5,
      }),
      { kind: "cancelled" },
    );

    assert.equal(isNonRetryableStdioSpawnError("stdio", null), false);
    assert.equal(isNonRetryableStdioSpawnError("stdio", "ENOENT"), false);
    assert.equal(isNonRetryableStdioSpawnError("stdio", { code: "ENOENT" }), true);

    const plainAction = classifyConnectFailure({
      error: { code: "ENOENT", message: "missing" },
      aborted: false,
      corruptStateRecovered: false,
      hasAuth: false,
      transport: "stdio",
      retryCount: 0,
      maxRetries: 5,
    });
    assert.equal(plainAction.kind, "fail");
    assert.ok(plainAction.kind === "fail" && plainAction.error instanceof Error);
  });
});

describe("stdio stdout parse-error policy helpers (#349)", () => {
  it("detects SyntaxError and ZodError via isStdoutParseError and rejects non-parse values", async () => {
    const { deserializeMessage } = await import("@modelcontextprotocol/sdk/shared/stdio.js");
    let sdkZodError: unknown;
    try {
      deserializeMessage('{"hello":"world"}');
    } catch (err) {
      sdkZodError = err;
    }

    assert.equal(isStdoutParseError(new SyntaxError("Unexpected token")), true);
    assert.equal(isStdoutParseError(sdkZodError), true);
    assert.equal(isStdoutParseError(Object.assign(new Error("bad frame"), { name: "ZodError" })), true);

    assert.equal(isStdoutParseError(new Error("write EPIPE")), false);
    assert.equal(isStdoutParseError(Object.assign(new Error("spawn ENOENT"), { code: "ENOENT" })), false);
    assert.equal(isStdoutParseError(new Error("unknown message ID: 4")), false);
    assert.equal(isStdoutParseError("SyntaxError"), false);
    assert.equal(isStdoutParseError(null), false);
    assert.equal(isStdoutParseError(undefined), false);
    assert.equal(isStdoutParseError({ name: "ZodError", message: "fake" }), false);
  });

  it("summarizes ZodError concisely and sanitizes SyntaxError messages", async () => {
    const { deserializeMessage } = await import("@modelcontextprotocol/sdk/shared/stdio.js");
    let sdkZodError!: Error;
    try {
      deserializeMessage('{"hello":"world"}');
    } catch (err) {
      sdkZodError = err as Error;
    }

    const sdkSummary = formatStdoutParseErrorMessage(sdkZodError);
    assert.equal(sdkSummary, "Invalid JSON-RPC message (valid JSON, not a JSON-RPC 2.0 frame)");
    assert.ok(!sdkSummary.includes('"invalid_union"'));

    const withPath = Object.assign(new Error("[]"), {
      name: "ZodError",
      issues: [{ code: "invalid_type", path: ["jsonrpc"], message: 'Expected "2.0"' }],
    });
    assert.equal(
      formatStdoutParseErrorMessage(withPath),
      'Invalid JSON-RPC message (jsonrpc: Expected "2.0")',
    );

    const withoutPath = Object.assign(new Error("[]"), {
      name: "ZodError",
      issues: [{ code: "custom", path: [], message: "\x1b[31mMissing method\x1b[0m" }],
    });
    assert.equal(formatStdoutParseErrorMessage(withoutPath), "Invalid JSON-RPC message (Missing method)");

    const emptyIssues = Object.assign(new Error("[]"), { name: "ZodError", issues: [] });
    assert.equal(
      formatStdoutParseErrorMessage(emptyIssues),
      "Invalid JSON-RPC message (valid JSON, not a JSON-RPC 2.0 frame)",
    );

    const nullIssue = Object.assign(new Error("[]"), { name: "ZodError", issues: [null] });
    assert.equal(
      formatStdoutParseErrorMessage(nullIssue),
      "Invalid JSON-RPC message (valid JSON, not a JSON-RPC 2.0 frame)",
    );

    const ansiOnlyIssue = Object.assign(new Error("[]"), {
      name: "ZodError",
      issues: [{ code: "custom", path: ["jsonrpc"], message: "\x1b[31m\x1b[0m" }],
    });
    assert.equal(
      formatStdoutParseErrorMessage(ansiOnlyIssue),
      "Invalid JSON-RPC message (valid JSON, not a JSON-RPC 2.0 frame)",
    );

    const noIssuesJsonArray = Object.assign(new Error("[\n  {}\n]"), { name: "ZodError" });
    assert.equal(
      formatStdoutParseErrorMessage(noIssuesJsonArray),
      "Invalid JSON-RPC message (valid JSON, not a JSON-RPC 2.0 frame)",
    );

    const noIssuesAnsiOnly = Object.assign(new Error("\x1b[31m\x1b[0m"), { name: "ZodError" });
    assert.equal(
      formatStdoutParseErrorMessage(noIssuesAnsiOnly),
      "Invalid JSON-RPC message (valid JSON, not a JSON-RPC 2.0 frame)",
    );

    const noIssuesText = Object.assign(new Error("custom validation failure"), { name: "ZodError" });
    assert.equal(
      formatStdoutParseErrorMessage(noIssuesText),
      "Invalid JSON-RPC message (custom validation failure)",
    );

    assert.equal(
      formatStdoutParseErrorMessage(new SyntaxError("Unexpected token \x1b[31mX\x1b[0m\u009b2J")),
      "Unexpected token X",
    );
    assert.equal(formatStdoutParseErrorMessage(new SyntaxError("   ")), "Malformed JSON");
    assert.equal(formatStdoutParseErrorMessage(new SyntaxError("\x1b[31m\x1b[0m")), "Malformed JSON");

    assert.equal(formatClientErrorMessage(new Error("\x1b[31mboom\x1b[0m")), "boom");
    assert.equal(formatClientErrorMessage("plain \u009b2J text"), "plain  text");
  });

  it("short-circuits past-cap errors, non-stdio transports, stale clients, non-parse errors, and notification errors before reading error.message", () => {
    let messageReads = 0;
    const hostileError = new SyntaxError("initial");
    Object.defineProperty(hostileError, "message", {
      get() {
        messageReads++;
        return "unexpected read";
      },
    });

    assert.equal(
      planStdioStdoutParseError({
        serverName: "noisy",
        transport: "stdio",
        error: hostileError,
        recordedCount: 3,
        maxErrors: 2,
      }),
      null,
    );

    for (const transport of ["sse", "streamable-http"] as const) {
      assert.equal(
        planStdioStdoutParseError({
          serverName: "remote",
          transport,
          error: hostileError,
          recordedCount: 0,
        }),
        null,
      );
    }

    assert.equal(
      planStdioStdoutParseError({
        serverName: "srv",
        transport: "stdio",
        error: hostileError,
        recordedCount: 0,
        aborted: true,
      }),
      null,
    );
    assert.equal(
      planStdioStdoutParseError({
        serverName: "srv",
        transport: "stdio",
        error: hostileError,
        recordedCount: 0,
        isCurrentClient: false,
      }),
      null,
    );
    assert.equal(messageReads, 0, "short-circuit must not read error.message on skipped paths");

    assert.equal(
      planStdioStdoutParseError({
        serverName: "srv",
        transport: "stdio",
        error: new Error("write EPIPE"),
        recordedCount: 0,
      }),
      null,
    );
    assert.equal(
      planStdioStdoutParseError({
        serverName: "srv",
        transport: "stdio",
        error: "not-an-error",
        recordedCount: 0,
      }),
      null,
    );
    assert.equal(
      planStdioStdoutParseError({
        serverName: "srv",
        transport: "stdio",
        error: new SyntaxError("Uncaught error in notification handler: bad params"),
        recordedCount: 0,
      }),
      null,
    );
  });

  it("does not drop a stdout SyntaxError whose quoted stdout text contains protocol-noise phrases like 'unknown token'", () => {
    const plan = planStdioStdoutParseError({
      serverName: "srv",
      transport: "stdio",
      error: new SyntaxError('Unexpected token \'E\', "Error: unknown token in config" is not valid JSON'),
      recordedCount: undefined,
    });
    assert.ok(plan !== null);
    assert.equal(plan.nextCount, 1);
    assert.equal(plan.suppressed, false);
    assert.match(plan.stderrLine, /^\[stdout\] Non-JSON-RPC output: Unexpected token/);
    assert.deepEqual(plan.fields, { transport: "stdio" });
  });

  it("enforces the per-connection cap with a single suppression line", () => {
    assert.equal(MAX_STDIO_STDOUT_PARSE_ERRORS, 20);
    const err = new SyntaxError('Unexpected token \'h\', "hello" is not valid JSON');

    const beforeCap = planStdioStdoutParseError({
      serverName: "noisy",
      transport: "stdio",
      error: err,
      recordedCount: 1,
      maxErrors: 2,
    });
    assert.ok(beforeCap !== null);
    assert.equal(beforeCap.nextCount, 2);
    assert.equal(beforeCap.suppressed, false);
    assert.equal(beforeCap.stderrLine, `[stdout] Non-JSON-RPC output: ${err.message}`);

    const atCap = planStdioStdoutParseError({
      serverName: "noisy",
      transport: "stdio",
      error: err,
      recordedCount: 2,
      maxErrors: 2,
    });
    assert.ok(atCap !== null);
    assert.equal(atCap.nextCount, 3);
    assert.equal(atCap.suppressed, true);
    assert.equal(
      atCap.stderrLine,
      "[stdout] Additional non-JSON-RPC stdout output suppressed (limit 2 reached)",
    );
    assert.equal(
      atCap.diagnosticMessage,
      "Server noisy [stdout] Additional non-JSON-RPC stdout output suppressed (limit 2 reached)",
    );
    assert.deepEqual(atCap.fields, { transport: "stdio", count: 2 });

    const pastCap = planStdioStdoutParseError({
      serverName: "noisy",
      transport: "stdio",
      error: err,
      recordedCount: 3,
      maxErrors: 2,
    });
    assert.equal(pastCap, null);
  });
});

