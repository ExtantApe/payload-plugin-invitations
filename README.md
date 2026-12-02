# payload-plugin-invitations

Invitations for Payload: invite people by an emailed link that works once, with hashed tokens, expiry, withdrawal, an answer the person confirms with a button, limits that fail closed and audit hooks.

**Status:** first build, not published. The tests pass against an in-memory MongoDB replica set with made-up data: 59 of them, covering access through the Local API, REST and GraphQL, the lock after send, withdrawal, expiry, rate limits, and 16 answers to one link at the same moment (one wins). It has not run on a live site, and it hasn't been tried with a real mail service or behind a real proxy. Invite codes handed over in person, per-site scoping, held invitations, batch send and React components are designed (`docs/architecture/0001-design.md`) and aren't built yet.

## What it does

- Adds one collection, `invitations`. Each record offers a person one or more things your site defines, such as membership of a club or the captain's place on a team.
- Lets the people you allow send an invitation to an email address. The person gets a link that works once and expires after 7 days by default.
- Stores only a keyed hash (HMAC-SHA-256) of each link token. The plain token is never saved, logged, put in an event or returned by a read. It reaches your `send` function once.
- Changes nothing when a link is opened. Your page asks the plugin what is offered, and the person presses a button to accept some of it, all of it or none. A mail scanner that follows links accepts nothing.
- Grants nothing by itself. When the person accepts, the plugin calls your `grant` function for each accepted offer, and your code adds the membership, role or seat under your own rules.
- Spends a link in one conditional write. If two answers arrive at the same moment, one wins and the other reads a dead link.
- Lets staff withdraw a waiting invitation. The hash is cleared in the same step, so the link stops working at once. The record and its history stay.
- Locks a sent invitation. After the save, the only change that lands is a withdrawal. Edits to the address, the offers, the answer or the history are dropped, for server code too.
- Limits tries per network address (looking up or answering a link) and per sender (invitations sent). Every limit fails closed: if the counter can't be read, the try is refused.
- Gives one answer for every dead link. Wrong, malformed, expired, used or withdrawn all return the same status and the same words.
- Calls your `onEvent` function at each step, so the trail lands in whatever audit log your site keeps. Events never carry a token, a hash or free text.
- Leaves email to you. The plugin calls your `send` function with the link, and your code writes and sends the message.

Access passes only on an exact `true` from your functions. A function that throws, rejects or returns anything else counts as no.

## Install

```sh
npm install @extantape/payload-plugin-invitations
```

For Payload 3 (`^3.80.0`) on Node 22 or later. The built-in limit counter is a normal Payload collection. On MongoDB it adds one index so old rows clear themselves, and the limits work without it.

```ts
import { invitations } from '@extantape/payload-plugin-invitations'

export default buildConfig({
  plugins: [
    invitations({
      offers: [
        { value: 'member', label: 'Member of the club' },
        { value: 'captain', label: 'Captain of a team', relationTo: ['teams'] },
      ],
      canInvite: ({ req }) => req.user?.role === 'admin',
      canManage: ({ req }) => req.user?.role === 'admin',
      linkUrl: 'https://example.com/invite', // the link ends with ?token=...
      send: async ({ req, invitation, url }) => {
        await req.payload.sendEmail({ to: invitation.email, subject: 'You are invited', text: url })
      },
      grant: async ({ req, offer, user }) => {
        // add the membership, role or seat for this account
      },
    }),
  ],
})
```

## Options

| Option | What it sets | Default |
|---|---|---|
| `offers` | The kinds of thing an invitation can offer: `value`, `label`, and an optional `relationTo` list of collections the target comes from. With `relationTo`, every offer of that kind needs a target. | required |
| `grant({ req, invitation, offer, user })` | Your code that gives one accepted offer to the account. Throwing refuses that offer and the others carry on. | required |
| `send({ req, invitation, url })` | Your code that emails the link. Called once, after the save. If it throws, the invitation stays waiting and the history says so. | required |
| `linkUrl` | The page where the person opens the invitation. A string gets `?token=<token>` added. A function gets the token and returns the whole address. | required |
| `canInvite({ req, data })` | Who may send this invitation. Only an exact `true` passes. Also lets someone withdraw an invitation they could have sent. | nobody |
| `canManage({ req, doc })` | Who may read and withdraw it. Only an exact `true` passes. | nobody |
| `canDelete({ req, doc })` | Who may delete a record. Only an exact `true` passes. | nobody |
| `canAccept({ req, invitation, offers, user })` | Whether the account may take these offers. Return `true` to allow, or a string with the reason to refuse before anything is spent. | allows, and `grant` decides |
| `onEvent(event)` | Receives each step: `created`, `sent`, `sendFailed`, `withdrawn`, `answered`, `offerAccepted`, `offerDeclined`, `offerRefused`, `limitHit`. A failure is logged and changes nothing. | does nothing |
| `senderLabel(user)` | A name for the sender on the offer page. | none |
| `isReadOnly(req)` | Return `true` for a session that must not write, such as an administrator viewing the site as someone else. Every write and answer is refused. | never read-only |
| `limits` | `link` and `send` each take `{ max, seconds }` (10 an hour and 50 an hour). `allow(name, subject)` brings your own limiter, and the plugin then stores no counters. `addressOf(req)` reads the caller's address. | built-in counter |
| `linkDays` | How long an emailed link lasts. | `7` |
| `slug` | The collection's slug. The counter's is `<slug>-limits`. | `invitations` |
| `usersSlug` | Your auth collection. | `admin.user`, else `users` |
| `secret` | The key for hashing tokens. Changing it ends every waiting link. | Payload's own secret |
| `enabled` | Off keeps the collection and refuses every send and answer. | `true` |
| `overrides` | `labels`, `group` and extra `fields` for the collection. Extra fields can be filled at create and are locked after. | none |

The network address defaults to the first `x-forwarded-for` entry, then `x-real-ip`. Behind a proxy that doesn't overwrite those headers, a caller can invent them, so pass `limits.addressOf`. With no address at all, every caller shares one bucket.

## Endpoints

Both are `POST` and take the token in the body, never in the address. Both are open to signed-out callers and limited per address.

- `POST /api/invitations/offer` with `{ "token": "..." }` returns what is offered: `name`, `note`, `from`, `expires` and an `offers` list with an `index`, `kind`, `label` and `target`. It spends nothing.
- `POST /api/invitations/answer` with `{ "token": "...", "accept": [0, 2] }` takes the offers at those positions. An empty list declines everything and needs no account. It returns the result for each offer: `accepted`, `declined` or `refused`.

The answer goes to the account that owns the invited address, because opening the link shows the person holds the mailbox. A person signed in as someone else is told to sign out. An address with no account is told to sign up first, and the link stays alive. The plugin never creates an account.

The same two functions are exported for server code: `lookupOffer(req, token)` and `answerOffer(req, { token, accept })`. They return a result object with `ok` and, on a refusal, `status` and `error` (`invalid`, `rate-limited`, `not-allowed`, `no-account`, `wrong-account`, `read-only` or `bad-request`).

## Limits to know

- One waiting invitation per address is checked at the save. Two saves at the very same moment can both pass.
- The answer is written in two steps. The link is spent first, then each offer is granted, then the per-offer result is recorded. If the last write fails, the link stays spent and the grants stand, and an error is logged.
- A list read by staff runs `canManage` on every record, so it suits the hundreds or low thousands of records an invitation list holds.
- A waiting record past its date reads as `expired`. Nothing is written when one expires.
- Tests ran on MongoDB only.

## License

MIT. Copyright (c) 2026 EXTANT APE.
