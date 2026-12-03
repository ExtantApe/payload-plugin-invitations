import { configToSchema } from '@payloadcms/graphql'
import { graphql, printSchema } from 'graphql'
import { commitTransaction, createLocalReq, initTransaction, killTransaction } from 'payload'
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'

import { invitations } from '../src/index.js'
import { startSite, withSite, type Site, type U } from './harness.js'

let h: Site
let ann: U // staff
let ben: U // a member, not staff
let team: { id: string | number }

beforeAll(async () => {
  h = await startSite()
  ann = await h.make('ann@example.com', { staff: true, nick: 'Ann' })
  ben = await h.make('ben@example.com')
  team = (await h.payload.create({ collection: 'teams', data: { name: 'Pond keepers' } as never })) as never
})
afterAll(async () => {
  await h?.stop()
})
beforeEach(() => h.wipe())

/** What the user can list. A refusal is an empty list: either way they see nothing. */
const find = async (user: U | null): Promise<{ totalDocs: number; docs: unknown[] }> => {
  try {
    return await h.payload.find({ collection: 'invitations' as never, user: user ? h.as(user) : undefined, overrideAccess: false, pagination: false })
  } catch (e) {
    expect((e as { status?: number }).status).toBe(403)
    return { totalDocs: 0, docs: [] }
  }
}

describe('sending an invitation', () => {
  it('saves it, stamps the server fields and calls send once with the link', async () => {
    const made = await h.invite(ann, { email: '  DAN@example.com ', name: 'Dan', note: 'Welcome!' })
    expect(made.status).toBe('pending')
    expect(made.email).toBe('dan@example.com')
    expect(String((made.invitedBy as { id?: unknown })?.id ?? made.invitedBy)).toBe(String(ann.id))
    const days = (new Date(made.expires).getTime() - Date.now()) / 86_400_000
    expect(days).toBeGreaterThan(6.99)
    expect(days).toBeLessThan(7.01)
    expect(made.offers[0].label).toBe('Member of the club')
    // The email goes out after the save is committed, so the copy the save returns was made before it.
    expect(made.history.map((x: { what: string }) => x.what)).toEqual(['created'])
    expect(h.sent).toHaveLength(1)
    expect(h.sent[0]!.to).toBe('dan@example.com')
    expect(h.sent[0]!.token).toMatch(/^[A-Za-z0-9_-]{32}$/)
    expect(h.sent[0]!.url.startsWith('https://club.example/invite?token=')).toBe(true)
    const row = await h.stored(made.id)
    expect(row!.history.map((x: { what: string }) => x.what)).toEqual(['created', 'sent'])
  })

  it('ignores server fields the sender tries to set, and the label the sender makes up', async () => {
    const made = await h.invite(ann, {
      status: 'answered',
      expires: '2099-01-01T00:00:00.000Z',
      invitedBy: ben.id,
      user: ben.id,
      tokenHash: 'a'.repeat(64),
      answers: [{ kind: 'member', status: 'accepted' }],
      offers: [{ kind: 'member', label: 'Owner of everything' }],
    })
    const row = await h.stored(made.id)
    expect(row!.status).toBe('pending')
    expect(new Date(row!.expires).getFullYear()).toBeLessThan(2090)
    expect(String(row!.invitedBy)).toBe(String(ann.id))
    expect(row!.user ?? null).toBeNull()
    expect(row!.answers).toEqual([])
    expect(row!.tokenHash).toMatch(/^[0-9a-f]{64}$/)
    expect(row!.tokenHash).not.toBe('a'.repeat(64))
    expect(row!.offers[0].label).toBe('Member of the club')
  })

  it('refuses a bad invitation with a plain reason', async () => {
    const reason = async (data: Record<string, unknown>) => (await h.refused(h.invite(ann, data)))?.message ?? ''
    expect(await reason({ email: 'ann@example.com' })).toMatch(/own address/)
    expect(await reason({ email: 'not-an-address' })).not.toBe('')
    expect(await reason({ offers: [] })).not.toBe('')
    expect(await reason({ offers: [{ kind: 'emperor' }] })).toMatch(/isn’t one this site makes/)
    expect(await reason({ offers: [{ kind: 'captain' }] })).toMatch(/needs a target/)
    expect(await reason({ offers: [{ kind: 'captain', target: { relationTo: 'users', value: ben.id } }] })).toMatch(/needs a target/)
    expect(await reason({ offers: [{ kind: 'captain', target: { relationTo: 'teams', value: '0123456789abcdef01234567' } }] })).toMatch(/wasn’t found/)
    expect(h.sent).toHaveLength(0)
    expect((await find(ann)).totalDocs).toBe(0)
    // A real target is accepted.
    const ok = await h.invite(ann, { offers: [{ kind: 'captain', target: { relationTo: 'teams', value: team.id } }] })
    expect(ok.offers[0].target.relationTo).toBe('teams')
  })

  it('allows one waiting invitation per address, until it is withdrawn', async () => {
    const first = await h.invite(ann, { email: 'eve@example.com' })
    const again = await h.refused(h.invite(ann, { email: 'EVE@example.com' }))
    expect(again?.status).toBe(409)
    await h.payload.update({ collection: 'invitations' as never, id: first.id, data: { status: 'withdrawn' } as never, user: h.as(ann), overrideAccess: false })
    await h.invite(ann, { email: 'eve@example.com' })
  })

  it('keeps the invitation waiting when send throws, and says so in the history and the audit trail', async () => {
    h.rules.send = () => {
      throw new Error('mail server down')
    }
    const made = await h.invite(ann, {})
    const row = await h.stored(made.id)
    expect(row!.status).toBe('pending')
    expect(row!.history.map((x: { what: string }) => x.what)).toEqual(['created', 'sending failed'])
    expect(h.events.map((e) => e.type)).toEqual(['created', 'sendFailed'])
    expect(JSON.stringify(h.events)).not.toMatch(/mail server down/)
  })

  it('does not undo the step when onEvent throws', async () => {
    h.rules.onEvent = () => {
      throw new Error('audit log down')
    }
    const made = await h.invite(ann, {})
    expect((await h.stored(made.id))!.status).toBe('pending')
    expect(h.sent).toHaveLength(1)
  })

  it('sends events without a token, hash or free text', async () => {
    await h.invite(ann, { note: 'a private note' })
    expect(h.events.map((e) => e.type)).toEqual(['created', 'sent'])
    const text = JSON.stringify(h.events)
    expect(text).not.toContain(h.sent[0]!.token)
    expect(text).not.toMatch(/tokenHash|private note|dan@/)
    expect(h.events[0]!.actor).toBe(ann.id)
  })
})

