## 2026-12-20 — Consistent sign-in redirect validation

- Reuse one same-origin destination validator across the auth callback, merchant sign-in and two-step verification while preserving expected fallback destinations.
- Exercise the shared validator, actual callback route and rendered sign-in navigation with targeted regression tests.
- Could break: unusual or ambiguous redirect paths now fall back to a known local destination; normal internal paths, query values and fragments remain supported.
