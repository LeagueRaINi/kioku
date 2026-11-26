// Shared UI building blocks. All text goes through textContent.
import { h, text, copyText } from '../dom.js';
import { icon } from '../icons.js';
import { formatBytes, formatPercent } from '../format.js';
import { errorMessage } from '../api.js';
import { store } from '../state.js';
import { toast } from './toast.js';

/**
 * button({label, icon, variant: 'primary'|'secondary'|'ghost'|'danger', size: 'sm'|'md', onClick, type, title, disabled, className, attrs, magnetic})
 * `magnetic` is reserved for the primary action of the standalone pages (see effects.js).
 */
export function button({ label = '', icon: iconName, variant = 'secondary', size = 'md', onClick, type = 'button', title, disabled, className = '', attrs = {}, iconOnly = false, magnetic } = {}) {
  const btn = h(
    'button',
    {
      type,
      class: ['btn', `btn--${variant}`, size === 'sm' && 'btn--sm', iconOnly && 'btn--icon', className],
      title: title ?? (iconOnly ? label : undefined),
      'aria-label': iconOnly ? label : undefined,
      disabled: !!disabled,
      'data-magnetic': magnetic ? true : undefined,
      onClick,
      ...attrs,
    },
    iconName ? icon(iconName, { size: size === 'sm' ? 14 : 16 }) : null,
    !iconOnly && label ? h('span', { class: 'btn__label' }, label) : null,
  );
  return btn;
}

export function iconButton(iconName, label, onClick, { variant = 'ghost', size = 'md', className = '', attrs = {}, magnetic = false } = {}) {
  return button({ label, icon: iconName, variant, size, onClick, className, attrs, iconOnly: true, magnetic });
}

/** Link styled as a button (for downloads / navigation). */
export function linkButton({ label, href, icon: iconName, variant = 'secondary', size = 'md', download = false, className = '', magnetic = false }) {
  return h(
    'a',
    { class: ['btn', `btn--${variant}`, size === 'sm' && 'btn--sm', className], href, download: download ? '' : undefined, 'data-magnetic': magnetic ? true : undefined },
    iconName ? icon(iconName, { size: size === 'sm' ? 14 : 16 }) : null,
    h('span', { class: 'btn__label' }, label),
  );
}

/** Mark a button as busy (spinner + disabled) while a promise runs. */
export async function withBusy(btn, fn) {
  btn.disabled = true;
  btn.classList.add('is-busy');
  btn.setAttribute('aria-busy', 'true');
  try {
    return await fn();
  } finally {
    btn.disabled = false;
    btn.classList.remove('is-busy');
    btn.removeAttribute('aria-busy');
  }
}

const TONES = { neutral: 'neutral', accent: 'accent', success: 'accent', info: 'neutral', warning: 'warning', danger: 'danger' };

/** Outline tag. tone: 'neutral' | 'accent' | 'warning' | 'danger' ('success' → accent, 'info' → neutral). */
export function badge(label, tone = 'neutral', iconName) {
  return h('span', { class: `badge badge--${TONES[tone] ?? 'neutral'}` }, iconName ? icon(iconName, { size: 12 }) : null, label);
}

const STATUS_LABEL = { verifying: 'Verifying', verified: 'Verified', corrupt: 'Corrupt' };

/** File integrity status: a 6px dot + text (verifying = animated dots). `fresh` plays the state-change cue. */
export function statusBadge(status, fresh = false) {
  const dot = h('span', { class: 'status__dot', 'aria-hidden': 'true' });
  if (status === 'verifying') dot.append(h('span', { class: 'status__wave' }), h('span', { class: 'status__wave' }), h('span', { class: 'status__wave' }));
  return h('span', { class: ['status', `status--${status}`, fresh && 'is-fresh'], title: statusTitle(status), dataset: { status } }, dot, STATUS_LABEL[status] ?? status);
}

/**
 * Swap a status element for a new one when the status changed; returns the current element.
 * Pass `animate` only when the same item changed state (not when a recycled row is rebound).
 */
export function updateStatusBadge(el, status, animate = false) {
  if (el.dataset.status === status) return el;
  const next = statusBadge(status, animate);
  el.replaceWith(next);
  return next;
}

