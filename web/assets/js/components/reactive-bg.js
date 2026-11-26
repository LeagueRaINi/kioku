// Reactive dot field: a <canvas> grid of small dots that are damped springs. They swell, tint
// toward the accent and drift away from the pointer; clicks send ripples; in drag mode the field is
// energized (wider influence, continuous ripples from the pointer). The rAF loop only runs while
// there is energy in the system and stops when idle. Used on the standalone pages (fixed behind the
// page) and inside the in-app file drag-over overlay. Pointer input arrives from js/effects.js.
import { onThemeChange } from '../theme.js';

const MAX_DOTS = 6000;
const BASE_PITCH = 28;
const RADIUS = 140;
const DRAG_RADIUS = 260;
const PUSH = 7;
const STIFFNESS = 0.12;
const DAMPING = 0.78;
const BUCKETS = 7;

const reducedMotion = matchMedia('(prefers-reduced-motion: reduce)');
const fields = new Set();
let buckets = [];
let themeHooked = false;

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

function readColors() {
  const [r1, g1, b1, a1] = tokenColor('--dot', 'gray');
  const [r2, g2, b2] = tokenColor('--accent', 'slateblue');
  buckets = [];
  for (let i = 0; i < BUCKETS; i++) {
    const t = i / (BUCKETS - 1);
    const a = a1 + (Math.min(1, a1 * 5 + 0.35) - a1) * t;
    buckets.push({
      fill: `rgba(${Math.round(r1 + (r2 - r1) * t)}, ${Math.round(g1 + (g2 - g1) * t)}, ${Math.round(b1 + (b2 - b1) * t)}, ${a.toFixed(3)})`,
      radius: 1 + t * 1.6,
    });
  }
}

export class DotField {
  /**
   * @param {HTMLElement} host   receives the canvas (and the static reduced-motion grid via `.field-host`)
   * @param {{fixed?: boolean, drag?: boolean}} opts  fixed: canvas covers the viewport; drag: energized mode
   */
  constructor(host, { fixed = false, drag = false } = {}) {
    this.host = host;
    host.classList.add('field-host');
    this.canvas = null;
    if (reducedMotion.matches) return;
    if (!themeHooked) {
      themeHooked = true;
      // Synchronous redraw so a theme-reveal snapshot already has the new colors.
      onThemeChange(() => {
        readColors();
        for (const f of fields) f.draw();
      });
    }
    if (!buckets.length) readColors();
    this.fixed = fixed;
    this.dragging = drag;
    this.pointerState = { x: -1e4, y: -1e4, active: false, movedAt: 0 };
    this.ripples = [];
    this.lastDragRipple = 0;
    this.frame = 0;
    this.running = false;
    this.rect = null;
    this.canvas = document.createElement('canvas');
    this.canvas.className = fixed ? 'dot-field dot-field--fixed' : 'dot-field';
    this.canvas.setAttribute('aria-hidden', 'true');
    host.prepend(this.canvas);
    this.ctx = this.canvas.getContext('2d');
    this.step = this.step.bind(this);
    this.ro = new ResizeObserver(() => this.layout());
    this.ro.observe(this.canvas);
    this.onVisibility = () => {
      if (document.hidden) this.stop();
      else this.wake();
    };
    document.addEventListener('visibilitychange', this.onVisibility);
    fields.add(this);
    this.layout();
  }

  layout() {
    if (!this.canvas) return;
    const r = this.canvas.getBoundingClientRect();
    this.rect = r;
    const dpr = Math.min(2, window.devicePixelRatio || 1);
    this.width = r.width;
    this.height = r.height;
    this.canvas.width = Math.max(1, Math.round(r.width * dpr));
    this.canvas.height = Math.max(1, Math.round(r.height * dpr));
    this.ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    let pitch = BASE_PITCH;
    while (Math.ceil(r.width / pitch + 1) * Math.ceil(r.height / pitch + 1) > MAX_DOTS) pitch += 2;
    const cols = Math.ceil(r.width / pitch) + 1;
    const rows = Math.ceil(r.height / pitch) + 1;
    const n = cols * rows;
    this.bx = new Float32Array(n);
    this.by = new Float32Array(n);
    this.ox = new Float32Array(n);
    this.oy = new Float32Array(n);
    this.vx = new Float32Array(n);
    this.vy = new Float32Array(n);
    this.glow = new Float32Array(n);
    const offX = (r.width - (cols - 1) * pitch) / 2;
    const offY = (r.height - (rows - 1) * pitch) / 2;
    let i = 0;
    for (let y = 0; y < rows; y++) {
      for (let x = 0; x < cols; x++) {
        this.bx[i] = offX + x * pitch;
        this.by[i] = offY + y * pitch;
        i++;
      }
    }
    this.draw();
    if (this.dragging) this.wake();
  }

