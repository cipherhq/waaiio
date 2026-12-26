# Reading template

Copy this shape exactly. It mirrors the existing signed Nigeria fee pass-on reading so the output feeds the same per-country product gate. Fill every field; delete the `<guidance>` notes. Save the finished file as `~/Documents/Waaiio-work/<country>-reading-<feature>-<YYYY-MM-DD>.md` — **private, never the repo**.

Keep verbatim quotes short and attributed (the repo copyright rule applies). Mark anything you could not confirm as **UNVERIFIED**. The Owner sign-off block is left blank by you — the Owner signs it later.

---

```markdown
# <Country> reading — <feature, in plain words>

**PRIVATE. Internal determination for Waaiio. Never to GitHub or any public channel.**
**This is staff research, not legal advice.** It was prepared by web research only, with no external contact. A qualified lawyer must review it and the Owner alone signs the verdict. Nothing becomes effective for merchants/riders until a lawyer has reviewed it and the Owner signs.

- Prepared: <YYYY-MM-DD>
- Tier: <A — low-risk wording | B — liability-bearing (recommend-only)>
- Feature under review: <one or two sentences: what the user sees, which money moves, which provider(s), which channel. Note which countries/providers are reachable.>
- Question: <the precise legal question, e.g. "may a merchant in <country> do X at <channel>?">

---

## 1. Sources

All read <date>. Primary documents were downloaded and text-extracted; the SHA-256 of each downloaded PDF is recorded so the exact copy read can be re-verified.

**S1 — <issuer>, "<title>" (<date/version>).**
URL: <url>
SHA-256 of downloaded PDF: `<hash, if downloaded>`
<Status caveat if any: in force? draft? disputed? Mark UNVERIFIED where you cannot confirm.>

**S2 — <payment provider> <Merchant Services Agreement / support doc>.**
URL: <url> (<how read — in-browser / download>)

<Add S3, S4, … for every statute, regulator rule, provider term and card-scheme rule the feature touches in this country. Include at least: the governing regulator rule(s), and the provider terms for every reachable provider.>

---

## 2. What each source says (operative clauses, quoted)

### S1 — <short label>: the decisive text

> "<verbatim operative clause>"

Plain-language reading: <what this means for Waaiio's exact feature. Does it permit, forbid, or merely require disclosure? Does it cover every payment method/channel the feature uses?>

### S2 — <provider> (contractual layer)

> "<verbatim clause, e.g. card-scheme / surcharge / custody obligation>"

Plain-language reading: <independent of the regulator, what does the provider contract bind every Waaiio merchant to?>

<Repeat per source. Flag tax/VAT, licensing, or data questions you are NOT deciding as "UNVERIFIED / open <accountant/lawyer> question".>

---

## 3. <Sub-questions, if any>

<Optional. Use for specific product variants the feature raises — e.g. "may checkout show two prices for two methods?". Answer each with the clause and source, and state the product consequence.>

---

## 4. Verdict (staff reading — a lawyer reviews, the Owner signs or rejects)

**<ALLOWED | NOT ALLOWED | UNCLEAR>** (for <country>, <channel>, <scope — e.g. all payment methods>).

Reasoning, in order of weight:
1. <strongest rule, with source and clause>
2. <next>
3. <provider/contractual bar, if any>
4. <the single weakest point in this reasoning, named honestly>

Consequence for the product: <what stays OFF / what conditions must hold. Name any lawful alternative for a future Owner decision, without assessing it here. Restate the standing rule: the feature is OFF in every country without a signed reading.>

**Review by: <YYYY-MM-DD> at the latest (12 months; reminder only).** Re-check sooner if: <the events that would change the answer — a regulator finalises/amends a rule, a draft is finalised, a provider changes its MSA, or Waaiio adds a new provider/country (each new country needs its own signed reading)>.

### Owner sign-off (required before any change to the feature's country state)

- Lawyer review: <name / firm> — <date> — <notes> _(required for Tier B before the Owner signs)_
- Name: <Owner> — leave blank until signed
- Date: <leave blank>
- Verdict confirmed (ALLOWED / NOT ALLOWED / UNCLEAR): <leave blank>
- Notes: <leave blank>

---

## 5. Honesty notes

- <Every load-bearing claim is quoted from a downloaded primary document (SHA-256 recorded) or an in-browser read, except where marked UNVERIFIED.>
- UNVERIFIED items: <list each — in-force status, finalisation of a draft, tax treatment, etc.>
- <Confirm no external contact was made: web reads only. Confirm nothing is paraphrased from memory.>

---

> **Recommendation only — NOT legal advice. Requires a qualified lawyer's review and the Owner's signature before anything opens.**
```
