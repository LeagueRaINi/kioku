// Progressive Web App glue: service worker registration, offline banner, install prompt, app badge,
// native share, and the Web Share Target intake. Everything is feature-detected and silent when the
// platform lacks support (no service worker on plain-HTTP LAN addresses, private mode, Firefox, …).
import { h } from './dom.js';
import { icon } from './icons.js';
import { netEvents } from './api.js';

const SHARE_CACHE = 'kioku-share-target';

/** Register /sw.js (scope /) in secure contexts; failures are logged once and otherwise ignored. */
export function registerServiceWorker() {
  if (!('serviceWorker' in navigator) || !window.isSecureContext) return;
  navigator.serviceWorker.register('/sw.js', { scope: '/' }).catch((err) => {
    console.warn('Service worker not registered:', err?.message || err);
  });
}

// ───────── offline banner ─────────

/** Slim banner driven by online/offline events and API calls that failed at the network level. */
export function initOfflineBanner() {
  const banner = h('div', { class: 'offline-banner', role: 'status', hidden: true }, icon('cloud', { size: 14 }), h('span', null, 'You’re offline — changes will resume when the connection is back.'));
  document.body.append(banner);
  const set = (offline) => {
    banner.hidden = !offline;
  };
  window.addEventListener('offline', () => set(true));
  window.addEventListener('online', () => set(false));
  netEvents.addEventListener('offline', () => set(true));
  netEvents.addEventListener('online', () => set(false));
  set(!navigator.onLine);
}

// ───────── install ─────────

let deferredPrompt = null;
const installListeners = new Set();

const isStandalone = () => matchMedia('(display-mode: standalone)').matches || matchMedia('(display-mode: minimal-ui)').matches || navigator.standalone === true;

function notifyInstall() {
  for (const fn of installListeners) fn(canInstall());
}

/** Capture the install prompt early (call once at startup). */
export function initInstall() {
  window.addEventListener('beforeinstallprompt', (e) => {
    e.preventDefault();
    deferredPrompt = e;
    notifyInstall();
  });
  window.addEventListener('appinstalled', () => {
    deferredPrompt = null;
    notifyInstall();
  });
}

export function canInstall() {
  return !!deferredPrompt && !isStandalone();
}

export function onInstallChange(fn) {
  installListeners.add(fn);
  return () => installListeners.delete(fn);
}

export async function promptInstall() {
  const prompt = deferredPrompt;
  if (!prompt) return;
  deferredPrompt = null;
  notifyInstall();
  prompt.prompt();
  try {
    await prompt.userChoice;
  } catch {
    /* dismissed */
  }
}

// ───────── app badge ─────────

/** Show the number of busy uploads on the app icon (where supported). */
export function initUploadBadge(manager) {
  if (!('setAppBadge' in navigator)) return;
  let shown = -1;
  manager.addEventListener('change', () => {
    const n = manager.busyCount;
    if (n === shown) return;
    shown = n;
    const p = n > 0 ? navigator.setAppBadge(n) : navigator.clearAppBadge();
    p?.catch?.(() => {});
  });
}

// ───────── native share ─────────

export const canNativeShare = () => typeof navigator.share === 'function';

/** Open the OS share sheet; a dismissed sheet is not an error. Returns false when it failed. */
export async function nativeShare({ title, url }) {
  try {
    await navigator.share({ title, url });
    return true;
  } catch (err) {
    return err?.name === 'AbortError';
  }
}

// ───────── share target intake ─────────

/**
 * Read and remove everything the service worker stored from "Share → Kioku".
 * Returns [{file, path}] ready for the upload manager (empty when unsupported or nothing was shared).
 */
export async function takeSharedFiles() {
  if (typeof caches === 'undefined') return [];
  let cache;
  try {
    if (!(await caches.has(SHARE_CACHE))) return [];
    cache = await caches.open(SHARE_CACHE);
  } catch {
    return [];
  }
  const entries = [];
  for (const request of await cache.keys()) {
    try {
      const res = await cache.match(request);
      if (res) {
        const blob = await res.blob();
        let name = 'shared-file';
        try {
          name = decodeURIComponent(res.headers.get('x-file-name') || name);
        } catch {
          /* keep the fallback name */
        }
        const file = new File([blob], name, { type: res.headers.get('content-type') || '', lastModified: Number(res.headers.get('x-last-modified')) || Date.now() });
        entries.push({ file, path: name });
      }
    } finally {
      await cache.delete(request);
    }
  }
  return entries;
}
