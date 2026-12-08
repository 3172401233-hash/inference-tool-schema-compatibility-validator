import { ToolRuntimeError } from "./errors.js";
import { hashValue, nowIso } from "./util.js";

const REGISTRY_FILE = "registry.json";
const MAX_EVENTS = 200;

export class ToolRegistry {
  constructor(store) {
    this.store = store;
    this.state =
      store.readJson(REGISTRY_FILE, null) ??
      { revision: 0, epoch: 0, tools: {}, events: [] };
  }

  persist() {
    this.store.writeJson(REGISTRY_FILE, this.state);
  }

  get epoch() {
    return this.state.epoch;
  }

  getTool(toolName) {
    const tool = this.state.tools[toolName];
    if (!tool) {
      throw new ToolRuntimeError("UNKNOWN_TOOL", `Tool '${toolName}' is not registered`);
    }
    return tool;
  }

  hasTool(toolName) {
    return Object.prototype.hasOwnProperty.call(this.state.tools, toolName);
  }

  registerVersion(toolName, versionDefinition, options = {}) {
    const version = versionDefinition.version;
    const definition = {
      ...versionDefinition,
      schemaHash: hashValue(versionDefinition.schema),
      registeredAt: versionDefinition.registeredAt ?? nowIso(),
    };

    let tool = this.state.tools[toolName];
    if (!tool) {
      tool = { name: toolName, activeVersion: null, versions: {} };
      this.state.tools[toolName] = tool;
    }
    if (tool.versions[version]) {
      throw new ToolRuntimeError(
        "VERSION_EXISTS",
        `Tool '${toolName}' schema version ${version} is already registered`,
        { tool: toolName, version },
      );
    }

    tool.versions[version] = definition;
    this.state.revision += 1;
    if (options.activate === true || tool.activeVersion === null) {
      this.activateInternal(tool, version, options.reason ?? "register_and_activate");
    }
    this.persist();
    return this.snapshot();
  }

  activate(toolName, version, options = {}) {
    const tool = this.getTool(toolName);
    if (!tool.versions[version]) {
      throw new ToolRuntimeError(
        "SCHEMA_VERSION_NOT_FOUND",
        `Tool '${toolName}' has no registered schema version ${version}`,
        { tool: toolName, version },
      );
    }
    this.activateInternal(tool, version, options.reason ?? "activate");
    this.persist();
    return this.snapshot();
  }

  rollback(toolName, version, options = {}) {
    return this.activate(toolName, version, {
      reason: `rollback:${options.reason ?? "schema_rollback"}`,
    });
  }

  activateInternal(tool, version, reason) {
    const previous = tool.activeVersion;
    if (previous === version) return;
    tool.activeVersion = version;
    this.state.epoch += 1;
    this.state.events.push({
      at: nowIso(),
      tool: tool.name,
      from: previous,
      to: version,
      reason,
      epoch: this.state.epoch,
    });
    if (this.state.events.length > MAX_EVENTS) {
      this.state.events = this.state.events.slice(-MAX_EVENTS);
    }
  }

  getActive(toolName) {
    const tool = this.getTool(toolName);
    const version = tool.activeVersion;
    if (!version) {
      throw new ToolRuntimeError("NO_ACTIVE_SCHEMA", `Tool '${toolName}' has no active schema`);
    }
    return this.getVersion(toolName, version);
  }

  getVersion(toolName, version) {
    const tool = this.getTool(toolName);
    const definition = tool.versions[version];
    if (!definition) {
      throw new ToolRuntimeError(
        "SCHEMA_VERSION_NOT_FOUND",
        `Tool '${toolName}' has no registered schema version ${version}`,
      );
    }
    return {
      tool: toolName,
      version,
      definition,
      schema: definition.schema,
      schemaHash: definition.schemaHash,
    };
  }

  snapshot() {
    return JSON.parse(JSON.stringify(this.state));
  }
}
