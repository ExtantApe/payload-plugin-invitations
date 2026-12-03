# 0001: Invitations design record

Status: **proposed, for the maintainers' review** (2026-11-29). First build 2026-12-02 covers 0.1.0 plus the answer path, `onEvent` and the limiter. What differs is in `docs/decisions.md`. The rest is not built.

## Context

Invitations is being written as a general plugin so that the site this came from can later switch to it in place of its own invitation code. That site invites people by email and by codes handed over in person, and lets each person accept all, some or none of what is offered. This record describes the plugin. It leaves that site's own roles, records and rules out, and a host supplies its own through options.

Project direction as of 2026-11-28: features built on that site move into plugins, and the site then uses the plugins. EXTANT APE owns the plugin and licenses it under MIT.

The standing rule for these plugins applies: each is its own agnostic plugin that works with the others and depends on none of them. Invitations imports no other plugin.

Children may use a site that runs it. That shapes the defaults: access fails closed, nothing is granted without the person's own confirmation, and a host can quietly hold an invitation for an account its rules protect.

## The model

An **invitation** is one record. It says who sent it, who it is for, what it offers and how it is delivered.

### Who can invite whom to what

- **Who:** the host decides, through `canInvite({ req, data })`. Only an exact `true` passes. With no function, nobody can invite. A typical host lets a site's administrators invite to anything on their site and lets a team's captain invite to that team only.
- **Whom:** an email address, which may or may not have an account, or nobody yet for a code. An invitation is never sent to the sender's own address, and a sender can't claim their own code.
- **To what:** one or more **offers**. The host lists the kinds in `offers`, for example `member` or `captain`. Each kind has a label and may name the collections its target comes from, so an offer can be the captain's place on one team. The plugin stores the kind and the target. It knows nothing else about them.
- **One waiting invitation per address and site.** A second one for the same address is refused until the first is answered, withdrawn or expired.

The plugin never writes a role, a membership or a seat. When the person accepts, it calls the host's `grant({ req, invitation, offer, user })` once per accepted offer. If `grant` throws, the others carry on. The person who answered is told that offer was `refused`, with no reason. Nothing else records or reports that it threw: staff and the audit trail read `accepted`, and the host keeps its own note of a refusal inside `grant`.

### Links and codes

There are two ways to deliver the same invitation, chosen once at the save.

- **Email link.** The server makes a token of 24 random bytes, written as 32 base64url characters. The host's `send` function gets the full URL once, after the save. The link lasts `linkDays`, 7 by default.
- **Invite code.** For someone whose address staff don't know. The record is saved with no address and no code. Staff then ask for the code from the saved record, see it once and hand it over on a card or by voice. Asking again replaces it, and the earlier code stops working. The default code is 10 characters from a 31 character alphabet with no look-alike characters, shown in two groups of five, which is about 49 bits. Entering it is case-insensitive and ignores spaces and hyphens.

### Hashing

