import { vi, describe, it, expect, beforeEach, afterEach } from 'vitest'
import { randomUUID } from 'node:crypto'
import express from 'express'
import cookieParser from 'cookie-parser'
import supertest from 'supertest'
import { createTestServer, type TestServer } from '../helpers/testServer'

// Real in-memory SQLite DB (same pattern as auth.setup.test.ts) - required to exercise the
// Kysely connection mutex under concurrency, which is what makes the backoff escalation
// correct (cf. les notes internes, finding #3 entry). A chain-mock cannot reproduce
// real serialization.
vi.mock('../../config/env', () => ({
  env: {
    AUTH_SECRET: 'test-secret-for-routes-32chars-min',
    AUTH_ACCESS_TOKEN_TTL: 900,
    AUTH_REFRESH_TOKEN_TTL: 28800,
    AUTH_PROXY_ENABLED: false,
    AUTH_PROXY_HEADER: 'Remote-User',
    NODE_ENV: 'test',
    DB_PATH: ':memory:',
    SETUP_TOKEN_TTL_SECONDS: 900,
    EXTERNAL_TLS_ENABLED: false,
    EXTERNAL_TLS_ENABLED_EXPLICIT: false,
  },
}))

vi.mock('../../logger', () => ({
  logger: {
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    fatal: vi.fn(),
    debug: vi.fn(),
  },
}))

// Serveur HTTP explicite (jamais le listen(0) implicite de supertest) - voir
// backend/__tests__/helpers/testServer.ts et notes internes.
let currentTestServer: TestServer | undefined

afterEach(async () => {
  if (currentTestServer) {
    await currentTestServer.close()
    currentTestServer = undefined
  }
})

// Espion sur scrypt (le vrai calcul est conservé) : relève ce qui fixe son coût, jamais le mot de passe ni le sel.
interface ScryptCall { saltLength: number; keylen: number; options: unknown }
function recordScrypt(calls: ScryptCall[]) {
  vi.doMock('node:crypto', async importOriginal => {
    const actual = await importOriginal<typeof import('node:crypto')>()
    return {
      ...actual,
      scrypt: (
        password: string, salt: string, keylen: number, options: import('node:crypto').ScryptOptions,
        cb: (err: Error | null, derived: Buffer) => void,
      ) => {
        calls.push({ saltLength: salt.length, keylen, options })
        actual.scrypt(password, salt, keylen, options, cb)
      },
    }
  })
}

async function buildApp() {
  vi.resetModules()
  const { runMigrations, db } = await import('../../db/client')
  await runMigrations()
  const { hashPassword } = await import('../../services/auth')
  const userId = randomUUID()
  const now = new Date().toISOString()
  await db
    .insertInto('users')
    .values({
      id: userId,
      username: 'admin',
      password_hash: await hashPassword('CorrectPassword1!'),
      role: 'admin',
      created_at: now,
      updated_at: now,
      credentials_changed_at: null,
      next_attempt_at: null,
    })
    .execute()

  const { authRouter } = await import('../../routes/auth')
  const app = express()
  app.use(express.json())
  app.use(cookieParser())
  app.use('/api/auth', authRouter)
  currentTestServer = await createTestServer(app)
  return { app: currentTestServer.server, db, userId } // app est un http.Server, pas l'app Express
}

