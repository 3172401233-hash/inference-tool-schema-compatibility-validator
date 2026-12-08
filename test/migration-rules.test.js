import { test } from "node:test";
import assert from "node:assert/strict";
import { createTempRuntime } from "../src/testing.js";
import { SEARCH_TOOL_V2 } from "../src/index.js";

test("explicit rename migration is audited and backward incompatible schemas are never silently mapped", async (t) => {
  const { runtime, cleanup } = createTempRuntime();
  t.after(cleanup);

  let executorCalls = 0;
  runtime.setExecutor("search", async (params) => {
    executorCalls += 1;
    return { ok: true, mocked: true, query: params.q ?? params.query ?? "" };
  });

  const baseline = await runtime.handleToolCall({
    conversationId: "conv-mig",
    callId: "c0",
    tool: "search",
    arguments: { query: "old" },
  });
  assert.equal(baseline.schema.resolvedVersion, "1.0.0");
  assert.equal(executorCalls, 1);

  runtime.publishVersion("search", SEARCH_TOOL_V2, { activate: true });

  const upgraded = await runtime.handleToolCall({
    conversationId: "conv-mig",
    callId: "c1",
    tool: "search",
    arguments: { query: "renamed", limit: 1 },
  });
  assert.equal(upgraded.outcome, "completed");
  assert.equal(upgraded.schema.resolvedVersion, "2.0.0");
  assert.equal(upgraded.schema.migration.from, "1.0.0");
  assert.equal(upgraded.schema.migration.to, "2.0.0");

  const conversationAfterMigration = runtime.conversations.get("conv-mig");
  assert.equal(conversationAfterMigration.toolDefinitions.search.version, "2.0.0");
  assert.equal(conversationAfterMigration.schemaHistory.length, 1);
  assert.equal(conversationAfterMigration.schemaHistory[0].events[0].from, "query");
  assert.equal(conversationAfterMigration.schemaHistory[0].events[0].to, "q");

  await runtime.rollback("search", "1.0.0");
  const callsBeforeBlocked = executorCalls;

  const blocked = await runtime.handleToolCall({
    conversationId: "conv-mig",
    callId: "c2",
    tool: "search",
    arguments: { q: "new-shape" },
  });
  assert.equal(blocked.outcome, "blocked");
  assert.equal(blocked.callState, "schema_blocked");
  assert.equal(blocked.error.code, "CONVERSATION_SCHEMA_INVALIDATED");
  assert.equal(blocked.schema.compatible, false);
  assert.equal(blocked.retry.decision, "clear_context_and_resend");
  assert.equal(executorCalls, callsBeforeBlocked, "incompatible schema must not reach the executor");

  const cleared = await runtime.applyClearRanges("conv-mig", blocked.clearRanges);
  assert.ok(cleared.clearedPaths.includes("toolDefinitions.search"));
  assert.equal(runtime.conversations.openInvalidation("conv-mig", "search"), null);

  const recovered = await runtime.handleToolCall({
    conversationId: "conv-mig",
    callId: "c3",
    tool: "search",
    arguments: { query: "back-to-v1" },
  });
  assert.equal(recovered.outcome, "completed");
  assert.equal(recovered.schema.resolvedVersion, "1.0.0");
  assert.equal(recovered.schema.conversationPinnedVersion, null);
  assert.deepEqual(recovered.clearRanges, []);
  assert.equal(executorCalls, callsBeforeBlocked + 1);
});

test("persisted registry reloads with versions, active pointer and epoch", async (t) => {
  const { dir, runtime, cleanup } = createTempRuntime();
  t.after(cleanup);
  runtime.publishVersion("search", SEARCH_TOOL_V2, { activate: true });
  await runtime.rollback("search", "1.0.0");

  const { ToolRuntime } = await import("../src/index.js");
  const restarted = new ToolRuntime({ dataDir: dir });
  const active = restarted.registry.getActive("search");
  assert.equal(active.version, "1.0.0");
  assert.ok(restarted.registry.getVersion("search", "2.0.0").schema.properties.q);
  assert.ok(restarted.registry.epoch >= 3);
  assert.ok(Array.isArray(restarted.cache.entriesForTool("search")));
});
