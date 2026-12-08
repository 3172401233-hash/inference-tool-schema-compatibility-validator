import { join } from "node:path";
import { PersistentStore } from "./store.js";
import { ToolRegistry } from "./registry.js";
import { ConversationStore } from "./conversation.js";
import { CallStore } from "./calls.js";
import { ResultCache } from "./cache.js";
import {
  CallState,
  createCallRecord,
  transition,
} from "./state-machine.js";
import { collectRemovedFields, validateSchema } from "./schema.js";
import { applyMigrationPlan, buildMigrationPlan } from "./migration.js";
import { MOCK_EXECUTORS } from "./tools.js";
import { seedRegistry } from "./seed.js";
import { formatReport } from "./report.js";
import { InFlightRegistry, KeyedMutex, SyncLock } from "./mutex.js";
import {
  hashValue,
  nowIso,
  newId,
  serializeError,
  sleep,
} from "./util.js";
import { ToolRuntimeError } from "./errors.js";

const DEFAULT_MAX_ATTEMPTS = 3;
const DEFAULT_ROUTE_VALIDATE_BUDGET_MS = 5;
const DEFAULT_CACHE_RETENTION_MS = 30_000;

function isDeferredOutput(output) {
  return (
    output !== null &&
    typeof output === "object" &&
    (output.deferred === true || output.__deferred === true)
  );
}

function outcomeForState(call) {
  switch (call.state) {
    case CallState.COMPLETED:
      return call.sourceCallId ? "cache_reuse" : "completed";
    case CallState.RESULT_WRITE_FAILED:
      return "write_recoverable";
    case CallState.SCHEMA_BLOCKED:
    case CallState.VALIDATION_FAILED:
      return "blocked";
    case CallState.EXECUTING:
      return "pending";
    case CallState.FAILED:
      return "failed";
    default:
      return call.state;
  }
}

export class ToolRuntime {
  constructor(options = {}) {
    this.dataDir = options.dataDir ?? join(process.cwd(), "data");
    this.store = new PersistentStore(this.dataDir);
    this.registry = new ToolRegistry(this.store);
    if (Object.keys(this.registry.state.tools).length === 0) {
      seedRegistry(this.registry);
    }
    this.conversations = new ConversationStore(this.store);
    this.calls = new CallStore(this.store);
    this.cacheRetentionMs = options.cacheRetentionMs ?? DEFAULT_CACHE_RETENTION_MS;
    this.cache = new ResultCache(this.store, { cacheRetentionMs: this.cacheRetentionMs });
    this.executors = { ...MOCK_EXECUTORS, ...(options.executors ?? {}) };
    this.maxAttempts = options.maxAttempts ?? DEFAULT_MAX_ATTEMPTS;
    this.retryDelayMs = options.retryDelayMs ?? 25;
    this.routeValidateBudgetMs =
      options.routeValidateBudgetMs ?? DEFAULT_ROUTE_VALIDATE_BUDGET_MS;
    this.verbose = options.verbose ?? false;
    this.reports = [];
    this.conversationLocks = new KeyedMutex();
    this.registryLock = new SyncLock();
    this.inFlight = new InFlightRegistry();
  }

  setExecutor(toolName, executor) {
    this.executors[toolName] = executor;
  }

  createConversation(input = {}) {
    return this.conversations.create(input);
  }

  publishVersion(toolName, versionDefinition, options = {}) {
    return this.registryLock.run(() => {
      const activate = options.activate !== false;
      const snapshot = this.registry.registerVersion(toolName, versionDefinition, {
        activate,
        reason: options.reason ?? `schema_publish_${versionDefinition.version}`,
      });
      if (activate) {
        this.cache.invalidateTool(toolName, {
          reason: `schema_upgrade_to_${versionDefinition.version}`,
        });
      }
      return snapshot;
    });
  }

  async rollback(toolName, version, options = {}) {
    const rollbackResult = this.registryLock.run(() => {
      const reason = options.reason ?? "manual_rollback";
      const snapshot = this.registry.rollback(toolName, version, { reason });
      const invalidatedCount = this.cache.invalidateTool(toolName, {
        reason: `schema_rollback_to_${version}`,
      });
      return {
        ...snapshot,
        reason,
        rollback: {
          tool: toolName,
          activeVersion: version,
          epoch: this.registry.epoch,
          invalidatedCacheEntries: invalidatedCount,
          cacheRetentionMs: this.cacheRetentionMs,
        },
      };
    });
    rollbackResult.rollback.invalidatedConversations =
      await this.invalidateAffectedConversations(toolName, version, {
        reason: rollbackResult.reason,
      });
    return rollbackResult;
  }

  async invalidateAffectedConversations(toolName, activeVersion, options = {}) {
    const affected = [];
    for (const conversation of this.conversations.listConversations()) {
      const pinned = conversation.toolDefinitions?.[toolName]?.version ?? null;
      const alreadyOpen = this.conversations.openInvalidation(conversation.id, toolName);
      if (pinned && pinned !== activeVersion && !alreadyOpen) {
        await this.conversations.invalidateSchema(conversation.id, {
          tool: toolName,
          pinnedVersion: pinned,
          activeVersion,
          epoch: this.registry.epoch,
          reason: options.reason ?? "schema_switch",
        });
        affected.push(conversation.id);
      }
    }
    return affected;
  }

  switchModel(conversationId, modelVersion) {
    const conversation = this.conversations.require(conversationId);
    this.conversations.touchModel(conversation, modelVersion);
    return Promise.resolve({
      conversationId,
      modelVersion: conversation.modelVersion,
      at: nowIso(),
    });
  }

  emitReport(report) {
    this.reports.push(report);
    try {
      this.store.appendLine("reports.jsonl", JSON.stringify(report));
    } catch {}
    if (this.verbose) {
      process.stdout.write(`${formatReport(report)}\n`);
    }
    return report;
  }

