import { randomBytes } from 'node:crypto'

import { commitTransaction, initTransaction, killTransaction, type Endpoint, type PayloadRequest } from 'payload'

import { BAD_CHOICE, NOT_ALLOWED, NO_ADDRESS, bodyOf, chosenOf, fail, offerOf, reply, spendAndGrant, type InviteResult, type OfferAnswer } from './answer.js'
import { keyedHash, newToken, sameHash } from './crypto.js'
import { queueSend } from './send.js'
import { NO_TRANSACTION, addressOf, codeInDate, codeInDateWhere, emit, exactlyTrue, idOf, isReadOnly, isTransactionId, isWaiting, isWriteConflict, secretOf, takeTry, toInvitation, tryOutcome, waitingWhere } from './support.js'
import type { Account, Resolved } from './types.js'

/**
 * A code is 36 letters from a 32-letter alphabet, shown in nine groups of four. The first 10 letters (50 bits) find the
 * record. The other 26 (130 bits) are the secret part. Only keyed hashes of both are stored. Each letter comes from the low
 * five bits of one random byte, and 256 is a multiple of 32, so every letter is equally likely.
 */
const ALPHABET = 'abcdefghijklmnopqrstuvwxyz234567'
const SELECTOR_LETTERS = 10
const SECRET_LETTERS = 26
const CODE_LETTERS = SELECTOR_LETTERS + SECRET_LETTERS
/** The random bits in a code's secret part. */
export const CODE_SECRET_BITS = SECRET_LETTERS * 5

const letters = (count: number) => {
  let out = ''
  for (const byte of randomBytes(count)) out += ALPHABET[byte & 31]
  return out
}

/** A fresh code, with its two parts. */
export function newCode(): { code: string; selector: string; secret: string } {
  const selector = letters(SELECTOR_LETTERS)
  const secret = letters(SECRET_LETTERS)
  return { code: `${selector}${secret}`.match(/.{4}/g)!.join('-'), selector, secret }
}

/** Reads a code as typed: any case, with spaces and hyphens anywhere. Null for anything that can't be a code. */
export function parseCode(input: unknown): { selector: string; letters: string } | null {
  if (typeof input !== 'string' || input.length > 200) return null
  const all = input.toLowerCase().replace(/[\s-]/g, '')
  if (all.length !== CODE_LETTERS || !/^[a-z2-7]+$/.test(all)) return null
  return { selector: all.slice(0, SELECTOR_LETTERS), letters: all }
}

/** Test seam: runs between a claim's checks and its write, so a test can hold a claim at that point. */
export const codeSeam: { beforeWrite?: () => Promise<void> } = {}

/**
 * The stored fields for a new code, and the plain code to hand to `send`. The first part is checked against the stored
 * ones, so no two waiting codes share it.
 */
export async function codeFields(req: PayloadRequest, r: Resolved, now: Date): Promise<{ code: string; fields: Record<string, unknown> }> {
  const secret = secretOf(req, r)
  for (let i = 0; i < 5; i++) {
    const made = newCode()
    const codeKey = keyedHash(secret, 'code-key', made.selector)
    const clash = await req.payload.db.findOne({ collection: r.slug as never, where: { codeKey: { equals: codeKey } }, req })
    if (clash) continue
    return {
      code: made.code,
      fields: {
        hasCode: true,
        codeExpires: r.codeSeconds === null ? null : new Date(now.getTime() + r.codeSeconds * 1000).toISOString(),
        codeKey,
        codeHash: keyedHash(secret, 'code', made.selector + made.secret),
      },
    }
  }
  throw new Error('payload-plugin-invitations: no unused code could be made')
}

/** The one answer for every dead or wrong code. */
const DEAD = fail(404, 'invalid', 'This invitation code isn’t valid.')
/** The answer when the address or the code has used its tries. */
const TOO_MANY = 'Too many tries just now. Try again later.'
const SIGN_IN = 'Sign in, or make an account, then enter the code again.'
const READ_ONLY = 'This session is read-only, so nothing was changed.'

/**
 * A code that matched in full. Its two tries can be given back: once the whole code matches, every path gives back the
 * try against the code, so nobody who knows its first part can count what happened to it, such as a claim refused for an
 * account the host holds back. There are two exceptions, both signed out: a claim with the wrong address keeps both tries
 * spent, and a claim while the code is paused keeps its address try spent (it took none against the code). Guessing
 * someone's address with a known code stays limited per code and per network address.
 */
type Found = { raw: Record<string, unknown>; hash: string; paused: boolean; giveBackCode: () => Promise<void>; giveBackAddress: () => Promise<void> }

