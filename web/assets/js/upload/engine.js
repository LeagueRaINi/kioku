// Chunked, resumable, integrity-verified upload engine (contract §6/§7).
//
// Flow per file: POST /api/uploads (only when the file reaches the front of the queue) → for every
// chunk: read + BLAKE3 in a worker → PUT with X-Chunk-Hash (XHR for byte progress) → root hash over
// the concatenated chunk digests → POST complete → poll GET /api/files/{id} until verified/corrupt.

import { get, post, del, ApiError, parseErrorBody, errorMessage, notifyUnauthorized } from '../api.js';
import { storageGet, storageSet } from '../dom.js';
import { store, emit, refreshUsageSoon } from '../state.js';
import { HashPool, FileSha256, HashError, hexToBytes } from './hash-pool.js';

const MAX_ACTIVE_FILES = 3;
const MAX_INFLIGHT = 4;
const MAX_BUFFERS = 6;
const MAX_ATTEMPTS = 6;
const MAX_POLLS = 4;
const MAX_RESYNCS = 3;
// Verification polling stops after this long plus the time to re-read the file at 4 MiB/s.
const VERIFY_WAIT = 10 * 60 * 1000;
const VERIFY_BYTES_PER_MS = (4 * 1024 * 1024) / 1000;
const RESUME_KEY = 'kioku.uploads.resume';
const RESUME_MAX_AGE = 7 * 86400 * 1000;

export const BUSY_STATES = new Set(['queued', 'preparing', 'uploading', 'finalizing']);
const ACTIVE_STATES = new Set(['preparing', 'uploading', 'finalizing']);
export const FINISHED_STATES = new Set(['verified', 'corrupt', 'canceled']);
const PAUSABLE = new Set(['queued', 'preparing', 'uploading']);
const CANCELABLE = new Set(['queued', 'preparing', 'uploading', 'finalizing', 'paused', 'failed']);

class StaleError extends Error {
  constructor() {
    super('stale');
    this.name = 'StaleError';
  }
}

function isRetryable(err) {
  if (!(err instanceof ApiError)) return false;
  return err.status === 0 || err.status === 408 || err.status === 425 || err.status === 429 || err.status >= 500;
}

/** For `.catch`: a 404 answer becomes null, every other error is rethrown. */
function notFound(err) {
  if (err.status === 404) return null;
  throw err;
}

function backoff(attempt) {
  const base = Math.min(30000, 1000 * 2 ** attempt);
  return base * (0.5 + Math.random() * 0.5);
}

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

function waitOnline() {
  if (navigator.onLine) return Promise.resolve();
  return new Promise((r) => window.addEventListener('online', () => r(), { once: true }));
}

function readErrorMessage(err) {
  if (err && (err.name === 'NotReadableError' || err.name === 'NotFoundError' || err.name === 'SecurityError')) {
    return 'Could not read the file — it may have been moved, deleted or modified. Select it again to retry.';
  }
  return `Hashing failed: ${err?.message || err}`;
}

// Direct-to-bucket uploads, tracked per bucket origin for this page session: an origin lands in
// `blockedOrigins` once the bucket turned out to be unreachable from the browser (CORS / ETag not
// exposed) → uploads to it relay through the server; in `provenOrigins` once a direct PUT returned a
// readable ETag (later network errors to it are just errors). Per origin, because the default
// backend can change while the page stays open.
const blockedOrigins = new Set();
const provenOrigins = new Set();

function originOf(url) {
  try {
    return new URL(url, location.href).origin;
  } catch {
    return url;
  }
}

/** Headers a page may not set on XHR (the browser derives them; setting them only logs an error). */
const FORBIDDEN_HEADERS = new Set(['content-length', 'host', 'connection', 'keep-alive', 'transfer-encoding', 'te', 'trailer', 'upgrade', 'expect', 'date', 'origin', 'referer', 'cookie', 'cookie2', 'via', 'accept-charset', 'accept-encoding', 'access-control-request-headers', 'access-control-request-method', 'dnt']);

/** S3-style error code from an XML error body (`<Code>BadDigest</Code>`), if readable. */
function bucketErrorCode(text) {
  const m = /<Code>([^<]+)<\/Code>/.exec(text || '');
  return m ? m[1] : '';
}

let taskSeq = 0;
let groupSeq = 0;

export class UploadTask {
  constructor(file, path, folderId, group) {
    this.id = ++taskSeq;
    this.file = file;
    this.path = path;
    this.name = path.split('/').pop() || file.name;
    this.size = file.size;
    this.folderId = folderId;
    this.group = group;
    this.fingerprint = `${folderId ?? ''}|${path}|${file.size}|${file.lastModified}`;
    this.state = 'queued';
    this.error = '';
    this.errorCode = '';
    this.pauseReason = '';
    this.uploadId = null;
    this.chunkSize = 0;
    this.chunkCount = 0;
    this.chunkState = null; // Uint8Array: 0 pending, 1 working, 2 done
    this.digests = null; // hex digest per chunk
    this.remote = new Set(); // chunks already stored server-side that still need a local hash
    this.cursor = 0;
    this.retry = [];
    this.doneChunks = 0;
    this.confirmed = 0; // bytes the server holds
    this.inflight = new Map(); // chunk index → bytes sent so far
    this.xhrs = new Set();
    this.attempts = new Map();
    this.gen = 0;
    this.speed = 0;
    this.lastBytes = 0;
    this.fileRecord = null;
    this.pollDelay = 1000;
    this.nextPoll = 0;
    this.pollUntil = 0;
    this.unverified = false; // polling stopped while the server still reported `verifying`
    this.polling = false;
    this.direct = false; // chunks go browser → bucket (presign / PUT / commit)
    this.bucketChecksums = false; // the bucket verifies on upload; completion comes back `verified`
    this.shaJob = null; // whole-file SHA-256 {promise, cancel}
    this.resyncs = 0; // consecutive `incomplete_upload` answers to `complete`
  }

