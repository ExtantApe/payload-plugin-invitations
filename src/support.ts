import { APIError, type PayloadRequest } from 'payload'

import { keyedHash } from './crypto.js'
import type { Invitation, InvitationEvent, LimitName, LimitRule, Resolved } from './types.js'

export const refuse = (message: string, status = 403) => new APIError(message, status, undefined, true)

/** Only an exact `true` passes. A throw, a rejection or any other answer is a no. */
export async function exactlyTrue(check: () => unknown): Promise<boolean> {
  try {
    return (await check()) === true
  } catch {
    return false
  }
}

/** A session the host says is read-only. If the host's function throws, the session counts as read-only. */
export function isReadOnly(req: PayloadRequest, r: Resolved): boolean {
  const fn = r.options.isReadOnly
  if (!fn) return false
  try {
    return fn(req) !== false
  } catch {
    return true
  }
}

export function secretOf(req: PayloadRequest, r: Resolved): string {
  const secret = r.options.secret ?? (req.payload as unknown as { secret?: string }).secret
  if (typeof secret !== 'string' || secret === '') throw new Error('payload-plugin-invitations: there is no secret to hash tokens with')
  return secret
}

export const idOf = (v: unknown): string | number | null => {
  if (v && typeof v === 'object') return idOf((v as { id?: unknown; value?: unknown }).id ?? (v as { value?: unknown }).value)
  return typeof v === 'string' || typeof v === 'number' ? v : null
}

/** An invitation without any hash, as the host's functions and the API see it. */
export function toInvitation(raw: Record<string, unknown>): Invitation {
  const { tokenHash: _t, ...rest } = raw
  const out = { ...rest } as Record<string, unknown>
  if (out._id !== undefined && out.id === undefined) out.id = out._id
  delete out._id
  delete out.__v
  return out as Invitation
}

export async function emit(req: PayloadRequest, r: Resolved, event: Omit<InvitationEvent, 'at' | 'req' | 'actor'> & { actor?: string | number | null }): Promise<void> {
  const fn = r.options.onEvent
  if (!fn) return
  try {
    await fn({ ...event, actor: event.actor ?? idOf(req.user), at: new Date(), req })
  } catch (error) {
    // A failing audit hook never undoes the step. Only the error's name is logged, in case its message holds something sensitive.
    req.payload.logger.error(`payload-plugin-invitations: onEvent failed (${(error as Error)?.name ?? 'error'})`)
  }
}

const DEFAULTS: Record<LimitName, Required<LimitRule>> = {
  link: { max: 10, seconds: 3600 },
  send: { max: 50, seconds: 3600 },
}

export function addressOf(req: PayloadRequest, r: Resolved): string {
  try {
    const custom = r.options.limits?.addressOf?.(req)
    if (typeof custom === 'string' && custom !== '') return custom
    const forwarded = req.headers?.get?.('x-forwarded-for')?.split(',')[0]?.trim()
    if (forwarded) return forwarded
    const real = req.headers?.get?.('x-real-ip')?.trim()
    if (real) return real
  } catch {
    // Falls through to the shared bucket.
  }
  // No address at all shares one bucket, which only makes the limit tighter.
  return 'unknown'
}

/**
 * Spends one try from a limit and says whether it was allowed. Every limit fails closed: when the counter can't
 * be read, written or counted, the answer is no. The built-in counter inserts a row, then counts the live rows for
 * the key, and takes its own row back out when the count is over the limit, so two tries at the same moment can only
 * make it stricter.
 */
export async function allowTry(req: PayloadRequest, r: Resolved, name: LimitName, subject: string): Promise<boolean> {
  try {
    const custom = r.options.limits?.allow
    if (custom) return (await custom(name, subject)) === true
    const rule = { ...DEFAULTS[name], ...(r.options.limits?.[name] ?? {}) }
    if (!Number.isFinite(rule.max) || !Number.isFinite(rule.seconds) || rule.max < 0 || rule.seconds <= 0) return false
    const payload = req.payload
    const key = keyedHash(secretOf(req, r), 'limit', `${name}:${subject}`)
    const row = await payload.create({
      collection: r.limitsSlug as never,
      data: { key, expiresAt: new Date(Date.now() + rule.seconds * 1000).toISOString() } as never,
      overrideAccess: true,
      depth: 0,
    })
    const live = await payload.count({
      collection: r.limitsSlug as never,
      where: { and: [{ key: { equals: key } }, { expiresAt: { greater_than: new Date().toISOString() } }] },
      overrideAccess: true,
    })
    if (live.totalDocs > rule.max) {
      await payload.delete({ collection: r.limitsSlug as never, id: (row as { id: string | number }).id, overrideAccess: true }).catch(() => undefined)
      return false
    }
    return true
  } catch {
    return false
  }
}
