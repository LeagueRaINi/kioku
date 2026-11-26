// Action menus on the Popover API. One shared popover element serves every menu (cheap for
// virtualized lists). Full keyboard support: arrows, Home/End, Enter/Space, Esc, Tab.
import { h } from '../dom.js';
import { icon } from '../icons.js';

let menuEl = null;
let anchorEl = null;
let lastClose = { anchor: null, at: 0 };

function ensureMenu() {
  if (menuEl?.isConnected) return menuEl;
  menuEl = h('div', { class: 'menu', popover: 'auto', role: 'menu', tabindex: '-1', 'data-glide': true });
  // `beforetoggle` fires synchronously, so a following showMenu() never sees stale state.
  menuEl.addEventListener('beforetoggle', (e) => {
    if (e.newState === 'closed') {
      const a = anchorEl;
      anchorEl = null;
      lastClose = { anchor: a, at: performance.now() };
      if (a) {
        a.setAttribute('aria-expanded', 'false');
        if (menuEl.contains(document.activeElement) || document.activeElement === document.body) a.focus?.({ preventScroll: true });
      }
    }
  });
  menuEl.addEventListener('keydown', onKey);
  document.body.append(menuEl);
  return menuEl;
}

function items() {
  return [...menuEl.querySelectorAll('.menu__item:not([disabled])')];
}

function onKey(e) {
  const list = items();
  if (!list.length) return;
  const idx = list.indexOf(document.activeElement);
  let next = -1;
  if (e.key === 'ArrowDown') next = (idx + 1) % list.length;
  else if (e.key === 'ArrowUp') next = (idx - 1 + list.length) % list.length;
  else if (e.key === 'Home') next = 0;
  else if (e.key === 'End') next = list.length - 1;
  else if (e.key === 'Tab') {
    e.preventDefault();
    closeMenu();
    return;
  } else if (e.key.length === 1 && /\S/.test(e.key)) {
    const ch = e.key.toLowerCase();
    const start = idx + 1;
    for (let i = 0; i < list.length; i++) {
      const cand = list[(start + i) % list.length];
      if (cand.textContent.trim().toLowerCase().startsWith(ch)) {
        next = list.indexOf(cand);
        break;
      }
    }
  }
  if (next >= 0) {
    e.preventDefault();
    list[next].focus();
  }
}

export function closeMenu() {
  if (menuEl?.matches(':popover-open')) menuEl.hidePopover();
}

function position(anchor, point) {
  const m = menuEl;
  m.style.left = '0px';
  m.style.top = '0px';
  const mw = m.offsetWidth;
  const mh = m.offsetHeight;
  const vw = document.documentElement.clientWidth;
  const vh = document.documentElement.clientHeight;
  let x;
  let y;
  if (point) {
    x = point.x;
    y = point.y;
  } else {
    const r = anchor.getBoundingClientRect();
    x = r.right - mw;
    y = r.bottom + 6;
    if (x < 8) x = r.left;
    if (y + mh > vh - 8 && r.top - mh - 6 > 8) y = r.top - mh - 6;
  }
  x = Math.max(8, Math.min(x, vw - mw - 8));
  y = Math.max(8, Math.min(y, vh - mh - 8));
  m.style.left = `${Math.round(x)}px`;
  m.style.top = `${Math.round(y)}px`;
}

/**
 * Show a menu.
 * items: [{label, icon, onSelect, danger, disabled, hint}] | {separator: true} | {heading: 'text'}
 * opts: {anchor: Element, point: {x, y}} — anchor gets aria-expanded and focus back on close.
 */
export function showMenu(entries, { anchor = null, point = null } = {}) {
  const m = ensureMenu();
  // The pointerdown on the trigger light-dismissed this very menu: treat the click as "close".
  if (anchor && lastClose.anchor === anchor && performance.now() - lastClose.at < 250) return;
  if (anchor && anchorEl === anchor && m.matches(':popover-open')) {
    closeMenu();
    return;
  }
  if (m.matches(':popover-open')) m.hidePopover();
  const nodes = [];
  for (const it of entries) {
    if (!it) continue;
    if (it.separator) {
      nodes.push(h('div', { class: 'menu__sep', role: 'separator' }));
      continue;
    }
    if (it.heading) {
      nodes.push(h('div', { class: 'menu__heading', role: 'presentation' }, it.heading));
      continue;
    }
    nodes.push(
      h(
        'button',
        {
          type: 'button',
          role: 'menuitem',
          'data-glide-item': true,
          class: ['menu__item', it.danger && 'menu__item--danger'],
          disabled: !!it.disabled,
          tabindex: '-1',
          onClick: () => {
            closeMenu();
            it.onSelect?.();
          },
        },
        h('span', { class: 'menu__icon' }, it.icon ? icon(it.icon, { size: 16 }) : null),
        h('span', { class: 'menu__label' }, it.label),
        it.hint ? h('span', { class: 'menu__hint' }, it.hint) : null,
      ),
    );
  }
  m.replaceChildren(...nodes);
  anchorEl = anchor;
  if (anchor) {
    anchor.setAttribute('aria-expanded', 'true');
    if (!m.id) m.id = 'app-menu';
    anchor.setAttribute('aria-controls', m.id);
  }
  m.showPopover();
  position(anchor, point);
  const first = items()[0];
  first?.focus({ preventScroll: true });
}

/** A trigger button that opens `getItems()` as a menu. */
export function menuButton({ label = 'More actions', icon: iconName = 'more', getItems, className = '', variant = 'ghost', size = 'md', text: textLabel }) {
  const btn = h(
    'button',
    {
      type: 'button',
      class: ['btn', `btn--${variant}`, !textLabel && 'btn--icon', size === 'sm' && 'btn--sm', className],
      'aria-haspopup': 'menu',
      'aria-expanded': 'false',
      'aria-label': textLabel ? undefined : label,
      title: textLabel ? undefined : label,
    },
    icon(iconName, { size: size === 'sm' ? 14 : 16 }),
    textLabel ? h('span', { class: 'btn__label' }, textLabel) : null,
  );
  btn.addEventListener('click', (e) => {
    e.stopPropagation();
    openFromButton(btn, getItems);
  });
  return btn;
}

/** Open a menu from a trigger (clicking the same trigger again closes it). */
export function openFromButton(btn, getItems) {
  showMenu(getItems(), { anchor: btn });
}
