// Create a share link for a file or folder.
import { h } from '../dom.js';
import { icon } from '../icons.js';
import { post } from '../api.js';
import { formatDateTime, pluralize } from '../format.js';
import { store } from '../state.js';
import { openDialog } from './dialog.js';
import { field, input, segmented, copyButton, detailList, badge, button } from './ui.js';
import { toast } from './toast.js';
import { canNativeShare, nativeShare } from '../pwa.js';

const DAY_MS = 86400000;
const PRESETS = [
  { value: '1', label: '1 day', days: 1 },
  { value: '7', label: '7 days', days: 7 },
  { value: '30', label: '30 days', days: 30 },
  { value: 'never', label: 'Never' },
  { value: 'custom', label: 'Custom' },
];

function isoDate(d) {
  const pad = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

/** openShareDialog({kind: 'file'|'folder', id, name}) → Promise<Share|null> */
export async function openShareDialog({ kind, id, name }) {
  if (store.config && store.config.public_shares_enabled === false) {
    openDialog({
      title: 'Sharing is disabled',
      size: 'sm',
      content: h('p', { class: 'muted' }, 'Public share links have been turned off by the administrator.'),
      actions: [{ label: 'OK', submit: true }],
    });
    return null;
  }

  // Server limit on a share's lifetime (0 = none): with one, "Never" and longer presets are not offered.
  const maxDays = store.config?.max_share_days || 0;
  const presets = maxDays ? PRESETS.filter((p) => (p.days ? p.days <= maxDays : p.value === 'custom')) : PRESETS;
  let expiry = presets.some((p) => p.value === '7') ? '7' : presets.findLast((p) => p.days).value;
  const dateInput = input({
    type: 'date',
    min: isoDate(new Date(Date.now() + DAY_MS)),
    max: maxDays ? isoDate(new Date(Date.now() + maxDays * DAY_MS)) : undefined,
    value: isoDate(new Date(Date.now() + Math.min(14, maxDays || 14) * DAY_MS)),
    'aria-label': 'Expiry date',
  });
  const dateWrap = h('div', { class: 'share-form__date', hidden: true }, dateInput);
  const passwordInput = input({ type: 'password', autocomplete: 'new-password', placeholder: 'No password', maxlength: '256' });
  const reveal = h(
    'button',
    {
      type: 'button',
      class: 'btn btn--ghost btn--icon btn--sm input-affix',
      'aria-label': 'Show password',
      'aria-pressed': 'false',
      onClick: () => {
        const show = passwordInput.type === 'password';
        passwordInput.type = show ? 'text' : 'password';
        reveal.setAttribute('aria-pressed', String(show));
        reveal.replaceChildren(icon(show ? 'eye-off' : 'eye', { size: 16 }));
      },
    },
    icon('eye', { size: 16 }),
  );
  const maxInput = input({ type: 'number', min: '1', step: '1', inputmode: 'numeric', placeholder: 'Unlimited' });

  const expirySeg = segmented({
    options: presets,
    value: expiry,
    label: 'Link expiry',
    onChange: (v) => {
      expiry = v;
      dateWrap.hidden = v !== 'custom';
      if (v === 'custom') dateInput.focus();
    },
  });

  const content = h(
    'div',
    { class: 'share-form' },
    h('div', { class: 'share-form__target' }, icon(kind === 'folder' ? 'folder' : 'file'), h('span', { class: 'truncate' }, name), badge(kind === 'folder' ? 'Folder' : 'File', 'neutral')),
    h('div', { class: 'field' }, h('span', { class: 'field__label', id: 'share-exp-label' }, 'Expires'), expirySeg, dateWrap, maxDays ? h('p', { class: 'field__hint' }, `Links on this server last at most ${pluralize(maxDays, 'day')}.`) : null),
    (() => {
      const f = field({ label: 'Password (optional)', control: passwordInput, hint: 'Visitors must enter it before they can see or download anything.' });
      const wrap = h('div', { class: 'input-with-affix' });
      passwordInput.before(wrap);
      wrap.append(passwordInput, reveal);
      return f;
    })(),
    kind === 'file' ? field({ label: 'Download limit (optional)', control: maxInput, hint: 'The link stops working after this many downloads.' }) : null,
  );
  expirySeg.setAttribute('aria-labelledby', 'share-exp-label');

  const { closed } = openDialog({
    title: kind === 'folder' ? 'Share folder' : 'Share file',
    description: 'Anyone with the link can access it — no account needed.',
    content,
    actions: [
      { label: 'Cancel', variant: 'ghost', value: null },
      {
        label: 'Create link',
        icon: 'link',
        submit: true,
        onClick: async () => {
          const body = kind === 'folder' ? { folder_id: id } : { file_id: id };
          if (passwordInput.value) body.password = passwordInput.value;
          // null = no expiry, or exactly the server's limit when there is one (immune to client clock skew).
          if (expiry === 'never' || Number(expiry) === maxDays) body.expires_at = null;
          else if (expiry === 'custom') {
            if (!dateInput.value) throw new Error('Choose an expiry date.');
            if (maxDays && dateInput.value > dateInput.max) throw new Error(`The expiry date can be at most ${pluralize(maxDays, 'day')} from now.`);
            const [y, m, d] = dateInput.value.split('-').map(Number);
            const end = new Date(y, m - 1, d, 23, 59, 59);
            if (end.getTime() <= Date.now()) throw new Error('The expiry date must be in the future.');
            // The end of the limit's own date lies past the limit: let the server apply the maximum.
            body.expires_at = maxDays && end.getTime() > Date.now() + maxDays * DAY_MS ? null : Math.floor(end.getTime() / 1000);
          } else {
            body.expires_at = Math.floor(Date.now() / 1000) + Number(expiry) * 86400;
          }
          if (kind === 'file' && maxInput.value) {
            const n = Number(maxInput.value);
            if (!Number.isInteger(n) || n < 1) throw new Error('Download limit must be a whole number of at least 1.');
            body.max_downloads = n;
          }
          return post('/api/shares', body);
        },
      },
    ],
  });
  const share = await closed;
  if (!share || typeof share !== 'object') return null;
  showShareResult(share);
  return share;
}

/** Shows the created link with copy/open buttons. */
export function showShareResult(share) {
  const url = location.origin + share.url;
  const linkInput = input({ value: url, readonly: true, class: 'input mono share-link__input', 'aria-label': 'Share link' });
  linkInput.addEventListener('focus', () => linkInput.select());
  const content = h(
    'div',
    { class: 'share-result' },
    h('div', { class: 'share-result__hero' }, h('span', { class: 'share-result__icon' }, icon('check', { size: 14, className: 'is-drawn' })), h('p', null, 'Your link is ready. Copy it and send it to anyone.')),
    h(
      'div',
      { class: 'share-link' },
      linkInput,
      copyButton(url, { label: 'Copy link', withLabel: true, variant: 'primary', size: 'md' }),
      canNativeShare() ? button({ label: 'Share…', icon: 'share', onClick: () => nativeShare({ title: share.name, url }) }) : null,
    ),
    share.raw_url
      ? h(
          'div',
          { class: 'share-link share-link--direct' },
          h('span', { class: 'share-link__hint muted' }, 'Direct link — opens the file itself, handy for embedding images.'),
          copyButton(location.origin + share.raw_url, { label: 'Copy direct link', withLabel: true, icon: 'link', size: 'md' }),
        )
      : null,
    detailList([
      ['Shared item', share.name],
      ['Expires', share.expires_at ? formatDateTime(share.expires_at) : 'Never'],
      ['Password', share.has_password ? 'Required' : 'None'],
      share.kind === 'file' ? ['Download limit', share.max_downloads ? String(share.max_downloads) : 'Unlimited'] : null,
    ]),
  );
  openDialog({
    title: 'Share link created',
    content,
    actions: [
      {
        label: 'Open link',
        icon: 'external',
        variant: 'ghost',
        onClick: () => {
          window.open(url, '_blank', 'noopener');
          return false;
        },
      },
      { label: 'Done', submit: true },
    ],
  });
  toast.success('Share link created');
}
