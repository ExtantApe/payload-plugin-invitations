import { configToSchema } from '@payloadcms/graphql'
import { graphql, printSchema } from 'graphql'
import { createLocalReq, initTransaction, killTransaction, type PayloadRequest, type Plugin } from 'payload'
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

import { CODE_SECRET_BITS, codeSeam, newCode, parseCode } from '../src/codes.js'
import { keyedHash } from '../src/crypto.js'
import { claimCode, invitations, lookupCode, reissueCode } from '../src/index.js'
import { startSite, withSite, type Site, type U } from './harness.js'

/**
 * Invitation codes (0.2.0, K931). The main site has codes on and roomy limits. The limits have a site of their own with
 * small counts, behind one made-up proxy.
 */
let h: Site
let ann: U // staff, sends most invitations
let ben: U // a member who may send when a test lets him
let cat: U // a member who claims codes
let dan: U // the person most invitations are for
let crowd: U[] = []

const ROOMY = { link: { max: 10_000 }, send: { max: 10_000 }, code: { max: 10_000 }, codeDaily: { max: 10_000 } }
const DEAD_CODE = 'This invitation code isn’t valid.'

beforeAll(async () => {
  h = await startSite({ codes: {}, limits: ROOMY })
  ann = await h.make('ann@example.com', { staff: true, nick: 'Ann' })
  ben = await h.make('ben@example.com', { nick: 'Ben' })
  cat = await h.make('cat@example.com')
  dan = await h.make('dan@example.com')
  crowd = []
  for (let i = 0; i < 16; i++) crowd.push(await h.make(`crowd${i}@example.com`))
})
afterAll(async () => {
  await h?.stop()
})
beforeEach(() => h.wipe())

const secret = () => (h.payload as unknown as { secret: string }).secret
const req = async (site: Site, user?: U, ip?: string) => {
  const r = await createLocalReq({ user: user ? site.as(user) : undefined }, site.payload)
  if (ip) r.headers = new Headers({ 'x-forwarded-for': ip })
  return r
}
const look = (site: Site, code: unknown, extra: { token?: string; ip?: string } = {}) =>
  site.call('/invitations/code', { body: { code }, token: extra.token, headers: extra.ip ? { 'x-forwarded-for': extra.ip } : {} })
const claim = (site: Site, body: Record<string, unknown>, extra: { token?: string; ip?: string } = {}) =>
  site.call('/invitations/claim', { body, token: extra.token, headers: extra.ip ? { 'x-forwarded-for': extra.ip } : {} })
const reissue = (site: Site, id: unknown, token?: string) => site.call('/invitations/reissue', { body: { id }, token })
/** The stored record as text, straight from the database, to compare before and after. */
const snapshot = async (site: Site, id: unknown) => JSON.stringify(await site.stored(id))
const two = (site: Site, by: U, email = 'dan@example.com') => site.invite(by, { email, name: 'Dan', note: 'Join us', offers: [{ kind: 'member' }] })

describe('making and sending a code', () => {
  it('gives send the code once, beside the link, and stores only two keyed hashes', async () => {
    const made = await two(h, ann)
    expect(h.sent).toHaveLength(1)
    const { code, url, token } = h.sent[0]!
    expect(url).toContain(`token=${token}`)
    expect(code).toMatch(/^([a-z2-7]{4}-){8}[a-z2-7]{4}$/)
    const letters = code!.replace(/-/g, '')
    const row = await h.stored(made.id)
    expect(row!.codeHash).toBe(keyedHash(secret(), 'code', letters))
    expect(row!.codeKey).toBe(keyedHash(secret(), 'code-key', letters.slice(0, 10)))
    expect(row!.codeHash).not.toBe(row!.codeKey)
    expect(row!.hasCode).toBe(true)
    expect(row!.codeExpires ?? null).toBeNull()
    const everything = [...(await h.raw('invitations')), ...(await h.raw('invitations-limits')), JSON.stringify(h.events)].join('\n')
    for (const plain of [code!, letters, letters.toUpperCase(), letters.slice(10)]) expect(everything).not.toContain(plain)
    // The host's functions never see a hash.
    expect(h.sent[0]!.keys).not.toEqual(expect.arrayContaining(['codeHash']))
    expect(h.sent[0]!.keys.filter((k) => /hash|key/i.test(k))).toEqual([])
  })

  it('returns no code and no code hash from any read: Local, REST and GraphQL, staff and overridden access alike', async () => {
    const made = await two(h, ann)
    const row = await h.stored(made.id)
    const { code } = h.sent[0]!
    const banned = new RegExp(`codeHash|codeKey|${row!.codeHash}|${row!.codeKey}|${code}`)
    const token = await h.login('ann@example.com')
    expect(JSON.stringify(await h.payload.find({ collection: 'invitations' as never, user: h.as(ann), overrideAccess: false }))).not.toMatch(banned)
    expect(JSON.stringify(await h.payload.findByID({ collection: 'invitations' as never, id: made.id, overrideAccess: true }))).not.toMatch(banned)
    expect((await h.call(`/invitations/${made.id}`, { method: 'GET', token })).text).not.toMatch(banned)
    expect((await h.call('/invitations?depth=0', { method: 'GET', token })).text).not.toMatch(banned)
    expect((await h.call(`/invitations/${made.id}?select[codeHash]=true&select[codeKey]=true`, { method: 'GET', token })).text).not.toMatch(/[0-9a-f]{64}/)
    const { schema } = configToSchema(h.payload.config)
    expect(printSchema(schema)).not.toMatch(/codeHash|codeKey/)
    const viaGql = await graphql({ schema, source: `query { Invitation(id: "${made.id}") { id codeHash } }`, contextValue: { req: await h.gqlReq(ann) } })
    expect(JSON.stringify(viaGql)).not.toMatch(new RegExp(`${row!.codeHash}`))
    // Filtering by a hash finds nothing for staff, so a read can't test guesses against it.
    const filtered = await h.payload
      .find({ collection: 'invitations' as never, where: { codeKey: { equals: row!.codeKey } }, user: h.as(ann), overrideAccess: false })
      .then((r) => r.docs.length)
      .catch(() => 0)
    expect(filtered).toBe(0)
  })

  it('never logs the code, on any path', async () => {
    const logger = h.payload.logger as unknown as Record<string, (...a: unknown[]) => unknown>
    const spies = ['info', 'warn', 'error', 'debug', 'trace', 'fatal'].filter((m) => typeof logger[m] === 'function').map((m) => vi.spyOn(logger, m))
    try {
      h.rules.onEvent = () => {
        throw new Error('audit is down')
      }
      const made = await two(h, ann)
      const first = h.sent[0]!.code!
      await look(h, first)
      await look(h, first.slice(0, -1) + (first.endsWith('a') ? 'b' : 'a'))
      h.rules.send = () => {
        throw new Error('mail is down')
      }
      await reissue(h, made.id, await h.login('ann@example.com'))
      delete h.rules.send
      await reissue(h, made.id, await h.login('ann@example.com'))
      const latest = h.sent.at(-1)!.code!
      await claim(h, { code: latest, accept: [0] }, { token: await h.login('cat@example.com') })
      const said = JSON.stringify(spies.flatMap((s) => s.mock.calls))
      for (const code of [first, latest]) {
        expect(said).not.toContain(code)
        expect(said).not.toContain(code.replace(/-/g, ''))
      }
      expect(spies.some((s) => s.mock.calls.length > 0)).toBe(true)
    } finally {
      for (const s of spies) s.mockRestore()
    }
  })

  it('makes codes with at least 128 random bits in the secret part, reads them as typed and never repeats', () => {
    expect(CODE_SECRET_BITS).toBeGreaterThanOrEqual(128)
    const seen = new Set<string>()
    for (let i = 0; i < 500; i++) {
      const { code, selector, secret: part } = newCode()
      expect(code.replace(/-/g, '')).toBe(selector + part)
      expect(part.length * 5).toBeGreaterThanOrEqual(CODE_SECRET_BITS)
      expect(parseCode(` ${code.toUpperCase().replace(/-/g, ' - ')} `)).toEqual({ selector, letters: selector + part })
      seen.add(code)
    }
    expect(seen.size).toBe(500)
    for (const bad of ['', 'abc', 42, null, undefined, {}, ['a'], 'a'.repeat(36).replace(/a$/, '1'), 'a'.repeat(37), 'x'.repeat(500)]) expect(parseCode(bad)).toBeNull()
  })

  it('gives send no code, and stores none, when codes are off', async () => {
    await withSite({ limits: ROOMY }, async (plain) => {
      const staff = await plain.make('staff@example.com', { staff: true })
      const made = await plain.invite(staff, { email: 'someone@example.com' })
      expect(plain.sent[0]!.code).toBeUndefined()
      const row = await plain.stored(made.id)
      expect(row!.codeHash ?? null).toBeNull()
      expect(row!.codeKey ?? null).toBeNull()
      expect((await plain.call('/invitations/code', { body: { code: 'aaaa' } })).status).toBe(404)
      expect(await lookupCode(await req(plain), 'aaaa')).toMatchObject({ ok: false, status: 404, error: 'invalid' })
      expect(await reissueCode(await req(plain, staff), made.id)).toMatchObject({ ok: false, status: 400, error: 'bad-request' })
      expect(plain.sent).toHaveLength(1)
    })
  })
})