/**
 * Finds the waiting invitation for a code, counting the try before anything is checked. In order: the try from this
 * address, then the try against the code's first part, then the record by that first part, then the whole code compared in
 * constant time. Every try is counted before the code is known to be right, so a guess never goes uncounted. A try with
 * no address, or a counter that can't be read, is refused.
 */
async function findCode(req: PayloadRequest, r: Resolved, input: unknown): Promise<Found | InviteResult<never>> {
  if (r.options.enabled === false || !r.codes) return DEAD
  const address = addressOf(req, r)
  if (address === null) {
    await emit(req, r, { type: 'limitHit', invitation: null, limit: 'code', reason: 'no-address' })
    return fail(429, 'rate-limited', NO_ADDRESS)
  }
  const byAddress = await takeTry(req, r, 'code', address)
  if (!byAddress) {
    await emit(req, r, { type: 'limitHit', invitation: null, limit: 'code', reason: 'limit' })
    return fail(429, 'rate-limited', TOO_MANY)
  }
  const parsed = parseCode(input)
  if (!parsed) return DEAD
  const secret = secretOf(req, r)
  const key = keyedHash(secret, 'code-key', parsed.selector)
  // The try against the code is counted on the hash of its first part before the record is looked up, whether or not a
  // record has it. A made-up code pauses the same way as a real one, and both do the same work up to here.
  const byCode = await tryOutcome(req, r, 'codeDaily', key)
  // A counter that can't be read refuses, whatever the code.
  if (byCode === 'broken') return pause(req, r)
  const raw = (await req.payload.db.findOne({ collection: r.slug as never, where: { codeKey: { equals: key } }, req })) as Record<string, unknown> | null
  const hash = keyedHash(secret, 'code', parsed.letters)
  // The whole code is compared even when no record matched, against a stand-in, so that path does the same work.
  const right = sameHash(raw?.codeHash ?? NO_HASH, hash)
  const live = !!raw && right && sameHash(raw.codeKey, key) && raw.status === 'pending' && codeInDate(raw, new Date())
  if (byCode === 'full') {
    // A paused code: the owner's ruling of 2026-12-08, "No, let the right code through". The whole right code of a live
    // invitation passes, with no try against the code to give back. Anything else reads the pause answer, so before a full
    // match a made-up code and a real one still read the same.
    if (!live) return pause(req, r)
    return { raw: raw!, hash, paused: true, giveBackCode: keepTry, giveBackAddress: byAddress }
  }
  if (!live) return DEAD
  return { raw: raw!, hash, paused: false, giveBackCode: byCode, giveBackAddress: byAddress }
}

const keepTry = async () => undefined

/** The pause answer. A paused code names no invitation, so the audit trail can't tell which one is being tried. */
async function pause(req: PayloadRequest, r: Resolved): Promise<InviteResult<never>> {
  await emit(req, r, { type: 'limitHit', invitation: null, limit: 'codeDaily', reason: 'limit' })
  return fail(429, 'rate-limited', TOO_MANY)
}

/** Compared against when no record matched. No keyed hash can equal it, because it isn't hex. */
const NO_HASH = 'z'.repeat(64)

const refused = (found: Found | InviteResult<never>): found is InviteResult<never> => 'ok' in found

/**
 * The offer behind a code, for the page that asks the person whether this is them. A right code spends nothing: its tries
 * are given back, nothing is written and nothing is bound. A wrong or dead code keeps its tries spent and reads the one
 * dead-code answer. With a host limiter (`limits.allow`) nothing can be given back, so there a right look-up costs one try.
 */
export async function lookupCodeInvitation(
  req: PayloadRequest,
  r: Resolved,
  code: unknown,
): Promise<InviteResult<{ offer: { name: string | null; note: string | null; from: string | null; expires: string | null; offers: { index: number; kind: string; label: string; target: unknown }[] } }>> {
  try {
    const found = await findCode(req, r, code)
    if (refused(found)) return found
    await found.giveBackCode()
    await found.giveBackAddress()
    const ends = found.raw.codeExpires
    return { ok: true, offer: await offerOf(req, r, found.raw, ends === null || ends === undefined ? null : new Date(String(ends)).toISOString()) }
  } catch {
    return DEAD as never
  }
}

/**
 * Claims an invitation with its code. Signed in, the claim is the answer: `accept` lists the offers taken by position, and
 * the invitation is spent and bound to that account in one conditional write, so of two claims at once only one wins.
 * Signed out, the person also gives `email`. When the code and the address both match, the answer says to sign in, the
 * same whether that address has an account or not, and nothing is written, granted or made. The sender's own account
 * reads the one dead-code answer.
 */
