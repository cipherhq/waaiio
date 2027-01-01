## 2027-01-01 — Phone OTP test no longer fails at random

**What changed:** The phone OTP test "sequential invalid attempts increment the counter" used the wrong guesses 111111, 222222 and 333333. The OTP generator makes codes from 100000 to 999998, so about once in 300,000 runs the real code was one of those guesses: that guess then succeeded and the failed-attempt count stopped one short ("expected 2 to be 3", seen on #1770's CI). The guesses are now 000001, 000002 and 000003, below the generator's range, so they can never match. The assertions are unchanged.

**Files:** `lib/__tests__/phone-otp-challenge.test.ts`.

**What it affects:** Only this test. No product code changes.

**What could break:** Nothing in the product. If the generator's range ever included codes below 100000, these guesses would need changing again; the comment in the test says so.
