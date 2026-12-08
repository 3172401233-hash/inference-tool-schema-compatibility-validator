import { join } from "node:path";
import { ConversationWriteError } from "./errors.js";
import { KeyedMutex } from "./mutex.js";
import { newId, nowIso } from "./util.js";

const CONVERSATION_DIR = "conversations";

function deletePath(target, dottedPath) {
  const parts = dottedPath.split(".");
  let current = target;
  for (let index = 0; index < parts.length - 1; index += 1) {
    if (current === null || typeof current !== "object") return false;
    current = current[parts[index]];
  }
  if (current !== null && typeof current === "object") {
    const leaf = parts[parts.length - 1];
    if (Object.prototype.hasOwnProperty.call(current, leaf)) {
      delete current[leaf];
      return true;
    }
  }
  return false;
}

export class ConversationStore {
  constructor(store) {
    this.store = store;
    this.cache = new Map();
    this.faults = { toolResultWrites: 0 };
    this.writeLocks = new KeyedMutex();
  }

  fileFor(conversationId) {
    return join(CONVERSATION_DIR, `${encodeURIComponent(conversationId)}.json`);
  }

  get(conversationId) {
    if (this.cache.has(conversationId)) return this.cache.get(conversationId);
    const conversation = this.store.readJson(this.fileFor(conversationId), null);
    if (conversation) this.cache.set(conversationId, conversation);
    return conversation;
  }

  require(conversationId) {
    const conversation = this.get(conversationId);
    if (!conversation) {
      throw new Error(`Conversation '${conversationId}' does not exist`);
    }
    return conversation;
  }

  create(input = {}) {
    const id = input.id ?? newId("conv");
    if (this.get(id)) {
      const error = new Error(`Conversation '${id}' already exists`);
      error.code = "CONVERSATION_EXISTS";
      throw error;
    }
    const conversation = {
      id,
      modelVersion: input.modelVersion ?? "unknown-model",
      createdAt: nowIso(),
      updatedAt: nowIso(),
      messages: input.messages ?? [],
      toolDefinitions: input.toolDefinitions ?? {},
      parameterCache: input.parameterCache ?? {},
      schemaHistory: input.schemaHistory ?? [],
      schemaInvalidations: input.schemaInvalidations ?? [],
    };
    this.save(conversation);
    return conversation;
  }

  save(conversation) {
    conversation.updatedAt = nowIso();
    this.store.writeJson(this.fileFor(conversation.id), conversation);
    this.cache.set(conversation.id, conversation);
    return conversation;
  }

  touchModel(conversation, modelVersion) {
    if (modelVersion && conversation.modelVersion !== modelVersion) {
      conversation.modelVersion = modelVersion;
      this.save(conversation);
    }
  }

  appendMessage(conversationId, message) {
    const conversation = this.require(conversationId);
    const stored = { id: newId("msg"), at: nowIso(), ...message };
    conversation.messages.push(stored);
    this.save(conversation);
    return stored;
  }

  appendToolResult(
    conversationId,
    { toolCallId, name, content, schemaVersion, resultCacheKey = null },
  ) {
    const conversation = this.require(conversationId);
    const existing = conversation.messages.find(
      (message) => message.role === "tool" && message.toolCallId === toolCallId,
    );
    if (existing) {
      return { message: existing, duplicated: true };
    }

    if (this.faults.toolResultWrites > 0) {
      this.faults.toolResultWrites -= 1;
      throw new ConversationWriteError(new Error("Injected failure while writing tool result"));
    }

    const message = {
      id: newId("msg"),
      role: "tool",
      toolCallId,
      name,
      content,
      schemaVersion,
      resultCacheKey,
      at: nowIso(),
    };
    conversation.messages.push(message);
    this.save(conversation);
    return { message, duplicated: false };
  }

  injectToolResultWriteFaults(times = 1) {
    this.faults.toolResultWrites += times;
  }

  invalidateSchema(conversationId, entry) {
    return this.writeLocks.runExclusive(conversationId, () => {
      const conversation = this.require(conversationId);
      if (!Array.isArray(conversation.schemaInvalidations)) {
        conversation.schemaInvalidations = [];
      }
      const duplicate = conversation.schemaInvalidations.some(
        (item) =>
          item.tool === entry.tool &&
          item.pinnedVersion === entry.pinnedVersion &&
          item.activeVersion === entry.activeVersion &&
          item.epoch === entry.epoch &&
          item.status === "open",
      );
      if (duplicate) return conversation;
      conversation.schemaInvalidations.push({
        id: entry.id ?? newId("inv"),
        at: entry.at ?? nowIso(),
        tool: entry.tool,
        pinnedVersion: entry.pinnedVersion ?? null,
        activeVersion: entry.activeVersion ?? null,
        epoch: entry.epoch ?? null,
        reason: entry.reason ?? "schema_invalidated",
        status: "open",
        resolvedAt: null,
        resolution: null,
      });
      this.save(conversation);
      return conversation;
    });
  }