describe('how long a code lasts', () => {
  it('lasts until used by default, after the link has run out', async () => {
    const made = await two(h, ann)
    const { code, token } = h.sent[0]!
    await h.payload.db.updateOne({ collection: 'invitations' as never, id: made.id, data: { expires: new Date(Date.now() - 1000).toISOString() } })
    expect((await h.call('/invitations/offer', { body: { token } })).status).toBe(404)
    const seen = await look(h, code)
    expect(seen.status).toBe(200)
    expect(seen.json.offer.expires).toBeNull()
    const staffRead = (await h.payload.findByID({ collection: 'invitations' as never, id: made.id, user: h.as(ann), overrideAccess: false })) as unknown as { status: string }
    expect(staffRead.status).toBe('pending')
    expect((await claim(h, { code, accept: [0] }, { token: await h.login('cat@example.com') })).status).toBe(200)
  })

  it('lets staff withdraw an invitation whose link ran out while its code still works', async () => {
    const made = await two(h, ann)
    await h.payload.db.updateOne({ collection: 'invitations' as never, id: made.id, data: { expires: new Date(Date.now() - 1000).toISOString() } })
    await h.payload.update({ collection: 'invitations' as never, id: made.id, data: { status: 'withdrawn' } as never, user: h.as(ann), overrideAccess: false })
    const row = await h.stored(made.id)
    expect(row!.status).toBe('withdrawn')
    expect(row!.codeHash ?? null).toBeNull()
    expect(row!.codeKey ?? null).toBeNull()
    expect((await look(h, h.sent[0]!.code)).status).toBe(404)
  })

  it('ends a code at codes.lifetimeDays when the host sets one, apart from the link', async () => {
    await withSite({ codes: { lifetimeDays: 30 }, limits: ROOMY }, async (s) => {
      const staff = await s.make('staff@example.com', { staff: true })
      const started = Date.now()
      const made = await s.invite(staff, { email: 'someone@example.com' })
      const row = await s.stored(made.id)
      expect(Math.abs(new Date(row!.codeExpires).getTime() - (started + 30 * 86_400_000))).toBeLessThan(60_000)
      expect(Math.abs(new Date(row!.expires).getTime() - (started + 7 * 86_400_000))).toBeLessThan(60_000)
      const { code, token } = s.sent[0]!
      expect((await look(s, code)).json.offer.expires).toBe(new Date(row!.codeExpires).toISOString())
      // The code runs out while the link still works.
      await s.payload.db.updateOne({ collection: 'invitations' as never, id: made.id, data: { codeExpires: new Date(Date.now() - 1000).toISOString() } })
      expect((await look(s, code)).status).toBe(404)
      expect((await s.call('/invitations/offer', { body: { token } })).status).toBe(200)
      // Both run out: the record reads expired.
      await s.payload.db.updateOne({ collection: 'invitations' as never, id: made.id, data: { expires: new Date(Date.now() - 1000).toISOString() } })
      expect(((await s.payload.findByID({ collection: 'invitations' as never, id: made.id, user: s.as(staff), overrideAccess: false })) as unknown as { status: string }).status).toBe('expired')
    })
  })

  it('refuses to start with a codes value it can’t read', () => {
    const base = { offers: [{ value: 'member', label: 'Member' }], grant: () => undefined, send: () => undefined, linkUrl: 'https://x.example/i', limits: { proxies: 1 } }
    const build = (value: unknown) => () => invitations({ ...base, codes: value } as never)({ collections: [] } as never)
    for (const bad of [true, 'yes', 1, null, [], () => ({})]) expect(build(bad)).toThrow(/`codes` must be an object/)
    for (const bad of [0, -1, Number.NaN, Number.POSITIVE_INFINITY, '30', true, {}]) expect(build({ lifetimeDays: bad })).toThrow(/`codes.lifetimeDays` must be a number above zero/)
    for (const bad of [{ lifetime: 30 }, { lifetimeDays: 30, maxUses: 2 }, { days: 90 }]) expect(build(bad)).toThrow(/`codes` takes only `lifetimeDays`/)
    for (const good of [undefined, {}, { lifetimeDays: 30 }, { lifetimeDays: 0.5 }, { lifetimeDays: null }]) expect(build(good)).not.toThrow()
  })
})

