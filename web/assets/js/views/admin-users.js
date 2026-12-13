// /admin/users — account administration: approve, enable/disable, roles, quotas, password resets, deletion.
import { h, mount as setChildren, debounce, uid } from '../dom.js';
import { get, patch, del, qs, superseded } from '../api.js';
import { store } from '../state.js';
import { formatBytes, formatDate, formatDateTime, formatRelative, formatNumber, bytesToGiB, gibToBytes } from '../format.js';
import { icon } from '../icons.js';
import { badge, button, copyButton, emptyState, errorState, field, input, pageHeader, setTitle, skeletonRows, tabs } from '../components/ui.js';
import { openDialog, confirmDialog } from '../components/dialog.js';
import { menuButton } from '../components/menu.js';
import { toast } from '../components/toast.js';

const STATUSES = ['pending', 'active', 'disabled'];
const TAB_ALL = 'all';
const PASSWORD_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz23456789!#$%&*+-=?@_';

/** Uniformly random password from crypto.getRandomValues (rejection sampling, no modulo bias). */
function randomPassword(length = 16) {
  const n = PASSWORD_ALPHABET.length;
  const limit = 256 - (256 % n);
  const out = [];
  const buf = new Uint8Array(64);
  while (out.length < length) {
    crypto.getRandomValues(buf);
    for (const b of buf) {
      if (b < limit) out.push(PASSWORD_ALPHABET[b % n]);
      if (out.length === length) break;
    }
  }
  return out.join('');
}

function roleBadge(role) {
  return role === 'admin' ? badge('Admin', 'accent', 'shield') : badge('User', 'neutral');
}

function userStatusBadge(status) {
  if (status === 'pending') return badge('Pending', 'warning', 'clock');
  if (status === 'active') return badge('Active', 'accent', 'check');
  if (status === 'disabled') return badge('Disabled', 'neutral', 'ban');
  return badge(status, 'neutral');
}

function quotaLabel(quota) {
  if (quota === null || quota === undefined) return 'Default';
  if (quota === 0) return 'Unlimited';
  return formatBytes(quota);
}

const userPath = (id) => `/api/admin/users/${encodeURIComponent(id)}`;

