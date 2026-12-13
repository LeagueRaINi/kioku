// Docked upload panel: global progress header + windowed rows (folder groups collapse).
import { h, text, storageGet, storageSet } from '../dom.js';
import { icon, fileIconName } from '../icons.js';
import { formatBytes, formatSpeed, formatDuration, formatPercent, formatNumber, pluralize } from '../format.js';
import { progressBar, setProgress, iconButton } from '../components/ui.js';
import { showMenu } from '../components/menu.js';
import { confirmDialog } from '../components/dialog.js';
import { VirtualList } from '../components/vlist.js';
import { tweenNumber, plainText } from '../effects.js';
import { toast } from '../components/toast.js';
import { UploadNetwork, openNetworkDialog } from './network.js';
import { uploads, UploadManager, BUSY_STATES } from './engine.js';

const ROW_H = 52;

const STATE_LABEL = {
  queued: 'Queued',
  preparing: 'Preparing',
  uploading: 'Uploading',
  finalizing: 'Finalizing',
  verifying: 'Verifying',
  verified: 'Verified',
  corrupt: 'Corrupt',
  failed: 'Failed',
  paused: 'Paused',
  canceled: 'Canceled',
};

const STATE_TONE = {
  corrupt: 'danger',
  failed: 'danger',
  paused: 'warning',
  canceled: 'muted',
};

function eta(remaining, speed) {
  if (!speed || speed < 1 || !remaining) return '';
  return `${formatDuration(remaining / speed)} left`;
}

function taskMeta(t) {
  switch (t.state) {
    case 'queued':
      return `${formatBytes(t.size)} · waiting`;
    case 'preparing':
      return t.uploadId ? 'Checking what the server already has…' : 'Starting upload…';
    case 'uploading': {
      const parts = [`${formatBytes(t.sent)} of ${formatBytes(t.size)}`];
      if (t.speed > 0) parts.push(formatSpeed(t.speed));
      const e = eta(t.size - t.sent, t.speed);
      if (e) parts.push(e);
      return parts.join(' · ');
    }
    case 'finalizing':
      return 'Finishing checksums and assembling…';
    case 'verifying':
      return t.unverified ? 'Stored — the server has not verified it yet; see its status in Files' : 'Server is re-reading the stored file…';
    case 'verified':
      return `${formatBytes(t.size)} · integrity verified`;
    case 'corrupt':
      return 'Stored bytes did not match — delete and upload again';
    case 'failed':
      return t.error || 'Upload failed';
    case 'paused':
      return t.pauseReason === 'auth' ? 'Paused — sign in to continue' : `Paused at ${formatBytes(t.sent)} of ${formatBytes(t.size)}`;
    case 'canceled':
      return t.error || 'Canceled';
    default:
      return '';
  }
}

function groupStats(g) {
  const s = UploadManager.summarize(g.tasks);
  const c = s.counts;
  const finished = (c.verified || 0) + (c.corrupt || 0) + (c.canceled || 0);
  const busy = (c.queued || 0) + (c.preparing || 0) + (c.uploading || 0) + (c.finalizing || 0);
  let state;
  if (busy) state = (c.uploading || c.preparing || c.finalizing) ? 'uploading' : 'queued';
  else if (c.failed) state = 'failed';
  else if (c.paused) state = 'paused';
  else if (c.verifying) state = 'verifying';
  else if (c.corrupt) state = 'corrupt';
  else if (finished === g.tasks.length && (c.canceled || 0) === g.tasks.length) state = 'canceled';
  else state = 'verified';
  return { s, c, finished, busy, state };
}

