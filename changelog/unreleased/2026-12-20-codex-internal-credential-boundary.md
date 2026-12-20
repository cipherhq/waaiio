## 2026-12-20 — Internal endpoint credential maintenance

- Align the promotion recovery and legacy contract-link entry points with the existing internal Bearer token convention. Keep server-side database access and notification behavior unchanged.
- Add focused authorization and recovery outcome regression tests.
- Deployment requires the independent internal credential to be configured and any external callers to use the updated contract.
