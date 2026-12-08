import { IllegalTransitionError } from "./errors.js";
import { nowIso } from "./util.js";

export const CallState = Object.freeze({
  CREATED: "created",
  SCHEMA_BLOCKED: "schema_blocked",
  SCHEMA_RESOLVED: "schema_resolved",
  VALIDATING: "validating",
  VALIDATION_FAILED: "validation_failed",
  VALIDATED: "validated",
  EXECUTING: "executing",
  EXECUTED: "executed",
  RESULT_PERSISTING: "result_persisting",
  COMPLETED: "completed",
  RESULT_WRITE_FAILED: "result_write_failed",
  EXECUTION_FAILED: "execution_failed",
  FAILED: "failed",
});

const ALLOWED_TRANSITIONS = {
  [CallState.CREATED]: [CallState.SCHEMA_RESOLVED, CallState.SCHEMA_BLOCKED],
  [CallState.SCHEMA_BLOCKED]: [CallState.SCHEMA_RESOLVED, CallState.FAILED],
  [CallState.SCHEMA_RESOLVED]: [CallState.VALIDATING, CallState.SCHEMA_BLOCKED],
  [CallState.VALIDATING]: [CallState.VALIDATED, CallState.VALIDATION_FAILED],
  [CallState.VALIDATION_FAILED]: [CallState.SCHEMA_RESOLVED, CallState.FAILED],
  [CallState.VALIDATED]: [
    CallState.EXECUTING,
    CallState.EXECUTED,
    CallState.SCHEMA_BLOCKED,
  ],
  [CallState.EXECUTING]: [CallState.EXECUTED, CallState.EXECUTION_FAILED],
  [CallState.EXECUTED]: [CallState.RESULT_PERSISTING],
  [CallState.RESULT_PERSISTING]: [CallState.COMPLETED, CallState.RESULT_WRITE_FAILED],
  [CallState.RESULT_WRITE_FAILED]: [CallState.RESULT_PERSISTING, CallState.FAILED],
  [CallState.EXECUTION_FAILED]: [CallState.EXECUTING, CallState.FAILED],
  [CallState.COMPLETED]: [],
  [CallState.FAILED]: [],
};

export function canTransition(from, to) {
  return (ALLOWED_TRANSITIONS[from] ?? []).includes(to);
}

export function transition(call, to, options = {}) {
  const from = call.state;
  if (from !== to) {
    if (!canTransition(from, to)) {
      throw new IllegalTransitionError(from, to);
    }
    call.history.push({ at: nowIso(), from, to, reason: options.reason ?? null });
    call.state = to;
  }
  if (options.patch) Object.assign(call, options.patch);
  call.updatedAt = nowIso();
  return call;
}

export function createCallRecord(input) {
  const timestamp = nowIso();
  return {
    id: input.id,
    conversationId: input.conversationId,
    tool: input.tool,
    modelVersion: input.modelVersion ?? "unknown-model",
    attempt: 1,
    state: CallState.CREATED,
    rawArguments: input.rawArguments ?? {},
    resolved: null,
    validation: null,
    error: null,
    assistantMessageId: null,
    cacheKey: null,
    sourceCallId: null,
    execution: {
      result: null,
      error: null,
      startedAt: timestamp,
      finishedAt: null,
      deferred: false,
      deferredToken: null,
    },
    write: {
      status: "none",
      attempts: 0,
      messageId: null,
      lastError: null,
      pendingMessage: null,
      duplicated: false,
    },
    retry: { maxAttempts: input.maxAttempts ?? 3, history: [] },
    history: [{ at: timestamp, from: null, to: CallState.CREATED, reason: "call_created" }],
    route: input.route ?? null,
    createdAt: timestamp,
    updatedAt: timestamp,
    completedAt: null,
  };
}