export function createUploadPanel() {
  let collapsed = storageGet('kioku.uploadPanel.collapsed', false);
  let dismissed = false;
  let rows = [];

  const headIcon = h('span', { class: 'upload-panel__icon' });
  const title = h('span', { class: 'upload-panel__title' });
  // Subtitle: bytes and speed tween instead of jumping.
  const sentEl = h('span');
  const totalEl = h('span');
  const speedEl = h('span');
  const speedPart = h('span', null, ' · ', speedEl);
  const etaEl = h('span');
  const etaPart = h('span', null, ' · ', etaEl);
  const subtitle = h('span', { class: 'upload-panel__subtitle num' }, sentEl, ' of ', totalEl, speedPart, etaPart);
  const overall = progressBar(0, { label: 'Overall upload progress' });
  const pauseAllBtn = iconButton('pause', 'Pause all', () => uploads.pauseAll(), { size: 'sm' });
  const resumeAllBtn = iconButton('play', 'Resume all', () => uploads.resumeAll(), { size: 'sm' });
  const moreBtn = iconButton('more', 'Upload actions', () => openMore(), { size: 'sm' });
  moreBtn.setAttribute('aria-haspopup', 'menu');
  const collapseBtn = h('button', { type: 'button', class: 'btn btn--ghost btn--icon btn--sm', 'aria-expanded': String(!collapsed), 'aria-controls': 'upload-panel-body', 'aria-label': 'Collapse upload panel' }, icon('chevron-down', { size: 14 }));
  const closeBtn = iconButton('x', 'Close upload panel', () => {
    uploads.clearFinished();
    dismissed = true;
    render();
  }, { size: 'sm' });

  const body = h('div', { class: 'upload-panel__body', id: 'upload-panel-body', role: 'list', 'aria-label': 'Uploads' });
  const footCounts = h('span', { class: 'upload-panel__counts num' });
  const clearBtn = h('button', { type: 'button', class: 'btn btn--ghost btn--sm', onClick: () => uploads.clearFinished() }, 'Clear finished');
  const footer = h('footer', { class: 'upload-panel__footer' }, footCounts, clearBtn);

  const header = h(
    'header',
    { class: 'upload-panel__header' },
    h('button', { type: 'button', class: 'upload-panel__summary', onClick: toggleCollapse, 'aria-label': 'Toggle upload details' }, headIcon, h('span', { class: 'upload-panel__titles' }, title, subtitle)),
    h('div', { class: 'upload-panel__actions' }, pauseAllBtn, resumeAllBtn, moreBtn, collapseBtn, closeBtn),
  );
  collapseBtn.addEventListener('click', toggleCollapse);

  // Network view: top section of the dock, expandable to a large dialog.
  const network = new UploadNetwork(uploads, { onSelect: (task) => revealTask(task) });
  const expandBtn = iconButton('external', 'Open the upload network', () => openNetworkDialog(uploads, { onSelect: revealTask }), { size: 'sm', className: 'upload-panel__expand' });
  const netSection = h('div', { class: 'upload-panel__net' }, network.el, expandBtn);
  let netVisible = false;

  const panel = h('aside', { class: 'upload-panel', 'aria-label': 'Uploads', hidden: true }, header, h('div', { class: 'upload-panel__progress' }, overall), netSection, body, footer);

  const vlist = new VirtualList({
    scroller: body,
    itemHeight: ROW_H,
    overscan: 4,
    createItem: createRow,
    updateItem: bindRow,
  });

  function toggleCollapse() {
    collapsed = !collapsed;
    storageSet('kioku.uploadPanel.collapsed', collapsed);
    render();
    if (!collapsed) vlist.refresh();
  }

  // Clicking a neuron: scroll the list to that file (expanding its folder group) and flash the row.
  let flashTask = null;
  let flashUntil = 0;
  function revealTask(task) {
    if (!uploads.tasks.includes(task)) return;
    if (collapsed) toggleCollapse();
    if (task.group && !task.group.expanded) {
      task.group.expanded = true;
      rebuildRows();
    }
    const i = rows.findIndex((row) => row.kind === 'task' && row.task === task);
    if (i < 0) return;
    flashTask = task;
    flashUntil = performance.now() + 1200;
    vlist.scrollToIndex(i);
    vlist.refresh();
    setTimeout(() => vlist.refresh(), 1250);
  }

  function setNetVisible(visible) {
    if (visible === netVisible) return;
    netVisible = visible;
    network.setVisible(visible);
  }

  async function openMore() {
    showMenu(
      [
        { label: 'Resume all', icon: 'play', onSelect: () => uploads.resumeAll() },
        { label: 'Pause all', icon: 'pause', onSelect: () => uploads.pauseAll() },
        { label: 'Clear finished', icon: 'check', onSelect: () => uploads.clearFinished() },
        { separator: true },
        {
          label: 'Cancel all',
          icon: 'x-circle',
          danger: true,
          disabled: !uploads.tasks.some((t) => BUSY_STATES.has(t.state) || t.state === 'paused' || t.state === 'failed'),
          onSelect: async () => {
            const ok = await confirmDialog({ title: 'Cancel all uploads?', message: 'Unfinished uploads are discarded on the server. Files that already finished stay.', confirmLabel: 'Cancel uploads', cancelLabel: 'Keep uploading', danger: true });
            if (ok) uploads.cancelAll();
          },
        },
      ],
      { anchor: moreBtn },
    );
  }

  // ───────── rows ─────────
  function rebuildRows() {
    const out = [];
    const seenGroups = new Set();
    for (const t of uploads.tasks) {
      if (t.group) {
        if (seenGroups.has(t.group)) continue;
        seenGroups.add(t.group);
        out.push({ kind: 'group', group: t.group });
        if (t.group.expanded) for (const gt of t.group.tasks) out.push({ kind: 'task', task: gt, nested: true });
      } else {
        out.push({ kind: 'task', task: t, nested: false });
      }
    }
    rows = out;
    vlist.setItems(rows);
  }

  function createRow() {
    const el = h('div', { class: 'up-row', role: 'listitem' });
    const toggle = h('button', { type: 'button', class: 'up-row__toggle', 'aria-label': 'Show files' }, icon('chevron-right', { size: 16 }));
    const ico = h('span', { class: 'up-row__icon' });
    const name = h('span', { class: 'up-row__name truncate' });
    const state = h('span', { class: 'up-row__state num' });
    const bar = progressBar(0);
    const meta = h('span', { class: 'up-row__meta truncate num' });
    const pause = iconButton('pause', 'Pause', null, { size: 'sm' });
    const resume = iconButton('play', 'Resume', null, { size: 'sm' });
    const retry = iconButton('refresh', 'Retry', null, { size: 'sm' });
    const cancel = iconButton('x', 'Cancel', null, { size: 'sm' });
    el.append(toggle, ico, h('div', { class: 'up-row__main' }, h('div', { class: 'up-row__top' }, name, state), bar, meta), h('div', { class: 'up-row__actions' }, pause, resume, retry, cancel));
    el.__refs = { toggle, ico, name, state, bar, meta, pause, resume, retry, cancel, iconKey: '' };

    const act = (fn) => (e) => {
      e.stopPropagation();
      const item = el.__item;
      if (item) fn(item);
    };
    toggle.addEventListener('click', act((item) => {
      if (item.kind !== 'group') return;
      item.group.expanded = !item.group.expanded;
      rebuildRows();
    }));
    pause.addEventListener('click', act((item) => (item.kind === 'group' ? uploads.pauseGroup(item.group) : uploads.pause(item.task))));
    resume.addEventListener('click', act((item) => (item.kind === 'group' ? uploads.resumeGroup(item.group) : uploads.resume(item.task))));
    retry.addEventListener('click', act((item) => {
      if (item.kind === 'group') uploads.resumeGroup(item.group);
      else if (item.task.errorCode === 'root_hash_mismatch') uploads.restart(item.task);
      else uploads.resume(item.task);
    }));
    cancel.addEventListener('click', act(async (item) => {
      if (item.kind === 'group') {
        const ok = await confirmDialog({ title: `Cancel “${item.group.name}”?`, message: 'Unfinished files of this folder upload are discarded. Finished files stay.', confirmLabel: 'Cancel folder upload', cancelLabel: 'Keep uploading', danger: true });
        if (ok) uploads.cancelGroup(item.group);
      } else uploads.cancel(item.task);
    }));
    return el;
  }

  function setIcon(r, key, name, drawn = false) {
    if (r.iconKey === key) return;
    r.iconKey = key;
    r.ico.replaceChildren(icon(name, { className: drawn ? 'is-drawn' : '' }));
  }

  function bindRow(el, item) {
    el.__item = item;
    const r = el.__refs;
    if (item.kind === 'group') {
      const g = item.group;
      const { s, c, finished, busy, state } = groupStats(g);
      el.className = `up-row up-row--group is-${state}`;
      r.toggle.hidden = false;
      r.toggle.setAttribute('aria-expanded', String(g.expanded));
      r.toggle.setAttribute('aria-label', g.expanded ? `Hide files in ${g.name}` : `Show files in ${g.name}`);
      setIcon(r, 'group', 'folder');
      text(r.name, g.name);
      r.name.title = g.name;
      const frac = s.totalBytes ? s.sentBytes / s.totalBytes : finished / Math.max(1, g.tasks.length);
      if (busy) tweenNumber(r.state, frac, formatPercent, `g${g.id}`);
      else plainText(r.state, STATE_LABEL[state]);
      setProgress(r.bar, frac, STATE_TONE[state] ?? '', busy > 0);
      r.bar.classList.toggle('is-snap', !busy);
      r.taskId = 0;
      const parts = [`${formatNumber(finished)} of ${pluralize(g.tasks.length, 'file')}`, `${formatBytes(s.sentBytes)} of ${formatBytes(s.totalBytes)}`];
      if (s.speed > 0) parts.push(formatSpeed(s.speed));
      if (c.failed) parts.push(`${c.failed} failed`);
      text(r.meta, parts.join(' · '));
      r.meta.classList.toggle('is-error', !!c.failed);
      r.pause.hidden = !busy;
      r.resume.hidden = busy > 0 || !c.paused;
      r.retry.hidden = busy > 0 || !c.failed;
      r.cancel.hidden = !(busy || c.paused || c.failed);
      return;
    }
    const t = item.task;
    el.className = `up-row is-${t.state}${item.nested ? ' up-row--nested' : ''}`;
    r.toggle.hidden = true;
    // The verified check draws itself only when this row saw the transition happen.
    const justVerified = t.state === 'verified' && r.taskId === t.id && r.lastState !== 'verified';
    r.taskId = t.id;
    r.lastState = t.state;
    const iconName = t.state === 'verified' ? 'check-circle' : t.state === 'failed' || t.state === 'corrupt' ? 'alert' : fileIconName(t.file.type || '', t.name);
    setIcon(r, iconName, iconName, justVerified);
    text(r.name, item.nested ? t.path.slice(t.path.indexOf('/') + 1) : t.name);
    r.name.title = t.path;
    if (t.state === 'uploading') tweenNumber(r.state, t.progress, formatPercent, `t${t.id}`);
    else plainText(r.state, t.unverified ? 'Verification pending' : STATE_LABEL[t.state]);
    setProgress(r.bar, t.progress, STATE_TONE[t.state] ?? '', t.state === 'uploading');
    // Terminal states snap to their final value instead of easing there.
    r.bar.classList.toggle('is-snap', t.state !== 'uploading');
    el.classList.toggle('is-flash', t === flashTask && performance.now() < flashUntil);
    r.bar.classList.toggle('progress--indeterminate', (t.state === 'verifying' && !t.unverified) || t.state === 'finalizing' || t.state === 'preparing');
    text(r.meta, taskMeta(t));
    r.meta.title = t.state === 'failed' ? t.error : '';
    r.meta.classList.toggle('is-error', t.state === 'failed' || t.state === 'corrupt');
    r.pause.hidden = !['queued', 'preparing', 'uploading'].includes(t.state);
    r.resume.hidden = t.state !== 'paused';
    r.retry.hidden = t.state !== 'failed';
    r.retry.setAttribute('aria-label', t.errorCode === 'root_hash_mismatch' ? 'Restart upload' : 'Retry');
    r.retry.title = r.retry.getAttribute('aria-label');
    r.cancel.hidden = !['queued', 'preparing', 'uploading', 'finalizing', 'paused', 'failed'].includes(t.state);
  }

  // ───────── header / render ─────────
  function render() {
    const tasks = uploads.tasks;
    if (!tasks.length || dismissed) {
      panel.hidden = true;
      setNetVisible(false);
      return;
    }
    panel.hidden = false;
    panel.classList.toggle('is-collapsed', collapsed);
    setNetVisible(!collapsed);
    collapseBtn.setAttribute('aria-expanded', String(!collapsed));
    collapseBtn.setAttribute('aria-label', collapsed ? 'Expand upload panel' : 'Collapse upload panel');
    collapseBtn.replaceChildren(icon(collapsed ? 'chevron-up' : 'chevron-down', { size: 14 }));

    const s = UploadManager.summarize(tasks);
    const c = s.counts;
    const busy = (c.queued || 0) + (c.preparing || 0) + (c.uploading || 0) + (c.finalizing || 0);
    const finished = (c.verified || 0) + (c.corrupt || 0) + (c.canceled || 0);
    const failed = c.failed || 0;
    const paused = c.paused || 0;
    const verifying = c.verifying || 0;
    const frac = s.totalBytes ? s.sentBytes / s.totalBytes : finished / Math.max(1, tasks.length);

    let headState;
    if (busy) {
      text(title, `Uploading ${pluralize(busy, 'file')}`);
      headState = 'busy';
    } else if (paused) {
      text(title, `${pluralize(paused, 'upload')} paused`);
      headState = 'paused';
    } else if (failed) {
      text(title, `${pluralize(failed, 'upload')} failed`);
      headState = 'failed';
    } else if (verifying) {
      text(title, `Verifying ${pluralize(verifying, 'file')}`);
      headState = 'verifying';
    } else {
      text(title, c.corrupt ? `${pluralize(c.corrupt, 'file')} failed verification` : 'Uploads complete');
      headState = c.corrupt ? 'failed' : 'done';
    }
    panel.dataset.state = headState;
    const headIconName = headState === 'done' ? 'check-circle' : headState === 'failed' ? 'alert' : headState === 'paused' ? 'pause' : 'cloud-upload';
    if (headIcon.dataset.icon !== headIconName) {
      headIcon.dataset.icon = headIconName;
      headIcon.replaceChildren(icon(headIconName, { className: headIconName === 'check-circle' ? 'is-drawn' : '' }));
    }

    // Once nothing is in flight, numbers and the bar snap to their final values (no stale tweens).
    if (busy) tweenNumber(sentEl, s.sentBytes, formatBytes, 'sent');
    else plainText(sentEl, formatBytes(s.sentBytes));
    text(totalEl, formatBytes(s.totalBytes));
    speedPart.hidden = !(busy && s.speed > 0);
    if (!speedPart.hidden) tweenNumber(speedEl, s.speed, formatSpeed, 'speed');
    const e = busy ? eta(s.remainingBytes, s.speed) : '';
    etaPart.hidden = !e;
    text(etaEl, e);
    setProgress(overall, frac, headState === 'failed' ? 'danger' : headState === 'paused' ? 'warning' : '', busy > 0);
    overall.classList.toggle('is-snap', !busy);

    const counts = [];
    if (c.verified) counts.push(`${formatNumber(c.verified)} verified`);
    if (verifying) counts.push(`${formatNumber(verifying)} verifying`);
    if (busy) counts.push(`${formatNumber(busy)} in progress`);
    if (paused) counts.push(`${formatNumber(paused)} paused`);
    if (failed) counts.push(`${formatNumber(failed)} failed`);
    if (c.corrupt) counts.push(`${formatNumber(c.corrupt)} corrupt`);
    if (c.canceled) counts.push(`${formatNumber(c.canceled)} canceled`);
    text(footCounts, counts.join(' · '));
    clearBtn.hidden = !finished;

    pauseAllBtn.hidden = !busy;
    resumeAllBtn.hidden = busy > 0 || !(paused || failed);
    // Failed uploads still hold a server session: they stay in view until retried or canceled.
    closeBtn.hidden = busy > 0 || paused > 0 || failed > 0;
    if (!collapsed) vlist.refresh();
  }

  // Throttle: at most ~6 renders per second, aligned to animation frames.
  let timer = 0;
  let frame = 0;
  function scheduleRender() {
    if (timer || frame) return;
    timer = setTimeout(() => {
      timer = 0;
      frame = requestAnimationFrame(() => {
        frame = 0;
        render();
      });
    }, 160);
  }

  uploads.addEventListener('change', scheduleRender);
  // Fired once per page session when the bucket refuses browser uploads (CORS / ETag not exposed).
  uploads.addEventListener('directblocked', () => {
    toast('Direct uploads to the bucket are blocked (CORS) — uploading through the server. An admin can fix this under Storage.', { tone: 'warning', duration: 9000 });
  });
  uploads.addEventListener('structure', () => {
    dismissed = false;
    rebuildRows();
    // With no tasks left (e.g. after "Clear finished") the dock disappears at once.
    if (!uploads.tasks.length) render();
    else scheduleRender();
  });

  // Floating bars in the content column (the files bulk bar) must never cover the dock: publish how
  // far they have to shift left, or — when there is no room beside it — how high to stack above it.
  function updateDockClearance() {
    const style = document.documentElement.style;
    let x = 0;
    let y = 0;
    if (!panel.hidden && panel.isConnected) {
      const r = panel.getBoundingClientRect();
      const columnLeft = document.querySelector('.shell__main')?.getBoundingClientRect().left ?? 0;
      if (r.left - columnLeft >= 420) x = Math.ceil(window.innerWidth - r.left + 8);
      else y = Math.ceil(window.innerHeight - r.top + 8);
    }
    style.setProperty('--dock-clear-x', `${x}px`);
    style.setProperty('--dock-clear-y', `${y}px`);
  }
  new ResizeObserver(updateDockClearance).observe(panel);
  window.addEventListener('resize', updateDockClearance, { passive: true });

  return panel;
}
