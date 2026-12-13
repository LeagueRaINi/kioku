// /admin/shares — every share link on the server, paginated, with server-side search by name/owner.
import { h, mount as setChildren, debounce } from '../dom.js';
import { get, qs, superseded } from '../api.js';
import { icon } from '../icons.js';
import { pluralize } from '../format.js';
import { button, emptyState, errorState, input, pageHeader, setTitle, skeletonRows, withBusy } from '../components/ui.js';
import { SHARES_PER_PAGE, shareHead, shareTargetCell, shareInfoCells, shareActionsCell, sharePagination } from './shares.js';

export function mount(root, ctx) {
  setTitle('All shares');
  let items = [];
  let total = 0;
  let q = ctx.query.get('q') ?? '';
  let page = Math.max(1, Number.parseInt(ctx.query.get('page') ?? '1', 10) || 1);
  let controller = null;

  const refreshBtn = button({ label: 'Refresh', icon: 'refresh', onClick: () => withBusy(refreshBtn, load) });
  const searchInput = input({ type: 'search', placeholder: 'Filter by name or owner', value: q, 'aria-label': 'Filter shares', autocomplete: 'off', spellcheck: 'false' });
  const countEl = h('span', { class: 'muted num' });
  const content = h('div', { class: 'adm-content' }, skeletonRows(6));

  const onSearch = debounce(() => {
    const next = searchInput.value.trim();
    if (next === q) return;
    q = next;
    page = 1;
    syncUrl();
    load();
  }, 250);
  searchInput.addEventListener('input', onSearch);

  setChildren(
    root,
    h(
      'div',
      { class: 'page' },
      pageHeader({ title: 'Shares', subtitle: 'All share links created by every user.', actions: [refreshBtn] }),
      h('div', { class: 'toolbar' }, h('label', { class: 'search' }, icon('search'), searchInput), h('span', { class: 'spacer' }), countEl),
      content,
    ),
  );

  function syncUrl() {
    history.replaceState(history.state, '', location.pathname + qs({ q, page: page > 1 ? page : '' }));
  }

  async function load() {
    if (ctx.signal.aborted) return;
    controller?.abort(superseded());
    const ctl = new AbortController();
    controller = ctl;
    content.classList.add('adm-busy');
    content.setAttribute('aria-busy', 'true');
    try {
      const res = await get(`/api/admin/shares${qs({ q, limit: SHARES_PER_PAGE, offset: (page - 1) * SHARES_PER_PAGE })}`, { signal: ctl.signal });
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
        q
          ? emptyState({
              icon: 'search',
              title: 'No matching shares',
              text: `Nothing matches “${q}”.`,
              actions: [
                button({
                  label: 'Clear filter',
                  icon: 'x',
                  onClick: () => {
                    searchInput.value = '';
                    onSearch.cancel();
                    q = '';
                    page = 1;
                    syncUrl();
                    load();
                  },
                }),
              ],
            })
          : emptyState({ icon: 'share', title: 'No share links', text: 'Nobody has shared a file or folder yet.' }),
      );
      return;
    }
    setChildren(content, h('div', { class: 'table-wrap' }, h('table', { class: 'table' }, shareHead(true), h('tbody', null, items.map(row)))), sharePagination({ page, count: items.length, total, goTo }));
  }

  // Revoking shifts the following links up across the page boundary: refetch the page.
  function row(share) {
    return h(
      'tr',
      null,
      shareTargetCell(share),
      h('td', null, h('a', { href: `/admin/users${qs({ q: share.owner_username })}` }, share.owner_username)),
      shareInfoCells(share),
      shareActionsCell(share, load),
    );
  }

  load();
  return () => {
    onSearch.cancel();
    controller?.abort(superseded('View closed'));
  };
}