export function statusTitle(status) {
  if (status === 'verifying') return 'The server is re-reading the stored file to confirm its integrity';
  if (status === 'verified') return 'Stored bytes match the uploaded content (BLAKE3 + SHA-256)';
  if (status === 'corrupt') return 'Stored bytes no longer match the uploaded content';
  return '';
}

export function spinner(size = 18) {
  return h('span', { class: 'spinner', style: { '--size': `${size}px` }, role: 'status', 'aria-label': 'Loading' });
}

export function emptyState({ icon: iconName = 'inbox', title, text: body, actions = [], tone = '' }) {
  return h(
    'div',
    { class: ['empty-state', tone && `empty-state--${tone}`] },
    h('div', { class: 'empty-state__icon' }, icon(iconName, { size: 20 })),
    h('h3', { class: 'empty-state__title' }, title),
    body ? h('p', { class: 'empty-state__text' }, body) : null,
    actions.length ? h('div', { class: 'empty-state__actions' }, actions) : null,
  );
}

export function errorState(err, onRetry) {
  return emptyState({
    icon: 'alert',
    tone: 'danger',
    title: 'Could not load',
    text: errorMessage(err),
    actions: onRetry ? [button({ label: 'Try again', icon: 'refresh', onClick: onRetry })] : [],
  });
}

/** Skeleton placeholder rows for lists/tables. */
export function skeletonRows(count = 8) {
  return h(
    'div',
    { class: 'skeleton-list', 'aria-hidden': 'true' },
    Array.from({ length: count }, (_, i) =>
      h('div', { class: 'skeleton-row', style: { '--delay': `${i * 60}ms` } }, h('span', { class: 'skeleton skeleton--icon' }), h('span', { class: 'skeleton skeleton--text', style: { '--w': `${40 + ((i * 37) % 45)}%` } }), h('span', { class: 'skeleton skeleton--short' })),
    ),
  );
}

export function skeletonCards(count = 4) {
  return h('div', { class: 'card-grid', 'aria-hidden': 'true' }, Array.from({ length: count }, () => h('div', { class: 'card skeleton-card' }, h('span', { class: 'skeleton skeleton--short' }), h('span', { class: 'skeleton skeleton--big' }))));
}

/** Labeled form field. `control` is an input/select/textarea element. */
export function field({ label, control, hint, id }) {
  const controlId = id || control.id || `f-${Math.random().toString(36).slice(2, 9)}`;
  control.id = controlId;
  let hintEl = null;
  if (hint) {
    hintEl = h('p', { class: 'field__hint', id: `${controlId}-hint` }, hint);
    control.setAttribute('aria-describedby', hintEl.id);
  }
  return h('div', { class: 'field' }, h('label', { class: 'field__label', for: controlId }, label), control, hintEl);
}

export function input(props = {}) {
  return h('input', { class: 'input', type: 'text', ...props });
}

export function select(options, { value, ...props } = {}) {
  const el = h(
    'select',
    { class: 'input select', ...props },
    options.map((o) => h('option', { value: o.value }, o.label)),
  );
  if (value !== undefined) el.value = value;
  return el;
}

/** Toggle switch built on a checkbox with role="switch". */
export function switchControl({ label, description, checked = false, onChange, name, disabled }) {
  const cb = h('input', { type: 'checkbox', role: 'switch', class: 'switch__input', checked, name, disabled: !!disabled, onChange: (e) => onChange?.(e.target.checked) });
  return h(
    'label',
    { class: 'switch' },
    h('span', { class: 'switch__text' }, h('span', { class: 'switch__label' }, label), description ? h('span', { class: 'switch__desc' }, description) : null),
    cb,
    h('span', { class: 'switch__track', 'aria-hidden': 'true' }, h('span', { class: 'switch__thumb' })),
  );
}