  async handleToolCall(input) {
    if (!input || !input.conversationId) {
      throw new ToolRuntimeError("INVALID_INPUT", "conversationId is required");
    }
    if (!input.tool) {
      throw new ToolRuntimeError("INVALID_INPUT", "tool name is required");
    }
    const conversationId = input.conversationId;
    const callId = input.callId ?? null;
    if (callId) {
      const inFlight = this.inFlight.get(callId);
      if (inFlight) return inFlight;
    }
    const promise = this.conversationLocks.runExclusive(conversationId, () =>
      this.handleToolCallInner(input),
    );
    if (callId) this.inFlight.start(callId, promise);
    try {
      return await promise;
    } finally {
      if (callId) this.inFlight.finish(callId, promise);
    }
  }

  async handleToolCallInner(input) {
    if (!input || !input.conversationId) {
      throw new ToolRuntimeError("INVALID_INPUT", "conversationId is required");
    }
    if (!input.tool) {
      throw new ToolRuntimeError("INVALID_INPUT", "tool name is required");
    }

    const conversationId = input.conversationId;
    const toolName = input.tool;
    const rawArguments = input.arguments ?? {};
    const callId = input.callId ?? newId("call");
    const modelVersion = input.modelVersion ?? null;

    let conversation = this.conversations.get(conversationId);
    if (!conversation) {
      conversation = this.conversations.create({
        id: conversationId,
        modelVersion: modelVersion ?? "unknown-model",
      });
    }
    if (modelVersion) {
      this.conversations.touchModel(conversation, modelVersion);
    }

    const openInvalidation = this.conversations.openInvalidation(conversationId, toolName);
    if (openInvalidation) {
      return this.buildInvalidationReport({
        conversation,
        toolName,
        callId,
        modelVersion: conversation.modelVersion,
        invalidation: openInvalidation,
      });
    }

    const existingCall = this.calls.get(callId);
    if (existingCall) {
      return this.replayOrRecover(existingCall, conversation);
    }

    const call = createCallRecord({
      id: callId,
      conversationId,
      tool: toolName,
      modelVersion: conversation.modelVersion,
      rawArguments,
      maxAttempts: this.maxAttempts,
      route: {
        budgetMs: this.routeValidateBudgetMs,
        registryEpochAtStart: this.registry.epoch,
      },
    });
    this.calls.save(call);
    const report = await this.resolveAndRun(call, conversation);
    return report;
  }

  elapsedMsSince(startedBigint) {
    return Number(process.hrtime.bigint() - startedBigint) / 1e6;
  }

  attachLatency(report) {
    const call = this.calls.get(report.callId);
    const timings = call?.route?.timings ?? null;
    const routeValidateMs = timings
      ? (timings.routingMs ?? 0) +
        (timings.migrationMs ?? 0) +
        (timings.validationMs ?? 0)
      : 0;
    report.latency = {
      routeValidateMs: Number(routeValidateMs.toFixed(4)),
      budgetMs: this.routeValidateBudgetMs,
      withinBudget: routeValidateMs <= this.routeValidateBudgetMs,
      note: "in-memory routing and validation only; persistence and executor time excluded",
    };
    if (timings) {
      report.latency.breakdown = {
        routingMs: Number((timings.routingMs ?? 0).toFixed(4)),
        migrationMs: Number((timings.migrationMs ?? 0).toFixed(4)),
        validationMs: Number((timings.validationMs ?? 0).toFixed(4)),
      };
    }
    return report;
  }

  buildInvalidationReport({ conversation, toolName, callId, modelVersion, invalidation }) {
    const routingStartedAt = process.hrtime.bigint();
    const activeVersionBeforeGate = this.registry.state.tools[toolName]?.activeVersion ?? null;
    const call = createCallRecord({
      id: callId,
      conversationId: conversation.id,
      tool: toolName,
      modelVersion,
      rawArguments: {},
      maxAttempts: this.maxAttempts,
      route: {
        budgetMs: this.routeValidateBudgetMs,
        registryEpochAtStart: this.registry.epoch,
        timings: { routingMs: 0, migrationMs: 0, validationMs: 0 },
      },
    });
    const error = {
      name: "ToolRuntimeError",
      code: "CONVERSATION_SCHEMA_INVALIDATED",
      message:
        `Conversation '${conversation.id}' is explicitly invalidated for tool '${toolName}' ` +
        `(pinned ${invalidation.pinnedVersion} vs active ${invalidation.activeVersion}); ` +
        "apply the reported clear ranges before resending",
      details: { invalidationId: invalidation.id, epoch: invalidation.epoch },
    };
    call.error = error;
    transition(call, CallState.SCHEMA_BLOCKED, { reason: error.code });
    call.route.timings.routingMs = this.elapsedMsSince(routingStartedAt);
    this.calls.save(call);
    const activeVersion = activeVersionBeforeGate;
    const clearRanges = this.planClearRanges(conversation, toolName, activeVersion);
    const report = this.finish(call, conversation, {
      outcome: "blocked",
      error,
      clearRanges,
      schema: this.schemaSection(call, conversation, {
        activeVersion,
        pinned: invalidation.pinnedVersion,
        resolvedVersion: null,
        migration: null,
        compatible: false,
        reason: error.code,
      }),
      retry: {
        decision: "clear_context_and_resend",
        allowed: true,
        autoRetry: false,
        attempt: call.attempt,
        maxAttempts: call.retry.maxAttempts,
        delayMs: 0,
        reason: "Conversation state was explicitly invalidated by a schema rollback; stale ranges must be cleared",
      },
    });
    report.invalidation = {
      id: invalidation.id,
      status: invalidation.status,
      pinnedVersion: invalidation.pinnedVersion,
      activeVersion: invalidation.activeVersion,
      epoch: invalidation.epoch,
      reason: invalidation.reason,
    };
    return report;
  }

