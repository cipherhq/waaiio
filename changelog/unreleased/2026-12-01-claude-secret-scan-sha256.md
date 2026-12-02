## 2026-12-01 — Secret scan no longer stops on a fingerprint in the release lock

- **What:** the pre-commit secret scan treated a `predicted_sha256` in `scripts/release-v3/lock.json` as a Twilio account ID (the fingerprint starts with "ac" and the scan ignores case), so branches could not merge main. A line that is exactly `"predicted_sha256": "<64 lower-case hex characters>"` in that one file is now skipped. Owner approved, 2026-12-01.
- **Unchanged:** every secret pattern, every other file, every other key in that file, and the CI "Secret scanning" job.
- **Files:** `scripts/filter-secret-scan-false-positives.mjs`, `lib/__tests__/secret-scanner-migration-json.test.ts`.
- **What could break:** a real secret written as exactly that key and 64 lower-case hex characters in the release lock would not be caught by the hook.
