import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'

import { answerOffer, invitations, lookupOffer } from '../src/index.js'
import { startSite, withSite, type Site, type U } from './harness.js'

const WAITING = 'A waiting invitation already exists for this address'
const history = async (h: Site, id: unknown, collection = 'invitations') => {
  const model = (h.payload.db as unknown as { collections: Record<string, { findById: (i: unknown) => { lean: () => Promise<{ history: { what: string }[] } | null> } }> }).collections[collection]!
  return ((await model.findById(id).lean())?.history ?? []).map((x) => x.what)
}

describe('a database without transactions', () => {
  it('refuses to start, and says how to turn transactions on or accept sending without them', async () => {
    const error = await startSite({}, { transactions: false }).then(
      () => null,
      (e: Error) => e,
    )
    expect(error).toBeInstanceOf(Error)
    expect(error!.message).toMatch(/this database has no transactions/)
    expect(error!.message).toMatch(/replica set/)
    expect(error!.message).toMatch(/`allowNoTransactions: true`/)
  })

  it('takes only true or false for `allowNoTransactions`', () => {
    const base = { offers: [{ value: 'member', label: 'Member' }], grant: () => undefined, send: () => undefined, linkUrl: 'https://x.example/i', limits: { proxies: 1 } }
    const build = (value: unknown) => () => invitations({ ...base, allowNoTransactions: value } as never)({ collections: [] } as never)
    for (const bad of ['yes', 1, 0, null, {}, () => true]) expect(build(bad)).toThrow(/`allowNoTransactions` must be true or false/)
    for (const good of [true, false, undefined]) expect(build(good)).not.toThrow()
  })

  describe('with `allowNoTransactions: true`', () => {
    let h: Site
    let ann: U
    let token: string
    beforeAll(async () => {
      h = await startSite({ allowNoTransactions: true }, { transactions: false })
      ann = await h.make('ann@example.com', { staff: true })
      token = await h.login('ann@example.com')
    })
    afterAll(async () => {
      await h?.stop()
    })
    beforeEach(() => h.wipe())
    const waiting = () => ((h.payload.config.custom as Record<string, any>).invitations.invitations.afterCommit.waiting as Map<string, unknown>).size

    it('starts, and the database really has no transactions', async () => {
      expect(await (h.payload.db as unknown as { beginTransaction: () => Promise<unknown> }).beginTransaction()).toBeNull()
    })

    it('sends exactly one email for a send through the Local API, and records it', async () => {
      const made = await h.invite(ann, { email: 'dan@example.com' })
      expect(made.status).toBe('pending')
      expect(h.sent.map((s) => s.to)).toEqual(['dan@example.com'])
      expect(h.events.map((e) => e.type)).toEqual(['created', 'sent'])
      expect(await history(h, made.id)).toEqual(['created', 'sent'])
      expect(waiting()).toBe(0)
      // The emailed link is the live one.
      expect(await (await import('../src/index.js')).lookupOffer(await h.gqlReq(), h.sent[0]!.token)).toMatchObject({ ok: true })
    })

    it('sends exactly one email for a send over REST, and records it', async () => {
      const res = await h.call('/invitations', { token, body: { email: 'eve@example.com', offers: [{ kind: 'member' }] } })
      expect(res.status).toBe(201)
      expect(h.sent.map((s) => s.to)).toEqual(['eve@example.com'])
      expect(h.events.map((e) => e.type)).toEqual(['created', 'sent'])
      expect(await history(h, res.json.doc.id)).toEqual(['created', 'sent'])
      expect(waiting()).toBe(0)
    })

    it('keeps the invitation waiting when send throws, and records the failure, over the Local API and REST', async () => {
      h.rules.send = () => {
        throw new Error('mail server down')
      }
      const made = await h.invite(ann, { email: 'dan@example.com' })
      const res = await h.call('/invitations', { token, body: { email: 'eve@example.com', offers: [{ kind: 'member' }] } })
      expect(res.status).toBe(201)
      for (const id of [made.id, res.json.doc.id]) {
        expect((await h.stored(id))!.status).toBe('pending')
        expect(await history(h, id)).toEqual(['created', 'sending failed'])
      }
      expect(h.sent).toHaveLength(0)
      expect(h.events.map((e) => e.type)).toEqual(['created', 'sendFailed', 'created', 'sendFailed'])
      expect(h.events.filter((e) => e.type === 'sendFailed').map((e) => e.reason)).toEqual(['send-threw', 'send-threw'])
      expect(JSON.stringify(h.events)).not.toMatch(/mail server down/)
    })

    it('ends same-moment sends to one address with one invitation and one email, four rounds', async () => {
      for (let round = 0; round < 4; round++) {
        const email = `race${round}@example.com`
        const tries = await Promise.all(
          Array.from({ length: 8 }, async (_, i) => {
            if (i % 2 === 0) {
              const e = await h.refused(h.invite(ann, { email }))
              return e === null ? { status: 201, text: '' } : { status: e.status ?? 500, text: e.message }
            }
            const res = await h.call('/invitations', { body: { email, offers: [{ kind: 'member' }] }, token })
            return { status: res.status, text: res.text }
          }),
        )
        expect(tries.filter((t) => t.status === 201)).toHaveLength(1)
        for (const loser of tries.filter((t) => t.status !== 201)) {
          expect(loser.status).toBe(409)
          expect(loser.text).toContain(WAITING)
        }
        const rows = (await h.payload.find({ collection: 'invitations' as never, where: { email: { equals: email } }, overrideAccess: true, pagination: false })).docs
        expect(rows).toHaveLength(1)
        expect(h.sent.filter((s) => s.to === email)).toHaveLength(1)
      }
    })
  })
})

