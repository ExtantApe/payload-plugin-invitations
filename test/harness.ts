import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { mongooseAdapter } from '@payloadcms/db-mongodb'
import { MongoMemoryReplSet } from 'mongodb-memory-server'
import { buildConfig, createLocalReq, getPayload, handleEndpoints, type Payload, type PayloadRequest, type Plugin } from 'payload'

import { invitations, type InvitationEvent, type InvitationsOptions } from '../src/index.js'

/**
 * A made-up site: users (staff may invite and manage), teams (an offer can be a place on a team) and the plugin, with
 * host rules that tests can swap through `rules`. Everything lives in a throwaway MongoDB replica set that `stop` shuts down.
 * The database's folder is one this harness made and recorded, and `stop` removes that folder and no other.
 */
export const PW = 'correct-horse-battery'
let sites = 0

export type U = { id: string | number; email?: string }
/** One call to `send`: the address, the link, its token, the code when codes are on, and the keys of the invitation `send` was given. */
export type Sent = { to: string; url: string; token: string; code?: string; keys: string[] }

export type Site = Awaited<ReturnType<typeof startSite>>

/** Starts a site, runs the test's work on it and stops it, whether the work passed or threw. */
export async function withSite<T>(over: Partial<InvitationsOptions>, run: (site: Site) => Promise<T>, host: Host = {}): Promise<T> {
  const site = await startSite(over, host)
  try {
    return await run(site)
  } finally {
    await site.stop()
  }
}

/** How the made-up host is set up around the plugin: a database with transactions turned off, more plugins on the same database, or a users collection that verifies email. */
export type Host = { transactions?: false; plugins?: Plugin[]; verify?: true }

