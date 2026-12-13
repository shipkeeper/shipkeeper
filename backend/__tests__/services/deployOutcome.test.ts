import { describe, it, expect } from 'vitest'
import {
  classifyPut,
  decideDeploying,
  decideVerifying,
  deployingDeadlineMs,
  expectedPortainerMode,
  observedPortainerMode,
  DEPLOYING_ASYNC_TIMEOUT_MS,
  DEPLOYING_SYNC_TIMEOUT_MS,
  type ContainerObservation,
  type ContainerReading,
  type DeployingInput,
  type PutOutcome,
  type PutResult,
  type ServiceSnapshot,
  type StackStatusReading,
  type VerifyingInput,
} from '../../services/deployOutcome'

// Règles des §3.1 à §3.4 de docs/dev/design-b-deploy-tracking.md. Heures de ShipKeeper en millisecondes,
// dates de Portainer en secondes : les deux ne sont jamais comparées.

const NOW = 1_800_000_000_000
const FAR = NOW + 3_600_000
const T0 = 1_763_100_001
const UPDATE_BEFORE = 1_763_000_000

// Relevés de forme overlay2 (sans ImageManifestDescriptor) : l'ImageID est le digest de configuration.
const web: ServiceSnapshot = { containerName: 'app-web-1', expectsChange: true, containerIdBefore: 'c-web-old', imageIdBefore: 'sha256:web-old', expectedImageId: 'sha256:web-new', expectedManifestDigest: null }
const side: ServiceSnapshot = { containerName: 'app-side-1', expectsChange: false, containerIdBefore: 'c-side-old', imageIdBefore: 'sha256:side', expectedImageId: null, expectedManifestDigest: null }

function container(name: string, containerId: string, imageId: string, state = 'running', manifestDigest: string | null = null): ContainerObservation {
  return { containerName: name, containerId, imageId, manifestDigest, state }
}

// Deux variantes de Portainer pour le service sans mise à jour (§1.3) : laissé en place (2.27 à 2.35) ou recréé
// (2.36+). Elles doivent donner le même résultat : ce service est ignoré.
const VARIANTS = [
  { label: '2.27 à 2.35', side: container('app-side-1', 'c-side-old', 'sha256:side') },
  { label: '2.36+', side: container('app-side-1', 'c-side-new', 'sha256:side') },
]

function stack(overrides: Partial<StackStatusReading> = {}): StackStatusReading {
  return { status: 1, deploymentStatus: [], updateDate: UPDATE_BEFORE, ...overrides }
}

function deploying(overrides: Partial<DeployingInput> = {}): DeployingInput {
  return { put: { kind: 'unknown' }, nowMs: NOW, deadlineMs: FAR, updateDateBefore: UPDATE_BEFORE, stackStatus: null, services: [web, side], containers: null, ...overrides }
}

function verifying(overrides: Partial<VerifyingInput> = {}): VerifyingInput {
  return { nowMs: NOW, deadlineMs: FAR, services: [web, side], readings: [], ...overrides }
}

function readings(...steps: [number, ContainerObservation[]][]): ContainerReading[] {
  return steps.map(([offsetMs, containers]) => ({ atMs: NOW - 60_000 + offsetMs, containers }))
}

const async = (t0: number | null = T0): PutOutcome => ({ kind: 'async-accepted', t0 })

