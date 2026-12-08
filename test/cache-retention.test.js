import { test } from "node:test";
import assert from "node:assert/strict";
import { createTempRuntime } from "../src/testing.js";
import { SEARCH_TOOL_V2 } from "../src/index.js";

test("invalidated old-schema cache entries are released within a finite retention window", async (t) => {
  const { runtime, cleanup } = createTempRuntime({ cacheRetentionMs: 1_000 });
  t.after(cleanup);

  runtime.createConversation({ id: "conv-ttl", modelVersion: "model-a" });
  const v1 = await runtime.handleToolCall({
    conversationId: "conv-ttl",
    callId: "ttl-v1",
    tool: "search",
    arguments: { query: "sweep me" },
  });
  const v1Key = v1.resultRef.cacheKey;
  assert.ok(runtime.cache.get(v1Key));

  runtime.publishVersion("search", SEARCH_TOOL_V2, { activate: true });
  await runtime.handleToolCall({
    conversationId: "conv-ttl",
    callId: "ttl-v2",
    tool: "search",
    arguments: { query: "sweep me" },
  });

  await runtime.rollback("search", "1.0.0");
  const invalidated = runtime.cache.get(v1Key);
  assert.equal(invalidated.valid, false);
  assert.ok(invalidated.invalidatedAt);
  assert.equal(runtime.cache.stats().invalid >= 1, true);

  const invalidatedAtMs = Date.parse(invalidated.invalidatedAt);
  const beforeTtl = runtime.cache.sweep({ nowMs: invalidatedAtMs + 999 });
  assert.equal(beforeTtl.removed.length, 0, "entries must survive until the retention window elapses");
  assert.ok(runtime.cache.get(v1Key), "invalidated entry is retained for bounded recovery/reuse checks");

  const afterTtl = runtime.cache.sweep({
    nowMs: invalidatedAtMs + 1_001,
  });
  assert.equal(afterTtl.removed.some((item) => item.key === v1Key), true);
  assert.equal(runtime.cache.get(v1Key), null, "old schema cache must be physically released after TTL");
});

test("cache entries never expire while still valid", async (t) => {
  const { runtime, cleanup } = createTempRuntime({ cacheRetentionMs: 1 });
  t.after(cleanup);

  const report = await runtime.handleToolCall({
    conversationId: "conv-ttl-valid",
    callId: "ttl-valid-1",
    tool: "search",
    arguments: { query: "keep" },
  });
  const key = report.resultRef.cacheKey;
  const sweep = runtime.cache.sweep({ nowMs: Date.now() + 10_000 });
  assert.equal(sweep.removed.length, 0);
  assert.ok(runtime.cache.get(key));
});

test("purgeInvalidated immediately releases invalidated entries on demand", async (t) => {
  const { runtime, cleanup } = createTempRuntime();
  t.after(cleanup);

  const report = await runtime.handleToolCall({
    conversationId: "conv-purge",
    callId: "purge-1",
    tool: "search",
    arguments: { query: "purge" },
  });
  runtime.publishVersion("search", SEARCH_TOOL_V2, { activate: true });
  await runtime.rollback("search", "1.0.0");
  assert.equal(runtime.cache.get(report.resultRef.cacheKey).valid, false);

  const removed = runtime.cache.purgeInvalidated("search");
  assert.ok(removed.some((item) => item.key === report.resultRef.cacheKey));
  assert.equal(runtime.cache.get(report.resultRef.cacheKey), null);
});
