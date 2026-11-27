// /admin/storage — storage backends: status, default, usage, connection tests, and add/edit forms
// generated entirely from each kind's `fields` (no kind-specific code here).
import { h, mount as setChildren } from '../dom.js';
import { get, post, patch, del, errorMessage, superseded } from '../api.js';
import { icon } from '../icons.js';
import { formatBytes, formatDate, formatNumber, pluralize } from '../format.js';
import { badge, button, copyButton, emptyState, errorState, field, input, pageHeader, select, setTitle, skeletonCards, switchControl, withBusy } from '../components/ui.js';
import { openDialog, confirmDialog } from '../components/dialog.js';
import { toast } from '../components/toast.js';
import { invalidateStorageBackends } from '../storage-names.js';

const base = '/api/admin/storage';
const backendPath = (id) => `${base}/backends/${encodeURIComponent(id)}`;

const STATUS_LABEL = { ok: 'Connected', disabled: 'Disabled', error: 'Error' };

/** "Connected · 84 ms" / "Failed at put_chunk: …" */
function describeTest(result) {
  if (result.ok) return `Connection OK · ${formatNumber(result.latency_ms)} ms`;
  const where = result.step ? ` at “${result.step}”` : '';
  return `Failed${where}: ${result.error || 'unknown error'}`;
}

/** Browser → bucket CORS probe (direct uploads); `not_applicable` shows nothing. */
const CORS_TEXT = {
  ok: 'CORS allows direct browser uploads',
  missing: 'CORS rule missing — browsers cannot upload to the bucket directly, so uploads go through the server',
  unknown: 'CORS could not be checked',
};
const CORS_TONE = { ok: 'adm-test--ok', missing: 'adm-test--warn', unknown: 'adm-test--muted' };

function testLine() {
  return h('div', { class: 'adm-tests', role: 'status', hidden: true });
}

function showTest(el, result) {
  el.hidden = false;
  const lines = [h('p', { class: ['adm-test', result.ok ? 'adm-test--ok' : 'adm-test--fail'] }, icon(result.ok ? 'check-circle' : 'alert', { size: 14 }), h('span', null, describeTest(result)))];
  if (result.warning) lines.push(h('p', { class: ['adm-test', 'adm-test--warn'] }, icon('alert', { size: 14 }), h('span', null, result.warning)));
  if (result.cors && result.cors !== 'not_applicable') {
    const label = CORS_TEXT[result.cors] ?? `CORS: ${result.cors}`;
    lines.push(
      h('p', { class: ['adm-test', CORS_TONE[result.cors] ?? 'adm-test--muted'] }, icon(result.cors === 'ok' ? 'check-circle' : 'alert', { size: 14 }), h('span', null, result.cors_detail ? `${label} · ${result.cors_detail}` : label)),
    );
  }
  el.replaceChildren(...lines);
}

/** Copyable fallback when the server could not set the bucket's CORS policy itself. */
function showCorsRule(el, res) {
  const rule = typeof res.rule === 'string' ? res.rule : JSON.stringify(res.rule, null, 2);
  el.hidden = false;
  el.replaceChildren(
    h('p', { class: 'adm-test adm-test--fail' }, icon('alert', { size: 14 }), h('span', null, `Could not apply the CORS rule${res.error ? `: ${res.error}` : '.'}`)),
    h('p', { class: 'adm-note' }, 'Paste into Cloudflare dashboard → R2 → bucket → Settings → CORS policy'),
    h('div', { class: 'tokens-code' }, h('code', { class: 'tokens-code__text adm-cors__rule' }, rule), copyButton(rule, { label: 'Copy CORS rule' })),
  );
}

