// Global app state + event bus.
import { get } from './api.js';

export const store = {
  config: { site_name: 'Kioku', registration_enabled: true, public_shares_enabled: true },
  user: null,
  usage: null,
};

const listeners = new Set();

export function setState(patch) {
  Object.assign(store, patch);
  for (const fn of listeners) fn(store);
}

/** Subscribe to store changes; returns an unsubscribe function. */
export function subscribe(fn) {
  listeners.add(fn);
  return () => listeners.delete(fn);
}

export function isAdmin() {
  return store.user?.role === 'admin';
}

/**
 * Cross-module events:
 *  - 'files-changed'  detail {folderId}   content of the user's tree changed (upload finished, folder created)
 *  - 'usage-changed'                      storage usage may have changed
 */
export const bus = new EventTarget();

export function emit(type, detail) {
  bus.dispatchEvent(new CustomEvent(type, { detail }));
}

export function on(type, fn) {
  const handler = (e) => fn(e.detail);
  bus.addEventListener(type, handler);
  return () => bus.removeEventListener(type, handler);
}

export async function loadConfig() {
  const config = await get('/api/config');
  setState({ config });
  return config;
}

/** Refresh user + usage from /api/auth/me. Returns the user or null when logged out. */
export async function refreshMe() {
  try {
    const me = await get('/api/auth/me');
    setState({ user: me.user, usage: me.usage });
    return me.user;
  } catch (err) {
    if (err.status === 401) {
      setState({ user: null, usage: null });
      return null;
    }
    throw err;
  }
}

let usageTimer = 0;
/** Debounced usage refresh (many uploads finishing in a row → one request). */
export function refreshUsageSoon(delay = 800) {
  clearTimeout(usageTimer);
  usageTimer = setTimeout(() => {
    if (store.user) refreshMe().catch(() => {});
  }, delay);
}
