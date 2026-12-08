import { nowIso, sha256, stableStringify } from "./util.js";

const CACHE_FILE = "result-cache.json";
const DEFAULT_RETENTION_MS = 30_000;
const MAX_SWEEP = 1_000;

function epochMs(isoTimestamp) {
  const value = Date.parse(isoTimestamp);
  return Number.isFinite(value) ? value : Date.now();
}

export class ResultCache {
  constructor(store, options = {}) {
    this.store = store;
    this.state = store.readJson(CACHE_FILE, { entries: {} });
    if (!this.state.entries) this.state.entries = {};
    this.retentionMs = options.cacheRetentionMs ?? DEFAULT_RETENTION_MS;
    this.lastSweepAt = null;
  }

  persist() {
    this.store.writeJson(CACHE_FILE, this.state);
  }

  keyFor({ tool, schemaVersion, schemaHash, params }) {
    return `rc_${sha256(
      stableStringify([tool, schemaVersion, schemaHash, params]),
    )}`;
  }

  lookup(query) {
    const key = this.keyFor(query);
    const entry = this.state.entries[key] ?? null;
    if (!entry) {
      return { hit: false, key, entry: null, reason: "cache_miss" };
    }
    if (entry.valid === false) {
      return {
        hit: false,
        key,
        entry,
        reason: entry.invalidation?.reason ?? "cache_invalidated",
      };
    }
    if (entry.epoch !== query.epoch) {
      return { hit: false, key, entry, reason: "epoch_mismatch" };
    }
    if (entry.schemaVersion !== query.schemaVersion || entry.schemaHash !== query.schemaHash) {
      return { hit: false, key, entry, reason: "schema_mismatch" };
    }
    if (entry.status !== "completed") {
      return { hit: false, key, entry, reason: `status_${entry.status}` };
    }
    return { hit: true, key, entry, reason: "hit" };
  }

  put(entry) {
    this.state.entries[entry.key] = entry;
    this.persist();
    this.maybeSweep();
    return entry;
  }

  get(key) {
    return this.state.entries[key] ?? null;
  }

  entriesForTool(toolName) {
    return Object.values(this.state.entries).filter((entry) => entry.tool === toolName);
  }

  invalidateTool(toolName, options = {}) {
    let count = 0;
    for (const entry of Object.values(this.state.entries)) {
      if (entry.tool !== toolName || entry.valid === false) continue;
      entry.valid = false;
      entry.invalidatedAt = nowIso();
      entry.invalidation = {
        reason: options.reason ?? "invalidated",
        at: entry.invalidatedAt,
      };
      count += 1;
    }
    if (count > 0) this.persist();
    this.maybeSweep({ force: true });
    return count;
  }

  stats() {
    const entries = Object.values(this.state.entries);
    return {
      total: entries.length,
      valid: entries.filter((entry) => entry.valid !== false).length,
      invalid: entries.filter((entry) => entry.valid === false).length,
    };
  }

  expiredAt(entry, nowMs = Date.now()) {
    if (entry.valid !== false) return null;
    if (!entry.invalidatedAt) return null;
    const invalidatedAt = epochMs(entry.invalidatedAt);
    const expiresAt = invalidatedAt + this.retentionMs;
    return nowMs >= expiresAt ? new Date(expiresAt).toISOString() : null;
  }

  maybeSweep(options = {}) {
    const nowMs = Date.now();
    if (
      !options.force &&
      this.lastSweepAt !== null &&
      nowMs - this.lastSweepAt < this.retentionMs
    ) {
      return { removed: [], forced: false };
    }
    this.lastSweepAt = nowMs;
    return this.sweep({ nowMs, force: options.force === true });
  }

  sweep(options = {}) {
    const nowMs = options.nowMs ?? Date.now();
    const removed = [];
    for (const [key, entry] of Object.entries(this.state.entries)) {
      if (removed.length >= MAX_SWEEP) break;
      const expiredAt = this.expiredAt(entry, nowMs);
      if (!expiredAt) continue;
      delete this.state.entries[key];
      removed.push({
        key,
        tool: entry.tool,
        callId: entry.callId,
        schemaVersion: entry.schemaVersion,
        expiredAt,
      });
    }
    if (removed.length > 0) this.persist();
    return { removed, forced: options.force === true, retentionMs: this.retentionMs };
  }

  purgeInvalidated(toolName = null) {
    const removed = [];
    for (const [key, entry] of Object.entries(this.state.entries)) {
      if (entry.valid !== false) continue;
      if (toolName && entry.tool !== toolName) continue;
      delete this.state.entries[key];
      removed.push({ key, tool: entry.tool, callId: entry.callId });
    }
    if (removed.length > 0) this.persist();
    return removed;
  }
}
