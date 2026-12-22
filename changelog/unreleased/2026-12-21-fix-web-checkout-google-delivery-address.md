## 2026-12-21 — Google address suggestions in web checkout

- Delivery checkout reuses Waaiio’s country-aware Google address picker, supports manual edits and retains the existing 500-character delivery address limit.
- Pickup, delivery zone pricing and the checkout API payload retain their existing behavior.
- Tested the rendered checkout, shared Places components and provider, loader and checkout route.
- Could break: delivery address entry or selection if the shared picker changes; manual address entry remains available when Google cannot load.
