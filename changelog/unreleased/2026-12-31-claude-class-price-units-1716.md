## 2026-12-31 — Classes page saves and shows class prices in whole currency units (#1716)

**What changed (`app/dashboard/classes/page.tsx`):** classes are stored as services, and `services.price` is a whole-unit integer. The Services page, the WhatsApp flows and checkout all use it as it is. Only the Classes page treated it as minor units: it multiplied by 100 when creating or editing a class, and divided by 100 in the class card, the edit form and the session detail. So the merchant saw their own figure while WhatsApp customers were offered 100 times that price. Now:
- create and edit save the price the merchant typed, rounded to a whole number as the Services page does;
- the three displays show the stored price as it is;
- the two price inputs step by 1 instead of 0.01, and the create form's price placeholder reads "0" instead of "0.00" (Graphify cleanup).

**Tests:** new rendered test `app/dashboard/classes/__tests__/class-price-units-1716.test.tsx`, 5 tests against the real page: the card, the edit form, what edit and create send, the session detail, and rounding. On main, the first four fail.

**Affects:** classes created or edited from the Classes page from now on. The Classes page also shows existing rows at their real stored value, so a class saved 100 times too high now shows that figure to the merchant too. Before, the page hid it.

**Not changed:** existing rows. Classes already saved 100 times too high are not corrected here. The Owner decided 2026-12-31 to correct them once the exact rows are listed, on staging first, then production with a separate go-ahead. The data doesn't record which page saved a class, and the Services page can also save one in whole units, so that list needs an approved read and a check of each row. The PR describes the read-only query.

**Could break:** nothing else reads the Classes page's conversion. The class APIs (`/api/classes/create`, `/api/classes/[id]`) already passed the price through unchanged.
