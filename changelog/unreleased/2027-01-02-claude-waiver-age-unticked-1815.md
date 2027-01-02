## 2027-01-02 — Waiver signing: the "18 or older" box starts unticked (#1815)

**What changed:** on the waiver signing page (`/w/<token>`, which opens `/waiver/<token>`), the box "I confirm that I am 18 years of age or older" used to be ticked when the page opened. It now starts unticked. This follows the Owner's decision of 2027-01-02, option A. One line in **`app/waiver/[token]/page.tsx`** (`isAdult` starts `false`).

**Effect:**
- The Parent / Guardian section shows when the page opens, until an adult ticks the box.
- Signing needs either the box ticked, or the guardian name, relationship and signature filled in. These are the rules that already applied; only the starting state changed.
- A minor's waiver is sent with `is_minor=true` and the guardian details, as before.
- No wording change.

**Tests:** new `lib/__tests__/waiver-age-unticked-1815.test.tsx` renders the real page (4 cases, all 4 fail on the old page):
- the page opens unticked with the guardian section showing;
- it can't be signed unticked without a guardian;
- an adult ticks the box and signs with no minor flag;
- a minor leaves it unticked, the guardian signs, and the waiver is sent with `is_minor=true`.

**Affects:** customers signing waivers. Adults now tick one more box.

**What could break:** nothing on the server. `/api/waivers/sign` is unchanged.
