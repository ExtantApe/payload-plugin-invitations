import { createLocalReq } from 'payload'
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'

import { answerOffer, lookupOffer } from '../src/index.js'
import { startSite, type Site, type U } from './harness.js'

let h: Site
let ann: U
let cam: U

beforeAll(async () => {
  h = await startSite({ limits: { link: { max: 3, seconds: 3600 }, send: { max: 2, seconds: 3600 } } })
  ann = await h.make('ann@example.com', { staff: true })
  cam = await h.make('cam@example.com', { staff: true })
})
afterAll(async () => {
  await h.stop()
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
    const allowed = tries.filter((t) => t.status !== 429).length
    // Two tries at the same moment can only make the limit stricter, never looser.
    expect(allowed).toBeLessThanOrEqual(3)
  })

  it('stores no address in the clear', async () => {
    await open('x', '203.0.113.99')
    const rows = (await h.raw('invitations-limits')).join()
    expect(rows).toContain('"key"')
    expect(rows).not.toContain('203.0.113.99')
  })

  it('shares one bucket when there is no address at all, which only tightens the limit', async () => {
    for (let i = 0; i < 3; i++) await lookupOffer(await req(), 'nope')
    expect(await lookupOffer(await req(), 'nope')).toMatchObject({ ok: false, status: 429 })
  })

  it('lets the window pass', async () => {
    const quick = await startSite({ limits: { link: { max: 1, seconds: 1 } } })
    const asks = () => quick.call('/invitations/offer', { body: { token: 'x' }, headers: { 'x-forwarded-for': '203.0.113.5' } })
    expect((await asks()).status).toBe(404)
    expect((await asks()).status).toBe(429)
    await new Promise((resolve) => setTimeout(resolve, 1200))
    expect((await asks()).status).toBe(404)
    await quick.stop()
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

  it('does not spend a try on an invitation that was refused for another reason', async () => {
    for (let i = 0; i < 5; i++) await h.refused(h.invite(ann, { email: 'ann@example.com' }))
    await h.invite(ann, { email: 'a1@example.com' })
    await h.invite(ann, { email: 'a2@example.com' })
  })
})

describe('every limit fails closed', () => {
  it('refuses when the counter can’t be read', async () => {
    const original = h.payload.count
    h.payload.count = ((args: { collection: string }) => (args.collection === 'invitations-limits' ? Promise.reject(new Error('db down')) : original.call(h.payload, args as never))) as never
    try {
      expect((await open('anything')).status).toBe(429)
      expect((await h.refused(h.invite(ann, { email: 'q@example.com' })))?.status).toBe(429)
    } finally {
      h.payload.count = original
    }
    expect(h.sent).toHaveLength(0)
  })

  it('refuses when the counter can’t be written', async () => {
    const original = h.payload.create
    h.payload.create = ((args: { collection: string }) => (args.collection === 'invitations-limits' ? Promise.reject(new Error('db down')) : original.call(h.payload, args as never))) as never
    try {
      expect((await open('anything')).status).toBe(429)
    } finally {
      h.payload.create = original
    }
  })

  it('refuses on a nonsense rule', async () => {
    const bad = await startSite({ limits: { link: { max: Number.NaN } } })
    expect((await bad.call('/invitations/offer', { body: { token: 'x' } })).status).toBe(429)
    await bad.stop()
    const negative = await startSite({ limits: { link: { seconds: -5 } } })
    expect((await negative.call('/invitations/offer', { body: { token: 'x' } })).status).toBe(429)
    await negative.stop()
  })
})

describe('the host’s own limiter', () => {
  it('is used when given, stores no counters and lets only an exact true through', async () => {
    const asked: [string, string][] = []
    let verdict: unknown = true
    const own = await startSite({
      limits: {
        allow: (name, key) => {
          asked.push([name, key])
          return verdict as boolean
        },
        addressOf: () => 'host-says-this',
      },
    })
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
    await own.stop()
  })

  it('can read the address its own way, and a throwing reader falls back to the shared bucket', async () => {
    const odd = await startSite({
      limits: {
        link: { max: 1 },
        addressOf: () => {
          throw new Error('no address')
        },
      },
    })
    expect((await odd.call('/invitations/offer', { body: { token: 'x' }, headers: { 'x-forwarded-for': '1.1.1.1' } })).status).toBe(404)
    expect((await odd.call('/invitations/offer', { body: { token: 'x' }, headers: { 'x-forwarded-for': '2.2.2.2' } })).status).toBe(429)
    await odd.stop()
  })
})
