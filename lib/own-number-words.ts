/**
 * Own-number help answers, shared by the public and the dashboard help pages. Browser-safe: no imports.
 * Owner-approved wording (S4, 2026-12-01). `open` = the switch is on for everyone.
 */
export interface OwnNumberHelp { question: string; answer: string }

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

/** Staff sending to a customer who has not written to the shop's own number yet. */
export const NOT_MESSAGED_YET_CODE = 'customer_not_on_new_number';
export const NOT_MESSAGED_YET = "This customer hasn't messaged your new number yet.";
export const SEND_FAILED = "We couldn't send the message. Please try again.";

/** What staff see when /api/chat/send did not send. */
export function sendFailureText(body: { code?: string } | null): string {
  return body?.code === NOT_MESSAGED_YET_CODE ? NOT_MESSAGED_YET : SEND_FAILED;
}
