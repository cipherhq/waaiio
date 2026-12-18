## 2026-12-18 — Prepare web-shop bank transfer authority (#1201)

- M640 prepares durable order-bound card attempts and bank offers, verified checkout-token association and exact payment/cancellation authority.
- This first database migration is inert for the application; proof, provider integration and customer activation remain separately gated.
- Existing WhatsApp transfers and ordinary web card checkout keep their current authority. Reviewed catalog delta and separate migration approval are required.