export function mount(root, ctx) {
  setTitle('Users');
  const initialStatus = ctx.query.get('status');
  let status = STATUSES.includes(initialStatus) ? initialStatus : '';
  let q = ctx.query.get('q') ?? '';
  let items = [];
  let controller = null;
  const rows = new Map(); // id → <tr>

  const tabBar = tabs({
    label: 'Filter by status',
    value: status || TAB_ALL,
    items: [
      { value: TAB_ALL, label: 'All', count: '' },
      { value: 'pending', label: 'Pending', count: '' },
      { value: 'active', label: 'Active', count: '' },
      { value: 'disabled', label: 'Disabled', count: '' },
    ],
    onChange: (v) => {
      status = v === TAB_ALL ? '' : v;
      syncUrl();
      load();
    },
  });

  const searchInput = input({ type: 'search', placeholder: 'Search usernames', value: q, 'aria-label': 'Search users', autocomplete: 'off', spellcheck: 'false' });
  const onSearch = debounce(() => {
    const next = searchInput.value.trim();
    if (next === q) return;
    q = next;
    syncUrl();
    load();
  }, 250);
  searchInput.addEventListener('input', onSearch);

  const content = h('div', { class: 'adm-content' }, skeletonRows(8));

  setChildren(
    root,
    h(
      'div',
      { class: 'page adm-users' },
      pageHeader({ title: 'Users', subtitle: 'Approve registrations, manage roles, quotas and access.' }),
      h('div', { class: 'toolbar' }, tabBar, h('span', { class: 'spacer' }), h('label', { class: 'search' }, icon('search'), searchInput)),
      content,
    ),
  );

  function syncUrl() {
    history.replaceState(history.state, '', location.pathname + qs({ status, q }));
  }

  async function load() {
    controller?.abort(superseded());
    const ctl = new AbortController();
    controller = ctl;
    content.classList.add('adm-busy');
    content.setAttribute('aria-busy', 'true');
    try {
      const res = await get(`/api/admin/users${qs({ q, status })}`, { signal: ctl.signal });
      items = res.items;
      render();
    } catch (err) {
      if (ctl.signal.aborted) return;
      setChildren(
        content,
        errorState(err, () => {
          setChildren(content, skeletonRows(8));
          load();
        }),
      );
    } finally {
      if (controller === ctl) {
        controller = null;
        content.classList.remove('adm-busy');
        content.removeAttribute('aria-busy');
      }
    }
  }

  function updateCount() {
    const active = status || TAB_ALL;
    for (const v of [TAB_ALL, ...STATUSES]) tabBar.setCount(v, v === active ? formatNumber(items.length) : '');
  }

  function render() {
    rows.clear();
    updateCount();
    if (!items.length) {
      const filtered = q || status;
      setChildren(
        content,
        emptyState({
          icon: filtered ? 'search' : 'users',
          title: filtered ? 'No matching users' : 'No users',
          text: q ? `No ${status ? `${status} ` : ''}users match “${q}”.` : status === 'pending' ? 'No registrations are waiting for approval.' : status ? `There are no ${status} users.` : 'Nobody has an account yet.',
        }),
      );
      return;
    }
    setChildren(
      content,
      h(
        'div',
        { class: 'table-wrap' },
        h(
          'table',
          { class: 'table' },
          h(
            'thead',
            null,
            h(
              'tr',
              null,
              h('th', { scope: 'col' }, 'Username'),
              h('th', { scope: 'col' }, 'Role'),
              h('th', { scope: 'col' }, 'Status'),
              h('th', { scope: 'col', class: 'num' }, 'Usage'),
              h('th', { scope: 'col', class: 'num' }, 'Files'),
              h('th', { scope: 'col' }, 'Created'),
              h('th', { scope: 'col' }, 'Last login'),
              h('th', { scope: 'col', class: 'table__actions' }, h('span', { class: 'adm-sr' }, 'Actions')),
            ),
          ),
          h('tbody', null, items.map(renderRow)),
        ),
      ),
    );
  }

  function renderRow(u) {
    const isSelf = u.id === store.user?.id;
    let approveBtn = null;
    if (u.status === 'pending') {
      approveBtn = button({ label: 'Approve', icon: 'user-check', variant: 'primary', size: 'sm' });
      approveBtn.addEventListener('click', async () => {
        approveBtn.disabled = true;
        approveBtn.classList.add('is-busy');
        const ok = await update(u, { status: 'active' }, `${u.username} approved.`);
        // On success the row (and this button) was replaced.
        if (!ok) {
          approveBtn.disabled = false;
          approveBtn.classList.remove('is-busy');
        }
      });
    }
    const tr = h(
      'tr',
      null,
      h(
        'td',
        null,
        h('div', { class: 'adm-user' }, h('span', { class: 'adm-avatar', 'aria-hidden': 'true' }, u.username.slice(0, 1).toUpperCase()), h('span', { class: 'adm-user__name' }, u.username), isSelf ? badge('You', 'accent') : null),
      ),
      h('td', null, roleBadge(u.role)),
      h('td', null, userStatusBadge(u.status)),
      h('td', { class: 'num' }, `${formatBytes(u.used_bytes)} / ${quotaLabel(u.quota_bytes)}`),
      h('td', { class: 'num' }, formatNumber(u.file_count)),
      h('td', { title: formatDateTime(u.created_at) }, formatDate(u.created_at)),
      h('td', u.last_login_at ? { title: formatDateTime(u.last_login_at) } : null, u.last_login_at ? formatRelative(u.last_login_at) : h('span', { class: 'muted' }, 'Never')),
      h('td', { class: 'table__actions' }, approveBtn, menuButton({ label: `Actions for ${u.username}`, size: 'sm', getItems: () => menuItems(u, isSelf) })),
    );
    rows.set(u.id, tr);
    return tr;
  }

  function menuItems(u, isSelf) {
    const selfHint = isSelf ? 'You' : undefined;
    const entries = [];
    if (u.status === 'pending') entries.push({ label: 'Approve', icon: 'user-check', onSelect: () => update(u, { status: 'active' }, `${u.username} approved.`) });
    if (u.status === 'disabled') entries.push({ label: 'Enable', icon: 'check-circle', disabled: isSelf, hint: selfHint, onSelect: () => update(u, { status: 'active' }, `${u.username} enabled.`) });
    else entries.push({ label: 'Disable', icon: 'ban', disabled: isSelf, hint: selfHint, onSelect: () => disable(u) });
    if (u.role === 'admin') entries.push({ label: 'Make user', icon: 'user', disabled: isSelf, hint: selfHint, onSelect: () => changeRole(u, 'user') });
    else entries.push({ label: 'Make admin', icon: 'shield', disabled: isSelf, hint: selfHint, onSelect: () => changeRole(u, 'admin') });
    entries.push(
      { separator: true },
      { label: 'Set quota…', icon: 'hard-drive', onSelect: () => quotaDialog(u) },
      // Resetting revokes every session of that user, the current one included: own password goes through Account.
      { label: 'Reset password…', icon: 'key', disabled: isSelf, hint: isSelf ? 'Use Account' : undefined, onSelect: () => passwordDialog(u) },
      { separator: true },
      { label: 'Delete…', icon: 'trash', danger: true, disabled: isSelf, hint: selfHint, onSelect: () => remove(u) },
    );
    return entries;
  }

  /** PATCH and replace the row in place (keeping used_bytes / file_count). Throws on error. */
  async function patchUser(id, body) {
    const res = await patch(userPath(id), body);
    if (res?.user) replaceUser(id, res.user);
    return res;
  }

  /** PATCH with toast feedback (last_admin / self_modification surface via toast.error). */
  async function update(u, body, message) {
    try {
      await patchUser(u.id, body);
      toast.success(message);
      return true;
    } catch (err) {
      toast.error(err);
      return false;
    }
  }

  function replaceUser(id, user) {
    const i = items.findIndex((x) => x.id === id);
    if (i < 0) return;
    const merged = { ...items[i], ...user, used_bytes: items[i].used_bytes, file_count: items[i].file_count };
    items[i] = merged;
    const old = rows.get(id);
    const tr = renderRow(merged);
    old?.replaceWith(tr);
  }

  async function disable(u) {
    const ok = await confirmDialog({
      title: `Disable ${u.username}?`,
      message: `${u.username} is signed out everywhere and can no longer sign in.`,
      details: 'Their files are kept. You can enable the account again at any time.',
      confirmLabel: 'Disable account',
      danger: true,
    });
    if (ok) await update(u, { status: 'disabled' }, `${u.username} disabled.`);
  }

  async function changeRole(u, role) {
    const promote = role === 'admin';
    const ok = await confirmDialog({
      title: promote ? `Make ${u.username} an administrator?` : `Remove administrator access from ${u.username}?`,
      message: promote ? 'Administrators can manage every user, file, share and server setting.' : `${u.username} keeps their files but loses access to the admin area.`,
      confirmLabel: promote ? 'Make admin' : 'Make user',
      danger: !promote,
      icon: 'shield',
    });
    if (ok) await update(u, { role }, promote ? `${u.username} is now an administrator.` : `${u.username} is now a regular user.`);
  }

  async function remove(u) {
    const ok = await confirmDialog({
      title: `Delete ${u.username}?`,
      message: `All of ${u.username}'s files, folders, shares and uploads are permanently removed.`,
      details: 'This cannot be undone.',
      confirmLabel: 'Delete user',
      danger: true,
    });
    if (!ok) return;
    try {
      await del(userPath(u.id));
      items = items.filter((x) => x.id !== u.id);
      rows.get(u.id)?.remove();
      rows.delete(u.id);
      toast.success(`${u.username} and all of their data were deleted.`);
      if (items.length) updateCount();
      else render();
    } catch (err) {
      toast.error(err);
    }
  }

  function quotaDialog(u) {
    const name = uid('quota');
    const initialMode = u.quota_bytes === null || u.quota_bytes === undefined ? 'default' : u.quota_bytes === 0 ? 'unlimited' : 'custom';
    const gib = input({
      type: 'number',
      min: '0.01',
      step: '0.5',
      inputmode: 'decimal',
      placeholder: 'e.g. 100',
      value: initialMode === 'custom' ? String(bytesToGiB(u.quota_bytes)) : '',
      disabled: initialMode !== 'custom',
      'aria-label': 'Custom quota in GiB',
    });
    const choice = (value, label, desc, extra) =>
      h(
        'label',
        { class: 'adm-choice' },
        h('input', { type: 'radio', name, value, checked: value === initialMode, onChange: sync }),
        h('span', { class: 'adm-choice__text' }, h('span', { class: 'adm-choice__label' }, label), h('span', { class: 'adm-choice__desc' }, desc), extra ?? null),
      );
    const group = h(
      'div',
      { class: 'adm-choices', role: 'radiogroup', 'aria-label': 'Storage quota' },
      choice('default', 'Use default', 'Follows the default quota from Settings.'),
      choice('unlimited', 'Unlimited', 'No storage limit for this user.'),
      choice('custom', 'Custom', 'A fixed limit for this user.', h('span', { class: 'adm-inline' }, gib, h('span', { class: 'muted' }, 'GiB'))),
    );
    const mode = () => group.querySelector('input[type="radio"]:checked')?.value ?? 'default';
    function sync() {
      const custom = mode() === 'custom';
      gib.disabled = !custom;
      if (custom) gib.focus();
    }

    openDialog({
      title: `Storage quota for ${u.username}`,
      description: `Currently using ${formatBytes(u.used_bytes)}.`,
      size: 'sm',
      content: group,
      actions: [
        { label: 'Cancel', variant: 'ghost' },
        {
          label: 'Save quota',
          submit: true,
          onClick: async () => {
            const m = mode();
            let quota = null;
            if (m === 'unlimited') quota = 0;
            else if (m === 'custom') {
              const v = Number(gib.value);
              if (!gib.value.trim() || !Number.isFinite(v) || v < 0.01) {
                gib.focus();
                throw new Error('Enter a quota of at least 0.01 GiB.');
              }
              quota = gibToBytes(v);
            }
            await patchUser(u.id, { quota_bytes: quota });
            toast.success(`Quota for ${u.username} set to ${quota === null ? 'the default' : quota === 0 ? 'unlimited' : formatBytes(quota)}.`);
          },
        },
      ],
    });
  }

  function passwordDialog(u) {
    const pw = input({ type: 'password', autocomplete: 'new-password', spellcheck: 'false', minlength: '8', maxlength: '256', required: true });
    const copy = copyButton(() => pw.value, { label: 'Copy password', variant: 'secondary', size: 'md' });
    copy.disabled = true;
    const gen = button({
      label: 'Generate',
      icon: 'sparkle',
      onClick: () => {
        pw.value = randomPassword(16);
        pw.type = 'text';
        copy.disabled = false;
        pw.focus();
        pw.select();
      },
    });
    pw.addEventListener('input', () => {
      copy.disabled = !pw.value;
    });
    const fieldEl = field({ label: 'New password', control: pw, hint: '8–256 characters. Share it with the user through a secure channel.' });
    const row = h('div', { class: 'adm-inline adm-inline--grow' });
    pw.replaceWith(row);
    row.append(pw, gen, copy);

    openDialog({
      title: `Reset password for ${u.username}`,
      description: 'All of their sessions are signed out immediately.',
      size: 'sm',
      content: fieldEl,
      actions: [
        { label: 'Cancel', variant: 'ghost' },
        {
          label: 'Reset password',
          submit: true,
          variant: 'danger',
          onClick: async () => {
            const len = pw.value.length;
            if (len < 8 || len > 256) {
              pw.focus();
              throw new Error('Password must be between 8 and 256 characters.');
            }
            await patchUser(u.id, { password: pw.value });
            toast.success(`Password for ${u.username} reset. Their sessions were revoked.`);
          },
        },
      ],
    });
  }

  load();

  return () => {
    onSearch.cancel();
    controller?.abort(superseded('View closed'));
  };
}