  /** Bytes transferred (confirmed + in flight), for progress. */
  get sent() {
    if (this.state === 'verifying' || this.state === 'verified' || this.state === 'corrupt') return this.size;
    let s = this.confirmed;
    for (const v of this.inflight.values()) s += v;
    return Math.min(s, this.size);
  }

  get progress() {
    if (!this.size) return this.state === 'verifying' || this.state === 'verified' || this.state === 'corrupt' ? 1 : 0;
    return this.sent / this.size;
  }

  chunkLength(i) {
    const start = i * this.chunkSize;
    return Math.max(0, Math.min(this.chunkSize, this.size - start));
  }
}

export class UploadGroup {
  constructor(name, folderId) {
    this.id = ++groupSeq;
    this.name = name;
    this.folderId = folderId;
    this.tasks = [];
    this.expanded = false;
  }
}

export class UploadManager extends EventTarget {
  constructor() {
    super();
    this.tasks = [];
    this.groups = new Set();
    this.queue = [];
    this.active = new Set();
    this.busyCount = 0;
    this.buffers = 0;
    this.inflightCount = 0;
    this.sendQueue = [];
    this.pollSet = new Set();
    this.pollsInflight = 0;
    this.pollTimer = 0;
    this.pumpScheduled = false;
    this.authPaused = false;
    this.pool = null;
    this.wakeLock = null;
    this.wakeLockPending = false;
    this.totalSpeed = 0;
    this.ticker = 0;
    this.lastTick = 0;

    window.addEventListener('beforeunload', (e) => {
      if (this.busyCount > 0) {
        e.preventDefault();
        e.returnValue = '';
      }
    });
    document.addEventListener('visibilitychange', () => this.updateWakeLock());
    this.pruneResume();
  }

  // ───────────── resume map (localStorage) ─────────────
  resumeMap() {
    return storageGet(RESUME_KEY, {}) || {};
  }

  remember(task) {
    const map = this.resumeMap();
    map[task.fingerprint] = { id: task.uploadId, t: Date.now() };
    storageSet(RESUME_KEY, map);
  }

  forget(task) {
    const map = this.resumeMap();
    if (map[task.fingerprint]) {
      delete map[task.fingerprint];
      storageSet(RESUME_KEY, map);
    }
  }

  pruneResume() {
    const map = this.resumeMap();
    const now = Date.now();
    let changed = false;
    for (const [k, v] of Object.entries(map)) {
      if (!v || typeof v.id !== 'string' || now - (v.t || 0) > RESUME_MAX_AGE) {
        delete map[k];
        changed = true;
      }
    }
    if (changed) storageSet(RESUME_KEY, map);
  }

  // ───────────── public API ─────────────

  /**
   * Queue files. entries: [{file, path}] where path is relative ('a/b/c.txt').
   * Paths containing '/' are grouped by their top-level folder.
   * Returns {added, skipped, resumed}.
   */
  addFiles(entries, folderId) {
    const byFingerprint = new Map();
    for (const t of this.tasks) if (!FINISHED_STATES.has(t.state)) byFingerprint.set(t.fingerprint, t);
    const groups = new Map();
    let added = 0;
    let skipped = 0;
    let resumed = 0;
    for (const { file, path } of entries) {
      const clean = path.split('/').filter(Boolean).join('/') || file.name;
      const fp = `${folderId ?? ''}|${clean}|${file.size}|${file.lastModified}`;
      const existing = byFingerprint.get(fp);
      if (existing) {
        if (existing.state === 'paused' || existing.state === 'failed') {
          existing.file = file;
          this.dropSha(existing);
          this.resume(existing);
          resumed++;
        } else skipped++;
        continue;
      }
      let group = null;
      const slash = clean.indexOf('/');
      if (slash > 0) {
        const top = clean.slice(0, slash);
        group = groups.get(top);
        if (!group) {
          group = new UploadGroup(top, folderId);
          groups.set(top, group);
          this.groups.add(group);
        }
      }
      const task = new UploadTask(file, clean, folderId, group);
      group?.tasks.push(task);
      this.tasks.push(task);
      this.queue.push(task);
      this.busyCount++;
      byFingerprint.set(fp, task);
      added++;
    }
    if (added) this.structureChanged();
    this.schedule();
    return { added, skipped, resumed };
  }

  pause(task, reason = '') {
    const allowFinalizing = reason === 'auth' && task.state === 'finalizing';
    if (!PAUSABLE.has(task.state) && !allowFinalizing) return;
    this.halt(task);
    task.pauseReason = reason;
    this.setState(task, 'paused');
    this.schedule();
  }

