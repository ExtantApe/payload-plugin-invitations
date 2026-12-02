import { configToSchema } from '@payloadcms/graphql'
import { commitTransaction, createLocalReq, initTransaction, killTransaction } from 'payload'
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'

import { keyedHash, sameHash } from '../src/crypto.js'
import { answerOffer, lookupOffer } from '../src/index.js'
import { startSite, type Site, type U } from './harness.js'

let h: Site
let ann: U // staff
let ben: U // another member
let dan: U // the person invited

beforeAll(async () => {
  // A roomy limit, so the tests that aren't about limits never meet one.
  h = await startSite({ limits: { link: { max: 10_000 }, send: { max: 10_000 } } })
  ann = await h.make('ann@example.com', { staff: true, nick: 'Ann' })
  ben = await h.make('ben@example.com')
  dan = await h.make('dan@example.com')
})
afterAll(async () => {
  await h.stop()
})
beforeEach(() => h.wipe())

const req = async (user?: U, ip?: string) => {
  const r = await createLocalReq({ user: user ? h.as(user) : undefined }, h.payload)
  if (ip) r.headers = new Headers({ 'x-forwarded-for': ip })
  return r
}
const two = (extra: Record<string, unknown> = {}) => h.invite(ann, { email: 'dan@example.com', note: 'Join us', ...extra, offers: [{ kind: 'member' }, { kind: 'captain', target: { relationTo: 'teams', value: teamId } }] })
let teamId: string | number
beforeAll(async () => {
  teamId = ((await h.payload.create({ collection: 'teams', data: { name: 'Pond keepers' } as never })) as { id: string | number }).id
})
const answerRest = (token: unknown, accept: unknown, who?: string) => h.call('/invitations/answer', { body: { token, accept }, token: who })

describe('reading the offer', () => {
  it('shows what is offered and spends nothing, however often it is opened', async () => {
    await two()
    const token = h.sent[0]!.token
    for (let i = 0; i < 5; i++) {
      const seen = await h.call('/invitations/offer', { body: { token } })
      expect(seen.status).toBe(200)
      expect(seen.json.offer.from).toBe('Ann')
      expect(seen.json.offer.note).toBe('Join us')
      expect(seen.json.offer.offers.map((o: { kind: string; label: string }) => [o.kind, o.label])).toEqual([['member', 'Member of the club'], ['captain', 'Captain of a team']])
      expect(seen.text).not.toMatch(/dan@example|tokenHash|invitedBy/)
    }
    expect(h.grants).toHaveLength(0)
    expect((await h.raw('invitations')).join()).toContain('"status":"pending"')
    const local = await lookupOffer(await req(), token)
    expect(local).toMatchObject({ ok: true })
  })

  it('has no GraphQL way in, so only REST and server code reach the answer', () => {
    const mutations = Object.keys(configToSchema(h.payload.config).schema.getMutationType()!.getFields())
    expect(mutations.filter((n) => /answer|offer|accept/i.test(n))).toEqual([])
  })
})

