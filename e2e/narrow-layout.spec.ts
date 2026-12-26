import { test, expect, type Page, type Route } from '@playwright/test'
import { makeImageInfo } from '../shared/imageInfo.fixture'
import type { LogEntry, Stack } from '../shared/types'

// Dashboard et Logs en 390 et 1280 px, sidebar dépliée et repliée, avec des noms de stacks, d'images et
// d'environnement longs : ni le document ni <main> ne débordent en largeur (aucun contenu coupé à droite).

const NOW = '2026-11-20T10:00:00.000Z'
const ENV_NAME = 'homelab-principal-environment'

function stack(id: number, name: string, status: Stack['status'], images: Stack['images'], overrides: Partial<Stack> = {}): Stack {
  return {
    id,
    name,
    environmentId: 1,
    environmentName: ENV_NAME,
    status,
    images,
    isShipKeeper: false,
    isExcluded: false,
    isManaged: true,
    gitManaged: false,
    hoistable: false,
    hoistBlocker: null,
    checkedAt: NOW,
    ...overrides,
  }
}

const stacks: Stack[] = [
  stack(1, 'authentik-production-identity-provider', 'update-available', [
    makeImageInfo({ name: 'ghcr.io/goauthentik/server:2024.12.3', cacheKey: 'ghcr.io/goauthentik/server:2024.12.3', currentTag: '2024.12.3', remoteDigest: 'sha256:bbb', hasUpdate: true, semverLatest: '2025.2.1' }),
    makeImageInfo({ name: 'docker.io/library/postgres:16-alpine', cacheKey: 'library/postgres:16-alpine', currentTag: '16-alpine' }),
  ], { hoistable: true }),
  stack(2, 'mediaserver-jellyfin-qbittorrent-sonarr-radarr', 'up-to-date', [
    makeImageInfo({ name: 'lscr.io/linuxserver/qbittorrent:latest', cacheKey: 'lscr.io/linuxserver/qbittorrent:latest' }),
    makeImageInfo({ name: 'registry.gitlab.com/some-group/some-subgroup/very-long-project-name/image:latest', cacheKey: 'registry.gitlab.com/some-group/some-subgroup/very-long-project-name/image:latest' }),
  ]),
  stack(3, 'local-built-application-without-registry', 'untracked', [
    makeImageInfo({ name: 'my-local-image-without-registry:dev', cacheKey: 'my-local-image-without-registry:dev', currentTag: 'dev', isUntracked: true, untrackedReason: 'local' }),
  ]),
]

const logs: LogEntry[] = [
  { id: 1, type: 'scan', environment: ENV_NAME, status: 'success', started_at: NOW, finished_at: NOW, actor: 'scheduler', details: { duration_ms: 4200 } },
  {
    id: 2, type: 'deploy', environment: ENV_NAME, status: 'completed', started_at: NOW, finished_at: NOW, actor: 'alice-administrator',
    details: { stack: stacks[0].name, image_before: `ghcr.io/goauthentik/server@sha256:${'0123456789abcdef'.repeat(4)}`, duration_ms: 36000 },
  },
]

function json(route: Route, body: unknown): Promise<void> {
  return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(body) })
}

async function mockApi(page: Page): Promise<void> {
  await page.route('**/api/**', route => {
    const path = new URL(route.request().url()).pathname
    if (path === '/api/auth/me') return json(route, { user: { id: 'u1', username: 'alice', role: 'admin', createdAt: NOW, updatedAt: NOW } })
    if (path === '/api/config/public') return json(route, { defaultLanguage: 'fr' })
    if (path === '/api/about') return json(route, { version: '1.0.2' })
    if (path === '/api/environments') return json(route, [{ id: 1, name: ENV_NAME, status: 1, url: 'tcp://nas', stackCount: stacks.length }])
    if (path === '/api/stacks') return json(route, stacks)
    if (path === '/api/portainer/status') {
      return json(route, { status: 'ok', checkedAt: NOW, version: '2.39.4', compatible: true, maintained: true, minimumRequired: '2.27.0', maintainedLines: [] })
    }
    if (path === '/api/logs/actors') return json(route, ['scheduler', 'alice-administrator'])
    if (path === '/api/logs') return json(route, logs)
    return json(route, {})
  })
}

async function horizontalOverflow(page: Page): Promise<{ document: number; main: number }> {
  return page.evaluate(() => {
    const main = document.querySelector('main')
    if (main === null) throw new Error('<main> introuvable')
    return {
      document: document.documentElement.scrollWidth - window.innerWidth,
      main: main.scrollWidth - main.clientWidth,
    }
  })
}

// Sous sm (640 px), la sidebar démarre toujours repliée : l'état « dépliée » s'obtient avec son bouton.
async function openMenu(page: Page): Promise<void> {
  await page.getByRole('button', { name: 'Étendre la sidebar' }).click()
  await expect(page.getByRole('button', { name: 'Réduire la sidebar' })).toBeVisible()
}

const CASES = [390, 1280].flatMap(width => [false, true].map(collapsed => ({ width, collapsed })))