describe('classifyPut : réponse du PUT → branche (§3.3)', () => {
  it.each<[string, PutResult, PutOutcome]>([
    ['200, Status 3 + DeploymentStatus[0].Time → asynchrone, T0', { kind: 'ok', response: { status: 3, deploymentStatus: [{ status: 3, time: T0 }] } }, { kind: 'async-accepted', t0: T0 }],
    ['200, Status 3 sans DeploymentStatus → asynchrone, T0 inconnu', { kind: 'ok', response: { status: 3, deploymentStatus: [] } }, { kind: 'async-accepted', t0: null }],
    ['200, Status 1 → synchrone, succès Portainer', { kind: 'ok', response: { status: 1, deploymentStatus: [] } }, { kind: 'sync-ok' }],
    ['200, Status 2 → synchrone, succès Portainer', { kind: 'ok', response: { status: 2, deploymentStatus: [] } }, { kind: 'sync-ok' }],
    ['200, Status absent → mode non établi, issue inconnue', { kind: 'ok', response: { status: null, deploymentStatus: [] } }, { kind: 'unknown' }],
    ['200, Status 4 inattendu → issue inconnue', { kind: 'ok', response: { status: 4, deploymentStatus: [] } }, { kind: 'unknown' }],
    ['200, réponse illisible → issue inconnue', { kind: 'ok', response: null }, { kind: 'unknown' }],
    ['409 → déploiement déjà en cours', { kind: 'conflict' }, { kind: 'conflict' }],
    ['500 avec corps d\'erreur Portainer → échec', { kind: 'http-error', status: 500, fromPortainer: true }, { kind: 'portainer-failed' }],
    ['400 avec corps d\'erreur Portainer → échec', { kind: 'http-error', status: 400, fromPortainer: true }, { kind: 'portainer-failed' }],
    ['502 avec corps d\'erreur Portainer → échec (l\'origine décide, pas le code)', { kind: 'http-error', status: 502, fromPortainer: true }, { kind: 'portainer-failed' }],
    ['500 sans corps Portainer (page HTML de proxy, corps vide) → issue inconnue', { kind: 'http-error', status: 500, fromPortainer: false }, { kind: 'unknown' }],
    ['502 sans corps Portainer (proxy) → issue inconnue', { kind: 'http-error', status: 502, fromPortainer: false }, { kind: 'unknown' }],
    ['503 sans corps Portainer (proxy) → issue inconnue', { kind: 'http-error', status: 503, fromPortainer: false }, { kind: 'unknown' }],
    ['504 sans corps Portainer (proxy) → issue inconnue', { kind: 'http-error', status: 504, fromPortainer: false }, { kind: 'unknown' }],
    ['520 sans corps Portainer (Cloudflare) → issue inconnue', { kind: 'http-error', status: 520, fromPortainer: false }, { kind: 'unknown' }],
    ['522 sans corps Portainer (Cloudflare) → issue inconnue', { kind: 'http-error', status: 522, fromPortainer: false }, { kind: 'unknown' }],
    ['524 sans corps Portainer (Cloudflare) → issue inconnue', { kind: 'http-error', status: 524, fromPortainer: false }, { kind: 'unknown' }],
    ['délai, coupure, corps illisible → issue inconnue', { kind: 'no-response' }, { kind: 'unknown' }],
  ])('%s', (_label, result, expected) => {
    expect(classifyPut(result)).toEqual(expected)
  })

  it.each<[string, PutOutcome, number]>([
    ['asynchrone : 16 min', async(), DEPLOYING_ASYNC_TIMEOUT_MS],
    ['synchrone : 20 min', { kind: 'sync-ok' }, DEPLOYING_SYNC_TIMEOUT_MS],
    ['issue inconnue : 20 min', { kind: 'unknown' }, DEPLOYING_SYNC_TIMEOUT_MS],
  ])('échéance de deploying, %s après put_sent_at', (_label, put, timeout) => {
    expect(deployingDeadlineMs(NOW, put)).toBe(NOW + timeout)
  })

  // De la réponse du PUT à la décision : seule une erreur venant de Portainer est un échec (E024).
  it.each<[string, PutResult, string, string | null]>([
    ['500 avec corps d\'erreur Portainer → error E024', { kind: 'http-error', status: 500, fromPortainer: true }, 'error', 'E024'],
    ['500 sans corps Portainer → deploying, repli jusqu\'à l\'échéance', { kind: 'http-error', status: 500, fromPortainer: false }, 'deploying', null],
    ['520 sans corps Portainer → deploying, repli jusqu\'à l\'échéance', { kind: 'http-error', status: 520, fromPortainer: false }, 'deploying', null],
    ['522 sans corps Portainer → deploying, repli jusqu\'à l\'échéance', { kind: 'http-error', status: 522, fromPortainer: false }, 'deploying', null],
    ['524 sans corps Portainer → deploying, repli jusqu\'à l\'échéance', { kind: 'http-error', status: 524, fromPortainer: false }, 'deploying', null],
  ])('decideDeploying après classifyPut : %s', (_label, result, state, code) => {
    expect(decideDeploying(deploying({ put: classifyPut(result) }))).toMatchObject({ state, code })
  })
})

