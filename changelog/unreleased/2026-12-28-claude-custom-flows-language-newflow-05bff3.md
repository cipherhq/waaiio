## 2026-12-28 — Custom flows builder: no Language box, "+ New flow" always works, drag-and-drop hint

**What changed (Owner staging test 2026-12-28; Owner decision "Hide it, use shop's language"):**
- The free-text Language box is gone from the new-flow form (`components/custom-flows/FlowSetup.tsx`) and from Flow settings (`components/custom-flows/FlowBuilder.tsx`). The setup route (`app/api/custom-flows/setup/route.ts`) now sets a new flow's language on the server to the shop's default reply language, English (`en`), and ignores any language the browser sends. A shop has no single stored main language: `ai_conversation_config.enabled_languages` is the list customers may switch to.
- "+ New flow" is no longer disabled while a setup form is open. It asks "Discard unsaved changes?" (the builder's existing wording) before discarding a form or unsaved changes, then scrolls the starter cards into view and moves focus to their heading, even when they were already showing. After a setup form is discarded the flow list is read again, so a starter flow that was already made still appears.
- The setup form has one new line above Create flow: "Next, you'll add steps by dragging them onto your flow."

**What it affects:** only the Custom Flows builder (Premium add-on, off by default). Existing flows keep their stored language, and saving keeps it. The bot engine is unchanged: the language still only changes how dates are written.

**What could break:** a setup retry that spans the deploy, for a flow first made with a typed language other than `en`, gets the existing "changed request" answer (409), because the RPC compares the stored original request. That needs a retry in flight at deploy time. Tests: `lib/custom-flow-builder/handlers.test.ts`, `components/custom-flows/FlowBuilder.test.tsx`, `ReviewFixes.test.tsx`, `PageBuilder.test.tsx`, `BuilderRedesign.test.tsx`.