export async function startSite(over: Partial<InvitationsOptions> = {}, host: Host = {}) {
  const folder = await mkdtemp(join(tmpdir(), 'invitations-test-'))
  let mongo: MongoMemoryReplSet | undefined
  let payload: Payload | undefined
  // The adapter is kept from the moment it is made, so a site that refuses to start still closes its connection.
  let adapter: { destroy?: () => Promise<void> } | undefined
  let stopped = false
  /** Closes the connection, stops the database and removes the one folder recorded above. Each step runs even if the one before failed. */
  const stop = async () => {
    if (stopped) return
    stopped = true
    try {
      await (payload?.db ?? adapter)?.destroy?.()
    } finally {
      try {
        await mongo?.stop({ doCleanup: true, force: true })
      } finally {
        await rm(folder, { recursive: true, force: true })
      }
    }
  }
  const sent: Sent[] = []
  const events: Omit<InvitationEvent, 'req'>[] = []
  const grants: { kind: string; user: string; invitation: string }[] = []
  const rules: {
    canInvite?: (a: { req: PayloadRequest; data: Record<string, unknown>; operation: 'create' | 'withdraw' | 'reissue' }) => unknown
    canManage?: (a: { req: PayloadRequest; doc: unknown }) => unknown
    send?: (a: { to: string }) => void
    grant?: (a: { kind: string }) => void
    canAccept?: (a: { offers: { kind: string }[]; user?: unknown; invitation?: Record<string, unknown> }) => unknown
    onEvent?: (event: InvitationEvent) => void | Promise<void>
    readOnly?: boolean
  } = {}
  const key = `site-${++sites}`
  try {
    mongo = await MongoMemoryReplSet.create({ replSet: { count: 1, storageEngine: 'wiredTiger' }, instanceOpts: [{ dbPath: folder }] })
    const db = mongooseAdapter({ url: mongo.getUri('invitations'), ensureIndexes: true, ...(host.transactions === false ? { transactionOptions: false as const } : {}) })
    const config = await buildConfig({
      secret: 'test-secret-not-for-production',
      telemetry: false,
      typescript: { autoGenerate: false },
      db: { ...db, init: (args) => (adapter = db.init(args)) as never },
      collections: [
        { slug: 'users', auth: host.verify ? { verify: true } : true, fields: [{ name: 'staff', type: 'checkbox' }, { name: 'nick', type: 'text' }] },
        {
          slug: 'teams',
          // Staff read every team. Anyone else signed in reads the ones that aren't hidden.
          access: { read: ({ req }) => ((req.user as { staff?: boolean } | null)?.staff === true ? true : req.user ? { hidden: { not_equals: true } } : false) },
          fields: [{ name: 'name', type: 'text' }, { name: 'hidden', type: 'checkbox' }],
        },
      ],
      plugins: [
        invitations({
          offers: [
            { value: 'member', label: 'Member of the club' },
            { value: 'captain', label: 'Captain of a team', relationTo: ['teams'] },
          ],
          canInvite: ({ req, data, operation }) => (rules.canInvite ? rules.canInvite({ req, data, operation }) : (req.user as { staff?: boolean } | null)?.staff === true) as boolean,
          canManage: ({ req, doc }) => (rules.canManage ? rules.canManage({ req, doc }) : (req.user as { staff?: boolean } | null)?.staff === true) as boolean,
          canAccept: ({ offers, user, invitation }) => (rules.canAccept ? rules.canAccept({ offers, user, invitation }) : true),
          canDelete: ({ req }) => (req.user as { staff?: boolean } | null)?.staff === true && deleteOn.value,
          linkUrl: 'https://club.example/invite',
          send: (args) => {
            const { invitation, url } = args
            rules.send?.({ to: invitation.email })
            const code = (args as { code?: string }).code
            sent.push({ to: invitation.email, url, token: new URL(url).searchParams.get('token') ?? '', ...(code === undefined ? {} : { code }), keys: Object.keys(invitation) })
          },
          grant: ({ invitation, offer, user }) => {
            rules.grant?.({ kind: offer.kind })
            grants.push({ kind: offer.kind, user: String(user.id), invitation: String(invitation.id) })
          },
          onEvent: (event) => {
            const { req: _req, ...rest } = event
            events.push(rest)
            return rules.onEvent?.(event)
          },
          senderLabel: (u) => (u.nick as string | undefined) ?? undefined,
          isReadOnly: () => rules.readOnly === true,
          ...over,
          // Tests that aren't about addresses all come from one made-up address. A test that is passes `proxies` or `addressOf`.
          limits: over.limits?.proxies !== undefined || over.limits?.addressOf ? over.limits : { ...over.limits, addressOf: () => '198.51.100.200' },
        }),
        ...(host.plugins ?? []),
      ],
    })
    payload = await getPayload({ config, key })
  } catch (error) {
    await stop().catch(() => undefined)
    throw error
  }
  const deleteOn = { value: false }
  const p = payload
  const as = (user: U) => ({ ...user, collection: 'users' }) as never
  const make = (email: string, extra: Record<string, unknown> = {}) => p.create({ collection: 'users', data: { email, password: PW, ...extra } as never, disableVerificationEmail: true }) as unknown as Promise<U>
  const refused = async (run: Promise<unknown>) => {
    try {
      await run
      return null
    } catch (e) {
      return e as Error & { status?: number }
    }
  }
  const invite = (user: U | null, data: Record<string, unknown>, extra: Record<string, unknown> = {}) =>
    p.create({
      collection: 'invitations' as never,
      data: { email: 'new@example.com', offers: [{ kind: 'member' }], ...data } as never,
      user: user ? as(user) : undefined,
      overrideAccess: false,
      ...extra,
    }) as unknown as Promise<Record<string, any>>
  const stored = async (id: unknown) => {
    const model = (p.db as unknown as { collections: Record<string, { findById: (i: unknown) => { lean: () => Promise<Record<string, any> | null> } }> }).collections.invitations!
    return model.findById(id).lean()
  }
  /** Every raw document in a collection, straight from the database, as text. */
  const raw = async (slug: string) => {
    const model = (p.db as unknown as { collections: Record<string, { find: (f: object) => { lean: () => Promise<unknown[]> } }> }).collections[slug]!
    return (await model.find({}).lean()).map((d) => JSON.stringify(d))
  }
  const wipe = async () => {
    const collections = (p.db as unknown as { collections: Record<string, { deleteMany: (f: object) => Promise<unknown> }> }).collections
    for (const c of ['invitations', 'invitations-limits']) await collections[c]?.deleteMany({})
    sent.length = 0
    events.length = 0
    grants.length = 0
    for (const k of Object.keys(rules)) delete (rules as Record<string, unknown>)[k]
    deleteOn.value = false
  }
  const login = async (email: string) => (await p.login({ collection: 'users', data: { email, password: PW } })).token as string
  const call = async (path: string, init: { method?: string; token?: string; body?: unknown; headers?: Record<string, string> } = {}) => {
    const res = await handleEndpoints({
      config: p.config,
      payloadInstanceCacheKey: key,
      request: new Request(`http://localhost/api${path}`, {
        method: init.method ?? 'POST',
        headers: { 'content-type': 'application/json', ...(init.token ? { Authorization: `JWT ${init.token}` } : {}), ...(init.headers ?? {}) },
        body: init.body === undefined ? undefined : JSON.stringify(init.body),
      }),
    })
    const text = await res.text()
    return { status: res.status, text, json: (() => { try { return JSON.parse(text) as Record<string, any> } catch { return {} as Record<string, any> } })() }
  }
  const gqlReq = async (user?: U) => {
    const req = await createLocalReq({ user: user ? as(user) : undefined }, p)
    req.payloadAPI = 'GraphQL'
    return req
  }
  return {
    payload: p,
    sent,
    events,
    grants,
    rules,
    deleteOn,
    as,
    make,
    refused,
    invite,
    stored,
    raw,
    wipe,
    login,
    call,
    gqlReq,
    folder,
    stop,
  }
}
