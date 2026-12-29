## 2026-12-29 — Release V3: re-certify production after the fee-setting redeploy

- **What changed:** `scripts/release-v3/lock.json` `recertified` now names release-deploy run 52387074634 (a499a333a). The merchant deployment hash is the redeploy production is serving now; the admin hash is the deployment from the release run.
- **Why:** production merchant was redeployed at the same code on 2026-12-29 to pick up the Nigeria customer-fee setting. Release prepare therefore stopped with "Production merchant is not serving the last certified release". This is the documented Recovery path (same-code redeploy), as in #953 and the 2026-12-14 entry it replaces.
- **Affects:** release prepare only. There is no app, database or workflow change.
- **What could break:** if either hash were wrong, prepare would stop again at "production observe". It fails closed and deploys nothing.
