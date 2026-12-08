export const MOCK_EXECUTORS = {
  async search(params) {
    const query = params.q ?? params.query ?? "";
    const pageSize = params.pageSize ?? params.limit ?? 5;
    return {
      ok: true,
      tool: "search",
      mocked: true,
      query,
      pageSize,
      results: [
        {
          id: "mock-r1",
          title: `Mock result for '${query}' #1`,
          snippet: `Local fake result for '${query}' (no network access, no real search).`,
        },
        {
          id: "mock-r2",
          title: `Mock result for '${query}' #2`,
          snippet: `Second local fake result for '${query}'.`,
        },
      ].slice(0, Math.max(1, Math.min(2, Number(pageSize) || 1))),
    };
  },

  async long_task(params, context) {
    return {
      deferred: true,
      token: `longjob_${context.callId}`,
      taskId: params.taskId,
      acceptedAt: new Date().toISOString(),
    };
  },
};