describe('one answer for every dead link', () => {
  it('reads the same for wrong, malformed, expired, withdrawn, spent and another site’s links, over REST and Local', async () => {
    const live = await h.invite(ann, { email: 'dan@example.com' })
    const liveToken = h.sent[0]!.token
    const expired = await h.invite(ann, { email: 'exp@example.com' })
    const expiredToken = h.sent[1]!.token
    await h.payload.db.updateOne({ collection: 'invitations' as never, id: expired.id, data: { expires: new Date(Date.now() - 1000).toISOString() } })
    const withdrawn = await h.invite(ann, { email: 'wd@example.com' })
    const withdrawnToken = h.sent[2]!.token
    await h.payload.update({ collection: 'invitations' as never, id: withdrawn.id, data: { status: 'withdrawn' } as never, user: h.as(ann), overrideAccess: false })
    expect((await answerRest(liveToken, [0])).status).toBe(200)
    const spentToken = liveToken
    void live
    const dead: unknown[] = ['nope', '', 'x'.repeat(500), expiredToken, withdrawnToken, spentToken, 42, null, undefined, { $ne: '' }, ['a'], h.sent[0]!.token.toUpperCase()]
    const seen = new Set<string>()
    for (const token of dead) {
      const offer = await h.call('/invitations/offer', { body: { token } })
      const answer = await answerRest(token, [0])
      expect(offer.status).toBe(404)
      expect(answer.status).toBe(404)
      seen.add(offer.text)
      seen.add(answer.text)
      expect(await lookupOffer(await req(), token)).toMatchObject({ ok: false, status: 404, error: 'invalid' })
      expect(await answerOffer(await req(), { token, accept: [0] })).toMatchObject({ ok: false, status: 404, error: 'invalid' })
    }
    expect(seen.size).toBe(1)
    expect(h.grants).toHaveLength(1)
  })

  it('reads the same for a body that is not JSON', async () => {
    const res = await h.call('/invitations/offer', { body: undefined })
    expect(res.status).toBe(404)
    expect(res.json.error).toBe('invalid')
  })

  it('treats a plugin that is switched off as a dead link', async () => {
    const off = await startSite({ enabled: false })
    const user = await off.make('off@example.com', { staff: true })
    void user
    const res = await off.call('/invitations/offer', { body: { token: 'anything' } })
    expect(res).toMatchObject({ status: 404 })
    expect((await off.call('/invitations/answer', { body: { token: 'anything', accept: [] } })).status).toBe(404)
    await off.stop()
  })
})

