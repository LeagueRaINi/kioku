// /admin/files — every stored file across users, paginated, with integrity status and re-verification.
import { h, mount as setChildren, debounce, downloadUrl } from '../dom.js';
import { get, post, del, qs, superseded } from '../api.js';
import { icon, fileIconName } from '../icons.js';
import { formatBytes, formatDate, formatDateTime, formatNumber, pluralize } from '../format.js';
import { badge, button, emptyState, errorState, input, pageHeader, select, setTitle, skeletonRows, statusBadge, updateStatusBadge } from '../components/ui.js';
import { confirmDialog } from '../components/dialog.js';
import { menuButton } from '../components/menu.js';
import { toast } from '../components/toast.js';
import { storageBackends } from '../storage-names.js';
import { verifyLabel, confirmVerify } from '../verify.js';

const LIMIT = 100;
const POLL_MS = 4000;
const STATUSES = ['verifying', 'verified', 'corrupt'];

const filePath = (id) => `/api/files/${encodeURIComponent(id)}`;

function backendBadge(backend, backends) {
  const info = backends.get(backend);
  return badge(info ? info.name : backend, 'neutral', info?.kind === 'local' ? 'hard-drive' : 'cloud');
}

export function mount(root, ctx) {
  setTitle('All files');
  const initialStatus = ctx.query.get('status');
  let status = STATUSES.includes(initialStatus) ? initialStatus : '';
  let q = ctx.query.get('q') ?? '';
  let page = Math.max(1, Number.parseInt(ctx.query.get('page') ?? '1', 10) || 1);
  let items = [];
  let total = 0;
  let backends = new Map();
  let controller = null;
  let pollTimer = 0;
  let disposed = false;
  const rows = new Map(); // id → {file, tr, badge}

  const searchInput = input({ type: 'search', placeholder: 'Search file names', value: q, 'aria-label': 'Search files', autocomplete: 'off', spellcheck: 'false' });
  const onSearch = debounce(() => {
    const next = searchInput.value.trim();
    if (next === q) return;
    q = next;
    page = 1;
    syncUrl();
    load();
  }, 250);
  searchInput.addEventListener('input', onSearch);

  const statusSelect = select(
    [
      { value: '', label: 'All statuses' },
      { value: 'verifying', label: 'Verifying' },
      { value: 'verified', label: 'Verified' },
      { value: 'corrupt', label: 'Corrupt' },
    ],
    { value: status, 'aria-label': 'Filter by integrity status' },
  );
  statusSelect.addEventListener('change', () => {
    status = statusSelect.value;
    page = 1;
    syncUrl();
    load();
  });

  const countEl = h('span', { class: 'muted num' });
  const refreshBtn = button({ label: 'Refresh', icon: 'refresh', onClick: () => load() });
  const content = h('div', { class: 'adm-content' }, skeletonRows(10));

  setChildren(
    root,
    h(
      'div',
      { class: 'page' },
      pageHeader({ title: 'Files', subtitle: 'Every file stored on this server, newest first.', actions: [refreshBtn] }),
      h('div', { class: 'toolbar' }, h('label', { class: 'search' }, icon('search'), searchInput), statusSelect, h('span', { class: 'spacer' }), countEl),
      content,
    ),
  );

  function syncUrl() {
    history.replaceState(history.state, '', location.pathname + qs({ q, status, page: page > 1 ? page : '' }));
  }

  function stopPoll() {
    clearTimeout(pollTimer);
    pollTimer = 0;
  }

  function schedulePoll() {
    stopPoll();
    if (disposed || controller) return;
    if (items.some((f) => f.status === 'verifying')) pollTimer = setTimeout(() => load({ silent: true }), POLL_MS);
  }

  async function load({ silent = false } = {}) {
    stopPoll();
    controller?.abort(superseded());
    const ctl = new AbortController();
    controller = ctl;
    if (!silent) {
      content.classList.add('adm-busy');
      content.setAttribute('aria-busy', 'true');
    }
    let failed = false;
    try {
      const [res, names] = await Promise.all([get(`/api/admin/files${qs({ q, status, limit: LIMIT, offset: (page - 1) * LIMIT })}`, { signal: ctl.signal }), storageBackends().catch(() => backends)]);
      backends = names;
      total = res.total;
      const lastPage = Math.max(1, Math.ceil(total / LIMIT));
      if (page > lastPage) {
        page = lastPage;
        syncUrl();
        controller = null;
        load({ silent });
        return;
      }
      if (silent && sameIds(res.items)) patchRows(res.items);
      else {
        items = res.items;
        render();
      }
    } catch (err) {
      if (ctl.signal.aborted) return;
      failed = true;
      // A failed background poll keeps the current table and simply tries again later.
      if (!silent) {
        items = [];
        countEl.textContent = '';
        setChildren(
          content,
          errorState(err, () => {
            setChildren(content, skeletonRows(10));
            load();
          }),
        );
      }
    } finally {
      if (controller === ctl) {
        controller = null;
        content.classList.remove('adm-busy');
        content.removeAttribute('aria-busy');
        if (!failed || silent) schedulePoll();
      }
    }
  }

  function sameIds(next) {
    return next.length === items.length && next.every((f, i) => f.id === items[i].id);
  }

  function patchRows(next) {
    for (const f of next) {
      const rec = rows.get(f.id);
      if (rec) applyFile(rec, f);
    }
    updateCount();
  }

  function applyFile(rec, file) {
    const i = items.findIndex((x) => x.id === file.id);
    if (i >= 0) items[i] = file;
    rec.file = file;
    rec.badge = updateStatusBadge(rec.badge, file.status, true);
  }

  function updateCount() {
    countEl.textContent = pluralize(total, 'file');
  }

  function render() {
    rows.clear();
    updateCount();
    if (!items.length) {
      const filtered = q || status;
      setChildren(
        content,
        emptyState({
          icon: filtered ? 'search' : 'inbox',
          title: filtered ? 'No matching files' : 'No files yet',
          text: filtered ? 'Try a different search or status filter.' : 'Files uploaded by any user appear here.',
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
              h('th', { scope: 'col' }, 'Name'),
              h('th', { scope: 'col' }, 'Owner'),
              h('th', { scope: 'col', class: 'num' }, 'Size'),
              h('th', { scope: 'col' }, 'Status'),
              h('th', { scope: 'col' }, 'Backend'),
              h('th', { scope: 'col' }, 'Uploaded'),
              h('th', { scope: 'col', class: 'table__actions' }, h('span', { class: 'adm-sr' }, 'Actions')),
            ),
          ),
          h('tbody', null, items.map(renderRow)),
        ),
      ),
      pagination(),
    );
  }

  function pagination() {
    const first = (page - 1) * LIMIT;
    const start = total ? first + 1 : 0;
    const end = Math.min(total, first + items.length);
    const prev = button({ label: 'Previous', icon: 'chevron-left', size: 'sm', disabled: page <= 1, onClick: () => goTo(page - 1) });
    const next = button({ label: 'Next', icon: 'chevron-right', size: 'sm', disabled: end >= total, onClick: () => goTo(page + 1) });
    return h('nav', { class: 'pagination', 'aria-label': 'Pagination' }, prev, h('span', { class: 'num muted' }, `${formatNumber(start)}–${formatNumber(end)} of ${formatNumber(total)}`), next);
  }

  function goTo(p) {
    page = Math.max(1, p);
    syncUrl();
    load();
    root.scrollTo?.({ top: 0 });
  }

  function renderRow(file) {
    const rec = { file, badge: statusBadge(file.status), tr: null };
    rec.tr = h(
      'tr',
      null,
      h(
        'td',
        null,
        h(
          'div',
          { class: 'adm-name' },
          h('span', { class: 'adm-name__icon' }, icon(fileIconName(file.mime, file.name))),
          h('span', { class: 'adm-name__text' }, h('span', { class: 'adm-name__title', title: file.name }, file.name), h('span', { class: 'adm-name__sub' }, file.mime)),
        ),
      ),
      h('td', null, h('a', { href: `/admin/users${qs({ q: file.owner_username })}` }, file.owner_username)),
      h('td', { class: 'num' }, formatBytes(file.size)),
      h('td', null, rec.badge),
      h('td', null, backendBadge(file.backend, backends)),
      h('td', { title: formatDateTime(file.created_at) }, formatDate(file.created_at)),
      h('td', { class: 'table__actions' }, menuButton({ label: `Actions for ${file.name}`, size: 'sm', getItems: () => menuItems(rec) })),
    );
    rows.set(file.id, rec);
    return rec.tr;
  }

  function menuItems(rec) {
    const f = rec.file;
    return [
      { label: 'Preview', icon: 'eye', onSelect: () => preview(f) },
      { label: 'Download', icon: 'download', disabled: f.status === 'corrupt', hint: f.status === 'corrupt' ? 'Corrupt' : undefined, onSelect: () => downloadUrl(`${filePath(f.id)}/download`) },
      { label: verifyLabel(f), icon: 'shield-check', disabled: f.status === 'verifying', onSelect: () => verify(rec) },
      { separator: true },
      { label: 'Delete…', icon: 'trash', danger: true, onSelect: () => remove(rec) },
    ];
  }

  async function preview(file) {
    try {
      const { openViewer, ownerSource } = await import('../components/preview.js');
      const index = items.findIndex((x) => x.id === file.id);
      openViewer({ files: items, index: Math.max(0, index), source: ownerSource });
    } catch (err) {
      toast.error(err);
    }
  }

  async function verify(rec) {
    const { id, name } = rec.file;
    if (!(await confirmVerify(rec.file))) return;
    try {
      const file = await post(`${filePath(id)}/verify`);
      // A background re-render may have replaced the row records meanwhile: resolve the current one.
      const cur = rows.get(id);
      if (cur) applyFile(cur, { ...cur.file, ...file, status: 'verifying' });
      toast.success(`Re-verifying “${name}”.`);
      if (!pollTimer) schedulePoll();
    } catch (err) {
      toast.error(err);
    }
  }

  async function remove(rec) {
    const f = rec.file;
    const ok = await confirmDialog({
      title: 'Delete file?',
      message: `“${f.name}” (owned by ${f.owner_username}) is permanently deleted, along with any share links to it.`,
      details: 'This cannot be undone.',
      confirmLabel: 'Delete file',
      danger: true,
    });
    if (!ok) return;
    try {
      await del(filePath(f.id));
      toast.success(`“${f.name}” deleted.`);
      // Refetch: the rows after the deleted one shifted up, across the page boundary too.
      if (!disposed) load();
    } catch (err) {
      toast.error(err);
    }
  }

  load();

  return () => {
    disposed = true;
    onSearch.cancel();
    stopPoll();
    controller?.abort(superseded('View closed'));
  };
}
