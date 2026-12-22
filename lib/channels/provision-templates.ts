import { logger } from '@/lib/logger';
import { boundedCode } from '@/lib/channels/meta-cloud';
import type { OrderProvisionScope, OrderProvisionResult } from '@/lib/channels/order-status-provision';
import { PROMO_TEMPLATE_CONTRACTS } from '@/lib/promotions/template-contracts';

const API_VERSION = process.env.META_GRAPH_API_VERSION || 'v22.0';

/**
 * Provision all required WhatsApp message templates on a business's WABA.
 * Called after Embedded Signup when a business creates their own WABA.
 * Templates go through Meta's approval process (usually instant for utility templates).
 */

interface TemplateDefinition {
  name: string;
  category: 'UTILITY' | 'MARKETING' | 'AUTHENTICATION';
  language: string;
  components: Array<{
    type: 'HEADER' | 'BODY' | 'FOOTER' | 'BUTTONS';
    format?: string;
    text?: string;
    example?: { body_text?: string[][] };
    buttons?: Array<{ type: string; text: string; url?: string }>;
  }>;
}

export const WAAIIO_TEMPLATES: TemplateDefinition[] = [
  {
    name: 'booking_confirmation',
    category: 'UTILITY',
    language: 'en_US',
    components: [
      { type: 'BODY', text: 'Confirmed with {{1}}!\n\n{{2}}\n\nThank you for choosing us!', example: { body_text: [['Runway Salon', 'Haircut on Monday, Jan 5 at 2:00 PM. Ref: WA-BK-1234']] } },
    ],
  },
  {
    name: 'booking_reminder',
    category: 'UTILITY',
    language: 'en_US',
    components: [
      { type: 'BODY', text: 'Reminder: You have an upcoming visit with {{1}}.\n\n{{2}}\n\nSee you soon!', example: { body_text: [['Runway Salon', 'Haircut tomorrow at 2:00 PM']] } },
    ],
  },
  {
    name: 'order_status_update',
    category: 'UTILITY',
    language: 'en_US',
    components: [
      { type: 'BODY', text: 'Order update: Your order {{1}} is now {{2}}.', example: { body_text: [['WA-OR-5678', 'shipped']] } },
    ],
  },
  {
    name: 'invoice_payment_request',
    category: 'UTILITY',
    language: 'en_US',
    components: [
      { type: 'BODY', text: 'Invoice from {{1}}\n\nRef: {{2}}\nAmount: {{3}}\n\nPlease complete your payment.', example: { body_text: [['Citadel of Grace', 'INV-001', '$500.00']] } },
    ],
  },
  {
    name: 'document_signature_request',
    category: 'UTILITY',
    language: 'en_US',
    components: [
      { type: 'BODY', text: '{{1}} has sent you a document to sign.\n\nDocument: {{2}}\n\n{{3}}', example: { body_text: [['Citadel of Grace', 'Service Agreement', 'https://waaiio.com/sign/abc123']] } },
    ],
  },
  {
    name: 'waaiio_event_invite',
    category: 'MARKETING',
    language: 'en_US',
    components: [
      { type: 'BODY', text: "You have been invited to an event. Here are the details:\n\n{{1}}\n\nPlease confirm your attendance by tapping the link below.\n\n{{2}}\n\nWe look forward to seeing you there.", example: { body_text: [['Boys Hang Out on July 31 2026 at 11:00 AM at The Citadel Lagos', 'https://waaiio.com/rsvp/abc123']] } },
      { type: 'FOOTER', text: 'Powered by Waaiio' },
    ],
  },
  {
    // Cold party invites (#1005): the quick-reply payloads are set per send (rsvp_<choice>_<inviteId>).
    name: 'waaiio_party_invite_v1',
    category: 'MARKETING',
    language: 'en_US',
    components: [
      { type: 'BODY', text: "You're invited to {{1}}.\n\nWill you be there? Tap a button below to reply.", example: { body_text: [["Ada's birthday party on Saturday 5 December at 6:00 PM at The Citadel Lagos"]] } },
      { type: 'FOOTER', text: 'Powered by Waaiio' },
      { type: 'BUTTONS', buttons: [{ type: 'QUICK_REPLY', text: "Yes, I'll be there" }, { type: 'QUICK_REPLY', text: 'Maybe' }, { type: 'QUICK_REPLY', text: "Can't make it" }] },
    ],
  },
  {
    name: 'feedback_request',
    category: 'MARKETING',
    language: 'en_US',
    components: [
      { type: 'BODY', text: '{{1}} would like your feedback!\n\n{{2}}\n\nTap below to respond.', example: { body_text: [['Runway Salon', 'How was your recent visit?']] } },
    ],
  },
  // Rider dispatch (M599 slice C, F49/F73). Utility templates; quick-reply payloads are set per send
  // (rdr_inv:<invite>:acc|dec|blk, rdr_cu:<token>:t). Sent only when rider_dispatch_enabled is on.
  {
    name: 'rider_invite', // S-W43
    category: 'UTILITY',
    language: 'en_US',
    components: [
      { type: 'BODY', text: "Hi {{1}}, *{{2}}* wants to send you delivery jobs on WhatsApp. You'll only get their jobs after you accept and go on duty. Tap *Accept* to join, or *No thanks*.", example: { body_text: [['Tunde', 'Mama Put Kitchen']] } },
      { type: 'BUTTONS', buttons: [{ type: 'QUICK_REPLY', text: 'Accept' }, { type: 'QUICK_REPLY', text: 'No thanks' }, { type: 'QUICK_REPLY', text: 'Stop all invites' }] },
    ],
  },
  {
    name: 'delivery_on_the_way', // S-W34
    category: 'UTILITY',
    language: 'en_US',
    components: [
      { type: 'BODY', text: 'Your order {{1}} from {{2}} is on the way with {{3}}. Your delivery code is {{4}}. Give it to the rider only when you have your order.', example: { body_text: [['WA-OR-5678', 'Mama Put Kitchen', 'Tunde', '4821']] } },
      { type: 'BUTTONS', buttons: [{ type: 'QUICK_REPLY', text: 'Track' }] },
    ],
  },
  {
    name: 'delivery_completed', // S-W35
    category: 'UTILITY',
    language: 'en_US',
    components: [
      { type: 'BODY', text: 'Your order {{1}} from {{2}} has been delivered. Thank you!', example: { body_text: [['WA-OR-5678', 'Mama Put Kitchen']] } },
      // No Order again / Menu quick replies: template taps outside the webhook whitelist are dropped, so the
      // menu shows on the customer's next message instead (Q13 note).
      { type: 'FOOTER', text: 'Powered by Waaiio.com' },
    ],
  },
  // V1 was rejected by Meta; only provision the canonical V2 contract.
  PROMO_TEMPLATE_CONTRACTS.promo_pickup_verification_v2,
  PROMO_TEMPLATE_CONTRACTS.promo_winner_status_v1,
  PROMO_TEMPLATE_CONTRACTS.promo_fulfillment_status_v1,
];

