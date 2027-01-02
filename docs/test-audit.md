# Test audit

Kept by this repo's owning session, per `~/Code/CLAUDE.md`, "Test self-audits". Newest first.

## 2027-01-01: a link answer and unconfirmed accounts (0.2.1)

- Promise: with `auth.verify` on the users collection, an offer taken by link reaches only an account whose `_verified` is exactly `true`; without it, the address alone decides.
- Covered (`test/answer.test.ts`, 4 new): signed-out accept over REST and the Local API with an unconfirmed account reads `unverified`, grants nothing, sends no answer event and leaves the link alive, then succeeds once the account is confirmed; a decline with an unconfirmed account stores no account; an account with no `_verified` value reads `unverified` too (it fails if the check becomes `!== false`); a collection without `auth.verify` ignores a stray `_verified: false`. The two verify-on tests failed with the check taken out.
- Gaps skipped (and why): a signed-in unconfirmed account (with `auth.verify`, Payload's login refuses only `_verified === false`, and its JWT strategy refuses any account whose `_verified` isn't truthy; its API-key strategy lets one with no value through, and a custom strategy may too; the same check refuses those for a link answer, untested); who may write `_verified` (the host's access rules, not the plugin's; the README tells hosts to restrict it); codes (a claim binds to the signed-in account, not by address).

## 2026-12-08: the review of PR 5 (K1168)

- Promise added: a `codeDaily` rule that is nonsense or allows fewer than one try, and a counter whose insert fails for any reason but a taken slot, refuse every code, the right one too.
- Covered (192 tests, 2 added in `test/codes.test.ts`, committed failing before the fix):
  - `refuses the right code when the counter’s insert fails for any reason but a taken slot`: the address try's insert goes through and the per-code try's insert throws a plain error, once for a look-up and once for a claim. Both read 429, the record is unchanged, and the code looks up again once the database is back.
  - `refuses every code, the right one too, when the per-code rule is nonsense or allows fewer than one try`: `max` NaN, -1, 0 and 0.5, `seconds` 0, -5 and NaN, each for a look-up and a claim. `max: 0` failed before the fix.
- Mutation checks, `test/codes.test.ts` run each time, a test failed each time: `if (!isTaken(error)) return 'broken'` changed to `'full'`; the nonsense-rule check returning `'full'`; the new `max < 1` check taken out.
- Gaps skipped: none new.

## 2026-12-08: the right code gets through a pause (K1168)

- Promise changed: a code paused by its daily count lets the whole right code of a live invitation through, for a look-up and a signed-in claim. Wrong and made-up codes keep the pause answer (429), dead ones 404. A signed-out claim reads 429 while paused. A counter that can't be read still refuses.
- Covered (190 tests, 2 added, 2 changed, all in `test/codes.test.ts`; the tests were committed failing before the fix):
  - `lets the whole right code through while its code is paused` (added): three near misses pause the code, a fourth reads 429, the right code then looks up with 200 and changes nothing, a near miss still reads 429, and a signed-in claim with the right code goes through and grants.
  - `starts a reissued code counting from zero` (added): split out of the pause test, since that test could no longer check it with the right code. A near miss at the fresh code reads 404, not 429.
  - `pauses one code after its daily count ...` (changed): the paused answers now come from near misses, and a signed-out claim with the right code and address reads the same 429.
  - `refuses the try ...` for a counter that can't be read (changed): a host limiter that throws for the code still refuses the right code. One that answers false (a pause) lets the right code through and gives a near miss 429.
- Mutation checks, `test/codes.test.ts` run each time, a test failed each time: the right code refused while paused; a broken counter treated as a pause; the signed-out refusal while paused taken out; a wrong code while paused reading 404 in place of 429.
- What the pause answer reveals, checked: a made-up code pauses the same way (the existing test `counts a well-formed code that matches no invitation ...` still passes), so a 429 says nothing about whether the first 10 letters are real. That was already true before this change. The new 200 against 429 difference only shows whether a whole code is right, which 200 against 404 already showed outside a pause. No worse than before.
- Gaps skipped: a timing measurement of the paused paths, for the reason given in the review entry below.

