(function () {
  try {
    if (typeof window !== 'undefined') {
      window.MODE_BASE_HEIGHT = 28;
      globalThis.MODE_BASE_HEIGHT = 28;
    }
  } catch (e) {}
  try {
    var mode = localStorage.getItem('byok-theme');
    if (mode !== 'light' && mode !== 'dark' && mode !== 'system') {
      mode = 'dark';
      try {
        var saved = localStorage.getItem('byok-chat-store');
        var persisted = saved ? JSON.parse(saved) : null;
        var storedMode = persisted && persisted.state && persisted.state.theme;
        if (storedMode === 'light' || storedMode === 'dark' || storedMode === 'system') {
          mode = storedMode;
        }
      } catch (e) {}
    }
    var prefersDark = Boolean(
      window.matchMedia && window.matchMedia('(prefers-color-scheme: dark)').matches
    );
    var resolved = mode === 'system' ? (prefersDark ? 'dark' : 'light') : mode;
    document.documentElement.setAttribute('data-theme', resolved);
    document.documentElement.style.colorScheme = resolved;
    if (resolved === 'dark') {
      document.documentElement.classList.add('dark');
      document.documentElement.classList.remove('light');
    } else {
      document.documentElement.classList.add('light');
      document.documentElement.classList.remove('dark');
    }
  } catch (e) {}
})();
