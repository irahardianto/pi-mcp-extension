/**
 * Configuration loading, validation, and merging for pi-mcp.
 *
 * Config file locations (Pi-native convention, highest priority first):
 *   1. <cwd>/.pi/mcp.json      — project-level config
 *   2. <agent dir>/mcp.json    — global config; the agent dir is what Pi itself uses:
 *      $PI_CODING_AGENT_DIR when set (Pi profiles / alternative agent dirs), else ~/.pi/agent
 *
 * Project servers/settings override global servers/settings per-key (shallow merge).
 * A Pi 1.3.0 partial project entry (`{ "enabled": false }` — no `command`/`url`) overrides only the
 * per-project keys of the global server of that name, keeping the global entry's credentials.
 * No deep merge of any other keys, no env var interpolation — WYSIWYG config.
 */

import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join, posix, win32 } from "node:path";
import { fileURLToPath } from "node:url";
import { z } from "zod";
import { callbackServerConfigFromRedirectUrl } from "./callback-url.js";
import {
  applyProjectOverrides,
  isPlainObject,
  isProjectOverrideEntry,
  normalizeAuthConfigAliases,
  normalizeServerConfigAliases,
  resolveProjectOverride,
  validateProjectOverrideKeys,
  withRegisteredServerLifecycle,
} from "./config-compat.js";
import { McpError } from "./errors.js";
import { stripJsonComments } from "./jsonc.js";
import { MCP_EXPOSURES } from "./tool-exposure.js";

// ─── Zod Schemas ──────────────────────────────────────────────────────────────

const AuthConfigObjectSchema = z.object({
  /** Auth type. Currently only "oauth" is supported. Default: "oauth". */
  type: z.enum(["oauth"]).default("oauth"),
  /**
   * Callback URL for the OAuth redirect.
   * Default: auto-detected local callback server.
   */
  redirectUrl: z.string().optional(),
  /**
   * Optional scope to request during authorization.
   */
  scope: z.string().optional(),
  /**
   * Pre-registered client_id (skip dynamic client registration).
   */
  clientId: z.string().optional(),
  /**
   * Pre-registered client_secret.
   */
  clientSecret: z.string().optional(),
  /**
   * `client_name` sent with Dynamic Client Registration (Pi 1.3.0 `oauth.clientName`).
   * Default: `pi-mcp/<server name>`.
   */
  clientName: z.string().trim().min(1).optional(),
  /**
   * Pi's `/login` provider auth (`auth.provider`), accepted only so it can be rejected with a
   * clear error: this extension runs OAuth 2.1 and cannot forward a Pi provider token.
   */
  provider: z.unknown().optional(),
});

function validateAuthConfig(
  auth: z.output<typeof AuthConfigObjectSchema>,
  ctx: z.RefinementCtx,
): void {
  if (auth.provider !== undefined) {
    ctx.addIssue({
      code: "custom",
      path: ["provider"],
      message:
        '"auth.provider" sends a Pi /login provider token, which pi-mcp-extension does not support; ' +
        'remove it to use OAuth 2.1, or send a static credential with "headers"',
    });
  }
  if (auth.redirectUrl !== undefined) {
    try {
      callbackServerConfigFromRedirectUrl(auth.redirectUrl);
    } catch (err) {
      ctx.addIssue({
        code: "custom",
        path: ["redirectUrl"],
        message: err instanceof Error ? err.message : String(err),
      });
    }
  }
}

function preprocessAuthConfig(raw: unknown, ctx: z.RefinementCtx): unknown {
  try {
    return normalizeAuthConfigAliases(raw);
  } catch (err) {
    if (!(err instanceof McpError)) throw err;
    // WHY: A thrown preprocess error bypasses Zod's path tracking and issue aggregation.
    ctx.addIssue({ code: "custom", message: err.message });
    return z.NEVER;
  }
}

const AuthConfigSchema = z.preprocess(
  preprocessAuthConfig,
  AuthConfigObjectSchema.superRefine(validateAuthConfig),
);