describe('who may send, through every route', () => {
  it('Local API: signed out is refused with 401, a non-staff user with 403, staff pass', async () => {
    expect((await h.refused(h.invite(null, {})))?.status).toBe(401)
    expect((await h.refused(h.invite(ben, {})))?.status).toBe(403)
    expect(h.sent).toHaveLength(0)
    await h.invite(ann, {})
    expect(h.sent).toHaveLength(1)
  })

  it('fails closed unless canInvite returns exactly true', async () => {
    for (const answer of ['true', 1, undefined, null, {}, [true]]) {
      h.rules.canInvite = () => answer
      expect((await h.refused(h.invite(ann, {})))?.status).toBe(403)
    }
    h.rules.canInvite = () => {
      throw new Error('boom')
    }
    expect((await h.refused(h.invite(ann, {})))?.status).toBe(403)
    h.rules.canInvite = () => Promise.reject(new Error('boom'))
    expect((await h.refused(h.invite(ann, {})))?.status).toBe(403)
    expect(h.sent).toHaveLength(0)
    expect((await find(ann)).totalDocs).toBe(0)
  })

  it('has no way to send with no canInvite function', async () => {
    await withSite({ canInvite: undefined }, async (quiet) => {
      const staff = await quiet.make('zed@example.com', { staff: true })
      expect((await quiet.refused(quiet.invite(staff, {})))?.status).toBe(403)
    })
  })

  it('REST: signed out 401, a non-staff user 403, staff 201', async () => {
    const body = { email: 'rest@example.com', offers: [{ kind: 'member' }] }
    expect((await h.call('/invitations', { body })).status).toBe(401)
    expect((await h.call('/invitations', { body, token: await h.login('ben@example.com') })).status).toBe(403)
    expect(h.sent).toHaveLength(0)
    const ok = await h.call('/invitations', { body, token: await h.login('ann@example.com') })
    expect(ok.status).toBe(201)
    expect(h.sent).toHaveLength(1)
  })

  it('GraphQL: a non-staff user and signed out are refused, staff pass', async () => {
    const { schema } = configToSchema(h.payload.config)
    const mutation = `mutation { createInvitation(data: { email: "gql@example.com", offers: [{ kind: member }] }) { id status } }`
    const run = async (user?: U) => (await graphql({ schema, source: mutation, contextValue: { req: await h.gqlReq(user) } })) as { errors?: unknown[]; data?: { createInvitation?: { status: string } } }
    expect((await run()).errors?.length).toBeGreaterThan(0)
    expect((await run(ben)).errors?.length).toBeGreaterThan(0)
    expect(h.sent).toHaveLength(0)
    const ok = await run(ann)
    expect(ok.errors).toBeUndefined()
    expect(ok.data?.createInvitation?.status).toBe('pending')
    expect(h.sent).toHaveLength(1)
  })

  it('refuses a create the host calls read-only, and a create when the plugin is off, even from server code', async () => {
    h.rules.readOnly = true
    expect((await h.refused(h.invite(ann, {})))?.status).toBe(403)
    expect((await h.refused(h.invite(null, {}, { overrideAccess: true })))?.message).toMatch(/read-only/)
    h.rules.readOnly = false
    await withSite({ enabled: false }, async (off) => {
      const staff = await off.make('off@example.com', { staff: true })
      expect(await off.refused(off.invite(staff, {}))).not.toBeNull()
      expect((await off.refused(off.invite(null, {}, { overrideAccess: true })))?.message).toMatch(/turned off/)
      expect(off.sent).toHaveLength(0)
    })
  })

  it('refuses a duplicate, over Local, REST and GraphQL', async () => {
    const made = await h.invite(ann, {})
    expect((await h.refused(h.payload.create({ collection: 'invitations' as never, data: {} as never, duplicateFromID: made.id as never, user: h.as(ann), overrideAccess: false } as never)))?.message).toMatch(/duplicated/)
    expect(Object.keys(configToSchema(h.payload.config).schema.getMutationType()!.getFields()).filter((n) => /^duplicateInvitation/.test(n))).toEqual([])
    const rest = await h.call(`/invitations/${made.id}/duplicate`, { token: await h.login('ann@example.com') })
    expect(rest.status).not.toBe(201)
  })
})

