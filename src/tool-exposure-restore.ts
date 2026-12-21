import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { z } from "zod";
import type { McpExposure } from "./tool-exposure.js";

const ENTRY = "pi-mcp:direct-tools";
const snapshot = z.array(z.string());

type RestoreApi = Pick<ExtensionAPI, "getActiveTools" | "setActiveTools"> &
  Partial<Pick<ExtensionAPI, "appendEntry">>;

/** Pi restores names, not the distinction between direct and search-loaded tools. */
export class ToolExposureRestore {
  private direct = new Set<string>();
  private readonly narrowed = new Set<string>();
  private starting = false;

  constructor(
    private readonly pi: RestoreApi,
    private readonly bindings: ReadonlyMap<string, { exposure: McpExposure }>,
  ) {}

  begin(ctx: ExtensionContext): void {
    this.starting = true;
    this.readBranch(ctx);
  }

  readBranch(ctx: ExtensionContext): void {
    this.narrowed.clear();
    const entry = ctx?.sessionManager?.getBranch?.().slice().reverse().find(
      (item) => item.type === "custom" && item.customType === ENTRY,
    );
    // WHY: on older branches we cannot distinguish a search result from a direct tool.
    const parsed = snapshot.safeParse(entry?.type === "custom" ? entry.data : undefined);
    this.direct = new Set(parsed.data);
  }

  restored(name: string): void {
    if (this.direct.has(name)) this.narrowed.add(name);
  }

  finish(): void {
    this.starting = false;
    this.flush();
  }

  flush(): void {
    if (this.starting || this.narrowed.size === 0) return;
    // WHY: Pi 1.3.0 clears every pending name on the first removal. Wait for sibling
    // eager servers and recheck ownership/exposure in case a binding changed meanwhile.
    const active = this.pi.getActiveTools();
    const next = active.filter((name) => {
      const exposure = this.bindings.get(name)?.exposure;
      return !this.narrowed.has(name) || (exposure !== "deferred" && exposure !== "codemode");
    });
    if (next.length !== active.length) this.pi.setActiveTools(next);
    this.narrowed.clear();
  }

  save(): void {
    if (this.starting || typeof this.pi.appendEntry !== "function") return;
    const names: string[] = [];
    for (const [name, tool] of this.bindings) {
      if (tool.exposure === "direct") names.push(name);
    }
    if (names.length === this.direct.size && names.every((name) => this.direct.has(name))) return;
    this.pi.appendEntry(ENTRY, names.sort());
    this.direct = new Set(names);
  }
}
