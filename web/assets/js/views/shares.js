// /shares — the signed-in user's share links. Also exports the share-row helpers reused by /admin/shares.
import { h, mount as setChildren } from '../dom.js';
import { get, del, qs, superseded } from '../api.js';
import { icon, fileIconName } from '../icons.js';
import { formatBytes, formatDate, formatDateTime, formatNumber, pluralize } from '../format.js';
import { badge, button, copyButton, emptyState, errorState, linkButton, pageHeader, setTitle, skeletonRows, withBusy } from '../components/ui.js';
import { confirmDialog } from '../components/dialog.js';
import { toast } from '../components/toast.js';
import { canNativeShare, nativeShare } from '../pwa.js';

export const SHARES_PER_PAGE = 100;

/** Absolute public URL of a share. */
export function shareLink(share) {
  return location.origin + share.url;
}

export function isExpired(share) {
  return share.expires_at !== null && share.expires_at !== undefined && share.expires_at * 1000 <= Date.now();
}

/** <thead> for share tables; `withOwner` adds the Owner column after Target. */
export function shareHead(withOwner = false) {
  return h(
    'thead',
    null,
    h(
      'tr',
      null,
      h('th', { scope: 'col' }, 'Target'),
      withOwner ? h('th', { scope: 'col' }, 'Owner') : null,
      h('th', { scope: 'col' }, 'Kind'),
      h('th', { scope: 'col' }, 'Protected'),
      h('th', { scope: 'col' }, 'Expires'),
      h('th', { scope: 'col', class: 'num' }, 'Downloads'),
      h('th', { scope: 'col' }, 'Created'),
      h('th', { scope: 'col', class: 'table__actions' }, h('span', { class: 'adm-sr' }, 'Actions')),
    ),
  );
}

/** Target cell: icon by kind + name (+ size for files). */
export function shareTargetCell(share) {
  const iconName = share.kind === 'folder' ? 'folder' : fileIconName('', share.name);
  return h(
    'td',
    null,
    h(
      'div',
      { class: 'adm-name' },
      h('span', { class: 'adm-name__icon' }, icon(iconName)),
      h(
        'span',
        { class: 'adm-name__text' },
        h('span', { class: 'adm-name__title', title: share.name }, share.name),
        share.size !== null && share.size !== undefined ? h('span', { class: 'adm-name__sub' }, formatBytes(share.size)) : null,
      ),
    ),
  );
}

function expiryNode(share) {
  if (share.expires_at === null || share.expires_at === undefined) return h('span', { class: 'muted' }, 'Never');
  if (isExpired(share)) return h('span', { title: formatDateTime(share.expires_at) }, badge('Expired', 'danger', 'clock'));
  return h('span', { title: formatDateTime(share.expires_at) }, formatDate(share.expires_at));
}

function downloadsText(share) {
  const max = share.max_downloads === null || share.max_downloads === undefined ? '∞' : formatNumber(share.max_downloads);
  return `${formatNumber(share.download_count)} / ${max}`;
}

/** Kind, Protected, Expires, Downloads, Created cells. */
export function shareInfoCells(share) {
  return [
    h('td', null, badge(share.kind === 'folder' ? 'Folder' : 'File', 'neutral', share.kind === 'folder' ? 'folder' : 'file')),
    h('td', null, share.has_password ? badge('Password', 'accent', 'lock') : h('span', { class: 'muted' }, 'No')),
    h('td', null, expiryNode(share)),
    h('td', { class: 'num' }, downloadsText(share)),
    h('td', { title: formatDateTime(share.created_at) }, formatDate(share.created_at)),
  ];
}

/** Actions cell: copy link, open link, revoke (confirm → DELETE → onRevoked(share)). */
export function shareActionsCell(share, onRevoked) {
  const revoke = button({ label: 'Revoke', icon: 'trash', variant: 'ghost', size: 'sm' });
  revoke.addEventListener('click', () => revokeShare(share, revoke, onRevoked));
  return h(
    'td',
    { class: 'table__actions' },
    copyButton(() => shareLink(share), { label: 'Copy link' }),
    share.raw_url ? copyButton(() => location.origin + share.raw_url, { label: 'Copy direct link', icon: 'link' }) : null,
    canNativeShare() ? button({ label: 'Share…', icon: 'share', variant: 'ghost', size: 'sm', iconOnly: true, onClick: () => nativeShare({ title: share.name, url: shareLink(share) }) }) : null,
    h(
      'a',
      { class: 'btn btn--ghost btn--sm btn--icon', href: share.url, target: '_blank', rel: 'noopener', title: 'Open link', 'aria-label': 'Open link' },
      icon('external', { size: 16 }),
    ),
    revoke,
  );
}

