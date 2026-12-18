## 2026-12-18 — Prepare web-shop bank transfer checkout (#1201)

- Add private verified-receipt access, phone recovery, exact payment-method choice and protected bank proof submission.
- Prepare provider-account-verified card attempts and independent bounded expiration/reconciliation, preserving existing provider splits and Waaiio-held manual settlement.
- Prepare current-owner private proof review, payment-only/fulfillment decisions and late external funds records. Accepted bank proof is restricted payment-record evidence under the seven-year retention policy; only unaccepted expired temporary uploads enter verified cleanup.
- The managed checkout feature is disabled by default and depends on the separately reviewed M640, M644, M647, M650 and M651 authority, exact provider account and connected-header certification, and release approvals.