const ServerConfigObjectSchema = z.object({
  /** Executable to spawn (e.g. "npx", "node", "uvx"). Required for stdio. */
  command: z.string().optional(),
  /** Arguments passed to command. */
  args: z.array(z.string()).default([]),
  /**
   * Working directory for a stdio server (Pi 1.3.0 `cwd`). A leading `~` expands to the home
   * directory and a relative path resolves against the session working directory.
   */
  cwd: z.string().min(1).optional(),
  /**
   * Extra environment variables passed to the child process as literals.
   * These merge with process.env; project env overrides parent env.
   * No ${VAR} interpolation — set vars in your shell environment instead.
   */
  env: z.record(z.string(), z.string()).optional(),
  /** Transport protocol. Default: "stdio" (or "streamable-http" when "url" is provided). */
  transport: z.enum(["stdio", "streamable-http", "sse"]).default("stdio"),
  /**
   * URL for streamable-http or sse transports.
   * Must be a valid URL (e.g. "https://my-mcp-server.example.com/mcp").
   */
  url: z.string().url().optional(),
  /**
   * Static HTTP headers to include with every request (streamable-http / sse only).
   * Useful for API-key-based auth (e.g. { "Authorization": "Bearer <key>" }).
   * For OAuth2, use the "auth" field instead: when "auth" is set, OAuth owns the
   * Authorization header and any Authorization entry here is ignored (other headers
   * still apply).
   */
  headers: z.record(z.string(), z.string()).optional(),
  /**
   * OAuth2 configuration for servers that require authorization.
   * When set, the transport will use the SDK's OAuth flow (discovery,
   * dynamic client registration, PKCE, token refresh).
   * Only applies to streamable-http and sse transports.
   */
  auth: AuthConfigSchema.optional(),
  /**
   * "eager" — start at session_start.
   * "lazy"  — start manually via /mcp:start command.
   */
  lifecycle: z.enum(["eager", "lazy"]).default("lazy"),
  /**
   * Pi 1.3.0 switch: `false` keeps the entry configured but out of the eager set (normalized to
   * `lifecycle: "lazy"`). Default: `true`.
   */
  enabled: z.boolean().optional(),
  /**
   * Pi 1.3.0 tool exposure for every tool this server advertises.
   *
   * `direct` — registered and activated, so the model sees the declaration.
   * `deferred` — registered inactive; `tool_search` can load it on demand.
   * `codemode` — registered inactive; callable from codemode scripts, and loadable by
   *   `tool_search` (which then declares it).
   * `hidden` — registered but not exposed to the model at all.
   *
   * Default: `"direct"` (unlike Pi's own `codemode`, so an existing config keeps every
   * discovered tool active).
   */
  exposure: z.enum(MCP_EXPOSURES).optional(),
  /**
   * Pi 1.3.0 per-tool exposure overrides, keyed by the raw MCP tool name (`tools/list`
   * name, not the Pi tool identifier) or a `*` wildcard pattern. An exact key wins, then
   * the first matching pattern in declaration order, then `exposure`.
   *
   * The canonical way to expose only a few tools of a large server:
   * `{ "exposure": "hidden", "toolExposure": { "search_*": "direct" } }`.
   */
  toolExposure: z.record(z.string(), z.enum(MCP_EXPOSURES)).optional(),
  /**
   * Short summary of what the server offers (Pi 1.3.0 `description`). Forwarded on the tool
   * `namespace` for `tool_search` ranking and codemode's `describeNamespace()`.
   */
  description: z.string().optional(),
  /** Per-request timeout in ms. Overrides global setting. Default: 30000. */
  requestTimeoutMs: z.number().positive().optional(),
  /**
   * Opt-in heartbeat interval (ping) in ms.
   * Only useful for long-lived connections where you want proactive liveness checks.
   * Default: disabled.
   */
  healthCheckIntervalMs: z.number().positive().optional(),
});

