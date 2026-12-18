## 2026-12-18 — Waaiio Verify atomic rollout and maintenance (#1383)

- Adds a default-off rollout authority with an audited owner-only transition.
- Pauses valid work while Verify is off and permits eligible private cleanup and already committed voids.
- Preserves a known response from an already-dispatched private export session across a pause.
- Fences new inventory, checks, publication and signed link confirmation behind the same rollout state.
