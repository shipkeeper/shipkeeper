import { vi, describe, it, expect, beforeEach, afterEach } from 'vitest'
import express from 'express'
import cookieParser from 'cookie-parser'
import supertest from 'supertest'
import jwt from 'jsonwebtoken'
import { hashPassword } from '../../services/auth'
import { createTestServer, type TestServer } from '../helpers/testServer'

const TEST_SECRET = 'test-secret-for-admin-routes-long'

vi.mock('../../config/env', () => ({
  env: {
    AUTH_SECRET: TEST_SECRET,
    AUTH_ACCESS_TOKEN_TTL: 900,
    AUTH_REFRESH_TOKEN_TTL: 28800,
    AUTH_PROXY_ENABLED: false,
    AUTH_PROXY_HEADER: 'Remote-User',
    NODE_ENV: 'test',
  },
}))

const mockDb = {
  users: [] as Array<{ id: string; username: string; password_hash: string; role: string; created_at: string; updated_at: string }>,
  sessions: [] as Array<{ id: string; user_id: string; refresh_token: string; created_at: string; expires_at: string; revoked_at: string | null }>,
}

vi.mock('../../db/client', () => {
  const db: Record<string, unknown> = {}

  // `trx` reuses the same mock implementations as `db` - sufficient here since the mock has
  // no real transactional semantics to begin with (no rollback), only the shape needed for
  // `db.transaction().execute(async trx => { ... })` to run its callback against the mock.
  db['transaction'] = vi.fn().mockImplementation(() => ({
    execute: vi.fn().mockImplementation(async (cb: (trx: unknown) => Promise<unknown>) => cb(db)),
  }))

  db['selectFrom'] = vi.fn().mockImplementation((table: string) => {
      const isSession = table.includes('session')
      const data = () => (isSession ? mockDb.sessions : mockDb.users)
      const filters: Array<[string, unknown]> = []
      const q: Record<string, unknown> = {}
      q['select'] = vi.fn().mockReturnValue(q)
      q['innerJoin'] = vi.fn().mockReturnValue(q)
      q['where'] = vi.fn().mockImplementation((...args: unknown[]) => {
        if (args[1] === 'is') filters.push([args[0] as string, null])
        else if (args.length >= 3) filters.push([args[0] as string, args[2]])
        return q
      })
      q['orderBy'] = vi.fn().mockReturnValue(q)
      q['execute'] = vi.fn().mockImplementation(() =>
        Promise.resolve(data().filter(item =>
          filters.every(([key, val]) => {
            const k = key.split('.').pop()!
            return val === null
              ? (item as Record<string, unknown>)[k] === null
              : (item as Record<string, unknown>)[k] === val
          })
        ))
      )
      q['executeTakeFirst'] = vi.fn().mockImplementation(() =>
        Promise.resolve(data().find(item =>
          filters.every(([key, val]) => {
            const k = key.split('.').pop()!
            return val === null
              ? (item as Record<string, unknown>)[k] === null
              : (item as Record<string, unknown>)[k] === val
          })
        ) ?? undefined)
      )
      q['executeTakeFirstOrThrow'] = vi.fn().mockImplementation(() => {
        const count = data().filter(item =>
          filters.every(([key, val]) => {
            const k = key.split('.').pop()!
            return val === null
              ? (item as Record<string, unknown>)[k] === null
              : (item as Record<string, unknown>)[k] === val
          })
        ).length
        return Promise.resolve({ count })
      })
      return q
  })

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
    const data = () => (table.includes('session') ? mockDb.sessions : mockDb.users)
    let setVals: Record<string, unknown> = {}
    const updateFilters: Array<[string, unknown]> = []
    const u: Record<string, unknown> = {}
    u['set'] = vi.fn().mockImplementation((v: Record<string, unknown>) => { setVals = v; return u })
    u['where'] = vi.fn().mockImplementation((...args: unknown[]) => {
      if (args.length >= 3) updateFilters.push([args[0] as string, args[2]])
      return u
    })
    u['execute'] = vi.fn().mockImplementation(() => {
      data().forEach(item => {
        const matches = updateFilters.every(([key, val]) => {
          const k = key.split('.').pop()!
          return (item as Record<string, unknown>)[k] === val
        })
        if (matches) Object.assign(item, setVals)
      })
      return Promise.resolve([])
    })
    return u
  })

  db['deleteFrom'] = vi.fn().mockImplementation(() => ({
    where: vi.fn().mockReturnValue({
      execute: vi.fn().mockImplementation(() => {
        mockDb.users = mockDb.users.filter(u => u.id !== 'to-delete')
        return Promise.resolve([])
      }),
    }),
  }))

  return { db }
})

