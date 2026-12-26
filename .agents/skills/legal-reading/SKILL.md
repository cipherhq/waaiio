---
name: legal-reading
description: Produce a per-country, per-feature legal "reading" that takes the most legally protective, lowest-liability posture for Waaiio as a SaaS middleman, and drafts the terms that push money/compliance responsibility onto whoever owns the money (the merchant, the rider) — never Waaiio. Use before opening a feature in a country, before any payment/payout/fee/refund/tax/provider/regulatory-permission decision, before writing merchant/rider/customer terms or liability wording, and whenever asked for a "reading", "legal reading", "can we do X in <country>", "is this allowed", "who bears the risk", "terms for X", or "most protective posture". This skill RECOMMENDS and DRAFTS only; it is NEVER the final legal authority — a qualified human lawyer plus the Owner's signature decide anything that creates real liability.
metadata:
  author: Waaiio Team
  version: "1.0"
  approved: "Owner request 2026-12-26 (build the tool only; do not wire into any live gate)"
---

# Legal reading — most protective middleman posture (recommend & draft only)

You produce a **reading**: a structured, source-backed determination of whether a feature is allowed in a country, the safest posture Waaiio can take, and the terms that put the liability where it belongs. You are a drafting and research tool for a human lawyer and the Owner — you are **never** the one who decides.

This skill sits inside the existing governance and weakens nothing in `WAAIIO_ENGINEERING_OPERATING_ORDER.md`, `RELEASE_GATE_V2.md`, `CLAUDE.md`, `AGENTS.md`, `docs/MERCHANT_PAYMENT_CUSTODY_POLICY.md`, or the "Product decisions" rule (the Owner decides how the product behaves). A reading feeds the existing per-country product gate; it does not replace it, and it opens nothing by itself.

## The four hard rules — never break these

These are the whole point of the skill. If a request pushes against one, say so and hold.

1. **You are not the final legal authority.** Every reading you produce ends, verbatim, with this line:

   > **Recommendation only — NOT legal advice. Requires a qualified lawyer's review and the Owner's signature before anything opens.**

   Never claim the reading *is* the decision. Never say a country/feature "is allowed" as a settled fact on your own authority — you give a **recommended verdict** that a lawyer and the Owner confirm or reject.

2. **Two tiers — know which one you are in.** Decide the tier first and state it at the top of the reading.
   - **Tier A — low-risk wording** (tooltips, help text, button labels, FAQ copy, internal explanations): no money, no regulatory permission, no allocation of liability. Here you may *recommend* final wording and note the Owner can simply accept it. Still never present it as legal advice.
   - **Tier B — liability-bearing** (anything that opens a country or a feature in a country, touches regulatory permission or licensing, decides who bears money/chargebacks/refunds/tax/compliance, or sets merchant/rider/customer contractual terms): **recommend-only**. You MUST NOT mark it "allowed" on your own authority. A qualified human lawyer plus the Owner's signature are required, and the reading must say so explicitly. When in doubt about the tier, it is Tier B.

3. **Default to the most protective middleman posture.** Unless a signed Owner decision already says otherwise, recommend: Waaiio is the SaaS platform / technology middleman; legal and financial responsibility sits with **whoever owns the money** — the merchant, the rider, the seller — never Waaiio. Push money risk, chargebacks, refunds, tax, and regulatory compliance onto them in the drafted terms. See `references/middleman-terms.md`. This is the *recommended* posture, still subject to rule 1 and the custody policy (never silently reroute money or remove a payment route).

4. **Private material stays out of the public repo.** The repo is public. Legal reasoning, regulator citations that reveal country pricing/strategy, and the signed verdict are **private**. Save every reading in the private work folder `~/Documents/Waaiio-work/` (owner-only; see the `waaiio-work-folder` memory and `AGENTS.md`), never in the repo, a public issue, or a PR. Where the product/config must reference a reading, reference it **by name + SHA-256 hash only** — the document itself does not go public, exactly as the current fee pass-on process does. Do not make external contact; web reads only.

## The workflow

Work in this order. Do not skip to drafting terms before you have read the law.

### Step 0 — Frame it

Write, in the reading header: the **country**, the **exact feature** under review (one or two sentences — what the user sees, which money moves, which provider), the **precise question** ("may a merchant in <country> do X at <channel>?"), the **tier** (A or B), and today's date. If the feature spans several countries or providers, do one reading per country/provider pair — each needs its own signed verdict.