/** What Meta tells us about a rejected create, after bounding. */
export interface TemplateCreateFailureDetail {
  /** Meta's `error.message`, often the bare "Invalid parameter" on its own. */
  message?: string;
  /** Meta's `error.error_user_title`. */
  userTitle?: string;
  /** Meta's `error.error_user_msg` — usually the only field that names the actual problem. */
  userMessage?: string;
  /** Meta's `error.code`. */
  code?: number;
  /** Meta's `error.error_subcode`. */
  subcode?: number;
  /** Meta's `error.type`. */
  type?: string;
  /** Meta's `error.fbtrace_id`, the reference Meta support asks for. */
  traceId?: string;
  /** Only when none of the fields above were present: a bounded view of the response. */
  raw?: string;
}

/** An opaque run long enough to be a credential rather than prose. */
const CREDENTIAL_RUN = /[A-Za-z0-9_-]{40,}/g;

/**
 * Provider text is untrusted input: control characters are dropped, credential-shaped
 * runs are removed, whitespace is collapsed and the result is length-bounded.
 */
function safeProviderText(value: unknown, limit = 300): string | undefined {
  if (typeof value !== 'string') return undefined;
  const cleaned = value
    .replace(/[\u0000-\u001f\u007f]/g, ' ')
    .replace(CREDENTIAL_RUN, '[REDACTED]')
    .replace(/\s+/g, ' ')
    .trim();
  if (!cleaned) return undefined;
  return cleaned.length > limit ? `${cleaned.slice(0, limit)}...` : cleaned;
}

/**
 * Read every diagnostic field Meta returns for a rejected template create.
 *
 * `error.message` is frequently the bare "Invalid parameter"; the reason is carried by
 * `error_user_title` / `error_user_msg` and the code pair, so all of them are recorded
 * instead of only the first truthy one (issue #1343).
 */
export function templateCreateFailureDetail(payload: unknown): TemplateCreateFailureDetail {
  const error = payload && typeof payload === 'object'
    ? (payload as { error?: unknown }).error
    : undefined;
  const source = (error && typeof error === 'object' ? error : {}) as Record<string, unknown>;

  const detail: TemplateCreateFailureDetail = {
    message: safeProviderText(source.message),
    userTitle: safeProviderText(source.error_user_title),
    userMessage: safeProviderText(source.error_user_msg),
    code: boundedCode(source.code),
    subcode: boundedCode(source.error_subcode),
    type: safeProviderText(source.type, 60),
    traceId: safeProviderText(source.fbtrace_id, 60),
  };

  for (const key of Object.keys(detail) as Array<keyof TemplateCreateFailureDetail>) {
    if (detail[key] === undefined) delete detail[key];
  }

  // An unrecognised shape would otherwise leave nothing at all to diagnose.
  if (Object.keys(detail).length === 0) {
    let serialized: string | undefined;
    try { serialized = JSON.stringify(payload); } catch { serialized = undefined; }
    const raw = safeProviderText(serialized);
    if (raw) detail.raw = raw;
  }

  return detail;
}

