import { createLocalReq } from 'payload'
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'

import { answerOffer, lookupOffer } from '../src/index.js'
import { limiterSeam } from '../src/support.js'
import { startSite, withSite, type Site, type U } from './harness.js'

let h: Site
let ann: U
let cam: U

beforeAll(async () => {
  h = await startSite({ limits: { proxies: 1, link: { max: 3, seconds: 3600 }, send: { max: 2, seconds: 3600 } } })
  ann = await h.make('ann@example.com', { staff: true })
  cam = await h.make('cam@example.com', { staff: true })
})
afterAll(async () => {
  await h?.stop()
})
beforeEach(() => h.wipe())

const req = async (ip?: string) => {
  const r = await createLocalReq({}, h.payload)
  if (ip) r.headers = new Headers({ 'x-forwarded-for': ip })
  return r
}
const open = (token: string, ip = '203.0.113.9') => h.call('/invitations/offer', { body: { token }, headers: { 'x-forwarded-for': ip } })

describe('looking up and answering a link', () => {
  it('refuses past the count, even for a live link, and counts each address on its own', async () => {
    await h.invite(ann, { email: 'dan@example.com' })
    const token = h.sent[0]!.token
    expect((await open(token)).status).toBe(200)
    expect((await open('wrong')).status).toBe(404)
    expect((await open(token)).status).toBe(200)
    const over = await open(token)
    expect(over.status).toBe(429)
    expect(over.json.error).toBe('rate-limited')
    expect((await h.call('/invitations/answer', { body: { token, accept: [] }, headers: { 'x-forwarded-for': '203.0.113.9' } })).status).toBe(429)
    expect((await h.stored((await h.payload.find({ collection: 'invitations' as never, overrideAccess: true })).docs[0]!.id))!.status).toBe('pending')
    // Another address still gets in.
    expect((await open(token, '198.51.100.7')).status).toBe(200)
    // And the Local API is limited the same way.
    expect(await lookupOffer(await req('203.0.113.9'), token)).toMatchObject({ ok: false, status: 429 })
    expect(await answerOffer(await req('203.0.113.9'), { token, accept: [] })).toMatchObject({ ok: false, status: 429 })
    expect(h.events.filter((e) => e.type === 'limitHit').every((e) => e.limit === 'link' && !JSON.stringify(e).includes(token))).toBe(true)
    expect(h.events.some((e) => e.type === 'limitHit')).toBe(true)
  })

  it('lets only the allowed count through when tries arrive together', async () => {
    const tries = await Promise.all(Array.from({ length: 12 }, () => open('whatever', '192.0.2.44')))
    expect(tries.filter((t) => t.status !== 429)).toHaveLength(3)
  })

  it('stores no address in the clear', async () => {
    await open('x', '203.0.113.99')
    const rows = (await h.raw('invitations-limits')).join()
    expect(rows).toContain('"key"')
    expect(rows).not.toContain('203.0.113.99')
  })

  it('refuses a try with no address by itself, so it can’t use up anyone else’s tries', async () => {
    await h.invite(ann, { email: 'dan@example.com' })
    const token = h.sent[0]!.token
    for (let i = 0; i < 20; i++) expect(await lookupOffer(await req(), token)).toMatchObject({ ok: false, status: 429, error: 'rate-limited' })
    const bare = await h.call('/invitations/offer', { body: { token } })
    expect(bare.status).toBe(429)
    expect(bare.text).not.toMatch(/Join|dan@example/)
    expect(h.events.filter((e) => e.type === 'limitHit').every((e) => e.reason === 'no-address')).toBe(true)
    // Only the send above took a slot. The refused tries wrote nothing.
    expect(await h.raw('invitations-limits')).toHaveLength(1)
    // The invited person, coming through the proxy, still gets in.
    expect((await open(token)).status).toBe(200)
  })

  it('does not believe an address the caller wrote into x-forwarded-for', async () => {
    await h.invite(ann, { email: 'dan@example.com' })
    const token = h.sent[0]!.token
    // The proxy adds the real address at the end. Whatever the caller put in front is ignored, so rotating it buys nothing.
    const guess = (i: number) => h.call('/invitations/offer', { body: { token: `guess-${i}` }, headers: { 'x-forwarded-for': `10.9.8.${i}, 198.51.100.50` } })
    const statuses: number[] = []
    for (let i = 0; i < 20; i++) statuses.push((await guess(i)).status)
    expect(statuses.filter((s) => s === 404)).toHaveLength(3)
    expect(statuses.filter((s) => s === 429)).toHaveLength(17)
    // Writing the invited person's address in front spends none of their tries.
    for (let i = 0; i < 5; i++) await h.call('/invitations/offer', { body: { token: 'x' }, headers: { 'x-forwarded-for': '203.0.113.9, 198.51.100.50' } })
    expect((await open(token, '203.0.113.9')).status).toBe(200)
    // x-real-ip is never read.
    expect((await h.call('/invitations/offer', { body: { token }, headers: { 'x-real-ip': '203.0.113.77' } })).status).toBe(429)
  })

  it('reads the entry its outermost proxy wrote when there are two proxies, and refuses a shorter list', async () => {
    await withSite({ limits: { proxies: 2, link: { max: 1 } } }, async (two) => {
      const ask = (xff: string) => two.call('/invitations/offer', { body: { token: 'x' }, headers: { 'x-forwarded-for': xff } })
      expect((await ask('6.6.6.6, 203.0.113.9, 10.0.0.1')).status).toBe(404)
      expect((await ask('7.7.7.7, 203.0.113.9, 10.0.0.1')).status).toBe(429)
      expect((await ask('7.7.7.7, 203.0.113.10, 10.0.0.1')).status).toBe(404)
      expect((await ask('10.0.0.1')).status).toBe(429)
    })
  })

  it('lets exactly the limit through when tries overlap between the read and the write', async () => {
    const roomy = await startSite({ limits: { proxies: 1, link: { max: 10 }, send: { max: 3 } } })
    try {
      for (let round = 0; round < 3; round++) {
        // Hold all twelve after they have read the slots, then let them write at once.
        let arrived = 0
        let release!: () => void
        const gate = new Promise<void>((resolve) => (release = resolve))
        limiterSeam.afterRead = async () => {
          if (++arrived === 12) release()
          await gate
        }
        const tries = await Promise.all(Array.from({ length: 12 }, () => roomy.call('/invitations/offer', { body: { token: 'x' }, headers: { 'x-forwarded-for': `192.0.2.${round}` } })))
        limiterSeam.afterRead = undefined
        expect(arrived).toBe(12)
        expect(tries.filter((t) => t.status === 404)).toHaveLength(10)
        expect(tries.filter((t) => t.status === 429)).toHaveLength(2)
      }
      // Eight sends at once from one sender with a limit of three: three are saved.
      const staff = await roomy.make('s@example.com', { staff: true })
      let arrived = 0
      let release!: () => void
      const gate = new Promise<void>((resolve) => (release = resolve))
      limiterSeam.afterRead = async () => {
        if (++arrived === 8) release()
        await gate
      }
      const sends = await Promise.all(Array.from({ length: 8 }, (_, i) => roomy.refused(roomy.invite(staff, { email: `p${i}@example.com` }))))
      limiterSeam.afterRead = undefined
      expect(sends.filter((e) => e === null)).toHaveLength(3)
      expect(sends.filter((e) => e?.status === 429)).toHaveLength(5)
      expect(roomy.sent).toHaveLength(3)
      expect((await roomy.payload.count({ collection: 'invitations' as never, overrideAccess: true })).totalDocs).toBe(3)
    } finally {
      limiterSeam.afterRead = undefined
      await roomy.stop()
    }
  })

  it('keeps every slot unique in the database', async () => {
    const model = (h.payload.db as unknown as { collections: Record<string, { collection: { indexes: () => Promise<{ key: Record<string, number>; unique?: boolean }[]> } }> }).collections['invitations-limits']!
    expect((await model.collection.indexes()).some((i) => i.key.slot === 1 && i.unique === true)).toBe(true)
  })

  it('lets the window pass', async () => {
    await withSite({ limits: { proxies: 1, link: { max: 1, seconds: 1 } } }, async (quick) => {
      const asks = () => quick.call('/invitations/offer', { body: { token: 'x' }, headers: { 'x-forwarded-for': '203.0.113.5' } })
      expect((await asks()).status).toBe(404)
      expect((await asks()).status).toBe(429)
      await new Promise((resolve) => setTimeout(resolve, 1200))
      expect((await asks()).status).toBe(404)
    })
  })

  it('makes a TTL index so spent rows fall away', async () => {
    const model = (h.payload.db as unknown as { collections: Record<string, { collection: { indexes: () => Promise<{ name: string; expireAfterSeconds?: number }[]> } }> }).collections['invitations-limits']!
    const ttl = (await model.collection.indexes()).find((i) => i.name === 'expiresAt_ttl')
    expect(ttl?.expireAfterSeconds).toBe(0)
  })
})

