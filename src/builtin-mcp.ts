/**
 * Pure policy for Pi's `extensions` setting and `builtin:mcp`.
 *
 * Pi skips `builtin:mcp` while this extension registers `/mcp`, but warns on every launch until
 * the user's settings exclude it. These helpers read and patch that setting only.
 */

const BUILTIN_MCP = "builtin:mcp";
const BUILTIN_MCP_ACTIONS = ["enable", "disable"] as const;
const MAX_BRACE_EXPANSIONS = 64;
const EXTGLOB_OPS = new Set(["!", "?", "+", "*", "@"]);

export type BuiltinMcpAction = (typeof BUILTIN_MCP_ACTIONS)[number];

interface DelimitedGroup {
  start: number;
  end: number;
  parts: string[];
}

interface DelimiterSpec {
  open: string;
  close: string;
  sep: string;
}

interface SegmentMatcher {
  pattern: string;
  target: string;
  stride: number;
  memo: Int8Array;
}

const BRACE_SPEC: DelimiterSpec = { open: "{", close: "}", sep: "," };
const PAREN_SPEC: DelimiterSpec = { open: "(", close: ")", sep: "|" };

/** An entry that names exactly `builtin:mcp`; Pi also accepts `./` after `+` or `-`. */
function isBuiltinMcpEntry(entry: string): boolean {
  return /^(?:!|[+-](?:\.[\\/])?)?builtin:mcp$/.test(entry.trim());
}

function scanDelimitedGroup(
  pattern: string,
  openIndex: number,
  spec: DelimiterSpec,
): DelimitedGroup | null {
  let depth = 0;
  let partStart = openIndex + 1;
  const parts: string[] = [];
  for (let i = openIndex; i < pattern.length; i++) {
    const ch = pattern[i];
    if (ch === "\\") {
      i++;
      continue;
    }
    if (ch === spec.open) depth++;
    if (ch === spec.close) depth--;
    if (ch === spec.sep && depth === 1) {
      parts.push(pattern.slice(partStart, i));
      partStart = i + 1;
    }
    if (depth === 0) {
      parts.push(pattern.slice(partStart, i));
      return { start: openIndex, end: i, parts };
    }
  }
  return null;
}

function expandCharSequence(body: string): string[] | null {
  const match = /^([a-zA-Z])\.\.([a-zA-Z])$/.exec(body);
  if (!match) return null;
  const start = match[1]!.charCodeAt(0);
  const end = match[2]!.charCodeAt(0);
  const step = start <= end ? 1 : -1;
  return Array.from({ length: Math.abs(end - start) + 1 }, (_, i) => String.fromCharCode(start + i * step));
}

function resolveBraceGroup(pattern: string, openIndex: number): DelimitedGroup | null {
  const group = scanDelimitedGroup(pattern, openIndex, BRACE_SPEC);
  if (!group) return null;
  if (group.parts.length > 1) return group;
  const sequence = expandCharSequence(group.parts[0] ?? "");
  return sequence ? { ...group, parts: sequence } : null;
}

function findBraceGroup(pattern: string): DelimitedGroup | null {
  for (let i = 0; i < pattern.length; i++) {
    if (pattern[i] === "\\") {
      i++;
      continue;
    }
    const group = pattern[i] === "{" ? resolveBraceGroup(pattern, i) : null;
    if (group) return group;
  }
  return null;
}

function expandBraces(pattern: string): string[] | null {
  const queue = [pattern];
  const expanded: string[] = [];
  while (queue.length > 0) {
    const current = queue.shift()!;
    const group = findBraceGroup(current);
    if (!group) {
      expanded.push(current);
      continue;
    }
    if (expanded.length + queue.length + group.parts.length > MAX_BRACE_EXPANSIONS) return null;
    const prefix = current.slice(0, group.start);
    const suffix = current.slice(group.end + 1);
    queue.push(...group.parts.map((part) => `${prefix}${part}${suffix}`));
  }
  return expanded;
}