describe('claiming with a code', () => {
  it('binds the invitation to the signed-in account that claims it, in one write, and the link dies with it', async () => {
    const made = await h.invite(ann, { email: 'dan@example.com', offers: [{ kind: 'member' }, { kind: 'member' }] })
    const { code, token } = h.sent[0]!
    h.events.length = 0
    const res = await claim(h, { code: code!.toUpperCase().replace(/-/g, ' '), accept: [1] }, { token: await h.login('cat@example.com') })
    expect(res.status).toBe(200)
    expect(res.json.answers.map((a: { status: string }) => a.status)).toEqual(['declined', 'accepted'])
    expect(h.grants).toEqual([{ kind: 'member', user: String(cat.id), invitation: String(made.id) }])
    const row = await h.stored(made.id)
    expect(row!.status).toBe('answered')
    expect(String(row!.user)).toBe(String(cat.id))
    for (const k of ['codeHash', 'codeKey', 'tokenHash']) expect(row![k] ?? null).toBeNull()
    expect(row!.history.map((x: { what: string }) => x.what).slice(-3)).toEqual(['answered', 'offer declined: member', 'offer accepted: member'])
    expect(h.events.map((e) => e.type)).toEqual(['answered', 'offerDeclined', 'offerAccepted'])
    expect(h.events.every((e) => e.actor === cat.id)).toBe(true)
    expect(JSON.stringify(h.events)).not.toContain(code)
    expect((await h.call('/invitations/answer', { body: { token, accept: [0] } })).status).toBe(404)
    expect((await claim(h, { code, accept: [0] }, { token: await h.login('ben@example.com') })).status).toBe(404)
    expect(h.grants).toHaveLength(1)
  })

  it('kills the code when the link is answered first', async () => {
    await two(h, ann)
    const { code, token } = h.sent[0]!
    expect((await h.call('/invitations/answer', { body: { token, accept: [0] } })).status).toBe(200)
    expect((await look(h, code)).status).toBe(404)
    expect((await claim(h, { code, accept: [0] }, { token: await h.login('cat@example.com') })).status).toBe(404)
  })

  it('lets exactly one of sixteen claims at the same moment win', async () => {
    const made = await two(h, ann)
    const code = h.sent[0]!.code
    const tokens = await Promise.all(crowd.map((u) => h.login(String(u.email))))
    const results = await Promise.all(tokens.map((t) => claim(h, { code, accept: [0] }, { token: t })))
    expect(results.filter((r) => r.status === 200)).toHaveLength(1)
    const losers = results.filter((r) => r.status !== 200)
    expect(losers).toHaveLength(15)
    expect(new Set(losers.map((r) => `${r.status} ${r.text}`)).size).toBe(1)
    expect(losers[0]!.status).toBe(404)
    expect(h.grants).toHaveLength(1)
    expect(String((await h.stored(made.id))!.user)).toBe(h.grants[0]!.user)
  })

  it('loses to a reissue that lands between its read and its write, and the new code still works', async () => {
    const made = await two(h, ann)
    const old = h.sent[0]!.code
    let reached!: () => void
    const atSeam = new Promise<void>((resolve) => (reached = resolve))
    let release!: () => void
    const held = new Promise<void>((resolve) => (release = resolve))
    codeSeam.beforeWrite = async () => {
      reached()
      await held
    }
    try {
      const claiming = claimCode(await req(h, cat), { code: old, accept: [0] })
      await atSeam
      codeSeam.beforeWrite = undefined
      expect(await reissueCode(await req(h, ann), made.id)).toMatchObject({ ok: true })
      release()
      expect(await claiming).toMatchObject({ ok: false, status: 404, error: 'invalid' })
    } finally {
      codeSeam.beforeWrite = undefined
      release()
    }
    expect(h.grants).toHaveLength(0)
    expect((await h.stored(made.id))!.status).toBe('pending')
    expect((await claim(h, { code: h.sent[1]!.code, accept: [0] }, { token: await h.login('cat@example.com') })).status).toBe(200)
  })

  it('refuses the sender’s own claim with the one dead-code answer and changes nothing', async () => {
    const made = await two(h, ann)
    const before = await snapshot(h, made.id)
    const own = await claim(h, { code: h.sent[0]!.code, accept: [0] }, { token: await h.login('ann@example.com') })
    const wrong = await claim(h, { code: 'abcd-efgh', accept: [0] }, { token: await h.login('cat@example.com') })
    expect(own.status).toBe(404)
    expect(own.text).toBe(wrong.text)
    expect(await snapshot(h, made.id)).toBe(before)
    expect(h.grants).toHaveLength(0)
  })

  it('hands canAccept an invitation with no hash or key in it, the same object grant then gets', async () => {
    await two(h, ann)
    const seen: string[][] = []
    h.rules.canAccept = ({ invitation }) => {
      seen.push(Object.keys(invitation ?? {}))
      return true
    }
    expect((await claim(h, { code: h.sent[0]!.code, accept: [0] }, { token: await h.login('cat@example.com') })).status).toBe(200)
    expect(seen).toHaveLength(1)
    expect(seen[0]!).toContain('offers')
    expect(seen[0]!.filter((k) => /hash|key/i.test(k))).toEqual([])
  })

  it('declines everything with an empty list and grants nothing', async () => {
    const made = await two(h, ann)
    const res = await claim(h, { code: h.sent[0]!.code, accept: [] }, { token: await h.login('cat@example.com') })
    expect(res.json.answers.map((a: { status: string }) => a.status)).toEqual(['declined'])
    expect(h.grants).toHaveLength(0)
    expect((await h.stored(made.id))!.status).toBe('answered')
  })

  it('refuses a read-only session and an answer that names no offer from the list, and spends nothing', async () => {
    const made = await two(h, ann)
    const code = h.sent[0]!.code
    const before = await snapshot(h, made.id)
    h.rules.readOnly = true
    expect(await claimCode(await req(h, cat), { code, accept: [0] })).toMatchObject({ ok: false, status: 403, error: 'read-only' })
    h.rules.readOnly = false
    for (const accept of [[5], [0, 0], 'all', undefined, [-1]]) expect(await claimCode(await req(h, cat), { code, accept })).toMatchObject({ ok: false, status: 400, error: 'bad-request' })
    expect(await snapshot(h, made.id)).toBe(before)
  })
})

