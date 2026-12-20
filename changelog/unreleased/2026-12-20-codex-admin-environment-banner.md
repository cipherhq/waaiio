## 2026-12-20 — Clarify the Admin production environment banner

- Display the verified production identity in informational violet in `admin/src/components/EnvironmentIdentityBar.tsx`, keeping the existing environment label and build metadata prominently visible.
- Extend `admin/src/__tests__/environment-identity-bar-424.test.tsx` to check the production, staging, and unverified presentation.
- Impact: Admin shell appearance only. The existing logical environment detection, amber staging presentation, and red unverified warning are preserved.
- Regression risk: environment recognition and warning visibility; the existing identity tests and targeted color assertions cover these states.
