## 2026-12-30 — Website WhatsApp button goes to the Owner's own number

- **What changed:** the floating green WhatsApp button on the public website pages now opens a chat with the Owner's own US number (+1 571 274 6425) instead of the shared Waaiio bot number (+1 202 922 6251). The pre-filled message is unchanged. This is the Owner's decision of 2026-12-30, made in the coordinator chat. It reverses the 2026-05-15 move of this button to the shared number.
- **Files:** `app/(marketing)/layout.tsx`.
- **Affects:** only that floating button. The site footer WhatsApp icon and the Contact page keep the shared number (Owner chose "Floating button only"). The bot, onboarding, support and shop return links are unchanged.
- **What could break:** website visitors who tap the button now reach a person instead of the Waaiio bot, so messages there are answered by hand.
