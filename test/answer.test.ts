import { existsSync } from 'node:fs'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { configToSchema } from '@payloadcms/graphql'
import { commitTransaction, createLocalReq, initTransaction, killTransaction } from 'payload'
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'

import { keyedHash, sameHash } from '../src/crypto.js'
import { answerOffer, lookupOffer } from '../src/index.js'
import { withdrawSeam } from '../src/support.js'
import { startSite, withSite, type Site, type U } from './harness.js'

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
  await h?.stop()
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
    // On a site with one copy of the plugin, naming its collection gives the same answer as leaving it out.
    expect(await lookupOffer(await req(), token, 'invitations')).toEqual(local)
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
    await withSite({ enabled: false }, async (off) => {
      const user = await off.make('off@example.com', { staff: true })
      void user
      const res = await off.call('/invitations/offer', { body: { token: 'anything' } })
      expect(res).toMatchObject({ status: 404 })
      expect((await off.call('/invitations/answer', { body: { token: 'anything', accept: [] } })).status).toBe(404)
    })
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
    // A marker that no id, date, hash or stored field can hold by chance.
    const MARK = 'zq-host-reason-zq'
    h.rules.canAccept = ({ offers }) => (offers.some((o) => o.kind === 'captain') ? `${MARK}: this account is too young to lead a team.` : true)
    const made = await two()
    const token = h.sent[0]!.token
    const before = JSON.stringify(await h.stored(made.id))
    h.events.length = 0
    const plain = { error: 'not-allowed', message: 'This account can’t take these offers.' }
    // Someone who holds the link and isn't signed in.
    const held = await answerRest(token, [1])
    expect(held.status).toBe(403)
    expect(held.json).toEqual(plain)
    // The account itself, signed in, reads the very same thing.
    const own = await answerRest(token, [1], await h.login('dan@example.com'))
    expect(own.status).toBe(403)
    expect(own.text).toBe(held.text)
    expect(await answerOffer(await req(), { token, accept: [1] })).toMatchObject({ ok: false, status: 403, ...plain })
    // The host's words are nowhere: no response, stored row or event.
    const everywhere = held.text + own.text + (await h.raw('invitations')).join() + JSON.stringify(h.events)
    expect(everywhere).not.toContain(MARK)
    expect(everywhere).not.toMatch(/too young/)
    // Nothing changed: no grant, no event, the same stored row, and the link still works.
    expect(h.grants).toHaveLength(0)
    expect(h.events).toHaveLength(0)
    expect(JSON.stringify(await h.stored(made.id))).toBe(before)
    expect((await h.call('/invitations/offer', { body: { token } })).status).toBe(200)
    expect((await answerRest(token, [0])).status).toBe(200)
  })

  it('treats anything but an exact true from canAccept as a refusal', async () => {
    const made = await two()
    const token = h.sent[0]!.token
    const before = JSON.stringify(await h.stored(made.id))
    for (const verdict of [false, 1, 0, '', 'true', undefined, null, {}, [], Promise.resolve(false), Promise.resolve('true')]) {
      h.rules.canAccept = () => verdict
      const res = await answerRest(token, [0])
      expect(res.status).toBe(403)
      expect(res.json.error).toBe('not-allowed')
    }
    h.rules.canAccept = () => {
      throw new Error('boom')
    }
    const threw = await answerRest(token, [0])
    expect(threw.status).toBe(403)
    expect(threw.json.error).toBe('not-allowed')
    h.rules.canAccept = () => Promise.reject(new Error('boom later'))
    expect((await answerRest(token, [0])).status).toBe(403)
    expect(h.grants).toHaveLength(0)
    expect(JSON.stringify(await h.stored(made.id))).toBe(before)
    // An exact true, plain or from a promise, passes.
    h.rules.canAccept = () => Promise.resolve(true)
    expect((await answerRest(token, [0])).status).toBe(200)
    expect(h.grants).toHaveLength(1)
  })

  it('tells the person who answered that an offer was refused when grant throws, with no reason, and the link stays spent', async () => {
    const MARK = 'zq-grant-reason-zq'
    const made = await two()
    h.rules.grant = ({ kind }) => {
      if (kind === 'member') throw new Error(`${MARK}: the club is full`)
    }
    const res = await answerRest(h.sent[0]!.token, [0, 1])
    expect(res.status).toBe(200)
    // The whole reply: the refused offer carries a status and nothing else.
    expect(res.json).toEqual({ ok: true, answers: [{ index: 0, kind: 'member', status: 'refused' }, { index: 1, kind: 'captain', status: 'accepted' }] })
    expect(h.grants.map((g) => g.kind)).toEqual(['captain'])
    const row = (await h.stored(made.id))!
    expect(row.status).toBe('answered')
    // The record holds what the person chose, so the refused offer reads accepted there.
    expect(row.answers.map((a: { kind: string; status: string }) => [a.kind, a.status])).toEqual([['member', 'accepted'], ['captain', 'accepted']])
    const everywhere = res.text + JSON.stringify(h.events) + (await h.raw('invitations')).join()
    expect(everywhere).not.toContain(MARK)
    expect(everywhere).not.toMatch(/club is full/)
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

  it('tells the person the same through server code, with nothing of the error in the result', async () => {
    const MARK = 'zq-grant-reason-zq'
    await two()
    h.rules.grant = () => {
      throw new Error(`${MARK}: not for this account`)
    }
    const out = await answerOffer(await req(), { token: h.sent[0]!.token, accept: [1] })
    expect(out).toEqual({ ok: true, answers: [{ index: 0, kind: 'member', status: 'declined' }, { index: 1, kind: 'captain', status: 'refused' }] })
    expect(h.grants).toHaveLength(0)
  })

  it('shows staff and the audit trail the same thing whether grant went through or threw, while the person who answered is told', async () => {
    const MARK = 'zq-grant-reason-zq'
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
    // For example a host whose grant refuses an account a guardian has not approved.
    h.rules.grant = () => {
      throw new Error(`${MARK}: vetoed`)
    }
    h.events.length = 0
    const threwReply = await answerRest(h.sent[0]!.token, [0, 1])
    // The person who answered is told, with the same status code and no reason.
    expect(threwReply.status).toBe(grantedReply.status)
    expect(threwReply.json.answers.map((a: { status: string }) => a.status)).toEqual(['refused', 'refused'])
    expect(threwReply.text).not.toContain(MARK)
    expect(threwReply.text).not.toMatch(/vetoed/)
    expect(h.grants).toHaveLength(0)
    // Staff and the audit trail read exactly what they read when the grants went through.
    expect(await view(vetoed.id)).toBe(whenGranted)
    expect(whenGranted).not.toMatch(/refused|grant-threw|offerRefused/)
    const rows = (await h.raw('invitations')).join()
    expect(rows).not.toMatch(/refused|vetoed/)
    expect(rows).not.toContain(MARK)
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
      if (answered.ok) {
        // The answer won: the withdrawal was refused, the record is answered and the grant ran once.
        expect(withdrawn).not.toBeNull()
        expect([400, 409]).toContain(withdrawn!.status)
        expect(row!.status).toBe('answered')
        expect(h.grants).toHaveLength(1)
      } else {
        // The withdrawal won: the answer read as a dead link and nothing was granted.
        expect(answered).toMatchObject({ ok: false, error: 'invalid' })
        expect(withdrawn).toBeNull()
        expect(row!.status).toBe('withdrawn')
        expect(h.grants).toHaveLength(0)
      }
    }
  })
})

