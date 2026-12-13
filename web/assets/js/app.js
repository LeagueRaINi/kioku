// Entry point: theme, config + session bootstrap, routing, shell.
import { h, withTransition } from './dom.js';
import { setUnauthorizedHandler, superseded } from './api.js';
import { store, loadConfig, refreshMe, isAdmin, subscribe } from './state.js';
import { initTheme } from './theme.js';
import { route, matchRoute, navigate, startRouter } from './router.js';
import { sessionExpired } from './session.js';
import { createShell } from './components/shell.js';
import { closeMenu } from './components/menu.js';
import { createUploadPanel } from './upload/panel.js';
import { dragHasFiles } from './upload/sources.js';
import { emptyState, errorState, linkButton, setTitle, spinner } from './components/ui.js';
import { initEffects } from './effects.js';
import { SignalField } from './components/signal-field.js';
import { registerServiceWorker, initOfflineBanner, initInstall, initUploadBadge } from './pwa.js';
import { uploads } from './upload/engine.js';

const AUTH = { auth: true };
const ADMIN = { auth: true, admin: true };

route('/login', () => import('./views/login.js'), { guestOnly: true });
route('/register', () => import('./views/register.js'), { guestOnly: true });
route('/s/:token', () => import('./views/public-share.js'), { public: true });
route('/files', () => import('./views/files.js'), AUTH);
route('/files/:id', () => import('./views/files.js'), AUTH);
route('/shares', () => import('./views/shares.js'), AUTH);
route('/account', () => import('./views/account.js'), AUTH);
route('/admin', () => import('./views/admin-dashboard.js'), ADMIN);
route('/admin/users', () => import('./views/admin-users.js'), ADMIN);
route('/admin/files', () => import('./views/admin-files.js'), ADMIN);
route('/admin/shares', () => import('./views/admin-shares.js'), ADMIN);
route('/admin/storage', () => import('./views/admin-storage.js'), ADMIN);
route('/admin/settings', () => import('./views/admin-settings.js'), ADMIN);

const appEl = document.getElementById('app');
let shell = null;
let uploadPanel = null;
let current = { controller: null, cleanup: null };
let renderSeq = 0;
// The signal field lives only behind the standalone pages (login, register, public share).
let pageField = null;

function teardown() {
  // Menus, dialogs and the viewer hold closures over the view: none may outlive it.
  closeMenu();
  for (const dialog of document.querySelectorAll('dialog[open]')) dialog.close();
  current.controller?.abort(superseded('View closed'));
  try {
    current.cleanup?.();
  } catch (err) {
    console.error(err);
  }
  current = { controller: null, cleanup: null };
}

function ensureShell() {
  pageField?.destroy();
  pageField = null;
  if (!shell) {
    uploadPanel ??= createUploadPanel();
    shell = createShell(uploadPanel);
    appEl.replaceChildren(shell.el);
  }
  return shell;
}

function standaloneRoot() {
  if (shell) {
    shell.destroy();
    shell = null;
  }
  pageField?.destroy();
  const root = h('div', { class: 'standalone' });
  appEl.replaceChildren(root);
  pageField = new SignalField(root, { fixed: true });
  return root;
}

function notFound(root) {
  setTitle('Not found');
  root.append(
    h(
      'div',
      { class: 'page' },
      emptyState({
        icon: 'alert',
        title: 'Page not found',
        text: 'The page you are looking for does not exist or has moved.',
        actions: [linkButton({ label: 'Go to my files', href: '/files', icon: 'folder', variant: 'primary' })],
      }),
    ),
  );
}

async function render() {
  const seq = ++renderSeq;
  const path = location.pathname;
  const loggedIn = !!store.user;

  if (path === '/' || path === '') {
    navigate(loggedIn ? '/files' : '/login', { replace: true });
    return;
  }
  const match = matchRoute(path);
  if (!match) {
    if (!loggedIn) {
      navigate('/login', { replace: true });
      return;
    }
    withTransition(() => {
      teardown();
      const s = ensureShell();
      s.setActive(path);
      s.view.className = 'view';
      s.view.replaceChildren();
      notFound(s.view);
      return s.view;
    });
    return;
  }
  const { meta } = match.route;
  if (meta.auth && !loggedIn) {
    navigate(`/login?next=${encodeURIComponent(path + location.search)}`, { replace: true });
    return;
  }
  if (meta.admin && !isAdmin()) {
    navigate('/files', { replace: true });
    return;
  }
  if (meta.guestOnly && loggedIn) {
    navigate('/files', { replace: true });
    return;
  }

  let mod;
  try {
    mod = await match.route.load();
  } catch (err) {
    if (seq !== renderSeq) return;
    teardown();
    const root = meta.auth ? ensureShell().view : standaloneRoot();
    root.replaceChildren(h('div', { class: 'page' }, errorState(err, () => location.reload())));
    return;
  }
  if (seq !== renderSeq) return;

  withTransition(() => {
    teardown();
    let root;
    if (meta.auth) {
      const s = ensureShell();
      s.setActive(path);
      root = s.view;
      root.className = 'view';
      root.replaceChildren();
      root.scrollTop = 0;
    } else {
      root = standaloneRoot();
    }
    const controller = new AbortController();
    current.controller = controller;
    const ctx = { params: match.params, query: new URLSearchParams(location.search), signal: controller.signal, path };
    try {
      const cleanup = mod.mount(root, ctx);
      current.cleanup = typeof cleanup === 'function' ? cleanup : null;
    } catch (err) {
      console.error(err);
      root.replaceChildren(h('div', { class: 'page' }, errorState(err, () => location.reload())));
    }
    // Standalone roots host the fixed signal field: animate the page content, not the root.
    return meta.auth ? root : root.lastElementChild;
  });
}

async function boot() {
  initTheme();
  initEffects();
  setUnauthorizedHandler(sessionExpired);
  try {
    await Promise.all([loadConfig(), refreshMe()]);
  } catch (err) {
    appEl.replaceChildren(h('div', { class: 'page boot-error' }, errorState(err, () => location.reload())));
    appEl.removeAttribute('aria-busy');
    return;
  }
  appEl.removeAttribute('aria-busy');
  // Losing the admin role (or the session) while on a guarded page re-evaluates the route.
  let lastKey = `${store.user?.id ?? ''}:${store.user?.role ?? ''}`;
  subscribe(() => {
    const key = `${store.user?.id ?? ''}:${store.user?.role ?? ''}`;
    if (key === lastKey) return;
    lastKey = key;
    const m = matchRoute(location.pathname);
    if (m?.route.meta.admin && !isAdmin() && store.user) navigate('/files', { replace: true });
  });
  startRouter(render);
}

// A file dropped outside a drop zone must never navigate the tab away (and kill uploads).
for (const type of ['dragover', 'drop']) {
  window.addEventListener(type, (e) => {
    if (dragHasFiles(e) && !e.defaultPrevented) {
      e.preventDefault();
      if (type === 'dragover') e.dataTransfer.dropEffect = 'none';
    }
  });
}

// PWA: capture the install prompt early, register the worker, offline banner, app badge.
initInstall();
registerServiceWorker();
initOfflineBanner();
initUploadBadge(uploads);

appEl.replaceChildren(h('div', { class: 'boot-splash' }, spinner(28)));
boot();
