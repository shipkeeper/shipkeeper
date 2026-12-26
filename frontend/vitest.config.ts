import { defineConfig } from 'vitest/config'
import react from '@vitejs/plugin-react'
import path from 'path'

export default defineConfig({
  plugins: [react()],
  test: {
    globals: true,
    environment: 'jsdom',
    include: ['src/**/*.test.{ts,tsx}'],
    setupFiles: ['src/test-setup.ts'],
    server: {
      deps: {
        // Rechargé par vi.resetModules() (src/i18n/defaultLanguage.test.ts) : le détecteur garde en mémoire son test
        // de disponibilité du localStorage, qui doit repartir de zéro à chaque cas, comme au chargement d'une page.
        inline: ['i18next-browser-languagedetector'],
      },
    },
  },
  resolve: {
    alias: {
      '@shared': path.resolve(__dirname, '../shared'),
    },
  },
})