describe('what is stored and what is read', () => {
  it('stores only a keyed hash, and the plain token appears nowhere in the database or any response', async () => {
    const rest = await h.call('/invitations', { body: { email: 'hash@example.com', offers: [{ kind: 'member' }] }, token: await h.login('ann@example.com') })
    const token = h.sent[0]!.token
    expect(rest.text).not.toContain(token)
    expect(rest.text).not.toContain('tokenHash')
    for (const slug of ['invitations', 'invitations-limits']) for (const doc of await h.raw(slug)) expect(doc).not.toContain(token)
    const row = await h.stored(rest.json.doc.id)
    expect(row!.tokenHash).toMatch(/^[0-9a-f]{64}$/)
    expect(row!.tokenHash).not.toBe(token)
  })

  it('never returns a hash, over Local, REST or GraphQL, even for staff or with access overridden', async () => {
    const made = await h.invite(ann, {})
    const token = await h.login('ann@example.com')
    const local = await find(ann)
    expect(JSON.stringify(local)).not.toMatch(/tokenHash/)
    expect(JSON.stringify(await h.payload.find({ collection: 'invitations' as never, overrideAccess: true }))).not.toMatch(/tokenHash/)
    expect(JSON.stringify(await h.payload.findByID({ collection: 'invitations' as never, id: made.id, overrideAccess: true }))).not.toMatch(/tokenHash/)
    const rest = await h.call(`/invitations/${made.id}`, { method: 'GET', token })
    expect(rest.status).toBe(200)
    expect(rest.text).not.toMatch(/tokenHash/)
    const list = await h.call('/invitations?depth=0', { method: 'GET', token })
    expect(list.text).not.toMatch(/tokenHash/)
    const { schema } = configToSchema(h.payload.config)
    const q = `query { Invitation(id: "${made.id}") { id tokenHash } }`
    const viaGql = (await graphql({ schema, source: q, contextValue: { req: await h.gqlReq(ann) } })) as { data?: { Invitation?: { tokenHash?: unknown } } }
    expect(viaGql.data?.Invitation?.tokenHash ?? null).toBeNull()
    // Asking for the hash by name through the REST select is refused too.
    const selected = await h.call(`/invitations/${made.id}?select[tokenHash]=true`, { method: 'GET', token })
    expect(selected.text).not.toMatch(/[0-9a-f]{64}/)
  })

  it('shows records only to those canManage passes, over Local, REST and GraphQL', async () => {
    const made = await h.invite(ann, { email: 'read@example.com' })
    expect((await find(ben)).totalDocs).toBe(0)
    expect((await find(null)).totalDocs).toBe(0)
    expect((await find(ann)).totalDocs).toBe(1)
    expect(await h.refused(h.payload.findByID({ collection: 'invitations' as never, id: made.id, user: h.as(ben), overrideAccess: false }))).not.toBeNull()
    expect(await h.refused(h.payload.findByID({ collection: 'invitations' as never, id: made.id, overrideAccess: false }))).not.toBeNull()
    expect((await h.call(`/invitations/${made.id}`, { method: 'GET', token: await h.login('ben@example.com') })).status).toBeGreaterThanOrEqual(400)
    expect((await h.call(`/invitations/${made.id}`, { method: 'GET' })).status).toBeGreaterThanOrEqual(400)
    const list = await h.call('/invitations', { method: 'GET', token: await h.login('ben@example.com') })
    expect(list.json.docs ?? []).toHaveLength(0)
    const { schema } = configToSchema(h.payload.config)
    const q = `query { Invitations { docs { id email } } }`
    const asBen = (await graphql({ schema, source: q, contextValue: { req: await h.gqlReq(ben) } })) as { data?: { Invitations?: { docs: unknown[] } }; errors?: unknown[] }
    expect(asBen.data?.Invitations?.docs ?? []).toHaveLength(0)
    const asAnn = (await graphql({ schema, source: q, contextValue: { req: await h.gqlReq(ann) } })) as { data?: { Invitations?: { docs: unknown[] } } }
    expect(asAnn.data?.Invitations?.docs).toHaveLength(1)
  })

  it('fails closed unless canManage returns exactly true', async () => {
    const made = await h.invite(ann, {})
    for (const answer of ['true', 1, undefined]) {
      h.rules.canManage = () => answer
      expect((await find(ann)).totalDocs).toBe(0)
      expect(await h.refused(h.payload.findByID({ collection: 'invitations' as never, id: made.id, user: h.as(ann), overrideAccess: false }))).not.toBeNull()
    }
    h.rules.canManage = () => {
      throw new Error('boom')
    }
    expect((await find(ann)).totalDocs).toBe(0)
  })

  it('reads a waiting record past its date as expired, and writes nothing', async () => {
    const made = await h.invite(ann, {})
    await h.payload.db.updateOne({ collection: 'invitations' as never, id: made.id, data: { expires: new Date(Date.now() - 1000).toISOString() } })
    const seen = (await find(ann)).docs[0] as unknown as { status: string }
    expect(seen.status).toBe('expired')
    expect((await h.stored(made.id))!.status).toBe('pending')
    const refused = await h.refused(h.payload.update({ collection: 'invitations' as never, id: made.id, data: { status: 'withdrawn' } as never, user: h.as(ann), overrideAccess: false }))
    expect(refused?.status).toBe(400)
  })
})

