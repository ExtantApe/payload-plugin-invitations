# Test audit

Kept by this repo's owning session, per `~/Code/CLAUDE.md`, "Test self-audits". Newest first.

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