describe('sending', () => {
  it('refuses a sender past the count and counts each sender on their own', async () => {
    await h.invite(ann, { email: 'a1@example.com' })
    await h.invite(ann, { email: 'a2@example.com' })
    const third = await h.refused(h.invite(ann, { email: 'a3@example.com' }))
    expect(third?.status).toBe(429)
    expect(h.sent).toHaveLength(2)
    expect((await h.payload.count({ collection: 'invitations' as never, overrideAccess: true })).totalDocs).toBe(2)
    await h.invite(cam, { email: 'a3@example.com' })
    expect(h.events.filter((e) => e.type === 'limitHit').map((e) => e.limit)).toEqual(['send'])
    // REST goes through the same limit.
    expect((await h.call('/invitations', { body: { email: 'r@example.com', offers: [{ kind: 'member' }] }, token: await h.login('ann@example.com') })).status).toBe(429)
  })

  it('spends a try on a duplicate, so the refusal can’t be used to test addresses for free', async () => {
    await h.invite(ann, { email: 'a1@example.com' })
    expect((await h.refused(h.invite(ann, { email: 'a1@example.com' })))?.status).toBe(409)
    expect((await h.refused(h.invite(ann, { email: 'a2@example.com' })))?.status).toBe(429)
    expect(h.sent).toHaveLength(1)
  })

  it('does not spend a try on an invitation whose shape was refused', async () => {
    for (let i = 0; i < 5; i++) await h.refused(h.invite(ann, { email: 'ann@example.com' }))
    await h.invite(ann, { email: 'a1@example.com' })
    await h.invite(ann, { email: 'a2@example.com' })
  })
})

