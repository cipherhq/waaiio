/**
 * Emoji-style `_v2` versions of the customer-facing WhatsApp templates (message-style
 * audit, category B). INERT: nothing in the app imports this module yet.
 *
 * - No provisioning list (WAAIIO_TEMPLATES, REQUIRED_TEMPLATES, PROMO_TEMPLATE_CONTRACTS,
 *   the shared reference) reads these, so no connect, re-provision or capability change
 *   submits them to Meta. Submitting them is a separate Owner approval.
 * - No send path uses them. Each template is wired, one at a time, only after Meta has
 *   approved its v2, through `chooseTemplateVersion`, which sends v2 only when it is
 *   APPROVED on that WhatsApp account and otherwise keeps sending v1.
 *
 * Each v2 keeps its v1's language, category, header, footer, buttons and placeholders;
 * only the BODY layout changes (emoji and line breaks, same words). Open Owner questions
 * are not decided here: footers are copied unchanged, and the order-status line keeps its
 * full sentence.
 */

export interface TemplateV2Component {
  type: 'HEADER' | 'BODY' | 'FOOTER' | 'BUTTONS';
  format?: string;
  text?: string;
  buttons?: ReadonlyArray<{ type: string; text: string; url?: string }>;
}

export interface TemplateV2Definition {
  /** The live template this one replaces once approved. */
  v1: string;
  name: string;
  language: 'en_US';
  category: 'UTILITY' | 'MARKETING';
  components: readonly TemplateV2Component[];
}

import { buildMerchantLink } from '@/lib/url';

const FOOTER = (text: string): TemplateV2Component => ({ type: 'FOOTER', text });
const BODY = (text: string): TemplateV2Component => ({ type: 'BODY', text });
const QUICK = (...texts: string[]): TemplateV2Component => ({ type: 'BUTTONS', buttons: texts.map(text => ({ type: 'QUICK_REPLY', text })) });

