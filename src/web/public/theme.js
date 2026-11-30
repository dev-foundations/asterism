// Applies the saved theme before the first paint, so the window never flashes the wrong
// colours. A classic (blocking) script because the CSP allows no inline scripts.
// Same rule as loadSettings() in src/web/lib/settings.ts: no saved v2 choice means System.
(function () {
  var theme = 'system';
  try {
    var saved = JSON.parse(localStorage.getItem('asterism.settings.v2') || 'null');
    if (saved && (saved.theme === 'light' || saved.theme === 'dark')) theme = saved.theme;
  } catch (e) {
    // storage disabled or corrupt: follow the system
  }
  if (theme === 'system') theme = window.matchMedia('(prefers-color-scheme: light)').matches ? 'light' : 'dark';
  document.documentElement.setAttribute('data-theme', theme);
})();
