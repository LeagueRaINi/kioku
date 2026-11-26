// Module worker: BLAKE3 over a Blob slice (or raw bytes) using the WASM hasher.
// Message in:  {id, blob} | {id, bytes: ArrayBuffer}
// Message out: {id, hash: hex, buffer: ArrayBuffer (transferred)} | {id, error}

let exportsRef = null;
let bufPtr = 0;
let bufCap = 0;
let outPtr = 0;

const ready = WebAssembly.instantiateStreaming(fetch('/assets/wasm/hasher.wasm', { credentials: 'same-origin' })).then(({ instance }) => {
  exportsRef = instance.exports;
  outPtr = exportsRef.alloc(32);
  if (!outPtr) throw new Error('WASM allocation failed');
});

const HEX = Array.from({ length: 256 }, (_, i) => i.toString(16).padStart(2, '0'));

function ensureCapacity(len) {
  if (len <= bufCap) return;
  if (bufPtr) exportsRef.dealloc(bufPtr, bufCap);
  bufPtr = 0;
  bufCap = 0;
  const ptr = exportsRef.alloc(len);
  if (!ptr) throw new Error('Not enough memory to hash this chunk');
  bufPtr = ptr;
  bufCap = len;
}

function digest(bytes) {
  const len = bytes.byteLength;
  ensureCapacity(Math.max(len, 1));
  // memory.buffer is replaced whenever linear memory grows: always re-read it after alloc.
  if (len) new Uint8Array(exportsRef.memory.buffer, bufPtr, len).set(bytes);
  exportsRef.hash(bufPtr, len, outPtr);
  const out = new Uint8Array(exportsRef.memory.buffer, outPtr, 32);
  let hex = '';
  for (let i = 0; i < 32; i++) hex += HEX[out[i]];
  return hex;
}

self.addEventListener('message', async (e) => {
  const { id, blob, bytes } = e.data;
  try {
    await ready;
    const buffer = bytes ?? (await blob.arrayBuffer());
    const hash = digest(new Uint8Array(buffer));
    self.postMessage({ id, hash, buffer }, [buffer]);
  } catch (err) {
    const name = err && err.name ? err.name : 'Error';
    self.postMessage({ id, error: err && err.message ? err.message : String(err), name });
  }
});
