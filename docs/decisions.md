# Decisions

Dated decisions for this repo, newest last.

- 2026-11-29: created from the ops starter kit, area `co-plugins`.
- 2026-11-29: design record `docs/architecture/0001-design.md` proposed for the maintainers' review. Design only, no code. It follows the owner's direction of 2026-11-28 to merge the features of the site this came from back into the plugins and then switch that site over, with EXTANT APE owning the plugin under MIT. One `invitations` collection; delivery by an emailed link or a code handed over in person; only keyed hashes stored; nothing granted until the person presses a button; the host supplies `canInvite`, `canManage`, `grant`, `send` and `onEvent`; access passes only an exact `true`; every limit fails closed; the plugin sends no email and writes no role itself. Releases start at 0.1.0, one feature per pull request. Open questions are listed at the end of the record.
