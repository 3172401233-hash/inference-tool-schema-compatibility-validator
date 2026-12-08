export class ToolRuntimeError extends Error {
  constructor(code, message, details = {}) {
    super(message);
    this.name = "ToolRuntimeError";
    this.code = code;
    this.details = details;
  }
}

export class MigrationBlockedError extends ToolRuntimeError {
  constructor(code, message, details = {}) {
    super(code, message, details);
    this.name = "MigrationBlockedError";
  }
}

export class IllegalTransitionError extends ToolRuntimeError {
  constructor(from, to) {
    super(
      "ILLEGAL_TRANSITION",
      `Illegal call state transition: ${from ?? "(none)"} -> ${to}`,
      { from, to },
    );
    this.name = "IllegalTransitionError";
  }
}

export class ConversationWriteError extends ToolRuntimeError {
  constructor(cause) {
    super(
      "CONVERSATION_WRITE_FAILED",
      "Failed to append the tool result to the persisted conversation",
      { cause: cause?.message ?? String(cause) },
    );
    this.name = "ConversationWriteError";
    this.cause = cause;
  }
}