describe('POST /api/auth/login - backoff exponentiel par compte (finding #3)', () => {
  // Énumération de username : les trois réponses 401 possibles doivent rester indistinguables, en contenu comme en
  // durée. Un compte INEXISTANT paie scrypt contre le haché factice (aucune ligne `users` où tenir un compteur, donc
  // jamais de backoff pour lui). Un compte en BACKOFF paie aussi ce scrypt : l'attaquant déclenche lui-même le
  // backoff d'un compte existant avec un premier mauvais mot de passe ; si le second 401 partait sans scrypt, la
  // paire « inexistant / en backoff » révélerait que le compte existe. Les trois paires sont donc couvertes :
  // inexistant, mauvais mot de passe, en backoff.
  it('compte inexistant → verifyPassword appelée quand même (dummyHash), pour ne pas réintroduire une énumération de username par timing', async () => {
    const { app } = await buildApp()
    const authService = await import('../../services/auth')
    const spy = vi.spyOn(authService, 'verifyPassword')

    const res = await supertest(app)
      .post('/api/auth/login')
      .send({ username: 'nobody', password: 'whatever12' })
    expect(res.status).toBe(401)
    expect(spy).toHaveBeenCalledOnce()
    spy.mockRestore()
  })

  // Même coût vérifié par construction plutôt que chronométré (un seuil en ms échoue sous charge) : chaque chemin
  // appelle scrypt exactement une fois, avec la même longueur de sel, la même longueur de clé et les mêmes paramètres
  // (N, r, p, maxmem). Statut, corps et en-têtes (hors Date) sont comparés aussi.
  it('compte inexistant, mauvais mot de passe et compte en backoff → même appel scrypt et même réponse 401', async () => {
    const calls: ScryptCall[] = []
    recordScrypt(calls)
    try {
      const { app, db, userId } = await buildApp()
      calls.length = 0 // hachage du compte de test, fait par buildApp
      const answer = (res: supertest.Response) => {
        const { date: _date, ...headers } = res.headers
        return { status: res.status, body: res.body as unknown, headers }
      }

      const nonexistent = await supertest(app).post('/api/auth/login').send({ username: 'nobody-at-all', password: 'whatever12' })
      expect(calls).toHaveLength(1)

      const wrongPassword = await supertest(app).post('/api/auth/login').send({ username: 'admin', password: 'WrongPassword1!' })
      expect(calls).toHaveLength(2)

      // Le mauvais mot de passe vient de mettre le compte en backoff (1 s) ; repoussé à 60 s pour que la requête
      // suivante y tombe à coup sûr, même si la seconde change entre les deux.
      await db.updateTable('users').set({ next_attempt_at: Math.floor(Date.now() / 1000) + 60 }).where('id', '=', userId).execute()
      const inBackoff = await supertest(app).post('/api/auth/login').send({ username: 'admin', password: 'WrongPassword1!' })
      expect(calls).toHaveLength(3)

      expect(calls[1]).toEqual(calls[0])
      expect(calls[2]).toEqual(calls[0])
      expect(nonexistent.status).toBe(401)
      expect(nonexistent.body).toEqual({ error: 'Invalid credentials' })
      expect(answer(wrongPassword)).toEqual(answer(nonexistent))
      expect(answer(inBackoff)).toEqual(answer(nonexistent))
    } finally {
      vi.doUnmock('node:crypto')
    }
  })

  it('compte hors backoff, mauvais mot de passe → verifyPassword appelée, échec incrémente le compteur', async () => {
    const { app, db, userId } = await buildApp()
    const res = await supertest(app)
      .post('/api/auth/login')
      .send({ username: 'admin', password: 'WrongPassword1!' })
    expect(res.status).toBe(401)
    const row = await db.selectFrom('users').select(['failed_login_attempts', 'next_attempt_at']).where('id', '=', userId).executeTakeFirstOrThrow()
    expect(row.failed_login_attempts).toBe(1)
    expect(row.next_attempt_at).not.toBeNull()
  })

  it('compte en backoff → 401 même avec le bon mot de passe, vérifié contre le haché factice seulement, compteur et délai inchangés', async () => {
    const { app, db, userId } = await buildApp()
    // Pousser le compte en backoff en simulant un échec récent.
    const nextAttemptAt = Math.floor(Date.now() / 1000) + 60
    await db.updateTable('users').set({ failed_login_attempts: 1, next_attempt_at: nextAttemptAt }).where('id', '=', userId).execute()

    const authService = await import('../../services/auth')
    const spy = vi.spyOn(authService, 'verifyPassword')

    const res = await supertest(app)
      .post('/api/auth/login')
      .send({ username: 'admin', password: 'CorrectPassword1!' })
    expect(res.status).toBe(401)
    expect(spy).toHaveBeenCalledOnce()
    expect(spy).toHaveBeenCalledWith('CorrectPassword1!', authService.DUMMY_PASSWORD_HASH)
    spy.mockRestore()

    const row = await db.selectFrom('users').select(['failed_login_attempts', 'next_attempt_at']).where('id', '=', userId).executeTakeFirstOrThrow()
    expect(row).toEqual({ failed_login_attempts: 1, next_attempt_at: nextAttemptAt })
  })

  it('après le délai écoulé, le bon mot de passe fonctionne normalement sans intervention admin', async () => {
    const { app, db, userId } = await buildApp()
    await db.updateTable('users').set({ failed_login_attempts: 1, next_attempt_at: Math.floor(Date.now() / 1000) - 1 }).where('id', '=', userId).execute()

    const res = await supertest(app)
      .post('/api/auth/login')
      .send({ username: 'admin', password: 'CorrectPassword1!' })
    expect(res.status).toBe(200)

    const row = await db.selectFrom('users').select(['failed_login_attempts', 'next_attempt_at']).where('id', '=', userId).executeTakeFirstOrThrow()
    expect(row.failed_login_attempts).toBe(0)
    expect(row.next_attempt_at).toBeNull()
  })

  it('deux échecs successifs (backoff court-circuité entre les deux) → le second délai escalade depuis le compteur post-incrément, pas depuis la valeur pré-incrément', async () => {
    // Ce test isole directement le bug de calcul visé par ce fix : le second appel de
    // withLoginLock doit recalculer son délai à partir du failed_login_attempts déjà
    // incrémenté par le premier (relu DANS la transaction), jamais depuis la valeur lue par
    // le SELECT du début du handler (qui daterait d'avant l'incrément du premier appel).
    // On court-circuite volontairement l'attente du backoff entre les deux appels (en
    // remettant next_attempt_at à null) pour isoler ce calcul du comportement du fast-path -
    // couvert séparément par le test de non-régression suivant.
    const { app, db, userId } = await buildApp()

    const first = await supertest(app).post('/api/auth/login').send({ username: 'admin', password: 'WrongPassword1!' })
    expect(first.status).toBe(401)
    const afterFirst = await db.selectFrom('users').select(['failed_login_attempts', 'next_attempt_at']).where('id', '=', userId).executeTakeFirstOrThrow()
    expect(afterFirst.failed_login_attempts).toBe(1)

    await db.updateTable('users').set({ next_attempt_at: null }).where('id', '=', userId).execute()

    const beforeSecond = Math.floor(Date.now() / 1000)
    const second = await supertest(app).post('/api/auth/login').send({ username: 'admin', password: 'WrongPassword1!' })
    expect(second.status).toBe(401)

    const afterSecond = await db.selectFrom('users').select(['failed_login_attempts', 'next_attempt_at']).where('id', '=', userId).executeTakeFirstOrThrow()
    expect(afterSecond.failed_login_attempts).toBe(2)
    // attempts=2 → delay = min(2^(2-1), 60) = 2s. A stale-read bug would compute delay from
    // attempts=1 again (1s), producing a next_attempt_at ~1s out instead of ~2s.
    expect(afterSecond.next_attempt_at).toBeGreaterThanOrEqual(beforeSecond + 2)
  })

  it("une rafale de tentatives concurrentes sur le même compte n'incrémente jamais le compteur de façon incohérente (pas d'incrément perdu, pas de corruption)", async () => {
    // Avec le mutex par username, ces requêtes sont intégralement sérialisées - la 2e ne
    // "voit" son tour qu'après que la 1re a fini d'écrire, backoff inclus. Elle peut donc
    // légitimement retomber sur le fast-path "encore en backoff" plutôt que de compter comme
    // un second échec - c'est le comportement voulu (une rafale concurrente ne doit pas
    // donner plus de tentatives gratuites qu'une tentative isolée). Ce qu'on vérifie ici,
    // c'est l'absence de corruption : le compteur final est un petit entier positif cohérent
    // avec le nombre de requêtes, jamais négatif, jamais NaN, jamais un incrément "perdu" par
    // un write concurrent non sérialisé.
    const { app, db, userId } = await buildApp()

    const responses = await Promise.all([
      supertest(app).post('/api/auth/login').send({ username: 'admin', password: 'WrongPassword1!' }),
      supertest(app).post('/api/auth/login').send({ username: 'admin', password: 'WrongPassword1!' }),
      supertest(app).post('/api/auth/login').send({ username: 'admin', password: 'WrongPassword1!' }),
    ])
    responses.forEach(r => { expect(r.status).toBe(401) })

    const row = await db.selectFrom('users').select(['failed_login_attempts', 'next_attempt_at']).where('id', '=', userId).executeTakeFirstOrThrow()
    expect(Number.isInteger(row.failed_login_attempts)).toBe(true)
    expect(row.failed_login_attempts).toBeGreaterThanOrEqual(1)
    expect(row.failed_login_attempts).toBeLessThanOrEqual(3)
    expect(row.next_attempt_at).not.toBeNull()
  })

  it('sérialisation réelle du mutex par compte : au plus un appel à verifyPassword concurrent pour le même username', async () => {
    const { app } = await buildApp()
    const authService = await import('../../services/auth')
    let concurrent = 0
    let maxConcurrent = 0
    const originalVerify = authService.verifyPassword
    const spy = vi.spyOn(authService, 'verifyPassword').mockImplementation(async (...args) => {
      concurrent++
      maxConcurrent = Math.max(maxConcurrent, concurrent)
      const result = await originalVerify(...args)
      concurrent--
      return result
    })

    await Promise.all([
      supertest(app).post('/api/auth/login').send({ username: 'admin', password: 'WrongPassword1!' }),
      supertest(app).post('/api/auth/login').send({ username: 'admin', password: 'WrongPassword1!' }),
      supertest(app).post('/api/auth/login').send({ username: 'admin', password: 'WrongPassword1!' }),
    ])

    expect(maxConcurrent).toBe(1)
    spy.mockRestore()
  })

  it("pas de contention croisée entre comptes différents : le mutex n'attend pas sur un autre username", async () => {
    const { app, db } = await buildApp()
    const { hashPassword } = await import('../../services/auth')
    const now = new Date().toISOString()
    await db
      .insertInto('users')
      .values({
        id: 'second-user',
        username: 'second',
        password_hash: await hashPassword('CorrectPassword1!'),
        role: 'viewer',
        created_at: now,
        updated_at: now,
        credentials_changed_at: null,
        next_attempt_at: null,
      })
      .execute()

    const authService = await import('../../services/auth')
    let concurrent = 0
    let maxConcurrent = 0
    const originalVerify = authService.verifyPassword
    const spy = vi.spyOn(authService, 'verifyPassword').mockImplementation(async (...args) => {
      concurrent++
      maxConcurrent = Math.max(maxConcurrent, concurrent)
      await new Promise(resolve => setTimeout(resolve, 20))
      const result = await originalVerify(...args)
      concurrent--
      return result
    })

    await Promise.all([
      supertest(app).post('/api/auth/login').send({ username: 'admin', password: 'WrongPassword1!' }),
      supertest(app).post('/api/auth/login').send({ username: 'second', password: 'WrongPassword1!' }),
    ])

    expect(maxConcurrent).toBeGreaterThanOrEqual(2)
    spy.mockRestore()
  })
})

