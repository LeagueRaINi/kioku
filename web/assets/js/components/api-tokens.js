// Account → "ShareX & upload tokens": list, create (secret shown once), .sxcu config, curl example, revoke.
import { h, mount as setChildren, text } from '../dom.js';
import { icon } from '../icons.js';
import { get, post, del, errorMessage, superseded } from '../api.js';
import { formatDate, formatRelative, pluralize } from '../format.js';
import { store } from '../state.js';
import { button, copyButton, emptyState, errorState, field, input, segmented, skeletonRows, withBusy } from './ui.js';
import { openDialog, confirmDialog } from './dialog.js';
import { pickFolder } from './folder-picker.js';
import { toast } from './toast.js';

const LINK_LABEL = { raw: 'Direct file link (media only)', page: 'Share page (custom embed)' };
const uploadUrl = () => `${location.origin}/api/sharex/upload`;

/** The ShareX custom uploader config (exact shape from the spec). */
function sxcu(secret) {
  const name = store.config?.site_name || 'Kioku';
  return {
    Version: '17.0.0',
    Name: name,
    DestinationType: 'ImageUploader, TextUploader, FileUploader',
    RequestMethod: 'POST',
    RequestURL: uploadUrl(),
    Headers: { Authorization: `Bearer ${secret}` },
    Body: 'MultipartFormData',
    FileFormName: 'file',
    URL: '{json:url}',
    DeletionURL: '{json:deletion_url}',
    ErrorMessage: '{json:error.message}',
  };
}

