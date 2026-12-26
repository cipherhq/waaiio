## 2026-12-26 — Legal pages carry the real release day

**What changed:** The four legal pages whose words this release changes now say "Last updated: December 26, 2026" instead of the placeholder December 25, 2026.

- The Terms, the Privacy Policy, the Refund Policy and the Data Processing Agreement each have the date typed into the page, so each one is set by hand.
- This is the release-day step that PR #1585 asked for: it named only Paystack and Stripe on those four pages and left the dates as placeholders to be moved on the day the change goes live.
- The five other legal pages (Acceptable Use, AML/KYC, Cookies, DMCA, Do Not Sell) still say May 2026, because this release changes nothing on them.

**Files:** `app/(marketing)/{terms,privacy,refund-policy,dpa}/page.tsx` — one line each.

**What it affects:** The date line on four public pages. No other sentence, no code path, no test.

**What could break:** If the release does not go live on 26 December 2026, the four dates are wrong and must be set again before it does. A page whose words change in a later release needs its own date moved then; nothing moves these dates automatically.
