## 2026-12-23 — First-contact language picker: add emojis and spacing

### What changed
- `lib/bot/bot.service.ts` — `sendLanguagePicker` now prefixes each option in the WhatsApp List with a language-matched flag emoji (🇬🇧 English, 🇳🇬 for Nigerian languages, 🇬🇭 Twi, 🇫🇷 Français, 🇪🇸 Español, 🌐 fallback) and prefixes each body line with 🌐. The multilingual body lines are separated by a blank line (changed `\n` join to `\n\n`), so the message reads cleanly instead of as a wall of text.

### Why
- Owner asked on 2026-12-23 voice call: "can we add some spacing and some emojis to that language selection option... so it doesn't look bland and just a bunch of text".

### What this affects
- Only the first-contact language picker (sent by `sendLanguagePicker`). No change to `lang_pick_*` postback handling, entitlement logic, or language persistence. Row titles stay under the 24-char WhatsApp list-item limit (longest is "🇫🇷 Français" = ~13 chars). Body stays well under the 1024-char limit.
- Existing picker-body localized strings (`lang.picker_body` in `flow-localization.ts`) are untouched — the emoji is added in the sender, not in the string table, so every locale picks it up without a row change.

### What could break
- The existing picker test (`lib/bot/__tests__/language-picker.test.ts`) splits the body on `\n`, which still works with `\n\n` once empty lines are filtered — confirmed, 92/92 pass.
- Nothing else reads the picker body, so no downstream impact.