describe('the lock after send', () => {
  const attempt = {
    email: 'changed@example.com',
    name: 'Changed',
    note: 'Changed',
    offers: [{ kind: 'member' }, { kind: 'member' }],
    status: 'answered',
    expires: '2099-01-01T00:00:00.000Z',
    user: '0123456789abcdef01234567',
    answers: [{ kind: 'member', status: 'accepted' }],
    history: [{ what: 'nothing happened' }],
    tokenHash: 'b'.repeat(64),
    answeredAt: '2030-01-01T00:00:00.000Z',
  }
  const snapshot = async (id: unknown) => {
    const { updatedAt: _u, ...row } = (await h.stored(id))!
    return JSON.stringify(row)
  }

  it('refuses every edit through Local, REST, GraphQL and server code, and nothing changes', async () => {
    const made = await h.invite(ann, { name: 'Dan', note: 'Hello' })
    const before = await snapshot(made.id)
    const local = await h.refused(h.payload.update({ collection: 'invitations' as never, id: made.id, data: attempt as never, user: h.as(ann), overrideAccess: false }))
    expect(local?.status).toBe(400)
    expect(local?.message).toMatch(/can only be withdrawn/)
    expect(await snapshot(made.id)).toBe(before)
    const server = await h.refused(h.payload.update({ collection: 'invitations' as never, id: made.id, data: attempt as never, overrideAccess: true }))
    expect(server?.status).toBe(400)
    expect(await snapshot(made.id)).toBe(before)
    const token = await h.login('ann@example.com')
    const rest = await h.call(`/invitations/${made.id}`, { method: 'PATCH', token, body: attempt })
    expect(rest.status).toBe(400)
    expect(rest.text).toMatch(/can only be withdrawn/)
    expect(await snapshot(made.id)).toBe(before)
    const { schema } = configToSchema(h.payload.config)
    const m = `mutation { updateInvitation(id: "${made.id}", data: { email: "changed@example.com", name: "Changed", status: answered }) { id } }`
    const gql = (await graphql({ schema, source: m, contextValue: { req: await h.gqlReq(ann) } })) as { errors?: { message: string }[] }
    expect(gql.errors?.[0]?.message).toMatch(/can only be withdrawn/)
    expect(await snapshot(made.id)).toBe(before)
  })

  it('lets staff withdraw, clears the hash and stops the link at once', async () => {
    const made = await h.invite(ann, {})
    const token = h.sent[0]!.token
    expect(((await (await import('../src/index.js')).lookupOffer(await h.gqlReq(), token)) as { ok: boolean }).ok).toBe(true)
    h.events.length = 0
    const out = (await h.payload.update({ collection: 'invitations' as never, id: made.id, data: { status: 'withdrawn', email: 'x@example.com' } as never, user: h.as(ann), overrideAccess: false })) as unknown as Record<string, any>
    expect(out.status).toBe('withdrawn')
    const row = await h.stored(made.id)
    expect(row!.status).toBe('withdrawn')
    expect(row!.tokenHash ?? null).toBeNull()
    expect(row!.email).toBe('new@example.com')
    expect(row!.history.map((x: { what: string }) => x.what)).toEqual(['created', 'sent', 'withdrawn'])
    expect(h.events.map((e) => e.type)).toEqual(['withdrawn'])
    const gone = await (await import('../src/index.js')).lookupOffer(await h.gqlReq(), token)
    expect(gone).toMatchObject({ ok: false, error: 'invalid' })
    // And again is refused with 400.
    const twice = await h.refused(h.payload.update({ collection: 'invitations' as never, id: made.id, data: { status: 'withdrawn' } as never, user: h.as(ann), overrideAccess: false }))
    expect(twice?.status).toBe(400)
  })

  it('refuses a withdrawal from a non-staff user, signed out, read-only and from the wrong status, over REST and GraphQL too', async () => {
    const made = await h.invite(ann, {})
    const withdraw = (user: U | null) => h.refused(h.payload.update({ collection: 'invitations' as never, id: made.id, data: { status: 'withdrawn' } as never, user: user ? h.as(user) : undefined, overrideAccess: false }))
    expect(await withdraw(ben)).not.toBeNull()
    expect(await withdraw(null)).not.toBeNull()
    h.rules.readOnly = true
    expect(await withdraw(ann)).not.toBeNull()
    h.rules.readOnly = false
    expect((await h.call(`/invitations/${made.id}`, { method: 'PATCH', body: { status: 'withdrawn' } })).status).toBeGreaterThanOrEqual(400)
    expect((await h.call(`/invitations/${made.id}`, { method: 'PATCH', body: { status: 'withdrawn' }, token: await h.login('ben@example.com') })).status).toBeGreaterThanOrEqual(400)
    const { schema } = configToSchema(h.payload.config)
    const m = `mutation { updateInvitation(id: "${made.id}", data: { status: withdrawn }) { id } }`
    expect(((await graphql({ schema, source: m, contextValue: { req: await h.gqlReq(ben) } })) as { errors?: unknown[] }).errors?.length).toBeGreaterThan(0)
    expect((await h.stored(made.id))!.status).toBe('pending')
    // Through REST, staff can.
    expect((await h.call(`/invitations/${made.id}`, { method: 'PATCH', body: { status: 'withdrawn' }, token: await h.login('ann@example.com') })).status).toBe(200)
    // An answered record can't be withdrawn.
    const second = await h.invite(ann, { email: 'zoe@example.com' })
    await h.payload.db.updateOne({ collection: 'invitations' as never, id: second.id, data: { status: 'answered' } })
    expect((await h.refused(h.payload.update({ collection: 'invitations' as never, id: second.id, data: { status: 'withdrawn' } as never, user: h.as(ann), overrideAccess: false })))?.status).toBe(400)
  })

  it('lets the sender withdraw their own invitation, though they can’t read it, and answers with the id and status only', async () => {
    h.rules.canInvite = () => true
    const made = await h.invite(ben, { note: 'Private note' })
    const out = (await h.payload.update({ collection: 'invitations' as never, id: made.id, data: { status: 'withdrawn' } as never, user: h.as(ben), overrideAccess: false })) as unknown as Record<string, unknown>
    expect(out).toEqual({ id: made.id, status: 'withdrawn' })
    expect((await h.stored(made.id))!.status).toBe('withdrawn')
    const second = await h.invite(ben, { email: 'zed@example.com', note: 'Private note' })
    const rest = await h.call(`/invitations/${second.id}`, { method: 'PATCH', body: { status: 'withdrawn' }, token: await h.login('ben@example.com') })
    expect(rest.status).toBe(200)
    expect(rest.json.doc).toEqual({ id: second.id, status: 'withdrawn' })
    expect(rest.text).not.toMatch(/zed@example\.com|Private note|history|invitedBy/)
    // Staff, who may read it, get the record back.
    const third = await h.invite(ben, { email: 'yan@example.com' })
    const staff = await h.call(`/invitations/${third.id}`, { method: 'PATCH', body: { status: 'withdrawn' }, token: await h.login('ann@example.com') })
    expect(staff.json.doc.email).toBe('yan@example.com')
  })

  it('deletes only when canDelete says exactly true, and never by a bulk query', async () => {
    const made = await h.invite(ann, {})
    const del = () => h.refused(h.payload.delete({ collection: 'invitations' as never, id: made.id, user: h.as(ann), overrideAccess: false }))
    expect(await del()).not.toBeNull()
    expect((await h.call(`/invitations/${made.id}`, { method: 'DELETE', token: await h.login('ann@example.com') })).status).toBeGreaterThanOrEqual(400)
    h.deleteOn.value = true
    expect(await h.refused(h.payload.delete({ collection: 'invitations' as never, id: made.id, user: h.as(ben), overrideAccess: false }))).not.toBeNull()
    const bulk = await h.payload.delete({ collection: 'invitations' as never, where: { id: { exists: true } }, user: h.as(ann), overrideAccess: false }).catch(() => null)
    expect((bulk as { docs?: unknown[] } | null)?.docs ?? []).toHaveLength(0)
    expect(await h.stored(made.id)).not.toBeNull()
    expect(await del()).toBeNull()
    expect(await h.stored(made.id)).toBeNull()
  })
})

