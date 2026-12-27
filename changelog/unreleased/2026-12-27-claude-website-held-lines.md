## 2026-12-27 — Website: data, SOC 2 and white label lines the Owner decided

- **What changed:** three claims that could not be backed up now say what is true (decided by the Owner on 2026-12-27).
  - **Data:** "GDPR Compliant" on the About page and "CCPA, GDPR, NDPR, UK GDPR compliant" in `llms.txt` are now "Tools to export and delete your data". Both tools are in the dashboard, in Settings.
  - **SOC 2:** "SOC 2 Type II infrastructure" in `llms.txt` is now "Hosted on SOC 2 certified providers".
  - **White label:** the White label page says it is by arrangement, and the pricing table shows "By arrangement" for Premium instead of a tick. White label is off for every plan in `lib/constants.ts`; it is switched on per shop.
- **Kept on purpose:** the "Meta Business Partner" and "Meta Verified Technology Provider" lines (Owner decision, same day).
- **Files:** `app/(marketing)/about/page.tsx`, `app/(marketing)/white-label/page.tsx`, `app/(marketing)/pricing/page.tsx`, `app/llms.txt/content.ts`.
- **What it affects:** words only. No price, fee, plan or legal page changes.
- **What could break:** nothing in the app. Three tests now fail if a compliance claim, an own SOC 2 claim or the Premium white label tick comes back.
