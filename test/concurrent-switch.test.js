import { test } from "node:test";
import assert from "node:assert/strict";
import { createTempRuntime } from "../src/testing.js";
import { SEARCH_TOOL_V2, MOCK_EXECUTORS } from "../src/index.js";

test("rollback explicitly invalidates affected conversations and the gate survives a restart", async (t) => {
  const { dir, runtime, cleanup } = createTempRuntime();
  t.after(cleanup);

  runtime.createConversation({ id: "conv-gate", modelVersion: "model-old" });
  await runtime.handleToolCall({
    conversationId: "conv-gate",
    callId: "gate-v1",
    tool: "search",
    arguments: { query: "before" },
  });
  runtime.publishVersion("search", SEARCH_TOOL_V2, { activate: true });
  await runtime.handleToolCall({
    conversationId: "conv-gate",
    callId: "gate-v2",
    tool: "search",
    arguments: { query: "after upgrade" },
  });
  assert.equal(
    runtime.conversations.get("conv-gate").toolDefinitions.search.version,
    "2.0.0",
  );

  const rollback = await runtime.rollback("search", "1.0.0", { reason: "incident" });
  assert.deepEqual(rollback.rollback.invalidatedConversations, ["conv-gate"]);

  const open = runtime.conversations.openInvalidation("conv-gate", "search");
  assert.ok(open);
  assert.equal(open.pinnedVersion, "2.0.0");
  assert.equal(open.activeVersion, "1.0.0");
  assert.equal(open.status, "open");

  let executorCalls = 0;
  runtime.setExecutor("search", async (params) => {
    executorCalls += 1;
    return MOCK_EXECUTORS.search(params);
  });

  const blocked = await runtime.handleToolCall({
    conversationId: "conv-gate",
    callId: "gate-blocked",
    tool: "search",
    arguments: { query: "should not run" },
  });
  assert.equal(blocked.outcome, "blocked");
  assert.equal(blocked.error.code, "CONVERSATION_SCHEMA_INVALIDATED");
  assert.equal(executorCalls, 0, "invalidated conversation must never reach the executor");

  const { ToolRuntime } = await import("../src/index.js");
  const restarted = new ToolRuntime({ dataDir: dir, retryDelayMs: 0 });
  restarted.setExecutor("search", async (params) => {
    executorCalls += 1;
    return MOCK_EXECUTORS.search(params);
  });
  assert.ok(restarted.conversations.openInvalidation("conv-gate", "search"));
  const blockedAfterRestart = await restarted.handleToolCall({
    conversationId: "conv-gate",
    callId: "gate-blocked-restart",
    tool: "search",
    arguments: { query: "still blocked" },
  });
  assert.equal(blockedAfterRestart.error.code, "CONVERSATION_SCHEMA_INVALIDATED");

  const cleared = await restarted.applyClearRanges("conv-gate", blockedAfterRestart.clearRanges);
  assert.ok(cleared.resolvedInvalidations.length >= 1);
  assert.equal(restarted.conversations.openInvalidation("conv-gate", "search"), null);

  const clean = await restarted.handleToolCall({
    conversationId: "conv-gate",
    callId: "gate-clean",
    tool: "search",
    arguments: { query: `clean again ${Date.now()}` },
  });
  assert.equal(clean.outcome, "completed");
  assert.equal(clean.schema.resolvedVersion, "1.0.0");
  assert.equal(executorCalls, 1);
});

test("concurrent identical call ids execute the executor exactly once", async (t) => {
  const { runtime, cleanup } = createTempRuntime();
  t.after(cleanup);

  let executorCalls = 0;
  let releaseExecutor;
  const gate = new Promise((resolve) => {
    releaseExecutor = resolve;
  });
  runtime.setExecutor("search", async (params) => {
    executorCalls += 1;
    await gate;
    return MOCK_EXECUTORS.search(params);
  });

  const payload = {
    conversationId: "conv-race",
    callId: "race-same-id",
    tool: "search",
    arguments: { query: "race" },
  };
  const first = runtime.handleToolCall(payload);
  await Promise.resolve();
  const second = runtime.handleToolCall(payload);
  releaseExecutor();

  const [reportA, reportB] = await Promise.all([first, second]);
  assert.equal(
    executorCalls,
    1,
    "two concurrent submissions of one call id share a single execution",
  );
  assert.equal(reportA.callId, reportB.callId);
  assert.equal(runtime.inFlight.size, 0, "in-flight registry is cleaned up after settle");
  assert.equal(
    runtime.conversations
      .get("conv-race")
      .messages.filter((message) => message.role === "tool").length,
    1,
  );
});