describe('an update is never a way to read', () => {
  const secrets = /eve@example\.com|Private note|Eve Q|history|invitedBy|expires/
  const gqlUpdate = async (user: U, id: unknown, data: string) => {
    const { schema } = configToSchema(h.payload.config)
    const source = `mutation { updateInvitation(id: "${id}", data: ${data}) { id email name note status expires history { what } } }`
    return (await graphql({ schema, source, contextValue: { req: await h.gqlReq(user) } })) as { errors?: { message: string }[]; data?: { updateInvitation?: Record<string, unknown> | null } | null }
  }

  it('gives someone who may invite nothing back from an empty or made-up update of another sender’s record, over Local, REST and GraphQL', async () => {
    const made = await h.invite(ann, { email: 'eve@example.com', name: 'Eve Q', note: 'Private note' })
    h.rules.canInvite = () => true
    const before = JSON.stringify(await h.stored(made.id))
    const benToken = await h.login('ben@example.com')
    for (const body of [{}, { name: 'x' }, { status: 'pending' }, { status: 'withdrawn' }]) {
      const local = await h.refused(h.payload.update({ collection: 'invitations' as never, id: made.id, data: body as never, user: h.as(ben), overrideAccess: false }))
      expect(local?.status).toBe(403)
      expect(local?.message ?? '').not.toMatch(secrets)
      const rest = await h.call(`/invitations/${made.id}`, { method: 'PATCH', body, token: benToken })
      expect(rest.status).toBe(403)
      expect(rest.text).not.toMatch(secrets)
    }
    for (const data of ['{}', '{ name: "x" }', '{ status: withdrawn }']) {
      const gql = await gqlUpdate(ben, made.id, data)
      expect(gql.errors?.length).toBeGreaterThan(0)
      expect(JSON.stringify(gql)).not.toMatch(secrets)
    }
    // A bulk update is no way in either.
    const bulk = await h.payload.update({ collection: 'invitations' as never, where: { id: { exists: true } }, data: {} as never, user: h.as(ben), overrideAccess: false }).catch((e: { status?: number }) => e)
    expect(JSON.stringify(bulk)).not.toMatch(secrets)
    expect(JSON.stringify(await h.stored(made.id))).toBe(before)
  })

  it('refuses an update that is not a withdrawal on the sender’s own record, with no record data, and changes nothing', async () => {
    h.rules.canInvite = () => true
    const made = await h.invite(ben, { email: 'eve@example.com', name: 'Eve Q', note: 'Private note' })
    const before = JSON.stringify(await h.stored(made.id))
    const benToken = await h.login('ben@example.com')
    for (const body of [{}, { name: 'x' }, { status: 'pending' }, { status: 'answered' }]) {
      const local = await h.refused(h.payload.update({ collection: 'invitations' as never, id: made.id, data: body as never, user: h.as(ben), overrideAccess: false }))
      expect(local?.status).toBe(400)
      expect(local?.message).toMatch(/can only be withdrawn/)
      const rest = await h.call(`/invitations/${made.id}`, { method: 'PATCH', body, token: benToken })
      expect(rest.status).toBe(400)
      expect(rest.text).toMatch(/can only be withdrawn/)
      expect(rest.text).not.toMatch(secrets)
    }
    const gql = await gqlUpdate(ben, made.id, '{}')
    expect(gql.errors?.[0]?.message).toMatch(/can only be withdrawn/)
    expect(JSON.stringify(gql)).not.toMatch(secrets)
    expect(JSON.stringify(await h.stored(made.id))).toBe(before)
    // The withdrawal itself answers with the id and status over GraphQL too.
    const out = await gqlUpdate(ben, made.id, '{ status: withdrawn }')
    expect(out.data?.updateInvitation).toMatchObject({ status: 'withdrawn', email: null, name: null, note: null, expires: null, history: null })
    expect((await h.stored(made.id))!.status).toBe('withdrawn')
  })
})

describe('who may withdraw', () => {
  it('refuses someone who may invite and did not send it, over Local, REST and GraphQL, and the link keeps working', async () => {
    const made = await h.invite(ann, { email: 'eve@example.com' })
    const token = h.sent[0]!.token
    const asked: string[] = []
    h.rules.canInvite = ({ operation }) => {
      asked.push(operation)
      return true
    }
    const local = await h.refused(h.payload.update({ collection: 'invitations' as never, id: made.id, data: { status: 'withdrawn' } as never, user: h.as(ben), overrideAccess: false }))
    expect(local?.status).toBe(403)
    expect(local?.message).toMatch(/not allowed/i)
    const rest = await h.call(`/invitations/${made.id}`, { method: 'PATCH', body: { status: 'withdrawn' }, token: await h.login('ben@example.com') })
    expect(rest.status).toBe(403)
    const { schema } = configToSchema(h.payload.config)
    const m = `mutation { updateInvitation(id: "${made.id}", data: { status: withdrawn }) { id } }`
    expect(((await graphql({ schema, source: m, contextValue: { req: await h.gqlReq(ben) } })) as { errors?: unknown[] }).errors?.length).toBeGreaterThan(0)
    // The host was never asked about a withdrawal by someone who isn't the sender.
    expect(asked).toEqual([])
    const row = (await h.stored(made.id))!
    expect(row.status).toBe('pending')
    expect(row.tokenHash).toMatch(/^[0-9a-f]{64}$/)
    expect(await (await import('../src/index.js')).lookupOffer(await h.gqlReq(), token)).toMatchObject({ ok: true })
    expect(h.events.map((e) => e.type)).toEqual(['created', 'sent'])
  })

  it('tells the host a withdrawal from a send, and the host can refuse the sender’s withdrawal', async () => {
    const asked: { operation: string; id: unknown; email: unknown }[] = []
    let allowWithdraw = false
    h.rules.canInvite = ({ operation, data }) => {
      asked.push({ operation, id: data.id ?? null, email: data.email })
      return operation === 'create' || allowWithdraw
    }
    const made = await h.invite(ben, { email: 'eve@example.com' })
    expect(asked.map((a) => a.operation)).toEqual(['create'])
    asked.length = 0
    const withdraw = () => h.refused(h.payload.update({ collection: 'invitations' as never, id: made.id, data: { status: 'withdrawn' } as never, user: h.as(ben), overrideAccess: false }))
    expect((await withdraw())?.status).toBe(403)
    expect(asked).toEqual([{ operation: 'withdraw', id: made.id, email: 'eve@example.com' }])
    expect((await h.stored(made.id))!.status).toBe('pending')
    allowWithdraw = true
    expect(await withdraw()).toBeNull()
    expect((await h.stored(made.id))!.status).toBe('withdrawn')
  })

  it('lets staff withdraw another sender’s invitation without asking canInvite', async () => {
    let asked = 0
    h.rules.canInvite = () => {
      asked++
      return true
    }
    const made = await h.invite(ben, { email: 'eve@example.com' })
    asked = 0
    await h.payload.update({ collection: 'invitations' as never, id: made.id, data: { status: 'withdrawn' } as never, user: h.as(ann), overrideAccess: false })
    expect(asked).toBe(0)
    expect((await h.stored(made.id))!.status).toBe('withdrawn')
  })
})

