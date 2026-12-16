/**
 * Pure MCP JSON Schema → TypeBox conversion for pi-mcp.
 */

import * as Type from "typebox";
import type { TSchema } from "typebox";
import {
  collectObjectSchemaMembers,
  inferSchemaType,
  inheritCombinatorType,
  isPlainObject,
  isSchemaValue,
  tupleRestKeyword,
  type ConversionContext,
} from "./schema-allof.js";
import {
  buildNeverSchema,
  buildUnsafeKeywordSchema,
  convertDependentRequired,
  convertPatternProperties,
  extractRefSiblings,
  mergeRefWithSiblings,
} from "./schema-keywords.js";
import { resolveRefTarget, type RawJsonSchema } from "./schema-refs.js";

// ─── Schema Conversion ────────────────────────────────────────────────────────

const KIND_SYMBOL = Symbol.for("TypeBox.Kind");

function isNullSchema(m: TSchema): boolean {
  const rec = m as Record<string | symbol, unknown>;
  return (
    Type.IsNull(m) ||
    rec["~kind"] === "Null" ||
    rec[KIND_SYMBOL] === "Null" ||
    rec["type"] === "null"
  );
}

/**
 * Place Type.Null() members before non-null union members.
 * WHY: Pi's validateToolArguments runs TypeBox's Value.Convert(schema, args).
 * When Type.String(), Type.Number(), Type.Integer(), or Type.Boolean() precedes
 * Type.Null() in Type.Union([...]), Value.Convert coerces `null` into `""`, `0`,
 * or `false` before reaching the Null branch.
 */
export function orderUnionMembers(members: TSchema[]): TSchema[] {
  const nulls: TSchema[] = [];
  const nonNulls: TSchema[] = [];
  for (const m of members) {
    if (isNullSchema(m)) {
      nulls.push(m);
    } else {
      nonNulls.push(m);
    }
  }
  return [...nulls, ...nonNulls];
}

type SchemaOptionKind = "string" | "number" | "boolean" | "defined" | "pattern";

// WHY: Order matters for byte-stable serialized schemas — keep this table in the
// same sequence the hand-written checks used before it became a lookup loop.
const SCHEMA_OPTION_KEYS: ReadonlyArray<readonly [string, SchemaOptionKind]> = [
  ["description", "string"],
  ["title", "string"],
  ["default", "defined"],
  ["format", "string"],
  ["pattern", "pattern"],
  ["minLength", "number"],
  ["maxLength", "number"],
  ["minimum", "number"],
  ["maximum", "number"],
  ["exclusiveMinimum", "number"],
  ["exclusiveMaximum", "number"],
  ["multipleOf", "number"],
  ["minItems", "number"],
  ["maxItems", "number"],
  ["uniqueItems", "boolean"],
  ["minProperties", "number"],
  ["maxProperties", "number"],
];

/**
 * Check whether a JSON Schema `pattern` compiles as an ECMA-262 Unicode regex (`/u`).
 * WHY: Pi's `validateToolArguments` runs TypeBox `Compile`, which calls `new RegExp(pattern, "u")`.
 * PCRE/Python/Go patterns (e.g. `(?i)...`, `\A...\z`, `[\w-\.]`) and malformed patterns throw
 * `SyntaxError` before any request reaches the MCP server; omitting them lets the server enforce
 * its own regex on the wire while keeping all other constraints intact.
 */
export function isValidUnicodePattern(pattern: string): boolean {
  try {
    new RegExp(pattern, "u");
    return true;
  } catch {
    // WHY: TypeBox compiles pattern with new RegExp(pattern, "u"); omit PCRE/malformed
    // patterns rather than crashing tool calls.
    return false;
  }
}

function hasSchemaOptionValue(
  schema: Record<string, unknown>,
  key: string,
  kind: SchemaOptionKind,
): boolean {
  const value = schema[key];
  if (kind === "defined") {
    return key in schema && value !== undefined;
  }
  if (kind === "pattern") {
    return typeof value === "string" && isValidUnicodePattern(value);
  }
  return typeof value === kind;
}

