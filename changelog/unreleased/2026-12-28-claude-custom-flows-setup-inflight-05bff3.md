## 2026-12-28 — Custom flows: "+ New flow" waits while a new flow is being created

**What changed (#1640 review, both reviewers' P2):** the "+ New flow" button is now turned off while the new-flow form is still sending its create requests. Before, a merchant could discard the form mid-create, and the request's reply then opened the flow they had just thrown away. `components/custom-flows/FlowSetup.tsx` reports its busy state through a new optional `onBusyChange` callback, which is also cleared when the form closes. `components/custom-flows/FlowBuilder.tsx` disables New flow while that state is on. One doc comment was moved back above `backToList` (Reviewer A nit).

**What it affects:** only the Custom Flows builder. The button stays off only while setup requests are in flight. No wording or server changes.

**What could break:** if a setup request never settles, New flow stays off until the page reloads. That is the same as the form's own Create and Cancel buttons today. Test: `components/custom-flows/FlowBuilder.test.tsx` ("New flow while a setup is still sending"). It fails without the fix.
