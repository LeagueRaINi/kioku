// Folder picker dialog for "Move to…". Navigates the user's tree via /api/fs.
import { h, mount } from '../dom.js';
import { icon } from '../icons.js';
import { get, post, qs, errorMessage, superseded } from '../api.js';
import { openDialog, promptDialog } from './dialog.js';
import { button, spinner, emptyState } from './ui.js';
import { toast } from './toast.js';
import { emit } from '../state.js';

/**
 * pickFolder({title, confirmLabel, startId, excludeIds}) → Promise<{id: string|null, name: string} | null>
 * `id: null` = the root ("My files"). Folders in `excludeIds` (and their subtrees) cannot be chosen.
 */
export function pickFolder({ title = 'Move to…', confirmLabel = 'Move here', startId = null, excludeIds = new Set() } = {}) {
  let currentId = startId;
  let currentName = 'My files';
  // False while a listing is loading or failed: `currentId` is then not the folder the user asked for.
  let ready = false;
  let controller = null;

  const crumbs = h('nav', { class: 'picker__crumbs', 'aria-label': 'Location' });
  const list = h('ul', { class: 'picker__list', role: 'listbox', 'aria-label': 'Folders' });
  const status = h('div', { class: 'picker__status' });
  const newBtn = button({ label: 'New folder', icon: 'folder-plus', size: 'sm', variant: 'ghost', onClick: createFolder });
  const content = h('div', { class: 'picker' }, h('div', { class: 'picker__bar' }, crumbs, newBtn), status, list);

  async function load(id) {
    controller?.abort(superseded());
    controller = new AbortController();
    const { signal } = controller;
    ready = false;
    mount(status, h('div', { class: 'picker__loading' }, spinner(20)));
    list.replaceChildren();
    try {
      const listing = await get(`/api/fs${qs({ folder_id: id })}`, { signal });
      currentId = listing.folder ? listing.folder.id : null;
      currentName = listing.folder ? listing.folder.name : 'My files';
      ready = true;
      renderCrumbs(listing.breadcrumbs || []);
      status.replaceChildren();
      const folders = [...listing.folders].sort((a, b) => a.name.localeCompare(b.name, undefined, { numeric: true, sensitivity: 'base' }));
      if (!folders.length) {
        mount(status, h('p', { class: 'picker__empty muted' }, 'No subfolders here.'));
        return;
      }
      list.append(
        ...folders.map((f) => {
          const excluded = excludeIds.has(f.id);
          return h(
            'li',
            { role: 'option', 'aria-selected': 'false', 'aria-disabled': excluded ? 'true' : undefined },
            h(
              'button',
              { type: 'button', class: 'picker__item', disabled: excluded, title: excluded ? 'Cannot move a folder into itself' : `Open ${f.name}`, onClick: () => load(f.id) },
              icon('folder', { className: 'picker__folder-icon' }),
              h('span', { class: 'truncate' }, f.name),
              icon('chevron-right', { size: 14, className: 'picker__chev' }),
            ),
          );
        }),
      );
    } catch (err) {
      if (err.name === 'AbortError') return;
      mount(status, emptyState({ icon: 'alert', tone: 'danger', title: 'Could not load folders', text: errorMessage(err) }));
    }
  }

  function renderCrumbs(breadcrumbs) {
    const parts = [h('button', { type: 'button', class: 'picker__crumb', onClick: () => load(null) }, icon('home', { size: 14 }), 'My files')];
    for (const b of breadcrumbs) {
      parts.push(icon('chevron-right', { size: 14, className: 'picker__sep' }));
      parts.push(h('button', { type: 'button', class: 'picker__crumb', onClick: () => load(b.id) }, b.name));
    }
    mount(crumbs, parts);
    const last = crumbs.lastElementChild;
    if (last) last.setAttribute('aria-current', 'location');
  }

  async function createFolder() {
    if (!ready) return;
    const name = await promptDialog({
      title: 'New folder',
      label: 'Folder name',
      confirmLabel: 'Create',
      onSubmit: (v) => post('/api/folders', currentId ? { parent_id: currentId, name: v } : { name: v }),
    });
    if (name && typeof name === 'object') {
      toast.success(`Created “${name.name}”`);
      emit('files-changed', { folderId: currentId });
      load(name.id);
    }
  }

  const { closed } = openDialog({
    title,
    size: 'md',
    content,
    actions: [
      { label: 'Cancel', variant: 'ghost', value: null },
      { label: confirmLabel, submit: true, icon: 'folder-move', onClick: () => (ready ? { id: currentId, name: currentName } : false) },
    ],
    onClose: () => controller?.abort(superseded('Picker closed')),
  });
  load(startId);
  return closed.then((v) => (v && typeof v === 'object' ? v : null));
}
