export const THEME_STORAGE_KEY = 'tf-arch-theme';
export const DARK_THEME = 'dark';
export const LIGHT_THEME = 'light';

export function normalizeTheme(value) {
  return value === LIGHT_THEME ? LIGHT_THEME : DARK_THEME;
}

export function getStoredTheme(storage) {
  try {
    const resolvedStorage = storage ?? globalThis.window?.localStorage;
    return normalizeTheme(resolvedStorage?.getItem(THEME_STORAGE_KEY));
  } catch {
    return DARK_THEME;
  }
}

export function applyTheme(theme, root = globalThis.document?.documentElement) {
  const next = normalizeTheme(theme);
  if (!root) return next;
  root.dataset.theme = next;
  root.style.colorScheme = next;
  return next;
}

export function storeTheme(theme, storage) {
  const next = normalizeTheme(theme);
  try {
    const resolvedStorage = storage ?? globalThis.window?.localStorage;
    resolvedStorage?.setItem(THEME_STORAGE_KEY, next);
  } catch {
    // Ignore storage failures (private mode / denied storage).
  }
  return next;
}

export function toggleTheme(currentTheme) {
  return normalizeTheme(currentTheme) === DARK_THEME ? LIGHT_THEME : DARK_THEME;
}
