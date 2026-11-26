// Authenticated app shell: sidebar navigation, usage meter, user menu, mobile drawer.
import { h, text } from '../dom.js';
import { icon } from '../icons.js';
import { store, subscribe, isAdmin } from '../state.js';
import { effectiveTheme, toggleTheme, onThemeChange } from '../theme.js';
import { navigate } from '../router.js';
import { logout } from '../session.js';
import { usageMeter } from './ui.js';
import { showMenu } from './menu.js';
import { canInstall, promptInstall } from '../pwa.js';

function navLink(href, iconName, label) {
  return h('a', { class: 'nav-link', href, dataset: { nav: href } }, icon(iconName), h('span', null, label));
}

/** Monochrome logo glyph. */
export function logoMark(size = 20) {
  return h('span', { class: 'logo-mark', 'aria-hidden': 'true' }, icon('logo', { size }));
}

/** createShell(uploadPanel) → {el, view, setActive(path), destroy()} */
export function createShell(uploadPanel) {
  const siteName = h('span', { class: 'brand__name truncate' });
  const brand = h('a', { class: 'brand', href: '/files' }, logoMark(), siteName);

  const adminSection = h(
    'div',
    { class: 'nav-section' },
    h('p', { class: 'nav-heading' }, 'Administration'),
    navLink('/admin', 'dashboard', 'Dashboard'),
    navLink('/admin/users', 'users', 'Users'),
    navLink('/admin/files', 'database', 'All files'),
    navLink('/admin/shares', 'share', 'All shares'),
    navLink('/admin/storage', 'hard-drive', 'Storage'),
    navLink('/admin/settings', 'settings', 'Settings'),
  );
  const indicator = h('span', { class: 'nav-indicator', 'aria-hidden': 'true' });
  const nav = h(
    'nav',
    { class: 'sidebar__nav', 'aria-label': 'Main' },
    indicator,
    h('div', { class: 'nav-section' }, navLink('/files', 'folder', 'Files'), navLink('/shares', 'link', 'Shares'), navLink('/account', 'user', 'Account')),
    adminSection,
  );

  const meter = usageMeter();
  const avatar = h('span', { class: 'avatar', 'aria-hidden': 'true' });
  const userName = h('span', { class: 'user-chip__name truncate' });
  const userRole = h('span', { class: 'user-chip__role' });
  const userChip = h(
    'button',
    { type: 'button', class: 'user-chip', 'aria-haspopup': 'menu', 'aria-expanded': 'false', 'aria-label': 'Account menu' },
    avatar,
    h('span', { class: 'user-chip__text' }, userName, userRole),
    icon('more-v', { size: 14, className: 'user-chip__more' }),
  );
  userChip.addEventListener('click', () =>
    showMenu(
      [
        { heading: store.user?.username ?? '' },
        { label: 'Account', icon: 'user', onSelect: () => navigate('/account') },
        canInstall() ? { label: 'Install app', icon: 'download', onSelect: promptInstall } : null,
        { separator: true },
        { label: 'Sign out', icon: 'logout', danger: true, onSelect: logout },
      ],
      { anchor: userChip },
    ),
  );

  const themeBtn = h('button', { type: 'button', class: 'btn btn--ghost btn--icon btn--sm' });
  themeBtn.addEventListener('click', () => toggleTheme(themeBtn));
  const updateThemeBtn = () => {
    const dark = effectiveTheme() === 'dark';
    themeBtn.replaceChildren(icon(dark ? 'sun' : 'moon', { size: 14 }));
    themeBtn.setAttribute('aria-label', dark ? 'Switch to light theme' : 'Switch to dark theme');
    themeBtn.title = themeBtn.getAttribute('aria-label');
  };
  updateThemeBtn();

  const sidebar = h(
    'aside',
    { class: 'sidebar', id: 'sidebar' },
    h('div', { class: 'sidebar__top' }, brand, themeBtn),
    nav,
    h('div', { class: 'sidebar__foot' }, meter, userChip),
  );

  const view = h('main', { class: 'view', id: 'view', tabindex: '-1' });
  const menuBtn = h('button', { type: 'button', class: 'btn btn--ghost btn--icon topbar__menu', 'aria-label': 'Open navigation', 'aria-controls': 'sidebar', 'aria-expanded': 'false' }, icon('menu'));
  const topTitle = h('span', { class: 'topbar__title truncate' });
  const topbar = h('header', { class: 'topbar' }, menuBtn, h('a', { class: 'topbar__brand', href: '/files' }, logoMark(18), topTitle));
  const scrim = h('div', { class: 'scrim', 'aria-hidden': 'true' });

  const el = h('div', { class: 'shell' }, sidebar, h('div', { class: 'shell__main' }, topbar, view), scrim, uploadPanel);

  function setDrawer(open) {
    el.classList.toggle('is-drawer-open', open);
    menuBtn.setAttribute('aria-expanded', String(open));
    if (open) {
      sidebar.querySelector('a, button')?.focus();
      requestAnimationFrame(placeIndicator);
    }
  }
  menuBtn.addEventListener('click', () => setDrawer(!el.classList.contains('is-drawer-open')));
  scrim.addEventListener('click', () => setDrawer(false));
  sidebar.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && el.classList.contains('is-drawer-open')) {
      setDrawer(false);
      menuBtn.focus();
    }
  });
  nav.addEventListener('click', (e) => {
    if (e.target.closest('a')) setDrawer(false);
  });

  function update() {
    const site = store.config?.site_name || 'Kioku';
    text(siteName, site);
    text(topTitle, site);
    const u = store.user;
    if (u) {
      text(userName, u.username);
      text(userRole, u.role === 'admin' ? 'Administrator' : 'Member');
      text(avatar, u.username.slice(0, 1).toUpperCase());
    }
    const wasHidden = adminSection.hidden;
    adminSection.hidden = !isAdmin();
    if (wasHidden !== adminSection.hidden) placeIndicator();
    meter.update();
  }

  // The active indicator bar slides between items (transform only).
  let activeLink = null;
  function placeIndicator() {
    if (!activeLink || !activeLink.offsetHeight) {
      indicator.classList.remove('is-on');
      return;
    }
    const first = !indicator.classList.contains('is-on');
    indicator.classList.toggle('is-instant', first);
    indicator.style.transform = `translateY(${activeLink.offsetTop + 8}px)`;
    indicator.style.height = `${activeLink.offsetHeight - 16}px`;
    indicator.classList.add('is-on');
  }

  update();
  const unsub = subscribe(update);
  const unTheme = onThemeChange(updateThemeBtn);

  function setActive(path) {
    let best = null;
    for (const a of nav.querySelectorAll('.nav-link')) {
      const href = a.dataset.nav;
      const match = path === href || path.startsWith(`${href}/`);
      if (match && (!best || href.length > best.dataset.nav.length)) best = a;
      a.removeAttribute('aria-current');
    }
    best?.setAttribute('aria-current', 'page');
    activeLink = best;
    requestAnimationFrame(placeIndicator);
    setDrawer(false);
  }

  return {
    el,
    view,
    setActive,
    destroy() {
      unsub();
      unTheme();
      el.remove();
    },
  };
}