describe('decideDeploying : issue du PUT et statut Portainer (§3.2, §3.3)', () => {
  it.each<[string, Partial<DeployingInput>, string, string | null, string]>([
    ['409 → error E025', { put: { kind: 'conflict' } }, 'error', 'E025', 'put-conflict'],
    ['échec Portainer (500) → error E024', { put: { kind: 'portainer-failed' } }, 'error', 'E024', 'portainer-failed'],
    ['200 synchrone → verifying', { put: { kind: 'sync-ok' } }, 'verifying', null, 'portainer-sync-ok'],
    ['async, Status 1 + T0 → verifying', { put: async(), stackStatus: stack({ status: 1, deploymentStatus: [{ status: 3, time: T0 }, { status: 1, time: T0 + 40 }] }) }, 'verifying', null, 'portainer-status-active'],
    ['async, Status 4 + T0 → error E024', { put: async(), stackStatus: stack({ status: 4, deploymentStatus: [{ status: 3, time: T0 }, { status: 4, time: T0 + 40 }] }) }, 'error', 'E024', 'portainer-status-error'],
    ['async, Status 3 + T0 → deploying (en cours)', { put: async(), stackStatus: stack({ status: 3, deploymentStatus: [{ status: 3, time: T0 }] }) }, 'deploying', null, 'portainer-in-progress'],
    ['async, Status 3 + T0 à l\'échéance → unknown E027', { put: async(), nowMs: FAR, stackStatus: stack({ status: 3, deploymentStatus: [{ status: 3, time: T0 }] }) }, 'unknown', 'E027', 'deploying-deadline'],
    ['async, T0 changé (autre déploiement) → unknown E027', { put: async(), stackStatus: stack({ status: 1, deploymentStatus: [{ status: 3, time: T0 + 999 }] }) }, 'unknown', 'E027', 'other-deployment'],
    ['async, T0 changé, Status 4 → unknown E027, jamais l\'échec d\'un autre', { put: async(), stackStatus: stack({ status: 4, deploymentStatus: [{ status: 4, time: T0 + 999 }] }) }, 'unknown', 'E027', 'other-deployment'],
    ['async, statut illisible → deploying (relevé en échec : seule l\'échéance tranche)', { put: async(), stackStatus: null }, 'deploying', null, 'waiting'],
    ['async, statut illisible à l\'échéance → unknown E027', { put: async(), stackStatus: null, nowMs: FAR }, 'unknown', 'E027', 'deploying-deadline'],
    ['issue inconnue, aucune preuve → deploying', { put: { kind: 'unknown' } }, 'deploying', null, 'waiting'],
    ['issue inconnue, aucune preuve à l\'échéance → unknown E027', { put: { kind: 'unknown' }, nowMs: FAR }, 'unknown', 'E027', 'deploying-deadline'],
    ['issue inconnue, juste avant l\'échéance → deploying', { put: { kind: 'unknown' }, nowMs: FAR - 1 }, 'deploying', null, 'waiting'],
  ])('%s', (_label, overrides, state, code, reason) => {
    expect(decideDeploying(deploying(overrides))).toEqual({ state, code, reason })
  })

  // Seul 3 veut dire « en cours ». Status 2 (inactive) n'est pas un signal : le repli s'applique, alors qu'avec
  // Status 3 Portainer est décisif et les conteneurs ne concluent pas à sa place.
  describe('Status 2 jamais « en cours »', () => {
    const recreated = [container('app-web-1', 'c-web-new', 'sha256:web-new'), VARIANTS[1].side]
    it('async, Status 2 + T0, conteneurs mis à jour → verifying par le repli', () => {
      expect(decideDeploying(deploying({ put: async(), stackStatus: stack({ status: 2, deploymentStatus: [{ status: 3, time: T0 }] }), containers: recreated })))
        .toEqual({ state: 'verifying', code: null, reason: 'containers-recreated' })
    })
    it('async, Status 3 + T0, mêmes conteneurs → deploying : Portainer est décisif', () => {
      expect(decideDeploying(deploying({ put: async(), stackStatus: stack({ status: 3, deploymentStatus: [{ status: 3, time: T0 }] }), containers: recreated })))
        .toEqual({ state: 'deploying', code: null, reason: 'portainer-in-progress' })
    })
    it('async, Status 2 + T0, sans preuve à l\'échéance → unknown E027, pas d\'attente prolongée', () => {
      expect(decideDeploying(deploying({ put: async(), nowMs: FAR, stackStatus: stack({ status: 2, deploymentStatus: [{ status: 3, time: T0 }] }) })))
        .toEqual({ state: 'unknown', code: 'E027', reason: 'deploying-deadline' })
    })
  })

  // Status 3 relu : Portainer dit qu'un déploiement est en cours. Le repli est suspendu quelle que soit l'issue
  // du PUT, même avec des preuves apparentes (conteneurs recréés, UpdateDate changé) : deploying jusqu'à l'échéance.
  describe('Status 3 relu : repli suspendu, quelle que soit l\'issue du PUT', () => {
    const recreated = [container('app-web-1', 'c-web-new', 'sha256:web-new'), VARIANTS[1].side]
    const inProgress = (deploymentStatus = [{ status: 3, time: T0 }]) => stack({ status: 3, deploymentStatus, updateDate: UPDATE_BEFORE + 60 })
    it.each<[string, Partial<DeployingInput>]>([
      ['async + T0, conteneurs recréés', { put: async(), stackStatus: inProgress(), containers: recreated }],
      ['async + T0, relevé sans DeploymentStatus', { put: async(), stackStatus: inProgress([]), containers: recreated }],
      ['async sans T0, conteneurs recréés', { put: async(null), stackStatus: inProgress(), containers: recreated }],
      ['async sans T0, relevé sans DeploymentStatus, UpdateDate changé', { put: async(null), stackStatus: inProgress([]), containers: recreated }],
      ['issue inconnue, conteneurs recréés', { put: { kind: 'unknown' }, stackStatus: inProgress(), containers: recreated }],
      ['issue inconnue, relevé sans DeploymentStatus, UpdateDate changé', { put: { kind: 'unknown' }, stackStatus: inProgress([]), containers: recreated }],
    ])('%s → deploying (en cours)', (_label, overrides) => {
      expect(decideDeploying(deploying(overrides))).toEqual({ state: 'deploying', code: null, reason: 'portainer-in-progress' })
    })
    it.each<[string, PutOutcome]>([
      ['async sans T0', async(null)],
      ['issue inconnue', { kind: 'unknown' }],
    ])('%s, Status 3 à l\'échéance → unknown E027', (_label, put) => {
      expect(decideDeploying(deploying({ put, nowMs: FAR, stackStatus: inProgress(), containers: recreated })))
        .toEqual({ state: 'unknown', code: 'E027', reason: 'deploying-deadline' })
    })
  })

  // Status 4 qu'on ne peut pas attribuer à notre déploiement : ni succès ni échec prouvé, unknown tout de suite
  // (attendre ne rendrait pas l'échec attribuable ; le repli ne doit pas conclure à côté d'un échec signalé).
  describe('Status 4 non attribuable : unknown E027 immédiatement', () => {
    const recreated = [container('app-web-1', 'c-web-new', 'sha256:web-new'), VARIANTS[1].side]
    it.each<[string, Partial<DeployingInput>]>([
      ['async sans T0', { put: async(null), stackStatus: stack({ status: 4, deploymentStatus: [{ status: 4, time: T0 }] }) }],
      ['async + T0, relevé sans DeploymentStatus', { put: async(), stackStatus: stack({ status: 4, deploymentStatus: [] }) }],
      ['issue inconnue (PUT sans réponse)', { put: { kind: 'unknown' }, stackStatus: stack({ status: 4, deploymentStatus: [{ status: 4, time: T0 }] }) }],
      ['issue inconnue, conteneurs recréés : pas de repli', { put: { kind: 'unknown' }, stackStatus: stack({ status: 4, deploymentStatus: [{ status: 4, time: T0 }] }), containers: recreated }],
      ['issue inconnue, UpdateDate changé sans DeploymentStatus : pas de repli', { put: { kind: 'unknown' }, stackStatus: stack({ status: 4, deploymentStatus: [], updateDate: UPDATE_BEFORE + 60 }) }],
    ])('%s → unknown E027', (_label, overrides) => {
      expect(decideDeploying(deploying(overrides))).toEqual({ state: 'unknown', code: 'E027', reason: 'unattributed-status-error' })
    })
  })
})