## 2026-12-08: round 2 of the security review (PR 4)

- Promise changed: a signed-out claim with the wrong address keeps both tries spent, so wrong-address guesses with a known code pause it after the daily count.
- Covered (188 tests, 4 added): `keeps both tries spent on a signed-out claim with the wrong address` (three wrong addresses from three network addresses, then the right address from a fourth reads 429; committed failing before the fix); `keeps the address try spent on a wrong address too`; `gives the address try back on a signed-out claim with the right address`; `gives the address try back on a signed-in claim that is refused` (six tries each from one network address against a limit of four). The wrong-address equality case left the round 1 test, since that path no longer refunds.
- Mutation checks, `test/codes.test.ts` run each time, a test failed each time: the address refund taken out (the 401 and signed-in refund tests); the wrong-address refusal moved after the refunds (both wrong-address tests); the code refund taken out (the round 1 tries-left test).
- Gaps skipped: none new.

## 2026-12-08: the security review of invitation codes (PR 4)

- Promises changed: once the whole code matches, both tries are given back on every path (the address try stays spent only for a signed-out claim with the wrong address); `canAccept` is asked about a decline by code, about every offer; a made-up well-formed code is counted on its first part and pauses like a real one; unknown keys in `codes` stop the start.
- Covered (184 tests, 7 added in `test/codes.test.ts`, one more case in the startup test). The five behaviour tests were committed failing before the fix:
  - `gives a matching code its tries back on every refused claim`: three claims `canAccept` refuses, a refused decline, a signed-out 401, the sender's own claim and a wrong address, then wrong tries from fresh addresses until each code pauses. The vetoed invitation has as many left as an untouched one.
  - `counts a well-formed code that matches no invitation against its own first part`: a made-up code and a near miss on a real code each add two counter rows, and the made-up code pauses after three.
  - `asks canAccept about a decline by code too, with every offer`: 403, `canAccept` asked once with both offers, the record and events unchanged.
  - `reads wrong-account for a signed-in account from another auth collection`: a second auth collection is added to the made-up site. 403 `wrong-account` three times against a per-code limit of 2, nothing written, and the code still looks up.
  - `refuses to reissue a record that has no code`, `reads a code on a record that is no longer pending as dead`, `reads every code as dead on a plugin that is turned off` (a matching record written straight to the database): guards that had no test of their own. They pass on the code before the fix too, which is right, since they pin guards that were already there.
  - the startup test refuses `{ lifetime: 30 }`, `{ lifetimeDays: 30, maxUses: 2 }` and `{ days: 90 }`.
- Mutation checks, each guard taken out in turn, `test/codes.test.ts` run, a test failed every time: the users-collection check on a claim; the code check on reissue; the off switch in the code look-up; the pending check on read; giving the code's try back after a match on a claim; asking `canAccept` about a decline; counting a made-up code's try (it was given back when no record matched).
- Gaps skipped (and why): timing is not measured. The test checks the same counter writes happen for a made-up and a real first part, and the code compares against a stand-in so both paths compare once. A timing test would be flaky on a shared machine. With a host limiter nothing can be given back, as the owner decided, and the built-in counter is what the tests run.

## 2026-12-08: invitation codes (K931, 0.2.0)

