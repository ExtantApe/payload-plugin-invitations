import type { Config, Plugin, PayloadRequest } from 'payload'

import { answerInvitation, lookupInvitation, type InviteResult, type OfferAnswer } from './answer.js'
import { claimCodeInvitation, lookupCodeInvitation, reissueInvitationCode, type ReissueResult } from './codes.js'
import { invitationsCollection, limitsCollection } from './collection.js'
import { ALREADY_WAITING, isTaken, isTransactionId, isWriteConflict, refuse } from './support.js'
import type { InvitationsOptions, Resolved } from './types.js'

export * from './types.js'
export type { InviteResult, OfferAnswer } from './answer.js'
export type { ReissueResult } from './codes.js'

const KEY = 'invitations'

const INTERNAL = ['tokenHash', 'liveKey', 'codeHash', 'codeKey']

/** The optional options that take a function. Any other value for one of them stops the site from starting. */
const FUNCTION_OPTIONS = ['canInvite', 'canManage', 'canDelete', 'canAccept', 'onEvent', 'senderLabel', 'isReadOnly'] as const
const LIMIT_FUNCTION_OPTIONS = ['allow', 'addressOf'] as const
/** The kind of a wrong value, for a startup message. The value itself is never printed. */
const given = (value: unknown) => (value === null ? 'null' : Array.isArray(value) ? 'an array' : typeof value === 'object' ? 'an object' : `a ${typeof value}`)

/** Removes the internal fields from each GraphQL type Payload built for the collection. */
function dropInternalFields(types: Record<string, unknown> | undefined): void {
  type Lazy = { _fields?: unknown; ofType?: unknown }
  for (const entry of Object.values(types ?? {})) {
    let type = entry as Lazy | null
    while (type && typeof type === 'object' && type.ofType) type = type.ofType as Lazy
    if (!type || typeof type !== 'object' || type._fields === undefined) continue
    const built = type._fields
    type._fields = () => {
      const fields = { ...((typeof built === 'function' ? built() : built) as Record<string, unknown>) }
      for (const name of INTERNAL) delete fields[name]
      return fields
    }
  }
}

/**
 * Lets work wait for a transaction to commit. Payload has no hook for that, so the adapter's own commit and rollback are
 * wrapped: after a commit the waiting work for that transaction runs, and after a rollback or a failed commit it is dropped.
 */
function watchCommits(payload: { db: unknown }, r: Resolved): void {
  const db = payload.db as { commitTransaction?: (id: unknown) => Promise<void>; rollbackTransaction?: (id: unknown) => Promise<void> }
  if (r.afterCommit.watched || typeof db.commitTransaction !== 'function' || typeof db.rollbackTransaction !== 'function') return
  const commit = db.commitTransaction.bind(db)
  const rollback = db.rollbackTransaction.bind(db)
  const take = (id: unknown) => {
    const work = r.afterCommit.waiting.get(String(id)) ?? []
    r.afterCommit.waiting.delete(String(id))
    return work
  }
  db.commitTransaction = async (incoming) => {
    const id = await incoming
    try {
      await commit(id)
    } catch (error) {
      take(id)
      throw error
    }
    for (const run of take(id)) await run().catch(() => undefined)
  }
  db.rollbackTransaction = async (incoming) => {
    const id = await incoming
    take(id)
    await rollback(id)
  }
  r.afterCommit.watched = true
}

/**
 * Whether the database can open a transaction, found by opening one and rolling it back with nothing in it. A database
 * that answers with no transaction id, or that fails the try, counts as having none.
 */
async function hasTransactions(payload: { db: unknown }): Promise<boolean> {
  const db = payload.db as { beginTransaction?: () => Promise<unknown>; commitTransaction?: unknown; rollbackTransaction?: (id: unknown) => Promise<unknown> }
  if (typeof db.beginTransaction !== 'function' || typeof db.commitTransaction !== 'function' || typeof db.rollbackTransaction !== 'function') return false
  try {
    const id = await db.beginTransaction()
    if (!isTransactionId(id)) return false
    await db.rollbackTransaction(id)
    return true
  } catch {
    return false
  }
}

