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

/** An invitation without any hash or internal key, as the host's functions and the API see it. */
export function toInvitation(raw: Record<string, unknown>): Invitation {
  const { tokenHash: _t, liveKey: _l, ...rest } = raw
  const out = { ...rest } as Record<string, unknown>
  if (out._id !== undefined && out.id === undefined) out.id = out._id
  delete out._id
  delete out.__v
  return out as Invitation
}

/** The value `liveKey` takes once an invitation stops waiting. It is unique per record, so it never blocks another one. */
export const closedKey = (id: unknown) => `closed:${String(id)}`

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

/**
 * The caller's network address, or null when there is none to trust. Request headers are read only when the host says how
 * many proxies sit in front of the site (`limits.proxies`). A caller can write any `x-forwarded-for` it likes, and only the
 * entries the host's own proxies added can be believed. With `proxies: 1` that is the last entry, with 2 the one before it.
 */
export function addressOf(req: PayloadRequest, r: Resolved): string | null {
  try {
    const custom = r.options.limits?.addressOf
    if (custom) {
      const given = custom(req)
      return typeof given === 'string' && given.trim() !== '' ? given.trim() : null
    }
    const hops = r.options.limits?.proxies
    if (typeof hops === 'number' && Number.isInteger(hops) && hops >= 1) {
      const list = (req.headers?.get?.('x-forwarded-for') ?? '')
        .split(',')
        .map((part) => part.trim())
        .filter((part) => part !== '')
      return list.length >= hops ? list[list.length - hops]! : null
    }
  } catch {
    // No address.
  }
  return null
}

/** Payload's adapters report a broken unique rule as a ValidationError. */
export const isTaken = (error: unknown) => (error as { name?: unknown } | null)?.name === 'ValidationError'

/** Test seam: runs between a withdrawal's read of the record and its write, so a test can hold a withdrawal at that point. */
export const withdrawSeam: { beforeWrite?: () => Promise<void> } = {}

export const ALREADY_WAITING = 'A waiting invitation already exists for this address. Withdraw it first, or wait for it to be answered or to expire.'

/**
 * Whether a value names an open transaction. Adapters name one with a string or a number. A database without transactions
 * answers null, and Payload can leave that pending answer on the request as a promise or an empty object.
 */
export const isTransactionId = (value: unknown): value is string | number => (typeof value === 'string' && value !== '') || typeof value === 'number'

/**
 * What a send or a withdrawal reads when its request carries no transaction and the host hasn't passed
 * `allowNoTransactions: true`. It names no record and no address.
 */
export const NO_TRANSACTION =
  'This write has no database transaction, so it was refused and nothing was changed. Sending and withdrawing an invitation each need one. Leave out `disableTransaction` and check that the database still gives transactions, or pass `allowNoTransactions: true` to the plugin to allow these writes without one.'

/**
 * A write that lost to another write on the same record inside a transaction, as MongoDB reports it (code 112). MongoDB
 * puts its retry label, TransientTransactionError, on this error and on others too, such as a write that arrives while
 * the replica set changes its primary. Only the code is read here, so those others are never taken for a lost write.
 */
export const isWriteConflict = (error: unknown) => {
  const e = error as { code?: unknown; codeName?: unknown } | null
  return !!e && typeof e === 'object' && (e.code === 112 || e.codeName === 'WriteConflict')
}

/** Test seam: runs between the limiter's read of a key's slots and its write, so a test can hold tries at that point. */
export const limiterSeam: { afterRead?: () => Promise<void> } = {}

/**
 * Spends one try from a limit and says whether it was allowed. Every limit fails closed: when the counter can't
 * be read or written, the answer is no. The built-in counter gives each key `max` numbered slots. A try takes one by
 * inserting a row whose `slot` value is unique in the database, so two tries can never hold the same slot. Tries that
 * arrive together are let through up to the limit and refused past it. A slot frees when its row's time is up.
 * These writes stay outside any transaction on the request, so a try stays counted when the caller's own write is rolled back.
 */
export async function allowTry(req: PayloadRequest, r: Resolved, name: LimitName, subject: string): Promise<boolean> {
  try {
    const custom = r.options.limits?.allow
    if (custom) return (await custom(name, subject)) === true
    const rule = { ...DEFAULTS[name], ...(r.options.limits?.[name] ?? {}) }
    if (!Number.isFinite(rule.max) || !Number.isFinite(rule.seconds) || rule.max < 0 || rule.seconds <= 0) return false
    const max = Math.floor(rule.max)
    const payload = req.payload
    const collection = r.limitsSlug as never
    const key = keyedHash(secretOf(req, r), 'limit', `${name}:${subject}`)
    const now = new Date()
    await payload.db.deleteMany({ collection, where: { and: [{ key: { equals: key } }, { expiresAt: { less_than_equal: now.toISOString() } }] } })
    const held = await payload.find({ collection, where: { key: { equals: key } }, pagination: false, depth: 0, overrideAccess: true })
    const taken = new Set(held.docs.map((d) => (d as { slot?: unknown }).slot))
    if (taken.size >= max) return false
    await limiterSeam.afterRead?.()
    const expiresAt = new Date(now.getTime() + rule.seconds * 1000).toISOString()
    const start = Math.floor(Math.random() * max)
    for (let i = 0; i < max; i++) {
      const slot = `${key}:${(start + i) % max}`
      if (taken.has(slot)) continue
      try {
        // A plain insert with no transaction, so a slot that is already taken is reported as taken at once.
        await payload.db.create({ collection, data: { key, slot, expiresAt } })
        return true
      } catch (error) {
        // Another try took this slot first. Any other failure means the counter can't be written, which refuses.
        if (!isTaken(error)) return false
      }
    }
    return false
  } catch {
    return false
  }
}
