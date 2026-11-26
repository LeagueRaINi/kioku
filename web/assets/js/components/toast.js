// Toast notifications in a manual popover so they sit above modal dialogs.
import { h } from '../dom.js';
import { icon } from '../icons.js';
import { errorMessage } from '../api.js';

let region = null;

function ensureRegion() {
  if (region?.isConnected) return region;
  region = h('div', { class: 'toasts', popover: 'manual', role: 'region', 'aria-label': 'Notifications' });
  region.append(h('ol', { class: 'toasts__list', 'aria-live': 'polite', 'aria-relevant': 'additions' }));
  document.body.append(region);
  return region;
}

/** Bring the toast layer to the top of the top-layer stack (above any open dialog). */
function raise(r) {
  try {
    if (r.matches(':popover-open')) r.hidePopover();
    r.showPopover();
  } catch {
    /* popover unsupported: region still renders as fixed element */
  }
}

const TONE_ICON = { success: 'check-circle', danger: 'alert', info: 'info', warning: 'alert' };

/**
 * toast(message, {tone: 'info'|'success'|'danger'|'warning', duration, action: {label, onClick}})
 */
export function toast(message, { tone = 'info', duration = 4500, action } = {}) {
  const r = ensureRegion();
  const list = r.firstElementChild;
  let timer = 0;
  const close = () => {
    clearTimeout(timer);
    item.classList.add('is-leaving');
    setTimeout(() => {
      item.remove();
      if (!list.childElementCount) {
        try {
          r.hidePopover();
        } catch {
          /* ignore */
        }
      }
    }, 180);
  };
  const item = h(
    'li',
    { class: `toast toast--${tone}`, role: tone === 'danger' ? 'alert' : 'status' },
    h('span', { class: 'toast__icon' }, icon(TONE_ICON[tone] ?? 'info')),
    h('span', { class: 'toast__msg' }, message),
    action
      ? h(
          'button',
          {
            type: 'button',
            class: 'toast__action',
            onClick: () => {
              close();
              action.onClick();
            },
          },
          action.label,
        )
      : null,
    h('button', { type: 'button', class: 'toast__close', 'aria-label': 'Dismiss', onClick: close }, icon('x', { size: 14 })),
  );
  list.append(item);
  while (list.childElementCount > 5) list.firstElementChild.remove();
  raise(r);
  const start = () => {
    if (duration > 0) timer = setTimeout(close, duration);
  };
  item.addEventListener('pointerenter', () => clearTimeout(timer));
  item.addEventListener('pointerleave', start);
  start();
  return close;
}

toast.success = (message, opts) => toast(message, { tone: 'success', ...opts });
toast.info = (message, opts) => toast(message, { tone: 'info', ...opts });
toast.error = (errOrMessage, opts) => toast(typeof errOrMessage === 'string' ? errOrMessage : errorMessage(errOrMessage), { tone: 'danger', duration: 7000, ...opts });