/** One form control per Field, generated from the descriptor. Returns {el, read(), validate()}. */
function fieldControl(f, backend) {
  const stored = backend?.config?.[f.key];
  const initial = stored !== undefined && stored !== null ? stored : f.default;
  const secretSet = !!backend?.secrets_set?.includes(f.key);
  const label = f.required ? `${f.label} *` : f.label;

  if (f.type === 'bool') {
    const on = initial === true || initial === 'true';
    const el = switchControl({ label: f.label, description: f.help || undefined, checked: on });
    const cb = el.querySelector('.switch__input');
    return { el, read: () => cb.checked, validate: () => null };
  }

  let control;
  if (f.type === 'select') {
    control = select(f.options ?? [], { value: initial ?? f.options?.[0]?.value ?? '' });
  } else if (f.type === 'secret') {
    control = input({ type: 'password', autocomplete: 'new-password', spellcheck: 'false', placeholder: secretSet ? 'Leave empty to keep the current value' : f.placeholder || '' });
  } else if (f.type === 'number') {
    control = input({ type: 'number', inputmode: 'numeric', placeholder: f.placeholder || '', value: initial ?? '' });
  } else {
    control = input({ type: 'text', spellcheck: 'false', autocomplete: 'off', placeholder: f.placeholder || '', value: initial ?? '' });
  }
  const mustFill = f.required && !(f.type === 'secret' && secretSet);
  if (mustFill) control.setAttribute('aria-required', 'true');
  const hint = f.type === 'secret' && secretSet ? [f.help, 'A value is stored; leave empty to keep it.'].filter(Boolean).join(' ') : f.help || undefined;
  const el = field({ label, control, hint });

  return {
    el,
    read() {
      const raw = control.value;
      if (f.type === 'secret') return raw === '' ? undefined : raw;
      if (f.type === 'number') return raw === '' ? undefined : Number(raw);
      if (f.type === 'select') return raw;
      return raw.trim();
    },
    validate() {
      control.removeAttribute('aria-invalid');
      const v = control.value.trim();
      if (mustFill && !v) {
        control.setAttribute('aria-invalid', 'true');
        return `${f.label} is required.`;
      }
      if (f.type === 'number' && v && !Number.isFinite(Number(v))) {
        control.setAttribute('aria-invalid', 'true');
        return `${f.label} must be a number.`;
      }
      return null;
    },
  };
}

/** Add (backend = null) or edit a backend of `kind`. Resolves with the saved BackendInfo or null. */
async function openBackendForm(kind, backend) {
  const editing = !!backend;
  const builtin = !!backend?.builtin;
  const nameInput = input({ value: backend?.name ?? '', maxlength: '100', autocomplete: 'off', 'aria-required': 'true' });
  const controls = builtin ? [] : kind.fields.map((f) => ({ f, c: fieldControl(f, backend) }));
  const result = testLine();
  const content = h(
    'div',
    { class: 'adm-backend-form' },
    field({ label: 'Name *', control: nameInput, hint: 'Shown to administrators, e.g. “Archive disk” or “R2 EU”.' }),
    builtin ? h('p', { class: 'adm-note' }, 'The built-in backend stores files in the server’s data directory; only its name can be changed.') : null,
    controls.length ? h('div', { class: 'form-grid adm-backend-form__fields' }, controls.map(({ c }) => c.el)) : null,
    result,
  );

  function collect() {
    const problems = [];
    if (!nameInput.value.trim()) problems.push('Name is required.');
    for (const { c } of controls) {
      const p = c.validate();
      if (p) problems.push(p);
    }
    if (problems.length) throw new Error(problems[0]);
    const config = {};
    for (const { f, c } of controls) {
      const v = c.read();
      if (v !== undefined) config[f.key] = v;
    }
    return { name: nameInput.value.trim(), config };
  }

  const actions = [{ label: 'Cancel', variant: 'ghost', value: null }];
  if (!builtin) {
    actions.push({
      label: 'Test connection',
      icon: 'activity',
      onClick: async () => {
        const { config } = collect();
        const res = await post(`${base}/test`, editing ? { kind: kind.kind, config, id: backend.id } : { kind: kind.kind, config });
        showTest(result, res);
        return false;
      },
    });
  }
  actions.push({
    label: editing ? 'Save' : 'Add storage',
    submit: true,
    onClick: async () => {
      const { name, config } = collect();
      if (!editing) return post(`${base}/backends`, { kind: kind.kind, name, config });
      return patch(backendPath(backend.id), builtin ? { name } : { name, config });
    },
  });

  const { closed } = openDialog({
    title: editing ? `Edit ${backend.name}` : `Add ${kind.label}`,
    description: kind.description,
    size: 'lg',
    content,
    actions,
  });
  const saved = await closed;
  return saved && typeof saved === 'object' ? saved : null;
}