  async retryCall(callId, options = {}) {
    const previewCall = this.calls.get(callId);
    if (!previewCall) {
      throw new ToolRuntimeError("CALL_NOT_FOUND", `Unknown tool call '${callId}'`);
    }
    return this.conversationLocks.runExclusive(previewCall.conversationId, () =>
      this.retryCallInner(callId, options),
    );
  }

  async retryCallInner(callId, options = {}) {
    const call = this.calls.get(callId);
    if (!call) {
      throw new ToolRuntimeError("CALL_NOT_FOUND", `Unknown tool call '${callId}'`);
    }
    const conversation = this.conversations.get(call.conversationId);
    if (!conversation) {
      throw new ToolRuntimeError("CONVERSATION_NOT_FOUND", `Conversation '${call.conversationId}' missing`);
    }

    if (call.state === CallState.RESULT_WRITE_FAILED) {
      return (await this.recoverCall(call, conversation)).report;
    }
    if (call.state === CallState.EXECUTION_FAILED) {
      call.attempt += 1;
      call.retry.history.push({
        at: nowIso(),
        attempt: call.attempt,
        reason: options.reason ?? "explicit_execution_retry",
      });
      transition(call, CallState.EXECUTING, { reason: "explicit_retry" });
      call.execution.error = null;
      this.calls.save(call);
      const outcome = await this.runExecution(call, conversation);
      if (outcome.deferred) return this.finish(call, conversation, { outcome: "pending" });
      if (outcome.failed) return this.finish(call, conversation, { outcome: "failed" });
      const persisted = await this.persistToolResult(call, conversation, { cacheKey: null });
      return this.finishFromPersist(call, conversation, persisted);
    }
    if (
      call.state !== CallState.VALIDATION_FAILED &&
      call.state !== CallState.SCHEMA_BLOCKED
    ) {
      throw new ToolRuntimeError(
        "RETRY_NOT_ALLOWED",
        `Call '${callId}' in state '${call.state}' cannot be retried with corrected arguments`,
      );
    }

    if (Object.prototype.hasOwnProperty.call(options, "arguments")) {
      call.rawArguments = options.arguments ?? {};
    }
    if (options.modelVersion) {
      call.modelVersion = options.modelVersion;
      this.conversations.touchModel(conversation, options.modelVersion);
    }
    call.attempt += 1;
    call.error = null;
    call.validation = null;
    call.resolved = null;
    call.retry.history.push({
      at: nowIso(),
      attempt: call.attempt,
      reason: options.reason ?? "corrected_arguments_retry",
    });
    transition(call, CallState.SCHEMA_RESOLVED, { reason: "retry_with_corrected_arguments" });
    this.calls.save(call);
    return this.resolveAndRun(call, conversation);
  }

  async deliverResult(callId, payload) {
    const previewCall = this.calls.get(callId);
    if (!previewCall) {
      throw new ToolRuntimeError("CALL_NOT_FOUND", `Unknown tool call '${callId}'`);
    }
    return this.conversationLocks.runExclusive(previewCall.conversationId, () =>
      this.deliverResultInner(callId, payload),
    );
  }

  async deliverResultInner(callId, payload) {
    const call = this.calls.get(callId);
    if (!call) {
      throw new ToolRuntimeError("CALL_NOT_FOUND", `Unknown tool call '${callId}'`);
    }
    const conversation = this.conversations.get(call.conversationId);
    if (!conversation) {
      throw new ToolRuntimeError("CONVERSATION_NOT_FOUND", `Conversation '${call.conversationId}' missing`);
    }

    if (call.state === CallState.COMPLETED) {
      return this.replayOrRecover(call, conversation);
    }
    if (call.state === CallState.RESULT_WRITE_FAILED) {
      return (await this.recoverCall(call, conversation)).report;
    }
    if (call.state !== CallState.EXECUTING) {
      return this.finish(call, conversation, { outcome: outcomeForState(call) });
    }

    if (payload instanceof Error) {
      call.execution.error = serializeError(payload);
      call.execution.finishedAt = nowIso();
      transition(call, CallState.EXECUTION_FAILED, { reason: "late_result_error" });
      call.error = call.execution.error;
      this.calls.save(call);
      return this.finish(call, conversation, { outcome: "failed" });
    }
    if (payload && typeof payload === "object" && payload.ok === false && payload.error) {
      call.execution.error = serializeError(payload.error);
      call.execution.finishedAt = nowIso();
      transition(call, CallState.EXECUTION_FAILED, { reason: "late_result_error" });
      call.error = call.execution.error;
      this.calls.save(call);
      return this.finish(call, conversation, { outcome: "failed" });
    }

    call.execution.result = payload;
    call.execution.error = null;
    call.execution.deferred = false;
    call.execution.finishedAt = nowIso();
    transition(call, CallState.EXECUTED, { reason: "late_result_delivered" });
    this.calls.save(call);
    const persisted = await this.persistToolResult(call, conversation, { cacheKey: null });
    return this.finishFromPersist(call, conversation, persisted);
  }

  async recoverPendingWrites() {
    const pendingCalls = this.calls.byState(CallState.RESULT_WRITE_FAILED);
    const recovered = [];
    const stillPending = [];
    const reports = [];
    for (const call of pendingCalls) {
      const conversation = this.conversations.get(call.conversationId);
      const result = await this.recoverCall(call, conversation);
      reports.push(result.report);
      if (result.ok) recovered.push(call.id);
      else stillPending.push(call.id);
    }
    return { recovered, stillPending, reports };
  }

