## 2026-12-01 — Demo form test waits for the widget to be removed

- **What:** `lib/__tests__/demo-form-turnstile-ui.test.tsx` checked that the old bot-check widget was removed as soon as "Request received!" showed. React runs that cleanup just after, so the check sometimes failed in CI (PR 1222 and one run on main, 2026-12-01). It now waits for it. Test only; the form is unchanged.
- **What could break:** nothing in the app.
