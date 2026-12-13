import { test, expect, type Page, type Route } from '@playwright/test'
import { makeImageInfo } from '../shared/imageInfo.fixture'
import type { DeployJobStatusResponse, Stack } from '../shared/types'

// HISSER de bout en bout dans le navigateur (conception B, §3.6 et §8.3) : frontend réel, API simulée. Le statut
// du job est piloté par le test (jobState) ; l'horloge du navigateur est simulée pour l'attente de waitSeconds.

const JOB_ID = '6f1c2b0a-3d4e-4f5a-8b9c-0d1e2f3a4b5c'
const WAIT_SECONDS = 180
const NOW = '2026-11-20T10:00:00.000Z'

const stack: Stack = {
  id: 7,
  name: 'sk-r1',
  environmentId: 1,
  environmentName: 'vm-test',
  status: 'update-available',
  images: [makeImageInfo({ name: 'ghcr.io/test/sk-rev:latest', cacheKey: 'ghcr.io/test/sk-rev:latest', localDigest: 'sha256:a', remoteDigest: 'sha256:b', hasUpdate: true })],
  isShipKeeper: false,
  isExcluded: false,
  isManaged: true,
  gitManaged: false,
  hoistable: true,
  hoistBlocker: null,
  checkedAt: NOW,
}

interface ApiState {
  job: { status: DeployJobStatusResponse['status']; code: DeployJobStatusResponse['code'] }
  // Vue serveur de la stack : blocage « deploying » tant qu'un job est actif.
  serverDeploying: boolean
  redeployCalls: number
}

function json(route: Route, body: unknown, status = 200): Promise<void> {
  return route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(body) })
}

async function mockApi(page: Page, state: ApiState): Promise<void> {
  await page.route('**/api/**', route => {
    const url = new URL(route.request().url())
    const path = url.pathname
    if (path === '/api/auth/me') return json(route, { user: { id: 'u1', username: 'alice', role: 'admin', createdAt: NOW, updatedAt: NOW } })
    if (path === '/api/config/public') return json(route, { defaultLanguage: 'fr' })
    if (path === '/api/environments') return json(route, [{ id: 1, name: 'vm-test', status: 1, url: 'tcp://vm', stackCount: 1 }])
    if (path === '/api/stacks') {
      const view: Stack = state.serverDeploying ? { ...stack, hoistable: false, hoistBlocker: 'deploying' } : stack
      return json(route, [view])
    }
    if (path === '/api/portainer/status') {
      return json(route, { status: 'ok', checkedAt: NOW, version: '2.39.4', compatible: true, maintained: true, minimumRequired: '2.27.0', maintainedLines: [] })
    }
    if (path === '/api/logs') {
      return json(route, [{ id: 1, type: 'scan', environment: 'vm-test', status: 'success', started_at: NOW, finished_at: NOW, actor: 'scheduler' }])
    }
    if (path === `/api/stacks/${String(stack.id)}/redeploy` && route.request().method() === 'POST') {
      state.redeployCalls++
      state.serverDeploying = true
      return json(route, { jobId: JOB_ID, waitSeconds: WAIT_SECONDS })
    }
    if (path === `/api/jobs/${JOB_ID}/status`) {
      return json(route, { ...state.job, updatedAt: NOW, deadlineAt: NOW } satisfies DeployJobStatusResponse)
    }
    return json(route, {})
  })
}

async function openDashboard(page: Page, state: ApiState): Promise<void> {
  await page.addInitScript(() => { localStorage.setItem('shipkeeper.language', 'fr') })
  await page.clock.install({ time: new Date(NOW) })
  await mockApi(page, state)
  await page.goto('/')
  await expect(page.getByRole('heading', { name: 'sk-r1' })).toBeVisible()
}

function hoistButton(page: Page) {
  return page.getByRole('button', { name: /hisser/i })
}

test('HISSER → succès : toast nommant la stack, fermable, retiré après 6 s', async ({ page }) => {
  const state: ApiState = { job: { status: 'deploying', code: null }, serverDeploying: false, redeployCalls: 0 }
  await openDashboard(page, state)

  await hoistButton(page).click()
  await page.clock.runFor(3000)
  state.job = { status: 'success', code: null }
  state.serverDeploying = false
  await page.clock.runFor(3000)

  const toast = page.getByText('sk-r1 ancrée avec succès')
  await expect(toast).toBeVisible()
  await expect(page.getByRole('button', { name: 'Fermer' })).toBeVisible()
  await page.clock.runFor(6500)
  await expect(toast).toBeHidden()
  expect(state.redeployCalls).toBe(1)
})

test('HISSER → unknown (E027) : toast persistant du code, nommant la stack', async ({ page }) => {
  const state: ApiState = { job: { status: 'deploying', code: null }, serverDeploying: false, redeployCalls: 0 }
  await openDashboard(page, state)

  await hoistButton(page).click()
  await page.clock.runFor(3000)
  state.job = { status: 'unknown', code: 'E027' }
  state.serverDeploying = false
  await page.clock.runFor(3000)

  const toast = page.getByText('Hissage de sk-r1 : résultat inconnu. Vérifiez la stack dans Portainer.')
  await expect(toast).toBeVisible()
  await page.clock.runFor(30_000)
  await expect(toast).toBeVisible()
  await page.getByRole('button', { name: 'Fermer' }).click()
  await expect(toast).toBeHidden()
})

test('serveur encore en deploying à 180 s : toast neutre, la carte garde le blocage de la vue serveur', async ({ page }) => {
  const state: ApiState = { job: { status: 'deploying', code: null }, serverDeploying: false, redeployCalls: 0 }
  await openDashboard(page, state)

  await hoistButton(page).click()
  await page.clock.runFor((WAIT_SECONDS - 5) * 1000)
  await expect(page.getByText(/toujours en cours côté serveur/)).toBeHidden()
  await page.clock.runFor(6000)

  await expect(page.getByText('Hissage de sk-r1 toujours en cours côté serveur : résultat dans les journaux et par notification.')).toBeVisible()
  await expect(hoistButton(page)).toBeDisabled()
  await expect(page.getByText(/Impossible de suivre/)).toBeHidden()
})

test('rechargement de la page en plein job : le suivi reprend, puis le résultat s\'affiche', async ({ page }) => {
  const state: ApiState = { job: { status: 'deploying', code: null }, serverDeploying: false, redeployCalls: 0 }
  await openDashboard(page, state)

  await hoistButton(page).click()
  await page.clock.runFor(5000)
  await page.reload()
  await expect(page.getByRole('heading', { name: 'sk-r1' })).toBeVisible()

  // Le job gardé en sessionStorage est sondé de nouveau : l'animation remplace HISSER, aucun nouveau POST.
  await expect(hoistButton(page)).toBeHidden()
  state.job = { status: 'success', code: null }
  state.serverDeploying = false
  await page.clock.runFor(3000)

  await expect(page.getByText('sk-r1 ancrée avec succès')).toBeVisible()
  expect(state.redeployCalls).toBe(1)
})