describe('one answer for every dead code', () => {
  it('reads the same for wrong, malformed, expired, spent, withdrawn, replaced and link tokens, for look-ups and claims', async () => {
    const catToken = await h.login('cat@example.com')
    const expired = await h.invite(ann, { email: 'exp@example.com' })
    await h.payload.db.updateOne({ collection: 'invitations' as never, id: expired.id, data: { expires: new Date(Date.now() - 2000).toISOString(), codeExpires: new Date(Date.now() - 1000).toISOString() } })
    const withdrawn = await h.invite(ann, { email: 'wd@example.com' })
    await h.payload.update({ collection: 'invitations' as never, id: withdrawn.id, data: { status: 'withdrawn' } as never, user: h.as(ann), overrideAccess: false })
    const spent = await h.invite(ann, { email: 'spent@example.com' })
    void spent
    expect((await claim(h, { code: h.sent[2]!.code, accept: [] }, { token: catToken })).status).toBe(200)
    const replaced = await h.invite(ann, { email: 'rep@example.com' })
    expect((await reissue(h, replaced.id, await h.login('ann@example.com'))).status).toBe(200)
    const live = h.sent[4]!.code!
    const nearMiss = live.slice(0, -1) + (live.endsWith('a') ? 'b' : 'a')
    const dead: unknown[] = ['nope', '', 'x'.repeat(500), 42, null, undefined, { $ne: '' }, ['a'], h.sent[0]!.code, h.sent[1]!.code, h.sent[2]!.code, h.sent[3]!.code, h.sent[4]!.token, nearMiss]
    const seen = new Set<string>()
    for (const code of dead) {
      const a = await look(h, code)
      const b = await claim(h, { code, accept: [0] }, { token: catToken })
      expect([a.status, b.status]).toEqual([404, 404])
      seen.add(a.text)
      seen.add(b.text)
      expect(await lookupCode(await req(h), code)).toMatchObject({ ok: false, status: 404, error: 'invalid', message: DEAD_CODE })
      expect(await claimCode(await req(h, cat), { code, accept: [0] })).toMatchObject({ ok: false, status: 404, error: 'invalid', message: DEAD_CODE })
    }
    expect(seen.size).toBe(1)
    expect(JSON.parse([...seen][0]!)).toEqual({ error: 'invalid', message: DEAD_CODE })
    expect(h.grants).toHaveLength(0)
    // The live code still works, and the link's own answer is as it was.
    expect((await look(h, live)).status).toBe(200)
    expect((await h.call('/invitations/offer', { body: { token: 'nope' } })).json).toEqual({ error: 'invalid', message: 'This invitation link isn’t valid.' })
  })
})

describe('a signed-out claim with an email', () => {
  it('asks for the address before anything is counted', async () => {
    await two(h, ann)
    const rows = (await h.raw('invitations-limits')).length
    for (const email of [undefined, '', 'not-an-address', 42]) {
      const res = await claim(h, { code: h.sent[0]!.code, accept: [0], ...(email === undefined ? {} : { email }) })
      expect(res.status).toBe(400)
      expect(res.json.error).toBe('bad-request')
    }
    expect((await h.raw('invitations-limits')).length).toBe(rows)
  })

  it('tells the person to sign in when code and address match, the same whether the address has an account, and writes nothing', async () => {
    const known = await two(h, ann, 'dan@example.com')
    const unknown = await two(h, ann, 'nobody-yet@example.com')
    const before = [await snapshot(h, known.id), await snapshot(h, unknown.id)]
    h.events.length = 0
    const a = await claim(h, { code: h.sent[0]!.code, accept: [0], email: ' DAN@example.com ' })
    const b = await claim(h, { code: h.sent[1]!.code, accept: [0], email: 'nobody-yet@example.com' })
    expect(a.status).toBe(401)
    expect(a.json.error).toBe('sign-in')
    expect(a.text).toBe(b.text)
    expect(a.text).not.toMatch(/dan@|nobody-yet|account for/)
    expect([await snapshot(h, known.id), await snapshot(h, unknown.id)]).toEqual(before)
    expect(h.grants).toHaveLength(0)
    expect(h.events).toEqual([])
    // Once signed in, the code binds to whoever signed in.
    expect((await claim(h, { code: h.sent[0]!.code, accept: [0] }, { token: await h.login('cat@example.com') })).status).toBe(200)
    expect(h.grants).toEqual([{ kind: 'member', user: String(cat.id), invitation: String(known.id) }])
  })

  it('gives a wrong address the one dead-code answer', async () => {
    const made = await two(h, ann)
    const before = await snapshot(h, made.id)
    const res = await claim(h, { code: h.sent[0]!.code, accept: [0], email: 'someone-else@example.com' })
    expect(res.status).toBe(404)
    expect(res.json).toEqual({ error: 'invalid', message: DEAD_CODE })
    expect(await snapshot(h, made.id)).toBe(before)
  })
})

describe('the look-up that spends nothing', () => {
  it('answers in the same shape as the link look-up', async () => {
    await two(h, ann)
    const byLink = await h.call('/invitations/offer', { body: { token: h.sent[0]!.token } })
    const byCode = await look(h, h.sent[0]!.code)
    expect(byCode.status).toBe(200)
    expect(Object.keys(byCode.json).sort()).toEqual(Object.keys(byLink.json).sort())
    expect(Object.keys(byCode.json.offer).sort()).toEqual(Object.keys(byLink.json.offer).sort())
    expect({ ...byCode.json.offer, expires: null }).toEqual({ ...byLink.json.offer, expires: null })
    expect(byCode.json.offer.from).toBe('Ann')
    expect(byCode.json.offer.name).toBe('Dan')
    expect(byCode.text).not.toMatch(/dan@example|codeHash|codeKey|invitedBy/)
  })
})

