## 2026-12-24 — Structured admin editor for the reply_fair_use setting

**What changed.** The `reply_fair_use` platform setting now has a dedicated form in the admin **Platform Settings → Messaging** tab, instead of landing as a raw-JSON box under "Other". The editor exposes every field the server contract allows: the three monthly free-reply caps (Free/Pro/Premium), trial free replies, grace replies per month, the payment-step exempt daily cap, `counting_starts_at` and `soft_until` (with a one-click "Next UTC month" helper and a clear button), and the optional per-country Meta cost rates. Client-side validation mirrors `private.reply_fair_use_problem` (M598) so the Save/Create button disables with the exact reason before a round-trip.

**Files.**
- `admin/src/pages/PlatformSettings.tsx` — new `ReplyFairUseEditor` component + `replyFairUseProblem`/`hasReplyFairUseErrors` validators + `isReplyFairUseKey` predicate; `reply_fair_use` added to the Messaging group; wired into both the configured-value and unconfigured-"Configure" render paths and their Save-disable guards; a `KEY_DESCRIPTIONS` entry; corrected a stale "17 individually writable" comment to the actual count (16).
- `admin/src/__tests__/topup-packages-editor.test.tsx` — scoped the "Not configured" assertion to the `messaging_topup_packages` row, since the Messaging tab now also carries `reply_fair_use`.

**What it affects.** Admin-only UI. No change to the save route, the `save_commercial_config` RPC, the M598/M683 server contract, or any value in the database. `reply_fair_use` was already an allowed commercial key (M683, #1544); this only replaces how an admin edits it.

**What could break.** Any admin test that assumed exactly one "Not configured" placeholder in the Messaging tab (the one such test is updated here). The editor emits `null` for an empty required number so the mirror validator flags it exactly as the DB would; if the server contract in M598 ever changes its allowed keys or ranges, `replyFairUseProblem` must be updated to match.