test("concurrent model switches interleaved with rollback leave an explicit invalidation gate", async (t) => {
  const { runtime, cleanup } = createTempRuntime();
  t.after(cleanup);

  runtime.createConversation({ id: "conv-mix", modelVersion: "model-1" });
  const executorInvocations = [];
  runtime.setExecutor("search", async (params, context) => {
    executorInvocations.push({ callId: context.callId, epoch: runtime.registry.epoch });
    return MOCK_EXECUTORS.search(params);
  });

  await runtime.handleToolCall({
    conversationId: "conv-mix",
    callId: "mix-v1",
    tool: "search",
    arguments: { query: "v1 baseline" },
    modelVersion: "model-1",
  });
  runtime.publishVersion("search", SEARCH_TOOL_V2, { activate: true, reason: "concurrent_upgrade" });
  await runtime.handleToolCall({
    conversationId: "conv-mix",
    callId: "mix-v2",
    tool: "search",
    arguments: { query: "v2 baseline" },
    modelVersion: "model-2",
  });
  assert.equal(runtime.conversations.get("conv-mix").toolDefinitions.search.version, "2.0.0");

  const inFlightCall = await runtime.handleToolCall({
    conversationId: "conv-mix",
    callId: "mix-in-flight",
    tool: "search",
    arguments: { q: "v2 in flight" },
    modelVersion: "model-2",
  });
  assert.equal(inFlightCall.outcome, "completed");

  const queuedSwitches = [
    runtime.switchModel("conv-mix", "model-2"),
    runtime.switchModel("conv-mix", "model-3"),
  ];
  const rollback = runtime.rollback("search", "1.0.0", { reason: "concurrent_rollback" });
  const postRollback = runtime.handleToolCall({
    conversationId: "conv-mix",
    callId: "mix-post-rollback",
    tool: "search",
    arguments: { query: "v1 again" },
    modelVersion: "model-3",
  });
  const [, , rollbackResult, rollbackReport] = await Promise.all([
    ...queuedSwitches,
    rollback,
    postRollback,
  ]);
  const duplicateAfterBusy = runtime.handleToolCall({
    conversationId: "conv-mix",
    callId: "mix-in-flight",
    tool: "search",
    arguments: { q: "v2 in flight" },
    modelVersion: "model-3",
  });

  const duplicateReport = await duplicateAfterBusy;

  assert.equal(runtime.conversations.get("conv-mix").modelVersion, "model-3");
  assert.deepEqual(rollbackResult.rollback.invalidatedConversations, ["conv-mix"]);
  assert.equal(rollbackReport.outcome, "blocked");
  assert.equal(rollbackReport.error.code, "CONVERSATION_SCHEMA_INVALIDATED");
  assert.equal(duplicateReport.callId, "mix-in-flight");
  assert.ok(rollbackReport.latency.withinBudget);

  const executedCallIds = executorInvocations.map((item) => item.callId);
  assert.deepEqual(executedCallIds, ["mix-v1", "mix-v2", "mix-in-flight"]);
  assert.equal(
    new Set(executedCallIds).size,
    executedCallIds.length,
    "each call id reaches the executor at most once under concurrent submissions",
  );
  assert.equal(runtime.inFlight.size, 0);
});

test("epoch fence refuses execution when the registry moves after validation", async (t) => {
  const { runtime, cleanup } = createTempRuntime();
  t.after(cleanup);

  runtime.createConversation({ id: "conv-fence", modelVersion: "model-1" });
  let executorCalls = 0;
  runtime.setExecutor("search", async (params) => {
    executorCalls += 1;
    return MOCK_EXECUTORS.search(params);
  });

  const report = await runtime.handleToolCall({
    conversationId: "conv-fence",
    callId: "fence-valid",
    tool: "search",
    arguments: { query: "valid baseline" },
  });
  assert.equal(report.outcome, "completed");

  const call = runtime.calls.get("fence-valid");
  const conversation = runtime.conversations.get("conv-fence");
  const active = runtime.registry.getActive("search");
  call.state = "validated";
  call.route.registryEpochAtValidation = runtime.registry.epoch - 1;

  const blocked = runtime.executionFence(call, conversation, active);
  assert.ok(blocked);
  assert.equal(blocked.outcome, "blocked");
  assert.equal(blocked.error.code, "SCHEMA_CHANGED_AFTER_VALIDATION");
  assert.equal(executorCalls, 1, "the fence must prevent a second executor invocation");
  assert.equal(runtime.calls.get("fence-valid").state, "schema_blocked");

  const gatedCall = runtime.calls.get("fence-valid");
  gatedCall.state = "validated";
  gatedCall.route.registryEpochAtValidation = runtime.registry.epoch;
  call.state = "validated";
  await runtime.conversations.invalidateSchema("conv-fence", {
    tool: "search",
    pinnedVersion: "2.0.0",
    activeVersion: "1.0.0",
    epoch: runtime.registry.epoch,
    reason: "test_gate",
  });
  const invalidated = runtime.executionFence(gatedCall, conversation, active);
  assert.equal(invalidated.error.code, "CONVERSATION_SCHEMA_INVALIDATED");
  assert.equal(executorCalls, 1);

  await runtime.conversations.resolveInvalidations("conv-fence", "search");
  gatedCall.state = "validated";
  const passed = runtime.executionFence(gatedCall, conversation, active);
  assert.equal(passed, null, "fence passes when epoch, schema and conversation all match");
});
