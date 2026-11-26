// Pool of BLAKE3 hashing module workers (2–4, from hardwareConcurrency).

export class HashError extends Error {
  constructor(message, name) {
    super(message);
    this.name = name || 'HashError';
  }
}

export class HashPool {
  constructor(size = Math.min(4, Math.max(2, (navigator.hardwareConcurrency || 4) - 1))) {
    this.size = size;
    this.workers = []; // {worker, busy: task|null}
    this.queue = [];
    this.seq = 0;
  }

  spawn() {
    const worker = new Worker(new URL('./hash-worker.js', import.meta.url), { type: 'module', name: 'kioku-hasher' });
    const slot = { worker, task: null };
    worker.addEventListener('message', (e) => {
      const task = slot.task;
      slot.task = null;
      if (task && e.data.id === task.id) {
        if (e.data.error) task.reject(new HashError(e.data.error, e.data.name));
        else task.resolve({ hash: e.data.hash, buffer: e.data.buffer });
      }
      this.dispatch();
    });
    worker.addEventListener('error', (e) => {
      e.preventDefault();
      const task = slot.task;
      slot.task = null;
      worker.terminate();
      this.workers = this.workers.filter((w) => w !== slot);
      task?.reject(new HashError(`Hash worker failed: ${e.message || 'could not start'}`));
      this.dispatch();
    });
    this.workers.push(slot);
    return slot;
  }

  dispatch() {
    while (this.queue.length) {
      let slot = this.workers.find((w) => !w.task);
      if (!slot && this.workers.length < this.size) slot = this.spawn();
      if (!slot) return;
      const task = this.queue.shift();
      slot.task = task;
      if (task.blob) slot.worker.postMessage({ id: task.id, blob: task.blob });
      else slot.worker.postMessage({ id: task.id, bytes: task.bytes }, [task.bytes]);
    }
  }

  run(payload) {
    return new Promise((resolve, reject) => {
      this.queue.push({ id: ++this.seq, ...payload, resolve, reject });
      this.dispatch();
    });
  }

  /** Read + hash a Blob slice in a worker → {hash, buffer} (buffer = the chunk bytes). */
  hashBlob(blob) {
    return this.run({ blob });
  }

  /** Hash raw bytes (ownership of the ArrayBuffer is transferred) → {hash, buffer}. */
  hashBytes(bytes) {
    return this.run({ bytes });
  }
}

export function hexToBytes(hex, out, offset) {
  for (let i = 0; i < 32; i++) out[offset + i] = parseInt(hex.substr(i * 2, 2), 16);
}
