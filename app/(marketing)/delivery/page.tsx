import type { Metadata } from 'next';
import Link from 'next/link';
import { botWords, Event, Message, Thread } from '@/components/marketing/ChatSample';
import FaqItem from '@/components/marketing/FaqItem';
import TryWaaiio from '@/components/marketing/TryWaaiio';
import look from '@/components/marketing/site.module.css';
import { CUSTOMER_WA, RIDER_WA } from '@/lib/rider-dispatch/whatsapp-copy';
import styles from './delivery.module.css';

const baseUrl = process.env.NEXT_PUBLIC_APP_URL || 'https://www.waaiio.com';
const description = 'Send paid orders to your own riders on WhatsApp. The first to accept gets the job, and your customer hears when it’s on the way.';

export const metadata: Metadata = {
  title: { absolute: 'Delivery | Waaiio' },
  description,
  openGraph: { title: 'Delivery | Waaiio', description, url: `${baseUrl}/delivery`, siteName: 'Waaiio', type: 'website' },
  alternates: { canonical: `${baseUrl}/delivery` },
};

const SHOP = 'Amaka’s Kitchen';
const ORDER = 'WA-OR-3629';
const CODE = '4071';

const STEPS = [
  ['You mark the order Ready', 'It has to be paid in full first. Your riders who are on duty and free all get the job at once.'],
  ['A rider accepts', 'They see the pickup area and drop-off area before they decide. The first to accept gets it.'],
  ['You check the code', 'The rider shows a pickup code. Enter it, hand over the package, and the customer hears it’s on the way.'],
  ['The customer confirms', 'They give the rider a 4-digit code once they have their order. That closes the delivery.'],
];

const CONTROL = [
  'Which areas you deliver to and what each one costs',
  'Who your riders are. You add them by name and WhatsApp number',
  'Package size and weight, so riders know what to bring',
  'Whether customers can also pick up',
];

const GOOD_TO_KNOW = [
  'Waaiio doesn’t check ID for your own riders. Add people you trust',
  'The rider who accepts sees the customer’s first name, phone number and address. That message stays in their WhatsApp',
  'You agree pay with your riders. Waaiio doesn’t pay them',
  'If nobody accepts, your dashboard says so. Send it again, choose a rider, or take it yourself',
  'Customers can ask where their order is and get a text update. There’s no live map',
];

const QUESTIONS = [
  // The Owner's words (2026-12-25), the same as on the FAQ page. No place, no date.
  ['Will Waaiio provide riders?', 'Not yet. Shops arrange their own delivery today.'],
  ['How do I set it up?', 'Open Delivery riders in your dashboard. Add each rider and turn on sending them your paid orders. Your rider accepts the invite on WhatsApp, and sends “On duty” when they start work.'],
  ['Do my riders need an app?', 'No. Jobs come to them on WhatsApp. There’s also a web page where they can see their jobs.'],
  ['Can I use this if I have only one rider?', 'Yes. One is enough, as long as they’re on duty when the order is ready.'],
  ['Can customers pay on delivery?', 'Orders sent to riders through Waaiio must be paid first.'],
];

export default function DeliveryPage() {
  return (
    <>
      <section className={`${look.night} ${look.opening} ${styles.top}`}>
        <div className={`${look.wrap} ${look.over} ${styles.columns}`}>
          <div>
            <h1 className={`${look.display} !text-[clamp(42px,5.2vw,74px)]`}>Send orders to your own riders on WhatsApp.</h1>
            <p className={look.lead}>Add the riders you already use. When a paid order is ready, they get the job in WhatsApp and your customer gets told it’s coming.</p>
            <div className={look.buttons}>
              <Link href="/get-started" className={look.button}>Start free</Link>
              <a href="#how" className={`${look.button} ${look.outline}`}>See each step</a>
            </div>
            <p className={look.small}>On Pro and Premium, and in your free trial.</p>
          </div>
          <Thread>
            <Event>Tunde, a rider for {SHOP}</Event>
            <Message time="8:40 PM" answers={[RIDER_WA.buttons.accept, RIDER_WA.buttons.cantTake]}>
              {botWords(RIDER_WA.offer({ shop: SHOP, pickupArea: 'Yaba', dropoffArea: 'Surulere', items: 3, ref: ORDER, ready: RIDER_WA.readyNow }))}
            </Message>
            <Message mine time="8:41 PM">{RIDER_WA.buttons.accept}</Message>
          </Thread>
        </div>
      </section>

      <div className={`${look.day} bg-white text-[17px] leading-[1.6] text-site-ink`}>
        <section id="how" className={`${look.wrap} ${styles.section}`}>
          <h2 className={look.title}>How a delivery works</h2>
          <ol className={styles.steps}>
            {STEPS.map(([title, words]) => <li key={title}><h3>{title}</h3><p>{words}</p></li>)}
          </ol>
        </section>

        <section className={styles.sides}>
          <div className={look.wrap}>
            <h2 className={look.title}>See it from both sides</h2>
            <p className={look.lead}>What your rider and your customer read on WhatsApp. The people are made up.</p>
            <div className={styles.phones}>
              <Thread>
                <Event>Tunde, your rider</Event>
                <Message time="8:52 PM" answers={[RIDER_WA.buttons.delivered]}>{botWords(RIDER_WA.pickedUp(ORDER))}</Message>
                <Message mine time="9:10 PM">{RIDER_WA.buttons.delivered}</Message>
                <Message time="9:10 PM">{botWords(RIDER_WA.askCode(ORDER))}</Message>
                <Message mine time="9:11 PM">{CODE}</Message>
                <Message time="9:11 PM">{botWords(RIDER_WA.delivered(ORDER))}</Message>
              </Thread>
              <Thread>
                <Event>Dami, your customer</Event>
                <Message time="8:52 PM" answers={[CUSTOMER_WA.buttons.track, CUSTOMER_WA.buttons.allGood]}>{botWords(CUSTOMER_WA.onTheWay(ORDER, SHOP, 'Tunde', CODE))}</Message>
                <Message mine time="9:00 PM">{CUSTOMER_WA.buttons.track}</Message>
                <Message time="9:00 PM">{botWords(CUSTOMER_WA.trackPickedUp(ORDER, 8))}</Message>
                <Message time="9:11 PM">{botWords(CUSTOMER_WA.delivered(ORDER, SHOP))}</Message>
              </Thread>
            </div>
          </div>
        </section>

        <section className={`${look.wrap} ${styles.section} ${styles.lists}`}>
          <div>
            <h2 className={look.title}>What you control</h2>
            <ul className={styles.ticks}>{CONTROL.map((x) => <li key={x}>{x}</li>)}</ul>
          </div>
          <div>
            <h2 className={look.title}>Good to know</h2>
            <ul className={`${styles.ticks} ${styles.plain}`}>{GOOD_TO_KNOW.map((x) => <li key={x}>{x}</li>)}</ul>
          </div>
        </section>

        <section className={styles.questions}>
          <div className={look.wrap}>
            <div className="mx-auto max-w-[820px]">
              <h2 className={`${look.title} mb-5`}>Delivery questions</h2>
              {QUESTIONS.map(([q, a], i) => <FaqItem key={q} q={q} open={i === 0}>{a}</FaqItem>)}
              <p><Link className={look.more} href="/faq">Read all the questions</Link></p>
            </div>
          </div>
        </section>
      </div>

      <TryWaaiio />
    </>
  );
}