export async function claimCodeInvitation(req: PayloadRequest, r: Resolved, input: { code?: unknown; accept?: unknown; email?: unknown }): Promise<InviteResult<{ answers: OfferAnswer[] }>> {
  try {
    if (isReadOnly(req, r)) return fail(403, 'read-only', READ_ONLY)
    const signedIn = req.user as { id?: unknown; collection?: string } | null
    let email = ''
    if (!signedIn) {
      // Asked for before any try is counted. Whether an address was given says nothing about the code.
      email = typeof input.email === 'string' ? input.email.trim().toLowerCase() : ''
      if (email.length > 254 || !/^[^\s@]+@[^\s@]+$/.test(email)) return fail(400, 'bad-request', 'Give the email address the invitation was sent to, or sign in.')
    }
    const found = await findCode(req, r, input.code)
    if (refused(found)) return found
    const { raw, hash } = found
    // The whole code matched. Its tries come back on every path but two, both signed out:
    // - while the code is paused, a signed-out claim reads the pause answer even with the right code, and its address try
    //   stays spent (a paused code took no try of its own). It would only check an address, and letting it through would let
    //   a code holder test addresses past the code's daily count.
    // - a signed-out claim with the wrong address keeps both tries spent, so guessing an address with a known code is
    //   limited per code and per network address.
    if (!signedIn && found.paused) return pause(req, r)
    if (!signedIn && String(raw.email ?? '').toLowerCase() !== email) return DEAD as never
    await found.giveBackCode()
    await found.giveBackAddress()
    if (!signedIn) return fail(401, 'sign-in', SIGN_IN)
    if (signedIn.collection !== r.usersSlug) return fail(403, 'wrong-account', 'Sign in with your own account on this site, then enter the code again.')
    const sender = idOf(raw.invitedBy)
    if (sender !== null && String(sender) === String(signedIn.id)) return DEAD as never
    const invitation = toInvitation(raw)
    const offers = invitation.offers ?? []
    const chosen = chosenOf(input.accept, offers.length)
    if (!chosen) return fail(400, 'bad-request', BAD_CHOICE)
    const account = signedIn as unknown as Account
    if (r.options.canAccept) {
      // The same one refusal as a link. It writes nothing and sends no event, so the inviter sees nothing different. Unlike a
      // link, a decline by code is asked about too, because it binds the invitation to this account: the host is asked about
      // every offer on the invitation, so an account it holds back can't answer it at all.
      const asked = chosen.size > 0 ? offers.filter((_, i) => chosen.has(i)) : offers
      if (!(await exactlyTrue(() => r.options.canAccept!({ req, invitation, offers: asked, user: account })))) return fail(403, 'not-allowed', NOT_ALLOWED)
    }
    await codeSeam.beforeWrite?.()
    const result = await spendAndGrant(req, r, raw, [{ codeHash: { equals: hash } }, codeInDateWhere(new Date())], account, chosen, 'code')
    return result ?? (DEAD as never)
  } catch {
    return DEAD as never
  }
}

export type ReissueResult =
  | { ok: true; id: string | number }
  | { ok: false; status: number; error: 'sign-in' | 'not-allowed' | 'not-waiting' | 'conflict' | 'rate-limited' | 'read-only' | 'no-transaction' | 'bad-request'; message: string }

const no = (status: number, error: Extract<ReissueResult, { ok: false }>['error'], message: string): ReissueResult => ({ ok: false, status, error, message })
const CANT = 'You can’t reissue the code for this invitation.'

/**
 * Gives a waiting invitation a new code and a new link, each with a fresh date. Staff (`canManage`) may, and so may the
 * sender while `canInvite` allows it with `operation: 'reissue'`. It counts against the reissuer's send limit. One
 * conditional write swaps the hashes, so the old code and link stop at once, and of two reissues at once only one lands.
 * `send` gets the new link and code after the commit. Like a send, it needs a transaction unless the host passed
 * `allowNoTransactions: true`. The code is never returned.
 */
