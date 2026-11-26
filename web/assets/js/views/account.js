// /account — profile, storage usage, password change and upload tokens.
import { h, mount as setChildren } from '../dom.js';
import { post, errorMessage } from '../api.js';
import { store, subscribe, refreshMe } from '../state.js';
import { formatDate, formatDateTime, formatRelative } from '../format.js';
import { icon } from '../icons.js';
import { badge, button, detailList, field, formError, input, pageHeader, setTitle, showError, usageMeter, withBusy } from '../components/ui.js';
import { toast } from '../components/toast.js';
import { apiTokensPanel } from '../components/api-tokens.js';
import { embedSettingsPanel } from '../components/embed-settings.js';

function card(title, iconName, ...body) {
  return h(
    'section',
    { class: 'card' },
    h('header', { class: 'card__header' }, h('h2', { class: 'card__title adm-card-title' }, icon(iconName, { size: 16 }), title)),
    h('div', { class: 'card__body' }, body),
  );
}

export function mount(root, ctx) {
  setTitle('Account');

  // Profile
  const profileBody = h('div', { class: 'stack' });
  function renderProfile() {
    const u = store.user;
    if (!u) {
      setChildren(profileBody, h('p', { class: 'muted' }, 'Not signed in.'));
      return;
    }
    setChildren(
      profileBody,
      h(
        'div',
        { class: 'adm-profile' },
        h('span', { class: 'adm-avatar adm-avatar--lg', 'aria-hidden': 'true' }, u.username.slice(0, 1).toUpperCase()),
        h('div', { class: 'adm-profile__text' }, h('p', { class: 'adm-profile__name' }, u.username), u.role === 'admin' ? badge('Administrator', 'accent', 'shield') : badge('User', 'neutral', 'user')),
      ),
      detailList([
        ['Member since', h('span', { title: formatDateTime(u.created_at) }, formatDate(u.created_at))],
        ['Last login', u.last_login_at ? h('span', { title: formatDateTime(u.last_login_at) }, `${formatDateTime(u.last_login_at)} (${formatRelative(u.last_login_at)})`) : h('span', { class: 'muted' }, 'Never')],
      ]),
    );
  }
  renderProfile();

  // Usage
  const meter = usageMeter();

  // Password
  const currentInput = input({ type: 'password', name: 'current_password', autocomplete: 'current-password', required: true });
  const newInput = input({ type: 'password', name: 'new_password', autocomplete: 'new-password', minlength: '8', maxlength: '256', required: true });
  const confirmInput = input({ type: 'password', name: 'confirm_password', autocomplete: 'new-password', required: true });
  const errEl = formError();
  const submitBtn = button({ label: 'Change password', icon: 'key', variant: 'primary', type: 'submit' });
  const form = h(
    'form',
    { class: 'stack', novalidate: true },
    // Lets password managers associate the new password with this account.
    h('input', { type: 'text', name: 'username', autocomplete: 'username', value: store.user?.username ?? '', readonly: true, hidden: true, tabindex: '-1', 'aria-hidden': 'true' }),
    errEl,
    h('div', { class: 'form-grid' }, field({ label: 'Current password', control: currentInput })),
    h(
      'div',
      { class: 'form-grid' },
      field({ label: 'New password', control: newInput, hint: '8–256 characters.' }),
      field({ label: 'Confirm new password', control: confirmInput }),
    ),
    h('p', { class: 'muted adm-note' }, 'Changing your password signs out all of your other sessions.'),
    h('div', { class: 'form-actions' }, submitBtn),
  );

  function validate() {
    if (!currentInput.value) return [currentInput, 'Enter your current password.'];
    const len = newInput.value.length;
    if (len < 8 || len > 256) return [newInput, 'New password must be between 8 and 256 characters.'];
    if (newInput.value !== confirmInput.value) return [confirmInput, 'The new passwords do not match.'];
    return null;
  }

  form.addEventListener('submit', async (e) => {
    e.preventDefault();
    const invalid = validate();
    if (invalid) {
      showError(errEl, invalid[1]);
      invalid[0].focus();
      return;
    }
    showError(errEl, null);
    try {
      await withBusy(submitBtn, () => post('/api/auth/password', { current_password: currentInput.value, new_password: newInput.value }));
      form.reset();
      toast.success('Password changed. Other sessions were signed out.');
    } catch (err) {
      showError(errEl, errorMessage(err));
      if (err.code === 'wrong_password') {
        currentInput.focus();
        currentInput.select();
      } else if (err.code === 'weak_password') {
        newInput.focus();
      }
    }
  });

  const offStore = subscribe(() => {
    renderProfile();
    meter.update();
  });

  const tokens = apiTokensPanel();
  const embeds = embedSettingsPanel();
  setChildren(
    root,
    h(
      'div',
      { class: 'page' },
      pageHeader({ title: 'Account', subtitle: 'Your profile, storage, password and upload tokens.' }),
      h(
        'div',
        { class: 'stack adm-account' },
        h(
          'div',
          { class: 'card-grid' },
          card('Profile', 'user', profileBody),
          card('Storage', 'hard-drive', meter, h('p', { class: 'muted adm-note' }, 'Includes files still being uploaded.')),
        ),
        card('Change password', 'lock', form),
        card('ShareX & upload tokens', 'key', tokens.el),
        card('Link embeds', 'link', embeds.el),
      ),
    ),
  );

  // Fresh usage numbers for the meter; failures keep the cached values.
  refreshMe().catch(() => {});

  return () => {
    offStore();
    tokens.dispose();
    embeds.dispose();
  };
}
