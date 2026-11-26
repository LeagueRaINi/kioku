// Sign-in / sign-out transitions shared by the login view, shell and API 401 handling.
import { post } from './api.js';
import { store, setState, refreshMe } from './state.js';
import { navigate } from './router.js';
import { uploads } from './upload/engine.js';
import { confirmDialog } from './components/dialog.js';
import { toast } from './components/toast.js';

/** Only allow same-origin app paths as post-login redirect targets. */
export function safeNext(next) {
  if (!next || typeof next !== 'string') return '/files';
  if (!next.startsWith('/') || next.startsWith('//') || next.startsWith('/\\') || next.startsWith('/login') || next.startsWith('/register')) return '/files';
  return next;
}

export async function completeLogin(user, next) {
  setState({ user });
  await refreshMe().catch(() => {});
  uploads.resumeAfterAuth();
  navigate(safeNext(next), { replace: true });
}

/** Called when any API call reports the session is gone. */
export function sessionExpired() {
  if (!store.user) return;
  setState({ user: null, usage: null });
  const here = location.pathname + location.search;
  toast('Your session ended. Sign in again to continue.', { tone: 'warning' });
  navigate(`/login?next=${encodeURIComponent(here)}`, { replace: true });
}

export async function logout() {
  if (uploads.isBusy) {
    const ok = await confirmDialog({
      title: 'Sign out during uploads?',
      message: 'Uploads in progress will stop. Re-select the same files after signing in again to resume where they left off.',
      confirmLabel: 'Sign out',
      danger: true,
    });
    if (!ok) return;
    uploads.pauseAll();
  }
  try {
    await post('/api/auth/logout');
  } catch {
    /* session may already be gone */
  }
  location.assign('/login');
}
