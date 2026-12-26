import { describe, it, expect } from 'vitest'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { load } from 'js-yaml'

// Le compose collé dans Portainer (README, étape « Create the stack ») et docker-compose.yml ne doivent pas
// diverger. Seules différences admises : le réseau externe shipkeeper-portainer, propre au déploiement comme
// stack Portainer, et les commentaires (traduits en anglais dans le README, absents après l'analyse YAML).

const ROOT = join(__dirname, '../..')
const STEP_HEADING = /^### \d+\. Create the stack$/m

// Premier bloc ```yaml de l'étape, avant le titre suivant.
function readmeStackCompose(readme: string): string {
  const heading = STEP_HEADING.exec(readme)
  if (!heading) throw new Error('README : étape « Create the stack » introuvable')
  const step = readme.slice(heading.index + heading[0].length)
  const next = step.search(/^#{1,3} /m)
  const body = next === -1 ? step : step.slice(0, next)
  const block = /^```yaml\n([\s\S]*?)^```$/m.exec(body)
  if (!block?.[1]) throw new Error('README : aucun bloc ```yaml dans l\'étape « Create the stack »')
  return block[1]
}

interface Compose {
  services: { shipkeeper: Record<string, unknown> & { networks?: unknown } }
  networks?: unknown
  [key: string]: unknown
}

const readmeCompose = load(readmeStackCompose(readFileSync(join(ROOT, 'README.md'), 'utf-8'))) as Compose
const repoCompose = load(readFileSync(join(ROOT, 'docker-compose.yml'), 'utf-8')) as Compose

describe('README : compose de l\'étape « Create the stack » identique à docker-compose.yml', () => {
  it('le README relie le service au réseau externe shipkeeper-portainer, et à rien d\'autre en plus', () => {
    expect(readmeCompose.services.shipkeeper.networks).toEqual(['default', 'portainer'])
    expect(readmeCompose.networks).toEqual({ portainer: { external: true, name: 'shipkeeper-portainer' } })
    expect(repoCompose.networks).toBeUndefined()
    expect(repoCompose.services.shipkeeper.networks).toBeUndefined()
  })

  it('le compose du README garde security_opt no-new-privileges:true', () => {
    expect(readmeCompose.services.shipkeeper['security_opt']).toEqual(['no-new-privileges:true'])
  })

  it('hors réseau externe et commentaires, les deux compose sont identiques (ordre des variables compris)', () => {
    const { networks: _serviceNetworks, ...service } = readmeCompose.services.shipkeeper
    const { networks: _networks, ...rest } = readmeCompose
    expect({ ...rest, services: { ...readmeCompose.services, shipkeeper: service } }).toEqual(repoCompose)
  })
})
