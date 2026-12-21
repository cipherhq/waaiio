import { PROMO_TEMPLATE_CONTRACTS } from '@/lib/promotions/template-contracts';

const SIGN_TEMPLATE_NAME = process.env.WHATSAPP_CONTRACT_TEMPLATE || 'document_signature_request';

export interface TemplateDef {
  name: string;
  category: 'UTILITY' | 'MARKETING' | 'AUTHENTICATION';
  language: string;
  components: Array<{
    type: 'HEADER' | 'BODY' | 'FOOTER' | 'BUTTONS';
    format?: string;
    text?: string;
    buttons?: Array<{ type: string; text: string; url?: string }>;
    example?: { body_text?: string[][] };
  }>;
}

// Maps capability → required Meta WhatsApp message templates.
// These are submitted to Meta for approval and used for proactive outreach
// (outside the 24h conversation window).
export const REQUIRED_TEMPLATES: Record<string, TemplateDef[]> = {
  whatsapp_sign: [
    {
      name: SIGN_TEMPLATE_NAME,
      category: 'UTILITY',
      language: 'en_US',
      components: [
        { type: 'HEADER', format: 'TEXT', text: 'Document Signing Request' },
        {
          type: 'BODY',
          text: 'Hi {{1}}, {{2}} has sent you a document to review and sign.\n\nDocument: {{3}}\n\nPlease tap the button below to review and sign.',
          example: { body_text: [['John', 'Acme Corp', 'Service Agreement']] },
        },
        { type: 'FOOTER', text: 'Powered by Waaiio' },
        {
          type: 'BUTTONS',
          buttons: [{ type: 'URL', text: 'Review & Sign', url: 'https://waaiio.com/sign/{{1}}' }],
        },
      ],
    },
  ],

  reminders: [
    {
      name: 'booking_reminder',
      category: 'UTILITY',
      language: 'en_US',
      components: [
        { type: 'HEADER', format: 'TEXT', text: 'Appointment Reminder' },
        {
          type: 'BODY',
          text: 'Hi {{1}}, this is a reminder for your upcoming appointment at {{2}}.\n\n📅 {{3}}\n🕐 {{4}}\n🔑 Ref: {{5}}\n\nSee you there!',
          example: { body_text: [['Sarah', 'Glow Spa', 'April 25, 2026', '2:00 PM', 'BK-1234']] },
        },
        { type: 'FOOTER', text: 'Powered by Waaiio' },
      ],
    },
  ],

  scheduling: [
    {
      name: 'booking_confirmation',
      category: 'UTILITY',
      language: 'en_US',
      components: [
        { type: 'HEADER', format: 'TEXT', text: 'Booking Confirmed' },
        {
          type: 'BODY',
          text: 'Hi {{1}}, your booking at {{2}} has been confirmed!\n\n📅 {{3}}\n🕐 {{4}}\n📦 {{5}}\n🔑 Ref: {{6}}\n\nThank you!',
          example: { body_text: [['James', 'Fresh Cuts', 'April 24, 2026', '10:00 AM', 'Haircut', 'BK-5678']] },
        },
        { type: 'FOOTER', text: 'Powered by Waaiio' },
      ],
    },
  ],

  ordering: [
    {
      name: 'order_status_update',
      category: 'UTILITY',
      language: 'en_US',
      components: [
        { type: 'HEADER', format: 'TEXT', text: 'Order Update' },
        {
          type: 'BODY',
          text: 'Hi {{1}}, here is an update on your order at {{2}}.\n\nYour order status has been updated to: *{{3}}*\n\nOrder reference: {{4}}\nOrder total: {{5}}\n\nThank you for your business! If you have any questions, please reply to this message.',
          example: { body_text: [['Amina', 'FoodHub', 'Ready for Pickup', 'ORD-9012', '₦5,500']] },
        },
        { type: 'FOOTER', text: 'Powered by Waaiio' },
      ],
    },
  ],

  invoice: [
    {
      name: 'invoice_payment_request',
      category: 'UTILITY',
      language: 'en_US',
      components: [
        { type: 'HEADER', format: 'TEXT', text: 'Invoice from {{1}}' },
        {
          type: 'BODY',
          text: 'Hi {{1}}, you have a new invoice from {{2}}.\n\n🧾 Invoice: {{3}}\n💰 Amount: {{4}}\n📅 Due: {{5}}\n\nTap below to pay now.',
          example: { body_text: [['David', 'ProConsult Ltd', 'INV-0045', '$250.00', 'April 30, 2026']] },
        },
        { type: 'FOOTER', text: 'Powered by Waaiio' },
        {
          type: 'BUTTONS',
          buttons: [{ type: 'URL', text: 'Pay Now', url: 'https://waaiio.com/invoice/{{1}}' }],
        },
      ],
    },
  ],

  feedback: [
    {
      name: 'feedback_request',
      category: 'MARKETING',
      language: 'en_US',
      components: [
        { type: 'HEADER', format: 'TEXT', text: 'How was your experience?' },
        {
          type: 'BODY',
          text: 'Hi {{1}}, thank you for visiting {{2}}! We\'d love to hear your feedback.\n\nTap below to leave a quick review — it only takes a moment.',
          example: { body_text: [['Kemi', 'Bella Nails']] },
        },
        { type: 'FOOTER', text: 'Powered by Waaiio' },
        {
          type: 'BUTTONS',
          buttons: [{ type: 'URL', text: 'Leave Review', url: 'https://waaiio.com/review/{{1}}' }],
        },
      ],
    },
  ],

  broadcast: [
    {
      name: 'business_update',
      category: 'UTILITY',
      language: 'en_US',
      components: [
        {
          type: 'BODY',
          text: 'Hello! Here is an update from *{{1}}*:\n\n{{2}}\n\nReply to this message if you have any questions.',
          example: { body_text: [['Citadel of Grace', 'We have updated our opening hours. We are now open Monday to Saturday, 9am to 7pm. Thank you for your continued support!']] },
        },
        { type: 'FOOTER', text: 'Powered by Waaiio' },
      ],
    },
    {
      name: 'business_reminder',
      category: 'UTILITY',
      language: 'en_US',
      components: [
        {
          type: 'BODY',
          text: 'Hello! Here is a reminder from *{{1}}*:\n\n{{2}}\n\nWe look forward to seeing you. Reply if you need any help.',
          example: { body_text: [['Citadel of Grace', 'Don\'t forget — our special Sunday service starts at 8am this week. See you there!']] },
        },
        { type: 'FOOTER', text: 'Powered by Waaiio' },
      ],
    },
    {
      name: 'business_event',
      category: 'UTILITY',
      language: 'en_US',
      components: [
        {
          type: 'BODY',
          text: 'Hello! Here is an upcoming event from *{{1}}*:\n\n{{2}}\n\nWe hope to see you there. Reply for more details or to RSVP.',
          example: { body_text: [['Citadel of Grace', 'Bible Study this Friday at 6pm in the Main Hall. All are welcome. Light refreshments will be served.']] },
        },
        { type: 'FOOTER', text: 'Powered by Waaiio' },
      ],
    },
    {
      name: 'business_promotion',
      category: 'MARKETING',
      language: 'en_US',
      components: [
        {
          type: 'BODY',
          text: 'Hi there! *{{1}}* has a special message for you:\n\n{{2}}\n\nDon\'t miss out — reply to learn more or take action today!',
          example: { body_text: [['Fresh Cuts Barbershop', '20% off all haircuts this weekend! Walk-ins welcome. Book now on WhatsApp.']] },
        },
        { type: 'FOOTER', text: 'Powered by Waaiio' },
      ],
    },
  ],

  // Promotions Secure Pickup: V1 was rejected by Meta; provision only the approved V2 contract.
  promo_verification: [
    PROMO_TEMPLATE_CONTRACTS.promo_pickup_verification_v2,
    PROMO_TEMPLATE_CONTRACTS.promo_winner_status_v1,
    PROMO_TEMPLATE_CONTRACTS.promo_fulfillment_status_v1,
  ],
};