  resume(task) {
    if (task.state !== 'paused' && task.state !== 'failed') return;
    if (task.errorCode === 'root_hash_mismatch') {
      this.restart(task);
      return;
    }
    task.error = '';
    task.errorCode = '';
    task.pauseReason = '';
    this.setState(task, 'queued');
    this.queue.push(task);
    this.schedule();
  }

  cancel(task) {
    if (!CANCELABLE.has(task.state)) return;
    this.halt(task);
    this.dropSha(task);
    // A task re-added from an earlier page session knows its session only from the resume map.
    const id = task.uploadId || this.resumeMap()[task.fingerprint]?.id;
    this.setState(task, 'canceled');
    this.forget(task);
    task.uploadId = null;
    task.chunkState = null;
    task.digests = null;
    task.remote.clear();
    if (id) this.discard(`/api/uploads/${encodeURIComponent(id)}`);
    this.schedule();
  }

  /** Abort the server session and upload the file again from scratch. */
  restart(task) {
    if (!['failed', 'paused'].includes(task.state)) return;
    this.halt(task);
    this.dropSha(task);
    const id = task.uploadId;
    this.forget(task);
    task.uploadId = null;
    task.chunkState = null;
    task.digests = null;
    task.remote.clear();
    task.confirmed = 0;
    task.error = '';
    task.errorCode = '';
    task.pauseReason = '';
    if (id) this.discard(`/api/uploads/${encodeURIComponent(id)}`);
    this.setState(task, 'queued');
    this.queue.push(task);
    this.schedule();
  }

  pauseAll() {
    for (const t of this.tasks) if (PAUSABLE.has(t.state)) this.pause(t);
  }

  resumeAll() {
    for (const t of this.tasks) if (t.state === 'paused' || (t.state === 'failed' && t.errorCode !== 'root_hash_mismatch')) this.resume(t);
  }

  cancelAll() {
    for (const t of this.tasks) if (CANCELABLE.has(t.state)) this.cancel(t);
  }

  pauseGroup(group) {
    for (const t of group.tasks) if (PAUSABLE.has(t.state)) this.pause(t);
  }

  resumeGroup(group) {
    for (const t of group.tasks) if (t.state === 'paused' || t.state === 'failed') this.resume(t);
  }

  cancelGroup(group) {
    for (const t of group.tasks) if (CANCELABLE.has(t.state)) this.cancel(t);
  }

  /** Remove verified, corrupt and canceled rows, and stored files whose verification is no longer followed. */
  clearFinished() {
    const done = (t) => FINISHED_STATES.has(t.state) || t.unverified;
    const keep = this.tasks.filter((t) => !done(t));
    if (keep.length === this.tasks.length) return;
    this.tasks = keep;
    for (const g of [...this.groups]) {
      g.tasks = g.tasks.filter((t) => !done(t));
      if (!g.tasks.length) this.groups.delete(g);
    }
    this.structureChanged();
  }

  /** Called after a successful sign-in: resume what a 401 paused. */
  resumeAfterAuth() {
    this.authPaused = false;
    this.dispatchEvent(new Event('signedin'));
    for (const t of this.tasks) if (t.state === 'paused' && t.pauseReason === 'auth') this.resume(t);
    this.schedulePoll(0);
  }

  get isBusy() {
    return this.busyCount > 0;
  }

  // ───────────── internals ─────────────

  changed() {
    this.dispatchEvent(new Event('change'));
  }

  structureChanged() {
    this.dispatchEvent(new Event('structure'));
    this.changed();
  }

  setState(task, state) {
    const prev = task.state;
    if (prev === state) return;
    if (BUSY_STATES.has(prev)) this.busyCount--;
    if (BUSY_STATES.has(state)) this.busyCount++;
    if (ACTIVE_STATES.has(state)) this.active.add(task);
    else this.active.delete(task);
    task.state = state;
    if (state === 'uploading') {
      task.lastBytes = task.sent;
      task.speed = 0;
    }
    if (!ACTIVE_STATES.has(state)) task.speed = 0;
    this.ensureTicker();
    this.updateWakeLock();
    this.changed();
    if (state === 'verified') this.dispatchEvent(new Event('verified'));
  }

  /** Invalidate all async work of an upload attempt and abort its requests. The whole-file digest belongs to the file and keeps running. */
  halt(task) {
    task.gen++;
    for (const xhr of [...task.xhrs]) xhr.abort();
    task.xhrs.clear();
    task.inflight.clear();
    if (task.chunkState) {
      for (let i = 0; i < task.chunkState.length; i++) if (task.chunkState[i] === 1) task.chunkState[i] = 0;
    }
    task.cursor = 0;
    task.retry = [];
    task.attempts.clear();
    task.resyncs = 0;
  }

  /** Forget the whole-file digest: its file, or the task, is being discarded. */
  dropSha(task) {
    task.shaJob?.cancel();
    task.shaJob = null;
  }

  /**
   * DELETE a session or file nobody will use again. It holds quota until then, so a failed request is
   * retried for as long as the page lives (on 401: after the next sign-in); 404 means it is gone already.
   */
  async discard(path) {
    let attempt = 0;
    for (;;) {
      try {
        await del(path);
        return;
      } catch (err) {
        if (err.status === 401) await new Promise((r) => this.addEventListener('signedin', r, { once: true }));
        else if (!isRetryable(err)) return;
        else if (err.status === 0 && !navigator.onLine) await waitOnline();
        else await sleep(backoff(attempt++));
      }
    }
  }

