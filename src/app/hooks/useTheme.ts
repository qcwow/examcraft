import { useEffect, useState } from 'react';
import type { ThemeMode } from '../navigation';

export function useTheme() {
  const [theme, setTheme] = useState<ThemeMode>(
    () => (localStorage.getItem('ec_theme') as ThemeMode) || 'light'
  );

  useEffect(() => {
    document.documentElement.setAttribute('data-theme', theme);
    localStorage.setItem('ec_theme', theme);
  }, [theme]);

  const cycleTheme = () => {
    setTheme((prev) => (prev === 'light' ? 'eyecare' : prev === 'eyecare' ? 'dark' : 'light'));
  };

  return { theme, setTheme, cycleTheme };
}
