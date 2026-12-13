// /admin/settings — edit server Settings; only changed fields are sent.
import { h, mount as setChildren } from '../dom.js';
import { get, put, errorMessage } from '../api.js';
import { store, setState } from '../state.js';
import { icon } from '../icons.js';
import { bytesToGiB, gibToBytes, MIB } from '../format.js';
import { button, errorState, field, formError, input, pageHeader, setTitle, showError, skeletonCards, switchControl, withBusy } from '../components/ui.js';
import { toast } from '../components/toast.js';

const CONFIG_KEYS = ['site_name', 'registration_enabled', 'public_shares_enabled', 'max_share_days'];

/** Text field bound to a string setting. */
function textSetting(key, { label, hint, placeholder, maxlength, validate }) {
  const inp = input({ name: key, autocomplete: 'off', spellcheck: 'false', placeholder, maxlength });
  return {
    key,
    el: field({ label, control: inp, hint }),
    write(v) {
      inp.value = v ?? '';
    },
    read: () => inp.value.trim(),
    validate: validate ?? ((v) => (v ? null : `${label} cannot be empty.`)),
    focus: () => inp.focus(),
  };
}

/** Switch bound to a boolean setting. */
function switchSetting(key, { label, description }) {
  const el = switchControl({ label, description, name: key });
  el.classList.add('adm-span');
  const cb = el.querySelector('.switch__input');
  return {
    key,
    el,
    write(v) {
      cb.checked = !!v;
    },
    read: () => cb.checked,
    validate: () => null,
    focus: () => cb.focus(),
  };
}

/**
 * Number field shown in display units (GiB, MiB, days…) bound to an integer setting.
 * `unlimited` adds a switch meaning 0. An untouched input reads back the exact loaded value,
 * so rounding for display never marks the form dirty.
 */
function numberSetting(key, { label, hint, min, max, step, toDisplay, fromDisplay, validate, unlimited }) {
  const inp = input({ type: 'number', name: key, inputmode: 'decimal', min, max, step });
  const el = field({ label, control: inp, hint });
  let loaded = 0;
  let initial = '';
  let unlimitedBox = null;
  if (unlimited) {
    const sw = switchControl({
      label: 'Unlimited',
      description: unlimited,
      onChange: (on) => {
        inp.disabled = on;
        if (!on) inp.focus();
      },
    });
    unlimitedBox = sw.querySelector('.switch__input');
    el.append(sw);
  }
  return {
    key,
    el,
    write(v) {
      loaded = v;
      const isUnlimited = !!unlimited && v === 0;
      if (unlimitedBox) unlimitedBox.checked = isUnlimited;
      inp.disabled = isUnlimited;
      inp.value = isUnlimited ? '' : String(toDisplay(v));
      initial = inp.value;
    },
    read() {
      if (unlimitedBox?.checked) return 0;
      if (inp.value === initial && !(unlimited && loaded === 0)) return loaded;
      const raw = inp.value.trim();
      if (!raw) return Number.NaN;
      const n = Number(raw);
      return Number.isFinite(n) ? fromDisplay(n) : Number.NaN;
    },
    validate,
    focus: () => inp.focus(),
  };
}

const identity = (v) => v;
const isWhole = (v) => Number.isInteger(v);