  fail(task, message, code = '') {
    this.halt(task);
    task.error = message;
    task.errorCode = code;
    this.setState(task, 'failed');
    this.schedule();
  }

  authLost() {
    if (this.authPaused) return;
    this.authPaused = true;
    for (const t of this.tasks) {
      if (PAUSABLE.has(t.state) || t.state === 'finalizing') this.pause(t, 'auth');
    }
    notifyUnauthorized();
  }

  schedule() {
    if (this.pumpScheduled) return;
    this.pumpScheduled = true;
    queueMicrotask(() => {
      this.pumpScheduled = false;
      this.pump();
    });
  }

  pump() {
    if (this.authPaused) return;
    while (this.active.size < MAX_ACTIVE_FILES && this.queue.length) {
      const t = this.queue.shift();
      if (t.state !== 'queued') continue;
      this.prepare(t);
    }

    let progressed = true;
    while (this.buffers < MAX_BUFFERS && progressed) {
      progressed = false;
      for (const t of this.active) {
        if (this.buffers >= MAX_BUFFERS) break;
        if (t.state !== 'uploading') continue;
        const i = this.nextChunk(t);
        if (i < 0) continue;
        this.readChunk(t, i);
        progressed = true;
      }
    }

    while (this.inflightCount < MAX_INFLIGHT && this.sendQueue.length) {
      const job = this.sendQueue.shift();
      if (job.task.gen !== job.gen) {
        this.buffers--;
        continue;
      }
      if (job.task.direct) this.sendDirect(job);
      else this.send(job);
    }
  }

  nextChunk(t) {
    while (t.retry.length) {
      const i = t.retry.shift();
      if (t.chunkState[i] === 0) return i;
    }
    while (t.cursor < t.chunkCount) {
      const i = t.cursor++;
      if (t.chunkState[i] === 0) return i;
    }
    return -1;
  }

  /** Run an API call with retry/backoff; aborts with StaleError when the task was paused/canceled. */
  async withRetry(task, gen, fn) {
    let attempt = 0;
    for (;;) {
      try {
        const r = await fn();
        if (task.gen !== gen) throw new StaleError();
        return r;
      } catch (err) {
        if (err instanceof StaleError || task.gen !== gen) throw new StaleError();
        if (!isRetryable(err)) throw err;
        if (err.status === 0 && !navigator.onLine) {
          await waitOnline();
        } else {
          attempt++;
          if (attempt >= MAX_ATTEMPTS) throw err;
          await sleep(backoff(attempt - 1));
        }
        if (task.gen !== gen) throw new StaleError();
      }
    }
  }

  async prepare(task) {
    const gen = task.gen;
    this.setState(task, 'preparing');
    task.error = '';
    task.errorCode = '';
    if (!this.pool) this.pool = new HashPool();
    try {
      let upload = null;
      const savedId = task.uploadId || this.resumeMap()[task.fingerprint]?.id || null;
      if (savedId) {
        const id = encodeURIComponent(savedId);
        upload = await this.withRetry(task, gen, () => get(`/api/uploads/${id}`).catch(notFound));
        if (!upload) {
          // Gone: expired, or completed without this page seeing the answer; the upload id is then the file id.
          const file = await this.withRetry(task, gen, () => get(`/api/files/${id}`).catch(notFound));
          if (file && file.size === task.size && file.owner_id === store.user?.id) {
            this.completed(task, file);
            return;
          }
        } else if (upload.size !== task.size) upload = null;
        if (!upload) {
          this.forget(task);
          task.uploadId = null;
          task.digests = null;
        }
      }
      let fresh = false;
      if (!upload) {
        const body = { folder_id: task.folderId ?? null, path: task.path, size: task.size };
        // Settled as soon as the answer is in, so a pause/cancel racing this request never orphans the session.
        upload = await this.withRetry(task, gen, () => post('/api/uploads', body).then((u) => this.adopt(task, gen, u)));
        fresh = true;
      }
      if (task.gen !== gen) throw new StaleError();

      const reuse = task.uploadId === upload.id && task.digests && task.digests.length === upload.chunk_count;
      task.uploadId = upload.id;
      task.chunkSize = upload.chunk_size;
      task.chunkCount = upload.chunk_count;
      task.chunkState = new Uint8Array(upload.chunk_count);
      if (!reuse) task.digests = new Array(upload.chunk_count).fill(null);
      task.remote = new Set();
      task.confirmed = 0;
      task.doneChunks = 0;
      task.cursor = 0;
      task.retry = [];
      task.inflight.clear();
      task.attempts.clear();
      for (const i of upload.received || []) {
        if (i < 0 || i >= upload.chunk_count) continue;
        task.confirmed += task.chunkLength(i);
        if (task.digests[i]) {
          task.chunkState[i] = 2;
          task.doneChunks++;
        } else task.remote.add(i);
      }
      task.direct = !!upload.direct;
      task.bucketChecksums = !!upload.bucket_checksums;
      // Whole-file SHA-256 streams beside the chunk uploads; `complete` sends it.
      this.shaOf(task);
      this.setState(task, 'uploading');
      if (fresh && task.path.includes('/')) emit('files-changed', { folderId: task.folderId });
      if (task.doneChunks === task.chunkCount) this.finalize(task);
    } catch (err) {
      if (err instanceof StaleError || task.gen !== gen) return;
      this.handleError(task, err);
    } finally {
      this.schedule();
    }
  }