describe('decideDeploying : repli par UpdateDate (§3.4.1)', () => {
  it.each<[string, Partial<DeployingInput>, string, string]>([
    ['UpdateDate changé depuis update_date_before → verifying', { stackStatus: stack({ updateDate: UPDATE_BEFORE + 60 }) }, 'verifying', 'update-date-changed'],
    ['UpdateDate inchangé → pas de preuve', { stackStatus: stack({ updateDate: UPDATE_BEFORE }) }, 'deploying', 'waiting'],
    ['update_date_before nul, UpdateDate relu → preuve désactivée, jamais acquise', { updateDateBefore: null, stackStatus: stack({ updateDate: UPDATE_BEFORE + 60 }) }, 'deploying', 'waiting'],
    ['UpdateDate relu nul → pas de preuve', { stackStatus: stack({ updateDate: null }) }, 'deploying', 'waiting'],
    ['UpdateDate changé mais DeploymentStatus présent (≥ 2.41, écrit avant le déploiement) → pas de preuve', { stackStatus: stack({ status: null, updateDate: UPDATE_BEFORE + 60, deploymentStatus: [{ status: 3, time: T0 }] }) }, 'deploying', 'waiting'],
    ['async, T0 inconnu, UpdateDate changé avec DeploymentStatus → pas de preuve', { put: async(null), stackStatus: stack({ status: 1, updateDate: UPDATE_BEFORE + 60, deploymentStatus: [{ status: 1, time: T0 }] }) }, 'deploying', 'waiting'],
    // Un PUT accepté en asynchrone prouve un Portainer 2.41+, où UpdateDate est écrit avant le déploiement.
    ['async sans T0, relevé sans DeploymentStatus, UpdateDate changé → preuve interdite', { put: async(null), stackStatus: stack({ status: 1, updateDate: UPDATE_BEFORE + 60, deploymentStatus: [] }) }, 'deploying', 'waiting'],
    ['async + T0, relevé sans DeploymentStatus, UpdateDate changé → preuve interdite', { put: async(), stackStatus: stack({ status: 2, updateDate: UPDATE_BEFORE + 60, deploymentStatus: [] }) }, 'deploying', 'waiting'],
  ])('%s', (_label, overrides, state, reason) => {
    expect(decideDeploying(deploying(overrides))).toMatchObject({ state, reason })
  })

  // L'heure de ShipKeeper ne sert qu'à l'échéance : en retard ou en avance d'une heure sur Portainer, un
  // UpdateDate inchangé ne devient jamais une preuve, et un UpdateDate changé en reste une.
  it.each([
    { label: 'en retard d\'une heure', nowMs: UPDATE_BEFORE * 1000 - 3_600_000 },
    { label: 'en avance d\'une heure', nowMs: UPDATE_BEFORE * 1000 + 3_600_000 },
    { label: 'en avance d\'un an', nowMs: UPDATE_BEFORE * 1000 + 365 * 86_400_000 },
  ])('horloge de ShipKeeper $label : UpdateDate inchangé → aucun faux succès ; changé → succès', ({ nowMs }) => {
    const deadlineMs = nowMs + 60_000
    expect(decideDeploying(deploying({ nowMs, deadlineMs, stackStatus: stack({ updateDate: UPDATE_BEFORE }) })).state).toBe('deploying')
    expect(decideDeploying(deploying({ nowMs: deadlineMs, deadlineMs, stackStatus: stack({ updateDate: UPDATE_BEFORE }) }))).toMatchObject({ state: 'unknown', code: 'E027' })
    expect(decideDeploying(deploying({ nowMs, deadlineMs, stackStatus: stack({ updateDate: UPDATE_BEFORE + 1 }) })).state).toBe('verifying')
  })
})