describe('what a sender can learn while sending', () => {
  it('does not tell a sender about another sender’s waiting invitation to an address', async () => {
    const first = await h.invite(ann, { email: 'eve@example.com' })
    h.rules.canInvite = () => true
    // Ben can't read Ann's invitation, so his send to the same address goes ahead like any other.
    const benToken = await h.login('ben@example.com')
    const rest = await h.call('/invitations', { body: { email: 'eve@example.com', offers: [{ kind: 'member' }] }, token: benToken })
    expect(rest.status).toBe(201)
    const fresh = await h.call('/invitations', { body: { email: 'nobody-yet@example.com', offers: [{ kind: 'member' }] }, token: benToken })
    expect(fresh.status).toBe(201)
    expect(Object.keys(rest.json.doc).sort()).toEqual(Object.keys(fresh.json.doc).sort())
    expect((await h.stored(first.id))!.status).toBe('pending')
    // His own waiting invitation is his to know about.
    const own = await h.refused(h.invite(ben, { email: 'eve@example.com' }))
    expect(own?.status).toBe(409)
    // Staff may read Ben's invitation, so staff are told.
    const staff = await h.refused(h.invite(ann, { email: 'nobody-yet@example.com' }))
    expect(staff?.status).toBe(409)
    expect(h.sent.map((s) => s.to)).toEqual(['eve@example.com', 'eve@example.com', 'nobody-yet@example.com'])
  })

  it('gives one answer for a target the sender can’t read and a target that doesn’t exist', async () => {
    const hiddenTeam = (await h.payload.create({ collection: 'teams', data: { name: 'Night watch', hidden: true } as never })) as { id: string | number }
    h.rules.canInvite = () => true
    const benToken = await h.login('ben@example.com')
    const send = (value: unknown) => h.call('/invitations', { body: { email: 'eve@example.com', offers: [{ kind: 'captain', target: { relationTo: 'teams', value } }] }, token: benToken })
    const hidden = await send(hiddenTeam.id)
    const missing = await send('0123456789abcdef01234567')
    expect(hidden.status).toBe(400)
    expect(missing.status).toBe(400)
    expect(hidden.text).toBe(missing.text)
    expect(hidden.text).toMatch(/wasn’t found/)
    expect(await h.raw('invitations')).toHaveLength(0)
    expect(h.sent).toHaveLength(0)
    // A team he can read works, and staff can offer the hidden one.
    expect((await send(team.id)).status).toBe(201)
    await h.invite(ann, { email: 'zoe@example.com', offers: [{ kind: 'captain', target: { relationTo: 'teams', value: hiddenTeam.id } }] })
  })

  it('sets the dates itself, whatever the sender sends', async () => {
    const started = Date.now()
    const made = await h.invite(ann, { createdAt: '2001-01-01T00:00:00.000Z', updatedAt: '2001-01-01T00:00:00.000Z' })
    const row = (await h.stored(made.id))!
    expect(new Date(row.createdAt).getTime()).toBeGreaterThanOrEqual(started - 1000)
    expect(new Date(row.updatedAt).getTime()).toBeGreaterThanOrEqual(started - 1000)
    const rest = await h.call('/invitations', { body: { email: 'kim@example.com', offers: [{ kind: 'member' }], createdAt: '2001-01-01T00:00:00.000Z' }, token: await h.login('ann@example.com') })
    expect(rest.status).toBe(201)
    expect(new Date(rest.json.doc.createdAt).getTime()).toBeGreaterThanOrEqual(started - 1000)
  })
})

