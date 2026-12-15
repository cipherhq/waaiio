## 2026-12-15 — Website abuse contact is waaiioabuse@waaiio.com

- **What changed:** the abuse contact shown on the website changed from abuse@waaiio.com to waaiioabuse@waaiio.com (href and visible text), because Zoho refused `abuse@` as a reserved address and the Owner chose the new one on 2026-12-14.
- **Files:** `app/(marketing)/acceptable-use/page.tsx`, `app/(marketing)/contact/page.tsx`. The old migration `086_admin_content_settings.sql` is not edited; its value is an admin-editable Platform Settings row that no website page reads.
- **Affects:** two public marketing pages, link text and mailto target only.
- **What could break:** nothing functional. The waaiioabuse@ mailbox must exist in Zoho for mail to arrive.
