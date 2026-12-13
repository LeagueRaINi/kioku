// History-API router. Routes map a path pattern to a lazily imported view module.

const routes = [];
let renderFn = null;

/**
 * Register a route.
 * @param {string} pattern e.g. '/files/:id'
 * @param {() => Promise<{mount: Function}>} load
 * @param {{auth?: boolean, admin?: boolean, shell?: boolean, guestOnly?: boolean, nav?: string}} meta
 */
export function route(pattern, load, meta = {}) {
  const keys = [];
  const re = new RegExp(
    `^${pattern.replace(/\/:([a-z_]+)/gi, (_, k) => {
      keys.push(k);
      return '/([^/]+)';
    })}/?$`,
  );
  routes.push({ pattern, re, keys, load, meta });
}

export function matchRoute(pathname) {
  for (const r of routes) {
    const m = r.re.exec(pathname);
    if (m) {
      const params = {};
      try {
        r.keys.forEach((k, i) => {
          params[k] = decodeURIComponent(m[i + 1]);
        });
      } catch {
        continue; // malformed percent-escape: not a valid parameter, so no match
      }
      return { route: r, params };
    }
  }
  return null;
}

export function currentPath() {
  return location.pathname + location.search;
}

export function navigate(to, { replace = false } = {}) {
  const url = new URL(to, location.origin);
  const next = url.pathname + url.search + url.hash;
  if (next === currentPath() + location.hash && !replace) {
    renderFn?.();
    return;
  }
  if (replace) history.replaceState(null, '', next);
  else history.pushState(null, '', next);
  renderFn?.();
}

export function startRouter(render) {
  renderFn = render;
  window.addEventListener('popstate', () => renderFn?.());
  document.addEventListener('click', (e) => {
    if (e.defaultPrevented || e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
    const a = e.target.closest?.('a[href]');
    if (!a || a.target || a.hasAttribute('download') || a.dataset.external !== undefined) return;
    const url = new URL(a.href, location.href);
    if (url.origin !== location.origin || url.pathname.startsWith('/api/') || url.pathname.startsWith('/assets/')) return;
    e.preventDefault();
    navigate(url.pathname + url.search + url.hash);
  });
  renderFn();
}
