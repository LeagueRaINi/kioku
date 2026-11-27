// /register
import { h, mount as mountEl } from '../dom.js';
import { icon } from '../icons.js';
import { post, errorMessage } from '../api.js';
import { store } from '../state.js';
import { navigate } from '../router.js';
import { field, input, formError, showError, setTitle, linkButton, emptyState } from '../components/ui.js';
import { logoMark } from '../components/shell.js';
import { standaloneBar, passwordField, labeled } from './auth-common.js';

const USERNAME_RE = /^[A-Za-z0-9_.-]{3,32}$/;

export function mount(root, ctx) {
  setTitle('Create account');
  const site = store.config?.site_name || 'Kioku';
  const bar = standaloneBar({ href: '/login' });
  const card = h('section', { class: 'auth-card' });
  root.append(h('div', { class: 'auth-page' }, bar.el, h('div', { class: 'auth-page__center' }, card)));

  if (!store.config?.registration_enabled) {
    const closed = emptyState({
      icon: 'lock',
      title: 'Registration is closed',
      text: `New accounts cannot be created on ${site} right now. Ask an administrator for access.`,
      actions: [linkButton({ label: 'Back to sign in', href: '/login', variant: 'primary' })],
    });
    closed.dataset.solid = '';
    mountEl(card, closed);
    return () => bar.dispose();
  }

  const username = input({ name: 'username', autocomplete: 'username', autocapitalize: 'none', spellcheck: 'false', required: true, maxlength: '32', pattern: '[A-Za-z0-9_.\\-]{3,32}' });
  const pw = passwordField({ name: 'password', autocomplete: 'new-password', required: true, minlength: '8', maxlength: '256' });
  const pw2 = passwordField({ name: 'password2', autocomplete: 'new-password', required: true, minlength: '8', maxlength: '256' });
  const err = formError();
  const submit = h('button', { type: 'submit', class: 'btn btn--primary auth-card__submit', 'data-magnetic': true }, h('span', { class: 'btn__label' }, 'Create account'));

  const form = h(
    'form',
    { class: 'auth-card__form', novalidate: true, 'data-solid': '' },
    field({ label: 'Username', control: username, hint: '3–32 characters: letters, digits, “_”, “.” or “-”.' }),
    labeled('Password', pw.wrap, pw.input, 'At least 8 characters.'),
    labeled('Confirm password', pw2.wrap, pw2.input),
    err,
    submit,
  );

  function invalid(el, message) {
    el.setAttribute('aria-invalid', 'true');
    showError(err, message);
    el.focus();
  }

  for (const el of [username, pw.input, pw2.input]) el.addEventListener('input', () => el.removeAttribute('aria-invalid'));

  form.addEventListener('submit', async (e) => {
    e.preventDefault();
    showError(err, null);
    const u = username.value.trim();
    const p = pw.input.value;
    if (!USERNAME_RE.test(u)) return invalid(username, 'Usernames are 3–32 characters: letters, digits, “_”, “.” or “-”.');
    if (p.length < 8 || p.length > 256) return invalid(pw.input, 'Password must be between 8 and 256 characters.');
    if (p !== pw2.input.value) return invalid(pw2.input, 'The passwords do not match.');
    submit.disabled = true;
    submit.classList.add('is-busy');
    try {
      const res = await post('/api/auth/register', { username: u, password: p });
      if (ctx.signal.aborted) return;
      if (res.user.status === 'active') {
        navigate(`/login?registered=1&username=${encodeURIComponent(res.user.username)}`, { replace: true });
        return;
      }
      showPending(res.user.username);
    } catch (error) {
      if (ctx.signal.aborted) return;
      if (error.code === 'username_taken' || error.code === 'invalid_username') invalid(username, errorMessage(error));
      else if (error.code === 'weak_password') invalid(pw.input, errorMessage(error));
      else showError(err, errorMessage(error));
    } finally {
      submit.disabled = false;
      submit.classList.remove('is-busy');
    }
  });

  function showPending(name) {
    setTitle('Awaiting approval');
    mountEl(
      card,
      h(
        'div',
        { class: 'auth-pending', 'data-solid': '' },
        h('div', { class: 'auth-pending__icon' }, icon('clock', { size: 30 })),
        h('h1', { class: 'auth-card__title' }, 'Awaiting approval'),
        h('p', { class: 'muted' }, 'Thanks, ', h('strong', null, name), `. Your account was created and is now awaiting administrator approval. You'll be able to sign in to ${site} once an administrator approves it.`),
        linkButton({ label: 'Back to sign in', href: `/login?username=${encodeURIComponent(name)}`, variant: 'primary' }),
      ),
    );
  }

  mountEl(
    card,
    h('div', { class: 'auth-card__head', 'data-quiet': '' }, logoMark(28), h('h1', { class: 'auth-card__title' }, 'Create your account'), h('p', { class: 'auth-card__sub muted' }, `Join ${site}.`)),
    form,
    h('p', { class: 'auth-card__foot muted', 'data-quiet': '' }, 'Already have an account? ', h('a', { href: '/login' }, 'Sign in')),
  );
  requestAnimationFrame(() => username.focus());
  return () => bar.dispose();
}
