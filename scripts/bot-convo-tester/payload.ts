/**
 * Builds and signs one customer message exactly as Meta delivers it to
 * `app/api/webhook/meta-cloud/route.ts` (#1665 r7 F4, S1).
 *
 * - Shape: the WhatsApp Cloud API webhook envelope the route parses (route.ts ~L185-200:
 *   `entry[].changes[].value.messages[]`, `interactive.button_reply` / `interactive.list_reply`).
 *   Same envelope the webhook tests build inline (customer-suspension-webhook-1103.test.ts).
 * - Signature: `x-hub-signature-256: sha256=<hex HMAC-SHA256 of the raw body>`, the value the
 *   route recomputes and compares in constant time (route.ts:141-168).
 * - Only reserved tester numbers (0100–0189) can be the sender: anything else throws (S4).
 * The signing key is passed in by the caller (S18); it is never read, logged or returned here.
 */
import { createHmac, randomUUID } from 'node:crypto';
import { assertSubRange } from '../../lib/bot-capture/reserved-range';
import { inboundMessageIdForRun } from '../../lib/bot-capture/capture-context';
import type { TurnInput } from './types';

export interface SignedWebhookRequest {
  /** The exact bytes to POST; the signature is over this string. */
  body: string;
  headers: { 'content-type': 'application/json'; 'x-hub-signature-256': string };
  /** The `wamid` given to this message, for the transcript. */
  messageId: string;
}

export interface PayloadContext {
  /** Customer number in the tester's reserved sub-range. */
  from: string;
  /** The staging shared number's Meta phone_number_id. */
  phoneNumberId: string;
  /** Display number of that sender (Meta sends it; the route does not route on it). */
  displayPhoneNumber?: string;
  /** Unix seconds; injectable for tests. */
  nowSeconds?: number;
  /** Injectable for tests. */
  messageId?: string;
  /** This run's id (S5): carried in the inbound message id so its captures are labelled with it. */
  runId?: string;
}

function messageFor(input: TurnInput): Record<string, unknown> {
  switch (input.kind) {
    case 'text':
      return { type: 'text', text: { body: input.text } };
    case 'button':
      return { type: 'interactive', interactive: { type: 'button_reply', button_reply: { id: input.id, title: input.title ?? input.id } } };
    case 'row':
      return { type: 'interactive', interactive: { type: 'list_reply', list_reply: { id: input.id, title: input.title ?? input.id } } };
  }
}

/** The webhook envelope for one inbound customer message. */
export function buildWebhookEnvelope(input: TurnInput, ctx: PayloadContext) {
  const from = assertSubRange(ctx.from, 'convo-tester').slice(1); // Meta sends wa_id without "+"
  if (!/^\d{5,20}$/.test(ctx.phoneNumberId)) throw new Error('FAIL-CLOSED: phone_number_id must be digits');
  const id = ctx.messageId ?? (ctx.runId ? inboundMessageIdForRun(ctx.runId, randomUUID()) : `wamid.convo-tester.${randomUUID()}`);
  const timestamp = String(ctx.nowSeconds ?? Math.floor(Date.now() / 1000));
  return {
    id,
    envelope: {
      object: 'whatsapp_business_account',
      entry: [{
        id: 'convo-tester',
        changes: [{
          field: 'messages',
          value: {
            messaging_product: 'whatsapp',
            metadata: { phone_number_id: ctx.phoneNumberId, display_phone_number: ctx.displayPhoneNumber ?? '' },
            contacts: [{ wa_id: from, profile: { name: 'QA Customer' } }],
            messages: [{ from, id, timestamp, ...messageFor(input) }],
          },
        }],
      }],
    },
  };
}

/** `sha256=<hex>` over the raw body, as Meta signs it. */
export function signBody(rawBody: string, signingKey: string): string {
  if (!signingKey) throw new Error('FAIL-CLOSED: no webhook signing key');
  return 'sha256=' + createHmac('sha256', signingKey).update(rawBody).digest('hex');
}

/** One ready-to-POST request: envelope, raw body and signature header. */
export function buildSignedRequest(input: TurnInput, ctx: PayloadContext, signingKey: string): SignedWebhookRequest {
  const { id, envelope } = buildWebhookEnvelope(input, ctx);
  const body = JSON.stringify(envelope);
  return { body, headers: { 'content-type': 'application/json', 'x-hub-signature-256': signBody(body, signingKey) }, messageId: id };
}
