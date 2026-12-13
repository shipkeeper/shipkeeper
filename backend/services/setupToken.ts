import { randomBytes, timingSafeEqual } from 'node:crypto'
import { getPreference } from '../db/client'
import { env } from '../config/env'
import { logger } from '../logger'
import { SETUP_TOKEN_PATTERN } from '../../shared/setupTokenFormat'

interface SetupToken {
  value: string
  expiresAt: number
}

let currentToken: SetupToken | null = null

export async function initSetupToken(): Promise<void> {
  const setupCompleted = await getPreference('setup_completed')
  if (setupCompleted !== null) {
    currentToken = null
    return
  }

  const value = randomBytes(32).toString('hex')
  currentToken = { value, expiresAt: Date.now() + env.SETUP_TOKEN_TTL_SECONDS * 1000 }

  logger.info(
    { setupTokenTtlSeconds: env.SETUP_TOKEN_TTL_SECONDS },
    [
      'Setup required - a setup token has been generated.',
      // Chemin exact : le lien sert tel quel, ajouté à l'adresse de ShipKeeper (http://<hôte>:<port>).
      `Open /setup?token=${value} on your ShipKeeper address to create your admin account (the token can also be pasted into the setup form).`,
      `This token expires in ${env.SETUP_TOKEN_TTL_SECONDS} seconds or once setup is complete, whichever comes first.`,
      `Token: ${value}`,
    ].join('\n')
  )
}

export function validateSetupToken(candidate: unknown): boolean {
  if (currentToken === null || Date.now() > currentToken.expiresAt) {
    return false
  }
  if (typeof candidate !== 'string' || !SETUP_TOKEN_PATTERN.test(candidate)) {
    return false
  }
  return timingSafeEqual(Buffer.from(candidate, 'hex'), Buffer.from(currentToken.value, 'hex'))
}

export function invalidateSetupToken(): void {
  currentToken = null
}
