// Module worker: hashes with the WASM hasher.
// Message in:  {id, blob}               → chunk: one pass BLAKE3 + SHA-256 (`hash2`)
//              {id, bytes: ArrayBuffer} → root hash: BLAKE3 only (`hash`)
// Message out: {id, hash: hex, sha256?: hex, buffer: ArrayBuffer (transferred)} | {id, error, name}

let wasm = null;
let bufPtr = 0;
let bufCap = 0;
let outPtr = 0;

const ready = WebAssembly.instantiateStreaming(fetch('/assets/wasm/hasher.wasm', { credentials: 'same-origin' })).then(({ instance }) => {
  wasm = instance.exports;
  outPtr = wasm.alloc(64);
  if (!outPtr) throw new Error('WASM allocation failed');
});

const HEX = Array.from({ length: 256 }, (_, i) => i.toString(16).padStart(2, '0'));

function toHex(view) {
  let hex = '';
  for (let i = 0; i < view.length; i++) hex += HEX[view[i]];
  return hex;
}

function ensureCapacity(len) {
  if (len <= bufCap) return;
  if (bufPtr) wasm.dealloc(bufPtr, bufCap);
  bufPtr = 0;
  bufCap = 0;
  const ptr = wasm.alloc(len);
  if (!ptr) throw new Error('Not enough memory to hash this chunk');
  bufPtr = ptr;
  bufCap = len;
}

/** Copy `bytes` into the reusable WASM buffer; returns its length. */
function load(bytes) {
  const len = bytes.byteLength;
  ensureCapacity(Math.max(len, 1));
  // memory.buffer is replaced whenever linear memory grows: always re-read it after alloc.
  if (len) new Uint8Array(wasm.memory.buffer, bufPtr, len).set(bytes);
  return len;
}

self.addEventListener('message', async (e) => {
  const { id, blob, bytes } = e.data;
  try {
    await ready;
    if (bytes) {
      const len = load(new Uint8Array(bytes));
      wasm.hash(bufPtr, len, outPtr);
      const hash = toHex(new Uint8Array(wasm.memory.buffer, outPtr, 32));
      self.postMessage({ id, hash, buffer: bytes }, [bytes]);
      return;
    }
    const buffer = await blob.arrayBuffer();
    const len = load(new Uint8Array(buffer));
    wasm.hash2(bufPtr, len, outPtr);
    const out = new Uint8Array(wasm.memory.buffer, outPtr, 64);
    self.postMessage({ id, hash: toHex(out.subarray(0, 32)), sha256: toHex(out.subarray(32, 64)), buffer }, [buffer]);
  } catch (err) {
    const name = err && err.name ? err.name : 'Error';
    self.postMessage({ id, error: err && err.message ? err.message : String(err), name });
  }
});