describe.each(VARIANTS)('decideDeploying : repli par les conteneurs, critère unique (§3.4.2), Portainer $label', ({ side: sideNow }) => {
  it.each<[string, ServiceSnapshot[], ContainerObservation[] | null, string, string]>([
    ['service expects_change au nouvel Id + ImageID attendu → verifying', [web, side], [container('app-web-1', 'c-web-new', 'sha256:web-new'), sideNow], 'verifying', 'containers-recreated'],
    ['ImageID attendu inconnu : nouvel ImageID suffit → verifying', [{ ...web, expectedImageId: null }, side], [container('app-web-1', 'c-web-new', 'sha256:whatever'), sideNow], 'verifying', 'containers-recreated'],
    ['nouvel ImageID différent de l\'attendu → pas une preuve', [web, side], [container('app-web-1', 'c-web-new', 'sha256:web-other'), sideNow], 'deploying', 'waiting'],
    ['nouvel Id, même ImageID → pas une preuve', [web, side], [container('app-web-1', 'c-web-new', 'sha256:web-old'), sideNow], 'deploying', 'waiting'],
    ['même Id → pas une preuve', [web, side], [container('app-web-1', 'c-web-old', 'sha256:web-new'), sideNow], 'deploying', 'waiting'],
    ['conteneur du service absent → pas une preuve', [web, side], [sideNow], 'deploying', 'waiting'],
    ['tous les conteneurs absents (Down après un up en échec) → pas une preuve, ni un échec', [web, side], [], 'deploying', 'waiting'],
    ['relevé des conteneurs illisible → pas une preuve', [web, side], null, 'deploying', 'waiting'],
    ['aucun service expects_change → les conteneurs ne prouvent rien', [{ ...web, expectsChange: false }, side], [container('app-web-1', 'c-web-new', 'sha256:web-new'), sideNow], 'deploying', 'waiting'],
  ])('%s', (_label, services, containers, state, reason) => {
    expect(decideDeploying(deploying({ services, containers }))).toEqual({ state, code: null, reason })
  })

  it('un seul des deux services expects_change mis à jour → pas encore de preuve', () => {
    const db: ServiceSnapshot = { containerName: 'app-db-1', expectsChange: true, containerIdBefore: 'c-db-old', imageIdBefore: 'sha256:db-old', expectedImageId: null, expectedManifestDigest: null }
    const containers = [container('app-web-1', 'c-web-new', 'sha256:web-new'), container('app-db-1', 'c-db-old', 'sha256:db-old'), sideNow]
    expect(decideDeploying(deploying({ services: [web, db, side], containers })).state).toBe('deploying')
  })

  it('conteneurs absents à l\'échéance → unknown E027, jamais error', () => {
    expect(decideDeploying(deploying({ containers: [], nowMs: FAR }))).toEqual({ state: 'unknown', code: 'E027', reason: 'deploying-deadline' })
  })

  // Tous les services de l'instantané doivent avoir un conteneur présent et running : un service mis à jour
  // recréé ne prouve pas la fin du up si un autre service n'a pas démarré (port déjà pris, created ou exited).
  it.each<[string, ContainerObservation[]]>([
    ['service sans mise à jour en created (port déjà pris)', [container('app-web-1', 'c-web-new', 'sha256:web-new'), { ...sideNow, state: 'created' }]],
    ['service sans mise à jour exited', [container('app-web-1', 'c-web-new', 'sha256:web-new'), { ...sideNow, state: 'exited' }]],
    ['service sans mise à jour restarting', [container('app-web-1', 'c-web-new', 'sha256:web-new'), { ...sideNow, state: 'restarting' }]],
    ['service sans mise à jour absent du relevé', [container('app-web-1', 'c-web-new', 'sha256:web-new')]],
    ['service mis à jour recréé mais created', [container('app-web-1', 'c-web-new', 'sha256:web-new', 'created'), sideNow]],
    ['service mis à jour recréé mais restarting', [container('app-web-1', 'c-web-new', 'sha256:web-new', 'restarting'), sideNow]],
  ])('%s → pas une preuve', (_label, containers) => {
    expect(decideDeploying(deploying({ services: [web, side], containers }))).toEqual({ state: 'deploying', code: null, reason: 'waiting' })
  })
})