describe('tries and pauses', () => {
  let s: Site
  let staff: U
  let member: U
  beforeAll(async () => {
    s = await startSite({ codes: {}, limits: { proxies: 1, link: { max: 10_000 }, send: { max: 3 }, code: { max: 4 }, codeDaily: { max: 3 } } })
    staff = await s.make('staff@example.com', { staff: true })
    member = await s.make('member@example.com')
    void member
  })
  afterAll(async () => {
    await s?.stop()
  })
  beforeEach(() => s.wipe())
  const near = (code: string) => code.slice(0, -1) + (code.endsWith('a') ? 'b' : 'a')

  it('spends nothing on a right look-up, binds nothing and changes nothing', async () => {
    const made = await s.invite(staff, { email: 'dan@example.com' })
    const code = s.sent[0]!.code!
    const before = await snapshot(s, made.id)
    const rows = (await s.raw('invitations-limits')).length
    for (let i = 0; i < 12; i++) expect((await look(s, code, { ip: '203.0.113.5' })).status).toBe(200)
    expect((await s.raw('invitations-limits')).length).toBe(rows)
    expect(await snapshot(s, made.id)).toBe(before)
    expect(s.grants).toHaveLength(0)
  })

  it('counts wrong look-ups against the address, so look-ups can’t be used to guess', async () => {
    await s.invite(staff, { email: 'dan@example.com' })
    const code = s.sent[0]!.code!
    for (let i = 0; i < 4; i++) expect((await look(s, `wrong-${i}`, { ip: '203.0.113.6' })).status).toBe(404)
    const over = await look(s, code, { ip: '203.0.113.6' })
    expect(over.status).toBe(429)
    expect(over.json.error).toBe('rate-limited')
    expect((await look(s, code, { ip: '203.0.113.7' })).status).toBe(200)
  })

  it('pauses claims from one address past its count, and the invitation still waits', async () => {
    const made = await s.invite(staff, { email: 'dan@example.com' })
    const code = s.sent[0]!.code!
    const token = await s.login('member@example.com')
    for (let i = 0; i < 4; i++) expect((await claim(s, { code: `wrong-${i}`, accept: [0] }, { token, ip: '203.0.113.8' })).status).toBe(404)
    expect((await claim(s, { code, accept: [0] }, { token, ip: '203.0.113.8' })).status).toBe(429)
    expect((await s.stored(made.id))!.status).toBe('pending')
    expect((await claim(s, { code, accept: [0] }, { token, ip: '203.0.113.9' })).status).toBe(200)
  })

  it('pauses one code after its daily count of wrong tries from any address, without ending it, and other codes carry on', async () => {
    const made = await s.invite(staff, { email: 'dan@example.com' })
    await s.invite(staff, { email: 'eve@example.com' })
    const code = s.sent[0]!.code!
    const before = await snapshot(s, made.id)
    s.events.length = 0
    for (let i = 0; i < 3; i++) expect((await look(s, near(code), { ip: `198.51.100.${i + 1}` })).status).toBe(404)
    // Wrong tries now read the pause answer, for a look-up and a claim alike.
    const paused = await look(s, near(code), { ip: '198.51.100.50' })
    expect(paused.status).toBe(429)
    expect(paused.json.error).toBe('rate-limited')
    const pausedClaim = await claim(s, { code: near(code), accept: [0] }, { token: await s.login('member@example.com'), ip: '198.51.100.51' })
    expect(pausedClaim.status).toBe(429)
    expect(pausedClaim.text).toBe(paused.text)
    // A signed-out claim reads the pause answer even with the right code and address, so guessing addresses stays capped.
    const signedOut = await claim(s, { code, accept: [0], email: 'dan@example.com' }, { ip: '198.51.100.54' })
    expect(signedOut.status).toBe(429)
    expect(signedOut.text).toBe(paused.text)
    // The invitation isn't ended, and its record shows nothing of the pause.
    expect(await snapshot(s, made.id)).toBe(before)
    const hit = s.events.filter((e) => e.type === 'limitHit')
    expect(hit.length).toBeGreaterThan(0)
    expect(hit.every((e) => e.invitation === null && e.limit === 'codeDaily')).toBe(true)
    expect((await look(s, s.sent[1]!.code, { ip: '198.51.100.52' })).status).toBe(200)
  })

  it('lets the whole right code through while its code is paused, for a look-up and a signed-in claim', async () => {
    const made = await s.invite(staff, { email: 'dan@example.com' })
    const code = s.sent[0]!.code!
    for (let i = 0; i < 3; i++) expect((await look(s, near(code), { ip: `198.51.101.${i + 1}` })).status).toBe(404)
    expect((await look(s, near(code), { ip: '198.51.101.9' })).status).toBe(429)
    const before = await snapshot(s, made.id)
    const seen = await look(s, code, { ip: '198.51.101.10' })
    expect(seen.status).toBe(200)
    expect(seen.json.offer.offers).toHaveLength(1)
    expect(await snapshot(s, made.id)).toBe(before)
    expect((await look(s, near(code), { ip: '198.51.101.11' })).status).toBe(429)
    const res = await claim(s, { code, accept: [0] }, { token: await s.login('member@example.com'), ip: '198.51.101.12' })
    expect(res.status).toBe(200)
    expect(s.grants).toHaveLength(1)
    expect((await s.stored(made.id))!.status).toBe('answered')
  })

  it('starts a reissued code counting from zero', async () => {
    const made = await s.invite(staff, { email: 'dan@example.com' })
    const code = s.sent[0]!.code!
    for (let i = 0; i < 4; i++) await look(s, near(code), { ip: `198.51.102.${i + 1}` })
    expect((await reissue(s, made.id, await s.login('staff@example.com'))).status).toBe(200)
    const fresh = s.sent.at(-1)!.code!
    expect((await look(s, near(fresh), { ip: '198.51.102.20' })).status).toBe(404)
    expect((await look(s, fresh, { ip: '198.51.102.21' })).status).toBe(200)
  })

  it('refuses a try with no address on its own, and counts nothing', async () => {
    await s.invite(staff, { email: 'dan@example.com' })
    const code = s.sent[0]!.code!
    const rows = (await s.raw('invitations-limits')).length
    expect((await look(s, code)).status).toBe(429)
    expect((await claim(s, { code, accept: [0] }, { token: await s.login('member@example.com') })).status).toBe(429)
    expect(await lookupCode(await req(s), code)).toMatchObject({ ok: false, status: 429, error: 'rate-limited' })
    expect((await s.raw('invitations-limits')).length).toBe(rows)
    expect(s.events.filter((e) => e.type === 'limitHit').every((e) => e.reason === 'no-address')).toBe(true)
  })

  /** Spends wrong tries at a code from fresh addresses until it pauses, and says how many it took. */
  const triesLeft = async (code: string, tag: number) => {
    for (let i = 0; i < 10; i++) {
      const res = await look(s, near(code), { ip: `192.0.2.${tag * 10 + i}` })
      if (res.status === 429) return i
      expect(res.status).toBe(404)
    }
    return 10
  }

  it('gives a matching code its tries back on every refused claim, so nobody can count a vetoed account’s tries', async () => {
    await s.invite(staff, { email: 'kid@example.com' })
    await s.invite(staff, { email: 'untouched@example.com' })
    const code = s.sent[0]!.code!
    const memberToken = await s.login('member@example.com')
    s.rules.canAccept = () => false
    for (let i = 0; i < 3; i++) expect((await claim(s, { code, accept: [0] }, { token: memberToken, ip: `198.18.0.${i + 1}` })).status).toBe(403)
    expect((await claim(s, { code, accept: [] }, { token: memberToken, ip: '198.18.0.4' })).status).toBe(403)
    expect((await claim(s, { code, accept: [0], email: 'kid@example.com' }, { ip: '198.18.0.5' })).status).toBe(401)
    expect((await claim(s, { code, accept: [0] }, { token: await s.login('staff@example.com'), ip: '198.18.0.6' })).status).toBe(404)
    delete s.rules.canAccept
    expect(await triesLeft(code, 1)).toBe(await triesLeft(s.sent[1]!.code!, 2))
    expect(await triesLeft(code, 3)).toBe(0)
  })

  it('counts a well-formed code that matches no invitation against its own first part, and pauses it the same way', async () => {
    await s.invite(staff, { email: 'dan@example.com' })
    const real = s.sent[0]!.code!
    const fake = newCode().code
    let rows = (await s.raw('invitations-limits')).length
    expect((await look(s, fake, { ip: '192.0.2.200' })).status).toBe(404)
    const afterFake = (await s.raw('invitations-limits')).length - rows
    rows = (await s.raw('invitations-limits')).length
    expect((await look(s, near(real), { ip: '192.0.2.201' })).status).toBe(404)
    const afterReal = (await s.raw('invitations-limits')).length - rows
    expect(afterFake).toBe(2)
    expect(afterReal).toBe(afterFake)
    // Two more wrong tries at the fake one, from other addresses, and it pauses like a real code.
    expect((await look(s, fake, { ip: '192.0.2.202' })).status).toBe(404)
    expect((await look(s, fake, { ip: '192.0.2.203' })).status).toBe(404)
    expect((await look(s, fake, { ip: '192.0.2.204' })).status).toBe(429)
  })

  it('keeps both tries spent on a signed-out claim with the wrong address, so a code holder can’t guess addresses without limit', async () => {
    await s.invite(staff, { email: 'dan@example.com' })
    const code = s.sent[0]!.code!
    for (let i = 0; i < 3; i++) expect((await claim(s, { code, accept: [0], email: `guess-${i}@example.com` }, { ip: `198.18.1.${i + 1}` })).status).toBe(404)
    // The code pauses after its daily count, even for the right address from a fresh network address.
    const paused = await claim(s, { code, accept: [0], email: 'dan@example.com' }, { ip: '198.18.1.50' })
    expect(paused.status).toBe(429)
    expect(paused.json.error).toBe('rate-limited')
  })

  it('keeps the address try spent on a wrong address too', async () => {
    await s.invite(staff, { email: 'dan@example.com' })
    await s.invite(staff, { email: 'eve@example.com' })
    await s.invite(staff, { email: 'fay@example.com' })
    const [a, b, c] = s.sent.map((x) => x.code!)
    for (const code of [a, a, b, b]) expect((await claim(s, { code, accept: [0], email: 'wrong@example.com' }, { ip: '198.18.2.1' })).status).toBe(404)
    expect((await look(s, c, { ip: '198.18.2.1' })).status).toBe(429)
    expect((await look(s, c, { ip: '198.18.2.2' })).status).toBe(200)
  })

  it('gives the address try back on a signed-out claim with the right address', async () => {
    await s.invite(staff, { email: 'dan@example.com' })
    const code = s.sent[0]!.code!
    for (let i = 0; i < 6; i++) expect((await claim(s, { code, accept: [0], email: 'dan@example.com' }, { ip: '198.18.3.1' })).status).toBe(401)
  })

  it('gives the address try back on a signed-in claim that is refused', async () => {
    await s.invite(staff, { email: 'dan@example.com' })
    const code = s.sent[0]!.code!
    const token = await s.login('member@example.com')
    s.rules.canAccept = () => false
    for (let i = 0; i < 6; i++) expect((await claim(s, { code, accept: [0] }, { token, ip: '198.18.4.1' })).status).toBe(403)
  })

  it('counts reissues against the reissuer’s send limit', async () => {
    const made = await s.invite(staff, { email: 'dan@example.com' })
    const token = await s.login('staff@example.com')
    expect((await reissue(s, made.id, token)).status).toBe(200)
    expect((await reissue(s, made.id, token)).status).toBe(200)
    const over = await reissue(s, made.id, token)
    expect(over.status).toBe(429)
    expect(s.sent).toHaveLength(3)
  })
})

