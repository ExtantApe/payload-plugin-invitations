# Invitation codes: design for 0.2.0

Written 2026-12-08, before the code (task K931). Codes are an addition beside the emailed link. On keeping invites in this standalone plugin, the owner's words (bottle 00487, relayed by Simon): "Recommended but don't they already exist?" See `docs/decisions.md`. The asks below come from a proposal from the Captive Origins side. Where the owner decided a point it says so.

## The shape in one paragraph

A host turns codes on with `codes: {}`. From then on every new invitation still goes to an email address and still gets its link, and it also gets a code. The host's `send` receives the code beside the link, once. A person who holds the code can look the invitation up, and a signed-in person can claim it with the code, which answers it for their own account. Staff or the sender can reissue the code. With `codes` left out, nothing about the plugin changes.

## Each ask, the choice and why

**A code lasts until used ([owner]: "Until used (Recommended)", bottle 00487, see `docs/decisions.md`; "a code lasts until used" is a paraphrase).** New option `codes.lifetimeDays`. Left out, a code has no end date and works until the invitation is answered or withdrawn. A host can set a number of days. Emailed links keep `linkDays`, 7 by default, and the two are set apart. This is written as a proposal that follows the ruling "until used". The record gains `hasCode` and `codeExpires` (empty when the code has no end). A record waits while it is pending and either its link or its code still works. It reads `expired` only when both have run out.

Cost: with the default, an invitation with a code waits until someone answers or withdraws it. The one-waiting-invitation rule per sender and address holds for that whole time, so a sender who wants to send again withdraws first.

**The code itself.** 36 characters from `a` to `z` and `2` to `7`, shown in nine groups of four. The first 10 characters (50 bits) find the record. The other 26 (130 bits) are the secret part. Typing is case-insensitive and ignores spaces and hyphens. Only two keyed hashes are stored, both HMAC-SHA-256 keyed from the plugin's secret with their own purpose label: `codeKey` of the first part, used to find the record, and `codeHash` of the whole code, compared with `timingSafeEqual`. The plain code is never a field. Both hashes are hidden the way `tokenHash` is: field access refuses them, they are stripped from what host functions see, and they are taken out of the GraphQL types.

Why a finding part: the per-code limit needs to know which code a wrong try was aimed at. With one hash of the whole code, a wrong code matches no record and there is nothing to count against. The positions plugin's reviewed code used the same split. Why 36 characters and not that code's 48: 130 secret bits clear the 128-bit floor, and a person may type this from a card.

**A code binds to whoever claims it, once.** A claim is an answer made with the code by a signed-in account. It is one conditional write that matches the record's id, `pending`, the current `codeHash` and a code still in date. It sets `answered`, puts the claiming account in `user`, records the choices and clears both hashes and the link's hash. Of two claims at the same moment, one wins and the other reads a dead code. The link stops working at the same moment, and a link answer kills the code the same way.

**Wrong tries pause, they never end an invite.** (Changed 2026-12-08, K1168: the owner decided the whole right code gets through a pause, "No, let the right code through". A paused code answers 429 to a wrong or made-up code, as before, and lets a full match of a live invitation through for a look-up and a signed-in claim. A signed-out claim reads 429 while paused, so addresses can't be tested past the daily count. A counter that can't be read still refuses everything.) Two new limits on the existing counter, with the existing address handling (`limits.proxies` or `limits.addressOf`): `code`, 10 an hour per network address, and `codeDaily`, 20 a day per code. Order on every code request: the address try, then the per-code try on the hash of the first part, then the record is found by that hash, then the full comparison. Changed after the security review: the per-code try now comes before the look-up, so a made-up code is counted and paused the same way as a real one and does the same work. A request with no address, or a counter that can't be read or written, is refused. A paused code answers 429 with the same words as the address limit, and nothing is written to the record. A reissued code counts from zero, because its finding part is new.

**Delivery through `send`.** `send` gets `code?: string` beside `url`. It is there only when codes are on. The plain code travels from the save to `send` the way the token already does, kept beside the request and never on it, and is dropped once used. `send` is called after the commit, as today. Its contract is otherwise unchanged.