  draw() {
    if (!this.canvas || !this.bx) return;
    const { ctx, bx, by, ox, oy, glow } = this;
    ctx.clearRect(0, 0, this.width, this.height);
    const n = bx.length;
    for (let b = 0; b < BUCKETS; b++) {
      const { fill, radius } = buckets[b];
      ctx.beginPath();
      let any = false;
      for (let i = 0; i < n; i++) {
        const g = glow[i];
        const bucket = g <= 0.02 ? 0 : Math.min(BUCKETS - 1, 1 + Math.floor(g * (BUCKETS - 1)));
        if (bucket !== b) continue;
        const x = bx[i] + ox[i];
        const y = by[i] + oy[i];
        const rr = radius * (1 + g * 0.6);
        ctx.moveTo(x + rr, y);
        ctx.arc(x, y, rr, 0, Math.PI * 2);
        any = true;
      }
      if (any) {
        ctx.fillStyle = fill;
        ctx.fill();
      }
    }
  }

  step(now) {
    this.frame = 0;
    if (!this.canvas) return;
    const { bx, by, ox, oy, vx, vy, glow, ripples } = this;
    const n = bx.length;
    const p = this.pointerState;
    const radius = this.dragging ? DRAG_RADIUS : RADIUS;
    const r2 = radius * radius;
    const amp = this.dragging ? 1.4 : 1;

    if (this.dragging && p.active && now - this.lastDragRipple > 650) {
      this.lastDragRipple = now;
      this.addRipple(p.x, p.y, 0.55, 0.32, now);
    }
    for (let k = ripples.length - 1; k >= 0; k--) {
      const rp = ripples[k];
      rp.r = (now - rp.t0) * rp.speed;
      rp.fade = 1 - rp.r / Math.max(this.width, this.height, 1);
      if (rp.fade <= 0) ripples.splice(k, 1);
    }

    let energy = 0;
    for (let i = 0; i < n; i++) {
      let tx = 0;
      let ty = 0;
      let tg = 0;
      if (p.active) {
        const dx = bx[i] - p.x;
        const dy = by[i] - p.y;
        const d2 = dx * dx + dy * dy;
        if (d2 < r2) {
          const d = Math.sqrt(d2) || 1;
          const f = 1 - d / radius;
          const f2 = f * f;
          tg = f2 * amp;
          tx = (dx / d) * PUSH * f2 * amp;
          ty = (dy / d) * PUSH * f2 * amp;
        }
      }
      for (let k = 0; k < ripples.length; k++) {
        const rp = ripples[k];
        const dx = bx[i] - rp.x;
        const dy = by[i] - rp.y;
        const d = Math.sqrt(dx * dx + dy * dy) || 1;
        const band = Math.abs(d - rp.r);
        if (band < 36) {
          const f = (1 - band / 36) * rp.fade * rp.power;
          if (f > tg) tg = f;
          tx += (dx / d) * 5 * f;
          ty += (dy / d) * 5 * f;
        }
      }
      vx[i] = (vx[i] + (tx - ox[i]) * STIFFNESS) * DAMPING;
      vy[i] = (vy[i] + (ty - oy[i]) * STIFFNESS) * DAMPING;
      ox[i] += vx[i];
      oy[i] += vy[i];
      const dg = tg - glow[i];
      glow[i] += dg * (dg > 0 ? 0.35 : 0.08);
      energy += Math.abs(vx[i]) + Math.abs(vy[i]) + Math.abs(dg);
    }
    this.draw();

    const fresh = now - p.movedAt < 120;
    if (energy > 0.05 || ripples.length || fresh || (this.dragging && p.active)) this.schedule();
    else this.running = false;
  }

  schedule() {
    if (!this.canvas || document.hidden) {
      this.running = false;
      return;
    }
    this.running = true;
    if (!this.frame) this.frame = requestAnimationFrame(this.step);
  }

  wake() {
    if (!this.running) this.schedule();
  }

  stop() {
    cancelAnimationFrame(this.frame);
    this.frame = 0;
    this.running = false;
  }

  local(x, y) {
    if (this.fixed) return [x, y];
    if (!this.rect) this.rect = this.canvas.getBoundingClientRect();
    return [x - this.rect.left, y - this.rect.top];
  }

  addRipple(x, y, power, speed, t0) {
    this.ripples.push({ x, y, t0, speed, power, r: 0, fade: 1 });
    if (this.ripples.length > 8) this.ripples.shift();
  }

  pointer(cx, cy) {
    if (!this.canvas) return;
    const [x, y] = this.local(cx, cy);
    const p = this.pointerState;
    p.x = x;
    p.y = y;
    p.active = true;
    p.movedAt = performance.now();
    this.wake();
  }

  leave() {
    if (!this.canvas) return;
    this.pointerState.active = false;
    this.wake();
  }

  ripple(cx, cy, power = 0.8) {
    if (!this.canvas) return;
    const [x, y] = this.local(cx, cy);
    this.addRipple(x, y, power, 0.55, performance.now());
    this.wake();
  }

  destroy() {
    this.host.classList.remove('field-host');
    if (!this.canvas) return;
    this.stop();
    this.ro.disconnect();
    document.removeEventListener('visibilitychange', this.onVisibility);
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