describe('a counter that can’t be read', () => {
  it('refuses the try, for the address and the per-code limit alike, and hands the host limiter the new names', async () => {
    const names: string[] = []
    let broken: string | null = 'codeDaily'
    let full: string | null = null
    await withSite(
      {
        codes: {},
        limits: {
          addressOf: () => '198.51.100.9',
          allow: (name) => {
            names.push(name)
            if (name === broken) throw new Error('counter down')
            return name !== full
          },
        },
      },
      async (s) => {
        const staff = await s.make('staff@example.com', { staff: true })
        await s.make('member@example.com')
        const made = await s.invite(staff, { email: 'dan@example.com' })
        const code = s.sent[0]!.code!
        const before = await snapshot(s, made.id)
        expect((await look(s, code)).status).toBe(429)
        expect((await claim(s, { code, accept: [0] }, { token: await s.login('member@example.com') })).status).toBe(429)
        broken = 'code'
        expect((await look(s, code)).status).toBe(429)
        expect(await snapshot(s, made.id)).toBe(before)
        broken = null
        expect((await look(s, code)).status).toBe(200)
        // The host's limiter says no for the code: that is a pause, and the right code still gets through.
        full = 'codeDaily'
        expect((await look(s, code)).status).toBe(200)
        expect((await look(s, code.slice(0, -1) + (code.endsWith('a') ? 'b' : 'a'))).status).toBe(429)
        full = null
        expect(new Set(names)).toEqual(new Set(['send', 'code', 'codeDaily']))
      },
    )
  })
})

