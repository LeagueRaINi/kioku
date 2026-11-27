// Signal lines: a handful of long, thin nerve fibres traced through a smooth noise flow field, drawn on
// a <canvas> behind the standalone pages (fixed to the viewport) and inside the file drag-over overlay.
//
// There are no loose ends: every main fibre starts and ends outside the visible field (past the edges
// or under the top bar), and every side branch leaves its parent tangentially and either runs off the
// field or merges tangentially into another fibre, its last point lying exactly on that fibre's curve.
// Junctions carry a tiny synapse dot. Fibres keep an even spacing and route around obstacles: the words
// of loose text (`data-quiet`: the line boxes of its text, plus icons and buttons) and opaque panels
// (`data-solid`). The layout is deterministic for a given size and obstacle set and is rebuilt
// (debounced) only when either changes: resize, content swaps, entrance animations, late fonts, and
// scrolling once it has settled. Obstacles are measured in canvas coordinates (viewport coordinates for
// the fixed page field, which does not scroll).
//
// The pointer is a stimulus: fibres near it brighten toward the accent, and moving it sends small comets
// along the nearest fibres away from the pointer; a comet that reaches a junction continues onto the
// connected fibre (weaker), lighting the synapse dot. A click fires every fibre within reach. In drag
// mode (the drop overlay) the field is energized: a wider glow follows the dragged files and comets
// stream from the pointer continuously; `burst()` fires the drop. The rAF loop stops as soon as the last
// comet and glow are gone. Under reduced motion the fibres and synapses are drawn once, without a loop.
// Pointer input arrives from js/effects.js (and from dragover in the files view).
import { onThemeChange } from '../theme.js';

const TAU = Math.PI * 2;
const SEED = 0x5191a1;
const STEP = 5; // px between fibre points
const STIM_R = 170; // local brightening radius
const SPAWN_R = 110; // pointer distance that starts comets
const CLICK_R = 300;
const SPEED = 0.42; // px per ms
const RANGE = 760; // px for a comet to fade to ~1/e
const COOLDOWN = 240; // ms between comets on one fibre
const JUNCTION_KEEP = 0.72; // strength kept when a comet crosses onto another fibre
const LIT_LEVELS = 4;
const LIT_MIN = 0.05; // dimmest glow that is drawn
const TAIL = 64; // px
const COMETS = 96;
// Drag mode: wider glow, comets streaming from the pointer at a limited rate.
const DRAG_STIM_R = 240;
const DRAG_SPAWN_R = 190;
const DRAG_INTERVAL = 90; // ms between spawn passes
const DRAG_DRIVE = 0.8;
// Layout.
const CLEAR = 46; // keep-out distance from text and panels
const INFLUENCE = 170; // distance over which the flow starts bending around an obstacle
const TURN = 0.05; // max heading change per step (rad): minimum radius ≈ 100 px
const EDGE = 24; // a fibre ends this far outside the visible field
const SPACING = 46; // minimum distance between fibres (except where they cross)
const MAX_RUN = 26; // points (130 px) a fibre may stay within SPACING of another: crossings pass, parallels don't
const CAPTURE = 70; // a branch merges into a fibre it approaches within this distance…
const CAPTURE_COS = 0.75; // …at an angle below ~41°
// Rebuild scheduling.
const BUILD_DELAY = 100; // ms of quiet before a layout change is measured
const SCROLL_IDLE = 160; // ms after the last scroll event

const reducedMotion = matchMedia('(prefers-reduced-motion: reduce)');
const fields = new Set();
let colors = null;
let themeHooked = false;

const clamp = (v, lo, hi) => (v < lo ? lo : v > hi ? hi : v);
const smoothstep = (t) => (t <= 0 ? 0 : t >= 1 ? 1 : t * t * (3 - 2 * t));
const wrap = (a) => a - TAU * Math.floor((a + Math.PI) / TAU);
const rgba = ([r, g, b], a = 1) => `rgba(${r}, ${g}, ${b}, ${a})`;

function hash(a, b, salt = 0) {
  let x = Math.imul(a ^ Math.imul(salt + 1, 0x9e3779b1), 0x85ebca6b) ^ Math.imul(b + 0x632be5ab, 0xc2b2ae35);
  x ^= x >>> 15;
  x = Math.imul(x, 0x2c1b3c6d);
  x ^= x >>> 12;
  x = Math.imul(x, 0x297a2d39);
  x ^= x >>> 15;
  return (x >>> 0) / 4294967296;
}

