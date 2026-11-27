// Upload network: a <canvas> view of the UploadManager as living tissue.
// World space is a hex lattice (pitch 1) with the core (the destination) at the origin. Every upload
// group is a lobe whose hub sits on a seed cell around the core (golden-angle steps on a 1.8:1
// ellipse, spaced by lobe size); loose files grow around the core itself. Neurons claim the free cell
// nearest to their seed, so lobes read as tissue with a guaranteed minimum spacing. Every neuron has a
// dendrite toward its seed (its route to the core), 1–2 synapses to occupied neighbour cells (a mesh,
// also across lobes) and every hub an axon to the core. Positions never change once assigned; the
// camera fits the occupied cells. Uploading neurons fill and send comet pulses hop by hop to the core,
// verified neurons fire (flash, shockwave, an action potential over two hops) and stay lit, and the
// pointer lights, bends and excites the tissue. At most `cap` neurons exist (queued folded first, then
// the oldest verified); the rest are counted on their hub. One rAF loop runs only while visible and
// animating; reduced motion draws a static map on events only.
import { h, text } from '../dom.js';
import { icon } from '../icons.js';
import { formatBytes, formatSpeed, formatPercent, formatNumber, formatDuration } from '../format.js';
import { tokenColor } from '../components/signal-field.js';
import { onThemeChange } from '../theme.js';
import { UploadManager } from './engine.js';

const MAX_NEURONS = 360;
const MIN_DOCK_PITCH = 9;
const PULSE_POOL = 480;
const RIPPLE_POOL = 4;
const SCAN_MS = 200;
const CANCEL_MS = 700;
const FLASH_MS = 120;
const SHOCK_MS = 650;
const TAU = Math.PI * 2;
const GOLDEN = Math.PI * (3 - Math.sqrt(5));
const SQRT3_2 = Math.sqrt(3) / 2;
const ASPECT = 1.8; // lobe / seed ellipse, x : y
const JITTER = 0.28;
const MIN_SPACING = 0.64; // world units between two soma centres
const LOBE_GAP = 0.6;
const POINTER_R = 90;
const LEAN = 4;
const PARALLAX = 6;
const DRIFT = 1.2;
const WAVE_SPEED = 8; // hops per second
const RIPPLE_SPEED = 520; // px per second
const NB_Q = [1, 1, 0, -1, -1, 0];
const NB_R = [0, -1, -1, 0, 1, 1];
const NB2_Q = [2, 2, 2, 1, 0, -1, -2, -2, -2, -1, 0, 1];
const NB2_R = [0, -1, -2, -2, -2, -1, 0, 1, 2, 2, 2, 1];

const NEURON = 0;
const HUB = 1;
const CORE = 2;
const SYN = 0;
const DEN = 1;
const AXON = 2;
const P_EMIT = 0;
const P_AP = 1;
const P_IMPULSE = 2;
const P_SPONT = 3;
const P_SPEED = [4.5, 7, 10, 2.6]; // world units per second along dendrites; axons conduct 2.2× faster
const TAIL_ALPHA = [0.55, 0.3, 0.12];

const STATE_LABEL = { queued: 'Queued', preparing: 'Preparing', uploading: 'Uploading', finalizing: 'Finalizing', verifying: 'Verifying', verified: 'Verified', corrupt: 'Corrupt', failed: 'Failed', paused: 'Paused', canceled: 'Canceled' };

const reducedMotion = matchMedia('(prefers-reduced-motion: reduce)');

function hash(a, b, salt) {
  let x = Math.imul(a ^ Math.imul(salt + 1, 0x9e3779b1), 0x85ebca6b) ^ Math.imul(b + 0x632be5ab, 0xc2b2ae35);
  x ^= x >>> 15;
  x = Math.imul(x, 0x2c1b3c6d);
  x ^= x >>> 12;
  x = Math.imul(x, 0x297a2d39);
  x ^= x >>> 15;
  return (x >>> 0) / 4294967296;
}

const cellKey = (q, r) => (q + 1024) * 2048 + (r + 1024);
const clamp = (v, lo, hi) => (v < lo ? lo : v > hi ? hi : v);
const sizeNorm = (size) => clamp((Math.log2(Math.max(size, 1)) - 10) / 20, 0, 1);
const speedNorm = (speed) => clamp(Math.log2(Math.max(speed, 1) / 65536) / 10, 0, 1);
/** Radius (in metric space: x / ASPECT) of a lobe holding `count` cells. */
const lobeRadius = (count) => Math.sqrt((Math.max(1, count) * SQRT3_2) / (ASPECT * Math.PI)) + 0.15;
const byBornDesc = (a, b) => b.born - a.born;
const byVerifiedAsc = (a, b) => a.verifiedAt - b.verifiedAt || a.born - b.born;

// Cell offsets around a seed, nearest first by the elliptic metric (ties broken by a hash). Shared.
let table = null;
function offsets() {
  if (table) return table;
  const R = 24;
  const qs = [];
  const rs = [];
  const keys = [];
  for (let r = -30; r <= 30; r++) {
    for (let q = -70; q <= 70; q++) {
      const x = (q + r / 2) / ASPECT;
      const y = r * SQRT3_2;
      const m = Math.sqrt(x * x + y * y);
      if (m > R) continue;
      qs.push(q);
      rs.push(r);
      keys.push(m + hash(q, r, 7) * 0.08);
    }
  }
  const order = keys.map((_, i) => i).sort((a, b) => keys[a] - keys[b]);
  table = { q: Int16Array.from(order, (i) => qs[i]), r: Int16Array.from(order, (i) => rs[i]), n: order.length };
  return table;
}

function curveTo(ctx, a, b, bend) {
  const ax = a.sx;
  const ay = a.sy;
  const bx = b.sx;
  const by = b.sy;
  ctx.moveTo(ax, ay);
  ctx.quadraticCurveTo((ax + bx) / 2 - (by - ay) * bend, (ay + by) / 2 + (bx - ax) * bend, bx, by);
}

/** Point at parameter t (0 = a, 1 = b) on an edge's curve, in screen space. */
function edgePoint(e, t, out) {
  const ax = e.a.sx;
  const ay = e.a.sy;
  const bx = e.b.sx;
  const by = e.b.sy;
  const mx = (ax + bx) / 2 - (by - ay) * e.bend;
  const my = (ay + by) / 2 + (bx - ax) * e.bend;
  const u = 1 - t;
  out.x = u * u * ax + 2 * u * t * mx + t * t * bx;
  out.y = u * u * ay + 2 * u * t * my + t * t * by;
}

function makeNode() {
  return {
    kind: NEURON,
    task: null,
    lobe: null,
    q: 0,
    r: 0,
    key: 0,
    ord: 0,
    x: 0,
    y: 0,
    sx: 0,
    sy: 0,
    up: null,
    adj: [],
    idx: 0,
    li: 0,
    rf: 0.2,
    state: '',
    phase: 0,
    born: 0,
    seen: 0,
    verifiedAt: 0,
    fireT: -1e9,
    dying: 0,
    flare: 0,
    relay: 0,
    prox: 0,
    hk: 0,
    lb: 0,
    acc: 0,
    sn: 0,
    gd: -1,
    mark: 0,
    rmark: 0,
    rad: 0,
    lit: false,
  };
}

function makeLobe(group, index) {
  const name = group ? group.name : 'Files';
  return {
    group,
    index,
    q: 0,
    r: 0,
    mx: 0,
    my: 0,
    R: 0.6,
    expected: 0,
    cursor: 0,
    mirror: index < 0 ? 0 : index & 3,
    members: [],
    newQ: [],
    hub: null,
    seen: 0,
    total: 0,
    verified: 0,
    bytes: 0,
    sent: 0,
    speed: 0,
    extra: 0,
    extraLabel: '',
    name,
    label: name.length > 26 ? `${name.slice(0, 25)}…` : name,
  };
}

