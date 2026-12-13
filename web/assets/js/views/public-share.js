// /s/<token>: public share page (works logged out, no app shell).
import { h, mount as mountEl, text, downloadUrl } from '../dom.js';
import { icon, fileIconName, fileKind } from '../icons.js';
import { get, post, qs, errorMessage } from '../api.js';
import { formatBytes, formatDateTime, formatRelative, pluralize } from '../format.js';
import { navigate } from '../router.js';
import { button, linkButton, emptyState, errorState, skeletonRows, setTitle, hashValue, statusBadge, formError, showError, badge, spinner } from '../components/ui.js';
import { VirtualList } from '../components/vlist.js';
import { openViewer, publicSource } from '../components/preview.js';
import { standaloneBar, passwordField, labeled } from './auth-common.js';

const collator = new Intl.Collator(undefined, { numeric: true, sensitivity: 'base' });
const ROW_H = 44;

export function mount(root, ctx) {
  const token = ctx.params.token;
  const folderParam = ctx.query.get('folder') || null;
  const { signal } = ctx;
  const source = publicSource(token);
  const base = `/api/public/shares/${encodeURIComponent(token)}`;
  const shareHref = (folder) => `/s/${encodeURIComponent(token)}${folder ? `?folder=${encodeURIComponent(folder)}` : ''}`;

  const bar = standaloneBar({ href: '/' });
  const main = h('main', { class: 'share-page__main' });
  root.append(h('div', { class: 'share-page' }, bar.el, main));
  let vlist = null;

  setTitle('Shared with you');

  function loading() {
    mountEl(main, h('div', { class: 'share-card', 'data-solid': '' }, h('div', { class: 'share-card__loading' }, spinner(24))));
  }

  function unavailable() {
    setTitle('Link unavailable');
    mountEl(
      main,
      h(
        'div',
        { class: 'share-card share-card--center', 'data-solid': '' },
        emptyState({
          icon: 'ban',
          title: 'This link is unavailable',
          text: 'The share may have expired, reached its download limit, or been revoked by its owner.',
        }),
      ),
    );
  }

  function metaLine(info) {
    const parts = [h('span', null, 'Shared by ', h('strong', null, info.owner))];
    if (info.expires_at) parts.push(h('span', { title: formatDateTime(info.expires_at) }, `Expires ${formatRelative(info.expires_at)}`));
    return h('p', { class: 'share-card__meta muted' }, parts.map((p, i) => (i ? [h('span', { class: 'dot', 'aria-hidden': 'true' }, '·'), p] : p)));
  }

  // The server withholds the share's name and owner until it is unlocked.
  function renderLocked() {
    setTitle('Password required');
    const pw = passwordField({ autocomplete: 'off', required: true, maxlength: '256' });
    const err = formError();
    const submit = h('button', { type: 'submit', class: 'btn btn--primary', 'data-magnetic': true }, icon('unlock'), h('span', { class: 'btn__label' }, 'Unlock'));
    const form = h('form', { class: 'share-lock__form', novalidate: true }, labeled('Password', pw.wrap, pw.input), err, submit);
    form.addEventListener('submit', async (e) => {
      e.preventDefault();
      showError(err, null);
      if (!pw.input.value) {
        showError(err, 'Enter the password you were given.');
        pw.input.focus();
        return;
      }
      submit.disabled = true;
      submit.classList.add('is-busy');
      try {
        await post(`${base}/unlock`, { password: pw.input.value });
        if (!signal.aborted) start();
      } catch (error) {
        if (signal.aborted) return;
        if (error.status === 404) unavailable();
        else {
          showError(err, error.code === 'wrong_password' ? 'That password is not correct.' : errorMessage(error));
          pw.input.select();
        }
      } finally {
        submit.disabled = false;
        submit.classList.remove('is-busy');
      }
    });
    mountEl(
      main,
      h(
        'section',
        { class: 'share-card share-lock', 'data-solid': '' },
        h('div', { class: 'share-lock__icon' }, icon('lock', { size: 20 })),
        h('h1', { class: 'share-card__title' }, 'This share is protected'),
        h('p', { class: 'muted' }, 'Enter the password you were given to open it.'),
        form,
      ),
    );
    requestAnimationFrame(() => pw.input.focus());
  }

  function renderFile(info) {
    const file = info.file;
    setTitle(file.name);
    const verified = file.status === 'verified';
    const kind = fileKind(file.mime, file.name);
    // Limited shares count every request as a download, so no preview is offered.
    const limited = !!info.limited;
    const actions = verified
      ? [
          limited ? null : button({ label: 'Preview', icon: 'eye', onClick: () => openViewer({ files: [file], index: 0, source }) }),
          linkButton({ label: 'Download', icon: 'download', href: source.downloadUrl(file), download: true, variant: 'primary', magnetic: true }),
        ]
      : [];
    mountEl(
      main,
      h(
        'section',
        { class: 'share-card share-file', 'data-solid': '' },
        h('div', { class: 'share-file__icon ficon ficon--xl', dataset: { kind } }, icon(fileIconName(file.mime, file.name), { size: 32 })),
        h('h1', { class: 'share-card__title share-file__name' }, file.name),
        h('div', { class: 'cluster share-file__badges' }, badge(formatBytes(file.size), 'neutral'), statusBadge(file.status), info.requires_password ? badge('Protected', 'accent', 'lock') : null),
        metaLine(info),
        verified ? null : h('p', { class: 'share-file__note' }, icon('clock', { size: 14 }), file.status === 'corrupt' ? 'This file failed its integrity check and cannot be downloaded.' : 'The file is still being verified. It can be downloaded as soon as verification finishes — refresh in a moment.'),
        h('div', { class: 'share-file__actions' }, actions),
        limited && verified ? h('p', { class: 'share-file__hint muted' }, icon('info', { size: 14 }), 'This link has a limited number of downloads — each download uses one.') : null,
        h('div', { class: 'share-file__hash' }, h('span', { class: 'field__label' }, 'SHA-256 checksum'), hashValue(file.sha256, 'Copy SHA-256')),
      ),
    );
  }

  function createRow() {
    const ico = h('span', { class: 'ficon' });
    const name = h('span', { class: 'truncate' });
    const open = h('button', { type: 'button', class: 'srow__open' }, ico, name);
    const size = h('span', { class: 'srow__size num muted' });
    const status = h('span', { class: 'srow__status' });
    const preview = h('button', { type: 'button', class: 'btn btn--ghost btn--icon btn--sm', 'aria-label': 'Preview', title: 'Preview' }, icon('eye', { size: 14 }));
    const dl = h('a', { class: 'btn btn--ghost btn--icon btn--sm', download: '', 'aria-label': 'Download', title: 'Download' }, icon('download', { size: 14 }));
    const el = h('div', { class: 'srow' }, open, size, status, h('span', { class: 'srow__actions' }, preview, dl));
    el.__refs = { ico, name, open, size, status, preview, dl, iconKey: '' };
    open.addEventListener('click', () => el.__item && activate(el.__item));
    preview.addEventListener('click', () => el.__item && activate(el.__item));
    return el;
  }

  let currentFiles = [];
  let limited = false;
  function activate(item) {
    if (item.type === 'folder') {
      navigate(shareHref(item.raw.id));
      return;
    }
    if (limited) {
      downloadUrl(source.downloadUrl(item.raw));
      return;
    }
    const index = currentFiles.indexOf(item.raw);
    openViewer({ files: currentFiles, index: Math.max(0, index), source });
  }

  function bindRow(el, item) {
    el.__item = item;
    const r = el.__refs;
    const iconName = item.type === 'folder' ? 'folder' : fileIconName(item.raw.mime, item.raw.name);
    if (r.iconKey !== iconName) {
      r.iconKey = iconName;
      r.ico.dataset.kind = item.type === 'folder' ? 'folder' : fileKind(item.raw.mime, item.raw.name);
      r.ico.replaceChildren(icon(iconName));
    }
    text(r.name, item.raw.name);
    r.open.title = item.type === 'folder' ? `Open ${item.raw.name}` : limited ? `Download ${item.raw.name}` : `Preview ${item.raw.name}`;
    text(r.size, item.type === 'folder' ? '' : formatBytes(item.raw.size));
    const verified = item.type === 'file' && item.raw.status === 'verified';
    r.status.replaceChildren(item.type === 'file' && !verified ? statusBadge(item.raw.status) : '');
    r.preview.hidden = !verified || limited;
    r.dl.hidden = !verified;
    if (verified) r.dl.href = source.downloadUrl(item.raw);
    else r.dl.removeAttribute('href');
    r.open.disabled = item.type === 'file' && !verified;
  }

  async function renderFolder(info) {
    const crumbs = h('nav', { class: 'crumbs', 'aria-label': 'Breadcrumbs' });
    const zipBtn = linkButton({ label: 'Download all (.zip)', icon: 'download', href: `${base}/zip${qs({ folder_id: folderParam })}`, download: true, variant: 'primary' });
    const countEl = h('span', { class: 'muted num' });
    const scroller = h('div', { class: 'share-list__scroller', role: 'list', 'aria-label': 'Shared items' });
    const stateEl = h('div', { class: 'share-list__state' }, skeletonRows(6));
    mountEl(
      main,
      h(
        'section',
        { class: 'share-card share-folder', 'data-solid': '' },
        h('div', { class: 'share-folder__head' }, h('div', { class: 'share-folder__icon ficon ficon--lg', dataset: { kind: 'folder' } }, icon('folder', { size: 22 })), h('div', { class: 'share-folder__titles' }, h('h1', { class: 'share-card__title' }, info.name), metaLine(info)), zipBtn),
        h('div', { class: 'share-folder__bar' }, crumbs, h('span', { class: 'spacer' }), countEl),
        h('div', { class: 'share-list' }, scroller, stateEl),
      ),
    );
    setTitle(info.name);
    try {
      const listing = await get(`${base}/fs${qs({ folder_id: folderParam })}`, { signal });
      if (signal.aborted) return;
      const chain = listing.breadcrumbs || [];
      const parts = [];
      chain.forEach((b, i) => {
        if (i) parts.push(icon('chevron-right', { size: 14, className: 'crumb__sep' }));
        const label = i === 0 ? [icon('folder', { size: 14 }), b.name] : [b.name];
        if (i === chain.length - 1) parts.push(h('span', { class: 'crumb crumb--current', 'aria-current': 'page', title: b.name }, label));
        else parts.push(h('a', { class: 'crumb', href: shareHref(i === 0 ? null : b.id), title: b.name }, label));
      });
      mountEl(crumbs, parts);
      if (chain.length > 1) {
        text(zipBtn.querySelector('.btn__label'), 'Download folder (.zip)');
        setTitle(`${chain[chain.length - 1].name} · ${info.name}`);
      }

      const folders = [...listing.folders].sort((a, b) => collator.compare(a.name, b.name)).map((raw) => ({ type: 'folder', raw }));
      const files = [...listing.files].sort((a, b) => collator.compare(a.name, b.name));
      currentFiles = files.filter((f) => f.status === 'verified');
      const items = [...folders, ...files.map((raw) => ({ type: 'file', raw }))];
      const bytes = files.reduce((s, f) => s + f.size, 0);
      text(countEl, `${pluralize(folders.length, 'folder')} · ${pluralize(files.length, 'file')} · ${formatBytes(bytes)}`);
      if (!items.length) {
        mountEl(stateEl, emptyState({ icon: 'folder', title: 'This folder is empty' }));
        zipBtn.hidden = true;
        return;
      }
      stateEl.hidden = true;
      scroller.style.height = `${Math.min(items.length * ROW_H, 560)}px`;
      vlist = new VirtualList({ scroller, itemHeight: ROW_H, overscan: 6, createItem: createRow, updateItem: bindRow });
      vlist.setItems(items);
    } catch (err) {
      if (err.name === 'AbortError' || signal.aborted) return;
      if (err.status === 401) renderLocked();
      else if (err.status === 404) {
        if (folderParam) mountEl(stateEl, emptyState({ icon: 'folder', title: 'Folder not found', text: 'This folder is not part of the share.', actions: [linkButton({ label: 'Back to share', href: shareHref(null) })] }));
        else unavailable();
      } else mountEl(stateEl, errorState(err, () => start()));
    }
  }

  async function start() {
    vlist?.destroy();
    vlist = null;
    loading();
    try {
      const info = await get(base, { signal });
      limited = !!info.limited;
      if (signal.aborted) return;
      if (info.requires_password && !info.unlocked) renderLocked();
      else if (info.kind === 'file' && info.file) renderFile(info);
      else if (info.kind === 'folder') renderFolder(info);
      else unavailable();
    } catch (err) {
      if (err.name === 'AbortError' || signal.aborted) return;
      if (err.status === 404) unavailable();
      else mountEl(main, h('div', { class: 'share-card', 'data-solid': '' }, errorState(err, () => start())));
    }
  }

  start();
  return () => {
    vlist?.destroy();
    bar.dispose();
  };
}