- Promises added: with `codes` on, each invitation gets a code that reaches `send` once and is stored only as two keyed hashes; no read, event or log line carries the code or a hash; a code lasts until used unless `codes.lifetimeDays` is set, apart from `linkDays`; a signed-in claim binds the invitation to that account in one conditional write; tries pause per address (`code`) and per code (`codeDaily`), never end an invitation, and fail closed; a signed-out claim with an address writes nothing and reads the same whether an account exists; a right look-up spends nothing; staff or the sender can reissue, and the old code and link stop at once; the sender can't claim their own; a refused or paused claim leaves the record and the events as they were; every dead code reads the same.
- Covered (177 tests, 37 added in `test/codes.test.ts`; the harness also records the code and the keys of what `send` got). The tests were committed failing before the code.
- Mutation checks. Each guard below was taken out in turn and `test/codes.test.ts` run. Every one made a test fail:
  - the constant-time comparison of the whole code (a near miss on the last letter was let in): the dead-code test and the per-code pause test.
  - the code hash in the claim's conditional write: the claim held at its seam while a reissue lands.
  - the claim's conditional write, replaced by a write by id: 16 claims at once, and the held claim.
  - the date check when a code is read: the `lifetimeDays` test and the dead-code test.
  - no self-claim: the sender's own claim.
  - the address check for a signed-out claim: the wrong-address test.
  - the 401 for a signed-out claim (it fell through to binding): the sign-in test.
  - the address limit: wrong look-ups count, claims pause per address, and the broken counter.
  - the per-code limit: the pause test and the broken counter.
  - refusing a try with no address: the no-address test.
  - giving tries back on a right look-up: the spends-nothing test. Giving them back on a wrong one too: the pause test.
  - the old code hash in the reissue's conditional write: four reissues at once.
  - reissue access for anyone, and asking `canInvite` with `create` in place of `reissue`: the sender test.
  - the reissue's transaction guard, its send limit and its waiting check: one test each.
  - `codeHash` and `codeKey` in the GraphQL removal list, and the field's `hidden` and read access: the no-read test.
  - clearing the code on a withdrawal and on an answer: the withdrawal test and the claim test.
  - `canAccept` for a claim: the inviter-sees-nothing test.
  - a paused code's `limitHit` with no invitation id: the pause test.
  - 26 secret letters cut to 25: the 128-bit test.
  - the read-only refusal for a claim: its test.
  - the code counting toward whether an invitation waits: the until-used test and the withdrawal test.
  - stripping the code's hashes from what host functions get: this one survived the first run, because `send` gets a record Payload had already stripped. Added `hands canAccept an invitation with no hash or key in it`, which goes through the raw record, and it now fails under the mutation.
- Gaps skipped (and why):
  - the code-in-date condition inside the claim's conditional write. It needs a code to run out between the claim's read and its write, a window of milliseconds. The read already refuses an expired code, and a test covers that.
  - `status: pending` in the shared conditional write. Every spend clears the hash it matches on, so the hash already makes the write single-use, and taking the status out alone changes nothing a test can see.
  - two copies of the plugin with codes. The helpers find the copy by slug with the same code the link helpers use, which is covered for links.
  - `timingSafeEqual` itself. `sameHash` is shared with the link and has its own test. A switch to `===` would pass every test, since timing isn't measured here.
  - a real mail service, proxy, browser, SQL adapter or a person typing from a card: none runs here.

## 2026-12-03: the exported helpers with several copies, a plugin that is off, writes with no transaction

