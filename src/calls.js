const CALLS_FILE = "calls.json";

export class CallStore {
  constructor(store) {
    this.store = store;
    this.state = store.readJson(CALLS_FILE, { calls: {} });
    if (!this.state.calls) this.state.calls = {};
  }

  save(call) {
    this.state.calls[call.id] = call;
    this.store.writeJson(CALLS_FILE, this.state);
    return call;
  }

  get(callId) {
    return this.state.calls[callId] ?? null;
  }

  all() {
    return Object.values(this.state.calls);
  }

  byState(state) {
    return this.all().filter((call) => call.state === state);
  }
}
