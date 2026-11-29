## 2026-11-29 — Faster sign-up and the alerts checklist, slice 3 (#1193 r5, Q6 = A, Q9b = A)

**What changed:**
- **Shorter web sign-up** (`app/get-started/OnboardingWizard.tsx`, `app/get-started/steps/StepDetails.tsx`, `app/get-started/steps/types.ts`; F22, F27):
  - The flow is now category → details → alerts → success.
  - Choosing a category goes straight to details with the category's free defaults. There is no features or plan step, and every web sign-up starts free with the existing 14-day trial through `/api/onboarding/verify`.
  - Details no longer asks street address, state or zip; city stays.
  - Back from details goes to category.
  - A `?plan=` from the pricing page is no longer preselected.
  - A saved draft on the old features or plan step resumes at details. The draft is cleared on the alerts step and never saved or restored there (`hooks/useOnboardingPersistence.ts`).
- **Register route** (`app/api/onboarding/register/route.ts`): requires name, city, phone and category. The address is optional (stored as `''`, since the column is NOT NULL); a non-text address gets 400. Admin-assisted onboarding is unchanged and still requires its fields.
- **Optional alerts step** (new `app/get-started/steps/StepAlerts.tsx`; F23, W6):
  - Says email alerts are on and free.
  - Offers "Turn on WhatsApp alerts", using the same server-checked card as Settings and showing the exact price; or W13 when WhatsApp alerts are unavailable.
  - Offers "Email only", which is saved on the server, and "Skip for now". None blocks sign-up.
- **Dashboard checklist** (`components/dashboard/OnboardingChecklist.tsx`; F24, F25, F26, W7): new items after the existing ones:
  - "Set up your alerts", with Set up, Email only and Skip. It is done when "Email only" was chosen or an active WhatsApp alert agreement exists and WhatsApp alerts are not switched off (Q18 keeps agreements while off).
  - "Add your business address": done when an address is saved.
  - "Choose your plan": done on a paid plan.
  - "Fine-tune your features" and "Personalise your bot greeting": done only by Skip, because r5 gives no other done signal.

  Each has its own Skip. Skips and "Email only" are stored on the server in `businesses.metadata.onboarding_checklist` (new owner-only route `app/api/onboarding/checklist/route.ts`, which merges with a compare-and-swap on `businesses.updated_at` so a concurrent metadata write is re-read, never overwritten; helpers `lib/onboarding/checklist.ts`). After a save the dashboard layout is refreshed so Settings screens that save the whole metadata object keep the choice, so they hold on every device. Skipped items are hidden and do not block "all complete". Businesses made through the WhatsApp-Flow onboarding see the same items.
- **Empty address on customer screens**: a code survey showed every customer-facing address display already hides an empty address (booking form, JSON-LD, calendar invites, bot "where" answers, FAQ, business knowledge, custom flows, Facebook profile). No code change was needed.
- **Tests:**
  - `app/get-started/steps/__tests__/short-signup.test.tsx` (rendered wizard and real hook)
  - `app/api/onboarding/__tests__/register-short.test.ts` (route handler)
  - `components/dashboard/__tests__/onboarding-checklist-alerts.test.tsx` (rendered checklist, alerts step, details step, checklist route)
  - The wizard tests that walked the removed features and plan steps now assert the new flow: `onboarding-wizard-pricing-lifecycle`, `onboarding-free-defaults-component`, `onboarding-navigation`, `address-forms-751`. Existing checklist count tests mark the new items as skipped so their counts still hold.

**What it affects:** new web sign-ups and the overview checklist. There are no SQL, payment, fee or bot changes.

**What could break:**
- Merchants can no longer pay for a plan during sign-up; they upgrade from "Choose your plan" afterwards.
- A pricing outage no longer blocks a free sign-up, because the details step never shows prices.
- Old businesses see the new checklist items until done or skipped, unless their checklist was already dismissed on that device (the existing dismiss is still per device).
