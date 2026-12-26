import type { Metadata } from 'next';
import Image from 'next/image';
import Link from 'next/link';
import dynamicImport from 'next/dynamic';
import { Event, Message, Thread } from '@/components/marketing/ChatSample';
import IconDrift from '@/components/marketing/IconDrift';
import TryWaaiio from '@/components/marketing/TryWaaiio';
import look from '@/components/marketing/site.module.css';
import HomeHero from './HomeHero';
import SampleOrders from './SampleOrders';
import SampleStore from './SampleStore';
import styles from './home.module.css';
import { shopDomainConfig } from '@/lib/shop/shop-domain-routing.mjs';
import { serializeJsonLd } from '@/lib/utils/json-ld';
import { ownNumberOpenToEveryone } from '@/lib/channels/own-number-open';
import { BRAND_NAME, WORDMARK_PATH, WORDMARK_WIDTH, WORDMARK_HEIGHT, WORDMARK_ALT } from '@/lib/brand';

// Says whether own numbers are open, so it is never cached (lib/channels/own-number-open.ts).
export const dynamic = 'force-dynamic';

const baseUrl = process.env.NEXT_PUBLIC_APP_URL || 'https://www.waaiio.com';

export const metadata: Metadata = {
  title: { absolute: 'Your Business, Running on WhatsApp | Waaiio' },
  description:
    'Customers book, order, buy tickets and pay by messaging your business on WhatsApp. You see it all on one dashboard.',
  openGraph: {
    title: 'Your Business, Running on WhatsApp',
    description: 'Customers book, order, buy tickets and pay by messaging your business on WhatsApp.',
    url: baseUrl,
    siteName: 'Waaiio',
    type: 'website',
    images: [{ url: `${baseUrl}${WORDMARK_PATH}`, width: WORDMARK_WIDTH, height: WORDMARK_HEIGHT, alt: WORDMARK_ALT }],
  },
  twitter: {
    card: 'summary_large_image',
    title: 'Your Business, Running on WhatsApp',
    description: 'Take bookings, orders, payments and tickets on WhatsApp.',
    images: [`${baseUrl}${WORDMARK_PATH}`],
  },
  alternates: {
    canonical: baseUrl,
  },
};

const JSON_LD_ORG = {
  '@context': 'https://schema.org',
  '@type': 'Organization',
  name: BRAND_NAME,
  url: baseUrl,
  logo: { '@type': 'ImageObject', url: `${baseUrl}${WORDMARK_PATH}`, width: WORDMARK_WIDTH, height: WORDMARK_HEIGHT },
  description: 'WhatsApp automation for businesses',
  foundingDate: '2026',
  contactPoint: {
    '@type': 'ContactPoint',
    contactType: 'customer support',
    url: `${baseUrl}/contact`,
    email: 'hello@waaiio.com',
    availableLanguage: ['English'],
  },
  sameAs: [
    'https://www.instagram.com/waaiiobot',
    'https://www.tiktok.com/@waaiiobot',
    'https://x.com/waaiiobot',
    'https://linkedin.com/company/waaiio',
  ],
  // Ghana is left out until it launches (Owner 2026-12-08). Restore
  // { '@type': 'Country', name: 'Ghana' } here at the Ghana launch.
  areaServed: [
    { '@type': 'Country', name: 'United States' },
    { '@type': 'Country', name: 'Canada' },
    { '@type': 'Country', name: 'Nigeria' },
    { '@type': 'Country', name: 'United Kingdom' },
  ],
};

const JSON_LD_WEBSITE = {
  '@context': 'https://schema.org',
  '@type': 'WebSite',
  name: 'Waaiio',
  url: baseUrl,
  description: 'WhatsApp automation for businesses',
};

const JSON_LD_APP = {
  '@context': 'https://schema.org',
  '@type': 'SoftwareApplication',
  name: 'Waaiio',
  applicationCategory: 'BusinessApplication',
  applicationSubCategory: 'WhatsApp Automation Platform',
  operatingSystem: 'Web',
  url: baseUrl,
  description: 'Automate bookings, payments, orders, and tickets on WhatsApp. Customers message, Waaiio gets it done.',
  featureList: 'Appointment booking, Payment processing, Online ordering, Event ticketing, Customer chat',
  creator: { '@type': 'Organization', name: 'Waaiio', url: baseUrl },
};

/** Hero examples that may open the page (HomeHero.tsx). Not 5, the riders: someone new should meet a shop first. */
const OPENERS = [0, 1, 2, 3, 4, 6];

