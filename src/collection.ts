import type { CollectionAfterChangeHook, CollectionAfterReadHook, CollectionBeforeChangeHook, CollectionBeforeOperationHook, CollectionConfig, PayloadRequest, Where } from 'payload'

import { keyedHash, newToken } from './crypto.js'
import { answerEndpoint, offerEndpoint } from './answer.js'
import { ALREADY_WAITING, NO_TRANSACTION, allowTry, closedKey, emit, exactlyTrue, idOf, isReadOnly, isTaken, isTransactionId, isWriteConflict, refuse, secretOf, toInvitation, withdrawSeam } from './support.js'
import type { Invitation, Resolved } from './types.js'

/** The plain token on its way from the save to `send`, kept beside the request and never on it. */
const tokens = new WeakMap<object, Map<string, string>>()

/** Filters that only fit a map point. Payload passes them to the database, which fails on any other field. */
const GEO = new Set(['near', 'within', 'intersects'])
const hasGeo = (where: unknown, depth = 0): boolean => {
  if (!where || typeof where !== 'object' || depth > 12) return false
  if (Array.isArray(where)) return where.some((part) => hasGeo(part, depth + 1))
  return Object.entries(where).some(([key, value]) => GEO.has(key) || hasGeo(value, depth + 1))
}

const signedOut = () => refuse('Sign in to send an invitation.', 401)
const NO_LONGER_WAITING = 'This invitation stopped waiting before the withdrawal reached it, so it wasn’t withdrawn.'
const ONLY_WITHDRAW = 'A sent invitation can only be withdrawn. Send `status: "withdrawn"` and nothing else changes.'

/** The rows of a hash-free copy of one stored invitation, or null. */
async function loadOne(req: Parameters<NonNullable<CollectionConfig['access']>['read'] & {}>[0]['req'], r: Resolved, id: unknown): Promise<Invitation | null> {
  try {
    const doc = await req.payload.findByID({ collection: r.slug as never, id: id as never, depth: 0, overrideAccess: true, req })
    return doc ? toInvitation(doc as unknown as Record<string, unknown>) : null
  } catch {
    return null
  }
}

