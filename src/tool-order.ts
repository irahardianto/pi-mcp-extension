/**
 * Pure deterministic tool-ordering policy and provider-payload transforms (#278).
 *
 * Keeps MCP tool positions in Pi's active list and in outgoing provider requests a pure
 * function of the tool set — independent of eager-connect timing, `tools/list` order,
 * `/tree` transcript restoration, mid-turn `setActiveTools` calls, and first-appearance
 * transcript replay — while leaving non-owned tools and provider-specific markers in place.
 */

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** True when two tool-name lists have the same length and the same entries in order. */
export function sameToolList(left: readonly string[], right: readonly string[]): boolean {
  if (left.length !== right.length) return false;
  return left.every((name, index) => name === right[index]);
}

/** Compare strings by Unicode code point, not by UTF-16 code unit. */
export function compareCodePoints(a: string, b: string): number {
  const left = Array.from(a, (ch) => ch.codePointAt(0) ?? 0);
  const right = Array.from(b, (ch) => ch.codePointAt(0) ?? 0);
  const shared = Math.min(left.length, right.length);
  for (let i = 0; i < shared; i++) {
    const diff = (left[i] ?? 0) - (right[i] ?? 0);
    if (diff !== 0) return diff;
  }
  return left.length - right.length;
}

/**
 * Sort the entries `isOwned` selects into name order inside the slots they already occupy, and
 * return `undefined` when the result is identical to `entries`.
 *
 * WHY: this bridge cannot move what it does not own — another extension's tools keep the position
 * they were given, and so does Pi's trailing Anthropic `__pi_deferred_placeholder__`, which Pi
 * requires last — while the bridge's own tools, whose insertion order depends on which server
 * connected first and on `tools/list` order, end up in one deterministic order (#278).
 */
export function orderOwnedEntries<T>(
  entries: readonly T[],
  nameOf: (entry: T) => string | undefined,
  isOwned: (name: string) => boolean,
): T[] | undefined {
  const owned: Array<{ slot: number; name: string; entry: T }> = [];
  entries.forEach((entry, slot) => {
    const name = nameOf(entry);
    if (name !== undefined && isOwned(name)) owned.push({ slot, name, entry });
  });
  if (owned.length < 2) return undefined;

  const slots = owned.map((candidate) => candidate.slot);
  owned.sort((left, right) => compareCodePoints(left.name, right.name));
  const ordered = [...entries];
  owned.forEach((candidate, index) => {
    const slot = slots[index];
    if (slot === undefined) return;
    ordered[slot] = candidate.entry;
  });
  const unchanged = ordered.every((entry, index) => entry === entries[index]);
  return unchanged ? undefined : ordered;
}

function nestedStringField(
  record: Record<string, unknown>,
  key: string,
  field: string,
): string | undefined {
  const nested = record[key];
  if (!isRecord(nested)) return undefined;
  const value = nested[field];
  return typeof value === "string" ? value : undefined;
}

/**
 * Name of a provider tool definition: `{ name }` (Anthropic, OpenAI/Azure/Codex Responses,
 * Gemini `functionDeclarations`, `pi-messages` `toolsAdded`), `{ function: { name } }`
 * (OpenAI Chat Completions, Mistral), or `{ toolSpec: { name } }` (AWS Bedrock Converse).
 */
function payloadToolName(definition: unknown): string | undefined {
  if (!isRecord(definition)) return undefined;
  const name = definition["name"];
  if (typeof name === "string") return name;
  return (
    nestedStringField(definition, "function", "name") ??
    nestedStringField(definition, "toolSpec", "name")
  );
}

/**
 * Keep a slot's `cache_control` breakpoint on that slot when another tool definition moves into
 * it: Pi's Anthropic and OpenAI-completions adapters attach `cache_control` to the last tool
 * slot before `before_provider_request` runs, so moving that object earlier would strand later
 * tools outside the cached prefix and diverge from a session that started in sorted order.
 */
function withSlotCacheControl(entry: unknown, slotEntry: unknown): unknown {
  const entryRecord = entry as Record<string, unknown>;
  const slotCache = (slotEntry as { cache_control?: unknown }).cache_control;
  if (entryRecord["cache_control"] === slotCache) return entry;
  if (slotCache === undefined) {
    const { cache_control: _dropped, ...rest } = entryRecord;
    return rest;
  }
  return { ...entryRecord, cache_control: slotCache };
}