function hasUnescapedSlash(pattern: string): boolean {
  return /(?:^|[^\\])(?:\\\\)*\//.test(pattern);
}

function findClosingBracket(pattern: string, open: number): number {
  const match = /^[!^]?\]?(?:\\.|[^\]\\])*\]/.exec(pattern.slice(open + 1));
  return match ? open + match[0].length : -1;
}

function readClassChar(body: string, index: number): { ch: string; next: number } {
  const escaped = body[index] === "\\" && index + 1 < body.length;
  return { ch: body[escaped ? index + 1 : index]!, next: index + (escaped ? 2 : 1) };
}

function matchesCharClass(body: string, ch: string): boolean {
  const negated = body.startsWith("!") || body.startsWith("^");
  let i = negated ? 1 : 0;
  let hit = false;
  while (i < body.length && !hit) {
    const first = readClassChar(body, i);
    i = first.next;
    const isRange = body[i] === "-" && i + 1 < body.length;
    const last = isRange ? readClassChar(body, i + 1) : first;
    i = last.next;
    hit = ch >= first.ch && ch <= last.ch;
  }
  return negated ? !hit : hit;
}

function matchesAnySubpattern(parts: readonly string[], text: string): boolean {
  return parts.some((part) => matchesSegment(part, text));
}

function collectRepeatEnds(
  parts: readonly string[],
  target: string,
  pos: number,
  seen: Set<number>,
): number[] {
  const next: number[] = [];
  for (let end = pos + 1; end <= target.length; end++) {
    if (!seen.has(end) && matchesAnySubpattern(parts, target.slice(pos, end))) {
      seen.add(end);
      next.push(end);
    }
  }
  return next;
}

function matchesRepeat(
  parts: readonly string[],
  target: string,
  start: number,
  minCount: number,
  matchRest: (end: number) => boolean,
): boolean {
  const seen = new Set<number>();
  const allowZero = minCount === 0 || matchesAnySubpattern(parts, "");
  const queue = allowZero ? [start] : collectRepeatEnds(parts, target, start, seen);
  if (allowZero) seen.add(start);
  while (queue.length > 0) {
    const pos = queue.shift()!;
    if (matchRest(pos)) return true;
    queue.push(...collectRepeatEnds(parts, target, pos, seen));
  }
  return false;
}

function matchesExtglob(
  op: string,
  parts: readonly string[],
  target: string,
  ti: number,
  matchRest: (end: number) => boolean,
): boolean {
  if (op === "+" || op === "*") {
    return matchesRepeat(parts, target, ti, op === "+" ? 1 : 0, matchRest);
  }
  if (op === "?" && matchRest(ti)) return true;
  for (let end = ti; end <= target.length; end++) {
    const matchedPart = matchesAnySubpattern(parts, target.slice(ti, end));
    if ((op === "!" ? !matchedPart : matchedPart) && matchRest(end)) return true;
  }
  return false;
}

function matchLiteralAt(state: SegmentMatcher, pi: number, ti: number): boolean {
  if (ti >= state.target.length) return false;
  const escaped = state.pattern[pi] === "\\" && pi + 1 < state.pattern.length;
  const expected = state.pattern[escaped ? pi + 1 : pi];
  return state.target[ti] === expected && stepSegment(state, pi + (escaped ? 2 : 1), ti + 1);
}

function matchBracketAt(state: SegmentMatcher, pi: number, ti: number): boolean {
  const close = findClosingBracket(state.pattern, pi);
  if (close === -1) return matchLiteralAt(state, pi, ti);
  return (
    ti < state.target.length &&
    matchesCharClass(state.pattern.slice(pi + 1, close), state.target[ti]!) &&
    stepSegment(state, close + 1, ti + 1)
  );
}

