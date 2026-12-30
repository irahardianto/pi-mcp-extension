/**
 * Startup authorization and auth-queue coordination helpers.
 *
 * Owns startup auth dialog options (startupAuthNowOption, startupAuthLaterOption),
 * abort-aware auth-queue turn waiting (waitForQueueTurn), abort-aware startup
 * authorization prompt selection (promptStartupAuth), interactive lock-contention
 * status tracking (runAuthorizationWithLockStatus), and user-facing error formatting
 * (formatErrorMessage).
 */

import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { McpError, AuthCancelledError, AuthLockError, AuthRequiredError } from "./errors.js";
import { redactSecrets } from "./secret-redaction.js";
import { sanitizeTerminalText } from "./terminal-text.js";

export interface RunAuthorizationWithLockStatusParams {
  serverName: string;
  authorize: () => Promise<void>;
  getLastError: () => Error | null | undefined;
  recordError: (error: Error) => void;
  signal: AbortSignal;
}

/**
 * Run interactive authorization while keeping `server.lastError` accurate for
 * `/mcp <name>` and `mcp_status`: record competing-process `AuthLockError`
 * failures, replace a stale `AuthLockError` with `AuthRequiredError` when a
 * subsequent uncontended retry fails for a non-lock reason (such as a pending
 * `403 insufficient_scope` step-up), and never overwrite state after cancellation.
 */
export async function runAuthorizationWithLockStatus(
  params: RunAuthorizationWithLockStatusParams,
): Promise<void> {
  const { serverName, authorize, getLastError, recordError, signal } = params;
  try {
    await authorize();
  } catch (err) {
    if (!signal.aborted) {
      if (err instanceof AuthLockError) {
        recordError(err);
      } else if (getLastError() instanceof AuthLockError) {
        recordError(new AuthRequiredError(serverName));
      }
    }
    throw err;
  }
}

export const startupAuthNowOption = "Authorize now";
export const startupAuthLaterOption = "Not now";

export function formatErrorMessage(err: unknown): string {
  const msg = err instanceof McpError ? err.userMessage : err instanceof Error ? err.message : String(err);
  return redactSecrets(sanitizeTerminalText(msg.replace(/^AuthRequiredError:\s*/, "")));
}

// WHY: Allow an aborted waiter on authQueue to wake up and reject immediately without breaking
// the sequential promise chain for subsequent non-aborted waiters.
export function waitForQueueTurn(previous: Promise<void>, signal: AbortSignal, serverName: string): Promise<void> {
  if (signal.aborted) {
    return Promise.reject(new AuthCancelledError(serverName));
  }
  return new Promise<void>((resolve, reject) => {
    const onAbort = () => {
      reject(new AuthCancelledError(serverName));
    };
    signal.addEventListener("abort", onAbort, { once: true });
    previous.then(
      () => {
        signal.removeEventListener("abort", onAbort);
        if (signal.aborted) {
          reject(new AuthCancelledError(serverName));
        } else {
          resolve();
        }
      },
      (err: unknown) => {
        signal.removeEventListener("abort", onAbort);
        reject(err);
      },
    );
  });
}

export function promptStartupAuth(
  name: string,
  ctx: ExtensionContext,
  signal: AbortSignal,
): Promise<string | undefined> {
  return new Promise<string | undefined>((resolve, reject) => {
    if (signal.aborted) {
      resolve(undefined);
      return;
    }
    const onAbort = () => resolve(undefined);
    signal.addEventListener("abort", onAbort, { once: true });
    ctx.ui
      .select(
        `${name} needs authorization`,
        [startupAuthNowOption, startupAuthLaterOption],
        { signal },
      )
      .then(
        (value) => {
          signal.removeEventListener("abort", onAbort);
          resolve(value);
        },
        (err: unknown) => {
          signal.removeEventListener("abort", onAbort);
          if (signal.aborted) resolve(undefined);
          else reject(err);
        },
      );
  });
}

/** Single-slot optional dialog controller that yields to any queued or arriving authorization. */
export class OptionalDialogSlot {
  private active: AbortController | undefined;

  abort(): void {
    this.active?.abort();
    this.active = undefined;
  }

  async runIfIdle(
    authQueue: Promise<void>,
    signal: AbortSignal,
    show: (signal: AbortSignal) => Promise<void>,
  ): Promise<void> {
    if (signal.aborted) return;
    this.abort();
    const controller = new AbortController();
    this.active = controller;
    const combined = AbortSignal.any([signal, controller.signal]);
    try {
      const busy = (await Promise.race([authQueue, Promise.resolve("busy")])) === "busy";
      if (!busy && !combined.aborted) await show(combined);
    } finally {
      if (this.active === controller) this.active = undefined;
    }
  }
}
