/**
 * Consent-first setup for Pi's `builtin:mcp`: settings I/O, the one-time prompt, and the actions
 * behind `/mcp:builtin`. Policy lives in `src/builtin-mcp.ts`.
 */

import { existsSync } from "node:fs";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { z } from "zod";
import { hasBuiltinMcpPreference, patchBuiltinMcp, type BuiltinMcpAction } from "./builtin-mcp.js";
import { reportDiagnostic } from "./debug-log.js";
import { McpError } from "./errors.js";
import { formatErrorMessage } from "./startup-auth.js";

export const disableBuiltinOption = "Disable Pi's built-in MCP (recommended: silences the startup warning)";
export const keepBuiltinOption = "Keep as-is (don't ask again)";
const disabledMessage =
  "pi-mcp: Pi's built-in MCP is disabled in settings.json. Run /reload to apply. To restore it, run /mcp:builtin enable.";
const DISMISSED_MARKER = "pi-mcp-builtin-prompt-dismissed";
const globalSettingsSchema = z.looseObject({ extensions: z.array(z.string()).default([]) });

function sameStringArray(a: readonly string[], b: readonly string[]): boolean {
  return a.length === b.length && a.every((value, index) => value === b[index]);
}

export interface BuiltinMcpSetupDeps {
  readExtensions: () => Promise<string[]>;
  /** Resolves to whether the patch changed anything. */
  updateExtensions: (patch: (current: string[]) => string[]) => Promise<boolean>;
  isDismissed: () => boolean;
  dismiss: () => Promise<void>;
  isInstalledGlobally: () => boolean;
}

async function openSettings(dir: string) {
  const { SettingsManager } = await import("@earendil-works/pi-coding-agent");
  // WHY: projectTrusted: false keeps a repository's .pi/settings.json out of a global decision.
  const settings = SettingsManager.create(dir, dir, { projectTrusted: false });
  const fail = (reason: string): never => {
    throw new McpError(`${join(dir, "settings.json")}: ${reason}`, "settings.json", "config");
  };
  const assertNoErrors = (): void => {
    // WHY: SettingsManager collects load and write errors instead of throwing, and save() is a
    // silent no-op after a failed load. Unchecked, a malformed file would read as "disabled".
    const [failure] = settings.drainErrors();
    if (failure) fail(failure.error.message);
  };
  assertNoErrors();
  // WHY: Pi parses the JSON without checking its shape, and would rewrite an array as an object.
  const parsed = globalSettingsSchema.safeParse(settings.getGlobalSettings());
  const extensions = parsed.success ? parsed.data.extensions : fail(z.prettifyError(parsed.error));
  return { settings, extensions, assertNoErrors };
}

export function createBuiltinMcpSetupDeps(
  dir: string,
  isInstalledGlobally: () => boolean,
): BuiltinMcpSetupDeps {
  const marker = join(dir, DISMISSED_MARKER);
  return {
    isInstalledGlobally,
    readExtensions: async () => (await openSettings(dir)).extensions,
    async updateExtensions(patch) {
      // WHY: Pi replaces the whole array on save, so patch a fresh read, not one from before a dialog.
      const { settings, extensions, assertNoErrors } = await openSettings(dir);
      const next = patch(extensions);
      const changed = !sameStringArray(next, extensions);
      if (changed) settings.setExtensionPaths(next);
      await settings.flush();
      assertNoErrors();
      return changed;
    },
    isDismissed: () => existsSync(marker),
    dismiss: async () => {
      await mkdir(dir, { recursive: true });
      await writeFile(marker, "");
    },
  };
}

export class BuiltinMcpSetup {
  private session: AbortController | undefined;

  constructor(private readonly deps: BuiltinMcpSetupDeps) {}

  beginSession(): AbortSignal {
    this.endSession();
    this.session = new AbortController();
    return this.session.signal;
  }

  endSession(): void {
    this.session?.abort();
    this.session = undefined;
  }

  /** Whether the user has neither stated a preference nor dismissed the question. */
  async isPending(): Promise<boolean> {
    if (!this.deps.isInstalledGlobally()) return false;
    if (hasBuiltinMcpPreference(await this.deps.readExtensions())) return false;
    return !this.deps.isDismissed();
  }

  async apply(action: BuiltinMcpAction): Promise<string> {
    await this.deps.updateExtensions((current) => patchBuiltinMcp(current, action));
    return action === "disable"
      ? disabledMessage
      : "pi-mcp: Pi's built-in MCP is enabled in settings.json. It loads once pi-mcp-extension is removed.";
  }

  private async applyChoice(
    choice: string | undefined,
    ctx: ExtensionContext,
    signal: AbortSignal,
  ): Promise<void> {
    if (choice === disableBuiltinOption) {
      // WHY: The dialog can stay open for hours; a preference written meanwhile wins over it.
      const changed = await this.deps.updateExtensions((current) =>
        hasBuiltinMcpPreference(current) ? current : patchBuiltinMcp(current, "disable"),
      );
      if (changed && !signal.aborted) ctx.ui.notify(disabledMessage, "info");
    } else if (choice === keepBuiltinOption) {
      await this.deps.dismiss();
    }
  }

  /** Ask once per launch; closing the dialog changes nothing. */
  async offer(ctx: ExtensionContext, signal: AbortSignal): Promise<void> {
    // WHY: Pi's ctx throws once its session is replaced, so look at the signal first.
    if (signal.aborted || !ctx.hasUI) return;
    try {
      if (!(await this.isPending()) || signal.aborted) return;
      const choice = await selectBuiltinChoice(ctx, signal);
      if (!signal.aborted) await this.applyChoice(choice, ctx, signal);
    } catch (err) {
      const message = `Could not set up Pi's built-in MCP: ${formatErrorMessage(err)}`;
      reportDiagnostic({ level: "warn", event: "builtin_mcp.setup_failed", message });
      if (!signal.aborted) ctx.ui.notify(`pi-mcp: ${message}`, "warning");
    }
  }
}

function selectBuiltinChoice(ctx: ExtensionContext, signal: AbortSignal): Promise<string | undefined> {
  return new Promise<string | undefined>((resolve, reject) => {
    if (signal.aborted) {
      resolve(undefined);
      return;
    }
    const onAbort = () => resolve(undefined);
    signal.addEventListener("abort", onAbort, { once: true });
    ctx.ui
      .select(
        "Pi's built-in MCP is replaced by pi-mcp-extension, and Pi warns about it on every launch.",
        [disableBuiltinOption, keepBuiltinOption],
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
