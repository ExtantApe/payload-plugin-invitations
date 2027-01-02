import type { Endpoint, PayloadRequest, Where } from 'payload'

import { keyedHash, sameHash } from './crypto.js'
import { addressOf, allowTry, closedKey, emit, exactlyTrue, idOf, isReadOnly, isWriteConflict, secretOf, toInvitation } from './support.js'
import type { Account, Invitation, Resolved } from './types.js'

/**
 * The result of looking at or answering a link. Every dead link, whether wrong, malformed, expired, spent or withdrawn,
 * comes back as the same `invalid` with the same status.
 */
export type InviteResult<T = object> =
  | ({ ok: true } & T)
  | { ok: false; status: number; error: 'invalid' | 'rate-limited' | 'not-allowed' | 'no-account' | 'wrong-account' | 'read-only' | 'bad-request' | 'sign-in' | 'unverified'; message: string }

const INVALID: InviteResult = { ok: false, status: 404, error: 'invalid', message: 'This invitation link isn’t valid.' }
export const fail = (status: number, error: Extract<InviteResult, { ok: false }>['error'], message: string): InviteResult<never> => ({ ok: false, status, error, message })

/** Finds the waiting invitation for a token: by its keyed hash, then again in constant time. Null for anything else. */
async function findLive(req: PayloadRequest, r: Resolved, token: unknown): Promise<{ raw: Record<string, unknown>; hash: string } | null> {
  if (r.options.enabled === false) return null
  if (typeof token !== 'string' || token.length === 0 || token.length > 200) return null
  const hash = keyedHash(secretOf(req, r), 'link', token)
  const raw = (await req.payload.db.findOne({ collection: r.slug as never, where: { tokenHash: { equals: hash } }, req })) as Record<string, unknown> | null
  if (!raw || !sameHash(raw.tokenHash, hash)) return null
  if (raw.status !== 'pending' || !(new Date(String(raw.expires)).getTime() > Date.now())) return null
  return { raw, hash }
}

export const NOT_ALLOWED = 'This account can’t take these offers.'
const TOO_MANY = 'Too many tries from this address. Try again later.'
export const NO_ADDRESS = 'This request carries no network address the site can count, so it was refused.'

/**
 * The refusal for a try the link limit doesn't let through, or null. A try with no address to count is refused by itself.
 * It shares a bucket with nobody, so it can't use up anyone else's tries.
 */
async function limited(req: PayloadRequest, r: Resolved): Promise<InviteResult<never> | null> {
  const address = addressOf(req, r)
  if (address !== null && (await allowTry(req, r, 'link', address))) return null
  await emit(req, r, { type: 'limitHit', invitation: null, limit: 'link', reason: address === null ? 'no-address' : 'limit' })
  return fail(429, 'rate-limited', address === null ? NO_ADDRESS : TOO_MANY)
}

/** What the person sees before they decide. Reading spends nothing. */
export async function lookupInvitation(req: PayloadRequest, r: Resolved, token: unknown): Promise<InviteResult<{ offer: { name: string | null; note: string | null; from: string | null; expires: string; offers: { index: number; kind: string; label: string; target: unknown }[] } }>> {
  try {
    const over = await limited(req, r)
    if (over) return over
    const live = await findLive(req, r, token)
    if (!live) return INVALID as never
    return { ok: true, offer: await offerOf(req, r, live.raw, new Date(String(live.raw.expires)).toISOString()) }
  } catch {
    return INVALID as never
  }
}

/** What the offer page shows, for a link or a code. `expires` is the link's end, or the code's (null for no end). */
export async function offerOf<E extends string | null>(req: PayloadRequest, r: Resolved, raw: Record<string, unknown>, expires: E) {
  let from: string | null = null
  const senderId = idOf(raw.invitedBy)
  if (senderId !== null && r.options.senderLabel) {
    const sender = await req.payload.findByID({ collection: r.usersSlug as never, id: senderId as never, depth: 0, overrideAccess: true, req }).catch(() => null)
    if (sender) from = r.options.senderLabel(sender as unknown as Record<string, unknown>) ?? null
  }
  const offers = ((raw.offers as Invitation['offers']) ?? []).map((o, index) => ({ index, kind: o.kind, label: o.label ?? o.kind, target: o.target ?? null }))
  return { name: (raw.name as string) ?? null, note: (raw.note as string) ?? null, from, expires, offers }
}