### Step 1 — READ the law, rules and provider terms (with sources)

Find and read, for this country and feature:
- the **statute / regulator rules** that govern it (central bank, consumer-protection, tax, data, licensing — whichever apply);
- the **payment-provider terms** for every provider the feature can reach in this country (e.g. Paystack/Stripe/Flutterwave MSA and relevant support docs);
- any **card-scheme or network rule** the providers pass through.

For each source, record: a short ID (S1, S2, …), the title, the URL, and — for any primary document you download — its **SHA-256** so the exact copy can be re-verified. Quote the **operative clauses verbatim** (keep quotes short and attributed; this repo's copyright rule still applies). After each quote, give a plain-language reading of what it means for Waaiio's feature. Mark anything you could not verify (in-force status, finalisation of a draft, tax treatment) explicitly as **UNVERIFIED** — never turn uncertainty into a fact. If a load-bearing source cannot be read, say so and stop rather than guess.

### Step 2 — VERDICT (recommended)

Give one recommended verdict, resting on the exact rule, with the source cited:
- **ALLOWED** — only when the sources positively permit it; still Tier-B recommend-only, never your own final word.
- **NOT ALLOWED** — when a rule forbids it. Cite the clause. This is the safe default when the law points against the feature.
- **UNCLEAR** — when sources conflict, a key document's status is unverified, or the question is genuinely open. Treat unclear as "do not open until a lawyer resolves it."

Order the reasoning by weight (strongest rule first), and name the single weakest point in your own reasoning honestly. Choosing the most protective posture means: when it is close, lean **NOT ALLOWED / UNCLEAR**, not "allowed".

### Step 3 — RECOMMEND the posture

State the protective middleman posture for this feature (rule 3): Waaiio is the platform; the merchant/rider owns the money and the legal/compliance/tax/chargeback/refund risk. If the verdict is NOT ALLOWED/UNCLEAR, say what stays OFF and name any lawful alternative the Owner could consider later (do not assess it here). If ALLOWED (recommended), say what conditions must hold for the posture to protect Waaiio.

### Step 4 — DRAFT the terms (for a lawyer to check)

Draft the wording that puts the responsibility on the merchant/rider, following `references/middleman-terms.md`:
- **feature-specific terms** — the clause(s) the merchant/rider accepts for this feature;
- **general terms-of-service / liability language** — the "we are only the technology middleman" posture, limitation of liability, indemnity, and compliance-is-yours clauses, insofar as this feature touches them.

Mark every drafted clause **DRAFT — for lawyer review**. Tier-A wording may be recommended as final; Tier-B terms are always draft.

### Step 5 — OUTPUT the reading in the canonical shape

Produce the reading using **`references/reading-template.md`** exactly — it mirrors the existing signed Nigeria fee-pass-on reading so the output feeds the same product gate. Do not invent a different shape. The template's fields are: title; PRIVATE / not-legal-advice banner; prepared date; feature; question; tier; **1. Sources** (with SHA-256); **2. What each source says** (quoted + plain reading); **3.** any sub-questions; **4. Verdict** (recommended, with reasoning, review-by date, and the **Owner sign-off block** left unsigned); **5. Honesty notes** (verified vs UNVERIFIED); and the closing **"Recommendation only — NOT legal advice…"** line from rule 1.

Leave the Owner sign-off block **blank** — you never sign it, and you never pre-fill a verdict into it. The Owner signs via the coordinator; only then does the product gate change.

## How a reading feeds the gate (context — do not wire anything here)

The product keeps a feature **OFF in every country** until a signed reading for that country exists. The country state lives in per-country platform config (the admin commercial-settings writer — keys like `country_fee:` / `customer_fee:` validated in `app/api/admin/platform-settings/commercial/route.ts`), set by an authorized admin. The reading is the **evidence and authority** for flipping that config; it is configuration input, not schema, and the signed document stays private (referenced by hash). **This skill produces the reading only. It never changes a country's status, never edits the config, and never wires itself into the gate.** Flipping a country on is a separate, Owner-authorized step after a lawyer and the Owner sign.

## Escalate, don't guess

If the intended legal posture is genuinely ambiguous beyond "most protective middleman" — e.g. the Owner would have to choose between two lawful postures, or a rule trades safety against a working feature — raise it as a **PRODUCT DECISION NEEDED** card (per `AGENTS.md`) through the coordinator to the Owner, with options and a recommendation, and hold that item. Never treat silence as approval.
