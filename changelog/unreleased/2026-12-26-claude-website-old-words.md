## 2026-12-26 — Old wording on the About, White label, blog and Contact pages

- **What changed:** 41 lines that were out of date, or that nobody could prove, now say what the app does today (37 approved by the Owner on 2026-12-26, three that repeated the same claims, and one heading approved after them). Examples: the bot speaks five languages, not seven; the trial covers most Pro and Premium features, not all; customers pay on a payment page, not inside the chat; and the made-up results are gone. The founder story keeps its mission line without the numbers.
- **Files:** `app/(marketing)/about/page.tsx`, `app/(marketing)/white-label/page.tsx`, `app/(marketing)/blog/posts.ts`, `app/(marketing)/contact/ContactForm.tsx`, `app/llms.txt/content.ts`, `components/marketing/Footer.tsx`.
- **About heading:** "WhatsApp can't be automated" is now "Answering by hand takes too long" (approved by the Owner on 2026-12-26). The old heading was untrue and did not fit the line under it.
- **Footer:** the "Loyalty & Referrals" link is now "Loyalty", because the Features page it opens lists loyalty points but not referrals.
- **What it affects:** words only. No layout, price or fee changes.
- **What could break:** adding a business type or switching on a language fails `lib/__tests__/marketing-true-counts.test.tsx` until the number on these pages is changed with it.
