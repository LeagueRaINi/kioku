// Modal dialogs on native <dialog>: generic, confirm and prompt.
import { h } from '../dom.js';
import { icon } from '../icons.js';
import { errorMessage } from '../api.js';
import { button, formError, showError, field, input } from './ui.js';

/**
 * openDialog({title, description, content, actions, size: 'sm'|'md'|'lg', className, closable, onClose})
 * actions: [{label, variant, icon, submit?: boolean, onClick?: async ({close, dialog}) => any}]
 *   - submit action runs on Enter (form submit).
 *   - onClick returning `false` keeps the dialog open; throwing shows the error inline.
 *   - Without onClick, the action closes the dialog with `value` (default label).
 * Returns {dialog, body, close(value), closed: Promise<value>, setError(msg)}.
 * Esc / backdrop / close button resolve with undefined.
 */
export function openDialog({ title, description, content, actions = [], size = 'md', className = '', closable = true, onClose } = {}) {
  let resolveClosed;
  const closed = new Promise((r) => {
    resolveClosed = r;
  });
  let result;
  let busy = false;
  const errorEl = formError();
  const body = h('div', { class: 'dialog__body' }, content ?? null);
  const titleId = `dlg-${Math.random().toString(36).slice(2, 9)}`;
  const footer = actions.length ? h('div', { class: 'dialog__actions' }) : null;
  const form = h(
    'form',
    { class: 'dialog__form', method: 'dialog', novalidate: true },
    h(
      'header',
      { class: 'dialog__header' },
      h('div', { class: 'dialog__titles' }, h('h2', { class: 'dialog__title', id: titleId }, title), description ? h('p', { class: 'dialog__desc' }, description) : null),
      closable ? h('button', { type: 'button', class: 'btn btn--ghost btn--icon dialog__close', 'aria-label': 'Close', onClick: () => !busy && close(undefined) }, icon('x')) : null,
    ),
    body,
    errorEl,
    footer,
  );
  const dialog = h('dialog', { class: ['dialog', `dialog--${size}`, className], 'aria-labelledby': titleId }, form);

  const runAction = async (action, btn) => {
    if (busy) return;
    showError(errorEl, null);
    if (!action.onClick) {
      close('value' in action ? action.value : action.label);
      return;
    }
    busy = true;
    const buttons = footer ? [...footer.querySelectorAll('button')] : [];
    for (const b of buttons) b.disabled = true;
    btn?.classList.add('is-busy');
    try {
      const value = await action.onClick({ close, dialog, body });
      if (value !== false && dialog.open) close(value);
    } catch (err) {
      showError(errorEl, errorMessage(err));
    } finally {
      busy = false;
      for (const b of buttons) b.disabled = false;
      btn?.classList.remove('is-busy');
    }
  };

  let submitAction = null;
  let submitBtn = null;
  for (const action of actions) {
    const btn = button({ label: action.label, icon: action.icon, variant: action.variant || (action.submit ? 'primary' : 'secondary'), type: action.submit ? 'submit' : 'button' });
    if (action.submit) {
      submitAction = action;
      submitBtn = btn;
    } else {
      btn.addEventListener('click', () => runAction(action, btn));
    }
    footer.append(btn);
  }

  form.addEventListener('submit', (e) => {
    e.preventDefault();
    if (submitAction) runAction(submitAction, submitBtn);
  });

  dialog.addEventListener('cancel', (e) => {
    if (busy || !closable) e.preventDefault();
  });
  dialog.addEventListener('close', () => {
    onClose?.(result);
    resolveClosed(result);
    setTimeout(() => dialog.remove(), 220);
  });
  if (closable) {
    // Backdrop click: the primary press lands on the <dialog> element itself, outside the form box,
    // and the click that completes that same gesture does too.
    let backdropPress = false;
    dialog.addEventListener('pointerdown', (e) => {
      const r = form.getBoundingClientRect();
      backdropPress = e.button === 0 && e.target === dialog && (e.clientX < r.left || e.clientX > r.right || e.clientY < r.top || e.clientY > r.bottom);
    });
    dialog.addEventListener('click', (e) => {
      if (backdropPress && e.target === dialog && !busy) close(undefined);
      backdropPress = false;
    });
  }

  function close(value) {
    result = value;
    if (dialog.open) dialog.close();
  }

  document.body.append(dialog);
  dialog.showModal();
  const autofocus = dialog.querySelector('[autofocus]') || body.querySelector('input, select, textarea') || submitBtn;
  autofocus?.focus();

  return { dialog, body, close, closed, setError: (msg) => showError(errorEl, msg) };
}

/** Confirm dialog → Promise<boolean>. */
export async function confirmDialog({ title, message, details, confirmLabel = 'Confirm', cancelLabel = 'Cancel', danger = false, icon: iconName }) {
  const content = h(
    'div',
    { class: 'confirm' },
    iconName || danger ? h('div', { class: ['confirm__icon', danger && 'confirm__icon--danger'] }, icon(iconName || 'alert')) : null,
    h('div', { class: 'confirm__text' }, message ? h('p', null, message) : null, details ? h('p', { class: 'muted' }, details) : null),
  );
  const { closed } = openDialog({
    title,
    content,
    size: 'sm',
    actions: [
      { label: cancelLabel, variant: 'ghost', value: false },
      { label: confirmLabel, variant: danger ? 'danger' : 'primary', submit: true, onClick: () => true },
    ],
  });
  return (await closed) === true;
}

/**
 * Prompt for a single text value → Promise<string|null>.
 * onSubmit(value) may throw to show an inline error and keep the dialog open; its return value is resolved.
 */
export async function promptDialog({ title, label, value = '', placeholder = '', confirmLabel = 'Save', description, selectStem = false, maxLength = 255, onSubmit }) {
  const inp = input({ value, placeholder, maxlength: String(maxLength), autocomplete: 'off', spellcheck: 'false', required: true });
  const { closed } = openDialog({
    title,
    description,
    size: 'sm',
    content: field({ label, control: inp }),
    actions: [
      { label: 'Cancel', variant: 'ghost', onClick: ({ close }) => close(null) },
      {
        label: confirmLabel,
        submit: true,
        onClick: async () => {
          const v = inp.value.trim();
          if (!v) throw new Error(`${label} is required.`);
          if (onSubmit) {
            const r = await onSubmit(v);
            return r === undefined ? v : r;
          }
          return v;
        },
      },
    ],
  });
  requestAnimationFrame(() => {
    inp.focus();
    const dot = inp.value.lastIndexOf('.');
    if (selectStem && dot > 0) inp.setSelectionRange(0, dot);
    else inp.select();
  });
  const r = await closed;
  return r === undefined ? null : r;
}
