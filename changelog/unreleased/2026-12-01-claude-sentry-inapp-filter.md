## 2026-12-01 — Sentry ignores an error from Instagram's in-app browser

- **What:** visitors who open our pages inside Instagram on an iPhone can trigger "undefined is not an object (evaluating 'window.webkit.messageHandlers')". The code that fails is not in our source, the page or its scripts; it very likely comes from a script Instagram adds. The browser Sentry config now drops errors whose text contains `window.webkit.messageHandlers`. Owner approved, 2026-12-01.
- **Files:** `sentry.client.config.ts`, `lib/__tests__/sentry-inapp-browser-filter.test.ts` (new).
- **Unchanged:** every other browser error, the server and edge configs, and what Sentry collects.
- **What could break:** if our own code ever uses that bridge, its errors would be hidden; a test fails if it does.