/** The offers the person took, by position, or null when the list isn't one the offer page could have sent. */
export function chosenOf(accept: unknown, count: number): Set<number> | null {
  if (!Array.isArray(accept) || accept.some((i) => !Number.isInteger(i) || i < 0 || i >= count) || new Set(accept).size !== accept.length) return null
  return new Set<number>(accept as number[])
}

export const BAD_CHOICE = 'Choose offers from the list, or send an empty list to decline them all.'

/**
 * Spends an invitation and records the person's answer in one conditional write, then calls `grant` for each offer they
 * took. `match` holds the conditions that name the link or the code that was used. Returns null when the write matched
 * nothing, because another answer, a withdrawal or a reissue got there first.
 */
export async function spendAndGrant(
  req: PayloadRequest,
  r: Resolved,
  raw: Record<string, unknown>,
  match: Where[],
  account: Account | null,
  chosen: Set<number>,
  via?: 'code',
): Promise<InviteResult<{ answers: OfferAnswer[] }> | null> {
  const invitation = toInvitation(raw)
  const offers = invitation.offers ?? []
  // The record holds what the person chose. Whether `grant` then went through is told to the person answering and to
  // nobody else, so neither the record nor an event says it.
  const at = new Date().toISOString()
  const choices = offers.map((offer, index) => ({ index, offer, took: chosen.has(index) }))
  const history = [
    ...((raw.history as { at: string; what: string }[]) ?? []),
    { at, what: 'answered' },
    ...choices.map((c) => ({ at, what: `offer ${c.took ? 'accepted' : 'declined'}: ${c.offer.kind}` })),
  ]
  // A record with a code loses it with the answer, whichever way the answer came, so the link and the code die together.
  const code = raw.hasCode === true ? { codeHash: null, codeKey: null } : {}
  let won: unknown
  try {
    won = await req.payload.db.updateOne({
      collection: r.slug as never,
      where: { and: [{ id: { equals: raw.id } }, { status: { equals: 'pending' } }, ...match] },
      data: {
        status: 'answered',
        tokenHash: null,
        ...code,
        liveKey: closedKey(raw.id),
        answeredAt: at,
        user: account?.id ?? null,
        answers: choices.map((c) => ({ kind: c.offer.kind, target: c.offer.target ?? null, status: c.took ? 'accepted' : 'declined', at })),
        history,
      },
      req,
    })
  } catch (error) {
    if (!isWriteConflict(error)) throw error
    won = null
  }
  if (!won) return null
  const extra = via ? { via } : {}
  await emit(req, r, { type: 'answered', invitation: raw.id as string, actor: account?.id ?? null, ...extra })

  const answers: OfferAnswer[] = []
  for (const { index, offer, took } of choices) {
    await emit(req, r, { type: took ? 'offerAccepted' : 'offerDeclined', invitation: raw.id as string, actor: account?.id ?? null, offer: offer.kind, ...extra })
    if (!took) {
      answers.push({ index, kind: offer.kind, status: 'declined' })
      continue
    }
    try {
      await r.options.grant({ req, invitation, offer, user: account! })
      answers.push({ index, kind: offer.kind, status: 'accepted' })
    } catch {
      // The person who answered is told this offer was refused, with no reason, so they know what they did not get.
      // Nothing of the error is passed on. The invitation stays spent and the other offers carry on.
      answers.push({ index, kind: offer.kind, status: 'refused' })
    }
  }
  return { ok: true, answers }
}

/**
 * One offer's outcome, as told to the person who answered. `refused` means they took the offer and the host's `grant`
 * threw. It appears only in this reply. The record, the history and the events hold `accepted` or `declined`.
 */
export type OfferAnswer = { index: number; kind: string; status: 'accepted' | 'declined' | 'refused' }

/**
 * The person's answer. `accept` lists the offers they take, by position in the list the offer page showed. An empty list
 * declines everything. The link is spent in one conditional write that matches the record's status and current hash, so of
 * two answers at the same moment only one wins and the other reads `invalid`. Every write carries the request, so an answer
 * made inside a transaction the host opened is undone with it.
 */
