import { test } from "node:test";
import assert from "node:assert/strict";
import { createTempRuntime, messagesForCall } from "../src/testing.js";
import { SEARCH_TOOL_V2, MOCK_EXECUTORS } from "../src/index.js";

test("schema rollback invalidates v2 caches and reports schema, reuse and clear ranges", async (t) => {
  const { dir, runtime, cleanup } = createTempRuntime();
  t.after(cleanup);

  const executorCalls = [];
  runtime.setExecutor("search", async (params) => {
    executorCalls.push(params);
    return MOCK_EXECUTORS.search(params);
  });

  runtime.createConversation({ id: "conv-rb", modelVersion: "model-old-1" });

  const r1 = await runtime.handleToolCall({
    conversationId: "conv-rb",
    callId: "call-v1-1",
    tool: "search",
    arguments: { query: "alpha", limit: 2 },
    modelVersion: "model-old-1",
  });
  assert.equal(r1.outcome, "completed");
  assert.equal(r1.schema.resolvedVersion, "1.0.0");
  assert.equal(executorCalls.length, 1);

  runtime.publishVersion("search", SEARCH_TOOL_V2, { activate: true, reason: "upgrade_test" });
  assert.equal(runtime.registry.getActive("search").version, "2.0.0");

  const r2 = await runtime.handleToolCall({
    conversationId: "conv-rb",
    callId: "call-v2-1",
    tool: "search",
    arguments: { query: "alpha", limit: 2 },
  });
  assert.equal(r2.outcome, "completed");
  assert.equal(r2.schema.resolvedVersion, "2.0.0");
  assert.ok(
    r2.schema.migration.events.some(
      (event) => event.type === "rename" && event.from === "query" && event.to === "q",
    ),
  );
  assert.ok(
    r2.schema.migration.events.some(
      (event) => event.type === "delete_drop" && event.field === "limit",
    ),
  );
  assert.equal(executorCalls.length, 2);

  const v2CacheKey = r2.resultRef.cacheKey;
  const v2Entry = runtime.cache.get(v2CacheKey);
  assert.equal(v2Entry.schemaVersion, "2.0.0");

  const r3 = await runtime.handleToolCall({
    conversationId: "conv-rb",
    callId: "call-v2-2",
    tool: "search",
    arguments: { q: "alpha" },
  });
  assert.equal(r3.outcome, "cache_reuse");
  assert.equal(executorCalls.length, 2, "identical normalized params must hit the v2 cache");
  assert.ok(
    r3.reusableResults.some((item) => item.reusable === true && item.callId === "call-v2-1"),
  );

  const rollback = await runtime.rollback("search", "1.0.0", { reason: "v2_broken" });
  assert.equal(rollback.tools.search.activeVersion, "1.0.0");
  assert.equal(runtime.cache.get(v2CacheKey).valid, false);
  assert.match(runtime.cache.get(v2CacheKey).invalidation.reason, /rollback/);

  const r4 = await runtime.handleToolCall({
    conversationId: "conv-rb",
    callId: "call-v1-after-rollback",
    tool: "search",
    arguments: { query: "alpha" },
  });
  assert.equal(r4.outcome, "blocked");
  assert.equal(r4.callState, "schema_blocked");
  assert.equal(r4.error.code, "CONVERSATION_SCHEMA_INVALIDATED");
  assert.equal(r4.schema.activeVersion, "1.0.0");
  assert.equal(r4.schema.resolvedVersion, null);
  assert.equal(r4.schema.compatible, false);
  assert.equal(r4.retry.decision, "clear_context_and_resend");
  assert.equal(r4.invalidation.status, "open");
  assert.ok(r4.latency.withinBudget, `routing latency must stay within ${r4.latency.budgetMs}ms`);
  assert.equal(executorCalls.length, 2, "incompatible post-rollback call must not execute");

  const staleV2 = r4.reusableResults.find((item) => item.callId === "call-v2-1");
  assert.ok(staleV2, "report must list the v2-produced cache as evaluated");
  assert.equal(staleV2.reusable, false);
  assert.match(staleV2.reason, /rollback|invalidat|epoch/);

  assert.ok(
    r4.clearRanges.some(
      (range) => range.kind === "state_section" && range.path === "toolDefinitions.search",
    ),
  );
  const messageRanges = r4.clearRanges.filter((range) => range.kind === "messages");
  assert.ok(messageRanges.length >= 2, "v2 call groups (call-v2-1 and call-v2-2) must be ranged");
  assert.ok(
    r4.clearRanges.some(
      (range) => range.kind === "state_section" && range.path === "parameterCache.call-v2-1",
    ),
  );

  const cleared = await runtime.applyClearRanges("conv-rb", r4.clearRanges);
  assert.ok(cleared.removedMessageIds.length >= 4, "assistant+tool messages for both v2 calls");
  assert.ok(cleared.clearedPaths.includes("toolDefinitions.search"));
  assert.ok(cleared.resolvedInvalidations.length >= 1, "clearing stale ranges closes the invalidation");
  assert.equal(
    runtime.conversations.openInvalidation("conv-rb", "search"),
    null,
    "conversation must be explicitly valid again after clearing",
  );

  const conversationAfterClear = runtime.conversations.get("conv-rb");
  assert.equal(conversationAfterClear.toolDefinitions.search, undefined);
  assert.equal(messagesForCall(conversationAfterClear, "call-v2-1").length, 0);
  assert.equal(messagesForCall(conversationAfterClear, "call-v2-2").length, 0);

  const r5 = await runtime.handleToolCall({
    conversationId: "conv-rb",
    callId: "call-v1-clean",
    tool: "search",
    arguments: { query: "beta" },
  });
  assert.equal(r5.outcome, "completed");
  assert.equal(r5.schema.resolvedVersion, "1.0.0");
  assert.equal(r5.schema.conversationPinnedVersion, null);
  assert.deepEqual(r5.clearRanges, []);
  assert.equal(r5.retry.decision, "none");
  assert.ok(r5.latency.withinBudget);
  assert.equal(executorCalls.length, 3);
});
