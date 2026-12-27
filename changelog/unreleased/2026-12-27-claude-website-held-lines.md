## 2026-12-27 — Website: data, SOC 2 and white label lines the Owner decided

- **What changed:** three claims that could not be backed up now say what is true (decided by the Owner on 2026-12-27).
  - **Data:** "GDPR Compliant" on the About page and "CCPA, GDPR, NDPR, UK GDPR compliant" in `llms.txt` are now "Tools to export and delete your data". Both tools are in the dashboard, in Settings.
  - **SOC 2:** "SOC 2 Type II infrastructure" in `llms.txt` is now "Hosted on SOC 2 certified providers".
  - **White label:** the White label page says it is by arrangement, and the pricing table shows "By arrangement" for Premium instead of a tick. White label is off for every plan in `lib/constants.ts`; it is switched on per shop.
- **Legal pages, exact words approved by the Owner the same day:** the last paragraph of section 10 of the Data Processing Agreement no longer hints that Waaiio holds its own SOC 2 or ISO 27001. It says Waaiio is hosted on SOC 2 certified providers and may share a provider's audit report where that provider's terms allow it. The Privacy Policy's search description now ends "Explains your rights under CCPA, GDPR, UK GDPR, NDPR, PIPEDA, and Ghana DPA." The "Last updated" dates are left for release day.
- **Pricing table on phones:** the cells have less side spacing on small screens, so "By arrangement" is not cut off. The table now fits without swiping from 360 pixels wide.
- **Kept on purpose:** the "Meta Business Partner" and "Meta Verified Technology Provider" lines (Owner decision, same day).
- **Files:** `app/(marketing)/about/page.tsx`, `app/(marketing)/white-label/page.tsx`, `app/(marketing)/pricing/page.tsx`, `app/(marketing)/dpa/page.tsx`, `app/(marketing)/privacy/page.tsx`, `app/llms.txt/content.ts`.
- **What it affects:** words, and the spacing of the pricing table on phones. No price, fee or plan changes.
- **What could break:** nothing in the app. Four tests now fail if a compliance claim, an own SOC 2 claim or the Premium white label tick comes back, or if the two approved legal sentences change.