describe('reissuing a code', () => {
  it('lets staff reissue: the old code and link stop at once and a fresh pair reaches send', async () => {
    const made = await two(h, ann)
    const first = h.sent[0]!
    const before = await h.stored(made.id)
    h.events.length = 0
    const res = await reissue(h, made.id, await h.login('ann@example.com'))
    expect(res.status).toBe(200)
    expect(res.json).toEqual({ ok: true, id: made.id })
    expect(h.sent).toHaveLength(2)
    const fresh = h.sent[1]!
    expect(fresh.to).toBe('dan@example.com')
    expect(fresh.code).not.toBe(first.code)
    expect(fresh.token).not.toBe(first.token)
    expect(res.text).not.toContain(fresh.code)
    expect((await look(h, first.code)).status).toBe(404)
    expect((await h.call('/invitations/offer', { body: { token: first.token } })).status).toBe(404)
    expect((await look(h, fresh.code)).status).toBe(200)
    expect((await h.call('/invitations/offer', { body: { token: fresh.token } })).status).toBe(200)
    const after = await h.stored(made.id)
    expect(new Date(after!.expires).getTime()).toBeGreaterThanOrEqual(new Date(before!.expires).getTime())
    expect(after!.history.map((x: { what: string }) => x.what).slice(-2)).toEqual(['code reissued', 'sent'])
    expect(h.events.map((e) => e.type)).toEqual(['codeReissued', 'sent'])
    expect(JSON.stringify(h.events)).not.toMatch(new RegExp(`${fresh.code}|${fresh.token}`))
  })

  it('lets the sender reissue their own, asking canInvite with operation reissue, and nobody else', async () => {
    h.rules.canInvite = ({ req: r }) => r.user !== null && r.user !== undefined
    const asked: string[] = []
    const allow = h.rules.canInvite
    h.rules.canInvite = (a) => {
      asked.push(a.operation)
      return allow(a)
    }
    const made = await two(h, ben)
    const before = await snapshot(h, made.id)
    const someoneElse = await reissue(h, made.id, await h.login('cat@example.com'))
    const nothing = await reissue(h, '000000000000000000000000', await h.login('cat@example.com'))
    expect(someoneElse.status).toBe(403)
    expect(someoneElse.text).toBe(nothing.text)
    expect((await reissue(h, made.id)).status).toBe(401)
    expect(await snapshot(h, made.id)).toBe(before)
    expect(h.sent).toHaveLength(1)
    expect((await reissue(h, made.id, await h.login('ben@example.com'))).status).toBe(200)
    expect(asked).toContain('reissue')
    expect(h.sent).toHaveLength(2)
    // The sender loses the right when the host stops allowing it.
    h.rules.canInvite = (a) => a.operation !== 'reissue'
    expect((await reissue(h, made.id, await h.login('ben@example.com'))).status).toBe(403)
  })

  it('refuses an invitation that no longer waits, a read-only session and a site with codes off', async () => {
    const answered = await two(h, ann)
    expect((await claim(h, { code: h.sent[0]!.code, accept: [] }, { token: await h.login('cat@example.com') })).status).toBe(200)
    const token = await h.login('ann@example.com')
    const r1 = await reissue(h, answered.id, token)
    expect(r1.status).toBe(400)
    expect(r1.json.error).toBe('not-waiting')
    const withdrawn = await two(h, ann, 'wd@example.com')
    await h.payload.update({ collection: 'invitations' as never, id: withdrawn.id, data: { status: 'withdrawn' } as never, user: h.as(ann), overrideAccess: false })
    expect((await reissue(h, withdrawn.id, token)).status).toBe(400)
    const live = await two(h, ann, 'live@example.com')
    h.rules.readOnly = true
    expect(await reissueCode(await req(h, ann), live.id)).toMatchObject({ ok: false, status: 403, error: 'read-only' })
    h.rules.readOnly = false
    expect(h.sent).toHaveLength(3)
  })

  it('lets exactly one of two reissues at the same moment win, and only its code works', async () => {
    const made = await two(h, ann)
    const token = await h.login('ann@example.com')
    const results = await Promise.all([reissue(h, made.id, token), reissue(h, made.id, token), reissue(h, made.id, token), reissue(h, made.id, token)])
    expect(results.filter((r) => r.status === 200)).toHaveLength(1)
    expect(results.filter((r) => r.status === 409)).toHaveLength(3)
    expect(h.sent).toHaveLength(2)
    expect((await look(h, h.sent[1]!.code)).status).toBe(200)
    expect((await look(h, h.sent[0]!.code)).status).toBe(404)
  })

  it('is refused with nothing changed and no email when the request can get no transaction', async () => {
    const made = await two(h, ann)
    const before = await snapshot(h, made.id)
    const db = h.payload.db as unknown as { beginTransaction: (...a: unknown[]) => Promise<unknown> }
    const begin = db.beginTransaction
    db.beginTransaction = async () => null
    try {
      const res = await reissue(h, made.id, await h.login('ann@example.com'))
      expect(res.status).toBe(500)
      expect(res.json.error).toBe('no-transaction')
      expect(res.text).not.toMatch(/dan@/)
    } finally {
      db.beginTransaction = begin
    }
    expect(await snapshot(h, made.id)).toBe(before)
    expect(h.sent).toHaveLength(1)
    expect((await reissue(h, made.id, await h.login('ann@example.com'))).status).toBe(200)
  })

  it('sends nothing when the host’s own transaction is rolled back, and the old code still works', async () => {
    const made = await two(h, ann)
    const r: PayloadRequest = await req(h, ann)
    await initTransaction(r)
    expect(await reissueCode(r, made.id)).toMatchObject({ ok: true })
    await killTransaction(r)
    expect(h.sent).toHaveLength(1)
    expect((await look(h, h.sent[0]!.code)).status).toBe(200)
  })

  it('goes through with no transaction when the host allows it, with one email', async () => {
    await withSite({ codes: {}, limits: ROOMY, allowNoTransactions: true }, async (s) => {
      const staff = await s.make('staff@example.com', { staff: true })
      const made = await s.invite(staff, { email: 'someone@example.com' })
      const db = s.payload.db as unknown as { beginTransaction: (...a: unknown[]) => Promise<unknown> }
      const begin = db.beginTransaction
      db.beginTransaction = async () => null
      try {
        expect(await reissueCode(await req(s, staff), made.id)).toMatchObject({ ok: true })
      } finally {
        db.beginTransaction = begin
      }
      expect(s.sent).toHaveLength(2)
      expect((await look(s, s.sent[1]!.code)).status).toBe(200)
    })
  })
})

describe('the inviter sees nothing different', () => {
  it('leaves the record and the events exactly as they were when canAccept refuses the account that claims', async () => {
    const made = await two(h, ann)
    const token = await h.login('ann@example.com')
    // The `sent` history line is written without a row id, and Payload makes up a fresh one on each read, so row ids are left out.
    const staffRead = async () => (await h.call(`/invitations/${made.id}`, { method: 'GET', token })).text.replace(/"id":"[0-9a-f]{24}"\}/g, '}')
    const staffBefore = await staffRead()
    const before = await snapshot(h, made.id)
    h.events.length = 0
    h.rules.canAccept = () => false
    const res = await claim(h, { code: h.sent[0]!.code, accept: [0] }, { token: await h.login('cat@example.com') })
    expect(res.status).toBe(403)
    expect(res.json.error).toBe('not-allowed')
    expect(await snapshot(h, made.id)).toBe(before)
    expect(await staffRead()).toBe(staffBefore)
    expect(h.events).toEqual([])
    expect(h.grants).toHaveLength(0)
    // The code still works for an account the host allows.
    delete h.rules.canAccept
    expect((await claim(h, { code: h.sent[0]!.code, accept: [0] }, { token: await h.login('dan@example.com') })).status).toBe(200)
    void dan
  })
})

