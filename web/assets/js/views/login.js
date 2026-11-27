// /login
import { h } from '../dom.js';
import { icon } from '../icons.js';
import { post, errorMessage } from '../api.js';
import { store } from '../state.js';
import { completeLogin } from '../session.js';
import { field, input, formError, showError, setTitle } from '../components/ui.js';
import { logoMark } from '../components/shell.js';
import { standaloneBar, passwordField, labeled } from './auth-common.js';

export function mount(root, ctx) {
  setTitle('Sign in');
  const site = store.config?.site_name || 'Kioku';
  const bar = standaloneBar({ href: '/login' });

  const username = input({ name: 'username', autocomplete: 'username', autocapitalize: 'none', spellcheck: 'false', required: true, maxlength: '32', value: ctx.query.get('username') || '' });
  const pw = passwordField({ name: 'password', autocomplete: 'current-password', required: true, maxlength: '256' });
  const err = formError();
  const submit = h('button', { type: 'submit', class: 'btn btn--primary auth-card__submit', 'data-magnetic': true }, h('span', { class: 'btn__label' }, 'Sign in'), icon('chevron-right'));

  let notice = null;
  if (ctx.query.get('registered') === '1') {
    notice = h('p', { class: 'auth-notice auth-notice--success', role: 'status', 'data-quiet': '' }, icon('check-circle', { size: 18 }), h('span', null, 'Account created. You can sign in now.'));
  }

  const form = h(
    'form',
    { class: 'auth-card__form', novalidate: true, 'data-solid': '' },
    notice,
    field({ label: 'Username', control: username }),
    labeled('Password', pw.wrap, pw.input),
    err,
    submit,
  );

  form.addEventListener('submit', async (e) => {
    e.preventDefault();
    showError(err, null);
    const u = username.value.trim();
    const p = pw.input.value;
    if (!u || !p) {
      showError(err, 'Enter your username and password.');
      (u ? pw.input : username).focus();
      return;
    }
    submit.disabled = true;
    submit.classList.add('is-busy');
    try {
      const res = await post('/api/auth/login', { username: u, password: p });
      await completeLogin(res.user, ctx.query.get('next'));
    } catch (error) {
      if (ctx.signal.aborted) return;
      const message = error.code === 'account_pending' ? 'Your account is awaiting administrator approval. You can sign in once it has been approved.' : errorMessage(error);
      showError(err, message);
      pw.input.select();
    } finally {
      submit.disabled = false;
      submit.classList.remove('is-busy');
    }
  });

  const card = h(
    'section',
    { class: 'auth-card' },
    h('div', { class: 'auth-card__head', 'data-quiet': '' }, logoMark(28), h('h1', { class: 'auth-card__title' }, `Sign in to ${site}`), h('p', { class: 'auth-card__sub muted' }, 'Fast, verified file sharing.')),
    form,
    store.config?.registration_enabled ? h('p', { class: 'auth-card__foot muted', 'data-quiet': '' }, 'No account yet? ', h('a', { href: '/register' }, 'Create one')) : null,
  );

  root.append(h('div', { class: 'auth-page' }, bar.el, h('div', { class: 'auth-page__center' }, card)));
  requestAnimationFrame(() => (username.value ? pw.input : username).focus());
  return () => bar.dispose();
}
