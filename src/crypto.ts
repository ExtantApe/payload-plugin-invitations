import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto'

/** A link token: 24 random bytes, 32 base64url characters. */
export const newToken = () => randomBytes(24).toString('base64url')

/**
 * HMAC-SHA-256 of the value, keyed with the secret and a fixed label per purpose, so a hash made for one purpose
 * can never match a hash made for another.
 */
export function keyedHash(secret: string, purpose: string, value: string): string {
  const key = createHmac('sha256', secret).update(`payload-plugin-invitations/${purpose}`).digest()
  return createHmac('sha256', key).update(value).digest('hex')
}

/** Constant-time comparison of a stored hash with a freshly computed one. */
export function sameHash(stored: unknown, computed: string): boolean {
  if (typeof stored !== 'string' || stored.length !== computed.length) return false
  return timingSafeEqual(Buffer.from(stored), Buffer.from(computed))
}
