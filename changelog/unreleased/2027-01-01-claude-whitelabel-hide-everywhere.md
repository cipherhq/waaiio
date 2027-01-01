## 2027-01-01 — White-label shops hide "Powered by Waaiio" everywhere

**Owner decision (2027-01-01, "Hide it everywhere"):** white-label shops show no "Powered by Waaiio" on any customer-facing page or email, including the ones that used to show it always. The rule is the shop's own `is_whitelabel` switch. Shops that are not white-label look exactly as before. Where the Premium plan already hid the line, it stays hidden (the plan rule is kept, with the switch added). This builds on #1754.

**What changed:**
- **Pages:**
  - booking form (`/b/<slug>`, its two Waaiio links) and event tickets (`/e/<slug>`, its two Waaiio links);
  - property page (`/property/<id>`);
  - check-in (`/checkin/<businessId>`) and property check-in (`/checkin/property/<id>`);
  - contract view (`/contracts/<id>`), form (`/form/<token>`), pay link (`/pay/<token>`), web-shop order (`/order/<id>`) and before-booking form (intake);
  - the printed scan-to-pay and waiver posters in the dashboard.
- **Emails:** the checkout sign-in code email (`/api/auth/email-otp`, which now accepts an optional `businessId` from the booking and event pages) and the web-shop email code.
- **WhatsApp:**
  - the merchant "Contract Signed" texts;
  - the WhatsApp profile "about" line set when a shop connects its own number. A white-label shop gets its name only.
- **New shared pieces:**
  - `lib/whitelabel-lookup.ts`: a server helper for pages whose shop data comes from the public view, which has no switch.
  - `GET /api/public/branding`: returns `{ whiteLabel }` only, for the two check-in pages that run in the browser.
  - `lib/use-shop-white-label.ts`: the browser hook those pages use.
- **API responses:** the form, pay-link, intake and web-shop order APIs now return `whitelabel`.

**Not changed (by design):** Waaiio's own emails (new-merchant welcome, partner programme); Meta template footers, which Meta fixes per template (and the broadcast preview that mirrors them); marketing pages. Email subjects that name Waaiio ("… is your Waaiio verification code") are unchanged, pending an Owner wording decision.

**What could break:** on the check-in pages, a white-label shop shows the footer until the branding answer arrives; shops that are not white-label see no change. Any failure of the lookup keeps today's footer.