- Promises changed or added: `lookupOffer` and `answerOffer` reach only the collection the caller names, and refuse a call that names none on a site with several copies; a plugin that is off starts without asking the database for a transaction; a send or a withdrawal with no transaction is refused, with nothing written and no email, unless `allowNoTransactions` is `true`; `onEvent` hears `created` inside the transaction.
- Covered (140 tests, 20 added: 19 in `test/hosts.test.ts`, 1 in `test/sending.test.ts`):
  - `look a link up only in the collection the caller names`: each copy's link is live in its own collection and a 404 `invalid` in the other.
  - `answer a link only in the collection the caller names, and leave the other copy’s record as it was`: an answer against the other copy reads 404 `invalid`, both stored records are byte for byte unchanged and no `grant` runs. Then each link is answered in its own copy, and only that copy's record and `grant` change.
  - `refuse a call that names no collection, say which ones there are, and change nothing`: both helpers, both links. A thrown error with no status that lists the two slugs and holds no token, the records unchanged, no limiter row added, no event, no grant, and both links still live.
  - `refuse a slug that is no invitation collection, and change nothing`: four wrong slugs, including another collection on the site and `constructor`.
  - `starts on a database without transactions, asks it for none, and still refuses every send`: a site that is off starts on an adapter with transactions off. Sends read 403 through the Local API, server code and REST, with no row, email or event.
  - `opens a transaction at startup only when it is turned on` (two tests): a count of the transactions opened while the plugin's startup code runs, 0 when off and 1 when on.
  - `refuses a send ..., with nothing written, nothing counted and no email` (three tests: the Local API with `disableTransaction: true`, the Local API and REST while the adapter answers null for a new transaction): status 500, the reason, no address in it, no invitation row, no limiter row, no email, no event, and the same send then goes through with a transaction.
  - `refuses a withdrawal ..., with the record as it was and no email` (the same three ways): status 500, the reason, the stored record byte for byte the same, no email, no event, the link still live, and the same withdrawal then goes through with a transaction.
  - `allows a send ..., with exactly one email` and `allows a withdrawal ..., and the one email is the send’s` (three ways each, on a site with `allowNoTransactions: true`): one row, one email, the `sent` event and history line, nothing left waiting for a commit, and a withdrawn link that reads as dead.
  - `tells onEvent of created inside the transaction, so the hook has heard of a save the host then rolls back`: the hook is called before the rollback with the request that carries the open transaction. An audit line written with that request is gone after the rollback, and one written on its own stays.
  - Changed, not added: the withdrawal that overlaps an answer with no transaction, and the plain withdrawal with no transaction, now run on a second site that passes `allowNoTransactions: true`. On the main site they would be refused. A lookup that names the one collection of a one-copy site is checked against the unnamed call.
- Gaps added: the 20 tests above. Twelve fail on the previous head: the four on the helpers, two of the three on a plugin that is off (the turned-on case passes there too), and the six refusals.
- Gaps skipped (and why): a database that really stops giving transactions (it needs a member taken out of a replica set mid-run, and the plugin only reads what `beginTransaction` answers, which the test sets); the refusal through GraphQL and through a bulk update (one hook serves every route, and the Local API and REST are both run); a host hook that drops the transaction after the plugin's check (the host's own doing, and no promise is made); three or more copies (the lookup is by slug, so a third behaves as the second); an answer with no transaction (deliberately allowed, and already covered).

## 2026-12-03: databases without transactions, a narrower 409, two copies of the plugin

- Promises changed or added: the site refuses to start on a database with no transactions unless `allowNoTransactions` is `true`; with it, a send emails once and records `sent` or `sendFailed`; only a write conflict or a unique-field clash reads as the 409 for a waiting invitation; every copy of the plugin on one database gets that 409.
- Covered (120 tests, 14 added, all in `test/hosts.test.ts`):
  - `refuses to start, and says how to turn transactions on or accept sending without them`: a site on an adapter with transactions off rejects at startup, and the message names the replica set and the option.
  - `takes only true or false for allowNoTransactions`: six wrong values stop the build.
  - `starts, and the database really has no transactions`: the site starts with the option, and the adapter answers null for a new transaction.
  - `sends exactly one email for a send through the Local API, and records it` and `sends exactly one email for a send over REST, and records it`: one email, events `created` then `sent`, history `created` then `sent`, nothing left waiting for a commit, and the emailed link looks up as live.
  - `keeps the invitation waiting when send throws, and records the failure, over the Local API and REST`: status `pending`, history `sending failed`, a `sendFailed` event with the reason code, no email, and the thrown message in no event.
  - `ends same-moment sends to one address with one invitation and one email, four rounds`: 8 real parallel sends without transactions, one 201 and 409s with the reason.
  - `gives every loser of a same-moment send a 409 with the reason` (one test per copy of the plugin, six rounds of ten real parallel sends through the Local API and REST): one 201, nine 409s, one row and one email.
  - `keeps the two collections apart`: one sender invites one address through each copy.
  - `that only carries the retry label is not called a waiting invitation` (one test per copy): the error reaches the Local API caller with its own code, REST reads 500 without the reason, no row, no email, no event, and the same send then goes through.
  - `that is a lost write reads as the 409` (one test per copy): status and reason over the Local API and REST, and no row.