export function invitationsCollection(r: Resolved): CollectionConfig {
  const o = r.options
  const enabled = o.enabled !== false
  const isWaiting = (doc: Record<string, unknown>, now: Date) => doc.status === 'pending' && new Date(String(doc.expires)).getTime() > now.getTime()
  const kinds = new Map(o.offers.map((k) => [k.value, k]))
  const manages = (req: never, doc: Invitation) => (o.canManage ? exactlyTrue(() => o.canManage!({ req, doc })) : Promise.resolve(false))

  const beforeOperation: CollectionBeforeOperationHook = ({ args, operation }) => {
    const a = args as { data?: unknown; duplicateFromID?: unknown; where?: unknown }
    if (hasGeo(a.where)) throw refuse('That filter can’t be used on invitations.', 400)
    if (operation === 'create' && a.duplicateFromID !== undefined && a.duplicateFromID !== null) throw refuse('Invitations can’t be duplicated.')
    if ((operation === 'create' || operation === 'update') && a.data && typeof a.data === 'object' && Object.keys(a.data).some((k) => k.includes('.') || k.startsWith('$')))
      throw refuse('A field name can’t contain a dot or start with $.')
    return args
  }

  const beforeChange: CollectionBeforeChangeHook = async ({ data, operation, originalDoc, req }) => {
    if (!enabled && operation === 'create') throw refuse('Invitations are turned off.')
    if (isReadOnly(req, r)) throw refuse('This session is read-only.')
    // A send and a withdrawal each need the request's transaction: the email waits for its commit, and a withdrawal's two
    // writes are undone together. The startup check can't promise one for every request. The Local API can pass
    // `disableTransaction: true`, and a database can stop giving transactions later. Such a write is refused here, before
    // anything is read, counted or written, unless the host has said it accepts writes without one.
    if (o.allowNoTransactions !== true && !isTransactionId(await req.transactionID)) throw refuse(NO_TRANSACTION, 500)
    const now = new Date()

    if (operation === 'update') {
      // The lock after send: the only change that can land is a withdrawal, and every other incoming key is dropped. An
      // update that isn't a withdrawal is refused outright. If it were let through as a no-op, Payload would hand the whole
      // record back, and an update would become a way to read.
      const original = (originalDoc ?? {}) as Record<string, unknown>
      if ((data as Record<string, unknown>)?.status !== 'withdrawn') throw refuse(ONLY_WITHDRAW, 400)
      if (!isWaiting(original, now)) throw refuse('Only a waiting invitation can be withdrawn.', 400)
      await withdrawSeam.beforeWrite?.()
      // The withdrawal itself is one conditional write: it lands only while the record still waits. The check above read the
      // record a moment ago, and an answer may have spent the link since. Without this, Payload's own write by id would turn
      // an answered invitation into a withdrawn one. With no transaction, on a host that allows that, the write matches nothing. Inside one the database
      // reports a conflict. Both are the same 409, and nothing is changed.
      let won: unknown
      try {
        won = await req.payload.db.updateOne({
          collection: r.slug as never,
          where: { and: [{ id: { equals: original.id } }, { status: { equals: 'pending' } }, { expires: { greater_than: now.toISOString() } }] },
          data: { status: 'withdrawn' },
          req,
        })
      } catch (error) {
        if (!isWriteConflict(error)) throw error
        won = null
      }
      if (!won) throw refuse(NO_LONGER_WAITING, 409)
      return { status: 'withdrawn' }
    }

    // Create. Every server field is set here, whatever came in.
    const input = data as Record<string, unknown>
    const email = typeof input.email === 'string' ? input.email.trim().toLowerCase() : ''
    if (!email || !/^[^\s@]+@[^\s@]+$/.test(email)) throw refuse('Give the email address to invite.', 400)
    const sender = req.user as { id?: unknown; email?: unknown } | null
    if (typeof sender?.email === 'string' && sender.email.toLowerCase() === email) throw refuse('You can’t invite your own address.', 400)
    const offers = Array.isArray(input.offers) ? (input.offers as Record<string, unknown>[]) : []
    if (offers.length === 0) throw refuse('Offer at least one thing.', 400)
    // First the checks that read nothing: the shape of each offer.
    const stamped: Record<string, unknown>[] = []
    for (const offer of offers) {
      const kind = typeof offer?.kind === 'string' ? kinds.get(offer.kind) : undefined
      if (!kind) throw refuse('That kind of offer isn’t one this site makes.', 400)
      const target = offer.target as { relationTo?: unknown; value?: unknown } | null | undefined
      if (kind.relationTo?.length) {
        if (!target || typeof target.relationTo !== 'string' || !kind.relationTo.includes(target.relationTo)) throw refuse(`An offer of “${kind.label}” needs a target from ${kind.relationTo.join(', ')}.`, 400)
        stamped.push({ kind: kind.value, label: kind.label, target: { relationTo: target.relationTo, value: target.value } })
      } else {
        stamped.push({ kind: kind.value, label: kind.label })
      }
    }

    // The send limit comes before anything that looks a record up, so every answer below that depends on stored data costs a try.
    const senderId = idOf(sender)
    if (senderId !== null && !(await allowTry(req, r, 'send', String(senderId)))) {
      await emit(req, r, { type: 'limitHit', invitation: null, limit: 'send', reason: 'limit' })
      throw refuse('Too many invitations sent just now. Try again later.', 429)
    }

    // A target is looked up as the sender, under the host's own read rules, so the answer says nothing the sender couldn't
    // already read. Server code with no user looks it up directly.
    for (const offer of stamped) {
      const target = offer.target as { relationTo: string; value: unknown } | undefined
      if (!target) continue
      const found = await req.payload.findByID({ collection: target.relationTo as never, id: target.value as never, depth: 0, overrideAccess: !req.user, req }).catch(() => null)
      if (!found) throw refuse('The target of an offer wasn’t found.', 400)
    }

    // One waiting invitation per address, as far as this sender may know. The sender is told about a waiting invitation
    // they sent themselves or may read as staff. Another sender's invitation is never given away here.
    const waiting = await req.payload.find({
      collection: r.slug as never,
      where: { and: [{ email: { equals: email } }, { status: { equals: 'pending' } }, { expires: { greater_than: now.toISOString() } }] },
      pagination: false,
      depth: 0,
      overrideAccess: true,
      req,
    })
    for (const other of waiting.docs as unknown as Record<string, unknown>[]) {
      const mine = String(idOf(other.invitedBy)) === String(senderId)
      if (mine || (req.user && (await manages(req as never, toInvitation(other))))) throw refuse(ALREADY_WAITING, 409)
    }
    // The unique `liveKey` holds the same rule against two saves at the same moment: one sender, one address, one live record.
    // A record that stopped waiting by running out of time still holds its key, so it is released here.
    const liveKey = `live:${keyedHash(secretOf(req, r), 'live', `${senderId ?? ''}:${email}`)}`
    const holder = (await req.payload.db.findOne({ collection: r.slug as never, where: { liveKey: { equals: liveKey } }, req })) as Record<string, unknown> | null
    if (holder) {
      if (isWaiting(holder, now)) throw refuse(ALREADY_WAITING, 409)
      try {
        await req.payload.db.updateOne({ collection: r.slug as never, id: holder.id as never, data: { liveKey: closedKey(holder.id) }, req })
      } catch (error) {
        // Another send released the same stale record at the same moment, and that send now holds the address.
        if (isWriteConflict(error)) throw refuse(ALREADY_WAITING, 409)
        throw error
      }
    }

    const token = newToken()
    const mine = tokens.get(req) ?? new Map<string, string>()
    mine.set(email, token)
    tokens.set(req, mine)

    // Dates belong to the server too.
    const { createdAt: _c, updatedAt: _u, ...given } = input
    return {
      ...given,
      delivery: 'email',
      email,
      offers: stamped,
      status: 'pending',
      expires: new Date(now.getTime() + r.linkSeconds * 1000).toISOString(),
      invitedBy: senderId,
      user: null,
      answeredAt: null,
      answers: [],
      history: [{ at: now.toISOString(), what: 'created' }],
      tokenHash: keyedHash(secretOf(req, r), 'link', token),
      liveKey,
    }
  }

  const afterChange: CollectionAfterChangeHook = async ({ doc, previousDoc, operation, req }) => {
    const db = req.payload.db
    if (operation === 'create') {
      const mine = tokens.get(req)
      const token = mine?.get(String(doc.email))
      mine?.delete(String(doc.email))
      if (mine?.size === 0) tokens.delete(req)
      await emit(req, r, { type: 'created', invitation: doc.id })
      if (!token) return doc
      const url = typeof o.linkUrl === 'function' ? o.linkUrl(token) : `${o.linkUrl}${o.linkUrl.includes('?') ? '&' : '?'}token=${encodeURIComponent(token)}`
      const invitation = toInvitation(doc)
      // The email goes out once the save is certain. Inside a transaction, Payload's own or the host's, that is after the
      // commit, and a rollback sends nothing. `later` is the request without the finished transaction. With no transaction
      // the save is already in the database, so the email goes out here. Only a host that passed `allowNoTransactions: true`
      // gets that far, because the hook before the save refuses a send with no transaction for everyone else. A database
      // without transactions can leave a pending null or an empty object as the request's transaction id, and neither one
      // counts as a transaction.
      const deliver = async (later: PayloadRequest) => {
        let what = 'sent'
        try {
          await o.send({ req: later, invitation, url })
          await emit(later, r, { type: 'sent', invitation: doc.id })
        } catch {
          what = 'sending failed'
          await emit(later, r, { type: 'sendFailed', invitation: doc.id, reason: 'send-threw' })
        }
        try {
          const fresh = (await db.findOne({ collection: r.slug as never, where: { id: { equals: doc.id } }, req: later })) as { history?: { at: string; what: string }[] } | null
          await db.updateOne({ collection: r.slug as never, id: doc.id, data: { history: [...(fresh?.history ?? []), { at: new Date().toISOString(), what }] }, req: later })
        } catch {
          later.payload.logger.error('payload-plugin-invitations: the history line for a send could not be saved')
        }
      }
      const transaction = await req.transactionID
      if (r.afterCommit.watched && isTransactionId(transaction)) {
        const outside = new Proxy(req, {
          get: (target, key) => {
            if (key === 'transactionID') return undefined
            const value = Reflect.get(target, key, target) as unknown
            return typeof value === 'function' ? (value as (...a: unknown[]) => unknown).bind(target) : value
          },
        })
        const waiting = r.afterCommit.waiting
        waiting.set(String(transaction), [...(waiting.get(String(transaction)) ?? []), () => deliver(outside)])
      } else {
        await deliver(req)
      }
      return doc
    }
    if (operation === 'update' && previousDoc?.status === 'pending' && doc.status === 'withdrawn') {
      // The hashes are cleared as part of the withdrawal, so the link stops working at once.
      const history = [...((doc.history as { at: string; what: string }[]) ?? []), { at: new Date().toISOString(), what: 'withdrawn' }]
      await db.updateOne({ collection: r.slug as never, id: doc.id, data: { tokenHash: null, liveKey: closedKey(doc.id), history }, req })
      await emit(req, r, { type: 'withdrawn', invitation: doc.id })
      return { ...doc, history }
    }
    return doc
  }

  /** A waiting record past its date reads as expired. Nothing is written. */
  const afterRead: CollectionAfterReadHook = ({ doc }) => {
    if (doc && doc.status === 'pending' && doc.expires && new Date(String(doc.expires)).getTime() <= Date.now()) return { ...doc, status: 'expired' }
    return doc
  }

  /**
   * An update answers with the record only to someone who may read it. A sender who withdraws their own invitation gets the
   * id and the new status back and nothing else. Server code that overrides access gets the record.
   */
  const afterOperation = async ({ args, operation, req, result }: { args: unknown; operation: string; req: PayloadRequest; result: unknown }) => {
    if (operation !== 'updateByID' && operation !== 'update') return result
    if ((args as { overrideAccess?: unknown } | undefined)?.overrideAccess === true) return result
    const bare = async (doc: unknown) => {
      if (!doc || typeof doc !== 'object') return doc
      if (req.user && (await manages(req as never, toInvitation(doc as Record<string, unknown>)))) return doc
      return { id: (doc as { id: unknown }).id, status: (doc as { status: unknown }).status }
    }
    const many = result as { docs?: unknown[] } | null
    if (operation === 'update' && many && Array.isArray(many.docs)) return { ...many, docs: await Promise.all(many.docs.map(bare)) }
    return bare(result)
  }

  /** Over REST, the loser of two simultaneous sends reads the same refusal as a later duplicate. */
  const afterError = ({ error }: { error: Error }) => {
    const paths = ((error as { data?: { errors?: { path?: unknown }[] } }).data?.errors ?? []).map((e) => e.path)
    if (isTaken(error) && paths.includes('liveKey')) return { status: 409, response: { errors: [{ message: ALREADY_WAITING }] } }
    return undefined
  }

  const serverOnly = { create: () => false, update: () => false } as const

  return {
    slug: r.slug,
    labels: o.overrides?.labels ?? { singular: 'Invitation', plural: 'Invitations' },
    admin: {
      group: o.overrides?.group ?? 'Invitations',
      useAsTitle: 'email',
      defaultColumns: ['email', 'status', 'expires', 'createdAt'],
      description: 'Invitations people can accept. Once saved, an invitation can only be withdrawn.',
    },
    disableDuplicate: true,
    timestamps: true,
    access: {
      create: async ({ req, data }) => {
        if (!enabled || isReadOnly(req, r)) return false
        if (!req.user) throw signedOut()
        if (!o.canInvite) return false
        return exactlyTrue(() => o.canInvite!({ req, data: (data ?? {}) as Record<string, unknown>, operation: 'create' }))
      },
      read: async ({ req, id }) => {
        if (!req.user) return false
        if (id !== undefined && id !== null) {
          const doc = await loadOne(req as never, r, id)
          return doc !== null && (await manages(req as never, doc))
        }
        // A list: the host's rule runs on each record, so the list is exactly the records it passes.
        const ids: unknown[] = []
        const all = await req.payload.find({ collection: r.slug as never, pagination: false, depth: 0, overrideAccess: true, req })
        for (const d of all.docs) if (await manages(req as never, toInvitation(d as unknown as Record<string, unknown>))) ids.push((d as { id: unknown }).id)
        return ids.length ? ({ id: { in: ids } } as Where) : false
      },
      update: async ({ req, id }) => {
        if (!enabled || isReadOnly(req, r) || !req.user) return false
        const doc = await loadOne(req as never, r, id)
        if (!doc) return false
        // Staff, or the person who sent this very invitation while the host still lets them.
        if (await manages(req as never, doc)) return true
        const me = req.user as { id?: unknown; collection?: unknown }
        const sender = idOf(doc.invitedBy)
        if (!o.canInvite || sender === null || me.collection !== r.usersSlug || String(me.id) !== String(sender)) return false
        return exactlyTrue(() => o.canInvite!({ req, data: doc as unknown as Record<string, unknown>, operation: 'withdraw' }))
      },
      delete: async ({ req, id }) => {
        if (!o.canDelete || isReadOnly(req, r) || !req.user || id === undefined || id === null) return false
        const doc = await loadOne(req as never, r, id)
        return doc !== null && exactlyTrue(() => o.canDelete!({ req, doc }))
      },
    },
    hooks: { beforeOperation: [beforeOperation], beforeChange: [beforeChange], afterChange: [afterChange], afterRead: [afterRead], afterOperation: [afterOperation as never], afterError: [afterError as never] },
    endpoints: [offerEndpoint(r), answerEndpoint(r)],
    fields: [
      { name: 'delivery', type: 'select', defaultValue: 'email', options: [{ label: 'Email link', value: 'email' }], access: { update: () => false } },
      { name: 'email', type: 'email', index: true, access: { update: () => false } },
      { name: 'name', type: 'text', maxLength: 100, access: { update: () => false } },
      { name: 'note', type: 'textarea', maxLength: 1000, access: { update: () => false } },
      {
        name: 'offers',
        type: 'array',
        access: { update: () => false },
        fields: [
          { name: 'kind', type: 'select', required: true, options: o.offers.map((k) => ({ label: k.label, value: k.value })) },
          { name: 'target', type: 'relationship', relationTo: [...new Set(o.offers.flatMap((k) => k.relationTo ?? []))] as never, admin: { condition: () => true } },
          { name: 'label', type: 'text', access: serverOnly },
        ].filter((f) => !(f.name === 'target' && (f as { relationTo: unknown[] }).relationTo.length === 0)) as never,
      },
      {
        name: 'status',
        type: 'select',
        defaultValue: 'pending',
        index: true,
        options: [
          { label: 'Waiting', value: 'pending' },
          { label: 'Answered', value: 'answered' },
          { label: 'Withdrawn', value: 'withdrawn' },
          { label: 'Expired', value: 'expired' },
        ],
        // Staff set `withdrawn` and nothing else. The hook refuses any other change.
        access: { create: () => false },
      },
      { name: 'expires', type: 'date', access: serverOnly },
      { name: 'invitedBy', type: 'relationship', relationTo: r.usersSlug as never, access: serverOnly },
      { name: 'user', type: 'relationship', relationTo: r.usersSlug as never, access: serverOnly },
      { name: 'answeredAt', type: 'date', access: serverOnly },
      {
        name: 'answers',
        type: 'array',
        access: serverOnly,
        fields: [
          { name: 'kind', type: 'text' },
          { name: 'target', type: 'json' },
          // What the person chose. Whether the host's `grant` then went through is not stored.
          { name: 'status', type: 'select', options: ['accepted', 'declined'] },
          { name: 'at', type: 'date' },
        ],
      },
      {
        name: 'history',
        type: 'array',
        access: serverOnly,
        fields: [
          { name: 'at', type: 'date' },
          { name: 'what', type: 'text' },
        ],
      },
      { name: 'tokenHash', type: 'text', index: true, hidden: true, access: { read: () => false, create: () => false, update: () => false } },
      // One live record per sender and address. A keyed hash while the invitation waits, `closed:<id>` after.
      { name: 'liveKey', type: 'text', unique: true, hidden: true, access: { read: () => false, create: () => false, update: () => false } },
      ...(o.overrides?.fields ?? []).map((f) => ({ ...f, access: { ...(f as { access?: object }).access, update: () => false } }) as never),
    ],
  }
}

export function limitsCollection(r: Resolved): CollectionConfig {
  const closed = { create: () => false, read: () => false, update: () => false, delete: () => false }
  return {
    slug: r.limitsSlug,
    admin: { hidden: true },
    disableDuplicate: true,
    graphQL: false,
    timestamps: false,
    access: closed,
    fields: [
      { name: 'key', type: 'text', required: true, index: true },
      { name: 'slot', type: 'text', required: true, unique: true },
      { name: 'expiresAt', type: 'date', required: true },
    ],
  }
}
