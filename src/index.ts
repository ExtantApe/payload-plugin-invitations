import type { Config, Plugin, PayloadRequest } from 'payload'

import { answerInvitation, lookupInvitation, type InviteResult, type OfferAnswer } from './answer.js'
import { invitationsCollection, limitsCollection } from './collection.js'
import type { InvitationsOptions, Resolved } from './types.js'

export * from './types.js'
export type { InviteResult, OfferAnswer } from './answer.js'

const KEY = 'invitations'

const resolvedOf = (req: PayloadRequest): Resolved => {
  const r = (req.payload.config.custom as Record<string, unknown> | undefined)?.[KEY] as Resolved | undefined
  if (!r) throw new Error('payload-plugin-invitations isn’t installed in this config')
  return r
}

/** Looks at a link without spending it. For the host's own server code; the same function sits behind `POST <slug>/offer`. */
export const lookupOffer = (req: PayloadRequest, token: unknown) => lookupInvitation(req, resolvedOf(req), token)

/** Answers a link: `accept` lists the offers taken by position, and an empty list declines them all. The same function sits behind `POST <slug>/answer`. */
export const answerOffer = (req: PayloadRequest, input: { token?: unknown; accept?: unknown }): Promise<InviteResult<{ answers: OfferAnswer[] }>> =>
  answerInvitation(req, resolvedOf(req), input)

/**
 * Invitations for Payload. One collection, `invitations` (the slug is an option), and two public endpoints on it:
 * `POST /offer` shows what is offered and `POST /answer` takes the person's choices. The plugin never grants a role,
 * a membership or a seat: it calls the host's `grant` for each accepted offer.
 */
export const invitations =
  (options: InvitationsOptions): Plugin =>
  (config: Config): Config => {
    const slug = options.slug ?? 'invitations'
    if (!Array.isArray(options.offers) || options.offers.length === 0) throw new Error('payload-plugin-invitations: pass `offers`, the kinds of thing an invitation can offer')
    const values = options.offers.map((k) => k?.value)
    if (values.some((v) => typeof v !== 'string' || v === '') || new Set(values).size !== values.length) throw new Error('payload-plugin-invitations: every offer needs its own non-empty `value`')
    if (typeof options.grant !== 'function') throw new Error('payload-plugin-invitations: pass `grant`, the function that gives an accepted offer to the account')
    if (typeof options.send !== 'function') throw new Error('payload-plugin-invitations: pass `send`, the function that emails the link')
    if (typeof options.linkUrl !== 'string' && typeof options.linkUrl !== 'function') throw new Error('payload-plugin-invitations: pass `linkUrl`, the page where the person opens the invitation')
    const days = options.linkDays ?? 7
    if (typeof days !== 'number' || !Number.isFinite(days) || days <= 0) throw new Error('payload-plugin-invitations: `linkDays` must be a number above zero')
    const resolved: Resolved = {
      slug,
      limitsSlug: `${slug}-limits`,
      usersSlug: options.usersSlug ?? (config.admin?.user as string | undefined) ?? 'users',
      options,
      linkSeconds: Math.round(days * 86400),
      builtInLimits: typeof options.limits?.allow !== 'function',
    }
    const before = config.onInit
    return {
      ...config,
      custom: { ...config.custom, [KEY]: resolved },
      onInit: async (payload) => {
        await before?.(payload)
        if (!resolved.builtInLimits) return
        // The counter's rows fall away on their own. The limit counts only live rows, so this index is housekeeping and a
        // database without it still limits correctly.
        const model = (payload.db as unknown as { collections?: Record<string, { collection?: { createIndex?: (k: object, o: object) => Promise<unknown> } }> }).collections?.[resolved.limitsSlug]
        await model?.collection?.createIndex?.({ expiresAt: 1 }, { expireAfterSeconds: 0, name: 'expiresAt_ttl' }).catch(() => undefined)
      },
      collections: [...(config.collections ?? []), invitationsCollection(resolved), ...(resolved.builtInLimits ? [limitsCollection(resolved)] : [])],
    }
  }
