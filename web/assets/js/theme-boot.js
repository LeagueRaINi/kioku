// Classic (non-module) script loaded in <head> so the theme is applied before first paint.
(function () {
  var pref = 'system';
  try {
    var raw = localStorage.getItem('kioku.theme');
    if (raw) pref = JSON.parse(raw);
  } catch (e) {
    pref = 'system';
  }
  var dark = pref === 'dark' || (pref !== 'light' && window.matchMedia('(prefers-color-scheme: dark)').matches);
  document.documentElement.setAttribute('data-theme', dark ? 'dark' : 'light');
})();
