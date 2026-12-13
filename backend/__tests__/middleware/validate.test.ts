import { describe, it, expect, vi } from 'vitest'
import type { Request, Response, NextFunction } from 'express'
import { z } from 'zod'
import { validate, validateParams } from '../../middleware/validate'
import { numericIdParamSchema } from '../../schemas/params.schema'

function mockReqRes(body: unknown) {
  const req = { body } as Request
  const res = {
    status: vi.fn().mockReturnThis(),
    json: vi.fn(),
  } as unknown as Response
  const next = vi.fn() as NextFunction
  return { req, res, next }
}

function mockReqResParams(params: unknown) {
  const req = { params } as unknown as Request
  const res = {
    status: vi.fn().mockReturnThis(),
    json: vi.fn(),
  } as unknown as Response
  const next = vi.fn() as NextFunction
  return { req, res, next }
}

describe('validate middleware', () => {
  const schema = z.object({ username: z.string().min(1), password: z.string().min(8) })

  it('appelle next() si le body est valide', () => {
    const { req, res, next } = mockReqRes({ username: 'admin', password: 'password123' })
    validate(schema)(req, res, next)
    expect(next).toHaveBeenCalledOnce()
  })

  it('remplace req.body par les données parsées (coercion Zod)', () => {
    const { req, res, next } = mockReqRes({ username: 'admin', password: 'password123', extra: 'ignored' })
    validate(schema)(req, res, next)
    expect(next).toHaveBeenCalledOnce()
    expect((req.body as { extra?: unknown }).extra).toBeUndefined()
  })

  it('retourne 400 si body invalide', () => {
    const { req, res, next } = mockReqRes({ username: '', password: 'short' })
    validate(schema)(req, res, next)
    expect(res.status).toHaveBeenCalledWith(400)
    expect(next).not.toHaveBeenCalled()
  })

  it('inclut les issues Zod dans la réponse 400', () => {
    const { req, res, next } = mockReqRes({})
    validate(schema)(req, res, next)
    expect(res.status).toHaveBeenCalledWith(400)
    const jsonArg = (res.json as ReturnType<typeof vi.fn>).mock.calls[0][0] as { issues: unknown[] }
    expect(jsonArg.issues).toBeDefined()
    expect(Array.isArray(jsonArg.issues)).toBe(true)
  })
})

describe('validateParams middleware', () => {
  const schema = z.object({ id: z.string().uuid() })

  it('appelle next() si req.params est valide', () => {
    const { req, res, next } = mockReqResParams({ id: '11111111-1111-4111-8111-111111111111' })
    validateParams(schema)(req, res, next)
    expect(next).toHaveBeenCalledOnce()
  })

  it('retourne 400 si req.params est invalide, sans appeler next()', () => {
    const { req, res, next } = mockReqResParams({ id: 'not-a-uuid' })
    validateParams(schema)(req, res, next)
    expect(res.status).toHaveBeenCalledWith(400)
    expect(next).not.toHaveBeenCalled()
  })

  it('inclut les issues Zod dans la réponse 400', () => {
    const { req, res, next } = mockReqResParams({ id: 'not-a-uuid' })
    validateParams(schema)(req, res, next)
    const jsonArg = (res.json as ReturnType<typeof vi.fn>).mock.calls[0][0] as { issues: unknown[] }
    expect(jsonArg.issues).toBeDefined()
    expect(Array.isArray(jsonArg.issues)).toBe(true)
  })
})

// POST /api/stacks/:id/redeploy (backend/routes/jobs.ts) garde un `isNaN(stackId)` manuel
// dans le handler EN PLUS de validateParams(numericIdParamSchema) - les deux gardes
// rejettent un id non numérique avec le même 400, donc un test au niveau route (supertest)
// ne peut pas prouver que c'est bien la couche Zod qui est responsable : si
// validateParams était retiré par erreur, le garde manuel masquerait la régression.
// Ce test isole donc numericIdParamSchema lui-même, indépendamment de la route.
describe('numericIdParamSchema (backend/schemas/params.schema.ts)', () => {
  it('accepte un id purement numérique', () => {
    expect(numericIdParamSchema.safeParse({ id: '123' }).success).toBe(true)
  })

  it("rejette un id non numérique ('abc')", () => {
    expect(numericIdParamSchema.safeParse({ id: 'abc' }).success).toBe(false)
  })

  it("rejette un id décimal ('12.5') - un id de stack Portainer est un entier, jamais un flottant", () => {
    expect(numericIdParamSchema.safeParse({ id: '12.5' }).success).toBe(false)
  })
})