const LiveBotDemo = dynamicImport(() => import('@/components/marketing/LiveBotDemo'), {
  loading: () => <div className="mx-auto h-[400px] max-w-md animate-pulse rounded-2xl bg-white/60 motion-reduce:animate-none" />,
});

function Hour({ time, children, className = '' }: { time: string; children: React.ReactNode; className?: string }) {
  return <h2 className={`${look.title} ${className}`}><span className={styles.clock}>{time}</span>{' '}{children}</h2>;
}

export default async function HomePage() {
  const ownNumberOpen = await ownNumberOpenToEveryone();
  // Set when waaiio.shop goes live. Until then the page does not mention the online store.
  const storeOpen = shopDomainConfig() !== null;
  const start = OPENERS[Math.floor(Math.random() * OPENERS.length)];
  return (
    <>
      <script type="application/ld+json" dangerouslySetInnerHTML={{ __html: serializeJsonLd(JSON_LD_ORG) }} />
      <script type="application/ld+json" dangerouslySetInnerHTML={{ __html: serializeJsonLd(JSON_LD_APP) }} />
      <script type="application/ld+json" dangerouslySetInnerHTML={{ __html: serializeJsonLd(JSON_LD_WEBSITE) }} />

      <HomeHero start={start} />

      <div className={`${look.day} text-[17px] leading-[1.6] text-site-ink`}>
        <section className={styles.morning}>
          <div className={`${look.wrap} ${styles.split}`}>
            <Hour time="7:30 am.">Last night’s orders are on your dashboard.</Hour>
            <p className={look.lead}>Open an order to see the items, the customer and the total. Update the status as you go.</p>
          </div>
          <div className={styles.desk}><SampleOrders storeOpen={storeOpen} /></div>
        </section>

        <section id="try" className={styles.try}>
          <IconDrift light icons={['bag', 'whatsapp', 'calendar', 'rider', 'ticket', 'star', 'box', 'chat', 'bell']} />
          <div className={`${look.wrap} ${look.over} ${styles.columns}`}>
            <div>
              <Hour time="Now you.">Try the chat.</Hour>
              <p className={look.lead}>Tap through a booking, a food order or a ticket. The shops are made up.</p>
            </div>
            <div data-clear="" data-solid="" className="rounded-[22px] bg-white px-2 py-7 sm:px-8"><LiveBotDemo /></div>
          </div>
        </section>

        {storeOpen && (
          <section className={styles.store}>
            <div className={`${look.wrap} ${styles.columns} ${styles.storeColumns}`}>
              <div>
                <Hour time="10:00 am.">Someone finds your online store.</Hour>
                <p className={look.lead}>If you sell products, you get a store on the web too, with its own address. People fill a cart, choose delivery or pickup and pay online. Anyone who’d rather chat can switch to WhatsApp.</p>
                <p className={styles.note}>Included on every plan for shops that sell ready-made products. Made-to-order and parcel shops take orders on WhatsApp. Web orders land on the same dashboard.</p>
              </div>
              <div className={styles.shopfront}>
                <p className={styles.address}><span>waaiio.shop/</span>kemis-fabrics</p>
                <SampleStore />
              </div>
            </div>
          </section>
        )}

        <section className={styles.noon}>
          <div className={`${look.wrap} ${styles.columns} ${styles.mirrored}`}>
            <div className={styles.phones}>
              <Thread>
                <Event>Tunde, your rider</Event>
                <Message time="12:20 PM" answers={['Accept', "Can't take it"]}>🛵 <b>New delivery job — Amaka’s Kitchen</b>{'\n\n📍 Pick up: Yaba\n🏠 Drop off: Surulere\n🛍️ Items: 3\n⏰ Ready now\nOrder: WA-OR-5183\n\nFirst rider to accept gets it.'}</Message>
              </Thread>
              <Thread className={styles.later}>
                <Event>Dami, your customer</Event>
                <Message time="12:41 PM" answers={['Track', 'All good 👍']}>{'🛵 Your order '}<b>WA-OR-5183</b> from <b>Amaka’s Kitchen</b>{' is on the way! Tunde is bringing it.\n\nYour delivery code is '}<b>4071</b>. Give it to the rider only when you have your order.</Message>
              </Thread>
            </div>
            <div>
              <Hour time="12:20 pm.">Your rider gets the job on WhatsApp.</Hour>
              <p className={look.lead}>Add the riders you already use. When a paid order is ready, everyone on duty hears about it and the first to accept takes it.</p>
              <p className={styles.note}>On Pro, Premium and the free trial.</p>
              <p><Link className={look.more} href="/faq#delivery">Questions about delivery</Link></p>
            </div>
          </div>
        </section>

        <section className={styles.afternoon}>
          <div className={`${look.wrap} ${styles.columns}`}>
            <div>
              <Hour time="3:15 pm.">A client books Saturday and pays the deposit.</Hour>
              <p className={look.lead}>They choose the service, the day and a free time. You decide whether to ask for a deposit, and how much.</p>
            </div>
            <Thread>
              <Event>Bella’s Salon</Event>
              <Message mine time="3:15 PM">Saturday, 2:00 PM</Message>
              <Message time="3:17 PM">✅ <b>Appointment Confirmed!</b>{'\n🏢 Bella’s Salon\n📋 Pedicure\n💰 Amount: $10\n🔑 Ref: '}<b>WA-BK-8215</b>{'\nThank you for your payment! 🙏\n\n💳 Remaining balance: '}<b>$35</b></Message>
            </Thread>
          </div>
        </section>

        <section className={styles.dusk}>
          <div className={look.wrap}><Hour time="7:00 pm.">Doors open. Scan the ticket and let them in.</Hour></div>
          <div className={styles.ticket}>
            <Image src="/marketing/ticket.webp" width={1663} height={608} sizes="(max-width: 560px) 500px, (max-width: 1500px) 95vw, 1420px" alt="A sample Waaiio ticket for Rooftop Highlife Night, with a barcode stub and a QR code to scan at the door" />
          </div>
          <div className={look.wrap}>
            <p className={look.lead}>You sell tickets in the chat and on the event’s own page. The buyer gets them on WhatsApp. Scan each one at the door with your phone, and you’ll see if it has already been used.</p>
          </div>
        </section>

        <section className={styles.facts}>
          <div className={`${look.wrap} ${styles.factColumns}`}>
            <div>
              <h2 className={look.title}>How you get paid</h2>
              <p className={look.lead}>Customers pay through Waaiio’s account, and we send you what you’re owed afterwards. In Nigeria you can connect your own Paystack account instead, and Paystack pays you.</p>
              <p className={styles.fees}>Our fee on payments through Paystack or Stripe depends on your plan and starts the day you sign up. You also pay the payment provider’s fee.</p>
              <dl>
                {[['Nigeria', 'Paystack'], ['United States', 'Stripe'], ['United Kingdom', 'Stripe'], ['Canada', 'Stripe'], ['Ghana', 'Coming soon']].map(([country, provider]) => (
                  <div key={country}><dt>{country}</dt><dd>{provider}</dd></div>
                ))}
              </dl>
              <p><Link className={look.more} href="/pricing">See plans and fees</Link></p>
            </div>
            <div id="faq" className="scroll-mt-24">
              <h2 className={look.title}>Before you start</h2>
              <h3>Do my customers need a new app?</h3>
              <p>No. They tap your link or scan your QR code and the chat opens in the WhatsApp they already have.</p>
              <h3>Do I need my own WhatsApp number?</h3>
              <p>{ownNumberOpen
                ? 'No. You can start on Waaiio’s shared number. You can connect your own later, on any plan. It has to be a number that has never been on WhatsApp, and Meta bills you for its messages. Waaiio adds no WhatsApp message fee. Your Waaiio plan and transaction fees still apply.'
                : 'No. Customers reach you on Waaiio’s shared number. Your own number is coming soon. You can’t connect one yet, so there’s no need to buy a new SIM.'}</p>
              {storeOpen && (
                <>
                  <h3>Do I get an online store too?</h3>
                  <p>Yes, if you sell products. It lives at waaiio.shop/your-shop. You can switch it off and keep selling on WhatsApp.</p>
                </>
              )}
              <h3>Can I step in and reply myself?</h3>
              <p>Yes. When a customer asks for a person, you take over and answer from your dashboard. WhatsApp gives you 24 hours from their last message to reply.</p>
              <h3>How do I set up Waaiio?</h3>
              <p>Type a price list or upload a photo of your menu. Ace, our setup assistant, drafts your products or services, and nothing goes live until you confirm.</p>
              <p><Link className={look.more} href="/faq">Read all the questions</Link></p>
            </div>
          </div>
        </section>
      </div>

      <TryWaaiio>
        <IconDrift icons={['store', 'cart', 'rider', 'ticket', 'calendar', 'heart', 'whatsapp', 'cash', 'gift']} />
      </TryWaaiio>
    </>
  );
}