**A signed-out claim with an email.** The person gives the code and the email address. The plugin checks the code, then that the address matches the invitation's, ignoring case and outer spaces. It creates no account, calls no `grant` and writes nothing to the record. A match answers 401 `sign-in`, "Sign in, or make an account, then enter the code again.", the same whether an account exists for that address or not. A wrong address reads the one dead-code answer. A signed-out claim with no address at all reads 400 before any try is spent, since it tells nothing about the code.

Chosen over binding the invite to the address pending sign-in, because that would need a second write when the person signs in, and a pending bind is a state the inviter could see. This keeps the claim one conditional write. Once signed in, the person claims with the code alone, and it binds to the account they signed in with.

**The look-up that spends nothing.** `POST /<slug>/code` with `{ code }`, and `lookupCode(req, code)` for server code. It answers in the same shape as the link look-up (`name`, `note`, `from`, `expires`, `offers`), with `expires` the code's end or `null`. Each look-up takes an address try and a per-code try first, so a guess is counted before it is checked. When the code is right, both tries are given back, the record is untouched and nothing is bound. When it is wrong or dead, the tries stay spent and the answer is the one dead-code answer.

Unsure: giving tries back works with the built-in counter only. A host that brings its own limiter through `limits.allow` has no way to be handed a try back, so there a right look-up costs one try. The README says so. A `limits.refund` hook would close that, and it was left out as more API than the case needs.

**Reissue.** `POST /<slug>/reissue` with `{ id }`, and `reissueCode(req, id)`. Staff (`canManage`) or the sender (asked through `canInvite` with `operation: 'reissue'`) may reissue a waiting invitation. It counts against the reissuer's `send` limit. One conditional write that matches `pending` and the code hash that was read swaps in a new code, a new link token and fresh dates for both. The old code and the old link stop at once. After the commit, `send` gets the new link and the new code. Two reissues at the same moment: one wins and the other reads 409. Staff refusals carry plain reasons, as staff refusals already do.

Why the link is replaced too: `send` has always had a `url`, and a reissue that sent no link would have changed that contract for every host. Why fresh dates: a sender can already withdraw and send again, which gives fresh dates, so a reissue gives nobody a new power. Both are listed below for a decision.

**No self-claim.** The account that sent the invitation can't claim it. It reads the one dead-code answer, the same as the link already does.

**The inviter sees nothing different.** A claim that `canAccept` refuses writes nothing and sends no event, as a refused link answer already does. The person claiming reads 403 `not-allowed`, the link's refusal, and not the shared 404: they already hold the whole code. Changed after the security review: `canAccept` is asked about a decline by code too (about every offer, since an empty list would pass a host check such as `offers.every(...)`), and once the whole code matches both tries are given back on every path, so a refused claim leaves no count behind. Code tries are counted in the limits collection, keyed by a hash, and never on the record. A paused code's `limitHit` event carries no invitation id. So for an address the host holds back, such as a child's, a paused code or a vetoed claim, the record and the events are exactly those of an invitation nobody has touched yet. No reason is stored or sent.

**Every refusal reads the same.** Every dead or wrong code, whether wrong, malformed, unknown, expired, spent, withdrawn, replaced by a reissue, the sender's own, aimed at the wrong address when signed out or from another copy of the plugin, reads 404 `invalid`, "This invitation code isn't valid." The link's answers are untouched.

**Transactions.** A reissue sends an email, so it runs under the same guard as a send: it opens a transaction when the request has none, and when the database gives none it is refused with the existing 500, unless `allowNoTransactions: true`. A claim follows the answer: it needs no transaction, and its writes join one the host opened.

## Decided

The owner decided all six on 2026-12-08, as built. The words are in `docs/decisions.md`.

## The six points that were open

1. The code's default life is no end, following the ruling. The design record had proposed 90 days.
2. A reissue also replaces the link and gives both fresh dates.
3. A paused code answers 429, so someone who has the finding part of a code learns that the first 10 characters are real. That says nothing about the 130-bit secret part. The other choice is to answer `invalid`, which would tell a real person their code is dead when it is only paused.
4. A signed-out person can't decline with a code. They are asked to sign in first, where a link lets anyone decline.
5. Each claim and look-up spends a per-code try before the comparison, so 20 wrong tries in a day also pause the right code for the rest of that day. (Answered 2026-12-08: "No, let the right code through". See the change note above and `docs/decisions.md`.)
6. With a host limiter, a right look-up costs a try.
