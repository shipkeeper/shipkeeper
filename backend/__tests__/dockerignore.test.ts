import { describe, it, expect } from 'vitest'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'

// Contexte de build Docker : `COPY . .` (étape build du Dockerfile) copie tout ce que .dockerignore n'exclut pas.
// Les fichiers locaux du mainteneur (cookies de session de test, graphe graphify, réglages de Claude Code) ne doivent
// jamais y entrer, même si l'image finale ne reçoit que dist et node_modules.
const entries = readFileSync(join(__dirname, '../../.dockerignore'), 'utf-8')
  .split('\n')
  .map(line => line.trim())
  .filter(line => line !== '' && !line.startsWith('#'))

describe('.dockerignore', () => {
  it.each(['.env', '.env.*', 'cookies.txt', 'graphify-out/', '.claude/', '.git/', 'data/', '*.db'])('exclut %s', entry => {
    expect(entries).toContain(entry)
  })
})
