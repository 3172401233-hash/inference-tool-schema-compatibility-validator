import { test } from "node:test";
import assert from "node:assert/strict";
import { createTempRuntime } from "../src/testing.js";
import { ToolRuntime, MOCK_EXECUTORS } from "../src/index.js";

test("duplicate tool call id executes once and replays the persisted result across restart", async (t) => {
  const { dir, runtime, cleanup } = createTempRuntime();
  t.after(cleanup);

  let executorCalls = 0;
  runtime.setExecutor("search", async (params) => {
    executorCalls += 1;
    return MOCK_EXECUTORS.search(params);
  });

  const argumentsPayload = { query: "dup" };
  const first = await runtime.handleToolCall({
    conversationId: "conv-dup",
    callId: "call-dup-1",
    tool: "search",
    arguments: argumentsPayload,
  });
  assert.equal(first.outcome, "completed");
  assert.equal(executorCalls, 1);

  const duplicate = await runtime.handleToolCall({
    conversationId: "conv-dup",
    callId: "call-dup-1",
    tool: "search",
    arguments: argumentsPayload,
  });
  assert.equal(duplicate.outcome, "duplicate_replay");
  assert.equal(duplicate.callState, "completed");
  assert.equal(executorCalls, 1, "same callId must never invoke the executor twice");
  assert.equal(duplicate.retry.decision, "idempotent_replay");
  assert.ok(
    duplicate.reusableResults.some(
      (item) => item.reusable === true && item.reason.includes("duplicate_tool_call_id"),
    ),
  );

  const toolMessages = runtime.conversations
    .get("conv-dup")
    .messages.filter((message) => message.role === "tool" && message.toolCallId === "call-dup-1");
  assert.equal(toolMessages.length, 1);

  const restartedRuntime = new ToolRuntime({ dataDir: dir, retryDelayMs: 0 });
  const afterRestart = await restartedRuntime.handleToolCall({
    conversationId: "conv-dup",
    callId: "call-dup-1",
    tool: "search",
    arguments: argumentsPayload,
  });
  assert.equal(afterRestart.outcome, "duplicate_replay");
  assert.equal(executorCalls, 1);
  assert.equal(
    restartedRuntime.conversations
      .get("conv-dup")
      .messages.filter((message) => message.role === "tool" && message.toolCallId === "call-dup-1")
      .length,
    1,
  );
});

test("different call id with identical normalized parameters safely reuses the result cache", async (t) => {
  const { runtime, cleanup } = createTempRuntime();
  t.after(cleanup);

  let executorCalls = 0;
  runtime.setExecutor("search", async (params) => {
    executorCalls += 1;
    return MOCK_EXECUTORS.search(params);
  });

  const first = await runtime.handleToolCall({
    conversationId: "conv-cache",
    callId: "call-cache-a",
    tool: "search",
    arguments: { query: "cacheme" },
  });
  assert.equal(first.outcome, "completed");
  assert.equal(executorCalls, 1);

  const second = await runtime.handleToolCall({
    conversationId: "conv-cache",
    callId: "call-cache-b",
    tool: "search",
    arguments: { query: "cacheme" },
  });
  assert.equal(second.outcome, "cache_reuse");
  assert.equal(executorCalls, 1, "identical normalized params must reuse the cached result");
  assert.ok(
    second.reusableResults.some(
      (item) => item.reusable === true && item.callId === "call-cache-a",
    ),
  );

  const secondToolMessage = runtime.conversations
    .get("conv-cache")
    .messages.find((message) => message.role === "tool" && message.toolCallId === "call-cache-b");
  assert.equal(secondToolMessage.content.query, "cacheme");
  assert.equal(secondToolMessage.resultCacheKey, first.resultRef.cacheKey);
});