describe('answering', () => {
  it('grants what is accepted, declines the rest and records every step', async () => {
    const made = await two()
    h.events.length = 0
    const res = await answerRest(h.sent[0]!.token, [1])
    expect(res.status).toBe(200)
    expect(res.json.answers.map((a: { kind: string; status: string }) => [a.kind, a.status])).toEqual([['member', 'declined'], ['captain', 'accepted']])
    expect(h.grants).toEqual([{ kind: 'captain', user: String(dan.id), invitation: String(made.id) }])
    const row = await h.stored(made.id)
    expect(row!.status).toBe('answered')
    expect(String(row!.user)).toBe(String(dan.id))
    expect(row!.tokenHash ?? null).toBeNull()
    expect(row!.answeredAt).toBeTruthy()
    expect(row!.answers.map((a: { kind: string; status: string }) => [a.kind, a.status])).toEqual([['member', 'declined'], ['captain', 'accepted']])
    expect(row!.answers[1].target.relationTo).toBe('teams')
    expect(row!.history.map((x: { what: string }) => x.what)).toEqual(['created', 'sent', 'answered', 'offer declined: member', 'offer accepted: captain'])
    expect(h.events.map((e) => e.type)).toEqual(['answered', 'offerDeclined', 'offerAccepted'])
    expect(h.events.every((e) => e.actor === dan.id)).toBe(true)
    expect(JSON.stringify(h.events)).not.toContain(h.sent[0]!.token)
  })

  it('grants everything when everything is accepted', async () => {
    await two()
    const res = await answerRest(h.sent[0]!.token, [0, 1])
    expect(res.json.answers.map((a: { status: string }) => a.status)).toEqual(['accepted', 'accepted'])
    expect(h.grants.map((g) => g.kind)).toEqual(['member', 'captain'])
  })

  it('treats an empty answer as a decline, grants nothing and needs no account', async () => {
    await h.invite(ann, { email: 'newbie@example.com', offers: [{ kind: 'member' }] })
    const res = await answerRest(h.sent[0]!.token, [])
    expect(res.status).toBe(200)
    expect(res.json.answers.map((a: { status: string }) => a.status)).toEqual(['declined'])
    expect(h.grants).toHaveLength(0)
    expect((await answerRest(h.sent[0]!.token, [0])).status).toBe(404)
  })

  it('spends the link: a second answer reads as dead and grants nothing', async () => {
    await two()
    await answerRest(h.sent[0]!.token, [0])
    expect((await answerRest(h.sent[0]!.token, [0, 1])).status).toBe(404)
    expect((await h.call('/invitations/offer', { body: { token: h.sent[0]!.token } })).status).toBe(404)
    expect(h.grants).toHaveLength(1)
  })

  it('tells someone with no account to sign up, and keeps the link alive for when they have one', async () => {
    await h.invite(ann, { email: 'late@example.com' })
    const token = h.sent[0]!.token
    const res = await answerRest(token, [0])
    expect(res.status).toBe(409)
    expect(res.json.error).toBe('no-account')
    expect(h.grants).toHaveLength(0)
    expect((await h.call('/invitations/offer', { body: { token } })).status).toBe(200)
    const late = await h.make('late@example.com')
    const ok = await answerRest(token, [0])
    expect(ok.status).toBe(200)
    expect(h.grants[0]!.user).toBe(String(late.id))
  })

  it('refuses a signed-in account that is not the invited address, and leaves the link alive', async () => {
    await two()
    const token = h.sent[0]!.token
    const asBen = await answerRest(token, [0], await h.login('ben@example.com'))
    expect(asBen.status).toBe(403)
    expect(asBen.json.error).toBe('wrong-account')
    expect(await answerOffer(await req(ben), { token, accept: [0] })).toMatchObject({ ok: false, error: 'wrong-account' })
    expect(h.grants).toHaveLength(0)
    const asDan = await answerRest(token, [0], await h.login('dan@example.com'))
    expect(asDan.status).toBe(200)
    expect(h.grants).toHaveLength(1)
  })

  it('refuses a bad choice before anything is spent', async () => {
    await two()
    const token = h.sent[0]!.token
    for (const accept of [undefined, 'all', null, [5], [0, 0], [-1], ['0'], [0.5], {}]) {
      const res = await answerRest(token, accept)
      expect(res.status).toBe(400)
    }
    expect(h.grants).toHaveLength(0)
    expect((await answerRest(token, [0])).status).toBe(200)
  })

  it('gives one plain refusal when canAccept says no, whatever its reason and whoever asks, before anything is spent', async () => {
    const strict = await startSite({
      limits: { link: { max: 1000 } },
      canAccept: ({ offers }) => (offers.some((o) => o.kind === 'captain') ? 'Captains must be 18 or older.' : true),
    })
    const staff = await strict.make('s@example.com', { staff: true })
    await strict.make('dan@example.com')
    await strict.invite(staff, { email: 'dan@example.com', offers: [{ kind: 'member' }, { kind: 'captain', target: { relationTo: 'teams', value: (await strict.payload.create({ collection: 'teams', data: {} as never })).id } }] })
    const token = strict.sent[0]!.token
    const plain = { error: 'not-allowed', message: 'This account can’t take these offers.' }
    // Someone who holds the link and isn't signed in.
    const held = await strict.call('/invitations/answer', { body: { token, accept: [1] } })
    expect(held.status).toBe(403)
    expect(held.json).toEqual(plain)
    // The account itself, signed in, reads the very same thing.
    const own = await strict.call('/invitations/answer', { body: { token, accept: [1] }, token: await strict.login('dan@example.com') })
    expect(own.status).toBe(403)
    expect(own.text).toBe(held.text)
    expect(await answerOffer(await createLocalReq({}, strict.payload), { token, accept: [1] })).toMatchObject({ ok: false, status: 403, ...plain })
    // The host's words are nowhere: no response, stored row or event.
    expect(held.text + own.text + (await strict.raw('invitations')).join() + JSON.stringify(strict.events)).not.toMatch(/\b18\b|Captains/)
    expect(strict.grants).toHaveLength(0)
    expect((await strict.call('/invitations/offer', { body: { token } })).status).toBe(200)
    expect((await strict.call('/invitations/answer', { body: { token, accept: [0] } })).status).toBe(200)
    await strict.stop()
  })

  it('treats anything but an exact true from canAccept as a refusal', async () => {
    for (const verdict of [false, 1, 'true-ish' as unknown, undefined, null]) {
      const s = await startSite({ limits: { link: { max: 1000 } }, canAccept: () => (verdict === 'true-ish' ? '' : verdict) })
      const staff = await s.make('s@example.com', { staff: true })
      await s.make('dan@example.com')
      await s.invite(staff, { email: 'dan@example.com' })
      const res = await s.call('/invitations/answer', { body: { token: s.sent[0]!.token, accept: [0] } })
      expect(res.status).toBe(403)
      expect(s.grants).toHaveLength(0)
      await s.stop()
    }
    const throws = await startSite({
      limits: { link: { max: 1000 } },
      canAccept: () => {
        throw new Error('boom')
      },
    })
    const staff = await throws.make('s@example.com', { staff: true })
    await throws.make('dan@example.com')
    await throws.invite(staff, { email: 'dan@example.com' })
    expect((await throws.call('/invitations/answer', { body: { token: throws.sent[0]!.token, accept: [0] } })).status).toBe(403)
    await throws.stop()
  })

  it('gives the person the same answer whether grant threw or not, and the link stays spent', async () => {
    const made = await two()
    h.rules.grant = ({ kind }) => {
      if (kind === 'member') throw new Error('club is full')
    }
    const res = await answerRest(h.sent[0]!.token, [0, 1])
    expect(res.status).toBe(200)
    expect(res.json.answers.map((a: { status: string }) => a.status)).toEqual(['accepted', 'accepted'])
    expect(res.text).not.toMatch(/refused/)
    expect(h.grants.map((g) => g.kind)).toEqual(['captain'])
    expect((await h.stored(made.id))!.status).toBe('answered')
    expect(res.text + JSON.stringify(h.events) + (await h.raw('invitations')).join()).not.toMatch(/club is full/)
    expect((await answerRest(h.sent[0]!.token, [0])).status).toBe(404)
    // Someone who may invite, and isn't staff, has no way to read how the offers came out.
    h.rules.canInvite = () => true
    const benToken = await h.login('ben@example.com')
    for (const body of [{}, { name: 'x' }, { status: 'withdrawn' }]) {
      const peek = await h.call(`/invitations/${made.id}`, { method: 'PATCH', body, token: benToken })
      expect(peek.status).toBe(403)
      expect(peek.text).not.toMatch(/refused|accepted|dan@example/)
    }
  })

  it('shows the person, staff and the audit trail the same thing whether grant went through or threw', async () => {
    // What staff can read and what onEvent receives, with the parts that differ by record taken out.
    const view = async (id: unknown) => {
      const doc = (await h.payload.findByID({ collection: 'invitations' as never, id: id as never, user: h.as(ann), overrideAccess: false, depth: 0 })) as unknown as Record<string, any>
      return JSON.stringify({
        status: doc.status,
        answers: doc.answers.map((a: { kind: string; status: string }) => [a.kind, a.status]),
        history: doc.history.map((x: { what: string }) => x.what),
        events: h.events.map((e) => [e.type, e.offer ?? null, e.reason ?? null]),
      })
    }
    const granted = await two()
    h.events.length = 0
    const grantedReply = await answerRest(h.sent[0]!.token, [0, 1])
    expect(grantedReply.json.answers.map((a: { status: string }) => a.status)).toEqual(['accepted', 'accepted'])
    const whenGranted = await view(granted.id)
    await h.wipe()
    const vetoed = await two()
    h.rules.grant = () => {
      throw new Error('under 13')
    }
    h.events.length = 0
    const threwReply = await answerRest(h.sent[0]!.token, [0, 1])
    expect(threwReply.json.answers.map((a: { status: string }) => a.status)).toEqual(['accepted', 'accepted'])
    // The person's whole reply is the same, status code and body, and says nothing about access.
    expect(threwReply.status).toBe(grantedReply.status)
    expect(threwReply.text).toBe(grantedReply.text)
    expect(threwReply.text).not.toMatch(/refused|under 13|fail|denied|couldn/i)
    expect(h.grants).toHaveLength(0)
    expect(await view(vetoed.id)).toBe(whenGranted)
    expect(whenGranted).not.toMatch(/refused|grant-threw|offerRefused/)
    expect((await h.raw('invitations')).join()).not.toMatch(/refused|under 13/)
    // Over REST and GraphQL too, staff read only what the person chose.
    const rest = await h.call(`/invitations/${vetoed.id}`, { method: 'GET', token: await h.login('ann@example.com') })
    expect(rest.status).toBe(200)
    expect(rest.json.answers.map((a: { status: string }) => a.status)).toEqual(['accepted', 'accepted'])
    expect(rest.text).not.toMatch(/refused/)
    const { schema } = configToSchema(h.payload.config)
    expect(JSON.stringify(schema.getType('Invitation_Answers_status')?.toConfig() ?? {})).not.toMatch(/refused/)
  })

  it('refuses a session the host says is read-only, and the link stays alive', async () => {
    await two()
    h.rules.readOnly = true
    const res = await answerRest(h.sent[0]!.token, [0])
    expect(res.status).toBe(403)
    expect(res.json.error).toBe('read-only')
    h.rules.readOnly = false
    expect((await answerRest(h.sent[0]!.token, [0])).status).toBe(200)
  })

  it('does not take the sender’s own account as the answerer', async () => {
    const made = await two()
    await h.payload.db.updateOne({ collection: 'invitations' as never, id: made.id, data: { invitedBy: dan.id } })
    expect((await answerRest(h.sent[0]!.token, [0])).status).toBe(404)
    expect(h.grants).toHaveLength(0)
  })
})