describe('guards that stand on their own', () => {
  it('reads wrong-account for a signed-in account from another auth collection, writes nothing and keeps the code’s tries', async () => {
    const admins: Plugin = (config) => ({ ...config, collections: [...(config.collections ?? []), { slug: 'admins', auth: true, fields: [] }] })
    await withSite(
      { codes: {}, limits: { ...ROOMY, codeDaily: { max: 2 } } },
      async (s) => {
        const staff = await s.make('staff@example.com', { staff: true })
        await s.payload.create({ collection: 'admins' as never, data: { email: 'root@example.com', password: 'correct-horse-battery' } as never })
        const made = await s.invite(staff, { email: 'dan@example.com' })
        const code = s.sent[0]!.code!
        const before = await snapshot(s, made.id)
        const token = (await s.payload.login({ collection: 'admins' as never, data: { email: 'root@example.com', password: 'correct-horse-battery' } })).token as string
        for (let i = 0; i < 3; i++) {
          const res = await claim(s, { code, accept: [0] }, { token })
          expect(res.status).toBe(403)
          expect(res.json.error).toBe('wrong-account')
        }
        expect(await snapshot(s, made.id)).toBe(before)
        expect(s.grants).toHaveLength(0)
        expect((await look(s, code)).status).toBe(200)
      },
      { plugins: [admins] },
    )
  })

  it('refuses to reissue a record that has no code', async () => {
    const made = await two(h, ann)
    await h.payload.db.updateOne({ collection: 'invitations' as never, id: made.id, data: { hasCode: false } })
    const res = await reissue(h, made.id, await h.login('ann@example.com'))
    expect(res.status).toBe(400)
    expect(res.json.error).toBe('not-waiting')
    expect(h.sent).toHaveLength(1)
  })

  it('reads a code on a record that is no longer pending as dead, even if its hashes were left behind', async () => {
    const made = await two(h, ann)
    const code = h.sent[0]!.code!
    await h.payload.db.updateOne({ collection: 'invitations' as never, id: made.id, data: { status: 'answered' } })
    expect((await look(h, code)).json).toEqual({ error: 'invalid', message: DEAD_CODE })
    expect((await claim(h, { code, accept: [0] }, { token: await h.login('cat@example.com') })).status).toBe(404)
    expect(h.grants).toHaveLength(0)
  })

  it('reads every code as dead on a plugin that is turned off, even a stored one that would match', async () => {
    await withSite({ codes: {}, limits: ROOMY, enabled: false }, async (s) => {
      const key = (s.payload as unknown as { secret: string }).secret
      const made = newCode()
      await s.payload.db.create({
        collection: 'invitations' as never,
        data: {
          email: 'dan@example.com',
          offers: [{ kind: 'member', label: 'Member of the club' }],
          status: 'pending',
          expires: new Date(Date.now() + 86_400_000).toISOString(),
          hasCode: true,
          codeKey: keyedHash(key, 'code-key', made.selector),
          codeHash: keyedHash(key, 'code', made.selector + made.secret),
          liveKey: 'live:made-up',
        },
      })
      expect((await look(s, made.code)).status).toBe(404)
      expect(await lookupCode(await req(s), made.code)).toMatchObject({ ok: false, status: 404, error: 'invalid' })
    })
  })

  it('asks canAccept about a decline by code too, with every offer, and a refusal leaves the record and events as they were', async () => {
    const made = await h.invite(ann, { email: 'dan@example.com', offers: [{ kind: 'member' }, { kind: 'member' }] })
    const before = await snapshot(h, made.id)
    h.events.length = 0
    const asked: number[] = []
    h.rules.canAccept = ({ offers }) => {
      asked.push(offers.length)
      return false
    }
    const res = await claim(h, { code: h.sent[0]!.code, accept: [] }, { token: await h.login('cat@example.com') })
    expect(res.status).toBe(403)
    expect(res.json.error).toBe('not-allowed')
    expect(asked).toEqual([2])
    expect(await snapshot(h, made.id)).toBe(before)
    expect(h.events).toEqual([])
  })
})

describe('a per-code counter that is broken or set to nonsense', () => {
  it('refuses the right code when the counter’s insert fails for any reason but a taken slot, for a look-up and a claim', async () => {
    await withSite({ codes: {}, limits: { ...ROOMY, addressOf: () => '198.51.103.1' } }, async (s) => {
      const staff = await s.make('staff@example.com', { staff: true })
      await s.make('member@example.com')
      const made = await s.invite(staff, { email: 'dan@example.com' })
      const code = s.sent[0]!.code!
      const token = await s.login('member@example.com')
      const before = await snapshot(s, made.id)
      const db = s.payload.db as unknown as { create: (args: { collection?: unknown }) => Promise<unknown> }
      const create = db.create
      // The address try's insert goes through. The per-code try's insert, the next one, fails as a broken database would.
      const breakSecondInsert = () => {
        let inserts = 0
        db.create = async (args) => {
          if (args?.collection === 'invitations-limits' && ++inserts === 2) throw new Error('disk full')
          return create.call(db, args as never)
        }
      }
      try {
        breakSecondInsert()
        expect((await look(s, code)).status).toBe(429)
        breakSecondInsert()
        expect((await claim(s, { code, accept: [0] }, { token })).status).toBe(429)
      } finally {
        db.create = create
      }
      expect(await snapshot(s, made.id)).toBe(before)
      expect((await look(s, code)).status).toBe(200)
    })
  })

  it('refuses every code, the right one too, when the per-code rule is nonsense or allows fewer than one try', async () => {
    const limits: Record<string, unknown> = { ...ROOMY, addressOf: () => '198.51.103.2' }
    await withSite({ codes: {}, limits: limits as never }, async (s) => {
      const staff = await s.make('staff@example.com', { staff: true })
      await s.make('member@example.com')
      const made = await s.invite(staff, { email: 'dan@example.com' })
      const code = s.sent[0]!.code!
      const token = await s.login('member@example.com')
      const before = await snapshot(s, made.id)
      for (const rule of [{ max: Number.NaN }, { max: -1 }, { max: 0 }, { max: 0.5 }, { max: 5, seconds: 0 }, { max: 5, seconds: -5 }, { max: 5, seconds: Number.NaN }]) {
        limits.codeDaily = rule
        expect([JSON.stringify(rule), (await look(s, code)).status]).toEqual([JSON.stringify(rule), 429])
        expect([JSON.stringify(rule), (await claim(s, { code, accept: [0] }, { token })).status]).toEqual([JSON.stringify(rule), 429])
      }
      expect(await snapshot(s, made.id)).toBe(before)
      limits.codeDaily = { max: 5 }
      expect((await look(s, code)).status).toBe(200)
    })
  })
})
