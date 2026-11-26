// Shared layout pieces for standalone pages (login, register, public share).
import { h } from '../dom.js';
import { icon } from '../icons.js';
import { store } from '../state.js';
import { effectiveTheme, toggleTheme, onThemeChange } from '../theme.js';
import { logoMark } from '../components/shell.js';
import { input } from '../components/ui.js';

/** Theme toggle button; returns {el, dispose}. */
export function themeToggle() {
  const btn = h('button', { type: 'button', class: 'btn btn--ghost btn--icon' });
  btn.addEventListener('click', () => toggleTheme(btn));
  const update = () => {
    const dark = effectiveTheme() === 'dark';
    btn.replaceChildren(icon(dark ? 'sun' : 'moon'));
    btn.setAttribute('aria-label', dark ? 'Switch to light theme' : 'Switch to dark theme');
    btn.title = btn.getAttribute('aria-label');
  };
  update();
  const dispose = onThemeChange(update);
  return { el: btn, dispose };
}

/** Top bar for standalone pages: brand + theme toggle. */
export function standaloneBar({ href = '/', extra = null } = {}) {
  const toggle = themeToggle();
  const el = h(
    'header',
    { class: 'standalone__bar' },
    h('a', { class: 'brand', href }, logoMark(), h('span', { class: 'brand__name' }, store.config?.site_name || 'Kioku')),
    h('div', { class: 'cluster' }, extra, toggle.el),
  );
  return { el, dispose: toggle.dispose };
}

/** Password input with a show/hide toggle. Returns {wrap, input}. */
export function passwordField(props = {}) {
  const inp = input({ type: 'password', ...props });
  const btn = h('button', { type: 'button', class: 'btn btn--ghost btn--icon btn--sm input-affix', 'aria-label': 'Show password', 'aria-pressed': 'false' }, icon('eye', { size: 16 }));
  btn.addEventListener('click', () => {
    const show = inp.type === 'password';
    inp.type = show ? 'text' : 'password';
    btn.setAttribute('aria-pressed', String(show));
    btn.setAttribute('aria-label', show ? 'Hide password' : 'Show password');
    btn.replaceChildren(icon(show ? 'eye-off' : 'eye', { size: 16 }));
    inp.focus();
  });
  return { wrap: h('div', { class: 'input-with-affix' }, inp, btn), input: inp };
}

/** Labeled wrapper for a custom control (e.g. passwordField().wrap). */
export function labeled(label, control, controlInput, hint) {
  const id = `f-${Math.random().toString(36).slice(2, 9)}`;
  controlInput.id = id;
  let hintEl = null;
  if (hint) {
    hintEl = h('p', { class: 'field__hint', id: `${id}-hint` }, hint);
    controlInput.setAttribute('aria-describedby', hintEl.id);
  }
  return h('div', { class: 'field' }, h('label', { class: 'field__label', for: id }, label), control, hintEl);
}