// WHY: Draft-04 / OpenAPI 3.0 express exclusive bounds as a boolean flag beside `minimum` /
// `maximum`, while Draft 2020-12 and TypeBox use a numeric `exclusiveMinimum` / `exclusiveMaximum`.
// Translate paired boolean `true` flags into numeric exclusive bounds before option extraction so
// canonical `SCHEMA_OPTION_KEYS` ordering is preserved; `false` or orphan boolean flags are
// already ignored by `hasSchemaOptionValue`'s numeric check.
function normalizeBooleanBound(
  schema: Record<string, unknown>,
  bound: "minimum" | "maximum",
  exclusiveKey: "exclusiveMinimum" | "exclusiveMaximum",
): Record<string, unknown> {
  if (schema[exclusiveKey] !== true || typeof schema[bound] !== "number") {
    return schema;
  }
  const normalized = { ...schema };
  normalized[exclusiveKey] = schema[bound];
  delete normalized[bound];
  return normalized;
}

function extractSchemaOptions(rawSchema: Record<string, unknown>): Record<string, unknown> {
  const schema = normalizeBooleanBound(
    normalizeBooleanBound(rawSchema, "minimum", "exclusiveMinimum"),
    "maximum",
    "exclusiveMaximum",
  );
  const opts: Record<string, unknown> = {};
  for (const [key, kind] of SCHEMA_OPTION_KEYS) {
    if (hasSchemaOptionValue(schema, key, kind)) {
      opts[key] = schema[key];
    }
  }
  return opts;
}

function withSchemaOptions(schema: TSchema, opts: Record<string, unknown>): TSchema {
  if (Object.keys(opts).length === 0) return schema;
  const clone = Object.defineProperties<TSchema>({}, Object.getOwnPropertyDescriptors(schema));
  return Object.assign(clone, opts);
}

// WHY: TypeBox 1.x `Type.Optional(schema)` invokes `Memory.Update` -> `Memory.Clone`, which
// runs `Guard.IsUnsafePropertyKey` and silently drops `"__proto__"`, `"constructor"`, and
// `"prototype"` from any optional nested object schema. Probe TypeBox's own optional marker
// descriptor(s) once at load time and apply them to a shallow descriptor clone instead.
const OPTIONAL_BASE = Type.Any();
const OPTIONAL_TEMPLATE = Type.Optional(OPTIONAL_BASE);
const OPTIONAL_MARKER_DESCRIPTORS = Object.fromEntries(
  Reflect.ownKeys(OPTIONAL_TEMPLATE)
    .filter((key) => !Object.hasOwn(OPTIONAL_BASE, key))
    .map((key) => [key, Object.getOwnPropertyDescriptor(OPTIONAL_TEMPLATE, key)!]),
);

function markSchemaOptional(schema: TSchema): TSchema {
  const clone = Object.defineProperties<TSchema>({}, Object.getOwnPropertyDescriptors(schema));
  return Object.defineProperties(clone, OPTIONAL_MARKER_DESCRIPTORS);
}

function convertBooleanRefTarget(
  resolved: boolean,
  schema: Record<string, unknown>,
  opts: Record<string, unknown>,
  ctx: ConversionContext,
): TSchema {
  if (!resolved) {
    return buildNeverSchema(opts);
  }
  const { meta, siblings, hasSiblings } = extractRefSiblings(schema);
  if (!hasSiblings) {
    return Type.Any(opts);
  }
  return convertJsonSchemaToTypebox(
    { ...siblings, ...meta },
    ctx.rootDefs,
    ctx.effectiveRoot,
    ctx.seenRefs,
  );
}

function attachNotOption(
  schema: Record<string, unknown>,
  opts: Record<string, unknown>,
  ctx: ConversionContext,
): Record<string, unknown> {
  if (!isSchemaValue(schema["not"])) {
    return opts;
  }
  return {
    ...opts,
    not: convertJsonSchemaToTypebox(schema["not"], ctx.rootDefs, ctx.effectiveRoot, ctx.seenRefs),
  };
}

