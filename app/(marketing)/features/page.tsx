import type { Metadata } from 'next';
import SiteIcon, { type SiteIconName } from '@/components/marketing/SiteIcon';
import TryWaaiio from '@/components/marketing/TryWaaiio';
import look from '@/components/marketing/site.module.css';
import { TRIAL_DAYS } from '@/lib/constants';
import { shopDomainConfig } from '@/lib/shop/shop-domain-routing.mjs';
import { CAPABILITY_TIER_REQUIREMENTS as PLAN, PLAN_LABELS, type SubscriptionTier } from '@/shared/capabilities';
import styles from './features.module.css';

export const revalidate = 3600;

export const metadata: Metadata = {
  alternates: { canonical: '/features' },
  title: { absolute: 'Features | Waaiio' },
  description: 'What your business can do on WhatsApp: bookings, selling, getting paid, keeping customers and running the shop.',
};

type Row = [icon: SiteIconName, title: string, words: string, plan: SubscriptionTier];
type Group = { id: string; title: string; rows: Row[] };

/** The footer links to these ids. A plan written by hand is for something that isn't in the PLAN list. */
const groups = (storeOpen: boolean): Group[] => [
  {
    id: 'scheduling', title: 'Bookings', rows: [
      ['calendar', 'Appointments', 'Customers choose a service, a day and an open time. You can ask for a deposit.', PLAN.appointment],
      ['plate', 'Tables and sections', 'Reserve a table, booth or VIP area by date, time and party size.', PLAN.table_reservation],
      ['bed', 'Hotels, shortlets and car rentals', 'Guests look at photos, check dates and book in the chat.', PLAN.reservation],
      ['users', 'Classes', 'People book a place until the class is full.', PLAN.class_booking],
      ['bell', 'Reminders', 'We message customers before a visit.', PLAN.reminders],
      ['user', 'Staff', 'Give bookings to a named person and see the calendar for each one.', PLAN.staff],
      ['clock', 'Queue and waitlist', 'Walk-ins see their place in line. When a slot opens, the waitlist hears about it.', PLAN.queue],
    ],
  },
  {
    id: 'selling', title: 'Selling', rows: [
      ...(storeOpen ? [
        ['store', 'Online store', 'Your products get their own web address, waaiio.shop/your-shop, with a cart and online payment. You can switch it off and keep selling on WhatsApp.', PLAN.ordering] satisfies Row,
      ] : []),
      ['cart', 'Orders on WhatsApp', 'Customers browse and choose in the chat, then pay with a link.', PLAN.ordering],
      ['rider', 'Your own riders', 'Send paid orders to your riders on WhatsApp.', PLAN.delivery],
      ['tag', 'Price quotes', 'Reply to a price question. If the customer accepts, the order goes ahead.', PLAN.estimates],
      ['ticket', 'Tickets', 'Each event has its own page. Scan tickets at the door with your phone.', PLAN.ticketing],
      ['mail', 'Party invitations', 'Send invitations, collect replies and plan the tables. Some invitations use your messaging credit.', 'free'],
    ],
  },
  {
    id: 'payments', title: 'Getting paid', rows: [
      ['card', 'Paystack and Stripe', 'Paystack in Nigeria. Stripe in the US, UK and Canada. Ghana is coming soon.', PLAN.payment],
      ['qr', 'Scan to pay', 'Print a QR code for your counter.', PLAN.payment],
      ['receipt', 'Invoices', 'Send one with a pay link, once or on repeat.', PLAN.invoice],
      ['loop', 'Subscriptions', 'Charge customers weekly or monthly.', PLAN.recurring],
      ['heart', 'Giving', 'Take offerings and donations, and see who gave.', PLAN.giving],
    ],
  },
  {
    id: 'engagement', title: 'Keeping customers', rows: [
      ['star', 'Loyalty points', 'Customers earn points and spend them on rewards.', PLAN.loyalty],
      ['horn', 'Broadcasts', 'Message customers who agreed to hear from you. Marketing messages use your messaging credit.', PLAN.broadcast],
      ['poll', 'Polls', 'Ask one question and watch the votes come in.', PLAN.poll],
      ['mic', 'Voice notes', 'Customers can speak instead of typing.', 'growth'],
      ['globe', 'Five languages', 'Customers choose English, Pidgin, Yoruba, Igbo or Hausa. English is on every plan. Pro adds two more, and Premium has all five.', 'growth'],
    ],
  },
  {
    id: 'running', title: 'Running the shop', rows: [
      ['phone', 'Ace, your setup assistant', 'Upload a photo of your menu and Ace drafts your shop for you to check.', 'free'],
      ['whatsapp', 'Live chat', 'Take over whenever a customer wants a person.', PLAN.chat],
      ['key', 'Team logins', 'Give each person their own login and choose what they can see.', 'growth'],
      ['pen', 'Contracts', 'Send a contract and get it signed on a phone.', PLAN.whatsapp_sign],
      ['flow', 'Custom flows', 'Build your own chat menu for a schedule or a list.', PLAN.custom_flow],
    ],
  },
];

export default function FeaturesPage() {
  return (
    <>
      <section className={`${look.night} ${look.opening} ${styles.top}`}>
        <div className={`${look.wrap} ${look.over}`}>
          <h1 className={`${look.display} max-w-[13ch]`}>What your business can do on WhatsApp</h1>
          <p className={`${look.lead} !max-w-[40ch]`}>Features marked Pro or Premium need that plan. Most are in the {TRIAL_DAYS}-day free trial too. The rest come with every plan.</p>
        </div>
      </section>

      <div className={`${look.day} bg-white pb-12 pt-5 text-[17px] leading-[1.6] text-site-ink`}>
        <div className={look.wrap}>
          {groups(shopDomainConfig() !== null).map(({ id, title, rows }) => (
            <section key={id} id={id} className={styles.group}>
              <h2 className={look.title}>{title}</h2>
              <ul className={styles.rows}>
                {rows.map(([icon, name, words, plan]) => (
                  <li key={name}>
                    <span className={styles.icon}><SiteIcon name={icon} /></span>
                    <div>
                      <h3>{name}{plan !== 'free' && <> <span className={`${styles.plan} ${plan === 'business' ? styles.premium : ''}`}>{PLAN_LABELS[plan]}</span></>}</h3>
                      <p>{words}</p>
                    </div>
                  </li>
                ))}
              </ul>
            </section>
          ))}
        </div>
      </div>

      <TryWaaiio />
    </>
  );
}
