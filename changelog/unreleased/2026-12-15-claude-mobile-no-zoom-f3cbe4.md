## 2026-12-15 — Phone use without pinch-zoom: 16px form text and taller table actions (step 1)

**What was wrong:** on a phone, the merchant dashboard and the Waaiio admin made you zoom in and out.
- iPhones zoom the page when you tap a text box whose text is under 16px. About 500 inputs, selects and textareas use Tailwind `text-sm`/`text-xs` (14px or less).
- Row actions in tables (e.g. Resend / Retry / Cancel in the admin Onboarding queue, icon Edit/Delete buttons in dashboard tables) were 16–32px tall, too small for a thumb.

**What changed (CSS only, `app/globals.css` and `admin/src/index.css`, same rules in both):**
- On screens up to 767px wide or with a touch (coarse) pointer, text inputs, selects and textareas use 16px text. It uses `!important` so it wins over `text-sm`/`text-xs` utilities. Fields that already use `text-base` or larger keep their size. Checkboxes, radios, ranges, buttons, file pickers and hidden inputs are unchanged.
- On touch screens, buttons and links inside a `<table>` are at least 44px tall, and icon-only buttons (a lone `<svg>`) are at least 44px wide. Text buttons keep their natural width. Text-only links in tables with no display class become `inline-flex` so their text stays centred. Toggle switches (`role="switch"`) and `rounded-full` pills are skipped so they keep their shape. All tap-target selectors use `:where()` (zero specificity), so any display class on an element still wins.
- Class exclusions are written as `[class~="…"]` attribute selectors, not `.class`. Tailwind's `@apply` copies any rule that names a class it applies (e.g. `.prose-pages h2 { @apply text-lg }`), and with `.text-lg` that added a stray copy of the input rule without `!important`, which would have shrunk `text-lg` inputs on phones.
- No viewport change: pinch-zoom stays allowed (no `maximum-scale` or `user-scalable=no`).
- Desktop (wide screen with a mouse) is unchanged.

**What it affects:** every page of both apps on phones and tablets. Form text looks slightly bigger on a phone, and table rows with actions get taller on touch screens. No wording, behaviour, or library changes.

**What could break:**
- A table action wrapped in a fixed-height container could now overflow it on touch screens.
- A text-only `<a>` in a table that relied on being `inline` (with no display class) is now `inline-flex` on touch screens.
- An input that needs to stay under 16px on phones would need an explicit `text-base` or larger to opt out.
- Browsers without `:has()` (iOS before 15.4) skip the icon-only width and centred-link rules; the 44px height still applies.
- Not covered here (later steps): tables that run off the side of the screen (step 2, phone-friendly table), and the CI phone-width overflow check (step 3).
