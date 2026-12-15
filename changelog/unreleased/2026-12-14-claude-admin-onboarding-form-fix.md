## 2026-12-14 — Admin Onboard Customer: step 2 Continue fixed, required marks, phone flags, Google address

Owner request 2026-12-15: "on the onboading, lets make sure we know what is required, also the phone numbers use the exact format (with country flags), address needs google address. and continue button on Business and country did not work".

**Root cause of the dead Continue button (step 2, "Business & country"):** the business phone was only accepted as the country code followed by exactly the country's digits (`+2348031234567`). A number typed the usual local way (`08031234567`) failed, and the only error was written to the message banner at the top of the page, off screen above the long step-2 form. Nothing moved and nothing visible changed, so the click looked dead. Reproduced by `admin/src/__tests__/customer-onboarding-step2-continue.test.tsx` (all 3 tests failed on the old code).

**What changed:**
- `admin/src/pages/CustomerOnboarding.tsx`:
  - Each step is checked by the page itself (`noValidate`). Every error now shows under its own field (`aria-invalid` and `aria-describedby`), and the first invalid field is scrolled to and focused. An error clears as soon as its field is edited. The banner is now used only for page-level messages, and it scrolls into view when it changes.
  - Required fields have a red asterisk, and each step has a "* required" note. The marks match the server (`lib/onboarding/admin-assisted.ts`): owner first name, last name and email; business name, business phone, country, address, category, city and WhatsApp Name; at least one capability. Owner phone, state and postcode stay optional. Which fields are required has not changed.
  - Owner phone and business phone use the new flag picker, and both are sent as E.164. The business phone's flag and the business Country follow each other, because the server only accepts a business phone in the business's country. The owner phone's flag starts on the business country. If the owner phone belongs to another active country, Continue on step 2 sends the admin back to the owner phone with the server's rule shown next to it. Before, that was refused only after "Create and send invite".
  - The address hint tells the admin to pick a Google suggestion so City, State and Postcode fill in. When Google address search cannot load, the hint says so and asks for manual entry, instead of failing silently.
- `admin/src/components/PhoneNumberInput.tsx` (new): a flag + dialling-code picker beside a national-number box. It mirrors the merchant `components/auth/PhoneInput.tsx` (`acceptFullNumber` mode), which the Admin app can't import because it loads countries through the Next.js Supabase client. Flags come from the country code, so the server's options response is unchanged.
- `admin/src/components/AddressAutocomplete.tsx`: optional `ariaDescribedBy`, `ariaInvalid` and `onAvailabilityChange` props. Other callers are unchanged.
- `shared/onboarding-fields.ts`: `fullPhoneNumberMessage` takes an optional label (default `Business phone`). Server messages are unchanged.
- Tests: new `customer-onboarding-step2-continue.test.tsx` (3) and `customer-onboarding-marks-phone-address.test.tsx` (11). These existing tests were updated to the new behaviour:
  - `08012345678` is now accepted and saved as `+2348012345678`;
  - the "no feature" error is checked next to the features instead of in the banner;
  - the field-order test no longer expects a wrapping `<label>`;
  - `own-number-words` fills the Address field, which is now checked before Continue.

**What it affects:** only the admin Onboard Customer form. The server route, its validation and the request it receives are unchanged, except that phones now always arrive as E.164.

**What could break / needs the Owner:** the production admin Vercel project (`admin`) has no Google key. Google address search works on `admin-staging`, which has `VITE_GOOGLE_MAPS_API_KEY`, but in production it falls back to manual entry until the Owner adds `VITE_GOOGLE_MAPS_API_KEY` to the `admin` project. The key's allowed websites must include the production admin domain, and production admin must be redeployed afterwards. The client now refuses an incomplete optional owner phone. Before, it went to the server unchecked.

**Added scope — clean data on every field (Owner request 2026-12-15: "make sure the data request fields are proper"):**
- `shared/onboarding-fields.ts` holds one set of rules, used by the Admin form and the server alike:
  - `cleanText` trims and single-spaces text.
  - Owner first and last name: 1–100 characters, with at least one letter.
  - Business name: up to 200 characters (the admin profile-edit limit), with at least one letter or number.
  - Owner email: trimmed, lower-cased, at most 254 characters, with the server's existing format check.
- Server (`lib/onboarding/admin-assisted.ts`): new requests are refused with the same messages, and names, city, address, state and postcode are stored cleaned. Retries of older stored requests keep their original checks, as before.
- Server (`app/api/admin/onboarding/route.ts`):
  - New admin-only `GET ?whatsapp_name=` check. It uses the same normaliser and the same `assertWhatsAppNameAvailable` check as create. Get Started's `/api/onboarding/check-name` can't be called from the admin origin, because CORS covers `/api/admin/*` only.
  - The options now include each country's `phone_placeholder`, used as the phone example.
- Admin form:
  - Every text input has a `type`, `autocomplete`, length limit and an "e.g." example.
  - Values are sent cleaned.
  - Step 2 checks the WhatsApp Name with the server before moving on, and shows "taken" next to the field. If the check can't run, the form moves on and create checks again. Continue and Back are held while it runs.
- No postcode format rules were added, because the repo has none. Which fields are required has not changed.
- Tests:
  - `lib/__tests__/admin-onboarding-clean-data.test.ts` (17, server and shared rules).
  - `admin/src/__tests__/customer-onboarding-clean-data.test.tsx` (14, form).
  - `customer-onboarding-551` and `address-capabilities` now wait for the asynchronous step-2 Continue.

**Address rule — Owner decision 2026-12-15 ("Google when available"):**
- When Google address search loads, the address must be picked from a suggestion; a typed address is refused next to the field with "Pick the address from the Google suggestions". City, filled from the pick, stays required.
- When Google can't load, the form says so and allows manual entry with City required.
- Changing the country clears an earlier pick.
- The server is unchanged.
- The coordinator added `VITE_GOOGLE_MAPS_API_KEY` to the production `admin` Vercel project, with the Owner's OK.
- Tests: `customer-onboarding-marks-phone-address` (typed address refused, accepted once picked) and `customer-onboarding-551`. In the 551 suite, a typed address is refused when Google loaded, and goes through when Google is unavailable. The address-capabilities test now picks the address.

**Review round 1 fixes:**
- `admin/src/components/AddressAutocomplete.tsx`:
  - Google can load but then fail on its calls (key not allowed for the site, API off, billing, quota, network). A suggestions call returning `ERROR`, or a details call returning `ERROR` or `NOT_FOUND` after a pick, now stops Google for that field and reports it unavailable. The form then allows a typed address with City required, under the existing "isn't available right now" hint.
  - Owner decision 2026-12-15 ("Yes, allow typing"): when Google works but finds no suggestions (`ZERO_RESULTS`) for the typed text, that typed address is allowed with City required. The help text then says "Google couldn't find this address. Check it, then fill in City (and State and Postcode if you know them)." A typed address is still refused when Google offered suggestions and none was picked, or when Google hasn't answered yet for new text. `AddressAutocomplete` gains an optional `onNoMatchChange` prop; other pages don't pass it and are unchanged.
  - The Events page uses the same component; after such an error it simply stops showing suggestions.
- `admin/src/pages/CustomerOnboarding.tsx`: while Google is still loading, a typed address is refused next to the field with "still loading". The loader gives up after 15 seconds, after which typed entry opens.
- Tests:
  - 4 new rendered tests: suggestions error, details error after a pick, ZERO_RESULTS still refused, and the still-loading case.
  - The GET check's auth test now asserts `requiredRole: 'admin'`.
  - The `own-number-words` stand-in for the address box reports Google as unavailable.
