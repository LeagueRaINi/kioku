// File preview: a centered popout window in a <dialog> (never full-bleed). Images hug their size,
// text/code scrolls inside a fixed-width window, video is 16:9, audio compact, and anything else
// gets a compact "no preview" window. Used by the Files view, admin files and the public share page.
import { h, mount, text } from '../dom.js';
import { icon, fileIconName } from '../icons.js';
import { get, errorMessage, superseded } from '../api.js';
import { formatBytes, formatNumber } from '../format.js';
import { iconButton, linkButton, spinner, copyButton } from './ui.js';

/** URL source for the signed-in owner (or admin). */
export const ownerSource = {
  downloadUrl: (file, inline = false) => `/api/files/${encodeURIComponent(file.id)}/download${inline ? '?inline=1' : ''}`,
  previewUrl: (file) => `/api/files/${encodeURIComponent(file.id)}/preview`,
  canDownload: (file) => file.status !== 'corrupt',
  blockedReason: (file) => (file.status === 'corrupt' ? 'This file failed its integrity check and cannot be opened.' : ''),
};

/** URL source for a public share. Only verified files can be fetched. */
export function publicSource(token) {
  const base = `/api/public/shares/${encodeURIComponent(token)}/files`;
  return {
    downloadUrl: (file, inline = false) => `${base}/${encodeURIComponent(file.id)}/download${inline ? '?inline=1' : ''}`,
    previewUrl: (file) => `${base}/${encodeURIComponent(file.id)}/preview`,
    canDownload: (file) => !file.status || file.status === 'verified',
    blockedReason: (file) => (file.status && file.status !== 'verified' ? (file.status === 'corrupt' ? 'This file failed its integrity check.' : 'This file is still being verified. Try again shortly.') : ''),
  };
}

export function previewKind(mime = '') {
  if (mime.startsWith('image/')) return 'image';
  if (mime.startsWith('video/')) return 'video';
  if (mime.startsWith('audio/')) return 'audio';
  return 'text';
}

const PREVIEW_LIMIT_LABEL = '512 KiB';
const reducedMotion = matchMedia('(prefers-reduced-motion: reduce)');
const EASE = 'cubic-bezier(0.22, 1, 0.36, 1)';
const isInteractive = (el) => el && el.closest('input, textarea, select, video, audio, [contenteditable]') !== null;

/** FLIP transform that maps `to` (the window) onto `from` (the clicked row/tile). */
function flipFrom(from, to) {
  const sx = Math.max(0.05, from.width / to.width);
  const sy = Math.max(0.05, from.height / to.height);
  const dx = from.left + from.width / 2 - (to.left + to.width / 2);
  const dy = from.top + from.height / 2 - (to.top + to.height / 2);
  return `translate(${dx}px, ${dy}px) scale(${sx}, ${sy})`;
}

/**
 * Open the viewer.
 * @param {{files: object[], index: number, source: typeof ownerSource,
 *          onIndexChange?: (i: number) => void, originFor?: (i: number) => Element|null}} opts
 */
