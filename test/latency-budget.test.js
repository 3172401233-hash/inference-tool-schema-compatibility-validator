import { test } from "node:test";
import assert from "node:assert/strict";
import { createTempRuntime } from "../src/testing.js";
import { SEARCH_TOOL_V2 } from "../src/index.js";

test("routing and validation latency stays within the 5ms budget across many calls", async (t) => {
  const { runtime, cleanup } = createTempRuntime();
  t.after(cleanup);

  runtime.createConversation({ id: "conv-latency", modelVersion: "model-a" });

  const samples = [];
  const iterations = 50;
  for (let index = 0; index < iterations; index += 1) {
    const report = await runtime.handleToolCall({
      conversationId: "conv-latency",
      callId: `lat-${index}`,
      tool: "search",
      arguments: { query: `q-${index}` },
    });
    assert.equal(report.outcome, "completed");
    assert.ok(report.latency, "every report carries latency metrics");
    assert.equal(report.latency.budgetMs, 5);
    assert.ok(
      report.latency.withinBudget,
      `call ${index} routeValidateMs=${report.latency.routeValidateMs} exceeds 5ms`,
    );
    samples.push(report.latency.routeValidateMs);
  }

  const p95 = samples.sort((a, b) => a - b)[Math.floor(samples.length * 0.95)];
  assert.ok(p95 < 5, `p95 routing latency ${p95}ms must stay below 5ms`);

  runtime.publishVersion("search", SEARCH_TOOL_V2, { activate: true });
  const migrated = await runtime.handleToolCall({
    conversationId: "conv-latency",
    callId: "lat-migrated",
    tool: "search",
    arguments: { query: "post-upgrade" },
  });
  assert.equal(migrated.outcome, "completed");
  assert.ok(migrated.latency.breakdown.routingMs !== null);
  assert.ok(migrated.latency.breakdown.validationMs !== null);
  assert.ok(migrated.latency.withinBudget);
});

test("blocked invalid calls are measured and never exceed the budget", async (t) => {
  const { runtime, cleanup } = createTempRuntime();
  t.after(cleanup);
  runtime.publishVersion("search", SEARCH_TOOL_V2, { activate: true });

  const report = await runtime.handleToolCall({
    conversationId: "conv-latency-block",
    callId: "lat-block-1",
    tool: "search",
    arguments: { q: "x", verbose: true },
  });
  assert.equal(report.outcome, "blocked");
  assert.ok(report.latency.withinBudget);
  assert.ok(report.latency.routeValidateMs < 5);
});