export async function answerInvitation(req: PayloadRequest, r: Resolved, input: { token?: unknown; accept?: unknown }): Promise<InviteResult<{ answers: OfferAnswer[] }>> {
  try {
    if (isReadOnly(req, r)) return fail(403, 'read-only', 'This session is read-only, so nothing was changed.')
    const over = await limited(req, r)
    if (over) return over
    const live = await findLive(req, r, input.token)
    if (!live) return INVALID as never
    const { raw, hash } = live
    const invitation = toInvitation(raw)
    const offers = invitation.offers ?? []

    const chosen = chosenOf(input.accept, offers.length)
    if (!chosen) return fail(400, 'bad-request', BAD_CHOICE)

    // The account is the one that owns the invited address, because opening the link shows the person holds the mailbox.
    const found = await req.payload.find({ collection: r.usersSlug as never, where: { email: { equals: String(raw.email).toLowerCase() } }, limit: 1, pagination: false, depth: 0, overrideAccess: true, req })
    const holder = (found.docs[0] as unknown as (Account & { _verified?: unknown }) | undefined) ?? null
    const signedIn = req.user as { id?: unknown; collection?: string } | null
    if (signedIn && (!holder || signedIn.collection !== r.usersSlug || String(signedIn.id) !== String(holder.id)))
      return fail(403, 'wrong-account', 'You’re signed in as someone else. Sign out and open the link again.')
    if (chosen.size > 0 && !holder) return fail(409, 'no-account', 'There’s no account for this address yet. Sign up first, then open the link again.')
    if (holder && idOf(raw.invitedBy) !== null && String(idOf(raw.invitedBy)) === String(holder.id)) return INVALID as never
    // Where the users collection verifies email, an account owns its address only once that address is confirmed. Holding
    // the link proves the person holds the mailbox, not that whoever made the account does. An unconfirmed account gets
    // nothing: taking an offer is refused with the link left alive, and a decline is recorded with no account. Collections
    // without `auth.verify` match on the address alone, as before.
    const verifies = Boolean((req.payload.collections[r.usersSlug as never] as { config?: { auth?: { verify?: unknown } } } | undefined)?.config?.auth?.verify)
    const owns = holder !== null && (!verifies || holder._verified === true)
    if (chosen.size > 0 && !owns) return fail(409, 'unverified', 'The account for this address hasn’t confirmed its email yet. Confirm it, then open the link again.')
    const account = owns ? holder : null

    if (chosen.size > 0 && r.options.canAccept) {
      // One refusal, whatever the host's reason. Only an exact `true` passes, and nothing the host returned is passed on.
      if (!(await exactlyTrue(() => r.options.canAccept!({ req, invitation, offers: offers.filter((_, i) => chosen.has(i)), user: account! })))) return fail(403, 'not-allowed', NOT_ALLOWED)
    }

    // Spend the link, and record the person's answer, in one conditional write. Nothing before this point changed anything, so
    // a refusal above leaves the link alive.
    const result = await spendAndGrant(req, r, raw, [{ tokenHash: { equals: hash } }, { expires: { greater_than: new Date().toISOString() } }], account, chosen)
    return result ?? (INVALID as never)
  } catch {
    return INVALID as never
  }
}

export async function bodyOf(req: PayloadRequest): Promise<Record<string, unknown>> {
  try {
    const body = await (req as unknown as { json: () => Promise<unknown> }).json()
    return body && typeof body === 'object' ? (body as Record<string, unknown>) : {}
  } catch {
    return {}
  }
}

export const reply = (result: InviteResult<object>) =>
  Response.json(result.ok ? result : { error: result.error, message: result.message }, { status: result.ok ? 200 : result.status, headers: { 'Cache-Control': 'no-store' } })

/** POST `<slug>/offer` with `{ token }`. The token travels in the body, never in the address. */
export const offerEndpoint = (r: Resolved): Endpoint => ({
  path: '/offer',
  method: 'post',
  handler: async (req) => reply(await lookupInvitation(req, r, (await bodyOf(req)).token)),
})

/** POST `<slug>/answer` with `{ token, accept: [0, 2] }`. */
export const answerEndpoint = (r: Resolved): Endpoint => ({
  path: '/answer',
  method: 'post',
  handler: async (req) => reply(await answerInvitation(req, r, await bodyOf(req))),
})