for (const { width, collapsed } of CASES) {
  const label = `${String(width)} px, sidebar ${collapsed ? 'repliée' : 'dépliée'}`
  const openAfterLoad = width < 640 && !collapsed

  test.describe(label, () => {
    test.beforeEach(async ({ page }) => {
      await page.setViewportSize({ width, height: 800 })
      await page.addInitScript((isCollapsed: boolean) => {
        localStorage.setItem('shipkeeper.language', 'fr')
        localStorage.setItem('sidebar-collapsed', String(isCollapsed))
      }, collapsed)
      await mockApi(page)
    })

    test('dashboard : aucun débordement horizontal', async ({ page }) => {
      await page.goto('/')
      await expect(page.getByRole('heading', { name: stacks[2].name })).toBeVisible()
      await expect(page.getByText('Non surveillées')).toBeVisible()
      if (openAfterLoad) await openMenu(page)

      expect(await horizontalOverflow(page)).toEqual({ document: 0, main: 0 })
    })

    test('logs, détail d\'un hissage déplié : aucun débordement horizontal', async ({ page }) => {
      await page.goto('/logs')
      const deployRow = page.getByRole('button', { name: /Terminé/ })
      await expect(deployRow).toBeVisible()
      await deployRow.click()
      await expect(page.getByText(/image_before/)).toBeVisible()
      if (openAfterLoad) await openMenu(page)

      expect(await horizontalOverflow(page)).toEqual({ document: 0, main: 0 })
    })
  })
}

test('390 px, sidebar ouverte : elle se superpose au contenu, qui garde la largeur de la sidebar repliée', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 800 })
  await page.addInitScript(() => { localStorage.setItem('shipkeeper.language', 'fr') })
  await mockApi(page)
  await page.goto('/')
  await expect(page.getByRole('heading', { name: stacks[0].name })).toBeVisible()
  await openMenu(page)

  await expect(page.locator('aside')).toHaveCSS('position', 'fixed')
  const main = await page.locator('main').boundingBox()
  if (main === null) throw new Error('<main> introuvable')
  expect({ x: main.x, width: main.width }).toEqual({ x: 64, width: 390 - 64 })

  await page.getByRole('button', { name: 'Réduire la sidebar' }).click()
  await expect(page.locator('aside')).not.toHaveCSS('position', 'fixed')
  await expect(page.getByRole('button', { name: /Sonder/ })).toBeInViewport({ ratio: 1 })
})

const INITIAL_STATES = [
  { width: 390, stored: null, collapsed: true },
  { width: 390, stored: 'false', collapsed: true },
  { width: 1280, stored: null, collapsed: false },
  { width: 1280, stored: 'false', collapsed: false },
  { width: 1280, stored: 'true', collapsed: true },
] as const

for (const { width, stored, collapsed } of INITIAL_STATES) {
  test(`chargement en ${String(width)} px, choix mémorisé ${String(stored)} : sidebar ${collapsed ? 'repliée' : 'dépliée'}`, async ({ page }) => {
    await page.setViewportSize({ width, height: 800 })
    await page.addInitScript((value: string | null) => {
      localStorage.setItem('shipkeeper.language', 'fr')
      if (value !== null) localStorage.setItem('sidebar-collapsed', value)
    }, stored)
    await mockApi(page)
    await page.goto('/')
    await expect(page.getByRole('heading', { name: stacks[0].name })).toBeVisible()

    const toggleName = collapsed ? 'Étendre la sidebar' : 'Réduire la sidebar'
    await expect(page.getByRole('button', { name: toggleName })).toBeVisible()
    // Le chargement ne réécrit jamais le choix mémorisé.
    expect(await page.evaluate(() => localStorage.getItem('sidebar-collapsed'))).toBe(stored)
  })
}

test.describe('390 px, menu ouvert par-dessus le contenu : fermeture', () => {
  test.beforeEach(async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 800 })
    await page.addInitScript(() => { localStorage.setItem('shipkeeper.language', 'fr') })
    await mockApi(page)
    await page.goto('/')
    await expect(page.getByRole('heading', { name: stacks[0].name })).toBeVisible()
    await openMenu(page)
    await expect(page.locator('aside')).toHaveCSS('position', 'fixed')
  })

  test('navigation par le menu : il se ferme et la nouvelle page est visible', async ({ page }) => {
    await page.getByRole('link', { name: 'Logs' }).click()

    await expect(page.getByRole('button', { name: 'Étendre la sidebar' })).toBeVisible()
    await expect(page.getByRole('button', { name: 'Fermer le menu' })).toHaveCount(0)
    await expect(page.getByRole('button', { name: /Terminé/ })).toBeInViewport()
    // Fermeture non mémorisée : le choix écrit par le bouton de la sidebar (dépliée) reste celui du stockage.
    expect(await page.evaluate(() => localStorage.getItem('sidebar-collapsed'))).toBe('false')
  })

  test('tap sur le fond assombri : il se ferme, le focus revient au bouton de la sidebar', async ({ page }) => {
    // À droite de la sidebar (208 px), là où le fond est visible.
    await page.getByRole('button', { name: 'Fermer le menu' }).click({ position: { x: 300, y: 400 } })

    const toggle = page.getByRole('button', { name: 'Étendre la sidebar' })
    await expect(toggle).toBeVisible()
    await expect(toggle).toBeFocused()
  })

  test('Échap : il se ferme, le focus revient au bouton de la sidebar', async ({ page }) => {
    await page.keyboard.press('Escape')

    const toggle = page.getByRole('button', { name: 'Étendre la sidebar' })
    await expect(toggle).toBeVisible()
    await expect(toggle).toBeFocused()
  })
})

test('1280 px, sidebar dépliée : ni fond assombri, ni fermeture par Échap ou navigation', async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 800 })
  await page.addInitScript(() => {
    localStorage.setItem('shipkeeper.language', 'fr')
    localStorage.setItem('sidebar-collapsed', 'false')
  })
  await mockApi(page)
  await page.goto('/')
  await expect(page.getByRole('heading', { name: stacks[0].name })).toBeVisible()

  await expect(page.getByRole('button', { name: 'Fermer le menu' })).toBeHidden()
  await page.keyboard.press('Escape')
  await page.getByRole('link', { name: 'Logs' }).click()
  await expect(page.getByRole('button', { name: /Terminé/ })).toBeVisible()
  await expect(page.getByRole('button', { name: 'Réduire la sidebar' })).toBeVisible()
})