describe('a plugin that is turned off', () => {
  it('starts on a database without transactions, asks it for none, and still refuses every send', async () => {
    await withSite(
      { enabled: false },
      async (off) => {
        const db = off.payload.db as unknown as { beginTransaction: () => Promise<unknown> }
        expect(await db.beginTransaction()).toBeNull()
        const staff = await off.make('off@example.com', { staff: true })
        const local = await off.refused(off.invite(staff, {}))
        expect(local?.status).toBe(403)
        const server = await off.refused(off.invite(null, {}, { overrideAccess: true }))
        expect(server?.status).toBe(403)
        expect(server?.message).toMatch(/turned off/)
        const rest = await off.call('/invitations', { token: await off.login('off@example.com'), body: { email: 'new@example.com', offers: [{ kind: 'member' }] } })
        expect(rest.status).toBe(403)
        expect(await off.raw('invitations')).toHaveLength(0)
        expect(off.sent).toHaveLength(0)
        expect(off.events).toHaveLength(0)
      },
      { transactions: false },
    )
  })

  it.each([
    ['turned off', false, 0],
    ['turned on', true, 1],
  ] as const)('opens a transaction at startup only when it is turned on: %s', async (_name, enabled, expected) => {
    // A database that has transactions. The host's startup code counts every one opened while the plugin's own runs.
    let begun = 0
    let counting = false
    await withSite(
      { enabled },
      async () => {
        expect(begun).toBe(expected)
      },
      {
        plugins: [
          (config) => ({
            ...config,
            onInit: async (payload) => {
              const db = payload.db as unknown as { beginTransaction: (...a: unknown[]) => Promise<unknown> }
              const begin = db.beginTransaction.bind(db)
              db.beginTransaction = (...a: unknown[]) => {
                if (counting) begun++
                return begin(...a)
              }
              counting = true
              try {
                await config.onInit?.(payload)
              } finally {
                counting = false
              }
            },
          }),
        ],
      },
    )
  })
})

