## 2026-11-29 — WhatsApp bot: "Change language" menu row, switches that stick, and a clear notice for languages a business does not offer

**What changed** (Owner decisions 2026-11-29: "Menu option + remember", "Clear notice, once"):
- **"🌐 Change language" row** (`lib/bot/flows/capability-selection.flow.ts`, `select_capability`): the main menu shows it as the last row when the business replies in 2 or more languages. The offered languages come from the new `FlowContext.offeredLanguages`, which `executor.ts` sets from the live entitlement. Tapping it (`change_language`, handled in `lib/bot/bot.service.ts` just before the `lang_pick_` handler) opens the same picker as a first visit. The existing `lang_pick_` handler then saves the choice and shows the menu again. If the business no longer offers other languages, the customer gets the notice instead.
- **Switches stick for that business:**
  - Accepting or declining the bot's own language offer ("Yes, {language}" / "English is fine", the `lang_yes`/`lang_no` handler) also saves the choice for this business.
  - A typed switch confirmed with YES (`executor.ts`, e.g. "English", "switch to Yoruba") now also saves the choice for this business (`customer_profiles.preferred_language`, the row the picker already wrote) via the new `saveBusinessLanguage`.
  - On a new conversation, `bot.service.ts` now reads that per-business choice first. If the business still offers it, the session starts in it, written in the session's first insert. It wins over the customer-wide preference ("You previously chose …" offer), which is then not shown.
  - A detected language in the first message still wins, as before.
  - A picker choice clears any language confirmation still waiting (`_pending_language_switch`, `_pending_language`), so the next menu tap is not caught by it.
- **Clear notice when a language isn't offered** (new `lib/bot/language-offer.ts`: `offeredLanguages`, `notOfferedNotice`):
  - An English-only business: "Sorry, {Business} only replies in English for now."
  - Otherwise: "Sorry, {language} isn't available at {Business}. You can chat in {languages}."
  - It never mentions the business's plan.
  - It replaces "{language} is not available for this business right now." for a typed switch request, a confirmed switch, and a stale picker tap.
  - It is also sent once per chat (`_lang_not_offered_notice`) when a customer writes in a language the business does not offer (deterministic detector, no AI cost). Marker words that are also everyday English or names ("im", "comment", "Ina", "Omo", …) are ignored for this notice only (`clearlyWrittenIn`). The message is then handled as usual. It is skipped on free-text steps (names, addresses, notes). A new conversation's opening message gets the same check in `bot.service.ts` before the first step is shown.
- New copy (`flow-localization.ts`): `lang.change_row` (registered as a list and button title), `lang.not_offered_english`, `lang.not_offered` (placeholders registered), in all 8 languages. Pidgin, Yoruba, Igbo, French and Spanish have draft wording pending review; Hausa and Twi use English.
- Tests:
  - `pidgin-executor-switching.test.ts` (z1–z6)
  - `language-picker.test.ts`: the menu row handler, per-business precedence, free-tier notice, and a reworded saved-language test now that the language is in the first session write
  - `capability-menu-correctness.test.ts`: "change language row"

**What it affects:** the WhatsApp bot's main menu (businesses with 2+ languages get one more row, so a 3-option menu becomes a list), language switching, and what returning customers see first. No database schema change: `customer_profiles.preferred_language` already exists (M445).

**What could break:**
- A returning customer with a per-business saved language no longer gets the "You previously chose …" offer at that business.
- The once-per-chat notice uses keyword markers. English look-alike words are ignored, but an unusual English message could still show the notice once.
- Menus that were exactly 3 buttons become a list at multi-language businesses.
