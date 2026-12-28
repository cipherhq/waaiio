## 2026-12-28 — Website: the home hero's main button says "Start free" again

**What changed**
- The home hero's main button is back to "Start free →" (it said "Get started free →" after #1631), on the Owner's word. It now matches the "Start free" buttons in the top menu and elsewhere. Its look and link are unchanged.

**Files**
- `app/(marketing)/HomeHero.tsx`

**Affects**
- One button label on the home page.

**What could break**
- Nothing expected. The link's accessible name is "Start free", which the existing tests already use.