describe.each(VARIANTS)('decideVerifying : conteneurs mis à jour (§3.1, §3.2), Portainer $label', ({ side: sideNow }) => {
  const updated = (state = 'running') => container('app-web-1', 'c-web-new', 'sha256:web-new', state)

  it.each<[string, Partial<VerifyingInput>, string, string | null, string]>([
    ['running sur deux relevés espacés de 10 s → success', { readings: readings([0, [updated(), sideNow]], [10_000, [updated(), sideNow]]) }, 'success', null, 'containers-confirmed'],
    ['running sur trois relevés à 3 s d\'écart (10 s au total pas atteints) → verifying', { readings: readings([0, [updated(), sideNow]], [3_000, [updated(), sideNow]], [6_000, [updated(), sideNow]]) }, 'verifying', null, 'waiting'],
    ['running sur un seul relevé → verifying', { readings: readings([0, [updated(), sideNow]]) }, 'verifying', null, 'waiting'],
    ['running, interruption (restarting) entre les deux relevés → la fenêtre repart', { readings: readings([0, [updated(), sideNow]], [5_000, [updated('restarting'), sideNow]], [12_000, [updated(), sideNow]]) }, 'verifying', null, 'waiting'],
    ['Id changé entre les deux relevés → la fenêtre repart', { readings: readings([0, [container('app-web-1', 'c-web-new-a', 'sha256:web-new'), sideNow]], [12_000, [updated(), sideNow]]) }, 'verifying', null, 'waiting'],
    ['conteneur mis à jour exited → error E028', { readings: readings([0, [updated('exited'), sideNow]]) }, 'error', 'E028', 'updated-container-stopped'],
    ['conteneur mis à jour dead → error E028', { readings: readings([0, [updated('dead'), sideNow]]) }, 'error', 'E028', 'updated-container-stopped'],
    ['conteneur mis à jour restarting deux relevés de suite → error E028', { readings: readings([0, [updated('restarting'), sideNow]], [3_000, [updated('restarting'), sideNow]]) }, 'error', 'E028', 'updated-container-restarting'],
    ['restarting une seule fois → verifying', { readings: readings([0, [updated(), sideNow]], [3_000, [updated('restarting'), sideNow]]) }, 'verifying', null, 'waiting'],
    ['ancien conteneur arrêté (pas encore recréé) → pas un échec', { readings: readings([0, [container('app-web-1', 'c-web-old', 'sha256:web-old', 'exited'), sideNow]]) }, 'verifying', null, 'waiting'],
    ['ImageID différent de l\'attendu, running 10 s → pas une preuve', { readings: readings([0, [container('app-web-1', 'c-web-new', 'sha256:web-other'), sideNow]], [10_000, [container('app-web-1', 'c-web-new', 'sha256:web-other'), sideNow]]) }, 'verifying', null, 'waiting'],
    ['ImageID différent de l\'attendu, arrêté → error E028 (recréé sur une nouvelle image)', { readings: readings([0, [container('app-web-1', 'c-web-new', 'sha256:web-other', 'exited'), sideNow]]) }, 'error', 'E028', 'updated-container-stopped'],
    ['conteneurs absents → pas de preuve', { readings: readings([0, []], [10_000, []]) }, 'verifying', null, 'waiting'],
    ['aucun relevé lisible à l\'échéance → unknown E009', { readings: [], nowMs: FAR }, 'unknown', 'E009', 'verifying-deadline'],
    ['image attendue non observée à l\'échéance → unknown E009', { readings: readings([0, [container('app-web-1', 'c-web-old', 'sha256:web-old'), sideNow]]), nowMs: FAR }, 'unknown', 'E009', 'verifying-deadline'],
    ['aucun service expects_change → success (rien à attendre)', { services: [{ ...web, expectsChange: false }, side], readings: [] }, 'success', null, 'no-update-expected'],
    ['instantané vide (aucun conteneur relevé avant le PUT) → unknown E009 aussitôt, même Portainer réussi', { services: [], readings: readings([0, [updated(), sideNow]]) }, 'unknown', 'E009', 'empty-snapshot'],
    ['instantané vide, aucun relevé → unknown E009 aussitôt', { services: [], readings: [] }, 'unknown', 'E009', 'empty-snapshot'],
  ])('%s', (_label, overrides, state, code, reason) => {
    expect(decideVerifying(verifying(overrides))).toEqual({ state, code, reason })
  })

  it('service sans mise à jour arrêté → ignoré, pas un échec', () => {
    const stoppedSide = { ...sideNow, state: 'exited' }
    expect(decideVerifying(verifying({ readings: readings([0, [updated(), stoppedSide]], [10_000, [updated(), stoppedSide]]) })).state).toBe('success')
  })
})

// Hôte en containerd image store (Docker 29, banc test-vm du 2026-12-06) : l'ImageID d'un conteneur est le digest de ce
// que le tag désignait au tirage, le manifeste d'une image simple ou l'INDEX d'une image multi-architecture, jamais le
// digest de configuration. L'attendu est alors le remote_digest (manifeste de la plateforme), comparé à
// ImageManifestDescriptor.digest du conteneur recréé. Digests relevés sur le banc pour l'image simple.
describe('famille du manifeste (containerd image store) : confirmation par ImageManifestDescriptor', () => {
  const CONFIG = 'sha256:8f38edef0173'
  const MANIFEST = 'sha256:244915ed2f7e'
  const INDEX = 'sha256:9c1d2e3f4a5b'
  const cd: ServiceSnapshot = {
    containerName: 'app-web-1', expectsChange: true, containerIdBefore: 'c-web-old', imageIdBefore: 'sha256:3e7b62d9260e',
    expectedImageId: CONFIG, expectedManifestDigest: MANIFEST,
  }
  const sideNow = container('app-side-1', 'c-side-new', 'sha256:side', 'running', 'sha256:side')
  const steady = (web: ContainerObservation) => readings([0, [web, sideNow]], [10_000, [web, sideNow]])

  it.each<[string, ContainerObservation]>([
    ['image simple : ImageID = digest du manifeste (≠ config)', container('app-web-1', 'c-web-new', MANIFEST, 'running', MANIFEST)],
    ['image multi-architecture : ImageID = digest de l\'index (≠ manifeste de plateforme ≠ config)', container('app-web-1', 'c-web-new', INDEX, 'running', MANIFEST)],
  ])('%s → verifying puis success', (_label, updated) => {
    expect(decideDeploying(deploying({ services: [cd, side], containers: [updated, sideNow] }))).toEqual({ state: 'verifying', code: null, reason: 'containers-recreated' })
    expect(decideVerifying(verifying({ services: [cd, side], readings: steady(updated) }))).toEqual({ state: 'success', code: null, reason: 'containers-confirmed' })
  })

  it.each<[string, ContainerObservation]>([
    ['descripteur d\'un autre manifeste', container('app-web-1', 'c-web-new', INDEX, 'running', 'sha256:other')],
    // Descripteur présent avant le PUT, absent après : rien ne prouve l'image, même un ImageID égal à l'un des attendus.
    ['descripteur absent après le PUT', container('app-web-1', 'c-web-new', MANIFEST, 'running', null)],
    ['descripteur absent, ImageID égal au digest de config attendu', container('app-web-1', 'c-web-new', CONFIG, 'running', null)],
    // La famille ne se mélange pas : un ImageID égal à remote_config_digest ne remplace pas le descripteur.
    ['ImageID = config attendue, descripteur d\'un autre manifeste', container('app-web-1', 'c-web-new', CONFIG, 'running', 'sha256:other')],
  ])('%s → pas une preuve ; unknown E009 à l\'échéance', (_label, updated) => {
    expect(decideDeploying(deploying({ services: [cd, side], containers: [updated, sideNow] })).state).toBe('deploying')
    expect(decideVerifying(verifying({ services: [cd, side], readings: steady(updated) })).state).toBe('verifying')
    expect(decideVerifying(verifying({ services: [cd, side], readings: steady(updated), nowMs: FAR }))).toEqual({ state: 'unknown', code: 'E009', reason: 'verifying-deadline' })
  })

  it('famille de la config (overlay2) inchangée : ImageID = remote_config_digest suffit, descripteur absent', () => {
    const overlay = container('app-web-1', 'c-web-new', 'sha256:web-new')
    expect(decideVerifying(verifying({ services: [web, side], readings: steady(overlay) }))).toEqual({ state: 'success', code: null, reason: 'containers-confirmed' })
  })
})

