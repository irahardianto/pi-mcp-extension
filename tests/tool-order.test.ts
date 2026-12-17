import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { orderPayloadToolEntries } from "../src/tool-order.js";

const isOwned = (name: string): boolean => name.startsWith("mcp_");

describe("orderPayloadToolEntries — mid-conversation provider channels (#346)", () => {
  it("sorts openai-completions mid-conversation messages[].tools alongside top-level tools", () => {
    const foreignTop = { type: "function", function: { name: "read", parameters: { type: "object" } } };
    const foreignMid = { type: "function", function: { name: "bash", parameters: { type: "object" } } };
    const systemText = { role: "system", content: "You are a helpful assistant." };
    const userMsg = { role: "user", content: "hi" };
    const orderedMidMsg = {
      role: "system",
      tools: [
        { type: "function", function: { name: "mcp_db_a", parameters: { type: "object" } } },
        { type: "function", function: { name: "mcp_db_b", parameters: { type: "object" } } },
      ],
    };
    const nonSystemWithTools = {
      role: "assistant",
      tools: [
        { type: "function", function: { name: "mcp_db_z", parameters: { type: "object" } } },
        { type: "function", function: { name: "mcp_db_a", parameters: { type: "object" } } },
      ],
    };
    const cache = { type: "ephemeral" };

    interface OpenAiToolEntry {
      type: string;
      function: { name: string; parameters: { type: string } };
      cache_control?: { type: string };
    }
    const midMsg: { role: string; tools: OpenAiToolEntry[] } = {
      role: "system",
      tools: [
        { type: "function", function: { name: "mcp_mid_z", parameters: { type: "object" } } },
        foreignMid,
        {
          type: "function",
          function: { name: "mcp_mid_a", parameters: { type: "object" } },
          cache_control: cache,
        },
      ],
    };

    const payload = {
      model: "kimi-k2.5",
      tools: [
        { type: "function", function: { name: "mcp_top_z", parameters: { type: "object" } } },
        foreignTop,
        { type: "function", function: { name: "mcp_top_a", parameters: { type: "object" } }, cache_control: cache },
      ],
      messages: [systemText, userMsg, midMsg, orderedMidMsg, nonSystemWithTools],
    };

    const ordered = orderPayloadToolEntries(payload, isOwned) as {
      tools: OpenAiToolEntry[];
      messages: unknown[];
    };
    assert.notEqual(ordered, payload);
    assert.deepEqual(
      ordered.tools.map((t) => t.function.name),
      ["mcp_top_a", "read", "mcp_top_z"],
    );
    assert.equal(ordered.tools[0]?.cache_control, undefined);
    assert.equal(ordered.tools[2]?.cache_control, cache);

    const orderedMid = ordered.messages[2] as { role: string; tools: OpenAiToolEntry[] };
    assert.deepEqual(
      orderedMid.tools.map((t) => t.function.name),
      ["mcp_mid_a", "bash", "mcp_mid_z"],
    );
    assert.equal(orderedMid.tools[0]?.cache_control, undefined);
    assert.equal(orderedMid.tools[1], foreignMid);
    assert.equal(orderedMid.tools[2]?.cache_control, cache);

    assert.equal(ordered.messages[0], systemText);
    assert.equal(ordered.messages[1], userMsg);
    assert.equal(ordered.messages[3], orderedMidMsg);
    assert.equal(ordered.messages[4], nonSystemWithTools);

    // Caller's input was not mutated, and re-running on ordered returns the same reference.
    assert.equal(midMsg.tools[0]?.function.name, "mcp_mid_z");
    assert.equal(orderPayloadToolEntries(ordered, isOwned), ordered);
  });

  it("sorts anthropic-messages tool_addition and tool_removal blocks with outer cache_control pinned to slot", () => {
    const cache = { type: "ephemeral" };
    const topPlaceholder = { name: "__pi_deferred_placeholder__", input_schema: { type: "object" } };
    const textBlock = { type: "text", text: "Tool update" };
    const foreignAddition = {
      type: "tool_addition",
      tool: { type: "tool_definition", definition: { name: "read", input_schema: { type: "object" } } },
    };
    const foreignRemoval = {
      type: "tool_removal",
      tool: { type: "tool_reference", name: "bash" },
    };
    const userMsg = { role: "user", content: "continue" };
    const stringSystemMsg = { role: "system", content: "plain system text" };
    const malformedSystemMsg = {
      role: "system",
      content: [
        { type: "tool_addition", tool: "not-an-object" },
        { type: "tool_addition", tool: { type: "tool_definition", definition: { name: 123 } } },
        { type: "tool_removal", tool: null },
      ],
    };

    const payload = {
      model: "claude-sonnet-4-6",
      tools: [
        { name: "mcp_top_z", input_schema: { type: "object" } },
        { name: "mcp_top_a", input_schema: { type: "object" }, cache_control: cache },
        topPlaceholder,
      ],
      messages: [
        userMsg,
        stringSystemMsg,
        malformedSystemMsg,
        {
          role: "system",
          content: [
            textBlock,
            { type: "tool_removal", tool: { type: "tool_reference", name: "mcp_old_z" } },
            foreignRemoval,
            { type: "tool_removal", tool: { type: "tool_reference", name: "mcp_old_a" } },
            {
              type: "tool_addition",
              tool: { type: "tool_definition", definition: { name: "mcp_def_z", input_schema: { type: "object" } } },
            },
            foreignAddition,
            {
              type: "tool_addition",
              tool: { type: "tool_definition", definition: { name: "mcp_def_a", input_schema: { type: "object" } } },
              cache_control: cache,
            },
          ],
        },
      ],
    };

    const ordered = orderPayloadToolEntries(payload, isOwned) as {
      tools: Array<{ name: string; cache_control?: unknown }>;
      messages: Array<{
        role: string;
        content: unknown;
      }>;
    };

    assert.deepEqual(
      ordered.tools.map((t) => t.name),
      ["mcp_top_a", "mcp_top_z", "__pi_deferred_placeholder__"],
    );
    assert.equal(ordered.tools[0]?.cache_control, undefined);
    assert.equal(ordered.tools[1]?.cache_control, cache);
    assert.equal(ordered.tools[2], topPlaceholder);

    const blocks = ordered.messages[3]?.content as Array<{
      type: string;
      tool?: { name?: string; definition?: { name?: string } };
      cache_control?: unknown;
    }>;
    assert.equal(blocks[0], textBlock);
    assert.deepEqual(
      blocks.slice(1, 4).map((b) => [b.type, b.tool?.name]),
      [
        ["tool_removal", "mcp_old_a"],
        ["tool_removal", "bash"],
        ["tool_removal", "mcp_old_z"],
      ],
    );
    assert.equal(blocks[2], foreignRemoval);
    assert.deepEqual(
      blocks.slice(4).map((b) => [b.type, b.tool?.definition?.name, b.cache_control]),
      [
        ["tool_addition", "mcp_def_a", undefined],
        ["tool_addition", "read", undefined],
        ["tool_addition", "mcp_def_z", cache],
      ],
    );
    assert.equal(blocks[5], foreignAddition);

    assert.equal(ordered.messages[0], userMsg);
    assert.equal(ordered.messages[1], stringSystemMsg);
    assert.equal(ordered.messages[2], malformedSystemMsg);
    assert.equal(orderPayloadToolEntries(ordered, isOwned), ordered);
  });

  it("preserves outer cache_control on a trailing anthropic tool_removal block when only removals reorder", () => {
    const cache = { type: "ephemeral" };
    const payload = {
      model: "claude-sonnet-4-6",
      tools: [{ name: "mcp_top_a", input_schema: { type: "object" } }],
      messages: [
        {
          role: "system",
          content: [
            { type: "tool_removal", tool: { type: "tool_reference", name: "mcp_rem_z" } },
            { type: "tool_removal", tool: { type: "tool_reference", name: "mcp_rem_a" }, cache_control: cache },
          ],
        },
      ],
    };

    const ordered = orderPayloadToolEntries(payload, isOwned) as typeof payload;
    assert.equal(ordered.tools, payload.tools, "Already-ordered top-level tools keep their reference");
    const content = ordered.messages[0]?.content ?? [];
    assert.deepEqual(
      content.map((b) => [b.tool.name, b.cache_control]),
      [
        ["mcp_rem_a", undefined],
        ["mcp_rem_z", cache],
      ],
    );
    assert.equal(orderPayloadToolEntries(ordered, isOwned), ordered);
  });

  it("sorts openai-responses additional_tools alongside unsorted top-level tools", () => {
    const foreignFn = { type: "function", name: "read", parameters: { type: "object" } };
    const userItem = { role: "user", content: [{ type: "input_text", text: "go" }] };
    const orderedAdd = {
      type: "additional_tools",
      role: "developer",
      tools: [
        { type: "function", name: "mcp_ok_a", parameters: { type: "object" } },
        { type: "function", name: "mcp_ok_z", parameters: { type: "object" } },
      ],
    };

    const payload = {
      model: "gpt-5.4",
      tools: [
        { type: "function", name: "mcp_top_z", parameters: { type: "object" } },
        { type: "function", name: "mcp_top_a", parameters: { type: "object" } },
      ],
      input: [
        userItem,
        {
          type: "additional_tools",
          role: "developer",
          tools: [
            { type: "custom", name: "mcp_def_z", format: { type: "grammar" } },
            foreignFn,
            { type: "function", name: "mcp_def_a", parameters: { type: "object" } },
          ],
        },
        orderedAdd,
      ],
    };

    const ordered = orderPayloadToolEntries(payload, isOwned) as typeof payload;
    assert.deepEqual(
      ordered.tools.map((t) => t.name),
      ["mcp_top_a", "mcp_top_z"],
    );
    const addedItem = ordered.input[1] as { tools: Array<{ name: string }> };
    assert.deepEqual(
      addedItem.tools.map((t) => t.name),
      ["mcp_def_a", "read", "mcp_def_z"],
    );
    assert.equal(addedItem.tools[1], foreignFn);
    assert.equal(ordered.input[0], userItem);
    assert.equal(ordered.input[2], orderedAdd);
    assert.equal(orderPayloadToolEntries(ordered, isOwned), ordered);
  });

  it("sorts openai-responses tool_search_output and updates paired tool_search_call query while preserving call_id", () => {
    const callId = "pi_tool_load_deadbeef";
    const foreignTool = { type: "function", name: "read", defer_loading: true };
    const originalCall = {
      type: "tool_search_call",
      call_id: callId,
      execution: "client",
      status: "completed",
      arguments: { query: "mcp_def_z read mcp_def_a", limit: 3 },
    };
    const originalOutput = {
      type: "tool_search_output",
      call_id: callId,
      execution: "client",
      status: "completed",
      tools: [
        { type: "function", name: "mcp_def_z", defer_loading: true },
        foreignTool,
        { type: "function", name: "mcp_def_a", defer_loading: true },
      ],
    };

    const payload = {
      model: "gpt-5.4",
      tools: [
        { type: "function", name: "mcp_top_z" },
        { type: "function", name: "mcp_top_a" },
      ],
      input: [originalCall, originalOutput],
    };

    const ordered = orderPayloadToolEntries(payload, isOwned) as {
      tools: Array<{ name: string }>;
      input: [typeof originalCall, typeof originalOutput];
    };

    assert.deepEqual(
      ordered.tools.map((t) => t.name),
      ["mcp_top_a", "mcp_top_z"],
    );
    assert.equal(ordered.input[0].call_id, callId, "Shared call_id is preserved on tool_search_call");
    assert.equal(ordered.input[1].call_id, callId, "Shared call_id is preserved on tool_search_output");
    assert.deepEqual(ordered.input[0].arguments, {
      query: "mcp_def_a read mcp_def_z",
      limit: 3,
    });
    assert.deepEqual(
      ordered.input[1].tools.map((t) => t.name),
      ["mcp_def_a", "read", "mcp_def_z"],
    );
    assert.equal(ordered.input[1].tools[1], foreignTool);

    // Caller objects were not mutated, and re-running is a referential no-op.
    assert.equal(originalCall.arguments.query, "mcp_def_z read mcp_def_a");
    assert.equal(originalOutput.tools[0]?.name, "mcp_def_z");
    assert.equal(orderPayloadToolEntries(ordered, isOwned), ordered);
  });

  it("sorts tool_search_output without rewriting preceding item when unpaired or query does not match pre-sort names", () => {
    const customQueryCall = {
      type: "tool_search_call",
      call_id: "call_custom",
      execution: "server",
      status: "completed",
      arguments: { query: "database query tools", limit: 5 },
    };
    const mismatchedIdCall = {
      type: "tool_search_call",
      call_id: "call_other",
      execution: "client",
      status: "completed",
      arguments: { query: "mcp_b mcp_a", limit: 2 },
    };
    const nonObjectArgsCall = {
      type: "tool_search_call",
      call_id: "call_str_args",
      execution: "client",
      status: "completed",
      arguments: "mcp_b mcp_a",
    };
    const unnamedPrevCall = {
      type: "tool_search_call",
      call_id: "call_unnamed",
      execution: "client",
      status: "completed",
      arguments: { query: "mcp_b mcp_a", limit: 3 },
    };
    const nonCallPrev = { role: "user", content: "hello" };

    const payload = {
      model: "gpt-5.4",
      input: [
        // Index 0: no preceding item
        {
          type: "tool_search_output",
          call_id: "call_leading",
          tools: [{ name: "mcp_z" }, { name: "mcp_a" }],
        },
        customQueryCall,
        {
          type: "tool_search_output",
          call_id: "call_custom",
          tools: [{ name: "mcp_z" }, { name: "mcp_a" }],
        },
        mismatchedIdCall,
        {
          type: "tool_search_output",
          call_id: "call_expected",
          tools: [{ name: "mcp_b" }, { name: "mcp_a" }],
        },
        nonObjectArgsCall,
        {
          type: "tool_search_output",
          call_id: "call_str_args",
          tools: [{ name: "mcp_b" }, { name: "mcp_a" }],
        },
        unnamedPrevCall,
        {
          type: "tool_search_output",
          call_id: "call_unnamed",
          tools: [{ name: "mcp_b" }, { type: "unnamed_entry" }, { name: "mcp_a" }],
        },
        nonCallPrev,
        {
          type: "tool_search_output",
          call_id: "call_after_user",
          tools: [{ name: "mcp_b" }, { name: "mcp_a" }],
        },
      ],
    };

    const ordered = orderPayloadToolEntries(payload, isOwned) as { input: unknown[] };
    assert.equal(ordered.input[1], customQueryCall, "Natural-language search query is untouched");
    assert.equal(ordered.input[3], mismatchedIdCall, "Mismatched call_id is untouched");
    assert.equal(ordered.input[5], nonObjectArgsCall, "Non-object arguments is untouched");
    assert.equal(ordered.input[7], unnamedPrevCall, "Output with unnamed tool entry leaves call query untouched");
    assert.equal(ordered.input[9], nonCallPrev, "Non-tool_search_call predecessor is untouched");

    // Every tool_search_output's tools array was still sorted.
    const outputIndices = [0, 2, 4, 6, 8, 10];
    for (const idx of outputIndices) {
      const item = ordered.input[idx] as { tools: Array<{ name?: string }> };
      const ownedNames = item.tools.map((t) => t.name).filter((n): n is string => n !== undefined && isOwned(n));
      assert.deepEqual(ownedNames, [...ownedNames].sort());
    }
    assert.equal(orderPayloadToolEntries(ordered, isOwned), ordered);
  });

  it("sorts pi-messages context.messages[].toolsRemoved alongside toolsAdded", () => {
    const payload = {
      model: "claude-sonnet-4-6",
      context: {
        messages: [
          {
            role: "system",
            content: "",
            toolsAdded: [{ name: "mcp_add_z" }, { name: "mcp_add_a" }],
            toolsRemoved: [{ name: "mcp_rem_z" }, { name: "read" }, { name: "mcp_rem_a" }],
          },
        ],
      },
    };

    const ordered = orderPayloadToolEntries(payload, isOwned) as typeof payload;
    assert.deepEqual(
      ordered.context.messages[0]?.toolsAdded.map((t) => t.name),
      ["mcp_add_a", "mcp_add_z"],
    );
    assert.deepEqual(
      ordered.context.messages[0]?.toolsRemoved.map((t) => t.name),
      ["mcp_rem_a", "read", "mcp_rem_z"],
    );
    assert.equal(orderPayloadToolEntries(ordered, isOwned), ordered);
  });

  it("preserves unchanged sibling references when only top-level or only nested tools reorder", () => {
    const alreadyOrderedMessages = [
      {
        role: "system",
        tools: [
          { type: "function", function: { name: "mcp_a" } },
          { type: "function", function: { name: "mcp_z" } },
        ],
      },
    ];
    const topOnly = {
      tools: [
        { type: "function", function: { name: "mcp_z" } },
        { type: "function", function: { name: "mcp_a" } },
      ],
      messages: alreadyOrderedMessages,
    };
    const orderedTopOnly = orderPayloadToolEntries(topOnly, isOwned) as typeof topOnly;
    assert.equal(orderedTopOnly.messages, alreadyOrderedMessages);

    const alreadyOrderedTools = [{ type: "function", name: "mcp_a" }, { type: "function", name: "mcp_z" }];
    const nestedOnly = {
      tools: alreadyOrderedTools,
      input: [
        {
          type: "additional_tools",
          tools: [{ type: "function", name: "mcp_z" }, { type: "function", name: "mcp_a" }],
        },
      ],
    };
    const orderedNestedOnly = orderPayloadToolEntries(nestedOnly, isOwned) as typeof nestedOnly;
    assert.equal(orderedNestedOnly.tools, alreadyOrderedTools);
  });

  it("returns payloads untouched on empty or non-record messages and input entries", () => {
    const empty = { messages: [], input: [] };
    assert.equal(orderPayloadToolEntries(empty, isOwned), empty);

    const malformed = {
      messages: [null, "text", { role: "system", content: [null, { type: "text", text: "ok" }] }],
      input: [
        null,
        "text",
        { type: "message", role: "user" },
        { type: "additional_tools", tools: "not-an-array" },
        { type: "tool_search_output", call_id: 42, tools: [{ name: "mcp_a" }] },
      ],
    };
    assert.equal(orderPayloadToolEntries(malformed, isOwned), malformed);

    // Missing/non-string call_id on an unsorted tool_search_output still sorts tools without touching prev.
    const prevCall = {
      type: "tool_search_call",
      call_id: "call_1",
      arguments: { query: "mcp_z mcp_a", limit: 2 },
    };
    const noCallId = {
      input: [
        prevCall,
        { type: "tool_search_output", call_id: 123, tools: [{ name: "mcp_z" }, { name: "mcp_a" }] },
      ],
    };
    const orderedNoCallId = orderPayloadToolEntries(noCallId, isOwned) as {
      input: [unknown, { tools: Array<{ name: string }> }];
    };
    assert.equal(orderedNoCallId.input[0], prevCall);
    assert.deepEqual(
      orderedNoCallId.input[1].tools.map((t) => t.name),
      ["mcp_a", "mcp_z"],
    );
  });
});