function makeToken(userId: string, role: string) {
  return jwt.sign({ sub: userId, username: 'admin', role }, TEST_SECRET, { expiresIn: 900 })
}

// Le serveur HTTP est créé explicitement ici (jamais via le listen(0) implicite de supertest)
// pour fermer un canal de flakiness diagnostiqué sous charge : voir
// notes internes et backend/__tests__/helpers/testServer.ts.
let currentTestServer: TestServer | undefined

afterEach(async () => {
  if (currentTestServer) {
    await currentTestServer.close()
    currentTestServer = undefined
  }
})

async function buildApp() {
  vi.resetModules()
  const { adminRouter } = await import('../../routes/admin')
  const app = express()
  app.use(express.json())
  app.use(cookieParser())
  app.use('/api/admin', adminRouter)
  currentTestServer = await createTestServer(app)
  return currentTestServer.server // http.Server, pas l'app Express - supertest(app) l'accepte tel quel
}

describe('Admin routes - protection des rôles', () => {
  beforeEach(async () => {
    mockDb.users = []
    mockDb.sessions = []
    const pw = await hashPassword('pass123456')
    mockDb.users.push({ id: '11111111-1111-4111-8111-111111111111', username: 'admin', password_hash: pw, role: 'admin', created_at: new Date().toISOString(), updated_at: new Date().toISOString() })
  })

  it('viewer accède à /api/admin/users → 403', async () => {
    const app = await buildApp()
    const token = makeToken('33333333-3333-4333-8333-333333333333', 'viewer')
    const res = await supertest(app)
      .get('/api/admin/users')
      .set('Cookie', `access_token=${token}`)
    expect(res.status).toBe(403)
  })

  it('sans token → 401', async () => {
    const app = await buildApp()
    const res = await supertest(app).get('/api/admin/users')
    expect(res.status).toBe(401)
  })

  it('admin → 200', async () => {
    const app = await buildApp()
    const token = makeToken('11111111-1111-4111-8111-111111111111', 'admin')
    const res = await supertest(app)
      .get('/api/admin/users')
      .set('Cookie', `access_token=${token}`)
    expect(res.status).toBe(200)
    expect(Array.isArray(res.body)).toBe(true)
    // password_hash ne doit jamais apparaître
    res.body.forEach((u: Record<string, unknown>) => {
      expect(u['password_hash']).toBeUndefined()
    })
  })
})

describe('DELETE /api/admin/users/:id', () => {
  beforeEach(async () => {
    mockDb.users = []
    mockDb.sessions = []
    const pw = await hashPassword('pass123456')
    mockDb.users.push({ id: '11111111-1111-4111-8111-111111111111', username: 'admin', password_hash: pw, role: 'admin', created_at: new Date().toISOString(), updated_at: new Date().toISOString() })
    mockDb.users.push({ id: '22222222-2222-4222-8222-222222222222', username: 'admin2', password_hash: pw, role: 'admin', created_at: new Date().toISOString(), updated_at: new Date().toISOString() })
    mockDb.users.push({ id: '33333333-3333-4333-8333-333333333333', username: 'viewer', password_hash: pw, role: 'viewer', created_at: new Date().toISOString(), updated_at: new Date().toISOString() })
  })

  it('ne peut pas supprimer son propre compte → 400', async () => {
    const app = await buildApp()
    const token = makeToken('11111111-1111-4111-8111-111111111111', 'admin')
    const res = await supertest(app)
      .delete('/api/admin/users/11111111-1111-4111-8111-111111111111')
      .set('Cookie', `access_token=${token}`)
    expect(res.status).toBe(400)
    expect(res.body.error).toContain('own account')
  })

  it("ne peut pas supprimer le dernier admin → 400", async () => {
    // Remove second admin to leave only one
    mockDb.users = mockDb.users.filter(u => u.id !== '22222222-2222-4222-8222-222222222222')
    const app = await buildApp()
    const token = makeToken('11111111-1111-4111-8111-111111111111', 'admin')
    await supertest(app)
      .delete('/api/admin/users/33333333-3333-4333-8333-333333333333') // deleting viewer (not last admin)
      .set('Cookie', `access_token=${token}`)
    // viewer deletion should succeed if only one admin - this test checks last admin deletion
    const res2 = await supertest(app)
      .delete('/api/admin/users/11111111-1111-4111-8111-111111111111')  // trying to delete last admin (self)
      .set('Cookie', `access_token=${token}`)
    expect(res2.status).toBe(400)
  })

  it('id non-uuid dans le path → 400 avant tout traitement', async () => {
    const app = await buildApp()
    const token = makeToken('11111111-1111-4111-8111-111111111111', 'admin')
    const res = await supertest(app)
      .delete('/api/admin/users/not-a-uuid')
      .set('Cookie', `access_token=${token}`)
    expect(res.status).toBe(400)
  })
})