/** One human-readable line that keeps the named fields, not just the first truthy one. */
export function templateCreateFailureSummary(detail: TemplateCreateFailureDetail): string {
  const parts = [detail.message, detail.userTitle, detail.userMessage, detail.raw].filter(Boolean) as string[];
  const codes: string[] = [];
  if (detail.code !== undefined) codes.push(`code ${detail.code}`);
  if (detail.subcode !== undefined) codes.push(`subcode ${detail.subcode}`);
  if (codes.length) parts.push(`(${codes.join(', ')})`);
  return parts.length ? parts.join(' - ') : 'Unknown';
}

/**
 * Create all Waaiio templates on a business's WABA.
 * Skips templates that already exist. Non-blocking — failures are logged but don't block signup.
 */
export async function provisionTemplates(
  wabaId: string,
  accessToken: string,
  orderStatus?: { kind: 'platform_legacy'; deadline?: number; signal?: AbortSignal } | { kind: 'dedicated'; scope: OrderProvisionScope },
): Promise<{ created: number; skipped: number; failed: number; errors: Array<{ name: string; error: string; details?: unknown }>; orderStatusReadiness?: OrderProvisionResult }> {
  let created = 0;
  let skipped = 0;
  let failed = 0;
  const errors: Array<{ name: string; error: string; details?: unknown }> = [];
  let orderStatusReadiness: OrderProvisionResult | undefined;
  const platformLegacy = orderStatus?.kind === 'platform_legacy' && wabaId === process.env.META_CLOUD_WABA_ID
    && accessToken === process.env.META_CLOUD_ACCESS_TOKEN;

  const { isWithheldTemplateName, readWithheldTemplateInventory } = await import('./template-creation-eligibility');
  const withheldInventory = await readWithheldTemplateInventory(wabaId, accessToken, orderStatus);

  for (const template of WAAIIO_TEMPLATES) {
    if (isWithheldTemplateName(template.name)) {
      const present = withheldInventory?.some(t => t.name === template.name && t.language === template.language);
      if (present) {
        skipped++;
      } else {
        failed++;
        errors.push({ name: template.name, error: 'Automatic template submission requires reviewed copy and category' });
      }
      continue;
    }
    // Retain the legacy definition for existing senders and the explicitly authorized platform setup.
    // An incidental merchant provisioning invocation must never create on a platform account.
    if (template.name === 'order_status_update' && !platformLegacy) {
      try {
        if (orderStatus?.kind === 'dedicated' && orderStatus.scope.wabaId === wabaId && orderStatus.scope.token === accessToken) {
          const { provisionOrderStatus } = await import('./order-status-provision');
          orderStatusReadiness = await provisionOrderStatus(orderStatus.scope);
        }
      } catch { /* This step is nonfatal and no raw provider errors are logged. */ }
      orderStatusReadiness ??= { name: 'order_status_update', status: 'UNKNOWN', action: 'needs_attention', readiness: 'needs_attention', reason: 'scope_unavailable' };
      if (orderStatusReadiness.action === 'created') created++;
      else if (orderStatusReadiness.action === 'skipped') skipped++;
      else { failed++; errors.push({ name: template.name, error: 'Order-status account readiness needs attention' }); }
      continue;
    }
    try {
      // Check if template already exists
      const checkRes = await fetch(
        `https://graph.facebook.com/${API_VERSION}/${wabaId}/message_templates?name=${template.name}&fields=name,status,language`,
        { headers: { Authorization: `Bearer ${accessToken}` } }
      );
      const checkData = await checkRes.json();

      const alreadyExists = (checkData.data || []).some(
        (t: { name: string; language?: string }) => t.name === template.name && t.language === template.language,
      );
      if (alreadyExists) {
        skipped++;
        continue;
      }

      // Create template
      const createRes = await fetch(
        `https://graph.facebook.com/${API_VERSION}/${wabaId}/message_templates`,
        {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${accessToken}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify(template),
        }
      );

      const createData = await createRes.json();

      if (createRes.ok) {
        created++;
        logger.debug(`[TEMPLATES] Created ${template.name} on WABA ${wabaId}: ${createData.status}`);
      } else {
        failed++;
        const detail = templateCreateFailureDetail(createData);
        errors.push({ name: template.name, error: templateCreateFailureSummary(detail), details: { httpStatus: createRes.status, ...detail } });
        logger.error(`[TEMPLATES] Failed to create ${template.name}:`, { httpStatus: createRes.status, ...detail });
      }
    } catch (err) {
      failed++;
      errors.push({ name: template.name, error: (err as Error).message });
      logger.error(`[TEMPLATES] Error creating ${template.name}:`, (err as Error).message);
    }
  }

  logger.debug(`[TEMPLATES] Provisioned on WABA ${wabaId}: ${created} created, ${skipped} skipped, ${failed} failed`);
  return { created, skipped, failed, errors, ...(orderStatusReadiness ? { orderStatusReadiness } : {}) };
}
