## 2026-12-22 — Natural Yoruba bot wording, pass 2 (rest of the bot)

**What changed:** 234 Yoruba (`yo`) values in `lib/bot/flows/flow-localization.ts`, plus the two tests that pin Yoruba wording (`lib/bot/__tests__/certification-yo-ig.test.ts`, `lib/bot/flows/__tests__/pre-booking-questions.test.ts`). No keys, logic, placeholders or other languages changed.

- Owner-approved word choices (2026-12-22), applied everywhere:
  - booking is now "gba àyè" (was "ìforúkọsílẹ̀", which means registration). This replaces the Owner's own 2026-11-18 choice; the Owner confirmed the reversal on 2026-12-22 and the pinning test now asserts the new word;
  - the bot menu is "Menu" (was "Àkójọ", which means list; "àkójọ" stays where the English says list or catalog);
  - the Skip button is "Fi sílẹ̀" (was "Fò", jump), and every hint that names the button was updated with it.
- "Type" is "kọ" and "tap" stays "tẹ" on the lines pass 1 missed (names, addresses, PIN, numbers, search text, `*Hi*`).
- Wrong or broken lines fixed, for example: `account.my_orders_desc` said "your order is confirmed" for "Track order status"; `reservation.cancelled`; `orders.not_found` ("pòdà"); card-locked wording; "iṣẹ́" (work) used for "business" in directory search.
- Consistency: one spelling for ticket (tikẹ̀tì); "bí àpẹẹrẹ" for "e.g."; tone marks (láìpẹ́, ọ̀kan, Ẹ ṣeun).

**Left unchanged on purpose:** all Waaiio Verify (`genuine.*`) copy, which has its own approval step (F16), so its Menu and Skip buttons keep the old words for now; the Owner's 2026-11-18 corrections that are not about the booking word (`booking.book_for_hint`, `ordering.order_received`, `notification.catalog_order_received`, `greeting.welcome_default`, "ìsanwó lóòrèkóòrè" for subscription, polite "yín" everywhere); the Owner-matrix menu labels pinned by `slice-561g-pcm-ordering-remediation.test.ts` (`account.title`, `cap.giving`, `cap.crowdfunding`); the Confirm button word "Jẹ́rìísí"; "òdà" for order.

**Affects:** every Yoruba bot reply. Typed command words (`cancel`, `menu`, `skip`, `Hi` and the rest) are unchanged English tokens, so inbound handling is unaffected.

**What could break:** a button or list title over WhatsApp's 20/24-character limit would be cut; all changed titles were checked against `BUTTON_TITLE_KEYS`, `LIST_TITLE_KEYS` and `FOOTER_KEYS`. Hints that name a button must match the button's new title; each was updated in the same change.