  async recoverCall(call, conversation) {
    const conv = conversation ?? this.conversations.get(call.conversationId);
    if (!conv) {
      throw new ToolRuntimeError("CONVERSATION_NOT_FOUND", `Conversation '${call.conversationId}' missing`);
    }
    if (call.state === CallState.COMPLETED) {
      return { ok: true, report: this.replayOrRecover(call, conv) };
    }
    const persisted = await this.persistToolResult(call, conv, {
      cacheKey: call.cacheKey ?? null,
    });
    const report = this.finish(call, conv, {
      outcome: persisted.ok ? "recovery_completed" : "write_recoverable",
      retry: persisted.ok
        ? this.defaultRetryDecision(call)
        : {
            decision: "recover_pending_write",
            allowed: true,
            autoRetry: true,
            attempt: call.attempt,
            maxAttempts: call.retry.maxAttempts,
            delayMs: 0,
            reason: "Result is durable in the call record; conversation write still failing",
          },
    });
    return { ok: persisted.ok, report };
  }

  applyClearRanges(conversationId, ranges) {
    return this.conversationLocks.runExclusive(conversationId, () =>
      this.conversations.clearRanges(conversationId, ranges),
    );
  }

  planClearRanges(conversation, toolName, activeVersion) {
    const ranges = [];
    const definitionSnapshot = conversation.toolDefinitions?.[toolName];
    if (definitionSnapshot && definitionSnapshot.version !== activeVersion) {
      ranges.push({
        kind: "state_section",
        path: `toolDefinitions.${toolName}`,
        reason: `tool_definition_pinned_${definitionSnapshot.version}_active_${activeVersion}`,
        fromVersion: definitionSnapshot.version,
        toVersion: activeVersion,
      });
    }

    for (const [cacheCallId, entry] of Object.entries(conversation.parameterCache ?? {})) {
      if (entry.tool === toolName && entry.schemaVersion !== activeVersion) {
        ranges.push({
          kind: "state_section",
          path: `parameterCache.${cacheCallId}`,
          callId: cacheCallId,
          reason: `parameter_cache_tagged_${entry.schemaVersion}_active_${activeVersion}`,
        });
      }
    }

    const staleGroups = new Map();
    for (const message of conversation.messages ?? []) {
      if (message.role === "assistant" && Array.isArray(message.toolCalls)) {
        for (const toolCall of message.toolCalls) {
          if (toolCall.name === toolName && toolCall.schemaVersion !== activeVersion) {
            staleGroups.set(toolCall.id, {
              callIds: [toolCall.id],
              assistantMessageId: message.id,
              toolMessageIds: [],
              schemaVersion: toolCall.schemaVersion,
              messageIds: [message.id],
            });
          }
        }
      }
      if (message.role === "tool" && message.name === toolName) {
        const group = staleGroups.get(message.toolCallId);
        if (group) {
          group.toolMessageIds.push(message.id);
          group.messageIds.push(message.id);
        }
      }
    }

    for (const group of staleGroups.values()) {
      const lastToolMessage = group.toolMessageIds[group.toolMessageIds.length - 1];
      ranges.push({
        kind: "messages",
        callIds: group.callIds,
        messageIds: group.messageIds,
        fromMessageId: group.assistantMessageId,
        toMessageId: lastToolMessage ?? group.assistantMessageId,
        schemaVersion: group.schemaVersion,
        reason: `stale_schema_messages_${group.schemaVersion}_active_${activeVersion}`,
      });
    }

    return ranges;
  }

