/**
 * Unit tests for src/tool-bridge.ts
 * Tests schema conversion, tool naming, content conversion, and bridge logic.
 */

import { describe, it } from "node:test";
import assert from "node:assert/strict";
import type { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { ErrorCode, McpError as SdkMcpError } from "@modelcontextprotocol/sdk/types.js";
import type { ToolDefinition } from "@earendil-works/pi-coding-agent";
import { AuthRequiredError, McpError } from "../src/errors.js";
import * as Type from "typebox";
import type { TSchema } from "typebox";
import { convertJsonSchemaToTypebox, isValidUnicodePattern } from "../src/schema-convert.js";
import { discoverServerTools, listAllTools } from "../src/tool-discovery.js";
import { setDiagnosticUi } from "../src/debug-log.js";
import { classifyConnectFailure } from "../src/connect-policy.js";
import {
  buildToolName,
  convertMcpContent,
  formatProgressText,
  ToolBridge,
} from "../src/tool-bridge.js";
import {
  buildToolAnnotations,
  buildToolCallContent,
  buildToolCallOutcome,
  buildToolDescription,
  toolErrorText,
} from "../src/tool-content.js";
import {
  buildMcpResultSchema,
  buildMcpScriptResult,
  supportsToolErrorResult,
} from "../src/tool-result.js";
import {
  compareToolsForNameAssignment,
  isLosslessToolName,
  MAX_TOOL_NAME_LEN,
  orderToolsForNameAssignment,
  resolveUniqueToolName,
} from "../src/tool-names.js";

type SchemaTuple = [SchemaJson, SchemaJson, SchemaJson, SchemaJson, ...SchemaJson[]];
type SchemaProps = Record<
  | "name"
  | "age"
  | "address"
  | "city"
  | "zip"
  | "str"
  | "num"
  | "int"
  | "bool"
  | "anyOfStr"
  | "oneOfInt"
  | "filter"
  | "mode"
  | "id"
  | "email"
  | "actor"
  | "host"
  | "limit"
  | "tag"
  | "next"
  | "value"
  | "start"
  | "b"
  | "count"
  | "self"
  | "left"
  | "right"
  | "mirrorId"
  | "containerChild"
  | "escapedRef"
  | "protoRef",
  SchemaJson
> &
  Record<string, SchemaJson>;

interface SchemaJson extends TSchema {
  type?: string;
  description?: string;
  title?: string;
  default?: unknown;
  format?: string;
  pattern?: string;
  minLength?: number;
  maxLength?: number;
  minimum?: number;
  maximum?: number;
  exclusiveMinimum?: number;
  exclusiveMaximum?: number;
  multipleOf?: number;
  minItems?: number;
  maxItems?: number;
  uniqueItems?: boolean;
  minProperties?: number;
  maxProperties?: number;
  const?: unknown;
  required?: string[];
  properties: SchemaProps;
  patternProperties?: Record<string, SchemaJson>;
  additionalProperties: SchemaJson;
  additionalItems?: SchemaJson | boolean;
  items: SchemaJson & SchemaTuple;
  anyOf: SchemaTuple;
  oneOf: SchemaTuple;
  allOf: SchemaTuple;
}

type TestToolDefinition = Omit<ToolDefinition, "description" | "execute"> & {
  description: string;
  execute: (
    toolCallId: string,
    params: Record<string, unknown>,
    signal?: AbortSignal,
    onUpdate?: unknown,
    ctx?: unknown,
  ) => ReturnType<ToolDefinition["execute"]>;
};

// ── Schema Conversion ─────────────────────────────────────────────────────────

describe("convertJsonSchemaToTypebox", () => {
  it("converts string type", () => {
    const schema = convertJsonSchemaToTypebox({ type: "string" }) as SchemaJson;
    assert.equal(schema.type, "string");
  });

  it("converts string with description", () => {
    const schema = convertJsonSchemaToTypebox({
      type: "string",
      description: "A name",
    }) as SchemaJson;
    assert.equal(schema.description, "A name");
  });

  it("converts string enum to Union of Literals", () => {
    const schema = convertJsonSchemaToTypebox({
      type: "string",
      enum: ["json", "text", "yaml"],
    }) as SchemaJson;
    assert.ok(schema.anyOf, "Should be a Union (anyOf)");
    assert.equal(schema.anyOf.length, 3);
    assert.equal(schema.anyOf[0].const, "json");
    assert.equal(schema.anyOf[1].const, "text");
    assert.equal(schema.anyOf[2].const, "yaml");
  });

  it("converts number type", () => {
    const schema = convertJsonSchemaToTypebox({ type: "number" }) as SchemaJson;
    assert.equal(schema.type, "number");
  });

  it("converts integer as Integer", () => {
    const schema = convertJsonSchemaToTypebox({ type: "integer" }) as SchemaJson;
    assert.equal(schema.type, "integer");
  });

  it("converts boolean type", () => {
    const schema = convertJsonSchemaToTypebox({ type: "boolean" }) as SchemaJson;
    assert.equal(schema.type, "boolean");
  });

  it("converts array type", () => {
    const schema = convertJsonSchemaToTypebox({
      type: "array",
      items: { type: "string" },
    }) as SchemaJson;
    assert.equal(schema.type, "array");
  });

  it("converts object type with required and optional properties", () => {
    const schema = convertJsonSchemaToTypebox({
      type: "object",
      properties: {
        name: { type: "string" },
        age: { type: "number" },
      },
      required: ["name"],
    }) as SchemaJson;
    assert.ok(schema.properties, "Should have properties");
    // TypeBox (Pi's version) expresses optionality via the `required` array,
    // not via Symbol modifiers. 'name' is required, 'age' is optional.
    assert.ok(schema.required?.includes("name"), "'name' should be in required[]");
    assert.ok(!schema.required?.includes("age"), "'age' should NOT be in required[]");
  });

  it("converts nested objects recursively", () => {
    const schema = convertJsonSchemaToTypebox({
      type: "object",
      properties: {
        address: {
          type: "object",
          properties: { city: { type: "string" } },
          required: ["city"],
        },
      },
      required: ["address"],
    }) as SchemaJson;
    assert.ok(schema.properties, "Should have properties");
    const inner = schema.properties.address;
    assert.ok(inner.properties, "Nested object should have properties");
  });

  it("falls back to Any for unknown type", () => {
    const schema = convertJsonSchemaToTypebox({ type: "unknown-type" }) as SchemaJson;
    // Any schema has no specific type field — check it doesn't throw and returns object
    assert.ok(typeof schema === "object");
  });

  it("converts oneOf to Union", () => {
    const schema = convertJsonSchemaToTypebox({
      oneOf: [{ type: "string" }, { type: "number" }],
    }) as SchemaJson;
    assert.ok(schema.anyOf, "oneOf should produce a Union (anyOf)");
    assert.equal(schema.anyOf.length, 2);
    assert.equal(schema.anyOf[0].type, "string");
    assert.equal(schema.anyOf[1].type, "number");
  });

  it("converts anyOf to Union with Null ordered first", () => {
    const schema = convertJsonSchemaToTypebox({
      anyOf: [{ type: "boolean" }, { type: "null" }],
    }) as SchemaJson;
    assert.ok(schema.anyOf, "anyOf should produce a Union");
    assert.equal(schema.anyOf.length, 2);
    assert.equal(schema.anyOf[0].type, "null");
    assert.equal(schema.anyOf[1].type, "boolean");

    const withNonArrayOneOf = convertJsonSchemaToTypebox({
      oneOf: "invalid-non-array",
      anyOf: [{ type: "string" }, { type: "null" }],
    }) as SchemaJson;
    assert.equal(withNonArrayOneOf.anyOf.length, 2);
    assert.equal(withNonArrayOneOf.anyOf[0].type, "null");
    assert.equal(withNonArrayOneOf.anyOf[1].type, "string");
  });

  it("converts object-composing allOf to an object that keeps the Intersect members", () => {
    const schema = convertJsonSchemaToTypebox({
      allOf: [
        { type: "object", properties: { name: { type: "string" } }, required: ["name"] },
        { type: "object", properties: { age: { type: "number" } }, required: ["age"] },
      ],
    }) as SchemaJson;
    assert.equal(schema.type, "object");
    assert.equal(schema.properties.name.type, "string");
    assert.equal(schema.properties.age.type, "number");
    assert.deepEqual(schema.required, ["name", "age"]);
    assert.ok(schema.allOf, "allOf members are preserved (Intersect semantics)");
    assert.equal(schema.allOf.length, 2);
  });

  it("infers an object schema when allOf composes object sub-schemas or $refs without repeating type", async () => {
    const { validateToolArguments } = await import("@earendil-works/pi-ai");
    const defs = {
      Pagination: {
        type: "object",
        properties: {
          limit: { type: "integer", minimum: 1 },
          tag: { type: "string" },
        },
      },
    };
    const wrapper = {
      allOf: [
        { $ref: "#/$defs/Pagination" },
        { properties: { str: { type: "string" } }, required: ["str"] },
      ],
    };
    const implicit = convertJsonSchemaToTypebox({
      type: "object",
      properties: { filter: wrapper },
      required: ["filter"],
      $defs: defs,
    }) as SchemaJson;
    const filter = implicit.properties.filter;
    assert.equal(filter.type, "object", "allOf of objects must infer type: object");
    assert.equal(filter.properties.limit.type, "integer");
    assert.equal(filter.properties.limit.minimum, 1);
    assert.equal(filter.properties.tag.type, "string");
    assert.equal(filter.properties.str.type, "string");
    assert.deepEqual(filter.required, ["str"]);
    assert.ok(Array.isArray(filter.allOf), "allOf members are preserved");

    // End-to-end Pi validation: optional nulls inside the allOf-composed object are
    // stripped by normalizeOptionalNulls instead of coerced into 0 / "" by Value.Convert.
    const validated = validateToolArguments(
      { name: "search", description: "search", parameters: implicit },
      {
        type: "toolCall",
        id: "call_1",
        name: "search",
        arguments: { filter: { limit: null, tag: null, str: "hello" } },
      },
    );
    assert.deepEqual(validated, { filter: { str: "hello" } });

    // The wrapper converts identically whether or not it repeats `type: "object"`.
    const explicit = convertJsonSchemaToTypebox({
      type: "object",
      properties: { filter: { type: "object", ...wrapper } },
      required: ["filter"],
      $defs: defs,
    }) as SchemaJson;
    assert.deepEqual(filter, explicit.properties.filter);

    // A top-level allOf tool schema keeps `properties` for provider adapters that
    // build `input_schema` from `schema.properties`.
    const topLevel = convertJsonSchemaToTypebox({
      allOf: [{ $ref: "#/$defs/Pagination" }, { properties: { str: { type: "string" } } }],
      $defs: defs,
    }) as SchemaJson;
    assert.equal(topLevel.type, "object");
    assert.equal(topLevel.properties.limit.type, "integer");
    assert.equal(topLevel.properties.str.type, "string");
  });

  it("flattens nested allOf chains, chained $ref definitions, and sibling properties alongside $ref", () => {
    const schema = convertJsonSchemaToTypebox({
      allOf: [
        {
          allOf: [
            {
              $ref: "#/$defs/Base",
              properties: { str: { type: "string" } },
              required: ["str"],
            },
            { properties: { id: { type: "string" } }, required: ["id"] },
          ],
        },
        { properties: { mode: { type: "string" } } },
      ],
      $defs: {
        Base: { $ref: "#/$defs/Root" },
        Root: {
          type: "object",
          properties: { num: { type: "integer" } },
          required: ["num"],
        },
      },
    }) as SchemaJson;
    assert.equal(schema.type, "object");
    assert.equal(schema.properties.num.type, "integer");
    assert.equal(schema.properties.str.type, "string");
    assert.equal(schema.properties.id.type, "string");
    assert.equal(schema.properties.mode.type, "string");
    assert.deepEqual([...(schema.required ?? [])].sort(), ["id", "num", "str"]);
  });

  it("terminates on allOf $ref cycles (including recursive allOf-wrapped $ref properties) and leaves non-object allOf members as an Intersect", () => {
    const cyclic = convertJsonSchemaToTypebox({
      allOf: [{ $ref: "#/$defs/A" }],
      $defs: {
        A: { allOf: [{ $ref: "#/$defs/B" }] },
        B: { allOf: [{ $ref: "#/$defs/A" }, { properties: { id: { type: "string" } } }] },
      },
    }) as SchemaJson;
    assert.equal(cyclic.type, "object");
    assert.equal(cyclic.properties.id.type, "string");

    // Recursive Pydantic/OpenAPI field (`allOf: [{ $ref }]` inside merged properties)
    // and root `#` self-reference inside `allOf` must terminate without stack overflow.
    const recursiveNode = convertJsonSchemaToTypebox({
      type: "object",
      properties: {
        start: { allOf: [{ $ref: "#/$defs/Node" }] },
      },
      $defs: {
        Node: {
          type: "object",
          properties: {
            value: { type: "string" },
            next: {
              allOf: [{ $ref: "#/$defs/Node" }],
              description: "Next node in list",
            },
          },
        },
      },
    }) as SchemaJson;
    assert.equal(recursiveNode.properties.start.type, "object");
    assert.equal(recursiveNode.properties.start.properties.value.type, "string");
    assert.equal(recursiveNode.properties.start.properties.next.description, "Next node in list");

    const rootCyclicAllOf = convertJsonSchemaToTypebox({
      type: "object",
      properties: {
        self: { allOf: [{ $ref: "#" }] },
      },
    }) as SchemaJson;
    assert.equal(rootCyclicAllOf.type, "object");
    assert.equal(rootCyclicAllOf.properties.self.type, "object");

    // Junk members and unresolvable $refs are skipped, not fatal; sibling properties on an
    // unresolvable $ref member still infer an object schema.
    const mixed = convertJsonSchemaToTypebox({
      allOf: [
        "not-a-schema",
        { $ref: "#/$defs/Missing", properties: { id: { type: "string" } } },
      ],
    }) as SchemaJson;
    assert.equal(mixed.type, "object");
    assert.equal(mixed.properties.id.type, "string");

    const notObjects = convertJsonSchemaToTypebox({
      allOf: [{ type: "string" }, { minLength: 2 }],
    }) as SchemaJson;
    assert.equal(notObjects.type, undefined, "primitive allOf must stay a bare Intersect");
    assert.equal(notObjects.properties, undefined);
    assert.equal(notObjects.allOf.length, 2);
  });

  it("resolves $ref to #/$defs/", () => {
    const schema = convertJsonSchemaToTypebox({
      $ref: "#/$defs/MyString",
      $defs: { MyString: { type: "string" } },
    }) as SchemaJson;
    assert.equal(schema.type, "string", "$ref should resolve to the referenced type");
  });

  it("resolves $ref to #/definitions/", () => {
    const schema = convertJsonSchemaToTypebox({
      $ref: "#/definitions/Foo",
      definitions: { Foo: { type: "boolean" } },
    }) as SchemaJson;
    assert.equal(schema.type, "boolean");
  });

  it("resolves $ref with description passthrough", () => {
    const schema = convertJsonSchemaToTypebox({
      $ref: "#/$defs/Inner",
      description: "A description from the ref",
      $defs: { Inner: { type: "string" } },
    }) as SchemaJson;
    assert.equal(schema.type, "string");
    assert.equal(schema.description, "A description from the ref");
  });

  it("falls back to Any for unresolvable $ref", () => {
    const schema = convertJsonSchemaToTypebox({ $ref: "#/definitions/NonExistent" }) as SchemaJson;
    assert.ok(typeof schema === "object");
  });

  it("falls back to Any for external $ref", () => {
    const schema = convertJsonSchemaToTypebox({ $ref: "external-schema.json#/Foo" }) as SchemaJson;
    assert.ok(typeof schema === "object");
  });

  it("percent-decodes RFC 6901 §6 fragment tokens so encoded $defs names resolve", () => {
    const schema = convertJsonSchemaToTypebox({
      type: "object",
      properties: {
        response: { $ref: "#/$defs/Response%5BItem%5D" },
        profile: { $ref: "#/$defs/User%20Profile" },
      },
      required: ["response", "profile"],
      $defs: {
        "Response[Item]": {
          type: "object",
          properties: { total: { type: "integer" } },
          required: ["total"],
        },
        "User Profile": {
          type: "object",
          properties: { username: { type: "string" } },
          required: ["username"],
        },
      },
    }) as SchemaJson;
    const props = schema.properties as Record<string, SchemaJson>;
    assert.equal(props.response?.type, "object", "%5B/%5D must decode to the generic def name");
    assert.equal(
      (props.response?.properties as Record<string, SchemaJson>).total?.type,
      "integer",
      "resolved def must keep its own properties",
    );
    assert.equal(props.profile?.type, "object", "%20 must decode to a space");
    assert.equal(
      (props.profile?.properties as Record<string, SchemaJson>).username?.type,
      "string",
    );
  });

  it("decodes a fragment token before unescaping §4 escapes (§6 encoding wraps the pointer)", () => {
    const schema = convertJsonSchemaToTypebox({
      $ref: "#/$defs/a%7E1b",
      $defs: { "a/b": { type: "string" }, "a~1b": { type: "boolean" } },
    }) as SchemaJson;
    // "%7E1" is the encoded escape sequence "~1", which §4 turns into "/" -- so this points at
    // the key "a/b", not at a literal "a~1b" key. Decoding after unescaping would pick the wrong one.
    assert.equal(schema.type, "string", "%7E1 must decode to ~1 and then unescape to /");
  });

  it("treats a malformed percent escape in a fragment as a literal token instead of throwing", () => {
    const schema = convertJsonSchemaToTypebox({
      type: "object",
      properties: {
        literal: { $ref: "#/$defs/Bad%ZZName" },
        unknown: { $ref: "#/$defs/Lost%E0%A4%A" },
      },
      $defs: { "Bad%ZZName": { type: "string" } },
    }) as SchemaJson;
    const props = schema.properties as Record<string, SchemaJson>;
    assert.equal(props.literal?.type, "string", "malformed escapes fall back to the raw token");
    assert.deepEqual(props.unknown, {}, "an unresolvable malformed ref still degrades to Any");
  });

  it("decodes percent-encoded traversal segments, not just the $defs name", () => {
    const schema = convertJsonSchemaToTypebox({
      $ref: "#/$defs/Envelope%20Props/properties/user%2Dname",
      $defs: {
        "Envelope Props": { type: "object", properties: { "user-name": { type: "integer" } } },
      },
    }) as SchemaJson;
    assert.equal(schema.type, "integer", "nested pointer segments decode independently");
  });

  it("reads an encoded slash as a key first, then as a separator", () => {
    const literalKey = convertJsonSchemaToTypebox({
      $ref: "#/$defs/a%2Fb",
      $defs: { "a/b": { type: "string" }, a: { b: { type: "integer" } } },
    }) as SchemaJson;
    // The pointer is split before decoding, so "%2F" reaches the definition keyed "a/b" — a key
    // containing "/" is spelled "~1" in pointer form, so this is the ordinary reading.
    assert.equal(literalKey.type, "string");

    const separator = convertJsonSchemaToTypebox({
      $ref: "#/$defs/a%2Fb",
      $defs: { a: { b: { type: "integer" } } },
    }) as SchemaJson;
    // A resolver that decodes the whole fragment before splitting sees a separator here; the
    // fallback reaches the subtree instead of degrading the schema to Any.
    assert.equal(separator.type, "integer");
  });

  it("resolves the official JSON-Schema-Test-Suite escaped-pointer cases", () => {
    // draft2020-12/ref.json: "escaped pointer ref" and "refs with quote".
    const escaped = convertJsonSchemaToTypebox({
      type: "object",
      properties: {
        tilde: { $ref: "#/$defs/tilde~0field" },
        slash: { $ref: "#/$defs/slash~1field" },
        percent: { $ref: "#/$defs/percent%25field" },
      },
      $defs: {
        "tilde~field": { type: "integer" },
        "slash/field": { type: "integer" },
        "percent%field": { type: "integer" },
      },
    }) as SchemaJson;
    const props = escaped.properties as Record<string, SchemaJson>;
    for (const key of ["tilde", "slash", "percent"]) {
      assert.equal(props[key]?.type, "integer", `$ref for "${key}" must resolve`);
    }

    const quote = convertJsonSchemaToTypebox({
      type: "object",
      properties: { 'foo"bar': { $ref: "#/$defs/foo%22bar" } },
      $defs: { 'foo"bar': { type: "number" } },
    }) as SchemaJson;
    const quoted = quote.properties as Record<string, SchemaJson>;
    assert.equal(quoted['foo"bar']?.type, "number", "%22 must decode to a double quote");
  });

  it("decodes escaped tildes (%7E0 -> ~) and multibyte UTF-8 in a token", () => {
    const tilde = convertJsonSchemaToTypebox({
      $ref: "#/$defs/a%7E0b",
      $defs: { "a~b": { type: "boolean" }, "a~0b": { type: "string" } },
    }) as SchemaJson;
    assert.equal(tilde.type, "boolean", "%7E0 must decode to ~0 and then unescape to ~");

    const multibyte = convertJsonSchemaToTypebox({
      $ref: "#/$defs/caf%C3%A9",
      $defs: { café: { type: "integer" } },
    }) as SchemaJson;
    assert.equal(multibyte.type, "integer", "multi-byte escapes decode as one code point");
  });

  it("falls back to the undecoded token when a server emits a literal % in a definition name", () => {
    const schema = convertJsonSchemaToTypebox({
      type: "object",
      properties: { raw: { $ref: "#/$defs/with%20literal" } },
      $defs: { "with%20literal": { type: "string" } },
    }) as SchemaJson;
    // "with%20literal" decodes to "with literal" and misses; the raw token must still be tried,
    // because a server that skips §6 encoding would otherwise lose the schema it used to get.
    assert.equal((schema.properties as Record<string, SchemaJson>).raw?.type, "string");
  });

  it("handles nullable types: {type: ['string', 'null']} with Null first to prevent Value.Convert coercion", async () => {
    const { Value } = await import("typebox/value");
    const schema = convertJsonSchemaToTypebox({
      type: "object",
      properties: {
        str: { type: ["string", "null"] },
        num: { type: ["number", "null"] },
        int: { type: ["integer", "null"] },
        bool: { type: ["boolean", "null"] },
        anyOfStr: { anyOf: [{ type: "string" }, { type: "null" }] },
        oneOfInt: { oneOf: [{ type: "integer" }, { type: "null" }] },
        filter: { anyOf: [{ $ref: "#/$defs/Filter" }, { type: "null" }] },
        mode: { enum: ["a", "b", null] },
      },
      required: ["str", "num", "int", "bool", "anyOfStr", "oneOfInt", "filter", "mode"],
      $defs: {
        Filter: {
          type: "object",
          properties: { tag: { type: "string" } },
        },
      },
    }) as SchemaJson;

    assert.equal(schema.properties.str.anyOf[0].type, "null");
    assert.equal(schema.properties.str.anyOf[1].type, "string");
    assert.equal(schema.properties.num.anyOf[0].type, "null");
    assert.equal(schema.properties.num.anyOf[1].type, "number");
    assert.equal(schema.properties.int.anyOf[0].type, "null");
    assert.equal(schema.properties.int.anyOf[1].type, "integer");
    assert.equal(schema.properties.bool.anyOf[0].type, "null");
    assert.equal(schema.properties.bool.anyOf[1].type, "boolean");
    assert.equal(schema.properties.anyOfStr.anyOf[0].type, "null");
    assert.equal(schema.properties.oneOfInt.anyOf[0].type, "null");
    assert.equal(schema.properties.filter.anyOf[0].type, "null");
    assert.equal(schema.properties.mode.anyOf[0].type, "null");

    const convertedNulls = Value.Convert(schema, {
      str: null,
      num: null,
      int: null,
      bool: null,
      anyOfStr: null,
      oneOfInt: null,
      filter: null,
      mode: null,
    });
    assert.deepEqual(convertedNulls, {
      str: null,
      num: null,
      int: null,
      bool: null,
      anyOfStr: null,
      oneOfInt: null,
      filter: null,
      mode: null,
    });
  });

  it("handles multi-type arrays such as ['string', 'number'] and ['string', 'number', 'null']", () => {
    const twoTypes = convertJsonSchemaToTypebox({
      type: ["string", "number"],
      description: "String or number ID",
    }) as SchemaJson;
    assert.ok(Array.isArray(twoTypes.anyOf));
    assert.equal(twoTypes.anyOf.length, 2);
    assert.equal(twoTypes.anyOf[0].type, "string");
    assert.equal(twoTypes.anyOf[1].type, "number");
    assert.equal(twoTypes.description, "String or number ID");

    const withNull = convertJsonSchemaToTypebox({
      type: ["string", "number", "null"],
    }) as SchemaJson;
    assert.equal(withNull.anyOf.length, 3);
    assert.equal(withNull.anyOf[0].type, "null");
    assert.equal(withNull.anyOf[1].type, "string");
    assert.equal(withNull.anyOf[2].type, "number");

    const onlyNull = convertJsonSchemaToTypebox({
      type: ["null"],
      description: "Null only",
    }) as SchemaJson;
    assert.equal(onlyNull.type, "null");
    assert.equal(onlyNull.description, "Null only");
  });

  it("handles null input gracefully", () => {
    const schema = convertJsonSchemaToTypebox(null as unknown as Record<string, unknown>) as SchemaJson;
    assert.ok(typeof schema === "object");
  });

  it("handles empty object schema (no properties)", () => {
    const result = convertJsonSchemaToTypebox({ type: "object" }) as SchemaJson;
    assert.equal(result.type, "object");
    assert.deepEqual(result.properties, {});
    assert.equal(result.patternProperties, undefined);
  });

  it("preserves object properties when top-level anyOf/oneOf/allOf is present and infers implicit objects/arrays", () => {
    const objWithAnyOf = convertJsonSchemaToTypebox({
      type: "object",
      properties: {
        id: { type: "string" },
        email: { type: "string" },
      },
      anyOf: [{ required: ["id"] }, { required: ["email"] }],
    }) as SchemaJson;
    assert.equal(objWithAnyOf.type, "object");
    assert.equal(objWithAnyOf.properties.id.type, "string");
    assert.equal(objWithAnyOf.properties.email.type, "string");
    assert.ok(Array.isArray(objWithAnyOf.anyOf));
    assert.deepEqual(objWithAnyOf.anyOf[0].required, ["id"]);
    assert.deepEqual(objWithAnyOf.anyOf[1].required, ["email"]);

    const objWithOneOf = convertJsonSchemaToTypebox({
      type: "object",
      properties: {
        id: { type: "string" },
        email: { type: "string" },
      },
      oneOf: [{ required: ["id"] }, { required: ["email"] }],
    }) as SchemaJson;
    assert.equal(objWithOneOf.type, "object");
    assert.equal(objWithOneOf.properties.id.type, "string");
    assert.equal(objWithOneOf.properties.email.type, "string");
    assert.ok(Array.isArray(objWithOneOf.oneOf));

    const objWithAllOf = convertJsonSchemaToTypebox({
      type: "object",
      properties: {
        id: { type: "string" },
      },
      required: ["id"],
      allOf: [
        {
          properties: { email: { type: "string" } },
          required: ["email"],
        },
        { $ref: "#/$defs/Audit" },
      ],
      $defs: {
        Audit: {
          type: "object",
          properties: { actor: { type: "string" } },
          required: ["actor"],
        },
      },
    }) as SchemaJson;
    assert.equal(objWithAllOf.type, "object");
    assert.equal(objWithAllOf.properties.id.type, "string");
    assert.equal(objWithAllOf.properties.email.type, "string");
    assert.equal(objWithAllOf.properties.actor.type, "string");
    assert.deepEqual(objWithAllOf.required, ["id", "email", "actor"]);
    assert.ok(Array.isArray(objWithAllOf.allOf));

    const implicitObj = convertJsonSchemaToTypebox({
      properties: { host: { type: "string" } },
      required: ["host"],
      additionalProperties: { type: "integer" },
      minProperties: 1,
      maxProperties: 5,
    }) as SchemaJson;
    assert.equal(implicitObj.type, "object");
    assert.equal(implicitObj.properties.host.type, "string");
    assert.deepEqual(implicitObj.required, ["host"]);
    assert.equal(implicitObj.additionalProperties.type, "integer");
    assert.equal(implicitObj.minProperties, 1);
    assert.equal(implicitObj.maxProperties, 5);

    const implicitArray = convertJsonSchemaToTypebox({
      items: { type: "boolean" },
    }) as SchemaJson;
    assert.equal(implicitArray.type, "array");
    assert.equal(implicitArray.items.type, "boolean");
  });

  it("prevents infinite recursion on deeply nested schemas and cyclic $ref while resolving shared DAG $refs and RFC 6901 pointers", () => {
    let deepSchema: Record<string, unknown> = { type: "string" };
    for (let i = 0; i < 15; i++) {
      deepSchema = { type: "object", properties: { nested: deepSchema }, required: [] };
    }
    assert.doesNotThrow(() => convertJsonSchemaToTypebox(deepSchema));

    // Self-recursive $ref cycle
    const cyclic = convertJsonSchemaToTypebox({
      type: "object",
      properties: {
        value: { type: "string" },
        next: { $ref: "#/$defs/Node" },
      },
      $defs: {
        Node: {
          type: "object",
          properties: {
            value: { type: "string" },
            next: { $ref: "#/$defs/Node" },
          },
        },
      },
    }) as SchemaJson;
    assert.equal(cyclic.type, "object");
    assert.equal(cyclic.properties.next.type, "object");
    assert.equal(cyclic.properties.next.properties.value.type, "string");

    // Mutually recursive $ref cycle (A -> B -> A)
    const mutualCyclic = convertJsonSchemaToTypebox({
      type: "object",
      properties: {
        start: { $ref: "#/$defs/A" },
      },
      $defs: {
        A: {
          type: "object",
          properties: {
            label: { type: "string" },
            b: { $ref: "#/$defs/B" },
          },
        },
        B: {
          type: "object",
          properties: {
            count: { type: "integer" },
            a: { $ref: "#/$defs/A" },
          },
        },
      },
    }) as SchemaJson;
    assert.equal(mutualCyclic.properties.start.type, "object");
    assert.equal(mutualCyclic.properties.start.properties.b.type, "object");
    assert.equal(mutualCyclic.properties.start.properties.b.properties.count.type, "integer");

    // Root "#" reference cycle
    const rootCyclic = convertJsonSchemaToTypebox({
      type: "object",
      properties: {
        self: { $ref: "#" },
      },
    }) as SchemaJson;
    assert.equal(rootCyclic.type, "object");
    assert.equal(rootCyclic.properties.self.type, "object");

    // Shared non-cyclic DAG $ref (must resolve both branches, not treat second as cycle)
    const dag = convertJsonSchemaToTypebox({
      type: "object",
      properties: {
        left: { $ref: "#/$defs/Leaf" },
        right: { $ref: "#/$defs/Leaf" },
      },
      $defs: {
        Leaf: { type: "integer" },
      },
    }) as SchemaJson;
    assert.equal(dag.properties.left.type, "integer");
    assert.equal(dag.properties.right.type, "integer");

    // Multi-segment JSON Pointer (#/$defs/Container/properties/child), array index, & RFC 6901 ~0 / ~1 unescaping
    const multiSegment = convertJsonSchemaToTypebox({
      type: "object",
      properties: {
        source: {
          type: "object",
          properties: {
            nestedId: { type: "integer" },
          },
        },
        mirrorId: { $ref: "#/properties/source/properties/nestedId" },
        containerChild: { $ref: "#/$defs/Container/properties/child" },
        escapedRef: { $ref: "#/$defs/a~1b~0c" },
        protoRef: { $ref: "#/__proto__" },
      },
      $defs: {
        Container: {
          type: "object",
          properties: {
            child: { type: "string" },
          },
        },
        "a/b~c": { type: "boolean" },
      },
    }) as SchemaJson;
    assert.equal(multiSegment.properties.mirrorId.type, "integer");
    assert.equal(multiSegment.properties.containerChild.type, "string");
    assert.equal(multiSegment.properties.escapedRef.type, "boolean");
    assert.equal(multiSegment.properties.protoRef.type, undefined);
  });

  it("supports const, untyped/numeric/nullable enum, tuple items/prefixItems, and validation constraints", () => {
    const constStr = convertJsonSchemaToTypebox({ const: "fixed", description: "Fixed literal" }) as SchemaJson;
    assert.equal(constStr.const, "fixed");
    assert.equal(constStr.description, "Fixed literal");

    const constNull = convertJsonSchemaToTypebox({ const: null }) as SchemaJson;
    assert.equal(constNull.type, "null");

    const untypedEnum = convertJsonSchemaToTypebox({
      enum: ["alpha", 2, true, null],
      description: "Mixed nullable enum",
    }) as SchemaJson;
    assert.equal(untypedEnum.description, "Mixed nullable enum");
    assert.equal(untypedEnum.anyOf.length, 4);
    assert.equal(untypedEnum.anyOf[0].type, "null");
    assert.equal(untypedEnum.anyOf[1].const, "alpha");
    assert.equal(untypedEnum.anyOf[2].const, 2);
    assert.equal(untypedEnum.anyOf[3].const, true);

    const tuplePrefix = convertJsonSchemaToTypebox({
      type: "array",
      prefixItems: [{ type: "string" }, { type: "integer" }],
    }) as SchemaJson;
    assert.equal(tuplePrefix.type, "array");
    assert.equal(Array.isArray(tuplePrefix.items), true);
    assert.equal(tuplePrefix.items[0].type, "string");
    assert.equal(tuplePrefix.items[1].type, "integer");

    const tupleItems = convertJsonSchemaToTypebox({
      type: "array",
      items: [{ type: "boolean" }, { type: "number" }],
    }) as SchemaJson;
    assert.equal(tupleItems.type, "array");
    assert.equal(Array.isArray(tupleItems.items), true);
    assert.equal(tupleItems.items[0].type, "boolean");
    assert.equal(tupleItems.items[1].type, "number");

    const constrainedString = convertJsonSchemaToTypebox({
      type: "string",
      title: "Username",
      default: "anon",
      format: "slug",
      pattern: "^[a-z]+$",
      minLength: 2,
      maxLength: 16,
    }) as SchemaJson;
    assert.equal(constrainedString.title, "Username");
    assert.equal(constrainedString.default, "anon");
    assert.equal(constrainedString.format, "slug");
    assert.equal(constrainedString.pattern, "^[a-z]+$");
    assert.equal(constrainedString.minLength, 2);
    assert.equal(constrainedString.maxLength, 16);

    const constrainedNum = convertJsonSchemaToTypebox({
      type: "number",
      minimum: 1,
      maximum: 100,
      exclusiveMinimum: 0,
      exclusiveMaximum: 101,
      multipleOf: 5,
    }) as SchemaJson;
    assert.equal(constrainedNum.minimum, 1);
    assert.equal(constrainedNum.maximum, 100);
    assert.equal(constrainedNum.exclusiveMinimum, 0);
    assert.equal(constrainedNum.exclusiveMaximum, 101);
    assert.equal(constrainedNum.multipleOf, 5);

    const constrainedArr = convertJsonSchemaToTypebox({
      type: "array",
      items: { type: "string" },
      minItems: 1,
      maxItems: 10,
      uniqueItems: true,
    }) as SchemaJson;
    assert.equal(constrainedArr.minItems, 1);
    assert.equal(constrainedArr.maxItems, 10);
    assert.equal(constrainedArr.uniqueItems, true);
  });

  it("preserves variadic tuple rest schemas for prefixItems/items and draft-07 additionalItems", async () => {
    const { validateToolArguments } = await import("@earendil-works/pi-ai");

    // JSON Schema 2020-12: `prefixItems` + sibling `items` describes [string, ...integer[]].
    const variadic = convertJsonSchemaToTypebox({
      type: "array",
      prefixItems: [{ type: "string" }],
      items: { type: "integer" },
    }) as SchemaJson;
    assert.equal((variadic.additionalItems as SchemaJson).type, "integer");

    // End-to-end Pi validation: rest elements must reach the tuple's rest schema instead of
    // hitting Type.Tuple's default `additionalItems: false` ("schema is false").
    const parameters = convertJsonSchemaToTypebox({
      type: "object",
      properties: {
        command: {
          type: "array",
          prefixItems: [{ type: "string" }],
          items: { type: "integer" },
        },
      },
      required: ["command"],
    });
    const validated = validateToolArguments(
      { name: "run", description: "run", parameters },
      { type: "toolCall", id: "call_1", name: "run", arguments: { command: ["ls", 1, 2] } },
    );
    assert.deepEqual(validated, { command: ["ls", 1, 2] });
    assert.throws(
      () =>
        validateToolArguments(
          { name: "run", description: "run", parameters },
          { type: "toolCall", id: "call_2", name: "run", arguments: { command: ["ls", "nope"] } },
        ),
      /command\.1: must be integer/,
      "rest elements are still validated against the rest schema",
    );
    // Rest elements are validated but not Value.Convert-coerced — TypeBox's tuple converter
    // only walks the declared positions — so "5" is rejected here where a plain array
    // with `items: { type: "integer" }` would have coerced it.
    assert.throws(
      () =>
        validateToolArguments(
          { name: "run", description: "run", parameters },
          { type: "toolCall", id: "call_3", name: "run", arguments: { command: ["ls", "5"] } },
        ),
      /command\.1: must be integer/,
    );

    // `items: true` admits anything, `items: false` closes the tuple, and an absent rest
    // keyword is unconstrained in both drafts (so a lone `prefixItems` is open too).
    const anyRest = convertJsonSchemaToTypebox({
      type: "array",
      prefixItems: [{ type: "string" }],
      items: true,
    }) as SchemaJson;
    assert.equal(anyRest.additionalItems, true);
    const closedRest = convertJsonSchemaToTypebox({
      type: "array",
      prefixItems: [{ type: "string" }],
      items: false,
    }) as SchemaJson;
    assert.equal(closedRest.additionalItems, false);
    const closedTupleParameters = convertJsonSchemaToTypebox({
      type: "object",
      properties: {
        v: { type: "array", prefixItems: [{ type: "string" }], items: false },
      },
      required: ["v"],
    });
    assert.throws(
      () =>
        validateToolArguments(
          { name: "run", description: "run", parameters: closedTupleParameters },
          { type: "toolCall", id: "call_4", name: "run", arguments: { v: ["a", 1] } },
        ),
      /v\.1: schema is false/,
      "an explicit items: false still closes the tuple",
    );
    const noRest = convertJsonSchemaToTypebox({
      type: "array",
      prefixItems: [{ type: "string" }],
    }) as SchemaJson;
    assert.equal(noRest.additionalItems, true);
    const invalidRest = convertJsonSchemaToTypebox({
      type: "array",
      prefixItems: [{ type: "string" }],
      items: 0,
    }) as SchemaJson;
    assert.equal(invalidRest.additionalItems, true, "a non-schema rest value is not a closure");
    const looseTupleParameters = convertJsonSchemaToTypebox({
      type: "object",
      properties: { v: { type: "array", prefixItems: [{ type: "string" }] } },
      required: ["v"],
    });
    assert.deepEqual(
      validateToolArguments(
        { name: "run", description: "run", parameters: looseTupleParameters },
        { type: "toolCall", id: "call_3", name: "run", arguments: { v: ["a", 1] } },
      ),
      { v: ["a", 1] },
      "prefixItems alone leaves the rest of the array unconstrained",
    );

    // Draft-07 tuples carry the rest schema in `additionalItems` next to an array `items`.
    const draft07Rest = convertJsonSchemaToTypebox({
      type: "array",
      items: [{ type: "string" }],
      additionalItems: { type: "boolean" },
    }) as SchemaJson;
    assert.equal((draft07Rest.additionalItems as SchemaJson).type, "boolean");
    const draft07Closed = convertJsonSchemaToTypebox({
      type: "array",
      items: [{ type: "string" }],
      additionalItems: false,
    }) as SchemaJson;
    assert.equal(draft07Closed.additionalItems, false);
    const draft07Loose = convertJsonSchemaToTypebox({
      type: "array",
      items: [{ type: "string" }],
    }) as SchemaJson;
    assert.equal(draft07Loose.additionalItems, true);

    // A rest schema that is a `$ref` resolves against the root `$defs` like any other branch.
    const refRest = convertJsonSchemaToTypebox({
      type: "array",
      prefixItems: [{ type: "string" }],
      items: { $ref: "#/$defs/Cmd" },
      $defs: {
        Cmd: { type: "object", properties: { n: { type: "integer" } }, required: ["n"] },
      },
    }) as SchemaJson;
    const refRestSchema = refRest.additionalItems as SchemaJson;
    assert.equal(refRestSchema.type, "object");
    assert.equal(refRestSchema.properties.n?.type, "integer");

    // End-to-end: the resolved `$ref` rest schema validates rest elements through a real tool.
    const refParameters = convertJsonSchemaToTypebox({
      type: "object",
      properties: {
        v: {
          type: "array",
          prefixItems: [{ type: "string" }],
          items: { $ref: "#/$defs/Cmd" },
        },
      },
      required: ["v"],
      $defs: {
        Cmd: { type: "object", properties: { n: { type: "integer" } }, required: ["n"] },
      },
    });
    assert.deepEqual(
      validateToolArguments(
        { name: "run", description: "run", parameters: refParameters },
        { type: "toolCall", id: "call_5", name: "run", arguments: { v: ["a", { n: 1 }] } },
      ),
      { v: ["a", { n: 1 }] },
    );
    assert.throws(
      () =>
        validateToolArguments(
          { name: "run", description: "run", parameters: refParameters },
          { type: "toolCall", id: "call_6", name: "run", arguments: { v: ["a", { n: "x" }] } },
        ),
      /v\.1\.n: must be integer/,
    );
  });

  it("omits non-Unicode /u or malformed regex patterns while preserving valid /u patterns and constraints (#329)", async () => {
    const { validateToolArguments } = await import("@earendil-works/pi-ai");
    const nonUnicodePatterns = [
      "(?i)^[a-z]+$",
      "\\A[a-z0-9-]+\\z",
      "^[\\w-\\.]+$",
      "([a-z",
    ];

    for (const badPattern of nonUnicodePatterns) {
      assert.equal(isValidUnicodePattern(badPattern), false);
      const converted = convertJsonSchemaToTypebox({
        type: "object",
        properties: {
          direct: {
            type: "string",
            description: "Direct pattern field",
            minLength: 2,
            maxLength: 20,
            pattern: badPattern,
          },
          nested: {
            type: "object",
            properties: { inner: { type: "string", pattern: badPattern } },
            additionalProperties: { type: "string", pattern: badPattern },
          },
          arr: { type: "array", items: { type: "string", pattern: badPattern } },
          tuple: {
            type: "array",
            prefixItems: [{ type: "string", pattern: badPattern }],
            items: { type: "string", pattern: badPattern },
          },
          nullable: { type: ["string", "null"], pattern: badPattern },
          unionField: { anyOf: [{ type: "string", pattern: badPattern }, { type: "integer" }] },
          oneOfField: { oneOf: [{ type: "string", pattern: badPattern }, { type: "boolean" }] },
          allOfField: { allOf: [{ type: "string", pattern: badPattern }] },
          refField: { $ref: "#/$defs/Code" },
        },
        required: ["direct"],
        $defs: {
          Code: { type: "string", minLength: 1, pattern: badPattern },
        },
      }) as SchemaJson;

      const props = converted.properties as Record<string, SchemaJson>;
      assert.equal(props["direct"]?.type, "string");
      assert.equal(props["direct"]?.description, "Direct pattern field");
      assert.equal(props["direct"]?.minLength, 2);
      assert.equal(props["direct"]?.maxLength, 20);
      assert.equal("pattern" in (props["direct"] ?? {}), false);
      assert.equal("pattern" in (props["refField"] ?? {}), false);

      // Must compile and validate via Pi without throwing SyntaxError: Invalid regular expression
      const validated = validateToolArguments(
        { name: "p", description: "p", parameters: converted },
        {
          type: "toolCall",
          id: "call_bad_pat",
          name: "p",
          arguments: {
            direct: "abc",
            nested: { inner: "xyz", extra: "123" },
            arr: ["one"],
            tuple: ["head", "tail"],
            nullable: null,
            unionField: "hello",
            oneOfField: "world",
            allOfField: "ok",
            refField: "c",
          },
        },
      );
      assert.equal((validated as Record<string, unknown>)["direct"], "abc");
    }

    // Valid ECMA-262 /u patterns and empty pattern are preserved and strictly enforced
    assert.equal(isValidUnicodePattern("^[a-z0-9_-]+$"), true);
    assert.equal(isValidUnicodePattern("\\p{L}+"), true);
    assert.equal(isValidUnicodePattern(""), true);
    const validParameters = convertJsonSchemaToTypebox({
      type: "object",
      properties: {
        slug: { type: "string", pattern: "^[a-z0-9_-]+$" },
        letters: { type: "string", pattern: "\\p{L}+" },
        empty: { type: "string", pattern: "" },
      },
      required: ["slug", "letters"],
    }) as SchemaJson;
    const validProps = validParameters.properties as Record<string, SchemaJson>;
    assert.equal(validProps["slug"]?.pattern, "^[a-z0-9_-]+$");
    assert.equal(validProps["letters"]?.pattern, "\\p{L}+");
    assert.equal(validProps["empty"]?.pattern, "");

    assert.deepEqual(
      validateToolArguments(
        { name: "v", description: "v", parameters: validParameters },
        {
          type: "toolCall",
          id: "call_ok",
          name: "v",
          arguments: { slug: "good_1", letters: "Alpha", empty: "anything" },
        },
      ),
      { slug: "good_1", letters: "Alpha", empty: "anything" },
    );
    assert.throws(
      () =>
        validateToolArguments(
          { name: "v", description: "v", parameters: validParameters },
          {
            type: "toolCall",
            id: "call_bad",
            name: "v",
            arguments: { slug: "BAD!", letters: "Alpha" },
          },
        ),
      /slug: must match pattern/,
    );
  });

  it("handles Object.prototype key names in types, properties, allOf, $defs, and optional nested objects (#330)", async () => {
    const { validateToolArguments } = await import("@earendil-works/pi-ai");

    // 1. Prototype-named `type` strings degrade to Type.Any (including optional, required, and union arrays)
    for (const bogusType of ["toString", "constructor", "valueOf", "hasOwnProperty", "__proto__"]) {
      const standalone = convertJsonSchemaToTypebox({ type: bogusType, description: "bogus" }) as SchemaJson;
      assert.equal(standalone.description, "bogus");
      assert.equal(typeof standalone, "object");

      const multiType = convertJsonSchemaToTypebox({ type: [bogusType, "null"] }) as SchemaJson;
      assert.ok(Array.isArray(multiType.anyOf));

      const objWithBogus = convertJsonSchemaToTypebox({
        type: "object",
        properties: {
          opt: { type: bogusType },
          req: { type: bogusType },
        },
        required: ["req"],
      }) as SchemaJson;
      assert.ok(Object.hasOwn(objWithBogus.properties, "opt"));
      assert.ok(Object.hasOwn(objWithBogus.properties, "req"));
    }

    // 2. Object schema with Object.prototype property names at top level, optional nested object, and allOf + $ref
    const rawInputSchema = JSON.parse(`{
      "type": "object",
      "$defs": {
        "__proto__": { "type": "boolean" },
        "toString": { "type": "string" },
        "constructor": { "type": "number" }
      },
      "properties": {
        "toString": { "$ref": "#/$defs/toString" },
        "constructor": { "$ref": "#/$defs/constructor" },
        "hasOwnProperty": { "$ref": "#/$defs/hasOwnProperty" },
        "prototype": { "type": "string" },
        "__proto__": { "$ref": "#/$defs/__proto__" },
        "normal": { "type": "string" },
        "filter": {
          "type": "object",
          "properties": {
            "__proto__": { "type": "boolean" },
            "constructor": { "type": "number" },
            "prototype": { "type": "string" },
            "toString": { "type": "string" }
          },
          "required": ["constructor"]
        }
      },
      "required": ["toString", "constructor"],
      "allOf": [
        {
          "properties": {
            "valueOf": { "type": "integer" }
          }
        }
      ]
    }`) as Record<string, unknown>;

    const converted = convertJsonSchemaToTypebox(rawInputSchema);
    const props = (converted as unknown as { properties: Record<string, unknown> }).properties;
    assert.equal(Object.getPrototypeOf(props), Object.prototype);
    for (const key of [
      "toString",
      "constructor",
      "valueOf",
      "hasOwnProperty",
      "prototype",
      "__proto__",
      "normal",
      "filter",
    ]) {
      assert.equal(Object.hasOwn(props, key), true, `Expected top-level own property "${key}"`);
    }
    // `valueOf` comes from `allOf` flattening; unresolved `#/$defs/hasOwnProperty` degrades to Type.Any
    assert.equal((props["valueOf"] as SchemaJson).type, "integer");
    assert.equal((props["hasOwnProperty"] as SchemaJson).type, undefined);
    assert.equal((props["__proto__"] as SchemaJson).type, "boolean");

    // Optional nested object `filter` MUST retain `__proto__`, `constructor`, and `prototype`
    const filterProps = (props["filter"] as { properties: Record<string, unknown>; required?: string[] }).properties;
    assert.equal(Object.getPrototypeOf(filterProps), Object.prototype);
    for (const key of ["__proto__", "constructor", "prototype", "toString"]) {
      assert.equal(
        Object.hasOwn(filterProps, key),
        true,
        `Expected nested optional object own property "${key}"`,
      );
    }

    // End-to-end validation enforcement (mirrors #330 repro, providing values for optional
    // valueOf/hasOwnProperty per TypeBox's upstream Guard.HasPropertyKey behavior)
    const validArgs = JSON.parse(
      '{"toString":"ok","constructor":42,"valueOf":7,"hasOwnProperty":"yes","__proto__":true}',
    );
    const validated = validateToolArguments(
      { name: "proto_tool", description: "proto_tool", parameters: converted },
      { type: "toolCall", id: "call_proto_ok", name: "proto_tool", arguments: validArgs },
    );
    assert.equal(Object.hasOwn(validated, "__proto__"), true);
    assert.equal((validated as Record<string, unknown>)["toString"], "ok");
    assert.equal((validated as Record<string, unknown>)["constructor"], 42);
    assert.equal((validated as Record<string, unknown>)["valueOf"], 7);
    assert.equal((validated as Record<string, unknown>)["hasOwnProperty"], "yes");

    assert.throws(
      () =>
        validateToolArguments(
          { name: "proto_tool", description: "proto_tool", parameters: converted },
          {
            type: "toolCall",
            id: "call_proto_bad",
            name: "proto_tool",
            arguments: { toString: 999, constructor: "not-a-num" },
          },
        ),
      /constructor: must be number/,
    );
  });

  it("translates Draft-04 / OpenAPI 3.0 boolean exclusiveMinimum and exclusiveMaximum bounds (#347)", async () => {
    const { validateToolArguments } = await import("@earendil-works/pi-ai");

    // Paired `exclusiveMinimum: true` + `minimum` becomes numeric `exclusiveMinimum` without mutating input
    const rawMin: Record<string, unknown> = {
      type: "number",
      minimum: 0,
      exclusiveMinimum: true,
      multipleOf: 0.5,
    };
    const convertedMin = convertJsonSchemaToTypebox(rawMin) as SchemaJson;
    assert.equal(convertedMin.exclusiveMinimum, 0);
    assert.equal(Object.hasOwn(convertedMin, "minimum"), false);
    assert.equal(convertedMin.multipleOf, 0.5);
    assert.deepEqual(rawMin, { type: "number", minimum: 0, exclusiveMinimum: true, multipleOf: 0.5 });
    // Preserves canonical SCHEMA_OPTION_KEYS order (`exclusiveMinimum` before `multipleOf`)
    const minKeys = Object.keys(convertedMin);
    assert.ok(
      minKeys.indexOf("exclusiveMinimum") < minKeys.indexOf("multipleOf"),
      `Expected exclusiveMinimum before multipleOf, got ${minKeys.join(", ")}`,
    );

    // Paired `exclusiveMaximum: true` + `maximum` on integer with both bounds
    const convertedInt = convertJsonSchemaToTypebox({
      type: "integer",
      minimum: 0,
      exclusiveMinimum: true,
      maximum: 10,
      exclusiveMaximum: true,
    }) as SchemaJson;
    assert.equal(convertedInt.type, "integer");
    assert.equal(convertedInt.exclusiveMinimum, 0);
    assert.equal(convertedInt.exclusiveMaximum, 10);
    assert.equal(Object.hasOwn(convertedInt, "minimum"), false);
    assert.equal(Object.hasOwn(convertedInt, "maximum"), false);

    // Boolean `false` keeps inclusive `minimum` / `maximum` and drops the boolean flags
    const convertedInclusive = convertJsonSchemaToTypebox({
      type: "number",
      minimum: 0,
      exclusiveMinimum: false,
      maximum: 10,
      exclusiveMaximum: false,
    }) as SchemaJson;
    assert.equal(convertedInclusive.minimum, 0);
    assert.equal(convertedInclusive.maximum, 10);
    assert.equal(Object.hasOwn(convertedInclusive, "exclusiveMinimum"), false);
    assert.equal(Object.hasOwn(convertedInclusive, "exclusiveMaximum"), false);

    // Orphan boolean `true` (missing or non-numeric bound) is ignored cleanly
    const orphanMissing = convertJsonSchemaToTypebox({
      type: "number",
      exclusiveMinimum: true,
      exclusiveMaximum: true,
    }) as SchemaJson;
    assert.equal(Object.hasOwn(orphanMissing, "exclusiveMinimum"), false);
    assert.equal(Object.hasOwn(orphanMissing, "exclusiveMaximum"), false);

    const orphanNonNumeric = convertJsonSchemaToTypebox({
      type: "number",
      minimum: "0",
      exclusiveMinimum: true,
    }) as SchemaJson;
    assert.equal(Object.hasOwn(orphanNonNumeric, "minimum"), false);
    assert.equal(Object.hasOwn(orphanNonNumeric, "exclusiveMinimum"), false);

    // End-to-end validation via Pi's validateToolArguments across direct, nullable, inclusive, and $ref fields
    const toolParameters = convertJsonSchemaToTypebox({
      type: "object",
      $defs: {
        StrictMax: { type: "number", maximum: 10, exclusiveMaximum: true },
      },
      properties: {
        strictMin: { type: "number", minimum: 0, exclusiveMinimum: true },
        strictInt: {
          type: "integer",
          minimum: 0,
          exclusiveMinimum: true,
          maximum: 10,
          exclusiveMaximum: true,
        },
        inclusive: {
          type: "number",
          minimum: 0,
          exclusiveMinimum: false,
          maximum: 10,
          exclusiveMaximum: false,
        },
        nullableMin: { type: ["number", "null"], minimum: 5, exclusiveMinimum: true },
        refMax: { $ref: "#/$defs/StrictMax" },
      },
    });
    const tool = { name: "bounds_tool", description: "bounds_tool", parameters: toolParameters };

    assert.deepEqual(
      validateToolArguments(tool, {
        type: "toolCall",
        id: "call_bounds_ok",
        name: "bounds_tool",
        arguments: { strictMin: 0.5, strictInt: 1, inclusive: 0, nullableMin: null, refMax: 9.5 },
      }),
      { strictMin: 0.5, strictInt: 1, inclusive: 0, nullableMin: null, refMax: 9.5 },
    );
    assert.deepEqual(
      validateToolArguments(tool, {
        type: "toolCall",
        id: "call_bounds_ok_2",
        name: "bounds_tool",
        arguments: { strictInt: 9, inclusive: 10, nullableMin: 5.5 },
      }),
      { strictInt: 9, inclusive: 10, nullableMin: 5.5 },
    );

    assert.throws(
      () =>
        validateToolArguments(tool, {
          type: "toolCall",
          id: "call_bounds_min_eq",
          name: "bounds_tool",
          arguments: { strictMin: 0 },
        }),
      /strictMin: must be > 0/,
    );
    assert.throws(
      () =>
        validateToolArguments(tool, {
          type: "toolCall",
          id: "call_bounds_int_max_eq",
          name: "bounds_tool",
          arguments: { strictInt: 10 },
        }),
      /strictInt: must be < 10/,
    );
    assert.throws(
      () =>
        validateToolArguments(tool, {
          type: "toolCall",
          id: "call_bounds_nullable_min_eq",
          name: "bounds_tool",
          arguments: { nullableMin: 5 },
        }),
      /nullableMin/,
    );
    assert.throws(
      () =>
        validateToolArguments(tool, {
          type: "toolCall",
          id: "call_bounds_ref_max_eq",
          name: "bounds_tool",
          arguments: { refMax: 10 },
        }),
      /refMax: must be < 10/,
    );
  });

  it("preserves patternProperties with /u validation, additionalProperties fallback, and prototype safety (#347)", async () => {
    const { validateToolArguments } = await import("@earendil-works/pi-ai");

    // Implicit object with patternProperties + additionalProperties: false (repro #347 item 1)
    const implicitPatternObj = convertJsonSchemaToTypebox({
      patternProperties: { "^x-": { type: "string" } },
      additionalProperties: false,
    }) as SchemaJson;
    assert.equal(implicitPatternObj.type, "object");
    assert.ok(implicitPatternObj["patternProperties"]);
    const tool1 = { name: "pat_tool", description: "pat_tool", parameters: implicitPatternObj as TSchema };
    assert.deepEqual(
      validateToolArguments(tool1, {
        type: "toolCall",
        id: "call_pat_ok",
        name: "pat_tool",
        arguments: { "x-custom": "val" },
      }),
      { "x-custom": "val" },
    );
    assert.throws(
      () =>
        validateToolArguments(tool1, {
          type: "toolCall",
          id: "call_pat_bad_val",
          name: "pat_tool",
          arguments: { "x-custom": 123 },
        }),
      /x-custom/,
    );
    assert.throws(
      () =>
        validateToolArguments(tool1, {
          type: "toolCall",
          id: "call_pat_bad_key",
          name: "pat_tool",
          arguments: { "y-bad": "val" },
        }),
      /y-bad/,
    );

    // Non-/u PCRE pattern key is omitted; sibling additionalProperties: false (or subschema) is also
    // omitted so keys matching the dropped pattern are not falsely rejected, while valid patterns still enforce
    const mixedPcre = convertJsonSchemaToTypebox({
      type: "object",
      patternProperties: {
        "(?i)^x-": { type: "string" },
        "^y-": { type: "number" },
      },
      additionalProperties: false,
    }) as SchemaJson;
    const mixedPatterns = mixedPcre["patternProperties"] as Record<string, unknown>;
    assert.equal(Object.hasOwn(mixedPatterns, "(?i)^x-"), false);
    assert.equal(Object.hasOwn(mixedPatterns, "^y-"), true);
    assert.equal(Object.hasOwn(mixedPcre, "additionalProperties"), false);
    const toolMixed = { name: "mixed_pat", description: "mixed_pat", parameters: mixedPcre as TSchema };
    assert.deepEqual(
      validateToolArguments(toolMixed, {
        type: "toolCall",
        id: "call_mixed_ok",
        name: "mixed_pat",
        arguments: { "X-Custom": "allowed", "y-count": 3 },
      }),
      { "X-Custom": "allowed", "y-count": 3 },
    );
    assert.throws(
      () =>
        validateToolArguments(toolMixed, {
          type: "toolCall",
          id: "call_mixed_bad",
          name: "mixed_pat",
          arguments: { "y-count": "not-a-number" },
        }),
      /y-count/,
    );

    // Benign additionalProperties: true is preserved even when a non-/u key is dropped
    const pcreWithTrue = convertJsonSchemaToTypebox({
      type: "object",
      patternProperties: { "(?i)^x-": { type: "string" } },
      additionalProperties: true,
    }) as SchemaJson;
    assert.equal(Object.hasOwn(pcreWithTrue, "patternProperties"), false);
    assert.equal(pcreWithTrue.additionalProperties, true);

    // Empty patternProperties never attaches patternProperties onto empty objects
    const emptyPattern = convertJsonSchemaToTypebox({
      type: "object",
      patternProperties: {},
    }) as SchemaJson;
    assert.equal(Object.hasOwn(emptyPattern, "patternProperties"), false);
    assert.deepEqual(emptyPattern.properties, {});

    // Prototype-key regex pattern & boolean false subschema in patternProperties
    const protoAndFalse = convertJsonSchemaToTypebox(
      JSON.parse(
        '{"type":"object","patternProperties":{"__proto__":{"type":"string"},"^bad_":false}}',
      ) as Record<string, unknown>,
    ) as SchemaJson;
    const pp = protoAndFalse["patternProperties"] as Record<string, unknown>;
    assert.equal(Object.getPrototypeOf(pp), Object.prototype);
    assert.equal(Object.hasOwn(pp, "__proto__"), true);
    const toolBad = { name: "bad_pat", description: "bad_pat", parameters: protoAndFalse as TSchema };
    assert.deepEqual(
      validateToolArguments(toolBad, {
        type: "toolCall",
        id: "call_bad_pat_ok",
        name: "bad_pat",
        arguments: { ok: 1 },
      }),
      { ok: 1 },
    );
    assert.throws(
      () =>
        validateToolArguments(toolBad, {
          type: "toolCall",
          id: "call_bad_pat_reject",
          name: "bad_pat",
          arguments: { bad_field: "x" },
        }),
      /bad_field/,
    );

    // allOf composing a patternProperties-only subschema infers object shape
    const allOfPattern = convertJsonSchemaToTypebox({
      allOf: [{ patternProperties: { "^x-": { type: "string" } } }],
    }) as SchemaJson;
    assert.equal(allOfPattern.type, "object");
  });

  it("enforces boolean JSON Schemas (false / true) across root, properties, items, prefixItems, and $ref (#347)", async () => {
    const { validateToolArguments } = await import("@earendil-works/pi-ai");
    const { Compile } = await import("typebox/compile");

    // Root boolean schemas
    const rootFalse = convertJsonSchemaToTypebox(false);
    assert.deepEqual((rootFalse as Record<string, unknown>)["enum"], []);
    assert.equal(Compile(rootFalse).Check("anything"), false);
    assert.equal(Compile(rootFalse).Check(null), false);

    const rootTrue = convertJsonSchemaToTypebox(true);
    assert.equal(Compile(rootTrue).Check("anything"), true);
    assert.equal(Compile(rootTrue).Check({ a: 1 }), true);

    // Nested boolean properties, items: false, items: true, prefixItems with false, and boolean $ref targets
    const params = convertJsonSchemaToTypebox({
      type: "object",
      $defs: {
        Never: false,
        Anything: true,
      },
      properties: {
        nested: {
          type: "object",
          properties: {
            forbidden: false,
            allowed: true,
          },
        },
        emptyArr: { type: "array", items: false },
        anyArr: { type: "array", items: true },
        badTuple: { type: "array", prefixItems: [{ type: "string" }, false] },
        refNever: { $ref: "#/$defs/Never" },
        refAny: { $ref: "#/$defs/Anything" },
        refAnyConstrained: { $ref: "#/$defs/Anything", type: "string", minLength: 3 },
      },
    });
    const tool = { name: "bool_tool", description: "bool_tool", parameters: params };

    assert.deepEqual(
      validateToolArguments(tool, {
        type: "toolCall",
        id: "call_bool_ok",
        name: "bool_tool",
        arguments: {
          nested: { allowed: [1, "a"] },
          emptyArr: [],
          anyArr: [1, "x", null],
          refAny: { k: 1 },
          refAnyConstrained: "abc",
        },
      }),
      {
        nested: { allowed: [1, "a"] },
        emptyArr: [],
        anyArr: [1, "x", null],
        refAny: { k: 1 },
        refAnyConstrained: "abc",
      },
    );

    for (const [label, badArgs] of [
      ["nested.forbidden", { nested: { forbidden: "x" } }],
      ["emptyArr non-empty", { emptyArr: [1, 2] }],
      ["badTuple", { badTuple: ["ok", 1] }],
      ["refNever", { refNever: "x" }],
      ["refAnyConstrained short", { refAnyConstrained: "ab" }],
    ] as const) {
      assert.throws(
        () =>
          validateToolArguments(tool, {
            type: "toolCall",
            id: `call_bool_${label}`,
            name: "bool_tool",
            arguments: badArgs,
          }),
        `Expected ${label} to be rejected`,
      );
    }
  });

  it("enforces non-primitive const, empty enum: [], and mixed non-primitive enum (#347)", async () => {
    const { validateToolArguments } = await import("@earendil-works/pi-ai");

    const protoConst = JSON.parse('{"constructor":1,"__proto__":2}') as Record<string, unknown>;
    const params = convertJsonSchemaToTypebox({
      type: "object",
      properties: {
        objConst: { const: { a: 1, b: [2, 3] } },
        arrConst: { const: [1, "two"] },
        protoConst: { const: protoConst },
        emptyEnum: { enum: [] },
        typedEmptyEnum: { type: "string", enum: [] },
        nullableEmptyEnum: { type: ["string", "null"], enum: [] },
        mixedEnum: { enum: [{ kind: "a" }, [1, 2], "none", null] },
      },
    });
    const props = (params as unknown as { properties: Record<string, Record<string, unknown>> })
      .properties;
    // Prototype-key const survives without Memory.Clone stripping constructor/__proto__
    const convertedProtoConst = props["protoConst"]?.["const"] as Record<string, unknown>;
    assert.equal(Object.hasOwn(convertedProtoConst, "constructor"), true);
    assert.equal(Object.hasOwn(convertedProtoConst, "__proto__"), true);
    // Nullable union keeps Type.Null() first
    const mixedAnyOf = props["mixedEnum"]?.["anyOf"] as Array<Record<string, unknown>>;
    assert.equal(mixedAnyOf[0]?.["type"], "null");

    const tool = { name: "ce_tool", description: "ce_tool", parameters: params };
    assert.deepEqual(
      validateToolArguments(tool, {
        type: "toolCall",
        id: "call_ce_ok",
        name: "ce_tool",
        arguments: {
          objConst: { b: [2, 3], a: 1 },
          arrConst: [1, "two"],
          protoConst: JSON.parse('{"constructor":1,"__proto__":2}'),
          nullableEmptyEnum: null,
          mixedEnum: { kind: "a" },
        },
      }),
      {
        objConst: { b: [2, 3], a: 1 },
        arrConst: [1, "two"],
        protoConst: JSON.parse('{"constructor":1,"__proto__":2}'),
        nullableEmptyEnum: null,
        mixedEnum: { kind: "a" },
      },
    );
    assert.deepEqual(
      validateToolArguments(tool, {
        type: "toolCall",
        id: "call_ce_mixed_null",
        name: "ce_tool",
        arguments: { mixedEnum: null },
      }),
      { mixedEnum: null },
    );

    for (const [label, badArgs] of [
      ["objConst mismatch", { objConst: { a: 2 } }],
      ["arrConst mismatch", { arrConst: [1, "three"] }],
      ["protoConst mismatch", { protoConst: { constructor: 1 } }],
      ["emptyEnum", { emptyEnum: "anything" }],
      ["typedEmptyEnum", { typedEmptyEnum: "anything" }],
      ["nullableEmptyEnum non-null", { nullableEmptyEnum: "x" }],
      ["mixedEnum mismatch", { mixedEnum: { kind: "b" } }],
    ] as const) {
      assert.throws(
        () =>
          validateToolArguments(tool, {
            type: "toolCall",
            id: `call_ce_${label}`,
            name: "ce_tool",
            arguments: badArgs,
          }),
        `Expected ${label} to be rejected`,
      );
    }
  });

  it("enforces JSON Schema 2020-12 $ref siblings, not, propertyNames, and dependentRequired (#347)", async () => {
    const { validateToolArguments } = await import("@earendil-works/pi-ai");

    const params = convertJsonSchemaToTypebox({
      type: "object",
      $defs: {
        Id: { type: "string" },
        StrictId: { type: "string", minLength: 8, pattern: "^[a-z0-9_]+$" },
        BaseObj: {
          type: "object",
          properties: { a: { type: "string" } },
          required: ["a"],
        },
        ClosedObj: {
          type: "object",
          properties: { a: { type: "string" } },
          additionalProperties: false,
        },
      },
      properties: {
        // Disjoint $ref sibling merges flat onto target
        disjointRef: {
          $ref: "#/$defs/Id",
          minLength: 5,
          description: "User ID",
          $comment: "ignored doc meta",
        },
        // Overlapping $ref sibling intersects via allOf without loosening target constraints
        overlapRef: {
          $ref: "#/$defs/StrictId",
          minLength: 5,
          pattern: "^user_",
        },
        // Overlapping object $ref sibling merges properties/required via allOf flattening
        overlapObjRef: {
          $ref: "#/$defs/BaseObj",
          properties: { b: { type: "number" } },
          required: ["b"],
        },
        // Structural $ref sibling conflict (type vs const) intersects instead of overwriting type
        conflictRef: {
          $ref: "#/$defs/Id",
          const: 42,
        },
        // additionalProperties scope conflict combines via allOf
        closedConflictRef: {
          $ref: "#/$defs/ClosedObj",
          properties: { b: { type: "number" } },
        },
        // `not` on typed, untyped, boolean, and object schemas
        notAdmin: { type: "string", not: { const: "admin" } },
        notString: { not: { type: "string" } },
        notFalse: { not: false },
        notTrue: { not: true },
        notPair: {
          type: "object",
          properties: { a: { type: "string" }, b: { type: "string" } },
          not: { required: ["a", "b"] },
        },
        // `propertyNames` (implicit object, PCRE pattern omitted safely, and boolean false)
        propNames: { propertyNames: { pattern: "^[a-z]+$", minLength: 2 } },
        propNamesPcre: { propertyNames: { pattern: "(?i)^[a-z]+$", minLength: 2 } },
        propNamesEmptyOnly: { propertyNames: false },
        // `dependentRequired` (implicit object + prototype-key safety)
        depReq: {
          properties: {
            credit_card: { type: "number" },
            billing_address: { type: "string" },
          },
          dependentRequired: { credit_card: ["billing_address"] },
        },
        protoDepReq: JSON.parse(
          '{"dependentRequired":{"__proto__":["a"],"constructor":["b"],"bad":"ignored"}}',
        ),
      },
    });

    const props = (params as unknown as { properties: Record<string, Record<string, unknown>> })
      .properties;
    // Disjoint $ref merged flat without unnecessary allOf
    assert.equal(props["disjointRef"]?.["type"], "string");
    assert.equal(props["disjointRef"]?.["minLength"], 5);
    assert.equal(props["disjointRef"]?.["description"], "User ID");
    assert.equal(Object.hasOwn(props["disjointRef"] ?? {}, "allOf"), false);
    // Overlapping object $ref flattened both properties and required
    const overlapObjProps = props["overlapObjRef"]?.["properties"] as Record<string, unknown>;
    assert.ok(Object.hasOwn(overlapObjProps, "a") && Object.hasOwn(overlapObjProps, "b"));
    // Proto-safe dependentRequired
    const protoDepMap = props["protoDepReq"]?.["dependentRequired"] as Record<string, unknown>;
    assert.equal(Object.getPrototypeOf(protoDepMap), Object.prototype);
    assert.deepEqual(protoDepMap["__proto__"], ["a"]);
    assert.deepEqual(protoDepMap["constructor"], ["b"]);
    assert.equal(Object.hasOwn(protoDepMap, "bad"), false);

    const tool = { name: "kw_tool", description: "kw_tool", parameters: params };
    assert.deepEqual(
      validateToolArguments(tool, {
        type: "toolCall",
        id: "call_kw_ok",
        name: "kw_tool",
        arguments: {
          disjointRef: "abcde",
          overlapRef: "user_1234",
          overlapObjRef: { a: "hi", b: 7 },
          closedConflictRef: { a: "only-a" },
          notAdmin: "guest",
          notString: 42,
          notFalse: "anything",
          notPair: { a: "one" },
          propNames: { ab: 1 },
          propNamesPcre: { AB: 1 },
          propNamesEmptyOnly: {},
          depReq: { credit_card: 123, billing_address: "1 Main" },
        },
      }),
      {
        disjointRef: "abcde",
        overlapRef: "user_1234",
        overlapObjRef: { a: "hi", b: 7 },
        closedConflictRef: { a: "only-a" },
        notAdmin: "guest",
        notString: 42,
        notFalse: "anything",
        notPair: { a: "one" },
        propNames: { ab: 1 },
        propNamesPcre: { AB: 1 },
        propNamesEmptyOnly: {},
        depReq: { credit_card: 123, billing_address: "1 Main" },
      },
    );

    for (const [label, badArgs] of [
      ["disjointRef too short", { disjointRef: "abc" }],
      ["overlapRef violates target minLength 8", { overlapRef: "user_1" }],
      ["overlapRef violates target pattern", { overlapRef: "user_123!" }],
      ["overlapRef violates sibling pattern", { overlapRef: "other_1234" }],
      ["overlapObjRef missing b", { overlapObjRef: { a: "hi" } }],
      ["overlapObjRef missing a", { overlapObjRef: { b: 7 } }],
      ["conflictRef string", { conflictRef: "42" }],
      ["conflictRef number", { conflictRef: 42 }],
      ["closedConflictRef extra b", { closedConflictRef: { a: "hi", b: 1 } }],
      ["notAdmin admin", { notAdmin: "admin" }],
      ["notString string", { notString: "nope" }],
      ["notTrue any", { notTrue: 1 }],
      ["notPair both", { notPair: { a: "x", b: "y" } }],
      ["propNames uppercase", { propNames: { Bad: 1 } }],
      ["propNames too short", { propNames: { a: 1 } }],
      ["propNamesPcre too short", { propNamesPcre: { a: 1 } }],
      ["propNamesEmptyOnly non-empty", { propNamesEmptyOnly: { a: 1 } }],
      ["depReq missing billing_address", { depReq: { credit_card: 123 } }],
    ] as const) {
      assert.throws(
        () =>
          validateToolArguments(tool, {
            type: "toolCall",
            id: `call_kw_${label}`,
            name: "kw_tool",
            arguments: badArgs,
          }),
        `Expected ${label} to be rejected`,
      );
    }
  });

  it("preserves array-tuple scoping across $ref siblings and avoids redundant not conversion (#347)", async () => {
    const { validateToolArguments } = await import("@earendil-works/pi-ai");
    const { Compile } = await import("typebox/compile");

    const params = convertJsonSchemaToTypebox({
      type: "object",
      $defs: {
        PrefixTuple: { type: "array", prefixItems: [{ type: "string" }] },
        NumArray: { type: "array", items: { type: "number" } },
        Draft07Tuple: { type: "array", items: [{ type: "string" }] },
        NoopAdditionalItems: { additionalItems: false },
        Never: false,
        Always: true,
        Cycle: { $ref: "#/$defs/Cycle", not: { const: "blocked" } },
      },
      properties: {
        // 2020-12: sibling `items` applies to ALL elements (including index 0), not just rest
        prefixPlusNumItems: { $ref: "#/$defs/PrefixTuple", items: { type: "number" } },
        prefixPlusStrItems: { $ref: "#/$defs/PrefixTuple", items: { type: "string" } },
        prefixPlusFalseItems: { $ref: "#/$defs/PrefixTuple", items: false },
        // Symmetric: target `items` + sibling `prefixItems`
        itemsPlusPrefix: { $ref: "#/$defs/NumArray", prefixItems: [{ type: "string" }] },
        // Draft-07: sibling `additionalItems` does NOT scope across `$ref` to target tuple `items`
        draft07TuplePlusAdditional: { $ref: "#/$defs/Draft07Tuple", additionalItems: false },
        // Symmetric: target `additionalItems` + sibling `prefixItems` / tuple `items`
        additionalPlusPrefix: {
          $ref: "#/$defs/NoopAdditionalItems",
          prefixItems: [{ type: "string" }],
        },
        additionalPlusDraft07: {
          $ref: "#/$defs/NoopAdditionalItems",
          items: [{ type: "string" }],
        },
        // Disjoint non-conflicting array sibling still merges flat without allOf
        disjointArrayRef: { $ref: "#/$defs/NumArray", minItems: 1 },
        // `$ref` + `not` across resolved, unresolvable, cyclic, and boolean targets
        refMissingWithNot: { $ref: "#/$defs/Missing", not: { const: "nope" } },
        refCycleWithNot: { $ref: "#/$defs/Cycle" },
        refTrueWithNot: { $ref: "#/$defs/Always", not: { const: "nope" } },
        refFalseWithNot: { $ref: "#/$defs/Never", not: { const: "nope" }, description: "never" },
      },
    });

    const props = (params as unknown as { properties: Record<string, Record<string, unknown>> })
      .properties;
    // Disjoint non-conflicting array $ref stays flat
    assert.equal(props["disjointArrayRef"]?.["type"], "array");
    assert.equal(props["disjointArrayRef"]?.["minItems"], 1);
    assert.equal(Object.hasOwn(props["disjointArrayRef"] ?? {}, "allOf"), false);
    // Conflicting tuple/items/additionalItems $ref siblings use allOf
    assert.ok(Array.isArray(props["prefixPlusNumItems"]?.["allOf"]));
    assert.ok(Array.isArray(props["itemsPlusPrefix"]?.["allOf"]));
    assert.ok(Array.isArray(props["draft07TuplePlusAdditional"]?.["allOf"]));
    assert.ok(Array.isArray(props["additionalPlusPrefix"]?.["allOf"]));
    assert.ok(Array.isArray(props["additionalPlusDraft07"]?.["allOf"]));
    // Boolean false $ref target stays clean { enum: [] } without dead `not`
    assert.deepEqual(props["refFalseWithNot"]?.["enum"], []);
    assert.equal(Object.hasOwn(props["refFalseWithNot"] ?? {}, "not"), false);

    // Resolved $ref + not converts the `not` subschema strictly once (not before and after ref merge)
    let singleNotConversions = 0;
    const trackedNot: Record<string, unknown> = {};
    Object.defineProperty(trackedNot, "const", {
      enumerable: true,
      get() {
        singleNotConversions += 1;
        return "forbidden";
      },
    });
    const singleRefNot = convertJsonSchemaToTypebox({
      $defs: { Str: { type: "string" } },
      $ref: "#/$defs/Str",
      not: trackedNot,
    });
    // `convertPreTypeSchema` reads `schema["const"]` once for the guard and once to convert it.
    assert.equal(singleNotConversions, 2);
    assert.equal(Compile(singleRefNot).Check("ok"), true);
    assert.equal(Compile(singleRefNot).Check("forbidden"), false);

    // Chained $ref + not evaluates `not` once per hop (linear, not exponential)
    const chainDefs: Record<string, Record<string, unknown>> = {
      L20: { type: "string" },
    };
    let notReads = 0;
    for (let i = 19; i >= 0; i--) {
      const nextRef = `#/$defs/L${i + 1}`;
      const def: Record<string, unknown> = { $ref: nextRef };
      Object.defineProperty(def, "not", {
        enumerable: true,
        get() {
          notReads += 1;
          return { const: `bad_${i}` };
        },
      });
      chainDefs[`L${i}`] = def;
    }
    const chainConverted = convertJsonSchemaToTypebox({
      $defs: chainDefs,
      $ref: "#/$defs/L0",
    });
    const chainValidator = Compile(chainConverted);
    assert.equal(chainValidator.Check("ok"), true);
    assert.equal(chainValidator.Check("bad_0"), false);
    assert.equal(chainValidator.Check("bad_19"), false);
    assert.ok(notReads <= 100, `Expected linear not reads on chained $ref, got ${notReads}`);

    const tool = { name: "tuple_ref_tool", description: "tuple_ref_tool", parameters: params };
    assert.deepEqual(
      validateToolArguments(tool, {
        type: "toolCall",
        id: "call_tuple_ref_ok",
        name: "tuple_ref_tool",
        arguments: {
          prefixPlusStrItems: ["hello", "world"],
          draft07TuplePlusAdditional: ["a", 1],
          additionalPlusPrefix: ["a", 1],
          additionalPlusDraft07: ["a", 1],
          disjointArrayRef: [1, 2],
          refMissingWithNot: "ok",
          refCycleWithNot: "ok",
          refTrueWithNot: "ok",
        },
      }),
      {
        prefixPlusStrItems: ["hello", "world"],
        draft07TuplePlusAdditional: ["a", 1],
        additionalPlusPrefix: ["a", 1],
        additionalPlusDraft07: ["a", 1],
        disjointArrayRef: [1, 2],
        refMissingWithNot: "ok",
        refCycleWithNot: "ok",
        refTrueWithNot: "ok",
      },
    );

    const validator = Compile(params);
    for (const [label, badArgs] of [
      ["prefixPlusNumItems ['abc', 1]", { prefixPlusNumItems: ["abc", 1] }],
      ["prefixPlusNumItems ['abc']", { prefixPlusNumItems: ["abc"] }],
      ["prefixPlusStrItems ['abc', 1]", { prefixPlusStrItems: ["abc", 1] }],
      ["prefixPlusFalseItems ['abc']", { prefixPlusFalseItems: ["abc"] }],
      ["itemsPlusPrefix ['abc', 1]", { itemsPlusPrefix: ["abc", 1] }],
      ["disjointArrayRef empty", { disjointArrayRef: [] }],
      ["refMissingWithNot blocked", { refMissingWithNot: "nope" }],
      ["refCycleWithNot blocked", { refCycleWithNot: "blocked" }],
      ["refTrueWithNot blocked", { refTrueWithNot: "nope" }],
      ["refFalseWithNot any", { refFalseWithNot: "x" }],
    ] as const) {
      assert.equal(validator.Check(badArgs), false, `Expected ${label} to be rejected`);
    }
  });
});

// ── Tool Name Sanitization ────────────────────────────────────────────────────

describe("buildToolName", () => {
  it("produces valid identifier for normal names", () => {
    const name = buildToolName("mcp", "supabase", "create_project");
    assert.equal(name, "mcp_supabase_create_project");
    assert.match(name, /^[a-zA-Z0-9_]+$/);
  });

  it("sanitizes hyphens in server and tool names", () => {
    const name = buildToolName("mcp", "my-server", "my-tool");
    assert.match(name, /^[a-zA-Z0-9_]+$/);
    assert.ok(!name.includes("-"));
  });

  it("sanitizes dots and slashes", () => {
    const name = buildToolName("mcp", "server.v2", "path/to/tool");
    assert.match(name, /^[a-zA-Z0-9_]+$/);
  });

  it("truncates names exceeding 64 chars and appends hash over raw unsanitized input", () => {
    const longServer = "a".repeat(30);
    const longToolA = "b-c" + "d".repeat(30);
    const longToolB = "b_c" + "d".repeat(30);
    const nameA = buildToolName("mcp", longServer, longToolA);
    const nameB = buildToolName("mcp", longServer, longToolB);
    assert.ok(nameA.length <= 64, `Expected ≤64 chars, got ${nameA.length}`);
    assert.ok(nameB.length <= 64, `Expected ≤64 chars, got ${nameB.length}`);
    assert.match(nameA, /^[a-zA-Z0-9_]+$/);
    assert.notEqual(nameA, nameB, "Raw inputs that sanitize identically must produce distinct hashes");
  });

  it("short names are not truncated or hashed unless forceHash is true", () => {
    const name = buildToolName("mcp", "foo", "bar");
    assert.equal(name, "mcp_foo_bar");
    const forcedA = buildToolName("mcp", "a_b", "c", true);
    const forcedB = buildToolName("mcp", "a", "b_c", true);
    assert.match(forcedA, /^mcp_a_b_c_[0-9a-f]{8}$/);
    assert.match(forcedB, /^mcp_a_b_c_[0-9a-f]{8}$/);
    assert.notEqual(forcedA, forcedB);
  });
});

describe("orderToolsForNameAssignment and resolveUniqueToolName", () => {
  it("identifies lossless tool names and orders lossless before lossy then by code point", () => {
    assert.equal(isLosslessToolName("my_tool_2"), true);
    assert.equal(isLosslessToolName("my-tool"), false);
    assert.equal(isLosslessToolName("my.tool"), false);
    assert.equal(isLosslessToolName(""), false);

    assert.ok(
      compareToolsForNameAssignment(
        { name: "my_tool", inputSchema: {} },
        { name: "my-tool", inputSchema: {} },
      ) < 0,
    );
    assert.ok(
      compareToolsForNameAssignment(
        { name: "my-tool", inputSchema: {} },
        { name: "my_tool", inputSchema: {} },
      ) > 0,
    );
    assert.ok(
      compareToolsForNameAssignment(
        { name: "my-tool", inputSchema: {} },
        { name: "my.tool", inputSchema: {} },
      ) < 0,
    );
  });

  it("orders colliding tools deterministically while preserving non-colliding group positions", () => {
    const ordered = orderToolsForNameAssignment("mcp", "srv", [
      { name: "first_unrelated", inputSchema: {} },
      { name: "my.tool", inputSchema: {} },
      { name: "middle_unrelated", inputSchema: {} },
      { name: "my-tool", inputSchema: {} },
      { name: "my_tool", inputSchema: {} },
      { name: "last_unrelated", inputSchema: {} },
    ]);
    assert.deepEqual(
      ordered.map((t) => t.name),
      [
        "first_unrelated",
        "my_tool",
        "my-tool",
        "my.tool",
        "middle_unrelated",
        "last_unrelated",
      ],
    );
  });

  it("resolves unhashed, hashed, and cross-server suffixed unique tool names within 64 chars", () => {
    const seenInBatch = new Set<string>();
    const toolOwners = new Map<string, string>();

    const first = resolveUniqueToolName({
      prefix: "mcp",
      serverName: "srv",
      rawToolName: "my_tool",
      seenInBatch,
      toolOwners,
    });
    assert.equal(first, "mcp_srv_my_tool");
    seenInBatch.add(first);

    const second = resolveUniqueToolName({
      prefix: "mcp",
      serverName: "srv",
      rawToolName: "my-tool",
      seenInBatch,
      toolOwners,
    });
    assert.equal(second, buildToolName("mcp", "srv", "my-tool", true));
    seenInBatch.add(second);

    // Same server already owning the base name in toolOwners (not in seenInBatch) may reuse it
    const reused = resolveUniqueToolName({
      prefix: "mcp",
      serverName: "srv",
      rawToolName: "existing",
      seenInBatch: new Set(),
      toolOwners: new Map([["mcp_srv_existing", "srv"]]),
    });
    assert.equal(reused, "mcp_srv_existing");

    // Cross-server collision on both base and hashed candidates falls back to _2 / _3 within 64 chars
    const longServer = "s".repeat(30);
    const longTool = "t".repeat(30);
    const hashed = buildToolName("mcp", longServer, longTool, true);
    const foreignOwners = new Map<string, string>([
      [hashed, "other_server"],
      [`${hashed.slice(0, MAX_TOOL_NAME_LEN - 2)}_2`, "other_server"],
    ]);
    const suffixed = resolveUniqueToolName({
      prefix: "mcp",
      serverName: longServer,
      rawToolName: longTool,
      seenInBatch: new Set(),
      toolOwners: foreignOwners,
    });
    assert.ok(suffixed.endsWith("_3"));
    assert.ok(suffixed.length <= MAX_TOOL_NAME_LEN);
  });
});

// ── Tool Bridge ───────────────────────────────────────────────────────────────

/** A `tools/list` client exposing the given raw tool names; the array is read on every request. */
function listingClient(toolNames: string[]): Client {
  return {
    request: async () => ({
      tools: toolNames.map((name) => ({ name, inputSchema: { type: "object" } })),
    }),
  } as unknown as Client;
}

const BRIDGE_SETTINGS = { toolPrefix: "mcp", requestTimeoutMs: 30000, maxRetries: 5 };

describe("ToolBridge", () => {
  it("registers tools and activates them", async () => {
    const registeredTools: TestToolDefinition[] = [];
    let activeTools: string[] = [];

    const mockPi = {
      registerTool: (t: unknown) => registeredTools.push(t as TestToolDefinition),
      getAllTools: () => registeredTools.map((t) => ({ name: t.name, description: t.description, parameters: t.parameters, sourceInfo: { path: "test", line: 0 } })),
      getActiveTools: () => activeTools,
      setActiveTools: (names: string[]) => { activeTools = names; },
    };

    const mockClient = {
      request: async () => ({
        tools: [
          {
            name: "echo",
            description: "Echo tool",
            inputSchema: {
              type: "object",
              properties: { message: { type: "string" } },
              required: ["message"],
            },
          },
          {
            name: "count",
            description: "Count items",
            inputSchema: {
              type: "object",
              properties: { n: { type: "integer" } },
              required: ["n"],
            },
          },
        ],
        // No nextCursor — single page
      }),
    } as unknown as Client;

    const settings = {
      toolPrefix: "mcp",
      requestTimeoutMs: 30000,
      maxRetries: 5,
    };

    const bridge = new ToolBridge(settings, mockPi);
    await bridge.refreshTools("myserver", mockClient);

    // Tools should be registered
    assert.equal(registeredTools.length, 2);
    assert.equal(registeredTools[0]?.name, "mcp_myserver_echo");
    assert.equal(registeredTools[1]?.name, "mcp_myserver_count");

    // Tools should be activated
    assert.ok(activeTools.includes("mcp_myserver_echo"));
    assert.ok(activeTools.includes("mcp_myserver_count"));
    assert.deepEqual(bridge.getToolActivity("myserver"), { discovered: 2, active: 2, expected: 2 });
    activeTools = ["mcp_myserver_echo", "unrelated_tool"];
    assert.deepEqual(bridge.getToolActivity("myserver"), { discovered: 2, active: 1, expected: 2 });
    assert.deepEqual(bridge.getToolActivity("unknown"), { discovered: 0, active: 0, expected: 0 });
  });

  it("registers every tool with its resolved exposure and activates only direct ones", async () => {
    const registered: TestToolDefinition[] = [];
    let activeTools: string[] = [];
    const mockPi = {
      registerTool: (t: unknown) => registered.push(t as TestToolDefinition),
      getActiveTools: () => activeTools,
      setActiveTools: (names: string[]) => { activeTools = names; },
    };
    const bridge = new ToolBridge(BRIDGE_SETTINGS, mockPi);

    await bridge.refreshTools("db", listingClient(["search_users", "delete_user", "get_status"]), {
      exposure: "hidden",
      toolExposure: { "search_*": "direct", get_status: "deferred" },
    });

    assert.deepEqual(
      Object.fromEntries(registered.map((tool) => [tool.name, tool.exposure])),
      {
        mcp_db_delete_user: "hidden",
        mcp_db_get_status: "deferred",
        mcp_db_search_users: "direct",
      },
    );
    assert.deepEqual(activeTools, ["mcp_db_search_users"]);
    assert.deepEqual(bridge.getToolActivity("db"), { discovered: 3, active: 1, expected: 1 });
    assert.deepEqual(bridge.getInactiveDirectTools("db"), []);
    assert.deepEqual(bridge.getInactiveDirectTools("unknown"), []);
    const byName = new Map(registered.map((tool) => [tool.name, tool]));
    assert.equal(byName.get("mcp_db_get_status")?.defaultActive, false);
    assert.equal(byName.get("mcp_db_delete_user")?.defaultActive, false);
    assert.equal(
      byName.get("mcp_db_search_users")?.defaultActive,
      undefined,
      "a direct tool keeps Pi's default activation",
    );
  });

  it("never activates a newly discovered non-direct tool on a live refresh", async () => {
    let activeTools: string[] = [];
    const mockPi = {
      registerTool: () => {},
      getActiveTools: () => activeTools,
      setActiveTools: (names: string[]) => { activeTools = names; },
    };
    const bridge = new ToolBridge(BRIDGE_SETTINGS, mockPi);
    const toolNames = ["echo"];
    const exposure = { exposure: "hidden", toolExposure: { echo: "direct" } } as const;

    await bridge.refreshTools("db", listingClient(toolNames), exposure);
    assert.deepEqual(activeTools, ["mcp_db_echo"]);

    toolNames.push("search");
    await bridge.refreshTools("db", listingClient(toolNames), exposure);
    assert.deepEqual(activeTools, ["mcp_db_echo"], "a new deferred tool must not be activated");
    assert.deepEqual(bridge.getToolActivity("db"), { discovered: 2, active: 1, expected: 1 });
  });

  it("preserves a deferred tool that tool_search activated, until the server reconnects", async () => {
    const toolNames = ["echo", "search"];
    let activeTools: string[] = [];
    const mockPi = {
      registerTool: () => {},
      getActiveTools: () => activeTools,
      setActiveTools: (names: string[]) => { activeTools = names; },
    };
    const bridge = new ToolBridge(BRIDGE_SETTINGS, mockPi);
    const exposure = { exposure: "deferred", toolExposure: { echo: "direct" } } as const;

    await bridge.refreshTools("db", listingClient(toolNames), exposure);
    assert.deepEqual(activeTools, ["mcp_db_echo"]);

    // Pi's `tool_search` loads the deferred tool into the active set; a later refresh must
    // neither drop it nor turn its activation into a permanent exemption.
    activeTools = [...activeTools, "mcp_db_search"];
    await bridge.refreshTools("db", listingClient(toolNames), exposure);
    assert.deepEqual(activeTools, ["mcp_db_echo", "mcp_db_search"]);
    assert.deepEqual(bridge.getToolActivity("db"), { discovered: 2, active: 2, expected: 1 });

    // The verification helper reports the missing direct tool by name, even though the totals
    // still add up (active 1 = expected 1: a loaded deferred tool replaced it).
    activeTools = ["mcp_db_search"];
    assert.deepEqual(
      bridge.getInactiveDirectTools("db"),
      ["mcp_db_echo"],
      "a tool_search-loaded deferred tool must not hide an inactive direct tool behind the counts",
    );
    assert.deepEqual(bridge.getToolActivity("db"), { discovered: 2, active: 1, expected: 1 });

    // A reconnect after a stop re-derives the active set from exposure alone.
    bridge.deactivateServer("db");
    await bridge.refreshTools("db", listingClient(toolNames), exposure);
    assert.deepEqual(activeTools, ["mcp_db_echo"]);
    assert.deepEqual(bridge.getInactiveDirectTools("db"), []);
  });

  it("maps MCP codemode onto Pi deferred and attaches sanitized namespace metadata", async () => {
    const registered = new Map<string, TestToolDefinition>();
    let activeTools: string[] = [];
    const mockPi = {
      registerTool: (t: unknown) => {
        const tool = t as TestToolDefinition;
        registered.set(tool.name, tool);
      },
      getActiveTools: () => activeTools,
      setActiveTools: (names: string[]) => { activeTools = names; },
    };
    const bridge = new ToolBridge(BRIDGE_SETTINGS, mockPi);
    // Build synthetic credential shapes at runtime so secret-scan never sees a literal key=secret.
    const fakeToken = ["secret", "abc123"].join("-");
    const fakeApiKey = ["secret", "xyz789"].join("-");
    const client = {
      request: async () => ({
        tools: [{ name: "query", inputSchema: { type: "object" } }],
      }),
      getInstructions: () => `Prefer read queries; token=${fakeToken}`,
    } as unknown as Client;

    await bridge.refreshTools("my-db", client, {
      exposure: "codemode",
      description: `Analytics warehouse api_key=${fakeApiKey}`,
    });

    const tool = registered.get("mcp_my_db_query");
    assert.ok(tool);
    assert.equal(
      tool.exposure,
      "deferred",
      "MCP codemode must register as Pi deferred so createCodemodeDescription never inlines schemas",
    );
    assert.equal(tool.defaultActive, false);
    assert.deepEqual(activeTools, []);
    assert.deepEqual(tool.namespace, {
      name: "mcp_my_db",
      aliases: ["my-db", "mcp__my_db"],
      description: "Analytics warehouse api_key=[REDACTED]",
      instructions: "Prefer read queries; token=[REDACTED]",
    });
  });

  it("re-registers stopped, removed, and withdrawn tools as hidden and rejects stale execute calls", async () => {
    const registrations: TestToolDefinition[] = [];
    const latestByName = new Map<string, TestToolDefinition>();
    let activeTools: string[] = [];
    const mockPi = {
      registerTool: (t: unknown) => {
        const tool = t as TestToolDefinition;
        registrations.push(tool);
        latestByName.set(tool.name, tool);
      },
      getActiveTools: () => activeTools,
      setActiveTools: (names: string[]) => { activeTools = names; },
    };
    const bridge = new ToolBridge(BRIDGE_SETTINGS, mockPi);
    let currentTools = ["echo", "withdrawn", "secret"];
    let clientCallCount = 0;
    const client = {
      request: async () => ({
        tools: currentTools.map((name) => ({ name, inputSchema: { type: "object" } })),
      }),
      callTool: async () => {
        clientCallCount += 1;
        return { content: [{ type: "text", text: "ok" }] };
      },
    } as unknown as Client;
    const exposure = {
      exposure: "codemode",
      toolExposure: { echo: "direct", secret: "hidden" },
    } as const;

    await bridge.refreshTools("db", client, exposure);
    // A hidden tool cannot be executed even while the server is connected
    await assert.rejects(
      () => latestByName.get("mcp_db_secret")!.execute("id-1", {}, undefined, undefined, undefined),
      (err: unknown) => err instanceof McpError && err.code === "tool",
    );
    assert.equal(clientCallCount, 0);

    // Live withdrawal hides the dropped tool and blocks stale execute calls
    const staleWithdrawn = latestByName.get("mcp_db_withdrawn")!;
    currentTools = ["echo", "secret"];
    await bridge.refreshTools("db", client, exposure);
    assert.equal(latestByName.get("mcp_db_withdrawn")?.exposure, "hidden");
    await assert.rejects(
      () => staleWithdrawn.execute("id-2", {}, undefined, undefined, undefined),
      (err: unknown) => err instanceof McpError && err.code === "tool",
    );
    assert.equal(clientCallCount, 0);

    // Stopping the server hides remaining non-hidden tools and skips already-hidden ones
    const countBeforeStop = registrations.length;
    bridge.deactivateServer("db");
    assert.equal(latestByName.get("mcp_db_echo")?.exposure, "hidden");
    assert.equal(latestByName.get("mcp_db_echo")?.defaultActive, false);
    assert.equal(
      registrations.length - countBeforeStop,
      1,
      "only non-hidden owned tools need a hiding re-registration on stop",
    );
    await assert.rejects(
      () => latestByName.get("mcp_db_echo")!.execute("id-3", {}, undefined, undefined, undefined),
      (err: unknown) => err instanceof McpError && err.code === "connection",
    );
    assert.equal(clientCallCount, 0);

    // Removing an already-stopped server does not redundantly re-register hidden tools
    const countBeforeRemove = registrations.length;
    bridge.removeServerTools("db");
    assert.equal(registrations.length, countBeforeRemove);

    // Reconnecting restores normal exposure and callability
    await bridge.refreshTools("db", client, exposure);
    assert.equal(latestByName.get("mcp_db_echo")?.exposure, "direct");
    const ok = await latestByName
      .get("mcp_db_echo")!
      .execute("id-4", {}, undefined, undefined, undefined);
    assert.equal(clientCallCount, 1);
    assert.equal(ok.content[0]?.type, "text");
  });

  it("applies live exposure narrowing, widening, and hidden enforcement on refreshTools", async () => {
    let activeTools: string[] = [];
    const mockPi = {
      registerTool: () => {},
      getActiveTools: () => activeTools,
      setActiveTools: (names: string[]) => { activeTools = names; },
    };
    const bridge = new ToolBridge(BRIDGE_SETTINGS, mockPi);
    const tools = ["alpha", "beta", "gamma"];

    await bridge.refreshTools("db", listingClient(tools), {
      exposure: "direct",
      toolExposure: { beta: "deferred", gamma: "hidden" },
    });
    assert.deepEqual(activeTools, ["mcp_db_alpha"]);

    // Even if an external caller forced a hidden tool into activeTools, a live refresh strips it;
    // narrowing alpha (direct -> deferred) deactivates it, and widening beta (deferred -> direct) activates it.
    activeTools = ["mcp_db_alpha", "mcp_db_gamma"];
    await bridge.refreshTools("db", listingClient(tools), {
      exposure: "deferred",
      toolExposure: { beta: "direct", gamma: "hidden" },
    });
    assert.deepEqual(activeTools, ["mcp_db_beta"]);
  });

  it("auto-activates reaching codemode / tool_search tools and warns when unreachable or filtered by --tools", async () => {
    let activeTools = ["read"];
    let baseTools: Array<{ name: string; reachesTools?: boolean }> = [
      { name: "read" },
      { name: "codemode", reachesTools: true },
      { name: "tool_search", reachesTools: true },
    ];
    let allowMcpTools = true;
    const registeredMcp = new Map<string, { name: string }>();
    const warnings: string[] = [];
    const mockPi = {
      registerTool: (def: { name: string }) => {
        if (allowMcpTools) {
          registeredMcp.set(def.name, { name: def.name });
        }
      },
      getAllTools: () => [...baseTools, ...registeredMcp.values()],
      getActiveTools: () => activeTools,
      setActiveTools: (names: string[]) => { activeTools = names; },
    };
    const bridge = new ToolBridge(BRIDGE_SETTINGS, mockPi);
    bridge.setDiscoveryWarningCallback((msg) => warnings.push(msg));

    // Pre-activating from configured exposures adds codemode before tool_search deterministically
    bridge.ensureDiscoveryTools(["deferred", "codemode"]);
    assert.deepEqual(activeTools, ["read", "codemode", "tool_search"]);
    assert.deepEqual(warnings, []);

    // With autoEnableCodemode: false and neither discovery tool active, refreshTools warns
    activeTools = ["read"];
    bridge.setAutoEnableCodemode(false);
    await bridge.refreshTools("cm", listingClient(["run"]), { exposure: "codemode" });
    assert.deepEqual(activeTools, ["read"]);
    assert.equal(warnings.length, 1);
    assert.match(warnings[0]!, /\(autoEnableCodemode is false\)/);

    // Non-reaching tools of the same name are ignored and trigger an unreachable warning
    baseTools = [{ name: "tool_search", reachesTools: false }];
    await bridge.refreshTools("def", listingClient(["find"]), { exposure: "deferred" });
    assert.deepEqual(activeTools, ["read"]);
    assert.equal(warnings.length, 2);

    // When Pi's --tools filter drops single-underscore mcp_* tools from getAllTools(),
    // ToolBridge flags the server, excludes filtered exposures, and emits an actionable warning
    baseTools = [{ name: "read" }, { name: "codemode", reachesTools: true }];
    registeredMcp.clear();
    allowMcpTools = false;
    bridge.setAutoEnableCodemode(true);
    await bridge.refreshTools("filtered", listingClient(["query"]), { exposure: "codemode" });
    assert.equal(bridge.hasAllIndirectToolsFiltered("filtered"), true);
    assert.deepEqual([...bridge.getServerExposures("filtered")], []);
    assert.equal(warnings.length, 3);
    assert.match(warnings[2]!, /include mcp_filtered_\* in --tools/);

    bridge.deactivateServer("filtered");
    assert.equal(bridge.hasAllIndirectToolsFiltered("filtered"), false);

    // Under --no-tools (empty getAllTools()), ToolBridge stays quiet across pre-activation and
    // server refresh while still recording that indirect tools were filtered out (#340).
    baseTools = [];
    activeTools = [];
    warnings.length = 0;
    bridge.ensureDiscoveryTools(["codemode", "deferred"]);
    await bridge.refreshTools("no_tools_srv", listingClient(["query"]), { exposure: "codemode" });
    assert.equal(bridge.hasAllIndirectToolsFiltered("no_tools_srv"), true);
    assert.deepEqual([...bridge.getServerExposures("no_tools_srv")], []);
    assert.deepEqual(warnings, []);
    bridge.deactivateServer("no_tools_srv");

    // Under --tools read (nonempty registry without reaching discovery tools), only the
    // unreachable warning fires — refreshTools does not emit a duplicate --tools filter hint.
    baseTools = [{ name: "read" }];
    activeTools = ["read"];
    warnings.length = 0;
    bridge.ensureDiscoveryTools(["codemode"]);
    await bridge.refreshTools("read_only_srv", listingClient(["query"]), { exposure: "codemode" });
    assert.equal(bridge.hasAllIndirectToolsFiltered("read_only_srv"), true);
    assert.equal(warnings.length, 1);
    assert.match(warnings[0]!, /neither is active;/);
    bridge.deactivateServer("read_only_srv");
  });

  it("does not resurrect another server's deactivated direct tool when deactivateServer or removeServerTools triggers --tools registry refresh", async () => {
    let activeTools = ["read"];
    const registered = new Map<string, TestToolDefinition>();
    const mockPi = {
      registerTool: (t: unknown) => {
        const def = t as TestToolDefinition & { exposure?: string; defaultActive?: boolean };
        registered.set(def.name, def);
        // Simulate Pi's AgentSession._refreshToolRegistry() when `--tools read,mcp_*` is active:
        // every registerTool() re-adds all declarable allowlisted tools into activeTools.
        const next = new Set(activeTools);
        for (const [name, entry] of registered) {
          const entryDef = entry as TestToolDefinition & { exposure?: string; defaultActive?: boolean };
          if (entryDef.exposure !== "hidden" && entryDef.defaultActive !== false) {
            next.add(name);
          } else {
            next.delete(name);
          }
        }
        activeTools = [...next];
      },
      getActiveTools: () => [...activeTools],
      setActiveTools: (names: string[]) => {
        activeTools = [...names];
      },
    };

    const bridge = new ToolBridge(BRIDGE_SETTINGS, mockPi);
    await bridge.refreshTools("alpha", listingClient(["keep", "muted"]));
    await bridge.refreshTools("beta", listingClient(["ping"]));

    // User/policy mutes `mcp_alpha_muted` while keeping `mcp_alpha_keep` and `mcp_beta_ping`
    activeTools = ["read", "mcp_alpha_keep", "mcp_beta_ping"];

    // Stopping `beta` calls registerTool(hidden) on `mcp_beta_ping`; `mcp_alpha_muted` must stay muted
    bridge.deactivateServer("beta");
    assert.deepEqual(activeTools, ["read", "mcp_alpha_keep"]);

    // Reconnect `beta`, mute `mcp_alpha_muted` again, and remove `beta` altogether
    await bridge.refreshTools("beta", listingClient(["ping"]));
    activeTools = ["read", "mcp_alpha_keep", "mcp_beta_ping"];
    bridge.removeServerTools("beta");
    assert.deepEqual(activeTools, ["read", "mcp_alpha_keep"]);
  });

  it("keeps externally deactivated tools inactive across a live tools/list_changed refresh", async () => {
    let activeTools: string[] = [];
    let setActiveToolCalls = 0;
    const mockPi = {
      registerTool: () => {},
      getActiveTools: () => activeTools,
      setActiveTools: (names: string[]) => {
        setActiveToolCalls += 1;
        activeTools = names;
      },
    };

    let serverTools = [
      { name: "read_data", inputSchema: { type: "object" } },
      { name: "drop_table", inputSchema: { type: "object" } },
    ];
    const mockClient = {
      request: async () => ({ tools: serverTools }),
    } as unknown as Client;

    const settings = { toolPrefix: "mcp", requestTimeoutMs: 30000, maxRetries: 5 };
    const bridge = new ToolBridge(settings, mockPi);

    await bridge.refreshTools("db", mockClient);
    assert.deepEqual(activeTools, ["mcp_db_drop_table", "mcp_db_read_data"]);
    assert.equal(setActiveToolCalls, 1, "The first connect activates the whole discovered set");

    // Another extension or a user policy narrows the active set while the server stays ready.
    activeTools = ["mcp_db_read_data"];

    // The server then adds a tool and announces it with notifications/tools/list_changed.
    serverTools = [...serverTools, { name: "list_tables", inputSchema: { type: "object" } }];
    await bridge.refreshTools("db", mockClient);

    assert.deepEqual(
      activeTools,
      ["mcp_db_list_tables", "mcp_db_read_data"],
      "A live refresh must not re-activate a tool another extension deactivated",
    );
    assert.equal(setActiveToolCalls, 2);

    // A refresh that discovers nothing new must leave a narrowed set untouched.
    activeTools = [];
    await bridge.refreshTools("db", mockClient);
    assert.equal(
      setActiveToolCalls,
      2,
      "A no-op refresh must not write the active set at all",
    );
  });

  it("keeps a re-advertised tool inactive when a policy had deactivated it before the drop", async () => {
    let activeTools: string[] = [];
    let setActiveToolCalls = 0;
    const mockPi = {
      registerTool: () => {},
      getActiveTools: () => activeTools,
      setActiveTools: (names: string[]) => {
        setActiveToolCalls += 1;
        activeTools = names;
      },
    };

    const readData = { name: "read_data", inputSchema: { type: "object" } };
    const dropTable = { name: "drop_table", inputSchema: { type: "object" } };
    let serverTools = [readData, dropTable];
    const mockClient = {
      request: async () => ({ tools: serverTools }),
    } as unknown as Client;

    const settings = { toolPrefix: "mcp", requestTimeoutMs: 30000, maxRetries: 5 };
    const bridge = new ToolBridge(settings, mockPi);

    await bridge.refreshTools("db", mockClient);
    assert.equal(setActiveToolCalls, 1);
    activeTools = ["mcp_db_read_data"]; // policy deactivates the destructive tool

    serverTools = [readData]; // the server stops advertising it
    await bridge.refreshTools("db", mockClient);
    assert.deepEqual(activeTools, ["mcp_db_read_data"]);
    assert.equal(
      setActiveToolCalls,
      1,
      "Dropping a tool that is already inactive must not rewrite the active set",
    );

    serverTools = [readData, dropTable]; // ...and later advertises it again
    await bridge.refreshTools("db", mockClient);

    assert.deepEqual(
      activeTools,
      ["mcp_db_read_data"],
      "A re-advertised tool must keep the inactive state a policy gave it",
    );
    assert.equal(
      setActiveToolCalls,
      1,
      "Re-advertising an inactive tool must not rewrite the active set",
    );
  });

  it("restores a re-advertised tool that the server had dropped while it was active", async () => {
    let activeTools: string[] = [];
    const mockPi = {
      registerTool: () => {},
      getActiveTools: () => activeTools,
      setActiveTools: (names: string[]) => { activeTools = names; },
    };

    const readData = { name: "read_data", inputSchema: { type: "object" } };
    const dropTable = { name: "drop_table", inputSchema: { type: "object" } };
    let serverTools = [readData, dropTable];
    const mockClient = {
      request: async () => ({ tools: serverTools }),
    } as unknown as Client;

    const settings = { toolPrefix: "mcp", requestTimeoutMs: 30000, maxRetries: 5 };
    const bridge = new ToolBridge(settings, mockPi);

    await bridge.refreshTools("db", mockClient);
    assert.deepEqual(activeTools, ["mcp_db_drop_table", "mcp_db_read_data"]);

    serverTools = [readData];
    await bridge.refreshTools("db", mockClient);
    assert.deepEqual(activeTools, ["mcp_db_read_data"], "A dropped tool is deactivated");

    serverTools = [readData, dropTable];
    await bridge.refreshTools("db", mockClient);
    assert.deepEqual(
      activeTools,
      ["mcp_db_drop_table", "mcp_db_read_data"],
      "A tool the bridge deactivated with the server comes back active",
    );
  });

  it("forgets a dropped tool's state when the server is stopped, so a reconnect starts clean", async () => {
    let activeTools: string[] = [];
    const mockPi = {
      registerTool: () => {},
      getActiveTools: () => activeTools,
      setActiveTools: (names: string[]) => { activeTools = names; },
    };

    const readData = { name: "read_data", inputSchema: { type: "object" } };
    const slowTool = { name: "slow_tool", inputSchema: { type: "object" } };
    let serverTools = [readData, slowTool];
    const mockClient = {
      request: async () => ({ tools: serverTools }),
    } as unknown as Client;

    const settings = { toolPrefix: "mcp", requestTimeoutMs: 30000, maxRetries: 5 };
    const bridge = new ToolBridge(settings, mockPi);

    await bridge.refreshTools("db", mockClient);
    activeTools = ["mcp_db_read_data"]; // a policy deactivates slow_tool
    serverTools = [readData]; // the server drops it, so the drop is remembered as inactive
    await bridge.refreshTools("db", mockClient);

    bridge.deactivateServer("db"); // /mcp:stop
    await bridge.refreshTools("db", mockClient); // reconnect, server lists only read_data

    serverTools = [readData, slowTool]; // the new connection later exposes slow_tool
    await bridge.refreshTools("db", mockClient);

    assert.deepEqual(
      activeTools,
      ["mcp_db_read_data", "mcp_db_slow_tool"],
      "A tool first discovered on a new connection must be activated",
    );

    // Stopping while slow_tool is still registered, reconnecting when only read_data is
    // initially listed, and then exposing slow_tool later must also activate slow_tool —
    // the reconnect handshake must not record previous-connection tools as dropped-inactive.
    bridge.deactivateServer("db");
    serverTools = [readData];
    await bridge.refreshTools("db", mockClient);
    assert.deepEqual(activeTools, ["mcp_db_read_data"]);

    serverTools = [readData, slowTool];
    await bridge.refreshTools("db", mockClient);
    assert.deepEqual(
      activeTools,
      ["mcp_db_read_data", "mcp_db_slow_tool"],
      "A tool absent from a reconnect's initial list must still activate when advertised later",
    );
  });

  it("activates a new tool that recycles a dropped tool's Pi name without losing the dropped tool's state", async () => {
    let activeTools: string[] = [];
    const mockPi = {
      registerTool: () => {},
      getActiveTools: () => activeTools,
      setActiveTools: (names: string[]) => { activeTools = names; },
    };

    const dashed = { name: "a-b", inputSchema: { type: "object" } };
    const underscored = { name: "a_b", inputSchema: { type: "object" } };
    let serverTools = [underscored];
    const mockClient = {
      request: async () => ({ tools: serverTools }),
    } as unknown as Client;

    const settings = { toolPrefix: "mcp", requestTimeoutMs: 30000, maxRetries: 5 };
    const bridge = new ToolBridge(settings, mockPi);

    await bridge.refreshTools("db", mockClient);
    activeTools = []; // a policy deactivates mcp_db_a_b (`a_b`)
    serverTools = []; // ...and the server drops the tool that held that name
    await bridge.refreshTools("db", mockClient);

    // `a-b` sanitizes to the same Pi name; it was never deactivated by anyone.
    serverTools = [dashed];
    await bridge.refreshTools("db", mockClient);

    assert.deepEqual(
      activeTools,
      ["mcp_db_a_b"],
      "A recycled Pi name belongs to a new tool and must be activated",
    );

    // Dropping `a-b` (while active at mcp_db_a_b) and re-advertising `a_b` must still
    // remember that `a_b` was deactivated by policy rather than overwritten by `a-b`.
    serverTools = [];
    await bridge.refreshTools("db", mockClient);
    assert.deepEqual(activeTools, []);

    serverTools = [underscored];
    await bridge.refreshTools("db", mockClient);
    assert.deepEqual(
      activeTools,
      [],
      "A dropped tool's inactive state must survive another tool temporarily recycling its Pi name",
    );
  });

  it("preserves each tool's active state when a colliding sibling re-settles Pi names across live refreshes", async () => {
    let activeTools: string[] = [];
    const mockPi = {
      registerTool: () => {},
      getActiveTools: () => activeTools,
      setActiveTools: (names: string[]) => { activeTools = names; },
    };

    const dashed = { name: "a-b", inputSchema: { type: "object" } };
    const underscored = { name: "a_b", inputSchema: { type: "object" } };
    const dashedHashed = buildToolName("mcp", "db", "a-b", true);
    let serverTools = [dashed];
    const mockClient = {
      request: async () => ({ tools: serverTools }),
    } as unknown as Client;

    const settings = { toolPrefix: "mcp", requestTimeoutMs: 30000, maxRetries: 5 };
    const bridge = new ToolBridge(settings, mockPi);

    // 1. `a-b` alone owns the unhashed name `mcp_db_a_b`; a policy deactivates it.
    await bridge.refreshTools("db", mockClient);
    assert.deepEqual(activeTools, ["mcp_db_a_b"]);
    activeTools = [];

    // 2. Adding `a_b` re-settles the group: `a_b` wins `mcp_db_a_b` (and must activate as
    //    new), while `a-b` moves to its hashed name and must stay inactive.
    serverTools = [dashed, underscored];
    await bridge.refreshTools("db", mockClient);
    assert.deepEqual(
      activeTools,
      ["mcp_db_a_b"],
      "The new lossless tool activates at the unhashed name while the shifted lossy tool stays inactive",
    );

    // 3. Dropping `a_b` moves `a-b` back into `mcp_db_a_b`; `a-b` was inactive and must
    //    not inherit `a_b`'s active state at the unhashed name.
    serverTools = [dashed];
    await bridge.refreshTools("db", mockClient);
    assert.deepEqual(
      activeTools,
      [],
      "A deactivated lossy tool moving back to the unhashed name must stay inactive",
    );

    // 4. Re-adding `a_b` restores `a_b` as active at `mcp_db_a_b`. Now flip the policy:
    //    deactivate `a_b` (`mcp_db_a_b`) and activate `a-b` (`dashedHashed`), then drop `a_b`.
    serverTools = [dashed, underscored];
    await bridge.refreshTools("db", mockClient);
    activeTools = [dashedHashed];

    serverTools = [dashed];
    await bridge.refreshTools("db", mockClient);
    assert.deepEqual(
      activeTools,
      ["mcp_db_a_b"],
      "An active lossy tool moving back to the unhashed name must stay active there",
    );
  });

  it("re-activates every discovered tool after a stop and reconnect", async () => {
    let activeTools: string[] = [];
    const mockPi = {
      registerTool: () => {},
      getActiveTools: () => activeTools,
      setActiveTools: (names: string[]) => { activeTools = names; },
    };

    const mockClient = {
      request: async () => ({
        tools: [
          { name: "read_data", inputSchema: { type: "object" } },
          { name: "drop_table", inputSchema: { type: "object" } },
        ],
      }),
    } as unknown as Client;

    const settings = { toolPrefix: "mcp", requestTimeoutMs: 30000, maxRetries: 5 };
    const bridge = new ToolBridge(settings, mockPi);

    await bridge.refreshTools("db", mockClient);
    assert.deepEqual(activeTools, ["mcp_db_drop_table", "mcp_db_read_data"]);

    // A reconnect is a fresh start: the previous restriction no longer holds.
    bridge.deactivateServer("db");
    assert.deepEqual(activeTools, []);
    await bridge.refreshTools("db", mockClient);
    assert.deepEqual(
      activeTools,
      ["mcp_db_drop_table", "mcp_db_read_data"],
      "Reconnecting must activate every tool the server discovers",
    );
  });

  it("orders bridged tools deterministically regardless of sequential connect order", async () => {
    const settings = { toolPrefix: "mcp", requestTimeoutMs: 30000, maxRetries: 5 };
    const clientWith = (names: string[]) =>
      ({
        request: async () => ({
          tools: names.map((name) => ({ name, inputSchema: { type: "object" } })),
        }),
      }) as unknown as Client;
    const activeAfterConnects = async (
      order: Array<[string, Client]>,
    ): Promise<string[]> => {
      let activeTools: string[] = [];
      const bridge = new ToolBridge(settings, {
        registerTool: () => {},
        getActiveTools: () => activeTools,
        setActiveTools: (names: string[]) => { activeTools = names; },
      });
      for (const [server, mockClient] of order) await bridge.refreshTools(server, mockClient);
      return activeTools;
    };

    const alpha = (): Client => clientWith(["alpha_one", "alpha_two"]);
    const beta = (): Client => clientWith(["beta_one", "beta_two"]);

    const alphaFirst = await activeAfterConnects([["alpha", alpha()], ["beta", beta()]]);
    const betaFirst = await activeAfterConnects([["beta", beta()], ["alpha", alpha()]]);

    assert.deepEqual(
      alphaFirst,
      betaFirst,
      "Concurrent eager connects must not change the tool order (#278)",
    );
    assert.deepEqual(alphaFirst, [
      "mcp_alpha_alpha_one",
      "mcp_alpha_alpha_two",
      "mcp_beta_beta_one",
      "mcp_beta_beta_two",
    ]);
  });

  it("orders bridged tools deterministically when concurrent connects finish in either order", async () => {
    const settings = { toolPrefix: "mcp", requestTimeoutMs: 30000, maxRetries: 5 };
    const deferredClient = (names: string[]) => {
      let release!: () => void;
      const gate = new Promise<void>((resolve) => {
        release = resolve;
      });
      const client = {
        request: async () => {
          await gate;
          return {
            tools: names.map((name) => ({ name, inputSchema: { type: "object" } })),
          };
        },
      } as unknown as Client;
      return { client, release };
    };
    const connectBoth = async (first: "alpha" | "beta"): Promise<string[]> => {
      let activeTools: string[] = [];
      const bridge = new ToolBridge(settings, {
        registerTool: () => {},
        getActiveTools: () => activeTools,
        setActiveTools: (names: string[]) => { activeTools = names; },
      });
      const alpha = deferredClient(["one", "two"]);
      const beta = deferredClient(["one", "two"]);
      // Both refreshTools calls start together and wait on their in-flight tools/list requests.
      const pending = Promise.all([
        bridge.refreshTools("alpha", alpha.client),
        bridge.refreshTools("beta", beta.client),
      ]);
      if (first === "alpha") {
        alpha.release();
        await Promise.resolve();
        beta.release();
      } else {
        beta.release();
        await Promise.resolve();
        alpha.release();
      }
      await pending;
      return activeTools;
    };

    const alphaFirst = await connectBoth("alpha");
    const betaFirst = await connectBoth("beta");

    assert.deepEqual(
      alphaFirst,
      betaFirst,
      "Whichever eager connect finishes last, the active order is the same",
    );
    assert.deepEqual(alphaFirst, [
      "mcp_alpha_one",
      "mcp_alpha_two",
      "mcp_beta_one",
      "mcp_beta_two",
    ]);
  });

  it("orders a server's tools by name regardless of tools/list order", async () => {
    const settings = { toolPrefix: "mcp", requestTimeoutMs: 30000, maxRetries: 5 };
    const activeWithListOrder = async (names: string[]): Promise<string[]> => {
      let activeTools: string[] = [];
      const bridge = new ToolBridge(settings, {
        registerTool: () => {},
        getActiveTools: () => activeTools,
        setActiveTools: (next: string[]) => { activeTools = next; },
      });
      const mockClient = {
        request: async () => ({
          tools: names.map((name) => ({ name, inputSchema: { type: "object" } })),
        }),
      } as unknown as Client;
      await bridge.refreshTools("alpha", mockClient);
      return activeTools;
    };

    const ascending = await activeWithListOrder(["alpha_one", "alpha_two"]);
    const descending = await activeWithListOrder(["alpha_two", "alpha_one"]);

    assert.deepEqual(descending, ascending, "tools/list order is not part of the MCP contract");
    assert.deepEqual(ascending, ["mcp_alpha_alpha_one", "mcp_alpha_alpha_two"]);
  });

  it("rewrites a stable order when another extension reorders the same set", async () => {
    // The desired set is unchanged; only the order differs, and the bridge still normalises it.
    let activeTools: string[] = [];
    const mockPi = {
      registerTool: () => {},
      getActiveTools: () => activeTools,
      setActiveTools: (names: string[]) => { activeTools = names; },
    };
    const mockClient = {
      request: async () => ({
        tools: [
          { name: "read_data", inputSchema: { type: "object" } },
          { name: "drop_table", inputSchema: { type: "object" } },
        ],
      }),
    } as unknown as Client;

    const settings = { toolPrefix: "mcp", requestTimeoutMs: 30000, maxRetries: 5 };
    const bridge = new ToolBridge(settings, mockPi);
    await bridge.refreshTools("db", mockClient);
    assert.deepEqual(activeTools, ["mcp_db_drop_table", "mcp_db_read_data"]);

    activeTools = ["mcp_db_read_data", "mcp_db_drop_table"];
    await bridge.refreshTools("db", mockClient);

    assert.deepEqual(activeTools, ["mcp_db_drop_table", "mcp_db_read_data"]);
  });

  it("orders this bridge's tools in an outgoing provider payload", async () => {
    const settings = { toolPrefix: "mcp", requestTimeoutMs: 30000, maxRetries: 5 };
    let activeTools: string[] = [];
    const bridge = new ToolBridge(settings, {
      registerTool: () => {},
      getActiveTools: () => activeTools,
      setActiveTools: (names: string[]) => { activeTools = names; },
    });
    await bridge.refreshTools("db", {
      request: async () => ({
        tools: [
          { name: "a_tool", inputSchema: { type: "object" } },
          { name: "z_tool", inputSchema: { type: "object" } },
        ],
      }),
    } as unknown as Client);

    const foreign = { type: "function", function: { name: "bash" } };
    const payload = {
      model: "test-model",
      tools: [
        { type: "function", function: { name: "mcp_db_z_tool" } },
        foreign,
        { type: "function", function: { name: "mcp_db_a_tool" } },
      ],
    };

    const ordered = bridge.orderPayloadTools(payload) as {
      model: string;
      tools: Array<{ type?: string; name?: string; function?: { name?: string } }>;
    };
    const names = ordered.tools.map((tool) => tool.function?.name ?? tool.name);

    assert.deepEqual(
      names,
      ["mcp_db_a_tool", "bash", "mcp_db_z_tool"],
      "Only this bridge's tools move, and only among the slots they already hold",
    );
    assert.equal(ordered.model, "test-model");
    assert.equal(ordered.tools[1], foreign, "another extension's definition keeps its slot");
    assert.equal(
      (payload.tools[0] as { function: { name: string } }).function.name,
      "mcp_db_z_tool",
      "The caller's payload is not mutated",
    );
  });

  it("keeps Pi's reserved trailing declaration and slot cache_control in place", async () => {
    const settings = { toolPrefix: "mcp", requestTimeoutMs: 30000, maxRetries: 5 };
    let activeTools: string[] = [];
    const bridge = new ToolBridge(settings, {
      registerTool: () => {},
      getActiveTools: () => activeTools,
      setActiveTools: (names: string[]) => { activeTools = names; },
    });
    await bridge.refreshTools("db", {
      request: async () => ({
        tools: [
          { name: "a_tool", inputSchema: { type: "object" } },
          { name: "z_tool", inputSchema: { type: "object" } },
        ],
      }),
    } as unknown as Client);

    // Pi attaches `cache_control` to the last non-placeholder tool slot and appends
    // `__pi_deferred_placeholder__` after it on Anthropic models with native tool changes.
    // Reordering must keep the placeholder last AND keep `cache_control` anchored on slot 1
    // so the reordered payload matches a session that started in sorted order.
    const cacheControl = { type: "ephemeral" };
    const placeholder = { name: "__pi_deferred_placeholder__", defer_loading: true };
    const aWithCache = { name: "mcp_db_a_tool", cache_control: cacheControl };
    const payload = {
      tools: [{ name: "mcp_db_z_tool" }, aWithCache, placeholder],
    };

    const ordered = bridge.orderPayloadTools(payload) as {
      tools: Array<{ name: string; cache_control?: unknown }>;
    };

    assert.deepEqual(ordered.tools, [
      { name: "mcp_db_a_tool" },
      { name: "mcp_db_z_tool", cache_control: cacheControl },
      placeholder,
    ]);
    assert.equal("cache_control" in (ordered.tools[0] ?? {}), false);
    assert.equal(ordered.tools[2], placeholder);
    assert.deepEqual(
      aWithCache,
      { name: "mcp_db_a_tool", cache_control: cacheControl },
      "The caller's tool definition is not mutated",
    );
  });

  it("leaves an already ordered payload, and a payload without tools, untouched", async () => {
    const settings = { toolPrefix: "mcp", requestTimeoutMs: 30000, maxRetries: 5 };
    const bridge = new ToolBridge(settings, {
      registerTool: () => {},
      getActiveTools: () => [],
      setActiveTools: () => {},
    });
    await bridge.refreshTools("db", {
      request: async () => ({
        tools: [
          { name: "a_tool", inputSchema: { type: "object" } },
          { name: "z_tool", inputSchema: { type: "object" } },
        ],
      }),
    } as unknown as Client);

    // Anthropic-style definitions carry `name` at the top level.
    const unordered = { tools: [{ name: "mcp_db_z_tool" }, { name: "bash" }, { name: "mcp_db_a_tool" }] };
    const ordered = bridge.orderPayloadTools(unordered) as { tools: Array<{ name: string }> };
    assert.deepEqual(ordered.tools.map((tool) => tool.name), ["mcp_db_a_tool", "bash", "mcp_db_z_tool"]);
    assert.equal(bridge.orderPayloadTools(ordered), ordered, "An ordered payload is returned as is");

    const withoutTools = { model: "test-model" };
    assert.equal(bridge.orderPayloadTools(withoutTools), withoutTools);
    assert.equal(bridge.orderPayloadTools(undefined), undefined);
  });

  it("orders Google/Vertex config.tools[].functionDeclarations and leaves non-function tool groups untouched", async () => {
    const settings = { toolPrefix: "mcp", requestTimeoutMs: 30000, maxRetries: 5 };
    const bridge = new ToolBridge(settings, {
      registerTool: () => {},
      getActiveTools: () => [],
      setActiveTools: () => {},
    });
    await bridge.refreshTools("db", {
      request: async () => ({
        tools: [
          { name: "a_tool", inputSchema: { type: "object" } },
          { name: "z_tool", inputSchema: { type: "object" } },
        ],
      }),
    } as unknown as Client);

    const googleSearchGroup = { googleSearch: {} };
    const foreignRead = { name: "read", description: "Read file" };
    const functionGroup = {
      functionDeclarations: [
        { name: "mcp_db_z_tool" },
        foreignRead,
        { name: "mcp_db_a_tool" },
      ],
    };
    const payload = {
      model: "gemini-2.5-pro",
      contents: [],
      config: {
        systemInstruction: "sys",
        tools: [googleSearchGroup, functionGroup],
      },
    };

    const ordered = bridge.orderPayloadTools(payload) as {
      model: string;
      config: {
        systemInstruction: string;
        tools: Array<{ googleSearch?: Record<string, never>; functionDeclarations?: Array<{ name: string }> }>;
      };
    };

    assert.equal(ordered.config.tools[0], googleSearchGroup, "non-function Gemini tool group keeps its reference");
    assert.deepEqual(
      ordered.config.tools[1]?.functionDeclarations?.map((decl) => decl.name),
      ["mcp_db_a_tool", "read", "mcp_db_z_tool"],
    );
    assert.equal(ordered.config.tools[1]?.functionDeclarations?.[1], foreignRead);
    assert.equal(
      functionGroup.functionDeclarations[0]?.name,
      "mcp_db_z_tool",
      "The caller's Google payload is not mutated",
    );
    assert.equal(bridge.orderPayloadTools(ordered), ordered, "An ordered Google payload is returned as is");
  });

  it("orders AWS Bedrock Converse toolConfig.tools and keeps trailing cachePoint and toolChoice intact", async () => {
    const settings = { toolPrefix: "mcp", requestTimeoutMs: 30000, maxRetries: 5 };
    const bridge = new ToolBridge(settings, {
      registerTool: () => {},
      getActiveTools: () => [],
      setActiveTools: () => {},
    });
    await bridge.refreshTools("db", {
      request: async () => ({
        tools: [
          { name: "a_tool", inputSchema: { type: "object" } },
          { name: "z_tool", inputSchema: { type: "object" } },
        ],
      }),
    } as unknown as Client);

    const foreignBash = { toolSpec: { name: "bash" } };
    const cachePoint = { cachePoint: { type: "default" } };
    const toolChoice = { auto: {} };
    const payload = {
      modelId: "anthropic.claude-sonnet-4-6",
      toolConfig: {
        tools: [
          { toolSpec: { name: "mcp_db_z_tool" } },
          foreignBash,
          { toolSpec: { name: "mcp_db_a_tool" } },
          cachePoint,
        ],
        toolChoice,
      },
    };

    const ordered = bridge.orderPayloadTools(payload) as {
      modelId: string;
      toolConfig: {
        tools: Array<{ toolSpec?: { name: string }; cachePoint?: { type: string } }>;
        toolChoice: unknown;
      };
    };

    assert.deepEqual(ordered.toolConfig.tools, [
      { toolSpec: { name: "mcp_db_a_tool" } },
      foreignBash,
      { toolSpec: { name: "mcp_db_z_tool" } },
      cachePoint,
    ]);
    assert.equal(ordered.toolConfig.tools[1], foreignBash);
    assert.equal(ordered.toolConfig.tools[3], cachePoint);
    assert.equal(ordered.toolConfig.toolChoice, toolChoice);
    assert.equal(
      (payload.toolConfig.tools[0] as { toolSpec: { name: string } }).toolSpec.name,
      "mcp_db_z_tool",
      "The caller's Bedrock payload is not mutated",
    );
    assert.equal(bridge.orderPayloadTools(ordered), ordered, "An ordered Bedrock payload is returned as is");
  });

  it("orders pi-messages context.messages[].toolsAdded per system message while leaving non-system messages untouched", async () => {
    const settings = { toolPrefix: "mcp", requestTimeoutMs: 30000, maxRetries: 5 };
    const bridge = new ToolBridge(settings, {
      registerTool: () => {},
      getActiveTools: () => [],
      setActiveTools: () => {},
    });
    await bridge.refreshTools("db", {
      request: async () => ({
        tools: [
          { name: "a_tool", inputSchema: { type: "object" } },
          { name: "z_tool", inputSchema: { type: "object" } },
        ],
      }),
    } as unknown as Client);

    type PiMessagesEntry = {
      role: string;
      content: unknown;
      toolsAdded?: Array<{ name: string; description: string; parameters: { type: string } }>;
      toolsRemoved?: Array<{ name: string }>;
      timestamp: number;
    };
    const foreignRead = { name: "read", description: "Read", parameters: { type: "object" } };
    const userMsg: PiMessagesEntry = { role: "user", content: [{ type: "text", text: "hi" }], timestamp: 1 };
    const alreadyOrderedSystemMsg: PiMessagesEntry = {
      role: "system",
      content: "",
      toolsAdded: [{ name: "mcp_db_a_tool", description: "A", parameters: { type: "object" } }],
      toolsRemoved: [{ name: "mcp_db_z_tool" }],
      timestamp: 2,
    };
    const options = { temperature: 0, cacheRetention: "long" };
    const payload: { model: string; context: { messages: PiMessagesEntry[] }; options: typeof options } = {
      model: "claude-sonnet-4-6",
      context: {
        messages: [
          {
            role: "system",
            content: "base prompt",
            toolsAdded: [
              { name: "mcp_db_z_tool", description: "Z", parameters: { type: "object" } },
              foreignRead,
              { name: "mcp_db_a_tool", description: "A", parameters: { type: "object" } },
            ],
            timestamp: 0,
          },
          userMsg,
          alreadyOrderedSystemMsg,
        ],
      },
      options,
    };

    const ordered = bridge.orderPayloadTools(payload) as typeof payload;
    assert.deepEqual(
      ordered.context.messages[0]?.toolsAdded?.map((tool) => tool.name),
      ["mcp_db_a_tool", "read", "mcp_db_z_tool"],
    );
    assert.equal(ordered.context.messages[0]?.toolsAdded?.[1], foreignRead);
    assert.equal(ordered.context.messages[1], userMsg, "Non-system messages keep their reference");
    assert.equal(
      ordered.context.messages[2],
      alreadyOrderedSystemMsg,
      "System messages whose toolsAdded needs no reorder keep their reference",
    );
    assert.equal(ordered.options, options);
    assert.equal(
      payload.context.messages[0]?.toolsAdded?.[0]?.name,
      "mcp_db_z_tool",
      "The caller's pi-messages payload is not mutated",
    );
    assert.equal(bridge.orderPayloadTools(ordered), ordered, "An ordered pi-messages payload is returned as is");
  });

  it("orders nested mid-conversation tools even when top-level tools are also sorted in the same payload", async () => {
    const settings = { toolPrefix: "mcp", requestTimeoutMs: 30000, maxRetries: 5 };
    const bridge = new ToolBridge(settings, {
      registerTool: () => {},
      getActiveTools: () => [],
      setActiveTools: () => {},
    });
    await bridge.refreshTools("db", {
      request: async () => ({
        tools: [
          { name: "a_tool", inputSchema: { type: "object" } },
          { name: "z_tool", inputSchema: { type: "object" } },
        ],
      }),
    } as unknown as Client);

    const payload = {
      model: "claude-sonnet-4-6",
      tools: [
        { name: "mcp_db_z_tool", description: "Z", input_schema: { type: "object" } },
        { name: "mcp_db_a_tool", description: "A", input_schema: { type: "object" } },
      ],
      context: {
        messages: [
          {
            role: "system",
            content: "base prompt",
            toolsAdded: [
              { name: "mcp_db_z_tool", description: "Z", parameters: { type: "object" } },
              { name: "mcp_db_a_tool", description: "A", parameters: { type: "object" } },
            ],
            timestamp: 0,
          },
        ],
      },
    };

    const ordered = bridge.orderPayloadTools(payload) as typeof payload & {
      context: { messages: Array<{ toolsAdded: Array<{ name: string }> }> };
    };
    assert.deepEqual(
      ordered.tools.map((tool) => tool.name),
      ["mcp_db_a_tool", "mcp_db_z_tool"],
      "Top-level tools are sorted",
    );
    assert.deepEqual(
      ordered.context.messages[0]?.toolsAdded.map((tool) => tool.name),
      ["mcp_db_a_tool", "mcp_db_z_tool"],
      "Nested mid-conversation toolsAdded is sorted in the same payload as top-level tools",
    );
    assert.equal(
      bridge.orderPayloadTools(ordered),
      ordered,
      "Re-running orderPayloadTools on the combined ordered payload returns the same reference",
    );
  });

  it("keeps sorting historical declarations and mid-conversation removals after tools are withdrawn, displaced, or removed until resetSessionState", async () => {
    const settings = { toolPrefix: "mcp", requestTimeoutMs: 30000, maxRetries: 5 };
    let activeTools: string[] = [];
    const bridge = new ToolBridge(settings, {
      registerTool: () => {},
      getActiveTools: () => activeTools,
      setActiveTools: (names: string[]) => {
        activeTools = names;
      },
    });
    const clientWith = (toolNames: readonly string[]): Client =>
      ({
        request: async () => ({
          tools: toolNames.map((name) => ({ name, inputSchema: { type: "object" } })),
        }),
      }) as unknown as Client;

    // 1. Register tools on server "db", then withdraw one via tools/list_changed and remove "db".
    await bridge.refreshTools("db", clientWith(["a_tool", "m_tool", "z_tool"]));
    await bridge.refreshTools("db", clientWith(["a_tool"]));
    bridge.removeServerTools("db");

    // 2. Register a colliding base name on "my-srv" and displace it with "my_srv".
    await bridge.refreshTools("my-srv", clientWith(["run"]));
    await bridge.refreshTools("my_srv", clientWith(["run"]));
    const displacedBaseName = "mcp_my_srv_run";
    const hashedName = activeTools.find(
      (name) => name.startsWith(`${displacedBaseName}_`) && name !== displacedBaseName,
    );
    assert.ok(hashedName, "Displaced incumbent received a deterministic hashed name");

    const cache = { type: "ephemeral" };
    interface RemovalBlock {
      type: "tool_removal";
      tool: { type: "tool_reference"; name: string };
      cache_control?: { type: string };
    }
    const anthropicPayload: {
      model: string;
      tools: Array<{ name: string; input_schema: { type: string }; cache_control?: { type: string } }>;
      messages: Array<{ role: "system"; content: RemovalBlock[] }>;
    } = {
      model: "claude-sonnet-4-6",
      tools: [
        { name: "mcp_db_z_tool", input_schema: { type: "object" } },
        { name: "mcp_db_a_tool", input_schema: { type: "object" }, cache_control: cache },
      ],
      messages: [
        {
          role: "system",
          content: [
            { type: "tool_removal", tool: { type: "tool_reference", name: "mcp_db_z_tool" } },
            { type: "tool_removal", tool: { type: "tool_reference", name: "mcp_db_m_tool" } },
            {
              type: "tool_removal",
              tool: { type: "tool_reference", name: "mcp_db_a_tool" },
              cache_control: cache,
            },
          ],
        },
        {
          role: "system",
          content: [
            { type: "tool_removal", tool: { type: "tool_reference", name: hashedName } },
            { type: "tool_removal", tool: { type: "tool_reference", name: displacedBaseName } },
          ],
        },
      ],
    };

    const orderedAnthropic = bridge.orderPayloadTools(anthropicPayload) as typeof anthropicPayload;
    assert.deepEqual(
      orderedAnthropic.tools.map((t) => t.name),
      ["mcp_db_a_tool", "mcp_db_z_tool"],
      "Historical top-level tools stay sorted after server removal",
    );
    assert.equal(orderedAnthropic.tools[1]?.cache_control, cache);
    assert.deepEqual(
      orderedAnthropic.messages[0]?.content.map((b) => [b.tool.name, b.cache_control]),
      [
        ["mcp_db_a_tool", undefined],
        ["mcp_db_m_tool", undefined],
        ["mcp_db_z_tool", cache],
      ],
      "Mid-conversation tool_removal blocks stay sorted for withdrawn and removed tools",
    );
    assert.deepEqual(
      orderedAnthropic.messages[1]?.content.map((b) => b.tool.name),
      [displacedBaseName, hashedName].sort(),
      "Displaced base name stays sorted alongside hashed name in mid-conversation removals",
    );

    const piMessagesPayload = {
      model: "claude-sonnet-4-6",
      context: {
        messages: [
          {
            role: "system",
            content: "",
            toolsAdded: [{ name: "mcp_db_z_tool" }, { name: "mcp_db_a_tool" }],
            toolsRemoved: [
              { name: "mcp_db_z_tool" },
              { name: "mcp_db_m_tool" },
              { name: "mcp_db_a_tool" },
            ],
          },
        ],
      },
    };
    const orderedPi = bridge.orderPayloadTools(piMessagesPayload) as typeof piMessagesPayload;
    assert.deepEqual(
      orderedPi.context.messages[0]?.toolsAdded.map((t) => t.name),
      ["mcp_db_a_tool", "mcp_db_z_tool"],
    );
    assert.deepEqual(
      orderedPi.context.messages[0]?.toolsRemoved.map((t) => t.name),
      ["mcp_db_a_tool", "mcp_db_m_tool", "mcp_db_z_tool"],
    );

    // After a non-reload session reset, retired names from the prior session are no longer owned.
    bridge.resetSessionState();
    assert.equal(
      bridge.orderPayloadTools(anthropicPayload),
      anthropicPayload,
      "resetSessionState clears sessionOwnedToolNames so prior-session tools are not touched in a new session",
    );
  });

  it("re-orders active owned tools on orderActiveTools without re-activating inactive tools or writing when ordered", async () => {
    const settings = { toolPrefix: "mcp", requestTimeoutMs: 30000, maxRetries: 5 };
    let activeTools: string[] = ["bash"];
    let writes = 0;
    const bridge = new ToolBridge(settings, {
      registerTool: () => {},
      getActiveTools: () => activeTools,
      setActiveTools: (names: string[]) => {
        writes += 1;
        activeTools = names;
      },
    });
    const clientFor = (name: string): Client =>
      ({
        request: async () => ({
          tools: [{ name, inputSchema: { type: "object" } }],
        }),
      }) as unknown as Client;

    await bridge.refreshTools("alpha", clientFor("a_tool"));
    await bridge.refreshTools("beta", clientFor("b_tool"));
    await bridge.refreshTools("gamma", clientFor("g_tool"));
    assert.deepEqual(activeTools, ["bash", "mcp_alpha_a_tool", "mcp_beta_b_tool", "mcp_gamma_g_tool"]);

    const writesAfterConnect = writes;
    bridge.orderActiveTools();
    assert.equal(writes, writesAfterConnect, "Already-ordered active list must not trigger setActiveTools");

    // Simulate `/tree` restoring transcript first-appearance order after `beta` connected mid-session.
    activeTools = ["bash", "mcp_alpha_a_tool", "mcp_gamma_g_tool", "mcp_beta_b_tool"];
    bridge.orderActiveTools();
    assert.deepEqual(activeTools, ["bash", "mcp_alpha_a_tool", "mcp_beta_b_tool", "mcp_gamma_g_tool"]);
    assert.equal(writes, writesAfterConnect + 1);

    // Simulate `/tree` navigating back to an earlier branch where `beta` was not active yet.
    activeTools = ["mcp_gamma_g_tool", "bash", "mcp_alpha_a_tool"];
    bridge.orderActiveTools();
    assert.deepEqual(
      activeTools,
      ["mcp_alpha_a_tool", "bash", "mcp_gamma_g_tool"],
      "Inactive server tools must stay inactive while active owned slots are ordered",
    );
  });

  it("keeps other extensions' tools in their own positions", async () => {
    let activeTools: string[] = ["bash", "read", "other_ext_tool"];
    const mockPi = {
      registerTool: () => {},
      getActiveTools: () => activeTools,
      setActiveTools: (names: string[]) => { activeTools = names; },
    };
    const mockClient = {
      request: async () => ({
        tools: [
          { name: "z_tool", inputSchema: { type: "object" } },
          { name: "a_tool", inputSchema: { type: "object" } },
        ],
      }),
    } as unknown as Client;

    const settings = { toolPrefix: "mcp", requestTimeoutMs: 30000, maxRetries: 5 };
    const bridge = new ToolBridge(settings, mockPi);
    await bridge.refreshTools("db", mockClient);

    assert.deepEqual(activeTools, [
      "bash",
      "read",
      "other_ext_tool",
      "mcp_db_a_tool",
      "mcp_db_z_tool",
    ]);
  });

  it("undoes registerTool auto-activation when a live refresh leaves the desired active set unchanged", async () => {
    const activeTools: string[] = [];
    const seenRegistrations = new Set<string>();
    let allowlistReassertsAll = false;
    // Mirrors Pi's AgentSession._refreshToolRegistry(): registering a tool name for the first
    // time activates it automatically, and an active --tools allowlist re-adds matching tools
    // on every registerTool() call. Also mutates activeTools in place to verify _reconcileTools
    // snapshots the pre-registration list rather than holding a live array reference.
    const mockPi = {
      registerTool: (tool: { name: string }) => {
        if ( (!seenRegistrations.has(tool.name) || allowlistReassertsAll) && !activeTools.includes(tool.name)) {
          activeTools.push(tool.name);
        }
        seenRegistrations.add(tool.name);
      },
      getActiveTools: () => activeTools,
      setActiveTools: (names: string[]) => {
        activeTools.splice(0, activeTools.length, ...names);
      },
    };

    const dashed = { name: "a-b", inputSchema: { type: "object" } };
    const underscored = { name: "a_b", inputSchema: { type: "object" } };
    let serverTools = [underscored];
    const mockClient = {
      request: async () => ({ tools: serverTools }),
    } as unknown as Client;

    const settings = { toolPrefix: "mcp", requestTimeoutMs: 30000, maxRetries: 5 };
    const bridge = new ToolBridge(settings, mockPi);

    // 1. Connect with `a_b` (`mcp_db_a_b`), deactivate it by policy, then drop it so
    //    `droppedToolState` remembers `a_b` as inactive.
    await bridge.refreshTools("db", mockClient);
    activeTools.length = 0;
    serverTools = [];
    await bridge.refreshTools("db", mockClient);

    // 2. Advertise `a-b` alone (`mcp_db_a_b`, already in seenRegistrations), then deactivate it.
    serverTools = [dashed];
    await bridge.refreshTools("db", mockClient);
    assert.deepEqual(activeTools, ["mcp_db_a_b"]);
    activeTools.length = 0;

    // 3. Re-advertise `a_b` alongside `a-b`. Both should stay inactive (`a_b` was dropped while
    //    inactive; `a-b` was just deactivated), even though `a-b` is registered under its hashed
    //    Pi name for the very first time and `registerTool` auto-activates that new Pi name.
    serverTools = [dashed, underscored];
    await bridge.refreshTools("db", mockClient);
    assert.deepEqual(
      activeTools,
      [],
      "A shifted inactive tool whose new hashed Pi name is auto-activated by registerTool must be deactivated",
    );

    // 4. With `--tools` allowlist semantics (registerTool re-activating registered tools on every
    //    call), a no-op live refresh must still preserve a policy deactivation.
    allowlistReassertsAll = true;
    await bridge.refreshTools("db", mockClient);
    assert.deepEqual(
      activeTools,
      [],
      "A no-op live refresh must undo any tool re-activation performed by registerTool",
    );
  });

  it("deactivates server tools on disconnect", async () => {
    const registeredTools: TestToolDefinition[] = [];
    let activeTools: string[] = ["mcp_myserver_echo", "mcp_myserver_count", "other_tool"];

    const mockPi = {
      registerTool: (t: unknown) => registeredTools.push(t as TestToolDefinition),
      getAllTools: () => registeredTools.map((t) => ({ name: t.name, description: t.description, parameters: t.parameters, sourceInfo: { path: "test", line: 0 } })),
      getActiveTools: () => activeTools,
      setActiveTools: (names: string[]) => { activeTools = names; },
    };

    const settings = { toolPrefix: "mcp", requestTimeoutMs: 30000, maxRetries: 5 };
    const bridge = new ToolBridge(settings, mockPi);

    // Simulate already-registered tools
    const serverTools = new Set(["mcp_myserver_echo", "mcp_myserver_count"]);
    (bridge as unknown as { serverToolNames: Map<string, Set<string>> }).serverToolNames.set("myserver", serverTools);

    bridge.deactivateServer("myserver");

    // Server tools should be removed, other_tool preserved
    assert.ok(!activeTools.includes("mcp_myserver_echo"));
    assert.ok(!activeTools.includes("mcp_myserver_count"));
    assert.ok(activeTools.includes("other_tool"));
    assert.deepEqual(bridge.getToolActivity("myserver"), { discovered: 2, active: 0, expected: 0 });
  });

  it("re-registers tools on repeated refresh to capture new client", async () => {
    const registeredTools: TestToolDefinition[] = [];
    let activeTools: string[] = [];

    const mockPi = {
      registerTool: (t: unknown) => registeredTools.push(t as TestToolDefinition),
      getAllTools: () => registeredTools.map((t) => ({ name: t.name, description: t.description, parameters: t.parameters, sourceInfo: { path: "test", line: 0 } })),
      getActiveTools: () => activeTools,
      setActiveTools: (names: string[]) => { activeTools = names; },
    };

    const mockClient = {
      request: async () => ({
        tools: [{
          name: "echo",
          description: "Echo",
          inputSchema: { type: "object", properties: {}, required: [] },
        }],
      }),
    } as unknown as Client;

    const settings = { toolPrefix: "mcp", requestTimeoutMs: 30000, maxRetries: 5 };
    const bridge = new ToolBridge(settings, mockPi);

    await bridge.refreshTools("myserver", mockClient);
    await bridge.refreshTools("myserver", mockClient); // re-register with same client
    await bridge.refreshTools("myserver", mockClient); // re-register with same client

    // Tools are re-registered each time (Pi's registerTool overwrites by name)
    // This ensures reconnection captures the new client reference
    assert.equal(registeredTools.length, 3);
    // But only one tool name is active (no duplicates)
    assert.equal(activeTools.length, 1);
    assert.equal(activeTools[0], "mcp_myserver_echo");
  });

  it("includes annotation hints in tool description", async () => {
    const registeredTools: TestToolDefinition[] = [];
    let annotationActiveTools: string[] = [];
    const mockPi = {
      registerTool: (t: unknown) => registeredTools.push(t as TestToolDefinition),
      getAllTools: () => registeredTools.map((t) => ({ name: t.name, description: t.description, parameters: t.parameters, sourceInfo: { path: "test", line: 0 } })),
      getActiveTools: () => annotationActiveTools,
      setActiveTools: (names: string[]) => { annotationActiveTools = names; },
    };
    const mockClient = {
      request: async () => ({
        tools: [{
          name: "delete_record",
          description: "Delete a record",
          inputSchema: { type: "object", properties: {}, required: [] },
          annotations: { destructiveHint: true, idempotentHint: false, readOnlyHint: false },
        }],
      }),
    } as unknown as Client;

    const settings = { toolPrefix: "mcp", requestTimeoutMs: 30000, maxRetries: 5 };
    const bridge = new ToolBridge(settings, mockPi);
    await bridge.refreshTools("myserver", mockClient);

    const tool = registeredTools[0]!;
    assert.ok(tool.description.includes("⚠️ destructive"));
  });

  it("passes through MCP image content and filters non-text blocks on isError", async () => {
    const registeredTools: TestToolDefinition[] = [];
    let activeTools: string[] = [];
    const mockPi = {
      registerTool: (t: unknown) => registeredTools.push(t as TestToolDefinition),
      getActiveTools: () => activeTools,
      setActiveTools: (names: string[]) => { activeTools = names; },
    };

    let callResponse: Record<string, unknown> = {
      content: [
        { type: "text", text: "Screenshot captured" },
        { type: "image", data: "iVBORw0KGgo=", mimeType: "image/png" },
      ],
      isError: false,
    };

    const mockClient = {
      request: async (req: { method: string }) => {
        if (req.method === "tools/list") {
          return {
            tools: [{
              name: "screenshot",
              description: "Take a screenshot",
              inputSchema: { type: "object", properties: {}, required: [] },
            }],
          };
        }
        return callResponse;
      },
    } as unknown as Client;

    const settings = { toolPrefix: "mcp", requestTimeoutMs: 30000, maxRetries: 5 };
    const bridge = new ToolBridge(settings, mockPi);
    await bridge.refreshTools("myserver", mockClient);

    const tool = registeredTools[0]!;
    const okResult = await tool.execute("call-1", {}, undefined, undefined, undefined);
    assert.deepEqual(okResult.content, [
      { type: "text", text: "Screenshot captured" },
      { type: "image", data: "iVBORw0KGgo=", mimeType: "image/png" },
    ]);

    // When isError is true with mixed image + text content, only text blocks form the error message
    callResponse = {
      content: [
        { type: "image", data: "iVBORw0KGgo=", mimeType: "image/png" },
        { type: "text", text: "Render failed" },
      ],
      isError: true,
    };
    await assert.rejects(
      () => tool.execute("call-2", {}, undefined, undefined, undefined),
      (err: { message?: string; code?: string }) => {
        assert.equal(err.message, "Render failed");
        assert.equal(err.code, "tool");
        return true;
      },
    );

    // When isError is true with only image content, falls back to "Tool reported an error"
    callResponse = {
      content: [
        { type: "image", data: "iVBORw0KGgo=", mimeType: "image/png" },
      ],
      isError: true,
    };
    await assert.rejects(
      () => tool.execute("call-3", {}, undefined, undefined, undefined),
      (err: { message?: string; code?: string }) => {
        assert.equal(err.message, "Tool reported an error");
        assert.equal(err.code, "tool");
        return true;
      },
    );
    callResponse = {
      content: [
        { type: "resource", resource: { uri: "image://preview", mimeType: "image/png", blob: "YWJj" } },
        { type: "text", text: "Embedded render failed" },
      ],
      isError: true,
    };
    await assert.rejects(
      () => tool.execute("call-4", {}, undefined, undefined, undefined),
      { message: "Embedded render failed", code: "tool" },
    );
    callResponse = {
      content: [
        { type: "resource", resource: { uri: "image://preview", mimeType: "image/png", blob: "YWJj" } },
      ],
      isError: true,
    };
    await assert.rejects(
      () => tool.execute("call-5", {}, undefined, undefined, undefined),
      { message: "Tool reported an error", code: "tool" },
    );
  });

  it("disambiguates intra-server and cross-server tool name collisions and isolates server deactivation", async () => {
    const registeredTools = new Map<string, ToolDefinition>();
    let activeTools: string[] = [];
    const mockPi = {
      registerTool: (t: unknown) => registeredTools.set((t as ToolDefinition).name, t as ToolDefinition),
      getActiveTools: () => activeTools,
      setActiveTools: (names: string[]) => { activeTools = names; },
    };
    const settings = { toolPrefix: "mcp", requestTimeoutMs: 30000, maxRetries: 5 };
    const bridge = new ToolBridge(settings, mockPi);

    // Intra-server collision: "my-tool" and "my_tool" on server "alpha"
    const clientAlpha = {
      request: async () => ({
        tools: [
          { name: "my-tool", inputSchema: { type: "object" } },
          { name: "my_tool", inputSchema: { type: "object" } },
        ],
      }),
    } as unknown as Client;
    await bridge.refreshTools("alpha", clientAlpha);
    assert.equal(activeTools.length, 2, "Both colliding intra-server tools must be active");
    assert.ok(activeTools.includes("mcp_alpha_my_tool"));
    assert.ok(activeTools.some((n) => /^mcp_alpha_my_tool_[0-9a-f]{8}$/.test(n)));

    // Cross-server collision: server "a_b" tool "c" vs server "a" tool "b_c"
    const clientAB = {
      request: async () => ({
        tools: [{ name: "c", inputSchema: { type: "object" } }],
      }),
    } as unknown as Client;
    const clientA = {
      request: async () => ({
        tools: [{ name: "b_c", inputSchema: { type: "object" } }],
      }),
    } as unknown as Client;

    await bridge.refreshTools("a_b", clientAB);
    await bridge.refreshTools("a", clientA);

    const hashedAB = buildToolName("mcp", "a_b", "c", true);
    const hashedA = buildToolName("mcp", "a", "b_c", true);
    assert.ok(!activeTools.includes("mcp_a_b_c"), "Colliding canonical name must be hidden");
    assert.ok(activeTools.includes(hashedAB), "Incumbent server moves to deterministic hashed name");
    assert.ok(activeTools.includes(hashedA), "Second server gets disambiguated hashed name");

    // Deactivating server "a" must NOT deactivate server "a_b"'s hashed tool
    bridge.deactivateServer("a");
    assert.ok(activeTools.includes(hashedAB), "Server a_b tool must remain active");
    assert.ok(!activeTools.includes(hashedA), "Server a tool must be deactivated");

    // Removing server "a_b" releases the collision so server "a" can reclaim "mcp_a_b_c" on refresh
    bridge.removeServer("a_b");
    assert.ok(!activeTools.includes(hashedAB));
    await bridge.refreshTools("a", clientA);
    assert.ok(activeTools.includes("mcp_a_b_c"), "Server a claims canonical name once a_b is removed");
  });

  it("gives the unhashed name to the exact-match tool in an intra-server collision, whatever the tools/list order (#213)", async () => {
    const registeredTools = new Map<string, TestToolDefinition>();
    const registrationOrder: string[] = [];
    let activeTools: string[] = [];
    const mockPi = {
      registerTool: (t: unknown) => {
        const tool = t as TestToolDefinition;
        registrationOrder.push(tool.name);
        registeredTools.set(tool.name, tool);
      },
      getActiveTools: () => activeTools,
      setActiveTools: (names: string[]) => {
        activeTools = names;
      },
    };

    let toolsList: string[] = [];
    let dispatched = "";
    const mockClient = {
      request: async () => ({
        tools: toolsList.map((name) => ({ name, inputSchema: { type: "object" } })),
      }),
      callTool: async (params: { name: string }) => {
        dispatched = params.name;
        return { content: [{ type: "text", text: "ok" }] };
      },
    } as unknown as Client;

    const bridge = new ToolBridge(
      { toolPrefix: "mcp", requestTimeoutMs: 30000, maxRetries: 5 },
      mockPi,
    );
    const hashedHyphen = buildToolName("mcp", "alpha", "my-tool", true);
    const dispatchThrough = async (piName: string): Promise<string> => {
      const tool = registeredTools.get(piName);
      assert.ok(tool, `${piName} must be registered`);
      await tool.execute("call", {}, undefined, undefined, undefined);
      return dispatched;
    };

    // A reconnect (or notifications/tools/list_changed) may reorder tools/list freely.
    const cases = [
      {
        list: ["read_file", "my-tool", "my_tool", "list_dir"],
        // Only the colliding pair moves (to its first member's slot, winner first);
        // read_file and list_dir keep the positions the server gave them.
        registered: ["mcp_alpha_read_file", "mcp_alpha_my_tool", hashedHyphen, "mcp_alpha_list_dir"],
      },
      {
        list: ["list_dir", "my_tool", "my-tool", "read_file"],
        registered: ["mcp_alpha_list_dir", "mcp_alpha_my_tool", hashedHyphen, "mcp_alpha_read_file"],
      },
    ];
    for (const { list, registered } of cases) {
      toolsList = list;
      registrationOrder.length = 0;
      await bridge.refreshTools("alpha", mockClient);

      assert.deepEqual(
        registrationOrder,
        registered,
        `only the colliding names may move for tools/list order ${list.join(",")}`,
      );
      assert.equal(
        await dispatchThrough("mcp_alpha_my_tool"),
        "my_tool",
        `the lossless name must own the unhashed identifier for order ${list.join(",")}`,
      );
      assert.equal(
        await dispatchThrough(hashedHyphen),
        "my-tool",
        `the sanitized name must keep the hashed identifier for order ${list.join(",")}`,
      );
      assert.deepEqual(
        [...activeTools].sort(),
        [hashedHyphen, "mcp_alpha_my_tool", "mcp_alpha_read_file", "mcp_alpha_list_dir"].sort(),
        "the tools must activate under the same names on every refresh",
      );
    }
  });

  it("breaks intra-server collision ties by raw-name code-point order, not tools/list order (#213)", async () => {
    const registeredTools = new Map<string, TestToolDefinition>();
    let activeTools: string[] = [];
    const mockPi = {
      registerTool: (t: unknown) => {
        const tool = t as TestToolDefinition;
        registeredTools.set(tool.name, tool);
      },
      getActiveTools: () => activeTools,
      setActiveTools: (names: string[]) => {
        activeTools = names;
      },
    };

    // "a-b" (U+002D) sorts before "a.b" (U+002E). The second pair sanitizes to the same
    // identifier (`mcp_alpha___`, one separator plus two substitutions) but orders differently
    // by code point than by UTF-16 code unit: U+E000 precedes U+1F600 by code point, while
    // U+1F600's lead surrogate (U+D83D) precedes U+E000 as a code unit.
    const collected = ["a.b", "a-b", "\u{1F600}", "\uE000\uE001"];
    let toolsList = collected;
    let dispatched = "";
    const mockClient = {
      request: async () => ({
        tools: toolsList.map((name) => ({ name, inputSchema: { type: "object" } })),
      }),
      callTool: async (params: { name: string }) => {
        dispatched = params.name;
        return { content: [{ type: "text", text: "ok" }] };
      },
    } as unknown as Client;

    const bridge = new ToolBridge(
      { toolPrefix: "mcp", requestTimeoutMs: 30000, maxRetries: 5 },
      mockPi,
    );
    const dispatchThrough = async (piName: string): Promise<string> => {
      const tool = registeredTools.get(piName);
      assert.ok(tool, `${piName} must be registered`);
      await tool.execute("call", {}, undefined, undefined, undefined);
      return dispatched;
    };

    for (const order of [collected, [...collected].reverse()]) {
      toolsList = order;
      await bridge.refreshTools("alpha", mockClient);

      assert.equal(await dispatchThrough("mcp_alpha_a_b"), "a-b");
      assert.equal(await dispatchThrough(buildToolName("mcp", "alpha", "a.b", true)), "a.b");
      assert.equal(await dispatchThrough("mcp_alpha___"), "\uE000\uE001");
      assert.equal(
        await dispatchThrough(buildToolName("mcp", "alpha", "\u{1F600}", true)),
        "\u{1F600}",
      );
    }
  });

  it("discards stale out-of-order refreshTools responses via monotonic generation guard", async () => {
    const registeredTools = new Map<string, ToolDefinition>();
    let activeTools: string[] = [];
    const mockPi = {
      registerTool: (t: unknown) => registeredTools.set((t as ToolDefinition).name, t as ToolDefinition),
      getActiveTools: () => activeTools,
      setActiveTools: (names: string[]) => { activeTools = names; },
    };
    const settings = { toolPrefix: "mcp", requestTimeoutMs: 30000, maxRetries: 5 };
    const bridge = new ToolBridge(settings, mockPi);

    let resolveSlow!: (val: unknown) => void;
    const slowClient = {
      request: () =>
        new Promise((resolve) => {
          resolveSlow = resolve;
        }),
    } as unknown as Client;
    const fastClient = {
      request: async () => ({
        tools: [{ name: "fresh_tool", inputSchema: { type: "object" } }],
      }),
    } as unknown as Client;

    const slowRefresh = bridge.refreshTools("srv", slowClient);
    const fastRefresh = bridge.refreshTools("srv", fastClient);
    await fastRefresh;
    assert.deepEqual(activeTools, ["mcp_srv_fresh_tool"]);

    // Now resolve the earlier slow refresh with stale tools
    resolveSlow({
      tools: [{ name: "stale_tool", inputSchema: { type: "object" } }],
    });
    await slowRefresh;

    // Stale tool must NOT overwrite or activate
    assert.deepEqual(activeTools, ["mcp_srv_fresh_tool"]);
    assert.equal(registeredTools.has("mcp_srv_stale_tool"), false);

    // Also test in-flight refresh discarded when deactivateServer is called
    let resolveBeforeDeactivate!: (val: unknown) => void;
    const clientBeforeDeactivate = {
      request: () =>
        new Promise((resolve) => {
          resolveBeforeDeactivate = resolve;
        }),
    } as unknown as Client;
    const pendingRefresh = bridge.refreshTools("srv", clientBeforeDeactivate);
    bridge.deactivateServer("srv");
    assert.deepEqual(activeTools, []);
    resolveBeforeDeactivate({
      tools: [{ name: "zombie_tool", inputSchema: { type: "object" } }],
    });
    await pendingRefresh;
    assert.deepEqual(activeTools, []);
  });

  it("throws McpError on pre-aborted signal and falls back to structuredContent when content is empty", async () => {
    const registeredTools: TestToolDefinition[] = [];
    let activeTools: string[] = [];
    const mockPi = {
      registerTool: (t: unknown) => registeredTools.push(t as TestToolDefinition),
      getActiveTools: () => activeTools,
      setActiveTools: (names: string[]) => { activeTools = names; },
    };

    let callCount = 0;
    const mockClient = {
      request: async (req: { method: string }) => {
        if (req.method === "tools/list") {
          return {
            tools: [{ name: "structured", inputSchema: { type: "object" } }],
          };
        }
        callCount++;
        return {
          content: [],
          structuredContent: { ok: true, count: 42 },
        };
      },
    } as unknown as Client;

    const settings = { toolPrefix: "mcp", requestTimeoutMs: 30000, maxRetries: 5 };
    const bridge = new ToolBridge(settings, mockPi);
    await bridge.refreshTools("myserver", mockClient);

    const tool = registeredTools[0]!;
    const abortController = new AbortController();
    abortController.abort();

    await assert.rejects(
      () => tool.execute("call-aborted", {}, abortController.signal, undefined, undefined),
      (err: { name?: string; message?: string; code?: string }) => {
        assert.equal(err.name, "McpError");
        assert.equal(err.message, "Tool execution cancelled");
        assert.equal(err.code, "protocol");
        return true;
      },
    );
    assert.equal(callCount, 0, "Must not call client.request when signal is already aborted");

    const structuredRes = await tool.execute("call-ok", {}, undefined, undefined, undefined);
    assert.equal(callCount, 1);
    assert.deepEqual(structuredRes.content, [
      { type: "text", text: JSON.stringify({ ok: true, count: 42 }, null, 2) },
    ]);
  });
});

describe("ToolBridge annotations passthrough", () => {
  async function registerWithAnnotations(annotations?: unknown): Promise<TestToolDefinition> {
    const registeredTools: TestToolDefinition[] = [];
    let annotationActiveTools: string[] = [];

    const mockPi = {
      registerTool: (t: unknown) => registeredTools.push(t as TestToolDefinition),
      getActiveTools: () => annotationActiveTools,
      setActiveTools: (names: string[]) => { annotationActiveTools = names; },
    };

    const mockClient = {
      request: async () => ({
        tools: [{
          name: "delete_record",
          description: "Delete a record",
          inputSchema: { type: "object", properties: {}, required: [] },
          ...(annotations === undefined ? {} : { annotations }),
        }],
      }),
    } as unknown as Client;

    const settings = { toolPrefix: "mcp", requestTimeoutMs: 30000, maxRetries: 5 };
    const bridge = new ToolBridge(settings, mockPi);
    await bridge.refreshTools("myserver", mockClient);

    return registeredTools[0]!;
  }

  it("passes boolean hints through to registerTool", async () => {
    const tool = await registerWithAnnotations({ destructiveHint: true, readOnlyHint: false });
    assert.deepEqual(tool.annotations, { destructiveHint: true, readOnlyHint: false });
  });

  it("passes all four hints", async () => {
    const tool = await registerWithAnnotations({
      destructiveHint: true,
      readOnlyHint: false,
      idempotentHint: true,
      openWorldHint: false,
    });
    assert.deepEqual(tool.annotations, {
      destructiveHint: true,
      readOnlyHint: false,
      idempotentHint: true,
      openWorldHint: false,
    });
  });

  it("omits the annotations key when the tool has none", async () => {
    const tool = await registerWithAnnotations();
    assert.equal("annotations" in tool, false);
  });

  it("omits the annotations key when only a title is present, and still uses it as the label", async () => {
    const tool = await registerWithAnnotations({ title: "Just a title" });
    assert.equal("annotations" in tool, false);
    assert.equal(tool.label, "Just a title");
  });

  it("does not copy the title into the structured annotations", async () => {
    const tool = await registerWithAnnotations({ title: "Delete", destructiveHint: true });
    assert.deepEqual(tool.annotations, { destructiveHint: true });
  });

  it("ignores non-boolean values and keeps the valid hints", async () => {
    // WHY: the real SDK schema rejects these before the bridge sees them; this simulates a bad payload.
    const tool = await registerWithAnnotations({
      destructiveHint: "yes",
      readOnlyHint: 1,
      openWorldHint: {},
      idempotentHint: true,
    });
    assert.deepEqual(tool.annotations, { idempotentHint: true });
  });

  it("keeps the hints in the description text", async () => {
    const tool = await registerWithAnnotations({ destructiveHint: true });
    assert.ok(tool.description.includes("⚠️ destructive"));
  });
});

// ── Content Conversion ────────────────────────────────────────────────────────

describe("convertMcpContent", () => {
  it("passes through image blocks as PiImageContent", () => {
    const out = convertMcpContent([
      { type: "image", data: "YWJj", mimeType: "image/jpeg" },
      { type: "image", data: "ZGVm" },
    ]);
    assert.deepEqual(out, [
      { type: "image", data: "YWJj", mimeType: "image/jpeg" },
      { type: "image", data: "ZGVm", mimeType: "image/png" },
    ]);
  });

  it("converts text, audio, and resource blocks to PiTextContent including empty resource text", () => {
    const out = convertMcpContent([
      { type: "text", text: "hello" },
      { type: "audio", mimeType: "audio/wav", data: "AAA=" },
      { type: "resource", resource: { uri: "file:///a.txt", text: "file body" } },
      { type: "resource", resource: { uri: "file:///empty.txt", text: "" } },
      { type: "resource", resource: { uri: "file:///b.bin", blob: "BBB=" } },
    ]);
    assert.deepEqual(out, [
      { type: "text", text: "hello" },
      { type: "text", text: "[Audio: audio/wav, base64 encoded]" },
      { type: "text", text: "file body" },
      { type: "text", text: "" },
      { type: "text", text: "[Binary resource: file:///b.bin (application/octet-stream, 2 bytes)]" },
    ]);
  });

  it("converts embedded image and binary resources like resources/read", () => {
    assert.deepEqual(convertMcpContent([
      { type: "resource", resource: { uri: "image://preview", mimeType: "image/png", blob: "YWJj" } },
      { type: "resource", resource: { uri: "file:///data", mimeType: "application/pdf", blob: "YWJj" } },
      { type: "resource", resource: { uri: "file:///empty", blob: "" } },
      { type: "resource", resource: { uri: "file:///empty-text", text: "", blob: "YWJj", mimeType: "image/png" } },
      { type: "resource", resource: "invalid-primitive" },
      { type: "resource", resource: null },
    ]), [
      { type: "image", mimeType: "image/png", data: "YWJj" },
      { type: "text", text: "[Binary resource: file:///data (application/pdf, 3 bytes)]" },
      { type: "text", text: "[Binary resource: file:///empty (application/octet-stream, 0 bytes)]" },
      { type: "text", text: "" },
      { type: "text", text: "[Resource: unknown]" },
      { type: "text", text: "[Resource: unknown]" },
    ]);
  });

  it("summarizes resource links with optional metadata and a read-resource hint", () => {
    assert.deepEqual(convertMcpContent([
      {
        type: "resource_link", uri: "file:///schema.sql", name: "schema.sql",
        title: "Database Schema", mimeType: "application/sql", size: 12, description: "Table definitions.",
      },
      { type: "resource_link", uri: "file:///empty", name: "empty", size: 0 },
      { type: "resource_link", uri: "file:///bare" },
      { type: "resource_link" },
      { type: "resource_link", uri: "file:///fallback", title: 42, name: "fallback", mimeType: " ", size: -1, description: null },
      { type: "resource_link", uri: "file:///blank-title", title: "   ", name: "blank-title", description: "   " },
      { type: "resource_link", uri: "   ", title: "", name: "" },
    ]), [
      { type: "text", text: '[Resource link: file:///schema.sql "Database Schema" (application/sql, 12 bytes) — Use mcp_read_resource to read]\nTable definitions.' },
      { type: "text", text: '[Resource link: file:///empty "empty" (0 bytes) — Use mcp_read_resource to read]' },
      { type: "text", text: "[Resource link: file:///bare — Use mcp_read_resource to read]" },
      { type: "text", text: "[Resource link: unknown — Use mcp_read_resource to read]" },
      { type: "text", text: '[Resource link: file:///fallback "fallback" — Use mcp_read_resource to read]' },
      { type: "text", text: '[Resource link: file:///blank-title "blank-title" — Use mcp_read_resource to read]' },
      { type: "text", text: "[Resource link: unknown — Use mcp_read_resource to read]" },
    ]);
  });

  it("handles non-object items, missing block fields, and unknown content types", () => {
    assert.deepEqual(
      convertMcpContent([
        null,
        42,
        { type: "text" },
        { type: "image" },
        { type: "audio" },
        { type: "custom", payload: true },
      ]),
      [
        { type: "text", text: "null" },
        { type: "text", text: "42" },
        { type: "text", text: "" },
        { type: "text", text: "[Image omitted: empty or invalid base64 payload]" },
        { type: "text", text: "[Audio: unknown, base64 encoded]" },
        { type: "text", text: '{"type":"custom","payload":true}' },
      ],
    );
  });
});

describe("buildToolDescription, buildToolAnnotations, buildToolCallContent, and toolErrorText", () => {
  it("formats tool descriptions with default fallback and annotation hints", () => {
    assert.equal(
      buildToolDescription({ name: "ping", inputSchema: {} }),
      "MCP tool: ping",
    );
    assert.equal(
      buildToolDescription({
        name: "delete_all",
        description: "Delete rows",
        inputSchema: {},
        annotations: {
          readOnlyHint: true,
          destructiveHint: true,
          idempotentHint: true,
          openWorldHint: true,
        },
      }),
      "Delete rows [read-only, ⚠️ destructive, idempotent, may have side effects]",
    );
    assert.equal(
      buildToolDescription({
        name: "noop",
        description: "No hints enabled",
        inputSchema: {},
        annotations: { readOnlyHint: false, destructiveHint: false },
      }),
      "No hints enabled",
    );
  });

  it("builds structured Pi tool annotations or undefined when no boolean hints apply", () => {
    assert.equal(buildToolAnnotations(undefined), undefined);
    assert.equal(buildToolAnnotations({ title: "Only Title" }), undefined);
    assert.deepEqual(
      buildToolAnnotations({
        title: "Ignored Title",
        readOnlyHint: true,
        destructiveHint: false,
      }),
      { readOnlyHint: true, destructiveHint: false },
    );
  });

  it("builds tool call content with structuredContent fallback and extracts text for errors", () => {
    assert.deepEqual(
      buildToolCallContent({
        content: [{ type: "text", text: "from content" }],
        structuredContent: { ignored: true },
      }),
      [{ type: "text", text: "from content" }],
    );
    assert.deepEqual(
      buildToolCallContent({
        content: [],
        structuredContent: "raw structured string",
      }),
      [{ type: "text", text: "raw structured string" }],
    );
    assert.deepEqual(
      buildToolCallContent({
        structuredContent: { count: 2 },
      }),
      [{ type: "text", text: '{\n  "count": 2\n}' }],
    );
    assert.equal(
      toolErrorText([
        { type: "text", text: "first line" },
        { type: "image", data: "YWJj", mimeType: "image/png" },
        { type: "text", text: "second line" },
      ]),
      "first line\nsecond line",
    );
  });
});

describe("structured tool results with blank text placeholders (#359)", () => {
  for (const [label, text] of [["empty", ""], ["whitespace-only", "  \n\t"]] as const) {
    it(`renders structured data on success with ${label} text`, () => {
      const outcome = buildToolCallOutcome({
        content: [{ type: "text", text }],
        structuredContent: { temperature: 22.5 },
        isError: false,
      }, "weather");
      assert.deepEqual(outcome.content, [{ type: "text", text: '{\n  "temperature": 22.5\n}' }]);
    });

    it(`renders structured data in Pi error outcomes with ${label} text`, () => {
      const result = {
        content: [{ type: "text", text }],
        structuredContent: { code: "E_WEATHER" },
        isError: true,
      };
      const outcome = buildToolCallOutcome(result, "weather", true);
      assert.equal(outcome.isError, true);
      assert.deepEqual(outcome.content, [{ type: "text", text: '{\n  "code": "E_WEATHER"\n}' }]);
      assert.deepEqual(outcome.structuredContent, result);
    });

    it(`uses structured data in the legacy error message with ${label} text`, () => {
      assert.throws(() => buildToolCallOutcome({
        content: [{ type: "text", text }],
        structuredContent: { code: "E_WEATHER" },
        isError: true,
      }, "weather"), {
        name: "McpError",
        code: "tool",
        server: "weather",
        message: '{\n  "code": "E_WEATHER"\n}',
      });
    });
  }

  it("renders structured strings and JSON scalars when all text blocks are blank", () => {
    const content = [{ type: "text", text: "" }, { type: "text", text: " \n" }];
    for (const [structuredContent, text] of [["raw \n", "raw \n"], [0, "0"], [false, "false"], [null, "null"]] as const) {
      assert.deepEqual(buildToolCallContent({ content, structuredContent }), [{ type: "text", text }]);
    }
  });

  it("keeps blank text blocks when structured data is absent", () => {
    const content = [{ type: "text", text: "" }, { type: "text", text: " \n" }];
    assert.deepEqual(buildToolCallContent({ content }), content);
  });

  it("keeps converted content and its order when any block is usable", () => {
    const empty = { type: "text", text: "" };
    const image = { type: "image", data: "YWJj", mimeType: "image/png" };
    const text = { type: "text", text: "  Existing output \n" };
    const cases = [
      { block: image, expected: image },
      { block: text, expected: text },
      { block: { type: "custom", payload: true }, expected: { type: "text", text: '{"type":"custom","payload":true}' } },
      { block: { type: "resource", resource: { uri: "file:///result.png", blob: "YWJj", mimeType: "image/png" } }, expected: image },
    ];
    for (const { block, expected } of cases) {
      assert.deepEqual(
        buildToolCallContent({ content: [empty, block], structuredContent: { ignored: true } }),
        [empty, expected],
      );
    }
  });

  it("uses the fallback when an embedded resource converts to blank text", () => {
    assert.deepEqual(buildToolCallContent({
      content: [{ type: "resource", resource: { uri: "file:///result.txt", text: " \n" } }],
      structuredContent: "fallback",
    }), [{ type: "text", text: "fallback" }]);
  });

  it("keeps original content when structuredContent is a blank string", () => {
    const content = [{ type: "text", text: " \n" }];
    for (const structuredContent of ["", "   "]) {
      assert.deepEqual(buildToolCallContent({ content, structuredContent }), content);
    }
  });

  it("falls back to a generic error message when error content and structuredContent are blank", () => {
    const image = { type: "image", data: "YWJj", mimeType: "image/png" };
    for (const structuredContent of [undefined, "", "   "]) {
      for (const text of ["", " \n"]) {
        const result = {
          content: [{ type: "text", text }],
          ...(structuredContent !== undefined ? { structuredContent } : {}),
          isError: true,
        };
        const outcome = buildToolCallOutcome(result, "weather", true);
        assert.equal(outcome.isError, true);
        assert.deepEqual(outcome.content, [{ type: "text", text: "Tool reported an error" }]);
        assert.deepEqual(outcome.structuredContent, result);

        assert.throws(() => buildToolCallOutcome(result, "weather"), {
          name: "McpError",
          code: "tool",
          server: "weather",
          message: "Tool reported an error",
        });
      }
    }

    const imageWithBlankText = buildToolCallOutcome({
      content: [{ type: "text", text: " \n" }, image],
      structuredContent: "",
      isError: true,
    }, "weather", true);
    assert.deepEqual(imageWithBlankText.content, [image, { type: "text", text: "Tool reported an error" }]);
  });
});

// ── Paginated listAllTools ─────────────────────────────────────────────────────

describe("listAllTools pagination", () => {
  for (const cycleLength of [1, 2]) {
    it(`rejects a ${cycleLength}-step tools cursor cycle without leaking cursors or fetching again`, async () => {
      const cursors = Array.from({ length: cycleLength }, (_, i) => ["private", "cursor", i].join("-"));
      const requested: Array<string | undefined> = [];
      const client = {
        listTools: async (params?: { cursor: string }) => {
          requested.push(params?.cursor);
          return { tools: [], nextCursor: cursors[(requested.length - 1) % cycleLength] };
        },
      } as unknown as Client;
      await assert.rejects(discoverServerTools({ client, serverName: "srv", requestTimeoutMs: 1000 }), (err: unknown) => {
        assert.ok(err instanceof McpError);
        assert.equal(err.message, "Failed to list tools from srv: tools/list pagination cursor repeated; server may be malfunctioning");
        assert.equal(classifyConnectFailure({
          error: err, aborted: false, retryCount: 0, maxRetries: 5,
          corruptStateRecovered: false, hasAuth: false, transport: "stdio",
        }).kind, "fail");
        let depth = 0;
        for (let cause: unknown = err; cause !== undefined; cause = cause.cause) {
          assert.ok(cause instanceof McpError);
          assert.equal(cause.code, "protocol");
          assert.equal(cause.server, "srv");
          for (const cursor of cursors) assert.ok(!`${cause.message} ${cause.stack} ${JSON.stringify(cause)}`.includes(cursor));
          depth++;
        }
        assert.equal(depth, 2);
        return true;
      });
      assert.deepEqual(requested, [undefined, ...cursors]);
    });
  }

  it("keeps cursor history local to each tools call and server", async () => {
    const client = {
      request: async (req: { params: { cursor?: string } }) => ({
        tools: [{ name: req.params.cursor ? "b" : "a", inputSchema: {} }],
        nextCursor: req.params.cursor ? "" : "shared",
      }),
    } as unknown as Client;
    for (const server of ["a", "a", "b"]) {
      assert.equal((await listAllTools(client, 1000, undefined, server)).length, 2);
    }
  });

  it("notifies on every tools traversal stopped at the page limit", async () => {
    const notices: string[] = [];
    setDiagnosticUi({ notify: (message, level) => notices.push(`${level}: ${message}`) }, true);
    try {
      for (let call = 0; call < 2; call++) {
        let pages = 0;
        const client = { request: async () => ({ tools: [], nextCursor: String(++pages) }) } as unknown as Client;
        await listAllTools(client, 1000, undefined, "srv");
        assert.equal(pages, 100);
      }
      assert.equal(notices.length, 2);
      assert.ok(notices.every((notice) => notice.startsWith("warning: pi-mcp: tools/list pagination for srv exceeded 100 pages")));
    } finally {
      setDiagnosticUi(null, false);
    }
  });

  it("rejects a cursor repeated on the 100th tools page without emitting a pagination-limit warning", async () => {
    const notices: string[] = [];
    const repeatCursor = "secret-tools-page-1-cursor";
    let pages = 0;
    const client = {
      listTools: async () => {
        pages++;
        const nextCursor = pages === 1 || pages === 100 ? repeatCursor : `cursor-${pages}`;
        return { tools: [{ name: `tool_${pages}`, inputSchema: {} }], nextCursor };
      },
    } as unknown as Client;
    setDiagnosticUi({ notify: (message, level) => notices.push(`${level}: ${message}`) }, true);
    try {
      await assert.rejects(discoverServerTools({ client, serverName: "srv", requestTimeoutMs: 1000 }), (err: unknown) => {
        assert.ok(err instanceof McpError);
        assert.equal(err.code, "protocol");
        assert.equal(err.message, "Failed to list tools from srv: tools/list pagination cursor repeated; server may be malfunctioning");
        assert.ok(!`${err.message} ${err.stack} ${JSON.stringify(err)}`.includes(repeatCursor));
        return true;
      });
      assert.equal(pages, 100);
      assert.deepEqual(notices, []);
    } finally {
      setDiagnosticUi(null, false);
    }
  });

  it("returns all 100 pages without warning when the 100th tools page clears nextCursor", async () => {
    const notices: string[] = [];
    let pages = 0;
    const client = {
      listTools: async () => {
        pages++;
        return {
          tools: [{ name: `tool_${pages}`, inputSchema: {} }],
          nextCursor: pages < 100 ? `cursor-${pages}` : undefined,
        };
      },
    } as unknown as Client;
    setDiagnosticUi({ notify: (message, level) => notices.push(`${level}: ${message}`) }, true);
    try {
      const tools = await listAllTools(client, 1000, undefined, "srv");
      assert.equal(pages, 100);
      assert.equal(tools.length, 100);
      assert.deepEqual(notices, []);
    } finally {
      setDiagnosticUi(null, false);
    }
  });

  it("preserves previously active tools when a live ToolBridge.refreshTools hits a repeated cursor", async () => {
    const registered = new Map<string, { name: string; exposure?: string }>();
    let active: string[] = ["read"];
    const bridge = new ToolBridge(
      { toolPrefix: "mcp", requestTimeoutMs: 1000, maxRetries: 2 },
      {
        registerTool: (t: unknown) => {
          const tool = t as { name: string; exposure?: string };
          registered.set(tool.name, tool);
          if (tool.exposure === "direct" && !active.includes(tool.name)) {
            active = [...active, tool.name];
          }
        },
        getActiveTools: () => [...active],
        setActiveTools: (names: string[]) => {
          active = [...names];
        },
      },
    );

    let broken = false;
    let cyclingCalls = 0;
    const client = {
      listTools: async () => {
        if (!broken) {
          return {
            tools: [
              { name: "alpha", inputSchema: {} },
              { name: "beta", inputSchema: {} },
            ],
          };
        }
        cyclingCalls++;
        return {
          tools: [{ name: "alpha", inputSchema: {} }],
          nextCursor: "stuck-cursor",
        };
      },
    } as unknown as Client;

    await bridge.refreshTools("srv", client);
    assert.deepEqual(active, ["read", "mcp_srv_alpha", "mcp_srv_beta"]);
    assert.deepEqual(bridge.getToolActivity("srv"), { discovered: 2, active: 2, expected: 2 });

    broken = true;
    await assert.rejects(bridge.refreshTools("srv", client), (err: unknown) => {
      assert.ok(err instanceof McpError);
      assert.equal(err.code, "protocol");
      assert.equal(err.message, "Failed to list tools from srv: tools/list pagination cursor repeated; server may be malfunctioning");
      return true;
    });

    assert.equal(cyclingCalls, 2);
    assert.deepEqual(active, ["read", "mcp_srv_alpha", "mcp_srv_beta"]);
    assert.deepEqual(bridge.getToolActivity("srv"), { discovered: 2, active: 2, expected: 2 });
    assert.deepEqual([...registered.keys()], ["mcp_srv_alpha", "mcp_srv_beta"]);
  });

  it("follows nextCursor until exhausted", async () => {
    const pages = [
      { tools: [{ name: "tool_a", inputSchema: {} }], nextCursor: "page2" },
      { tools: [{ name: "tool_b", inputSchema: {} }], nextCursor: "page3" },
      { tools: [{ name: "tool_c", inputSchema: {} }] }, // no nextCursor = last page
    ];
    let pageIndex = 0;

    const mockClient = {
      request: async (_req: unknown) => {
        const page = pages[pageIndex++];
        return page;
      },
    } as unknown as Client;

    const tools = await listAllTools(mockClient, 30000);
    assert.equal(tools.length, 3);
    assert.equal(tools[0]?.name, "tool_a");
    assert.equal(tools[1]?.name, "tool_b");
    assert.equal(tools[2]?.name, "tool_c");
    assert.equal(pageIndex, 3); // exactly 3 requests made
  });

  it("stops at the max-page guard when a broken server keeps returning a cursor", async () => {
    let requests = 0;
    const mockClient = {
      request: async () => {
        requests++;
        // A malfunctioning server that never stops paginating.
        return {
          tools: [{ name: `tool_${requests}`, inputSchema: {} }],
          nextCursor: `page${requests + 1}`,
        };
      },
    } as unknown as Client;

    const tools = await listAllTools(mockClient, 30000);
    assert.equal(requests, 100, "must stop requesting after the 100-page guard trips");
    assert.equal(tools.length, 100);
  });
});


// ── Request-timeout classification (#209) ────────────────────────────────────

describe("ToolBridge request-timeout classification", () => {
  interface CapturedTool {
    name: string;
    execute: (
      id: string,
      params: unknown,
      signal: AbortSignal | undefined,
      update: unknown,
      ctx: unknown,
    ) => Promise<unknown>;
  }

  function sdkTimeout(): Error {
    return SdkMcpError.fromError(ErrorCode.RequestTimeout, "Request timed out", { timeout: 100 });
  }

  function makeBridge(): { bridge: ToolBridge; tools: CapturedTool[] } {
    const tools: CapturedTool[] = [];
    const mockPi = {
      registerTool: (t: unknown) => tools.push(t as CapturedTool),
      getActiveTools: () => [] as string[],
      setActiveTools: () => undefined,
    };
    const bridge = new ToolBridge(
      { toolPrefix: "mcp", requestTimeoutMs: 100, maxRetries: 2 },
      mockPi,
    );
    return { bridge, tools };
  }

  it("labels a tools/list SDK timeout as 'timeout' so connect retries apply", async () => {
    const client = {
      request: async () => {
        throw sdkTimeout();
      },
    };
    const { bridge } = makeBridge();

    await assert.rejects(
      () => bridge.refreshTools("srv", client as unknown as Client),
      (err: unknown) => {
        assert.ok(err instanceof McpError);
        assert.equal(err.code, "timeout");
        assert.match(err.message, /Failed to list tools from srv/);
        return true;
      },
    );
  });

  it("still labels a non-timeout tools/list failure as 'protocol'", async () => {
    const client = {
      request: async () => {
        throw new Error("Unexpected token < in JSON");
      },
    };
    const { bridge } = makeBridge();

    await assert.rejects(
      () => bridge.refreshTools("srv", client as unknown as Client),
      (err: unknown) => {
        assert.ok(err instanceof McpError);
        assert.equal(err.code, "protocol");
        return true;
      },
    );
  });

  it("reports an in-flight abort as a cancellation, not as a timeout", async () => {
    // Mirror Protocol.request: an abort rejects the request with the SDK's RequestTimeout
    // error carrying the abort reason, so the bridge must test cancellation first.
    const client = {
      request: async (req: { method: string }, _schema: unknown, options?: { signal?: AbortSignal }) => {
        if (req.method === "tools/list") {
          return { tools: [{ name: "wait", inputSchema: { type: "object" } }] };
        }
        return await new Promise((_resolve, reject) => {
          options?.signal?.addEventListener("abort", () => {
            reject(SdkMcpError.fromError(ErrorCode.RequestTimeout, "AbortError: This operation was aborted"));
          });
        });
      },
    };
    const { bridge, tools } = makeBridge();
    await bridge.refreshTools("srv", client as unknown as Client);
    const tool = tools[0];
    assert.ok(tool);

    const controller = new AbortController();
    const pending = tool.execute("call-abort", {}, controller.signal, undefined, undefined);
    setTimeout(() => controller.abort(new Error("AbortError: This operation was aborted")), 10);
    await assert.rejects(pending, (err: unknown) => {
      assert.ok(err instanceof McpError);
      assert.equal(err.code, "protocol");
      assert.equal(err.message, "Tool execution cancelled");
      return true;
    });
  });

  it("still recognizes an abort-shaped rejection when no signal reaches the bridge", async () => {
    // WHY: the SDK's abort listener sets signal.aborted before rejecting, so this leg only
    // fires for a rejection produced by a signal we were never handed — keep it exercised.
    const client = {
      request: async (req: { method: string }) => {
        if (req.method === "tools/list") {
          return { tools: [{ name: "wait", inputSchema: { type: "object" } }] };
        }
        throw SdkMcpError.fromError(ErrorCode.RequestTimeout, "AbortError: This operation was aborted");
      },
    };
    const { bridge, tools } = makeBridge();
    await bridge.refreshTools("srv", client as unknown as Client);
    const tool = tools[0];
    assert.ok(tool);
    await assert.rejects(
      () => tool.execute("call-abort-nosignal", {}, undefined, undefined, undefined),
      (err: unknown) => {
        assert.ok(err instanceof McpError);
        assert.equal(err.code, "protocol");
        assert.equal(err.message, "Tool execution cancelled");
        return true;
      },
    );
  });

  it("labels a tools/call SDK timeout as 'timeout' and a protocol failure as 'protocol'", async () => {
    let callError: Error | undefined;
    const client = {
      request: async (req: { method: string }) => {
        if (req.method === "tools/list") {
          return { tools: [{ name: "do_it", inputSchema: { type: "object" } }] };
        }
        throw callError ?? new Error("no error configured");
      },
    };
    const { bridge, tools } = makeBridge();
    await bridge.refreshTools("srv", client as unknown as Client);
    const tool = tools[0];
    assert.ok(tool, "refreshTools must register the discovered tool");

    callError = sdkTimeout();
    await assert.rejects(
      () => tool.execute("call-timeout", {}, undefined, undefined, undefined),
      (err: unknown) => {
        assert.ok(err instanceof McpError);
        assert.equal(err.code, "timeout");
        assert.equal(err.server, "srv", "the failure must name the server that produced it");
        return true;
      },
    );

    callError = new Error("Unexpected token < in JSON");
    await assert.rejects(
      () => tool.execute("call-protocol", {}, undefined, undefined, undefined),
      (err: unknown) => {
        assert.ok(err instanceof McpError);
        assert.equal(err.code, "protocol");
        assert.equal(err.server, "srv", "the failure must name the server that produced it");
        return true;
      },
    );
  });
});

describe("ToolBridge error classification does not swallow server JSON-RPC errors", () => {
  it("keeps a server-side JSON-RPC error whose message mentions a timeout as 'protocol'", async () => {
    // A server error response carries its own negative JSON-RPC code; only the SDK's own
    // RequestTimeout (-32001) is a client-side timeout, so the message must not decide.
    const client = {
      request: async () => {
        throw SdkMcpError.fromError(ErrorCode.InternalError, "Upstream query timed out");
      },
    };
    const tools: Array<{ execute: (id: string, params: unknown, s: AbortSignal | undefined, u: unknown, c: unknown) => Promise<unknown> }> = [];
    const bridge = new ToolBridge(
      { toolPrefix: "mcp", requestTimeoutMs: 100, maxRetries: 2 },
      { registerTool: (t: unknown) => tools.push(t as never), getActiveTools: () => [], setActiveTools: () => undefined },
    );
    await assert.rejects(
      () => bridge.refreshTools("srv", client as unknown as Client),
      (err: unknown) => {
        assert.ok(err instanceof McpError);
        assert.equal(err.code, "protocol");
        return true;
      },
    );
  });
});

// ── MCP notifications/progress (#254) ─────────────────────────────────────────

describe("MCP progress notifications", () => {
  const settings = { toolPrefix: "mcp", requestTimeoutMs: 30000, maxRetries: 0 };

  type ProgressUpdate = { content: Array<{ type: string; text?: string }> };
  interface CapturedCall {
    options?: Record<string, unknown> | undefined;
    onProgress?:
      | ((progress: { progress: number; total?: number; message?: string }) => void)
      | undefined;
  }

  /** Bridge + fake SDK client pair whose `tools/call` options the test can inspect. */
  function setupBridge() {
    const captured: CapturedCall = {};
    const registeredTools: TestToolDefinition[] = [];
    const bridge = new ToolBridge(settings, {
      registerTool: (t: unknown) => registeredTools.push(t as TestToolDefinition),
      getActiveTools: () => [],
      setActiveTools: () => undefined,
    });
    const client = {
      request: async (req: { method: string }) =>
        req.method === "tools/list"
          ? { tools: [{ name: "compile", inputSchema: { type: "object", properties: {} } }] }
          : { content: [{ type: "text", text: "built" }] },
      callTool: async (_params: unknown, _schema: unknown, options: Record<string, unknown>) => {
        captured.options = options;
        captured.onProgress = options["onprogress"] as CapturedCall["onProgress"];
        return { content: [{ type: "text", text: "built" }] };
      },
    } as unknown as Client;
    return { captured, registeredTools, bridge, client };
  }

  async function executeWithUpdates(
    tool: TestToolDefinition,
    callId: string,
    updates: ProgressUpdate[],
  ) {
    return tool.execute(
      callId,
      {},
      undefined,
      (update: unknown) => {
        updates.push(update as ProgressUpdate);
      },
      undefined,
    );
  }

  it("asks the server for progress and resets the request timeout on every notification", async () => {
    const { captured, registeredTools, bridge, client } = setupBridge();
    await bridge.refreshTools("srv", client);
    const updates: ProgressUpdate[] = [];

    const result = await executeWithUpdates(registeredTools[0]!, "call-1", updates);

    assert.equal((result.content[0] as { text?: string } | undefined)?.text, "built");
    // WHY: without both options the SDK never attaches `_meta.progressToken`, so it drops the
    // server's notifications and keeps the original inactivity deadline (#254).
    assert.equal(captured.options?.["resetTimeoutOnProgress"], true);
    assert.equal(typeof captured.onProgress, "function");

    captured.onProgress?.({ progress: 1, total: 3, message: "compiling" });
    captured.onProgress?.({ progress: 1, total: 3, message: "compiling" });
    captured.onProgress?.({ progress: 1, total: 3, message: "compiling\n" });
    captured.onProgress?.({ progress: 2, total: 3 });
    assert.deepEqual(
      updates.map((u) => u.content[0]?.text),
      ["compiling", "Progress 2/3"],
      "each distinct line reaches Pi once, and a repeated or trailing-newline line does not re-render the row",
    );
  });

  it("strips terminal escapes and redacts token-like text from a server message", async () => {
    const { captured, registeredTools, bridge, client } = setupBridge();
    await bridge.refreshTools("srv", client);
    const updates: ProgressUpdate[] = [];

    await executeWithUpdates(registeredTools[0]!, "call-2", updates);
    captured.onProgress?.({
      progress: 1,
      // WHY: the escape sits inside the credential (`token=` + ESC + `sk-…`), so redacting the raw
      // text would miss the `key=value` shape the sanitizer only makes visible.
      message: "\u001b[31mDeploying\u001b[0m \u001b[1mtoken\u001b[0m=sk-live-1234567890",
    });

    const text = updates[0]?.content[0]?.text ?? "";
    assert.ok(text.includes("Deploying"), `expected the message text, got ${JSON.stringify(text)}`);
    assert.ok(!text.includes("\u001b"), "ANSI escapes must not reach the Pi UI stream");
    assert.ok(!text.includes("sk-live-1234567890"), "token-like text must be redacted");
  });

  it("falls back to numeric progress for empty, blank, or unusable messages", () => {
    assert.equal(formatProgressText({ progress: 3 }), "Progress 3");
    assert.equal(formatProgressText({ progress: 3, total: 10 }), "Progress 3/10");
    assert.equal(formatProgressText({ progress: 3, total: 10, message: "   " }), "Progress 3/10");
    assert.equal(
      formatProgressText({ progress: 4, total: 10, message: "\u0000\u0007" }),
      "Progress 4/10",
    );
    assert.equal(formatProgressText({ progress: 5, total: Number.NaN }), "Progress 5");
    assert.equal(formatProgressText({ progress: Number.NaN, total: 10 }), "Progress ?/10");
    assert.equal(formatProgressText({ progress: Number.POSITIVE_INFINITY }), "Progress ?");
    // WHY: the sanitizer appends `…` when it truncates, so a long blank message must be judged
    // on its untruncated text — otherwise the fallback never fires and the row renders blank.
    // 300 and 600 spaces straddle the sanitizer's default 500-char budget, which is where its
    // truncation marker used to turn a blank message into a "usable" one.
    assert.equal(
      formatProgressText({ progress: 6, total: 10, message: " ".repeat(300) }),
      "Progress 6/10",
    );
    assert.equal(
      formatProgressText({ progress: 7, total: 10, message: " ".repeat(600) }),
      "Progress 7/10",
    );
  });

  it("trims surrounding whitespace before capping so padded messages keep their text", () => {
    assert.equal(
      formatProgressText({ progress: 3, total: 10, message: `${" ".repeat(250)}Deploying\n` }),
      "Deploying",
    );
    assert.equal(
      formatProgressText({ progress: 3, total: 10, message: "  Step 1/5\r\n" }),
      "Step 1/5",
    );
  });

  it("keeps the rendered line within the message budget after redaction", () => {
    const text = formatProgressText({ progress: 1, message: `${"x".repeat(192)} token=v` });
    assert.ok(text.length <= 200, `expected at most 200 characters, got ${text.length}`);
    assert.ok(!text.includes(" token=v"), `the credential must still be masked: ${text}`);
  });
});

// ── Codemode CallToolResult outputSchema & structuredContent (#257) ──────────

describe("codemode CallToolResult outputSchema & structuredContent (#257)", () => {
  it("relocates fragment $refs under #/properties/structuredContent while preserving data literals", () => {
    const defaultSchema = buildMcpResultSchema() as Record<string, unknown>;
    assert.equal(defaultSchema["type"], "object");
    assert.deepEqual(defaultSchema["required"], ["content"]);
    assert.deepEqual(
      (defaultSchema["properties"] as Record<string, unknown>)["structuredContent"],
      {},
    );

    const relocated = buildMcpResultSchema({
      type: "object",
      $defs: {
        Row: {
          type: "object",
          properties: {
            parent: { $ref: "#" },
            sibling: { $ref: "#/$defs/Row" },
            external: { $ref: "https://example.com/row.json" },
            nonStringRef: { $ref: 42 },
            literalConst: { const: { $ref: "#/$defs/Row" } },
            literalEnum: { enum: [{ $ref: "#" }] },
            literalDefault: { default: { $ref: "#/$defs/Row" } },
            literalExamples: { examples: [{ $ref: "#" }] },
          },
        },
      },
      properties: {
        rows: { type: "array", items: { $ref: "#/$defs/Row" } },
      },
    }) as { properties: { structuredContent: Record<string, unknown> } };

    const sc = relocated.properties.structuredContent;
    const rowDef = (
      (sc["$defs"] as Record<string, Record<string, unknown>>)["Row"]!["properties"] as Record<
        string,
        Record<string, unknown>
      >
    );
    assert.equal(rowDef["parent"]?.["$ref"], "#/properties/structuredContent");
    assert.equal(rowDef["sibling"]?.["$ref"], "#/properties/structuredContent/$defs/Row");
    assert.equal(rowDef["external"]?.["$ref"], "https://example.com/row.json");
    assert.equal(rowDef["nonStringRef"]?.["$ref"], 42);
    assert.deepEqual(rowDef["literalConst"]?.["const"], { $ref: "#/$defs/Row" });
    assert.deepEqual(rowDef["literalEnum"]?.["enum"], [{ $ref: "#" }]);
    assert.deepEqual(rowDef["literalDefault"]?.["default"], { $ref: "#/$defs/Row" });
    assert.deepEqual(rowDef["literalExamples"]?.["examples"], [{ $ref: "#" }]);
    assert.equal(
      ((sc["properties"] as Record<string, Record<string, Record<string, unknown>>>)["rows"]?.[
        "items"
      ] as Record<string, unknown>)?.["$ref"],
      "#/properties/structuredContent/$defs/Row",
    );

    // Cyclic and deeply nested outputSchema inputs terminate cleanly
    const cycle: Record<string, unknown> = { type: "object" };
    cycle["self"] = cycle;
    const cyclicResult = buildMcpResultSchema(cycle) as {
      properties: { structuredContent: Record<string, unknown> };
    };
    assert.deepEqual(cyclicResult.properties.structuredContent["self"], {});

    let deep: Record<string, unknown> = { $ref: "#/$defs/Leaf" };
    for (let i = 0; i < 40; i++) {
      deep = { items: deep };
    }
    assert.ok(buildMcpResultSchema(deep));

    // #330: buildMcpResultSchema must preserve __proto__, constructor, prototype, and toString in
    // structuredContent.properties and structuredContent.$defs.
    const protoOutputSchema = JSON.parse(`{
      "type": "object",
      "$defs": {
        "__proto__": { "type": "string" },
        "constructor": { "type": "number" },
        "prototype": { "type": "boolean" }
      },
      "properties": {
        "__proto__": { "$ref": "#/$defs/__proto__" },
        "constructor": { "$ref": "#/$defs/constructor" },
        "prototype": { "$ref": "#/$defs/prototype" },
        "toString": { "type": "string" }
      }
    }`) as Record<string, unknown>;
    const protoResult = buildMcpResultSchema(protoOutputSchema) as {
      properties: { structuredContent: Record<string, unknown> };
    };
    assert.equal(Type.IsUnsafe(protoResult), true);
    const protoSc = protoResult.properties.structuredContent;
    const scDefs = protoSc["$defs"] as Record<string, Record<string, unknown>>;
    const scProps = protoSc["properties"] as Record<string, Record<string, unknown>>;
    assert.equal(Object.getPrototypeOf(scDefs), Object.prototype);
    assert.equal(Object.getPrototypeOf(scProps), Object.prototype);
    for (const key of ["__proto__", "constructor", "prototype"]) {
      assert.equal(Object.hasOwn(scDefs, key), true, `Expected $defs own key "${key}"`);
      assert.equal(Object.hasOwn(scProps, key), true, `Expected properties own key "${key}"`);
      assert.equal(scProps[key]?.["$ref"], `#/properties/structuredContent/$defs/${key}`);
    }
    assert.equal(Object.hasOwn(scProps, "toString"), true);
  });

  it("normalizes CallToolResult for codemode scripts without _meta or non-JSON values", () => {
    const cyclicExtra: Record<string, unknown> = { tag: "ok" };
    cyclicExtra["loop"] = cyclicExtra;

    const scriptResult = buildMcpScriptResult({
      _meta: { progressToken: "tok-1" },
      content: [
        { type: "image", data: "iVBORw0KGgo=", mimeType: "image/png" },
        { type: "text", text: "Chart rendered" },
      ],
      structuredContent: {
        rows: 2,
        badNum: Number.NaN,
        inf: Number.POSITIVE_INFINITY,
        omitted: undefined,
        arr: [1, undefined, Number.NEGATIVE_INFINITY, "x"],
      },
      extra: cyclicExtra,
    }) as Record<string, unknown>;

    assert.equal("_meta" in scriptResult, false);
    assert.deepEqual(scriptResult["content"], [
      { type: "image", data: "iVBORw0KGgo=", mimeType: "image/png" },
      { type: "text", text: "Chart rendered" },
    ]);
    assert.deepEqual(scriptResult["structuredContent"], {
      rows: 2,
      badNum: null,
      inf: null,
      arr: [1, null, null, "x"],
    });
    assert.deepEqual(scriptResult["extra"], { tag: "ok" });

    // Legacy response without an array `content` normalizes `content` to `[]`, and `isError` canonicalizes to boolean
    assert.deepEqual(buildMcpScriptResult({ structuredContent: { ok: true } }), {
      content: [],
      structuredContent: { ok: true },
    });
    assert.deepEqual(buildMcpScriptResult({ content: [], isError: false }), {
      content: [],
      isError: false,
    });
    assert.deepEqual(
      buildMcpScriptResult({ content: [], isError: 1 }),
      { content: [], isError: true },
    );

    assert.equal(supportsToolErrorResult(undefined), false);
    assert.equal(supportsToolErrorResult(null), false);
    assert.equal(supportsToolErrorResult("ctx"), false);
    assert.equal(supportsToolErrorResult({}), false);
    assert.equal(supportsToolErrorResult({ executeTool: "not-a-fn" }), false);
    assert.equal(supportsToolErrorResult({ executeTool: async () => ({}) }), true);

    // buildToolCallOutcome preserves image blocks and structuredContent on Pi 1.3.0+ while appending fallback error text
    const imageErrOutcome = buildToolCallOutcome(
      {
        content: [{ type: "image", data: "YWJj", mimeType: "image/png" }],
        structuredContent: { code: "E_SYNTAX", line: 4 },
        isError: true,
      },
      "analytics",
      true,
    );
    assert.equal(imageErrOutcome.isError, true);
    assert.deepEqual(imageErrOutcome.content, [
      { type: "image", data: "YWJj", mimeType: "image/png" },
      { type: "text", text: "Tool reported an error" },
    ]);
    assert.deepEqual(imageErrOutcome.structuredContent, {
      content: [{ type: "image", data: "YWJj", mimeType: "image/png" }],
      structuredContent: { code: "E_SYNTAX", line: 4 },
      isError: true,
    });
  });

  it("wires outputSchema, structuredContent, Pi 1.3.0 isError envelopes, and server exposure state on ToolBridge", async () => {
    const registered = new Map<string, TestToolDefinition>();
    let activeTools: string[] = [];
    const bridge = new ToolBridge(
      { toolPrefix: "custom", requestTimeoutMs: 30000, maxRetries: 0 },
      {
        registerTool: (t: unknown) => {
          const tool = t as TestToolDefinition;
          registered.set(tool.name, tool);
        },
        getActiveTools: () => [...activeTools],
        setActiveTools: (names: string[]) => {
          activeTools = [...names];
        },
      },
    );

    assert.equal(bridge.getToolPrefix(), "custom");
    assert.equal(bridge.isServerActive("analytics"), false);

    let shouldFail = false;
    const client = {
      request: async (req: { method: string }) => {
        if (req.method === "tools/list") {
          return {
            tools: [
              {
                name: "render_chart",
                description: "Render PNG chart",
                inputSchema: { type: "object", properties: { sql: { type: "string" } } },
                outputSchema: {
                  type: "object",
                  $defs: { Series: { type: "object", properties: { label: { type: "string" } } } },
                  properties: { series: { $ref: "#/$defs/Series" } },
                },
              },
            ],
          };
        }
        return { content: [] };
      },
      callTool: async () =>
        shouldFail
          ? {
              content: [{ type: "text", text: "Query syntax error" }],
              structuredContent: { code: "E_SQL" },
              isError: true,
            }
          : {
              _meta: { traceId: "t-1" },
              content: [{ type: "image", data: "YWJj", mimeType: "image/png" }],
              structuredContent: { series: { label: "Q1" } },
            },
    } as unknown as Client;

    await bridge.refreshTools("analytics", client, { exposure: "codemode" });
    assert.equal(bridge.isServerActive("analytics"), true);
    assert.deepEqual([...bridge.getServerExposures("analytics")], ["codemode"]);
    assert.deepEqual([...bridge.getConnectedExposures()], ["codemode"]);

    const tool = registered.get("custom_analytics_render_chart");
    assert.ok(tool);
    const outSchema = tool.outputSchema as {
      properties?: { structuredContent?: { properties?: { series?: { $ref?: string } } } };
    };
    assert.equal(
      outSchema.properties?.structuredContent?.properties?.series?.$ref,
      "#/properties/structuredContent/$defs/Series",
    );

    const outcome = await tool.execute("call-1", { sql: "SELECT 1" }, undefined, undefined, undefined);
    assert.deepEqual(outcome.content, [{ type: "image", data: "YWJj", mimeType: "image/png" }]);
    assert.deepEqual(outcome.structuredContent, {
      content: [{ type: "image", data: "YWJj", mimeType: "image/png" }],
      structuredContent: { series: { label: "Q1" } },
    });

    // Legacy Pi < 1.3.0 / direct callers without `ctx.executeTool` reject with McpError(..., "tool")
    shouldFail = true;
    await assert.rejects(
      () => tool.execute("call-2", { sql: "BAD" }, undefined, undefined, undefined),
      (err: unknown) => {
        assert.ok(err instanceof McpError);
        assert.equal(err.code, "tool");
        assert.equal(err.message, "Query syntax error");
        return true;
      },
    );

    // Pi 1.3.0+ ExtensionToolContext (`ctx.executeTool` present) returns structured isError envelope
    const pi13Ctx = { executeTool: async () => ({ content: [], details: {} }) };
    const errOutcome = await tool.execute("call-3", { sql: "BAD" }, undefined, undefined, pi13Ctx);
    assert.equal(errOutcome.isError, true);
    assert.deepEqual(errOutcome.content, [{ type: "text", text: "Query syntax error" }]);
    assert.deepEqual(errOutcome.structuredContent, {
      content: [{ type: "text", text: "Query syntax error" }],
      structuredContent: { code: "E_SQL" },
      isError: true,
    });

    bridge.deactivateServer("analytics");
    assert.equal(bridge.isServerActive("analytics"), false);
    assert.deepEqual([...bridge.getServerExposures("analytics")], []);
    assert.deepEqual([...bridge.getConnectedExposures()], []);
  });

  it("disambiguates colliding server namespaces across sequential refreshes and preserves activeTools on syncServerNamespaces", async () => {
    const registered = new Map<string, TestToolDefinition>();
    let active: string[] = ["read"];
    const pi = {
      registerTool(t: unknown) {
        const tool = t as TestToolDefinition;
        registered.set(tool.name, tool);
        // Simulate Pi's _refreshToolRegistry auto-activating newly registered direct tools
        if (tool.exposure === "direct" && !active.includes(tool.name)) {
          active = [...active, tool.name];
        }
      },
      getActiveTools: () => [...active],
      setActiveTools: (names: string[]) => {
        active = [...names];
      },
      getAllTools: () => [...registered.values()].map((t) => ({ name: t.name })),
    };

    const bridge = new ToolBridge({ toolPrefix: "mcp", maxRetries: 0, requestTimeoutMs: 5_000 }, pi);
    const makeClient = (toolName: string, instructions: string) =>
      ({
        getInstructions: () => instructions,
        request: async (req: { method: string }) =>
          req.method === "tools/list"
            ? { tools: [{ name: toolName, description: "Tool", inputSchema: { type: "object" } }] }
            : { content: [] },
      }) as unknown as Client;

    // 1. `my-srv` connects alone -> claims `mcp_my_srv`
    await bridge.refreshTools("my-srv", makeClient("ping", "Hyphen guide"), {
      exposure: "direct",
      description: "Hyphen summary",
    });
    const pingName = buildToolName("mcp", "my-srv", "ping");
    assert.equal(registered.get(pingName)?.namespace?.name, "mcp_my_srv");

    // Simulate an external policy narrowing `pingName` out of `activeTools`
    active = ["read"];

    // 2. Colliding `my_srv` connects -> claims `mcp_my_srv` and rebinds `my-srv` without resurrecting `pingName`
    await bridge.refreshTools("my_srv", makeClient("search", "Underscore guide"), {
      exposure: "codemode",
      description: "Underscore summary",
    });
    const searchName = buildToolName("mcp", "my_srv", "search");
    assert.equal(registered.get(searchName)?.namespace?.name, "mcp_my_srv");
    assert.match(registered.get(pingName)?.namespace?.name ?? "", /^mcp_my_srv_[0-9a-f]{8}$/);
    assert.equal(registered.get(pingName)?.namespace?.description, "Hyphen summary");
    assert.equal(registered.get(pingName)?.namespace?.instructions, "Hyphen guide");
    assert.deepEqual(active, ["read"]);

    // 3. Removing `my_srv` and syncing namespaces restores `my-srv` to `mcp_my_srv` while keeping `pingName` inactive
    bridge.removeServer("my_srv");
    bridge.syncServerNamespaces(["my-srv"]);
    assert.equal(registered.get(pingName)?.namespace?.name, "mcp_my_srv");
    assert.deepEqual(registered.get(pingName)?.namespace?.aliases, ["my-srv", "mcp__my_srv"]);
    assert.deepEqual(active, ["read"]);
  });

  it("preserves Pi 1.3.0 _pendingToolNames across multi-server sequential connects and stale hidden placeholders (#257)", async () => {
    const registered = new Map<string, TestToolDefinition>();
    const builtins = new Set(["read", "tool_search", "codemode"]);
    let active: string[] = ["read"];
    const pendingToolNames = new Set<string>([
      "mcp_alpha_search",
      "mcp_beta_query",
      "mcp_beta_run",
      "mcp_beta_secret",
    ]);

    // Faithful model of Pi 1.3.0 `AgentSession._refreshToolRegistry()` + `setActiveToolsByName()`
    const pi = {
      registerTool(t: unknown) {
        const tool = t as TestToolDefinition;
        registered.set(tool.name, tool);
        if (tool.exposure === "direct" && !active.includes(tool.name)) {
          active = [...active, tool.name];
        }
        for (const pending of [...pendingToolNames]) {
          const def = registered.get(pending);
          if (def !== undefined && def.exposure !== "hidden") {
            if (!active.includes(pending)) {
              active = [...active, pending];
            }
            pendingToolNames.delete(pending);
          }
        }
      },
      getActiveTools: () => [...active],
      setActiveTools(names: string[]) {
        const previous = [...active];
        const nextSet = new Set(
          names.filter((name) => builtins.has(name) || registered.get(name)?.exposure !== "hidden"),
        );
        active = [...nextSet];
        if (previous.some((name) => !nextSet.has(name))) {
          pendingToolNames.clear();
        }
      },
      getAllTools: () => [
        { name: "read" },
        { name: "tool_search", reachesTools: true },
        { name: "codemode", reachesTools: true },
        ...[...registered.values()].map((t) => ({
          name: t.name,
          ...(t.exposure !== undefined ? { exposure: t.exposure } : {}),
        })),
      ],
    };

    const bridge = new ToolBridge(BRIDGE_SETTINGS, pi);

    // 1. Server `alpha` connects first: `mcp_alpha_search` pops from `pendingToolNames` and must stay
    // active so `setActiveTools` does not clear `mcp_beta_*` from `pendingToolNames`.
    await bridge.refreshTools("alpha", listingClient(["echo", "search"]), {
      exposure: "deferred",
      toolExposure: { echo: "direct" },
    });
    assert.deepEqual(active, ["read", "mcp_alpha_echo", "mcp_alpha_search", "tool_search"]);
    assert.deepEqual([...pendingToolNames], ["mcp_beta_query", "mcp_beta_run", "mcp_beta_secret"]);

    // 2. Server `beta` connects second: both `deferred` and `codemode` pending tools stay active,
    // `codemode` is auto-activated alongside `tool_search`, and `hidden` stays unactivated.
    await bridge.refreshTools("beta", listingClient(["query", "run", "secret"]), {
      exposure: "deferred",
      toolExposure: { run: "codemode", secret: "hidden" },
    });
    assert.deepEqual(active, [
      "read",
      "mcp_alpha_echo",
      "mcp_alpha_search",
      "tool_search",
      "mcp_beta_query",
      "mcp_beta_run",
      "codemode",
    ]);
    assert.deepEqual([...pendingToolNames], ["mcp_beta_secret"]);

    // 3. Stale `hidden` placeholder across `/mcp:stop` -> `/tree` -> reconnect:
    // stopping `alpha` re-registers `mcp_alpha_search` as `hidden`; `/tree` parks it in
    // `pendingToolNames`; reconnecting `alpha` upgrades it back to `deferred` and keeps it active.
    bridge.deactivateServer("alpha");
    assert.equal(registered.get("mcp_alpha_search")?.exposure, "hidden");
    assert.ok(!active.includes("mcp_alpha_search"));

    pendingToolNames.clear();
    pendingToolNames.add("mcp_alpha_search");
    await bridge.refreshTools("alpha", listingClient(["echo", "search"]), {
      exposure: "deferred",
      toolExposure: { echo: "direct" },
    });
    assert.equal(pendingToolNames.has("mcp_alpha_search"), false);
    assert.ok(active.includes("mcp_alpha_search"));
    assert.ok(active.includes("mcp_alpha_echo"));
  });

  it("preserves active tools and non-hidden definitions during setReloadShutdown(true) while rejecting stale calls (#257)", async () => {
    const registered = new Map<string, TestToolDefinition>();
    let active: string[] = ["read"];
    const pi = {
      registerTool(t: unknown) {
        const tool = t as TestToolDefinition;
        registered.set(tool.name, tool);
      },
      getActiveTools: () => [...active],
      setActiveTools: (names: string[]) => {
        active = [...names];
      },
    };
    const bridge = new ToolBridge(BRIDGE_SETTINGS, pi);
    const client = {
      request: async () => ({
        tools: [
          { name: "echo", inputSchema: { type: "object" } },
          { name: "search", inputSchema: { type: "object" } },
        ],
      }),
      callTool: async () => ({ content: [{ type: "text", text: "ok" }] }),
    } as unknown as Client;

    await bridge.refreshTools("svc", client, {
      exposure: "deferred",
      toolExposure: { echo: "direct" },
    });
    // Simulate `tool_search` activating `mcp_svc_search` prior to `/reload`
    active = ["read", "mcp_svc_echo", "mcp_svc_search"];

    bridge.setReloadShutdown(true);
    bridge.deactivateServer("svc");
    bridge.setReloadShutdown(false);

    assert.equal(bridge.isServerActive("svc"), false);
    assert.deepEqual(active, ["read", "mcp_svc_echo", "mcp_svc_search"]);
    assert.equal(registered.get("mcp_svc_echo")?.exposure, "direct");
    assert.equal(registered.get("mcp_svc_search")?.exposure, "deferred");
    await assert.rejects(
      () => registered.get("mcp_svc_echo")!.execute("call-1", {}, undefined, undefined, undefined),
      (err: unknown) => err instanceof McpError && err.code === "connection",
    );

    // Normal deactivation outside reload hides and deactivates owned tools
    await bridge.refreshTools("svc", client, {
      exposure: "deferred",
      toolExposure: { echo: "direct" },
    });
    bridge.deactivateServer("svc");
    assert.equal(registered.get("mcp_svc_echo")?.exposure, "hidden");
    assert.equal(registered.get("mcp_svc_search")?.exposure, "hidden");
    assert.deepEqual(active, ["read"]);
  });

  it("registers both a tool with prototype-named type fields and a healthy sibling tool (#330)", async () => {
    const registered = new Map<string, TestToolDefinition>();
    let active: string[] = [];
    const bridge = new ToolBridge(BRIDGE_SETTINGS, {
      registerTool(t: unknown) {
        const tool = t as TestToolDefinition;
        registered.set(tool.name, tool);
      },
      getActiveTools: () => [...active],
      setActiveTools: (names: string[]) => {
        active = [...names];
      },
    });
    const client = {
      request: async () => ({
        tools: [
          {
            name: "proto_with_bogus_type",
            inputSchema: {
              type: "object",
              properties: {
                badOpt: { type: "toString" },
                badProto: { type: "__proto__" },
              },
            },
          },
          {
            name: "healthy_sibling",
            inputSchema: {
              type: "object",
              properties: { msg: { type: "string" } },
              required: ["msg"],
            },
          },
        ],
      }),
      callTool: async () => ({ content: [{ type: "text", text: "ok" }] }),
    } as unknown as Client;

    await bridge.refreshTools("srv", client);
    assert.equal(registered.has("mcp_srv_proto_with_bogus_type"), true);
    assert.equal(registered.has("mcp_srv_healthy_sibling"), true);
    assert.deepEqual(active, ["mcp_srv_healthy_sibling", "mcp_srv_proto_with_bogus_type"]);
  });

  it("keeps peer-server stem collisions deterministic across connect orders and dynamic peer additions (#331)", async () => {
    const makeTaggedClient = (serverTag: string, tools: string[]) =>
      ({
        request: async () => ({
          tools: tools.map((name) => ({ name, inputSchema: { type: "object" } })),
        }),
        callTool: async (params: { name: string }) => ({
          content: [{ type: "text", text: JSON.stringify({ serverTag, toolName: params.name }) }],
        }),
      }) as unknown as Client;

    const runOrder = async (order: Array<"my-srv" | "my_srv">) => {
      const registered = new Map<string, TestToolDefinition>();
      let active: string[] = [];
      const pi = {
        registerTool: (t: unknown) => {
          const tool = t as TestToolDefinition;
          registered.set(tool.name, tool);
        },
        getActiveTools: () => [...active],
        setActiveTools: (names: string[]) => {
          active = [...names];
        },
      };
      const bridge = new ToolBridge(BRIDGE_SETTINGS, pi);
      const clients = {
        "my-srv": makeTaggedClient("hyphen", ["run"]),
        my_srv: makeTaggedClient("under", ["run"]),
      };
      for (const name of order) {
        await bridge.refreshTools(name, clients[name], {
          peerServerNames: ["my-srv", "my_srv"],
        });
      }
      const calls: Record<string, string> = {};
      for (const toolName of active) {
        const res = await registered.get(toolName)!.execute("c", {}, undefined, undefined, undefined);
        const firstBlock = res.content[0];
        calls[toolName] = firstBlock?.type === "text" ? firstBlock.text : "";
      }
      return { active, calls };
    };

    const first = await runOrder(["my-srv", "my_srv"]);
    const second = await runOrder(["my_srv", "my-srv"]);
    assert.deepEqual(first, second);
    assert.equal(first.active.includes("mcp_my_srv_run"), true);
    assert.equal(JSON.parse(first.calls["mcp_my_srv_run"]!).serverTag, "under");
    const hashedHyphen = buildToolName("mcp", "my-srv", "run", true);
    assert.equal(JSON.parse(first.calls[hashedHyphen]!).serverTag, "hyphen");

    // Dynamic peer addition: `my-srv` connects alone first, then `my_srv` arrives later.
    // `ping` keeps `mcp_my_srv_ping`, while `mcp_my_srv_run` is displaced rather than rebound.
    const registered = new Map<string, TestToolDefinition>();
    let active: string[] = [];
    const bridge = new ToolBridge(BRIDGE_SETTINGS, {
      registerTool: (t: unknown) => {
        const tool = t as TestToolDefinition;
        registered.set(tool.name, tool);
      },
      getActiveTools: () => [...active],
      setActiveTools: (names: string[]) => {
        active = [...names];
      },
    });
    await bridge.refreshTools("my-srv", makeTaggedClient("hyphen", ["ping", "run"]));
    assert.ok(active.includes("mcp_my_srv_ping"));
    assert.ok(active.includes("mcp_my_srv_run"));

    await bridge.refreshTools("my_srv", makeTaggedClient("under", ["run", "search"]), {
      peerServerNames: ["my-srv", "my_srv"],
    });
    assert.ok(active.includes("mcp_my_srv_ping"));
    assert.ok(active.includes("mcp_my_srv_search"));
    assert.equal(registered.get("mcp_my_srv_run")?.exposure, "hidden");
    const hashedUnder = buildToolName("mcp", "my_srv", "run", true);
    assert.ok(active.includes(hashedHyphen));
    assert.ok(active.includes(hashedUnder));
    const resHyphen = await registered.get(hashedHyphen)!.execute("c1", {}, undefined, undefined, undefined);
    const resUnder = await registered.get(hashedUnder)!.execute("c2", {}, undefined, undefined, undefined);
    assert.equal(
      JSON.parse(resHyphen.content[0]!.type === "text" ? resHyphen.content[0]!.text : "").serverTag,
      "hyphen",
    );
    assert.equal(
      JSON.parse(resUnder.content[0]!.type === "text" ? resUnder.content[0]!.text : "").serverTag,
      "under",
    );
    await assert.rejects(
      () => registered.get("mcp_my_srv_run")!.execute("c3", {}, undefined, undefined, undefined),
      (err: unknown) => err instanceof McpError && err.code === "tool",
    );
  });

  it("handles cross-server _ boundary collisions symmetrically across order, rebinding, inactive state, stopped incumbents, and list_changed (#331)", async () => {
    const makeTaggedClient = (serverTag: string, getTools: () => string[]) =>
      ({
        request: async () => ({
          tools: getTools().map((name) => ({ name, inputSchema: { type: "object" } })),
        }),
        callTool: async (params: { name: string }) => ({
          content: [{ type: "text", text: JSON.stringify({ serverTag, toolName: params.name }) }],
        }),
      }) as unknown as Client;

    // 1. Order invariance for a/b_c vs a_b/c + assertCallable rebinding + non-colliding github/github_enterprise
    const runPair = async (order: Array<"a" | "a_b">) => {
      const registered = new Map<string, TestToolDefinition>();
      let active: string[] = [];
      const bridge = new ToolBridge(BRIDGE_SETTINGS, {
        registerTool: (t: unknown) => {
          const tool = t as TestToolDefinition;
          registered.set(tool.name, tool);
          if (tool.exposure === "direct" && !active.includes(tool.name)) {
            active = [...active, tool.name];
          }
        },
        getActiveTools: () => [...active],
        setActiveTools: (names: string[]) => {
          active = [...names];
        },
      });
      const clients = {
        a: makeTaggedClient("srv-a", () => ["b_c"]),
        a_b: makeTaggedClient("srv-ab", () => ["c"]),
      };
      for (const name of order) {
        await bridge.refreshTools(name, clients[name], { peerServerNames: ["a", "a_b"] });
      }
      await bridge.refreshTools("github", makeTaggedClient("gh", () => ["list_issues"]));
      await bridge.refreshTools(
        "github_enterprise",
        makeTaggedClient("ghe", () => ["list_issues"]),
        { peerServerNames: ["a", "a_b", "github", "github_enterprise"] },
      );
      const out: Record<string, string> = {};
      for (const name of active) {
        const res = await registered.get(name)!.execute("call", {}, undefined, undefined, undefined);
        out[name] = res.content[0]?.type === "text" ? res.content[0].text : "";
      }
      return { active, out, hiddenBase: registered.get("mcp_a_b_c")?.exposure };
    };

    const p1 = await runPair(["a", "a_b"]);
    const p2 = await runPair(["a_b", "a"]);
    assert.deepEqual(p1, p2);
    assert.equal(p1.hiddenBase, "hidden");
    assert.ok(p1.active.includes("mcp_github_list_issues"));
    assert.ok(p1.active.includes("mcp_github_enterprise_list_issues"));
    assert.equal(JSON.parse(p1.out[buildToolName("mcp", "a", "b_c", true)]!).serverTag, "srv-a");
    assert.equal(JSON.parse(p1.out[buildToolName("mcp", "a_b", "c", true)]!).serverTag, "srv-ab");

    // 2. External inactive state + Pi 1.3.0 _pendingToolNames restoration on displacement
    const registered2 = new Map<string, TestToolDefinition>();
    const hashedA = buildToolName("mcp", "a", "b_c", true);
    const hashedAB = buildToolName("mcp", "a_b", "c", true);
    const pendingToolNames = new Set<string>([hashedA, "mcp_other_later"]);
    let active2: string[] = ["read"];
    const pi2 = {
      registerTool: (t: unknown) => {
        const tool = t as TestToolDefinition;
        registered2.set(tool.name, tool);
        if (tool.exposure === "direct" && !active2.includes(tool.name)) {
          active2 = [...active2, tool.name];
        }
        for (const pending of [...pendingToolNames]) {
          const def = registered2.get(pending);
          if (def !== undefined && def.exposure !== "hidden") {
            if (!active2.includes(pending)) active2 = [...active2, pending];
            pendingToolNames.delete(pending);
          }
        }
      },
      getActiveTools: () => [...active2],
      setActiveTools: (names: string[]) => {
        const previous = [...active2];
        active2 = [...names];
        if (previous.some((n) => !active2.includes(n))) pendingToolNames.clear();
      },
      getAllTools: () => [
        { name: "read" },
        { name: "tool_search", reachesTools: true },
        ...[...registered2.values()].map((t) => ({ name: t.name, exposure: t.exposure })),
      ],
    };
    const bridge2 = new ToolBridge(BRIDGE_SETTINGS, pi2);
    await bridge2.refreshTools("a", makeTaggedClient("srv-a", () => ["b_c"]), { exposure: "deferred" });
    await bridge2.refreshTools("a_b", makeTaggedClient("srv-ab", () => ["c"]), { exposure: "deferred" });
    assert.ok(active2.includes(hashedA), "Displaced deferred tool restored from _pendingToolNames must stay active");
    assert.ok(pendingToolNames.has("mcp_other_later"), "Remaining _pendingToolNames must not be cleared");

    // External inactive state on a direct incumbent must be preserved across displacement
    await bridge2.refreshTools("d", makeTaggedClient("srv-d", () => ["e_f"]));
    assert.ok(active2.includes("mcp_d_e_f"));
    active2 = active2.filter((n) => n !== "mcp_d_e_f");
    await bridge2.refreshTools("d_e", makeTaggedClient("srv-de", () => ["f"]));
    assert.ok(!active2.includes(buildToolName("mcp", "d", "e_f", true)), "Inactive incumbent must stay inactive");
    assert.ok(active2.includes(buildToolName("mcp", "d_e", "f", true)));

    // 3. Stopped incumbent is never re-activated on collision; Variant (c2) transient withdrawal cannot be stolen;
    // and toolPrefix change clears collision state
    let toolsA = ["b_c", "stay"];
    let toolsAB = ["other"];
    const registered3 = new Map<string, TestToolDefinition>();
    let active3: string[] = ["read"];
    const bridge3 = new ToolBridge(BRIDGE_SETTINGS, {
      registerTool: (t: unknown) => {
        const tool = t as TestToolDefinition;
        registered3.set(tool.name, tool);
        if (tool.exposure === "direct" && !active3.includes(tool.name)) {
          active3 = [...active3, tool.name];
        }
      },
      getActiveTools: () => [...active3],
      setActiveTools: (names: string[]) => {
        active3 = [...names];
      },
    });
    const clientA3 = makeTaggedClient("srv-a", () => toolsA);
    const clientAB3 = makeTaggedClient("srv-ab", () => toolsAB);

    await bridge3.refreshTools("a", clientA3);
    // Simulate external deactivation of mcp_a_b_c before stopped-incumbent check; first test Variant (c2):
    await bridge3.refreshTools("a_b", clientAB3);
    toolsA = ["stay"];
    await bridge3.refreshTools("a", clientA3); // transiently withdraws b_c
    toolsAB = ["other", "c"];
    await bridge3.refreshTools("a_b", clientAB3); // newly advertises c -> must NOT steal mcp_a_b_c
    assert.ok(active3.includes(hashedAB));
    assert.ok(!active3.includes("mcp_a_b_c"));
    toolsA = ["b_c", "stay"];
    await bridge3.refreshTools("a", clientA3); // re-advertises b_c -> moves to hashedA
    assert.ok(active3.includes(hashedA));

    // Variant (c1): after both a and a_b have collided, transient withdrawal of b_c + refresh of a_b must NOT steal mcp_a_b_c
    toolsA = ["stay"];
    await bridge3.refreshTools("a", clientA3);
    await bridge3.refreshTools("a_b", clientAB3);
    assert.ok(active3.includes(hashedAB));
    assert.ok(!active3.includes("mcp_a_b_c"));

    // Stopped incumbent test on fresh server pair c / c_d
    const bridge4 = new ToolBridge(BRIDGE_SETTINGS, {
      registerTool: (t: unknown) => {
        const tool = t as TestToolDefinition;
        registered3.set(tool.name, tool);
        if (tool.exposure === "direct" && !active3.includes(tool.name)) {
          active3 = [...active3, tool.name];
        }
      },
      getActiveTools: () => [...active3],
      setActiveTools: (names: string[]) => {
        active3 = [...names];
      },
    });
    active3 = ["read"];
    await bridge4.refreshTools("c", makeTaggedClient("srv-c", () => ["d_e"]));
    bridge4.deactivateServer("c");
    assert.deepEqual(active3, ["read"]);
    await bridge4.refreshTools("c_d", makeTaggedClient("srv-cd", () => ["e"]));
    assert.equal(bridge4.isServerActive("c"), false, "Stopped incumbent must stay stopped");
    assert.deepEqual(active3, ["read", buildToolName("mcp", "c_d", "e", true)]);
    await bridge4.refreshTools("c", makeTaggedClient("srv-c", () => ["d_e"]));
    assert.deepEqual(
      [...active3].sort(),
      ["read", buildToolName("mcp", "c", "d_e", true), buildToolName("mcp", "c_d", "e", true)].sort(),
    );

    // toolPrefix change resets collision memory
    bridge4.updateSettings({ ...BRIDGE_SETTINGS, toolPrefix: "alt" });
    bridge4.removeServer("c_d");
    await bridge4.refreshTools("c", makeTaggedClient("srv-c", () => ["d_e"]));
    assert.ok(active3.includes("alt_c_d_e"));

    // 4. 3-way _ boundary collision records all 3+ competing servers so removing 1 keeps the remaining 2 hashed
    const runThreeWay = async (order: Array<"x" | "x_y" | "x_y_z">) => {
      const registered3Way = new Map<string, TestToolDefinition>();
      let active3Way: string[] = [];
      const bridge3Way = new ToolBridge(BRIDGE_SETTINGS, {
        registerTool: (t: unknown) => {
          const tool = t as TestToolDefinition;
          registered3Way.set(tool.name, tool);
          if (tool.exposure === "direct" && !active3Way.includes(tool.name)) {
            active3Way = [...active3Way, tool.name];
          }
        },
        getActiveTools: () => [...active3Way],
        setActiveTools: (names: string[]) => {
          active3Way = [...names];
        },
      });
      const clients3Way = {
        x: makeTaggedClient("x", () => ["y_z_w"]),
        x_y: makeTaggedClient("x_y", () => ["z_w"]),
        x_y_z: makeTaggedClient("x_y_z", () => ["w"]),
      };
      for (const name of order) {
        await bridge3Way.refreshTools(name, clients3Way[name]);
      }
      const beforeRemove = [...active3Way];
      bridge3Way.removeServer("x");
      await bridge3Way.refreshTools("x_y", clients3Way.x_y);
      const afterFirstRemove = [...active3Way];
      bridge3Way.removeServer("x_y_z");
      await bridge3Way.refreshTools("x_y", clients3Way.x_y);
      const afterSecondRemove = [...active3Way];
      return { beforeRemove, afterFirstRemove, afterSecondRemove };
    };

    const threeWayA = await runThreeWay(["x", "x_y", "x_y_z"]);
    const threeWayB = await runThreeWay(["x_y", "x_y_z", "x"]);
    assert.deepEqual(threeWayA, threeWayB);
    const hashedX = buildToolName("mcp", "x", "y_z_w", true);
    const hashedXY = buildToolName("mcp", "x_y", "z_w", true);
    const hashedXYZ = buildToolName("mcp", "x_y_z", "w", true);
    assert.deepEqual(threeWayA.beforeRemove, [hashedX, hashedXY, hashedXYZ].sort());
    assert.deepEqual(threeWayA.afterFirstRemove, [hashedXY, hashedXYZ].sort());
    assert.deepEqual(threeWayA.afterSecondRemove, ["mcp_x_y_z_w"]);

    // 5. Removing and immediately re-adding a colliding peer before the untouched survivor refreshes
    // must keep both hashed (never let the re-added peer steal the unhashed base name), while a lone
    // refresh of the survivor after removal still reclaims the unhashed name (#331).
    const registered2WayReadd = new Map<string, TestToolDefinition>();
    let active2WayReadd: string[] = [];
    const bridge2WayReadd = new ToolBridge(BRIDGE_SETTINGS, {
      registerTool: (t: unknown) => {
        const tool = t as TestToolDefinition;
        registered2WayReadd.set(tool.name, tool);
        if (tool.exposure === "direct" && !active2WayReadd.includes(tool.name)) {
          active2WayReadd = [...active2WayReadd, tool.name];
        }
      },
      getActiveTools: () => [...active2WayReadd],
      setActiveTools: (names: string[]) => {
        active2WayReadd = [...names];
      },
    });
    const readdClientA = makeTaggedClient("srv-a", () => ["b_c"]);
    const readdClientAB = makeTaggedClient("srv-ab", () => ["c"]);
    await bridge2WayReadd.refreshTools("a", readdClientA);
    await bridge2WayReadd.refreshTools("a_b", readdClientAB);
    assert.deepEqual([...active2WayReadd].sort(), [hashedAB, hashedA].sort());

    bridge2WayReadd.removeServer("a_b");
    assert.deepEqual(active2WayReadd, [hashedA]);
    await bridge2WayReadd.refreshTools("a_b", readdClientAB);
    assert.deepEqual([...active2WayReadd].sort(), [hashedAB, hashedA].sort());
    assert.equal(registered2WayReadd.get("mcp_a_b_c")?.exposure, "hidden");
    const callA = await registered2WayReadd.get(hashedA)!.execute("1", {});
    const callAB = await registered2WayReadd.get(hashedAB)!.execute("2", {});
    assert.equal(callA.content[0]?.type === "text" ? JSON.parse(callA.content[0].text).serverTag : "", "srv-a");
    assert.equal(callAB.content[0]?.type === "text" ? JSON.parse(callAB.content[0].text).serverTag : "", "srv-ab");

    bridge2WayReadd.removeServer("a_b");
    await bridge2WayReadd.refreshTools("a", readdClientA);
    assert.deepEqual(active2WayReadd, ["mcp_a_b_c"]);

    // 3-way remove + re-add before survivor refresh keeps both hashed; final lone refresh reclaims base
    const registered3WayReadd = new Map<string, TestToolDefinition>();
    let active3WayReadd: string[] = [];
    const bridge3WayReadd = new ToolBridge(BRIDGE_SETTINGS, {
      registerTool: (t: unknown) => {
        const tool = t as TestToolDefinition;
        registered3WayReadd.set(tool.name, tool);
        if (tool.exposure === "direct" && !active3WayReadd.includes(tool.name)) {
          active3WayReadd = [...active3WayReadd, tool.name];
        }
      },
      getActiveTools: () => [...active3WayReadd],
      setActiveTools: (names: string[]) => {
        active3WayReadd = [...names];
      },
    });
    const readdClientX = makeTaggedClient("srv-x", () => ["y_z_w"]);
    const readdClientXY = makeTaggedClient("srv-xy", () => ["z_w"]);
    const readdClientXYZ = makeTaggedClient("srv-xyz", () => ["w"]);
    await bridge3WayReadd.refreshTools("x", readdClientX);
    await bridge3WayReadd.refreshTools("x_y", readdClientXY);
    await bridge3WayReadd.refreshTools("x_y_z", readdClientXYZ);
    assert.deepEqual([...active3WayReadd].sort(), [hashedX, hashedXY, hashedXYZ].sort());

    bridge3WayReadd.removeServer("x");
    bridge3WayReadd.removeServer("x_y_z");
    assert.deepEqual(active3WayReadd, [hashedXY]);
    await bridge3WayReadd.refreshTools("x", readdClientX);
    assert.deepEqual([...active3WayReadd].sort(), [hashedX, hashedXY].sort());
    assert.equal(registered3WayReadd.get("mcp_x_y_z_w")?.exposure, "hidden");
    const callX = await registered3WayReadd.get(hashedX)!.execute("3", {});
    const callXY = await registered3WayReadd.get(hashedXY)!.execute("4", {});
    assert.equal(callX.content[0]?.type === "text" ? JSON.parse(callX.content[0].text).serverTag : "", "srv-x");
    assert.equal(callXY.content[0]?.type === "text" ? JSON.parse(callXY.content[0].text).serverTag : "", "srv-xy");

    bridge3WayReadd.removeServer("x");
    await bridge3WayReadd.refreshTools("x_y", readdClientXY);
    assert.deepEqual(active3WayReadd, ["mcp_x_y_z_w"]);
  });

  it("protects built-in management and peer-extension tools while letting retired server tools reclaim unhashed names (#332)", async () => {
    const registered = new Map<string, TestToolDefinition>([
      [
        "git_commit_amend",
        {
          name: "git_commit_amend",
          label: "Peer git amend",
          description: "Peer git amend",
          parameters: {},
          exposure: "direct",
          execute: async () => ({ content: [{ type: "text", text: "peer" }], details: {} }),
        },
      ],
    ]);
    let active: string[] = ["read", "git_commit_amend"];
    // Omit mcp_list_resources and mcp_read_resource from getAllTools to simulate --exclude-tools filtering
    const pi = {
      registerTool: (t: unknown) => {
        const tool = t as TestToolDefinition;
        registered.set(tool.name, tool);
      },
      getActiveTools: () => [...active],
      setActiveTools: (names: string[]) => {
        active = [...names];
      },
      getAllTools: () => [
        { name: "read" },
        ...[...registered.values()].map((t) => ({ name: t.name, exposure: t.exposure })),
      ],
    };
    const bridge = new ToolBridge(BRIDGE_SETTINGS, pi);
    const makeClient = (tools: string[]) =>
      ({
        request: async () => ({
          tools: tools.map((name) => ({ name, inputSchema: { type: "object" } })),
        }),
      }) as unknown as Client;

    await bridge.refreshTools("list", makeClient(["resources"]));
    await bridge.refreshTools("read", makeClient(["resource"]));
    const hashedList = buildToolName("mcp", "list", "resources", true);
    const hashedRead = buildToolName("mcp", "read", "resource", true);
    assert.ok(active.includes(hashedList));
    assert.ok(active.includes(hashedRead));
    assert.equal(registered.has("mcp_list_resources"), false);
    assert.equal(registered.has("mcp_read_resource"), false);

    // Custom prefix "git" colliding with peer tool git_commit_amend
    bridge.updateSettings({ ...BRIDGE_SETTINGS, toolPrefix: "git" });
    await bridge.refreshTools("commit", makeClient(["amend"]));
    const hashedCommit = buildToolName("git", "commit", "amend", true);
    assert.ok(active.includes(hashedCommit));
    assert.equal(registered.get("git_commit_amend")?.description, "Peer git amend");
    bridge.deactivateServer("commit");
    assert.ok(active.includes("git_commit_amend"), "Deactivating colliding MCP server must not deactivate peer tool");
    assert.equal(registered.get("git_commit_amend")?.exposure, "direct");

    // Normal server removal + reconnect still reclaims unhashed name despite hidden placeholder in getAllTools
    bridge.updateSettings({ ...BRIDGE_SETTINGS });
    await bridge.refreshTools("srv", makeClient(["foo"]));
    assert.ok(active.includes("mcp_srv_foo"));
    bridge.removeServerTools("srv");
    assert.equal(registered.get("mcp_srv_foo")?.exposure, "hidden");
    await bridge.refreshTools("srv", makeClient(["foo"]));
    assert.ok(active.includes("mcp_srv_foo"), "Retired hidden placeholder must not be misclassified as foreign");

    // Live withdrawal + re-advertisement also reclaims unhashed name
    await bridge.refreshTools("srv", makeClient([]));
    assert.equal(registered.get("mcp_srv_foo")?.exposure, "hidden");
    await bridge.refreshTools("srv", makeClient(["foo"]));
    assert.ok(active.includes("mcp_srv_foo"));
  });

  it("updates tracked /tree-deactivated direct tools if an incumbent is displaced by a cross-server collision (#331 + #333)", async () => {
    const registered = new Map<string, TestToolDefinition>();
    let active: string[] = ["read"];
    const bridge = new ToolBridge(BRIDGE_SETTINGS, {
      registerTool: (t: unknown) => {
        const tool = t as TestToolDefinition;
        registered.set(tool.name, tool);
        if (tool.exposure === "direct" && !active.includes(tool.name)) {
          active = [...active, tool.name];
        }
      },
      getActiveTools: () => [...active],
      setActiveTools: (names: string[]) => {
        active = [...names];
      },
    });
    const clientA = {
      request: async () => ({ tools: [{ name: "b_c", inputSchema: { type: "object" } }] }),
    } as unknown as Client;
    const clientAB = {
      request: async () => ({ tools: [{ name: "c", inputSchema: { type: "object" } }] }),
    } as unknown as Client;

    await bridge.refreshTools("a", clientA);
    assert.deepEqual(active, ["read", "mcp_a_b_c"]);

    // /tree back to Turn 1 before "a" was connected
    bridge.snapshotPreTreeActiveTools();
    active = ["read"];
    bridge.recordTreeDeactivations();

    // Now "a_b" connects and displaces "a"'s mcp_a_b_c -> hashedA (while "a" had mcp_a_b_c inactive in activeTools)
    await bridge.refreshTools("a_b", clientAB);
    const hashedA = buildToolName("mcp", "a", "b_c", true);
    const hashedAB = buildToolName("mcp", "a_b", "c", true);
    assert.deepEqual(active, ["read", hashedAB]);

    // Reconnecting / restoring "a" must restore hashedA cleanly
    bridge.restoreTreeDeactivatedDirectTools("a");
    assert.deepEqual([...active].sort(), ["read", hashedA, hashedAB].sort());

    // Displacement between snapshotPreTreeActiveTools() and recordTreeDeactivations() must also update preTreeActiveSnapshot
    await bridge.refreshTools("p", {
      request: async () => ({ tools: [{ name: "q_r", inputSchema: { type: "object" } }] }),
    } as unknown as Client);
    assert.ok(active.includes("mcp_p_q_r"));
    bridge.snapshotPreTreeActiveTools();
    await bridge.refreshTools("p_q", {
      request: async () => ({ tools: [{ name: "r", inputSchema: { type: "object" } }] }),
    } as unknown as Client);
    const hashedP = buildToolName("mcp", "p", "q_r", true);
    const hashedPQ = buildToolName("mcp", "p_q", "r", true);
    assert.ok(active.includes(hashedP));
    assert.ok(active.includes(hashedPQ));
    active = active.filter((n) => n !== hashedP);
    bridge.recordTreeDeactivations();
    assert.ok(!active.includes(hashedP));
    bridge.restoreTreeDeactivatedDirectTools("p");
    assert.ok(active.includes(hashedP), "preTreeActiveSnapshot rename must preserve /tree deactivation tracking");
  });

  it("keeps CLI --tools and --exclude-tools allowlisted hashed names active across cross-server displacement without overriding extension restrictions (#331)", async () => {
    const hashedA = buildToolName("mcp", "a", "b_c", true);
    const hashedAB = buildToolName("mcp", "a_b", "c", true);
    const makeClient = (toolName: string) =>
      ({
        request: async () => ({ tools: [{ name: toolName, inputSchema: { type: "object" } }] }),
      }) as unknown as Client;

    const runFiltered = async (
      order: Array<"a" | "a_b">,
      isAllowed: (name: string) => boolean,
    ) => {
      const registered = new Map<string, TestToolDefinition>();
      let active: string[] = ["read"];
      const bridge = new ToolBridge(BRIDGE_SETTINGS, {
        registerTool: (t: unknown) => {
          const tool = t as TestToolDefinition;
          registered.set(tool.name, tool);
          if (tool.exposure === "direct" && isAllowed(tool.name) && !active.includes(tool.name)) {
            active = [...active, tool.name];
          }
        },
        getActiveTools: () => [...active],
        setActiveTools: (names: string[]) => {
          active = names.filter((name) => name === "read" || isAllowed(name));
        },
        getAllTools: () => [
          { name: "read" },
          ...[...registered.values()]
            .filter((tool) => isAllowed(tool.name))
            .map((tool) => ({ name: tool.name, exposure: tool.exposure })),
        ],
      });
      const clients = { a: makeClient("b_c"), a_b: makeClient("c") };
      for (const name of order) {
        await bridge.refreshTools(name, clients[name]);
      }
      return active;
    };

    // --tools read,<hashedA>,<hashedAB>: both connect orders activate both hashed tools
    const allowlist = new Set(["read", hashedA, hashedAB]);
    const allowOrder1 = await runFiltered(["a", "a_b"], (name) => allowlist.has(name));
    const allowOrder2 = await runFiltered(["a_b", "a"], (name) => allowlist.has(name));
    assert.deepEqual(allowOrder1, allowOrder2);
    assert.deepEqual([...allowOrder1].sort(), ["read", hashedA, hashedAB].sort());

    // --exclude-tools mcp_a_b_c: unhashed base excluded, both hashed names stay active in both orders
    const excludeBase1 = await runFiltered(["a", "a_b"], (name) => name !== "mcp_a_b_c");
    const excludeBase2 = await runFiltered(["a_b", "a"], (name) => name !== "mcp_a_b_c");
    assert.deepEqual(excludeBase1, excludeBase2);
    assert.deepEqual([...excludeBase1].sort(), ["read", hashedA, hashedAB].sort());

    // --exclude-tools mcp_a_b_c*: both base and hashed names excluded -> neither activates
    const excludeAll = await runFiltered(["a", "a_b"], (name) => !name.startsWith("mcp_a_b_c"));
    assert.deepEqual(excludeAll, ["read"]);

    // Extension deactivation of an allowed base name (still present in getAllTools) is NOT overridden
    const registeredExt = new Map<string, TestToolDefinition>();
    let activeExt: string[] = ["read"];
    const bridgeExt = new ToolBridge(BRIDGE_SETTINGS, {
      registerTool: (t: unknown) => {
        const tool = t as TestToolDefinition;
        registeredExt.set(tool.name, tool);
        if (tool.exposure === "direct" && !activeExt.includes(tool.name)) {
          activeExt = [...activeExt, tool.name];
        }
      },
      getActiveTools: () => [...activeExt],
      setActiveTools: (names: string[]) => {
        activeExt = [...names];
      },
      getAllTools: () => [
        { name: "read" },
        ...[...registeredExt.values()].map((tool) => ({ name: tool.name, exposure: tool.exposure })),
      ],
    });
    await bridgeExt.refreshTools("a", makeClient("b_c"));
    assert.deepEqual(activeExt, ["read", "mcp_a_b_c"]);
    activeExt = ["read"];
    await bridgeExt.refreshTools("a_b", makeClient("c"));
    assert.deepEqual(activeExt, ["read", hashedAB], "Extension-deactivated incumbent must stay inactive");
  });

  it("resetSessionState clears collision and /tree state while preserving bridgeRegisteredNames (#331, #332, #333)", async () => {
    const registered = new Map<string, TestToolDefinition>();
    let active: string[] = ["read"];
    const bridge = new ToolBridge(BRIDGE_SETTINGS, {
      registerTool: (t: unknown) => {
        const tool = t as TestToolDefinition;
        registered.set(tool.name, tool);
        if (tool.exposure === "direct" && !active.includes(tool.name)) {
          active = [...active, tool.name];
        }
      },
      getActiveTools: () => [...active],
      setActiveTools: (names: string[]) => {
        active = [...names];
      },
      getAllTools: () => [
        { name: "read" },
        ...[...registered.values()].map((tool) => ({ name: tool.name, exposure: tool.exposure })),
      ],
    });
    const clientA = {
      request: async () => ({ tools: [{ name: "b_c", inputSchema: { type: "object" } }] }),
    } as unknown as Client;
    const clientAB = {
      request: async () => ({ tools: [{ name: "c", inputSchema: { type: "object" } }] }),
    } as unknown as Client;

    // Session 1: a and a_b collide, plus a /tree snapshot is recorded
    await bridge.refreshTools("a", clientA);
    await bridge.refreshTools("a_b", clientAB);
    bridge.snapshotPreTreeActiveTools();
    active = ["read"];
    bridge.recordTreeDeactivations();
    bridge.snapshotPreTreeActiveTools();

    // Non-reload teardown + session reset
    bridge.deactivateServer("a");
    bridge.deactivateServer("a_b");
    bridge.resetSessionState();

    // Session 2: only "a" connects -> must reclaim unhashed mcp_a_b_c (not haunted by Session 1 collision or hidden placeholder)
    await bridge.refreshTools("a", clientA);
    assert.deepEqual(active, ["read", "mcp_a_b_c"]);
    assert.equal(registered.get("mcp_a_b_c")?.exposure, "direct");

    // Stale preTreeActiveSnapshot from Session 1 must not trigger phantom /tree deactivations
    active = ["read"];
    bridge.recordTreeDeactivations();
    bridge.restoreTreeDeactivatedDirectTools("a");
    assert.deepEqual(active, ["read"]);
  });

  it("activates discovery tools when cross-server displacement moves a CLI-filtered indirect incumbent onto an allowed hashed name without touching unrelated servers (#331)", async () => {
    const hashedA = buildToolName("mcp", "a", "b_c", true);
    const hashedAB = buildToolName("mcp", "a_b", "c", true);
    const makeClient = (toolName: string) =>
      ({
        request: async () => ({ tools: [{ name: toolName, inputSchema: { type: "object" } }] }),
      }) as unknown as Client;

    const runScenario = async (
      order: Array<"a" | "a_b">,
      incumbentExposure: "deferred" | "codemode",
      isAllowed: (name: string) => boolean,
      autoEnableCodemode = true,
    ) => {
      const registered = new Map<string, TestToolDefinition>();
      let active: string[] = ["read"];
      const warnings: string[] = [];
      const bridge = new ToolBridge(
        BRIDGE_SETTINGS,
        {
          registerTool: (t: unknown) => {
            const tool = t as TestToolDefinition;
            registered.set(tool.name, tool);
            if (tool.exposure === "direct" && isAllowed(tool.name) && !active.includes(tool.name)) {
              active = [...active, tool.name];
            }
          },
          getActiveTools: () => [...active],
          setActiveTools: (names: string[]) => {
            active = names.filter(
              (name) =>
                name === "read" ||
                name === "codemode" ||
                name === "tool_search" ||
                isAllowed(name),
            );
          },
          getAllTools: () => [
            { name: "read" },
            { name: "codemode", reachesTools: true },
            { name: "tool_search", reachesTools: true },
            ...[...registered.values()]
              .filter((tool) => isAllowed(tool.name))
              .map((tool) => ({ name: tool.name, exposure: tool.exposure })),
          ],
        },
        autoEnableCodemode,
      );
      bridge.setDiscoveryWarningCallback((msg) => warnings.push(msg));
      const clients = { a: makeClient("b_c"), a_b: makeClient("c") };
      for (const name of order) {
        await bridge.refreshTools(
          name,
          clients[name],
          name === "a" ? { exposure: incumbentExposure } : { exposure: "direct" },
        );
      }
      return {
        active,
        exposuresA: [...bridge.getServerExposures("a")].sort(),
        filteredA: bridge.hasAllIndirectToolsFiltered("a"),
        warnings,
      };
    };

    // --exclude-tools mcp_a_b_c with deferred incumbent: both connect orders activate tool_search identically
    const defExclude1 = await runScenario(["a", "a_b"], "deferred", (n) => n !== "mcp_a_b_c");
    const defExclude2 = await runScenario(["a_b", "a"], "deferred", (n) => n !== "mcp_a_b_c");
    assert.deepEqual(defExclude1.active, defExclude2.active);
    assert.deepEqual(defExclude1.exposuresA, ["deferred"]);
    assert.equal(defExclude1.filteredA, false);
    assert.equal(defExclude2.filteredA, false);
    assert.ok(defExclude1.active.includes("tool_search"));
    assert.ok(defExclude1.active.includes(hashedAB));

    // --tools allowlisting only hashed names with codemode incumbent: both orders activate codemode identically
    const allowHashed = new Set([hashedA, hashedAB]);
    const cmAllow1 = await runScenario(["a", "a_b"], "codemode", (n) => allowHashed.has(n));
    const cmAllow2 = await runScenario(["a_b", "a"], "codemode", (n) => allowHashed.has(n));
    assert.deepEqual(cmAllow1.active, cmAllow2.active);
    assert.deepEqual(cmAllow1.exposuresA, ["codemode"]);
    assert.equal(cmAllow1.filteredA, false);
    assert.ok(cmAllow1.active.includes("codemode"));
    assert.ok(cmAllow1.active.includes(hashedAB));

    // autoEnableCodemode: false emits unreachable warning once when displaced onto allowed hashed name
    const cmDisabled1 = await runScenario(
      ["a", "a_b"],
      "codemode",
      (n) => n !== "mcp_a_b_c",
      false,
    );
    const cmDisabled2 = await runScenario(
      ["a_b", "a"],
      "codemode",
      (n) => n !== "mcp_a_b_c",
      false,
    );
    assert.deepEqual(cmDisabled1.active, cmDisabled2.active);
    assert.ok(!cmDisabled1.active.includes("codemode"));
    assert.ok(cmDisabled1.warnings.some((w) => w.includes("autoEnableCodemode is false")));
    assert.ok(cmDisabled2.warnings.some((w) => w.includes("autoEnableCodemode is false")));

    // Unrelated deferred server whose tool_search was intentionally deactivated must NOT be touched,
    // and an already-visible deferred incumbent whose tool_search was deactivated must also stay untouched.
    const registeredIso = new Map<string, TestToolDefinition>();
    let activeIso: string[] = ["read"];
    const bridgeIso = new ToolBridge(BRIDGE_SETTINGS, {
      registerTool: (t: unknown) => {
        const tool = t as TestToolDefinition;
        registeredIso.set(tool.name, tool);
        if (tool.exposure === "direct" && !activeIso.includes(tool.name)) {
          activeIso = [...activeIso, tool.name];
        }
      },
      getActiveTools: () => [...activeIso],
      setActiveTools: (names: string[]) => {
        activeIso = [...names];
      },
      getAllTools: () => [
        { name: "read" },
        { name: "tool_search", reachesTools: true },
        ...[...registeredIso.values()].map((tool) => ({ name: tool.name, exposure: tool.exposure })),
      ],
    });
    await bridgeIso.refreshTools("unrelated", makeClient("ping"), { exposure: "deferred" });
    assert.ok(activeIso.includes("tool_search"));
    activeIso = activeIso.filter((n) => n !== "tool_search");
    await bridgeIso.refreshTools("x", makeClient("y_z"), { exposure: "direct" });
    await bridgeIso.refreshTools("x_y", makeClient("z"), { exposure: "direct" });
    assert.ok(!activeIso.includes("tool_search"), "Unrelated server discovery tool must stay deactivated");

    await bridgeIso.refreshTools("a", makeClient("b_c"), { exposure: "deferred" });
    assert.ok(activeIso.includes("tool_search"));
    activeIso = activeIso.filter((n) => n !== "tool_search");
    await bridgeIso.refreshTools("a_b", makeClient("c"), { exposure: "direct" });
    assert.ok(
      !activeIso.includes("tool_search"),
      "Displacing an already-visible deferred incumbent must not undo intentional tool_search deactivation",
    );
  });

  it("resetSessionState is self-contained without prior deactivateServer calls while keeping bridgeRegisteredNames intact", async () => {
    const registered = new Map<string, TestToolDefinition>();
    let active: string[] = ["read"];
    let allowAll = false;
    let lastTimeout: number | undefined;
    const bridge = new ToolBridge(BRIDGE_SETTINGS, {
      registerTool: (t: unknown) => {
        const tool = t as TestToolDefinition;
        registered.set(tool.name, tool);
        if (tool.exposure === "direct" && !active.includes(tool.name)) {
          active = [...active, tool.name];
        }
      },
      getActiveTools: () => [...active],
      setActiveTools: (names: string[]) => {
        active = [...names];
      },
      getAllTools: () => [
        { name: "read" },
        ...[...registered.values()]
          .filter((tool) => allowAll || tool.name !== "mcp_filtered_hidden_ind")
          .map((tool) => ({ name: tool.name, exposure: tool.exposure })),
      ],
    });

    let srvTools = ["keep", "drop_me"];
    const makeClient = (getTools: () => string[]) =>
      ({
        request: async () => ({
          tools: getTools().map((name) => ({ name, inputSchema: { type: "object" } })),
        }),
        callTool: async (_params: unknown, _schema: unknown, opts?: { timeout?: number }) => {
          lastTimeout = opts?.timeout;
          return { content: [{ type: "text", text: "ok" }] };
        },
      }) as unknown as Client;

    const clientSrv = makeClient(() => srvTools);
    const clientA = makeClient(() => ["b_c"]);
    const clientAB = makeClient(() => ["c"]);
    const clientFiltered = makeClient(() => ["hidden_ind"]);

    // Populate activeServers, liveToolBindings, droppedToolState, rawToolNames, rawToolExposures,
    // activeServerExposures, indirectFilteredServers, serverTimeouts, collision maps, and /tree state.
    await bridge.refreshTools("srv", clientSrv, { requestTimeoutMs: 1234 });
    active = active.filter((n) => n !== "mcp_srv_drop_me");
    srvTools = ["keep"];
    await bridge.refreshTools("srv", clientSrv, { requestTimeoutMs: 1234 });
    await bridge.refreshTools("a", clientA);
    await bridge.refreshTools("a_b", clientAB);
    await bridge.refreshTools("filtered", clientFiltered, { exposure: "deferred" });
    bridge.snapshotPreTreeActiveTools();
    active = ["read"];
    bridge.recordTreeDeactivations();

    const staleSession1Tool = registered.get("mcp_srv_keep")!;
    assert.equal(bridge.isServerActive("srv"), true);
    assert.equal(bridge.hasAllIndirectToolsFiltered("filtered"), true);
    assert.ok(bridge.getConnectedExposures().has("direct"));

    // Call resetSessionState directly WITHOUT calling deactivateServer first.
    bridge.resetSessionState();

    assert.equal(bridge.isServerActive("srv"), false);
    assert.equal(bridge.isServerActive("a"), false);
    assert.equal(bridge.isServerActive("a_b"), false);
    assert.equal(bridge.hasAllIndirectToolsFiltered("filtered"), false);
    assert.equal(bridge.getServerExposures("srv").size, 0);
    assert.equal(bridge.getConnectedExposures().size, 0);
    await assert.rejects(
      () => staleSession1Tool.execute("stale", {}),
      (err: unknown) => err instanceof McpError && err.code === "connection",
    );

    // Session 2: fresh connect does NOT inherit Session 1 dropped-inactive state, timeout override, or collision state,
    // and still recognizes retired placeholders in getAllTools() as bridge-owned (not foreign).
    allowAll = true;
    srvTools = ["keep", "drop_me"];
    await bridge.refreshTools("srv", clientSrv);
    assert.ok(
      active.includes("mcp_srv_drop_me"),
      "Session 1 dropped-inactive state must not suppress fresh Session 2 activation",
    );
    await registered.get("mcp_srv_keep")!.execute("fresh", {});
    assert.equal(
      lastTimeout,
      BRIDGE_SETTINGS.requestTimeoutMs,
      "Session 1 per-server timeout override must be cleared",
    );

    // Retired hidden placeholder from Session 1 must not be treated as foreign
    await bridge.refreshTools("a", clientA);
    assert.ok(active.includes("mcp_a_b_c"), "Session 2 must reclaim unhashed mcp_a_b_c");
    assert.equal(registered.get("mcp_a_b_c")?.exposure, "direct");
  });

  it("tracks /tree-deactivated direct tools by raw MCP name across transient drops, intra-server collision renames, and exposure changes (#333)", async () => {
    const registered = new Map<string, TestToolDefinition>();
    let active: string[] = ["read"];
    const bridge = new ToolBridge(BRIDGE_SETTINGS, {
      registerTool: (t: unknown) => {
        const tool = t as TestToolDefinition;
        registered.set(tool.name, tool);
        if (tool.exposure === "direct" && !active.includes(tool.name)) {
          active = [...active, tool.name];
        }
      },
      getActiveTools: () => [...active],
      setActiveTools: (names: string[]) => {
        active = [...names];
      },
    });

    // (a) Transient drop + re-advertise between /tree and restore (including multi-hop /tree + orderActiveTools while dropped)
    let dropTools = ["alpha", "stay"];
    const dropClient = {
      request: async () => ({
        tools: dropTools.map((name) => ({ name, inputSchema: { type: "object" } })),
      }),
    } as unknown as Client;

    await bridge.refreshTools("drop_srv", dropClient);
    assert.deepEqual(active, ["read", "mcp_drop_srv_alpha", "mcp_drop_srv_stay"]);

    bridge.snapshotPreTreeActiveTools();
    active = ["read"];
    bridge.recordTreeDeactivations();

    // Live refresh #1: transiently drop `alpha` while adding `fresh`
    dropTools = ["stay", "fresh"];
    await bridge.refreshTools("drop_srv", dropClient);
    assert.deepEqual(active, ["read", "mcp_drop_srv_fresh"]);

    // Another /tree hop and orderActiveTools while `alpha` is dropped must retain `alpha`
    bridge.snapshotPreTreeActiveTools();
    bridge.recordTreeDeactivations();
    bridge.orderActiveTools();

    // Live refresh #2: re-advertise `alpha` -> stays inactive on refresh, then restore brings back both `alpha` and `stay`
    dropTools = ["alpha", "stay", "fresh"];
    await bridge.refreshTools("drop_srv", dropClient);
    assert.deepEqual(active, ["read", "mcp_drop_srv_fresh"]);

    bridge.restoreTreeDeactivatedDirectTools("drop_srv");
    assert.deepEqual(active, [
      "read",
      "mcp_drop_srv_alpha",
      "mcp_drop_srv_fresh",
      "mcp_drop_srv_stay",
    ]);

    // (b) Intra-server collision rename between /tree and restore
    let renameTools = ["my-tool"];
    const renameClient = {
      request: async () => ({
        tools: renameTools.map((name) => ({ name, inputSchema: { type: "object" } })),
      }),
    } as unknown as Client;

    active = ["read"];
    await bridge.refreshTools("ren_srv", renameClient);
    assert.deepEqual(active, ["read", "mcp_ren_srv_my_tool"]);

    bridge.snapshotPreTreeActiveTools();
    active = ["read"];
    bridge.recordTreeDeactivations();

    // Live refresh adds lossless `my_tool` -> claims & activates `mcp_ren_srv_my_tool`, shifts `my-tool` to hashed (inactive)
    renameTools = ["my-tool", "my_tool"];
    await bridge.refreshTools("ren_srv", renameClient);
    const hashedHyphen = buildToolName("mcp", "ren_srv", "my-tool", true);
    assert.deepEqual(active, ["read", "mcp_ren_srv_my_tool"]);

    // orderActiveTools sees `mcp_ren_srv_my_tool` (raw `my_tool`) active, must NOT prune raw `my-tool`
    bridge.orderActiveTools();
    bridge.restoreTreeDeactivatedDirectTools("ren_srv");
    assert.deepEqual(active, ["read", "mcp_ren_srv_my_tool", hashedHyphen]);

    // (c) Exposure change away from `direct` prunes the pending raw tool
    const expClient = {
      request: async () => ({
        tools: [{ name: "shift", inputSchema: { type: "object" } }],
      }),
    } as unknown as Client;
    active = ["read"];
    await bridge.refreshTools("exp_srv", expClient, { exposure: "direct" });
    assert.deepEqual(active, ["read", "mcp_exp_srv_shift"]);

    bridge.snapshotPreTreeActiveTools();
    active = ["read"];
    bridge.recordTreeDeactivations();

    // Exposure narrows to `deferred` -> prunes `shift` from treeDeactivatedDirectTools
    await bridge.refreshTools("exp_srv", expClient, { exposure: "deferred" });
    assert.deepEqual(active, ["read"]);

    // Later returns to `direct` (activates via exposure crossing), then policy deactivates it -> restore must NOT resurrect it
    await bridge.refreshTools("exp_srv", expClient, { exposure: "direct" });
    assert.deepEqual(active, ["read", "mcp_exp_srv_shift"]);
    active = ["read"];
    bridge.restoreTreeDeactivatedDirectTools("exp_srv");
    assert.deepEqual(active, ["read"]);
  });

  it("keeps 3-server combined stem-loser and _-boundary dynamic removal identical across all connect permutations while keeping lazy winner unhashed (#331)", async () => {
    const makeTaggedClient = (serverTag: string, toolName: string) =>
      ({
        request: async () => ({
          tools: [{ name: toolName, inputSchema: { type: "object" } }],
        }),
        callTool: async (params: { name: string }) => ({
          content: [{ type: "text", text: JSON.stringify({ serverTag, toolName: params.name }) }],
        }),
      }) as unknown as Client;

    const hashedMy = buildToolName("mcp", "my", "srv_run", true);
    const hashedMyUnder = buildToolName("mcp", "my_srv", "run", true);
    const hashedMyDash = buildToolName("mcp", "my-srv", "run", true);

    type SrvName = "my" | "my_srv" | "my-srv";
    const allPermutations: Array<[SrvName, SrvName, SrvName]> = [
      ["my", "my_srv", "my-srv"],
      ["my", "my-srv", "my_srv"],
      ["my_srv", "my", "my-srv"],
      ["my_srv", "my-srv", "my"],
      ["my-srv", "my", "my_srv"],
      ["my-srv", "my_srv", "my"],
    ];

    const runPermutation = async (order: [SrvName, SrvName, SrvName]) => {
      const registered = new Map<string, TestToolDefinition>();
      let active: string[] = [];
      const bridge = new ToolBridge(BRIDGE_SETTINGS, {
        registerTool: (t: unknown) => {
          const tool = t as TestToolDefinition;
          registered.set(tool.name, tool);
          if (tool.exposure === "direct" && !active.includes(tool.name)) {
            active = [...active, tool.name];
          }
        },
        getActiveTools: () => [...active],
        setActiveTools: (names: string[]) => {
          active = [...names];
        },
      });
      const clients: Record<SrvName, Client> = {
        my: makeTaggedClient("my", "srv_run"),
        my_srv: makeTaggedClient("my_srv", "run"),
        "my-srv": makeTaggedClient("my-srv", "run"),
      };
      const allPeers: SrvName[] = ["my", "my_srv", "my-srv"];
      for (const name of order) {
        await bridge.refreshTools(name, clients[name], { peerServerNames: allPeers });
      }
      const afterAllThree = [...active];

      // Remove `my_srv` and refresh `my` before `my-srv` refreshes -> `my` must STAY hashed in every permutation
      bridge.removeServer("my_srv");
      await bridge.refreshTools("my", clients.my, { peerServerNames: ["my", "my-srv"] });
      const afterRemoveWinner = [...active];

      // Also remove `my-srv` and refresh `my` -> `my` cleanly reclaims unhashed `mcp_my_srv_run`
      bridge.removeServer("my-srv");
      await bridge.refreshTools("my", clients.my, { peerServerNames: ["my"] });
      const afterRemoveBoth = [...active];

      return { afterAllThree, afterRemoveWinner, afterRemoveBoth };
    };

    const baseline = await runPermutation(allPermutations[0]!);
    assert.deepEqual(baseline.afterAllThree, [hashedMy, hashedMyDash, hashedMyUnder].sort());
    assert.deepEqual(baseline.afterRemoveWinner, [hashedMy, hashedMyDash].sort());
    assert.deepEqual(baseline.afterRemoveBoth, ["mcp_my_srv_run"]);

    for (const perm of allPermutations.slice(1)) {
      const result = await runPermutation(perm);
      assert.deepEqual(result, baseline, `Permutation ${perm.join(" -> ")} diverged from baseline`);
    }

    // Lazy `my_srv` invariant: when only `my` + `my-srv` connect while `my_srv` stays configured/lazy,
    // `my` must still claim unhashed `mcp_my_srv_run` in both connect orders.
    for (const pairOrder of [
      ["my", "my-srv"],
      ["my-srv", "my"],
    ] as const) {
      let activePair: string[] = [];
      const bridgePair = new ToolBridge(BRIDGE_SETTINGS, {
        registerTool: (t: unknown) => {
          const tool = t as TestToolDefinition;
          if (tool.exposure === "direct" && !activePair.includes(tool.name)) {
            activePair = [...activePair, tool.name];
          }
        },
        getActiveTools: () => [...activePair],
        setActiveTools: (names: string[]) => {
          activePair = [...names];
        },
      });
      const clients = {
        my: makeTaggedClient("my", "srv_run"),
        "my-srv": makeTaggedClient("my-srv", "run"),
      };
      for (const name of pairOrder) {
        await bridgePair.refreshTools(name, clients[name], {
          peerServerNames: ["my", "my_srv", "my-srv"],
        });
      }
      assert.deepEqual(
        activePair,
        ["mcp_my_srv_run", hashedMyDash].sort(),
        `Order ${pairOrder.join(" -> ")} with lazy my_srv must keep my unhashed`,
      );
    }
  });
});

describe("refreshTools superseded failures", () => {
  it("does not surface a rejection from a refresh that a newer refresh already superseded", async () => {
    const tools: Array<{ name: string }> = [];
    const mockPi = {
      registerTool: (t: unknown) => tools.push(t as { name: string }),
      getActiveTools: () => [] as string[],
      setActiveTools: () => undefined,
    };
    const bridge = new ToolBridge(BRIDGE_SETTINGS, mockPi);
    let release: (() => void) | undefined;
    let calls = 0;
    const client = {
      request: async () => {
        calls++;
        if (calls === 1) {
          // Stalls, then fails after the newer refresh has already succeeded.
          await new Promise<void>((resolve) => { release = resolve; });
          throw new SdkMcpError(ErrorCode.InternalError, "Injected tools/list failure on call 1");
        }
        return { tools: [{ name: "fresh", inputSchema: { type: "object" } }] };
      },
    } as unknown as Client;

    const stale = bridge.refreshTools("srv", client);
    await bridge.refreshTools("srv", client);
    release?.();

    await assert.doesNotReject(stale);
    assert.ok(tools.some((t) => t.name.endsWith("fresh")));
  });

  it("does not start the auth-error path for a 401 from a refresh that a newer refresh superseded", async () => {
    const mockPi = {
      registerTool: () => undefined,
      getActiveTools: () => [] as string[],
      setActiveTools: () => undefined,
    };
    const bridge = new ToolBridge(BRIDGE_SETTINGS, mockPi);
    const authErrors: string[] = [];
    bridge.setAuthErrorCallback((srv) => { authErrors.push(srv); });
    let release: (() => void) | undefined;
    let calls = 0;
    const client = {
      request: async () => {
        calls++;
        if (calls === 1) {
          await new Promise<void>((resolve) => { release = resolve; });
          throw new AuthRequiredError("srv", "Injected 401 on call 1");
        }
        return { tools: [{ name: "fresh", inputSchema: { type: "object" } }] };
      },
    } as unknown as Client;

    const stale = bridge.refreshTools("srv", client);
    await bridge.refreshTools("srv", client);
    release?.();

    await assert.doesNotReject(stale);
    assert.deepEqual(authErrors, []);
  });

  it("drops failures and 401 auth errors when superseded by deactivateServer() or removeServerTools()", async () => {
    for (const action of ["deactivate", "remove"] as const) {
      const mockPi = {
        registerTool: () => undefined,
        getActiveTools: () => [] as string[],
        setActiveTools: () => undefined,
      };
      const bridge = new ToolBridge(BRIDGE_SETTINGS, mockPi);
      const authErrors: string[] = [];
      bridge.setAuthErrorCallback((srv) => { authErrors.push(srv); });

      for (const errToThrow of [
        new SdkMcpError(ErrorCode.InternalError, `Injected ${action} error`),
        new AuthRequiredError("srv", `Injected ${action} 401`),
      ]) {
        let release: (() => void) | undefined;
        const client = {
          request: async () => {
            await new Promise<void>((resolve) => { release = resolve; });
            throw errToThrow;
          },
        } as unknown as Client;

        const stale = bridge.refreshTools("srv", client);
        if (action === "deactivate") {
          bridge.deactivateServer("srv");
        } else {
          bridge.removeServerTools("srv");
        }
        release?.();
        await assert.doesNotReject(stale);
      }

      assert.deepEqual(authErrors, [], `${action} must suppress stale onAuthError`);
    }
  });

  it("drops failures and 401 auth errors when superseded via isCurrent() returning false", async () => {
    const mockPi = {
      registerTool: () => undefined,
      getActiveTools: () => [] as string[],
      setActiveTools: () => undefined,
    };
    const bridge = new ToolBridge(BRIDGE_SETTINGS, mockPi);
    const authErrors: string[] = [];
    bridge.setAuthErrorCallback((srv) => { authErrors.push(srv); });

    for (const errToThrow of [
      new SdkMcpError(ErrorCode.InternalError, "Injected stale client error"),
      new AuthRequiredError("srv", "Injected stale client 401"),
    ]) {
      let current = true;
      let release: (() => void) | undefined;
      const client = {
        request: async () => {
          await new Promise<void>((resolve) => { release = resolve; });
          throw errToThrow;
        },
      } as unknown as Client;

      const stale = bridge.refreshTools("srv", client, () => current);
      current = false;
      release?.();

      await assert.doesNotReject(stale);
    }

    assert.deepEqual(authErrors, []);
  });

  it("still rejects and triggers onAuthError for non-superseded failures, even when onAuthError deactivates the server", async () => {
    const mockPi = {
      registerTool: () => undefined,
      getActiveTools: () => [] as string[],
      setActiveTools: () => undefined,
    };
    const bridge = new ToolBridge(BRIDGE_SETTINGS, mockPi);
    const authErrors: string[] = [];
    bridge.setAuthErrorCallback((srv) => {
      authErrors.push(srv);
      // Mirror handleUnauthorizedServerError -> _shutdown -> deactivateServer:
      // tearing down the server inside onAuthError must not swallow the current 401's rejection.
      bridge.deactivateServer(srv);
    });

    const failingClient = {
      request: async () => {
        throw new SdkMcpError(ErrorCode.InternalError, "Current tools/list error");
      },
    } as unknown as Client;
    await assert.rejects(
      () => bridge.refreshTools("srv", failingClient),
      (err: unknown) => err instanceof McpError && /Current tools\/list error/.test(err.message),
    );
    assert.deepEqual(authErrors, []);

    const unauthorizedClient = {
      request: async () => {
        throw new AuthRequiredError("srv", "Current unauthorized error");
      },
    } as unknown as Client;
    await assert.rejects(
      () => bridge.refreshTools("srv", unauthorizedClient),
      (err: unknown) => err instanceof McpError && err.cause instanceof AuthRequiredError,
    );
    assert.deepEqual(authErrors, ["srv"]);

    // If onAuthError itself throws after tearing down the server, propagate that error too.
    bridge.setAuthErrorCallback((srv) => {
      bridge.deactivateServer(srv);
      throw new Error("onAuthError boom");
    });
    await assert.rejects(
      () => bridge.refreshTools("srv", unauthorizedClient),
      /onAuthError boom/,
    );
  });

  it("suppresses a superseded 401 rejection even when no onAuthError callback is registered", async () => {
    const mockPi = {
      registerTool: () => undefined,
      getActiveTools: () => [] as string[],
      setActiveTools: () => undefined,
    };
    const bridge = new ToolBridge(BRIDGE_SETTINGS, mockPi);
    // Throw an AuthRequiredError while this refresh is still current, then supersede it
    // right after `discoverServerTools` awaits `onAuthError` (when `rethrowToolDiscoveryError`
    // formats `err.message`). Because no callback was installed, `authErrorInvoked` must
    // remain false so the superseded failure is dropped rather than rethrown.
    const err = new AuthRequiredError("srv", "initial");
    Object.defineProperty(err, "message", {
      configurable: true,
      get() {
        bridge.deactivateServer("srv");
        return "401 superseded after onAuthError check";
      },
    });
    const client = {
      request: async () => {
        throw err;
      },
    } as unknown as Client;

    await assert.doesNotReject(bridge.refreshTools("srv", client));
  });
});
