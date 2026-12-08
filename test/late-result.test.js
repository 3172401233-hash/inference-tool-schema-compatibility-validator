import { test } from "node:test";
import assert from "node:assert/strict";
import { createTempRuntime, messagesForCall } from "../src/testing.js";

test("late-arriving result completes the call and duplicate delivery is idempotent", async (t) => {
  const { runtime, cleanup } = createTempRuntime();
  t.after(cleanup);

  const pendingReport = await runtime.handleToolCall({
    conversationId: "conv-late",
    callId: "call-late-1",
    tool: "long_task",
    arguments: { taskId: "job-9" },
  });

  assert.equal(pendingReport.outcome, "pending");
  assert.equal(pendingReport.callState, "executing");
  assert.equal(pendingReport.retry.decision, "await_late_result");

  let conversation = runtime.conversations.get("conv-late");
  assert.equal(conversation.messages.filter((message) => message.role === "tool").length, 0);
  assert.equal(messagesForCall(conversation, "call-late-1").length, 1, "only the assistant call exists");

  const replayWhilePending = await runtime.handleToolCall({
    conversationId: "conv-late",
    callId: "call-late-1",
    tool: "long_task",
    arguments: { taskId: "job-9" },
  });
  assert.equal(replayWhilePending.outcome, "pending");
  assert.equal(replayWhilePending.callState, "executing");

  const completedReport = await runtime.deliverResult("call-late-1", {
    ok: true,
    jobId: "job-9",
    status: "done",
    output: "42",
  });
  assert.equal(completedReport.outcome, "completed");
  assert.equal(completedReport.callState, "completed");

  conversation = runtime.conversations.get("conv-late");
  assert.equal(messagesForCall(conversation, "call-late-1").length, 2);
  const toolMessage = conversation.messages.find(
    (message) => message.role === "tool" && message.toolCallId === "call-late-1",
  );
  assert.equal(toolMessage.content.output, "42");

  const duplicateDelivery = await runtime.deliverResult("call-late-1", {
    ok: true,
    jobId: "job-9",
    status: "done",
    output: "DIFFERENT-LATE-COPY",
  });
  assert.equal(duplicateDelivery.outcome, "duplicate_replay");

  const toolMessages = runtime.conversations
    .get("conv-late")
    .messages.filter((message) => message.role === "tool" && message.toolCallId === "call-late-1");
  assert.equal(toolMessages.length, 1, "late duplicate result must not be appended twice");
  assert.equal(toolMessages[0].content.output, "42");

  const callRecord = runtime.calls.get("call-late-1");
  assert.equal(callRecord.state, "completed");
  assert.equal(callRecord.execution.result.output, "42");
});

test("late error result moves the call to execution_failed with a retry decision", async (t) => {
  const { runtime, cleanup } = createTempRuntime();
  t.after(cleanup);

  await runtime.handleToolCall({
    conversationId: "conv-late--err",
    callId: "call-late-err",
    tool: "long_task",
    arguments: { taskId: "job-bad" },
  });

  const report = await runtime.deliverResult("call-late-err", {
    ok: false,
    error: { code: "JOB_FAILED", message: "background job crashed" },
  });
  assert.equal(report.outcome, "failed");
  assert.equal(report.callState, "execution_failed");
  assert.equal(report.error.code, "JOB_FAILED");

  const retried = await runtime.retryCall("call-late-err");
  assert.equal(retried.outcome, "pending");
  assert.equal(runtime.calls.get("call-late-err").attempt, 2);
});
