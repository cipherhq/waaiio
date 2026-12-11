## 2026-12-10 — Package size and weight per product for delivery riders (M614)

**What changed.** Each product can have a package size (Small, Medium or Large) and a weight per item in kg. Both are optional. Riders see the order's size and weight before and after they accept. The Owner approved the rules (Q1–Q9) and the wording (W1–W14) on 2026-12-11. Rider dispatch itself stays switched off.
- Database (`supabase/migrations/614_product_package_size_weight.sql`, rollback `docs/ops/614-product-package-size-weight-rollback.sql`):
  - `products.package_size` text, CHECK small/medium/large or NULL;
  - `products.weight_grams` integer, CHECK 100–1,000,000 (0.1–1,000 kg) or NULL;
  - no grant, RLS, policy, trigger or function change. Existing products get NULL in both.
- Rules (`lib/products/package.ts`, new):
  - kg is rounded to 0.1 first, then checked against 0.1–1,000;
  - a comma is the decimal mark only in the form, and only with exactly one digit after it (`4,5`); `1,000` is refused;
  - the order's size is its largest item's; the total weight shows only when every item has a weight;
  - both are read over every order line, not only the first 30.
- Product form (`app/dashboard/products/components/PackageFields.tsx` new, `ProductForm.tsx`, `types.ts`, `page.tsx`):
  - every shop sees the two fields;
  - the list loads both columns, and an untouched weight box keeps the saved weight, so editing only the name keeps size and weight.
- CSV upload (`components/types.ts` `parseCSV`/`mapCSVRow`/`importableRows`, `BulkUpload.tsx`, `app/api/products/bulk/route.ts`):
  - optional `size` and `weight_kg` columns, for new products only;
  - a bad value refuses that row (W11, W12);
  - when the file has a `size` or `weight_kg` column, a row is refused (W14) unless it has exactly the header's number of fields and no double quote; a "Weight (kg)" heading reads as `weight_kg`;
  - known limit: an unquoted comma in one value plus exactly one trailing column left off keeps the count equal and is read as written (the preview shows Size and Weight before import);
  - refused rows show in the preview and are never sent;
  - the route checks each row before inserting;
  - files without the new columns behave as before; an older file whose `size` column means something else ("XL") now has those rows refused (W11).
- Riders (`lib/rider-dispatch/job-view.ts` `loadItems`, `whatsapp-copy.ts`, `outbox.ts`, `web.ts`, `web-copy.ts`, `components/rider/RiderWeb.tsx`):
  - a `📦 Medium · 4.5 kg` line after the items in the WhatsApp offer and job and on the web job card;
  - size and weight in the web offer line;
  - no line when neither is known;
  - the kg figure is protected from translation, and the job line is inside the `fitJob` measure.
- Tests:
  - new `product-size-weight-614.pg.test.ts` (8, own CI step);
  - new `product-size-weight-form.test.tsx`, `products-bulk-size-weight.test.tsx` and `rider-package-summary.test.ts`;
  - updated `rider-offer-content.test.ts`, `rider-web-ui.test.tsx`, slice C PG (24→26, incl. the kg figure kept through translation) and slice D PG;
  - a zero-skip pinned CI step for the UI and unit files.

**Affects.** Product add/edit form, CSV bulk upload, rider offer and job messages, rider web page. Nothing for customers, and no prices or fees.

**What could break.**
- **Apply M614 in a quiet window**: each CHECK takes ACCESS EXCLUSIVE on `products` and scans it (quick, the columns are NULL, but it queues behind a long transaction).
- **M614 must be applied before this app is deployed.** PostgREST refuses unknown columns, so without the migration every product save fails, the product list fails to load, and every rider offer and job fails after retries.
- A product's size or weight changed after an order shows on later rider messages for that order (read live, like item names and photos).