/** Order one tool-like array in place of its owned slots, keeping slot `cache_control`. */
function orderListWithSlotCacheControl(
  entries: unknown,
  nameOf: (entry: unknown) => string | undefined,
  isOwned: (name: string) => boolean,
): unknown[] | undefined {
  if (!Array.isArray(entries) || entries.length === 0) return undefined;
  const ordered = orderOwnedEntries(entries, nameOf, isOwned);
  if (ordered === undefined) return undefined;
  return ordered.map((entry, index) =>
    entry === entries[index] ? entry : withSlotCacheControl(entry, entries[index]),
  );
}

/** Order one tool-definition array in place of its owned slots, keeping slot `cache_control`. */
function orderDefinitionList(
  definitions: unknown,
  isOwned: (name: string) => boolean,
): unknown[] | undefined {
  return orderListWithSlotCacheControl(definitions, payloadToolName, isOwned);
}

/** Order one Gemini `Tool` entry's `functionDeclarations` array when present. */
function orderGoogleToolGroup(
  group: unknown,
  isOwned: (name: string) => boolean,
): unknown {
  if (!isRecord(group)) return group;
  const ordered = orderDefinitionList(group["functionDeclarations"], isOwned);
  return ordered === undefined ? group : { ...group, functionDeclarations: ordered };
}

/** Order Gemini / Vertex `config.tools[].functionDeclarations` without mutating untouched groups. */
function orderGoogleConfigTools(
  config: unknown,
  isOwned: (name: string) => boolean,
): Record<string, unknown> | undefined {
  if (!isRecord(config) || !Array.isArray(config["tools"])) return undefined;
  const tools = config["tools"];
  const nextTools = tools.map((group) => orderGoogleToolGroup(group, isOwned));
  const changed = nextTools.some((group, index) => group !== tools[index]);
  return changed ? { ...config, tools: nextTools } : undefined;
}

/** Order Bedrock Converse `toolConfig.tools` (`{ toolSpec: { name } }`) when present. */
function orderBedrockToolConfig(
  toolConfig: unknown,
  isOwned: (name: string) => boolean,
): Record<string, unknown> | undefined {
  if (!isRecord(toolConfig)) return undefined;
  const ordered = orderDefinitionList(toolConfig["tools"], isOwned);
  return ordered === undefined ? undefined : { ...toolConfig, tools: ordered };
}

/** Order `toolsAdded` and `toolsRemoved` on one `pi-messages` `system` message. */
function orderSystemMessageTools(
  message: unknown,
  isOwned: (name: string) => boolean,
): unknown {
  if (!isRecord(message) || message["role"] !== "system") return message;
  const orderedAdded = orderDefinitionList(message["toolsAdded"], isOwned);
  const orderedRemoved = orderDefinitionList(message["toolsRemoved"], isOwned);
  if (orderedAdded === undefined && orderedRemoved === undefined) return message;
  return {
    ...message,
    ...(orderedAdded === undefined ? {} : { toolsAdded: orderedAdded }),
    ...(orderedRemoved === undefined ? {} : { toolsRemoved: orderedRemoved }),
  };
}

/**
 * Order `pi-messages` `context.messages[]` (`toolsAdded` / `toolsRemoved`) within each `system`
 * message without moving declarations across turns or mutating untouched messages.
 */
function orderPiMessagesContext(
  context: unknown,
  isOwned: (name: string) => boolean,
): Record<string, unknown> | undefined {
  if (!isRecord(context) || !Array.isArray(context["messages"])) return undefined;
  const messages = context["messages"];
  const nextMessages = messages.map((message) => orderSystemMessageTools(message, isOwned));
  const changed = nextMessages.some((message, index) => message !== messages[index]);
  return changed ? { ...context, messages: nextMessages } : undefined;
}

/** Name of an Anthropic `tool_addition` block (`{ type: "tool_addition", tool: { definition: { name } } }`). */
function anthropicToolAdditionName(block: unknown): string | undefined {
  if (!isRecord(block) || block["type"] !== "tool_addition") return undefined;
  const tool = block["tool"];
  return isRecord(tool) ? nestedStringField(tool, "definition", "name") : undefined;
}

