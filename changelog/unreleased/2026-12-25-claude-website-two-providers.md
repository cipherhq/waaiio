## 2026-12-25 — Public pages name the two payment providers shops can use

**What changed:** The public website said Waaiio works with five payment companies. It works with two, Paystack and Stripe (Owner decision 2026-12-25).

- Terms 5.2, the Privacy Policy, the Refund Policy, the Data Processing Agreement, Features, About and `llms.txt` now name Paystack and Stripe only. About also says the United States uses Stripe, which is what the country setup uses.
- "Last updated" moves on the four legal pages. No other legal sentence changes, and the 14-day promise in the Data Processing Agreement stays.
- This corrects an error in the lists. A read-only check found no record naming the three removed companies, so the companies that handle shops' data stay the same.

**Before the release that carries this:** set "Last updated" on the Terms, Privacy Policy, Refund Policy and Data Processing Agreement pages to the day it goes live. The dates are typed into the pages.

**Files:** `app/(marketing)/{about,dpa,features,privacy,refund-policy,terms}/page.tsx`, `app/llms.txt/content.ts`. Tests: `lib/__tests__/payment-providers-marketing.test.tsx` (new), `lib/__tests__/ghana-coming-soon-marketing.test.tsx` (the Features sentence now says 2).

**What it affects:** Words on public pages only. Checkout, webhooks, refunds, payouts and the dashboard are unchanged, and so is the code for the three removed companies.

**What could break:** A new payment company now means updating these pages and their tests together. The pricing page still names one of the removed companies in a fee answer; that line belongs to the pricing work.
