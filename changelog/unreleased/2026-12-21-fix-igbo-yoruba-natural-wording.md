## 2026-12-21 — Natural Igbo and Yoruba bot wording (native-speaker pass 1)

**What changed:** Bot wording only, in `lib/bot/flows/flow-localization.ts`. No keys, placeholders, logic or other languages changed.

- **Igbo (23 lines, booking and navigation):** a native Igbo speaker's edits, written the way people speak. By her rule these lines are written without under-dots (for example "i choro"), so they read naturally across dialects. Two adjustments: the add-on hint keeps the real button name (*Enweghị mgbakwunye*) and its "ma ọ bụ"; the end-date button stays short to fit WhatsApp's 20-letter limit. "Any available" is unchanged, pending her answer.
- **Yoruba (151 lines):** Owner-requested fixes. "Type" is now "kọ" and "tap" stays "tẹ"; "Fi *Hi* ránṣẹ́" word order; "àṣàyàn" tone marks; "tó bá yá" for "later"; wrong words replaced (Ẹlóṣiṣẹ̀ → Òṣìṣẹ́, Àpérò → Àkókò Kíláàsì); "Ẹ tún káàbọ̀" for welcome back; several booking questions reworded.

**Unchanged on purpose:** the Yoruba words for booking (ìforúkọsílẹ̀), menu (àkójọ) and skip (Fò) are an open Owner choice. The typed answers *fún ara mi* / *ẹlòmíràn* (PR #1127) still work.

**What it affects:** what Igbo and Yoruba customers read in the WhatsApp bot. English, Pidgin, Hausa and others are identical.

**What could break:** a button or list title over WhatsApp's limit would be cut, and a hint naming a button must match the button. Both were checked for every changed line (limits, placeholders, bold markers), and the wording test suites pass.