/** Name of an Anthropic `tool_removal` block (`{ type: "tool_removal", tool: { name } }`). */
function anthropicToolRemovalName(block: unknown): string | undefined {
  if (!isRecord(block) || block["type"] !== "tool_removal") return undefined;
  return nestedStringField(block, "tool", "name");
}

/** Order Anthropic mid-conversation `tool_addition` and `tool_removal` content blocks in place. */
function orderAnthropicSystemContent(
  content: unknown,
  isOwned: (name: string) => boolean,
): unknown[] | undefined {
  const afterAdditions = orderListWithSlotCacheControl(content, anthropicToolAdditionName, isOwned);
  const afterRemovals = orderListWithSlotCacheControl(
    afterAdditions ?? content,
    anthropicToolRemovalName,
    isOwned,
  );
  return afterRemovals ?? afterAdditions;
}

/**
 * Order mid-conversation tool updates on one top-level `system` message:
 * `openai-completions` `message.tools` and `anthropic-messages` `message.content` blocks.
 */
function orderPayloadSystemMessage(
  message: unknown,
  isOwned: (name: string) => boolean,
): unknown {
  if (!isRecord(message) || message["role"] !== "system") return message;
  const orderedTools = orderDefinitionList(message["tools"], isOwned);
  const orderedContent = orderAnthropicSystemContent(message["content"], isOwned);
  if (orderedTools === undefined && orderedContent === undefined) return message;
  return {
    ...message,
    ...(orderedTools === undefined ? {} : { tools: orderedTools }),
    ...(orderedContent === undefined ? {} : { content: orderedContent }),
  };
}

/** Order top-level `messages[]` for OpenAI Chat Completions and Anthropic mid-conversation updates. */
function orderPayloadMessages(
  messages: unknown,
  isOwned: (name: string) => boolean,
): unknown[] | undefined {
  if (!Array.isArray(messages)) return undefined;
  const nextMessages = messages.map((message) => orderPayloadSystemMessage(message, isOwned));
  const changed = nextMessages.some((message, index) => message !== messages[index]);
  return changed ? nextMessages : undefined;
}

/** Return the name of every entry in `tools`, or `undefined` if any entry lacks a string name. */
function collectPayloadToolNames(tools: readonly unknown[]): string[] | undefined {
  const names: string[] = [];
  for (const tool of tools) {
    const name = payloadToolName(tool);
    if (name === undefined) return undefined;
    names.push(name);
  }
  return names;
}

/** True when `prev` is a `tool_search_call` paired to `outputCallId` with an object `arguments.query`. */
function isPairedToolSearchCall(
  prev: unknown,
  outputCallId: unknown,
): prev is Record<string, unknown> & { arguments: Record<string, unknown> & { query: string } } {
  if (typeof outputCallId !== "string" || !isRecord(prev)) return false;
  if (prev["type"] !== "tool_search_call" || prev["call_id"] !== outputCallId) return false;
  const args = prev["arguments"];
  return isRecord(args) && typeof args["query"] === "string";
}

/**
 * Update a paired preceding Responses `tool_search_call` whose `arguments.query` equals the
 * pre-sort space-joined tool names, keeping the shared `call_id` intact.
 *
 * WHY: `pi-ai` derives `call_id` from a private `shortHash` over an internal transcript index
 * (`system:${msgIndex}`) that is not recoverable from the Responses wire payload. Preserving
 * the shared `call_id` keeps pair validation and intra-session KV prefix caching intact across
 * turns and resumes without mutating already-ordered payloads (#346).
 */
function reorderPairedToolSearchCall(
  prev: unknown,
  outputCallId: unknown,
  preTools: readonly unknown[],
  postTools: readonly unknown[],
): unknown {
  if (!isPairedToolSearchCall(prev, outputCallId)) return prev;
  const preNames = collectPayloadToolNames(preTools);
  const postNames = collectPayloadToolNames(postTools);
  if (preNames === undefined || postNames === undefined) return prev;
  if (prev.arguments.query !== preNames.join(" ")) return prev;
  return { ...prev, arguments: { ...prev.arguments, query: postNames.join(" ") } };
}

