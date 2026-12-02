# Changelog

## Unreleased

- New plugin, first build. One `invitations` collection with an emailed link that works once, a keyed hash of each token, expiry, withdrawal, the lock after send, `canInvite`, `canManage`, `canDelete`, `send`, `grant`, `canAccept`, `onEvent` with history lines, `isReadOnly`, `POST offer` and `POST answer` endpoints (also `lookupOffer` and `answerOffer` for server code), and a rate limiter that fails closed (built-in counter or your own `limits.allow`). Not security-reviewed by anyone but its author. Not published. Tested: 59 tests on an in-memory MongoDB replica set through Local API, REST and GraphQL, including 16 simultaneous answers to one link (exactly one wins), every refusal path, constant-time hash comparison, and that the plain token appears in no stored record, event, history line or response. Not tested: a real mail service, a real proxy and its `x-forwarded-for` header, a database other than MongoDB, a live site, a browser, and any version of Payload other than 3.92.1. Invite codes, per-site scoping, held invitations, batch send and React components are not built.

- Docs: the design record `docs/architecture/0001-design.md`, a README that describes the planned plugin and its options, and a dated decisions entry. Tested: the leak check; these are docs only. Not tested: everything the docs describe, because there is no code yet.
