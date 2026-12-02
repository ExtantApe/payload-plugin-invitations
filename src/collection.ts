import type { CollectionAfterChangeHook, CollectionAfterReadHook, CollectionBeforeChangeHook, CollectionBeforeOperationHook, CollectionConfig, Where } from 'payload'

import { keyedHash, newToken } from './crypto.js'
import { answerEndpoint, offerEndpoint } from './answer.js'
import { allowTry, emit, exactlyTrue, idOf, isReadOnly, refuse, secretOf, toInvitation } from './support.js'
import type { Invitation, Resolved } from './types.js'

const TOKENS = 'invitationTokens'

const signedOut = () => refuse('Sign in to send an invitation.', 401)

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
  const kinds = new Map(o.offers.map((k) => [k.value, k]))
  const manages = (req: never, doc: Invitation) => (o.canManage ? exactlyTrue(() => o.canManage!({ req, doc })) : Promise.resolve(false))

  const beforeOperation: CollectionBeforeOperationHook = ({ args, operation }) => {
    const a = args as { data?: unknown; duplicateFromID?: unknown }
    if (operation === 'create' && a.duplicateFromID !== undefined && a.duplicateFromID !== null) throw refuse('Invitations can’t be duplicated.')
    if ((operation === 'create' || operation === 'update') && a.data && typeof a.data === 'object' && Object.keys(a.data).some((k) => k.includes('.') || k.startsWith('$')))
      throw refuse('A field name can’t contain a dot or start with $.')
    return args
  }

  const beforeChange: CollectionBeforeChangeHook = async ({ data, operation, originalDoc, req }) => {
    if (!enabled && operation === 'create') throw refuse('Invitations are turned off.')
    if (isReadOnly(req, r)) throw refuse('This session is read-only.')
    const now = new Date()

    if (operation === 'update') {
      // The lock after send: the only change that can land is a withdrawal. Every other incoming key is dropped.
      const original = (originalDoc ?? {}) as Record<string, unknown>
      if ((data as Record<string, unknown>)?.status !== 'withdrawn') return {}
      const waiting = original.status === 'pending' && new Date(String(original.expires)).getTime() > now.getTime()
      if (!waiting) throw refuse('Only a waiting invitation can be withdrawn.', 400)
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
    const stamped: Record<string, unknown>[] = []
    for (const offer of offers) {
      const kind = typeof offer?.kind === 'string' ? kinds.get(offer.kind) : undefined
      if (!kind) throw refuse('That kind of offer isn’t one this site makes.', 400)
      const target = offer.target as { relationTo?: unknown; value?: unknown } | null | undefined
      if (kind.relationTo?.length) {
        if (!target || typeof target.relationTo !== 'string' || !kind.relationTo.includes(target.relationTo)) throw refuse(`An offer of “${kind.label}” needs a target from ${kind.relationTo.join(', ')}.`, 400)
        const found = await req.payload.findByID({ collection: target.relationTo as never, id: target.value as never, depth: 0, overrideAccess: true, req }).catch(() => null)
        if (!found) throw refuse('The target of an offer wasn’t found.', 400)
        stamped.push({ kind: kind.value, label: kind.label, target: { relationTo: target.relationTo, value: target.value } })
      } else {
        stamped.push({ kind: kind.value, label: kind.label })
      }
    }
    const waiting = await req.payload.count({
      collection: r.slug as never,
      where: { and: [{ email: { equals: email } }, { status: { equals: 'pending' } }, { expires: { greater_than: now.toISOString() } }] },
      overrideAccess: true,
      req,
    })
    if (waiting.totalDocs > 0) throw refuse('A waiting invitation already exists for this address. Withdraw it first, or wait for it to be answered or to expire.', 409)

    const senderId = idOf(sender)
    if (senderId !== null && !(await allowTry(req, r, 'send', String(senderId)))) {
      await emit(req, r, { type: 'limitHit', invitation: null, limit: 'send', reason: 'limit' })
      throw refuse('Too many invitations sent just now. Try again later.', 429)
    }

    const token = newToken()
    const ctx = req.context as Record<string, unknown>
    const map = (ctx[TOKENS] as Map<string, string> | undefined) ?? new Map<string, string>()
    map.set(email, token)
    ctx[TOKENS] = map

    return {
      ...input,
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
    }
  }

  const afterChange: CollectionAfterChangeHook = async ({ doc, previousDoc, operation, req }) => {
    const db = req.payload.db
    if (operation === 'create') {
      const ctx = req.context as Record<string, unknown>
      const map = ctx[TOKENS] as Map<string, string> | undefined
      const token = map?.get(String(doc.email))
      map?.delete(String(doc.email))
      await emit(req, r, { type: 'created', invitation: doc.id })
      if (!token) return doc
      const base = typeof o.linkUrl === 'function' ? o.linkUrl(token) : `${o.linkUrl}${o.linkUrl.includes('?') ? '&' : '?'}token=${encodeURIComponent(token)}`
      const history = [...((doc.history as { at: string; what: string }[]) ?? [])]
      let sent = true
      try {
        await o.send({ req, invitation: toInvitation(doc), url: base })
        history.push({ at: new Date().toISOString(), what: 'sent' })
        await emit(req, r, { type: 'sent', invitation: doc.id })
      } catch {
        sent = false
        history.push({ at: new Date().toISOString(), what: 'sending failed' })
        await emit(req, r, { type: 'sendFailed', invitation: doc.id, reason: 'send-threw' })
      }
      await db.updateOne({ collection: r.slug as never, id: doc.id, data: { history }, req })
      void sent
      return { ...doc, history }
    }
    if (operation === 'update' && previousDoc?.status === 'pending' && doc.status === 'withdrawn') {
      // The hashes are cleared as part of the withdrawal, so the link stops working at once.
      const history = [...((doc.history as { at: string; what: string }[]) ?? []), { at: new Date().toISOString(), what: 'withdrawn' }]
      await db.updateOne({ collection: r.slug as never, id: doc.id, data: { tokenHash: null, history }, req })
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
        return exactlyTrue(() => o.canInvite!({ req, data: (data ?? {}) as Record<string, unknown> }))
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
        // Staff, or someone who could have sent this very invitation.
        if (await manages(req as never, doc)) return true
        return o.canInvite ? exactlyTrue(() => o.canInvite!({ req, data: doc as unknown as Record<string, unknown> })) : false
      },
      delete: async ({ req, id }) => {
        if (!o.canDelete || isReadOnly(req, r) || !req.user || id === undefined || id === null) return false
        const doc = await loadOne(req as never, r, id)
        return doc !== null && exactlyTrue(() => o.canDelete!({ req, doc }))
      },
    },
    hooks: { beforeOperation: [beforeOperation], beforeChange: [beforeChange], afterChange: [afterChange], afterRead: [afterRead] },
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
          { name: 'status', type: 'select', options: ['accepted', 'declined', 'refused'] },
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
      { name: 'expiresAt', type: 'date', required: true },
    ],
  }
}
