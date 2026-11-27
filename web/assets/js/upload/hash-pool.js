// Pool of hashing module workers (2–4, from hardwareConcurrency) + a single low-priority worker for
// whole-file SHA-256.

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
        else task.resolve({ hash: e.data.hash, sha256: e.data.sha256 ?? null, buffer: e.data.buffer });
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

  /** Read + hash a Blob slice in a worker → {hash: BLAKE3 hex, sha256: hex, buffer} (buffer = the chunk bytes). */
  hashBlob(blob) {
    return this.run({ blob });
  }

  /** BLAKE3 of raw bytes (ownership of the ArrayBuffer is transferred) → {hash, buffer}. */
  hashBytes(bytes) {
    return this.run({ bytes });
  }
}

/**
 * Whole-file SHA-256 (sha256sum-compatible), one file at a time in a dedicated worker so it runs
 * beside the chunk uploads without competing with them. `compute(file)` → {promise, cancel()}.
 */
export class FileSha256 {
  constructor() {
    this.worker = null;
    this.queue = [];
    this.current = null;
    this.seq = 0;
  }

  spawn() {
    const worker = new Worker(new URL('./sha256-worker.js', import.meta.url), { type: 'module', name: 'kioku-sha256' });
    worker.addEventListener('message', (e) => {
      const job = this.current;
      if (!job || e.data.id !== job.id) return;
      this.current = null;
      if (e.data.error) job.reject(new HashError(e.data.error, e.data.name));
      else if (e.data.canceled) job.reject(new HashError('Checksum canceled', 'AbortError'));
      else job.resolve(e.data.sha256);
      this.next();
    });
    worker.addEventListener('error', (e) => {
      e.preventDefault();
      worker.terminate();
      this.worker = null;
      const failed = [this.current, ...this.queue].filter(Boolean);
      this.current = null;
      this.queue = [];
      for (const job of failed) job.reject(new HashError(`Checksum worker failed: ${e.message || 'could not start'}`));
    });
    this.worker = worker;
    return worker;
  }

  next() {
    if (this.current || !this.queue.length) return;
    const job = this.queue.shift();
    this.current = job;
    (this.worker ?? this.spawn()).postMessage({ id: job.id, file: job.file });
  }

  compute(file) {
    let job;
    const promise = new Promise((resolve, reject) => {
      job = { id: ++this.seq, file, resolve, reject };
    });
    this.queue.push(job);
    this.next();
    const cancel = () => {
      const i = this.queue.indexOf(job);
      if (i >= 0) {
        this.queue.splice(i, 1);
        job.reject(new HashError('Checksum canceled', 'AbortError'));
      } else if (this.current === job) {
        this.worker?.postMessage({ id: job.id, cancel: true });
      }
    };
    // A canceled job's rejection is expected; keep it from surfacing as unhandled.
    promise.catch(() => {});
    return { promise, cancel };
  }
}

export function hexToBytes(hex, out, offset) {
  for (let i = 0; i < 32; i++) out[offset + i] = parseInt(hex.substr(i * 2, 2), 16);
}
