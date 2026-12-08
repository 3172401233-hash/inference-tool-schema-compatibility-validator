export const SEARCH_TOOL_V1 = Object.freeze({
  version: "1.0.0",
  note: "Initial search tool schema (query/limit/verbose).",
  schema: {
    type: "object",
    additionalProperties: false,
    required: ["query"],
    properties: {
      query: { type: "string", minLength: 1 },
      limit: { type: "integer", minimum: 1, maximum: 10 },
      verbose: { type: "boolean" },
    },
  },
});

export const SEARCH_TOOL_V2 = Object.freeze({
  version: "2.0.0",
  note: "Schema upgrade: query renamed to q; limit superseded by pageSize; verbose deleted.",
  schema: {
    type: "object",
    additionalProperties: false,
    required: ["q"],
    properties: {
      q: { type: "string", minLength: 1 },
      pageSize: { type: "integer", minimum: 1, maximum: 20 },
      includeSnippets: { type: "boolean" },
    },
  },
  migrations: [
    {
      from: "1.0.0",
      renames: [{ from: "query", to: "q" }],
      deletedFields: [
        {
          name: "limit",
          policy: "drop",
          note: "Superseded by pageSize with different bounds; value is intentionally not mapped.",
        },
        {
          name: "verbose",
          policy: "reject",
          note: "Verbose output was removed; callers must regenerate without this field.",
        },
      ],
    },
  ],
});

export const LONG_TASK_V1 = Object.freeze({
  version: "1.0.0",
  note: "Fake long-running job tool used to model late-arriving results.",
  schema: {
    type: "object",
    additionalProperties: false,
    required: ["taskId"],
    properties: {
      taskId: { type: "string", minLength: 1 },
      timeoutMs: { type: "integer", minimum: 0, maximum: 600000 },
    },
  },
});

export function seedRegistry(registry) {
  registry.registerVersion("search", SEARCH_TOOL_V1, {
    activate: true,
    reason: "seed:search-v1",
  });
  registry.registerVersion("long_task", LONG_TASK_V1, {
    activate: true,
    reason: "seed:long_task-v1",
  });
}
