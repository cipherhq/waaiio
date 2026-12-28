import Link from 'next/link';
import type { Topic } from '../faq/questions';
import { TRIAL_DAYS } from '@/lib/constants';
import { MESSAGING_CREDIT_CHARGES, META_BILLS_YOU, ownNumberHelp } from '@/lib/own-number-words';
import { CUSTOMER_FEE_HELP_ANSWER, CUSTOMER_FEE_HELP_QUESTION, CUSTOMER_FEE_HIDDEN_FEES_ADDITION } from '@/lib/payments/customerFeePublicWords';

const link = 'font-semibold text-[#5b21b6] underline underline-offset-2';

/** The Help answers (agreed by the Owner 2026-12-25). `ownNumberOpen` and `storeOpen` say what a shop can use today, as on the FAQ page. `customerFeeWords` adds the payment fee words (fee pass-on F40) once they are live. */
export const helpTopics = ({ ownNumberOpen, storeOpen, customerFeeWords = false }: { ownNumberOpen: boolean; storeOpen: boolean; customerFeeWords?: boolean }): Topic[] => [
  {
    id: 'getting-started', title: 'Getting started', icon: 'store', questions: [
      { q: 'How do I get started?', a: `Go to waaiio.com/get-started, choose your industry and add your business details. Your bot is ready when you finish. New businesses also get ${TRIAL_DAYS} days of most Pro and Premium features.` },
      { q: 'What do I need to sign up?', a: 'An email address and a phone number. You don’t need a website or an app of your own.' },
      { q: 'How do I add my services?', path: 'Services', a: 'Click Add Service. Type the name, such as Haircut, set the price and how long it takes, then save. Customers can choose it straight away. If you take appointments, open Appointments and click Add Appointment.' },
      { q: 'How do I set my opening hours?', path: 'Settings › Business › Operating Hours', a: 'Choose your open days and times, then click Save Hours. The bot offers times inside those hours, unless a service has its own hours.' },
      { q: 'How do customers find my business?', path: 'QR Code & Link', a: 'Choose what you want customers to do, such as order, pay, buy a ticket or give. Copy the link or download the QR code and share it. Customers open it and tap Send in WhatsApp to start. Links you’ve already shared keep working.' },
      { q: 'How do I add features?', path: 'Add Features', a: 'See what each feature does, choose the ones you need and click Save Changes. On a phone, open the menu first to move between pages.' },
      ...(storeOpen ? [
        { q: 'Can I turn off my online store?', path: 'Settings › Features › Ordering', a: 'Yes. Turn off Web storefront and click Save Ordering Settings. Your store link will then send customers to WhatsApp. You can turn it back on at any time.' },
      ] : []),
      { q: 'Can I try Waaiio before I pay?', a: `Yes. New businesses get most Pro and Premium features for ${TRIAL_DAYS} days, and you don’t need a card. Our fee on payments applies from the day you sign up, including during the trial. After that, choose a paid plan or carry on with Starter.` },
    ],
  },
  {
    id: 'bookings-and-appointments', title: 'Bookings and appointments', icon: 'calendar', questions: [
      { q: 'How do bookings work?', a: 'A customer opens your link and messages you. The bot shows your services, and they pick one, then a date and a time. If you take payment first, the booking is confirmed once they pay. If you approve appointments yourself, it waits for you. Otherwise it’s confirmed straight away. You see it on your dashboard.' },
      { q: 'How do I put services into groups?', path: 'Services', a: 'Add or edit a service, then choose a category or type a new one, such as Hair or Facials. Save each service. With more than one group, customers choose the group first. Services without one appear under Other services. Appointments can’t be grouped yet.' },
      { q: 'How do customers find a service in a long list?', a: 'They tap More Options or Previous, or type the name. Inside a group, Back to categories shows the others. If a price varies, they see the starting price.' },
      { q: 'Can customers change the time of a booking?', a: 'Yes, for most bookings. They type “reschedule” or “my bookings”, choose the booking and pick a new time. Table reservations and stays can’t be moved, so they cancel and book again.' },
      { q: 'How does a customer cancel?', a: 'They type “my bookings”, choose the booking and tap Cancel Booking, or Cancel Reservation for a stay. You can also cancel it from your dashboard, and we try to tell the customer on WhatsApp.' },
      { q: 'Does the bot send reminders?', path: 'Settings › Business › WhatsApp & Booking', a: 'Yes. Two reminders are planned before each appointment, and you can change when they go out. For places to stay, the reminder is planned before check-in. Whether it arrives depends on the customer’s contact details and WhatsApp’s rules.' },
      { q: 'What if someone books outside my working hours?', a: 'The bot still answers. It offers times inside your opening hours, or the service’s own hours if it has them. Someone can message at 2 am and book for the next morning.' },
      { q: 'Can I block off times when I’m away?', a: 'For places to stay, open Properties and block the dates. For other bookings, change your opening hours in Settings. You can’t block a single time yet.' },
    ],
  },
  {
    id: 'payments-and-payouts', title: 'Payments and payouts', icon: 'card', questions: [
      {
        q: 'How much does Waaiio cost?',
        a: 'Starter has no monthly fee. Pro and Premium have a monthly price. On every plan you also pay our fee on each payment and your payment provider’s fee. Some business types and custom agreements have a different rate. Transfers straight to your bank account have no Waaiio fee. See Pricing for the prices and rates.',
        linked: <>Starter has no monthly fee. Pro and Premium have a monthly price. On every plan you also pay our fee on each payment and your payment provider’s fee. Some business types and custom agreements have a different rate. Transfers straight to your bank account have no Waaiio fee. <Link className={link} href="/pricing">See Pricing</Link> for the prices and rates.</>,
      },
      { q: 'How do I get paid?', path: 'Payouts', a: 'Customers pay through Waaiio’s account, and we send you what you’re owed afterwards, once your balance reaches the minimum. In Nigeria you can connect your own Paystack account in Settings › Payments & Delivery instead, and Paystack pays you on its own schedule.' },
      { q: 'How long does my money take?', path: 'Payouts', a: 'If Waaiio collects for you, Payouts shows your balance and where each payout is. We mark it paid after the transfer has been sent. If your own Paystack account is connected, it depends on Paystack’s schedule and your bank.' },
      { q: 'How can my customers pay?', a: 'In Nigeria, by card or bank transfer through Paystack. In the US, UK and Canada, by card, and by some phone wallets. If you take transfers straight to your bank account, the customer follows the steps in the chat and waits for you to confirm. Ghana is coming soon.' },
      { q: 'How do customers buy from my online store?', a: 'They open your store link, fill a cart and go to checkout. They add their contact and delivery details, type the code we send to their WhatsApp number, and choose how to pay. They can also tap Order on WhatsApp and order in the chat.' },
      { q: 'Are there any hidden fees?', a: `No. You pay for your plan, our fee on each payment and your payment provider’s fee. ${MESSAGING_CREDIT_CHARGES}${ownNumberOpen ? ` ${META_BILLS_YOU}` : ''}${customerFeeWords ? ` ${CUSTOMER_FEE_HIDDEN_FEES_ADDITION}` : ''}` },
      ...(customerFeeWords ? [{ q: CUSTOMER_FEE_HELP_QUESTION, a: CUSTOMER_FEE_HELP_ANSWER }] : []),
      { q: 'Can customers skip the promo code?', a: 'Yes. They tap No when the bot asks if they have a code. If they already tapped Yes, they tap Continue without, or Back. Their order or booking is kept.' },
      { q: 'Can I collect tithes, offerings or donations?', a: 'Yes. Churches, mosques, charities and other groups can take tithes, offerings, zakat, sadaqah and donations. People pay with a link in the chat and get a receipt.' },
    ],
  },
  {
    id: 'the-whatsapp-bot', title: 'The WhatsApp bot', icon: 'whatsapp', questions: [
      { q: 'How does the bot work?', a: 'When someone messages your shop, the bot works out what they want and replies. It can show your services, take bookings and orders, send payment links and answer questions. Pro and Premium also use AI to understand more kinds of messages.' },
      { q: 'Can I change what the bot says?', path: 'WhatsApp Setup', a: 'You can change your bot’s name and its greeting.' },
      { q: 'How do I change the order of the menu?', path: 'WhatsApp Setup › Bot Menu Order', a: 'Drag the items or use the move buttons. You can rename the standard options here too. The order saves as you go. To rename a custom flow, open it in Custom flows and publish the change.' },
      { q: 'How do customers choose a size or colour?', a: 'They pick a product, then its size, colour or other option. The bot asks how many they want and shows the price. They can add more or check out.' },
      { q: 'How do customers move around a custom flow?', a: 'They choose it from your menu. Main menu takes them back to your shop. Back or Start over begins the flow again, and Cancel closes it.' },
      { q: 'How do I get alerts on WhatsApp?', path: 'Settings › Features › Notifications', a: 'If alerts are available for your business, enter your own WhatsApp number with its country code. Check the price, agree to it and choose Turn on WhatsApp alerts. Then open the confirmation link, or scan the code, and tap Send. You can invite team members too, and each one has to confirm. Every alert is paid for from your messaging balance. Reply STOP to end them. Email alerts stay free.' },
      { q: 'Which languages does the bot speak?', a: 'English on every plan. Pro can add two from Nigerian Pidgin, Yoruba, Igbo and Hausa. Premium has all of them.' },
      { q: 'What if the bot doesn’t understand?', a: 'It shows a menu the customer can tap. If they need a person, you can reply from Chat in your dashboard.' },
      { q: 'Can I chat with customers myself?', path: 'Chat', a: 'Yes. Choose a conversation and reply. When a customer asks to talk to someone, the bot pauses for them. Click End Session when you’re done and the bot takes over again.' },
      { q: 'What can customers type?', a: 'Normal messages such as “I want to book” work. They can also type “menu”, “my bookings”, “my orders”, “reschedule”, “receipt” or “help”. “Cancel” stops what they’re doing and goes back to the menu.' },
    ],
  },
  {
    id: 'your-own-whatsapp-number', title: 'Your own WhatsApp number', icon: 'phone',
    questions: ownNumberHelp(ownNumberOpen).map(({ question, answer }) => ({ q: question, a: answer })),
  },
  {
    id: 'your-account', title: 'Your account', icon: 'user', questions: [
      { q: 'How do I upgrade my plan?', path: 'Settings › Account', a: 'Click Upgrade to Pro or Upgrade to Premium and pay. Your new features open once the payment goes through.' },
      { q: 'Can I downgrade or cancel anytime?', a: 'Yes. In Settings, open Account and click Downgrade to Free. Your data stays and the paid features stop.' },
      {
        q: 'Is my data safe?',
        a: 'We protect your information and do not sell your personal data. We share data with the service providers described in our Privacy Policy to deliver and operate Waaiio, including payments and messaging. Read the full Privacy Policy for details about processing, safeguards and your rights.',
        linked: <>We protect your information and do not sell your personal data. We share data with the service providers described in our <Link className={link} href="/privacy">Privacy Policy</Link> to deliver and operate Waaiio, including payments and messaging. Read the full Privacy Policy for details about processing, safeguards and your rights.</>,
      },
      {
        q: 'How do I delete my account?',
        a: 'In Settings, open Account, click Delete My Account and choose Delete immediately. It can’t be undone. Our Privacy Policy says what we keep.',
        linked: <>In Settings, open Account, click Delete My Account and choose Delete immediately. It can’t be undone. Our <Link className={link} href="/privacy">Privacy Policy</Link> says what we keep.</>,
      },
    ],
  },
];