describe('sends to one address at the same moment', () => {
  it('end with one live invitation and one email, over Local and REST, four rounds', async () => {
    const token = await h.login('ann@example.com')
    const seen: number[] = []
    for (let round = 0; round < 4; round++) {
      const email = `race${round}@example.com`
      const tries = await Promise.all(
        Array.from({ length: 8 }, (_, i) =>
          i % 2 === 0
            ? h.refused(h.invite(ann, { email })).then((e) => (e === null ? 201 : (e.status ?? 500)))
            : h.call('/invitations', { body: { email, offers: [{ kind: 'member' }] }, token }).then((res) => res.status),
        ),
      )
      expect(tries.filter((s) => s === 201)).toHaveLength(1)
      expect(tries.filter((s) => s >= 400)).toHaveLength(7)
      seen.push(...tries)
      const rows = (await h.payload.find({ collection: 'invitations' as never, where: { email: { equals: email } }, overrideAccess: true, pagination: false })).docs
      expect(rows).toHaveLength(1)
      expect(h.sent.filter((s) => s.to === email)).toHaveLength(1)
    }
  })

  it.each([
    ['Local API only', 'local'],
    ['REST only', 'rest'],
    ['Local and REST mixed', 'mixed'],
  ] as const)('give every loser a 409 with the reason and keep one invitation, %s, six rounds', async (_name, route) => {
    const token = await h.login('ann@example.com')
    for (let round = 0; round < 6; round++) {
      await h.wipe() // each round starts with a fresh send allowance: ten tries a round would pass the limit of 50 an hour
      const email = `conflict-${route}-${round}@example.com`
      const local = async () => {
        const e = await h.refused(h.invite(ann, { email }))
        return e === null ? { status: 201, text: '' } : { status: e.status ?? 500, text: e.message }
      }
      const rest = async () => {
        const res = await h.call('/invitations', { body: { email, offers: [{ kind: 'member' }] }, token })
        return { status: res.status, text: res.text }
      }
      const tries = await Promise.all(
        Array.from({ length: 10 }, (_, i) => (route === 'local' ? local() : route === 'rest' ? rest() : i % 2 === 0 ? local() : rest())),
      )
      expect(tries.filter((t) => t.status === 201)).toHaveLength(1)
      const losers = tries.filter((t) => t.status !== 201)
      expect(losers).toHaveLength(9)
      for (const loser of losers) {
        expect(loser.status).toBe(409)
        expect(loser.text).toContain('A waiting invitation already exists for this address')
        expect(loser.text).not.toMatch(/Please retry|WriteConflict|Something went wrong/)
      }
      const rows = (await h.payload.find({ collection: 'invitations' as never, where: { email: { equals: email } }, overrideAccess: true, pagination: false })).docs
      expect(rows).toHaveLength(1)
      expect(h.sent.filter((s) => s.to === email)).toHaveLength(1)
    }
  })

  it('lets the sender send again once the first has run out of time, been withdrawn or been answered', async () => {
    const first = await h.invite(ann, { email: 'eve@example.com' })
    await h.payload.db.updateOne({ collection: 'invitations' as never, id: first.id, data: { expires: new Date(Date.now() - 1000).toISOString() } })
    const second = await h.invite(ann, { email: 'eve@example.com' })
    await h.payload.update({ collection: 'invitations' as never, id: second.id, data: { status: 'withdrawn' } as never, user: h.as(ann), overrideAccess: false })
    await h.invite(ann, { email: 'eve@example.com' })
    const { answerOffer } = await import('../src/index.js')
    expect(await answerOffer(await h.gqlReq(), { token: h.sent[2]!.token, accept: [] })).toMatchObject({ ok: true })
    await h.invite(ann, { email: 'eve@example.com' })
    expect(h.sent).toHaveLength(4)
    const keys = (await h.raw('invitations')).map((row) => (JSON.parse(row) as { liveKey: string }).liveKey)
    expect(new Set(keys).size).toBe(4)
    expect(keys.filter((k) => k.startsWith('live:'))).toHaveLength(1)
  })

  it('never returns the internal key', async () => {
    const made = await h.invite(ann, {})
    expect(JSON.stringify(made)).not.toMatch(/liveKey/)
    const rest = await h.call(`/invitations/${made.id}`, { method: 'GET', token: await h.login('ann@example.com') })
    expect(rest.status).toBe(200)
    expect(rest.text).not.toMatch(/liveKey|live:/)
  })
})

describe('the email and the transaction', () => {
  const inTransaction = async () => {
    const r = await createLocalReq({ user: h.as(ann) }, h.payload)
    await initTransaction(r)
    return r
  }

  it('sends nothing for a save the host rolls back, and stores nothing', async () => {
    const r = await inTransaction()
    const made = await h.invite(ann, { email: 'eve@example.com' }, { req: r })
    expect(made.status).toBe('pending')
    expect(h.sent).toHaveLength(0)
    await killTransaction(r)
    expect(h.sent).toHaveLength(0)
    expect(await h.stored(made.id)).toBeNull()
    expect(h.events.map((e) => e.type)).toEqual(['created'])
    // Nothing is left waiting for that transaction.
    expect(((h.payload.config.custom as Record<string, any>).invitations.invitations.afterCommit.waiting as Map<string, unknown>).size).toBe(0)
  })

  it('tells onEvent of `created` inside the transaction, so the hook has heard of a save the host then rolls back', async () => {
    const r = await inTransaction()
    const open = r.transactionID
    expect(typeof open === 'string' || typeof open === 'number').toBe(true)
    const heard: { type: string; transaction: unknown }[] = []
    h.rules.onEvent = async (event) => {
      heard.push({ type: event.type, transaction: await event.req.transactionID })
      // A made-up audit line written with the event's request, and one written without it.
      await h.payload.create({ collection: 'teams', data: { name: 'audit line, with the request' } as never, req: event.req })
      await h.payload.create({ collection: 'teams', data: { name: 'audit line, on its own' } as never })
    }
    const lines = async () => (await h.payload.find({ collection: 'teams', where: { name: { like: 'audit line' } }, pagination: false, overrideAccess: true })).docs as unknown as { id: string; name: string }[]
    try {
      const made = await h.invite(ann, { email: 'eve@example.com' }, { req: r })
      // The hook was called before the transaction ended, with the request that carries it.
      expect(heard).toEqual([{ type: 'created', transaction: open }])
      await killTransaction(r)
      expect(await h.stored(made.id)).toBeNull()
      expect(h.sent).toHaveLength(0)
      expect(h.events.map((e) => e.type)).toEqual(['created'])
      // The line written with the event's request went with the rollback. The one written on its own stayed.
      expect((await lines()).map((t) => t.name)).toEqual(['audit line, on its own'])
    } finally {
      delete h.rules.onEvent
      for (const line of await lines()) await h.payload.delete({ collection: 'teams', id: line.id })
    }
  })

  it('sends once the host commits, and then records it', async () => {
    const r = await inTransaction()
    const made = await h.invite(ann, { email: 'eve@example.com' }, { req: r })
    expect(h.sent).toHaveLength(0)
    await commitTransaction(r)
    expect(h.sent.map((s) => s.to)).toEqual(['eve@example.com'])
    const row = (await h.stored(made.id))!
    expect(row.history.map((x: { what: string }) => x.what)).toEqual(['created', 'sent'])
    expect(h.events.map((e) => e.type)).toEqual(['created', 'sent'])
    expect(await (await import('../src/index.js')).lookupOffer(await h.gqlReq(), h.sent[0]!.token)).toMatchObject({ ok: true })
  })

  it('keeps the plain token off the request', async () => {
    const r = await createLocalReq({ user: h.as(ann) }, h.payload)
    await h.invite(ann, { email: 'eve@example.com' }, { req: r })
    const token = h.sent[0]!.token
    expect(Object.keys(r.context)).not.toContain('invitationTokens')
    const seen = new Set<unknown>()
    const holds = (value: unknown, depth = 0): boolean => {
      if (typeof value === 'string') return value.includes(token)
      if (!value || typeof value !== 'object' || depth > 4 || seen.has(value)) return false
      seen.add(value)
      if (value instanceof Map) return [...value.entries()].some(([k, v]) => holds(k, depth + 1) || holds(v, depth + 1))
      return Object.values(value).some((v) => holds(v, depth + 1))
    }
    expect(holds(r.context)).toBe(false)
    // A send that is refused after the token was made leaves nothing on the request either.
    const again = await createLocalReq({ user: h.as(ann) }, h.payload)
    again.context.marker = true
    await h.refused(h.invite(ann, { email: 'eve@example.com' }, { req: again }))
    expect(Object.keys(again.context)).toEqual(['marker'])
  })
})

