## 2026-12-10 — Own number forms: notice not lost to one late run, safer "Use this form", nothing while forms are off

**What changed (#1336 follow-up after #1339; reviewer B P2-1, A P3-3 / B P3-1, A P3-2 / B P3-5):**
- `lib/channels/own-number-forms.ts`: the scheduled pass reads moves up to 26 h old for the owner notice. Retries still look at moves up to 24 h old only (S12 unchanged). A move held until its 23 h 50 m last call therefore still gets its notice if the next runs are late or fail, instead of only one 10-minute run. While native forms are switched off, the pass retries and announces nothing.
- `app/api/admin/own-number-forms/route.ts` (support's "Use this form", S13 bind):
  - refuses a Meta form id that another publication row already holds;
  - refuses a form whose name in Meta is not the exact name this attempt used (the one support is shown);
  - after its write, looks again: if two binds of one id raced on different rows, it takes its own bind back (row back to `needs_review`), so no two rows ever keep one id.
  - New admin-only refusal words: "That form id is already used by another form." and "That form's name in Facebook is not "<name>"."
- `app/api/whatsapp/forms-missing/route.ts`: while native forms are switched off, the banner route answers `{ missing: false }` after the ownership check, with no form read.

**What it affects:** own-number Reconnects that moved Meta account (still closed until staging passes). No database change; still needs M600 and M612 applied before this app deploys.

**What could break:** a support bind of a form Meta names differently from the shown name is now refused; support restarts the form instead.