/** Save the .sxcu file generated in the browser (Blob + download anchor; nothing leaves the page). */
function downloadSxcu(secret) {
  const name = (store.config?.site_name || 'Kioku').replace(/[\\/:*?"<>|\u0000-\u001f]+/g, '_').trim() || 'Kioku';
  const blob = new Blob([`${JSON.stringify(sxcu(secret), null, 2)}\n`], { type: 'application/json' });
  const url = URL.createObjectURL(blob);
  const a = h('a', { href: url, download: `${name}.sxcu`, hidden: true });
  document.body.append(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

function curlExample(secret) {
  return `curl -H "Authorization: Bearer ${secret}" -F "file=@shot.png" ${uploadUrl()}`;
}

/** One-time secret display after creating a token. */
function showSecret(token, secret) {
  const secretInput = input({ value: secret, readonly: true, class: 'input mono', 'aria-label': 'Token secret' });
  secretInput.addEventListener('focus', () => secretInput.select());
  const curl = curlExample(secret);
  openDialog({
    title: `Token “${token.name}” created`,
    description: 'Copy the secret now — it is shown only once.',
    size: 'lg',
    content: h(
      'div',
      { class: 'tokens-secret' },
      h('div', { class: 'share-link' }, secretInput, copyButton(secret, { label: 'Copy secret', withLabel: true, variant: 'primary', size: 'md' })),
      h(
        'div',
        { class: 'tokens-secret__block' },
        h('h3', { class: 'card__title' }, 'ShareX'),
        h('div', { class: 'cluster' }, button({ label: 'Download ShareX config', icon: 'download', onClick: () => downloadSxcu(secret) })),
        h('p', { class: 'adm-note' }, 'Double-click the downloaded file, or in ShareX: Destinations → Custom uploader settings → Import.'),
      ),
      h(
        'div',
        { class: 'tokens-secret__block' },
        h('h3', { class: 'card__title' }, 'Command line'),
        h('div', { class: 'tokens-code' }, h('code', { class: 'tokens-code__text' }, curl), copyButton(curl, { label: 'Copy curl command' })),
      ),
    ),
    actions: [{ label: 'Done', submit: true }],
  });
}

/** "New token" dialog → resolves after the token was created (or null when canceled). */
async function newTokenDialog() {
  const nameInput = input({ maxlength: '64', autocomplete: 'off', placeholder: 'e.g. Laptop ShareX', 'aria-required': 'true' });
  let folder = null; // null = "ShareX" folder in the root (server default)
  const folderLabel = h('span', { class: 'tokens-folder__name truncate' });
  const resetBtn = button({ label: 'Use default', size: 'sm', variant: 'ghost', onClick: () => setFolder(null) });
  function setFolder(f) {
    folder = f;
    text(folderLabel, f ? f.name : 'ShareX folder (default)');
    resetBtn.hidden = !f;
  }
  setFolder(null);
  const chooseBtn = button({
    label: 'Choose…',
    icon: 'folder',
    size: 'sm',
    onClick: async () => {
      const picked = await pickFolder({ title: 'Upload target folder', confirmLabel: 'Use this folder', startId: folder?.id ?? null });
      if (!picked) return;
      // The root itself cannot be a token target: it means "use the ShareX folder" there.
      if (picked.id === null) {
        setFolder(null);
        toast.info('Uploads go to the “ShareX” folder in your root.');
      } else setFolder(picked);
    },
  });

  let linkKind = 'raw';
  const linkSeg = segmented({
    label: 'Link type',
    value: linkKind,
    options: [
      { value: 'raw', label: LINK_LABEL.raw },
      { value: 'page', label: LINK_LABEL.page },
    ],
    onChange: (v) => {
      linkKind = v;
    },
  });
  let expiryMode = 'never';
  const daysInput = input({ type: 'number', min: '1', step: '1', value: '30', inputmode: 'numeric', 'aria-label': 'Days until links expire', class: 'input tokens-days' });
  const daysWrap = h('div', { class: 'tokens-days-wrap', hidden: true }, daysInput, h('span', { class: 'muted' }, 'days'));
  const expirySeg = segmented({
    label: 'Link expiry',
    value: expiryMode,
    options: [
      { value: 'never', label: 'Never' },
      { value: 'days', label: 'After N days' },
    ],
    onChange: (v) => {
      expiryMode = v;
      daysWrap.hidden = v !== 'days';
      if (v === 'days') daysInput.focus();
    },
  });

  const content = h(
    'div',
    { class: 'stack' },
    field({ label: 'Name *', control: nameInput, hint: 'Something that tells you where the token is used (1–64 characters).' }),
    h('div', { class: 'field' }, h('span', { class: 'field__label' }, 'Target folder'), h('div', { class: 'tokens-folder' }, icon('folder', { size: 14 }), folderLabel, chooseBtn, resetBtn)),
    h('div', { class: 'field' }, h('span', { class: 'field__label' }, 'Link type'), linkSeg, h('p', { class: 'field__hint' }, 'What ShareX copies after an upload: the file itself, or its share page.')),
    h('div', { class: 'field' }, h('span', { class: 'field__label' }, 'Link expiry'), h('div', { class: 'cluster' }, expirySeg, daysWrap)),
  );

  const { closed } = openDialog({
    title: 'New upload token',
    description: 'Tokens let ShareX and scripts upload files to your account. They cannot do anything else.',
    content,
    actions: [
      { label: 'Cancel', variant: 'ghost', value: null },
      {
        label: 'Create token',
        icon: 'key',
        submit: true,
        onClick: async () => {
          const name = nameInput.value.trim();
          if (!name) throw new Error('Name is required.');
          let days = null;
          if (expiryMode === 'days') {
            days = Number(daysInput.value);
            if (!Number.isInteger(days) || days < 1) throw new Error('Link expiry must be a whole number of days (at least 1).');
          }
          return post('/api/auth/tokens', { name, folder_id: folder?.id ?? null, link_kind: linkKind, share_expiry_days: days });
        },
      },
    ],
  });
  const res = await closed;
  return res && typeof res === 'object' ? res : null;
}

/** The account card body: token table + "New token". Returns {el, dispose}. */
export function apiTokensPanel() {
  const list = h('div', { class: 'tokens-list' }, skeletonRows(2));
  const newBtn = button({ label: 'New token', icon: 'plus', onClick: () => create() });
  const el = h(
    'div',
    { class: 'stack' },
    h('div', { class: 'tokens-intro' }, h('p', { class: 'muted adm-note' }, 'Upload from ShareX, scripts or other tools with a personal token. Each upload gets a share link that is copied for you.'), newBtn),
    list,
  );
  const ctl = new AbortController();

  async function load() {
    try {
      const res = await get('/api/auth/tokens', { signal: ctl.signal });
      render(res.items);
    } catch (err) {
      if (ctl.signal.aborted || err.name === 'AbortError') return;
      setChildren(list, errorState(err, load));
    }
  }

  function render(items) {
    if (!items.length) {
      setChildren(list, emptyState({ icon: 'key', title: 'No upload tokens', text: 'Create one to connect ShareX or upload from the command line.' }));
      return;
    }
    const rows = items.map((t) => {
      const revoke = button({ label: 'Revoke', icon: 'trash', variant: 'ghost', size: 'sm' });
      revoke.addEventListener('click', async () => {
        const ok = await confirmDialog({ title: `Revoke “${t.name}”?`, message: 'Anything using this token can no longer upload. Links it already created keep working.', confirmLabel: 'Revoke token', danger: true });
        if (!ok) return;
        try {
          await withBusy(revoke, () => del(`/api/auth/tokens/${encodeURIComponent(t.id)}`));
          toast.success(`Revoked “${t.name}”`);
          load();
        } catch (err) {
          toast.error(errorMessage(err));
        }
      });
      return h(
        'tr',
        null,
        h('td', null, h('span', { class: 'tokens-name' }, icon('key', { size: 14 }), t.name)),
        h('td', null, t.folder_name ?? 'ShareX folder'),
        h('td', null, LINK_LABEL[t.link_kind] ?? t.link_kind),
        h('td', null, t.share_expiry_days ? pluralize(t.share_expiry_days, 'day') : 'Never'),
        h('td', { class: 'num' }, formatDate(t.created_at)),
        h('td', { class: 'num' }, t.last_used_at ? formatRelative(t.last_used_at) : 'Never'),
        h('td', { class: 'table__actions' }, revoke),
      );
    });
    setChildren(
      list,
      h(
        'div',
        { class: 'table-wrap' },
        h(
          'table',
          { class: 'table' },
          h('thead', null, h('tr', null, ['Name', 'Folder', 'Link', 'Link expiry', 'Created', 'Last used'].map((c) => h('th', { scope: 'col' }, c)), h('th', null, h('span', { class: 'adm-sr' }, 'Actions')))),
          h('tbody', null, rows),
        ),
      ),
    );
  }

  async function create() {
    const res = await newTokenDialog();
    if (!res) return;
    showSecret(res.token, res.secret);
    load();
  }

  load();
  return {
    el,
    dispose: () => ctl.abort(superseded('Account closed')),
  };
}