function validateServerConfig(
  cfg: z.output<typeof ServerConfigObjectSchema>,
  ctx: z.RefinementCtx,
): void {
  if (cfg.transport === "stdio") {
    if (cfg.command === undefined) {
      ctx.addIssue({
        code: "custom",
        message: '"command" is required for stdio transport',
      });
    }
    if (cfg.auth !== undefined) {
      ctx.addIssue({
        code: "custom",
        path: ["auth"],
        message: "OAuth authentication is only supported for 'sse' and 'streamable-http' transports, not 'stdio'",
      });
    }
    return;
  }
  if (cfg.url === undefined) {
    ctx.addIssue({
      code: "custom",
      message: `"url" is required for ${cfg.transport} transport`,
    });
  }
  if (cfg.cwd !== undefined) {
    ctx.addIssue({
      code: "custom",
      path: ["cwd"],
      message: `"cwd" is only supported for 'stdio' transport, not '${cfg.transport}'`,
    });
  }
}

export const ServerConfigSchema = z.preprocess(
  normalizeServerConfigAliases,
  ServerConfigObjectSchema.superRefine(validateServerConfig),
);

const DEFAULT_SETTINGS = {
  toolPrefix: "mcp",
  requestTimeoutMs: 30000,
  maxRetries: 5,
} as const;

const SettingsSchema = z.object({
  /**
   * Prefix used in Pi tool names: <prefix>_<server>_<tool>.
   * Must match ^[a-zA-Z][a-zA-Z0-9_]*$. Default: "mcp".
   */
  toolPrefix: z
    .string()
    .regex(/^[a-zA-Z][a-zA-Z0-9_]*$/, "toolPrefix must start with a letter and contain only alphanumeric characters and underscores")
    .default(DEFAULT_SETTINGS.toolPrefix),
  /** Default per-request timeout in ms for all servers. Default: 30000. */
  requestTimeoutMs: z.number().positive().default(DEFAULT_SETTINGS.requestTimeoutMs),
  /** Maximum retry attempts when a server fails to connect. Default: 5. */
  maxRetries: z.number().int().min(0).max(10).default(DEFAULT_SETTINGS.maxRetries),
});

const McpConfigEnvelopeSchema = z.object({
  settings: SettingsSchema.default(() => ({ ...DEFAULT_SETTINGS })),
  mcpServers: z.record(z.string(), z.unknown()).default({}),
  /**
   * Pi 1.3.0 top-level switch (default `true` when omitted): activate the built-in `codemode`
   * tool automatically when a server with `"codemode"` exposure connects.
   */
  autoEnableCodemode: z.boolean().optional(),
});
const McpConfigSchema = McpConfigEnvelopeSchema.extend({
  mcpServers: z.record(z.string(), ServerConfigSchema).default({}),
});

/**
 * Project-level file: `settings` keys are optional and carry NO defaults, so a project file
 * only overrides what it actually states. (Parsing it with SettingsSchema filled in the
 * defaults — e.g. toolPrefix "mcp" — and the merge then overwrote the global settings.)
 */
const ProjectSettingsSchema = z.object({
  toolPrefix: z
    .string()
    .regex(/^[a-zA-Z][a-zA-Z0-9_]*$/, "toolPrefix must start with a letter and contain only alphanumeric characters and underscores")
    .optional(),
  requestTimeoutMs: z.number().positive().optional(),
  maxRetries: z.number().int().min(0).max(10).optional(),
});
const ProjectConfigEnvelopeSchema = z.object({
  settings: ProjectSettingsSchema.default({}),
  mcpServers: z.record(z.string(), z.unknown()).default({}),
  autoEnableCodemode: z.boolean().optional(),
});
const ProjectConfigSchema = ProjectConfigEnvelopeSchema.extend({
  mcpServers: z.record(z.string(), ServerConfigSchema).default({}),
});
type ProjectConfig = z.output<typeof ProjectConfigSchema>;

const ProjectOverrideFieldsSchema = z.preprocess(
  normalizeServerConfigAliases,
  ServerConfigObjectSchema.pick({
    enabled: true,
    lifecycle: true,
    exposure: true,
    toolExposure: true,
  }),
);

