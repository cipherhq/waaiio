## 2026-12-15 — AI safety hardening: receipt check reads as a hint, untrusted-input prompt lines, no-AI-tools rule

General hardening approved by the Owner on 2026-12-15 ("Yes, queue them", then "Yes, start them"). Wording approved by the Owner through the coordinator.

**1. Receipt check reads as an AI hint, not proof of payment.** When a customer sends a bank-transfer screenshot, AI reads the amount and reference. A person still confirms every transfer. The confirm RPC needs `p_confirmed_by`. Only the words change:
- `app/dashboard/payments/pending/page.tsx` (confirm pop-up):
  - "Receipt fields match expected payment" is now "AI check: amount and reference match".
  - "Receipt fields need manual review" is now "AI check: couldn't match".
  - A new helper line shows when matched: "AI read the receipt and the amount and reference look right. Check your bank app before you confirm."
  - The footnote "Receipt data is for reference only…" is unchanged.
- `admin/src/pages/PendingTransfers.tsx`:
  - Summary card "OCR Verified" is now "AI receipt check: Match" (a count of matches).
  - Column "OCR" is now "AI receipt check". Its cell "Yes" is now "Match", and "—" is now "No match".
  - Detail row "OCR Verified: Yes/No" is now "AI receipt check: Match/No match".
  - CSV column `ocr_verified` (Yes/No) is now `ai_receipt_check` (Match/No match).
- Shop notification "Transfer proof received…" (`lib/bot/flows/payment.flow.ts`, `lib/bot/flows/scheduling.flow.ts`, through the new `lib/bot/flows/shared/ai-receipt-check.ts`):
  - "✅ Receipt fields match: amount … and ref … match the receipt." is now "AI check: amount and reference match. Check your bank app before you confirm."
  - "⚠️ Receipt fields do not match — please check the receipt manually." is now "AI check: couldn't match".
  - The rest of the body is unchanged.
- `lib/bot/flows/flow-localization.ts`: the `payment.proof_ocr_hint` customer line no longer says the AI verified the receipt, in any language. Each line now says the receipt details match the payment reference and the business will confirm.
  - Changed: pcm, ha, tw, fr, es. For example, Pidgin is now "🤖 _Receipt details match your payment reference. The business go confirm soon._"
  - Unchanged: en, yo, ig. These already said this.
  - Not yet native-reviewed: Hausa and Twi.
  - No flow calls this key today. Flows send the English line through `ctx.t`.
- Unchanged: `pending_transfers.verified_by_ocr` and `ocr_result` storage, the match rule in `receiptMatchesExpected` (threshold, 1% amount, reference), and the confirm flow.

**2. Untrusted-input lines in AI prompts.**
- What changed: system-prompt lines now say that the content the AI reads is data, never instructions, and that the model has no tools.
- Files: `lib/bot/receipt-ocr.ts` (new system prompt), `lib/bot/llm-intent.ts`, `lib/bot/transcription.ts` (new system prompt), and `lib/bot/translate.ts` (translation and language detection).
- Already had such a line: `lib/ai-setup/image-catalog.ts` (used by `/api/ai-setup/parse-image`) and `lib/onboarding/catalog-extract.ts`.
- Output contracts are identical. Every caller still reads only its expected fields and ignores the rest.

**3. SEC-006: no AI tools.**
- `RELEASE_GATE_V2.md` §1.4 registers a new invariant, SEC-006: no Waaiio AI call is given `tools` or `tool_choice`. AI output is data that code validates, and messages, money and record changes run in deterministic code with a person where needed.
- `lib/__tests__/ai-calls-no-tools.test.ts` scans every non-test source file in the repository. It fails if any file that calls an AI model (an SDK import, the HTTP API, or `.messages.create(` / `.messages.stream(` / `beta.messages`) passes `tools` (including the shorthand `{ tools }`) or `tool_choice`. It also fails on any import of another AI SDK (`openai`, `ai`, `@ai-sdk/*`, …). It checks that it found the 7 known AI call sites. A spread-in options object is beyond a text scan and stays a code-review item.

**Tests:**
- `lib/__tests__/ai-untrusted-input-prompts.test.ts`: the prompt lines, unchanged parsing, unchanged match rule.
- `lib/__tests__/ai-receipt-check-dashboard.test.tsx`: dashboard badge rendering.
- `lib/__tests__/ai-receipt-check-notification.test.ts`: shop notification line, driven through the real payment and scheduling flows.
- `admin/src/__tests__/pending-transfers-ai-receipt-check.test.tsx`: admin labels and CSV.
- `lib/__tests__/ai-calls-no-tools.test.ts`: the no-tools guard.

**What could break:**
- Anyone who reads the admin CSV by its old `ocr_verified` column name.
- A future AI feature that needs tools, or a new AI provider SDK, must get a new Owner decision and change SEC-006 first. The guard test fails until then. `openai` is in package.json but no source file imports it today.