function convertRefSchema(
  ref: string,
  schema: Record<string, unknown>,
  opts: Record<string, unknown>,
  ctx: ConversionContext,
): TSchema {
  if (ctx.seenRefs.has(ref)) {
    // WHY: Break recursive $ref cycles along the active resolution path to prevent
    // stack overflow or exponential blowup on self-referential schemas.
    return Type.Any(attachNotOption(schema, opts, ctx));
  }

  const resolved = resolveRefTarget(ref, ctx.rootDefs, ctx.effectiveRoot);
  if (resolved === undefined) {
    return Type.Any(attachNotOption(schema, opts, ctx));
  }

  const nextSeen = new Set(ctx.seenRefs);
  nextSeen.add(ref);
  if (typeof resolved === "boolean") {
    return convertBooleanRefTarget(resolved, schema, opts, { ...ctx, seenRefs: nextSeen });
  }

  const merged = mergeRefWithSiblings(resolved, schema);
  return convertJsonSchemaToTypebox(merged, ctx.rootDefs, ctx.effectiveRoot, nextSeen);
}

function convertConstSchema(val: unknown, opts: Record<string, unknown>): TSchema {
  if (val === null) {
    return Type.Null(opts);
  }
  if (typeof val === "string" || typeof val === "number" || typeof val === "boolean") {
    return Type.Literal(val, opts);
  }
  if (typeof val === "object") {
    return buildUnsafeKeywordSchema("const", val, opts);
  }
  return Type.Any(opts);
}

function convertEnumMember(value: unknown): TSchema | undefined {
  if (value === null) {
    return Type.Null();
  }
  if (typeof value === "string" || typeof value === "number" || typeof value === "boolean") {
    return Type.Literal(value);
  }
  if (typeof value === "object") {
    return buildUnsafeKeywordSchema("const", value, {});
  }
  return undefined;
}

function convertEnumSchema(schema: Record<string, unknown>, opts: Record<string, unknown>): TSchema {
  const enumVals = schema["enum"] as unknown[];
  const members: TSchema[] = [];
  let hasNullMember = false;
  for (const v of enumVals) {
    const member = convertEnumMember(v);
    if (member) {
      members.push(member);
      if (v === null) {
        hasNullMember = true;
      }
    }
  }
  if (Array.isArray(schema["type"]) && schema["type"].includes("null") && !hasNullMember) {
    members.push(Type.Null());
  }
  if (members.length === 0) {
    return buildNeverSchema(opts);
  }
  const ordered = orderUnionMembers(members);
  if (ordered.length === 1) {
    return withSchemaOptions(ordered[0]!, opts);
  }
  return Type.Union(ordered, opts);
}

function convertPreTypeSchema(
  schema: Record<string, unknown>,
  opts: Record<string, unknown>,
): TSchema | null {
  if ("const" in schema && schema["const"] !== undefined) {
    return convertConstSchema(schema["const"], opts);
  }
  if (Array.isArray(schema["enum"])) {
    return convertEnumSchema(schema, opts);
  }
  return null;
}

function wrapCombinatorMembers(
  members: TSchema[],
  opts: Record<string, unknown>,
  combine: (m: TSchema[]) => TSchema,
): TSchema {
  if (members.length === 0) return Type.Any(opts);
  if (members.length === 1) return withSchemaOptions(members[0]!, opts);
  return combine(members);
}

function convertCombinatorSchema(
  schema: Record<string, unknown>,
  rawType: unknown,
  opts: Record<string, unknown>,
  ctx: ConversionContext,
): TSchema | undefined {
  if (Array.isArray(schema["oneOf"]) || Array.isArray(schema["anyOf"])) {
    const list = Array.isArray(schema["oneOf"])
      ? (schema["oneOf"] as unknown[])
      : (schema["anyOf"] as unknown[]);
    const members = orderUnionMembers(
      list.map((sub) =>
        convertJsonSchemaToTypebox(
          inheritCombinatorType(sub, rawType),
          ctx.rootDefs,
          ctx.effectiveRoot,
          ctx.seenRefs,
        ),
      ),
    );
    return wrapCombinatorMembers(members, opts, (m) => Type.Union(m, opts));
  }

  if (Array.isArray(schema["allOf"])) {
    const members = (schema["allOf"] as unknown[]).map((sub) =>
      convertJsonSchemaToTypebox(
        inheritCombinatorType(sub, rawType),
        ctx.rootDefs,
        ctx.effectiveRoot,
        ctx.seenRefs,
      ),
    );
    return wrapCombinatorMembers(members, opts, (m) => Type.Intersect(m, opts));
  }

  return undefined;
}

