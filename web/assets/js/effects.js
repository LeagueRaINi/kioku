// Pointer-reactive effects layer. One passive, delegated pointer listener coalesced with rAF writes
// only custom properties / transforms / opacity:
//   [data-spot]        cursor spotlight (--px, --py, --spot)
//   [data-magnetic]    drift toward the pointer (--mx, --my)
//   [data-tilt]        3D tilt toward the pointer (--rx, --ry)
//   [data-glide]       container whose [data-glide-item] children share one gliding hover highlight
// plus forwarding to live signal fields (standalone pages, drag overlay) and number tweens. Disabled
// under reduced motion; hover effects are skipped for coarse/touch pointers.
import { fieldsPointer, fieldsLeave, fieldsRipple, fieldsInvalidate } from './components/signal-field.js';

const reduced = matchMedia('(prefers-reduced-motion: reduce)');
const finePointer = matchMedia('(hover: hover) and (pointer: fine)');

let px = 0;
let py = 0;
let target = null;
let pointerType = 'mouse';
let pending = 0;

const spot = { el: null, rect: null };
const mag = { el: null, rect: null };
const tilt = { el: null, rect: null };
const glide = { container: null, item: null };

const hoverEnabled = () => !reduced.matches && finePointer.matches && pointerType !== 'touch';

function rectOf(state) {
  if (!state.rect) state.rect = state.el.getBoundingClientRect();
  return state.rect;
}

function setSpot(el) {
  if (spot.el === el) return;
  spot.el?.style.setProperty('--spot', '0');
  spot.el = el;
  spot.rect = null;
  el?.style.setProperty('--spot', '1');
}

function setMag(el) {
  if (mag.el === el) return;
  if (mag.el) {
    mag.el.style.setProperty('--mx', '0px');
    mag.el.style.setProperty('--my', '0px');
  }
  mag.el = el;
  mag.rect = null;
}

function setTilt(el) {
  if (tilt.el === el) return;
  if (tilt.el) {
    tilt.el.style.setProperty('--rx', '0deg');
    tilt.el.style.setProperty('--ry', '0deg');
  }
  tilt.el = el;
  tilt.rect = null;
}

// ── gliding highlight ──
function glideEl(container) {
  let g = container.__glide;
  if (!g || g.parentNode !== container) {
    g = document.createElement('div');
    g.className = 'glide';
    g.setAttribute('aria-hidden', 'true');
    container.prepend(g);
    container.__glide = g;
  }
  return g;
}

function itemRect(item) {
  return { x: item.offsetLeft, y: item.offsetTop, w: item.offsetWidth, h: item.offsetHeight };
}

function moveGlide(container, item) {
  if (glide.container && glide.container !== container) hideGlide();
  glide.container = container;
  glide.item = item;
  const g = glideEl(container);
  const r = itemRect(item);
  if (!r) return;
  const wasOn = g.classList.contains('is-on');
  if (!wasOn) g.classList.add('is-instant');
  g.style.transform = `translate(${r.x}px, ${r.y}px)`;
  g.style.width = `${r.w}px`;
  g.style.height = `${r.h}px`;
  g.classList.add('is-on');
  if (!wasOn) requestAnimationFrame(() => g.classList.remove('is-instant'));
}

function hideGlide() {
  glide.container?.__glide?.classList.remove('is-on');
  glide.container = null;
  glide.item = null;
}

function clearHover() {
  setSpot(null);
  setMag(null);
  setTilt(null);
  hideGlide();
}

