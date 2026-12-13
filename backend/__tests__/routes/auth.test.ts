import { vi, describe, it, expect, beforeEach, afterEach } from 'vitest'
import express from 'express'
import cookieParser from 'cookie-parser'
import supertest from 'supertest'
import { hashPassword } from '../../services/auth'
import { createTestServer, type TestServer } from '../helpers/testServer'

// --- Mock env ---
vi.mock('../../config/env', () => ({
  env: {
    AUTH_SECRET: 'test-secret-for-routes-32chars-min',
    AUTH_ACCESS_TOKEN_TTL: 900,
    AUTH_REFRESH_TOKEN_TTL: 28800,
    AUTH_PROXY_ENABLED: false,
    AUTH_PROXY_HEADER: 'Remote-User',
    NODE_ENV: 'test',
  },
}))

// --- Mock DB ---
const mockDb = {
  users: [] as Array<{ id: string; username: string; password_hash: string; role: string; failed_login_attempts?: number; next_attempt_at?: number | null }>,
  sessions: [] as Array<{ id: string; user_id: string; refresh_token: string; created_at: string; expires_at: string; revoked_at: string | null }>,
}

vi.mock('../../db/client', () => {
  const buildQuery = (table: 'users' | 'sessions') => {
    const filters: Array<[string, string | null]> = []
    const q: Record<string, unknown> = {}

    q['select'] = vi.fn().mockReturnValue(q)
    q['innerJoin'] = vi.fn().mockReturnValue(q)
    q['where'] = vi.fn().mockImplementation((...args: unknown[]) => {
      if (args.length >= 3) filters.push([args[0] as string, args[2] as string | null])
      else if (args.length === 2 && args[1] === 'is') filters.push([args[0] as string, 'null_check'])
      return q
    })
    q['orderBy'] = vi.fn().mockReturnValue(q)
    q['executeTakeFirst'] = vi.fn().mockImplementation(() => {
      const data = table === 'users' ? mockDb.users : mockDb.sessions
      return Promise.resolve(data.find(item => filters.every(([key, val]) => {
        const k = key.split('.').pop()!
        return val === 'null_check'
          ? (item as Record<string, unknown>)[k] === null
          : (item as Record<string, unknown>)[k] === val
      })) ?? undefined)
    })
    // executeTakeFirstOrThrow serves two different real call sites in auth.ts: GET /setup's
    // unfiltered countAll() aggregate, and the backoff transaction's filtered lookup of a
    // single row by id. Filtered (a .where() was called) → return the matched row itself;
    // unfiltered → fall back to the {count} aggregate shape GET /setup expects.
    q['executeTakeFirstOrThrow'] = vi.fn().mockImplementation(() => {
      const data = table === 'users' ? mockDb.users : mockDb.sessions
      if (filters.length > 0) {
        const found = data.find(item => filters.every(([key, val]) => {
          const k = key.split('.').pop()!
          return val === 'null_check'
            ? (item as Record<string, unknown>)[k] === null
            : (item as Record<string, unknown>)[k] === val
        }))
        return found ? Promise.resolve(found) : Promise.reject(new Error('no result'))
      }
      return Promise.resolve({ count: data.length })
    })
    q['execute'] = vi.fn().mockImplementation(() => {
      const data = table === 'users' ? mockDb.users : mockDb.sessions
      return Promise.resolve(data.filter(item => filters.every(([key, val]) => {
        const k = key.split('.').pop()!
        return val === 'null_check'
          ? (item as Record<string, unknown>)[k] === null
          : (item as Record<string, unknown>)[k] === val
      })))
    })
    return q
  }

  const db: Record<string, unknown> = {}

  db['transaction'] = vi.fn().mockImplementation(() => ({
    execute: vi.fn().mockImplementation(async (cb: (trx: unknown) => Promise<unknown>) => cb(db)),
  }))

  db['selectFrom'] = vi.fn().mockImplementation((table: string) =>
    buildQuery(table.includes('user_session') ? 'sessions' : 'users')
  )

  db['insertInto'] = vi.fn().mockImplementation((table: string) => ({
    values: vi.fn().mockImplementation((v: Record<string, unknown>) => ({
      execute: vi.fn().mockImplementation(() => {
        if (table === 'users') mockDb.users.push(v as typeof mockDb.users[0])
        else mockDb.sessions.push(v as typeof mockDb.sessions[0])
        return Promise.resolve([])
      }),
    })),
  }))

  db['updateTable'] = vi.fn().mockImplementation((table: string) => {
    const data = table === 'users' ? mockDb.users : mockDb.sessions
    let setVals: Record<string, unknown> = {}
    const updateFilters: Array<[string, unknown]> = []
    const u: Record<string, unknown> = {}
    u['set'] = vi.fn().mockImplementation((v: Record<string, unknown>) => { setVals = v; return u })
    u['where'] = vi.fn().mockImplementation((...args: unknown[]) => {
      if (args.length >= 3) updateFilters.push([args[0] as string, args[2]])
      return u
    })
    u['execute'] = vi.fn().mockImplementation(() => {
      data.forEach(item => {
        const matches = updateFilters.every(([key, val]) => (item as Record<string, unknown>)[key] === val)
        if (matches) Object.assign(item, setVals)
      })
      return Promise.resolve([])
    })
    // Même forme que Kysely : nombre de lignes modifiées (UPDATE conditionnel de la connexion).
    u['executeTakeFirst'] = vi.fn().mockImplementation(() => {
      let n = 0
      data.forEach(item => {
        const matches = updateFilters.every(([key, val]) => (item as Record<string, unknown>)[key] === val)
        if (matches) { Object.assign(item, setVals); n++ }
      })
      return Promise.resolve({ numUpdatedRows: BigInt(n) })
    })
    return u
  })

  return { db }
})

