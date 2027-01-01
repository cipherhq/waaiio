## 2026-12-31 — Shop template messages name their Meta category; waitlist Notify reaches customers further down (#1710, PR B)

**What changed:** the send guard refuses a shop's template message with no category. So every template below was refused and the route fell back to free text, which Meta refuses outside the 24-hour window. Each template send now names its category:
- **`sendWithTemplate`** (`lib/channels/send-with-template.ts`), which sends the poll and survey opener and the event and opt-in invite templates: it looks up the template's approved category on the sending account through the existing `resolveTemplateCategory`, once per account and template per request. When the category is unknown (not approved, no account to ask, Meta unreachable), no template is sent and the existing fallback runs, as `broadcasts/send` already does. Its six callers pass `cloud: resolved.cloud`.
- **Waitlist Notify and contract revoke, bulk send and resend:** the same lookup through the new `templateCategory` helper.
- **Promotion winner contact, pickup verification and fulfillment notice:** these already fetch the approved template, so they pass that template's own category. `normalizeMetaCategory` in `lib/bot/automation/sealed-rule-actions.ts` is now exported for this.

**Waitlist bulk Notify:** a customer who can't be reached stays waiting, as before, but no longer uses up one of the N places. The route reads up to 20 extra waiting entries in the same order and stops once N customers have been told, so a few unreachable customers at the top no longer block everyone below them. Single-entry Notify is unchanged.

**Files:** the 13 source files above, plus `lib/__tests__/message-category-templates-1710.test.ts` (new). No message wording changed.

**Affects:** these templates now go out outside the 24-hour window where Meta has approved them. Each counts against the shop's reply allowance under its real category.

**Could break:** a template whose category can't be looked up is no longer attempted; the route's text or email fallback runs instead. Before, that template was refused by the guard anyway. The first template send in a request makes one extra Meta lookup; later sends to the same account reuse it.