describe('PUT /api/admin/users/:id', () => {
  beforeEach(async () => {
    mockDb.users = []
    mockDb.sessions = []
    const pw = await hashPassword('pass123456')
    mockDb.users.push({ id: '11111111-1111-4111-8111-111111111111', username: 'admin', password_hash: pw, role: 'admin', created_at: new Date().toISOString(), updated_at: new Date().toISOString() })
    mockDb.users.push({ id: '33333333-3333-4333-8333-333333333333', username: 'viewer', password_hash: pw, role: 'viewer', created_at: new Date().toISOString(), updated_at: new Date().toISOString() })
  })

  it("admin ne peut pas se rétrograder lui-même → 400", async () => {
    const app = await buildApp()
    const token = makeToken('11111111-1111-4111-8111-111111111111', 'admin')
    const res = await supertest(app)
      .put('/api/admin/users/11111111-1111-4111-8111-111111111111')
      .set('Cookie', `access_token=${token}`)
      .send({ role: 'viewer' })
    expect(res.status).toBe(400)
    expect(res.body.error).toContain('downgrade')
  })

  it('changement de password → credentials_changed_at posé et sessions actives révoquées (finding #2)', async () => {
    mockDb.sessions.push({ id: 's1', user_id: '33333333-3333-4333-8333-333333333333', refresh_token: 'rt1', created_at: new Date().toISOString(), expires_at: new Date(Date.now() + 100000).toISOString(), revoked_at: null })
    const app = await buildApp()
    const token = makeToken('11111111-1111-4111-8111-111111111111', 'admin')
    const res = await supertest(app)
      .put('/api/admin/users/33333333-3333-4333-8333-333333333333')
      .set('Cookie', `access_token=${token}`)
      .send({ password: 'newpassword123' })
    expect(res.status).toBe(200)
    const target = mockDb.users.find(u => u.id === '33333333-3333-4333-8333-333333333333') as unknown as { credentials_changed_at: number }
    expect(typeof target.credentials_changed_at).toBe('number')
    const session = mockDb.sessions.find(s => s.id === 's1')!
    expect(session.revoked_at).not.toBeNull()
  })

  it('changement de role → credentials_changed_at posé et sessions actives révoquées', async () => {
    mockDb.sessions.push({ id: 's2', user_id: '33333333-3333-4333-8333-333333333333', refresh_token: 'rt2', created_at: new Date().toISOString(), expires_at: new Date(Date.now() + 100000).toISOString(), revoked_at: null })
    const app = await buildApp()
    const token = makeToken('11111111-1111-4111-8111-111111111111', 'admin')
    const res = await supertest(app)
      .put('/api/admin/users/33333333-3333-4333-8333-333333333333')
      .set('Cookie', `access_token=${token}`)
      .send({ role: 'operator' })
    expect(res.status).toBe(200)
    const target = mockDb.users.find(u => u.id === '33333333-3333-4333-8333-333333333333') as unknown as { credentials_changed_at: number }
    expect(typeof target.credentials_changed_at).toBe('number')
    const session = mockDb.sessions.find(s => s.id === 's2')!
    expect(session.revoked_at).not.toBeNull()
  })

  it('changement de username seul → credentials_changed_at et sessions non touchés', async () => {
    mockDb.sessions.push({ id: 's3', user_id: '33333333-3333-4333-8333-333333333333', refresh_token: 'rt3', created_at: new Date().toISOString(), expires_at: new Date(Date.now() + 100000).toISOString(), revoked_at: null })
    const app = await buildApp()
    const token = makeToken('11111111-1111-4111-8111-111111111111', 'admin')
    const res = await supertest(app)
      .put('/api/admin/users/33333333-3333-4333-8333-333333333333')
      .set('Cookie', `access_token=${token}`)
      .send({ username: 'renamed-viewer' })
    expect(res.status).toBe(200)
    const target = mockDb.users.find(u => u.id === '33333333-3333-4333-8333-333333333333') as unknown as { credentials_changed_at: number | undefined }
    expect(target.credentials_changed_at).toBeUndefined()
    const session = mockDb.sessions.find(s => s.id === 's3')!
    expect(session.revoked_at).toBeNull()
  })

  // Remplace l'ancien comportement ("pas d'exception pour l'acteur courant") : un admin ne peut
  // plus resetter son propre mot de passe via ce endpoint tiers (aucune vérification de l'ancien
  // mot de passe ici) - doit passer par POST /api/auth/password (self-service, ancien mot de
  // passe requis). Voir backend/__tests__/routes/auth.password.test.ts pour la couverture
  // équivalente côté self-service.
  it('admin ciblant son propre id avec password → rejeté, aucune écriture', async () => {
    mockDb.sessions.push({ id: 's4', user_id: '11111111-1111-4111-8111-111111111111', refresh_token: 'rt4', created_at: new Date().toISOString(), expires_at: new Date(Date.now() + 100000).toISOString(), revoked_at: null })
    const app = await buildApp()
    const token = makeToken('11111111-1111-4111-8111-111111111111', 'admin')
    const before = mockDb.users.find(u => u.id === '11111111-1111-4111-8111-111111111111')!.password_hash
    const res = await supertest(app)
      .put('/api/admin/users/11111111-1111-4111-8111-111111111111')
      .set('Cookie', `access_token=${token}`)
      .send({ password: 'newownpassword1' })
    expect(res.status).toBe(400)
    expect(res.body.error).toContain('/api/auth/password')
    expect(mockDb.users.find(u => u.id === '11111111-1111-4111-8111-111111111111')!.password_hash).toBe(before)
    const session = mockDb.sessions.find(s => s.id === 's4')!
    expect(session.revoked_at).toBeNull()
  })

  it('admin ciblant un AUTRE utilisateur avec password → toujours fonctionnel (non-régression)', async () => {
    const app = await buildApp()
    const token = makeToken('11111111-1111-4111-8111-111111111111', 'admin')
    const res = await supertest(app)
      .put('/api/admin/users/33333333-3333-4333-8333-333333333333')
      .set('Cookie', `access_token=${token}`)
      .send({ password: 'newpassword123' })
    expect(res.status).toBe(200)
  })

  it('admin ciblant son propre id avec role uniquement (idempotent, reste admin) → toujours autorisé (non-régression, ne pas sur-bloquer)', async () => {
    const app = await buildApp()
    const token = makeToken('11111111-1111-4111-8111-111111111111', 'admin')
    const res = await supertest(app)
      .put('/api/admin/users/11111111-1111-4111-8111-111111111111')
      .set('Cookie', `access_token=${token}`)
      .send({ role: 'admin' })
    expect(res.status).toBe(200)
  })

  it('id non-uuid dans le path → 400 avant tout traitement', async () => {
    const app = await buildApp()
    const token = makeToken('11111111-1111-4111-8111-111111111111', 'admin')
    const res = await supertest(app)
      .put('/api/admin/users/not-a-uuid')
      .set('Cookie', `access_token=${token}`)
      .send({ role: 'operator' })
    expect(res.status).toBe(400)
  })
})

// Aucune autre couverture de cette route dans le dépôt avant cet ajout (confirmé par
// `grep -rln "sessions/:id" backend/__tests__/` avant ce commit) - se limite au rejet Zod
// du param, seul comportement dont ce chantier corrige le gap ; pas de test de chemin
// nominal ajouté ici, hors périmètre de cet audit.
describe('DELETE /api/admin/sessions/:id', () => {
  it('id non-uuid dans le path → 400 avant tout traitement', async () => {
    mockDb.users = []
    const pw = await hashPassword('pass123456')
    mockDb.users.push({ id: '11111111-1111-4111-8111-111111111111', username: 'admin', password_hash: pw, role: 'admin', created_at: new Date().toISOString(), updated_at: new Date().toISOString() })
    const app = await buildApp()
    const token = makeToken('11111111-1111-4111-8111-111111111111', 'admin')
    const res = await supertest(app)
      .delete('/api/admin/sessions/not-a-uuid')
      .set('Cookie', `access_token=${token}`)
    expect(res.status).toBe(400)
  })
})