describe('withLoginLock - mutex isolé (finding #3)', () => {
  beforeEach(() => {
    vi.resetModules()
  })

  it('libère le verrou après une exception, la tentative suivante sur le même compte ne reste pas bloquée', async () => {
    const { withLoginLock } = await import('../../services/loginMutex')

    await expect(
      withLoginLock('victim', async () => {
        throw new Error('forced failure')
      })
    ).rejects.toThrow('forced failure')

    const result = await Promise.race([
      withLoginLock('victim', async () => 'unblocked'),
      new Promise<'timeout'>(resolve => setTimeout(() => { resolve('timeout') }, 500)),
    ])
    expect(result).toBe('unblocked')
  })
})

describe('POST /api/auth/login - mise à niveau du haché scrypt (T9)', () => {
  async function seedLegacy(db: Awaited<ReturnType<typeof buildApp>>['db']) {
    const { randomBytes, scryptSync } = await import('node:crypto')
    const salt = randomBytes(16).toString('hex')
    const legacy = `${salt}:${scryptSync('LegacyPass1!', salt, 64, { N: 16384, r: 8, p: 1 }).toString('hex')}`
    const id = randomUUID()
    const now = new Date().toISOString()
    await db.insertInto('users').values({
      id, username: 'old', password_hash: legacy, role: 'operator', created_at: now, updated_at: now,
      credentials_changed_at: 1_700_000_000, next_attempt_at: null,
    }).execute()
    // Session ouverte avant la mise à niveau : elle ne doit pas être révoquée.
    await db.insertInto('user_sessions').values({
      id: randomUUID(), user_id: id, refresh_token: 'h-old', created_at: now,
      expires_at: new Date(Date.now() + 3_600_000).toISOString(), revoked_at: null,
    }).execute()
    return { id, legacy }
  }

  it('ancien compte : connexion acceptée, haché réécrit au nouveau format, sessions et credentials_changed_at intacts', async () => {
    const { app, db } = await buildApp()
    const { id, legacy } = await seedLegacy(db)

    const res = await supertest(app).post('/api/auth/login').send({ username: 'old', password: 'LegacyPass1!' })

    expect(res.status).toBe(200)
    const user = await db.selectFrom('users').select(['password_hash', 'credentials_changed_at']).where('id', '=', id).executeTakeFirstOrThrow()
    expect(user.password_hash).not.toBe(legacy)
    expect(user.password_hash).toMatch(/^scrypt\$16384\$8\$5\$/)
    expect(user.credentials_changed_at).toBe(1_700_000_000)
    const sessions = await db.selectFrom('user_sessions').select(['refresh_token', 'revoked_at']).where('user_id', '=', id).execute()
    expect(sessions).toHaveLength(2)
    expect(sessions.every(s => s.revoked_at === null)).toBe(true)

    // Le nouveau haché vérifie le même mot de passe, et n'est plus réécrit.
    const again = await supertest(app).post('/api/auth/login').send({ username: 'old', password: 'LegacyPass1!' })
    expect(again.status).toBe(200)
    const after = await db.selectFrom('users').select('password_hash').where('id', '=', id).executeTakeFirstOrThrow()
    expect(after.password_hash).toBe(user.password_hash)
  })

  it('ancien compte, mauvais mot de passe : haché inchangé', async () => {
    const { app, db } = await buildApp()
    const { id, legacy } = await seedLegacy(db)

    const res = await supertest(app).post('/api/auth/login').send({ username: 'old', password: 'WrongPass1!' })

    expect(res.status).toBe(401)
    expect((await db.selectFrom('users').select('password_hash').where('id', '=', id).executeTakeFirstOrThrow()).password_hash).toBe(legacy)
  })

  it('haché illisible en base : 401, pas de plantage, haché inchangé', async () => {
    const { app, db, userId } = await buildApp()
    const broken = ['scrypt', '999999999', '8', '5', 'zz', 'zz'].join('$')
    await db.updateTable('users').set({ password_hash: broken }).where('id', '=', userId).execute()

    const res = await supertest(app).post('/api/auth/login').send({ username: 'admin', password: 'CorrectPassword1!' })

    expect(res.status).toBe(401)
    expect((await db.selectFrom('users').select('password_hash').where('id', '=', userId).executeTakeFirstOrThrow()).password_hash).toBe(broken)
  })
})

