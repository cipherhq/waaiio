## 2026-12-20 — Critical dependency patches

- Update the root Vite lock to 8.3.7 and cross-spawn to 7.1.2 in both root and Admin lockfiles. Retain the already-patched Admin Vite version.
- Preserve existing dependency constraints and narrowly update the resolver-required PostCSS and nanoid entries. Review remaining high and moderate advisories separately.
