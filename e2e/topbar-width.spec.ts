import { test, expect, type Page, type Route } from '@playwright/test'
import { makeImageInfo } from '../shared/imageInfo.fixture'
import type { Stack } from '../shared/types'

// Barre du haut à plusieurs largeurs, sidebar dépliée et repliée : le bouton SONDER tient dans la fenêtre et dans la
// barre, et le document ne déborde pas en largeur. Non-régression du débordement à 390 px, sidebar dépliée (en 390 px,
// la sidebar dépliée se superpose désormais au contenu : voir e2e/narrow-layout.spec.ts).

const NOW = '2026-11-20T10:00:00.000Z'

const stack: Stack = {
  id: 1,
  name: 'stack-1',
  environmentId: 1,
  environmentName: 'vm-test',
  status: 'up-to-date',
  images: [makeImageInfo({ name: 'ghcr.io/test/img:latest', cacheKey: 'ghcr.io/test/img:latest', localDigest: 'sha256:a', remoteDigest: 'sha256:a', hasUpdate: false })],
  isShipKeeper: false,
  isExcluded: false,
  isManaged: true,
  gitManaged: false,
  hoistable: false,
  hoistBlocker: null,
  checkedAt: NOW,
}

function json(route: Route, body: unknown): Promise<void> {
  return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(body) })
}

async function mockApi(page: Page): Promise<void> {
  await page.route('**/api/**', route => {
    const path = new URL(route.request().url()).pathname
    if (path === '/api/auth/me') return json(route, { user: { id: 'u1', username: 'alice', role: 'admin', createdAt: NOW, updatedAt: NOW } })
    if (path === '/api/config/public') return json(route, { defaultLanguage: 'fr' })
    if (path === '/api/about') return json(route, { version: '1.0.2' })
    if (path === '/api/environments') return json(route, [{ id: 1, name: 'vm-test', status: 1, url: 'tcp://vm', stackCount: 1 }])
    if (path === '/api/stacks') return json(route, [stack])
    if (path === '/api/portainer/status') {
      return json(route, { status: 'ok', checkedAt: NOW, version: '2.39.4', compatible: true, maintained: true, minimumRequired: '2.27.0', maintainedLines: [] })
    }
    // Un sondage déjà fait : le texte « Dernier sondage : … », le plus long de la barre, est affiché.
    if (path === '/api/logs') {
      return json(route, [{ id: 1, type: 'scan', environment: 'vm-test', status: 'success', started_at: NOW, finished_at: NOW, actor: 'scheduler' }])
    }
    return json(route, {})
  })
}

const CASES = [
  { width: 390, collapsed: false },
  { width: 390, collapsed: true },
  { width: 1280, collapsed: false },
  { width: 1280, collapsed: true },
] as const

for (const { width, collapsed } of CASES) {
  test(`${String(width)} px, sidebar ${collapsed ? 'repliée' : 'dépliée'} : SONDER dans la fenêtre et la barre, pas de débordement horizontal`, async ({ page }) => {
    await page.setViewportSize({ width, height: 800 })
    await page.addInitScript((isCollapsed: boolean) => {
      localStorage.setItem('shipkeeper.language', 'fr')
      localStorage.setItem('sidebar-collapsed', String(isCollapsed))
    }, collapsed)
    await mockApi(page)
    await page.goto('/')
    await expect(page.getByRole('heading', { name: 'stack-1' })).toBeVisible()
    // Sous sm, la sidebar démarre repliée quel que soit le choix mémorisé : on l'ouvre avec son bouton.
    if (width < 640 && !collapsed) await page.getByRole('button', { name: 'Étendre la sidebar' }).click()
    await expect(page.getByText(/^Dernier sondage/)).toBeVisible()

    const scout = page.getByRole('button', { name: /Sonder/ })
    await expect(scout).toBeVisible()
    const box = await scout.boundingBox()
    if (box === null) throw new Error('bouton SONDER introuvable ou invisible')
    expect(box.x).toBeGreaterThanOrEqual(0)
    expect(box.x + box.width).toBeLessThanOrEqual(width)

    // Rien n'est coupé par l'overflow-hidden de la colonne : le bouton tient dans la barre du haut.
    const header = await page.locator('header').boundingBox()
    if (header === null) throw new Error('barre du haut introuvable')
    expect(box.x + box.width).toBeLessThanOrEqual(header.x + header.width)

    const overflowX = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth)
    expect(overflowX).toBe(0)
  })
}
