import { MigrationBlockedError } from "./errors.js";
import { compareVersions } from "./version.js";

export function buildMigrationPlan(registry, toolName, fromVersion, toVersion) {
  const tool = registry.getTool(toolName);
  if (fromVersion === toVersion) {
    return { tool: toolName, from: fromVersion, to: toVersion, steps: [] };
  }

  const versions = Object.keys(tool.versions).sort(compareVersions);
  if (!versions.includes(fromVersion) || !versions.includes(toVersion)) {
    throw new MigrationBlockedError(
      "MIGRATION_VERSION_UNKNOWN",
      `Cannot migrate ${toolName}: version ${fromVersion} -> ${toVersion} is not registered`,
      { tool: toolName, from: fromVersion, to: toVersion },
    );
  }
  if (compareVersions(fromVersion, toVersion) > 0) {
    throw new MigrationBlockedError(
      "NO_MIGRATION_PATH",
      `No backward migration rule exists for ${toolName} ${fromVersion} -> ${toVersion}; old conversation must not be silently remapped`,
      { tool: toolName, from: fromVersion, to: toVersion },
    );
  }

  const steps = [];
  let current = fromVersion;
  let guard = 0;
  while (current !== toVersion) {
    guard += 1;
    if (guard > versions.length + 1) {
      throw new MigrationBlockedError("MIGRATION_CYCLE", `Migration chain for ${toolName} contains a cycle`);
    }
    const candidates = versions.filter(
      (version) =>
        compareVersions(version, current) > 0 && compareVersions(version, toVersion) <= 0,
    );
    let match = null;
    for (const version of candidates) {
      const rules = tool.versions[version].migrations ?? [];
      const rule = rules.find((candidate) => candidate.from === current);
      if (rule) {
        match = { version, rule };
        break;
      }
    }
    if (!match) {
      throw new MigrationBlockedError(
        "NO_MIGRATION_PATH",
        `No explicit migration rule for ${toolName} ${current} -> a newer schema; refusing silent mapping to ${toVersion}`,
        { tool: toolName, from: current, to: toVersion },
      );
    }
    steps.push({ to: match.version, rule: match.rule });
    current = match.version;
  }

  return { tool: toolName, from: fromVersion, to: toVersion, steps };
}

export function applyMigrationPlan(rawParams, plan) {
  let params = { ...(rawParams ?? {}) };
  const events = [];

  for (const step of plan.steps) {
    const rule = step.rule;

    for (const rename of rule.renames ?? []) {
      if (!Object.prototype.hasOwnProperty.call(params, rename.from)) continue;
      const value = params[rename.from];
      if (
        Object.prototype.hasOwnProperty.call(params, rename.to) &&
        params[rename.to] !== undefined &&
        params[rename.to] !== value
      ) {
        throw new MigrationBlockedError(
          "RENAME_TARGET_CONFLICT",
          `Migration rename '${rename.from}' -> '${rename.to}' conflicts with an existing different value`,
          { rename, via: step.to },
        );
      }
      const rest = { ...params };
      delete rest[rename.from];
      params = { ...rest, [rename.to]: value };
      events.push({ type: "rename", from: rename.from, to: rename.to, via: step.to });
    }

    for (const deletedField of rule.deletedFields ?? []) {
      if (!Object.prototype.hasOwnProperty.call(params, deletedField.name)) continue;
      if (deletedField.policy === "reject") {
        throw new MigrationBlockedError(
          "DELETED_FIELD",
          `Field '${deletedField.name}' was deleted in schema ${step.to} and its explicit migration policy is 'reject'`,
          { field: deletedField.name, policy: deletedField.policy, rule: deletedField, via: step.to },
        );
      }
      if (deletedField.policy === "drop") {
        const rest = { ...params };
        delete rest[deletedField.name];
        params = rest;
        events.push({
          type: "delete_drop",
          field: deletedField.name,
          policy: "drop",
          via: step.to,
        });
        continue;
      }
      throw new MigrationBlockedError(
        "UNKNOWN_DELETION_POLICY",
        `Unknown deletion policy '${deletedField.policy}' for field '${deletedField.name}'`,
        { field: deletedField.name, policy: deletedField.policy },
      );
    }
  }

  return { params, events };
}