  /**
   * `POST /api/uploads` answered for the prepare of generation `gen`. The live attempt keeps its
   * session; a stale one's goes to a task still waiting for one (paused, re-queued, failed) and is
   * deleted otherwise (canceled, or already running on another session).
   */
  adopt(task, gen, upload) {
    if (task.gen !== gen && (task.uploadId || task.state === 'canceled')) {
      this.discard(`/api/uploads/${encodeURIComponent(upload.id)}`);
      return upload;
    }
    // The live attempt replaces a session taken over from a stale one while it was creating its own.
    if (task.uploadId) this.discard(`/api/uploads/${encodeURIComponent(task.uploadId)}`);
    task.uploadId = upload.id;
    task.digests = null;
    this.remember(task);
    return upload;
  }

  handleError(task, err) {
    if (err.status === 401) {
      this.setState(task, 'queued');
      this.queue.unshift(task);
      this.authLost();
      return;
    }
    this.fail(task, errorMessage(err), err.code || '');
  }

  readChunk(t, i) {
    const gen = t.gen;
    t.chunkState[i] = 1;
    this.buffers++;
    const start = i * t.chunkSize;
    const len = t.chunkLength(i);
    this.pool.hashBlob(t.file.slice(start, start + len)).then(
      ({ hash, md5, buffer }) => {
        if (t.gen !== gen) {
          this.buffers--;
          this.schedule();
          return;
        }
        if (buffer.byteLength !== len) {
          this.buffers--;
          this.dropSha(t);
          this.fail(t, 'The file changed size while uploading. Select it again to upload the new version.', 'file_changed');
          return;
        }
        t.digests[i] = hash;
        if (t.remote.has(i)) {
          t.remote.delete(i);
          this.buffers--;
          this.chunkDone(t, i);
        } else {
          this.sendQueue.push({ task: t, idx: i, hash, md5, buffer, gen, len });
        }
        this.schedule();
      },
      (err) => {
        this.buffers--;
        if (t.gen !== gen) {
          this.schedule();
          return;
        }
        this.fail(t, readErrorMessage(err), 'read_error');
      },
    );
  }

  send(job) {
    const { task: t, idx, hash, buffer, gen, len } = job;
    this.inflightCount++;
    const xhr = new XMLHttpRequest();
    t.xhrs.add(xhr);
    t.inflight.set(idx, 0);
    let settled = false;
    const finish = () => {
      if (settled) return false;
      settled = true;
      this.inflightCount--;
      t.xhrs.delete(xhr);
      if (t.gen === gen) t.inflight.delete(idx);
      return true;
    };
    xhr.open('PUT', `/api/uploads/${encodeURIComponent(t.uploadId)}/chunks/${idx}`);
    xhr.setRequestHeader('Content-Type', 'application/octet-stream');
    xhr.setRequestHeader('X-Chunk-Hash', hash);
    if (job.md5) xhr.setRequestHeader('X-Chunk-Md5', job.md5);
    xhr.upload.addEventListener('progress', (e) => {
      if (t.gen === gen && !settled) {
        t.inflight.set(idx, e.loaded);
        this.changed();
      }
    });
    xhr.addEventListener('load', () => {
      if (!finish()) return;
      if (t.gen !== gen) {
        this.buffers--;
        this.schedule();
        return;
      }
      if (xhr.status >= 200 && xhr.status < 300) {
        this.buffers--;
        t.confirmed += len;
        this.chunkDone(t, idx);
      } else {
        this.chunkFailed(job, parseErrorBody(xhr.status, xhr.statusText, xhr.responseText));
      }
      this.schedule();
    });
    const onNetError = () => {
      if (!finish()) return;
      if (t.gen !== gen) {
        this.buffers--;
        this.schedule();
        return;
      }
      this.chunkFailed(job, new ApiError(0, 'network', 'Network error — check your connection.'));
      this.schedule();
    };
    xhr.addEventListener('error', onNetError);
    xhr.addEventListener('timeout', onNetError);
    xhr.addEventListener('abort', () => {
      if (!finish()) return;
      this.buffers--;
      this.schedule();
    });
    xhr.send(buffer);
  }

  /**
   * Whole-file SHA-256 of the task's file → promise. It depends on the file alone, so one job spans
   * pauses and retries; a failed job is dropped so that the next attempt reads the file again.
   */
  shaOf(task) {
    if (!task.shaJob) {
      if (!this.sha) this.sha = new FileSha256();
      const job = this.sha.compute(task.file);
      job.promise.catch(() => {
        if (task.shaJob === job) task.shaJob = null;
      });
      task.shaJob = job;
    }
    return task.shaJob.promise;
  }

  /** The bucket at `origin` is not reachable from this page (CORS / ETag not exposed): relay to it from now on. */
  blockDirect(t, origin) {
    t.direct = false;
    if (blockedOrigins.has(origin)) return;
    blockedOrigins.add(origin);
    this.dispatchEvent(new Event('directblocked'));
  }