function convertMultiTypeSchema(
  schema: Record<string, unknown>,
  rawType: readonly unknown[],
  opts: Record<string, unknown>,
  ctx: ConversionContext,
): TSchema {
  const typeList = rawType.filter((t): t is string => typeof t === "string");
  const hasNull = typeList.includes("null");
  const nonNull = typeList.filter((t) => t !== "null");

  if (nonNull.length === 0) {
    return hasNull ? Type.Null(opts) : Type.Any(opts);
  }
  if (nonNull.length === 1) {
    const inner = convertJsonSchemaToTypebox(
      { ...schema, type: nonNull[0] },
      ctx.rootDefs,
      ctx.effectiveRoot,
      ctx.seenRefs,
    );
    return hasNull ? Type.Union(orderUnionMembers([Type.Null(), inner]), opts) : inner;
  }
  const members: TSchema[] = nonNull.map((t) =>
    convertJsonSchemaToTypebox(
      { ...schema, type: t },
      ctx.rootDefs,
      ctx.effectiveRoot,
      ctx.seenRefs,
    ),
  );
  if (hasNull) {
    members.unshift(Type.Null());
  }
  return Type.Union(orderUnionMembers(members), opts);
}

/**
 * Convert one tuple rest schema (an object schema or a boolean) to a TypeBox schema.
 * Any other value (`undefined`, `null`, a number, a string, an array) is not a schema
 * keyword: later positions stay unconstrained instead of inheriting the closed default.
 */
function convertTupleRestSchema(rest: unknown, ctx: ConversionContext): TSchema | boolean {
  if (typeof rest === "boolean") {
    return rest;
  }
  if (isPlainObject(rest)) {
    return convertJsonSchemaToTypebox(rest, ctx.rootDefs, ctx.effectiveRoot, ctx.seenRefs);
  }
  return true;
}

/**
 * Add a tuple's rest schema to its TypeBox options as `additionalItems`.
 * WHY: `Type.Tuple` forces `additionalItems: false`, so a variadic tuple such as
 * `{ prefixItems: [{ type: "string" }], items: { type: "integer" } }` (`[string, ...integer[]]`)
 * rejects every rest element with `schema is false` in Pi's `validateToolArguments`.
 * TypeBox types `TTuple.additionalItems` as the literal `false` and `Type.TupleOptions()`
 * drops the key, so this override is runtime-only: any `Type.Instantiate`-style rebuild of a
 * tuple loses it and has to re-apply it. The rest schema is also validated but never
 * `Value.Convert`-coerced — TypeBox's tuple converter only visits the declared positions —
 * so `["ls", "1"]` stays a string and is rejected where a plain array would coerce it.
 */
function withTupleRestSchema(
  rest: unknown,
  opts: Record<string, unknown>,
  ctx: ConversionContext,
): Record<string, unknown> {
  return { ...opts, additionalItems: convertTupleRestSchema(rest, ctx) };
}

function convertArraySchema(
  schema: Record<string, unknown>,
  opts: Record<string, unknown>,
  ctx: ConversionContext,
): TSchema {
  const prefixItems = Array.isArray(schema["prefixItems"])
    ? (schema["prefixItems"] as unknown[])
    : undefined;
  const tupleItems =
    prefixItems ?? (Array.isArray(schema["items"]) ? (schema["items"] as unknown[]) : undefined);
  if (tupleItems) {
    return Type.Tuple(
      tupleItems.map((item) =>
        convertJsonSchemaToTypebox(
          item as RawJsonSchema,
          ctx.rootDefs,
          ctx.effectiveRoot,
          ctx.seenRefs,
        ),
      ),
      withTupleRestSchema(tupleRestKeyword(prefixItems !== undefined, schema), opts, ctx),
    );
  }
  const items = schema["items"];
  return Type.Array(
    isSchemaValue(items)
      ? convertJsonSchemaToTypebox(
          items,
          ctx.rootDefs,
          ctx.effectiveRoot,
          ctx.seenRefs,
        )
      : Type.Unknown(),
    opts,
  );
}

function applyAdditionalPropertiesOption(
  additionalProperties: unknown,
  droppedInvalidPattern: boolean,
  objOpts: Record<string, unknown>,
  ctx: ConversionContext,
): void {
  // WHY: If a non-`/u` `patternProperties` key had to be omitted, enforcing `additionalProperties: false`
  // or a subschema would falsely reject valid keys matching the dropped pattern.
  if (droppedInvalidPattern && additionalProperties !== true) {
    return;
  }
  if (typeof additionalProperties === "boolean") {
    objOpts["additionalProperties"] = additionalProperties;
  } else if (isPlainObject(additionalProperties)) {
    objOpts["additionalProperties"] = convertJsonSchemaToTypebox(
      additionalProperties,
      ctx.rootDefs,
      ctx.effectiveRoot,
      ctx.seenRefs,
    );
  }
}