export function mount(root, ctx) {
  setTitle('Settings');
  let loaded = null;

  const fields = {
    site_name: textSetting('site_name', { label: 'Site name', maxlength: '64', hint: 'Shown in the header, page titles and on public share pages.' }),
    public_base_url: textSetting('public_base_url', {
      label: 'Public URL (optional)',
      placeholder: 'https://files.example.com',
      hint: 'Used in links returned to ShareX and API clients. Leave empty to use the address of the request.',
      validate: (v) => (!v || /^https?:\/\/[^/?#\s]+\/?$/i.test(v) ? null : 'Public URL must be an http(s) address without a path, e.g. https://files.example.com'),
    }),
    registration_enabled: switchSetting('registration_enabled', { label: 'Allow registration', description: 'Visitors can create an account from the sign-in page.' }),
    require_approval: switchSetting('require_approval', { label: 'Require approval', description: 'New accounts stay pending until an administrator approves them.' }),
    default_quota_bytes: numberSetting('default_quota_bytes', {
      label: 'Default quota (GiB)',
      hint: 'Applies to users without a custom quota.',
      min: '0.01',
      step: '0.5',
      toDisplay: bytesToGiB,
      fromDisplay: gibToBytes,
      unlimited: 'No storage limit for users on the default quota.',
      validate: (v) => (Number.isFinite(v) && v >= 0 ? null : 'Enter a default quota in GiB, or turn on Unlimited.'),
    }),
    max_file_size_bytes: numberSetting('max_file_size_bytes', {
      label: 'Maximum file size (GiB)',
      hint: 'Largest single file a user may upload.',
      min: '0.01',
      step: '0.5',
      toDisplay: bytesToGiB,
      fromDisplay: gibToBytes,
      unlimited: 'Any file size is accepted (quotas still apply).',
      validate: (v) => (Number.isFinite(v) && v >= 0 ? null : 'Enter a maximum file size in GiB, or turn on Unlimited.'),
    }),
    chunk_size_bytes: numberSetting('chunk_size_bytes', {
      label: 'Upload chunk size (MiB)',
      hint: 'Must be 5–64 MiB. Keep it below your reverse proxy’s request body limit.',
      min: '5',
      max: '64',
      step: '1',
      toDisplay: (v) => Math.round((v / MIB) * 100) / 100,
      fromDisplay: (v) => Math.round(v * MIB),
      validate: (v) => (Number.isFinite(v) && v % MIB === 0 && v >= 5 * MIB && v <= 64 * MIB ? null : 'Chunk size must be a whole number between 5 and 64 MiB.'),
    }),
    upload_ttl_hours: numberSetting('upload_ttl_hours', {
      label: 'Abandoned upload expiry (hours)',
      hint: 'Unfinished uploads are purged after this long without progress.',
      min: '1',
      step: '1',
      toDisplay: identity,
      fromDisplay: identity,
      validate: (v) => (isWhole(v) && v >= 1 ? null : 'Abandoned upload expiry must be a whole number of hours (at least 1).'),
    }),
    session_ttl_hours: numberSetting('session_ttl_hours', {
      label: 'Session lifetime (days)',
      hint: 'How long a sign-in stays valid.',
      min: '1',
      step: '1',
      toDisplay: (v) => Math.round((v / 24) * 100) / 100,
      fromDisplay: (d) => Math.round(d * 24),
      validate: (v) => (isWhole(v) && v >= 1 ? null : 'Session lifetime must be positive.'),
    }),
    public_shares_enabled: switchSetting('public_shares_enabled', { label: 'Public share links', description: 'Users can create links that work without an account.' }),
    stream_raw_links: switchSetting('stream_raw_links', {
      label: 'Keep direct links on this site',
      description: 'Direct file links (/r/…) stream through this server instead of redirecting to the storage bucket, so the address stays short. Uses server bandwidth; only matters for bucket storage with direct downloads on.',
    }),
    max_share_days: numberSetting('max_share_days', {
      label: 'Maximum share lifetime (days)',
      hint: 'Share links expire after at most this many days.',
      min: '1',
      step: '1',
      toDisplay: identity,
      fromDisplay: identity,
      unlimited: 'Share links may never expire.',
      validate: (v) => (isWhole(v) && v >= 0 ? null : 'Maximum share lifetime must be a whole number of days, or Unlimited.'),
    }),
  };
  const list = Object.values(fields);

  const errEl = formError();
  const statusEl = h('span', { class: 'muted adm-dirty', 'aria-live': 'polite' });
  const resetBtn = button({ label: 'Reset', icon: 'refresh', variant: 'ghost', disabled: true, onClick: reset });
  const saveBtn = button({ label: 'Save changes', icon: 'check', variant: 'primary', type: 'submit', disabled: true });

  const card = (iconName, title, description, ...children) =>
    h(
      'section',
      { class: 'card' },
      h('header', { class: 'card__header' }, h('div', { class: 'adm-card-head' }, h('h2', { class: 'card__title adm-card-title' }, icon(iconName, { size: 16 }), title), h('p', { class: 'adm-card-desc' }, description))),
      h('div', { class: 'card__body' }, h('div', { class: 'form-grid' }, children)),
    );

  const form = h(
    'form',
    { class: 'stack adm-settings', novalidate: true },
    errEl,
    card('settings', 'General', 'Branding and addresses for this server.', fields.site_name.el, fields.public_base_url.el),
    card('users', 'Accounts', 'Who can sign up and how much they may store.', fields.registration_enabled.el, fields.require_approval.el, fields.default_quota_bytes.el),
    card('upload', 'Storage & uploads', 'Limits for uploaded files and the chunked upload protocol.', fields.max_file_size_bytes.el, fields.chunk_size_bytes.el, fields.upload_ttl_hours.el),
    card('share', 'Sessions & sharing', 'Sign-in sessions and public share links.', fields.session_ttl_hours.el, fields.public_shares_enabled.el, fields.max_share_days.el, fields.stream_raw_links.el),
    h('div', { class: 'form-actions adm-sticky-actions' }, statusEl, h('span', { class: 'spacer' }), resetBtn, saveBtn),
  );

  const content = h('div', { class: 'adm-content' }, skeletonCards(4));
  setChildren(root, h('div', { class: 'page' }, pageHeader({ title: 'Settings', subtitle: 'Server-wide configuration. Changes apply immediately.' }), content));

  function changed() {
    if (!loaded) return [];
    return list.filter((f) => !Object.is(f.read(), loaded[f.key]));
  }

  function updateDirty() {
    const n = changed().length;
    saveBtn.disabled = n === 0;
    resetBtn.disabled = n === 0;
    statusEl.textContent = n === 0 ? 'No unsaved changes' : n === 1 ? '1 unsaved change' : `${n} unsaved changes`;
  }

  function apply(settings) {
    loaded = settings;
    for (const f of list) f.write(settings[f.key]);
    updateDirty();
  }

  function reset() {
    if (!loaded) return;
    showError(errEl, null);
    apply(loaded);
  }

  async function save() {
    const dirty = changed();
    if (!dirty.length) return;
    const body = {};
    for (const f of dirty) {
      const v = f.read();
      const msg = f.validate(v);
      if (msg) {
        showError(errEl, msg);
        errEl.scrollIntoView({ block: 'nearest' });
        f.focus();
        return;
      }
      body[f.key] = v;
    }
    showError(errEl, null);
    try {
      const settings = await put('/api/admin/settings', body);
      apply(settings);
      if (CONFIG_KEYS.some((k) => k in body)) {
        setState({ config: { ...store.config, site_name: settings.site_name, registration_enabled: settings.registration_enabled, public_shares_enabled: settings.public_shares_enabled, max_share_days: settings.max_share_days } });
        setTitle('Settings');
      }
      toast.success('Settings saved.');
    } catch (err) {
      showError(errEl, errorMessage(err));
      errEl.scrollIntoView({ block: 'nearest' });
      toast.error(err);
    }
  }

  form.addEventListener('input', updateDirty);
  form.addEventListener('change', updateDirty);
  form.addEventListener('submit', async (e) => {
    e.preventDefault();
    await withBusy(saveBtn, save);
    updateDirty();
  });

  async function load() {
    try {
      const settings = await get('/api/admin/settings', { signal: ctx.signal });
      apply(settings);
      setChildren(content, form);
    } catch (err) {
      if (ctx.signal.aborted) return;
      setChildren(
        content,
        errorState(err, () => {
          setChildren(content, skeletonCards(4));
          load();
        }),
      );
    }
  }

  load();
}