  async resolveAndRun(call, conversation) {
    const timings = {
      routingMs: 0,
      migrationMs: 0,
      validationMs: 0,
    };
    let active;
    try {
      const routingStartedAt = process.hrtime.bigint();
      active = this.registry.getActive(call.tool);
      timings.routingMs = this.elapsedMsSince(routingStartedAt);
    } catch (error) {
      call.error = serializeError(error);
      transition(call, CallState.SCHEMA_BLOCKED, { reason: error.code });
      this.calls.save(call);
      call.route = { ...(call.route ?? {}), timings };
      return this.finish(call, conversation, {
        outcome: "blocked",
        error: call.error,
        schema: this.schemaSection(call, conversation, {
          activeVersion: null,
          pinned: null,
          resolvedVersion: null,
          migration: null,
          compatible: false,
          reason: error.code,
        }),
        retry: {
          decision: "clear_context_and_resend",
          allowed: true,
          autoRetry: false,
          attempt: call.attempt,
          maxAttempts: call.retry.maxAttempts,
          delayMs: 0,
          reason: error.message,
        },
      });
    }

    const pinned = conversation.toolDefinitions?.[call.tool]?.version ?? null;
    let resolvedArguments = call.rawArguments;
    let migration = null;

    if (pinned && pinned !== active.version) {
      try {
        const migrationStartedAt = process.hrtime.bigint();
        const plan = buildMigrationPlan(this.registry, call.tool, pinned, active.version);
        const applied = applyMigrationPlan(call.rawArguments, plan);
        timings.migrationMs = this.elapsedMsSince(migrationStartedAt);
        resolvedArguments = applied.params;
        migration = { from: pinned, to: active.version, events: applied.events };
      } catch (error) {
        const isMigrationPathError = error.code === "NO_MIGRATION_PATH" ||
          error.code === "MIGRATION_VERSION_UNKNOWN" ||
          error.code === "MIGRATION_CYCLE";
        call.validation = { errors: [{ code: error.code, message: error.message, details: error.details }] };
        call.error = serializeError(error);
        if (isMigrationPathError) {
          transition(call, CallState.SCHEMA_BLOCKED, { reason: error.code });
        } else {
          transition(call, CallState.SCHEMA_RESOLVED, {
            reason: "migration_resolved_but_blocked",
            patch: {
              resolved: {
                schemaVersion: active.version,
                schemaHash: active.schemaHash,
                arguments: resolvedArguments,
                migration,
                pinnedVersion: pinned,
              },
            },
          });
          transition(call, CallState.VALIDATING, { reason: "migration_validation" });
          transition(call, CallState.VALIDATION_FAILED, { reason: error.code });
        }
        this.calls.save(call);
        const clearRanges = this.planClearRanges(conversation, call.tool, active.version);
        call.route = { ...(call.route ?? {}), timings };
        if (isMigrationPathError) {
          return this.finish(call, conversation, {
            outcome: "blocked",
            error: call.error,
            clearRanges,
            schema: this.schemaSection(call, conversation, {
              activeVersion: active.version,
              pinned,
              resolvedVersion: null,
              migration: null,
              compatible: false,
              reason: error.code,
            }),
            retry: {
              decision: "clear_context_and_resend",
              allowed: true,
              autoRetry: false,
              attempt: call.attempt,
              maxAttempts: call.retry.maxAttempts,
              delayMs: 0,
              reason: error.message,
            },
          });
        }
        return this.finish(call, conversation, {
          outcome: "blocked",
          error: call.error,
          clearRanges,
          retry: {
            decision: "resend_with_corrected_parameters",
            allowed: true,
            autoRetry: false,
            attempt: call.attempt,
            maxAttempts: call.retry.maxAttempts,
            delayMs: 0,
            reason: "Explicit migration rejected a deleted field; regenerate arguments without it",
          },
        });
      }
    }

    transition(call, CallState.SCHEMA_RESOLVED, {
      reason: migration ? "explicit_migration_applied" : "schema_matched",
      patch: {
        resolved: {
          schemaVersion: active.version,
          schemaHash: active.schemaHash,
          arguments: resolvedArguments,
          migration,
          pinnedVersion: pinned,
        },
      },
    });
    transition(call, CallState.VALIDATING, { reason: "validate_arguments" });

    const validationStartedAt = process.hrtime.bigint();
    const validation = validateSchema(active.schema, resolvedArguments, {
      removedFields: collectRemovedFields(active.definition),
    });
    timings.validationMs = this.elapsedMsSince(validationStartedAt);
    if (!validation.valid) {
      call.validation = validation;
      const primary = validation.errors[0];
      call.error = {
        name: "ValidationError",
        code: primary.code,
        message: primary.message,
        details: { errors: validation.errors },
      };
      transition(call, CallState.VALIDATION_FAILED, { reason: primary.code });
      this.calls.save(call);
      const clearRanges = this.planClearRanges(conversation, call.tool, active.version);
      call.route = { ...(call.route ?? {}), timings };
      return this.finish(call, conversation, {
        outcome: "blocked",
        error: call.error,
        clearRanges,
        retry: {
          decision: "resend_with_corrected_parameters",
          allowed: true,
          autoRetry: false,
          attempt: call.attempt,
          maxAttempts: call.retry.maxAttempts,
          delayMs: 0,
          reason: `Schema validation failed with ${primary.code}; do not write this failure into context as a tool result`,
        },
      });
    }

    transition(call, CallState.VALIDATED, { reason: "arguments_valid" });
    call.route = {
      ...(call.route ?? {}),
      timings,
      registryEpochAtValidation: this.registry.epoch,
      activeVersionAtValidation: active.version,
    };
    this.calls.save(call);

    this.recordParameterCache(conversation, call, resolvedArguments);
    const alreadyHasAssistantCall = conversation.messages.some(
      (message) =>
        message.role === "assistant" &&
        Array.isArray(message.toolCalls) &&
        message.toolCalls.some((toolCall) => toolCall.id === call.id),
    );
    if (!alreadyHasAssistantCall) {
      const assistantMessage = this.conversations.appendMessage(conversation.id, {
        role: "assistant",
        modelVersion: conversation.modelVersion,
        content: null,
        toolCalls: [
          {
            id: call.id,
            name: call.tool,
            arguments: call.rawArguments,
            schemaVersion: active.version,
          },
        ],
      });
      call.assistantMessageId = assistantMessage.id;
      this.calls.save(call);
    }

    const pinnedDefinition = conversation.toolDefinitions[call.tool];
    if (migration || !pinnedDefinition || pinnedDefinition.version !== active.version) {
      conversation.toolDefinitions[call.tool] = {
        version: active.version,
        schemaHash: active.schemaHash,
        schema: active.schema,
        updatedAt: nowIso(),
        migratedFrom: migration ? migration.from : pinnedDefinition?.version ?? null,
      };
      if (migration) {
        conversation.schemaHistory.push({
          tool: call.tool,
          from: migration.from,
          to: migration.to,
          at: nowIso(),
          events: migration.events,
        });
      }
      this.conversations.save(conversation);
    }

    const lookup = this.cache.lookup({
      tool: call.tool,
      schemaVersion: active.version,
      schemaHash: active.schemaHash,
      epoch: this.registry.epoch,
      params: resolvedArguments,
    });

    if (lookup.hit) {
      call.cacheKey = lookup.key;
      call.sourceCallId = lookup.entry.callId;
      call.execution.result = lookup.entry.result;
      call.execution.finishedAt = nowIso();
      transition(call, CallState.EXECUTED, { reason: "safe_cache_hit" });
      this.calls.save(call);
      const persisted = await this.persistToolResult(call, conversation, {
        cacheKey: lookup.key,
      });
      return this.finishFromPersist(call, conversation, persisted, { lookup });
    }

    const fence = this.executionFence(call, conversation, active);
    if (fence) return fence;

    transition(call, CallState.EXECUTING, { reason: "invoke_executor" });
    this.calls.save(call);
    const executionOutcome = await this.runExecution(call, conversation);

    if (executionOutcome.deferred) {
      return this.finish(call, conversation, {
        outcome: "pending",
        lookup,
        retry: {
          decision: "await_late_result",
          allowed: true,
          autoRetry: false,
          attempt: call.attempt,
          maxAttempts: call.retry.maxAttempts,
          delayMs: 0,
          reason: "Executor accepted the job asynchronously; deliver the result via deliverResult(callId)",
        },
      });
    }
    if (executionOutcome.failed) {
      return this.finish(call, conversation, { outcome: "failed", lookup });
    }

    const persisted = await this.persistToolResult(call, conversation, { cacheKey: null });
    return this.finishFromPersist(call, conversation, persisted, { lookup });
  }

