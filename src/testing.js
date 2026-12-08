import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ToolRuntime } from "./index.js";

export function createTempRuntime(options = {}) {
  const dir = mkdtempSync(join(tmpdir(), "uid72018-test-"));
  const runtime = new ToolRuntime({ dataDir: dir, retryDelayMs: 0, ...options });
  return {
    dir,
    runtime,
    cleanup() {
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

export function messagesForCall(conversation, callId) {
  return conversation.messages.filter(
    (message) =>
      message.toolCallId === callId ||
      (Array.isArray(message.toolCalls) &&
        message.toolCalls.some((toolCall) => toolCall.id === callId)),
  );
}
