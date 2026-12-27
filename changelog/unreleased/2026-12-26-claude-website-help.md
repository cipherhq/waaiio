## 2026-12-26 — Help page rebuilt with answers that match the dashboard

- **What changed:** the Help page has the agreed design and shorter answers, each checked against the dashboard and the bot as they are today. Answers that were wrong are corrected, for example: typing "cancel" does not cancel a booking, there is no way to block a single time yet, and the bot speaks five languages, not seven.
- **Files:** `app/(marketing)/help/page.tsx`, `app/(marketing)/help/questions.tsx` (new; replaces `HelpClient.tsx`), and small additions to the FAQ page's list so both pages share it: `app/(marketing)/faq/FaqList.tsx`, `app/(marketing)/faq/page.tsx`, `app/(marketing)/faq/questions.tsx`, `components/marketing/FaqItem.tsx`.
- **Contact:** "Message our team" opens the Contact page, which lists the official team numbers. The old button used a number that is not on the official list.
- **What it affects:** the public Help page. The FAQ page looks and reads the same. The dashboard's own help page is unchanged.
- **What could break:** renaming a dashboard menu item or setting that an answer names fails `lib/__tests__/help-page.test.tsx` until the answer is changed with it.