  /** PUT one chunk to a presigned bucket URL with exactly the signed headers → {status, etag, text} | null (aborted). */
  directPut(t, idx, gen, presigned, buffer) {
    return new Promise((resolve) => {
      const xhr = new XMLHttpRequest();
      t.xhrs.add(xhr);
      const done = (value) => {
        t.xhrs.delete(xhr);
        resolve(value);
      };
      xhr.open(presigned.method || 'PUT', presigned.url);
      for (const [name, value] of Object.entries(presigned.headers || {})) {
        if (!FORBIDDEN_HEADERS.has(name.toLowerCase())) xhr.setRequestHeader(name, value);
      }
      xhr.upload.addEventListener('progress', (e) => {
        if (t.gen === gen) {
          t.inflight.set(idx, e.loaded);
          this.changed();
        }
      });
      xhr.addEventListener('load', () => done({ status: xhr.status, etag: xhr.getResponseHeader('ETag'), text: xhr.responseText }));
      xhr.addEventListener('error', () => done({ status: 0, etag: null, text: '' }));
      xhr.addEventListener('timeout', () => done({ status: 0, etag: null, text: '' }));
      xhr.addEventListener('abort', () => done(null));
      xhr.send(buffer);
    });
  }

  /**
   * Direct mode: presign → PUT bytes to the bucket → read ETag → commit. The bucket checks the signed
   * length and Content-MD5. A chunk the bucket left unanswered twice (CORS) or an unreadable ETag →
   * relay (this chunk included).
   */
  async sendDirect(job) {
    const { task: t, idx, hash, md5, buffer, gen, len } = job;
    const id = encodeURIComponent(t.uploadId);
    this.inflightCount++;
    t.inflight.set(idx, 0);
    // What to do with the chunk afterwards; runs once the inflight slot has been released.
    let next = null;
    try {
      let presigned;
      try {
        presigned = await post(`/api/uploads/${id}/chunks/${idx}/presign`, { blake3: hash, md5 });
      } catch (err) {
        if (t.gen !== gen) next = () => this.releaseBuffer();
        else if (err.code === 'not_direct') {
          t.direct = false;
          next = () => this.sendQueue.unshift(job);
        } else next = () => this.chunkFailed(job, err);
        return;
      }
      if (t.gen !== gen) {
        next = () => this.releaseBuffer();
        return;
      }

      const origin = originOf(presigned.url);
      if (blockedOrigins.has(origin)) {
        t.direct = false;
        next = () => this.sendQueue.unshift(job);
        return;
      }
      const put = await this.directPut(t, idx, gen, presigned, buffer);
      if (!put || t.gen !== gen) {
        next = () => this.releaseBuffer();
        return;
      }
      if (put.status === 0) {
        // A bucket that has never answered either blocks the page (CORS) or dropped one request:
        // the chunk gets one ordinary retry before the origin is given up.
        const suspect = !provenOrigins.has(origin) && navigator.onLine;
        if (suspect && job.unanswered) {
          this.blockDirect(t, origin);
          next = () => this.sendQueue.unshift(job);
        } else {
          if (suspect) job.unanswered = true;
          next = () => this.chunkFailed(job, new ApiError(0, 'network', 'Network error — check your connection.'));
        }
        return;
      }
      if (put.status >= 200 && put.status < 300) {
        if (!put.etag) {
          // ETag not exposed by the bucket's CORS rule: the chunk cannot be committed from here.
          this.blockDirect(t, origin);
          next = () => this.sendQueue.unshift(job);
          return;
        }
        provenOrigins.add(origin);
        try {
          await this.withRetry(t, gen, () => post(`/api/uploads/${id}/chunks/${idx}/commit`, { etag: put.etag }));
        } catch (err) {
          if (err instanceof StaleError || t.gen !== gen) next = () => this.releaseBuffer();
          else if (err.status === 409) {
            // The server lost the presign record: start this chunk over.
            next = () => {
              this.releaseBuffer();
              t.chunkState[idx] = 0;
              t.retry.push(idx);
            };
          } else next = () => this.chunkFailed(job, err);
          return;
        }
        next = () => {
          this.releaseBuffer();
          t.confirmed += len;
          this.chunkDone(t, idx);
        };
        return;
      }
      const code = bucketErrorCode(put.text);
      if (put.status === 400) {
        // BadDigest & co: the bytes did not match the signed Content-MD5 → re-read, re-hash, resend.
        next = () => this.chunkFailed(job, new ApiError(422, 'chunk_hash_mismatch', code || 'The bucket rejected the chunk.'));
      } else if (put.status === 403) {
        // Expired (or otherwise refused) signature: presign again after a short backoff.
        next = () => this.chunkFailed(job, new ApiError(503, 'presign_expired', 'The upload link expired.'));
      } else {
        next = () => this.chunkFailed(job, new ApiError(put.status, code || `bucket_${put.status}`, `The bucket rejected the upload${code ? ` (${code})` : ''}.`));
      }
    } finally {
      this.inflightCount--;
      if (t.gen === gen) t.inflight.delete(idx);
      next?.();
      this.schedule();
    }
  }

  releaseBuffer() {
    this.buffers--;
  }

