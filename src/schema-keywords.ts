/**
 * Pure JSON Schema keyword and `$ref`-sibling helpers for pi-mcp's TypeBox conversion.
 */

import * as Type from "typebox";
import type { TSchema } from "typebox";
import { isPlainObject } from "./schema-allof.js";

// ─── Unsafe / Unsatisfiable Schema Builders ──────────────────────────────────

// WHY: TypeBox 1.x `Type.Unsafe(schema)` invokes `Memory.Clone` (`Guard.IsUnsafePropertyKey`),
// which silently deletes `"__proto__"`, `"constructor"`, and `"prototype"` from nested objects
// inside non-primitive `const` / `enum` values. Clone a bare `Type.Unsafe({})` template via
// property descriptors and attach options + the keyword payload directly instead.
const UNSAFE_EMPTY_TEMPLATE = Type.Unsafe({});

/**
 * Build a TypeBox schema carrying a raw JSON Schema `const` or `enum` payload without
 * invoking `Type.Unsafe`'s deep `Memory.Clone` prototype-key filter.
 */
export function buildUnsafeKeywordSchema(
  keyword: "const" | "enum",
  value: unknown,
  opts: Record<string, unknown>,
): TSchema {
  const clone = Object.defineProperties<TSchema>(
    {},
    Object.getOwnPropertyDescriptors(UNSAFE_EMPTY_TEMPLATE),
  );
  return Object.assign(clone, opts, { [keyword]: value });
}

/**
 * Build an unsatisfiable TypeBox schema for boolean `false` schemas and empty `enum: []`.
 * WHY: `Type.Never()` emits `{ not: {} }`, which `pi-codemode` renders as `unknown` instead of
 * `never`, whereas raw boolean `false` crashes `Type.Optional` / descriptor cloning. Emitting
 * `{ ...opts, enum: [] }` rejects every value in TypeBox `Compile()` AND renders as `never`
 * in `pi-codemode`.
 */
export function buildNeverSchema(opts: Record<string, unknown>): TSchema {
  return buildUnsafeKeywordSchema("enum", [], opts);
}

// ─── Object Keyword Helpers ──────────────────────────────────────────────────

export interface PatternPropertiesResult {
  patternProperties?: Record<string, TSchema>;
  droppedInvalidPattern: boolean;
}

/**
 * Convert JSON Schema `patternProperties`, skipping keys that fail ECMA-262 `/u` compilation
 * (`new RegExp(pattern, "u")`).
 * WHY: TypeBox compiles `patternProperties` keys under `/u` in both `patternProperties.mjs` and
 * `additionalProperties.mjs`. Returning `droppedInvalidPattern` lets the caller omit a sibling
 * `additionalProperties` restriction so keys matching the dropped pattern are not falsely rejected.
 */
export function convertPatternProperties(
  raw: unknown,
  convertSub: (sub: unknown) => TSchema,
  isValidPattern: (pattern: string) => boolean,
): PatternPropertiesResult {
  if (!isPlainObject(raw)) {
    return { droppedInvalidPattern: false };
  }
  const entries: Array<[string, TSchema]> = [];
  let droppedInvalidPattern = false;
  for (const [pattern, sub] of Object.entries(raw)) {
    if (!isValidPattern(pattern)) {
      droppedInvalidPattern = true;
      continue;
    }
    entries.push([pattern, convertSub(sub)]);
  }
  if (entries.length === 0) {
    return { droppedInvalidPattern };
  }
  // WHY: `Object.fromEntries` uses `CreateDataProperty`, keeping `"__proto__"` keys prototype-safe.
  return {
    patternProperties: Object.fromEntries(entries),
    droppedInvalidPattern,
  };
}

/**
 * Convert JSON Schema 2020-12 `dependentRequired` (`Record<string, string[]>`), preserving
 * `Object.prototype` trigger property names safely via `Object.fromEntries`.
 */
export function convertDependentRequired(raw: unknown): Record<string, string[]> | undefined {
  if (!isPlainObject(raw)) {
    return undefined;
  }
  const entries: Array<[string, string[]]> = [];
  for (const [key, deps] of Object.entries(raw)) {
    if (Array.isArray(deps)) {
      entries.push([key, deps.filter((d): d is string => typeof d === "string")]);
    }
  }
  return entries.length > 0 ? Object.fromEntries(entries) : undefined;
}

// ─── JSON Schema 2020-12 `$ref` Sibling Merging ──────────────────────────────

