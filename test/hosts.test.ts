import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'

import { invitations } from '../src/index.js'
import { startSite, type Site, type U } from './harness.js'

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
    const waiting = () => ((h.payload.config.custom as Record<string, any>).invitations.afterCommit.waiting as Map<string, unknown>).size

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

describe('two plugin instances on one database', () => {
  const GUESTS = 'guest-invitations'
  const guestSent: string[] = []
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
            send: ({ invitation }) => {
              guestSent.push(invitation.email)
            },
            grant: () => undefined,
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
  }
  beforeEach(clear)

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
