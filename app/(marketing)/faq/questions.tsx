import Link from 'next/link';
import type { SiteIconName } from '@/components/marketing/SiteIcon';
import { TRIAL_DAYS } from '@/lib/constants';

export interface Question {
  q: string;
  /** Where to go in the dashboard, shown above the answer. */
  path?: string;
  /** Plain words, for search on the page and for Google. */
  a: string;
  /** The same words with a link in them, when there is one. */
  linked?: React.ReactNode;
}
export interface Topic { id: string; title: string; icon: SiteIconName; questions: Question[] }

const link = 'font-semibold text-[#5b21b6] underline underline-offset-2';

/** `ownNumberOpen` and `storeOpen` say what a shop can use today, so an answer never promises something that is still switched off. */
export function faqTopics({ ownNumberOpen, storeOpen }: { ownNumberOpen: boolean; storeOpen: boolean }): Topic[] {
  return [
    {
      id: 'getting-started', title: 'Getting started', icon: 'store', questions: [
        { q: 'What does Waaiio do?', a: 'It answers your customers on WhatsApp. They book, order, buy tickets or give in the chat and pay with a link. You see it all on one dashboard.' },
        { q: 'Which countries can use it?', a: 'Nigeria, the United States, the United Kingdom and Canada. Ghana is coming soon.' },
        { q: 'How do customers find my business?', a: 'Share your link, which looks like waaiio.com/m/YOURCODE, or print your QR code. People can also find you in the Waaiio directory.' },
        ...(storeOpen ? [
          { q: 'Do I get an online store too?', a: 'Yes, if you sell products. It has its own address, waaiio.shop/your-shop, and it’s included on every plan. You can turn it off and sell only on WhatsApp.' },
          { q: 'How do people buy from my online store?', a: 'They fill a cart, choose delivery or pickup and pay online. Before they pay, we send a code to their WhatsApp number to check it’s theirs. The order shows up on your dashboard, next to your WhatsApp orders.' },
        ] : []),
      ],
    },
    {
      id: 'payments-and-fees', title: 'Payments and fees', icon: 'card', questions: [
        { q: 'How do my customers pay?', a: 'In Nigeria they pay through Paystack. In the US, UK and Canada they pay through Stripe. Pro and Premium shops in Nigeria can also take transfers straight to their bank account.' },
        { q: 'When do I get my money?', a: 'Customers pay through Waaiio’s account, and we send you what you’re owed afterwards, once your balance reaches the minimum. We mark it paid with a transfer reference. In Nigeria you can connect your own Paystack account in Settings › Payments & Delivery instead, and Paystack pays you on its own schedule.' },
        {
          q: 'What does Waaiio charge?',
          a: 'A fee on payments, including tickets and donations, from the day you sign up. The rate depends on your plan. Transfers straight to your bank account have no Waaiio fee. You also pay your payment provider’s fee. See the pricing page for the rates.',
          linked: <>A fee on payments, including tickets and donations, from the day you sign up. The rate depends on your plan. Transfers straight to your bank account have no Waaiio fee. You also pay your payment provider’s fee. See the <Link className={link} href="/pricing">pricing page</Link> for the rates.</>,
        },
        { q: 'Is there a free trial?', a: `Yes. New businesses can try most Pro and Premium features for ${TRIAL_DAYS} days, and you don’t need a card. Extra languages, team logins and transfers straight to your bank account need a paid plan. Our fee on payments still applies during the trial.` },
        {
          q: 'Is there a limit on orders and bookings?',
          a: 'Yes, on Starter and Pro. Each has a monthly limit on orders, bookings and donations, and a limit on tickets for each event. If you go past one, the bot can stop taking new ones until you move up a plan or, for the monthly limits, a new month starts. On Waaiio’s shared number, every plan also has a monthly limit on customer chats. If you reach it, the bot stops helping customers until a new month starts or you move up a plan. See the pricing page.',
          linked: <>Yes, on Starter and Pro. Each has a monthly limit on orders, bookings and donations, and a limit on tickets for each event. If you go past one, the bot can stop taking new ones until you move up a plan or, for the monthly limits, a new month starts. On Waaiio’s shared number, every plan also has a monthly limit on customer chats. If you reach it, the bot stops helping customers until a new month starts or you move up a plan. See the <Link className={link} href="/pricing">pricing page</Link>.</>,
        },
      ],
    },
    {
      id: 'delivery', title: 'Delivery', icon: 'rider', questions: [
        { q: 'Can I send orders with my own riders?', a: 'Yes, on Pro, Premium and the free trial. Add each rider by name and WhatsApp number. When a paid order is ready, riders on duty get the job.' },
        { q: 'Can I set my own delivery prices?', a: 'Yes. Make a list of areas in Settings and give each one a price.' },
        { q: 'Will Waaiio provide riders?', a: 'Not yet. Shops arrange their own delivery today.' },
      ],
    },
    {
      id: 'whatsapp-and-languages', title: 'WhatsApp and languages', icon: 'whatsapp', questions: [
        {
          q: 'Can I use my own WhatsApp number?',
          a: ownNumberOpen
            ? 'Yes, on any plan. It has to be a number that has never been on WhatsApp. You also need a Facebook business account with a card on it, because Meta bills you for the messages. Waaiio adds no WhatsApp message fee. Your Waaiio plan and transaction fees still apply. You can also start on Waaiio’s shared number.'
            : 'Not yet. Your own number is coming soon. You can’t connect one yet, so there’s no need to buy a new SIM. For now, customers reach you on Waaiio’s shared number.',
        },
        { q: 'Which languages does the bot speak?', a: 'English on every plan. Pro can add two from Nigerian Pidgin, Yoruba, Igbo and Hausa. Premium has all of them.' },
        { q: 'Can customers send voice notes?', a: 'On Pro, Premium and the free trial, yes. Notes can be up to 60 seconds long. Pro has a monthly limit.' },
        { q: 'Can I answer customers myself?', a: 'Yes. When a customer asks for a person, the bot stops for them. Reply from Chat in your dashboard, then click End Session to hand back to the bot. WhatsApp gives you 24 hours from the customer’s last message to reply.' },
      ],
    },
    {
      id: 'bookings-and-orders', title: 'Bookings and orders', icon: 'calendar', questions: [
        { q: 'How does a customer cancel a booking?', a: 'They type “my bookings”, choose the booking and tap Cancel Booking, or Cancel Reservation for a stay.' },
        { q: 'Can customers change the time?', a: 'Yes, for most bookings. They type “reschedule” and pick a new time. Table reservations have to be cancelled and booked again.' },
        { q: 'Can I refund a customer?', a: 'You can start many refunds from your dashboard. If Paystack split the payment straight to your bank account, Waaiio can’t send the refund, so you refund the customer yourself.' },
      ],
    },
    {
      id: 'your-account', title: 'Your account', icon: 'user', questions: [
        { q: 'Can I stop paying for a plan?', a: 'Yes. In Settings, open Account and click Downgrade to Free. Your data stays and the paid features stop.' },
        {
          q: 'How do I delete my account?',
          a: 'In Settings, open Account, click Delete My Account and choose Delete immediately. It can’t be undone. Our Privacy Policy says what we keep.',
          linked: <>In Settings, open Account, click Delete My Account and choose Delete immediately. It can’t be undone. Our <Link className={link} href="/privacy">Privacy Policy</Link> says what we keep.</>,
        },
      ],
    },
  ];
}
