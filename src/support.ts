import { APIError, type PayloadRequest, type Where } from 'payload'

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
  const { tokenHash: _t, liveKey: _l, codeHash: _c, codeKey: _k, ...rest } = raw
  const out = { ...rest } as Record<string, unknown>
  if (out._id !== undefined && out.id === undefined) out.id = out._id
  delete out._id
  delete out.__v
  return out as Invitation
}

/** The value `liveKey` takes once an invitation stops waiting. It is unique per record, so it never blocks another one. */
export const closedKey = (id: unknown) => `closed:${String(id)}`

const after = (value: unknown, now: Date) => new Date(String(value)).getTime() > now.getTime()

/** Whether a stored record's code still works by date: it has one, and its end is empty (no end) or still ahead. */
export const codeInDate = (doc: Record<string, unknown>, now: Date) => doc.hasCode === true && (doc.codeExpires === null || doc.codeExpires === undefined || after(doc.codeExpires, now))

/** Whether an invitation still waits: pending, with its link or its code still in date. */
export const isWaiting = (doc: Record<string, unknown>, now: Date) => doc.status === 'pending' && (after(doc.expires, now) || codeInDate(doc, now))

/** The database's form of a code still in date. */
export const codeInDateWhere = (now: Date): Where => ({
  and: [{ hasCode: { equals: true } }, { or: [{ codeExpires: { exists: false } }, { codeExpires: { greater_than: now.toISOString() } }] }],
})

/** The database's form of `isWaiting`, for conditional writes and the duplicate check. */
export const waitingWhere = (now: Date): Where => ({
  and: [{ status: { equals: 'pending' } }, { or: [{ expires: { greater_than: now.toISOString() } }, codeInDateWhere(now)] }],
})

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
  code: { max: 10, seconds: 3600 },
  codeDaily: { max: 20, seconds: 86_400 },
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
  return (await takeTry(req, r, name, subject)) !== null
}

/** Gives nothing back. A host's own limiter has no way to be handed a try back. */
const keep = async () => undefined

/**
 * The same as `allowTry`, and on a yes it also returns a way to give the try back. Only the code look-up uses that, for a
 * right code. With the built-in counter, giving back removes the one row this try inserted. With the host's own limiter
 * nothing can be given back, so the try stays spent there. Null means the try was refused.
 */
export async function takeTry(req: PayloadRequest, r: Resolved, name: LimitName, subject: string): Promise<(() => Promise<void>) | null> {
  const outcome = await tryOutcome(req, r, name, subject)
  return typeof outcome === 'function' ? outcome : null
}

/**
 * The same as `takeTry`, telling a refusal apart: `full` when the limit's count is used up (with a host limiter, when it
 * answers anything but true without throwing), `broken` when the counter can't be read or written or the rule is nonsense.
 * Only the code's daily limit treats the two differently: a full count pauses wrong tries, and a broken one refuses.
 */
export async function tryOutcome(req: PayloadRequest, r: Resolved, name: LimitName, subject: string): Promise<(() => Promise<void>) | 'full' | 'broken'> {
  try {
    const custom = r.options.limits?.allow
    if (custom) return (await custom(name, subject)) === true ? keep : 'full'
    const rule = { ...DEFAULTS[name], ...(r.options.limits?.[name] ?? {}) }
    if (!Number.isFinite(rule.max) || !Number.isFinite(rule.seconds) || rule.max < 0 || rule.seconds <= 0) return 'broken'
    const max = Math.floor(rule.max)
    // A rule that allows no try at all counts as broken, so it refuses everything. Read as a full count, it would pause
    // the code's wrong tries and let the right code through, which isn't what a host who set zero meant.
    if (max < 1) return 'broken'
    const payload = req.payload
    const collection = r.limitsSlug as never
    const key = keyedHash(secretOf(req, r), 'limit', `${name}:${subject}`)
    const now = new Date()
    await payload.db.deleteMany({ collection, where: { and: [{ key: { equals: key } }, { expiresAt: { less_than_equal: now.toISOString() } }] } })
    const held = await payload.find({ collection, where: { key: { equals: key } }, pagination: false, depth: 0, overrideAccess: true })
    const taken = new Set(held.docs.map((d) => (d as { slot?: unknown }).slot))
    if (taken.size >= max) return 'full'
    await limiterSeam.afterRead?.()
    const expiresAt = new Date(now.getTime() + rule.seconds * 1000).toISOString()
    const start = Math.floor(Math.random() * max)
    for (let i = 0; i < max; i++) {
      const slot = `${key}:${(start + i) % max}`
      if (taken.has(slot)) continue
      try {
        // A plain insert with no transaction, so a slot that is already taken is reported as taken at once.
        await payload.db.create({ collection, data: { key, slot, expiresAt } })
        return async () => {
          await payload.db.deleteMany({ collection, where: { slot: { equals: slot } } }).catch(() => undefined)
        }
      } catch (error) {
        // Another try took this slot first. Any other failure means the counter can't be written, which refuses.
        if (!isTaken(error)) return 'broken'
      }
    }
    return 'full'
  } catch {
    return 'broken'
  }
}
