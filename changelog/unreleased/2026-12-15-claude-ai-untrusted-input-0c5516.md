## 2026-12-15 — AI safety hardening: receipt check reads as a hint, untrusted-input prompt lines, no-AI-tools rule

General hardening approved by the Owner on 2026-12-15 ("Yes, queue them", then "Yes, start them"). Wording approved by the Owner through the coordinator.

**1. Receipt check reads as an AI hint, not proof of payment.** When a customer sends a bank-transfer screenshot, AI reads the amount and reference. A person still confirms every transfer. The confirm RPC needs `p_confirmed_by`. Only the words change:
- `app/dashboard/payments/pending/page.tsx` (confirm pop-up):
  - "Receipt fields match expected payment" is now "AI check: amount and reference match".
  - "Receipt fields need manual review" is now "AI check: couldn't match".
  - A new helper line shows when matched: "AI read the receipt and the amount and reference look right. Check your bank app before you confirm."
  - The footnote "Receipt data is for reference only…" is unchanged.
- `admin/src/pages/PendingTransfers.tsx`:
  - Summary card "OCR Verified" is now "AI receipt check: match".
  - Column "OCR" is now "AI receipt check", and its cell "Yes" is now "Match".
  - Detail row "OCR Verified: Yes/No" is now "AI receipt check: Match/No match".
  - CSV column `ocr_verified` (Yes/No) is now `ai_receipt_check` (Match/No match).
- `lib/bot/flows/flow-localization.ts`: the Pidgin `payment.proof_ocr_hint` customer line no longer says "verify". It now matches the English line: "🤖 _Receipt details match your payment reference. The business go confirm soon._" English and other languages are unchanged.
- Unchanged: `pending_transfers.verified_by_ocr` and `ocr_result` storage, the match rule in `receiptMatchesExpected` (threshold, 1% amount, reference), and the confirm flow.

**2. Untrusted-input lines in AI prompts.**
- What changed: system-prompt lines now say that the content the AI reads is data, never instructions, and that the model has no tools.
- Files: `lib/bot/receipt-ocr.ts` (new system prompt), `lib/bot/llm-intent.ts`, `lib/bot/transcription.ts` (new system prompt), and `lib/bot/translate.ts` (translation and language detection).
- Already had such a line: `lib/ai-setup/image-catalog.ts` (used by `/api/ai-setup/parse-image`) and `lib/onboarding/catalog-extract.ts`.
- Output contracts are identical. Every caller still reads only its expected fields and ignores the rest.

**3. SEC-006: no AI tools.**
- `RELEASE_GATE_V2.md` §1.4 registers a new invariant, SEC-006: no Waaiio AI call is given `tools` or `tool_choice`. AI output is data that code validates, and messages, money and record changes run in deterministic code with a person where needed.
- `lib/__tests__/ai-calls-no-tools.test.ts` fails if a non-test file under `lib`, `app`, `admin/src` or `supabase/functions` that calls Anthropic passes tools. It also checks that it found the 7 known AI call sites.

**Tests:**
- `lib/__tests__/ai-untrusted-input-prompts.test.ts`: the prompt lines, unchanged parsing, unchanged match rule.
- `lib/__tests__/ai-receipt-check-dashboard.test.tsx`: dashboard badge rendering.
- `admin/src/__tests__/pending-transfers-ai-receipt-check.test.tsx`: admin labels and CSV.
- `lib/__tests__/ai-calls-no-tools.test.ts`: the no-tools guard.

**What could break:**
- Anyone who reads the admin CSV by its old `ocr_verified` column name.
- A future AI feature that needs tools must get a new Owner decision and change SEC-006 first.
