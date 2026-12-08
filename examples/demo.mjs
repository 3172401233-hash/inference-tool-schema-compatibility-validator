import { rmSync, readdirSync, statSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join, relative } from "node:path";
import {
  ToolRuntime,
  SEARCH_TOOL_V2,
  formatReport,
} from "../src/index.js";

const here = dirname(fileURLToPath(import.meta.url));
const dataDir = join(here, "..", ".demo-data");
rmSync(dataDir, { recursive: true, force: true });

const runtime = new ToolRuntime({ dataDir, retryDelayMs: 0, verbose: false });

function show(title, report) {
  console.log(`\n${"=".repeat(86)}\n${title}\n${"=".repeat(86)}`);
  console.log(formatReport(report));
}

console.log("Tool schema compatibility runtime demo");
console.log("All executors are LOCAL MOCKS in src/tools.js: no network, no real tool, no model API.");

runtime.createConversation({ id: "demo-conv", modelVersion: "model-old-2026-01" });

show("1) Legacy call under schema search@1.0.0 (conversation carries v1 definition + param cache)",
  await runtime.handleToolCall({
    conversationId: "demo-conv",
    callId: "demo-old-1",
    tool: "search",
    arguments: { query: "node 24", limit: 5 },
    modelVersion: "model-old-2026-01",
  }));

runtime.publishVersion("search", SEARCH_TOOL_V2, { activate: true, reason: "schema_upgrade" });
console.log("\n[registry] published search@2.0.0 and activated it (epoch bumped, old cache invalidated)");

show("2) New model replays old cached fields incl. deleted 'verbose' -> blocked, no failure written to context",
  await runtime.handleToolCall({
    conversationId: "demo-conv",
    callId: "demo-bad-1",
    tool: "search",
    arguments: { query: "node 24", limit: 5, verbose: true },
    modelVersion: "model-new-2026-12",
  }));

show("3) Same callId retried with corrected arguments -> explicit query->q migration succeeds",
  await runtime.retryCall("demo-bad-1", { arguments: { query: "node 24" } }));

show("4) Duplicate tool call id -> idempotent replay, executor not invoked again",
  await runtime.handleToolCall({
    conversationId: "demo-conv",
    callId: "demo-bad-1",
    tool: "search",
    arguments: { query: "node 24" },
  }));

show("5) Different call id with identical normalized params -> safe cache reuse",
  await runtime.handleToolCall({
    conversationId: "demo-conv",
    callId: "demo-cache-2",
    tool: "search",
    arguments: { q: "node 24" },
  }));

await runtime.rollback("search", "1.0.0", { reason: "v2_incident" });
console.log("\n[registry] rolled back search to 1.0.0 (epoch bumped; search@2.0.0 cache entries marked invalid)");

show("6) Post-rollback call against a v2-pinned conversation -> no silent backward mapping",
  await runtime.handleToolCall({
    conversationId: "demo-conv",
    callId: "demo-rb-1",
    tool: "search",
    arguments: { query: "after rollback" },
  }));

const blockedReport = runtime.reports.at(-1);
await runtime.applyClearRanges("demo-conv", blockedReport.clearRanges);
console.log("\n[conversation] applied the reported clear ranges (stale definition, param cache, v2 messages)");

show("7) Clean v1 call after clearing the poisoned ranges",
  await runtime.handleToolCall({
    conversationId: "demo-conv",
    callId: "demo-clean-1",
    tool: "search",
    arguments: { query: "clean v1" },
  }));

show("8) Async tool: result arrives late via deliverResult",
  await runtime.handleToolCall({
    conversationId: "demo-conv",
    callId: "demo-late-1",
    tool: "long_task",
    arguments: { taskId: "job-42" },
  }));

show("9) Late result delivered (duplicate delivery afterwards is idempotent)",
  await runtime.deliverResult("demo-late-1", { ok: true, taskId: "job-42", status: "done", output: "finished" }));

runtime.conversations.injectToolResultWriteFaults(1);
show("10) Tool executed but conversation result write fails -> durable recoverable state",
  await runtime.handleToolCall({
    conversationId: "demo-conv",
    callId: "demo-wf-1",
    tool: "search",
    arguments: { query: "write failure recovery" },
  }));

const recovery = await runtime.recoverPendingWrites();
console.log(`\n[recovery] recovered=${JSON.stringify(recovery.recovered)} stillPending=${JSON.stringify(recovery.stillPending)}`);
if (recovery.reports[0]) {
  console.log(`[recovery] recovered report outcome=${recovery.reports[0].outcome} state=${recovery.reports[0].callState}`);
}

console.log(`\n${"=".repeat(86)}\n11) Routing/validation latency stays inside the 5ms budget\n${"=".repeat(86)}`);
const latencyReports = runtime.reports.filter((report) => report.latency);
const overBudget = latencyReports.filter((report) => !report.latency.withinBudget);
for (const report of latencyReports.slice(-3)) {
  console.log(
    `call=${report.callId} routeValidate=${report.latency.routeValidateMs}ms ` +
      `budget=${report.latency.budgetMs}ms withinBudget=${report.latency.withinBudget}`,
  );
}
console.log(`[latency] reports measured=${latencyReports.length} overBudget=${overBudget.length}`);

console.log(`\n${"=".repeat(86)}\n12) Invalidated old-schema cache is released within a finite retention window\n${"=".repeat(86)}`);
const beforeStats = runtime.cache.stats();
const swept = runtime.cache.sweep({
  nowMs: Date.now() + runtime.cacheRetentionMs + 1,
});
const afterStats = runtime.cache.stats();
console.log(
  `[cache] stats before sweep=${JSON.stringify(beforeStats)} ` +
    `releasedNow=${swept.removed.length} after=${JSON.stringify(afterStats)} retentionMs=${runtime.cacheRetentionMs}`,
);

function listFiles(directory, prefix = "") {
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    const full = join(directory, entry.name);
    if (entry.isDirectory()) listFiles(full, `${prefix}${entry.name}/`);
    else console.log(`  persisted: ${prefix}${entry.name} (${statSync(full).size} bytes)`);
  }
}
console.log(`\nPersisted state under ${relative(process.cwd(), dataDir)}:`);
listFiles(dataDir);
console.log("\nDemo complete.");