describe('the API surface', () => {
  it('keeps the internal keys out of every GraphQL type', () => {
    const { schema } = configToSchema(h.payload.config)
    const printed = printSchema(schema)
    expect(printed).toMatch(/type Invitation \{/)
    expect(printed).not.toMatch(/tokenHash|liveKey/)
    // A host's own extra queries still work.
    expect(Object.keys(schema.getQueryType()!.getFields())).toContain('Invitations')
  })

  it('refuses a map filter with a 400 where it used to fail with a 500', async () => {
    await h.invite(ann, {})
    const token = await h.login('ann@example.com')
    for (const query of ['where[status][near]=10,20', 'where[email][within]=x', 'where[or][0][status][intersects]=x', 'where[and][0][or][0][expires][near]=1,2,3']) {
      const res = await h.call(`/invitations?${query}`, { method: 'GET', token })
      expect(res.status).toBe(400)
      expect(res.text).toMatch(/filter can’t be used/)
    }
    const local = await h.refused(h.payload.find({ collection: 'invitations' as never, where: { status: { near: '10,20' } } as never, user: h.as(ann), overrideAccess: false }))
    expect(local?.status).toBe(400)
    // An ordinary filter still works.
    const ok = await h.call('/invitations?where[status][equals]=pending', { method: 'GET', token })
    expect(ok.status).toBe(200)
    expect(ok.json.docs).toHaveLength(1)
  })
})

describe('setup mistakes', () => {
  const base = { offers: [{ value: 'member', label: 'Member' }], grant: () => undefined, send: () => undefined, linkUrl: 'https://x.example/i', limits: { proxies: 1 } }
  const build = (o: Record<string, unknown>) => () => invitations({ ...base, ...o } as never)({ collections: [] } as never)
  it('refuses to start without what it needs', () => {
    expect(build({})).not.toThrow()
    expect(build({ offers: [] })).toThrow(/offers/)
    expect(build({ offers: [{ value: 'a', label: 'A' }, { value: 'a', label: 'B' }] })).toThrow(/own non-empty/)
    expect(build({ grant: undefined })).toThrow(/grant/)
    expect(build({ send: undefined })).toThrow(/send/)
    expect(build({ linkUrl: undefined })).toThrow(/linkUrl/)
    expect(build({ linkDays: 0 })).toThrow(/linkDays/)
    expect(build({ linkDays: Number.NaN })).toThrow(/linkDays/)
  })

  const NOT_FUNCTIONS = [true, false, 'yes', '', 1, 0, null, {}, []]

  it.each(['canInvite', 'canManage', 'canDelete', 'canAccept', 'onEvent', 'senderLabel', 'isReadOnly'])('refuses to start when `%s` is given anything but a function', (name) => {
    for (const bad of NOT_FUNCTIONS) expect(build({ [name]: bad })).toThrow(new RegExp(`\`${name}\` must be a function, or left out`))
    expect(build({ [name]: () => true })).not.toThrow()
    expect(build({ [name]: async () => true })).not.toThrow()
    expect(build({ [name]: undefined })).not.toThrow()
  })

  it.each(['allow', 'addressOf'])('refuses to start when `limits.%s` is given anything but a function', (name) => {
    for (const bad of NOT_FUNCTIONS) expect(build({ limits: { proxies: 1, [name]: bad } })).toThrow(new RegExp(`\`limits\\.${name}\` must be a function, or left out`))
    expect(build({ limits: { proxies: 1, [name]: () => true } })).not.toThrow()
    expect(build({ limits: { proxies: 1, [name]: undefined } })).not.toThrow()
  })

  it.each(['grant', 'send'])('refuses to start when `%s` is given anything but a function', (name) => {
    for (const bad of [...NOT_FUNCTIONS, undefined]) expect(build({ [name]: bad })).toThrow(new RegExp(`pass \`${name}\``))
  })

  it('refuses `limits` that is not an object, and names the kind of a wrong value without printing it', () => {
    for (const bad of [null, true, 'proxies', 1]) expect(build({ limits: bad })).toThrow(/`limits` must be an object/)
    const message = (() => {
      try {
        build({ canInvite: 'zq-a-value-zq' })()
        return ''
      } catch (e) {
        return (e as Error).message
      }
    })()
    expect(message).toMatch(/`canInvite` must be a function, or left out\. It was given a string/)
    expect(message).not.toContain('zq-a-value-zq')
    expect(build({ canManage: null })).toThrow(/given null/)
    expect(build({ canDelete: [] })).toThrow(/given an array/)
    expect(build({ onEvent: {} })).toThrow(/given an object/)
  })

  it('takes only true or false for `enabled`', () => {
    for (const ok of [true, false, undefined]) expect(build({ enabled: ok })).not.toThrow()
    for (const bad of ['false', 'true', 0, 1, null, {}, []]) expect(build({ enabled: bad })).toThrow(/enabled/)
  })

  it('refuses to start until the host says where a caller’s address comes from, and reads no header by default', () => {
    expect(build({ limits: undefined })).toThrow(/network address/)
    expect(build({ limits: {} })).toThrow(/network address/)
    expect(build({ limits: { proxies: 0 } })).toThrow(/network address/)
    expect(build({ limits: { addressOf: () => 'x' } })).not.toThrow()
    expect(build({ limits: { proxies: 2 } })).not.toThrow()
    for (const bad of [-1, 1.5, '1', Number.NaN, true]) expect(build({ limits: { proxies: bad } })).toThrow(/proxies/)
  })
})