  openInvalidation(conversationId, toolName) {
    const conversation = this.get(conversationId);
    if (!conversation || !Array.isArray(conversation.schemaInvalidations)) return null;
    return (
      conversation.schemaInvalidations.find(
        (entry) => entry.tool === toolName && entry.status === "open",
      ) ?? null
    );
  }

  resolveInvalidations(conversationId, toolName, options = {}) {
    return this.writeLocks.runExclusive(conversationId, () => {
      const conversation = this.require(conversationId);
      if (!Array.isArray(conversation.schemaInvalidations)) return [];
      const resolved = [];
      for (const entry of conversation.schemaInvalidations) {
        if (entry.status !== "open") continue;
        if (toolName && entry.tool !== toolName) continue;
        entry.status = "resolved";
        entry.resolvedAt = nowIso();
        entry.resolution = options.resolution ?? "clear_ranges_applied";
        resolved.push(entry);
      }
      if (resolved.length > 0) this.save(conversation);
      return resolved;
    });
  }

  listConversations() {
    return [...this.cache.values()];
  }

  clearRanges(conversationId, ranges) {
    return this.writeLocks.runExclusive(conversationId, () => {
      const conversation = this.require(conversationId);
      const removedMessageIds = [];
      const clearedPaths = [];

    for (const range of ranges ?? []) {
      if (range.kind === "messages") {
        const ids = new Set(range.messageIds ?? []);
        if (range.fromMessageId && range.toMessageId) {
          const start = conversation.messages.findIndex(
            (message) => message.id === range.fromMessageId,
          );
          const end = conversation.messages.findIndex(
            (message) => message.id === range.toMessageId,
          );
          if (start >= 0 && end >= start) {
            for (let index = start; index <= end; index += 1) {
              ids.add(conversation.messages[index].id);
            }
          }
        }
        const before = conversation.messages.length;
        conversation.messages = conversation.messages.filter((message) => !ids.has(message.id));
        if (conversation.messages.length < before) {
          removedMessageIds.push(...[...ids].filter((id) => !conversation.messages.some((m) => m.id === id)));
        }
      } else if (range.kind === "state_section") {
        if (range.path && deletePath(conversation, range.path)) {
          clearedPaths.push(range.path);
        }
      }
    }

    const clearedTools = new Set();
    for (const path of clearedPaths) {
      if (path.startsWith("toolDefinitions.")) {
        clearedTools.add(path.slice("toolDefinitions.".length));
      }
    }
    for (const range of ranges ?? []) {
      if (range.kind === "messages" && Array.isArray(range.callIds) && range.callIds.length > 0) {
        const toolName = this.toolNameOfCall(conversation, range.callIds[0]);
        if (toolName) clearedTools.add(toolName);
      }
    }

    const resolvedInvalidations = [];
    if (clearedTools.size > 0 && Array.isArray(conversation.schemaInvalidations)) {
      for (const entry of conversation.schemaInvalidations) {
        if (entry.status !== "open" || !clearedTools.has(entry.tool)) continue;
        entry.status = "resolved";
        entry.resolvedAt = nowIso();
        entry.resolution = "clear_ranges_applied";
        resolvedInvalidations.push(entry.id);
      }
    }

      this.save(conversation);
      return {
        conversationId,
        appliedRanges: (ranges ?? []).length,
        removedMessageIds,
        clearedPaths,
        resolvedInvalidations,
      };
    });
  }

  toolNameOfCall(conversation, callId) {
    for (const [cacheCallId, entry] of Object.entries(conversation.parameterCache ?? {})) {
      if (cacheCallId === callId && entry.tool) return entry.tool;
    }
    for (const message of conversation.messages ?? []) {
      if (message.role !== "assistant" || !Array.isArray(message.toolCalls)) continue;
      const match = message.toolCalls.find((toolCall) => toolCall.id === callId);
      if (match) return match.name;
    }
    return null;
  }
}
