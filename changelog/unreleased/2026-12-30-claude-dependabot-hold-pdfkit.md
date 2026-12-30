## 2026-12-30 — Dependabot holds pdfkit back

- **What changed:** `.github/dependabot.yml` now skips `pdfkit` for the main app. Version 0.21 moves its standard fonts to `js/standard-fonts/*.cjs`, and the PDF routes' file-tracing includes in `next.config.mjs` do not bundle that folder yet.
- **Why:** reviewer A found the risk on the grouped update PR #1680. Dependabot did not respond to the `ignore` comment, so the rule goes in the config, which also makes Dependabot rebuild the batch without pdfkit.
- **Affects:** Dependabot's main-app batches only. No runtime code changes.
- **Could break:** nothing at runtime. pdfkit stays on its current version until a hand upgrade adds the font include and checks a real PDF; that upgrade removes this entry.
