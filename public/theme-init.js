(function () {
  try {
    // Keep in sync with THEME_STORAGE_KEY in src/theme.js.
    var theme = localStorage.getItem('tf-arch-theme') === 'light' ? 'light' : 'dark';
    document.documentElement.dataset.theme = theme;
    document.documentElement.style.colorScheme = theme;
  } catch (e) {
    document.documentElement.dataset.theme = 'dark';
    document.documentElement.style.colorScheme = 'dark';
  }
})();
