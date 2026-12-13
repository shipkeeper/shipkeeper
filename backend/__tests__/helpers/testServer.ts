import http from 'node:http'
import type { RequestListener } from 'node:http'

// Diagnostiqué : supertest(app) fait un app.listen(0) implicite sans hôte explicite, un par
// appel - sous charge (suite complète, plusieurs forks), une réponse peut provenir d'un autre
// serveur que celui attendu (voir les notes internes). Ce helper rend le cycle de vie
// du serveur explicite : un seul écouteur réel par app de test, lié explicitement à
// '127.0.0.1', fermé avec closeAllConnections() pour ne jamais laisser une connexion
// keep-alive trainer après le test.
export interface TestServer {
  server: http.Server
  close(): Promise<void>
}

export async function createTestServer(app: RequestListener): Promise<TestServer> {
  const server = http.createServer(app)
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => {
      server.removeListener('error', reject)
      resolve()
    })
  })

  return {
    server,
    close: () =>
      new Promise<void>((resolve, reject) => {
        server.closeAllConnections()
        server.close(err => {
          if (err) reject(err)
          else resolve()
        })
      }),
  }
}
