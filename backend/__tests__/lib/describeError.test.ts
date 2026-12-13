import { describe, it, expect } from 'vitest'
import { describeError } from '../../lib/describeError'

describe('describeError', () => {
  it('erreur simple sans cause → une seule entrée, champs plats', () => {
    const err = new Error('boom')

    const chain = describeError(err)

    expect(chain).toEqual([{ name: 'Error', message: 'boom' }])
  })

  it("TypeError('fetch failed', { cause: { code: 'UND_ERR_HEADERS_TIMEOUT' } }) → le code apparaît dans le log", () => {
    const err = new TypeError('fetch failed', { cause: { code: 'UND_ERR_HEADERS_TIMEOUT' } })

    const chain = describeError(err)

    expect(chain).toEqual([
      { name: 'TypeError', message: 'fetch failed' },
      { code: 'UND_ERR_HEADERS_TIMEOUT' },
    ])
  })

  it('cause Error avec code + syscall + address + port (ECONNREFUSED réel) → tous extraits', () => {
    const cause = Object.assign(new Error('connect ECONNREFUSED 127.0.0.1:9443'), {
      code: 'ECONNREFUSED',
      syscall: 'connect',
      address: '127.0.0.1',
      port: 9443,
    })
    const err = new TypeError('fetch failed', { cause })

    const chain = describeError(err)

    expect(chain[1]).toEqual({
      name: 'Error',
      message: 'connect ECONNREFUSED 127.0.0.1:9443',
      code: 'ECONNREFUSED',
      syscall: 'connect',
      address: '127.0.0.1',
      port: 9443,
    })
  })

  it('AggregateError (autoSelectFamily) avec deux ECONNREFUSED sur deux adresses différentes → les deux adresses apparaissent', () => {
    const errIPv4 = Object.assign(new Error('connect ECONNREFUSED 127.0.0.1:9443'), {
      code: 'ECONNREFUSED',
      syscall: 'connect',
      address: '127.0.0.1',
      port: 9443,
    })
    const errIPv6 = Object.assign(new Error('connect ECONNREFUSED ::1:9443'), {
      code: 'ECONNREFUSED',
      syscall: 'connect',
      address: '::1',
      port: 9443,
    })
    const aggregate = new AggregateError([errIPv4, errIPv6], 'All connection attempts failed')
    const err = new TypeError('fetch failed', { cause: aggregate })

    const chain = describeError(err)

    expect(chain[1].name).toBe('AggregateError')
    expect(chain[1].errors).toHaveLength(2)
    expect(chain[1].errors?.map(e => e.address)).toEqual(['127.0.0.1', '::1'])
    expect(chain[1].errors?.every(e => e.code === 'ECONNREFUSED')).toBe(true)
  })

  it('AggregateError avec plus de 3 erreurs → bornée à 3 entrées', () => {
    const makeErr = (n: number) => Object.assign(new Error(`attempt ${n.toString()}`), { code: 'ECONNREFUSED' })
    const aggregate = new AggregateError([1, 2, 3, 4, 5].map(makeErr))

    const chain = describeError(aggregate)

    expect(chain[0].errors).toHaveLength(3)
  })

  it('chaîne de causes plus longue que la profondeur par défaut → bornée à 5 entrées', () => {
    let err: Error = new Error('level 0')
    for (let i = 1; i < 10; i++) {
      err = new Error(`level ${i.toString()}`, { cause: err })
    }

    const chain = describeError(err)

    expect(chain).toHaveLength(5)
    expect(chain[0].message).toBe('level 9')
  })

  it('cause circulaire (err.cause finit par se pointer lui-même) → ne boucle jamais indéfiniment', () => {
    const errA: Error & { cause?: unknown } = new Error('a')
    const errB: Error & { cause?: unknown } = new Error('b', { cause: errA })
    errA.cause = errB // cycle a → b → a → b → ...

    const chain = describeError(errA)

    expect(chain.length).toBeLessThanOrEqual(5)
    expect(chain[0].message).toBe('a')
    expect(chain[1].message).toBe('b')
  })

  it('cause non-objet (string) → arrête la chaîne proprement, sans planter', () => {
    const err = new Error('boom', { cause: 'just a string reason' })

    const chain = describeError(err)

    expect(chain).toEqual([{ name: 'Error', message: 'boom' }])
  })

  it('aucune cause imbriquée au-delà du premier niveau → chaîne de longueur 1', () => {
    const err = new TypeError('fetch failed')

    const chain = describeError(err)

    expect(chain).toEqual([{ name: 'TypeError', message: 'fetch failed' }])
  })

  it('AggregateError dont .errors contient lui-même (cycle) → pas de récursion infinie, résultat borné', () => {
    const aggregate = new AggregateError([], 'self-referencing')
    ;(aggregate as unknown as { errors: unknown[] }).errors = [aggregate]

    const chain = describeError(aggregate)

    expect(chain).toHaveLength(1)
    // L'entrée auto-référencée est déjà dans `seen` au moment où .errors est parcouru -
    // elle ressort vide ({}), jamais réextraite, jamais de boucle.
    expect(chain[0].errors).toEqual([{}])
  })

  it('AggregateError imbriqué dans un .errors → son propre .errors est ignoré (borné à une seule descente)', () => {
    const innermostErrors = [Object.assign(new Error('never reached'), { code: 'SHOULD_NOT_APPEAR' })]
    const innerAggregate = new AggregateError(innermostErrors, 'inner')
    const outerAggregate = new AggregateError([innerAggregate], 'outer')

    const chain = describeError(outerAggregate)

    expect(chain[0].errors).toEqual([{ name: 'AggregateError', message: 'inner' }])
    // Pas de .errors sur l'entrée imbriquée - la descente s'arrête à un niveau.
    expect(chain[0].errors?.[0].errors).toBeUndefined()
  })

  it('message de 2000 caractères → tronqué à 500 + suffixe explicite', () => {
    const longMessage = 'x'.repeat(2000)
    const err = new Error(longMessage)

    const chain = describeError(err)

    expect(chain[0].message).toHaveLength(500 + '…[tronqué]'.length)
    expect(chain[0].message?.startsWith('x'.repeat(500))).toBe(true)
    expect(chain[0].message?.endsWith('…[tronqué]')).toBe(true)
  })

  it('message de moins de 500 caractères → jamais tronqué, pas de suffixe', () => {
    const err = new Error('short message')

    const chain = describeError(err)

    expect(chain[0].message).toBe('short message')
  })
})