function parseExtglobAt(pattern: string, pi: number): DelimitedGroup | null {
  const ch = pattern[pi] ?? "";
  if (!EXTGLOB_OPS.has(ch) || pattern[pi + 1] !== "(") return null;
  return scanDelimitedGroup(pattern, pi + 1, PAREN_SPEC);
}

function matchAt(state: SegmentMatcher, pi: number, ti: number): boolean {
  const extglob = parseExtglobAt(state.pattern, pi);
  if (extglob) {
    return matchesExtglob(state.pattern[pi]!, extglob.parts, state.target, ti, (end) =>
      stepSegment(state, extglob.end + 1, end),
    );
  }
  const ch = state.pattern[pi];
  if (ch === "*") {
    return stepSegment(state, pi + 1, ti) || (ti < state.target.length && stepSegment(state, pi, ti + 1));
  }
  if (ch === "?") return ti < state.target.length && stepSegment(state, pi + 1, ti + 1);
  return ch === "[" ? matchBracketAt(state, pi, ti) : matchLiteralAt(state, pi, ti);
}

function stepSegment(state: SegmentMatcher, pi: number, ti: number): boolean {
  if (pi === state.pattern.length) return ti === state.target.length;
  const key = pi * state.stride + ti;
  if (state.memo[key] !== 0) return state.memo[key] === 1;
  const result = matchAt(state, pi, ti);
  state.memo[key] = result ? 1 : -1;
  return result;
}

function matchesSegment(pattern: string, target: string): boolean {
  const stride = target.length + 1;
  return stepSegment(
    { pattern, target, stride, memo: new Int8Array((pattern.length + 1) * stride) },
    0,
    0,
  );
}

/**
 * Whether a `!` exclude glob in `extensions` actually matches `builtin:mcp` under Pi's minimatch
 * rules, without falsely matching unrelated file excludes such as `!./experimental/*.ts`.
 */
function matchesBuiltinMcpGlob(rawPattern: string, isWindows: boolean): boolean {
  // WHY: Pi converts Windows `\` path separators to `/` via `toPosixPath()` before calling minimatch.
  const normalized = isWindows ? rawPattern.replaceAll("\\", "/") : rawPattern;
  const [, bangs = "", body = ""] = /^(!*)(.*)$/.exec(normalized) ?? [];
  if (!body) return false;
  const candidates = expandBraces(body);
  // WHY: If brace expansion exceeds the cap, treat it conservatively as a possible preference
  // rather than risking unbounded expansion or questioning a user's complex exclusion pattern.
  if (!candidates) return true;
  const matched = candidates.some((candidate) => {
    const stripped = candidate.replace(/^(?:\*\*\/)+/, "");
    return !hasUnescapedSlash(stripped) && matchesSegment(stripped, BUILTIN_MCP);
  });
  return bangs.length % 2 === 1 ? !matched : matched;
}

export interface BuiltinMcpPreferenceOptions {
  isWindows?: boolean | undefined;
}

/** Whether the user already stated a preference, which must then be left alone. */
export function hasBuiltinMcpPreference(
  extensions: readonly string[],
  options?: BuiltinMcpPreferenceOptions,
): boolean {
  const isWindows = options?.isWindows ?? process.platform === "win32";
  return extensions.some((entry) => {
    const trimmed = entry.trim();
    return (
      isBuiltinMcpEntry(trimmed) ||
      (trimmed.startsWith("!") && matchesBuiltinMcpGlob(trimmed.slice(1), isWindows))
    );
  });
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

export function builtinMcpActionCompletions(
  argumentPrefix: string,
): Array<{ value: BuiltinMcpAction; label: BuiltinMcpAction }> | null {
  const prefix = argumentPrefix.trimStart();
  const completions = BUILTIN_MCP_ACTIONS
    .filter((action) => action.startsWith(prefix))
    .map((action) => ({ value: action, label: action }));
  return completions.length > 0 ? completions : null;
}