export function openViewer({ files, index = 0, source = ownerSource, onIndexChange, originFor }) {
  if (!files?.length) return null;
  let current = Math.max(0, Math.min(index, files.length - 1));
  let controller = null;
  let closing = false;

  const fileIcon = h('span', { class: 'viewer__icon' });
  const nameEl = h('span', { class: 'viewer__name truncate' });
  const metaEl = h('span', { class: 'viewer__meta num' });
  const copySlot = h('span', { class: 'viewer__slot' });
  const downloadSlot = h('span', { class: 'viewer__slot' });
  const closeBtn = iconButton('x', 'Close preview', () => close(), { size: 'sm' });
  const content = h('div', { class: 'viewer__content' });
  const footer = h('footer', { class: 'viewer__footer', hidden: true });
  const win = h(
    'div',
    { class: 'viewer__window' },
    h('header', { class: 'viewer__header' }, fileIcon, h('div', { class: 'viewer__titles' }, nameEl, metaEl), h('div', { class: 'viewer__actions' }, copySlot, downloadSlot, closeBtn)),
    content,
    footer,
  );
  const prevBtn = iconButton('chevron-left', 'Previous file', () => go(-1), { className: 'viewer__nav viewer__nav--prev', variant: 'secondary' });
  const nextBtn = iconButton('chevron-right', 'Next file', () => go(1), { className: 'viewer__nav viewer__nav--next', variant: 'secondary' });
  const dialog = h('dialog', { class: 'viewer', 'aria-label': 'File preview' }, prevBtn, win, nextBtn);

  function setMeta(parts) {
    text(metaEl, parts.filter((p) => p !== null && p !== undefined && p !== '').join(' · '));
  }

  function go(delta) {
    const next = current + delta;
    if (next < 0 || next >= files.length) return;
    current = next;
    render(true);
    onIndexChange?.(current);
  }

  function downloadAction(file) {
    return source.canDownload(file) ? linkButton({ label: 'Download', icon: 'download', href: source.downloadUrl(file), download: true, size: 'sm' }) : null;
  }

  /** Compact window: icon, name, size, a sentence and Download. */
  function compact(file, title, message) {
    dialog.dataset.kind = 'none';
    mount(
      content,
      h(
        'div',
        { class: 'viewer__none' },
        h('span', { class: 'viewer__none-icon' }, icon(fileIconName(file.mime, file.name), { size: 22 })),
        h('p', { class: 'viewer__none-title' }, title),
        h('p', { class: 'viewer__none-text' }, message),
        source.canDownload(file) ? linkButton({ label: 'Download', icon: 'download', href: source.downloadUrl(file), download: true, variant: 'primary' }) : null,
      ),
    );
  }

  function renderCode(file, preview) {
    const code = h('code');
    // Server-produced, HTML-escaped highlight markup (contract: safe for innerHTML).
    code.innerHTML = preview.html;
    const codeText = code.textContent;
    const lines = codeText.split('\n');
    if (lines.length > 1 && lines[lines.length - 1] === '') lines.pop();
    const gutter = h('pre', { class: 'code-view__gutter', 'aria-hidden': 'true' }, lines.map((_, i) => i + 1).join('\n'));
    const pre = h('pre', { class: 'hl-code code-view__code' }, code);
    dialog.dataset.kind = 'text';
    setMeta([formatBytes(file.size), preview.language, `${formatNumber(lines.length)} ${lines.length === 1 ? 'line' : 'lines'}`]);
    mount(copySlot, copyButton(codeText, { label: 'Copy contents' }));
    mount(content, h('div', { class: 'code-view', tabindex: '0', 'aria-label': 'File contents' }, gutter, pre));
    if (preview.truncated) {
      text(footer, `Showing the first ${PREVIEW_LIMIT_LABEL} — download the file for the full contents.`);
      footer.hidden = false;
    }
  }

  async function render(switching = false) {
    controller?.abort(superseded('Preview switched'));
    controller = new AbortController();
    const { signal } = controller;
    const file = files[current];
    const kind = previewKind(file.mime);

    mount(fileIcon, icon(fileIconName(file.mime, file.name)));
    text(nameEl, file.name);
    nameEl.title = file.name;
    setMeta([formatBytes(file.size)]);
    copySlot.replaceChildren();
    mount(downloadSlot, downloadAction(file));
    footer.hidden = true;
    prevBtn.hidden = files.length < 2;
    nextBtn.hidden = files.length < 2;
    prevBtn.disabled = current === 0;
    nextBtn.disabled = current === files.length - 1;
    dialog.classList.remove('is-zoomed');
    if (switching && !reducedMotion.matches) content.animate([{ opacity: 0 }, { opacity: 1 }], { duration: 160, easing: EASE });

    const reason = source.blockedReason(file);
    if (reason) {
      compact(file, 'Preview unavailable', reason);
      return;
    }
    dialog.dataset.kind = kind === 'text' ? 'text' : 'loading';
    mount(content, h('div', { class: 'viewer__loading' }, spinner(22)));

    if (kind === 'image') {
      const img = h('img', { class: 'viewer__image', alt: file.name, decoding: 'async' });
      img.addEventListener('load', () => {
        if (signal.aborted) return;
        dialog.dataset.kind = 'image';
        setMeta([formatBytes(file.size), img.naturalWidth ? `${img.naturalWidth} × ${img.naturalHeight}` : null]);
        mount(content, img);
      });
      img.addEventListener('error', () => {
        if (!signal.aborted) compact(file, 'Image could not be displayed', 'Your browser cannot render this image format.');
      });
      img.addEventListener('click', () => dialog.classList.toggle('is-zoomed'));
      img.src = source.downloadUrl(file, true);
      return;
    }
    if (kind === 'video' || kind === 'audio') {
      const media = h(kind, { class: `viewer__${kind}`, controls: true, preload: 'metadata', playsinline: kind === 'video' });
      media.addEventListener('error', () => {
        if (!signal.aborted) compact(file, 'Playback not supported', `Your browser cannot play this ${kind} format.`);
      });
      media.src = source.downloadUrl(file, true);
      dialog.dataset.kind = kind;
      mount(content, kind === 'audio' ? h('div', { class: 'viewer__audio' }, media) : media);
      return;
    }
    try {
      const preview = await get(source.previewUrl(file), { signal });
      if (signal.aborted) return;
      renderCode(file, preview);
    } catch (err) {
      if (signal.aborted || err.name === 'AbortError') return;
      if (err.status === 415) compact(file, 'No preview available', 'This file type can’t be previewed. Download it to open it on your device.');
      else compact(file, 'Preview failed', errorMessage(err));
    }
  }

  function stopMedia() {
    for (const m of content.querySelectorAll('video, audio')) {
      m.pause();
      m.removeAttribute('src');
      m.load();
    }
  }

  function originRect() {
    const el = originFor?.(current);
    if (!el?.isConnected) return null;
    const r = el.getBoundingClientRect();
    if (!r.width || r.bottom < 0 || r.top > innerHeight) return null;
    return r;
  }

  function animateIn() {
    if (reducedMotion.matches) {
      win.animate([{ opacity: 0 }, { opacity: 1 }], { duration: 120 });
      return;
    }
    const from = originRect();
    const to = win.getBoundingClientRect();
    win.animate([{ transform: from ? flipFrom(from, to) : 'translateY(4px) scale(0.98)', opacity: from ? 0.4 : 0 }, { transform: 'none', opacity: 1 }], { duration: 180, easing: EASE });
  }

  async function close() {
    if (closing || !dialog.open) return;
    closing = true;
    controller?.abort(superseded('Preview closed'));
    stopMedia();
    const from = reducedMotion.matches ? null : originRect();
    const to = win.getBoundingClientRect();
    const anim = win.animate(from ? [{ transform: 'none', opacity: 1 }, { transform: flipFrom(from, to), opacity: 0 }] : [{ opacity: 1 }, { opacity: 0 }], { duration: from ? 180 : 120, easing: EASE, fill: 'forwards' });
    try {
      await anim.finished;
    } catch {
      /* animation canceled: close anyway */
    }
    dialog.close();
  }

  dialog.addEventListener('keydown', (e) => {
    if (isInteractive(e.target)) return;
    if (e.key === 'ArrowLeft') {
      e.preventDefault();
      go(-1);
    } else if (e.key === 'ArrowRight') {
      e.preventDefault();
      go(1);
    }
  });
  dialog.addEventListener('cancel', (e) => {
    e.preventDefault();
    close();
  });
  // The dialog box is the window plus the nav buttons; a click on the dialog itself is the backdrop.
  dialog.addEventListener('click', (e) => {
    if (e.target === dialog) close();
  });
  dialog.addEventListener('close', () => {
    controller?.abort(superseded('Preview closed'));
    stopMedia();
    dialog.remove();
  });

  document.body.append(dialog);
  dialog.showModal();
  closeBtn.focus();
  render();
  animateIn();
  return { close, dialog };
}
