## 2026-12-28 — Website: a calmer home hero and rounded buttons

**What changed**
- The top of the home page (the hero) uses a softer, muted plum instead of the bright purple. Purple stays as a glow behind the chat and under the header, and the sunrise band into the "7:30 am" section is softened to match. Everything that moves in the hero, the words, the layout and the sizes are unchanged. Owner's pick on 2026-12-28.
- The hero's buttons now say "Get started free →" and "See it in action". The second one has a soft see-through fill instead of an outline. Pause and Next are thin round outlines. Next still reads "Next example" to screen readers.
- Website buttons are rounded (pill-shaped) everywhere on the public site: the shared website button (with an arrow on the main "Start free" buttons on the home and Delivery pages), the top menu's "Start free" and menu button, the practice chat's example picker and its ticket window, the Help page's "Email us", and the older pages' main buttons (Pricing, About, Contact, Directory, White label, Reseller setup, blog posts), the cookie banner and the site announcement. The shared outline button (Delivery's "See each step") gets the same soft fill as the hero's.

**Files**
- `app/(marketing)/HomeHero.tsx`, `app/(marketing)/home.module.css`, `components/marketing/site.module.css`
- `components/marketing/Navbar.tsx`, `TryWaaiio.tsx`, `PracticeChat.module.css`, `CookieConsent.tsx`, `SiteAnnouncement.tsx`
- `app/(marketing)/delivery/page.tsx`, `help/page.tsx`, `pricing/page.tsx`, `about/page.tsx`, `contact/page.tsx`, `contact/ContactForm.tsx`, `directory/DirectoryClient.tsx`, `white-label/page.tsx`, `white-label/DemoForm.tsx`, `reseller-setup/SetupWizard.tsx`, `blog/[slug]/page.tsx`
- `e2e/marketing.spec.ts`

**Affects**
- Only the public website's look. No links, forms, flows or the bot change. The FAQ, Features and Delivery page tops keep the shared purple. The dashboard and its sample screens on the home page are not touched.

**What could break**
- A test that looks for the hero link "Try the chat" must use "See it in action". The "Start free" links elsewhere keep their names, because the arrow is hidden from screen readers.