describe('two answers at the same moment', () => {
  it('lets exactly one win, over Local and REST mixed', async () => {
    for (let round = 0; round < 4; round++) {
      await h.wipe()
      const made = await h.invite(ann, { email: 'dan@example.com', offers: [{ kind: 'member' }] })
      const token = h.sent[0]!.token
      const tries = await Promise.all(
        Array.from({ length: 16 }, async (_, i) => (i % 2 === 0 ? (await answerOffer(await req(), { token, accept: [0] })) : await answerRest(token, [0]).then((r) => (r.status === 200 ? { ok: true } : r.json)))),
      )
      const wins = tries.filter((t) => (t as { ok?: boolean }).ok === true)
      expect(wins).toHaveLength(1)
      for (const t of tries.filter((x) => (x as { ok?: boolean }).ok !== true)) expect((t as { error: string }).error).toBe('invalid')
      expect(h.grants).toHaveLength(1)
      const row = await h.stored(made.id)
      expect(row!.status).toBe('answered')
      expect(row!.answers).toHaveLength(1)
    }
  })

  it('lets exactly one win between an answer and a withdrawal', async () => {
    for (let round = 0; round < 4; round++) {
      await h.wipe()
      const made = await h.invite(ann, { email: 'dan@example.com', offers: [{ kind: 'member' }] })
      const token = h.sent[0]!.token
      const [answered, withdrawn] = await Promise.all([
        answerOffer(await req(), { token, accept: [0] }),
        h.refused(h.payload.update({ collection: 'invitations' as never, id: made.id, data: { status: 'withdrawn' } as never, user: h.as(ann), overrideAccess: false })),
      ])
      const row = await h.stored(made.id)
      // Either the answer won and the record is answered, or the withdrawal won and nothing was granted.
      if (answered.ok) expect(h.grants).toHaveLength(1)
      else expect(h.grants).toHaveLength(0)
      expect(['answered', 'withdrawn']).toContain(row!.status)
      if (row!.status === 'withdrawn') expect(h.grants).toHaveLength(0)
      void withdrawn
    }
  })
})

