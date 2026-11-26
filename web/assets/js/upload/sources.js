// Turn file inputs and drag-and-drop payloads into [{file, path}] (path = relative, '/'-separated).

/** From <input type=file> (multiple or webkitdirectory). */
export function fromFileList(fileList) {
  const out = [];
  for (const file of fileList) {
    const rel = file.webkitRelativePath || '';
    out.push({ file, path: rel || file.name });
  }
  return out;
}

function readAll(reader) {
  return new Promise((resolve, reject) => {
    const entries = [];
    const next = () =>
      reader.readEntries((batch) => {
        if (!batch.length) resolve(entries);
        else {
          for (const e of batch) entries.push(e);
          next();
        }
      }, reject);
    next();
  });
}

function entryFile(entry) {
  return new Promise((resolve, reject) => entry.file(resolve, reject));
}

async function walk(entry, out, onProgress) {
  if (entry.isFile) {
    try {
      const file = await entryFile(entry);
      out.push({ file, path: entry.fullPath.replace(/^\/+/, '') || file.name });
      if (out.length % 200 === 0) onProgress?.(out.length);
    } catch {
      /* unreadable entry (permissions / vanished) — skipped */
    }
  } else if (entry.isDirectory) {
    const children = await readAll(entry.createReader());
    for (const child of children) await walk(child, out, onProgress);
  }
}

/**
 * Collect files from a drop event. MUST be called synchronously inside the `drop` handler
 * (entries are captured before any await). Returns a promise of [{file, path}].
 */
export function fromDataTransfer(dt, onProgress) {
  const entries = [];
  const loose = [];
  const items = dt.items ? [...dt.items] : [];
  for (const item of items) {
    if (item.kind !== 'file') continue;
    const entry = item.webkitGetAsEntry?.();
    if (entry) entries.push(entry);
    else {
      const f = item.getAsFile();
      if (f) loose.push({ file: f, path: f.name });
    }
  }
  if (!items.length && dt.files) for (const f of dt.files) loose.push({ file: f, path: f.name });
  return (async () => {
    const out = [...loose];
    for (const entry of entries) await walk(entry, out, onProgress);
    return out;
  })();
}

/** True when a drag carries files (not text/links). */
export function dragHasFiles(e) {
  const types = e.dataTransfer?.types;
  return !!types && [...types].includes('Files');
}