  chunkFailed(job, err) {
    const t = job.task;
    const n = (t.attempts.get(job.idx) || 0) + 1;
    t.attempts.set(job.idx, n);

    if (err.status === 401) {
      this.buffers--;
      t.chunkState[job.idx] = 0;
      t.retry.push(job.idx);
      this.authLost();
      return;
    }
    if (err.code === 'chunk_hash_mismatch') {
      this.buffers--;
      if (n >= MAX_ATTEMPTS) {
        this.fail(t, 'A chunk kept failing its integrity check in transit. Check your connection and retry.', err.code);
        return;
      }
      // Re-read and re-hash the chunk from disk, then resend.
      t.chunkState[job.idx] = 0;
      t.retry.push(job.idx);
      return;
    }
    if (err.status === 404) {
      this.buffers--;
      this.forget(t);
      t.uploadId = null;
      t.digests = null;
      this.fail(t, 'The upload session expired on the server. Retry to start this file again.', 'upload_expired');
      return;
    }
    if (isRetryable(err)) {
      const offline = err.status === 0 && !navigator.onLine;
      // The per-user limit on concurrent chunks (other tabs upload too) is no failure of this chunk.
      const throttled = err.code === 'too_many_requests';
      if (offline || throttled) t.attempts.set(job.idx, n - 1);
      if (offline || throttled || n < MAX_ATTEMPTS) {
        const wait = offline ? waitOnline() : sleep(backoff(throttled ? 1 : n - 1));
        wait.then(() => {
          if (t.gen !== job.gen) {
            this.buffers--;
            this.schedule();
            return;
          }
          this.sendQueue.unshift(job);
          this.schedule();
        });
        return;
      }
      this.buffers--;
      this.fail(t, `${errorMessage(err)} (gave up after ${MAX_ATTEMPTS} attempts)`, err.code);
      return;
    }
    this.buffers--;
    this.fail(t, errorMessage(err), err.code);
  }

  chunkDone(t, idx) {
    t.chunkState[idx] = 2;
    t.doneChunks++;
    t.attempts.delete(idx);
    if (t.doneChunks === t.chunkCount) this.finalize(t);
    this.changed();
  }

  async finalize(t) {
    const gen = t.gen;
    this.setState(t, 'finalizing');
    try {
      const all = new Uint8Array(t.chunkCount * 32);
      for (let i = 0; i < t.chunkCount; i++) hexToBytes(t.digests[i], all, i * 32);
      const { hash: root } = await this.pool.hashBytes(all.buffer);
      if (t.gen !== gen) return;
      // The whole-file SHA-256 has been streaming since the upload started; usually it is done by now.
      const sha256 = await this.shaOf(t);
      if (t.gen !== gen) return;
      const id = encodeURIComponent(t.uploadId);
      const res = await this.withRetry(t, gen, async () => {
        let done;
        try {
          done = await post(`/api/uploads/${id}/complete`, { root_hash: root, sha256 });
        } catch (err) {
          if (err.status !== 404) throw err;
          // A lost response to an earlier, successful complete: the upload id is now the file id.
          try {
            done = { file: await get(`/api/files/${id}`) };
          } catch {
            throw err;
          }
        }
        // Halted while the server was assembling, so the answer is stale but the file exists. Canceled:
        // the session's DELETE found nothing, the file goes instead. Paused: there is nothing left to resume.
        if (t.state === 'canceled') this.discard(`/api/files/${id}`);
        else if (t.gen !== gen && t.state === 'paused') this.completed(t, done.file);
        return done;
      });
      this.completed(t, res.file);
    } catch (err) {
      if (err instanceof StaleError || t.gen !== gen) return;
      if (err.code === 'incomplete_upload' && ++t.resyncs < MAX_RESYNCS) {
        // The server is missing chunks: re-sync `received` and send what is missing.
        this.setState(t, 'queued');
        this.queue.unshift(t);
      } else if (err.code === 'incomplete_upload') {
        this.fail(t, `${errorMessage(err)} (gave up after ${MAX_RESYNCS} attempts)`, err.code);
      } else if (err.code === 'checksum_mismatch') {
        // The bucket's checksum disagreed after assembly; the server dropped the object and the upload.
        // Everything is read again, the whole-file digest included.
        this.forget(t);
        this.dropSha(t);
        t.uploadId = null;
        t.digests = null;
        this.fail(t, errorMessage(err, 'The stored file did not match its checksums, so it was discarded. Retry to upload it again.'), err.code);
      } else if (err.code === 'root_hash_mismatch') {
        this.forget(t);
        this.fail(t, 'The file changed after the upload started, so the assembled file does not match. Restart to upload the current version.', err.code);
      } else if (err instanceof HashError) {
        this.fail(t, readErrorMessage(err), 'read_error');
      } else {
        this.handleError(t, err);
      }
    } finally {
      this.schedule();
    }
  }

  /** The server holds the assembled file: drop the upload state and follow its verification. */
  completed(t, file) {
    this.forget(t);
    this.dropSha(t);
    t.fileRecord = file;
    t.confirmed = t.size;
    t.chunkState = null;
    t.digests = null;
    t.remote.clear();
    // Bucket-checksum uploads come back `verified`; local ones are re-read by the server first.
    this.setState(t, file.status);
    if (t.state === 'verifying') this.startPolling(t);
    emit('files-changed', { folderId: t.folderId });
    refreshUsageSoon();
  }

