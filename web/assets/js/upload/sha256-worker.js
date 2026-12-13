// Module worker: whole-file SHA-256 (sha256sum-compatible) of a File, streamed once with
// `file.stream()` into the WASM streaming SHA-256. One job at a time (the main thread queues).
// Message in:  {id, file} | {id, cancel: true}
// Message out: {id, sha256: hex} | {id, canceled: true} | {id, error, name}

let wasm = null;
let ready = null;
let bufPtr = 0;
let bufCap = 0;
let outPtr = 0;
const PIECE = 1024 * 1024;
const canceled = new Set();

/** Load the hasher once; a failed load (offline, proxy error) is tried again by the next message. */
function init() {
  ready ??= WebAssembly.instantiateStreaming(fetch('/assets/wasm/hasher.wasm', { credentials: 'same-origin' }))
    .then(({ instance }) => {
      wasm = instance.exports;
      outPtr = wasm.alloc(32);
      bufPtr = wasm.alloc(PIECE);
      bufCap = PIECE;
      if (!outPtr || !bufPtr) throw new Error('WASM allocation failed');
    })
    .catch((err) => {
      ready = null;
      throw err;
    });
  return ready;
}

const HEX = Array.from({ length: 256 }, (_, i) => i.toString(16).padStart(2, '0'));

async function digestFile(id, file) {
  const handle = wasm.sha256_new();
  if (!handle) throw new Error('WASM allocation failed');
  const reader = file.stream().getReader();
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (canceled.has(id)) {
        await reader.cancel();
        return null;
      }
      for (let off = 0; off < value.length; off += bufCap) {
        const part = value.subarray(off, Math.min(value.length, off + bufCap));
        // memory.buffer may have been replaced by an earlier growth: re-read it every time.
        new Uint8Array(wasm.memory.buffer, bufPtr, part.length).set(part);
        wasm.sha256_update(handle, bufPtr, part.length);
      }
    }
    wasm.sha256_finish(handle, outPtr);
    const out = new Uint8Array(wasm.memory.buffer, outPtr, 32);
    let hex = '';
    for (let i = 0; i < 32; i++) hex += HEX[out[i]];
    return hex;
  } finally {
    wasm.sha256_free(handle);
  }
}

self.addEventListener('message', async (e) => {
  const { id, file, cancel } = e.data;
  if (cancel) {
    canceled.add(id);
    return;
  }
  try {
    await init();
    const sha256 = canceled.has(id) ? null : await digestFile(id, file);
    self.postMessage(sha256 === null ? { id, canceled: true } : { id, sha256 });
  } catch (err) {
    self.postMessage({ id, error: err && err.message ? err.message : String(err), name: err && err.name ? err.name : 'Error' });
  } finally {
    canceled.delete(id);
  }
});
