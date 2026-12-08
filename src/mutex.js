export class KeyedMutex {
  constructor() {
    this.queues = new Map();
  }

  async runExclusive(key, task) {
    const previousTail = this.queues.get(key) ?? Promise.resolve();
    let release;
    const tail = new Promise((resolve) => {
      release = resolve;
    });
    this.queues.set(key, previousTail.then(() => tail));
    await previousTail;
    try {
      return await task();
    } finally {
      release();
      if (this.queues.get(key) === tail) {
        this.queues.delete(key);
      }
    }
  }

  hasWaiters(key) {
    return this.queues.has(key);
  }
}

export class SyncLock {
  constructor() {
    this.held = false;
  }

  run(task) {
    if (this.held) {
      throw new Error("SyncLock re-entered; registry mutations must not nest");
    }
    this.held = true;
    try {
      return task();
    } finally {
      this.held = false;
    }
  }
}

export class InFlightRegistry {
  constructor() {
    this.pending = new Map();
  }

  get(key) {
    return this.pending.get(key) ?? null;
  }

  join(key) {
    return this.pending.get(key) ?? null;
  }

  start(key, promise) {
    this.pending.set(key, promise);
    promise.then(
      () => this.finish(key, promise),
      () => this.finish(key, promise),
    );
  }

  finish(key, promise) {
    if (this.pending.get(key) === promise) {
      this.pending.delete(key);
    }
  }

  get size() {
    return this.pending.size;
  }
}
