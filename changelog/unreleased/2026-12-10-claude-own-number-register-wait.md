## 2026-12-10 — Own number: wait up to 60 seconds for Meta's register step

- **What changed:** `MetaCloudService.registerPhoneNumber` now waits up to 60 seconds for Meta (was 8). The wait is a named constant, `MetaCloudService.REGISTER_WAIT_MS`. A comment in the Facebook callback route is updated to match.
- **Why:** in the S9 staging test, a first connect of a new US number failed with "Meta couldn't set up this number". The attempt ran 8.1 seconds, and the log held no Meta error code. Our own 8-second wait had cut the request off while Meta was still registering.
- **Files:** `lib/channels/meta-cloud.ts`, `app/api/auth/facebook/callback/route.ts` (comment only), new test `lib/__tests__/own-number-register-wait.test.ts`.
- **Affects:** only the own-number connect. `registerPhoneNumber` has one caller, `register()` in `lib/channels/own-number-attempt.ts`. Own-number connecting is still switched off in production: env `ENABLE_OWN_NUMBER_CONNECT` and the connect mode row.
- **Unchanged:** no answer after 60 seconds is still an unclear result. The attempt fails with `meta_register_failed`, keeps its PIN for the next try, and nothing half-connected is saved. The route's `maxDuration` (300 s) still covers the longer wait plus the other 8-second calls.
- **What could break:** a connect where Meta is slow now shows the waiting screen for up to a minute longer before it reports failure.
