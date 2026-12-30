import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { z } from "zod";
import type { McpExposure, RegisteredToolSummary } from "./tool-exposure.js";

/** Branch-local custom entry recording previously `direct` MCP tools and the turn's active loadout. */
export const EXPOSURE_SNAPSHOT_ENTRY = "pi-mcp:exposure-snapshot";

const exposureSnapshotSchema = z.object({
  direct: z.array(z.string()),
  active: z.array(z.string()).optional(),
});

interface ReloadCarryover {
  direct: readonly string[];
  active: readonly string[] | undefined;
}

const RELOAD_CARRYOVER_KEY = Symbol.for("pi-mcp-extension:reload-exposure-carryover");

export type RestoreApi = Pick<ExtensionAPI, "getActiveTools" | "setActiveTools"> &
  Partial<Pick<ExtensionAPI, "appendEntry">> & {
    getAllTools?: (() => readonly RegisteredToolSummary[]) | undefined;
  };

function getReloadCarryoverStore(): WeakMap<object, ReloadCarryover> {
  const host = globalThis as Record<PropertyKey, unknown>;
  const existing = host[RELOAD_CARRYOVER_KEY];
  if (existing instanceof WeakMap) {
    return existing as WeakMap<object, ReloadCarryover>;
  }
  const created = new WeakMap<object, ReloadCarryover>();
  host[RELOAD_CARRYOVER_KEY] = created;
  return created;
}

function sessionKey(ctx: ExtensionContext | undefined): object | undefined {
  const manager = ctx?.sessionManager;
  return manager !== null && typeof manager === "object" ? manager : undefined;
}

function isIndirectExposure(exposure: McpExposure | undefined): boolean {
  return exposure === "deferred" || exposure === "codemode";
}

function supportsToolExposure(pi: RestoreApi): boolean {
  // WHY: Pi < 1.3.0 has no `ToolDefinition.exposure` or deferred restore via `_pendingToolNames`,
  // so gating on exposure/discovery metadata avoids polluting older sessions with unused entries.
  const allTools = pi.getAllTools?.();
  return Boolean(allTools?.some((tool) => tool.exposure !== undefined || tool.reachesTools === true));
}

function sameStringSet(a: ReadonlySet<string>, b: ReadonlySet<string>): boolean {
  if (a.size !== b.size) return false;
  for (const item of a) {
    if (!b.has(item)) return false;
  }
  return true;
}

function sameOptionalStringSet(
  a: ReadonlySet<string> | undefined,
  b: ReadonlySet<string> | undefined,
): boolean {
  if (a === undefined || b === undefined) return a === b;
  return sameStringSet(a, b);
}

function pruneToolsInPlace(tools: string[], removed: ReadonlySet<string>): void {
  let write = 0;
  for (const name of tools) {
    if (!removed.has(name)) {
      tools[write] = name;
      write += 1;
    }
  }
  tools.length = write;
}

function findLatestSnapshot(
  ctx: ExtensionContext | undefined,
): z.infer<typeof exposureSnapshotSchema> | undefined {
  const branch = ctx?.sessionManager?.getBranch?.();
  if (!branch || branch.length === 0) return undefined;
  for (let i = branch.length - 1; i >= 0; i -= 1) {
    const item = branch[i];
    if (item?.type === "custom" && item.customType === EXPOSURE_SNAPSHOT_ENTRY) {
      // WHY: stop at the latest snapshot even if corrupt so a broken entry never resurrects an older one.
      const parsed = exposureSnapshotSchema.safeParse(item.data);
      return parsed.success ? parsed.data : undefined;
    }
  }
  return undefined;
}

/**
 * Tracks previously `direct` MCP tools across Pi 1.3.0 session restores, `/tree` navigation, and
 * `/reload` so narrowing a tool to `deferred` or `codemode` drops it without dropping tools loaded
 * through `tool_search` on sibling or lazy servers (#343).
 */
export class ToolExposureRestore {
  private direct = new Set<string>();
  private previousActive: Set<string> | undefined;
  private persistedDirect = new Set<string>();
  private persistedActive: Set<string> | undefined;
  private readonly narrowed = new Set<string>();
  private starting = false;
  private batchDepth = 0;

  constructor(
    private readonly pi: RestoreApi,
    private readonly bindings: ReadonlyMap<string, { exposure: McpExposure }>,
  ) {}

  begin(ctx: ExtensionContext, isReload = false): void {
    this.starting = true;
    this.readBranch(ctx, isReload);
  }

  readBranch(ctx: ExtensionContext, consumeReload = false): void {
    this.narrowed.clear();
    // WHY: on older branches with no snapshot we cannot distinguish a search result from a direct tool.
    const latest = findLatestSnapshot(ctx);
    this.persistedDirect = new Set(latest?.direct);
    this.persistedActive = latest?.active ? new Set(latest.active) : undefined;
    this.direct = new Set(this.persistedDirect);
    this.previousActive = this.persistedActive ? new Set(this.persistedActive) : undefined;

    const key = sessionKey(ctx);
    if (!key) return;
    const store = getReloadCarryoverStore();
    const carryover = store.get(key);
    store.delete(key);
    if (consumeReload && carryover) {
      this.direct = new Set(carryover.direct);
      this.previousActive = carryover.active ? new Set(carryover.active) : undefined;
    }
  }

