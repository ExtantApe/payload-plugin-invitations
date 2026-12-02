import type { Endpoint, PayloadRequest } from 'payload'

import { keyedHash, sameHash } from './crypto.js'
import { addressOf, allowTry, emit, idOf, isReadOnly, secretOf, toInvitation } from './support.js'
import type { Account, Invitation, Resolved } from './types.js'

/**
 * The result of looking at or answering a link. Every dead link, whether wrong, malformed, expired, spent or withdrawn,
 * comes back as the same `invalid` with the same status.
 */
export type InviteResult<T = object> =
  | ({ ok: true } & T)
  | { ok: false; status: number; error: 'invalid' | 'rate-limited' | 'not-allowed' | 'no-account' | 'wrong-account' | 'read-only' | 'bad-request'; message: string }

const INVALID: InviteResult = { ok: false, status: 404, error: 'invalid', message: 'This invitation link isn’t valid.' }
const fail = (status: number, error: Extract<InviteResult, { ok: false }>['error'], message: string): InviteResult<never> => ({ ok: false, status, error, message })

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

async function limited(req: PayloadRequest, r: Resolved): Promise<boolean> {
  if (await allowTry(req, r, 'link', addressOf(req, r))) return false
  await emit(req, r, { type: 'limitHit', invitation: null, limit: 'link', reason: 'limit' })
  return true
}

const TOO_MANY = 'Too many tries from this address. Try again later.'

/** What the person sees before they decide. Reading spends nothing. */
export async function lookupInvitation(req: PayloadRequest, r: Resolved, token: unknown): Promise<InviteResult<{ offer: { name: string | null; note: string | null; from: string | null; expires: string; offers: { index: number; kind: string; label: string; target: unknown }[] } }>> {
  try {
    if (await limited(req, r)) return fail(429, 'rate-limited', TOO_MANY)
    const live = await findLive(req, r, token)
    if (!live) return INVALID as never
    const { raw } = live
    let from: string | null = null
    const senderId = idOf(raw.invitedBy)
    if (senderId !== null && r.options.senderLabel) {
      const sender = await req.payload.findByID({ collection: r.usersSlug as never, id: senderId as never, depth: 0, overrideAccess: true, req }).catch(() => null)
      if (sender) from = r.options.senderLabel(sender as unknown as Record<string, unknown>) ?? null
    }
    const offers = ((raw.offers as Invitation['offers']) ?? []).map((o, index) => ({ index, kind: o.kind, label: o.label ?? o.kind, target: o.target ?? null }))
    return { ok: true, offer: { name: (raw.name as string) ?? null, note: (raw.note as string) ?? null, from, expires: new Date(String(raw.expires)).toISOString(), offers } }
  } catch {
    return INVALID as never
  }
}

export type OfferAnswer = { index: number; kind: string; status: 'accepted' | 'declined' | 'refused' }

/**
 * The person's answer. `accept` lists the offers they take, by position in the list the offer page showed. An empty list
 * declines everything. The link is spent in one conditional write that matches the record's status and current hash, so of
 * two answers at the same moment only one wins and the other reads `invalid`.
 */