function applyObjectKeywordOptions(
  schema: Record<string, unknown>,
  objOpts: Record<string, unknown>,
  ctx: ConversionContext,
): void {
  const { patternProperties, droppedInvalidPattern } = convertPatternProperties(
    schema["patternProperties"],
    (sub) =>
      convertJsonSchemaToTypebox(
        sub as RawJsonSchema,
        ctx.rootDefs,
        ctx.effectiveRoot,
        ctx.seenRefs,
      ),
    isValidUnicodePattern,
  );
  if (patternProperties) {
    objOpts["patternProperties"] = patternProperties;
  }
  applyAdditionalPropertiesOption(
    schema["additionalProperties"],
    droppedInvalidPattern,
    objOpts,
    ctx,
  );
  if (isSchemaValue(schema["propertyNames"])) {
    objOpts["propertyNames"] = convertJsonSchemaToTypebox(
      schema["propertyNames"],
      ctx.rootDefs,
      ctx.effectiveRoot,
      ctx.seenRefs,
    );
  }
  const dependentRequired = convertDependentRequired(schema["dependentRequired"]);
  if (dependentRequired) {
    objOpts["dependentRequired"] = dependentRequired;
  }
}

function convertObjectSchema(
  schema: Record<string, unknown>,
  opts: Record<string, unknown>,
  ctx: ConversionContext,
): TSchema {
  const merge = collectObjectSchemaMembers(schema, ctx);

  let allOfSchemas: TSchema[] | undefined;
  if (Array.isArray(schema["allOf"])) {
    allOfSchemas = (schema["allOf"] as unknown[]).map((sub) =>
      convertJsonSchemaToTypebox(
        sub as RawJsonSchema,
        ctx.rootDefs,
        ctx.effectiveRoot,
        ctx.seenRefs,
      ),
    );
  }

  const propEntries: Array<[string, TSchema]> = [];
  for (const [key, entry] of Object.entries(merge.properties)) {
    const converted = convertJsonSchemaToTypebox(
      entry.schema,
      ctx.rootDefs,
      ctx.effectiveRoot,
      entry.seenRefs,
    );
    propEntries.push([key, merge.required.has(key) ? converted : markSchemaOptional(converted)]);
  }
  // WHY: `Object.fromEntries` defines properties via `CreateDataProperty` instead of `[[Set]]`,
  // so an own `"__proto__"` key becomes an own property instead of mutating `props`'s prototype.
  const props = Object.fromEntries(propEntries);

  const objOpts: Record<string, unknown> = { ...opts };
  applyObjectKeywordOptions(schema, objOpts, ctx);

  if (merge.required.size > 0) {
    objOpts["required"] = Array.from(merge.required);
  }

  if (Array.isArray(schema["oneOf"])) {
    objOpts["oneOf"] = orderUnionMembers(
      (schema["oneOf"] as unknown[]).map((sub) =>
        convertJsonSchemaToTypebox(
          sub as RawJsonSchema,
          ctx.rootDefs,
          ctx.effectiveRoot,
          ctx.seenRefs,
        ),
      ),
    );
  }
  if (Array.isArray(schema["anyOf"])) {
    objOpts["anyOf"] = orderUnionMembers(
      (schema["anyOf"] as unknown[]).map((sub) =>
        convertJsonSchemaToTypebox(
          sub as RawJsonSchema,
          ctx.rootDefs,
          ctx.effectiveRoot,
          ctx.seenRefs,
        ),
      ),
    );
  }
  if (allOfSchemas) {
    objOpts["allOf"] = allOfSchemas;
  }

  // WHY: Always emit Type.Object(props, objOpts) even when `props` is empty (`{}`)
  // so empty object schemas serialize as `{ type: "object", properties: {} }`
  // rather than `Type.Record` (`patternProperties`), which Gemini and OpenAI reject.
  return Type.Object(props, objOpts);
}