  executionFence(call, conversation, activeAtValidation) {
    const currentEpoch = this.registry.epoch;
    let currentActive = null;
    try {
      currentActive = this.registry.getActive(call.tool);
    } catch (error) {
      return this.blockBeforeExecution(call, conversation, {
        code: "NO_ACTIVE_SCHEMA",
        message: error.message,
        activeVersion: null,
        pinned: activeAtValidation.version,
        epochAtValidation: call.route?.registryEpochAtValidation ?? null,
        epochNow: currentEpoch,
      });
    }

    if (
      currentActive.version !== activeAtValidation.version ||
      currentActive.schemaHash !== activeAtValidation.schemaHash ||
      currentEpoch !== (call.route?.registryEpochAtValidation ?? currentEpoch)
    ) {
      return this.blockBeforeExecution(call, conversation, {
        code: "SCHEMA_CHANGED_AFTER_VALIDATION",
        message:
          `Registry epoch moved ${call.route?.registryEpochAtValidation ?? "?"} -> ${currentEpoch} ` +
          `(active ${activeAtValidation.version} -> ${currentActive.version}); refusing to execute arguments validated against a stale schema`,
        activeVersion: currentActive.version,
        pinned: activeAtValidation.version,
        epochAtValidation: call.route?.registryEpochAtValidation ?? null,
        epochNow: currentEpoch,
      });
    }

    const openInvalidation = this.conversations.openInvalidation(conversation.id, call.tool);
    if (openInvalidation) {
      return this.blockBeforeExecution(call, conversation, {
        code: "CONVERSATION_SCHEMA_INVALIDATED",
        message:
          `Conversation '${conversation.id}' was invalidated for '${call.tool}' before execution; ` +
          "clear the reported stale ranges before resending",
        activeVersion: currentActive.version,
        pinned: openInvalidation.pinnedVersion,
        epochAtValidation: call.route?.registryEpochAtValidation ?? null,
        epochNow: currentEpoch,
      });
    }
    return null;
  }

  blockBeforeExecution(call, conversation, details) {
    const error = {
      name: "ToolRuntimeError",
      code: details.code,
      message: details.message,
      details: {
        epochAtValidation: details.epochAtValidation,
        epochNow: details.epochNow,
      },
    };
    call.error = error;
    transition(call, CallState.SCHEMA_BLOCKED, { reason: details.code });
    this.calls.save(call);
    const clearRanges = this.planClearRanges(conversation, call.tool, details.activeVersion);
    return this.finish(call, conversation, {
      outcome: "blocked",
      error,
      clearRanges,
      schema: this.schemaSection(call, conversation, {
        activeVersion: details.activeVersion,
        pinned: details.pinned,
        resolvedVersion: null,
        migration: null,
        compatible: false,
        reason: details.code,
      }),
      retry: {
        decision: "clear_context_and_resend",
        allowed: true,
        autoRetry: false,
        attempt: call.attempt,
        maxAttempts: call.retry.maxAttempts,
        delayMs: 0,
        reason:
          "Schema or conversation validity changed after validation; the executor was never invoked",
      },
    });
  }

  async runExecution(call, conversation) {
    const executor = this.executors[call.tool];
    if (typeof executor !== "function") {
      const error = new ToolRuntimeError(
        "NO_EXECUTOR",
        `No local executor registered for tool '${call.tool}'`,
      );
      call.execution.error = serializeError(error);
      call.error = call.execution.error;
      transition(call, CallState.EXECUTION_FAILED, { reason: "no_executor" });
      transition(call, CallState.FAILED, { reason: "no_executor" });
      this.calls.save(call);
      return { failed: true, error: call.error };
    }

    for (;;) {
      try {
        const output = await executor(call.resolved.arguments, {
          callId: call.id,
          conversationId: conversation.id,
          attempt: call.attempt,
          runtime: this,
        });
        if (isDeferredOutput(output)) {
          call.execution.deferred = true;
          call.execution.deferredToken = output.token ?? null;
          this.calls.save(call);
          return { deferred: true };
        }
        if (output && typeof output === "object" && output.ok === false && output.error) {
          throw output.error instanceof Error
            ? output.error
            : new ToolRuntimeError(output.error.code ?? "TOOL_ERROR", output.error.message ?? "Tool returned an error", output.error);
        }
        call.execution.result = output;
        call.execution.error = null;
        call.execution.deferred = false;
        call.execution.finishedAt = nowIso();
        transition(call, CallState.EXECUTED, { reason: "executor_returned_result" });
        this.calls.save(call);
        return { deferred: false };
      } catch (error) {
        const serialized = serializeError(error);
        call.execution.error = serialized;
        call.execution.finishedAt = nowIso();
        if (call.state === CallState.EXECUTING) {
          transition(call, CallState.EXECUTION_FAILED, { reason: serialized.code });
        }
        this.calls.save(call);

        const retryable = error?.retryable !== false && serialized.code !== "NO_EXECUTOR";
        if (retryable && call.attempt < call.retry.maxAttempts) {
          const delayMs = this.retryDelayMs * 2 ** (call.attempt - 1);
          if (delayMs > 0) await sleep(delayMs);
          call.attempt += 1;
          call.retry.history.push({
            at: nowIso(),
            attempt: call.attempt,
            reason: "auto_retry_after_execution_error",
            errorCode: serialized.code,
            delayMs,
          });
          transition(call, CallState.EXECUTING, { reason: `auto_retry_attempt_${call.attempt}` });
          call.execution.error = null;
          this.calls.save(call);
          continue;
        }

        try {
          this.conversations.appendMessage(conversation.id, {
            role: "tool",
            toolCallId: call.id,
            name: call.tool,
            content: { ok: false, error: serialized },
            schemaVersion: call.resolved?.schemaVersion ?? null,
          });
        } catch {}
        call.error = serialized;
        transition(call, CallState.FAILED, { reason: "retries_exhausted" });
        this.calls.save(call);
        return { failed: true, error: serialized };
      }
    }
  }

