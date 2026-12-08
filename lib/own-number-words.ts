/**
 * Own-number help answers, shared by the public and the dashboard help pages. Browser-safe: no imports.
 * Owner-approved wording (S4, 2026-12-01). `open` = the switch is on for everyone.
 */
export interface OwnNumberHelp { question: string; answer: string }

/** "Any hidden fees?" on Pricing and Help: shown in both states (Owner Q4 A and OQ2, interpretation I2). */
export const MESSAGING_CREDIT_CHARGES = "SMS, optional WhatsApp alerts, and marketing messages sent from Waaiio's number, are charged from your messaging credit.";

/** Pricing answers, only while open. */
export const META_BILLS_YOU = 'On your own WhatsApp number, Meta bills you for WhatsApp messages.';

export function ownNumberHelp(open: boolean): OwnNumberHelp[] {
  if (!open) {
    return [{
      question: 'Can I connect my own WhatsApp number?',
      answer: "You can't connect one yet. It's coming soon, so there's no need to buy a new SIM. For now, customers reach you on Waaiio's shared number with your shop link or shop code.",
    }];
  }
  return [
    {
      question: 'How do I connect my own WhatsApp number?',
      answer: 'Any plan. The shop owner does this. Get a new SIM with a number that has never had WhatsApp. You also need a Facebook business account, a card on your Meta account, and a display name that matches your business name. In your dashboard, open WhatsApp Setup, choose your own number, confirm your email with the code we send, then tap "Connect with Facebook" and follow Meta\'s steps. Connect at a quiet time. You can\'t use the WhatsApp app on this number. Your Waaiio link stays the same.',
    },
    {
      question: 'Who pays for WhatsApp messages on my own number?',
      answer: 'You do, through Meta, with the card on your Meta account. Waaiio adds no WhatsApp message fee. Your Waaiio plan and transaction fees still apply. SMS, and WhatsApp alerts Waaiio sends you, are charged as before.',
    },
    {
      question: 'What happens to my customers when I connect?',
      answer: 'Your Waaiio link now opens your own number. Chats already going on the shared number can finish for up to 24 hours. Customers you are chatting with may miss your replies until they message your new number. Anyone else who looks for you on the shared number gets your link, at most once a day.',
    },
    {
      question: 'Can I change or stop using my own number?',
      answer: "Yes. Open WhatsApp Setup. We email you a code to confirm it. If you stop, your shop goes back to Waaiio's shared number and your link stays the same. If there is no shared number for your country, your number keeps working; contact Waaiio support. Receipts for payments already started are still sent for 30 days. Your number stays on your Meta account. If you can't get the code, contact Waaiio support.",
    },
    {
      question: 'What if Meta blocks my number?',
      answer: "We email you, and your Waaiio link tells customers to try again later. Your shop isn't moved to the shared number automatically. Open WhatsApp Setup and choose Reconnect, or contact Waaiio support. Please share your Waaiio link, not the number itself.",
    },
  ];
}

/**
 * Legal rows, open state only (S4 part D, interpretation I10). Owner approved G1, G4, G5 and G6 exactly as
 * written (OQ1, 2026-12-07). G2 and the lawyer rows (e) are not here.
 */
export const OWN_NUMBER_LEGAL = {
  /** Privacy 1.1, what we collect from businesses. */
  G1: 'If you connect your own WhatsApp number: the number and display name, your Meta account and number references, the access key Meta gives us (stored encrypted), and the email you confirm for number notices.',
  /** Privacy 5, how long we keep data. */
  G4: 'After you stop using a number, we keep access for up to 30 days so receipts already started can be sent, and keep a record of the number so no one else can connect it for 30 days. We may keep connection and security records longer.',
  /** Data deletion, what happens to your data. */
  G5: "If your shop has its own WhatsApp number, deleting your account counts as leaving that number. It stays on your Meta account. Another shop can't use it on Waaiio for 30 days.",
  /** Terms 5, payment terms: heading, then the text. */
  G6_HEADING: 'Your own WhatsApp number',
  G6: 'You connect it with your own Meta account and payment method. Meta bills you for WhatsApp messages. Waaiio charges no WhatsApp message fee for messages sent on it. Plan, transaction, SMS and other Waaiio charges still apply.',
} as const;

/** Staff sending to a customer: why the send was refused (Q7, interpretation I3). */
export const NOT_MESSAGED_YET_CODE = 'customer_not_on_new_number';
export const NOT_MESSAGED_YET = "This customer hasn't messaged your new number yet.";
export const WINDOW_CLOSED_CODE = 'reply_window_closed';
export const WINDOW_CLOSED = "WhatsApp only lets you reply within 24 hours of the customer's last message. Ask them to message you again.";
export const SEND_FAILED = "We couldn't send the message. Please try again.";
/** M598 fair-use (Q14, Owner-approved words): over the free replies, no credit and grace used. Same code as REPLY_LIMIT_NO_CREDIT. */
export const REPLY_LIMIT_CODE = 'reply_limit_no_credit';
export const REPLY_LIMIT_TOP_UP = 'Top up to keep replying';

/** What staff see when /api/chat/send did not send. Customers, Guests and Chat. */
export function sendFailureText(body: { code?: string } | null): string {
  if (body?.code === NOT_MESSAGED_YET_CODE) return NOT_MESSAGED_YET;
  if (body?.code === WINDOW_CLOSED_CODE) return WINDOW_CLOSED;
  if (body?.code === REPLY_LIMIT_CODE) return REPLY_LIMIT_TOP_UP;
  return SEND_FAILED;
}

/** Billing and WhatsApp usage, own-number shops only (S4 part C; Owner-approved rows C37, C34, C36). */
export const OWN_NUMBER_USAGE = {
  /** C37: with the counts; the limit, the bar and the "approaching" line are hidden. */
  noConversationLimit: 'No monthly conversation limit on your own number.',
  /** C34: the messaging-credit box heading and line. */
  creditTitle: 'Messaging credit',
  creditLine: "Used for SMS and for messages sent from Waaiio's number. Meta bills you for messages on your own number.",
  /** C36: added to the "credit exhausted" and "low credit" notices. */
  repliesNotAffected: "Replies on your own number aren't affected.",
} as const;
