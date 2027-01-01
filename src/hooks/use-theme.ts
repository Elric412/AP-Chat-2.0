import { useEffect, useCallback, useRef } from 'react';
import { useAppStore } from '../store';
import type { ThemeMode, ResolvedTheme } from '../types/ui';

function resolveTheme(mode: ThemeMode, systemPreference: ResolvedTheme): ResolvedTheme {
  if (mode === 'system') return systemPreference;
  return mode;
}

export function useTheme(): {
  theme: ThemeMode;
  resolvedTheme: ResolvedTheme;
  setTheme: (theme: ThemeMode) => void;
  toggleTheme: () => void;
} {
  const theme = useAppStore((s) => s.theme);
  const resolvedTheme = useAppStore((s) => s.resolvedTheme);
  const density = useAppStore((s) => s.density);
  const animSpeed = useAppStore((s) => s.animSpeed);
  const setTheme = useAppStore((s) => s.setTheme);
  const setResolvedTheme = useAppStore((s) => s.setResolvedTheme);
  const isInitialMount = useRef(true);
  const prevResolvedRef = useRef<ResolvedTheme | null>(null);

  useEffect(() => {
    document.documentElement.setAttribute('data-density', density);
  }, [density]);

  useEffect(() => {
    document.documentElement.setAttribute('data-anim-speed', animSpeed);
  }, [animSpeed]);

  /* Sync data-theme attribute and system preference listener */
  useEffect(() => {
    const mediaQuery = window.matchMedia('(prefers-color-scheme: dark)');
    const systemPref: ResolvedTheme = mediaQuery.matches ? 'dark' : 'light';
    const resolved = resolveTheme(theme, systemPref);

    setResolvedTheme(resolved);
    document.documentElement.setAttribute('data-theme', resolved);
    document.documentElement.style.colorScheme = resolved;
    if (resolved === 'dark') {
      document.documentElement.classList.add('dark');
      document.documentElement.classList.remove('light');
    } else {
      document.documentElement.classList.add('light');
      document.documentElement.classList.remove('dark');
    }

    let timer: ReturnType<typeof setTimeout> | undefined;
    // Only apply transition class when changing themes interactively, not on initial mount
    if (!isInitialMount.current && prevResolvedRef.current !== null && prevResolvedRef.current !== resolved) {
      document.documentElement.setAttribute('data-theme-transitioning', '');
      timer = setTimeout(() => {
        document.documentElement.removeAttribute('data-theme-transitioning');
      }, 350);
    }
    isInitialMount.current = false;
    prevResolvedRef.current = resolved;

    const handleChange = (e: MediaQueryListEvent): void => {
      if (theme === 'system') {
        const newResolved = e.matches ? 'dark' : 'light';
        setResolvedTheme(newResolved);
        document.documentElement.setAttribute('data-theme', newResolved);
        document.documentElement.style.colorScheme = newResolved;
        if (newResolved === 'dark') {
          document.documentElement.classList.add('dark');
          document.documentElement.classList.remove('light');
        } else {
          document.documentElement.classList.add('light');
          document.documentElement.classList.remove('dark');
        }
      }
    };

    mediaQuery.addEventListener('change', handleChange);
    return () => {
      if (timer) clearTimeout(timer);
      mediaQuery.removeEventListener('change', handleChange);
    };
  }, [theme, setResolvedTheme]);

  const toggleTheme = useCallback(() => {
    const next: ThemeMode = resolvedTheme === 'dark' ? 'light' : 'dark';
    setTheme(next);
  }, [resolvedTheme, setTheme]);

  return { theme, resolvedTheme, setTheme, toggleTheme };
}
