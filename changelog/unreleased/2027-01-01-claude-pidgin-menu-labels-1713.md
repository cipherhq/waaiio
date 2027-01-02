## 2027-01-01 — Pidgin menu labels kept in English are sent as certified, not re-translated (#1713)

**What changed:** `isPhraseBookText` in `lib/bot/flows/flow-localization.ts` now also counts a paragraph of the certified copy that is the same as English, when the certified copy keeps it word for word for every key that uses it in English. Examples are Pidgin "Our Services" and "More Options →". These labels used to go to live AI translation on every send, and the result changed between sends and servers. In one send it said the opposite of the English ("We don't provide serv…"), and in others it came back with a Yoruba letter ("Mọ Options →"). They are now sent exactly as the certified phrase book writes them.

**Files:** `lib/bot/flows/flow-localization.ts` (the phrase-book paragraph set only), `lib/bot/__tests__/pcm-phrasebook-english-kept-1713.test.ts` (new), `lib/bot/__tests__/phrase-book-skip-ai.test.ts` (the `menu.title` assertion now expects the certified copy to be recognised; an English label Pidgin words differently is still sent to the AI).

**What it affects:** Waaiio-owned bot text in certified languages (Pidgin, and any other certified language whose copy keeps English wording). It also means fewer AI translation calls.

**What is unchanged:** English text whose certified wording differs, merchant text, filled-in templates and uncertified languages still go to the AI exactly as before. No new wording or translation was added. No payment, session or send changes.

**What could break:** a certified-language customer now sees the certified English-kept label instead of an AI rewording of it. If a certified entry was wrongly left in English, it is now shown as is, so fix the phrase book rather than relying on the AI.