function haloSprite([r, g, b]) {
  const size = 64;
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

export class UploadNetwork {
  /**
   * @param {UploadManager} manager
   * @param {{onSelect?: (task) => void, large?: boolean}} opts
   */
  constructor(manager, { onSelect, large = false } = {}) {
    this.manager = manager;
    this.onSelect = onSelect;
    this.large = large;
    this.canvas = h('canvas', { class: 'net__canvas', 'aria-hidden': 'true' });
    this.tipName = h('span', { class: 'net__tip-name' });
    this.tipInfo = h('span', { class: 'net__tip-info num' });
    this.tip = h('div', { class: 'net__tip', hidden: true, 'aria-hidden': 'true' }, this.tipName, this.tipInfo);
    this.el = h('div', { class: ['net', large && 'net--large'] }, this.canvas, this.tip);
    this.ctx = this.canvas.getContext('2d');

    // World.
    this.cells = new Map(); // cell key → node
    this.nodes = []; // every node (neurons, hubs, core), dense
    this.edges = []; // every edge, dense
    this.lobes = [];
    this.lobeMap = new Map(); // group → lobe
    this.lobeIndexUsed = [];
    this.byTask = new Map(); // task → neuron
    this.nodePool = [];
    this.edgePool = [];
    this.coreLobe = makeLobe(null, -1);
    this.core = this.newNode();
    this.core.kind = CORE;
    this.core.lobe = this.coreLobe;
    this.core.key = cellKey(0, 0);
    this.core.ord = -1;
    this.coreLobe.hub = this.core;
    this.addNode(this.core);
    this.lobes.push(this.coreLobe);

    // Animation state (all pooled).
    this.pulses = Array.from({ length: PULSE_POOL }, (_, i) => ({ i, active: false, kind: 0, edge: null, fwd: true, to: null, s: 0, str: 1, hops: 0 }));
    this.freePulses = this.pulses.slice();
    this.pbuf = new Float32Array(PULSE_POOL * 8);
    this.ripples = Array.from({ length: RIPPLE_POOL }, () => ({ on: false, x: 0, y: 0, t0: 0, id: 0, max: 1 }));
    this.rippleSeq = 0;
    this.pt = { x: 0, y: 0 };
    this.newA = [];
    this.newV = [];
    this.tmpA = [];
    this.tmpV = [];
    this.tmpQ = [];
    this.orphans = [];
    this.bfs = [];

    this.scanGen = 0;
    this.bornSeq = 0;
    this.scanned = false;
    this.allVerified = false;
    this.activeCount = 0;
    this.failedCount = 0;
    this.progress = 0;
    this.verifiedCount = 0;
    this.totalCount = 0;
    this.totalBytes = 0;
    this.sentBytes = 0;
    this.speed = 0;
    this.waveOn = false;
    this.waveT0 = 0;
    this.waveId = 0;
    this.maxGd = 0;
    this.lastFire = -1e9;
    this.spont = 0;
    this.breath = 0;
    this.parX = 0;
    this.parY = 0;
    this.cam = { x: 0, y: 0, scale: 0, tx: 0, ty: 0, ts: 1 };
    this.pointer = { x: 0, y: 0, inside: false };
    this.hover = null;
    this.tipFor = null;
    this.tipAt = 0;
    this.tipW = 0;
    this.tipH = 0;
    this.tipX = -1;
    this.tipY = -1;
    this.visible = false;
    this.dirty = true;
    this.lastScan = -1e9;
    this.frame = 0;
    this.lastFrame = 0;
    this.width = 0;
    this.dockCap = MAX_NEURONS;
    this.relayout = false;
    this.scanTimer = 0;
    this.height = 0;
    this.readColors();

    this.onChange = () => this.markDirty();
    manager.addEventListener('change', this.onChange);
    manager.addEventListener('structure', this.onChange);
    manager.addEventListener('verified', this.onChange);
    this.offTheme = onThemeChange(() => {
      this.readColors();
      this.wake();
    });
    this.onMotion = () => {
      for (const p of this.pulses) if (p.active) this.freePulse(p);
      this.markDirty();
      this.wake();
    };
    reducedMotion.addEventListener('change', this.onMotion);
    this.onVisibility = () => {
      if (document.hidden) this.stop();
      else this.wake();
    };
    document.addEventListener('visibilitychange', this.onVisibility);
    this.ro = new ResizeObserver(() => this.resize());
    this.ro.observe(this.canvas);

    this.canvas.addEventListener('pointermove', (e) => {
      this.pointer.x = e.offsetX;
      this.pointer.y = e.offsetY;
      this.pointer.inside = true;
      this.wake();
    });
    this.canvas.addEventListener('pointerleave', () => {
      this.pointer.inside = false;
      this.wake();
    });
    this.canvas.addEventListener('click', (e) => this.click(e.offsetX, e.offsetY));
  }

  readColors() {
    const accent = tokenColor('--accent', 'slateblue');
    const text = tokenColor('--text', 'white');
    const layer = tokenColor('--layer', 'black');
    const danger = tokenColor('--danger', 'red');
    const warning = tokenColor('--warning', 'orange');
    const dark = 0.2126 * layer[0] + 0.7152 * layer[1] + 0.0722 * layer[2] < 128;
    const rgb = ([r, g, b]) => `rgb(${r}, ${g}, ${b})`;
    // The light theme's accent token is already the deeper one; its "white-hot" is deeper still.
    const hot = dark ? [255, 255, 255] : accent.map((v, i) => (i < 3 ? Math.round(v * 0.82) : v));
    this.dark = dark;
    const text3 = rgb(tokenColor('--text-3', 'gray'));
    this.colors = {
      text: rgb(text),
      text2: rgb(tokenColor('--text-2', 'gray')),
      text3,
      hub: dark ? rgb(tokenColor('--text-2', 'gray')) : text3,
      layer: rgb(layer),
      accent: rgb(accent),
      hot: rgb(hot),
      danger: rgb(danger),
      warning: rgb(warning),
      font: `11px ${getComputedStyle(document.body).fontFamily}`,
    };
    this.sprites = {
      accent: haloSprite(accent),
      hot: haloSprite(hot),
      danger: haloSprite(danger),
      warning: haloSprite(warning),
    };
    // Dark: additive light. Light: normal blending, deeper accent, firmer hairlines.
    this.blend = dark ? 'lighter' : 'source-over';
    this.haloGain = dark ? 1 : 0.62;
    this.alphaSyn = dark ? 0.1 : 0.12;
    this.alphaDen = dark ? 0.18 : 0.22;
    this.alphaAxon = dark ? 0.4 : 0.42;
    this.alphaLit = dark ? 0.32 : 0.42;
  }

  setVisible(visible) {
    this.visible = visible;
    if (visible) {
      this.resize();
      this.markDirty();
    } else {
      this.stop();
      this.pointer.inside = false;
      this.hover = null;
      this.tip.hidden = true;
    }
  }

  resize() {
    const r = this.canvas.getBoundingClientRect();
    if (!r.width || !r.height) return;
    const dpr = Math.min(2, window.devicePixelRatio || 1);
    this.width = r.width;
    this.height = r.height;
    this.canvas.width = Math.round(r.width * dpr);
    this.canvas.height = Math.round(r.height * dpr);
    this.ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    this.cam.scale = 0;
    this.fitCamera();
    this.markDirty();
    this.wake();
  }

  /** Model changed: scan on the next frame, or when the throttle allows if the loop is idle. */
  markDirty() {
    this.dirty = true;
    if (this.frame || !this.visible || document.hidden) return;
    const now = performance.now();
    if (now - this.lastScan >= SCAN_MS) this.wake();
    else this.scheduleScan(now);
  }

  wake() {
    if (!this.visible || document.hidden || this.frame) return;
    this.frame = requestAnimationFrame((t) => this.tick(t));
  }

  /** Dirty but throttled and nothing animating: come back when the next scan is due. */
  scheduleScan(now) {
    if (this.scanTimer) return;
    this.scanTimer = setTimeout(() => {
      this.scanTimer = 0;
      this.wake();
    }, Math.max(0, SCAN_MS - (now - this.lastScan)) + 1);
  }

  stop() {
    cancelAnimationFrame(this.frame);
    clearTimeout(this.scanTimer);
    this.scanTimer = 0;
    this.frame = 0;
    this.lastFrame = 0;
  }

  destroy() {
    this.stop();
    this.ro.disconnect();
    this.offTheme();
    reducedMotion.removeEventListener('change', this.onMotion);
    document.removeEventListener('visibilitychange', this.onVisibility);
    this.manager.removeEventListener('change', this.onChange);
    this.manager.removeEventListener('structure', this.onChange);
    this.manager.removeEventListener('verified', this.onChange);
    this.el.remove();
  }

  capacity() {
    if (this.large || !this.width) return MAX_NEURONS;
    const fits = Math.floor((this.width * this.height * 0.5) / (SQRT3_2 * MIN_DOCK_PITCH * MIN_DOCK_PITCH));
    return clamp(Math.min(fits, this.dockCap), 24, MAX_NEURONS);
  }

  // ───────── world: nodes, edges, lobes ─────────

  newNode() {
    const n = this.nodePool.pop() ?? makeNode();
    n.kind = NEURON;
    n.task = null;
    n.up = null;
    n.adj.length = 0;
    n.state = '';
    n.verifiedAt = 0;
    n.fireT = -1e9;
    n.dying = 0;
    n.flare = 0;
    n.relay = 0;
    n.prox = 0;
    n.hk = 0;
    n.lb = 0;
    n.acc = 0;
    n.sn = 0;
    n.gd = -1;
    n.mark = 0;
    n.rmark = 0;
    n.lit = false;
    n.x = 0;
    n.y = 0;
    n.q = 0;
    n.r = 0;
    n.rf = 0.2;
    n.phase = 0;
    return n;
  }

  addNode(n) {
    n.idx = this.nodes.length;
    this.nodes.push(n);
    this.cells.set(n.key, n);
  }

  removeNode(n) {
    const last = this.nodes.pop();
    if (last !== n) {
      this.nodes[n.idx] = last;
      last.idx = n.idx;
    }
    this.cells.delete(n.key);
  }

  link(a, b, kind) {
    const e = this.edgePool.pop() ?? { kind: 0, a: null, b: null, bend: 0, len: 1, idx: 0 };
    e.kind = kind;
    e.a = a;
    e.b = b;
    const hb = hash(a.key, b.key, 11);
    e.bend = kind === AXON ? (hb < 0.5 ? -1 : 1) * (0.08 + 0.1 * hb) : (hb - 0.5) * 0.36;
    const dx = b.x - a.x;
    const dy = b.y - a.y;
    e.len = Math.max(0.3, Math.sqrt(dx * dx + dy * dy) * (1 + 2.7 * e.bend * e.bend));
    e.idx = this.edges.length;
    this.edges.push(e);
    a.adj.push(e);
    b.adj.push(e);
    return e;
  }

  unlink(e) {
    for (const n of [e.a, e.b]) {
      const i = n.adj.indexOf(e);
      const last = n.adj.pop();
      if (last !== e) n.adj[i] = last;
    }
    const last = this.edges.pop();
    if (last !== e) {
      this.edges[e.idx] = last;
      last.idx = e.idx;
    }
    for (const p of this.pulses) if (p.active && p.edge === e) this.freePulse(p);
    e.a = null;
    e.b = null;
    this.edgePool.push(e);
  }

  connected(a, b) {
    for (const e of a.adj) if (e.a === b || e.b === b) return true;
    return false;
  }

  lobeFor(group, share) {
    if (!group) return this.coreLobe;
    let L = this.lobeMap.get(group);
    if (L) return L;
    let index = this.lobeIndexUsed.indexOf(false);
    if (index < 0) index = this.lobeIndexUsed.length;
    this.lobeIndexUsed[index] = true;
    L = makeLobe(group, index);
    L.expected = Math.max(1, Math.ceil((group.tasks?.length || 1) * share));
    this.placeSeed(L);
    const hub = this.newNode();
    hub.kind = HUB;
    hub.lobe = L;
    hub.q = L.q;
    hub.r = L.r;
    hub.key = cellKey(L.q, L.r);
    hub.ord = -1;
    hub.x = L.q + L.r / 2;
    hub.y = L.r * SQRT3_2;
    hub.phase = hash(L.q, L.r, 5) * TAU;
    this.addNode(hub);
    L.hub = hub;
    hub.up = this.link(hub, this.core, AXON);
    this.lobes.push(L);
    this.lobeMap.set(group, L);
    return L;
  }

  /**
   * Seed on a 1.8:1 ellipse around the core: start from a golden-angle step and take the nearby
   * angle (±90°) whose clear spot keeps the network's fit to a ~1.85:1 canvas tightest (then the
   * closest to the core), so lobes pack next to each other and fill the view.
   */
  placeSeed(L) {
    L.R = lobeRadius(L.expected);
    // Current extent of all lobes, in metric space (x / ASPECT).
    let x0 = 0;
    let x1 = 0;
    let y0 = 0;
    let y1 = 0;
    for (const o of this.lobes) {
      const R = Math.max(o.R, lobeRadius(o === this.coreLobe ? Math.max(o.members.length, o.expected) : o.members.length));
      x0 = Math.min(x0, o.mx - R);
      x1 = Math.max(x1, o.mx + R);
      y0 = Math.min(y0, o.my - R);
      y1 = Math.max(y1, o.my + R);
    }
    const base = L.index * GOLDEN;
    let mx = 0;
    let my = 0;
    let bestCost = Infinity;
    for (let k = -12; k <= 12; k++) {
      const angle = base + (k * Math.PI) / 24;
      const ca = Math.cos(angle);
      const sa = Math.sin(angle);
      const d = this.clearDistance(ca, sa, L.R, bestCost / 0.6);
      const cx = ca * d;
      const cy = sa * d;
      // What limits the camera on a ~1.85:1 canvas: the larger of width / 1.85 and height.
      const span = Math.max(((Math.max(x1, cx + L.R) - Math.min(x0, cx - L.R)) * ASPECT) / 1.85, Math.max(y1, cy + L.R) - Math.min(y0, cy - L.R));
      const cost = span + 0.6 * d + 0.04 * Math.abs(k);
      if (cost < bestCost) {
        bestCost = cost;
        mx = cx;
        my = cy;
      }
    }
    const wx = mx * ASPECT;
    const r0 = Math.round(my / SQRT3_2);
    const q0 = Math.round(wx - r0 / 2);
    const T = offsets();
    for (let i = 0; i < T.n; i++) {
      const q = q0 + T.q[i];
      const r = r0 + T.r[i];
      if (this.cells.has(cellKey(q, r))) continue;
      L.q = q;
      L.r = r;
      break;
    }
    L.mx = (L.q + L.r / 2) / ASPECT;
    L.my = L.r * SQRT3_2;
  }

  /** Smallest distance along a metric-space ray at which a lobe of radius R clears every lobe. */
  clearDistance(ca, sa, R, limit) {
    for (let d = 0.6; d < 400; d += 0.2) {
      if (d > limit) return d;
      const mx = ca * d;
      const my = sa * d;
      let ok = true;
      for (const o of this.lobes) {
        const oR = Math.max(o.R, lobeRadius(o === this.coreLobe ? Math.max(o.members.length, o.expected) : o.members.length));
        const need = oR + R + LOBE_GAP;
        const dx = mx - o.mx;
        const dy = my - o.my;
        if (dx * dx + dy * dy < need * need) {
          ok = false;
          break;
        }
      }
      if (ok) return d;
    }
    return 400;
  }

  removeLobe(L) {
    while (L.members.length) this.release(L.members[L.members.length - 1], false);
    const hub = L.hub;
    while (hub.adj.length) this.unlink(hub.adj[hub.adj.length - 1]);
    this.removeNode(hub);
    if (this.hover === hub) this.hover = null;
    this.nodePool.push(hub);
    const i = this.lobes.indexOf(L);
    if (i >= 0) this.lobes.splice(i, 1);
    this.lobeIndexUsed[L.index] = false;
    this.lobeMap.delete(L.group);
  }

  /** Nearest free cell to the lobe's seed (index into the offset table), or -1. */
  findCell(L) {
    const T = offsets();
    for (let i = L.cursor; i < T.n; i++) {
      let dq = T.q[i];
      let dr = T.r[i];
      if (L.mirror & 1) {
        dq += dr;
        dr = -dr;
      }
      if (L.mirror & 2) dq = -dq - dr;
      const q = L.q + dq;
      const r = L.r + dr;
      if (this.cells.has(cellKey(q, r))) continue;
      L.cursor = i + 1;
      this.fq = q;
      this.fr = r;
      return i;
    }
    L.cursor = T.n;
    return -1;
  }

  allocate(task, now) {
    const L = this.lobeFor(task.group, 1);
    const ord = this.findCell(L);
    if (ord < 0) return null;
    const q = this.fq;
    const r = this.fr;
    const n = this.newNode();
    n.task = task;
    n.lobe = L;
    n.q = q;
    n.r = r;
    n.key = cellKey(q, r);
    n.ord = ord;
    n.rf = 0.16 + 0.1 * sizeNorm(task.size);
    n.phase = hash(q, r, 3) * TAU;
    n.born = ++this.bornSeq;
    n.state = task.state;
    n.seen = this.scanGen;
    n.acc = hash(q, r, 9);
    // Organic jitter, shrunk until it keeps the minimum spacing to every placed neighbour.
    const cx = q + r / 2;
    const cy = r * SQRT3_2;
    const ja = hash(q, r, 1) * TAU;
    const jm = JITTER * Math.sqrt(hash(q, r, 2));
    for (let k = 1; k >= 0; k -= 0.25) {
      const x = cx + Math.cos(ja) * jm * k;
      const y = cy + Math.sin(ja) * jm * k;
      let ok = true;
      for (let d = 0; d < 6 && ok; d++) {
        const m = this.cells.get(cellKey(q + NB_Q[d], r + NB_R[d]));
        if (m && (m.x - x) * (m.x - x) + (m.y - y) * (m.y - y) < MIN_SPACING * MIN_SPACING) ok = false;
      }
      n.x = x;
      n.y = y;
      if (ok) break;
    }
    this.addNode(n);
    n.li = L.members.length;
    L.members.push(n);
    this.byTask.set(task, n);
    this.attach(n);
    // 1–2 synapses to other occupied neighbour cells (any lobe).
    let want = hash(q, r, 4) < 0.5 ? 1 : 2;
    let bridged = false;
    const start = Math.floor(hash(q, r, 6) * 6);
    for (let i = 0; i < 6 && want > 0; i++) {
      const d = (start + i) % 6;
      const m = this.cells.get(cellKey(q + NB_Q[d], r + NB_R[d]));
      if (!m || this.connected(n, m)) continue;
      this.link(n, m, SYN);
      if (m.lobe !== L) bridged = true;
      want--;
    }
    // On a lobe's border, one synapse across the gap to the neighbouring lobe keeps the mesh whole.
    if (!bridged) {
      const start2 = Math.floor(hash(q, r, 8) * 12);
      for (let i = 0; i < 12; i++) {
        const d = (start2 + i) % 12;
        const m = this.cells.get(cellKey(q + NB2_Q[d], r + NB2_R[d]));
        if (!m || m.lobe === L || m.kind === CORE) continue;
        this.link(n, m, SYN);
        break;
      }
    }
    if (task.state === 'canceled') n.dying = now;
    return n;
  }

  /** Dendrite to the occupied same-lobe neighbour closest to the seed (strictly nearer → no cycles). */
  attach(n) {
    const L = n.lobe;
    let best = null;
    for (let d = 0; d < 6; d++) {
      const m = this.cells.get(cellKey(n.q + NB_Q[d], n.r + NB_R[d]));
      if (m && m.lobe === L && m.ord < n.ord && (!best || m.ord < best.ord)) best = m;
    }
    if (!best) {
      let bestD = Infinity;
      for (const m of L.members) {
        if (m === n || m.ord >= n.ord) continue;
        const d = (m.x - n.x) * (m.x - n.x) + (m.y - n.y) * (m.y - n.y);
        if (d < bestD) {
          bestD = d;
          best = m;
        }
      }
    }
    n.up = this.link(n, best ?? L.hub, DEN);
  }

  release(n, reattach) {
    const orphans = this.orphans;
    orphans.length = 0;
    while (n.adj.length) {
      const e = n.adj[n.adj.length - 1];
      if (e.kind === DEN && e.b === n) orphans.push(e.a);
      this.unlink(e);
    }
    n.up = null;
    this.removeNode(n);
    const L = n.lobe;
    const last = L.members.pop();
    if (last !== n) {
      L.members[n.li] = last;
      last.li = n.li;
    }
    this.byTask.delete(n.task);
    if (this.hover === n) this.hover = null;
    if (this.tipFor === n) this.tipFor = null;
    n.task = null;
    n.lobe = null;
    this.nodePool.push(n);
    for (const lobe of this.lobes) lobe.cursor = 0;
    if (reattach) {
      for (let i = 0; i < orphans.length; i++) this.attach(orphans[i]);
    }
    orphans.length = 0;
  }

  // ───────── model scan ─────────

  /** Re-derive neurons + aggregates from the manager (throttled; O(tasks), no per-task objects). */
  scan(now) {
    const gen = ++this.scanGen;
    const still = reducedMotion.matches;
    const tasks = this.manager.tasks;
    const total = tasks.length;
    const cap = this.capacity();
    const share = total > cap ? cap / total : 1;
    if (!total) this.dockCap = MAX_NEURONS;
    const lobes = this.lobes;
    for (const L of lobes) {
      L.total = 0;
      L.verified = 0;
      L.bytes = 0;
      L.sent = 0;
      L.speed = 0;
      L.newQ.length = 0;
    }
    this.coreLobe.seen = gen;
    if (this.lobeMap.size !== (this.manager.groups?.size ?? 0)) {
      // New lobes are about to be seeded: size the core's own lobe (loose files) first.
      let loose = 0;
      for (let i = 0; i < total; i++) if (!tasks[i].group) loose++;
      this.coreLobe.expected = Math.max(this.coreLobe.expected, loose * share);
    }
    const newA = this.newA;
    const newV = this.newV;
    newA.length = 0;
    newV.length = 0;
    let nA = 0;
    let nV = 0;
    let nQ = 0;
    let active = 0;
    let failed = 0;
    let bytes = 0;
    let sent = 0;
    let speed = 0;
    for (let i = 0; i < total; i++) {
      const t = tasks[i];
      const L = this.lobeFor(t.group, share);
      L.seen = gen;
      const n = this.byTask.get(t);
      if (n) {
        n.seen = gen;
        this.sync(n, now);
      }
      const s = t.state;
      if (s === 'canceled') continue;
      const ts = t.sent;
      L.total++;
      L.bytes += t.size;
      L.sent += ts;
      bytes += t.size;
      sent += ts;
      if (s === 'queued') {
        nQ++;
        if (!n && L.newQ.length < cap) L.newQ.push(t);
        continue;
      }
      if (s === 'verified') {
        nV++;
        L.verified++;
        if (!n && newV.length < cap) newV.push(t);
        continue;
      }
      nA++;
      if (s === 'failed') failed++;
      else if (s !== 'paused' && s !== 'corrupt') {
        active++;
        L.speed += t.speed;
        speed += t.speed;
      }
      if (!n && newA.length < cap) newA.push(t);
    }

    // Existing neurons: drop vanished / finished-canceling ones, bucket the rest.
    const tA = this.tmpA;
    const tV = this.tmpV;
    const tQ = this.tmpQ;
    tA.length = 0;
    tV.length = 0;
    tQ.length = 0;
    const nodes = this.nodes;
    for (let i = nodes.length - 1; i >= 0; i--) {
      const n = nodes[i];
      if (!n || n.kind !== NEURON) continue;
      if (n.seen !== gen || n.lobe.seen !== gen) {
        this.release(n, true);
        continue;
      }
      const s = n.state;
      if (s === 'canceled') {
        if (still || now - n.dying >= CANCEL_MS) this.release(n, true);
        continue;
      }
      if (s === 'queued') tQ.push(n);
      else if (s === 'verified') tV.push(n);
      else tA.push(n);
    }
    for (let i = lobes.length - 1; i >= 0; i--) if (lobes[i] !== this.coreLobe && lobes[i].seen !== gen) this.removeLobe(lobes[i]);

    // Fit the cap: active first, then verified (newest kept), then queued.
    const wantA = Math.min(nA, cap);
    const wantV = Math.min(nV, cap - wantA);
    const wantQ = Math.min(nQ, cap - wantA - wantV);
    const trim = (list, want, order) => {
      if (list.length <= want) return list.length;
      list.sort(order);
      for (let k = 0; k < list.length - want; k++) this.release(list[k], true);
      return want;
    };
    let eQ = trim(tQ, wantQ, byBornDesc);
    let eV = trim(tV, wantV, byVerifiedAsc);
    let eA = trim(tA, wantA, byBornDesc);
    for (let k = 0; k < newA.length && eA < wantA; k++) if (this.allocate(newA[k], now)) eA++;
    for (let k = 0; k < newV.length && eV < wantV; k++) if (this.allocate(newV[k], now)) eV++;
    const needQ = wantQ - eQ;
    if (needQ > 0) {
      let pool = 0;
      for (const L of lobes) pool += L.newQ.length;
      // Share new queued neurons across lobes by how many each is waiting for.
      for (const L of lobes) {
        const quota = Math.ceil((needQ * L.newQ.length) / Math.max(1, pool));
        for (let k = 0; k < L.newQ.length && k < quota && eQ < wantQ; k++) if (this.allocate(L.newQ[k], now)) eQ++;
      }
    }
    tA.length = 0;
    tV.length = 0;
    tQ.length = 0;
    newA.length = 0;
    newV.length = 0;

    for (const L of lobes) {
      L.newQ.length = 0;
      let shown = 0;
      for (const m of L.members) if (m.state !== 'canceled') shown++;
      const extra = Math.max(0, L.total - shown);
      if (extra !== L.extra || (extra && !L.extraLabel)) L.extraLabel = extra ? `+${formatNumber(extra)}` : '';
      L.extra = extra;
    }
    this.coreLobe.expected = Math.max(1, this.coreLobe.total * share);

    const allVerified = nV > 0 && nV === nA + nV + nQ;
    if (allVerified && !this.allVerified && this.scanned && !still) this.startWave(now);
    this.allVerified = allVerified;
    this.activeCount = active;
    this.failedCount = failed;
    this.verifiedCount = nV;
    this.totalCount = nA + nV + nQ;
    this.totalBytes = bytes;
    this.sentBytes = sent;
    this.speed = speed;
    this.progress = bytes ? sent / bytes : nV ? 1 : 0;
    this.scanned = true;
    if (this.tipFor) this.tipAt = 0;
    this.fitCamera();
    if (this.relayout) {
      this.relayout = false;
      this.resetWorld();
      this.scan(now);
    }
  }

  /** Drop every lobe and neuron (the core stays); the next scan lays the world out afresh. */
  resetWorld() {
    for (let i = this.lobes.length - 1; i >= 0; i--) if (this.lobes[i] !== this.coreLobe) this.removeLobe(this.lobes[i]);
    const core = this.coreLobe;
    while (core.members.length) this.release(core.members[core.members.length - 1], false);
    core.expected = 0;
    core.cursor = 0;
    this.hover = null;
    this.cam.scale = 0;
  }

  /** Detect a visible neuron's state transition (fires on verified). */
  sync(n, now) {
    const s = n.task.state;
    if (s === n.state) return;
    n.state = s;
    if (s === 'verified') {
      n.verifiedAt = now;
      if (!reducedMotion.matches) this.fire(n, now);
    } else if (s === 'canceled') {
      n.dying = now;
      this.dirty = true;
    }
  }

  fire(n, now) {
    n.fireT = now;
    n.flare = 1;
    this.lastFire = now;
    for (let i = 0; i < n.adj.length; i++) this.spawn(P_AP, n.adj[i], n, 0.9, 2);
  }

  startWave(now) {
    const nodes = this.nodes;
    for (let i = 0; i < nodes.length; i++) nodes[i].gd = -1;
    const queue = this.bfs;
    queue.length = 0;
    this.core.gd = 0;
    queue.push(this.core);
    for (let k = 0; k < queue.length; k++) {
      const n = queue[k];
      for (const e of n.adj) {
        const m = e.a === n ? e.b : e.a;
        if (m.gd >= 0) continue;
        m.gd = n.gd + 1;
        queue.push(m);
      }
    }
    this.maxGd = queue.length ? queue[queue.length - 1].gd : 0;
    queue.length = 0;
    this.waveOn = true;
    this.waveT0 = now;
    this.waveId++;
    this.core.flare = 1;
  }

  fitCamera() {
    const nodes = this.nodes;
    let minX = 0;
    let maxX = 0;
    let minY = 0;
    let maxY = 0;
    for (let i = 0; i < nodes.length; i++) {
      const n = nodes[i];
      if (n.x < minX) minX = n.x;
      if (n.x > maxX) maxX = n.x;
      if (n.y < minY) minY = n.y;
      if (n.y > maxY) maxY = n.y;
    }
    const W = this.width;
    const H = this.height;
    if (!W || !H) return;
    const neurons = nodes.length - this.lobes.length;
    const pad = this.large ? 40 : 14;
    const fit = Math.min((W - pad * 2) / (maxX - minX + 1), (H - pad * 2) / (maxY - minY + 1));
    const c = this.cam;
    c.ts = Math.max(1, neurons < 12 ? Math.min(fit, this.large ? 46 : 22) : fit);
    if (!this.large && neurons >= 24 && fit < MIN_DOCK_PITCH * 0.97) {
      // Dock: the pitch would drop below ~9px → fewer neurons, laid out afresh for the smaller cap.
      const fits = clamp(Math.floor(neurons * (fit / MIN_DOCK_PITCH) ** 2), 60, MAX_NEURONS);
      if (fits < this.dockCap) {
        this.dockCap = fits;
        this.relayout = true;
      }
    }
    c.tx = (minX + maxX) / 2;
    c.ty = (minY + maxY) / 2;
    if (!c.scale) {
      c.scale = c.ts;
      c.x = c.tx;
      c.y = c.ty;
    }
  }

  // ───────── pulses, ripples, input ─────────

  spawn(kind, edge, from, str, hops) {
    const p = this.freePulses.pop();
    if (!p) return;
    p.active = true;
    p.kind = kind;
    p.edge = edge;
    p.fwd = edge.a === from;
    p.to = p.fwd ? edge.b : edge.a;
    p.s = 0;
    p.str = str;
    p.hops = hops;
  }

  freePulse(p) {
    p.active = false;
    p.edge = null;
    p.to = null;
    this.freePulses.push(p);
  }

  arrive(p) {
    const n = p.to;
    if (p.kind === P_AP) {
      if (n.flare < p.str) n.flare = p.str;
      if (p.hops > 1) for (let i = 0; i < n.adj.length; i++) if (n.adj[i] !== p.edge) this.spawn(P_AP, n.adj[i], n, p.str * 0.55, p.hops - 1);
      this.freePulse(p);
      return;
    }
    if (p.kind === P_SPONT) {
      if (n.relay < 0.6) n.relay = 0.6;
      this.freePulse(p);
      return;
    }
    if (n.kind === CORE) {
      if (p.kind === P_IMPULSE) n.flare = Math.max(n.flare, 0.9);
      else n.relay = Math.min(1, n.relay + 0.3);
      this.freePulse(p);
      return;
    }
    if (p.kind === P_IMPULSE) n.flare = Math.max(n.flare, 0.75);
    else n.relay = 1;
    const e = n.up;
    if (!e) {
      this.freePulse(p);
      return;
    }
    p.edge = e;
    p.fwd = true;
    p.to = e.b;
    p.s -= 1;
  }

  pick(x, y) {
    let best = null;
    let bestD = Infinity;
    const nodes = this.nodes;
    for (let i = 0; i < nodes.length; i++) {
      const n = nodes[i];
      if (n.state === 'canceled') continue;
      const dx = n.sx - x;
      const dy = n.sy - y;
      const d2 = dx * dx + dy * dy;
      const reach = Math.max(9, n.rad + 5);
      if (d2 < reach * reach && d2 < bestD) {
        bestD = d2;
        best = n;
      }
    }
    return best;
  }

  click(x, y) {
    const still = reducedMotion.matches;
    const n = this.pick(x, y);
    if (n) {
      if (!still) {
        n.flare = 1;
        if (n.up) this.spawn(P_IMPULSE, n.up, n, 1, 0);
      }
      if (n.task) this.onSelect?.(n.task);
    } else if (this.large && !still) {
      let r = this.ripples[0];
      for (const c of this.ripples) {
        if (!c.on) {
          r = c;
          break;
        }
        if (c.t0 < r.t0) r = c;
      }
      r.on = true;
      r.x = x;
      r.y = y;
      r.t0 = performance.now();
      r.id = ++this.rippleSeq;
      r.max = Math.hypot(Math.max(x, this.width - x), Math.max(y, this.height - y));
    }
    this.wake();
  }

  // ───────── frame ─────────

  tick(now) {
    this.frame = 0;
    if (!this.visible || !this.width || document.hidden) return;
    const still = reducedMotion.matches;
    const dt = this.lastFrame ? Math.min(0.05, (now - this.lastFrame) / 1000) : 1 / 60;
    this.lastFrame = now;
    let busy = false;
    if (this.dirty && now - this.lastScan >= SCAN_MS) {
      this.dirty = false;
      this.lastScan = now;
      this.scan(now);
    }
    const t = now / 1000;
    const W = this.width;
    const H = this.height;
    const c = this.cam;
    const pointer = this.pointer;
    const pin = pointer.inside;

    if (still) {
      c.scale = c.ts;
      c.x = c.tx;
      c.y = c.ty;
      this.parX = 0;
      this.parY = 0;
      this.breath = 0;
    } else {
      const k = 1 - Math.exp(-dt * 5);
      c.scale += (c.ts - c.scale) * k;
      c.x += (c.tx - c.x) * k;
      c.y += (c.ty - c.y) * k;
      if (Math.abs(c.ts - c.scale) > c.ts * 0.002 || Math.abs(c.tx - c.x) * c.scale > 0.25 || Math.abs(c.ty - c.y) * c.scale > 0.25) busy = true;
      else {
        c.scale = c.ts;
        c.x = c.tx;
        c.y = c.ty;
      }
      const tpx = this.large && pin ? (-(pointer.x - W / 2) / (W / 2)) * PARALLAX : 0;
      const tpy = this.large && pin ? (-(pointer.y - H / 2) / (H / 2)) * PARALLAX : 0;
      const kp = 1 - Math.exp(-dt * 4);
      this.parX += (tpx - this.parX) * kp;
      this.parY += (tpy - this.parY) * kp;
      if (Math.abs(tpx - this.parX) > 0.05 || Math.abs(tpy - this.parY) > 0.05) busy = true;
      const tb = this.activeCount > 0 ? 1 : 0;
      this.breath += (tb - this.breath) * (1 - Math.exp(-dt * 1.5));
      if (!tb && this.breath < 0.004) this.breath = 0;
      if (this.breath) busy = true;
      // Spontaneous faint pulses on random synapses keep the tissue alive while uploading.
      if (tb && this.edges.length) {
        this.spont += dt * 2.2;
        if (this.spont >= 1) {
          this.spont -= 1;
          const e = this.edges[Math.floor(Math.random() * this.edges.length)];
          if (e.kind === SYN) this.spawn(P_SPONT, e, Math.random() < 0.5 ? e.a : e.b, 0.5, 1);
        }
      }
    }

    // Node screen positions, pointer proximity / lean, decay, state sync, emission.
    const s = c.scale;
    const ox = W / 2 - c.x * s + this.parX;
    const oy = H / 2 - c.y * s + this.parY;
    const amp = DRIFT * this.breath;
    const hover = this.hover;
    const hoverLobe = hover && hover.kind !== NEURON ? hover.lobe : null;
    const kh = still ? 1 : 1 - Math.exp(-dt * 14);
    const fd = Math.exp(-dt * 2.6);
    const rd = Math.exp(-dt * 7);
    const front = this.waveOn ? ((now - this.waveT0) / 1000) * WAVE_SPEED : -1;
    const hubR = clamp(s * 0.3, 3, 11);
    const coreR = clamp(s * 0.4, 4.5, 14);
    const nodes = this.nodes;
    for (let i = 0; i < nodes.length; i++) {
      const n = nodes[i];
      let x = ox + n.x * s;
      let y = oy + n.y * s;
      if (amp) {
        x += amp * Math.sin(t * 0.9 + n.x * 0.42 + n.y * 0.17);
        y += amp * Math.cos(t * 0.75 + n.y * 0.47 - n.x * 0.13);
      }
      let prox = 0;
      if (pin) {
        const dx = pointer.x - x;
        const dy = pointer.y - y;
        const d2 = dx * dx + dy * dy;
        if (d2 < POINTER_R * POINTER_R) {
          const d = Math.sqrt(d2);
          const u = 1 - d / POINTER_R;
          prox = u * u * (3 - 2 * u);
          if (!still && d > 0.5) {
            const l = LEAN * Math.sin(Math.PI * (1 - u));
            x += (dx / d) * l;
            y += (dy / d) * l;
          }
        }
      }
      n.sx = x;
      n.sy = y;
      n.prox = prox;
      n.hk += ((n === hover ? 1 : 0) - n.hk) * kh;
      if (n.hk < 0.003) n.hk = 0;
      else if (n.hk < 0.997 && n !== hover) busy = true;
      n.lb = hoverLobe !== null && n.lobe === hoverLobe ? 1 : 0;
      if (n.flare) {
        n.flare *= fd;
        if (n.flare < 0.01) n.flare = 0;
        else busy = true;
      }
      if (n.relay) {
        n.relay *= rd;
        if (n.relay < 0.01) n.relay = 0;
        else busy = true;
      }
      if (front >= 0 && n.gd >= 0 && n.gd <= front && n.mark !== this.waveId) {
        n.mark = this.waveId;
        n.flare = Math.max(n.flare, 0.95);
      }
      if (n.kind === CORE) {
        n.rad = coreR;
        n.lit = this.verifiedCount > 0;
        continue;
      }
      if (n.kind === HUB) {
        n.rad = hubR * (1 + 0.35 * n.hk);
        n.lit = n.lobe.verified > 0;
        continue;
      }
      this.sync(n, now);
      const st = n.state;
      n.rad = clamp(s * n.rf, 1.6, 9) * (1 + 0.5 * n.hk);
      n.lit = st === 'verified';
      if (st === 'uploading') {
        n.sn = speedNorm(n.task.speed);
        if (!still) {
          n.acc += dt * (0.5 + 5.5 * n.sn);
          if (n.acc >= 1) {
            n.acc -= 1;
            if (n.up) this.spawn(P_EMIT, n.up, n, 1, 0);
          }
        }
      } else if (st === 'canceled') {
        if (still || now - n.dying >= CANCEL_MS) this.dirty = true;
        else busy = true;
      }
    }
    if (this.waveOn) {
      if (front > this.maxGd + 3) this.waveOn = false;
      else busy = true;
    }
    if (!still) {
      for (const r of this.ripples) {
        if (!r.on) continue;
        const rr = ((now - r.t0) / 1000) * RIPPLE_SPEED;
        if (rr > r.max + 40) {
          r.on = false;
          continue;
        }
        busy = true;
        const strength = 0.25 + 0.6 * (1 - rr / (r.max + 40));
        for (let i = 0; i < nodes.length; i++) {
          const n = nodes[i];
          if (n.rmark === r.id) continue;
          const dx = n.sx - r.x;
          const dy = n.sy - r.y;
          if (dx * dx + dy * dy > rr * rr) continue;
          n.rmark = r.id;
          if (n.flare < strength) n.flare = strength;
        }
      }
    }

    // Hover target.
    const next = pin ? this.pick(pointer.x, pointer.y) : null;
    if (next !== this.hover) {
      this.hover = next;
      this.canvas.style.cursor = next ? 'pointer' : '';
      busy = true;
    }

    // Pulses.
    if (!still) {
      const pulses = this.pulses;
      for (let i = 0; i < pulses.length; i++) {
        const p = pulses[i];
        if (!p.active) continue;
        busy = true;
        const e = p.edge;
        p.s += (dt * P_SPEED[p.kind] * (e.kind === AXON ? 2.2 : 1)) / e.len;
        if (p.s >= 1) this.arrive(p);
      }
    }
    if (!still && now - this.lastFire < SHOCK_MS) busy = true;
    if (!still && (pin || this.activeCount > 0 || this.failedCount > 0)) busy = true;

    this.draw(now, t, still);
    this.updateTip(now);
    if (busy) this.wake();
    else {
      this.lastFrame = 0;
      if (this.dirty) this.scheduleScan(now);
    }
  }

  draw(now, t, still) {
    const ctx = this.ctx;
    const C = this.colors;
    const S = this.sprites;
    const nodes = this.nodes;
    const edges = this.edges;
    const pitch = this.cam.scale;
    const blend = this.blend;
    const gain = this.haloGain;
    const lw = pitch < 14 ? 0.8 : 1;
    const hover = this.hover;
    ctx.globalCompositeOperation = 'source-over';
    ctx.globalAlpha = 1;
    ctx.clearRect(0, 0, this.width, this.height);
    ctx.lineCap = 'round';
    ctx.lineJoin = 'round';

    // 1. Edges: synapses, dendrites, axons; then accent passes (lit network, pointer light, hover).
    ctx.strokeStyle = C.text;
    ctx.lineWidth = lw;
    for (let kind = SYN; kind <= AXON; kind++) {
      ctx.beginPath();
      for (let i = 0; i < edges.length; i++) {
        const e = edges[i];
        if (e.kind === kind) curveTo(ctx, e.a, e.b, e.bend);
      }
      if (kind === AXON) ctx.lineWidth = lw * 1.7;
      ctx.globalAlpha = kind === SYN ? this.alphaSyn : kind === DEN ? this.alphaDen : this.alphaAxon;
      ctx.stroke();
    }
    ctx.globalCompositeOperation = blend;
    ctx.strokeStyle = C.accent;
    ctx.lineWidth = lw * 1.2;
    ctx.beginPath();
    for (let i = 0; i < edges.length; i++) {
      const e = edges[i];
      if (e.kind !== AXON && e.a.lit && e.b.lit) curveTo(ctx, e.a, e.b, e.bend);
    }
    ctx.globalAlpha = this.alphaLit;
    ctx.stroke();
    ctx.lineWidth = lw * 1.8;
    for (const L of this.lobes) {
      if (!L.verified || L === this.coreLobe) continue;
      ctx.globalAlpha = this.alphaLit * (0.35 + 0.85 * (L.verified / L.total));
      ctx.beginPath();
      curveTo(ctx, L.hub, this.core, L.hub.up.bend);
      ctx.stroke();
    }
    if (this.pointer.inside) {
      ctx.lineWidth = lw * 1.2;
      for (let b = 0; b < 3; b++) {
        ctx.beginPath();
        let any = false;
        for (let i = 0; i < edges.length; i++) {
          const e = edges[i];
          const p = (e.a.prox + e.b.prox) * 0.5;
          if (p < 0.06) continue;
          if ((p > 0.6 ? 2 : p > 0.3 ? 1 : 0) !== b) continue;
          curveTo(ctx, e.a, e.b, e.bend);
          any = true;
        }
        if (!any) continue;
        ctx.globalAlpha = b === 2 ? 0.6 : b === 1 ? 0.36 : 0.18;
        ctx.stroke();
      }
    }
    if (hover && hover.kind !== NEURON) {
      // Hub / core hovered: its lobe's tree lights up.
      ctx.lineWidth = lw * 1.3;
      ctx.globalAlpha = 0.5;
      ctx.beginPath();
      for (let i = 0; i < edges.length; i++) {
        const e = edges[i];
        if (e.kind === DEN && e.a.lobe === hover.lobe) curveTo(ctx, e.a, e.b, e.bend);
      }
      if (hover.up) curveTo(ctx, hover.up.a, hover.up.b, hover.up.bend);
      ctx.stroke();
    } else if (hover) {
      // Neuron hovered: its route to the core, with a travelling bright band.
      let hops = 0;
      for (let e = hover.up; e; e = e.b.up) hops++;
      const band = still ? -10 : ((t * 5) % (hops + 3)) - 1;
      ctx.lineWidth = lw * 2;
      let i = 0;
      for (let e = hover.up; e; e = e.b.up, i++) {
        ctx.globalAlpha = still ? 0.7 : 0.35 + 0.65 * Math.max(0, 1 - Math.abs(i + 0.5 - band) / 1.6);
        ctx.beginPath();
        curveTo(ctx, e.a, e.b, e.bend);
        ctx.stroke();
      }
    }

    // 2. Pulses: comet heads with short tails.
    if (!still) this.drawPulses(pitch, lw);

    // 3. Somas: halos (sprites, additive in the dark theme), then discs and rings.
    ctx.globalCompositeOperation = blend;
    for (let i = 0; i < nodes.length; i++) {
      const n = nodes[i];
      let a = 0;
      let spr = S.accent;
      let size = 3;
      if (n.kind === NEURON) {
        const st = n.state;
        if (st === 'uploading') a = 0.12 + 0.22 * n.sn;
        else if (st === 'finalizing' || st === 'verifying') a = 0.22 + (still ? 0.15 : 0.32 * (0.5 + 0.5 * Math.sin(t * TAU * 2 + n.phase)));
        else if (st === 'verified') a = 0.5 * (still ? 1 : 1 + 0.08 * Math.sin(t * 1.3 + n.phase * 7));
        else if (st === 'failed') {
          spr = S.danger;
          a = still ? 0.2 : 0.22 * (0.5 + 0.5 * Math.sin(t * 2.6 + n.phase));
        } else if (st === 'corrupt') {
          spr = S.danger;
          a = 0.22;
        } else if (st === 'paused') {
          spr = S.warning;
          a = 0.1;
        }
        if (now - n.fireT < FLASH_MS) {
          spr = S.hot;
          a = 1.1;
          size = 4;
        }
      } else if (n.kind === HUB) {
        const L = n.lobe;
        a = 0.14 + 0.46 * (L.total ? L.verified / L.total : 0);
        size = 3.2;
      } else {
        a = 0.16 + 0.55 * this.progress;
        size = 3.6;
      }
      a += n.prox * 0.4 + n.relay * 0.55 + n.flare * 0.9 + n.lb * 0.3 + n.hk * 0.35;
      if (a < 0.015) continue;
      const hr = n.rad * (size + n.flare * 2.2 + n.prox * 0.6);
      ctx.globalAlpha = Math.min(1, a * gain);
      ctx.drawImage(spr, n.sx - hr, n.sy - hr, hr * 2, hr * 2);
    }
    ctx.globalCompositeOperation = 'source-over';
    for (let i = 0; i < nodes.length; i++) {
      const n = nodes[i];
      if (n.kind === NEURON) this.drawNeuron(n, now, t, still, lw);
    }
    for (const L of this.lobes) if (L !== this.coreLobe) this.drawHub(L.hub, lw);
    this.drawCore(now, lw, still);

    // Expanding rings: firing neurons, empty-space ripples.
    if (!still) {
      ctx.globalCompositeOperation = blend;
      ctx.strokeStyle = C.hot;
      ctx.lineWidth = 1.4;
      if (now - this.lastFire < SHOCK_MS) {
        for (let i = 0; i < nodes.length; i++) {
          const n = nodes[i];
          const age = now - n.fireT;
          if (age >= SHOCK_MS || n.kind !== NEURON) continue;
          const k = age / SHOCK_MS;
          ctx.globalAlpha = 0.85 * (1 - k) * (1 - k);
          ctx.beginPath();
          ctx.arc(n.sx, n.sy, n.rad * (1 + 2.2 * Math.sqrt(k)), 0, TAU);
          ctx.stroke();
        }
      }
      ctx.strokeStyle = C.accent;
      for (const r of this.ripples) {
        if (!r.on) continue;
        const rr = ((now - r.t0) / 1000) * RIPPLE_SPEED;
        ctx.globalAlpha = 0.4 * Math.max(0, 1 - rr / (r.max + 40));
        ctx.beginPath();
        ctx.arc(r.x, r.y, rr, 0, TAU);
        ctx.stroke();
      }
    }

    // 4. Labels (large view): folder names and folded counts next to hubs.
    ctx.globalCompositeOperation = 'source-over';
    if (this.large) {
      ctx.font = C.font;
      ctx.textBaseline = 'middle';
      ctx.lineWidth = 3;
      ctx.strokeStyle = C.layer;
      for (const L of this.lobes) {
        const hub = L.hub;
        const x = hub.sx + hub.rad + 7;
        let y = hub.sy;
        if (L !== this.coreLobe) {
          ctx.globalAlpha = 0.95;
          ctx.fillStyle = C.text2;
          ctx.strokeText(L.label, x, y);
          ctx.fillText(L.label, x, y);
          y += 13;
        }
        if (L.extraLabel) {
          ctx.globalAlpha = 0.9;
          ctx.fillStyle = C.text3;
          ctx.strokeText(L.extraLabel, x, y);
          ctx.fillText(L.extraLabel, x, y);
        }
      }
    }
    ctx.globalAlpha = 1;
  }

  drawPulses(pitch, lw) {
    const ctx = this.ctx;
    const C = this.colors;
    const pulses = this.pulses;
    const buf = this.pbuf;
    const pt = this.pt;
    let any = false;
    for (let i = 0; i < pulses.length; i++) {
      const p = pulses[i];
      if (!p.active) continue;
      any = true;
      const e = p.edge;
      const step = 0.24 / e.len;
      for (let k = 0; k < 4; k++) {
        const s = p.s - k * step;
        const u = s <= 0 ? 0 : s;
        edgePoint(e, p.fwd ? u : 1 - u, pt);
        buf[i * 8 + k * 2] = pt.x;
        buf[i * 8 + k * 2 + 1] = pt.y;
      }
    }
    if (!any) return;
    ctx.globalCompositeOperation = this.blend;
    ctx.strokeStyle = C.accent;
    ctx.lineWidth = lw * clamp(pitch / 14, 1.1, 2.2);
    for (let k = 0; k < 3; k++) {
      ctx.beginPath();
      for (let i = 0; i < pulses.length; i++) {
        const p = pulses[i];
        if (!p.active || p.kind === P_SPONT || p.s <= k * (0.24 / p.edge.len)) continue;
        const o = i * 8 + k * 2;
        ctx.moveTo(buf[o], buf[o + 1]);
        ctx.lineTo(buf[o + 2], buf[o + 3]);
      }
      ctx.globalAlpha = TAIL_ALPHA[k];
      ctx.stroke();
    }
    const scale = clamp(pitch / 18, 0.75, 1.5);
    for (let i = 0; i < pulses.length; i++) {
      const p = pulses[i];
      if (!p.active) continue;
      let size;
      let spr = this.sprites.accent;
      if (p.kind === P_EMIT) {
        size = 6;
        ctx.globalAlpha = 0.9 * this.haloGain + 0.1;
      } else if (p.kind === P_SPONT) {
        size = 4.5;
        ctx.globalAlpha = 0.4 * this.haloGain;
      } else {
        spr = this.sprites.hot;
        size = p.kind === P_IMPULSE ? 10 : 4 + 5 * p.str;
        ctx.globalAlpha = Math.min(1, p.kind === P_IMPULSE ? 1 : 0.4 + p.str);
      }
      size *= scale;
      ctx.drawImage(spr, buf[i * 8] - size, buf[i * 8 + 1] - size, size * 2, size * 2);
    }
    ctx.fillStyle = C.hot;
    ctx.globalAlpha = 0.9;
    ctx.beginPath();
    const dot = clamp(pitch / 22, 0.8, 1.5) * (this.dark ? 1 : 1.3);
    for (let i = 0; i < pulses.length; i++) {
      const p = pulses[i];
      if (!p.active || p.kind === P_SPONT) continue;
      const x = buf[i * 8];
      const y = buf[i * 8 + 1];
      ctx.moveTo(x + dot, y);
      ctx.arc(x, y, dot, 0, TAU);
    }
    ctx.fill();
  }

  drawNeuron(n, now, t, still, lw) {
    const ctx = this.ctx;
    const C = this.colors;
    const x = n.sx;
    const y = n.sy;
    const r = n.rad;
    const lift = n.prox * 0.35 + n.lb * 0.25 + n.hk * 0.3 + n.relay * 0.3;
    const st = n.state;
    ctx.lineWidth = lw;
    if (st === 'queued' || st === 'preparing') {
      const b = st === 'queued' ? 0 : still ? 0.5 : 0.5 + 0.5 * Math.sin(t * 3 + n.phase);
      ctx.globalAlpha = Math.min(1, (st === 'queued' ? 0.38 : 0.35 + 0.4 * b) + lift);
      ctx.strokeStyle = st === 'queued' ? C.text3 : C.text2;
      ctx.beginPath();
      ctx.arc(x, y, r * (0.82 + 0.14 * b), 0, TAU);
      ctx.stroke();
    } else if (st === 'uploading') {
      ctx.globalAlpha = Math.min(1, 0.55 + lift);
      ctx.strokeStyle = C.text2;
      ctx.beginPath();
      ctx.arc(x, y, r, 0, TAU);
      ctx.stroke();
      const p = n.task.progress;
      if (p > 0) {
        ctx.globalAlpha = 1;
        ctx.fillStyle = C.accent;
        ctx.beginPath();
        ctx.arc(x, y, Math.max(0.7, (r - 0.6) * Math.sqrt(p)), 0, TAU);
        ctx.fill();
      }
    } else if (st === 'finalizing' || st === 'verifying') {
      ctx.globalAlpha = Math.min(1, 0.78 + lift);
      ctx.fillStyle = C.accent;
      ctx.beginPath();
      ctx.arc(x, y, r, 0, TAU);
      ctx.fill();
      const a = still ? -Math.PI / 2 : t * 6 + n.phase;
      const orbit = r + Math.max(1.6, r * 0.45);
      ctx.globalAlpha = 0.95;
      ctx.fillStyle = C.hot;
      ctx.beginPath();
      ctx.arc(x + Math.cos(a) * orbit, y + Math.sin(a) * orbit, Math.max(0.8, r * 0.22), 0, TAU);
      ctx.fill();
    } else if (st === 'verified') {
      ctx.globalAlpha = 1;
      ctx.fillStyle = C.accent;
      ctx.beginPath();
      ctx.arc(x, y, r, 0, TAU);
      ctx.fill();
    } else if (st === 'failed') {
      ctx.globalAlpha = Math.min(1, (still ? 0.9 : 0.42 + 0.5 * (0.5 + 0.5 * Math.sin(t * 2.6 + n.phase))) + lift);
      ctx.fillStyle = C.danger;
      ctx.beginPath();
      ctx.arc(x, y, r, 0, TAU);
      ctx.fill();
    } else if (st === 'corrupt') {
      ctx.globalAlpha = Math.min(1, 0.85 + lift);
      ctx.fillStyle = C.danger;
      ctx.beginPath();
      ctx.arc(x, y, r * 0.72, 0, TAU);
      ctx.fill();
      ctx.strokeStyle = C.danger;
      const rr = r + Math.max(1.2, r * 0.35);
      for (let k = 0; k < 4; k++) {
        const a0 = (k * Math.PI) / 2 + 0.35;
        ctx.beginPath();
        ctx.arc(x, y, rr, a0, a0 + Math.PI / 2 - 0.7);
        ctx.stroke();
      }
    } else if (st === 'paused') {
      ctx.globalAlpha = Math.min(1, 0.55 + lift);
      ctx.fillStyle = C.warning;
      ctx.beginPath();
      ctx.arc(x, y, r * 0.9, 0, TAU);
      ctx.fill();
    } else if (st === 'canceled') {
      const k = still ? 0 : Math.max(0, 1 - (now - n.dying) / CANCEL_MS);
      if (k <= 0) return;
      ctx.globalAlpha = 0.5 * k;
      ctx.fillStyle = C.text3;
      ctx.beginPath();
      ctx.arc(x, y, r * k, 0, TAU);
      ctx.fill();
      return;
    }
    // Excitation (action potential, wave, ripple, click): a hot core inside the soma.
    const hot = now - n.fireT < FLASH_MS ? 1 : n.flare * 0.75;
    if (hot > 0.04) {
      ctx.globalAlpha = Math.min(1, hot);
      ctx.fillStyle = C.hot;
      ctx.beginPath();
      ctx.arc(x, y, r * (now - n.fireT < FLASH_MS ? 1.35 : 0.62), 0, TAU);
      ctx.fill();
    }
  }

  drawHub(n, lw) {
    const ctx = this.ctx;
    const C = this.colors;
    const L = n.lobe;
    const share = L.total ? L.verified / L.total : 0;
    const lift = n.prox * 0.3 + n.hk * 0.3 + n.flare * 0.4;
    ctx.globalAlpha = Math.min(1, (share > 0 ? 0.55 + 0.45 * share : 0.7) + lift);
    ctx.fillStyle = share > 0 ? C.accent : C.hub;
    ctx.beginPath();
    ctx.arc(n.sx, n.sy, n.rad, 0, TAU);
    ctx.fill();
    const rr = n.rad + Math.max(2.2, n.rad * 0.45);
    ctx.lineWidth = lw * 1.4;
    ctx.globalAlpha = 0.22 + lift * 0.5;
    ctx.strokeStyle = C.text;
    ctx.beginPath();
    ctx.arc(n.sx, n.sy, rr, 0, TAU);
    ctx.stroke();
    if (share > 0) {
      ctx.globalAlpha = 1;
      ctx.strokeStyle = C.accent;
      ctx.beginPath();
      ctx.arc(n.sx, n.sy, rr, -Math.PI / 2, -Math.PI / 2 + TAU * share);
      ctx.stroke();
    }
    if (n.flare > 0.05) {
      ctx.globalAlpha = n.flare * 0.8;
      ctx.fillStyle = C.hot;
      ctx.beginPath();
      ctx.arc(n.sx, n.sy, n.rad * 0.55, 0, TAU);
      ctx.fill();
    }
  }

  drawCore(now, lw, still) {
    const ctx = this.ctx;
    const C = this.colors;
    const n = this.core;
    const r = n.rad;
    const lift = n.prox * 0.3 + n.hk * 0.3;
    ctx.globalAlpha = Math.min(1, (this.allVerified ? 1 : 0.85) + lift);
    ctx.fillStyle = this.allVerified ? C.accent : C.hub;
    ctx.beginPath();
    ctx.arc(n.sx, n.sy, r, 0, TAU);
    ctx.fill();
    // Inner disc grows with overall progress.
    if (!this.allVerified && this.progress > 0) {
      ctx.globalAlpha = 1;
      ctx.fillStyle = C.accent;
      ctx.beginPath();
      ctx.arc(n.sx, n.sy, (r - 1) * Math.sqrt(this.progress), 0, TAU);
      ctx.fill();
    }
    const rr = r + Math.max(3, r * 0.4);
    ctx.lineWidth = lw * 1.5;
    ctx.globalAlpha = 0.28 + lift * 0.5;
    ctx.strokeStyle = C.text;
    ctx.beginPath();
    ctx.arc(n.sx, n.sy, rr, 0, TAU);
    ctx.stroke();
    if (n.flare > 0.05) {
      ctx.globalAlpha = n.flare * 0.85;
      ctx.fillStyle = C.hot;
      ctx.beginPath();
      ctx.arc(n.sx, n.sy, r * (0.4 + 0.5 * n.flare), 0, TAU);
      ctx.fill();
    }
    // Completion: one shockwave out of the core.
    const age = (now - this.waveT0) / 1000;
    if (!still && this.waveOn && age < 0.9) {
      ctx.globalCompositeOperation = this.blend;
      ctx.globalAlpha = 0.8 * (1 - age / 0.9);
      ctx.strokeStyle = C.accent;
      ctx.lineWidth = 2;
      ctx.beginPath();
      ctx.arc(n.sx, n.sy, rr + Math.sqrt(age / 0.9) * r * 6, 0, TAU);
      ctx.stroke();
      ctx.globalCompositeOperation = 'source-over';
    }
  }

  updateTip(now) {
    const n = this.hover;
    if (!n) {
      if (!this.tip.hidden) this.tip.hidden = true;
      this.tipFor = null;
      return;
    }
    if (n !== this.tipFor || now - this.tipAt > 300) {
      let name;
      let info;
      if (n.kind === NEURON) {
        const task = n.task;
        name = task.name;
        const parts = [STATE_LABEL[task.state] ?? task.state];
        if (task.state === 'uploading' || task.state === 'paused' || task.state === 'failed') parts.push(formatPercent(task.progress));
        if (task.state === 'uploading' && task.speed > 0) parts.push(formatSpeed(task.speed));
        parts.push(formatBytes(task.size));
        info = parts.join(' · ');
      } else {
        const L = n.lobe;
        const core = n.kind === CORE;
        name = core ? 'All uploads' : L.name;
        const verified = core ? this.verifiedCount : L.verified;
        const total = core ? this.totalCount : L.total;
        const parts = [`${formatNumber(verified)} of ${formatNumber(total)} verified`, `${formatBytes(core ? this.sentBytes : L.sent)} of ${formatBytes(core ? this.totalBytes : L.bytes)}`];
        const speed = core ? this.speed : L.speed;
        if (speed > 0) parts.push(formatSpeed(speed));
        info = parts.join(' · ');
      }
      text(this.tipName, name);
      text(this.tipInfo, info);
      if (this.tip.hidden) this.tip.hidden = false;
      this.tipW = this.tip.offsetWidth;
      this.tipH = this.tip.offsetHeight;
      this.tipFor = n;
      this.tipAt = now;
      this.tipX = -1;
    }
    const x = Math.round(clamp(n.sx + n.rad + 10, 6, this.width - this.tipW - 6));
    let y = Math.round(n.sy - this.tipH - n.rad - 8);
    if (y < 4) y = Math.round(n.sy + n.rad + 8);
    if (x !== this.tipX || y !== this.tipY) {
      this.tipX = x;
      this.tipY = y;
      this.tip.style.transform = `translate(${x}px, ${y}px)`;
    }
  }
}

const LEGEND = [
  ['queued', 'Queued'],
  ['uploading', 'Uploading'],
  ['verifying', 'Verifying'],
  ['verified', 'Verified'],
  ['paused', 'Paused'],
  ['failed', 'Failed / corrupt'],
];

/** The same network, large, in a dialog with totals and a legend. */
export function openNetworkDialog(manager, { onSelect } = {}) {
  const totals = {
    files: h('span', { class: 'num' }),
    bytes: h('span', { class: 'num' }),
    speed: h('span', { class: 'num' }),
    remaining: h('span', { class: 'num' }),
  };
  const stat = (label, el) => h('div', { class: 'net-dialog__stat' }, h('span', { class: 'net-dialog__label' }, label), el);
  const closeBtn = h('button', { type: 'button', class: 'btn btn--ghost btn--icon btn--sm', 'aria-label': 'Close' }, icon('x', { size: 14 }));
  const dialog = h('dialog', { class: 'dialog net-dialog', 'aria-label': 'Upload network' });
  const network = new UploadNetwork(manager, {
    large: true,
    onSelect: (task) => {
      dialog.close();
      onSelect?.(task);
    },
  });
  dialog.append(
    h(
      'div',
      { class: 'net-dialog__inner' },
      h('header', { class: 'net-dialog__header' }, h('h2', { class: 'dialog__title' }, 'Uploads'), h('div', { class: 'net-dialog__stats' }, stat('Files', totals.files), stat('Transferred', totals.bytes), stat('Speed', totals.speed), stat('Remaining', totals.remaining)), closeBtn),
      network.el,
      h('ul', { class: 'net-dialog__legend' }, LEGEND.map(([state, label]) => h('li', null, h('span', { class: `net-dot net-dot--${state}`, 'aria-hidden': 'true' }), label))),
    ),
  );

  let timer = 0;
  const update = () => {
    timer = 0;
    const s = UploadManager.summarize(manager.tasks);
    const verified = s.counts.verified || 0;
    text(totals.files, `${formatNumber(verified)} / ${formatNumber(s.total)} verified`);
    text(totals.bytes, `${formatBytes(s.sentBytes)} of ${formatBytes(s.totalBytes)}`);
    text(totals.speed, s.speed > 0 ? formatSpeed(s.speed) : '—');
    text(totals.remaining, s.speed > 0 && s.remainingBytes > 0 ? formatDuration(s.remainingBytes / s.speed) : '—');
  };
  const onChange = () => {
    if (!timer) timer = setTimeout(update, 250);
  };
  manager.addEventListener('change', onChange);
  manager.addEventListener('structure', onChange);
  closeBtn.addEventListener('click', () => dialog.close());
  dialog.addEventListener('click', (e) => {
    if (e.target === dialog) dialog.close();
  });
  dialog.addEventListener('close', () => {
    clearTimeout(timer);
    manager.removeEventListener('change', onChange);
    manager.removeEventListener('structure', onChange);
    network.destroy();
    setTimeout(() => dialog.remove(), 200);
  });
  document.body.append(dialog);
  dialog.showModal();
  update();
  network.setVisible(true);
  closeBtn.focus();
}