describe('every limit fails closed', () => {
  it('refuses when the counter can’t be read', async () => {
    const original = h.payload.find
    h.payload.find = ((args: { collection: string }) => (args.collection === 'invitations-limits' ? Promise.reject(new Error('db down')) : original.call(h.payload, args as never))) as never
    try {
      expect((await open('anything')).status).toBe(429)
      expect((await h.refused(h.invite(ann, { email: 'q@example.com' })))?.status).toBe(429)
    } finally {
      h.payload.find = original
    }
    expect(h.sent).toHaveLength(0)
  })

  it('refuses when the counter can’t be written', async () => {
    const original = h.payload.db.create
    h.payload.db.create = ((args: { collection: string }) => (args.collection === 'invitations-limits' ? Promise.reject(new Error('db down')) : original.call(h.payload.db, args as never))) as never
    try {
      expect((await open('anything')).status).toBe(429)
      expect((await h.refused(h.invite(ann, { email: 'q@example.com' })))?.status).toBe(429)
    } finally {
      h.payload.db.create = original
    }
    expect(h.sent).toHaveLength(0)
  })

  it('refuses on a nonsense rule', async () => {
    await withSite({ limits: { proxies: 1, link: { max: Number.NaN } } }, async (bad) => {
      expect((await bad.call('/invitations/offer', { body: { token: 'x' }, headers: { 'x-forwarded-for': '203.0.113.5' } })).status).toBe(429)
    })
    await withSite({ limits: { proxies: 1, link: { seconds: -5 } } }, async (negative) => {
      expect((await negative.call('/invitations/offer', { body: { token: 'x' }, headers: { 'x-forwarded-for': '203.0.113.5' } })).status).toBe(429)
    })
  })
})

describe('the host’s own limiter', () => {
  it('is used when given, stores no counters and lets only an exact true through', async () => {
    const asked: [string, string][] = []
    let verdict: unknown = true
    await withSite({
      limits: {
        allow: (name, key) => {
          asked.push([name, key])
          return verdict as boolean
        },
        addressOf: () => 'host-says-this',
      },
    }, async (own) => {
      const staff = await own.make('s@example.com', { staff: true })
      await own.invite(staff, { email: 'dan@example.com' })
      expect(asked).toEqual([['send', String(staff.id)]])
      expect((await own.call('/invitations/offer', { body: { token: own.sent[0]!.token } })).status).toBe(200)
      expect(asked[1]).toEqual(['link', 'host-says-this'])
      expect(own.payload.collections['invitations-limits' as never]).toBeUndefined()
      for (const no of [false, 'true', 1, undefined, null]) {
        verdict = no
        expect((await own.call('/invitations/offer', { body: { token: own.sent[0]!.token } })).status).toBe(429)
        expect((await own.refused(own.invite(staff, { email: 'x@example.com' })))?.status).toBe(429)
      }
      verdict = Promise.reject(new Error('limiter down'))
      ;(verdict as Promise<unknown>).catch(() => undefined)
      expect((await own.call('/invitations/offer', { body: { token: own.sent[0]!.token } })).status).toBe(429)
    })
  })

  it('can read the address its own way, and a reader that throws or returns nothing refuses the try', async () => {
    let mode: 'header' | 'throw' | 'nothing' = 'header'
    await withSite({
      limits: {
        link: { max: 1 },
        addressOf: (r) => {
          if (mode === 'throw') throw new Error('no address')
          return mode === 'nothing' ? undefined : (r.headers.get('x-client') ?? undefined)
        },
      },
    }, async (odd) => {
      const ask = (client: string) => odd.call('/invitations/offer', { body: { token: 'x' }, headers: { 'x-client': client, 'x-forwarded-for': '9.9.9.9' } })
      expect((await ask('a')).status).toBe(404)
      expect((await ask('a')).status).toBe(429)
      expect((await ask('b')).status).toBe(404)
      mode = 'throw'
      expect((await ask('c')).status).toBe(429)
      mode = 'nothing'
      expect((await ask('d')).status).toBe(429)
      mode = 'header'
      expect((await ask('c')).status).toBe(404)
    })
  })
})
