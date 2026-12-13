import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import express from 'express'
import request from 'supertest'
import { createTestServer, type TestServer } from '../helpers/testServer'
import { logger } from '../../logger'
import { errorHandler } from '../../middleware/errorHandler'

// Chaque type d'erreur de l'analyseur de corps, reconstruit comme body-parser 1.20 / raw-body 2.5 le crée (http-errors :
// status, statusCode, expose, type, plus les champs propres au type), message et corps chargés d'un canari.
// Les types déclenchables par une vraie requête le sont aussi sur createApp() (index.bodyParserErrors.test.ts) ;
// request.size.invalid ne l'est pas (l'analyseur HTTP de Node ne termine jamais un corps plus court que Content-Length).

vi.mock('../../logger', () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), fatal: vi.fn() },
}))

const CANARY = 'CanaryPassw0rd-7f3a'

function bodyParserError(status: number, message: string, props: Record<string, unknown>): Error {
  return Object.assign(new Error(message), { status, statusCode: status, expose: status < 500, ...props })
}

// [type, statut d'origine, réponse attendue, erreur telle que créée par body-parser / raw-body]
const CASES: [string, number, string, Error][] = [
  ['entity.parse.failed', 400, 'Invalid request body',
    bodyParserError(400, `Unexpected token 'C', ..."password":${CANARY}"... is not valid JSON`, { type: 'entity.parse.failed', body: `{"password":${CANARY}}` })],
  ['entity.verify.failed', 403, 'Invalid request body',
    bodyParserError(403, `verify ${CANARY}`, { type: 'entity.verify.failed', body: CANARY })],
  ['entity.too.large', 413, 'Request body too large',
    bodyParserError(413, 'request entity too large', { type: 'entity.too.large', limit: 102400, received: 200000 })],
  ['charset.unsupported', 415, 'Unsupported request body encoding',
    bodyParserError(415, `unsupported charset "${CANARY}"`, { type: 'charset.unsupported', charset: CANARY })],
  ['encoding.unsupported', 415, 'Unsupported request body encoding',
    bodyParserError(415, `unsupported content encoding "${CANARY}"`, { type: 'encoding.unsupported', encoding: CANARY })],
  ['request.aborted', 400, 'Invalid request body',
    bodyParserError(400, 'request aborted', { type: 'request.aborted', code: 'ECONNABORTED', expected: 1000, length: 1000, received: 10 })],
  ['request.size.invalid', 400, 'Invalid request body',
    bodyParserError(400, 'request size did not match content length', { type: 'request.size.invalid', expected: 1000, length: 1000, received: 10 })],
  ['parameters.too.many', 413, 'Request body too large',
    bodyParserError(413, 'too many parameters', { type: 'parameters.too.many' })],
  ['querystring.parse.rangeError', 400, 'Invalid request body',
    bodyParserError(400, 'The input exceeded the depth', { type: 'querystring.parse.rangeError' })],
  ['stream.not.readable', 500, 'Internal server error',
    bodyParserError(500, 'stream is not readable', { type: 'stream.not.readable' })],
  ['stream.encoding.set', 500, 'Internal server error',
    bodyParserError(500, 'stream encoding should not be set', { type: 'stream.encoding.set' })],
]

let server: TestServer | undefined
let consoleCalls: unknown[][]

async function serve(err: Error): Promise<TestServer> {
  const app = express()
  app.set('env', 'production')
  app.post('/x', (_req, _res, next) => { next(err) })
  app.use(errorHandler)
  return createTestServer(app)
}

function loggerDump(): string {
  return JSON.stringify([logger.info, logger.warn, logger.error, logger.fatal].map(fn => vi.mocked(fn).mock.calls))
}

beforeEach(() => {
  consoleCalls = []
  for (const level of ['log', 'info', 'warn', 'error', 'debug'] as const) {
    vi.spyOn(console, level).mockImplementation((...args: unknown[]) => { consoleCalls.push(args) })
  }
  vi.mocked(logger.warn).mockClear()
  vi.mocked(logger.error).mockClear()
})

afterEach(async () => {
  if (server) { await server.close(); server = undefined }
  vi.restoreAllMocks()
})

describe('errorHandler : erreurs de l\'analyseur de corps', () => {
  it.each(CASES)('%s : statut d\'origine %i, journal type et statut seuls, ni message ni corps', async (type, status, error, err) => {
    server = await serve(err)
    const res = await request(server.server).post('/x').send('x')
    await new Promise(resolve => setImmediate(resolve))

    expect(res.status).toBe(status)
    expect(res.body).toEqual({ error })
    expect(res.text).not.toContain(CANARY)
    expect(loggerDump()).not.toContain(CANARY)
    expect(loggerDump()).not.toContain(err.message)
    expect(consoleCalls).toEqual([])
    const level = status >= 500 ? logger.error : logger.warn
    const other = status >= 500 ? logger.warn : logger.error
    expect(vi.mocked(level).mock.calls).toEqual([[{ type, status }, 'Request body rejected']])
    expect(vi.mocked(other)).not.toHaveBeenCalled()
  })

  it('statut absent ou invalide sur un type de l\'analyseur : 400, jamais 500', async () => {
    server = await serve(Object.assign(new Error(CANARY), { type: 'entity.parse.failed', status: 'x' }))
    const res = await request(server.server).post('/x').send('x')

    expect(res.status).toBe(400)
    expect(loggerDump()).not.toContain(CANARY)
    expect(vi.mocked(logger.warn).mock.calls).toEqual([[{ type: 'entity.parse.failed', status: 400 }, 'Request body rejected']])
  })

  it('erreur hors analyseur avec un champ type quelconque : 500, journal par describeError', async () => {
    server = await serve(Object.assign(new Error('boom'), { type: 'other.kind', status: 418 }))
    const res = await request(server.server).post('/x').send('x')

    expect(res.status).toBe(500)
    expect(res.body).toEqual({ error: 'Internal server error' })
    expect(vi.mocked(logger.error).mock.calls).toEqual([
      [{ method: 'POST', path: '/x', cause: [{ name: 'Error', message: 'boom' }] }, 'Unhandled request error'],
    ])
  })
})