  // ───────────── verification polling ─────────────

  startPolling(t) {
    t.pollDelay = 1000;
    t.nextPoll = Date.now() + 1000;
    t.pollUntil = Date.now() + VERIFY_WAIT + t.size / VERIFY_BYTES_PER_MS;
    this.pollSet.add(t);
    this.schedulePoll(1000);
  }

  schedulePoll(ms) {
    clearTimeout(this.pollTimer);
    if (!this.pollSet.size) return;
    this.pollTimer = setTimeout(() => this.pollTick(), ms);
  }

  pollTick() {
    if (this.authPaused) return;
    const now = Date.now();
    let soonest = Infinity;
    for (const t of this.pollSet) {
      if (this.pollsInflight >= MAX_POLLS) break;
      if (t.polling) continue;
      if (t.nextPoll <= now) this.pollOne(t);
      else soonest = Math.min(soonest, t.nextPoll);
    }
    if (this.pollSet.size) this.schedulePoll(Math.max(250, Math.min(1000, (Number.isFinite(soonest) ? soonest : now + 500) - now)));
  }

  async pollOne(t) {
    t.polling = true;
    this.pollsInflight++;
    try {
      const file = await get(`/api/files/${encodeURIComponent(t.fileRecord.id)}`);
      t.fileRecord = file;
      if (file.status !== 'verifying') {
        this.pollSet.delete(t);
        this.setState(t, file.status);
        emit('files-changed', { folderId: t.folderId, fileId: file.id, status: file.status });
      } else if (Date.now() >= t.pollUntil) {
        // The server gives up on a read-back that keeps failing and leaves the file `verifying`.
        this.pollSet.delete(t);
        t.unverified = true;
        this.changed();
      } else {
        t.pollDelay = Math.min(5000, Math.round(t.pollDelay * 1.5));
        t.nextPoll = Date.now() + t.pollDelay;
      }
    } catch (err) {
      if (err.status === 401) {
        t.nextPoll = Date.now() + 1000;
        this.authLost();
      } else if (err.status === 404) {
        this.pollSet.delete(t);
        t.error = 'The file was deleted before verification finished.';
        this.setState(t, 'canceled');
      } else {
        t.pollDelay = Math.min(5000, t.pollDelay * 2);
        t.nextPoll = Date.now() + t.pollDelay;
      }
    } finally {
      t.polling = false;
      this.pollsInflight--;
    }
  }

  // ───────────── speed ticker & wake lock ─────────────

  ensureTicker() {
    if (this.active.size && !this.ticker) {
      this.lastTick = performance.now();
      this.ticker = setInterval(() => this.tick(), 500);
    } else if (!this.active.size && this.ticker) {
      clearInterval(this.ticker);
      this.ticker = 0;
      this.totalSpeed = 0;
    }
  }

  tick() {
    const now = performance.now();
    const dt = (now - this.lastTick) / 1000;
    this.lastTick = now;
    if (dt <= 0) return;
    let total = 0;
    for (const t of this.active) {
      const bytes = t.sent;
      const instant = Math.max(0, bytes - t.lastBytes) / dt;
      t.lastBytes = bytes;
      // Time-weighted exponential moving average (~3 s horizon).
      const alpha = 1 - Math.exp(-dt / 3);
      t.speed = t.speed ? t.speed + alpha * (instant - t.speed) : instant;
      total += t.speed;
    }
    this.totalSpeed = total;
    this.changed();
  }

  async updateWakeLock() {
    const want = this.busyCount > 0 && document.visibilityState === 'visible';
    if (want && !this.wakeLock && !this.wakeLockPending && 'wakeLock' in navigator) {
      this.wakeLockPending = true;
      try {
        const lock = await navigator.wakeLock.request('screen');
        lock.addEventListener('release', () => {
          if (this.wakeLock === lock) this.wakeLock = null;
        });
        this.wakeLock = lock;
        if (this.busyCount === 0) this.releaseWakeLock();
      } catch {
        /* denied (battery saver / not visible) — uploads continue regardless */
      } finally {
        this.wakeLockPending = false;
      }
    } else if (!want && this.busyCount === 0 && this.wakeLock) {
      this.releaseWakeLock();
    }
  }

  releaseWakeLock() {
    const lock = this.wakeLock;
    this.wakeLock = null;
    lock?.release().catch(() => {});
  }

  // ───────────── aggregates for the panel ─────────────

  /** Aggregate stats over a list of tasks. */
  static summarize(tasks) {
    const s = { total: 0, totalBytes: 0, sentBytes: 0, remainingBytes: 0, speed: 0, counts: {} };
    for (const t of tasks) {
      s.counts[t.state] = (s.counts[t.state] || 0) + 1;
      if (t.state === 'canceled') continue;
      s.total++;
      s.totalBytes += t.size;
      const sent = t.sent;
      s.sentBytes += sent;
      if (BUSY_STATES.has(t.state) || t.state === 'paused' || t.state === 'failed') s.remainingBytes += t.size - sent;
      if (ACTIVE_STATES.has(t.state)) s.speed += t.speed;
    }
    return s;
  }
}

/** The app-wide upload manager. */
export const uploads = new UploadManager();