function frame() {
  pending = 0;
  fieldsPointer(px, py);
  if (!hoverEnabled() || !target?.closest) {
    clearHover();
    return;
  }

  setSpot(target.closest('[data-spot]'));
  if (spot.el) {
    const r = rectOf(spot);
    spot.el.style.setProperty('--px', `${Math.round(px - r.left)}px`);
    spot.el.style.setProperty('--py', `${Math.round(py - r.top)}px`);
  }

  setMag(target.closest('[data-magnetic]'));
  if (mag.el && !mag.el.disabled) {
    const r = rectOf(mag);
    const dx = Math.max(-3, Math.min(3, (px - (r.left + r.width / 2)) * 0.18));
    const dy = Math.max(-3, Math.min(3, (py - (r.top + r.height / 2)) * 0.18));
    mag.el.style.setProperty('--mx', `${dx.toFixed(2)}px`);
    mag.el.style.setProperty('--my', `${dy.toFixed(2)}px`);
  }

  setTilt(target.closest('[data-tilt]'));
  if (tilt.el) {
    const r = rectOf(tilt);
    const nx = (px - r.left) / r.width - 0.5;
    const ny = (py - r.top) / r.height - 0.5;
    tilt.el.style.setProperty('--ry', `${(nx * 8).toFixed(2)}deg`);
    tilt.el.style.setProperty('--rx', `${(-ny * 8).toFixed(2)}deg`);
  }

  const item = target.closest('[data-glide-item]');
  const container = item?.parentElement?.closest('[data-glide]');
  if (item && container) {
    if (item !== glide.item) moveGlide(container, item);
  } else if (glide.item && !glide.container?.contains(document.activeElement)) {
    hideGlide();
  }
}

function onMove(e) {
  px = e.clientX;
  py = e.clientY;
  target = e.target;
  pointerType = e.pointerType || 'mouse';
  if (!pending) pending = requestAnimationFrame(frame);
}

function onLeave() {
  cancelAnimationFrame(pending);
  pending = 0;
  target = null;
  clearHover();
  fieldsLeave();
}

/** Keyboard focus moves the gliding highlight too (menus, tabs, segmented controls). */
function onFocusIn(e) {
  if (reduced.matches) return;
  const item = e.target.closest?.('[data-glide-item]');
  const container = item?.parentElement?.closest('[data-glide]');
  if (item && container && e.target.matches(':focus-visible')) moveGlide(container, item);
}

/** Install the effects layer once. */
export function initEffects() {
  document.addEventListener('pointermove', onMove, { passive: true });
  document.addEventListener('pointerover', onMove, { passive: true });
  document.documentElement.addEventListener('pointerleave', onLeave, { passive: true });
  document.addEventListener(
    'pointerdown',
    (e) => {
      if (!reduced.matches) fieldsRipple(e.clientX, e.clientY, e.pointerType === 'touch' ? 0.6 : 0.8);
    },
    { passive: true },
  );
  // Cached rects go stale when anything scrolls or resizes.
  const invalidate = () => {
    spot.rect = null;
    mag.rect = null;
    tilt.rect = null;
    glide.item = null;
    fieldsInvalidate();
  };
  document.addEventListener('scroll', invalidate, { passive: true, capture: true });
  window.addEventListener('resize', invalidate, { passive: true });
  document.addEventListener('focusin', onFocusIn);
}

// ── number tweens ──
const tweens = new Map();
let tweenFrame = 0;

function runTweens(now) {
  tweenFrame = 0;
  for (const [el, t] of tweens) {
    const p = Math.min(1, (now - t.start) / t.duration);
    const e = 1 - (1 - p) ** 3;
    el.__tv = t.from + (t.to - t.from) * e;
    const s = t.format(el.__tv);
    if (el.textContent !== s) el.textContent = s;
    if (p >= 1) {
      el.__tv = t.to;
      tweens.delete(el);
    }
  }
  if (tweens.size) tweenFrame = requestAnimationFrame(runTweens);
}

/** Set plain text on an element that may also be tweened, cancelling any running tween. */
export function plainText(el, value) {
  tweens.delete(el);
  el.__tk = undefined;
  el.__tv = undefined;
  el.__tt = undefined;
  if (el.textContent !== value) el.textContent = value;
}

/**
 * Set `el`'s text to format(value), tweening from the previous value when the same `key` is shown.
 * `key` identifies what the element represents (recycled rows pass the item id).
 */
export function tweenNumber(el, value, format, key = '') {
  const same = el.__tk === key && el.__tv !== undefined && Number.isFinite(el.__tv);
  el.__tk = key;
  if (!same || reduced.matches || !Number.isFinite(value)) {
    tweens.delete(el);
    el.__tv = value;
    el.__tt = value;
    const s = format(value);
    if (el.textContent !== s) el.textContent = s;
    return;
  }
  if (el.__tt === value) return;
  el.__tt = value;
  tweens.set(el, { from: el.__tv, to: value, start: performance.now(), duration: 380, format });
  if (!tweenFrame) tweenFrame = requestAnimationFrame(runTweens);
}
