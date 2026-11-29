# payload-plugin-invitations

Invitations for Payload: invite people by an emailed link or a short code handed over in person, with hashed tokens, expiry, withdrawal, an answer the person confirms with a button, limits that fail closed, audit hooks and per-site scoping.

**Status:** a spec, with no code yet. Nothing is published and nothing has been tested beyond the leak check. The design is in `docs/architecture/0001-design.md`, proposed for the maintainers' review, and every line below describes what the plugin will do once the releases in that record land.

## What it will do

- Add one collection, `invitations`. Each record offers a person one or more things your site defines, such as membership of a club or the captain's place on a team.
- Let the people you allow send an invitation to an email address. The person gets a link that works once and expires after 7 days by default.
- Let staff hand over a short code on a card or by voice when they don't know the person's address. The code is shown once, when staff ask for it.
- Store only a keyed hash of each link token and code. The plain value is never saved, logged or returned by a read.
- Change nothing when a link is opened. The page shows the offer, and the person presses a button to accept some of it, all of it or none. A mail scanner that follows links accepts nothing.
- Grant nothing by itself. When the person accepts, the plugin calls your `grant` function for each accepted offer, and your code adds the membership, role or seat under your own rules.
- Let staff withdraw a waiting invitation. Its link and code stop working at once, and the record and its history stay.
- Lock a sent invitation. After the save, staff can withdraw it and nothing more, so an edit can't change who it is for or what it offers.
- Limit tries per network address, per code and per sender. Every limit fails closed.
- Give one answer for every dead link or code. Wrong, expired, used, withdrawn or from another site all read the same, and no answer says whether an address has an account.
- Call your `onEvent` function at each step, so the trail lands in whatever audit log your site keeps.
- Keep each invitation on one site when your project has several. A site's staff see and manage their own invitations only.
- Leave email to you. The plugin calls your `send` function with the link, and your code writes and sends the message.

## Planned options

| Option | What it sets | Default |
|---|---|---|
| `enabled` | Turns the plugin on. Off keeps the collection and refuses every send and answer. | `true` |
| `slug` | The collection's slug. | `invitations` |
| `usersSlug` | Your auth collection. | `users` |
| `offers` | The kinds of thing an invitation can offer, each with a label and an optional list of collections its target may come from. | required |
| `canInvite({ req, data })` | Who may send this invitation. Only an exact `true` passes. | nobody |
| `canManage({ req, doc })` | Who may read and withdraw it. Only an exact `true` passes. | nobody |
| `grant({ req, invitation, offer, user })` | Your code that gives the accepted offer to the account. Throwing refuses that offer. | required |
| `send({ req, invitation, url })` | Your code that emails the link. | required for email delivery |
| `hold({ req, data, account })` | Lets your site save an invitation without sending it, for an account your rules protect. | never holds |
| `onEvent(event)` | Receives every step for your audit log. | does nothing |
| `linkDays` | How long an emailed link lasts. | `7` |
| `codes` | Turns on invite codes and sets their length, alphabet and lifetime. | off |
| `tenant` | The name of your site field and how to read the current site from a request. | off, one site |
| `limits` | The number of tries and the window for each limit, or your own limiter. | see the design record |
| `secret` | The key for hashing tokens and codes. | Payload's own secret |
| `overrides` | Changes to the collection's labels, admin group and extra fields. | none |

## Install or build

Nothing to install yet. The first release will be `@extantape/payload-plugin-invitations` 0.1.0, for Payload 3 on Node 22 or later.

## License

MIT. Copyright (c) 2026 EXTANT APE.