// Propriété du §3.1 : un succès exige deux preuves positives. decideDeploying ne conclut jamais success ; il ne
// passe en verifying qu'avec une preuve que Portainer a fini ; decideVerifying ne conclut success que si chaque
// service expects_change tourne, mis à jour comme attendu, depuis 10 s au moins. Les oracles ci-dessous sont
// écrits d'après la conception, indépendamment du module.
describe('propriété : jamais success sans les deux preuves du §3.1', () => {
  function rng(seed: number) {
    let a = seed
    return () => {
      a = (a + 0x6D2B79F5) | 0
      let t = Math.imul(a ^ (a >>> 15), 1 | a)
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296
    }
  }
  const random = rng(20261114)
  const pick = <T,>(values: readonly T[]): T => values[Math.floor(random() * values.length)]

  const NAMES = ['s1', 's2', 's3'] as const
  const IDS = ['id-old', 'id-new', 'id-other'] as const
  const IMAGES = ['img-old', 'img-new', 'img-other'] as const
  const STATES = ['running', 'exited', 'restarting', 'dead', 'created'] as const

  function randomServices(): ServiceSnapshot[] {
    return NAMES.slice(0, Math.floor(random() * 4)).map(name => ({
      containerName: name,
      expectsChange: random() < 0.6,
      containerIdBefore: 'id-old',
      imageIdBefore: 'img-old',
      expectedImageId: pick([null, 'img-new', 'img-other'] as const),
      // Famille du manifeste (containerd) pour une part des services : l'attendu est alors le descripteur.
      expectedManifestDigest: pick([null, null, 'man-new', 'man-other'] as const),
    }))
  }
  function randomContainers(): ContainerObservation[] {
    return NAMES.filter(() => random() < 0.8).map(name => container(name, pick(IDS), pick(IMAGES), pick(STATES), pick([null, 'man-new', 'man-other'] as const)))
  }
  function randomStack(): StackStatusReading | null {
    if (random() < 0.2) return null
    const entries = random() < 0.5 ? [] : [{ status: pick([1, 3, 4] as const), time: pick([T0, T0 + 1] as const) }]
    return { status: pick([null, 1, 2, 3, 4] as const), deploymentStatus: entries, updateDate: pick([null, UPDATE_BEFORE, UPDATE_BEFORE + 1] as const) }
  }
  function randomPut(): PutOutcome {
    return pick<PutOutcome>([{ kind: 'sync-ok' }, { kind: 'async-accepted', t0: T0 }, { kind: 'async-accepted', t0: null }, { kind: 'conflict' }, { kind: 'portainer-failed' }, { kind: 'unknown' }])
  }

  // Image attendue : famille du manifeste → descripteur présent et égal au remote_digest ; sinon ImageID égal au
  // remote_config_digest quand il est connu.
  function matchesExpected(x: ServiceSnapshot, c: ContainerObservation): boolean {
    if (x.expectedManifestDigest !== null) return c.manifestDigest === x.expectedManifestDigest
    return x.expectedImageId === null || c.imageId === x.expectedImageId
  }

  // Oracle de la première condition (Portainer a fini, avec succès ou par le repli).
  function portainerOrRepliProof(input: DeployingInput): boolean {
    const { put, stackStatus: s } = input
    if (put.kind === 'sync-ok') return true
    const ourEntry = s?.deploymentStatus[0]
    if (put.kind === 'async-accepted' && put.t0 !== null && s !== null && ourEntry?.time === put.t0 && s.status === 1) return true
    // Status 3 (en cours) ou 4 (échec) relu : aucun repli.
    if (s !== null && (s.status === 3 || s.status === 4)) return false
    const updateDate = put.kind !== 'async-accepted' && input.updateDateBefore !== null && s !== null && s.updateDate !== null
      && s.deploymentStatus.length === 0 && s.updateDate !== input.updateDateBefore
    const expected = input.services.filter(x => x.expectsChange)
    const all = input.containers
    const containers = all !== null && expected.length > 0
      && input.services.every(x => all.some(o => o.containerName === x.containerName && o.state === 'running'))
      && expected.every(x => {
        const c = all.find(o => o.containerName === x.containerName)
        return c !== undefined && c.containerId !== x.containerIdBefore && c.imageId !== x.imageIdBefore && matchesExpected(x, c)
      })
    return updateDate || containers
  }

  // Oracle de la seconde condition : chaque service expects_change tourne, mis à jour comme attendu, sous le
  // même Id dans chaque relevé d'une fenêtre d'au moins 10 s qui finit au dernier relevé.
  function containersProof(input: VerifyingInput): boolean {
    const expected = input.services.filter(x => x.expectsChange)
    if (expected.length === 0) return true
    const last = input.readings.at(-1)
    if (last === undefined) return false
    return expected.every(x => {
      const ok = (r: ContainerReading, id: string | null) => {
        const c = r.containers.find(o => o.containerName === x.containerName)
        return c !== undefined && c.state === 'running' && c.containerId !== x.containerIdBefore && c.imageId !== x.imageIdBefore
          && matchesExpected(x, c) && (id === null || c.containerId === id)
      }
      if (!ok(last, null)) return false
      const id = last.containers.find(o => o.containerName === x.containerName)!.containerId
      return input.readings.some((start, i) => last.atMs - start.atMs >= 10_000 && input.readings.slice(i).every(r => ok(r, id)))
    })
  }

  it('decideDeploying (20 000 combinaisons) : jamais success ; verifying seulement avec une preuve', () => {
    for (let i = 0; i < 20_000; i++) {
      const input = deploying({
        put: randomPut(),
        nowMs: NOW,
        deadlineMs: random() < 0.5 ? NOW : FAR,
        updateDateBefore: pick([null, UPDATE_BEFORE] as const),
        stackStatus: randomStack(),
        services: randomServices(),
        containers: random() < 0.2 ? null : randomContainers(),
      })
      const decision = decideDeploying(input)
      expect(decision.state).not.toBe('success')
      if (decision.state === 'verifying') expect(portainerOrRepliProof(input), JSON.stringify(input)).toBe(true)
    }
  })

  it('decideDeploying (20 000 combinaisons) : dernier relevé de stack en Status 3 → jamais verifying, sauf sync-ok', () => {
    for (let i = 0; i < 20_000; i++) {
      const s = randomStack() ?? { status: null, deploymentStatus: [], updateDate: null }
      const input = deploying({
        put: randomPut(),
        nowMs: NOW,
        deadlineMs: random() < 0.5 ? NOW : FAR,
        updateDateBefore: pick([null, UPDATE_BEFORE] as const),
        stackStatus: { ...s, status: 3 },
        services: randomServices(),
        containers: random() < 0.2 ? null : randomContainers(),
      })
      const decision = decideDeploying(input)
      if (input.put.kind !== 'sync-ok') expect(decision.state, JSON.stringify(input)).not.toBe('verifying')
    }
  })

  it('decideVerifying (20 000 combinaisons) : success seulement avec la preuve des conteneurs', () => {
    for (let i = 0; i < 20_000; i++) {
      let atMs = NOW - 60_000
      const series: ContainerReading[] = Array.from({ length: Math.floor(random() * 5) }, () => {
        atMs += pick([3_000, 5_000, 7_000] as const)
        return { atMs, containers: randomContainers() }
      })
      const input = verifying({ deadlineMs: random() < 0.5 ? NOW : FAR, services: randomServices(), readings: series })
      const decision = decideVerifying(input)
      if (decision.state === 'success') expect(containersProof(input), JSON.stringify(input)).toBe(true)
    }
  })
})