  reconcileTreeBranch(ctx: ExtensionContext): void {
    this.readBranch(ctx, false);
    // WHY: `/tree` runs `AgentSession._restoreToolsFromTranscript()`, which calls `_setActiveTools`
    // directly for already-connected servers without triggering `refreshTools()`. Scan active tools
    // against live indirect bindings so narrowed tools on connected servers are dropped too.
    for (const name of this.pi.getActiveTools()) {
      if (this.direct.has(name) && isIndirectExposure(this.bindings.get(name)?.exposure)) {
        this.narrowed.add(name);
      }
    }
    this.flush();
  }

  beginBatch(): void {
    this.batchDepth += 1;
  }

  endBatch(shouldFlush = true): void {
    if (this.batchDepth > 0) this.batchDepth -= 1;
    if (shouldFlush && !this.isDeferred()) this.flush();
  }

  finish(shouldFlush = true): void {
    this.starting = false;
    if (shouldFlush && !this.isDeferred()) this.flush();
  }

  restored(name: string): void {
    if (this.direct.has(name)) this.narrowed.add(name);
  }

  flush(force = false, selectedTools?: string[]): void {
    if (this.isDeferred() || this.narrowed.size === 0) return;
    // WHY: Pi 1.3.0 clears every pending name on the first removal. Wait for sibling eager servers,
    // lazy servers, and late peer extensions unless a turn is about to start (`force = true`).
    const active = this.pi.getActiveTools();
    const activeSet = new Set(active);
    const waitingForPending =
      !this.previousActive || [...this.previousActive].some((name) => !activeSet.has(name));
    if (!force && waitingForPending) return;

    const toDrop = new Set<string>();
    for (const name of this.narrowed) {
      if (isIndirectExposure(this.bindings.get(name)?.exposure)) {
        toDrop.add(name);
      }
    }
    const next = active.filter((name) => !toDrop.has(name));
    if (next.length !== active.length) {
      this.pi.setActiveTools(next);
      // WHY: removing any active tool clears Pi's `_pendingToolNames`, so the live active set is
      // now complete for any subsequent in-process reload while the persisted snapshot stays intact.
      for (const name of toDrop) this.direct.delete(name);
      this.previousActive = new Set(next);
    }
    if (selectedTools && toDrop.size > 0 && selectedTools.some((name) => toDrop.has(name))) {
      pruneToolsInPlace(selectedTools, toDrop);
    }
    this.narrowed.clear();
  }

  save(ctx?: ExtensionContext): void {
    // Keep the old direct snapshot until every queued narrowing has been applied.
    if (this.isDeferred() || this.narrowed.size > 0) return;
    this.clearReloadCarryover(ctx);
    const appendEntry = this.pi.appendEntry;
    if (typeof appendEntry !== "function" || !supportsToolExposure(this.pi)) return;

    const directNames = this.collectDirectNames();
    const nextDirect = new Set(directNames);
    if (nextDirect.size === 0) {
      this.saveEmptyDirectSnapshot(appendEntry);
      return;
    }

    const activeNames = [...new Set(this.pi.getActiveTools())].sort();
    const nextActive = new Set(activeNames);
    const unchanged =
      sameStringSet(nextDirect, this.persistedDirect) &&
      sameOptionalStringSet(nextActive, this.persistedActive);
    this.direct = new Set(nextDirect);
    this.previousActive = new Set(nextActive);
    if (unchanged) return;

    appendEntry(EXPOSURE_SNAPSHOT_ENTRY, { direct: directNames, active: activeNames });
    this.persistedDirect = nextDirect;
    this.persistedActive = nextActive;
  }

  captureReload(ctx: ExtensionContext | undefined): void {
    const key = sessionKey(ctx);
    if (!key) return;
    // WHY: `/reload` copies active tools into `_pendingToolNames` without updating the transcript.
    // Carry live state in memory per `sessionManager` instead of overwriting the branch snapshot,
    // so repeated reloads, lazy servers, or failed connects never corrupt `pi --continue` (#343).
    const direct = new Set(this.direct);
    for (const name of this.collectDirectNames()) {
      direct.add(name);
    }
    const store = getReloadCarryoverStore();
    if (direct.size === 0 && this.persistedDirect.size === 0) {
      store.delete(key);
      return;
    }
    const currentActive = this.pi.getActiveTools();
    let active: readonly string[] | undefined;
    if (this.previousActive !== undefined) {
      active = [...new Set([...this.previousActive, ...currentActive])].sort();
    } else if (this.direct.size === 0) {
      active = [...new Set(currentActive)].sort();
    }
    store.set(key, { direct: [...direct].sort(), active });
  }

  clearReloadCarryover(ctx: ExtensionContext | undefined): void {
    const key = sessionKey(ctx);
    if (key) getReloadCarryoverStore().delete(key);
  }

  reset(): void {
    this.direct.clear();
    this.previousActive = undefined;
    this.persistedDirect.clear();
    this.persistedActive = undefined;
    this.narrowed.clear();
    this.starting = false;
    this.batchDepth = 0;
  }

  private isDeferred(): boolean {
    return this.starting || this.batchDepth > 0;
  }

  private collectDirectNames(): string[] {
    const names: string[] = [];
    for (const [name, tool] of this.bindings) {
      if (tool.exposure === "direct") names.push(name);
    }
    return names.sort();
  }

  private saveEmptyDirectSnapshot(appendEntry: NonNullable<RestoreApi["appendEntry"]>): void {
    this.direct = new Set();
    this.previousActive = undefined;
    if (this.persistedDirect.size === 0) return;
    appendEntry(EXPOSURE_SNAPSHOT_ENTRY, { direct: [] });
    this.persistedDirect = new Set();
    this.persistedActive = undefined;
  }
}
