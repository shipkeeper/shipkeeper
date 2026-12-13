import { lookup } from 'node:dns/promises'
import net from 'node:net'
import tls from 'node:tls'
import ipaddr from 'ipaddr.js'
import { Agent, type Dispatcher } from 'undici'
import { logger } from '../../logger'
import { TtlCache } from '../../lib/ttlCache'

export type HostValidation =
  | { ip: string }
  | { rejected: true; kind: 'blocked-range' | 'dns-failure'; reason: string }

// Brande une string comme host générique déjà validé - preuve de compilation, pas un
// contrôle runtime : ce type ne peut être construit qu'en présentant un HostValidation
// positif (Extract<HostValidation, { ip: string }>), jamais par un cast direct ailleurs
// dans la base. Même esprit que le paramètre registryDispatcher non-optionnel de
// getOciManifestDigest (ociClient.ts) - garde-fou délibéré contre un oubli futur.
export type ValidatedGenericHost = string & { readonly __validated: unique symbol }

export function asValidatedHost(
  host: string,
  _validation: Extract<HostValidation, { ip: string }>
): ValidatedGenericHost {
  return host as ValidatedGenericHost
}

// Volontairement plus court que CACHE_TTL_MS (registry.ts, 1h) : ce cache porte une
// décision de confiance réseau (DNS/IP), pas la fraîcheur d'un digest - un TTL long
// élargirait la fenêtre pendant laquelle un enregistrement DNS légitimement changé
// resterait masqué. Réutilisé tel quel pour le cache de dispatchers ci-dessous : les deux
// caches partagent la même durée de vie de confiance vis-à-vis d'une IP donnée.
const HOST_VALIDATION_CACHE_TTL_MS = 5 * 60 * 1000 // 5 minutes

// onEvict left undefined here (unlike dispatcherCache below) - a cached HostValidation
// has no underlying resource to release, see the internal notes for the past
// divergence this shared purge logic (now internalized in TtlCache) was written to prevent.
const hostValidationCache = new TtlCache<string, HostValidation>(HOST_VALIDATION_CACHE_TTL_MS)

export function resetHostValidationCache(): void {
  hostValidationCache.reset()
}

export async function resolveAndValidateHost(hostname: string): Promise<HostValidation> {
  const cached = hostValidationCache.get(hostname)
  if (cached !== undefined) return cached

  let records: { address: string; family: number }[]
  try {
    records = await lookup(hostname, { all: true, verbatim: true })
  } catch (err) {
    // dns-failure : jamais mis en cache, toujours re-résolu au prochain appel - panne
    // transitoire, pas un verdict.
    return { rejected: true, kind: 'dns-failure', reason: `dns-lookup-failed: ${(err as Error).message}` }
  }
  if (records.length === 0) {
    return { rejected: true, kind: 'dns-failure', reason: 'dns-lookup-empty' }
  }

  for (const record of records) {
    // ipaddr.process() unwrap les IPv4-mappées-en-IPv6 (::ffff:a.b.c.d) vers leur IPv4
    // réelle avant classification - même fonction déjà utilisée pour cette exacte
    // préoccupation dans backend/middleware/auth.ts.
    const range = ipaddr.process(record.address).range()
    if (range !== 'unicast') {
      const result: HostValidation = { rejected: true, kind: 'blocked-range', reason: `blocked-range:${range}:${record.address}` }
      hostValidationCache.set(hostname, result)
      return result
    }
  }

  // On épingle le PREMIER enregistrement validé - c'est lui qui sera utilisé pour la
  // connexion réelle (buildPinnedDispatcher). Ne jamais revalider un des autres
  // enregistrements plus tard et utiliser celui-là à la place : ce serait rouvrir la
  // fenêtre de rebinding entre la validation et la connexion. La famille (4 ou 6) n'est
  // pas conservée ici : elle se déduit directement de la forme littérale de l'IP
  // (net.isIP) au moment de la connexion, jamais par un second lookup - inutile de la
  // faire voyager en parallèle de ip jusqu'à buildPinnedDispatcher.
  const result: HostValidation = { ip: records[0].address }
  hostValidationCache.set(hostname, result)
  return result
}

// Ferme chaque dispatcher avant de l'oublier - jamais un catch silencieux (règle du
// projet) : un échec de fermeture est loggué en warn, mais ne fait jamais échouer
// l'éviction/le reset elle-même. Wired as dispatcherCache's onEvict below, so it fires
// on every eviction path (explicit delete, lazy TTL expiry, reset) - see
// the internal notes for the past divergence this guarantee was written to prevent.
function closeDispatcher(dispatcher: Dispatcher): void {
  dispatcher.close().catch((err: unknown) => {
    logger.warn({ err: (err as Error).message }, 'Failed to close evicted OCI dispatcher')
  })
}

const dispatcherCache = new TtlCache<string, Dispatcher>(HOST_VALIDATION_CACHE_TTL_MS, {
  onEvict: (_pinnedIp, dispatcher) => closeDispatcher(dispatcher),
})

export function resetPinnedDispatcherCache(): void {
  dispatcherCache.reset()
}

// Construit un dispatcher undici dont la connexion socket réelle (TCP/TLS) cible
// exclusivement pinnedIp - jamais une nouvelle résolution DNS du hostname au moment de la
// requête, ce qui ferme le risque de rebinding entre resolveAndValidateHost et la connexion
// réelle. Le hostname d'origine (options.hostname, fourni par undici à partir de l'URL
// passée à fetch()) reste utilisé comme servername TLS : la vérification SNI/certificat
// continue de porter sur le nom attendu, alors que le socket physique se connecte à l'IP
// déjà validée.
//
// Mis en cache par IP (même TTL que la validation d'hôte) : sans ce cache, chaque appel à
// getOciManifestDigest reconstruisait un Agent dédié pour une seule requête puis
// l'abandonnait - perte totale de la réutilisation de connexion keep-alive vers un
// endpoint de token typiquement identique d'un scan à l'autre (ghcr.io, auth.docker.io...).
export function buildPinnedDispatcher(pinnedIp: string): Dispatcher {
  const cached = dispatcherCache.get(pinnedIp)
  if (cached !== undefined) return cached

  const dispatcher = new Agent({
    connect: (options, callback) => {
      // undici passe options.port brut, souvent '' (URL.port est vide sans port explicite) :
      // Number('') vaut 0, d'où le fallback sur le port par défaut du protocole.
      const port = Number(options.port) || (options.protocol === 'https:' ? 443 : 80)

      if (options.protocol === 'https:') {
        const socket = tls.connect(
          { host: pinnedIp, port, servername: options.servername ?? options.hostname },
          () => callback(null, socket)
        )
        socket.once('error', (err: Error) => callback(err, null))
        return
      }

      // net.isIP déduit la famille directement de la forme littérale de pinnedIp - jamais
      // un second lookup DNS, cohérent avec le raisonnement déjà appliqué à la branche TLS
      // ci-dessus.
      const socket = net.connect({ host: pinnedIp, port, family: net.isIP(pinnedIp) }, () => callback(null, socket))
      socket.once('error', (err: Error) => callback(err, null))
    },
  })

  dispatcherCache.set(pinnedIp, dispatcher)
  return dispatcher
}