describe('a withdrawal that overlaps an answer', () => {
  type Out = { status: number | undefined; text: string }
  // A second site whose host has said it accepts writes with no transaction. A withdrawal with none is refused anywhere else.
  let open: Site
  let openAnn: U
  beforeAll(async () => {
    open = await startSite({ allowNoTransactions: true, limits: { link: { max: 10_000 }, send: { max: 10_000 } } })
    openAnn = await open.make('ann@example.com', { staff: true, nick: 'Ann' })
    await open.make('dan@example.com')
  })
  afterAll(async () => {
    await open?.stop()
  })
  const main = () => ({ s: h, staff: ann })
  const allowing = () => ({ s: open, staff: openAnn })
  const ways: [string, boolean, () => { s: Site; staff: U }, (s: Site, staff: U, id: unknown) => Promise<Out>][] = [
    [
      'through the Local API inside Payload’s transaction',
      true,
      main,
      async (s, staff, id) => {
        const e = await s.refused(s.payload.update({ collection: 'invitations' as never, id: id as never, data: { status: 'withdrawn' } as never, user: s.as(staff), overrideAccess: false }))
        return { status: e ? e.status : 200, text: e?.message ?? '' }
      },
    ],
    [
      'through the Local API with no transaction, on a site that allows that',
      false,
      allowing,
      async (s, staff, id) => {
        const e = await s.refused(s.payload.update({ collection: 'invitations' as never, id: id as never, data: { status: 'withdrawn' } as never, user: s.as(staff), overrideAccess: false, disableTransaction: true }))
        return { status: e ? e.status : 200, text: e?.message ?? '' }
      },
    ],
    [
      'over REST',
      true,
      main,
      async (s, _staff, id) => {
        const res = await s.call(`/invitations/${id}`, { method: 'PATCH', body: { status: 'withdrawn' }, token: await s.login('ann@example.com') })
        return { status: res.status, text: res.text }
      },
    ],
  ]

  it.each(ways)('is refused with a 409 and leaves the granted invitation as it was, %s, four rounds', async (_name, inTransaction, site, withdraw) => {
    const { s, staff } = site()
    const db = s.payload.db as unknown as { beginTransaction: (...a: unknown[]) => Promise<unknown> }
    const begin = db.beginTransaction
    for (let round = 0; round < 4; round++) {
      await s.wipe()
      const made = await s.invite(staff, { email: 'dan@example.com', offers: [{ kind: 'member' }] })
      const token = s.sent[0]!.token
      s.events.length = 0
      // Hold the withdrawal after it has read the waiting record and passed its check, and before it writes.
      let reached!: () => void
      const atWrite = new Promise<void>((resolve) => (reached = resolve))
      let release!: () => void
      const gate = new Promise<void>((resolve) => (release = resolve))
      let held = 0
      let began = 0
      withdrawSeam.beforeWrite = async () => {
        held++
        reached()
        await gate
      }
      db.beginTransaction = (...a: unknown[]) => {
        began++
        return begin.apply(db, a)
      }
      try {
        const pending = withdraw(s, staff, made.id)
        await Promise.race([atWrite, pending.then((out) => Promise.reject(new Error(`the withdrawal ended before its write: ${out.status}`)))])
        // While it waits, the person answers and the grant goes through.
        expect(await answerOffer(await createLocalReq({}, s.payload), { token, accept: [0] })).toEqual({ ok: true, answers: [{ index: 0, kind: 'member', status: 'accepted' }] })
        expect(s.grants).toHaveLength(1)
        const afterAnswer = JSON.stringify(await s.stored(made.id))
        release()
        const out = await pending
        expect(held).toBe(1)
        expect(began > 0).toBe(inTransaction)
        // The status, the reason, and nothing changed.
        expect(out.status).toBe(409)
        expect(out.text).toMatch(/stopped waiting before the withdrawal reached it/)
        expect(out.text).not.toMatch(/dan@example/)
        expect(JSON.stringify(await s.stored(made.id))).toBe(afterAnswer)
        const row = (await s.stored(made.id))!
        expect(row.status).toBe('answered')
        expect(row.tokenHash ?? null).toBeNull()
        expect(row.liveKey).toBe(`closed:${made.id}`)
        expect(row.answers.map((a: { status: string }) => a.status)).toEqual(['accepted'])
        expect(row.history.map((x: { what: string }) => x.what)).toEqual(['created', 'sent', 'answered', 'offer accepted: member'])
        expect(s.events.map((e) => e.type)).toEqual(['answered', 'offerAccepted'])
        expect(s.grants).toHaveLength(1)
      } finally {
        withdrawSeam.beforeWrite = undefined
        db.beginTransaction = begin
        release()
      }
    }
  })

  it('still withdraws a waiting invitation with no transaction, on a site that allows that, and clears the hash', async () => {
    await open.wipe()
    const made = await open.invite(openAnn, { email: 'dan@example.com', offers: [{ kind: 'member' }] })
    const token = open.sent[0]!.token
    await open.payload.update({ collection: 'invitations' as never, id: made.id, data: { status: 'withdrawn' } as never, user: open.as(openAnn), overrideAccess: false, disableTransaction: true })
    const row = (await open.stored(made.id))!
    expect(row.status).toBe('withdrawn')
    expect(row.tokenHash ?? null).toBeNull()
    expect(row.history.map((x: { what: string }) => x.what)).toEqual(['created', 'sent', 'withdrawn'])
    expect(await answerOffer(await createLocalReq({}, open.payload), { token, accept: [0] })).toMatchObject({ ok: false, error: 'invalid' })
    expect(open.grants).toHaveLength(0)
  })
})