/** The invitation collections whose saves are watched, for each database. One plugin instance adds one slug. */
const guarded = new WeakMap<object, Set<string>>()

/**
 * Two sends from one sender to one address at the same moment end with one saved record. The loser's insert fails in the
 * database, either as a write conflict (MongoDB code 112) or on the unique `liveKey`. Both are turned into the refusal a
 * later duplicate reads, a 409 with the same reason, for the Local API and REST alike. Any other failure is passed on as
 * it came, including one that only carries MongoDB's retry label, such as a write during a change of primary. The
 * database's `create` is wrapped once, and each plugin instance on that database adds its own collection to the watch.
 */
function watchSends(payload: { db: unknown }, r: Resolved): void {
  const db = payload.db as { create?: (args: { collection?: unknown }) => Promise<unknown> }
  if (typeof db.create !== 'function') return
  const watched = guarded.get(db)
  if (watched) {
    watched.add(r.slug)
    return
  }
  const slugs = new Set([r.slug])
  const create = db.create.bind(db)
  db.create = async (args) => {
    try {
      return await create(args)
    } catch (error) {
      if (typeof args?.collection !== 'string' || !slugs.has(args.collection)) throw error
      const paths = ((error as { data?: { errors?: { path?: unknown }[] } }).data?.errors ?? []).map((e) => e.path)
      if (isWriteConflict(error) || (isTaken(error) && paths.includes('liveKey'))) throw refuse(ALREADY_WAITING, 409)
      throw error
    }
  }
  guarded.set(db, slugs)
}

/**
 * The copy of the plugin a call is for. Each copy is kept under its collection's slug. With one copy on the site a caller
 * may leave the slug out. With several, a call that names none is refused, because picking one for the caller would
 * look a link up in a collection they didn't mean.
 */
const resolvedOf = (req: PayloadRequest, collection?: string): Resolved => {
  const copies = (req.payload.config.custom as Record<string, unknown> | undefined)?.[KEY] as Record<string, Resolved> | undefined
  const slugs = Object.keys(copies ?? {})
  if (!copies || slugs.length === 0) throw new Error('payload-plugin-invitations isn’t installed in this config')
  if (collection === undefined) {
    if (slugs.length > 1)
      throw new Error(`payload-plugin-invitations: this site has ${slugs.length} invitation collections (${slugs.join(', ')}), so say which one you mean. Pass its slug as the last argument, for example \`lookupOffer(req, token, '${slugs[0]}')\``)
    return copies[slugs[0]!]!
  }
  const r = typeof collection === 'string' && Object.hasOwn(copies, collection) ? copies[collection] : undefined
  if (!r) throw new Error(`payload-plugin-invitations: no invitation collection on this site has the slug that was passed. The site has ${slugs.join(', ')}`)
  return r
}

/**
 * Looks at a link without spending it. For the host's own server code; the same function sits behind `POST <slug>/offer`.
 * `collection` is the slug of the invitation collection to look in. It can be left out on a site with one copy of the plugin.
 */
export const lookupOffer = async (req: PayloadRequest, token: unknown, collection?: string) => lookupInvitation(req, resolvedOf(req, collection), token)

/**
 * Answers a link: `accept` lists the offers taken by position, and an empty list declines them all. The same function sits
 * behind `POST <slug>/answer`. `collection` is the slug of the invitation collection the link belongs to. It can be left out
 * on a site with one copy of the plugin.
 */
export const answerOffer = async (req: PayloadRequest, input: { token?: unknown; accept?: unknown }, collection?: string): Promise<InviteResult<{ answers: OfferAnswer[] }>> =>
  answerInvitation(req, resolvedOf(req, collection), input)

/**
 * Looks at the invitation behind a code without spending it, for the page that asks the person whether this is them. The
 * same function sits behind `POST <slug>/code`. A right code spends no try. A wrong one does, and reads the one dead-code answer.
 */
