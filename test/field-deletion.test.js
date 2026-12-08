import { test } from "node:test";
import assert from "node:assert/strict";
import { createTempRuntime } from "../src/testing.js";
import { SEARCH_TOOL_V1, SEARCH_TOOL_V2 } from "../src/index.js";

test("deleted field with reject policy blocks migration and never writes a failure into context", async (t) => {
  const { runtime, cleanup } = createTempRuntime();
  t.after(cleanup);

  runtime.publishVersion("search", SEARCH_TOOL_V2, { activate: true });
  runtime.createConversation({ id: "conv-del", modelVersion: "model-new-2" });

  const conversation = runtime.conversations.get("conv-del");
  conversation.toolDefinitions.search = {
    version: "1.0.0",
    schemaHash: "legacy-hash",
    schema: SEARCH_TOOL_V1.schema,
  };
  conversation.parameterCache["call-old-cache"] = {
    tool: "search",
    rawArguments: { query: "delta", verbose: true },
    schemaVersion: "1.0.0",
  };
  runtime.conversations.save(conversation);

  const report = await runtime.handleToolCall({
    conversationId: "conv-del",
    callId: "call-del-1",
    tool: "search",
    arguments: { query: "delta", verbose: true },
  });

  assert.equal(report.outcome, "blocked");
  assert.equal(report.callState, "validation_failed");
  assert.equal(report.error.code, "DELETED_FIELD");
  assert.match(report.error.message, /verbose/);
  assert.equal(report.schema.activeVersion, "2.0.0");
  assert.equal(report.schema.resolvedVersion, "2.0.0");

  assert.equal(runtime.conversations.get("conv-del").messages.length, 0);
  const callRecord = runtime.calls.get("call-del-1");
  assert.equal(callRecord.state, "validation_failed");
  assert.ok(callRecord.validation.errors.some((error) => error.code === "DELETED_FIELD"));

  assert.ok(
    report.clearRanges.some(
      (range) => range.kind === "state_section" && range.path === "toolDefinitions.search",
    ),
  );
  assert.ok(
    report.clearRanges.some(
      (range) => range.kind === "state_section" && range.path === "parameterCache.call-old-cache",
    ),
  );
  assert.equal(report.retry.decision, "resend_with_corrected_parameters");
  assert.equal(report.retry.allowed, true);

  const retryReport = await runtime.retryCall("call-del-1", {
    arguments: { query: "delta" },
  });
  assert.equal(retryReport.outcome, "completed");
  assert.equal(retryReport.attempt, 2);
  assert.ok(
    retryReport.schema.migration.events.some(
      (event) => event.type === "rename" && event.from === "query" && event.to === "q",
    ),
  );
  const messages = runtime.conversations.get("conv-del").messages;
  assert.equal(
    messages.filter((message) => message.toolCallId === "call-del-1").length,
    1,
    "exactly one tool result for the retried call",
  );
  assert.ok(
    messages.some(
      (message) =>
        message.role === "assistant" &&
        message.toolCalls?.some((toolCall) => toolCall.id === "call-del-1"),
    ),
  );
});

test("direct v2 call emitting a removed field is classified as DELETED_FIELD", async (t) => {
  const { runtime, cleanup } = createTempRuntime();
  t.after(cleanup);
  runtime.publishVersion("search", SEARCH_TOOL_V2, { activate: true });

  const report = await runtime.handleToolCall({
    conversationId: "conv-direct",
    callId: "call-del-direct",
    tool: "search",
    arguments: { q: "x", verbose: true },
  });

  assert.equal(report.outcome, "blocked");
  assert.equal(report.error.code, "DELETED_FIELD");
  assert.equal(report.retry.decision, "resend_with_corrected_parameters");
  assert.equal(runtime.calls.get("call-del-direct").state, "validation_failed");
});

test("explicit drop policy removes a deleted field and records the migration event", async (t) => {
  const { runtime, cleanup } = createTempRuntime();
  t.after(cleanup);
  runtime.publishVersion("search", SEARCH_TOOL_V2, { activate: true });
  runtime.createConversation({ id: "conv-drop" });
  runtime.conversations.save(
    (() => {
      const conversation = runtime.conversations.get("conv-drop");
      conversation.toolDefinitions.search = { version: "1.0.0", schemaHash: "old" };
      return conversation;
    })(),
  );

  const report = await runtime.handleToolCall({
    conversationId: "conv-drop",
    callId: "call-drop-1",
    tool: "search",
    arguments: { query: "echo", limit: 3 },
  });

  assert.equal(report.outcome, "completed");
  assert.equal(report.schema.resolvedVersion, "2.0.0");
  assert.ok(
    report.schema.migration.events.some(
      (event) => event.type === "delete_drop" && event.field === "limit",
    ),
  );
  const toolMessage = runtime.conversations
    .get("conv-drop")
    .messages.find((message) => message.role === "tool" && message.toolCallId === "call-drop-1");
  assert.equal(toolMessage.content.query, "echo");
  assert.equal(toolMessage.content.pageSize, 5, "dropped limit must not influence the v2 result");
});