export async function answerInvitation(req: PayloadRequest, r: Resolved, input: { token?: unknown; accept?: unknown }): Promise<InviteResult<{ answers: OfferAnswer[] }>> {
  try {
    if (isReadOnly(req, r)) return fail(403, 'read-only', 'This session is read-only, so nothing was changed.')
    if (await limited(req, r)) return fail(429, 'rate-limited', TOO_MANY)
    const live = await findLive(req, r, input.token)
    if (!live) return INVALID as never
    const { raw, hash } = live
    const invitation = toInvitation(raw)
    const offers = invitation.offers ?? []

    const accept = input.accept
    if (!Array.isArray(accept) || accept.some((i) => !Number.isInteger(i) || i < 0 || i >= offers.length) || new Set(accept).size !== accept.length)
      return fail(400, 'bad-request', 'Choose offers from the list, or send an empty list to decline them all.')
    const chosen = new Set<number>(accept as number[])

    // The account is the one that owns the invited address, because opening the link shows the person holds the mailbox.
    const found = await req.payload.find({ collection: r.usersSlug as never, where: { email: { equals: String(raw.email).toLowerCase() } }, limit: 1, depth: 0, overrideAccess: true, req })
    const account = (found.docs[0] as unknown as Account | undefined) ?? null
    const signedIn = req.user as { id?: unknown; collection?: string } | null
    if (signedIn && (!account || signedIn.collection !== r.usersSlug || String(signedIn.id) !== String(account.id)))
      return fail(403, 'wrong-account', 'You’re signed in as someone else. Sign out and open the link again.')
    if (chosen.size > 0 && !account) return fail(409, 'no-account', 'There’s no account for this address yet. Sign up first, then open the link again.')
    if (account && idOf(raw.invitedBy) !== null && String(idOf(raw.invitedBy)) === String(account.id)) return INVALID as never

    if (chosen.size > 0 && r.options.canAccept) {
      let verdict: unknown
      try {
        verdict = await r.options.canAccept({ req, invitation, offers: offers.filter((_, i) => chosen.has(i)), user: account! })
      } catch {
        verdict = false
      }
      if (verdict !== true) return fail(403, 'not-allowed', typeof verdict === 'string' && verdict !== '' ? verdict : 'This account can’t take these offers.')
    }

    // Spend the link. Nothing before this point changed anything, so a refusal above leaves the link alive.
    const now = new Date()
    const history = [...((raw.history as { at: string; what: string }[]) ?? []), { at: now.toISOString(), what: 'answered' }]
    const won = await req.payload.db.updateOne({
      collection: r.slug as never,
      where: { and: [{ id: { equals: raw.id } }, { status: { equals: 'pending' } }, { tokenHash: { equals: hash } }, { expires: { greater_than: now.toISOString() } }] },
      data: { status: 'answered', tokenHash: null, answeredAt: now.toISOString(), user: account?.id ?? null, history },
    })
    if (!won) return INVALID as never
    await emit(req, r, { type: 'answered', invitation: raw.id as string, actor: account?.id ?? null })

    const answers: OfferAnswer[] = []
    for (const [index, offer] of offers.entries()) {
      if (!chosen.has(index)) {
        answers.push({ index, kind: offer.kind, status: 'declined' })
        await emit(req, r, { type: 'offerDeclined', invitation: raw.id as string, actor: account?.id ?? null, offer: offer.kind })
        continue
      }
      try {
        await r.options.grant({ req, invitation, offer, user: account! })
        answers.push({ index, kind: offer.kind, status: 'accepted' })
        await emit(req, r, { type: 'offerAccepted', invitation: raw.id as string, actor: account?.id ?? null, offer: offer.kind })
      } catch {
        answers.push({ index, kind: offer.kind, status: 'refused' })
        await emit(req, r, { type: 'offerRefused', invitation: raw.id as string, actor: account?.id ?? null, offer: offer.kind, reason: 'grant-threw' })
      }
    }
    // A second write records the result per offer. If it fails the link stays spent and the grants stand.
    await req.payload.db
      .updateOne({
        collection: r.slug as never,
        id: raw.id as never,
        data: {
          answers: answers.map((a) => ({ kind: a.kind, target: offers[a.index]?.target ?? null, status: a.status, at: new Date().toISOString() })),
          history: [...history, ...answers.map((a) => ({ at: new Date().toISOString(), what: `offer ${a.status}: ${a.kind}` }))],
        },
      })
      .catch(() => req.payload.logger.error('payload-plugin-invitations: the answer was applied but its record could not be saved'))
    return { ok: true, answers }
  } catch {
    return INVALID as never
  }
}

async function bodyOf(req: PayloadRequest): Promise<Record<string, unknown>> {
  try {
    const body = await (req as unknown as { json: () => Promise<unknown> }).json()
    return body && typeof body === 'object' ? (body as Record<string, unknown>) : {}
  } catch {
    return {}
  }
}

const reply = (result: InviteResult<object>) =>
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