// ─── Public Types ─────────────────────────────────────────────────────────────

export type AuthConfig = z.output<typeof AuthConfigSchema>;
export type ServerConfig = z.output<typeof ServerConfigSchema>;
export type Settings = z.output<typeof SettingsSchema>;
export type McpConfig = z.output<typeof McpConfigSchema>;

/** Which config file supplied a server entry. */
export type FileConfigOrigin = "global" | "project";

/** A loaded config plus where each server entry came from. */
export interface LoadedConfig {
  config: McpConfig;
  /** Winning origin per configured server name (project entries override global ones). */
  origins: Record<string, FileConfigOrigin>;
  /** Path of the project config file for the loaded cwd, read or not. */
  projectConfigPath: string;
  /** Whether the project config was read (`includeProjectConfig !== false`). */
  projectConfigIncluded: boolean;
}

export interface LoadConfigOptions {
  /**
   * Whether to read project-level `<cwd>/.pi/mcp.json`.
   * Set to `false` when the project is untrusted (`ctx.isProjectTrusted() === false`)
   * or during bootstrap before session trust is resolved.
   * Default: `true`.
   */
  includeProjectConfig?: boolean;
}

/** Result of fault-tolerant session config loading with isolated per-server errors. */
export interface SessionConfigLoadResult {
  loaded: LoadedConfig;
  serverErrors: McpError[];
  /**
   * Server names rejected from `mcp.json` that must not fall back to global or
   * extension-registered entries of the same name (failed global entries, broken
   * project overrides of global entries, and broken full project entries).
   * Partial project overrides targeting a name absent from global `mcp.json` are
   * excluded so an extension-registered server of that name stays active.
   */
  suppressedServers: ReadonlySet<string>;
}

// ─── Loader ───────────────────────────────────────────────────────────────────

