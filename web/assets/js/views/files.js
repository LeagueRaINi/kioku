// /files and /files/<folder_id>: browse, select, upload, organise.
import { h, mount as mountEl, text, debounce, downloadUrl, storageGet, storageSet, setNavDirection } from '../dom.js';
import { icon, fileIconName, fileKind } from '../icons.js';
import { get, post, patch, qs, errorMessage, superseded } from '../api.js';
import { formatBytes, formatDate, formatDateTime, formatNumber, pluralize } from '../format.js';
import { on, refreshUsageSoon, isAdmin } from '../state.js';
import { navigate } from '../router.js';
import { button, iconButton, segmented, statusBadge, updateStatusBadge, emptyState, errorState, skeletonRows, setTitle, detailList, hashValue, spinner, linkButton } from '../components/ui.js';
import { VirtualList } from '../components/vlist.js';
import { showMenu } from '../components/menu.js';
import { openDialog, confirmDialog, promptDialog } from '../components/dialog.js';
import { toast } from '../components/toast.js';
import { openViewer, ownerSource } from '../components/preview.js';
import { pickFolder } from '../components/folder-picker.js';
import { openShareDialog } from '../components/share-dialog.js';
import { uploads } from '../upload/engine.js';
import { storageBackends } from '../storage-names.js';
import { fromFileList, fromDataTransfer, dragHasFiles } from '../upload/sources.js';
import { takeSharedFiles } from '../pwa.js';
import { SignalField } from '../components/signal-field.js';
import { verifyLabel, verifyMethodText, confirmVerify, isBucketVerified } from '../verify.js';

const collator = new Intl.Collator(undefined, { numeric: true, sensitivity: 'base' });
const STATUS_ORDER = { verifying: 0, corrupt: 1, verified: 2 };
const LIST_ROW_H = matchMedia('(pointer: coarse)').matches ? 44 : 40;
const GRID_TILE_H = 148;
const GRID_MIN_W = 148;
const GRID_GAP = 12;

const SORTS = [
  { key: 'name', label: 'Name' },
  { key: 'size', label: 'Size' },
  { key: 'modified', label: 'Modified' },
  { key: 'status', label: 'Status' },
];

function toItem(type, raw) {
  return type === 'folder'
    ? { type, key: `d:${raw.id}`, id: raw.id, name: raw.name, size: 0, modified: raw.created_at, status: '', mime: '', raw }
    : { type, key: `f:${raw.id}`, id: raw.id, name: raw.name, size: raw.size, modified: raw.created_at, status: raw.status, mime: raw.mime, raw };
}

function compare(a, b, key, dir) {
  if (a.type !== b.type) return a.type === 'folder' ? -1 : 1;
  let r = 0;
  if (key === 'size') r = a.size - b.size;
  else if (key === 'modified') r = a.modified - b.modified;
  else if (key === 'status') r = (STATUS_ORDER[a.status] ?? -1) - (STATUS_ORDER[b.status] ?? -1);
  if (r === 0) r = collator.compare(a.name, b.name);
  return dir === 'desc' ? -r : r;
}

