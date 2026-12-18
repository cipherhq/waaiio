## 2026-12-17 — Correct Bash hook command classification (#1427)

- Classify the executable command word and recognized shell input accurately in the Claude early-warning hook.
- Add inert expected-allow and expected-deny regression cases while preserving the shared Git hook and CI guard policy.
- The change affects the warning hook only; exact CI and independent review verify the preserved guard behavior.
