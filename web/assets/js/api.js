// JSON API client. Errors are thrown as ApiError {status, code, message}.

export class ApiError extends Error {
  constructor(status, code, message) {
    super(message || code || `HTTP ${status}`);
    this.name = 'ApiError';
    this.status = status;
    this.code = code || `http_${status}`;
  }
}

let unauthorizedHandler = null;

/** Called on any 401 `unauthorized` (session missing/expired) response. */
export function setUnauthorizedHandler(fn) {
  unauthorizedHandler = fn;
}

export function notifyUnauthorized() {
  unauthorizedHandler?.();
}

/** Parse an error body; tolerates HTML/plain-text bodies. */
export function parseErrorBody(status, statusText, bodyText) {
  if (bodyText) {
    try {
      const data = JSON.parse(bodyText);
      if (data && data.error) return new ApiError(status, data.error.code, data.error.message);
    } catch {
      /* not JSON */
    }
  }
  const fallback = status === 0 ? 'Network error — check your connection.' : statusText || `Request failed (${status})`;
  return new ApiError(status, status === 0 ? 'network' : `http_${status}`, fallback);
}

/** Abort reason for requests replaced by newer ones or left behind by navigation (never shown as an error). */
export function superseded(what = 'Request superseded') {
  return new DOMException(what, 'AbortError');
}

export function qs(params) {
  const sp = new URLSearchParams();
  for (const [k, v] of Object.entries(params || {})) {
    if (v === undefined || v === null || v === '') continue;
    sp.set(k, String(v));
  }
  const s = sp.toString();
  return s ? `?${s}` : '';
}

/** 'offline' when a request failed at the network level, 'online' when one got through again. */
export const netEvents = new EventTarget();
let networkDown = false;
function setNetworkDown(down) {
  if (down === networkDown) return;
  networkDown = down;
  netEvents.dispatchEvent(new Event(down ? 'offline' : 'online'));
}

// The browser is back on a network: a request failing after this must be reported again.
window.addEventListener('online', () => setNetworkDown(false));

export async function api(method, path, body, { signal, keepalive } = {}) {
  const init = { method, headers: { Accept: 'application/json' }, credentials: 'same-origin', signal, keepalive };
  if (body !== undefined) {
    init.headers['Content-Type'] = 'application/json';
    init.body = JSON.stringify(body);
  }
  let res;
  try {
    res = await fetch(path, init);
  } catch (err) {
    if (err?.name === 'AbortError') throw err;
    setNetworkDown(true);
    throw new ApiError(0, 'network', 'Network error — check your connection.');
  }
  setNetworkDown(false);
  if (res.ok) {
    if (res.status === 204) return null;
    const textBody = await res.text();
    if (!textBody) return null;
    try {
      return JSON.parse(textBody);
    } catch {
      throw new ApiError(res.status, 'bad_response', 'The server returned an unexpected response.');
    }
  }
  let textBody = '';
  try {
    textBody = await res.text();
  } catch {
    /* body unreadable */
  }
  const error = parseErrorBody(res.status, res.statusText, textBody);
  if (res.status === 401 && error.code === 'unauthorized') unauthorizedHandler?.();
  throw error;
}

export const get = (path, opts) => api('GET', path, undefined, opts);
export const post = (path, body, opts) => api('POST', path, body, opts);
export const put = (path, body, opts) => api('PUT', path, body, opts);
export const patch = (path, body, opts) => api('PATCH', path, body, opts);
export const del = (path, opts) => api('DELETE', path, undefined, opts);

const MESSAGES = {
  network: 'Network error — check your connection and try again.',
  account_pending: 'Your account is awaiting administrator approval.',
  account_disabled: 'This account has been disabled. Contact an administrator.',
  invalid_credentials: 'Incorrect username or password.',
  rate_limited: 'Too many attempts. Please wait a moment and try again.',
  registration_disabled: 'Registration is currently closed.',
  username_taken: 'That username is already taken.',
  weak_password: 'Password must be between 8 and 256 characters.',
  invalid_username: 'Usernames are 3–32 characters: letters, digits, “_”, “.” or “-”.',
  wrong_password: 'The password is incorrect.',
  name_conflict: 'An item with that name already exists here.',
  invalid_move: 'A folder cannot be moved into itself or one of its subfolders.',
  shares_disabled: 'Public sharing is disabled by the administrator.',
  last_admin: 'This would leave the server without an active administrator.',
  self_modification: 'You cannot change your own role or status.',
  file_corrupt: 'This file failed its integrity check and cannot be downloaded.',
  file_not_verified: 'This file is still being verified. Try again shortly.',
  share_locked: 'This share is password protected.',
  storage_unavailable: 'The storage backend for this file is unavailable.',
  forbidden: 'You do not have permission to do that.',
  not_found: 'Not found.',
  bad_origin: 'Request blocked: origin mismatch.',
};

/** Human message for an error. Server messages win for validation-style codes. */
export function errorMessage(err, fallback = 'Something went wrong.') {
  if (!err) return fallback;
  if (err.name === 'AbortError') return 'Canceled.';
  if (err instanceof ApiError) {
    const preferServer = ['invalid_setting', 'invalid_expiry', 'invalid_target', 'invalid_max_downloads', 'invalid_password', 'quota_exceeded', 'file_too_large', 'invalid_path', 'invalid_move', 'incomplete_upload', 'invalid_chunk', 'name_conflict', 'invalid_name', 'bad_request', 'invalid_config', 'unknown_kind', 'name_taken', 'backend_is_default', 'backend_builtin', 'backend_unavailable', 'backend_in_use', 'storage_unavailable', 'too_many_tokens', 'invalid_embed', 'missing_sha256', 'checksum_mismatch', 'not_direct'];
    if (preferServer.includes(err.code) && err.message) return err.message;
    if (MESSAGES[err.code]) return MESSAGES[err.code];
    if (err.status === 500) return 'The server hit an internal error.';
    return err.message || fallback;
  }
  return err.message || fallback;
}