export function mount(root, ctx) {
  root.classList.add('view--fill');
  const folderId = ctx.params.id ?? null;
  const { signal } = ctx;

  let layout = storageGet('kioku.layout', 'list') === 'grid' ? 'grid' : 'list';
  const savedSort = storageGet('kioku.sort', null);
  let sort = savedSort && SORTS.some((s) => s.key === savedSort.key) ? { key: savedSort.key, dir: savedSort.dir === 'desc' ? 'desc' : 'asc' } : { key: 'name', dir: 'asc' };

  let listing = null;
  let items = [];
  let searchQuery = '';
  const selection = new Set();
  let anchorIndex = -1;
  let focusIndex = -1;
  let loadCtrl = null;
  let loadingShown = false; // the skeleton is up: no listing has been rendered since the last fresh load
  let pollTimer = 0;
  let pollDelay = 1500;
  let vlist = null;

  // ───────── DOM ─────────
  const crumbs = h('nav', { class: 'crumbs', 'aria-label': 'Breadcrumbs' });
  // Breadcrumb links always lead up the tree: slide the list in from the left.
  crumbs.addEventListener('click', (e) => {
    if (e.target.closest('a')) setNavDirection('back');
  });
  const searchInput = h('input', { type: 'search', class: 'input', placeholder: 'Search files', 'aria-label': 'Search your files', autocomplete: 'off', spellcheck: 'false' });
  const search = h('label', { class: 'search files__search' }, icon('search', { size: 14 }), searchInput);
  const layoutSeg = segmented({
    label: 'Layout',
    iconOnly: true,
    value: layout,
    options: [
      { value: 'list', label: 'List view', icon: 'list' },
      { value: 'grid', label: 'Grid view', icon: 'grid' },
    ],
    onChange: (v) => setLayout(v),
  });
  const sortBtn = button({ label: 'Sort', icon: 'arrow-down', variant: 'ghost', size: 'sm', className: 'files__sort' });
  sortBtn.setAttribute('aria-haspopup', 'menu');
  sortBtn.addEventListener('click', () =>
    showMenu(
      [
        { heading: 'Sort by' },
        ...SORTS.map((s) => ({ label: s.label, icon: sort.key === s.key ? (sort.dir === 'asc' ? 'arrow-up' : 'arrow-down') : null, onSelect: () => setSort(s.key) })),
      ],
      { anchor: sortBtn },
    ),
  );

  const fileInput = h('input', { type: 'file', multiple: true, hidden: true });
  const dirInput = h('input', { type: 'file', multiple: true, hidden: true, webkitdirectory: true });
  const newFolderBtn = button({ label: 'New folder', icon: 'folder-plus', variant: 'secondary', onClick: newFolder });
  const uploadDirBtn = button({ label: 'Upload folder', icon: 'folder-up', variant: 'secondary', onClick: () => dirInput.click() });
  const uploadBtn = button({ label: 'Upload files', icon: 'upload', variant: 'primary', onClick: () => fileInput.click() });

  const header = h(
    'header',
    { class: 'files__header' },
    h('div', { class: 'files__titlebar' }, crumbs, h('div', { class: 'files__primary' }, newFolderBtn, uploadDirBtn, uploadBtn)),
    h('div', { class: 'files__toolbar' }, search, h('span', { class: 'spacer' }), h('span', { class: 'files__count muted num' }), sortBtn, layoutSeg),
  );
  const countEl = header.querySelector('.files__count');

  // Selection actions float at the bottom of the content column: selecting never shifts the list.
  const bulkCount = h('span', { class: 'bulk__count num' });
  const bulk = h(
    'div',
    { class: 'bulk', role: 'region', 'aria-label': 'Selection actions', hidden: true },
    bulkCount,
    button({ label: 'Move', icon: 'folder-move', size: 'sm', variant: 'ghost', onClick: () => moveItems(selectedItems()) }),
    button({ label: 'Delete', icon: 'trash', size: 'sm', variant: 'danger', onClick: () => deleteItems(selectedItems()) }),
    iconButton('x', 'Clear selection', () => clearSelection(), { size: 'sm' }),
  );

  const selectAll = h('input', { type: 'checkbox', class: 'check', 'aria-label': 'Select all' });
  const headCells = {};
  const mkHead = (key, label, cls) => {
    const btn = h('button', { type: 'button', class: 'colhead__btn', onClick: () => setSort(key) }, h('span', null, label), h('span', { class: 'colhead__arrow' }));
    const cell = h('div', { class: `colhead ${cls}`, role: 'columnheader' }, btn);
    headCells[key] = cell;
    return cell;
  };
  const listHead = h(
    'div',
    { class: 'listhead', role: 'row' },
    h('label', { class: 'colhead frow__check' }, selectAll, h('span', { class: 'listhead__selectall' }, 'Select all')),
    mkHead('name', 'Name', 'frow__name'),
    mkHead('size', 'Size', 'frow__size'),
    mkHead('modified', 'Modified', 'frow__date'),
    mkHead('status', 'Status', 'frow__status'),
    h('div', { class: 'colhead frow__more' }),
  );

  const scroller = h('div', { class: 'files__scroller', tabindex: '0', role: 'listbox', 'aria-multiselectable': 'true', 'aria-label': 'Files and folders' });
  const stateLayer = h('div', { class: 'files__state' });
  // File drag-over: a full-window opaque overlay; the signal field is its stage while it is shown.
  const dropStage = h('div', { class: 'drop-overlay__stage' });
  const dropOverlay = h('div', { class: 'drop-overlay', hidden: true }, dropStage, h('div', { class: 'drop-overlay__frame', 'aria-hidden': 'true' }), h('span', { class: 'drop-overlay__label', role: 'status' }, icon('upload', { size: 14 }), 'Drop to upload'));
  document.body.append(dropOverlay);

  const page = h('div', { class: ['files', `files--${layout}`] }, header, h('div', { class: 'files__panel' }, listHead, scroller, stateLayer), h('div', { class: 'bulk-dock' }, bulk), fileInput, dirInput);
  root.append(page);

  // ───────── virtual list ─────────
  function createRow() {
    const check = h('input', { type: 'checkbox', class: 'check', tabindex: '-1' });
    const ico = h('span', { class: 'ficon' });
    const label = h('span', { class: 'frow__label truncate' });
    const more = h('button', { type: 'button', class: 'btn btn--ghost btn--icon btn--sm frow__morebtn', tabindex: '-1', 'aria-haspopup': 'menu' }, icon('more', { size: 14 }));
    let el;
    if (layout === 'grid') {
      const meta = h('span', { class: 'ftile__meta num' });
      const status = h('span', { class: 'ftile__status' });
      el = h(
        'div',
        { class: 'ftile', role: 'option' },
        h('div', { class: 'ftile__body', 'data-tilt': true, 'data-spot': true }, h('span', { class: 'ftile__check' }, check), more, h('div', { class: 'ftile__thumb' }, ico), h('div', { class: 'ftile__name' }, label), h('div', { class: 'ftile__foot' }, meta, status)),
      );
      el.__refs = { check, ico, label, more, meta, status, badge: null, badgeKey: '', iconKey: '' };
    } else {
      const size = h('span', { class: 'frow__size num' });
      const date = h('span', { class: 'frow__date num' });
      const status = h('span', { class: 'frow__status' });
      el = h('div', { class: 'frow', role: 'option' }, h('span', { class: 'frow__check' }, check), h('span', { class: 'frow__name' }, ico, label), size, date, status, h('span', { class: 'frow__more' }, more));
      el.__refs = { check, ico, label, more, size, date, status, badge: null, badgeKey: '', iconKey: '' };
    }
    return el;
  }

  function bindRow(el, item, index) {
    const r = el.__refs;
    el.id = `fitem-${index}`;
    const selected = selection.has(item.key);
    el.setAttribute('aria-selected', String(selected));
    el.classList.toggle('is-selected', selected);
    el.classList.toggle('is-focused', index === focusIndex);
    el.classList.toggle('is-folder', item.type === 'folder');
    el.classList.toggle('is-corrupt', item.status === 'corrupt');
    r.check.checked = selected;
    r.check.setAttribute('aria-label', `Select ${item.name}`);
    r.more.setAttribute('aria-label', `Actions for ${item.name}`);
    const iconName = item.type === 'folder' ? 'folder' : fileIconName(item.mime, item.name);
    if (r.iconKey !== iconName) {
      r.iconKey = iconName;
      r.ico.dataset.kind = item.type === 'folder' ? 'folder' : fileKind(item.mime, item.name);
      r.ico.replaceChildren(icon(iconName, { size: layout === 'grid' ? 32 : 16 }));
    }
    text(r.label, item.name);
    r.label.title = item.name;
    if (layout === 'grid') {
      text(r.meta, item.type === 'folder' ? 'Folder' : formatBytes(item.size));
    } else {
      text(r.size, item.type === 'folder' ? '—' : formatBytes(item.size));
      text(r.date, formatDate(item.modified));
      r.date.title = formatDateTime(item.modified);
    }
    if (item.type === 'file') {
      if (!r.badge) {
        r.badge = statusBadge(item.status);
        r.status.replaceChildren(r.badge);
      } else r.badge = updateStatusBadge(r.badge, item.status, r.badgeKey === item.key);
      r.badgeKey = item.key;
    } else if (r.badge) {
      r.status.replaceChildren();
      r.badge = null;
      r.badgeKey = '';
    }
  }

  function buildList() {
    vlist?.destroy();
    vlist = new VirtualList({
      scroller,
      itemHeight: layout === 'grid' ? GRID_TILE_H : LIST_ROW_H,
      minItemWidth: layout === 'grid' ? GRID_MIN_W : 0,
      gap: layout === 'grid' ? GRID_GAP : 0,
      overscan: layout === 'grid' ? 2 : 8,
      createItem: createRow,
      updateItem: bindRow,
    });
    vlist.setItems(items);
  }
  buildList();

  function setLayout(v) {
    if (v === layout) return;
    layout = v;
    storageSet('kioku.layout', layout);
    page.classList.toggle('files--grid', layout === 'grid');
    page.classList.toggle('files--list', layout === 'list');
    buildList();
    syncActiveDescendant();
  }

  function setSort(key) {
    sort = sort.key === key ? { key, dir: sort.dir === 'asc' ? 'desc' : 'asc' } : { key, dir: key === 'modified' || key === 'size' ? 'desc' : 'asc' };
    storageSet('kioku.sort', sort);
    resort();
  }

  /** Re-sort in place: focus follows its item, the range anchor does not survive a reorder. */
  function resort() {
    const focusedKey = items[focusIndex]?.key;
    applySort();
    focusIndex = focusedKey ? items.findIndex((i) => i.key === focusedKey) : -1;
    anchorIndex = -1;
    vlist.setItems(items);
    syncActiveDescendant();
  }

  function applySort() {
    items.sort((a, b) => compare(a, b, sort.key, sort.dir));
    for (const [key, cell] of Object.entries(headCells)) {
      const active = key === sort.key;
      cell.setAttribute('aria-sort', active ? (sort.dir === 'asc' ? 'ascending' : 'descending') : 'none');
      cell.classList.toggle('is-sorted', active);
      cell.querySelector('.colhead__arrow').replaceChildren(active ? icon(sort.dir === 'asc' ? 'arrow-up' : 'arrow-down', { size: 12 }) : '');
    }
    const s = SORTS.find((x) => x.key === sort.key);
    sortBtn.querySelector('.btn__label').textContent = `Sort: ${s.label}`;
    sortBtn.replaceChild(icon(sort.dir === 'asc' ? 'arrow-up' : 'arrow-down', { size: 14 }), sortBtn.querySelector('svg'));
  }

  // ───────── selection ─────────
  function selectedItems() {
    return items.filter((i) => selection.has(i.key));
  }

  function selectionChanged() {
    const n = selection.size;
    bulk.hidden = n === 0;
    page.classList.toggle('has-selection', n > 0);
    text(bulkCount, `${formatNumber(n)} selected`);
    selectAll.checked = n > 0 && n === items.length;
    selectAll.indeterminate = n > 0 && n < items.length;
    vlist.refresh();
  }

  function clearSelection() {
    selection.clear();
    anchorIndex = -1;
    selectionChanged();
  }

  function selectRange(from, to, additive) {
    if (!additive) selection.clear();
    const [a, b] = from < to ? [from, to] : [to, from];
    for (let i = Math.max(0, a); i <= b && i < items.length; i++) selection.add(items[i].key);
  }

  /** Ctrl/Cmd+click toggles, Shift+click extends the range from the anchor (additive with Ctrl/Cmd). */
  function modifierSelect(index, e) {
    const item = items[index];
    if (!item) return;
    if (e.shiftKey && anchorIndex >= 0) {
      selectRange(anchorIndex, index, true);
    } else {
      if (selection.has(item.key)) selection.delete(item.key);
      else selection.add(item.key);
      anchorIndex = index;
    }
    setFocus(index, false);
    selectionChanged();
  }

  function toggleIndex(index, shift) {
    const item = items[index];
    if (!item) return;
    if (shift && anchorIndex >= 0) selectRange(anchorIndex, index, true);
    else {
      if (selection.has(item.key)) selection.delete(item.key);
      else selection.add(item.key);
      anchorIndex = index;
    }
    setFocus(index, false);
    selectionChanged();
  }

  selectAll.addEventListener('change', () => {
    if (selectAll.checked) for (const i of items) selection.add(i.key);
    else selection.clear();
    selectionChanged();
  });

  function syncActiveDescendant() {
    if (focusIndex >= 0 && focusIndex < items.length) scroller.setAttribute('aria-activedescendant', `fitem-${focusIndex}`);
    else scroller.removeAttribute('aria-activedescendant');
  }

  function setFocus(index, scroll = true) {
    const prev = focusIndex;
    focusIndex = Math.max(-1, Math.min(index, items.length - 1));
    if (scroll && focusIndex >= 0) vlist.scrollToIndex(focusIndex);
    vlist.refreshIndex(prev);
    vlist.refreshIndex(focusIndex);
    syncActiveDescendant();
  }

  // ───────── pointer & keyboard ─────────
  // A plain click opens (folder → navigate, file → preview). Selection is explicit: the checkbox,
  // Ctrl/Cmd+click, Shift+click, or right-click. The "more" button only opens the menu.
  scroller.addEventListener('click', (e) => {
    const index = vlist.indexOf(e.target);
    if (index < 0) {
      if (e.target === scroller || e.target.classList.contains('vlist')) clearSelection();
      return;
    }
    const item = items[index];
    if (e.target.closest('.frow__morebtn')) {
      e.stopPropagation();
      setFocus(index, false);
      const sel = selectedItems();
      showMenu(sel.length > 1 && selection.has(item.key) ? bulkMenu(sel) : itemMenu(item), { anchor: e.target.closest('button') });
      return;
    }
    if (e.target.closest('.frow__check, .ftile__check')) {
      toggleIndex(index, e.shiftKey);
      return;
    }
    if (e.ctrlKey || e.metaKey || e.shiftKey) {
      e.preventDefault();
      modifierSelect(index, e);
      return;
    }
    setFocus(index, false);
    openItem(item);
  });

  scroller.addEventListener('contextmenu', (e) => {
    const index = vlist.indexOf(e.target);
    if (index < 0) return;
    e.preventDefault();
    const item = items[index];
    if (!selection.has(item.key)) {
      selection.clear();
      selection.add(item.key);
      anchorIndex = index;
      selectionChanged();
    }
    setFocus(index, false);
    const sel = selectedItems();
    showMenu(sel.length > 1 ? bulkMenu(sel) : itemMenu(item), { point: { x: e.clientX, y: e.clientY } });
  });

  scroller.addEventListener('keydown', (e) => {
    if (e.target !== scroller) return;
    const cols = vlist.cols || 1;
    const pageRows = Math.max(1, Math.floor(scroller.clientHeight / vlist.rowHeight) - 1);
    let next = -1;
    const cur = focusIndex < 0 ? -1 : focusIndex;
    switch (e.key) {
      case 'ArrowDown':
        next = cur < 0 ? 0 : cur + cols;
        break;
      case 'ArrowUp':
        if (e.altKey) {
          e.preventDefault();
          goUp();
          return;
        }
        next = cur < 0 ? 0 : cur - cols;
        break;
      case 'ArrowRight':
        if (layout !== 'grid') return;
        next = cur + 1;
        break;
      case 'ArrowLeft':
        if (layout !== 'grid') return;
        next = cur - 1;
        break;
      case 'Home':
        next = 0;
        break;
      case 'End':
        next = items.length - 1;
        break;
      case 'PageDown':
        next = cur + pageRows * cols;
        break;
      case 'PageUp':
        next = cur - pageRows * cols;
        break;
      case 'Enter':
        if (items[cur]) {
          e.preventDefault();
          openItem(items[cur]);
        }
        return;
      case ' ':
        if (items[cur]) {
          e.preventDefault();
          toggleIndex(cur, e.shiftKey);
        }
        return;
      case 'Delete': {
        const sel = selectedItems();
        const target = sel.length ? sel : items[cur] ? [items[cur]] : [];
        if (target.length) {
          e.preventDefault();
          deleteItems(target);
        }
        return;
      }
      case 'F2':
        if (items[cur]) {
          e.preventDefault();
          renameItem(items[cur]);
        }
        return;
      case 'Backspace':
        e.preventDefault();
        goUp();
        return;
      case 'Escape':
        if (selection.size) {
          e.preventDefault();
          clearSelection();
        }
        return;
      case 'ContextMenu':
      case 'F10':
        if (e.key === 'F10' && !e.shiftKey) return;
        if (items[cur]) {
          e.preventDefault();
          const el = vlist.elementAt(cur);
          const sel = selectedItems();
          const rect = (el ?? scroller).getBoundingClientRect();
          showMenu(sel.length > 1 && selection.has(items[cur].key) ? bulkMenu(sel) : itemMenu(items[cur]), { anchor: scroller, point: { x: rect.left + 56, y: Math.min(rect.bottom, window.innerHeight - 8) } });
        }
        return;
      case 'a':
      case 'A':
        if (e.ctrlKey || e.metaKey) {
          e.preventDefault();
          for (const i of items) selection.add(i.key);
          selectionChanged();
        }
        return;
      default:
        return;
    }
    if (next < 0 && cur < 0) next = 0;
    if (!items.length) return;
    e.preventDefault();
    next = Math.max(0, Math.min(items.length - 1, next));
    if (e.shiftKey) {
      if (anchorIndex < 0) anchorIndex = cur < 0 ? next : cur;
      selectRange(anchorIndex, next, false);
      setFocus(next);
      selectionChanged();
    } else {
      setFocus(next);
    }
  });

  scroller.addEventListener('focus', () => {
    if (focusIndex < 0 && items.length) setFocus(0, false);
  });

  function onGlobalKey(e) {
    if (e.key === '/' && !e.ctrlKey && !e.metaKey && !e.altKey && !e.target.closest('input, textarea, select, [contenteditable], dialog')) {
      e.preventDefault();
      searchInput.focus();
    }
  }
  document.addEventListener('keydown', onGlobalKey);

  function goUp() {
    if (searchQuery) return;
    if (!listing?.folder) return;
    setNavDirection('back');
    navigate(listing.folder.parent_id ? `/files/${listing.folder.parent_id}` : '/files');
  }

  // ───────── menus ─────────
  function itemMenu(item) {
    if (item.type === 'folder') {
      return [
        { label: 'Open', icon: 'folder-open', onSelect: () => openItem(item) },
        { label: 'Download as ZIP', icon: 'download', onSelect: () => downloadUrl(`/api/folders/${encodeURIComponent(item.id)}/zip`) },
        { label: 'Share…', icon: 'link', onSelect: () => openShareDialog({ kind: 'folder', id: item.id, name: item.name }) },
        { separator: true },
        { label: 'Rename…', icon: 'pencil', hint: 'F2', onSelect: () => renameItem(item) },
        { label: 'Move…', icon: 'folder-move', onSelect: () => moveItems([item]) },
        { separator: true },
        { label: 'Delete…', icon: 'trash', danger: true, hint: 'Del', onSelect: () => deleteItems([item]) },
      ];
    }
    const corrupt = item.status === 'corrupt';
    return [
      { label: 'Preview', icon: 'eye', disabled: corrupt, onSelect: () => openItem(item) },
      { label: 'Download', icon: 'download', disabled: corrupt, onSelect: () => downloadFile(item) },
      { label: 'Share…', icon: 'link', onSelect: () => openShareDialog({ kind: 'file', id: item.id, name: item.name }) },
      { separator: true },
      { label: 'Rename…', icon: 'pencil', hint: 'F2', onSelect: () => renameItem(item) },
      { label: 'Move…', icon: 'folder-move', onSelect: () => moveItems([item]) },
      { label: 'Details', icon: 'info', onSelect: () => showDetails(item) },
      { label: verifyLabel(item.raw), icon: 'shield-check', disabled: item.status === 'verifying', onSelect: () => verifyAgain(item) },
      { separator: true },
      { label: 'Delete…', icon: 'trash', danger: true, hint: 'Del', onSelect: () => deleteItems([item]) },
    ];
  }

  function bulkMenu(sel) {
    return [
      { heading: `${formatNumber(sel.length)} selected` },
      { label: 'Move…', icon: 'folder-move', onSelect: () => moveItems(sel) },
      { label: 'Delete…', icon: 'trash', danger: true, onSelect: () => deleteItems(sel) },
    ];
  }

  // ───────── actions ─────────
  function openItem(item) {
    if (!item) return;
    if (item.type === 'folder') {
      selection.clear();
      setNavDirection('forward');
      navigate(`/files/${item.id}`);
      return;
    }
    if (item.status === 'corrupt') {
      toast.error('This file failed its integrity check and cannot be opened.');
      return;
    }
    const files = items.filter((i) => i.type === 'file');
    const index = files.indexOf(item);
    openViewer({
      files: files.map((f) => f.raw),
      index,
      source: ownerSource,
      originFor: (i) => {
        const idx = items.indexOf(files[i]);
        return idx >= 0 ? vlist.elementAt(idx) : null;
      },
      onIndexChange: (i) => {
        const idx = items.indexOf(files[i]);
        if (idx >= 0) setFocus(idx);
      },
    });
  }

  function downloadFile(item) {
    if (item.status === 'corrupt') {
      toast.error('This file failed its integrity check and cannot be downloaded.');
      return;
    }
    downloadUrl(ownerSource.downloadUrl(item.raw));
  }

  async function newFolder() {
    const folder = await promptDialog({
      title: 'New folder',
      label: 'Folder name',
      confirmLabel: 'Create',
      onSubmit: (name) => post('/api/folders', folderId ? { parent_id: folderId, name } : { name }),
    });
    if (!folder || typeof folder !== 'object') return;
    toast.success(`Created “${folder.name}”`);
    if (!searchQuery) {
      items.push(toItem('folder', folder));
      applySort();
      vlist.setItems(items);
      const idx = items.findIndex((i) => i.key === `d:${folder.id}`);
      selection.clear();
      selection.add(`d:${folder.id}`);
      anchorIndex = idx;
      setFocus(idx);
      selectionChanged();
      updateStateLayer();
    }
  }

  /**
   * Apply fresh server data to `item`. A background reload may have replaced the listed objects
   * while a dialog was open, so the entry now listed under the same key is updated too.
   * Returns that entry (undefined when it is no longer listed).
   */
  function applyRaw(item, raw) {
    const next = toItem(item.type, raw);
    const cur = items.find((i) => i.key === item.key);
    if (cur && cur !== item) Object.assign(cur, next);
    Object.assign(item, next);
    return cur;
  }

  async function renameItem(item) {
    const updated = await promptDialog({
      title: item.type === 'folder' ? 'Rename folder' : 'Rename file',
      label: 'Name',
      value: item.name,
      selectStem: item.type === 'file',
      confirmLabel: 'Rename',
      onSubmit: (name) => {
        if (name === item.name) return item.raw;
        return patch(item.type === 'folder' ? `/api/folders/${encodeURIComponent(item.id)}` : `/api/files/${encodeURIComponent(item.id)}`, { name });
      },
    });
    if (!updated || typeof updated !== 'object' || updated.name === item.name) return;
    const cur = applyRaw(item, updated);
    resort();
    if (cur) setFocus(items.indexOf(cur));
    toast.success(`Renamed to “${updated.name}”`);
  }

  async function moveItems(list) {
    if (!list.length) return;
    const excludeIds = new Set(list.filter((i) => i.type === 'folder').map((i) => i.id));
    const target = await pickFolder({ title: list.length === 1 ? `Move “${list[0].name}”` : `Move ${pluralize(list.length, 'item')}`, startId: folderId, excludeIds });
    if (!target) return;
    const queue = [...list];
    let ok = 0;
    const failures = [];
    const worker = async () => {
      while (queue.length) {
        const item = queue.shift();
        const parentOf = item.type === 'folder' ? item.raw.parent_id : item.raw.folder_id;
        if ((parentOf ?? null) === target.id) {
          ok++;
          continue;
        }
        try {
          if (item.type === 'folder') await patch(`/api/folders/${encodeURIComponent(item.id)}`, { parent_id: target.id });
          else await patch(`/api/files/${encodeURIComponent(item.id)}`, { folder_id: target.id });
          ok++;
        } catch (err) {
          failures.push({ item, err });
        }
      }
    };
    await Promise.all(Array.from({ length: Math.min(4, list.length) }, worker));
    if (signal.aborted) return;
    if (ok) toast.success(`Moved ${pluralize(ok, 'item')} to “${target.name}”`);
    if (failures.length) {
      const first = failures[0];
      toast.error(failures.length === 1 ? `Could not move “${first.item.name}”: ${errorMessage(first.err)}` : `${pluralize(failures.length, 'item')} could not be moved. First error: ${errorMessage(first.err)}`);
    }
    clearSelection();
    reload();
  }

  async function deleteItems(list) {
    if (!list.length) return;
    const folders = list.filter((i) => i.type === 'folder');
    const files = list.filter((i) => i.type === 'file');
    const what = list.length === 1 ? `“${list[0].name}”` : pluralize(list.length, 'item');
    const ok = await confirmDialog({
      title: `Delete ${what}?`,
      message: folders.length ? 'Folders are deleted together with everything inside them. Share links to these items stop working.' : 'Share links to deleted files stop working.',
      details: 'This cannot be undone.',
      confirmLabel: 'Delete',
      danger: true,
      icon: 'trash',
    });
    if (!ok) return;
    try {
      await post('/api/fs/delete', { file_ids: files.map((f) => f.id), folder_ids: folders.map((f) => f.id) });
    } catch (err) {
      toast.error(err);
      reload();
      return;
    }
    if (signal.aborted) return;
    const gone = new Set(list.map((i) => i.key));
    items = items.filter((i) => !gone.has(i.key));
    for (const k of gone) selection.delete(k);
    focusIndex = Math.min(focusIndex, items.length - 1);
    anchorIndex = -1;
    vlist.setItems(items);
    selectionChanged();
    updateStateLayer();
    syncActiveDescendant();
    refreshUsageSoon(200);
    toast.success(`Deleted ${what}`);
  }

  async function verifyAgain(item) {
    if (!(await confirmVerify(item.raw))) return false;
    try {
      const file = await post(`/api/files/${encodeURIComponent(item.id)}/verify`);
      applyRaw(item, file);
      vlist.refresh();
      toast.info(`Re-verifying “${item.name}”…`);
      pollDelay = 1500;
      schedulePoll();
    } catch (err) {
      toast.error(err);
    }
    return true;
  }

  async function showDetails(item) {
    const bodyEl = h('div', { class: 'details-sheet' }, h('div', { class: 'details-sheet__loading' }, spinner(24)));
    const dlBtn = { label: 'Download', icon: 'download', variant: 'secondary', onClick: () => { downloadFile(item); return false; } };
    const verifyBtn = {
      label: verifyLabel(item.raw),
      icon: 'shield-check',
      variant: 'ghost',
      onClick: async () => {
        if (await verifyAgain(item)) render(item.raw);
        return false;
      },
    };
    const { closed } = openDialog({ title: item.name, description: 'File details', content: bodyEl, size: 'md', className: 'dialog--sheet', actions: [verifyBtn, dlBtn, { label: 'Close', submit: true }] });
    let alive = true;
    closed.then(() => {
      alive = false;
    });

    let backends = null; // admins only: id → backend, for the storage line
    function render(file) {
      const bytes = `${formatBytes(file.size)} (${formatNumber(file.size)} bytes)`;
      const method = file.status === 'verified' ? verifyMethodText(file) : null;
      const sha = hashValue(file.sha256, 'Copy SHA-256');
      mountEl(
        bodyEl,
        h('div', { class: 'details-sheet__hero' }, h('span', { class: 'ficon ficon--lg', dataset: { kind: fileKind(file.mime, file.name) } }, icon(fileIconName(file.mime, file.name), { size: 22 })), h('div', { class: 'details-sheet__status' }, statusBadge(file.status), file.verified_at ? h('span', { class: 'muted' }, `checked ${formatDateTime(file.verified_at)}`) : null)),
        detailList([
          method ? ['Integrity', method] : null,
          ['Size', bytes],
          ['Type', h('code', null, file.mime)],
          ['Uploaded', formatDateTime(file.created_at)],
          backends ? ['Storage', backends.get(file.backend)?.name ?? file.backend] : null,
          ['Downloads', formatNumber(file.download_count)],
          ['Chunk size', formatBytes(file.chunk_size)],
          ['SHA-256', file.sha256 && isBucketVerified(file) ? h('div', null, sha, h('div', { class: 'muted' }, '(computed by the uploader)')) : sha],
          ['Root hash (BLAKE3)', hashValue(file.root_hash, 'Copy root hash')],
        ]),
      );
    }

    try {
      const [file, names] = await Promise.all([get(`/api/files/${encodeURIComponent(item.id)}`), isAdmin() ? storageBackends().catch(() => new Map()) : null]);
      backends = names;
      if (!alive) return;
      applyRaw(item, file);
      vlist.refresh();
      render(file);
    } catch (err) {
      if (alive) mountEl(bodyEl, errorState(err));
    }
  }

  // ───────── uploads & drag-and-drop ─────────
  function startUploads(entries) {
    if (!entries.length) {
      toast.info('Nothing to upload — the selection contained no files.');
      return;
    }
    const { added, skipped, resumed } = uploads.addFiles(entries, folderId);
    const parts = [];
    if (added) parts.push(`Uploading ${pluralize(added, 'file')}`);
    if (resumed) parts.push(`resuming ${pluralize(resumed, 'file')}`);
    if (skipped) parts.push(`${pluralize(skipped, 'file')} already in progress`);
    if (parts.length) toast.info(parts.join(' · '));
  }

  fileInput.addEventListener('change', () => {
    startUploads(fromFileList(fileInput.files));
    fileInput.value = '';
  });
  dirInput.addEventListener('change', () => {
    startUploads(fromFileList(dirInput.files));
    dirInput.value = '';
  });

  // Drag-over: a full-window opaque overlay that hosts the energized signal field (only while shown).
  // A drop fires a burst from the drop point while the overlay fades out.
  let dropField = null;
  let dropLeaving = 0;
  function showDrop() {
    if (dropLeaving) {
      clearTimeout(dropLeaving);
      dropLeaving = 0;
      dropOverlay.classList.remove('is-leaving');
    }
    if (!dropOverlay.hidden) return;
    dropOverlay.hidden = false;
    dropField = new SignalField(dropStage, { drag: true });
  }
  function hideDrop() {
    clearTimeout(dropLeaving);
    dropLeaving = 0;
    dropOverlay.classList.remove('is-leaving');
    dropOverlay.hidden = true;
    dropField?.destroy();
    dropField = null;
  }
  function dropBurst(x, y) {
    if (!dropField || matchMedia('(prefers-reduced-motion: reduce)').matches) {
      hideDrop();
      return;
    }
    dropField.burst(x, y);
    dropOverlay.classList.add('is-leaving');
    dropLeaving = setTimeout(hideDrop, 650);
  }
  const WINDOW_DRAG_EVENTS = ['dragenter', 'dragleave', 'drop'];
  const onWindowDrag = (e) => {
    // Under a modal dialog the overlay is inert: it never sees the dragleave/drop that would hide it.
    if (document.querySelector('dialog[open]')) hideDrop();
    else if (e.type === 'dragenter' && dragHasFiles(e)) showDrop();
  };
  for (const type of WINDOW_DRAG_EVENTS) window.addEventListener(type, onWindowDrag);
  dropOverlay.addEventListener('dragover', (e) => {
    e.preventDefault();
    e.dataTransfer.dropEffect = 'copy';
    dropField?.pointer(e.clientX, e.clientY);
  });
  dropOverlay.addEventListener('dragleave', (e) => {
    if (!e.relatedTarget || !dropOverlay.contains(e.relatedTarget)) hideDrop();
  });
  dropOverlay.addEventListener('drop', (e) => {
    e.preventDefault();
    dropBurst(e.clientX, e.clientY);
    if (!dragHasFiles(e)) return;
    let closeToast = null;
    const slow = setTimeout(() => {
      closeToast = toast.info('Reading dropped folders…', { duration: 0 });
    }, 400);
    fromDataTransfer(e.dataTransfer)
      .then((entries) => startUploads(entries))
      .catch((err) => toast.error(`Could not read the dropped items: ${err?.message || err}`))
      .finally(() => {
        clearTimeout(slow);
        closeToast?.();
      });
  });

  // ───────── data ─────────
  function updateCrumbs() {
    const parts = [];
    if (searchQuery) {
      parts.push(
        h('span', { class: 'crumb crumb--current', 'aria-current': 'page' }, icon('search', { size: 14 }), `Results for “${searchQuery}”`),
        button({
          label: 'Clear search',
          icon: 'x',
          size: 'sm',
          variant: 'ghost',
          onClick: () => {
            searchInput.value = '';
            runSearch('');
          },
        }),
      );
    } else {
      const chain = listing?.breadcrumbs ?? [];
      const home = chain.length ? h('a', { class: 'crumb', href: '/files' }, icon('home', { size: 14 }), 'My files') : h('span', { class: 'crumb crumb--current', 'aria-current': 'page' }, icon('home', { size: 14 }), 'My files');
      parts.push(home);
      chain.forEach((b, i) => {
        parts.push(icon('chevron-right', { size: 12, className: 'crumb__sep' }));
        if (i === chain.length - 1) parts.push(h('span', { class: 'crumb crumb--current', 'aria-current': 'page', title: b.name }, b.name));
        else parts.push(h('a', { class: 'crumb', href: `/files/${b.id}`, title: b.name }, b.name));
      });
    }
    mountEl(crumbs, parts);
  }

  function updateCount() {
    const folders = items.filter((i) => i.type === 'folder').length;
    const files = items.length - folders;
    const bytes = items.reduce((s, i) => s + i.size, 0);
    text(countEl, items.length ? `${pluralize(folders, 'folder')} · ${pluralize(files, 'file')} · ${formatBytes(bytes)}` : '');
  }

  function updateStateLayer() {
    updateCount();
    if (items.length) {
      stateLayer.replaceChildren();
      stateLayer.hidden = true;
      return;
    }
    stateLayer.hidden = false;
    if (searchQuery) {
      mountEl(stateLayer, emptyState({ icon: 'search', title: 'No matches', text: `Nothing in your files matches “${searchQuery}”.` }));
    } else {
      mountEl(
        stateLayer,
        emptyState({
          icon: 'cloud-upload',
          title: listing?.folder ? 'This folder is empty' : 'No files yet',
          text: 'Drag files or folders anywhere here, or use the buttons below. Every upload is verified end-to-end.',
          actions: [button({ label: 'Upload files', icon: 'upload', variant: 'primary', onClick: () => fileInput.click() }), button({ label: 'Upload folder', icon: 'folder-up', onClick: () => dirInput.click() })],
        }),
      );
    }
  }

  function setItems(next, { keepScroll = true } = {}) {
    const focusedKey = items[focusIndex]?.key;
    items = next;
    applySort();
    const keys = new Set(items.map((i) => i.key));
    for (const k of [...selection]) if (!keys.has(k)) selection.delete(k);
    focusIndex = focusedKey ? items.findIndex((i) => i.key === focusedKey) : -1;
    anchorIndex = -1;
    if (!keepScroll) scroller.scrollTop = 0;
    loadingShown = false;
    vlist.setItems(items);
    selectionChanged();
    updateStateLayer();
    syncActiveDescendant();
    schedulePoll();
  }

  function showLoading() {
    loadingShown = true;
    stateLayer.hidden = false;
    mountEl(stateLayer, skeletonRows(10));
  }

  async function load({ quiet = false } = {}) {
    loadCtrl?.abort(superseded('Listing superseded'));
    loadCtrl = new AbortController();
    const s = loadCtrl.signal;
    if (!quiet) {
      // A fresh (non-background) load is a new listing: nothing from before stays selected.
      clearSelection();
      showLoading();
    }
    try {
      if (searchQuery) {
        const res = await get(`/api/fs/search${qs({ q: searchQuery })}`, { signal: s });
        if (s.aborted || signal.aborted) return;
        updateCrumbs();
        setItems([...res.folders.map((f) => toItem('folder', f)), ...res.files.map((f) => toItem('file', f))], { keepScroll: quiet });
        setTitle(`Search: ${searchQuery}`);
      } else {
        const res = await get(`/api/fs${qs({ folder_id: folderId })}`, { signal: s });
        if (s.aborted || signal.aborted) return;
        listing = res;
        updateCrumbs();
        setItems([...res.folders.map((f) => toItem('folder', f)), ...res.files.map((f) => toItem('file', f))], { keepScroll: quiet });
        setTitle(res.folder ? res.folder.name : 'My files');
      }
    } catch (err) {
      if (err.name === 'AbortError' || s.aborted || signal.aborted) return;
      // A failed background refresh keeps the current listing; under the skeleton there is none to keep.
      if (quiet && !loadingShown) return;
      loadingShown = false;
      items = [];
      focusIndex = -1;
      vlist.setItems(items);
      clearSelection();
      updateCount();
      syncActiveDescendant();
      stateLayer.hidden = false;
      if (err.status === 404 && !searchQuery) {
        setTitle('Folder not found');
        mountEl(stateLayer, emptyState({ icon: 'folder', title: 'Folder not found', text: 'It may have been deleted or moved.', actions: [linkButton({ label: 'Back to my files', href: '/files', icon: 'home', variant: 'primary' })] }));
      } else {
        mountEl(stateLayer, errorState(err, () => load()));
      }
    }
  }

  const reload = debounce(() => load({ quiet: true }), 150);

  const runSearch = (q) => {
    const next = q.trim();
    if (next === searchQuery) return;
    searchQuery = next;
    load();
  };
  const debouncedSearch = debounce(runSearch, 250);
  searchInput.addEventListener('input', () => debouncedSearch(searchInput.value));
  searchInput.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && searchInput.value) {
      e.preventDefault();
      e.stopPropagation();
      searchInput.value = '';
      debouncedSearch.cancel();
      runSearch('');
    } else if (e.key === 'Enter') {
      debouncedSearch.cancel();
      runSearch(searchInput.value);
    } else if (e.key === 'ArrowDown' && items.length) {
      e.preventDefault();
      scroller.focus();
    }
  });

  // ───────── verification polling ─────────
  function schedulePoll() {
    clearTimeout(pollTimer);
    const verifying = items.filter((i) => i.type === 'file' && i.status === 'verifying');
    if (!verifying.length) {
      pollDelay = 1500;
      return;
    }
    pollTimer = setTimeout(() => poll(verifying), pollDelay);
  }

  async function poll(verifying) {
    if (signal.aborted) return;
    pollDelay = Math.min(8000, Math.round(pollDelay * 1.5));
    if (verifying.length > 25) {
      await load({ quiet: true });
      return;
    }
    const results = await Promise.allSettled(verifying.map((i) => get(`/api/files/${encodeURIComponent(i.id)}`)));
    if (signal.aborted) return;
    let changed = false;
    results.forEach((r, n) => {
      const item = verifying[n];
      if (r.status === 'fulfilled') {
        if (r.value.status !== item.status) changed = true;
        Object.assign(item, toItem('file', r.value));
      } else if (r.reason?.status === 404) {
        changed = true;
        item.status = 'gone';
      }
    });
    if (verifying.some((i) => i.status === 'gone')) {
      items = items.filter((i) => i.status !== 'gone');
      vlist.setItems(items);
      updateStateLayer();
    } else if (changed) {
      if (sort.key === 'status') resort();
      else vlist.refresh();
    }
    schedulePoll();
  }

  // ───────── live updates ─────────
  const onFilesChanged = debounce(() => {
    pollDelay = 1500;
    load({ quiet: true });
  }, 700);
  const offChanged = on('files-changed', () => onFilesChanged());

  applySort();
  updateCrumbs();
  load();

  // "Share → app" (Web Share Target): the service worker parked the files; queue them into the root.
  if (ctx.query.get('shared') === '1') {
    history.replaceState(null, '', location.pathname);
    takeSharedFiles().then((entries) => {
      if (!entries.length) return;
      uploads.addFiles(entries, null);
      toast.success(`${pluralize(entries.length, 'shared item')} added to uploads`);
    });
  }
  requestAnimationFrame(() => {
    if (!signal.aborted && document.activeElement === document.body) scroller.focus({ preventScroll: true });
  });

  return () => {
    loadCtrl?.abort(superseded('View closed'));
    clearTimeout(pollTimer);
    reload.cancel();
    debouncedSearch.cancel();
    onFilesChanged.cancel();
    offChanged();
    document.removeEventListener('keydown', onGlobalKey);
    vlist?.destroy();
    for (const type of WINDOW_DRAG_EVENTS) window.removeEventListener(type, onWindowDrag);
    hideDrop();
    dropOverlay.remove();
  };
}
