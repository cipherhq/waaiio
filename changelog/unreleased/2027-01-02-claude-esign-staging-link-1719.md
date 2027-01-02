## 2027-01-02 — Staging e-signature requests open the staging site once the staging template is approved (#1719)

**What changed:**
- **`lib/channels/sign-template.ts`** (new). It picks the WhatsApp template for a signing request. On staging infrastructure only, it uses `document_signature_request_staging_v1` when the sending account holds that template APPROVED, UTILITY and exactly as defined. The definition is the canonical `document_signature_request` with only the name and the button address changed, to `https://staging.waaiio.com/sign/{{1}}`. In every other case it keeps the usual template: production, not yet approved, changed, a custom `WHATSAPP_CONTRACT_TEMPLATE`, or an inventory that can't be read. This is the same pattern as the invoice notice's `invoice_payment_request_staging_v1`. The account is asked once per request.
- **`app/api/contracts/send/route.ts`**, **`resend/route.ts`**, **`bulk-send/route.ts`**: the template name comes from the helper.
- **Bulk send** now passes the approved template's real parameters: signer name, business name, document title, and the token for the button. These are the same as send and resend. Before, it passed business name, title and link, with no button token, so the template could not be accepted and bulk send always fell back to plain text.

**Not included:** the staging template itself. The coordinator submits it to the staging WhatsApp account after review (Owner approved, 2027-01-02). Until it is approved, staging sends the usual template, as today.

**Tests:** new `lib/__tests__/contract-sign-staging-template-1719.test.ts` (20 cases):
- the staging definition differs from the canonical template only in name and button;
- the picker in every case;
- all three routes driven through their handlers: staging with the copy approved, production, and staging before approval.

4 of the cases fail on the old routes.

**Affects:** e-signature requests on staging (send, resend, bulk send), and the template parameters of bulk send everywhere.

**What could break:** a production bulk send now goes out as the template, where before it always fell back to text. The template's words are the approved ones and the button opens that signer's own link.