/** Segmented control (radio group). options: [{value, label, icon}] */
export function segmented({ options, value, onChange, label, iconOnly = false }) {
  const group = h('div', { class: 'segmented', role: 'radiogroup', 'aria-label': label, 'data-glide': true });
  const buttons = options.map((o) =>
    h(
      'button',
      {
        type: 'button',
        role: 'radio',
        class: 'segmented__item',
        'data-glide-item': true,
        'aria-checked': String(o.value === value),
        tabindex: o.value === value ? '0' : '-1',
        title: iconOnly ? o.label : undefined,
        'aria-label': iconOnly ? o.label : undefined,
        dataset: { value: o.value },
        onClick: () => choose(o.value, true),
      },
      o.icon ? icon(o.icon, { size: 16 }) : null,
      iconOnly ? null : h('span', null, o.label),
    ),
  );
  function choose(v, fire) {
    for (const b of buttons) {
      const on = b.dataset.value === String(v);
      b.setAttribute('aria-checked', String(on));
      b.tabIndex = on ? 0 : -1;
    }
    if (fire) onChange?.(v);
  }
  group.addEventListener('keydown', (e) => {
    const idx = buttons.indexOf(document.activeElement);
    if (idx < 0) return;
    let next = -1;
    if (e.key === 'ArrowRight' || e.key === 'ArrowDown') next = (idx + 1) % buttons.length;
    if (e.key === 'ArrowLeft' || e.key === 'ArrowUp') next = (idx - 1 + buttons.length) % buttons.length;
    if (next >= 0) {
      e.preventDefault();
      buttons[next].focus();
      choose(options[next].value, true);
    }
  });
  group.append(...buttons);
  group.setValue = (v) => choose(v, false);
  return group;
}

/** Tabs (role=tablist). items: [{value, label, count?}] */
export function tabs({ items, value, onChange, label = 'Tabs' }) {
  const list = h('div', { class: 'tabs', role: 'tablist', 'aria-label': label, 'data-glide': true });
  const btns = items.map((it) =>
    h(
      'button',
      { type: 'button', role: 'tab', class: 'tabs__tab', 'data-glide-item': true, 'aria-selected': String(it.value === value), tabindex: it.value === value ? '0' : '-1', dataset: { value: it.value }, onClick: () => select(it.value, true) },
      h('span', null, it.label),
      it.count !== undefined && it.count !== null ? h('span', { class: 'tabs__count' }, String(it.count)) : null,
    ),
  );
  function select(v, fire) {
    for (const b of btns) {
      const on = b.dataset.value === String(v);
      b.setAttribute('aria-selected', String(on));
      b.tabIndex = on ? 0 : -1;
    }
    if (fire) onChange?.(v);
  }
  list.addEventListener('keydown', (e) => {
    const idx = btns.indexOf(document.activeElement);
    if (idx < 0) return;
    let next = -1;
    if (e.key === 'ArrowRight') next = (idx + 1) % btns.length;
    if (e.key === 'ArrowLeft') next = (idx - 1 + btns.length) % btns.length;
    if (e.key === 'Home') next = 0;
    if (e.key === 'End') next = btns.length - 1;
    if (next >= 0) {
      e.preventDefault();
      btns[next].focus();
      select(items[next].value, true);
    }
  });
  list.append(...btns);
  list.setValue = (v) => select(v, false);
  list.setCount = (v, count) => {
    const b = btns.find((x) => x.dataset.value === String(v));
    const c = b?.querySelector('.tabs__count');
    if (c) text(c, count);
  };
  return list;
}

/** Copy-to-clipboard button; its icon morphs into a drawn check for a second after copying. */
export function copyButton(value, { label = 'Copy', size = 'sm', variant = 'ghost', withLabel = false, icon: iconName = 'copy' } = {}) {
  const btn = button({ label, icon: iconName, size, variant, iconOnly: !withLabel });
  const iconSize = size === 'sm' ? 14 : 16;
  let timer = 0;
  btn.addEventListener('click', async () => {
    const ok = await copyText(typeof value === 'function' ? value() : value);
    if (ok) {
      clearTimeout(timer);
      btn.classList.add('is-copied');
      btn.querySelector('svg').replaceWith(icon('check', { size: iconSize, className: 'is-drawn' }));
      timer = setTimeout(() => {
        btn.classList.remove('is-copied');
        btn.querySelector('svg').replaceWith(icon(iconName, { size: iconSize }));
      }, 1100);
      toast('Copied to clipboard', { tone: 'success', duration: 1800 });
    } else {
      toast('Copy failed — select the text and copy manually', { tone: 'danger' });
    }
  });
  return btn;
}