describe('the test harness', () => {
  it('stops a site and removes the folder it recorded when the work throws, and touches no other folder', async () => {
    const neighbor = await mkdtemp(join(tmpdir(), 'invitations-test-neighbor-'))
    let folder = ''
    try {
      await expect(
        withSite({}, async (site) => {
          folder = site.folder
          expect(existsSync(folder)).toBe(true)
          throw new Error('the test failed here')
        }),
      ).rejects.toThrow('the test failed here')
      expect(folder).not.toBe('')
      expect(existsSync(folder)).toBe(false)
      expect(existsSync(neighbor)).toBe(true)
    } finally {
      await rm(neighbor, { recursive: true, force: true })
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
    await withSite({ secret: 'a-different-secret' }, async (own) => {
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
    })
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

describe('accounts on a users collection that verifies email', () => {
  it('gives an offer only to an account whose address is confirmed, and keeps the link alive until it is', async () => {
    await withSite(
      { limits: { link: { max: 10_000 }, send: { max: 10_000 } } },
      async (site) => {
        const staff = await site.make('staff@example.com', { staff: true, _verified: true })
        const held = await site.make('held@example.com')
        expect((await site.payload.findByID({ collection: 'users', id: held.id as never, overrideAccess: true }))._verified).toBe(false)
        await site.invite(staff, { email: 'held@example.com' })
        const token = site.sent[0]!.token
        const rest = await site.call('/invitations/answer', { body: { token, accept: [0] } })
        expect(rest.status).toBe(409)
        expect(rest.json.error).toBe('unverified')
        expect(await answerOffer(await createLocalReq({}, site.payload), { token, accept: [0] })).toMatchObject({ ok: false, error: 'unverified' })
        expect(site.grants).toHaveLength(0)
        expect(site.events.filter((e) => e.type === 'answered')).toHaveLength(0)
        expect((await site.call('/invitations/offer', { body: { token } })).status).toBe(200)

        await site.payload.update({ collection: 'users', id: held.id as never, data: { _verified: true } as never, overrideAccess: true })
        const ok = await site.call('/invitations/answer', { body: { token, accept: [0] } })
        expect(ok.status).toBe(200)
        expect(site.grants).toEqual([expect.objectContaining({ kind: 'member', user: String(held.id) })])
      },
      { verify: true },
    )
  })

  it('records a decline with no account when the account at the address is unconfirmed', async () => {
    await withSite(
      { limits: { link: { max: 10_000 }, send: { max: 10_000 } } },
      async (site) => {
        const staff = await site.make('staff@example.com', { staff: true, _verified: true })
        await site.make('held@example.com')
        const inv = await site.invite(staff, { email: 'held@example.com' })
        const res = await site.call('/invitations/answer', { body: { token: site.sent[0]!.token, accept: [] } })
        expect(res.status).toBe(200)
        expect((await site.stored(inv.id))!.user ?? null).toBeNull()
        expect(site.events.filter((e) => e.type === 'answered').map((e) => (e as { actor?: unknown }).actor)).toEqual([null])
        expect(site.grants).toHaveLength(0)
      },
      { verify: true },
    )
  })

  it('treats an account with no `_verified` value as unconfirmed, as after verify was turned on over older sign-ups', async () => {
    await withSite(
      { limits: { link: { max: 10_000 }, send: { max: 10_000 } } },
      async (site) => {
        const staff = await site.make('staff@example.com', { staff: true, _verified: true })
        const old = await site.make('old@example.com')
        const users = (site.payload.db as unknown as { collections: Record<string, { updateOne: (f: object, u: object) => Promise<unknown> }> }).collections.users!
        await users.updateOne({ _id: old.id }, { $unset: { _verified: 1 } })
        expect((await site.payload.findByID({ collection: 'users', id: old.id as never, overrideAccess: true }))._verified ?? null).toBeNull()
        await site.invite(staff, { email: 'old@example.com' })
        const token = site.sent[0]!.token
        const res = await site.call('/invitations/answer', { body: { token, accept: [0] } })
        expect(res.status).toBe(409)
        expect(res.json.error).toBe('unverified')
        expect(site.grants).toHaveLength(0)
        expect((await site.call('/invitations/offer', { body: { token } })).status).toBe(200)
      },
      { verify: true },
    )
  })

  it('matches on the address alone when the users collection does not verify email', async () => {
    // The main site has no `auth.verify`. A stray `_verified: false` in a row changes nothing there.
    await h.invite(ann, { email: 'dan@example.com' })
    await h.payload.db.updateOne({ collection: 'users', where: { id: { equals: dan.id } }, data: { _verified: false } as never })
    const res = await h.call('/invitations/answer', { body: { token: h.sent[0]!.token, accept: [0] } })
    expect(res.status).toBe(200)
    expect(h.grants).toEqual([expect.objectContaining({ user: String(dan.id) })])
  })
})
