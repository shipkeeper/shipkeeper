import { defineConfig, devices } from '@playwright/test'

// Tests E2E du frontend (conception B, §8.3) : serveur Vite du frontend seul, toute l'API simulée par page.route
// dans chaque test (aucun backend, aucun Portainer). Horloge du navigateur simulée (page.clock) pour l'attente de
// waitSeconds.
export default defineConfig({
  testDir: './e2e',
  fullyParallel: true,
  forbidOnly: true,
  retries: 0,
  reporter: [['list'], ['html', { open: 'never' }]],
  use: {
    baseURL: 'http://localhost:5173',
    locale: 'fr-FR',
    trace: 'retain-on-failure',
  },
  projects: [{ name: 'chromium', use: { ...devices['Desktop Chrome'] } }],
  webServer: {
    command: 'npm run dev:frontend -- --strictPort',
    url: 'http://localhost:5173',
    reuseExistingServer: true,
    timeout: 60_000,
  },
})