/** 2px progress line; returns the element, update with setProgress(el, fraction, tone, active). */
export function progressBar(fraction = 0, { label, indeterminate = false, tone = '' } = {}) {
  const fill = h('span', { class: 'progress__fill' });
  const el = h('div', { class: ['progress', tone && `progress--${tone}`, indeterminate && 'progress--indeterminate'], role: 'progressbar', 'aria-label': label, 'aria-valuemin': '0', 'aria-valuemax': '100' }, fill);
  setProgress(el, fraction);
  return el;
}

/** tone: '' | 'danger' | 'warning' | 'muted'; `active` adds the moving sheen. */
export function setProgress(el, fraction, tone, active) {
  const f = Math.max(0, Math.min(1, Number.isFinite(fraction) ? fraction : 0));
  el.style.setProperty('--value', f.toFixed(4));
  const pct = String(Math.round(f * 100));
  if (el.getAttribute('aria-valuenow') !== pct) el.setAttribute('aria-valuenow', pct);
  if (tone !== undefined) {
    el.classList.remove('progress--danger', 'progress--warning', 'progress--muted');
    if (tone) el.classList.add(`progress--${tone}`);
  }
  if (active !== undefined) el.classList.toggle('is-active', !!active);
}

/** Storage usage meter (2px line) bound to store.usage; call .update() after store changes. */
export function usageMeter() {
  const bar = progressBar(0, { label: 'Storage used' });
  const label = h('span', { class: 'usage__label' });
  const pct = h('span', { class: 'usage__pct' });
  const el = h('div', { class: 'usage' }, h('div', { class: 'usage__head' }, h('span', { class: 'usage__title' }, icon('hard-drive', { size: 14 }), 'Storage'), pct), bar, label);
  el.update = () => {
    const u = store.usage;
    if (!u) {
      text(label, '—');
      text(pct, '');
      setProgress(bar, 0);
      return;
    }
    if (!u.quota_bytes) {
      text(label, `${formatBytes(u.used_bytes)} used · unlimited`);
      text(pct, '');
      setProgress(bar, 0.02, 'muted');
    } else {
      const f = u.used_bytes / u.quota_bytes;
      text(label, `${formatBytes(u.used_bytes)} of ${formatBytes(u.quota_bytes)}`);
      text(pct, formatPercent(f));
      setProgress(bar, f, f >= 0.95 ? 'danger' : f >= 0.8 ? 'warning' : '');
    }
  };
  el.update();
  return el;
}

export function pageHeader({ title, subtitle, actions = [], leading }) {
  return h(
    'header',
    { class: 'page-header' },
    h('div', { class: 'page-header__titles' }, leading ?? null, h('h1', { class: 'page-title' }, title), subtitle ? h('p', { class: 'page-subtitle' }, subtitle) : null),
    actions.length ? h('div', { class: 'page-header__actions' }, actions) : null,
  );
}

export function setTitle(title) {
  const site = store.config?.site_name || 'Kioku';
  document.title = title ? `${title} · ${site}` : site;
}

/** Inline form error area (role=alert). Use showError(el, msgOrNull). */
export function formError() {
  return h('p', { class: 'form-error', role: 'alert', hidden: true });
}

export function showError(el, message) {
  if (!message) {
    el.hidden = true;
    el.textContent = '';
    return;
  }
  el.replaceChildren(icon('alert', { size: 14 }), h('span', null, message));
  el.hidden = false;
}

/** Key/value description list. rows: [[label, valueNode|string]] */
export function detailList(rows) {
  return h(
    'dl',
    { class: 'details' },
    rows.filter(Boolean).map(([k, v]) => h('div', { class: 'details__row' }, h('dt', null, k), h('dd', null, v))),
  );
}

/** Monospace hash with copy button. */
export function hashValue(hash, label = 'Copy hash') {
  if (!hash) return h('span', { class: 'muted' }, 'Pending verification');
  return h('span', { class: 'hash' }, h('code', { class: 'hash__text' }, hash), copyButton(hash, { label }));
}