export const lookupCode = async (req: PayloadRequest, code: unknown, collection?: string) => lookupCodeInvitation(req, resolvedOf(req, collection), code)

/**
 * Claims an invitation with its code: signed in, it answers for that account, with `accept` as for a link. Signed out,
 * `email` is checked with the code and the answer says to sign in. The same function sits behind `POST <slug>/claim`.
 */
export const claimCode = async (req: PayloadRequest, input: { code?: unknown; accept?: unknown; email?: unknown }, collection?: string): Promise<InviteResult<{ answers: OfferAnswer[] }>> =>
  claimCodeInvitation(req, resolvedOf(req, collection), input)

/**
 * Gives a waiting invitation a new code and link, for staff or the sender. The same function sits behind
 * `POST <slug>/reissue`. The code goes to `send` and is never returned.
 */
export const reissueCode = async (req: PayloadRequest, id: unknown, collection?: string): Promise<ReissueResult> => reissueInvitationCode(req, resolvedOf(req, collection), id)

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
    // Every option that takes a function is checked here. A value such as `canInvite: true` would otherwise start, and only
    // fail later, inside a request.
    const o = options as unknown as Record<string, unknown>
    if (options.limits !== undefined && (options.limits === null || typeof options.limits !== 'object')) throw new Error('payload-plugin-invitations: `limits` must be an object, or left out')
    const limits = (options.limits ?? {}) as Record<string, unknown>
    if (typeof o.grant !== 'function') throw new Error('payload-plugin-invitations: pass `grant`, the function that gives an accepted offer to the account')
    if (typeof o.send !== 'function') throw new Error('payload-plugin-invitations: pass `send`, the function that emails the link')
    for (const name of FUNCTION_OPTIONS) {
      if (o[name] !== undefined && typeof o[name] !== 'function') throw new Error(`payload-plugin-invitations: \`${name}\` must be a function, or left out. It was given ${given(o[name])}`)
    }
    for (const name of LIMIT_FUNCTION_OPTIONS) {
      if (limits[name] !== undefined && typeof limits[name] !== 'function') throw new Error(`payload-plugin-invitations: \`limits.${name}\` must be a function, or left out. It was given ${given(limits[name])}`)
    }
    if (typeof options.linkUrl !== 'string' && typeof options.linkUrl !== 'function') throw new Error('payload-plugin-invitations: pass `linkUrl`, the page where the person opens the invitation')
    const days = options.linkDays ?? 7
    if (typeof days !== 'number' || !Number.isFinite(days) || days <= 0) throw new Error('payload-plugin-invitations: `linkDays` must be a number above zero')
    const codes = (options as { codes?: unknown }).codes
    if (codes !== undefined && (codes === null || typeof codes !== 'object' || Array.isArray(codes))) throw new Error(`payload-plugin-invitations: \`codes\` must be an object, such as \`{}\` or \`{ lifetimeDays: 90 }\`, or left out. It was given ${given(codes)}`)
    // Strict: a mistyped key such as `lifetime` would otherwise leave codes with no end date without a word.
    if (codes !== undefined && Object.keys(codes as object).some((k) => k !== 'lifetimeDays')) throw new Error('payload-plugin-invitations: `codes` takes only `lifetimeDays`. Check the spelling of the other keys')
    const codeDays = (codes as { lifetimeDays?: unknown } | undefined)?.lifetimeDays
    if (codeDays !== undefined && codeDays !== null && (typeof codeDays !== 'number' || !Number.isFinite(codeDays) || codeDays <= 0))
      throw new Error('payload-plugin-invitations: `codes.lifetimeDays` must be a number above zero, or left out for codes with no end date')
    if (options.enabled !== undefined && typeof options.enabled !== 'boolean') throw new Error('payload-plugin-invitations: `enabled` must be true or false')
    if (options.allowNoTransactions !== undefined && typeof options.allowNoTransactions !== 'boolean') throw new Error('payload-plugin-invitations: `allowNoTransactions` must be true or false')
    const proxies = options.limits?.proxies
    if (proxies !== undefined && (typeof proxies !== 'number' || !Number.isInteger(proxies) || proxies < 0)) throw new Error('payload-plugin-invitations: `limits.proxies` must be a whole number, zero or more')
    if (typeof options.limits?.addressOf !== 'function' && !(typeof proxies === 'number' && proxies >= 1))
      throw new Error('payload-plugin-invitations: say where a caller’s network address comes from. Pass `limits.proxies`, the number of proxies you run in front of the site, or `limits.addressOf`')
    const resolved: Resolved = {
      slug,
      limitsSlug: `${slug}-limits`,
      usersSlug: options.usersSlug ?? (config.admin?.user as string | undefined) ?? 'users',
      options,
      linkSeconds: Math.round(days * 86400),
      codes: codes !== undefined,
      codeSeconds: typeof codeDays === 'number' ? Math.round(codeDays * 86400) : null,
      builtInLimits: typeof options.limits?.allow !== 'function',
      afterCommit: { watched: false, waiting: new Map() },
    }
    const before = config.onInit
    const graphQL = config.graphQL
    return {
      ...config,
      // Every copy of the plugin on the site is kept, each under its own slug.
      custom: { ...config.custom, [KEY]: { ...((config.custom as Record<string, unknown> | undefined)?.[KEY] as Record<string, Resolved> | undefined), [slug]: resolved } },
      graphQL: {
        ...graphQL,
        // Payload puts every field in the GraphQL types, hidden ones too. The two internal keys are taken out before the schema is built.
        queries: (lib, context) => {
          dropInternalFields((context as { collections?: Record<string, { graphQL?: Record<string, unknown> }> }).collections?.[slug]?.graphQL)
          return typeof graphQL?.queries === 'function' ? graphQL.queries(lib, context) : {}
        },
      },
      onInit: async (payload) => {
        await before?.(payload)
        // The email waits for the save's commit, so a rolled-back save sends nothing. A database without transactions can't
        // give that, and the site doesn't start on one unless the host has said it accepts the difference. A plugin that is
        // turned off sends nothing, so it asks nothing of the database.
        if (options.enabled !== false && options.allowNoTransactions !== true && !(await hasTransactions(payload)))
          throw new Error(
            'payload-plugin-invitations: this database has no transactions, and the plugin waits for a save to commit before it emails the link. Turn transactions on (MongoDB needs a replica set, and `transactionOptions` must not be false), or pass `allowNoTransactions: true` to have the email sent straight after the save',
          )
        watchCommits(payload, resolved)
        watchSends(payload, resolved)
        type Models = { collections?: Record<string, { collection?: { createIndex?: (k: object, o: object) => Promise<unknown> } }> }
        const models = (payload.db as unknown as Models).collections
        // On MongoDB the unique rules are made sure of here, because the adapter may still be building its indexes when the
        // first request arrives. One live invitation per sender and address, and one row per limiter slot, both rest on them.
        await models?.[resolved.slug]?.collection?.createIndex?.({ liveKey: 1 }, { unique: true, sparse: true }).catch(() => undefined)
        if (!resolved.builtInLimits) return
        await models?.[resolved.limitsSlug]?.collection?.createIndex?.({ slot: 1 }, { unique: true }).catch(() => undefined)
        // The counter's rows fall away on their own. The limiter clears a key's spent rows before it reads them, so this index
        // is housekeeping and a database without it still limits correctly.
        await models?.[resolved.limitsSlug]?.collection?.createIndex?.({ expiresAt: 1 }, { expireAfterSeconds: 0, name: 'expiresAt_ttl' }).catch(() => undefined)
      },
      collections: [...(config.collections ?? []), invitationsCollection(resolved), ...(resolved.builtInLimits ? [limitsCollection(resolved)] : [])],
    }
  }