interface OrderedResponsesToolItem {
  readonly item: Record<string, unknown>;
  readonly rawTools: readonly unknown[];
  readonly orderedTools: readonly unknown[];
  readonly isSearchOutput: boolean;
}

/** Order one Responses `additional_tools` or `tool_search_output` item when its owned tools move. */
function orderResponsesToolItem(
  item: unknown,
  isOwned: (name: string) => boolean,
): OrderedResponsesToolItem | undefined {
  if (!isRecord(item)) return undefined;
  const type = item["type"];
  if (type !== "additional_tools" && type !== "tool_search_output") return undefined;
  const rawTools = item["tools"];
  const orderedTools = orderDefinitionList(rawTools, isOwned);
  if (orderedTools === undefined || !Array.isArray(rawTools)) return undefined;
  return {
    item: { ...item, tools: orderedTools },
    rawTools,
    orderedTools,
    isSearchOutput: type === "tool_search_output",
  };
}

/** Order Responses `input[]` items (`additional_tools` and paired `tool_search_call`/`tool_search_output`). */
function orderResponsesInputItems(
  input: unknown,
  isOwned: (name: string) => boolean,
): unknown[] | undefined {
  if (!Array.isArray(input) || input.length === 0) return undefined;
  let nextInput: unknown[] | undefined;
  for (let i = 0; i < input.length; i++) {
    const updated = orderResponsesToolItem(input[i], isOwned);
    if (updated === undefined) continue;
    nextInput ??= [...input];
    nextInput[i] = updated.item;
    if (updated.isSearchOutput && i > 0) {
      nextInput[i - 1] = reorderPairedToolSearchCall(
        nextInput[i - 1],
        updated.item["call_id"],
        updated.rawTools,
        updated.orderedTools,
      );
    }
  }
  return nextInput;
}

/** Populate `updates` with any reordered nested or mid-conversation provider tool containers. */
function collectNestedPayloadUpdates(
  payload: Record<string, unknown>,
  isOwned: (name: string) => boolean,
  updates: Record<string, unknown>,
): void {
  const orderedToolConfig = orderBedrockToolConfig(payload["toolConfig"], isOwned);
  if (orderedToolConfig !== undefined) updates["toolConfig"] = orderedToolConfig;

  const orderedGoogleConfig = orderGoogleConfigTools(payload["config"], isOwned);
  if (orderedGoogleConfig !== undefined) updates["config"] = orderedGoogleConfig;

  const orderedContext = orderPiMessagesContext(payload["context"], isOwned);
  if (orderedContext !== undefined) updates["context"] = orderedContext;

  const orderedMessages = orderPayloadMessages(payload["messages"], isOwned);
  if (orderedMessages !== undefined) updates["messages"] = orderedMessages;

  const orderedInput = orderResponsesInputItems(payload["input"], isOwned);
  if (orderedInput !== undefined) updates["input"] = orderedInput;
}

/**
 * Order owned tool definitions in an outgoing provider payload across all 10 built-in Pi API
 * payload shapes — including top-level `tools`, Bedrock `toolConfig.tools`, Google/Vertex
 * `config.tools`, `pi-messages` `context.messages`, OpenAI/Anthropic mid-conversation `messages`,
 * and Responses `input` — returning `payload` untouched when no owned slots move.
 */
export function orderPayloadToolEntries(
  payload: unknown,
  isOwned: (name: string) => boolean,
): unknown {
  if (!isRecord(payload)) return payload;
  // WHY: OpenAI Completions, Anthropic, and Responses payloads carry top-level `tools` and
  // mid-conversation `messages` / `input` tool updates in the same request, so both passes
  // run independently and merge into a single shallow copy only when something moved (#346).
  const updates: Record<string, unknown> = {};
  const orderedTopLevel = orderDefinitionList(payload["tools"], isOwned);
  if (orderedTopLevel !== undefined) updates["tools"] = orderedTopLevel;
  collectNestedPayloadUpdates(payload, isOwned, updates);
  return Object.keys(updates).length === 0 ? payload : { ...payload, ...updates };
}