- Gaps added: the 14 tests above. Nine fail on the previous head.
- Gaps skipped (and why): a real change of primary (it needs a replica set with more than one member and a forced election, and the mapping only reads the error's code, which the made-up error exercises); a MongoDB that is not a replica set (the adapter turns transactions off the same way for it, and the suite's database is a replica set); a failure partway through a withdrawal without transactions (the README states the limit, and no promise is made); the exported `lookupOffer` and `answerOffer` on a site with two copies (not changed here); adapters other than MongoDB (none runs here).

## 2026-12-02: the third review

- Promises changed or added: every send that loses a same-moment race to one address reads a 409 with the duplicate's reason, whether it lost on the unique field or on a database write conflict, over REST and the Local API; the README states that `overrideAccess` skips `canDelete` and that a `canAccept` refusal leaves the invitation pending with no event.
- Covered (106 tests, 3 added):
  - `give every loser a 409 with the reason and keep one invitation` (added, one test each for Local API only, REST only and both mixed, six rounds of ten sends): exactly one 201, nine 409s that carry the reason and none of the database's wording, one stored row and one email. They failed on the previous head, where the conflict losers read a 500 or a raw database error.
- Gaps added: the three tests above.
- Gaps skipped (and why): the README's `canDelete` and `canAccept` lines are prose and the code didn't change (an existing test covers each refusal); a write conflict on a database other than MongoDB (only MongoDB runs here); a conflict while a stale record is released (it needs two sends holding the same expired record at once, and the same mapping is used as for the insert).

## 2026-12-02: the second review

- Promises changed or added: the person who answered is told `refused` when `grant` throws, with no reason, and staff and the audit trail can't tell (this replaces the promise in the entry below that the reply is the same either way); a withdrawal never overwrites an answer and reads 409 when the answer got there first; the plugin refuses to start when a function option is given anything else; every test stops what it started and removes only the folder it recorded.
- Covered (103 tests, 18 added, 5 rewritten):
  - `tells the person who answered that an offer was refused when grant throws, with no reason, and the link stays spent` (rewritten): the whole reply body is compared, the stored answers read `accepted`, the error's words are in no reply, row or event, the link is spent, and an inviter who isn't staff can't read the outcome.
  - `tells the person the same through server code, with nothing of the error in the result` (added): `answerOffer` returns `refused` and nothing else for that offer.
  - `shows staff and the audit trail the same thing whether grant went through or threw, while the person who answered is told` (rewritten): what staff read over Local, REST and GraphQL and what `onEvent` receives are identical for a granted answer and one where every `grant` threw, and the reply reads `refused` for each.
  - `a withdrawal that overlaps an answer` (added, three tests of four rounds each): a test seam holds the withdrawal after its read and check. The person then answers and the grant runs. The withdrawal is released and reads 409 with its reason, and the stored record is byte for byte what the answer left: `answered`, no hash, no `withdrawn` history line, no `withdrawn` event, one grant. Run through the Local API inside Payload's transaction, the Local API with `disableTransaction`, and REST. Each checks whether a transaction was begun, so both paths are known to have run.
  - `still withdraws a waiting invitation with no transaction, and clears the hash` (added).
  - `lets exactly one win between an answer and a withdrawal` (rewritten): it now checks the withdrawal's own result on both outcomes. It used to discard it.
  - `setup mistakes` (11 added by `it.each`, 1 more added): each of `canInvite`, `canManage`, `canDelete`, `canAccept`, `onEvent`, `senderLabel`, `isReadOnly`, `limits.allow` and `limits.addressOf` given `true`, `false`, two strings, 1, 0, `null`, an object and an array refuses to start with a message naming the option, and starts with a function or nothing. `grant` and `send` the same, and `undefined` too. `limits` that isn't an object. The message names the kind of value and never prints it.
  - `gives one plain refusal when canAccept says no` and `treats anything but an exact true from canAccept as a refusal` (rewritten): both run on the main site through a swappable rule. They check the status, the reason and that the stored row is unchanged. The second used to start six sites in a row, which is what ran past the time limit on a slower machine. The first looked for `18` in stored rows, which a date or time can hold. It now looks for a marker string.
  - `the test harness` (added): a site whose work throws is stopped, its recorded folder is gone and a neighboring folder is untouched.
  - Every site started inside a test now runs through `withSite`, which stops it in a `finally`. The three sites started in `beforeAll` stop in `afterAll`.