async function readJsonFile(path: string): Promise<unknown> {
  let text: string;
  try {
    text = await readFile(path, "utf-8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    const detail = err instanceof Error ? err.message : String(err);
    throw new McpError(
      `Failed to read mcp.json at ${path}: ${detail}`,
      "<config>",
      "config",
      err,
    );
  }

  try {
    return JSON.parse(stripJsonComments(text));
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    throw new McpError(
      `Invalid JSON in mcp.json at ${path}: ${detail}`,
      "<config>",
      "config",
      err,
    );
  }
}

function parseConfig(raw: unknown, sourcePath: string): McpConfig {
  return parseWith(McpConfigSchema, raw, sourcePath);
}

function parseWith<S extends z.ZodTypeAny>(
  schema: S,
  raw: unknown,
  sourcePath: string,
): z.output<S> {
  const result = schema.safeParse(raw);
  if (!result.success) {
    const issues = result.error.issues
      .map((i) => `  ${i.path.join(".")}: ${i.message}`)
      .join("\n");
    throw new McpError(
      `Invalid mcp.json at ${sourcePath}:\n${issues}`,
      "<config>",
      "config",
    );
  }
  return result.data;
}

/**
 * Parse and normalize a server configuration registered via `pi.registerMcpServer()`.
 * Extension-registered servers default to `lifecycle: "eager"` (unless `enabled: false`
 * or `lifecycle` is explicitly specified) so they connect on `session_start` / `mcp_servers_change`.
 */
export function parseRegisteredServerConfig(
  name: string,
  raw: unknown,
  sourcePath = "<extension>",
): ServerConfig {
  const result = ServerConfigSchema.safeParse(withRegisteredServerLifecycle(raw));
  if (!result.success) {
    const issues = result.error.issues
      .map((i) => `  mcpServers.${name}${i.path.length ? `.${i.path.join(".")}` : ""}: ${i.message}`)
      .join("\n");
    throw new McpError(
      `Invalid MCP server "${name}" from ${sourcePath}:\n${issues}`,
      name,
      "config",
    );
  }
  return result.data;
}

function mergeConfigs(
  globalCfg: McpConfig,
  projectCfg: ProjectConfig,
): McpConfig {
  // Only the settings the project file states may override the global ones.
  const stated = Object.fromEntries(
    Object.entries(projectCfg.settings).filter(([, v]) => v !== undefined),
  ) as Partial<Settings>;
  const autoEnableCodemode = projectCfg.autoEnableCodemode ?? globalCfg.autoEnableCodemode;
  return {
    // Shallow spread: project settings override global settings per key
    settings: { ...globalCfg.settings, ...stated },
    // Per-server override: project server entry completely replaces global entry with same name
    mcpServers: { ...globalCfg.mcpServers, ...projectCfg.mcpServers },
    ...(autoEnableCodemode === undefined ? {} : { autoEnableCodemode }),
  };
}

/**
 * Pi's agent directory, resolved the way Pi 1.3.0 resolves it (`getAgentDir()` in
 * `@earendil-works/pi-coding-agent`): `$PI_CODING_AGENT_DIR` when non-empty (expanding `~` / `~/`
 * everywhere, `~\` and Git Bash / MSYS / Cygwin / WSL drive paths on `win32`, and `file://` URLs
 * via `fileURLToPath`), else `~/.pi/agent`. Pi profiles and alternative agent dirs only work
 * through that variable.
 */
export function agentDir(env: NodeJS.ProcessEnv = process.env): string {
  const fromEnv = env.PI_CODING_AGENT_DIR;
  if (fromEnv && fromEnv.length > 0) return resolveAgentEnvDir(fromEnv);
  return join(homedir(), ".pi", "agent");
}

const WIN32_SHELL_DRIVE_PATH = /^\/(?:mnt\/|cygdrive\/)?([a-z])(?:\/(.*))?$/i;

/**
 * Mirrors Pi 1.3.0's `normalizeWindowsShellPath()`: converts Git Bash, MSYS, Cygwin, and WSL
 * drive paths (`/c/...`, `/mnt/c/...`, `/cygdrive/c/...`) to native `C:\...` paths while leaving
 * UNC (`//...`), non-drive POSIX paths, and mixed backslash paths untouched.
 */
function normalizeWindowsShellPath(filePath: string): string {
  if (!filePath.startsWith("/") || filePath.startsWith("//") || filePath.includes("\\")) {
    return filePath;
  }
  const match = WIN32_SHELL_DRIVE_PATH.exec(filePath);
  if (match === null) return filePath;
  const [, letter = "", rest] = match;
  const suffix = rest === undefined ? "" : rest.replaceAll("/", "\\");
  return `${letter.toUpperCase()}:\\${suffix}`;
}

/**
 * Converts `file://` URLs with `fileURLToPath`, honoring the target platform's path semantics.
 * Unlike Pi's `normalizePath()`, a malformed or platform-incompatible `file://` value is kept
 * verbatim so a bad environment variable never crashes extension bootstrap.
 */
function fileUrlToPath(value: string, isWin32: boolean): string {
  if (!value.startsWith("file://")) return value;
  try {
    return fileURLToPath(value, { windows: isWin32 });
  } catch {
    // WHY: deliberate defensive fallback beyond Pi's `normalizePath()` — a malformed or
    // platform-incompatible `file://` value must not crash extension bootstrap.
    return value;
  }
}

/**
 * Resolves a raw `PI_CODING_AGENT_DIR` value the way Pi 1.3.0's `getAgentDir()` does:
 * - On `win32`, converts Git Bash / MSYS / Cygwin / WSL drive paths (`/c/...`, `/mnt/c/...`,
 *   `/cygdrive/c/...`) to `C:\...` and expands `~\` against the home directory.
 * - On every platform, expands `~` and `~/` against the home directory and converts `file://`
 *   URLs with `fileURLToPath` (keeping malformed URLs verbatim so bootstrap never throws).
 *
 * `platform` and `homeDir` are injectable so Linux, macOS, and Windows CI can deterministically
 * exercise every platform branch without platform skips.
 */
export function resolveAgentEnvDir(
  envDir: string,
  platform: NodeJS.Platform = process.platform,
  homeDir: string = homedir(),
): string {
  const isWin32 = platform === "win32";
  const normalized = isWin32 ? normalizeWindowsShellPath(envDir) : envDir;
  if (normalized === "~") return homeDir;
  const isTildeSubpath = normalized.startsWith("~/") || (isWin32 && normalized.startsWith("~\\"));
  if (isTildeSubpath) {
    const pathJoin = isWin32 ? win32.join : posix.join;
    return pathJoin(homeDir, normalized.slice(2));
  }
  return fileUrlToPath(normalized, isWin32);
}

const EMPTY_STRING_SET: ReadonlySet<string> = new Set();

function setOwnProperty<T>(target: Record<string, T>, key: string, value: T): void {
  Object.defineProperty(target, key, {
    value,
    enumerable: true,
    writable: true,
    configurable: true,
  });
}

/** Winning file origin per server name: a project entry replaces a global entry of the same name. */
function originsOf(
  globalCfg: McpConfig,
  projectCfg: ProjectConfig | undefined,
  droppedNames: ReadonlySet<string> = EMPTY_STRING_SET,
): Record<string, FileConfigOrigin> {
  const origins: Record<string, FileConfigOrigin> = {};
  for (const name of Object.keys(globalCfg.mcpServers)) {
    if (!droppedNames.has(name)) {
      setOwnProperty(origins, name, "global");
    }
  }
  for (const name of Object.keys(projectCfg?.mcpServers ?? {})) {
    setOwnProperty(origins, name, "project");
  }
  return origins;
}

function extractRawServers(raw: unknown): Record<string, unknown> {
  return isPlainObject(raw) && isPlainObject(raw.mcpServers) ? raw.mcpServers : {};
}

function formatServerValidationError(
  name: string,
  issues: z.ZodError["issues"],
  sourcePath: string,
): McpError {
  const formatted = issues
    .map((i) => `  mcpServers.${name}${i.path.length > 0 ? `.${i.path.join(".")}` : ""}: ${i.message}`)
    .join("\n");
  return new McpError(`Invalid mcp.json at ${sourcePath}:\n${formatted}`, "<config>", "config");
}

function parseGlobalServersTolerant(
  rawServers: Record<string, unknown>,
  sourcePath: string,
): { servers: Record<string, ServerConfig>; invalidNames: Set<string>; errors: McpError[] } {
  const servers: Record<string, ServerConfig> = {};
  const invalidNames = new Set<string>();
  const errors: McpError[] = [];
  for (const [name, entry] of Object.entries(rawServers)) {
    const result = ServerConfigSchema.safeParse(entry);
    if (result.success) {
      setOwnProperty(servers, name, result.data);
    } else {
      invalidNames.add(name);
      errors.push(formatServerValidationError(name, result.error.issues, sourcePath));
    }
  }
  return { servers, invalidNames, errors };
}

type ProjectServerEntryResult =
  | { ok: true; value: ServerConfig }
  | { ok: false; error?: McpError; suppressFallback: boolean };

function parseValidatedProjectCandidate(
  name: string,
  candidate: unknown,
  sourcePath: string,
): ProjectServerEntryResult {
  const parsed = ServerConfigSchema.safeParse(candidate);
  if (!parsed.success) {
    return {
      ok: false,
      error: formatServerValidationError(name, parsed.error.issues, sourcePath),
      suppressFallback: true,
    };
  }
  return { ok: true, value: parsed.data };
}

function parseOverrideForInvalidGlobal(
  name: string,
  override: Record<string, unknown>,
  sourcePath: string,
): ProjectServerEntryResult {
  const keyError = validateProjectOverrideKeys(name, override, sourcePath);
  if (keyError) {
    return { ok: false, error: keyError, suppressFallback: true };
  }
  const fields = ProjectOverrideFieldsSchema.safeParse(override);
  if (!fields.success) {
    return {
      ok: false,
      error: formatServerValidationError(name, fields.error.issues, sourcePath),
      suppressFallback: true,
    };
  }
  // WHY: global validation already reported the broken base server against the global file;
  // drop the server without emitting a duplicate error falsely attributed to .pi/mcp.json.
  return { ok: false, suppressFallback: true };
}

function parseProjectServerEntry(
  name: string,
  entry: unknown,
  globalContext: {
    rawServers: Record<string, unknown>;
    invalidNames: ReadonlySet<string>;
  },
  sourcePath: string,
): ProjectServerEntryResult {
  if (!isProjectOverrideEntry(entry)) {
    return parseValidatedProjectCandidate(name, entry, sourcePath);
  }
  if (globalContext.invalidNames.has(name)) {
    return parseOverrideForInvalidGlobal(name, entry, sourcePath);
  }
  const resolved = resolveProjectOverride(name, entry, globalContext.rawServers, sourcePath);
  if (!resolved.ok) {
    return {
      ok: false,
      error: resolved.error,
      suppressFallback: Object.hasOwn(globalContext.rawServers, name),
    };
  }
  return parseValidatedProjectCandidate(name, resolved.value, sourcePath);
}

function parseProjectServersTolerant(
  rawServers: Record<string, unknown>,
  globalContext: {
    rawServers: Record<string, unknown>;
    invalidNames: ReadonlySet<string>;
  },
  sourcePath: string,
): {
  servers: Record<string, ServerConfig>;
  droppedNames: Set<string>;
  suppressedNames: Set<string>;
  errors: McpError[];
} {
  const servers: Record<string, ServerConfig> = {};
  const droppedNames = new Set<string>();
  const suppressedNames = new Set<string>();
  const errors: McpError[] = [];
  for (const [name, entry] of Object.entries(rawServers)) {
    const parsed = parseProjectServerEntry(name, entry, globalContext, sourcePath);
    if (parsed.ok) {
      setOwnProperty(servers, name, parsed.value);
    } else {
      droppedNames.add(name);
      if (parsed.suppressFallback) suppressedNames.add(name);
      if (parsed.error) errors.push(parsed.error);
    }
  }
  return { servers, droppedNames, suppressedNames, errors };
}

function filterDroppedServers(
  servers: Record<string, ServerConfig>,
  droppedNames: ReadonlySet<string>,
): Record<string, ServerConfig> {
  if (droppedNames.size === 0) return servers;
  const filtered: Record<string, ServerConfig> = {};
  for (const [name, cfg] of Object.entries(servers)) {
    if (!droppedNames.has(name)) {
      setOwnProperty(filtered, name, cfg);
    }
  }
  return filtered;
}

function mergeSessionConfigs(
  globalCfg: McpConfig,
  projectCfg: ProjectConfig,
  droppedNames: ReadonlySet<string>,
): McpConfig {
  // WHY: a broken project override or replacement must drop the global server of that name
  // rather than silently falling back to un-overridden global settings or credentials.
  const keptGlobal: McpConfig = droppedNames.size === 0
    ? globalCfg
    : { ...globalCfg, mcpServers: filterDroppedServers(globalCfg.mcpServers, droppedNames) };
  return mergeConfigs(keptGlobal, projectCfg);
}

function applyProjectSuppressedNames(
  suppressedServers: Set<string>,
  validProjectServers: Record<string, ServerConfig>,
  projectSuppressedNames: ReadonlySet<string>,
): void {
  for (const name of Object.keys(validProjectServers)) {
    suppressedServers.delete(name);
  }
  for (const name of projectSuppressedNames) {
    suppressedServers.add(name);
  }
}

/**
 * Load and merge global and project configs for a session, isolating per-server validation errors
 * and invalid project overrides so healthy sibling servers stay loaded. Whole-file errors (I/O,
 * JSON syntax, non-object root/`mcpServers`, invalid `settings` or `autoEnableCodemode`) still
 * throw `McpError("config")`.
 */
export async function loadSessionConfigWithOrigins(
  cwd: string,
  globalPath = join(agentDir(), "mcp.json"),
  options?: LoadConfigOptions,
): Promise<SessionConfigLoadResult> {
  const projectConfigIncluded = options?.includeProjectConfig !== false;
  const projectConfigPath = join(cwd, ".pi", "mcp.json");

  const [globalRaw, projectRaw] = await Promise.all([
    readJsonFile(globalPath),
    projectConfigIncluded ? readJsonFile(projectConfigPath) : Promise.resolve(undefined),
  ]);

  const serverErrors: McpError[] = [];
  const globalEnvelope = globalRaw !== undefined
    ? parseWith(McpConfigEnvelopeSchema, globalRaw, globalPath)
    : McpConfigEnvelopeSchema.parse({});
  const globalRawServers = extractRawServers(globalRaw);
  const globalParsed = parseGlobalServersTolerant(globalRawServers, globalPath);
  serverErrors.push(...globalParsed.errors);
  const globalCfg: McpConfig = { ...globalEnvelope, mcpServers: globalParsed.servers };
  const suppressedServers = new Set<string>(globalParsed.invalidNames);

  let projectCfg: ProjectConfig | undefined;
  let droppedNames: ReadonlySet<string> = EMPTY_STRING_SET;
  if (projectRaw !== undefined) {
    const projectEnvelope = parseWith(ProjectConfigEnvelopeSchema, projectRaw, projectConfigPath);
    const projectParsed = parseProjectServersTolerant(
      extractRawServers(projectRaw),
      { rawServers: globalRawServers, invalidNames: globalParsed.invalidNames },
      projectConfigPath,
    );
    serverErrors.push(...projectParsed.errors);
    droppedNames = projectParsed.droppedNames;
    applyProjectSuppressedNames(suppressedServers, projectParsed.servers, projectParsed.suppressedNames);
    projectCfg = { ...projectEnvelope, mcpServers: projectParsed.servers };
  }

  return {
    loaded: {
      config: projectCfg === undefined
        ? globalCfg
        : mergeSessionConfigs(globalCfg, projectCfg, droppedNames),
      origins: originsOf(globalCfg, projectCfg, droppedNames),
      projectConfigPath,
      projectConfigIncluded,
    },
    serverErrors,
    suppressedServers,
  };
}

/**
 * Load and merge global and project configs, reporting where every server entry came from.
 * Same validation, precedence, and error behavior as `loadConfig`.
 */
export async function loadConfigWithOrigins(
  cwd: string,
  globalPath = join(agentDir(), "mcp.json"),
  options?: LoadConfigOptions,
): Promise<LoadedConfig> {
  const projectConfigIncluded = options?.includeProjectConfig !== false;
  const projectConfigPath = join(cwd, ".pi", "mcp.json");

  const [globalRaw, projectRaw] = await Promise.all([
    readJsonFile(globalPath),
    projectConfigIncluded ? readJsonFile(projectConfigPath) : Promise.resolve(undefined),
  ]);

  const globalCfg = globalRaw !== undefined
    ? parseConfig(globalRaw, globalPath)
    : McpConfigSchema.parse({});

  const projectCfg = projectRaw === undefined
    ? undefined
    : parseWith(
        ProjectConfigSchema,
        applyProjectOverrides(projectRaw, globalRaw, projectConfigPath),
        projectConfigPath,
      );

  return {
    config: projectCfg === undefined ? globalCfg : mergeConfigs(globalCfg, projectCfg),
    origins: originsOf(globalCfg, projectCfg),
    projectConfigPath,
    projectConfigIncluded,
  };
}

/**
 * Load and merge global (<agent dir>/mcp.json) and project (<cwd>/.pi/mcp.json) configs.
 * Project config takes precedence over global config when `options.includeProjectConfig !== false`.
 * Returns a fully validated, merged config.
 */
export async function loadConfig(
  cwd: string,
  globalPath = join(agentDir(), "mcp.json"),
  options?: LoadConfigOptions,
): Promise<McpConfig> {
  const loaded = await loadConfigWithOrigins(cwd, globalPath, options);
  return loaded.config;
}