const REF_SKIPPED_KEYS = new Set([
  "$ref",
  "$defs",
  "definitions",
  "$schema",
  "$id",
  "$comment",
]);
const REF_META_KEYS = new Set(["description", "title", "default"]);
const REF_STRUCTURAL_KEYS = new Set(["const", "enum", "oneOf", "anyOf", "allOf"]);

export interface ExtractedRefSiblings {
  meta: Record<string, unknown>;
  siblings: Record<string, unknown>;
  hasSiblings: boolean;
}

/**
 * Partition `$ref`-site keys into annotation overrides (`description`, `title`, `default`)
 * and constraint siblings (excluding `$ref`, `$defs`, and `definitions`).
 */
export function extractRefSiblings(schema: Record<string, unknown>): ExtractedRefSiblings {
  const metaEntries: Array<[string, unknown]> = [];
  const siblingEntries: Array<[string, unknown]> = [];
  for (const [key, value] of Object.entries(schema)) {
    if (REF_SKIPPED_KEYS.has(key) || value === undefined) {
      continue;
    }
    if (REF_META_KEYS.has(key)) {
      if (key === "default" || typeof value === "string") {
        metaEntries.push([key, value]);
      }
      continue;
    }
    siblingEntries.push([key, value]);
  }
  return {
    meta: Object.fromEntries(metaEntries),
    siblings: Object.fromEntries(siblingEntries),
    hasSiblings: siblingEntries.length > 0,
  };
}

function hasAdditionalPropertiesScopeConflict(
  a: Record<string, unknown>,
  b: Record<string, unknown>,
): boolean {
  if (a["additionalProperties"] === undefined) {
    return false;
  }
  return b["properties"] !== undefined || b["patternProperties"] !== undefined;
}

// WHY: In JSON Schema 2020-12 `items` only defers to `prefixItems` in the same schema object,
// and in Draft-07 `additionalItems` only applies to an array `items` in the same schema object.
// Flat-merging across a `$ref` boundary would fold sibling `items`/`additionalItems` into the
// target's tuple scope (or vice versa) and change which array positions each keyword validates.
function hasArrayTupleScopeConflict(
  a: Record<string, unknown>,
  b: Record<string, unknown>,
): boolean {
  if (a["prefixItems"] !== undefined) {
    return b["items"] !== undefined || b["additionalItems"] !== undefined;
  }
  return Array.isArray(a["items"]) && b["additionalItems"] !== undefined;
}

function hasPairwiseScopeConflict(
  a: Record<string, unknown>,
  b: Record<string, unknown>,
): boolean {
  return hasAdditionalPropertiesScopeConflict(a, b) || hasArrayTupleScopeConflict(a, b);
}

function hasAnyKeyIn(obj: Record<string, unknown>, keys: ReadonlySet<string>): boolean {
  return Object.keys(obj).some((key) => keys.has(key) && obj[key] !== undefined);
}

function hasStructuralRefConflict(
  resolved: Record<string, unknown>,
  siblings: Record<string, unknown>,
): boolean {
  if (hasPairwiseScopeConflict(resolved, siblings) || hasPairwiseScopeConflict(siblings, resolved)) {
    return true;
  }
  return hasAnyKeyIn(resolved, REF_STRUCTURAL_KEYS) || hasAnyKeyIn(siblings, REF_STRUCTURAL_KEYS);
}

function hasOverlappingOwnKeys(
  resolved: Record<string, unknown>,
  siblings: Record<string, unknown>,
): boolean {
  return Object.keys(siblings).some(
    (key) => Object.hasOwn(resolved, key) && resolved[key] !== undefined,
  );
}

/**
 * Combine a resolved `$ref` target with its JSON Schema 2020-12 sibling keywords.
 * Disjoint non-conflicting constraints merge flat onto the target (keeping emitted schemas
 * compact for LLM providers and `codemode`), while overlapping or structurally interacting
 * constraints combine via `allOf` so neither side silently overwrites the other.
 */
export function mergeRefWithSiblings(
  resolved: Record<string, unknown>,
  schema: Record<string, unknown>,
): Record<string, unknown> {
  const { meta, siblings, hasSiblings } = extractRefSiblings(schema);
  if (!hasSiblings) {
    return { ...resolved, ...meta };
  }
  if (hasOverlappingOwnKeys(resolved, siblings) || hasStructuralRefConflict(resolved, siblings)) {
    return { allOf: [resolved, siblings], ...meta };
  }
  return { ...resolved, ...siblings, ...meta };
}