describe('a send or a withdrawal whose request has no transaction', () => {
  const REASON = /This write has no database transaction, so it was refused and nothing was changed/
  type Out = { status: number | undefined; text: string }
  /** Makes the database answer null for every new transaction, as one that stopped giving them after startup would, and puts the real answer back. */
  const givingNone = async <T>(site: Site, run: () => Promise<T>): Promise<T> => {
    const db = site.payload.db as unknown as { beginTransaction: (...a: unknown[]) => Promise<unknown> }
    const begin = db.beginTransaction
    let asked = 0
    db.beginTransaction = async () => {
      asked++
      return null
    }
    try {
      const out = await run()
      // The write really did ask for a transaction and got none.
      expect(asked).toBeGreaterThan(0)
      return out
    } finally {
      db.beginTransaction = begin
    }
  }
  const local = async (site: Site, run: Promise<unknown>): Promise<Out> => {
    const e = await site.refused(run)
    return e === null ? { status: 200, text: '' } : { status: e.status, text: e.message }
  }
  const rest = async (site: Site, path: string, init: Parameters<Site['call']>[1]): Promise<Out> => {
    const res = await site.call(path, init)
    return { status: res.status, text: res.text }
  }
  const body = (email: string) => ({ email, offers: [{ kind: 'member' }] })
  const patch = (site: Site, staff: U, id: unknown, extra: Record<string, unknown> = {}) =>
    site.payload.update({ collection: 'invitations' as never, id: id as never, data: { status: 'withdrawn' } as never, user: site.as(staff), overrideAccess: false, ...extra })

  const sends: [string, (site: Site, staff: U, token: string, email: string) => Promise<Out>][] = [
    ['through the Local API with `disableTransaction: true`', (site, staff, _token, email) => local(site, site.invite(staff, { email }, { disableTransaction: true }))],
    ['through the Local API while the database gives no transaction', (site, staff, _token, email) => givingNone(site, () => local(site, site.invite(staff, { email })))],
    ['over REST while the database gives no transaction', (site, _staff, token, email) => givingNone(site, () => rest(site, '/invitations', { token, body: body(email) }))],
  ]
  const withdrawals: [string, (site: Site, staff: U, token: string, id: unknown) => Promise<Out>][] = [
    ['through the Local API with `disableTransaction: true`', (site, staff, _token, id) => local(site, patch(site, staff, id, { disableTransaction: true }))],
    ['through the Local API while the database gives no transaction', (site, staff, _token, id) => givingNone(site, () => local(site, patch(site, staff, id)))],
    ['over REST while the database gives no transaction', (site, _staff, token, id) => givingNone(site, () => rest(site, `/invitations/${String(id)}`, { method: 'PATCH', token, body: { status: 'withdrawn' } }))],
  ]

  describe('on a site that has not passed `allowNoTransactions`', () => {
    let h: Site
    let ann: U
    let token: string
    beforeAll(async () => {
      h = await startSite()
      ann = await h.make('ann@example.com', { staff: true })
      token = await h.login('ann@example.com')
    })
    afterAll(async () => {
      await h?.stop()
    })
    beforeEach(() => h.wipe())

    it.each(sends)('refuses a send %s, with nothing written, nothing counted and no email', async (_name, send) => {
      const out = await send(h, ann, token, 'dan@example.com')
      expect(out.status).toBe(500)
      expect(out.text).toMatch(REASON)
      expect(out.text).toMatch(/`allowNoTransactions: true`/)
      expect(out.text).not.toMatch(/dan@example/)
      expect(await h.raw('invitations')).toHaveLength(0)
      expect(await h.raw('invitations-limits')).toHaveLength(0)
      expect(h.sent).toHaveLength(0)
      expect(h.events).toHaveLength(0)
      // The address is free: the same send goes through with a transaction, and one email follows.
      expect((await h.invite(ann, { email: 'dan@example.com' })).status).toBe('pending')
      expect(h.sent.map((s) => s.to)).toEqual(['dan@example.com'])
    })

    it.each(withdrawals)('refuses a withdrawal %s, with the record as it was and no email', async (_name, withdraw) => {
      const made = await h.invite(ann, { email: 'dan@example.com' })
      const link = h.sent[0]!.token
      const before = JSON.stringify(await h.stored(made.id))
      h.sent.length = 0
      h.events.length = 0
      const out = await withdraw(h, ann, token, made.id)
      expect(out.status).toBe(500)
      expect(out.text).toMatch(REASON)
      expect(out.text).not.toMatch(/dan@example/)
      expect(JSON.stringify(await h.stored(made.id))).toBe(before)
      expect(h.sent).toHaveLength(0)
      expect(h.events).toHaveLength(0)
      // The link still works, and the same withdrawal goes through with a transaction.
      expect(await lookupOffer(await h.gqlReq(), link)).toMatchObject({ ok: true })
      await patch(h, ann, made.id)
      expect((await h.stored(made.id))!.status).toBe('withdrawn')
    })
  })

  describe('on a site that has passed `allowNoTransactions: true`', () => {
    let h: Site
    let ann: U
    let token: string
    beforeAll(async () => {
      // The database here has transactions. The option is what lets a write through without one.
      h = await startSite({ allowNoTransactions: true })
      ann = await h.make('ann@example.com', { staff: true })
      token = await h.login('ann@example.com')
    })
    afterAll(async () => {
      await h?.stop()
    })
    beforeEach(() => h.wipe())
    const waiting = () => ((h.payload.config.custom as Record<string, any>).invitations.invitations.afterCommit.waiting as Map<string, unknown>).size

    it.each(sends)('allows a send %s, with exactly one email', async (_name, send) => {
      const out = await send(h, ann, token, 'dan@example.com')
      expect(out.status === 200 || out.status === 201).toBe(true)
      const rows = (await h.payload.find({ collection: 'invitations' as never, overrideAccess: true, pagination: false })).docs as unknown as { id: string; status: string }[]
      expect(rows.map((r) => r.status)).toEqual(['pending'])
      expect(h.sent.map((s) => s.to)).toEqual(['dan@example.com'])
      expect(h.events.map((e) => e.type)).toEqual(['created', 'sent'])
      expect(await history(h, rows[0]!.id)).toEqual(['created', 'sent'])
      expect(waiting()).toBe(0)
      expect(await lookupOffer(await h.gqlReq(), h.sent[0]!.token)).toMatchObject({ ok: true })
    })

    it.each(withdrawals)('allows a withdrawal %s, and the one email is the send’s', async (_name, withdraw) => {
      const made = await h.invite(ann, { email: 'dan@example.com' })
      const link = h.sent[0]!.token
      const out = await withdraw(h, ann, token, made.id)
      expect(out.status).toBe(200)
      const row = (await h.stored(made.id))!
      expect(row.status).toBe('withdrawn')
      expect(row.tokenHash ?? null).toBeNull()
      expect(await history(h, made.id)).toEqual(['created', 'sent', 'withdrawn'])
      expect(h.sent.map((s) => s.to)).toEqual(['dan@example.com'])
      expect(h.events.map((e) => e.type)).toEqual(['created', 'sent', 'withdrawn'])
      expect(await lookupOffer(await h.gqlReq(), link)).toMatchObject({ ok: false, status: 404, error: 'invalid' })
    })
  })
})