/** Previous/Next pager under a share table (same controls as /admin/files). `count` = rows on this page. */
export function sharePagination({ page, count, total, goTo }) {
  const first = (page - 1) * SHARES_PER_PAGE;
  const end = Math.min(total, first + count);
  const prev = button({ label: 'Previous', icon: 'chevron-left', size: 'sm', disabled: page <= 1, onClick: () => goTo(page - 1) });
  const next = button({ label: 'Next', icon: 'chevron-right', size: 'sm', disabled: end >= total, onClick: () => goTo(page + 1) });
  return h('nav', { class: 'pagination', 'aria-label': 'Pagination' }, prev, h('span', { class: 'num muted' }, `${formatNumber(first + 1)}–${formatNumber(end)} of ${formatNumber(total)}`), next);
}

async function revokeShare(share, btn, onRevoked) {
  const ok = await confirmDialog({
    title: 'Revoke share link?',
    message: `The link to “${share.name}” stops working immediately.`,
    details: 'Anyone who has the link loses access. This cannot be undone.',
    confirmLabel: 'Revoke link',
    danger: true,
  });
  if (!ok) return;
  try {
    await withBusy(btn, () => del(`/api/shares/${encodeURIComponent(share.id)}`));
    toast.success(`Share link for “${share.name}” revoked.`);
    onRevoked(share);
  } catch (err) {
    toast.error(err);
  }
}

export function mount(root, ctx) {
  setTitle('Shares');
  let items = [];
  let total = 0;
  let page = Math.max(1, Number.parseInt(ctx.query.get('page') ?? '1', 10) || 1);
  let controller = null;

  const refreshBtn = button({ label: 'Refresh', icon: 'refresh', onClick: () => withBusy(refreshBtn, load) });
  const countEl = h('span', { class: 'muted num' });
  const content = h('div', { class: 'adm-content' }, skeletonRows(6));

  setChildren(
    root,
    h(
      'div',
      { class: 'page' },
      pageHeader({ title: 'Shares', subtitle: 'Links you have shared. Anyone with a link can open it until it expires or you revoke it.', actions: [refreshBtn] }),
      h('div', { class: 'toolbar' }, h('span', { class: 'spacer' }), countEl),
      content,
    ),
  );

  function syncUrl() {
    history.replaceState(history.state, '', location.pathname + qs({ page: page > 1 ? page : '' }));
  }

  async function load() {
    if (ctx.signal.aborted) return;
    controller?.abort(superseded());
    const ctl = new AbortController();
    controller = ctl;
    content.classList.add('adm-busy');
    content.setAttribute('aria-busy', 'true');
    try {
      const res = await get(`/api/shares${qs({ limit: SHARES_PER_PAGE, offset: (page - 1) * SHARES_PER_PAGE })}`, { signal: ctl.signal });
      const lastPage = Math.max(1, Math.ceil(res.total / SHARES_PER_PAGE));
      if (page > lastPage) {
        // The page emptied (its last link was revoked or expired away): step back.
        page = lastPage;
        syncUrl();
        return load();
      }
      items = res.items;
      total = res.total;
      render();
    } catch (err) {
      if (ctl.signal.aborted) return;
      countEl.textContent = '';
      setChildren(
        content,
        errorState(err, () => {
          setChildren(content, skeletonRows(6));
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

  function goTo(p) {
    page = Math.max(1, p);
    syncUrl();
    load();
    root.scrollTo?.({ top: 0 });
  }

  function render() {
    countEl.textContent = total ? pluralize(total, 'link') : '';
    if (!items.length) {
      setChildren(
        content,
        emptyState({
          icon: 'share',
          title: 'No share links yet',
          text: 'Share links are created from the Files view: open the menu of a file or folder and choose Share.',
          actions: [linkButton({ label: 'Go to Files', href: '/files', icon: 'folder', variant: 'primary' })],
        }),
      );
      return;
    }
    setChildren(content, h('div', { class: 'table-wrap' }, h('table', { class: 'table' }, shareHead(false), h('tbody', null, items.map(row)))), sharePagination({ page, count: items.length, total, goTo }));
  }

  // Revoking shifts the following links up across the page boundary: refetch the page.
  function row(share) {
    return h('tr', null, shareTargetCell(share), shareInfoCells(share), shareActionsCell(share, load));
  }

  load();
  return () => controller?.abort(superseded('View closed'));
}
