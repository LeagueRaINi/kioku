// Tiny DOM builder. Strings always become text nodes; nothing here ever parses HTML.

const PROPS = new Set(['value', 'checked', 'selected', 'indeterminate', 'textContent', 'files', 'multiple', 'muted', 'volume']);

function setProp(el, key, value) {
  if (value === undefined || value === null || value === false) {
    if (key === 'value' || key === 'textContent') el[key] = '';
    return;
  }
  if (key === 'class' || key === 'className') {
    el.setAttribute('class', Array.isArray(value) ? value.filter(Boolean).join(' ') : value);
  } else if (key === 'dataset') {
    for (const [k, v] of Object.entries(value)) if (v !== undefined && v !== null) el.dataset[k] = v;
  } else if (key === 'style') {
    if (typeof value === 'string') el.setAttribute('style', value);
    else for (const [k, v] of Object.entries(value)) {
      if (k.startsWith('--')) el.style.setProperty(k, v);
      else el.style[k] = v;
    }
  } else if (key === 'on') {
    for (const [type, fn] of Object.entries(value)) el.addEventListener(type, fn);
  } else if (key === 'ref') {
    value(el);
  } else if (key.startsWith('on') && typeof value === 'function') {
    el.addEventListener(key.slice(2).toLowerCase(), value);
  } else if (PROPS.has(key)) {
    el[key] = value;
  } else if (value === true) {
    el.setAttribute(key, '');
  } else {
    el.setAttribute(key, String(value));
  }
}

export function append(parent, children) {
  for (const child of children) {
    if (child === null || child === undefined || child === false || child === true) continue;
    if (Array.isArray(child)) append(parent, child);
    else if (child instanceof Node) parent.appendChild(child);
    else parent.appendChild(document.createTextNode(String(child)));
  }
  return parent;
}

/** h('div', {class: 'x', onClick: fn}, 'text', childNode, [more]) */
export function h(tag, props, ...children) {
  const el = document.createElement(tag);
  if (props && (typeof props !== 'object' || props instanceof Node || Array.isArray(props))) {
    children.unshift(props);
  } else if (props) {
    for (const [k, v] of Object.entries(props)) setProp(el, k, v);
  }
  return append(el, children);
}

/** Replace all children of `el`. */
export function mount(el, ...children) {
  el.replaceChildren();
  return append(el, children);
}

export function text(el, value) {
  const s = value === null || value === undefined ? '' : String(value);
  if (el.textContent !== s) el.textContent = s;
  return el;
}

export const $ = (sel, root = document) => root.querySelector(sel);
export const $$ = (sel, root = document) => Array.from(root.querySelectorAll(sel));

export function prefersReducedMotion() {
  return matchMedia('(prefers-reduced-motion: reduce)').matches;
}

let navDirection = '';

/** Mark the next route change as moving 'forward' (deeper) or 'back' (up) for a directional slide. */
export function setNavDirection(dir) {
  navDirection = dir;
}

const ENTER_FROM = { forward: 'translateX(16px)', back: 'translateX(-16px)', '': 'translateY(4px)' };

/**
 * Swap the routed view synchronously, then let the new content enter (fade + 4px rise, or a
 * directional slide for folder navigation). `update` returns the element that received the view.
 * This deliberately does not use document.startViewTransition: while a view transition runs, the
 * browser hit-tests the document element, so clicks on the freshly rendered list would be lost.
 */
export function withTransition(update) {
  const dir = navDirection;
  navDirection = '';
  const el = update();
  if (!el || prefersReducedMotion() || document.hidden) return;
  el.animate([{ opacity: 0, transform: ENTER_FROM[dir] ?? ENTER_FROM[''] }, { opacity: 1, transform: 'none' }], { duration: 240, easing: 'cubic-bezier(0.22, 1, 0.36, 1)' });
}

export function debounce(fn, ms) {
  let t = 0;
  const wrapped = (...args) => {
    clearTimeout(t);
    t = setTimeout(() => fn(...args), ms);
  };
  wrapped.cancel = () => clearTimeout(t);
  return wrapped;
}

/** Coalesce many calls into one per animation frame. */
export function rafBatch(fn) {
  let pending = 0;
  const run = () => {
    pending = 0;
    fn();
  };
  const schedule = () => {
    if (!pending) pending = requestAnimationFrame(run);
  };
  schedule.cancel = () => {
    if (pending) cancelAnimationFrame(pending);
    pending = 0;
  };
  return schedule;
}

export function uid(prefix = 'id') {
  return `${prefix}-${Math.random().toString(36).slice(2, 10)}`;
}

/** Trigger a browser download via a temporary anchor. */
export function downloadUrl(url) {
  const a = h('a', { href: url, download: '', hidden: true });
  document.body.append(a);
  a.click();
  a.remove();
}

export async function copyText(value) {
  try {
    await navigator.clipboard.writeText(value);
    return true;
  } catch {
    const ta = h('textarea', { value, readonly: true, style: { position: 'fixed', opacity: '0' } });
    // Under a modal, <body> is inert: only the topmost dialog can hold the selection.
    const host = [...document.querySelectorAll('dialog[open]')].pop() ?? document.body;
    host.append(ta);
    ta.select();
    let ok = false;
    try {
      ok = document.execCommand('copy');
    } catch {
      ok = false;
    }
    ta.remove();
    return ok;
  }
}

export function storageGet(key, fallback) {
  try {
    const raw = localStorage.getItem(key);
    return raw === null ? fallback : JSON.parse(raw);
  } catch {
    return fallback;
  }
}

export function storageSet(key, value) {
  try {
    localStorage.setItem(key, JSON.stringify(value));
  } catch {
    /* storage full or disabled: preferences are best-effort */
  }
}
