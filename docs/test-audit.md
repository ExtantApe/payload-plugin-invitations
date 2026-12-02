# Test audit

Kept by this repo's owning session, per `~/Code/CLAUDE.md`, "Test self-audits". Newest first.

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