  async persistToolResult(call, conversation, options = {}) {
    transition(call, CallState.RESULT_PERSISTING, { reason: "write_result_to_conversation" });
    call.write.attempts += 1;
    const cacheKey = options.cacheKey ?? null;
    const messagePayload = {
      role: "tool",
      toolCallId: call.id,
      name: call.tool,
      content: call.execution.result,
      schemaVersion: call.resolved?.schemaVersion ?? null,
      resultCacheKey: cacheKey,
    };
    call.write.pendingMessage = messagePayload;
    this.calls.save(call);

    try {
      const { message, duplicated } = this.conversations.appendToolResult(conversation.id, {
        toolCallId: call.id,
        name: call.tool,
        content: call.execution.result,
        schemaVersion: call.resolved?.schemaVersion ?? null,
        resultCacheKey: cacheKey,
      });
      call.write.status = "written";
      call.write.messageId = message.id;
      call.write.duplicated = duplicated;
      call.write.lastError = null;

      const activeVersion = this.registry.state.tools[call.tool]?.activeVersion ?? null;
      if (!cacheKey && call.resolved?.schemaVersion === activeVersion) {
        const key = this.cache.keyFor({
          tool: call.tool,
          schemaVersion: call.resolved.schemaVersion,
          schemaHash: call.resolved.schemaHash,
          params: call.resolved.arguments,
        });
        call.cacheKey = key;
        this.cache.put({
          key,
          tool: call.tool,
          callId: call.id,
          conversationId: conversation.id,
          schemaVersion: call.resolved.schemaVersion,
          schemaHash: call.resolved.schemaHash,
          epoch: this.registry.epoch,
          paramsHash: hashValue(call.resolved.arguments),
          params: call.resolved.arguments,
          result: call.execution.result,
          status: "completed",
          createdAt: call.createdAt,
          completedAt: nowIso(),
          valid: true,
        });
      }

      transition(call, CallState.COMPLETED, {
        reason: duplicated ? "result_already_present_idempotent" : "result_written_to_conversation",
      });
      call.completedAt = nowIso();
      this.calls.save(call);
      return { ok: true, message, duplicated };
    } catch (error) {
      call.write.status = "failed";
      call.write.lastError = serializeError(error);
      transition(call, CallState.RESULT_WRITE_FAILED, { reason: "conversation_write_failed" });
      this.calls.save(call);
      return { ok: false, error: serializeError(error) };
    }
  }

  recordParameterCache(conversation, call, normalizedArguments) {
    conversation.parameterCache[call.id] = {
      tool: call.tool,
      rawArguments: call.rawArguments,
      normalizedArguments,
      schemaVersion: call.resolved.schemaVersion,
      paramsHash: hashValue(normalizedArguments),
      modelVersion: call.modelVersion,
      at: nowIso(),
    };
    this.conversations.save(conversation);
  }

  async replayOrRecover(call, conversation) {
    if (call.state === CallState.RESULT_WRITE_FAILED) {
      return (await this.recoverCall(call, conversation)).report;
    }
    if (call.state === CallState.EXECUTING && call.execution?.deferred) {
      return this.finish(call, conversation, {
        outcome: "pending",
        retry: {
          decision: "await_late_result",
          allowed: true,
          autoRetry: false,
          attempt: call.attempt,
          maxAttempts: call.retry.maxAttempts,
          delayMs: 0,
          reason: "Same callId is still waiting for its late result",
        },
      });
    }
    if (call.state === CallState.COMPLETED) {
      const callRecordItem = {
        source: "call_record",
        currentCallId: call.id,
        callId: call.id,
        key: call.cacheKey,
        schemaVersion: call.resolved?.schemaVersion ?? null,
        reusable: true,
        reason: "duplicate_tool_call_id_idempotent_replay",
      };
      return this.finish(call, conversation, {
        outcome: "duplicate_replay",
        reusableResults: [callRecordItem, ...this.buildReusableResults(call, conversation)],
        retry: {
          decision: "idempotent_replay",
          allowed: false,
          autoRetry: false,
          attempt: call.attempt,
          maxAttempts: call.retry.maxAttempts,
          delayMs: 0,
          reason: "Tool call id already completed; the executor is not invoked again",
        },
      });
    }
    return this.finish(call, conversation, { outcome: `replay_${call.state}` });
  }

  finishFromPersist(call, conversation, persisted, options = {}) {
    if (!persisted.ok) {
      return this.finish(call, conversation, {
        outcome: "write_recoverable",
        lookup: options.lookup ?? null,
        retry: {
          decision: "recover_pending_write",
          allowed: true,
          autoRetry: true,
          attempt: call.attempt,
          maxAttempts: call.retry.maxAttempts,
          delayMs: 0,
          reason: "Tool executed and result is durable in the call record; only the conversation write failed",
        },
      });
    }
    return this.finish(call, conversation, {
      outcome: outcomeForState(call),
      lookup: options.lookup ?? null,
    });
  }