/** Step 1 of "Add storage": choose a kind. */
async function chooseKind(kinds) {
  let pick = null;
  const { close, closed } = openDialog({
    title: 'Add storage',
    description: 'Choose the type of storage to connect.',
    size: 'md',
    content: h(
      'div',
      { class: 'adm-kinds', role: 'list' },
      kinds.map((k) =>
        h(
          'button',
          {
            type: 'button',
            class: 'adm-kind',
            role: 'listitem',
            onClick: () => {
              pick = k;
              close(k.kind);
            },
          },
          h('span', { class: 'adm-kind__icon' }, icon(k.kind === 'local' ? 'hard-drive' : 'cloud')),
          h('span', { class: 'adm-kind__text' }, h('span', { class: 'adm-kind__label' }, k.label), h('span', { class: 'adm-kind__desc' }, k.description)),
          icon('chevron-right', { size: 14, className: 'adm-kind__chev' }),
        ),
      ),
    ),
    actions: [{ label: 'Cancel', variant: 'ghost', value: null }],
  });
  await closed;
  return pick;
}

export function mount(root, ctx) {
  setTitle('Storage');
  let kinds = [];
  let controller = null;

  const list = h('div', { class: 'stack adm-backends' }, skeletonCards(2));
  const addBtn = button({ label: 'Add storage', icon: 'plus', variant: 'primary', onClick: () => addFlow() });
  setChildren(
    root,
    h(
      'div',
      { class: 'page' },
      pageHeader({ title: 'Storage', subtitle: 'Where uploaded files are kept. New uploads go to the default backend.', actions: [addBtn] }),
      list,
      h('p', { class: 'adm-note adm-storage-note' }, icon('info', { size: 14 }), 'Files stay on the backend they were uploaded to; changing the default only affects new uploads.'),
    ),
  );

  function changed() {
    invalidateStorageBackends();
    load();
  }

  async function act(btn, fn, success) {
    try {
      await withBusy(btn, fn);
      if (success) toast.success(success);
      changed();
    } catch (err) {
      toast.error(errorMessage(err));
    }
  }

  function renderBackend(b) {
    const kind = kinds.find((k) => k.kind === b.kind);
    const result = testLine();
    const status = h('span', { class: `adm-backend__status adm-backend__status--${b.status}` }, h('span', { class: 'adm-backend__dot', 'aria-hidden': 'true' }), STATUS_LABEL[b.status] ?? b.status);
    const usage = b.usage;
    const usageParts = [pluralize(usage.file_count, 'file'), formatBytes(usage.total_bytes)];
    if (usage.uploads_in_progress) usageParts.push(`${pluralize(usage.uploads_in_progress, 'upload')} in progress`);

    const testBtn = button({ label: 'Test connection', icon: 'activity', size: 'sm' });
    testBtn.addEventListener('click', async () => {
      try {
        const res = await withBusy(testBtn, () => post(`${backendPath(b.id)}/test`));
        showTest(result, res);
      } catch (err) {
        showTest(result, { ok: false, step: null, error: errorMessage(err) });
      }
    });
    const defaultBtn = button({ label: 'Set as default', icon: 'check', size: 'sm', disabled: !b.enabled || b.status !== 'ok' });
    const directUploads = b.config?.direct_uploads === true && (b.kind === 'r2' || b.kind === 's3');
    const corsBox = h('div', { class: 'adm-cors', hidden: true });
    const corsBtn = directUploads ? button({ label: 'Apply CORS rule', icon: 'shield-check', size: 'sm' }) : null;
    corsBtn?.addEventListener('click', async () => {
      try {
        const res = await withBusy(corsBtn, () => post(`${backendPath(b.id)}/cors`));
        if (res.applied) {
          corsBox.hidden = true;
          corsBox.replaceChildren();
          toast.success(`CORS rule applied to ${b.name}`);
        } else showCorsRule(corsBox, res);
      } catch (err) {
        toast.error(errorMessage(err));
      }
    });
    if (defaultBtn.disabled) defaultBtn.title = 'Only an enabled backend with a working connection can be the default';
    defaultBtn.addEventListener('click', () => act(defaultBtn, () => post(`${backendPath(b.id)}/default`), `${b.name} is now the default for new uploads`));
    const editBtn = button({ label: 'Edit', icon: 'pencil', size: 'sm', variant: 'ghost' });
    editBtn.addEventListener('click', async () => {
      if (!kind) {
        toast.error(`Unknown storage type “${b.kind}”.`);
        return;
      }
      const saved = await openBackendForm(kind, b);
      if (saved) {
        toast.success(`Saved ${saved.name}`);
        changed();
      }
    });
    const toggleBtn = button({ label: b.enabled ? 'Disable' : 'Enable', icon: b.enabled ? 'pause' : 'play', size: 'sm', variant: 'ghost', disabled: b.enabled && b.is_default });
    if (toggleBtn.disabled) toggleBtn.title = 'The default backend cannot be disabled';
    toggleBtn.addEventListener('click', () => act(toggleBtn, () => patch(backendPath(b.id), { enabled: !b.enabled }), b.enabled ? `${b.name} disabled` : `${b.name} enabled`));
    const deleteBtn = b.builtin
      ? null
      : button({
          label: 'Delete',
          icon: 'trash',
          size: 'sm',
          variant: 'danger',
          disabled: b.is_default,
          onClick: async () => {
            const ok = await confirmDialog({
              title: `Delete ${b.name}?`,
              message: 'The connection settings are removed. Backends that still hold files or uploads cannot be deleted.',
              confirmLabel: 'Delete',
              danger: true,
              icon: 'trash',
            });
            if (ok) act(deleteBtn, () => del(backendPath(b.id)), `${b.name} deleted`);
          },
        });
    if (deleteBtn?.disabled) deleteBtn.title = 'The default backend cannot be deleted';

    return h(
      'section',
      { class: ['card', 'adm-backend', !b.enabled && 'is-disabled'] },
      h(
        'header',
        { class: 'adm-backend__head' },
        h('span', { class: 'adm-backend__icon' }, icon(b.kind === 'local' ? 'hard-drive' : 'cloud')),
        h('div', { class: 'adm-backend__titles' }, h('h2', { class: 'adm-backend__name' }, b.name), h('p', { class: 'adm-backend__kind' }, b.kind_label, b.builtin ? ' · built-in' : '', ` · added ${formatDate(b.created_at)}`)),
        b.is_default ? badge('Default', 'accent', 'check') : null,
        status,
      ),
      b.status === 'error' && b.error ? h('p', { class: 'adm-backend__error' }, icon('alert', { size: 14 }), h('span', null, b.error)) : null,
      h('p', { class: 'adm-backend__usage num' }, usageParts.join(' · ')),
      result,
      corsBox,
      h('div', { class: 'adm-backend__actions' }, testBtn, corsBtn, b.is_default ? null : defaultBtn, editBtn, toggleBtn, deleteBtn),
    );
  }

  async function load() {
    controller?.abort(superseded());
    const ctl = new AbortController();
    controller = ctl;
    try {
      const [backends, kindList] = await Promise.all([get(`${base}/backends`, { signal: ctl.signal }), kinds.length ? { items: kinds } : get(`${base}/kinds`, { signal: ctl.signal })]);
      if (ctl.signal.aborted) return;
      kinds = kindList.items;
      if (!backends.items.length) {
        setChildren(list, emptyState({ icon: 'database', title: 'No storage configured', text: 'Add a backend to store uploads.' }));
        return;
      }
      setChildren(list, backends.items.map(renderBackend));
    } catch (err) {
      if (ctl.signal.aborted || err.name === 'AbortError') return;
      setChildren(
        list,
        errorState(err, () => {
          setChildren(list, skeletonCards(2));
          load();
        }),
      );
    }
  }

  async function addFlow() {
    if (!kinds.length) {
      try {
        kinds = (await get(`${base}/kinds`)).items;
      } catch (err) {
        toast.error(errorMessage(err));
        return;
      }
    }
    const kind = await chooseKind(kinds);
    if (!kind) return;
    const saved = await openBackendForm(kind, null);
    if (saved) {
      toast.success(`Added ${saved.name}`);
      changed();
    }
  }

  load();
  return () => controller?.abort(superseded('View closed'));
}
