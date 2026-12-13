import { create } from 'zustand'

type Theme = 'dark' | 'light'

interface ThemeState {
  theme: Theme
  toggleTheme: () => void
  initTheme: () => void
}

export const useThemeStore = create<ThemeState>(set => ({
  theme: 'dark',
  toggleTheme: () =>
    set(state => {
      const next: Theme = state.theme === 'dark' ? 'light' : 'dark'
      document.documentElement.classList.toggle('dark', next === 'dark')
      document.documentElement.classList.toggle('light', next === 'light')
      localStorage.setItem('shipkeeper-theme', next)
      return { theme: next }
    }),
  initTheme: () => {
    const saved = localStorage.getItem('shipkeeper-theme') as Theme | null
    const theme: Theme = saved ?? 'dark'
    document.documentElement.classList.toggle('dark', theme === 'dark')
    document.documentElement.classList.toggle('light', theme === 'light')
    set({ theme })
  },
}))