  buildReusableResults(call, conversation, lookup = null) {
    const items = [];
    const activeVersion = this.registry.state.tools[call.tool]?.activeVersion ?? null;

    if (call.state === CallState.COMPLETED && call.cacheKey) {
      const entry = this.cache.get(call.cacheKey);
      if (entry) {
        items.push({
          source: "result_cache",
          currentCallId: call.id,
          key: entry.key,
          callId: entry.callId,
          sourceCallId: call.sourceCallId ?? null,
          schemaVersion: entry.schemaVersion,
          epoch: entry.epoch,
          paramsHash: entry.paramsHash,
          reusable: true,
          reason: call.sourceCallId
            ? `cache_hit_result_from_${call.sourceCallId}`
            : "completed_result_cached_for_safe_reuse",
        });
      }
    } else if (lookup) {
      items.push({
        source: "cache_lookup",
        currentCallId: call.id,
        key: lookup.key,
        callId: lookup.entry?.callId ?? null,
        schemaVersion: lookup.entry?.schemaVersion ?? call.resolved?.schemaVersion ?? null,
        reusable: lookup.hit,
        reason: lookup.reason,
      });
    }

    for (const entry of this.cache.entriesForTool(call.tool)) {
      if (entry.key === call.cacheKey) continue;
      const invalidated = entry.valid === false;
      const staleEpoch = entry.epoch !== this.registry.epoch;
      const inactiveSchema = entry.schemaVersion !== activeVersion;
      if (invalidated || staleEpoch || inactiveSchema) {
        items.push({
          source: "result_cache",
          key: entry.key,
          callId: entry.callId,
          schemaVersion: entry.schemaVersion,
          epoch: entry.epoch,
          reusable: false,
          reason: invalidated
            ? entry.invalidation?.reason ?? "cache_invalidated"
            : inactiveSchema
              ? "schema_version_not_active"
              : "registry_epoch_mismatch",
        });
      }
    }

    return items;
  }

  defaultRetryDecision(call) {
    const base = {
      attempt: call.attempt,
      maxAttempts: call.retry.maxAttempts,
      delayMs: 0,
    };
    switch (call.state) {
      case CallState.COMPLETED:
        return { ...base, decision: "none", allowed: false, autoRetry: false, reason: "call_completed" };
      case CallState.RESULT_WRITE_FAILED:
        return {
          ...base,
          decision: "recover_pending_write",
          allowed: true,
          autoRetry: true,
          reason: "Durable result awaits conversation write recovery",
        };
      case CallState.VALIDATION_FAILED:
        return {
          ...base,
          decision: "resend_with_corrected_parameters",
          allowed: true,
          autoRetry: false,
          reason: "Fix parameters according to the active schema and explicit migration rules",
        };
      case CallState.SCHEMA_BLOCKED:
        return {
          ...base,
          decision: "clear_context_and_resend",
          allowed: true,
          autoRetry: false,
          reason: "No compatible migration path; clear the reported conversation ranges first",
        };
      case CallState.EXECUTING:
        return {
          ...base,
          decision: "await_late_result",
          allowed: true,
          autoRetry: false,
          reason: "Call is in flight or awaiting a late result",
        };
      case CallState.FAILED:
        return {
          ...base,
          decision: "retry_exhausted",
          allowed: false,
          autoRetry: false,
          reason: "All execution attempts exhausted",
        };
      default:
        return { ...base, decision: "none", allowed: false, autoRetry: false, reason: `state_${call.state}` };
    }
  }

  schemaSection(call, conversation, overrides = {}) {
    return {
      requestedTool: call.tool,
      conversationPinnedVersion:
        overrides.pinned !== undefined
          ? overrides.pinned
          : call.resolved &&
              Object.prototype.hasOwnProperty.call(call.resolved, "pinnedVersion")
            ? call.resolved.pinnedVersion
            : conversation.toolDefinitions?.[call.tool]?.version ?? null,
      activeVersion:
        overrides.activeVersion !== undefined
          ? overrides.activeVersion
          : this.registry.state.tools[call.tool]?.activeVersion ?? null,
      resolvedVersion: overrides.resolvedVersion ?? call.resolved?.schemaVersion ?? null,
      schemaHash: call.resolved?.schemaHash ?? null,
      migration: overrides.migration !== undefined
        ? overrides.migration
        : call.resolved?.migration
          ? { from: call.resolved.migration.from, to: call.resolved.migration.to, events: call.resolved.migration.events }
          : null,
      compatible: overrides.compatible !== undefined ? overrides.compatible : call.state !== CallState.SCHEMA_BLOCKED,
      incompatibilityReason: overrides.reason ?? null,
    };
  }

  finish(call, conversation, options = {}) {
    const activeVersion = this.registry.state.tools[call.tool]?.activeVersion ?? null;
    const clearRanges =
      options.clearRanges ?? this.planClearRanges(conversation, call.tool, activeVersion);
    const reusableResults =
      options.reusableResults ?? this.buildReusableResults(call, conversation, options.lookup ?? null);
    const retry = options.retry ?? this.defaultRetryDecision(call);
    const schema = options.schema ?? this.schemaSection(call, conversation);

    const report = {
      reportId: newId("rpt"),
      at: nowIso(),
      conversationId: conversation.id,
      callId: call.id,
      tool: call.tool,
      modelVersion: call.modelVersion,
      attempt: call.attempt,
      outcome: options.outcome ?? outcomeForState(call),
      callState: call.state,
      schema,
      reusableResults,
      clearRanges,
      retry,
      resultRef:
        call.state === CallState.COMPLETED
          ? {
              callId: call.id,
              cacheKey: call.cacheKey,
              messageId: call.write.messageId,
              duplicated: call.write.duplicated,
            }
          : null,
      error: options.error ?? call.error ?? null,
    };
    return this.emitReport(this.attachLatency(report));
  }
}
