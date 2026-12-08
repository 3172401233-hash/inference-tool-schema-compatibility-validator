import { test } from "node:test";
import assert from "node:assert/strict";
import { createTempRuntime } from "../src/testing.js";
import { ToolRuntime } from "../src/index.js";

test("executed result with failed conversation write stays recoverable and survives restart", async (t) => {
  const { dir, runtime, cleanup } = createTempRuntime();
  t.after(cleanup);

  runtime.conversations.injectToolResultWriteFaults(1);

  const report = await runtime.handleToolCall({
    conversationId: "conv-rec",
    callId: "call-rec-1",
    tool: "search",
    arguments: { query: "recover" },
  });

  assert.equal(report.outcome, "write_recoverable");
  assert.equal(report.callState, "result_write_failed");
  assert.equal(report.retry.decision, "recover_pending_write");
  assert.equal(report.retry.allowed, true);

  const callRecord = runtime.calls.get("call-rec-1");
  assert.ok(callRecord.execution.result, "executed result must be durably stored");
  assert.equal(callRecord.execution.result.query, "recover");
  assert.ok(callRecord.write.pendingMessage, "the exact pending tool message must be retained");
  assert.equal(callRecord.write.status, "failed");
  assert.equal(
    runtime.conversations
      .get("conv-rec")
      .messages.filter((message) => message.role === "tool").length,
    0,
  );
  assert.equal(runtime.calls.byState("result_write_failed").length, 1);

  const restartedRuntime = new ToolRuntime({ dataDir: dir, retryDelayMs: 0 });
  const recovery = await restartedRuntime.recoverPendingWrites();
  assert.deepEqual(recovery.recovered, ["call-rec-1"]);
  assert.deepEqual(recovery.stillPending, []);

  const recoveredCall = restartedRuntime.calls.get("call-rec-1");
  assert.equal(recoveredCall.state, "completed");
  assert.equal(recoveredCall.write.status, "written");

  const toolMessages = restartedRuntime.conversations
    .get("conv-rec")
    .messages.filter((message) => message.role === "tool" && message.toolCallId === "call-rec-1");
  assert.equal(toolMessages.length, 1);
  assert.equal(toolMessages[0].content.query, "recover");

  const secondRecoveryPass = await restartedRuntime.recoverPendingWrites();
  assert.deepEqual(secondRecoveryPass.recovered, []);
  assert.equal(
    restartedRuntime.conversations
      .get("conv-rec")
      .messages.filter((message) => message.role === "tool" && message.toolCallId === "call-rec-1")
      .length,
    1,
  );
});

test("transient executor errors are retried with bounded backoff and then succeed", async (t) => {
  const { runtime, cleanup } = createTempRuntime();
  t.after(cleanup);

  let attempts = 0;
  runtime.setExecutor("search", async () => {
    attempts += 1;
    if (attempts < 3) {
      const error = new Error(`transient tool failure ${attempts}`);
      error.code = "TOOL_TRANSIENT";
      throw error;
    }
    return { ok: true, mocked: true, query: "retry-ok", results: [] };
  });

  const report = await runtime.handleToolCall({
    conversationId: "conv-retry",
    callId: "call-retry-1",
    tool: "search",
    arguments: { query: "retry" },
  });

  assert.equal(report.outcome, "completed");
  assert.equal(attempts, 3);
  assert.equal(runtime.calls.get("call-retry-1").attempt, 3);
  assert.equal(
    runtime.calls.get("call-retry-1").retry.history.filter((entry) => entry.reason.includes("auto_retry"))
      .length,
    2,
  );
});

test("exhausted execution retries end in failed state and record an error tool message", async (t) => {
  const { runtime, cleanup } = createTempRuntime({ maxAttempts: 2 });
  t.after(cleanup);

  runtime.setExecutor("search", async () => {
    const error = new Error("permanent boom");
    error.code = "TOOL_PERMANENT";
    throw error;
  });

  const report = await runtime.handleToolCall({
    conversationId: "conv-exhaust",
    callId: "call-exhaust-1",
    tool: "search",
    arguments: { query: "boom" },
  });

  assert.equal(report.outcome, "failed");
  assert.equal(report.callState, "failed");
  assert.equal(report.error.code, "TOOL_PERMANENT");
  assert.equal(runtime.calls.get("call-exhaust-1").attempt, 2);
  const errorMessage = runtime.conversations
    .get("conv-exhaust")
    .messages.find((message) => message.role === "tool" && message.toolCallId === "call-exhaust-1");
  assert.ok(errorMessage, "bounded error result is written once after retries are exhausted");
  assert.equal(errorMessage.content.error.code, "TOOL_PERMANENT");
});
