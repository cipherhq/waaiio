## 2026-12-01 — Own number, slice S4 part 1: approved words, Return to WhatsApp, lost-phone words

- **What changed:** the Owner-approved S4 words, steps 1 to 5 and 10. Own-number lines have an off and an open text. **Off by default.**
- **Open value** (`lib/channels/own-number-open.ts`): yes only when `ENABLE_OWN_NUMBER_CONNECT` is exactly `true` and the database mode is `everyone`. Never `one_shop`; no when missing, ended, unknown, slow (1.5 seconds) or unreadable. For words only; connecting still uses the S2 checks. `GET /api/own-number/open` answers `{ open }` and nothing else.
- **Not cached (r5: the mode is never cached):** home, `/help`, `/detty`, `/white-label` and `/llms.txt` are now rendered on every request, and `/help` left the shared-cache header. Pricing, sign-up, dashboard and admin ask when the page opens. After a close, a tab already open keeps its words until it loads again; a page visited in the last 30 seconds can come from the browser's router cache.
- **llms.txt** is a route (`app/llms.txt`), no longer a file in `public/`.
- **Own-number shop lines** follow the shop's live row (`lib/channels/own-number-shop.ts`, the M564 rule), never `wa_method`. The browser asks `GET /api/own-number/in-use` (owner or active team only; one yes or no). Any failure keeps today's words.
- **Sign-up:** two choices only; the own number is information, not a choice; an old draft no longer restores it; the never-shown own-number texts are deleted.
- **Admin:** page words; coexistence removed from the list; the set-up email is refused while off, before the limit, email and audit.
- **Customers and Guests:** every shop gets the message box (own-number shops had a link to the staff member's personal WhatsApp), and a failed send is shown. Customers, Guests and Chat name one reason: Meta says the 24-hour window is closed, the shop uses its own number, and no message from that customer to it is recorded.
- **Return to WhatsApp** (points 18, 23): documents, signing, stays, tickets, invoices and forms open the shop's `waaiio.com/m/CODE`, built on the server from the record already read, or show no button (shop not active, messaging paused, no usable code). Recurring shows none: its success state has no server record to take the link from. Payment success is unchanged.
- **Lost phone** (C53): the code goes "to the phone number saved for your business".
- **No migration. No money, fee, payout, limit or charging change.**
- **Not in this part:** limits, billing page, campaigns, `m/resolve`, `catalog/sync` route words, connect page, WhatsApp Setup page, AccountTab, deletion.
- **Tests:** `own-number-open`, `own-number-words`, `return-to-shop-link`, `own-number-admin-emails`, `chat-send-own-number`, admin `own-number-words`; updated where they pinned the old words.
- **What could break:** home, help, detty and white-label cost one request each (and one small read while the env switch is on) instead of a cached page. A customer page of a paused shop loses its Return button. Anything reading `public/llms.txt` as a file.
