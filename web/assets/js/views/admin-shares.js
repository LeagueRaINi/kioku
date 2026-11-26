// /admin/shares — every share link on the server, with client-side search by name/owner.
import { h, mount as setChildren, debounce } from '../dom.js';
import { get, qs } from '../api.js';
import { icon } from '../icons.js';
import { pluralize } from '../format.js';
import { button, emptyState, errorState, input, pageHeader, setTitle, skeletonRows, withBusy } from '../components/ui.js';
import { shareHead, shareTargetCell, shareInfoCells, shareActionsCell } from './shares.js';

export function mount(root, ctx) {
  setTitle('All shares');
  let items = [];
  let q = ctx.query.get('q') ?? '';

  const refreshBtn = button({ label: 'Refresh', icon: 'refresh', onClick: () => withBusy(refreshBtn, load) });
  const searchInput = input({ type: 'search', placeholder: 'Filter by name or owner', value: q, 'aria-label': 'Filter shares', autocomplete: 'off', spellcheck: 'false' });
  const countEl = h('span', { class: 'muted num' });
  const content = h('div', { class: 'adm-content' }, skeletonRows(6));

  const onSearch = debounce(() => {
    q = searchInput.value.trim();
    history.replaceState(history.state, '', location.pathname + qs({ q }));
    render();
  }, 150);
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

  async function load() {
    try {
      const res = await get('/api/admin/shares', { signal: ctx.signal });
      items = res.items;
      render();
    } catch (err) {
      if (ctx.signal.aborted) return;
      countEl.textContent = '';
      setChildren(
        content,
        errorState(err, () => {
          setChildren(content, skeletonRows(6));
          load();
        }),
      );
    }
  }

  function filtered() {
    const needle = q.toLowerCase();
    if (!needle) return items;
    return items.filter((s) => s.name.toLowerCase().includes(needle) || (s.owner_username ?? '').toLowerCase().includes(needle));
  }

  function updateCount(visible) {
    countEl.textContent = visible === items.length ? pluralize(items.length, 'link') : `${pluralize(visible, 'match', 'matches')} of ${pluralize(items.length, 'link')}`;
  }

  function render() {
    if (!items.length) {
      countEl.textContent = '';
      setChildren(content, emptyState({ icon: 'share', title: 'No share links', text: 'Nobody has shared a file or folder yet.' }));
      return;
    }
    const list = filtered();
    updateCount(list.length);
    if (!list.length) {
      setChildren(
        content,
        emptyState({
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
                history.replaceState(history.state, '', location.pathname);
                render();
              },
            }),
          ],
        }),
      );
      return;
    }
    setChildren(content, h('div', { class: 'table-wrap' }, h('table', { class: 'table' }, shareHead(true), h('tbody', null, list.map(row)))));
  }

  function row(share) {
    const tr = h(
      'tr',
      null,
      shareTargetCell(share),
      h('td', null, h('a', { href: `/admin/users${qs({ q: share.owner_username })}` }, share.owner_username)),
      shareInfoCells(share),
      shareActionsCell(share, () => {
        items = items.filter((s) => s.id !== share.id);
        tr.remove();
        const visible = filtered().length;
        if (items.length && visible) updateCount(visible);
        else render();
      }),
    );
    return tr;
  }

  load();
  return () => onSearch.cancel();
}
