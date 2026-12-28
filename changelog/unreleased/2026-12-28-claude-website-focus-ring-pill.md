## 2026-12-28 — Website: rounded buttons stay rounded when focused with the keyboard

**What changed**
- When someone tabs onto a rounded website button, it keeps its pill shape. The shared keyboard ring rule was setting an 8px corner that beat the buttons' round corners and made them square while focused. The yellow and dark-purple focus rings are unchanged.
- This covers the shared website buttons (home hero, the closing "Start free", Delivery, Help), the hero's Pause and Next, and the practice chat's example picker and ticket window button.
- The hero's chat lists keep a small shadow, now tinted to the new plum instead of the old bright purple.

**Files**
- `components/marketing/site.module.css`, `components/marketing/PracticeChat.module.css`, `app/(marketing)/home.module.css`

**Affects**
- Only how focused buttons look on the public website. Follow-up to #1631 (reviewer A note).

**What could break**
- Nothing expected. Other focusable elements keep the 8px ring corner.