describe('two plugin instances on one database', () => {
  const GUESTS = 'guest-invitations'
  const guestSent: string[] = []
  const guestTokens = new Map<string, string>()
  const guestGrants: string[] = []
  let h: Site
  let ann: U
  let token: string
  beforeAll(async () => {
    h = await startSite(
      {},
      {
        plugins: [
          invitations({
            slug: GUESTS,
            offers: [{ value: 'guest', label: 'Guest for a day' }],
            canInvite: ({ req }) => (req.user as { staff?: boolean } | null)?.staff === true,
            linkUrl: 'https://club.example/guest',
            send: ({ invitation, url }) => {
              guestSent.push(invitation.email)
              guestTokens.set(invitation.email, new URL(url).searchParams.get('token') ?? '')
            },
            grant: ({ offer }) => {
              guestGrants.push(offer.kind)
            },
            limits: { addressOf: () => '198.51.100.201' },
          }),
        ],
      },
    )
    ann = await h.make('ann@example.com', { staff: true })
    token = await h.login('ann@example.com')
  })
  afterAll(async () => {
    await h?.stop()
  })
  const clear = async () => {
    await h.wipe()
    const collections = (h.payload.db as unknown as { collections: Record<string, { deleteMany: (f: object) => Promise<unknown> }> }).collections
    for (const c of [GUESTS, `${GUESTS}-limits`]) await collections[c]!.deleteMany({})
    guestSent.length = 0
    guestTokens.clear()
    guestGrants.length = 0
  }
  beforeEach(clear)

  describe('the exported helpers', () => {
    const INVALID = { ok: false, status: 404, error: 'invalid' }
    const stored = async (collection: string, id: unknown) => {
      const model = (h.payload.db as unknown as { collections: Record<string, { findById: (i: unknown) => { lean: () => Promise<unknown> } }> }).collections[collection]!
      return JSON.stringify(await model.findById(id).lean())
    }
    const counted = async () => (await h.raw('invitations-limits')).length + (await h.raw(`${GUESTS}-limits`)).length
    /** One waiting invitation to the same made-up person in each copy's collection, with the link each copy emailed. */
    const both = async () => {
      const first = await h.invite(ann, { email: 'dan@example.com' })
      const second = await h.invite(ann, { email: 'dan@example.com', offers: [{ kind: 'guest' }] }, { collection: GUESTS })
      const links = { first: h.sent[0]!.token, second: guestTokens.get('dan@example.com')! }
      expect(links.first).not.toBe('')
      expect(links.second).not.toBe('')
      expect(links.second).not.toBe(links.first)
      const rows = async () => [await stored('invitations', first.id), await stored(GUESTS, second.id)]
      return { first, second, links, rows }
    }
    beforeAll(async () => {
      await h.make('dan@example.com')
    })

    it('look a link up only in the collection the caller names', async () => {
      const { links } = await both()
      expect(await lookupOffer(await h.gqlReq(), links.first, 'invitations')).toMatchObject({ ok: true, offer: { offers: [{ kind: 'member' }] } })
      expect(await lookupOffer(await h.gqlReq(), links.second, GUESTS)).toMatchObject({ ok: true, offer: { offers: [{ kind: 'guest' }] } })
      // Each copy's link is a dead link in the other copy's collection.
      expect(await lookupOffer(await h.gqlReq(), links.second, 'invitations')).toEqual(expect.objectContaining(INVALID))
      expect(await lookupOffer(await h.gqlReq(), links.first, GUESTS)).toEqual(expect.objectContaining(INVALID))
    })

    it('answer a link only in the collection the caller names, and leave the other copy’s record as it was', async () => {
      const { first, second, links, rows } = await both()
      const before = await rows()
      // A link answered against the other copy is a dead link, and neither record changes.
      expect(await answerOffer(await h.gqlReq(), { token: links.second, accept: [0] }, 'invitations')).toEqual(expect.objectContaining(INVALID))
      expect(await answerOffer(await h.gqlReq(), { token: links.first, accept: [0] }, GUESTS)).toEqual(expect.objectContaining(INVALID))
      expect(await rows()).toEqual(before)
      expect(h.grants).toHaveLength(0)
      expect(guestGrants).toHaveLength(0)
      // The second copy's link, answered in the second copy: its record is answered and the first copy's is untouched.
      expect(await answerOffer(await h.gqlReq(), { token: links.second, accept: [0] }, GUESTS)).toEqual({ ok: true, answers: [{ index: 0, kind: 'guest', status: 'accepted' }] })
      expect(guestGrants).toEqual(['guest'])
      expect(h.grants).toHaveLength(0)
      expect(h.events.filter((e) => e.type === 'answered')).toHaveLength(0)
      expect((await rows())[0]).toBe(before[0])
      expect(JSON.parse((await rows())[1]!).status).toBe('answered')
      // And the first copy's link, answered in the first copy.
      expect(await answerOffer(await h.gqlReq(), { token: links.first, accept: [0] }, 'invitations')).toEqual({ ok: true, answers: [{ index: 0, kind: 'member', status: 'accepted' }] })
      expect(h.grants.map((g) => g.invitation)).toEqual([String(first.id)])
      expect(guestGrants).toEqual(['guest'])
      void second
    })

    it('refuse a call that names no collection, say which ones there are, and change nothing', async () => {
      const { links, rows } = await both()
      const before = await rows()
      const tries = await counted()
      const eventsBefore = h.events.length
      const calls: (() => Promise<unknown>)[] = [
        async () => lookupOffer(await h.gqlReq(), links.first),
        async () => lookupOffer(await h.gqlReq(), links.second),
        async () => answerOffer(await h.gqlReq(), { token: links.first, accept: [0] }),
        async () => answerOffer(await h.gqlReq(), { token: links.second, accept: [0] }),
      ]
      for (const call of calls) {
        const error = await h.refused(call())
        // A plain error for the host's own code. It is not a result, so it can't be taken for an answer.
        expect(error).toBeInstanceOf(Error)
        expect(error!.status).toBeUndefined()
        expect(error!.message).toMatch(/this site has 2 invitation collections \(invitations, guest-invitations\), so say which one you mean/)
        expect(error!.message).toMatch(/Pass its slug as the last argument/)
        expect(error!.message).not.toContain(links.first)
        expect(error!.message).not.toContain(links.second)
      }
      expect(await rows()).toEqual(before)
      expect(await counted()).toBe(tries)
      expect(h.events).toHaveLength(eventsBefore)
      expect(h.grants).toHaveLength(0)
      expect(guestGrants).toHaveLength(0)
      // Both links are still live.
      expect(await lookupOffer(await h.gqlReq(), links.first, 'invitations')).toMatchObject({ ok: true })
      expect(await lookupOffer(await h.gqlReq(), links.second, GUESTS)).toMatchObject({ ok: true })
    })

    it('refuse a slug that is no invitation collection, and change nothing', async () => {
      const { links, rows } = await both()
      const before = await rows()
      const tries = await counted()
      for (const slug of ['users', `${GUESTS}-limits`, 'constructor', '']) {
        for (const call of [async () => lookupOffer(await h.gqlReq(), links.first, slug), async () => answerOffer(await h.gqlReq(), { token: links.first, accept: [0] }, slug)]) {
          const error = await h.refused(call())
          expect(error).toBeInstanceOf(Error)
          expect(error!.status).toBeUndefined()
          expect(error!.message).toMatch(/no invitation collection on this site has the slug that was passed\. The site has invitations, guest-invitations/)
          expect(error!.message).not.toContain(links.first)
        }
      }
      expect(await rows()).toEqual(before)
      expect(await counted()).toBe(tries)
      expect(h.grants).toHaveLength(0)
    })
  })

  it.each([
    ['the first instance', 'invitations', 'member'],
    ['the second instance', GUESTS, 'guest'],
  ] as const)('gives every loser of a same-moment send a 409 with the reason on %s, over the Local API and REST, six rounds', async (_name, collection, kind) => {
    for (let round = 0; round < 6; round++) {
      await clear()
      const email = `both-${round}@example.com`
      const tries = await Promise.all(
        Array.from({ length: 10 }, async (_, i) => {
          if (i % 2 === 0) {
            const e = await h.refused(h.invite(ann, { email, offers: [{ kind }] }, { collection }))
            return e === null ? { status: 201, text: '' } : { status: e.status ?? 500, text: e.message }
          }
          const res = await h.call(`/${collection}`, { body: { email, offers: [{ kind }] }, token })
          return { status: res.status, text: res.text }
        }),
      )
      expect(tries.filter((t) => t.status === 201)).toHaveLength(1)
      const losers = tries.filter((t) => t.status !== 201)
      expect(losers).toHaveLength(9)
      for (const loser of losers) {
        expect(loser.status).toBe(409)
        expect(loser.text).toContain(WAITING)
        expect(loser.text).not.toMatch(/Please retry|WriteConflict|Something went wrong/)
      }
      const rows = (await h.payload.find({ collection: collection as never, where: { email: { equals: email } }, overrideAccess: true, pagination: false })).docs
      expect(rows).toHaveLength(1)
      expect((collection === GUESTS ? guestSent : h.sent.map((s) => s.to)).filter((to) => to === email)).toHaveLength(1)
    }
  })

  it('keeps the two collections apart: one sender may invite one address through each', async () => {
    const first = await h.invite(ann, { email: 'dan@example.com' })
    const second = await h.invite(ann, { email: 'dan@example.com', offers: [{ kind: 'guest' }] }, { collection: GUESTS })
    expect(first.status).toBe('pending')
    expect(second.status).toBe('pending')
    expect(h.sent.map((s) => s.to)).toEqual(['dan@example.com'])
    expect(guestSent).toEqual(['dan@example.com'])
    expect(await history(h, second.id, GUESTS)).toEqual(['created', 'sent'])
  })

  describe('a failed insert', () => {
    /** Makes the next inserts into a collection fail in the database with a made-up error, and puts the real insert back after. */
    const failing = async (collection: string, error: Error, run: () => Promise<void>) => {
      const model = (h.payload.db as unknown as { collections: Record<string, { create?: unknown }> }).collections[collection]!
      model.create = async () => {
        throw error
      }
      try {
        await run()
      } finally {
        delete model.create
      }
    }
    // What MongoDB answers a write that arrives while the replica set changes its primary. It carries the retry label and isn't a lost write.
    const notPrimary = () => Object.assign(new Error('not primary'), { code: 10107, codeName: 'NotWritablePrimary', errorLabels: ['TransientTransactionError'], hasErrorLabel: (l: string) => l === 'TransientTransactionError' })
    const lostWrite = () => Object.assign(new Error('WriteConflict'), { code: 112, codeName: 'WriteConflict', errorLabels: ['TransientTransactionError'] })

    it.each([
      ['the first instance', 'invitations', 'member'],
      ['the second instance', GUESTS, 'guest'],
    ] as const)('that only carries the retry label is not called a waiting invitation on %s, and nothing is saved or sent', async (_name, collection, kind) => {
      await failing(collection, notPrimary(), async () => {
        const local = await h.refused(h.invite(ann, { email: 'dan@example.com', offers: [{ kind }] }, { collection }))
        expect(local).not.toBeNull()
        expect(local!.status).not.toBe(409)
        expect(local!.message).not.toContain(WAITING)
        expect((local as { code?: number }).code).toBe(10107)
        const rest = await h.call(`/${collection}`, { body: { email: 'eve@example.com', offers: [{ kind }] }, token })
        expect(rest.status).toBe(500)
        expect(rest.text).not.toContain(WAITING)
      })
      expect(await h.raw(collection)).toHaveLength(0)
      expect(h.sent).toHaveLength(0)
      expect(guestSent).toHaveLength(0)
      expect(h.events.filter((e) => e.type === 'created' || e.type === 'sent')).toHaveLength(0)
      // The address is free: the same send goes through once the database takes writes again.
      expect((await h.invite(ann, { email: 'dan@example.com', offers: [{ kind }] }, { collection })).status).toBe('pending')
    })

    it.each([
      ['the first instance', 'invitations', 'member'],
      ['the second instance', GUESTS, 'guest'],
    ] as const)('that is a lost write reads as the 409 on %s', async (_name, collection, kind) => {
      await failing(collection, lostWrite(), async () => {
        const local = await h.refused(h.invite(ann, { email: 'dan@example.com', offers: [{ kind }] }, { collection }))
        expect(local!.status).toBe(409)
        expect(local!.message).toContain(WAITING)
        const rest = await h.call(`/${collection}`, { body: { email: 'eve@example.com', offers: [{ kind }] }, token })
        expect(rest.status).toBe(409)
        expect(rest.text).toContain(WAITING)
      })
      expect(await h.raw(collection)).toHaveLength(0)
    })
  })
})
