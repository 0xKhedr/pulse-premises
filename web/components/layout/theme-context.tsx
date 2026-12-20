'use client';

import { createContext, useCallback, useContext, useEffect, useMemo, useState, type ReactNode } from 'react';
import { Theme } from '@carbon/react';

export type CarbonTheme = 'white' | 'g100';

const THEME_STORAGE_KEY = 'pulse.carbon.theme';

type ThemeContextValue = {
  theme: CarbonTheme;
  setTheme: (next: CarbonTheme) => void;
  toggleTheme: () => void;
};

const ThemeContext = createContext<ThemeContextValue>({
  theme: 'white',
  setTheme: () => undefined,
  toggleTheme: () => undefined,
});

function applyDocumentTheme(theme: CarbonTheme) {
  if (typeof document === 'undefined') return;
  const root = document.documentElement;
  root.dataset.theme = theme;
  root.classList.remove('cds--white', 'cds--g10', 'cds--g90', 'cds--g100');
  root.classList.add(theme === 'g100' ? 'cds--g100' : 'cds--white');
  root.style.colorScheme = theme === 'g100' ? 'dark' : 'light';
}

export function CarbonThemeProvider({ children }: { children: ReactNode }) {
  const [theme, setThemeState] = useState<CarbonTheme>('white');

  useEffect(() => {
    try {
      const saved = window.localStorage.getItem(THEME_STORAGE_KEY);
      if (saved === 'g100' || saved === 'white') {
        setThemeState(saved);
        applyDocumentTheme(saved);
      } else {
        applyDocumentTheme('white');
      }
    } catch {
      applyDocumentTheme('white');
    }
  }, []);

  const setTheme = useCallback((next: CarbonTheme) => {
    setThemeState(next);
    applyDocumentTheme(next);
    try {
      window.localStorage.setItem(THEME_STORAGE_KEY, next);
    } catch {
      // ignore storage errors
    }
  }, []);

  const toggleTheme = useCallback(() => {
    setTheme(theme === 'white' ? 'g100' : 'white');
  }, [theme, setTheme]);

  const value = useMemo(() => ({ theme, setTheme, toggleTheme }), [theme, setTheme, toggleTheme]);

  return (
    <ThemeContext.Provider value={value}>
      <Theme theme={theme} as="div" className="pulse-theme-root">
        {children}
      </Theme>
    </ThemeContext.Provider>
  );
}

export function useCarbonTheme() {
  return useContext(ThemeContext);
}
