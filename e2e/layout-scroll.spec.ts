import { test, expect, type Page, type Route } from '@playwright/test'
import { makeImageInfo } from '../shared/imageInfo.fixture'
import type { Stack } from '../shared/types'

// Non-régression du « double défilement » : seul <main> défile, jamais le document. Un élément en
// position absolute sans ancêtre positionné (ici le texte sr-only d'un HISSER désactivé) se plaçait par
// rapport à la page entière, échappait à la découpe de <main overflow-auto> et rallongeait le document :
// une fois <main> en bas, la page défilait encore d'autant. La mise en page n'existe pas sous jsdom,
// d'où un test navigateur.

const NOW = '2026-11-20T10:00:00.000Z'
const STACK_COUNT = 40

// Une stack sur trois a une mise à jour mais un HISSER désactivé (stack Git) : son texte sr-only est
// rendu, y compris dans les dernières cartes, bien sous le pli.
const stacks: Stack[] = Array.from({ length: STACK_COUNT }, (_, i) => {
  const blocked = i % 3 === 0
  return {
    id: i + 1,
    name: `stack-${String(i + 1)}`,
    environmentId: 1,
    environmentName: 'vm-test',
    status: blocked ? 'update-available' : 'up-to-date',
    images: [makeImageInfo({
      name: `ghcr.io/test/img-${String(i + 1)}:latest`,
      cacheKey: `ghcr.io/test/img-${String(i + 1)}:latest`,
      localDigest: 'sha256:a',
      remoteDigest: blocked ? 'sha256:b' : 'sha256:a',
      hasUpdate: blocked,
    })],
    isShipKeeper: false,
    isExcluded: false,
    isManaged: true,
    gitManaged: blocked,
    hoistable: false,
    hoistBlocker: blocked ? 'git-managed' : null,
    checkedAt: NOW,
  }
})

function json(route: Route, body: unknown): Promise<void> {
  return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(body) })
}

async function mockApi(page: Page): Promise<void> {
  await page.route('**/api/**', route => {
    const path = new URL(route.request().url()).pathname
    if (path === '/api/auth/me') return json(route, { user: { id: 'u1', username: 'alice', role: 'admin', createdAt: NOW, updatedAt: NOW } })
    if (path === '/api/config/public') return json(route, { defaultLanguage: 'fr' })
    if (path === '/api/environments') return json(route, [{ id: 1, name: 'vm-test', status: 1, url: 'tcp://vm', stackCount: STACK_COUNT }])
    if (path === '/api/stacks') return json(route, stacks)
    if (path === '/api/portainer/status') {
      return json(route, { status: 'ok', checkedAt: NOW, version: '2.39.4', compatible: true, maintained: true, minimumRequired: '2.27.0', maintainedLines: [] })
    }
    return json(route, {})
  })
}

test('dashboard défilé jusqu\'en bas : seul <main> défile, le document ne déborde pas', async ({ page }) => {
  // Fenêtre étroite : peu de cartes par ligne, donc des HISSER désactivés loin sous le pli.
  await page.setViewportSize({ width: 1000, height: 800 })
  await page.addInitScript(() => { localStorage.setItem('shipkeeper.language', 'fr') })
  await mockApi(page)
  await page.goto('/')
  await expect(page.getByRole('heading', { name: `stack-${String(STACK_COUNT)}` })).toBeVisible()

  const main = page.locator('main')
  const box = await main.boundingBox()
  if (box === null) throw new Error('<main> introuvable ou invisible')
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2)

  // Défile bien au-delà du bas de <main> : le surplus enchaînerait sur le document s'il débordait.
  const mainScrollable = await main.evaluate(el => el.scrollHeight - el.clientHeight)
  expect(mainScrollable).toBeGreaterThan(0)
  for (let scrolled = 0; scrolled < mainScrollable * 2; scrolled += 500) {
    await page.mouse.wheel(0, 500)
  }

  await expect.poll(() => main.evaluate(el => el.scrollHeight - el.clientHeight - el.scrollTop)).toBeLessThanOrEqual(1)
  const doc = await page.evaluate(() => ({
    overflow: document.documentElement.scrollHeight - window.innerHeight,
    scrollY: window.scrollY,
  }))
  expect(doc).toEqual({ overflow: 0, scrollY: 0 })
})
