// /admin — server overview from GET /api/admin/stats.
import { h, mount as setChildren } from '../dom.js';
import { get } from '../api.js';
import { icon } from '../icons.js';
import { formatBytes, formatNumber, formatPercent, pluralize } from '../format.js';
import { badge, button, errorState, linkButton, pageHeader, progressBar, setTitle, skeletonCards, withBusy } from '../components/ui.js';
import { tweenNumber } from '../effects.js';

const formatCount = (v) => formatNumber(Math.round(v));

/**
 * Stat value element. Numeric stats (`format` given) keep one element per stat name across
 * refreshes, so a changed number tweens from the previously shown value.
 */
function statValue(values, key, value, format) {
  if (!format) return h('p', { class: 'adm-stat__value' }, value);
  let el = values.get(key);
  if (!el) {
    el = h('p', { class: 'adm-stat__value num' });
    values.set(key, el);
  }
  tweenNumber(el, value, format, key);
  return el;
}

function statCard(values, { icon: iconName, title, value, format, meta, tone, children = [] }) {
  return h(
    'section',
    { class: ['card', 'adm-stat', tone && `adm-stat--${tone}`], 'data-spot': true },
    h('header', { class: 'card__header' }, h('h2', { class: 'card__title adm-card-title' }, icon(iconName, { size: 16 }), title)),
    h('div', { class: 'card__body adm-stat__body' }, statValue(values, title, value, format), meta ? h('p', { class: 'adm-stat__meta' }, meta) : null, children),
  );
}

function cta(href, label, tone) {
  return h('a', { class: ['adm-cta', `adm-cta--${tone}`], href }, h('span', { class: 'adm-cta__dot', 'aria-hidden': 'true' }), h('span', { class: 'adm-cta__label' }, label), icon('chevron-right', { size: 16 }));
}

function okNote(label) {
  return h('p', { class: 'adm-ok' }, icon('check', { size: 16 }), label);
}

function integrityRow(label, count, tone) {
  return h('li', { class: 'adm-integrity__row' }, badge(label, tone), h('span', { class: 'num' }, formatNumber(count)));
}

function render(s, backends, values) {
  const { users, files, shares, uploads, storage, disk } = s;

  const usersCard = statCard(values, {
    icon: 'users',
    title: 'Users',
    value: users.total,
    format: formatCount,
    meta: `${formatNumber(users.active)} active · ${formatNumber(users.disabled)} disabled`,
    tone: users.pending > 0 ? 'warning' : '',
    children: [users.pending > 0 ? cta('/admin/users?status=pending', `${pluralize(users.pending, 'account')} pending approval`, 'warning') : okNote('No accounts awaiting approval')],
  });

  const storageCard = statCard(values, {
    icon: 'database',
    title: 'Storage used',
    value: files.total_bytes,
    format: formatBytes,
    meta: `in ${pluralize(files.count, 'file')}`,
  });

  const integrityCard = statCard(values, {
    icon: files.corrupt > 0 ? 'shield-alert' : 'shield-check',
    title: 'Integrity',
    value: files.count > 0 ? files.verified / files.count : Number.NaN,
    format: (v) => (Number.isFinite(v) ? formatPercent(v) : '—'),
    meta: files.count > 0 ? 'of files verified' : 'No files yet',
    tone: files.corrupt > 0 ? 'danger' : '',
    children: [
      h('ul', { class: 'adm-integrity' }, integrityRow('Verified', files.verified, 'accent'), integrityRow('Verifying', files.verifying, 'neutral'), integrityRow('Corrupt', files.corrupt, files.corrupt > 0 ? 'danger' : 'neutral')),
      files.corrupt > 0 ? cta('/admin/files?status=corrupt', `Review ${pluralize(files.corrupt, 'corrupt file')}`, 'danger') : null,
    ],
  });

  const sharesCard = statCard(values, {
    icon: 'share',
    title: 'Shares',
    value: shares.count,
    format: formatCount,
    meta: shares.count === 1 ? 'share link' : 'share links',
  });

  const uploadsCard = statCard(values, {
    icon: 'cloud-upload',
    title: 'In-progress uploads',
    value: uploads.count,
    format: formatCount,
    meta: `${formatBytes(uploads.total_bytes)} reserved`,
  });

  const used = disk.total_bytes > 0 ? (disk.total_bytes - disk.free_bytes) / disk.total_bytes : 0;
  const diskCard = statCard(values, {
    icon: 'hard-drive',
    title: 'Disk',
    value: disk.free_bytes,
    format: (v) => `${formatBytes(v)} free`,
    meta: `of ${formatBytes(disk.total_bytes)} · ${formatPercent(used)} used`,
    tone: used >= 0.95 ? 'danger' : used >= 0.85 ? 'warning' : '',
    children: [progressBar(used, { label: 'Disk space used', tone: used >= 0.95 ? 'danger' : used >= 0.85 ? 'warning' : '' }), h('p', { class: 'adm-stat__meta' }, 'Volume holding the data directory')],
  });

  const current = backends.find((b) => b.id === storage.default_backend) ?? backends.find((b) => b.is_default);
  const backendCard = statCard(values, {
    icon: current?.kind === 'local' ? 'hard-drive' : 'cloud',
    title: 'Default storage',
    value: current ? current.name : storage.default_backend,
    meta: current ? `${current.kind_label} · used for new uploads` : 'Used for new uploads',
    children: [cta('/admin/storage', `${pluralize(backends.length, 'backend')} configured`, 'neutral')],
  });

  const quickLinks = h(
    'section',
    { class: 'card adm-quicklinks', 'data-spot': true },
    h('header', { class: 'card__header' }, h('h2', { class: 'card__title adm-card-title' }, icon('dashboard', { size: 16 }), 'Manage')),
    h(
      'div',
      { class: 'card__body cluster' },
      linkButton({ label: 'Users', href: '/admin/users', icon: 'users' }),
      linkButton({ label: 'Files', href: '/admin/files', icon: 'file' }),
      linkButton({ label: 'Shares', href: '/admin/shares', icon: 'share' }),
      linkButton({ label: 'Storage', href: '/admin/storage', icon: 'database' }),
      linkButton({ label: 'Settings', href: '/admin/settings', icon: 'settings' }),
    ),
  );

  return [h('div', { class: 'card-grid' }, usersCard, storageCard, integrityCard, sharesCard, uploadsCard, diskCard, backendCard), quickLinks];
}

export function mount(root, ctx) {
  setTitle('Admin');
  // Stat value elements by stat name, reused across refreshes so numbers tween.
  const values = new Map();
  const content = h('div', { class: 'stack adm-dashboard' }, skeletonCards(6));
  const refreshBtn = button({ label: 'Refresh', icon: 'refresh', onClick: () => withBusy(refreshBtn, load) });

  setChildren(root, h('div', { class: 'page' }, pageHeader({ title: 'Dashboard', subtitle: 'Server health, storage and accounts at a glance.', actions: [refreshBtn] }), content));

  async function load() {
    try {
      const [stats, backends] = await Promise.all([get('/api/admin/stats', { signal: ctx.signal }), get('/api/admin/storage/backends', { signal: ctx.signal })]);
      setChildren(content, render(stats, backends.items, values));
    } catch (err) {
      if (ctx.signal.aborted) return;
      setChildren(
        content,
        errorState(err, () => {
          setChildren(content, skeletonCards(6));
          load();
        }),
      );
    }
  }

  load();
}