const PRIMITIVE_FACTORIES: Record<string, (opts: Record<string, unknown>) => TSchema> = {
  string: Type.String,
  number: Type.Number,
  integer: Type.Integer,
  boolean: Type.Boolean,
  null: Type.Null,
};

function convertTypedSchema(
  type: string | undefined,
  schema: Record<string, unknown>,
  opts: Record<string, unknown>,
  ctx: ConversionContext,
): TSchema {
  if (type && Object.hasOwn(PRIMITIVE_FACTORIES, type)) {
    return PRIMITIVE_FACTORIES[type]!(opts);
  }
  if (type === "array") {
    return convertArraySchema(schema, opts, ctx);
  }
  if (type === "object") {
    return convertObjectSchema(schema, opts, ctx);
  }
  return Type.Any(opts);
}

function resolveNonTypedSchema(
  schema: Record<string, unknown>,
  opts: Record<string, unknown>,
  ctx: ConversionContext,
): TSchema | null {
  const preType = convertPreTypeSchema(schema, opts);
  if (preType) {
    return preType;
  }
  const rawType = schema["type"];
  if (Array.isArray(rawType)) {
    return convertMultiTypeSchema(schema, rawType, opts, ctx);
  }
  return null;
}

function convertNonRefSchema(
  schema: Record<string, unknown>,
  opts: Record<string, unknown>,
  ctx: ConversionContext,
): TSchema {
  const schemaOpts = attachNotOption(schema, opts, ctx);
  const nonTyped = resolveNonTypedSchema(schema, schemaOpts, ctx);
  if (nonTyped) {
    return nonTyped;
  }

  const type = inferSchemaType(schema, ctx);
  if (type !== "object" && type !== "array") {
    const combinator = convertCombinatorSchema(schema, type, schemaOpts, ctx);
    if (combinator) {
      return combinator;
    }
  }

  return convertTypedSchema(type, schema, schemaOpts, ctx);
}

/**
 * Convert a JSON Schema object (or boolean schema) to a TypeBox schema.
 * Handles the common subset used by real-world MCP servers:
 *   - Primitives (string, number, integer, boolean, null) and boolean schemas (`true` / `false`)
 *   - Arrays, tuples (prefixItems / array items, with a variadic `items` after
 *     `prefixItems` or `additionalItems` after a draft-07 tuple), objects
 *     (with required/optional/additionalProperties/patternProperties/propertyNames/dependentRequired)
 *   - Enums and const (primitive, object/array, empty `enum: []`, and nullable enums)
 *   - Nullable and multi-type arrays ("type": ["string", "null"]) with Type.Null() ordered first
 *   - Cycle-safe $ref (#, #/$defs/, #/definitions/, and arbitrary RFC 6901 JSON Pointers)
 *     with JSON Schema 2020-12 sibling keywords
 *   - `not`, oneOf / anyOf → TypeBox Union
 *   - allOf → TypeBox Intersect; when it composes object sub-schemas or `$ref`s to
 *     object definitions, an object schema with merged `properties` / `required`
 *     (recursing through nested `allOf` and chained `$ref`s) that keeps the members
 * Falls back to Type.Any() for unresolvable $ref, recursive cycles, or missing type.
 */
export function convertJsonSchemaToTypebox(
  schema: RawJsonSchema,
  defs?: Record<string, RawJsonSchema>,
  rootSchema?: Record<string, unknown>,
  seenRefs: ReadonlySet<string> = new Set(),
): TSchema {
  if (!isPlainObject(schema)) {
    return schema === false ? buildNeverSchema({}) : Type.Any();
  }

  const effectiveRoot = rootSchema ?? schema;
  const opts = extractSchemaOptions(schema);

  // Extract $defs / definitions for $ref resolution (carried through recursive calls)
  const localDefs = (schema["$defs"] ?? schema["definitions"]) as
    | Record<string, RawJsonSchema>
    | undefined;
  const rootDefs: Record<string, RawJsonSchema> = {
    ...(isPlainObject(localDefs) ? localDefs : {}),
    ...defs,
  };

  const ctx: ConversionContext = { rootDefs, effectiveRoot, seenRefs };
  if (typeof schema["$ref"] === "string") {
    return convertRefSchema(schema["$ref"], schema, opts, ctx);
  }
  return convertNonRefSchema(schema, opts, ctx);
}