Only a keyed hash is stored: HMAC-SHA-256 of the token or code, keyed with `secret` (Payload's own secret by default) and a fixed label per purpose, so a token hash can never match a code hash. Lookups find the record by the hash and then compare it again in constant time. The hash fields are hidden from the admin and removed from every read, for every role. The plain value is never a field. It is never logged, never put in a history line or an event, and never returned after the one moment it is shown or sent.

Changing `secret` ends every waiting link and code. The README will say so.

### Expiry

- A link expires at `expires`, set by the server at the save.
- A code has its own lifetime, `codes.days`. The default is in the open questions.
- Nothing is written when an invitation expires. A waiting record past its date reads as `expired` and its link or code reads as dead. No scheduled job is needed.

### Single or multi use

Every invitation is single use in the first releases: one answer spends it. Spending is one conditional write that matches the record's status and current hash, so of two answers at the same moment only one wins and the other reads a dead link.

A multi-use code, such as one code for everyone joining a club at a sign-up evening, comes in a later release behind `codes.maxUses`, with a count of uses and a row per claim. It is listed in the open questions because it changes the record's shape.

### Revoke

Staff withdraw a waiting invitation by setting its status to `withdrawn`. The hashes are cleared in the same conditional write, so the link and code stop working at once, and a claim that landed first wins cleanly. The record and its history stay. Deleting a record is for the host's top administrators only, through `canDelete`, and is off by default.

### Lock after send

Once saved, an invitation can only be withdrawn. Every other incoming key on an update is dropped and the stored record is written back, so no edit can change the address, the offers, the answer or the history. Duplicating a record is off.

### The accept flow

1. The person opens the link, or enters the code on the host's page. The plugin returns the offer: the site, who sent it, the note and the list of offers. Reading spends nothing.
2. The person ticks what they accept and presses a button. Opening a link never accepts anything, so a mail scanner that follows links changes nothing.
3. The plugin works out the answer and asks the host, through `canAccept`, whether the account may take each offer. A problem the person can fix is reported before anything is spent, so the link stays alive.
4. The plugin spends the link or code in one conditional write.
5. For an address with no account, the host's `createAccount` makes one. With no such function, the answer is refused and the person is told to sign up first.
6. The plugin calls `grant` for each accepted offer and records what the person chose for each offer, `accepted` or `declined`. A `grant` that throws changes nothing in the record. In the reply to the person who answered, that offer reads `refused`.
7. The record becomes `answered`, with `answeredAt`, the account and a history line.

Accepting nothing is a decline. A refusal after the link is spent leaves it spent.

A code has two paths at step 4. Signed in, the offer goes on that account. Signed out, the person types an address. Typing an address proves nothing, so the code turns into an emailed link to that address, and whoever holds the mailbox accepts from there.

### Held invitations

A host may have accounts that should not receive invitations, such as a child's account or a suspended one. The host's `hold({ req, data, account })` can return a reason. The invitation is then saved like any other and nothing is sent. The sender sees the same record and the same answer as for any other address. The `held` flag and its reason are readable only by those the host names in `canReadHeld`, nobody by default.

### Rate limits and refusals

Every public entry point is limited, and every limit fails closed: when the counter can't be read, the try is refused.

| Limit | Counted per | Default |
|---|---|---|
| Looking up or answering a link | network address | 10 an hour |
| Looking up or claiming a code | network address | 10 an hour |
| Tries against one code | the code's record | 20 a day, then the code goes quiet |
| Invitations sent | sender account | 50 an hour |
| Issuing or reissuing a code | sender account | 20 an hour |

The plugin ships a small counter kept in its own collection with a time-to-live index. A host with its own limiter passes it as `limits.allow(name, key)` and the plugin stores no counters.

Refusals follow two rules:

- **One answer for every dead link or code.** Wrong, malformed, expired, spent, withdrawn or belonging to another site all read `invalid`, with the same status and the same wording.
- **Nothing about accounts.** No answer, count or timing difference says whether an address has an account. A batch send answers with counts only, the same for a known and an unknown address. Where the host's `send` could take a different time for a held invitation, the plugin runs it after the response.

Staff refusals carry a plain reason, since staff are signed in: not allowed to invite, already answered, a waiting invitation exists for this address, the offer's target is on another site.

### Audit hooks

The plugin calls `onEvent(event)` at each step, and keeps a short `history` on the record for staff. An event has a `type`, the invitation's id, the site, the acting account if there is one and the time. It never carries a token, a code or a hash, and a refusal carries a short reason code in place of free text.

Event types: `created`, `sent`, `held`, `codeIssued`, `codeReissued`, `codeClaimed`, `answered`, `offerAccepted`, `offerDeclined`, `withdrawn`, `limitHit`.

A failure inside `onEvent` is logged and does not undo the step. A host that needs the audit entry to be part of the same transaction uses the `req` on the event, which carries the transaction.

### Multi-tenant scoping

Off by default, for a project with one site. With `tenant` set, every invitation carries the site's id:

- The site is stamped by the server from the request at create and can never be changed.
- Reads, withdrawals and code issues are filtered to the staff member's own sites.
- A link or code is looked up together with the current site, so one from another site reads `invalid`.
- An offer's target must belong to the same site, checked on the server at the save and again at the grant.
- The one-waiting-invitation rule and the limits are counted per site.

The plugin reads the site from `tenant.fromRequest(req)` and the staff member's sites from `tenant.sitesOf(user)`. It doesn't depend on any multi-tenant plugin, and it works with one.

### Email

The plugin sends no email itself. After a successful save it calls `send({ req, invitation, url, newAccount })` once. The host writes the message and sends it through whatever it uses. `newAccount` lets the host word the message for someone who has no account yet. It is given to the server-side function only.

If `send` throws, the invitation stays waiting, the history says the message failed, and staff can withdraw it and send another. With email delivery in use and no `send` function, the plugin refuses to start.

## Collections

### `invitations`

The slug is an option, so a site that had this built in can keep its stored collection.

| Field | Type | Who writes it | Who reads it |
|---|---|---|---|
| `tenant` | relationship to the host's site collection, only with `tenant` set | the server, at create | staff of that site |
| `delivery` | select: `email`, `code` | the sender, at create | staff |
| `email` | email, lower-cased | the sender at create, or the server when a code is claimed | staff |
| `name` | text, at most 100 | the sender, at create | staff, and the person on the offer page |
| `note` | textarea, at most 1000 | the sender, at create | staff, and the person on the offer page |
| `offers[]`: `kind`, `target`, `label` | array; `kind` is one of the host's kinds, `target` an optional polymorphic relationship, `label` text stamped at the save | the sender writes `kind` and `target` at create; the server stamps `label` | staff, and the person on the offer page |
| `status` | select: `pending`, `answered`, `withdrawn`; reads as `expired` when a waiting record is past its date | the server; staff may set `withdrawn` on a waiting record | staff |
| `expires` | date | the server | staff |
| `invitedBy` | relationship to users | the server | staff |
| `user` | relationship to users, the account that answered | the server | staff |
| `answeredAt` | date | the server | staff |
| `answers[]`: `kind`, `target`, `status`, `at` | array; `status` is `accepted` or `declined`, the person's choice | the server | staff |
| `codeIssuedAt` | date | the server | staff |
| `codeClaimedAt` | date | the server | staff |
| `held` | checkbox | the server | `canReadHeld` only |
| `heldReason` | text | the server | `canReadHeld` only |
| `history[]`: `at`, `what` | array | the server | staff |
| `tokenHash` | text, indexed, hidden | the server | nobody |
| `codeHash` | text, indexed, hidden | the server | nobody |

### `invitation-limits`

Only when the built-in counter is used.

| Field | Type | Who writes it | Who reads it |
|---|---|---|---|
| `key` | text, unique: a keyed hash of the limit's name and what it counts | the server | nobody |
| `count` | number | the server | nobody |
| `expiresAt` | date, with a time-to-live index | the server | nobody |

No network address, email address or account id is stored in the clear in this collection.

## Access

Staff below means an account for which `canManage` returns an exact `true` for that record. Sender means one for which `canInvite` does.

| Action | Signed out | Signed-in person | Sender | Staff | Server code |
|---|---|---|---|---|---|
| Create an invitation | refused, 401 | refused, 403 | yes, for what `canInvite` allows | yes, when `canInvite` allows | yes |
| Read a record in the admin or the API | refused | refused | their own site's, when also staff | yes, own site only | yes |
| Read `tokenHash` or `codeHash` | refused | refused | refused | refused | internal lookups only |
| Read `held` and `heldReason` | refused | refused | refused | refused unless `canReadHeld` | yes |
| Edit a sent invitation | refused | refused | refused, keys dropped | refused, keys dropped | the answer path only |
| Withdraw a waiting invitation | refused | refused | yes, one they could have sent | yes | yes |
| Withdraw an answered or expired one | refused | refused | refused, 400 | refused, 400 | refused |
| Issue or reissue a code | refused, 401 | refused, 403 | refused unless staff | yes, waiting code records only | yes |
| Delete a record | refused | refused | refused | refused unless `canDelete` | yes |
| Duplicate a record | refused | refused | refused | refused | refused |
| Read an offer by link or code | yes, with a live one | yes, with a live one | yes | yes | yes |
| Answer by link | yes, with a live link | yes, with a live link | refused for their own invitation | same as a person | n/a |
| Claim a code | by email only, which sends a link | yes, onto their own account | refused for their own code | same as a person | n/a |
| Anything from another site | reads `invalid` | reads `invalid` | refused, 403 | refused, 403, the same as a record that doesn't exist | yes |
| Any write while the host says the session is read-only | n/a | refused | refused | refused | n/a |

The last row is for hosts where an administrator can view the site as another user. The host passes `isReadOnly(req)` and the plugin refuses every write in such a session.

A staff member asking about a record on another site gets the same 403 as for an id that doesn't exist, so the answer says nothing about which ids are real.

## Release plan

Each release is one small pull request with one feature, its tests, a CHANGELOG entry and a test audit. They are kept small because a review may wait, and a small one is quick to pick back up. Order matters: the limits land before any public entry point does.

| Version | Feature | Tests that prove it |
|---|---|---|
| 0.1.0 | The `invitations` collection, sending by email link, `canInvite`, `canManage`, `send`, hashed tokens, `expires`, the lock after send, withdraw | create is refused for everyone `canInvite` doesn't pass; the plain token reaches `send` once and no read; an edit after the save changes nothing; withdraw clears the hash; a past date reads `expired` |
| 0.2.0 | Per-site scoping with `tenant` | the site is stamped and can't be changed; staff of another site get 403; a target on another site is refused |
| 0.3.0 | The limiter: the built-in counter, `limits`, `limits.allow`, the sender limit | each limit refuses past its count; an unreadable counter refuses; the host's limiter is used when given |
| 0.4.0 | Reading an offer by link and answering it: `grant`, `canAccept`, `createAccount`, partial answers | opening spends nothing; two answers at once give one winner; every dead link reads the same; a throwing `grant` refuses that offer only; a decline grants nothing |
| 0.5.0 | `onEvent` and the history lines | each step emits its event; no event or history line carries a token, code or hash; a throwing `onEvent` doesn't undo the step |
| 0.6.0 | `hold`, `held`, `canReadHeld` | a held invitation sends nothing; staff read the same record either way; the reason is readable only through `canReadHeld` |
| 0.7.0 | Invite codes: issue, show once, reissue, claim signed in, claim by email | the code is returned once; reissue ends the old code; the per-code limit silences guessing; a sender can't claim their own; a signed-out claim sends a link and grants nothing |
| 0.8.0 | Batch send endpoint, counts only | the answer is the same for a known and an unknown address; a malformed list writes nothing; the batch size cap holds |
| 0.9.0 | Optional React components: the offer page, the code form and the admin's code box, with keyboard and screen-reader support | each renders and submits in jsdom; labels and focus order are checked; the code never appears in a URL after submit |
| 0.10.0 | Multi-use codes, if the open question is answered yes | uses are counted in one conditional write; the cap holds under a race |
| later | A switch guide for a site that had invitations built in: the slug, a field map and a script that rewrites stored records | run against a made-up copy of old records |

The plugin stays 0.x until a live site has run it.

## Open questions

1. **Offers as one list, or roles and targets apart?** This record stores everything offered in `offers[]`. A site that had invitations built in may hold two fields, one for roles and one for places on a record. One list is simpler for every new host and needs a rewrite script for the switch. Is that acceptable?
2. **How long does a code last?** A card may sit in a wallet for months, which argues for no end date until it is entered. A general plugin is safer with one. Proposed default: 90 days, with `codes.days: null` for none.
3. **Multi-use codes.** Wanted at all? If so, should each claim still become its own record, so that withdrawing one person's answer doesn't touch the others?
4. **A different address per offer.** A person might want one offer on their work address and the rest on their own. This needs a confirmation link per address and a way to tie the accounts together, which is the host's business. Proposed: leave it out of the plugin and give the host a `beforeGrant` step where it can do this itself.
5. **New accounts.** Should the plugin ever create an account, or always leave that to `createAccount`? Proposed: always the host, since sign-up rules such as age checks and password setup differ per site.
6. **The built-in counter.** Is a counter collection worth shipping, or should `limits.allow` be required so every host brings its own limiter?
7. **Hash key.** Payload's secret by default keeps setup short. A separate `secret` lets a host rotate one without the other. Should the plugin require its own?
8. **Reminders.** Should the plugin offer a resend for a waiting invitation, with its own limit, or should staff withdraw and send again?
9. **Collection name.** `invitations` is the default slug. Does it clash with anything else planned under `@extantape`?
