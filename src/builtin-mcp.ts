/**
 * Pure policy for Pi's `extensions` setting and `builtin:mcp`.
 *
 * Pi skips `builtin:mcp` while this extension registers `/mcp`, but warns on every launch until
 * the user's settings exclude it. These helpers read and patch that setting only.
 */

const BUILTIN_MCP = "builtin:mcp";

export type BuiltinMcpAction = "enable" | "disable";

/** An entry that names exactly `builtin:mcp`; Pi also accepts `./` after the `+`, `-`, or `!`. */
function isBuiltinMcpEntry(entry: string): boolean {
  return entry.trim().replace(/^[+!-]/, "").replace(/^\.[\\/]/, "") === BUILTIN_MCP;
}

/** Whether the user already stated a preference, which must then be left alone. */
export function hasBuiltinMcpPreference(extensions: readonly string[]): boolean {
  // WHY: `!` entries are minimatch globs in Pi, so `!*`, `!builtin:{mcp,x}` or `!!x` can cover it.
  // Any such glob counts: a missed offer costs a warning, a wrong one questions a stated choice.
  return extensions.some((entry) => isBuiltinMcpEntry(entry) || /^!(?:!|.*[*?[{(\\])/.test(entry.trim()));
}

/** Next `extensions` value for an explicit choice; every unrelated entry keeps its place. */
export function patchBuiltinMcp(extensions: readonly string[], action: BuiltinMcpAction): string[] {
  // WHY: `pi config` writes the same explicit entries, and `+` also wins over a `!` glob.
  const sign = action === "enable" ? "+" : "-";
  return [...extensions.filter((entry) => !isBuiltinMcpEntry(entry)), `${sign}${BUILTIN_MCP}`];
}

export function parseBuiltinMcpAction(args: string): BuiltinMcpAction | undefined {
  const action = args.trim();
  return action === "enable" || action === "disable" ? action : undefined;
}
