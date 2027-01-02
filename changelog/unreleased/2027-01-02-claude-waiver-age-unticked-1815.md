## 2027-01-02 — Waiver signing: the "18 or older" box starts unticked (#1815)

**What changed:** on the waiver signing page (`/w/<token>`, which opens `/waiver/<token>`), the box "I confirm that I am 18 years of age or older" used to be ticked when the page opened. It now starts unticked. This follows the Owner's decision of 2027-01-02, option A. One line in **`app/waiver/[token]/page.tsx`** (`isAdult` starts `false`).

**Effect:**
- The Parent / Guardian section shows when the page opens, until an adult ticks the box.
- Signing needs either the box ticked, or the guardian name, relationship and signature filled in. These are the rules that already applied; only the starting state changed.
- A minor's waiver is sent with `is_minor=true` and the guardian details, as before.
- No wording change.

**Signature kept (review finding, and #1841):**
- Sizing a canvas clears it. The page used to set both canvases up again on every age-box change and submit retry, while still counting the signature as drawn. So an adult who signed and then ticked the box (now the normal order) could send a blank signature, and so could a failed-submit retry. Each canvas is now set up once, when it first appears.
- Ticking the box also clears the "guardian has signed" flag. If the box is unticked again, the guardian signs again on the new blank canvas. This closes #1841.

**Tests:** new `lib/__tests__/waiver-age-unticked-1815.test.tsx` renders the real page (7 cases: 4 fail on the old page, and 3 more fail on the first head of this PR):
- the page opens unticked with the guardian section showing;
- it can't be signed unticked without a guardian;
- an adult ticks the box and signs with no minor flag;
- a minor leaves it unticked, the guardian signs, and the waiver is sent with `is_minor=true`;
- ticking after drawing and a failed-submit retry don't set the signer canvas up again;
- after tick and untick, the guardian must sign again.

**Affects:** customers signing waivers. Adults now tick one more box.

**What could break:** nothing on the server. `/api/waivers/sign` is unchanged.
