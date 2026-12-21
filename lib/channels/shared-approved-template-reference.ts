/** Read-only reference snapshot of the approved Waaiio shared catalog, verified Dec 20, 2026.
 * Platform-only authentication and merchant alerts are deliberately excluded.
 * No creation examples or credentials; never used to auto-provision or send.
 */
export const SHARED_APPROVED_TEMPLATE_REFERENCE = [
  {
    name: 'delivery_completed', language: 'en_US', category: 'UTILITY',
    components: [
      { type: 'BODY', text: "Your order {{1}} from {{2}} has been delivered. Thank you!" },
      { type: 'FOOTER', text: "Powered by Waaiio.com" },
    ],
  },
  {
    name: 'rider_invite', language: 'en_US', category: 'MARKETING',
    components: [
      { type: 'BODY', text: "Hi {{1}}, *{{2}}* wants to send you delivery jobs on WhatsApp. You'll only get their jobs after you accept and go on duty. Tap *Accept* to join, or *No thanks*." },
      { type: 'BUTTONS', buttons: [
        { type: 'QUICK_REPLY', text: "Accept" },
        { type: 'QUICK_REPLY', text: "No thanks" },
        { type: 'QUICK_REPLY', text: "Stop all invites" },
      ] },
    ],
  },
  {
    name: 'promo_fulfillment_status_v1', language: 'en_US', category: 'MARKETING',
    components: [
      { type: 'BODY', text: "From {{1}} — here is an update for {{2}}: {{3}}. Claim reference: {{4}}. Current status: {{5}}. Reply to this message if you need any help." },
    ],
  },
  {
    name: 'promo_winner_status_v1', language: 'en_US', category: 'MARKETING',
    components: [
      { type: 'BODY', text: "From {{1}}: You won {{3}} in the {{2}} promotion. Claim reference: {{4}}. Keep this reference for lookup and status checks. It does not replace any required pickup verification." },
    ],
  },
  {
    name: 'waaiio_party_invite_v1', language: 'en_US', category: 'MARKETING',
    components: [
      { type: 'BODY', text: "You're invited to {{1}}.\n\nWill you be there? Tap a button below to reply." },
      { type: 'FOOTER', text: "Powered by Waaiio" },
      { type: 'BUTTONS', buttons: [
        { type: 'QUICK_REPLY', text: "Yes, I'll be there" },
        { type: 'QUICK_REPLY', text: "Maybe" },
        { type: 'QUICK_REPLY', text: "Can't make it" },
      ] },
    ],
  },
  {
    name: 'waaiio_event_invite', language: 'en_US', category: 'MARKETING',
    components: [
      { type: 'BODY', text: "You have been invited to an event. Here are the details:\n\n{{1}}\n\nPlease confirm your attendance by tapping the link below.\n\n{{2}}\n\nWe look forward to seeing you there." },
      { type: 'FOOTER', text: "Powered by Waaiio" },
    ],
  },
  {
    name: 'business_promotion', language: 'en_US', category: 'MARKETING',
    components: [
      { type: 'BODY', text: "Hi there! *{{1}}* has a special message for you:\n\n{{2}}\n\nDon't miss out — reply to this message to learn more or take action today!" },
      { type: 'FOOTER', text: "Powered by Waaiio" },
    ],
  },
  {
    name: 'business_event', language: 'en_US', category: 'MARKETING',
    components: [
      { type: 'BODY', text: "Hello! Here is an upcoming event from *{{1}}*:\n\n{{2}}\n\nWe hope to see you there. Reply to this message for more details or to RSVP." },
      { type: 'FOOTER', text: "Powered by Waaiio" },
    ],
  },
  {
    name: 'business_reminder', language: 'en_US', category: 'MARKETING',
    components: [
      { type: 'BODY', text: "Hello! Here is a reminder from *{{1}}*:\n\n{{2}}\n\nWe look forward to seeing you. Reply to this message if you need assistance." },
      { type: 'FOOTER', text: "Powered by Waaiio" },
    ],
  },
  {
    name: 'business_update', language: 'en_US', category: 'MARKETING',
    components: [
      { type: 'BODY', text: "Hello! Here is an update from *{{1}}*:\n\n{{2}}\n\nThank you for being a valued customer. Reply to this message if you have any questions." },
      { type: 'FOOTER', text: "Powered by Waaiio" },
    ],
  },
  {
    name: 'feedback_request', language: 'en_US', category: 'MARKETING',
    components: [
      { type: 'HEADER', format: 'TEXT', text: "How was your experience?" },
      { type: 'BODY', text: "Hi {{1}}, thank you for visiting {{2}}! We'd love to hear your feedback.\n\nTap below to leave a quick review — it only takes a moment." },
      { type: 'FOOTER', text: "Powered by Waaiio" },
      { type: 'BUTTONS', buttons: [
        { type: 'URL', text: "Leave Review", url: "https://waaiio.com/review/{{1}}" },
      ] },
    ],
  },
  {
    name: 'invoice_payment_request', language: 'en_US', category: 'UTILITY',
    components: [
      { type: 'HEADER', format: 'TEXT', text: "Invoice from {{1}}" },
      { type: 'BODY', text: "Hi {{1}}, you have a new invoice from {{2}}.\n\n🧾 Invoice: {{3}}\n💰 Amount: {{4}}\n📅 Due: {{5}}\n\nTap below to pay now." },
      { type: 'FOOTER', text: "Powered by Waaiio" },
      { type: 'BUTTONS', buttons: [
        { type: 'URL', text: "Pay Now", url: "https://waaiio.com/invoice/{{1}}" },
      ] },
    ],
  },
  {
    name: 'order_status_update', language: 'en_US', category: 'UTILITY',
    components: [
      { type: 'HEADER', format: 'TEXT', text: "Order Update" },
      { type: 'BODY', text: "Hi {{1}}, here is an update on your order at {{2}}.\n\nYour order status has been updated to: *{{3}}*\n\nOrder reference: {{4}}\nOrder total: {{5}}\n\nThank you for your business! If you have any questions, please reply to this message." },
      { type: 'FOOTER', text: "Powered by Waaiio" },
    ],
  },
  {
    name: 'booking_confirmation', language: 'en_US', category: 'UTILITY',
    components: [
      { type: 'HEADER', format: 'TEXT', text: "Booking Confirmed" },
      { type: 'BODY', text: "Hi {{1}}, your booking at {{2}} has been confirmed!\n\n📅 {{3}}\n🕐 {{4}}\n📦 {{5}}\n🔑 Ref: {{6}}\n\nThank you!" },
      { type: 'FOOTER', text: "Powered by Waaiio" },
    ],
  },
  {
    name: 'booking_reminder', language: 'en_US', category: 'UTILITY',
    components: [
      { type: 'HEADER', format: 'TEXT', text: "Appointment Reminder" },
      { type: 'BODY', text: "Hi {{1}}, this is a reminder for your upcoming appointment at {{2}}.\n\n📅 {{3}}\n🕐 {{4}}\n🔑 Ref: {{5}}\n\nSee you there!" },
      { type: 'FOOTER', text: "Powered by Waaiio" },
    ],
  },
  {
    name: 'document_signature_request', language: 'en_US', category: 'UTILITY',
    components: [
      { type: 'HEADER', format: 'TEXT', text: "Document Signing Request" },
      { type: 'BODY', text: "Hi {{1}}, {{2}} has sent you a document to review and sign.\n\nDocument: {{3}}\n\nPlease tap the button below to review and sign." },
      { type: 'FOOTER', text: "Powered by Waaiio" },
      { type: 'BUTTONS', buttons: [
        { type: 'URL', text: "Review & Sign", url: "https://waaiio.com/sign/{{1}}" },
      ] },
    ],
  },
] as const;
