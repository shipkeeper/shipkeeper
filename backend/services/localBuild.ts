import { errorRef } from '../errors/catalog'
import { getComposeServices, type ComposeServiceSpec } from './composeResolver'
import { getResolutionStatus } from './registry'
import { cacheKeyFor, normalizeImageRef } from './imageVersion'

// Images construites localement : HISSER échouerait au téléchargement.
//
// Le PUT de redéploiement envoie pullImage: true (portainer.ts, redeployStack). Chez Portainer, ce
// drapeau déclenche un pull de TOUT le projet avant le up :
//   api/http/handler/stacks/stack_update.go → DeployComposeStack(..., forcePullImage)
//   api/stacks/deployments/deployer.go       if forcePullImage { composeStackManager.Pull(...) }
//                                             (2.27.0:64-65, 2.39.0:71-72, 2.45.0:68-69)
//   pkg/libstack/compose/composeplugin.go    composeService.Pull(ctx, project, api.PullOptions{})
//                                             (2.27.0:225, 2.39.0:236, 2.45.0:173)
// Portainer 2.27 embarque Docker Compose v2.31.0, Portainer 2.39 et 2.45 la v2.40.3 (go.mod).
// Dans les deux versions, pkg/compose/pull.go (func pull), pour chaque service :
//   - image vide → « Skipped - No image to be pulled »                   (v2.40.3:69, v2.31.0:71)
//   - pull_policy never ou build → « Skipped »                           (v2.40.3:79, v2.31.0:81)
//   - pull_policy missing ou if_not_present → sauté seulement si imageAlreadyPresent, qui exige
//     un tag explicite différent de latest                               (v2.40.3:86+165, v2.31.0:88+169)
//     (compose-go normalise if_not_present en missing : loader/normalize.go:37-38, v2.4.5 et v2.9.1)
//   - sinon (absente, always, daily, weekly, every_…) → pull tenté.
// Un échec de pull n'est toléré par personne : PullOptions{} laisse IgnoreFailures et
// IgnoreBuildable à false, un service sans build: échoue immédiatement (v2.40.3:125, v2.31.0:127),
// un service avec build: rejoint pullErrors renvoyé en fin de fonction (v2.40.3:154,
// v2.31.0:156). La tolérance « image can be built » n'existe que dans pullRequiredImages, le
// chemin du up sans pullImage, que ShipKeeper n'emprunte pas.
export function pullIsAttempted<T extends Pick<ComposeServiceSpec, 'image' | 'pullPolicy'>>(spec: T): spec is T & { image: string } {
  if (spec.image === null) return false
  const policy = spec.pullPolicy === 'if_not_present' ? 'missing' : spec.pullPolicy
  if (policy === 'never' || policy === 'build') return false
  if (policy === 'missing') return !hasExplicitNonLatestTag(spec.image)
  return true
}

// Même lecture que imageAlreadyPresent (pull.go) : l'image en cours d'exécution est présente sur
// l'hôte, seul le tag décide. Une référence par digest est traitée comme « pull tenté » : la
// v2.31.0 la tire toujours (pull.go:164-166), seule la v2.40.3 la saute.
function hasExplicitNonLatestTag(image: string): boolean {
  const ref = normalizeImageRef(image)
  return ref.digest === null && ref.tag !== 'latest'
}

// Premier service du compose dont le pull échouerait au hissage : construit sur place (build:),
// ou image confirmée locale (resolution_status 'local', absente de tout registre) - dans les deux
// cas, seul un pull_policy qui saute le pull le rend inoffensif. null si aucun.
async function findLocalBuildIn(services: ComposeServiceSpec[], environmentId: number): Promise<string | null> {
  for (const svc of services) {
    if (!pullIsAttempted(svc)) continue
    if (svc.hasBuild) return svc.name
    if (await getResolutionStatus(cacheKeyFor(normalizeImageRef(svc.image)), environmentId) === 'local') return svc.name
  }
  return null
}

// Vue (stackView.ts) : compose en cache, illisible → aucun blocage affiché. La garde ci-dessous
// relit le fichier au moment du hissage.
export async function findLocalBuildService(stackId: number, environmentId: number): Promise<string | null> {
  const services = await getComposeServices(stackId)
  return services === null ? null : findLocalBuildIn(services, environmentId)
}

export class LocalBuildError extends Error {
  constructor(readonly service: string) {
    super(`Service ${service} uses a locally built image - the hoist would fail while pulling it; nothing was sent ${errorRef('E021')}`)
  }
}

// Garde E021, avant toute écriture vers Portainer (route de redéploiement et processJob) : compose
// relu dans Portainer à cet instant, jamais pris du client. Illisible → E018 comme les autres
// relectures d'avant PUT.
export async function assertNoLocalBuild(stackId: number, environmentId: number): Promise<void> {
  const services = await getComposeServices(stackId, { fresh: true })
  if (services === null) {
    throw new Error(`Unable to read stack ${stackId.toString()} compose file from Portainer - hoist aborted, nothing was sent ${errorRef('E018')}`)
  }
  const service = await findLocalBuildIn(services, environmentId)
  if (service !== null) throw new LocalBuildError(service)
}
