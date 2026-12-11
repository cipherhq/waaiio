## 2026-12-10 — Rider multi-job: max jobs per rider, My jobs, code per job (switched off; M613)

**What changed.** Riders can hold more than one delivery job at once, up to a number they set themselves (1 to 10, default 1). Owner approved the rules and wording on 2026-12-10. Rider dispatch stays switched off.
- Database (`supabase/migrations/613_rider_multi_job.sql`, rollback `docs/ops/613-rider-multi-job-rollback.sql`):
  - `riders.max_jobs` (1..10, default 1);
  - the one-live-job unique index is replaced by a plain index;
  - Accept and Give to check the rider's max under a fixed lock order (order, job, rider);
  - the delivery code names its job, and a tap that does not name one is answered with a hint;
  - `svc_rider_set_max_jobs` saves the rider's choice;
  - clock in/out return every live job.
- WhatsApp (`lib/rider-dispatch/inbound.ts`, `whatsapp-copy.ts`, `ids.ts`, `outbox.ts`, new `my-jobs.ts`):
  - new words "Max jobs" (a list of 1–10) and "My jobs" (to pick up, picked up, delivered today, cut at 10, then "+n more");
  - "today" starts at midnight in the shop's time zone, else the last 24 hours;
  - a full rider gets a "you're full" reply; messages about a code or pickup name the order;
  - tighten rider replies on shop numbers;
  - phone in job messages cut to 20 characters and order refs to 40.
- Rider web page (`lib/rider-dispatch/web.ts`, `web-copy.ts`, `components/rider/RiderWeb.tsx`): a "My jobs" section with a "Jobs at once" picker, a card per live job, each code box sending its own job, and Delivered today.
- Shop side: every Give to refusal now reads one generic message (`app/api/delivery/orders/[orderId]/route.ts`, `OrderDeliveryPanel.tsx`); the Riders page shows "On jobs: {refs}" for a rider with more than one job (`app/api/riders/route.ts`, `RidersSection.tsx`, `lib/rider-dispatch/copy.ts`).
- Tests: new `lib/__tests__/rider-multi-job-613.pg.test.ts` (24, own CI step) and `rider-my-jobs.test.ts`; updated slice B/C/D, 599 rollback and offer-content tests and their CI pins.

**What it affects.** Rider dispatch only, which is switched off on production. No payment, fee or customer path changes.

**What could break.** A rider web page open from before this change posts a code without a job; the route now refuses that with 400, and a reload fixes it. Rolling back M613 needs every rider down to one live job first (the rollback refuses otherwise).