describe('the hash', () => {
  it('is keyed, differs by purpose and secret, and is compared in constant time', () => {
    const a = keyedHash('secret-one', 'link', 'token')
    expect(a).toMatch(/^[0-9a-f]{64}$/)
    expect(a).toBe(keyedHash('secret-one', 'link', 'token'))
    expect(a).not.toBe(keyedHash('secret-two', 'link', 'token'))
    expect(a).not.toBe(keyedHash('secret-one', 'code', 'token'))
    expect(a).not.toBe(keyedHash('secret-one', 'link', 'token2'))
    expect(sameHash(a, a)).toBe(true)
    expect(sameHash(a, keyedHash('secret-one', 'link', 'x'))).toBe(false)
    expect(sameHash(a.slice(1), a)).toBe(false)
    expect(sameHash(undefined, a)).toBe(false)
    expect(sameHash(null, a)).toBe(false)
    expect(sameHash(123, a)).toBe(false)
  })

  it('hashes with the secret option when one is given, so another secret finds nothing', async () => {
    const own = await startSite({ secret: 'a-different-secret' })
    const staff = await own.make('s@example.com', { staff: true })
    await own.make('dan@example.com')
    await own.invite(staff, { email: 'dan@example.com' })
    const token = own.sent[0]!.token
    const stored = (await own.raw('invitations'))[0]!
    expect(stored).toContain(keyedHash('a-different-secret', 'link', token))
    expect(stored).not.toContain(keyedHash(own.payload.secret, 'link', token))
    expect((await own.call('/invitations/offer', { body: { token } })).status).toBe(200)
    // Under Payload's own secret the same stored token hash is a different value, so a rotated secret ends every waiting link.
    expect(keyedHash(own.payload.secret, 'link', token)).not.toBe(keyedHash('a-different-secret', 'link', token))
    await own.stop()
  })
})

