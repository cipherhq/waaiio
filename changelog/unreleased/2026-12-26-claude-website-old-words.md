## 2026-12-26 — Old wording on the About, White label, blog and Contact pages

- **What changed:** 40 lines that were out of date, or that nobody could prove, now say what the app does today (37 approved by the Owner on 2026-12-26, and three that repeated the same claims). Examples: the bot speaks five languages, not seven; the trial covers most Pro and Premium features, not all; customers pay on a payment page, not inside the chat; and the made-up results are gone. The founder story keeps its mission line without the numbers.
- **Files:** `app/(marketing)/about/page.tsx`, `app/(marketing)/white-label/page.tsx`, `app/(marketing)/blog/posts.ts`, `app/(marketing)/contact/ContactForm.tsx`, `app/llms.txt/content.ts`, `components/marketing/Footer.tsx`.
- **Footer:** the "Loyalty & Referrals" link is now "Loyalty", because the Features page it opens lists loyalty points but not referrals.
- **What it affects:** words only. No layout, price or fee changes.
- **What could break:** adding a business type or switching on a language fails `lib/__tests__/marketing-true-counts.test.tsx` until the number on these pages is changed with it.