describe('expectedPortainerMode : mode attendu d\'après la version (contrôle croisé, §3.3)', () => {
  it.each<[string | null, 'sync' | 'async' | null]>([
    ['2.27.0', 'sync'],
    ['2.39.4', 'sync'],
    ['2.40.9', 'sync'],
    ['2.41.0', 'async'],
    ['2.45.2', 'async'],
    ['2.41.0-rc1', 'async'],
    [null, null],
    ['inconnue', null],
  ])('%s → %s', (version, expected) => {
    expect(expectedPortainerMode(version)).toBe(expected)
  })
})

describe('observedPortainerMode : mode persisté (portainer_mode)', () => {
  it.each<[PutOutcome, 'sync' | 'async' | 'unknown' | null]>([
    [{ kind: 'sync-ok' }, 'sync'],
    [{ kind: 'async-accepted', t0: 100 }, 'async'],
    [{ kind: 'async-accepted', t0: null }, 'async'],
    [{ kind: 'unknown' }, 'unknown'],
    [{ kind: 'conflict' }, null],
    [{ kind: 'portainer-failed' }, null],
  ])('%o → %s', (put, expected) => {
    expect(observedPortainerMode(put)).toBe(expected)
  })
})

describe('putOutcomeAfterRestart : issue du PUT reprise d\'après le mode persisté', () => {
  it('sync : réponse synchrone déjà reçue, succès Portainer acquis', async () => {
    const { putOutcomeAfterRestart } = await import('../../services/deployOutcome')
    expect(putOutcomeAfterRestart('sync', null)).toEqual({ kind: 'sync-ok' })
  })

  it('async : T0 persisté repris tel quel (nul compris)', async () => {
    const { putOutcomeAfterRestart } = await import('../../services/deployOutcome')
    expect(putOutcomeAfterRestart('async', 1_763_000_100)).toEqual({ kind: 'async-accepted', t0: 1_763_000_100 })
    expect(putOutcomeAfterRestart('async', null)).toEqual({ kind: 'async-accepted', t0: null })
  })

  it.each(['unknown', null] as const)('%s : le PUT n\'avait pas répondu (ou son refus n\'a pas été écrit) → issue inconnue, repli', async mode => {
    const { putOutcomeAfterRestart } = await import('../../services/deployOutcome')
    expect(putOutcomeAfterRestart(mode, 1_763_000_100)).toEqual({ kind: 'unknown' })
  })
})
