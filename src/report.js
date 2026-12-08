function indent(text, spaces) {
  return String(text).split("\n").map((line) => `${" ".repeat(spaces)}${line}`).join("\n");
}

export function formatReport(report) {
  const lines = [];
  lines.push(`=== Tool call report ${report.reportId} ===`);
  lines.push(
    `call=${report.callId} tool=${report.tool} conversation=${report.conversationId} model=${report.modelVersion} attempt=${report.attempt}`,
  );
  lines.push(`outcome=${report.outcome} state=${report.callState}`);

  const schema = report.schema ?? {};
  const migration = schema.migration;
  const migrationText = migration
    ? ` migration ${migration.from}->${migration.to} events=${migration.events.length}`
    : "";
  lines.push(
    `schema: pinned=${schema.conversationPinnedVersion ?? "-"} active=${schema.activeVersion ?? "-"} resolved=${schema.resolvedVersion ?? "-"} compatible=${schema.compatible}${migrationText}`,
  );
  if (migration && migration.events.length > 0) {
    for (const event of migration.events) {
      lines.push(`  migration-event: ${JSON.stringify(event)}`);
    }
  }

  lines.push(`reusable results (${report.reusableResults.length}):`);
  if (report.reusableResults.length === 0) {
    lines.push("  - none");
  } else {
    for (const item of report.reusableResults) {
      lines.push(
        `  - reusable=${item.reusable} call=${item.callId ?? "-"} key=${(item.key ?? "-").slice(0, 24)} schema=${item.schemaVersion ?? "-"} reason=${item.reason}`,
      );
    }
  }

  lines.push(`clear ranges (${report.clearRanges.length}):`);
  if (report.clearRanges.length === 0) {
    lines.push("  - none");
  } else {
    for (const range of report.clearRanges) {
      if (range.kind === "messages") {
        lines.push(
          `  - messages ${range.fromMessageId}..${range.toMessageId} callIds=[${(range.callIds ?? []).join(",")}] reason=${range.reason}`,
        );
      } else {
        lines.push(`  - state_section ${range.path} reason=${range.reason}`);
      }
    }
  }

  const retry = report.retry ?? {};
  lines.push(
    `retry: decision=${retry.decision} allowed=${retry.allowed} autoRetry=${retry.autoRetry} attempt=${retry.attempt}/${retry.maxAttempts} delayMs=${retry.delayMs ?? 0} reason=${retry.reason ?? "-"}`,
  );

  if (report.error) {
    lines.push(`error: [${report.error.code}] ${report.error.message}`);
  }
  if (report.invalidation) {
    lines.push(
      `invalidation: id=${report.invalidation.id} status=${report.invalidation.status} pinned=${report.invalidation.pinnedVersion} active=${report.invalidation.activeVersion} epoch=${report.invalidation.epoch}`,
    );
  }
  if (report.latency) {
    const breakdown = report.latency.breakdown
      ? ` (routing=${report.latency.breakdown.routingMs} migration=${report.latency.breakdown.migrationMs} validation=${report.latency.breakdown.validationMs})`
      : "";
    lines.push(
      `latency: routeValidate=${report.latency.routeValidateMs}ms budget=${report.latency.budgetMs}ms withinBudget=${report.latency.withinBudget}${breakdown}`,
    );
  }
  if (report.resultRef) {
    lines.push(`resultRef: ${JSON.stringify(report.resultRef)}`);
  }
  return lines.join("\n");
}

export function reportToJson(report) {
  return JSON.stringify(report);
}

export { indent };
