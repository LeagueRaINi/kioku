// Theme: follows the OS until the user toggles, then the choice ('dark' | 'light') is remembered.
// Always reflected as data-theme on <html>. Toggling plays a circular reveal from the control.
import { storageGet, storageSet } from './dom.js';

const KEY = 'kioku.theme';
const media = matchMedia('(prefers-color-scheme: dark)');
const reducedMotion = matchMedia('(prefers-reduced-motion: reduce)');
const listeners = new Set();

function storedTheme() {
  const v = storageGet(KEY, null);
  return v === 'dark' || v === 'light' ? v : null;
}

export function effectiveTheme() {
  return storedTheme() ?? (media.matches ? 'dark' : 'light');
}

function apply() {
  const theme = effectiveTheme();
  document.documentElement.dataset.theme = theme;
  for (const fn of listeners) fn(theme);
}

/** Run `update` as a circular reveal expanding from `origin` (an element), or instantly. */
function reveal(update, origin) {
  const root = document.documentElement;
  if (!document.startViewTransition || reducedMotion.matches || document.hidden) {
    update();
    return;
  }
  const r = origin?.getBoundingClientRect?.();
  const x = r ? r.left + r.width / 2 : innerWidth / 2;
  const y = r ? r.top + r.height / 2 : innerHeight / 2;
  const radius = Math.hypot(Math.max(x, innerWidth - x), Math.max(y, innerHeight - y));
  root.style.setProperty('--reveal-x', `${x}px`);
  root.style.setProperty('--reveal-y', `${y}px`);
  root.style.setProperty('--reveal-r', `${Math.ceil(radius)}px`);
  root.dataset.vt = 'theme';
  try {
    const t = document.startViewTransition(update);
    t.finished.finally(() => delete root.dataset.vt);
  } catch {
    delete root.dataset.vt;
    update();
  }
}

/** Flip between dark and light and remember the choice; `origin` is the control that triggered it. */
export function toggleTheme(origin = null) {
  storageSet(KEY, effectiveTheme() === 'dark' ? 'light' : 'dark');
  reveal(apply, origin);
}

export function onThemeChange(fn) {
  listeners.add(fn);
  return () => listeners.delete(fn);
}

export function initTheme() {
  apply();
  media.addEventListener('change', () => {
    if (!storedTheme()) apply();
  });
  window.addEventListener('storage', (e) => {
    if (e.key === KEY) apply();
  });
}
