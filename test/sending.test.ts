import { configToSchema } from '@payloadcms/graphql'
import { graphql } from 'graphql'
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'

import { invitations } from '../src/index.js'
import { startSite, type Site, type U } from './harness.js'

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
  await h.stop()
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
    expect(made.history.map((x: { what: string }) => x.what)).toEqual(['created', 'sent'])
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
    const quiet = await startSite({ canInvite: undefined })
    const staff = await quiet.make('zed@example.com', { staff: true })
    expect((await quiet.refused(quiet.invite(staff, {})))?.status).toBe(403)
    await quiet.stop()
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
    const off = await startSite({ enabled: false })
    const staff = await off.make('off@example.com', { staff: true })
    expect(await off.refused(off.invite(staff, {}))).not.toBeNull()
    expect((await off.refused(off.invite(null, {}, { overrideAccess: true })))?.message).toMatch(/turned off/)
    expect(off.sent).toHaveLength(0)
    await off.stop()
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

  it('drops every edit through Local, REST, GraphQL and server code', async () => {
    const made = await h.invite(ann, { name: 'Dan', note: 'Hello' })
    const before = await snapshot(made.id)
    await h.payload.update({ collection: 'invitations' as never, id: made.id, data: attempt as never, user: h.as(ann), overrideAccess: false })
    expect(await snapshot(made.id)).toBe(before)
    await h.payload.update({ collection: 'invitations' as never, id: made.id, data: attempt as never, overrideAccess: true })
    expect(await snapshot(made.id)).toBe(before)
    const token = await h.login('ann@example.com')
    await h.call(`/invitations/${made.id}`, { method: 'PATCH', token, body: attempt })
    expect(await snapshot(made.id)).toBe(before)
    const { schema } = configToSchema(h.payload.config)
    const m = `mutation { updateInvitation(id: "${made.id}", data: { email: "changed@example.com", name: "Changed", status: answered }) { id } }`
    await graphql({ schema, source: m, contextValue: { req: await h.gqlReq(ann) } })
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

  it('lets someone who could have sent it withdraw it, though they can’t read it', async () => {
    const made = await h.invite(ann, {})
    h.rules.canManage = () => false
    h.rules.canInvite = ({ req }) => String((req.user as { id: unknown }).id) === String(ben.id)
    await h.payload.update({ collection: 'invitations' as never, id: made.id, data: { status: 'withdrawn' } as never, user: h.as(ben), overrideAccess: false })
    expect((await h.stored(made.id))!.status).toBe('withdrawn')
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

describe('setup mistakes', () => {
  const base = { offers: [{ value: 'member', label: 'Member' }], grant: () => undefined, send: () => undefined, linkUrl: 'https://x.example/i' }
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
})