// Serveur HTTP explicite (jamais le listen(0) implicite de supertest) - voir
// backend/__tests__/helpers/testServer.ts et notes internes.
let currentTestServer: TestServer | undefined

afterEach(async () => {
  if (currentTestServer) {
    await currentTestServer.close()
    currentTestServer = undefined
  }
})

async function buildApp() {
  vi.resetModules()
  const { authRouter } = await import('../../routes/auth')
  const app = express()
  app.use(express.json())
  app.use(cookieParser())
  app.use('/api/auth', authRouter)
  currentTestServer = await createTestServer(app)
  return currentTestServer.server // http.Server, pas l'app Express - supertest(app) l'accepte tel quel
}

describe('GET /api/auth/setup', () => {
  beforeEach(() => { mockDb.users = []; mockDb.sessions = [] })

  it('retourne setupRequired: true si aucun user', async () => {
    const app = await buildApp()
    const res = await supertest(app).get('/api/auth/setup')
    expect(res.status).toBe(200)
    expect(res.body).toEqual({ setupRequired: true })
  })
})

// POST /api/auth/setup est désormais couvert par backend/__tests__/routes/auth.setup.test.ts,
// avec une DB SQLite réelle en mémoire - nécessaire pour exercer la transaction Kysely,
// l'onConflict, et la sérialisation sous concurrence. Le mock de chaîne ci-dessus (mockDb) ne
// peut pas simuler `db.transaction()`/`onConflict()`/`numInsertedOrUpdatedRows`.

describe('POST /api/auth/login', () => {
  beforeEach(async () => {
    mockDb.users = []
    mockDb.sessions = []
    const pw = await hashPassword('Password123!')
    mockDb.users.push({ id: 'u1', username: 'admin', password_hash: pw, role: 'admin', failed_login_attempts: 0, next_attempt_at: null })
  })

  it('login valide → 200 + cookies', async () => {
    const app = await buildApp()
    const res = await supertest(app)
      .post('/api/auth/login')
      .send({ username: 'admin', password: 'Password123!' })
    expect(res.status).toBe(200)
    expect(res.body.user.username).toBe('admin')
    const cookies = res.headers['set-cookie'] as string[]
    expect(cookies.some((c: string) => c.startsWith('access_token='))).toBe(true)
    expect(cookies.some((c: string) => c.startsWith('refresh_token='))).toBe(true)
  })

  it('mauvais password → 401 message générique', async () => {
    const app = await buildApp()
    const res = await supertest(app)
      .post('/api/auth/login')
      .send({ username: 'admin', password: 'wrong' })
    expect(res.status).toBe(401)
    expect(res.body.error).toBe('Invalid credentials')
  })

  it('user inexistant → 401 même message (pas de distinction)', async () => {
    const app = await buildApp()
    const res = await supertest(app)
      .post('/api/auth/login')
      .send({ username: 'unknown', password: 'Password123!' })
    expect(res.status).toBe(401)
    expect(res.body.error).toBe('Invalid credentials')
  })

  it('body invalide → 400', async () => {
    const app = await buildApp()
    const res = await supertest(app)
      .post('/api/auth/login')
      .send({ username: '' })
    expect(res.status).toBe(400)
  })
})

describe('POST /api/auth/logout', () => {
  it('efface les cookies et retourne 200', async () => {
    const app = await buildApp()
    const res = await supertest(app).post('/api/auth/logout')
    expect(res.status).toBe(200)
    const cookies = res.headers['set-cookie'] as string[] | undefined
    if (cookies) {
      expect(cookies.some((c: string) => c.includes('Max-Age=0') || c.includes('access_token=;'))).toBe(true)
    }
  })
})