describe('the answer and a host transaction', () => {
  it('writes with the request, so an answer inside a transaction the host rolls back leaves the link alive', async () => {
    const made = await two()
    const token = h.sent[0]!.token
    const r = await req()
    await initTransaction(r)
    expect(r.transactionID).toBeTruthy()
    const inside = await answerOffer(r, { token, accept: [0, 1] })
    expect(inside).toMatchObject({ ok: true })
    await killTransaction(r)
    const row = (await h.stored(made.id))!
    expect(row.status).toBe('pending')
    expect(row.answers ?? []).toHaveLength(0)
    expect(row.history.map((x: { what: string }) => x.what)).toEqual(['created', 'sent'])
    // The link still works, and a committed transaction keeps the answer.
    const again = await req()
    await initTransaction(again)
    expect(await answerOffer(again, { token, accept: [0] })).toMatchObject({ ok: true })
    await commitTransaction(again)
    const kept = (await h.stored(made.id))!
    expect(kept.status).toBe('answered')
    expect(kept.answers.map((a: { status: string }) => a.status)).toEqual(['accepted', 'declined'])
  })

  it('looks the account up without a count query', async () => {
    await two()
    const original = h.payload.find
    const seen: Record<string, unknown>[] = []
    h.payload.find = ((args: Record<string, unknown>) => {
      if (args.collection === 'users') seen.push(args)
      return original.call(h.payload, args as never)
    }) as never
    try {
      expect((await answerRest(h.sent[0]!.token, [0])).status).toBe(200)
    } finally {
      h.payload.find = original
    }
    expect(seen).toHaveLength(1)
    expect(seen[0]).toMatchObject({ pagination: false, limit: 1 })
  })
})