describe('POST /api/auth/login - mot de passe changé pendant la vérification (suite de T9)', () => {
  async function seed(db: Awaited<ReturnType<typeof buildApp>>['db'], hash: string) {
    const id = randomUUID()
    const now = new Date().toISOString()
    await db.insertInto('users').values({
      id, username: 'racer', password_hash: hash, role: 'operator', created_at: now, updated_at: now,
      credentials_changed_at: null, next_attempt_at: null,
    }).execute()
    return id
  }

  // Le changement de mot de passe (route /password, ou un admin) survient pendant le scrypt de la connexion.
  async function changeDuringVerify(db: Awaited<ReturnType<typeof buildApp>>['db'], id: string, newHash: string) {
    const authService = await import('../../services/auth')
    const real = authService.verifyPassword
    const spy = vi.spyOn(authService, 'verifyPassword').mockImplementationOnce(async (pw: string, hash: string) => {
      const ok = await real(pw, hash)
      await db.updateTable('users').set({ password_hash: newHash }).where('id', '=', id).execute()
      return ok
    })
    return spy
  }

  it.each([
    { title: 'haché au format courant', legacy: false },
    { title: 'ancien haché (réécriture à la connexion)', legacy: true },
  ])('$title : 401, aucune session ouverte, nouveau haché intact', async ({ legacy }) => {
    const { app, db } = await buildApp()
    const { hashPassword } = await import('../../services/auth')
    const { randomBytes, scryptSync } = await import('node:crypto')
    const salt = randomBytes(16).toString('hex')
    const oldHash = legacy
      ? `${salt}:${scryptSync('OldPassword1!', salt, 64, { N: 16384, r: 8, p: 1 }).toString('hex')}`
      : await hashPassword('OldPassword1!')
    const id = await seed(db, oldHash)
    const newHash = await hashPassword('NewPassword1!')
    const spy = await changeDuringVerify(db, id, newHash)

    const res = await supertest(app).post('/api/auth/login').send({ username: 'racer', password: 'OldPassword1!' })

    spy.mockRestore()
    expect(res.status).toBe(401)
    expect(res.headers['set-cookie']).toBeUndefined()
    expect(await db.selectFrom('user_sessions').selectAll().where('user_id', '=', id).execute()).toEqual([])
    expect((await db.selectFrom('users').select('password_hash').where('id', '=', id).executeTakeFirstOrThrow()).password_hash).toBe(newHash)
  })

  it('sans changement concurrent : connexion et session, comme avant', async () => {
    const { app, db } = await buildApp()
    const { hashPassword } = await import('../../services/auth')
    const id = await seed(db, await hashPassword('SamePassword1!'))

    const res = await supertest(app).post('/api/auth/login').send({ username: 'racer', password: 'SamePassword1!' })

    expect(res.status).toBe(200)
    expect(await db.selectFrom('user_sessions').selectAll().where('user_id', '=', id).execute()).toHaveLength(1)
  })
})
