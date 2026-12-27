## 2026-12-27 — Website: Directory is in the menu

**What changed**
- "Directory" is now in the menu at the top of every website page, after "Delivery", on computers and phones. It opens the public list of businesses.
- It stays in the footer too.

**Files**
- `components/marketing/Navbar.tsx` (the phone menu uses the same list of links)
- `lib/__tests__/marketing-shell.test.tsx` and `e2e/smoke.spec.ts`

**Affects**
- The header and phone menu on every website page. The Directory page itself is unchanged, and so is which businesses it lists.

**What could break**
- The menu now has six links. They fit on one line from 1024 pixels wide, where the menu bar starts, with 36 pixels to spare when signed in. A seventh would not fit there.