- Gaps added: all of the above.
- Gaps skipped (and why): telling a deliberate refusal in `grant` from a fault (the plugin can't, and the decisions file says so); a write conflict on a database other than MongoDB (only MongoDB runs here); a withdrawal against an answer inside a host's own transaction (the answer's conditional write then waits on or conflicts with the withdrawal, and either way one of them is refused, but no test holds both open); a process killed outright mid-test (no `finally` runs then, so a folder can stay behind; nothing in the suite can clean up after its own kill).

## 2026-12-02: the answer to the person, after three rulings

- Promises changed: the reply to the person answering is the same whether `grant` went through or threw; the design record names no event the code doesn't send; the README says the two unique fields need a SQL migration nobody has written.
- Covered (85 tests, none added, two rewritten): `refuses only the offer...` became `gives the person the same answer whether grant threw or not, and the link stays spent` (a throwing grant for one offer reads `accepted` for both, the other offer is still given, the reply has no `refused`, the link stays spent and a second try reads 404). `shows the person, staff and the audit trail the same thing` now compares the person's whole reply, status and body byte for byte, between a granted answer and one where every `grant` threw, and checks the body has no wording about failure.
- Gaps added: none. The design record and README lines are prose, so no test reads them.
- Gaps skipped (and why): timing of the reply when `grant` throws against when it doesn't (the host's `grant` sets that, and the plugin awaits it either way); SQL migration (none exists).

## 2026-12-02: after the maintainers' review

- Promises added or changed: an update never returns a record to someone who can't read it, and a non-withdrawal update is refused; only the sender or `canManage` withdraws, and the host can tell a withdrawal from a send; no header is trusted unless the host says so; a request with no address can't spend anyone else's tries; simultaneous tries pass up to the limit; `canAccept`'s reason is shown to nobody, and nobody learns how a `grant` came out; the email follows the commit; a sender can't learn of another sender's invitation or of a target they can't read; simultaneous sends to one address leave one live invitation; the answer's writes join the host's transaction; the server sets the dates; `enabled` is a boolean.
- Covered (85 tests in the same three files). Each of these failed on the first build:
  - `an update is never a way to read`: empty, made-up and withdrawal updates of another sender's record through Local, REST, GraphQL and a bulk update return 403 with no record text and change nothing; the same on the sender's own record return 400.
  - `who may withdraw`: an inviter who didn't send it is refused on all three routes, the link keeps working and the host isn't asked; `canInvite` sees `create` then `withdraw` and can refuse the sender; staff withdraw without `canInvite`.
  - `looking up and answering a link`: rotating the caller's part of `x-forwarded-for` buys no extra tries (3 of 20 pass at a limit of 3); writing the invitee's address in front spends none of theirs; 20 tries with no address are refused and the invitee still gets in; two proxies; twelve tries held between read and write and released together, exactly ten pass; eight sends at once at a limit of three, exactly three saved; the unique slot index exists; a duplicate spends a send try.
  - `answering`: a `canAccept` refusal reads the same byte for byte signed in and signed out, over REST and Local, and the host's words are in no response, row or event; with a `grant` that throws for every offer, what staff read over Local, REST and GraphQL and what `onEvent` receives match a fully granted answer exactly, and the person answering reads `accepted` too; an inviter can't read the outcome.
  - `the email and the transaction`: a save in a host transaction sends nothing until the commit, nothing at all after a rollback, and leaves nothing waiting; the plain token is nowhere on `req.context`.
  - `the API surface`: the printed GraphQL schema has no `tokenHash` or `liveKey`; four map filters give a 400 over REST and Local, and an ordinary filter still works.
  - `what a sender can learn while sending`: another sender's waiting invitation gives a 201 shaped like any other; own and staff-readable ones give 409; a hidden target and a missing one give the same 400 and save nothing; client dates are ignored.
  - `sends to one address at the same moment`: eight at once over Local and REST mixed, four rounds, one row and one email each; the sender can send again after expiry, withdrawal and answer; the key is never returned.
  - `the answer and a host transaction`: an answer inside a rolled-back transaction leaves the link alive, and a committed one keeps it; the account lookup passes `pagination: false`.
  - `setup mistakes`: `enabled` values that aren't booleans, and a missing or bad address source.
- Gaps added: all of the above. Five older tests were rewritten because the behavior they pinned was the fault: edits being dropped with a 200, an inviter withdrawing another's invitation, the shared no-address bucket, the `canAccept` reason reaching the caller, and the `refused` line in the record.
- Gaps skipped (and why): a real proxy (headers are set by the test); SQL adapters and their migration for the two unique fields (MongoDB only here, and the README now says no migration exists); the exact error a losing simultaneous send reads through the Local API (it depends on where the database stops it, so the test checks that it is refused and that one row and one email remain); two different senders racing to one address (allowed by the rule, so there is nothing to refuse).

## 2026-12-02: first build

- Promises: only an exact `true` from `canInvite`, `canManage`, `canDelete` passes; only a hash is stored and the plain token never leaves `send`; a sent invitation can only be withdrawn; withdrawal kills the link at once; expiry reads without a write; one answer for every dead link; opening a link spends nothing; one of two simultaneous answers wins; a throwing `grant` refuses only its offer; a throwing `onEvent` or `send` undoes nothing; every limit fails closed; the plugin off refuses sends and answers.
- Covered (`test/sending.test.ts`, `test/answer.test.ts`, `test/limits.test.ts`, 59 tests): each promise above through Local API, REST and GraphQL where those routes exist (answers have no GraphQL route, and a test says so); non-true answers (`'true'`, 1, undefined, null, objects, throws, rejections) for `canInvite`, `canManage` and the limiter; signed out, non-staff, staff and read-only for create, read, withdraw and delete; the plain token absent from raw stored documents, events, history and responses; hash keyed by secret and purpose, constant-time comparison; bad choices refused before anything is spent; wrong account, no account, `canAccept` verdicts; sixteen answers at once over Local and REST, four rounds; answer against withdrawal; limits per address and per sender, window expiry, concurrent tries, counter unreadable or unwritable, nonsense rules, host limiter and its non-true answers; no address in clear in the counter; TTL index; setup mistakes.
- Gaps added: none beyond the above; this is the first audit.
- Gaps skipped (and why): a real mail service and a real proxy (host's side, mocked with a function and a header); databases other than MongoDB (the plugin uses Payload's adapter calls, but only MongoDB is tested); the admin UI (no components yet); the two-step write failing between the spend and the record (logged, covered by reasoning only); two saves racing past the one-waiting rule (accepted, recorded in the decisions).

## 2026-11-29: first audit (starter kit)

- Promises: none yet.
- Covered: none yet.
- Gaps added: none.
- Gaps skipped (and why): none.