export async function reissueInvitationCode(req: PayloadRequest, r: Resolved, id: unknown): Promise<ReissueResult> {
  const o = r.options
  if (!r.codes || o.enabled === false) return no(400, 'bad-request', 'Codes are turned off on this site.')
  if (isReadOnly(req, r)) return no(403, 'read-only', READ_ONLY)
  const me = req.user as { id?: unknown; collection?: unknown } | null
  if (!me) return no(401, 'sign-in', 'Sign in to reissue a code.')
  if (!((typeof id === 'string' && id.length > 0 && id.length <= 200) || (typeof id === 'number' && Number.isSafeInteger(id)))) return no(403, 'not-allowed', CANT)
  const raw = (await req.payload.db.findOne({ collection: r.slug as never, where: { id: { equals: id } }, req }).catch(() => null)) as Record<string, unknown> | null
  // An invitation that doesn't exist reads the same as one this person may not touch.
  if (!raw) return no(403, 'not-allowed', CANT)
  const doc = toInvitation(raw)
  let allowed = o.canManage ? await exactlyTrue(() => o.canManage!({ req, doc })) : false
  if (!allowed) {
    const sender = idOf(raw.invitedBy)
    if (o.canInvite && sender !== null && me.collection === r.usersSlug && String(me.id) === String(sender))
      allowed = await exactlyTrue(() => o.canInvite!({ req, data: doc as unknown as Record<string, unknown>, operation: 'reissue' }))
  }
  if (!allowed) return no(403, 'not-allowed', CANT)
  const now = new Date()
  if (raw.hasCode !== true || !isWaiting(raw, now)) return no(400, 'not-waiting', 'Only a waiting invitation with a code can have its code reissued.')

  // The email waits for the commit, as a send's does. A request with no transaction gets one here, and when the database
  // gives none the reissue is refused before anything is counted or written.
  let began = false
  if (!isTransactionId(await req.transactionID)) began = await initTransaction(req)
  if (!isTransactionId(await req.transactionID) && o.allowNoTransactions !== true) return no(500, 'no-transaction', NO_TRANSACTION)

  const end = async () => {
    if (began) await killTransaction(req)
  }
  try {
    if (!(await takeTry(req, r, 'send', String(me.id)))) {
      await emit(req, r, { type: 'limitHit', invitation: null, limit: 'send', reason: 'limit' })
      await end()
      return no(429, 'rate-limited', 'Too many invitations sent just now. Try again later.')
    }
    const token = newToken()
    const code = await codeFields(req, r, now)
    const history = [...((raw.history as { at: string; what: string }[]) ?? []), { at: now.toISOString(), what: 'code reissued' }]
    const data = { ...code.fields, tokenHash: keyedHash(secretOf(req, r), 'link', token), expires: new Date(now.getTime() + r.linkSeconds * 1000).toISOString(), history }
    let won: unknown
    try {
      won = await req.payload.db.updateOne({ collection: r.slug as never, where: { and: [{ id: { equals: raw.id } }, { codeHash: { equals: raw.codeHash } }, waitingWhere(now)] }, data, req })
    } catch (error) {
      if (!isWriteConflict(error)) throw error
      won = null
    }
    if (!won) {
      await end()
      return no(409, 'conflict', 'The invitation changed just now, by an answer, a withdrawal or another reissue, so nothing was reissued.')
    }
    await emit(req, r, { type: 'codeReissued', invitation: raw.id as string })
    await queueSend(req, r, { ...raw, ...data, id: raw.id }, token, code.code)
    if (began) await commitTransaction(req)
    return { ok: true, id: raw.id as string }
  } catch (error) {
    await end()
    if (isWriteConflict(error)) return no(409, 'conflict', 'The invitation changed just now, so nothing was reissued.')
    throw error
  }
}

/** POST `<slug>/code` with `{ code }`: the offer behind a code. The code travels in the body, never in the address. */
export const codeEndpoint = (r: Resolved): Endpoint => ({
  path: '/code',
  method: 'post',
  handler: async (req) => reply(await lookupCodeInvitation(req, r, (await bodyOf(req)).code)),
})

/** POST `<slug>/claim` with `{ code, accept: [0, 2] }`, and `email` when signed out. */
export const claimEndpoint = (r: Resolved): Endpoint => ({
  path: '/claim',
  method: 'post',
  handler: async (req) => reply(await claimCodeInvitation(req, r, await bodyOf(req))),
})

/** POST `<slug>/reissue` with `{ id }`, signed in as staff or the sender. */
export const reissueEndpoint = (r: Resolved): Endpoint => ({
  path: '/reissue',
  method: 'post',
  handler: async (req) => {
    try {
      return reply((await reissueInvitationCode(req, r, (await bodyOf(req)).id)) as InviteResult<object>)
    } catch {
      return Response.json({ error: 'error', message: 'The code couldn’t be reissued.' }, { status: 500, headers: { 'Cache-Control': 'no-store' } })
    }
  },
})