export const TEMPLATE_V2_DEFINITIONS: readonly TemplateV2Definition[] = [
  {
    v1: 'business_update', name: 'business_update_v2', language: 'en_US', category: 'MARKETING',
    components: [
      BODY('👋 Hello! Here is an update from *{{1}}*:\n\n📢 {{2}}\n\n🙏 Thank you for being a valued customer.\n💬 Reply to this message if you have any questions.'),
      FOOTER('Powered by Waaiio'),
    ],
  },
  {
    v1: 'business_event', name: 'business_event_v2', language: 'en_US', category: 'MARKETING',
    components: [
      BODY('👋 Hello! Here is an upcoming event from *{{1}}*:\n\n📅 {{2}}\n\n🎉 We hope to see you there.\n💬 Reply to this message for more details or to RSVP.'),
      FOOTER('Powered by Waaiio'),
    ],
  },
  {
    v1: 'business_reminder', name: 'business_reminder_v2', language: 'en_US', category: 'MARKETING',
    components: [
      BODY('👋 Hello! Here is a reminder from *{{1}}*:\n\n⏰ {{2}}\n\n🤝 We look forward to seeing you.\n💬 Reply to this message if you need assistance.'),
      FOOTER('Powered by Waaiio'),
    ],
  },
  {
    v1: 'business_promotion', name: 'business_promotion_v2', language: 'en_US', category: 'MARKETING',
    components: [
      BODY("👋 Hi there! *{{1}}* has a special message for you:\n\n🎁 {{2}}\n\n⏳ Don't miss out — reply to this message to learn more or take action today!"),
      FOOTER('Powered by Waaiio'),
    ],
  },
  {
    v1: 'order_status_update', name: 'order_status_update_v2', language: 'en_US', category: 'UTILITY',
    components: [
      { type: 'HEADER', format: 'TEXT', text: 'Order Update' },
      BODY('👋 Hi {{1}}, here is an update on your order at {{2}}.\n\n📦 Your order status has been updated to: *{{3}}*\n🔑 Order reference: {{4}}\n💰 Order total: {{5}}\n\n🙏 Thank you for your business!\n💬 If you have any questions, please reply to this message.'),
      FOOTER('Powered by Waaiio'),
    ],
  },
  {
    v1: 'document_signature_request', name: 'document_signature_request_v2', language: 'en_US', category: 'UTILITY',
    components: [
      { type: 'HEADER', format: 'TEXT', text: 'Document Signing Request' },
      BODY('👋 Hi {{1}}, {{2}} has sent you a document to review and sign.\n\n📄 Document: {{3}}\n\n✍️ Please tap the button below to review and sign.'),
      FOOTER('Powered by Waaiio'),
      { type: 'BUTTONS', buttons: [{ type: 'URL', text: 'Review & Sign', url: 'https://waaiio.com/sign/{{1}}' }] },
    ],
  },
  {
    v1: 'feedback_request', name: 'feedback_request_v2', language: 'en_US', category: 'MARKETING',
    components: [
      { type: 'HEADER', format: 'TEXT', text: 'How was your experience?' },
      BODY("👋 Hi {{1}}, thank you for visiting {{2}}! ⭐ We'd love to hear your feedback.\n\n👇 Tap below to leave a quick review — it only takes a moment."),
      FOOTER('Powered by Waaiio'),
      { type: 'BUTTONS', buttons: [{ type: 'URL', text: 'Leave Review', url: 'https://waaiio.com/review/{{1}}' }] },
    ],
  },
  {
    v1: 'waaiio_event_invite', name: 'waaiio_event_invite_v2', language: 'en_US', category: 'MARKETING',
    components: [
      BODY('🎟️ You have been invited to an event. Here are the details:\n\n📅 {{1}}\n\n✅ Please confirm your attendance by tapping the link below.\n\n🔗 {{2}}\n\n🤝 We look forward to seeing you there.'),
      FOOTER('Powered by Waaiio'),
    ],
  },
  {
    v1: 'waaiio_party_invite_v1', name: 'waaiio_party_invite_v2', language: 'en_US', category: 'MARKETING',
    components: [
      BODY("🎉 You're invited to {{1}}.\n\n👇 Will you be there? Tap a button below to reply."),
      FOOTER('Powered by Waaiio'),
      QUICK("Yes, I'll be there", 'Maybe', "Can't make it"),
    ],
  },
  {
    v1: 'delivery_completed', name: 'delivery_completed_v2', language: 'en_US', category: 'UTILITY',
    components: [
      BODY('✅ Your order {{1}} from {{2}} has been delivered.\n\n🙏 Thank you!'),
      FOOTER('Powered by Waaiio.com'),
    ],
  },
  {
    v1: 'delivery_on_the_way', name: 'delivery_on_the_way_v2', language: 'en_US', category: 'UTILITY',
    components: [
      BODY('🛵 Your order {{1}} from {{2}} is on the way with {{3}}.\n\n🔑 Your delivery code is {{4}}.\n⚠️ Give it to the rider only when you have your order.'),
      QUICK('Track'),
    ],
  },
  {
    v1: 'delivery_status_track_v1', name: 'delivery_status_track_v2', language: 'en_US', category: 'UTILITY',
    components: [
      BODY('🛵 Order {{1}} from {{2}} is out for delivery.\n\n🧑 Your assigned rider is {{3}}.\n👇 Tap Track for your order status and handover instructions.'),
      QUICK('Track'),
    ],
  },
  {
    v1: 'rider_invite', name: 'rider_invite_v2', language: 'en_US', category: 'MARKETING',
    components: [
      BODY("👋 Hi {{1}}, *{{2}}* wants to send you delivery jobs on WhatsApp.\n\n🛵 You'll only get their jobs after you accept and go on duty.\n👇 Tap *Accept* to join, or *No thanks*."),
      QUICK('Accept', 'No thanks', 'Stop all invites'),
    ],
  },
  {
    v1: 'promo_winner_status_v1', name: 'promo_winner_status_v2', language: 'en_US', category: 'MARKETING',
    components: [
      BODY('🎉 From {{1}}: You won {{3}} in the {{2}} promotion.\n\n🔑 Claim reference: {{4}}\n\nℹ️ Keep this reference for lookup and status checks. It does not replace any required pickup verification.'),
    ],
  },
  {
    v1: 'promo_fulfillment_status_v1', name: 'promo_fulfillment_status_v2', language: 'en_US', category: 'MARKETING',
    components: [
      BODY('📦 From {{1}} — here is an update for {{2}}:\n\n🎁 {{3}}\n🔑 Claim reference: {{4}}\n📍 Current status: {{5}}\n\n💬 Reply to this message if you need any help.'),
    ],
  },
  {
    v1: 'promo_pickup_verification_v2', name: 'promo_pickup_verification_v3', language: 'en_US', category: 'UTILITY',
    components: [
      BODY('🔐 {{1}} — Your {{2}} pickup verification code is {{3}}.\n\n⏳ It expires in {{4}} minutes.\n⚠️ Only share this code with the sponsoring business when collecting your prize.'),
    ],
  },
  {
    v1: 'titan_dva_account_ready_v1', name: 'titan_dva_account_ready_v2', language: 'en_US', category: 'UTILITY',
    components: [
      BODY('🏦 Your account number for {{1}} is ready.\n\n👉 Tap Open shop, then Send. Choose My Account, then My account number to see it.'),
      { type: 'BUTTONS', buttons: [{ type: 'URL', text: 'Open shop', url: buildMerchantLink('{{1}}') }] },
    ],
  },
];

export function getTemplateV2(v1Name: string): TemplateV2Definition | undefined {
  return TEMPLATE_V2_DEFINITIONS.find(d => d.v1 === v1Name);
}

/**
 * The template name to send on one WhatsApp account: the v2 name only when that account's
 * inventory shows the v2 template APPROVED in the same language; otherwise the v1 name,
 * so a pending, rejected, paused or missing v2 never stops a send.
 */
export function chooseTemplateVersion(
  v1Name: string,
  language: string,
  inventory: ReadonlyArray<{ name: string; language: string; status?: string | null }>,
): string {
  const v2 = getTemplateV2(v1Name);
  if (!v2 || v2.language !== language) return v1Name;
  const approved = inventory.some(t => t.name === v2.name && t.language === language && t.status === 'APPROVED');
  return approved ? v2.name : v1Name;
}