/** Seeded PRNG (mulberry32). */
function rng(seed) {
  let s = seed >>> 0;
  return () => {
    s = (s + 0x6d2b79f5) >>> 0;
    let t = s;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function vnoise(x, y, seed) {
  const xi = Math.floor(x);
  const yi = Math.floor(y);
  const xf = x - xi;
  const yf = y - yi;
  const u = xf * xf * (3 - 2 * xf);
  const v = yf * yf * (3 - 2 * yf);
  const a = hash(xi, yi, seed);
  const b = hash(xi + 1, yi, seed);
  const c = hash(xi, yi + 1, seed);
  const d = hash(xi + 1, yi + 1, seed);
  return a + (b - a) * u + (c - a) * v + (a - b - c + d) * u * v;
}

/** Flow direction offset (two octaves); each fibre samples the field at its own offset. */
const flow = (x, y, ox, oy) => (vnoise((x + ox) / 560, (y + oy) / 560, 3) - 0.5) * 1.5 + (vnoise((x + ox) / 210, (y + oy) / 210, 4) - 0.5) * 0.4;

/** Signed distance to a rounded rectangle obstacle. */
function sd(o, x, y) {
  const qx = Math.abs(x - o.cx) - o.hx + o.r;
  const qy = Math.abs(y - o.cy) - o.hy + o.r;
  return Math.hypot(Math.max(qx, 0), Math.max(qy, 0)) + Math.min(Math.max(qx, qy), 0) - o.r;
}

function resolveColor(css) {
  const c = document.createElement('canvas');
  c.width = 1;
  c.height = 1;
  const x = c.getContext('2d', { willReadFrequently: true });
  x.fillStyle = '#000';
  x.fillStyle = css;
  x.fillRect(0, 0, 1, 1);
  const d = x.getImageData(0, 0, 1, 1).data;
  return [d[0], d[1], d[2], d[3] / 255];
}

/** Resolve a CSS custom property (oklch / color-mix) to [r, g, b, a]. */
export function tokenColor(name, fallback) {
  const probe = document.createElement('span');
  probe.style.display = 'none';
  document.body.append(probe);
  probe.style.color = getComputedStyle(document.documentElement).getPropertyValue(name).trim() || fallback;
  const css = getComputedStyle(probe).color;
  probe.remove();
  return resolveColor(css);
}

/** Soft radial halo (same falloff as the upload network's somas). */
function haloSprite([r, g, b], size = 64) {
  const c = document.createElement('canvas');
  c.width = size;
  c.height = size;
  const x = c.getContext('2d');
  const grad = x.createRadialGradient(size / 2, size / 2, 0, size / 2, size / 2, size / 2);
  grad.addColorStop(0, `rgba(${r}, ${g}, ${b}, 1)`);
  grad.addColorStop(0.16, `rgba(${r}, ${g}, ${b}, 0.62)`);
  grad.addColorStop(0.42, `rgba(${r}, ${g}, ${b}, 0.18)`);
  grad.addColorStop(1, `rgba(${r}, ${g}, ${b}, 0)`);
  x.fillStyle = grad;
  x.fillRect(0, 0, size, size);
  return c;
}

function readColors() {
  const accent = tokenColor('--accent', 'slateblue');
  const text = tokenColor('--text', 'white');
  const bg = tokenColor('--bg', 'black');
  const dark = 0.2126 * bg[0] + 0.7152 * bg[1] + 0.0722 * bg[2] < 128;
  const hot = dark ? [255, 255, 255] : accent.slice(0, 3).map((v) => Math.round(v * 0.82));
  colors = {
    dark,
    // Dark: additive light. Light: normal blending, deeper accent, firmer hairlines (as the upload network).
    blend: dark ? 'lighter' : 'source-over',
    haloGain: dark ? 1 : 0.62,
    baseStroke: rgba(text),
    accentStroke: rgba(accent),
    dotFill: rgba(text),
    baseAlpha: dark ? 0.11 : 0.14,
    dotAlpha: dark ? 0.24 : 0.3,
    litAlpha: dark ? 0.75 : 0.8,
    sprites: { accent: haloSprite(accent), hot: haloSprite(hot) },
  };
}

function hookGlobals() {
  if (themeHooked) return;
  themeHooked = true;
  // Synchronous redraw so a theme-reveal snapshot already has the new colors.
  onThemeChange(() => {
    readColors();
    for (const f of fields) f.render();
  });
  reducedMotion.addEventListener('change', () => {
    for (const f of fields) {
      f.stop();
      f.render();
    }
  });
}

export class SignalField {
  /**
   * @param {HTMLElement} host  receives the canvas
   * @param {{fixed?: boolean, drag?: boolean}} opts  fixed: canvas covers the viewport (standalone pages);
   *   drag: energized drop-overlay mode (no obstacles)
   */
  constructor(host, { fixed = false, drag = false } = {}) {
    hookGlobals();
    if (!colors) readColors();
    this.host = host;
    this.fixed = fixed;
    this.drag = drag;
    host.classList.add('signal-field-host');
    this.canvas = document.createElement('canvas');
    this.canvas.className = fixed ? 'signal-field signal-field--fixed' : 'signal-field';
    this.canvas.setAttribute('aria-hidden', 'true');
    host.prepend(this.canvas);
    this.ctx = this.canvas.getContext('2d');

    this.w = 0;
    this.h = 0;
    this.dpr = 1;
    this.rect = null;
    this.top = 0;
    this.obs = [];
    this.fibres = [];
    this.junctions = [];
    this.grid = new Map();
    this.path = null;
    this.comets = Array.from({ length: COMETS }, () => ({ on: false, f: null, pos: 0, dir: 1, s: 0, s0: 0, travel: 0 }));
    this.flashes = [];
    this.ptr = { x: -1e4, y: -1e4, inside: false, movedAt: 0, speed: 0 };
    this.lastDragSpawn = 0;
    this.signature = '';
    this.raf = 0;
    this.running = false;
    this.lastStep = 0;
    this.buildTimer = 0;
    this.frame = this.frame.bind(this);

    this.ro = new ResizeObserver(() => this.resize());
    this.ro.observe(this.canvas);
    this.onVisibility = () => {
      if (document.hidden) this.stop();
      else this.wake();
    };
    document.addEventListener('visibilitychange', this.onVisibility);
    if (!drag) {
      // Obstacles move with content swaps, entrance animations, late fonts and (settled) scrolling.
      const soon = () => this.requestBuild(BUILD_DELAY);
      this.onScroll = () => this.requestBuild(SCROLL_IDLE);
      this.onAnimationDone = soon;
      document.addEventListener('scroll', this.onScroll, { capture: true, passive: true });
      host.addEventListener('animationend', soon);
      host.addEventListener('transitionend', soon);
      this.mo = new MutationObserver(soon);
      this.mo.observe(host, { childList: true, subtree: true, characterData: true, attributes: true, attributeFilter: ['data-quiet', 'data-solid', 'hidden'] });
      this.obstacleRo = new ResizeObserver(soon);
      this.observed = new Set();
      document.fonts?.ready.then(soon);
    }
    fields.add(this);
    this.resize();
  }

  // ───────── sizing & rebuild scheduling ─────────

  resize() {
    if (!this.canvas) return;
    const r = this.canvas.getBoundingClientRect();
    this.rect = r;
    const dpr = Math.min(2, window.devicePixelRatio || 1);
    const w = Math.round(r.width);
    const h = Math.round(r.height);
    if (w === this.w && h === this.h && dpr === this.dpr) return;
    this.w = w;
    this.h = h;
    this.dpr = dpr;
    this.canvas.width = Math.max(1, Math.round(w * dpr));
    this.canvas.height = Math.max(1, Math.round(h * dpr));
    // The bitmap was cleared: show the current fibres until the debounced rebuild lands.
    this.render();
    this.requestBuild(this.drag ? 0 : BUILD_DELAY);
  }

  /** Measure obstacles after `delay` ms of quiet; rebuild only if they (or the size) changed. */
  requestBuild(delay) {
    if (!this.canvas) return;
    clearTimeout(this.buildTimer);
    this.buildTimer = setTimeout(() => this.maybeBuild(), delay);
  }

  maybeBuild() {
    this.buildTimer = 0;
    if (!this.canvas || !this.w || !this.h) return;
    // Wait out finite animations (an entering card) so the layout is measured where things settle.
    const moving = this.drag ? [] : this.host.getAnimations({ subtree: true }).filter((a) => a.playState === 'running' && Number.isFinite(a.effect?.getComputedTiming().endTime));
    if (moving.length) {
      Promise.all(moving.map((a) => a.finished.catch(() => {}))).then(() => this.requestBuild(0));
      return;
    }
    if (!this.fixed) this.rect = this.canvas.getBoundingClientRect();
    const { obstacles, top } = this.measure();
    const signature = `${this.w}x${this.h}@${top}|${obstacles.map((o) => o.map(Math.round).join(',')).join(';')}`;
    if (signature === this.signature && this.path) return;
    const first = !this.path;
    this.signature = signature;
    this.top = top;
    this.obs = this.merge(obstacles);
    this.layout();
    this.render();
    if (!reducedMotion.matches) this.canvas.animate([{ opacity: 0 }, { opacity: 1 }], { duration: first ? 600 : 300, easing: 'ease-out' });
  }

  /** Obstacle boxes and the top edge of the visible field, in canvas coordinates. */
  measure() {
    if (this.drag) return { obstacles: [], top: 0 };
    const ox = this.fixed ? 0 : this.rect.left;
    const oy = this.fixed ? 0 : this.rect.top;
    const rects = [];
    const push = (r) => {
      if (r.width > 0 && r.height > 0) rects.push([r.left - ox, r.top - oy, r.right - ox, r.bottom - oy]);
    };
    const range = document.createRange();
    const marked = this.host.querySelectorAll('[data-quiet], [data-solid]');
    // Size changes of the obstacles trigger a rebuild; observe each element once (observing fires once).
    const current = new Set(marked);
    for (const el of this.observed) {
      if (!current.has(el)) {
        this.obstacleRo.unobserve(el);
        this.observed.delete(el);
      }
    }
    for (const el of marked) {
      if (!this.observed.has(el)) {
        this.observed.add(el);
        this.obstacleRo.observe(el);
      }
      if (el.hasAttribute('data-solid')) {
        push(el.getBoundingClientRect());
        continue;
      }
      const walker = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
      for (let node = walker.nextNode(); node; node = walker.nextNode()) {
        if (!node.data.trim()) continue;
        range.selectNodeContents(node);
        for (const r of range.getClientRects()) push(r);
      }
      for (const media of el.querySelectorAll('svg, img, button, a.btn')) push(media.getBoundingClientRect());
    }
    const bar = this.host.querySelector('.standalone__bar');
    const top = bar ? Math.round(clamp(bar.getBoundingClientRect().bottom - oy, 0, this.h)) : 0;
    return { obstacles: rects, top };
  }

  /** Rounded-rectangle obstacles; boxes whose clearance zones touch are merged. */
  merge(input) {
    const rects = input.map((r) => r.slice());
    for (let merged = true; merged; ) {
      merged = false;
      for (let i = 0; i < rects.length && !merged; i++) {
        for (let j = i + 1; j < rects.length; j++) {
          const a = rects[i];
          const b = rects[j];
          if (a[0] - 2 * CLEAR < b[2] && b[0] - 2 * CLEAR < a[2] && a[1] - 2 * CLEAR < b[3] && b[1] - 2 * CLEAR < a[3]) {
            rects[i] = [Math.min(a[0], b[0]), Math.min(a[1], b[1]), Math.max(a[2], b[2]), Math.max(a[3], b[3])];
            rects.splice(j, 1);
            merged = true;
            break;
          }
        }
      }
    }
    return rects.map(([l, t, r, b]) => {
      const hx = (r - l) / 2;
      const hy = (b - t) / 2;
      return { cx: (l + r) / 2, cy: (t + b) / 2, hx, hy, r: Math.min(40, hx, hy) };
    });
  }

  // ───────── layout ─────────

  clearance(x, y) {
    let d = Infinity;
    for (const o of this.obs) d = Math.min(d, sd(o, x, y));
    return d;
  }

  /** True if a fibre runs along an edge of the field and comes back in (only its ends may leave it). */
  grazes(xs, ys) {
    const { w, h } = this;
    const band = (k) => xs[k] < 30 || xs[k] > w - 30 || ys[k] > h - 30 || ys[k] < this.top + 20;
    let first = 0;
    while (first < xs.length && band(first)) first++;
    let last = xs.length - 1;
    while (last > first && band(last)) last--;
    for (let k = first; k <= last; k++) if (band(k)) return true;
    return false;
  }

  visible(x, y) {
    return x >= 0 && x <= this.w && y >= this.top && y <= this.h;
  }

  outside(x, y) {
    return x < -EDGE || x > this.w + EDGE || y > this.h + EDGE || y < this.top - EDGE;
  }

  /**
   * Trace a streamline from (x, y). The heading turns at most TURN per step toward the flow direction
   * (base angle `a0` + noise), bent tangentially around obstacles. `capture(x, y, heading, len)` may end
   * the trace by returning a merge target. Returns the points and how it ended.
   */
  trace(x, y, heading, { a0, ox, oy, gain = 1, maxLen, ramp = 0, capture = null }) {
    const xs = [x];
    const ys = [y];
    const obs = this.obs;
    const sides = new Int8Array(obs.length);
    let th = heading;
    let minClear = this.clearance(x, y);
    for (let len = STEP; len < maxLen; len += STEP) {
      let dx = Math.cos(a0 + flow(x, y, ox, oy) * gain);
      let dy = Math.sin(a0 + flow(x, y, ox, oy) * gain);
      for (let k = 0; k < obs.length; k++) {
        const o = obs[k];
        const d = sd(o, x, y);
        if (d > CLEAR + INFLUENCE) {
          sides[k] = 0;
          continue;
        }
        const gx = sd(o, x + 1, y) - sd(o, x - 1, y);
        const gy = sd(o, x, y + 1) - sd(o, x, y - 1);
        const gl = Math.hypot(gx, gy) || 1;
        const nx = gx / gl;
        const ny = gy / gl;
        // Pick the way around once per encounter (the side the flow already leans to) and keep it.
        if (!sides[k]) sides[k] = nx * dy - ny * dx >= 0 ? 1 : -1;
        const tx = -ny * sides[k];
        const ty = nx * sides[k];
        const w = smoothstep((CLEAR + INFLUENCE - d) / INFLUENCE);
        if (dx * nx + dy * ny < 0) {
          dx = dx * (1 - w) + tx * w;
          dy = dy * (1 - w) + ty * w;
        }
        if (d < CLEAR * 1.25) {
          const push = ((CLEAR * 1.25 - d) / CLEAR) * 2;
          dx += nx * push;
          dy += ny * push;
        }
      }
      const limit = ramp ? TURN * Math.min(1, len / ramp) : TURN;
      th += clamp(wrap(Math.atan2(dy, dx) - th), -limit, limit);
      x += Math.cos(th) * STEP;
      y += Math.sin(th) * STEP;
      xs.push(x);
      ys.push(y);
      minClear = Math.min(minClear, this.clearance(x, y));
      if (this.outside(x, y)) return { xs, ys, end: 'exit', minClear };
      const target = capture?.(x, y, th, len);
      if (target) {
        this.blendInto(xs, ys, th, target);
        for (let k = xs.length - 1; k > xs.length - 40 && k > 0; k--) minClear = Math.min(minClear, this.clearance(xs[k], ys[k]));
        return { xs, ys, end: 'merge', target, minClear };
      }
    }
    return { xs, ys, end: 'open', minClear };
  }

  /** Append a cubic that leaves the trace's head along its heading and lands exactly on the target vertex along its tangent. */
  blendInto(xs, ys, th, { f, j, sense }) {
    const px = xs[xs.length - 1];
    const py = ys[ys.length - 1];
    const qx = f.xs[j];
    const qy = f.ys[j];
    const tq = this.tangent(f, j);
    const L = Math.hypot(qx - px, qy - py);
    const k = L * 0.42;
    const c1x = px + Math.cos(th) * k;
    const c1y = py + Math.sin(th) * k;
    const c2x = qx - tq.x * sense * k;
    const c2y = qy - tq.y * sense * k;
    const n = Math.max(2, Math.ceil((L * 1.1) / STEP));
    for (let i = 1; i <= n; i++) {
      const t = i / n;
      const u = 1 - t;
      xs.push(u * u * u * px + 3 * u * u * t * c1x + 3 * u * t * t * c2x + t * t * t * qx);
      ys.push(u * u * u * py + 3 * u * u * t * c1y + 3 * u * t * t * c2y + t * t * t * qy);
    }
    xs[xs.length - 1] = qx;
    ys[ys.length - 1] = qy;
  }

  tangent(f, j) {
    const a = Math.max(0, j - 1);
    const b = Math.min(f.n - 1, j + 1);
    const dx = f.xs[b] - f.xs[a];
    const dy = f.ys[b] - f.ys[a];
    const l = Math.hypot(dx, dy) || 1;
    return { x: dx / l, y: dy / l };
  }

  // Spatial hash of accepted fibre points (spacing checks, merge capture).
  cellKey(x, y) {
    return Math.floor(x / SPACING) * 4096 + Math.floor(y / SPACING) + 2048 * 4096 + 2048;
  }

  index(fi) {
    const f = this.fibres[fi];
    for (let j = 0; j < f.n; j++) {
      const key = this.cellKey(f.xs[j], f.ys[j]);
      let cell = this.grid.get(key);
      if (!cell) this.grid.set(key, (cell = []));
      cell.push(fi, j);
    }
  }

  /** Nearest indexed point within `r` of (x, y), skipping fibres for which `skip(fi, j)` is true. */
  near(x, y, r, skip) {
    const cx = Math.floor(x / SPACING);
    const cy = Math.floor(y / SPACING);
    const span = Math.ceil(r / SPACING);
    let best = r * r;
    let hit = null;
    for (let i = -span; i <= span; i++) {
      for (let k = -span; k <= span; k++) {
        const cell = this.grid.get((cx + i) * 4096 + cy + k + 2048 * 4096 + 2048);
        if (!cell) continue;
        for (let q = 0; q < cell.length; q += 2) {
          const fi = cell[q];
          const j = cell[q + 1];
          if (skip?.(fi, j)) continue;
          const f = this.fibres[fi];
          const d = (f.xs[j] - x) ** 2 + (f.ys[j] - y) ** 2;
          if (d < best) {
            best = d;
            hit = { fi, j, d: Math.sqrt(d) };
          }
        }
      }
    }
    return hit;
  }

  /** True if the visible part of a candidate runs alongside existing fibres (parallel or clustered). */
  crowded(xs, ys, from, to, skip) {
    let run = 0;
    let close = 0;
    let seen = 0;
    for (let j = from; j < to; j++) {
      if (!this.visible(xs[j], ys[j])) {
        run = 0;
        continue;
      }
      seen++;
      if (this.near(xs[j], ys[j], SPACING, skip)) {
        close++;
        if (++run > MAX_RUN) return true;
      } else run = 0;
    }
    return seen > 0 && close > seen * 0.22;
  }

  /** Merge test for a trace: an existing fibre within CAPTURE, approached at a shallow angle. */
  captureFor(skip) {
    return (x, y, th, len) => {
      if (len < 120) return null;
      const hit = this.near(x, y, CAPTURE, skip);
      if (!hit) return null;
      const B = this.fibres[hit.fi];
      const tb = this.tangent(B, hit.j);
      const dot = Math.cos(th) * tb.x + Math.sin(th) * tb.y;
      if (Math.abs(dot) < CAPTURE_COS) return null;
      const sb = dot > 0 ? 1 : -1;
      const jq = hit.j + sb * Math.round(Math.max(80, hit.d * 2.4) / STEP);
      if (jq < 3 || jq > B.n - 4 || !this.visible(B.xs[jq], B.ys[jq])) return null;
      if (this.junctions.some((J) => Math.hypot(J.x - B.xs[jq], J.y - B.ys[jq]) < 100)) return null;
      return { f: B, fi: hit.fi, j: jq, sense: sb };
    };
  }

  /** Junction: a comet on F at jF moving dirF continues on T at jT moving dirT (and back the other way). */
  connect(F, jF, dirF, T, jT, dirT) {
    const junction = { x: T.xs[jT], y: T.ys[jT], lit: 0 };
    this.junctions.push(junction);
    F.ports.push({ j: jF, dir: dirF, to: T, toJ: jT, toDir: dirT, junction });
    T.ports.push({ j: jT, dir: -dirT, to: F, toJ: jF, toDir: -dirF, junction });
  }

  layout() {
    const { w, h } = this;
    const rand = rng(SEED);
    this.fibres = [];
    this.junctions = [];
    this.flashes = [];
    this.grid = new Map();
    const maxLen = (w + h) * 3;
    const add = (xs, ys, branch) => {
      const f = { xs: Float32Array.from(xs), ys: Float32Array.from(ys), n: xs.length, branch, ports: [], lit: new Float32Array(xs.length), lastSpawn: -1e9 };
      this.fibres.push(f);
      this.index(this.fibres.length - 1);
      return f;
    };
    const visibleCount = (xs, ys) => xs.reduce((n, x, k) => n + (this.visible(x, ys[k]) ? 1 : 0), 0);

    // Main fibres follow one of two shared flow fields (roughly horizontal, roughly vertical), so
    // fibres of a family never cross and, where they converge, merge into each other instead.
    // Seeds go into the emptiest part of the field; each end runs off the visible field or merges.
    const families = [
      { a0: (rand() - 0.5) * 0.3, ox: rand() * 4000, oy: rand() * 4000 },
      { a0: Math.PI / 2 + (rand() - 0.5) * 0.4, ox: rand() * 4000, oy: rand() * 4000 },
    ];
    const target = clamp(Math.round((10 * w * h) / (1920 * 1080)), 6, 14);
    for (let attempt = 0; attempt < target * 20 && this.fibres.length < target; attempt++) {
      let seed = null;
      let bestD = -1;
      for (let c = 0; c < 60; c++) {
        const x = w * (0.04 + rand() * 0.92);
        const y = this.top + (h - this.top) * (0.04 + rand() * 0.92);
        if (this.clearance(x, y) < CLEAR + 40) continue;
        const hit = this.near(x, y, 400);
        const d = hit ? hit.d : 400;
        if (d > bestD) {
          bestD = d;
          seed = { x, y };
        }
      }
      if (!seed || bestD < SPACING * 1.6) continue;
      const { a0, ox, oy } = families[this.fibres.length % 3 === 2 ? 1 : 0];
      const h0 = a0 + flow(seed.x, seed.y, ox, oy);
      const capture = this.captureFor(null);
      const fwd = this.trace(seed.x, seed.y, h0, { a0, ox, oy, maxLen, capture });
      const back = this.trace(seed.x, seed.y, h0 + Math.PI, { a0: a0 + Math.PI, ox, oy, maxLen, capture });
      if (fwd.end === 'open' || back.end === 'open' || Math.min(fwd.minClear, back.minClear) < CLEAR * 0.85) continue;
      const xs = back.xs.reverse().concat(fwd.xs.slice(1));
      const ys = back.ys.reverse().concat(fwd.ys.slice(1));
      if (visibleCount(xs, ys) < 70 || this.grazes(xs, ys)) continue;
      // Spacing is checked away from the merge ends (they converge onto their target by design).
      const near = (t) => (f, k) => t && f === t.fi && Math.abs(k - t.j) < 40;
      const skipB = near(back.target);
      const skipF = near(fwd.target);
      if (this.crowded(xs, ys, back.target ? 40 : 0, xs.length - (fwd.target ? 40 : 0), (f, k) => skipB(f, k) || skipF(f, k))) continue;
      const F = add(xs, ys, false);
      if (back.target) this.connect(F, 0, -1, back.target.f, back.target.j, back.target.sense);
      if (fwd.target) this.connect(F, F.n - 1, 1, fwd.target.f, fwd.target.j, fwd.target.sense);
    }

    // Branches: leave a parent tangentially, peel away, then merge tangentially into another fibre or
    // run off the field.
    const mains = this.fibres.length;
    const wanted = Math.round(mains * 0.5);
    let made = 0;
    for (let attempt = 0; mains && attempt < wanted * 20 && made < wanted; attempt++) {
      const ai = Math.floor(rand() * mains);
      const A = this.fibres[ai];
      const j = 20 + Math.floor(rand() * Math.max(1, A.n - 40));
      if (j >= A.n - 20 || !this.visible(A.xs[j], A.ys[j]) || this.clearance(A.xs[j], A.ys[j]) < CLEAR + 50) continue;
      if (this.junctions.some((J) => Math.hypot(J.x - A.xs[j], J.y - A.ys[j]) < 160)) continue;
      const sense = rand() < 0.5 ? 1 : -1;
      const side = rand() < 0.5 ? 1 : -1;
      const t = this.tangent(A, j);
      const th0 = Math.atan2(t.y * sense, t.x * sense);
      // Not right next to a crossing: the fork would read as a loop.
      if (this.near(A.xs[j], A.ys[j], 90, (f) => f === ai)) continue;
      const capture = this.captureFor((f) => f === ai);
      const br = this.trace(A.xs[j], A.ys[j], th0, { a0: th0 + side * 0.6, ox: rand() * 4000, oy: rand() * 4000, gain: 0.5, maxLen, ramp: 80, capture });
      if (br.end === 'open' || br.minClear < CLEAR * 0.85 || visibleCount(br.xs, br.ys) < 40 || this.grazes(br.xs, br.ys)) continue;
      // Spacing applies to the free middle stretch only (the ends hug their parent / target by design).
      const tail = br.end === 'merge' ? 40 : 0;
      const skip = (f, k) => (f === ai && Math.abs(k - j) < 40) || (br.target && f === br.target.fi && Math.abs(k - br.target.j) < 40);
      if (this.crowded(br.xs, br.ys, 24, br.xs.length - tail, skip)) continue;
      const B = add(br.xs, br.ys, true);
      this.connect(A, j, sense, B, 0, 1);
      if (br.target) this.connect(B, B.n - 1, 1, br.target.f, br.target.j, br.target.sense);
      made++;
    }

    // One path for every fibre: overlaps (forks, crossings) are painted once, so the weight is even.
    this.path = new Path2D();
    for (const f of this.fibres) {
      this.path.moveTo(f.xs[0], f.ys[0]);
      for (let k = 1; k < f.n; k++) this.path.lineTo(f.xs[k], f.ys[k]);
    }
    this.grid = null;
    for (const c of this.comets) c.on = false;
  }

  // ───────── stimulus ─────────

  local(x, y) {
    if (this.fixed) return [x, y];
    if (!this.rect) this.rect = this.canvas.getBoundingClientRect();
    return [x - this.rect.left, y - this.rect.top];
  }

  nearest(f, x, y) {
    let best = Infinity;
    let bj = 0;
    const { xs, ys, n } = f;
    for (let j = 0; j < n; j += 2) {
      const d = (xs[j] - x) ** 2 + (ys[j] - y) ** 2;
      if (d < best) {
        best = d;
        bj = j;
      }
    }
    return { j: bj, d: Math.sqrt(best) };
  }

  launch(f, j, dir, s) {
    for (const c of this.comets) {
      if (c.on) continue;
      c.on = true;
      c.f = f;
      c.pos = j;
      c.dir = dir;
      c.s = s;
      c.s0 = s;
      c.travel = 0;
      return;
    }
  }

  /** Comets both ways along every fibre within `radius` of (x, y) that is off cooldown. */
  spawnNear(x, y, radius, drive, now) {
    for (const f of this.fibres) {
      if (now - f.lastSpawn < COOLDOWN) continue;
      const { j, d } = this.nearest(f, x, y);
      if (d > radius) continue;
      f.lastSpawn = now;
      const s = drive * (1 - d / radius) ** 0.7;
      if (s < 0.12) continue;
      if (j > 0) this.launch(f, j, -1, s);
      if (j < f.n - 1) this.launch(f, j, 1, s);
    }
  }

  /** Fire every fibre within reach of (x, y) (canvas coordinates). */
  fire(x, y, power) {
    const now = performance.now();
    for (const f of this.fibres) {
      const { j, d } = this.nearest(f, x, y);
      if (d > CLICK_R) continue;
      const s = (0.4 + 0.6 * (1 - d / CLICK_R)) * power;
      f.lastSpawn = now;
      if (j > 0) this.launch(f, j, -1, s);
      if (j < f.n - 1) this.launch(f, j, 1, s);
      this.flashes.push({ x: f.xs[j], y: f.ys[j], t0: now, s });
    }
    if (this.flashes.length > 24) this.flashes.splice(0, this.flashes.length - 24);
    this.wake();
  }

  /** Pointer moved (client coordinates): local glow, and comets when it moves fast enough. */
  pointer(cx, cy) {
    if (!this.canvas || !this.path || reducedMotion.matches) return;
    const [x, y] = this.local(cx, cy);
    const p = this.ptr;
    const now = performance.now();
    const dt = Math.max(1, now - p.movedAt);
    const d = p.inside ? Math.hypot(x - p.x, y - p.y) : 0;
    p.speed = p.speed * 0.6 + (d / dt) * 0.4 * 1000; // px/s, smoothed
    p.x = x;
    p.y = y;
    p.inside = true;
    p.movedAt = now;
    if (!this.drag && p.speed >= 120) this.spawnNear(x, y, SPAWN_R, clamp(p.speed / 1400, 0.45, 1), now);
    this.wake();
  }

  leave() {
    if (!this.canvas) return;
    this.ptr.inside = false;
    this.ptr.speed = 0;
    this.wake();
  }

  /** Click / tap (client coordinates). */
  ripple(cx, cy, power = 0.8) {
    if (!this.canvas || !this.path || reducedMotion.matches) return;
    const [x, y] = this.local(cx, cy);
    this.fire(x, y, Math.min(1, power / 0.8));
  }

  /** Drop: full-strength burst from (cx, cy) (client coordinates). */
  burst(cx, cy) {
    if (!this.canvas || !this.path || reducedMotion.matches) return;
    this.ptr.inside = false;
    const [x, y] = this.local(cx, cy);
    this.fire(x, y, 1);
  }

  // ───────── loop ─────────

  step(now, dt) {
    const p = this.ptr;
    const stimR = this.drag ? DRAG_STIM_R : STIM_R;
    const R2 = stimR * stimR;
    const up = 1 - Math.exp(-dt / 60);
    const down = 1 - Math.exp(-dt / 650);
    let energy = 0;
    const streaming = this.drag && p.inside;
    if (streaming && now - this.lastDragSpawn >= DRAG_INTERVAL) {
      this.lastDragSpawn = now;
      this.spawnNear(p.x, p.y, DRAG_SPAWN_R, DRAG_DRIVE, now);
    }
    // Comets advance, cross junctions onto connected fibres, fade with distance and leave a glow behind.
    for (const c of this.comets) {
      if (!c.on) continue;
      const adv = (SPEED * dt) / STEP;
      const from = c.pos;
      c.pos += adv * c.dir;
      c.travel += adv * STEP;
      c.s = c.s0 * Math.exp(-c.travel / RANGE);
      for (const port of c.f.ports) {
        if (port.dir !== c.dir) continue;
        const crossed = c.dir > 0 ? port.j > from && port.j <= c.pos : port.j < from && port.j >= c.pos;
        if (!crossed) continue;
        port.junction.lit = Math.max(port.junction.lit, c.s);
        if (c.s * JUNCTION_KEEP >= 0.06) this.launch(port.to, port.toJ, port.toDir, c.s * JUNCTION_KEEP);
      }
      const j = Math.round(c.pos);
      if (c.s < 0.04 || j < 0 || j >= c.f.n) {
        c.on = false;
        continue;
      }
      const lit = c.f.lit;
      const v = c.s * 0.55;
      for (let k = 0; k < 3; k++) {
        const q = j - k * c.dir;
        if (q >= 0 && q < c.f.n && lit[q] < v) lit[q] = v;
      }
      energy += 1;
    }
    const inside = p.inside;
    for (const f of this.fibres) {
      const { xs, ys, n, lit } = f;
      for (let j = 0; j < n; j++) {
        let target = 0;
        if (inside) {
          const dx = xs[j] - p.x;
          const dy = ys[j] - p.y;
          const d2 = dx * dx + dy * dy;
          if (d2 < R2) {
            const q = 1 - d2 / R2;
            target = q * q;
          }
        }
        const dl = target - lit[j];
        if (dl > 0) lit[j] += dl * up;
        else if (lit[j] > 0) {
          lit[j] += dl * down;
          // Below LIT_MIN nothing is drawn: settle now instead of animating an invisible tail.
          if (lit[j] < LIT_MIN && target < LIT_MIN) lit[j] = target;
        }
        energy += dl < 0 ? -dl : dl;
      }
    }
    const jd = 1 - Math.exp(-dt / 500);
    for (const J of this.junctions) {
      if (J.lit >= 0.02) {
        J.lit -= J.lit * jd;
        energy += J.lit;
      } else J.lit = 0;
    }
    for (let k = this.flashes.length - 1; k >= 0; k--) {
      if (now - this.flashes[k].t0 > 600) this.flashes.splice(k, 1);
      else energy += 1;
    }
    return streaming || energy > 0.02;
  }

  draw(now, still) {
    const ctx = this.ctx;
    const c = colors;
    const spr = c.sprites;
    ctx.setTransform(this.dpr, 0, 0, this.dpr, 0, 0);
    ctx.globalCompositeOperation = 'source-over';
    ctx.globalAlpha = 1;
    ctx.clearRect(0, 0, this.w, this.h);
    if (!this.path) return;
    ctx.lineCap = 'round';
    ctx.lineJoin = 'round';

    // 1. Fibres: one even hairline path; synapse dots at the junctions.
    ctx.strokeStyle = c.baseStroke;
    ctx.lineWidth = 1;
    ctx.globalAlpha = c.baseAlpha;
    ctx.stroke(this.path);
    ctx.fillStyle = c.dotFill;
    ctx.globalAlpha = c.dotAlpha;
    ctx.beginPath();
    for (const J of this.junctions) {
      ctx.moveTo(J.x + 1.7, J.y);
      ctx.arc(J.x, J.y, 1.7, 0, TAU);
    }
    ctx.fill();
    if (still) {
      ctx.globalAlpha = 1;
      return;
    }

    // 2. Locally lit stretches in the accent, batched per level.
    ctx.globalCompositeOperation = c.blend;
    ctx.strokeStyle = c.accentStroke;
    for (let l = 0; l < LIT_LEVELS; l++) {
      ctx.beginPath();
      let any = false;
      for (const f of this.fibres) {
        const { xs, ys, n, lit } = f;
        let open = false;
        for (let j = 0; j < n - 1; j++) {
          const v = lit[j] > lit[j + 1] ? lit[j] : lit[j + 1];
          const lvl = v < LIT_MIN ? -1 : Math.min(LIT_LEVELS - 1, Math.floor(v * LIT_LEVELS));
          if (lvl !== l) {
            open = false;
            continue;
          }
          if (!open) ctx.moveTo(xs[j], ys[j]);
          ctx.lineTo(xs[j + 1], ys[j + 1]);
          open = true;
          any = true;
        }
      }
      if (!any) continue;
      ctx.lineWidth = l >= 2 ? 1.2 : 1;
      ctx.globalAlpha = c.litAlpha * ((l + 1) / LIT_LEVELS) ** 1.4;
      ctx.stroke();
    }

    // 3. Synapses a comet just crossed.
    for (const J of this.junctions) {
      if (J.lit < 0.02) continue;
      const s = 4 + 6 * J.lit;
      ctx.globalAlpha = Math.min(1, J.lit * c.haloGain);
      ctx.drawImage(spr.accent, J.x - s, J.y - s, s * 2, s * 2);
    }

    // 4. Comets: tapered tails, then heads.
    const segs = 4;
    const segLen = TAIL / segs / STEP;
    for (let k = 0; k < segs; k++) {
      ctx.beginPath();
      let any = false;
      for (const cm of this.comets) {
        if (!cm.on) continue;
        const { xs, ys, n } = cm.f;
        const j0 = clamp(Math.round(cm.pos - k * segLen * cm.dir), 0, n - 1);
        const j1 = clamp(Math.round(cm.pos - (k + 1) * segLen * cm.dir), 0, n - 1);
        if (j0 === j1) continue;
        ctx.moveTo(xs[j0], ys[j0]);
        for (let j = j0; j !== j1; j -= cm.dir) ctx.lineTo(xs[j - cm.dir], ys[j - cm.dir]);
        any = true;
      }
      if (!any) continue;
      ctx.lineWidth = 1.5 - k * 0.2;
      ctx.globalAlpha = [0.6, 0.36, 0.18, 0.07][k];
      ctx.stroke();
    }
    for (const cm of this.comets) {
      if (!cm.on) continue;
      const j = clamp(Math.round(cm.pos), 0, cm.f.n - 1);
      const s = 3 + 5 * cm.s;
      ctx.globalAlpha = Math.min(1, 0.3 + cm.s);
      ctx.drawImage(spr.hot, cm.f.xs[j] - s, cm.f.ys[j] - s, s * 2, s * 2);
    }

    // 5. Stimulus flashes where a click fired a fibre.
    for (const fl of this.flashes) {
      const k = (now - fl.t0) / 600;
      const s = 6 + 10 * k;
      ctx.globalAlpha = (1 - k) ** 2 * fl.s * c.haloGain;
      ctx.drawImage(spr.accent, fl.x - s, fl.y - s, s * 2, s * 2);
    }
    ctx.globalAlpha = 1;
    ctx.globalCompositeOperation = 'source-over';
  }

  /** Draw one frame without advancing (theme switch, resize, rebuild, reduced motion). */
  render() {
    if (!this.canvas || !this.w) return;
    this.draw(performance.now(), reducedMotion.matches);
    this.wake();
  }

  wake() {
    if (!this.canvas || !this.path || reducedMotion.matches || document.hidden) return;
    if (!this.running) this.lastStep = performance.now();
    this.running = true;
    if (!this.raf) this.raf = requestAnimationFrame(this.frame);
  }

  stop() {
    cancelAnimationFrame(this.raf);
    this.raf = 0;
    this.running = false;
  }

  frame(now) {
    this.raf = 0;
    if (!this.canvas || reducedMotion.matches) {
      this.running = false;
      return;
    }
    const dt = clamp(now - this.lastStep, 0, 100);
    this.lastStep = now;
    const active = this.step(now, dt);
    this.draw(now, false);
    if (active) this.raf = requestAnimationFrame(this.frame);
    else this.running = false;
  }

  destroy() {
    this.host.classList.remove('signal-field-host');
    if (!this.canvas) return;
    this.stop();
    clearTimeout(this.buildTimer);
    this.ro.disconnect();
    document.removeEventListener('visibilitychange', this.onVisibility);
    if (!this.drag) {
      document.removeEventListener('scroll', this.onScroll, { capture: true });
      this.host.removeEventListener('animationend', this.onAnimationDone);
      this.host.removeEventListener('transitionend', this.onAnimationDone);
      this.mo.disconnect();
      this.obstacleRo.disconnect();
    }
    this.canvas.remove();
    this.canvas = null;
    fields.delete(this);
  }
}

/** Effects-module hooks: forward pointer input to every live field. */
export function fieldsPointer(x, y) {
  for (const f of fields) f.pointer(x, y);
}

export function fieldsLeave() {
  for (const f of fields) f.leave();
}

export function fieldsRipple(x, y, power) {
  for (const f of fields) f.ripple(x, y, power);
}

export function fieldsInvalidate() {
  for (const f of fields) f.rect = null;
}
