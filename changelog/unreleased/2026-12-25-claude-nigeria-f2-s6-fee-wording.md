## 2026-12-25 — Fee policy wording: per-country override (S6)

Documents the per-country fee override that the S2 engine (PR #1560, M689/M690) already added, so
the standing fee-policy text matches the merged code. **Docs only — no code or behaviour change.**

Before this, `docs/MERCHANT_PAYMENT_CUSTODY_POLICY.md` rule 1 and the `AGENTS.md` fee-model summary
described the fee precedence as custom override → `category_fee_rates` → plan rate, with no mention of
the per-country override `calculateFee` now resolves. The override sits between the custom fee and the
category rate: where an Owner has set it for a country it wins over that country's `category_fee_rates`
and the plan rate, but never over a business's custom fee. It is **inert by default** (the config
snapshot's `country_fee` key is absent until an Owner sets it), so fee resolution is unchanged until
then. No country's specific rates are stated in these public docs.

**What changed**

- `docs/MERCHANT_PAYMENT_CUSTODY_POLICY.md` — rule 1 now names the `country_fee` override, its
  precedence (verified against `lib/payments/calculateFee.ts` lines 124–149: custom → country →
  category → tier), its inert-by-default behaviour, and adds "per-country rate" to the same
  Owner-decision gate that already covers custom and category rates.
- `AGENTS.md` — the fee-model summary gains one sentence pointing to the same override and precedence,
  with the detail left to the policy doc.

**What it affects**

Documentation accuracy only. Both custody routes and the "merchant pays every gateway fee" rule are
unchanged and still stated (rules 3–4). The stated global default rates (Starter 3% / Pro 1.5% /
Premium 1%) are untouched.

**What could break**

Nothing at runtime — no code path changes. The AGENTS.md 60,000-byte CI limit still holds (file well
under it). Shop-facing runtime fee strings are a separate requirement (F13) and are not touched here.
