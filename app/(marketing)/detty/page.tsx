import type { Metadata } from 'next';
import Link from 'next/link';
import { ownNumberOpenToEveryone } from '@/lib/channels/own-number-open';
import { WaaiioMark } from '@/components/marketing/WaaiioLogo';
import { WORDMARK_PATH, WORDMARK_WIDTH, WORDMARK_HEIGHT, WORDMARK_ALT } from '@/lib/brand';

// Says whether own numbers are open, so it is never cached (lib/channels/own-number-open.ts).
export const dynamic = 'force-dynamic';

const TITLE = 'Waaiio for Detty December';
const DESCRIPTION = 'Share one link. Customers book, order and pay through WhatsApp chat while you work.';

// Seasonal page for paid social ads. Kept out of search and the sitemap so it
// never competes with the homepage. No ad tracking runs here.
export const metadata: Metadata = {
  title: TITLE,
  description: DESCRIPTION,
  openGraph: {
    title: TITLE,
    description: DESCRIPTION,
    siteName: 'Waaiio',
    type: 'website',
    images: [{ url: WORDMARK_PATH, width: WORDMARK_WIDTH, height: WORDMARK_HEIGHT, alt: WORDMARK_ALT }],
  },
  twitter: {
    card: 'summary_large_image',
    title: TITLE,
    description: DESCRIPTION,
    images: [WORDMARK_PATH],
  },
  alternates: { canonical: '/detty' },
  robots: { index: false, follow: true },
};

// Made-up people and a made-up business. The request-to-buy card is only on the
// "without" phone: Waaiio's own order chat uses menu choices, not catalog carts.
// No WhatsApp logo, and no Instagram inbox (Waaiio does not answer those).
const CART = [
  { item: 'Jollof Rice', detail: '2 × ₦2,500' },
  { item: 'Fried Rice', detail: '1 × ₦2,800' },
];

// Shortened from the real messages: lib/bot/flows/ordering.flow.ts (summary and
// payment link), lib/payments/send-confirmation.ts (after payment only),
// app/payment-success/page.tsx and lib/pdf/receipt-generator.ts. Chats are headed
// "Waaiio" because new merchants start on Waaiio's shared number.
const RECEIPT = [
  ['Reference', 'WA-OR-0000'],
  ['Date', 'Dec 12, 2026'],
  ['Service', 'Order WA-OR-0000'],
  ['Customer', 'Tola A.'],
  ['Phone', '234****000'],
];

const STEPS = [
  { title: 'Sign up', text: 'Create your account with your email. No card needed.' },
  { title: 'Add what you sell', text: 'Add your menu, products, services, or tables and sections. Then add your bank details so you can be paid.' },
  { title: 'Share your link', text: 'Put it in your Instagram bio, your WhatsApp Status, or print the QR code.' },
];

// Owner decision 2026-11-30: only the shared number is offered; own numbers are
// "coming soon" with no date, because connecting one is held off in production.
const numbers = (open: boolean) => [
  {
    title: 'Waaiio’s shared number',
    badge: 'Works today',
    badgeClass: 'bg-green-100 text-green-800',
    headerLabel: 'Top of the chat:',
    initials: 'W',
    chatName: 'Waaiio',
    points: [
      'No number to set up.',
      'Customers see Waaiio at the top of the chat. Your shop link or shop code opens your shop.',
      'Your own WhatsApp stays as it is.',
    ],
  },
  {
    title: 'Your own number',
    badge: open ? 'Works today' : 'Coming soon',
    badgeClass: open ? 'bg-green-100 text-green-800' : 'bg-gray-200 text-gray-800',
    headerLabel: open ? 'Top of the chat, once Meta approves your name:' : 'Top of the chat, when it’s ready:',
    initials: 'EK',
    chatName: 'Example Kitchen',
    points: open ? [
      'Customers message your shop’s own number.',
      'You need an email you confirm with a code from us, a new SIM, a Facebook business account and a card on your Meta account.',
      'Meta bills you for WhatsApp messages. Waaiio adds no WhatsApp message fee. Plan and transaction fees still apply.',
    ] : [
      'Customers will message your shop’s own number.',
      'You can’t connect one yet, so there’s no need to buy a new SIM.',
    ],
  },
];

// Dashboard pages behind these: products, services, seating (tables, sections,
// minimum spend, bottle packages), classes, packages, properties and estimates.
// Plans: shared/capabilities.ts. Tickets are left out on purpose.
const OFFERS = [
  {
    icon: '🍛',
    title: 'Food and drinks',
    text: 'Your menu with photos and prices, add-ons, and dishes for certain days. Customers choose pickup or delivery.',
  },
  {
    icon: '🛍️',
    title: 'Shops',
    text: 'Products with photos, sizes and colours. Keep track of stock.',
  },
  {
    icon: '💇🏾',
    title: 'Services',
    text: 'Hair, makeup, nails, photography and more. Set the price, how long it takes and a deposit.',
  },
  {
    icon: '🍽️',
    title: 'Restaurants and lounges',
    text: 'Tables, booths and private rooms, in sections like Indoor, Outdoor or Rooftop. Set how many people each one seats and a deposit.',
  },
  {
    icon: '🍾',
    title: 'Clubs',
    text: 'VIP areas and tables with a minimum spend and bottle packages. You choose: a deposit, or pay in full.',
  },
  {
    icon: '📅',
    title: 'And more',
    text: 'Quotes for custom jobs, group classes, session packages and shortlet stays.',
  },
];

const faq = (open: boolean) => [
  {
    q: 'Does my own WhatsApp change?',
    a: open
      ? 'No. Your shop starts on Waaiio’s shared number, so your own WhatsApp stays as it is. If you connect a number later, use a new SIM.'
      : 'No. Your shop uses Waaiio’s shared number, so your own WhatsApp stays as it is.',
  },
  {
    q: 'Do my customers need an app?',
    a: 'Only WhatsApp. They tap your link or scan your QR code, and the chat opens.',
  },
  {
    q: 'How do customers pay?',
    a: 'They get a secure payment link in the chat.',
  },
  {
    q: 'What does it cost?',
    a: 'Starter has no monthly fee. You pay a Waaiio fee on each paid transaction, plus payment gateway fees. After your free trial, Starter includes up to 50 orders and 100 bookings a month.',
  },
];

function SignUpButton() {
  return (
    <Link
      href="/get-started"
      className="inline-block rounded-2xl bg-brand px-8 py-4 text-base font-bold text-white shadow-xl shadow-brand/20 transition hover:bg-brand-600"
    >
      Start free
    </Link>
  );
}

function Phone({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <figure className="mx-auto flex min-h-[560px] w-full max-w-[300px] flex-col sm:mx-0">
      <figcaption className="mb-3 text-center font-bold text-gray-900">{label}</figcaption>
      <div className="flex flex-1 flex-col overflow-hidden rounded-[2.25rem] border-8 border-gray-900 bg-white shadow-xl">
        {children}
      </div>
    </figure>
  );
}

const CHAT_AREA = 'flex flex-1 flex-col gap-2 bg-[#EFEAE2] p-3 pb-6 text-sm leading-snug';

function Bubble({ mine, option, children }: { mine?: boolean; option?: string; children: React.ReactNode }) {
  return (
    <div
      className={`w-fit max-w-[92%] rounded-2xl px-3 py-2 text-gray-900 shadow-sm ${
        mine ? 'self-end rounded-tr-sm bg-[#D9FDD3]' : 'rounded-tl-sm bg-white'
      }`}
    >
      <span className="sr-only">{mine ? 'Customer: ' : 'Waaiio: '}</span>
      {children}
      {option && (
        <span className="mt-2 block border-t border-gray-200 pt-1.5 text-center font-semibold text-brand">{option}</span>
      )}
    </div>
  );
}

function ChatHeader({ initials, name, status }: { initials: string; name: string; status: string }) {
  return (
    <div className="flex items-center gap-3 border-b border-gray-200 bg-white px-4 pb-3 pt-4">
      <span aria-hidden="true" className="flex h-10 w-10 shrink-0 items-center justify-center rounded-full bg-brand-100 text-sm font-semibold text-brand-700">
        {initials}
      </span>
      <div>
        <p className="font-bold leading-tight text-gray-900">{name}</p>
        <p className="text-xs text-gray-600">{status}</p>
      </div>
    </div>
  );
}

export default async function DettyPage() {
  const open = await ownNumberOpenToEveryone();
  return (
    <>
      <section className="bg-gradient-to-b from-brand-50 to-white px-4 pb-16 pt-28 lg:pt-32">
        <div className="mx-auto max-w-7xl">
          <div className="text-center">
            <p className="text-sm font-bold text-brand">Detty December</p>
            <h1 className="mt-3 text-balance text-4xl font-extrabold leading-tight tracking-tight text-gray-900 sm:text-5xl">
              Take orders while you work
            </h1>
            <p className="mx-auto mt-5 max-w-lg text-lg leading-relaxed text-gray-600">
              Share your Waaiio link. Customers book, order and pay through WhatsApp chat, even at 11pm.
            </p>
            <div className="mt-8">
              <SignUpButton />
              <p className="mt-3 text-sm text-gray-600">No card needed.</p>
            </div>
          </div>

          <div className="mt-12 flex justify-center">
            <Phone label="Without Waaiio">
              <ChatHeader initials="TA" name="Tola A." status="11:07 pm" />
              <div className="flex flex-1 flex-col items-start gap-2 bg-[#EFEAE2] p-3 text-sm leading-snug">
                <div className="w-full max-w-[92%] overflow-hidden rounded-2xl rounded-tl-sm bg-white shadow-sm">
                  <div className="flex items-center gap-3 bg-gray-50 p-3">
                    <span aria-hidden="true" className="flex h-11 w-11 shrink-0 items-center justify-center rounded-lg bg-orange-100 text-2xl">🍛</span>
                    <div>
                      <p className="font-semibold text-gray-900">🛒 Request to buy</p>
                      <p className="text-gray-600">2 items · ₦7,800 (estimated)</p>
                    </div>
                  </div>
                  <ul className="px-3 pt-2 text-gray-800">
                    {CART.map((c) => (
                      <li key={c.item} className="flex justify-between gap-2 py-0.5">
                        <span>{c.item}</span>
                        <span className="text-gray-600">{c.detail}</span>
                      </li>
                    ))}
                  </ul>
                  <p className="px-3 pb-2 pt-1 text-right text-xs text-gray-600">9:12 pm</p>
                  <p className="border-t border-gray-200 py-2 text-center font-semibold text-brand">View order</p>
                </div>
                {[
                  { text: 'Good evening, can I get this delivered to Lekki?', time: '9:12 pm' },
                  { text: 'Hello?', time: '9:40 pm' },
                  { text: 'Hello???', time: '10:51 pm' },
                ].map((m) => (
                  <p key={m.text} className="w-fit max-w-[92%] rounded-2xl rounded-tl-sm bg-white px-3 py-2 text-gray-900 shadow-sm">
                    <span className="sr-only">Customer: </span>
                    {m.text} <span className="ml-1 text-xs text-gray-600">{m.time}</span>
                  </p>
                ))}
                <p className="mx-auto mt-2 rounded-full bg-red-700 px-3 py-1 text-xs font-bold text-white">
                  4 unread messages
                </p>
                <p className="m-auto py-3 text-center font-semibold text-gray-900">You&apos;re not slow. You&apos;re outnumbered.</p>
              </div>
            </Phone>
          </div>

          <h2 className="mt-16 text-center text-3xl font-extrabold text-gray-900">With your Waaiio link</h2>
          <div className="mx-auto mt-8 flex max-w-5xl flex-wrap justify-center gap-x-8 gap-y-12">
            <Phone label="1. They order">
              <ChatHeader initials="W" name="Waaiio" status="Business account" />
              <div className={CHAT_AREA}>
                <Bubble option="Jollof Rice">Welcome to Example Kitchen! Choose something from our menu.</Bubble>
                <Bubble mine>Jollof Rice</Bubble>
                <Bubble option="I Accept &amp; Confirm">
                  🛒 <b>Order Summary</b>
                  <br />• Jollof Rice x2 — ₦5,000
                  <br />💰 <b>Total: ₦5,000</b>
                  <br />
                  <br />📎 Terms: <span className="text-blue-700 underline">Shop terms</span>
                </Bubble>
                <Bubble mine>I Accept &amp; Confirm</Bubble>
                <Bubble option="I've Paid">
                  💳 Pay here 👇
                  <br /><span className="text-blue-700 underline">Secure payment link</span>
                  <br />
                  <br />⚠️ Confirmation arrives automatically after payment.
                </Bubble>
              </div>
            </Phone>

            <Phone label="2. They pay">
              <div className="border-b border-gray-200 bg-gray-100 px-4 pb-3 pt-4 text-center text-xs text-gray-700">🔒 Secure checkout</div>
              <div className="flex flex-1 flex-col p-4 text-sm">
                <p className="text-center text-gray-600">Example Kitchen</p>
                <p className="mt-1 text-center text-3xl font-extrabold text-gray-900">₦5,000</p>
                <ul className="mt-6 divide-y divide-gray-200 rounded-xl border border-gray-200 text-gray-900">
                  <li className="px-4 py-3">💳 Card</li>
                  <li className="px-4 py-3">🏦 Bank transfer</li>
                </ul>
                <p className="mt-6 rounded-xl bg-gray-900 px-4 py-3 text-center font-semibold text-white">Pay ₦5,000</p>
                <p className="mt-auto pt-6 text-center text-xs text-gray-600">🔒 Paid through a payment provider</p>
              </div>
            </Phone>

            <Phone label="3. Payment received">
              <div className="flex flex-1 flex-col items-center justify-center bg-gray-50 p-5 text-center text-sm">
                <p aria-hidden="true" className="text-5xl">✅</p>
                <p className="mt-3 text-xl font-bold text-gray-900">Payment Received!</p>
                <p className="mt-2 leading-relaxed text-gray-600">
                  Your payment is confirmed. Check WhatsApp for your confirmation details.
                </p>
                <p className="mt-5 rounded-xl bg-brand px-4 py-3 font-semibold text-white">Return to WhatsApp</p>
                <p className="mt-4 text-xs text-gray-600">Powered by Waaiio</p>
              </div>
            </Phone>

            <Phone label="4. They get confirmation">
              <ChatHeader initials="W" name="Waaiio" status="Business account" />
              <div className={CHAT_AREA}>
                <Bubble>
                  ✅ <b>Order Confirmed!</b>
                  <br />🏢 Example Kitchen
                  <br />📋 Order WA-OR-0000
                  <br />💰 Amount: ₦5,000
                  <br />🔑 Ref: <b>WA-OR-0000</b>
                  <br />Thank you for your payment! 🙏
                </Bubble>
                <div className="w-full max-w-[92%] rounded-2xl rounded-tl-sm bg-white p-1.5 shadow-sm">
                  <div className="flex items-center gap-3 rounded-xl bg-gray-100 p-3">
                    <span aria-hidden="true" className="flex h-11 w-9 shrink-0 items-center justify-center rounded bg-red-700 text-xs font-bold text-white">PDF</span>
                    <div className="min-w-0">
                      <p className="break-all font-semibold text-gray-900">receipt-WA-OR-0000.pdf</p>
                      <p className="text-xs text-gray-600">1 page · PDF</p>
                    </div>
                  </div>
                  <p className="px-2 py-1.5 text-gray-900">Your payment receipt</p>
                </div>
              </div>
            </Phone>

            <figure className="flex w-full max-w-[300px] flex-col">
              <figcaption className="mb-3 text-center font-bold text-gray-900">5. Their PDF receipt</figcaption>
              <div className="border border-t-4 border-gray-200 border-t-brand bg-[#FAF8FF] px-5 py-6 text-gray-900 shadow-xl">
                <div className="flex justify-center"><WaaiioMark className="h-6 w-auto" /></div>
                <p className="mt-3 text-center text-lg font-bold">RECEIPT</p>
                <p className="text-center text-sm text-gray-600">Example Kitchen</p>
                <p className="mx-auto mt-2 w-fit rounded-full bg-green-100 px-3 py-0.5 text-xs font-bold text-green-800">Paid</p>
                <dl className="mt-4 space-y-2 border-y border-gray-200 py-4">
                  {RECEIPT.map(([label, value]) => (
                    <div key={label} className="flex gap-2">
                      <dt className="w-24 shrink-0 text-[11px] font-bold uppercase leading-5 text-gray-600">{label}</dt>
                      <dd className="text-sm">{value}</dd>
                    </div>
                  ))}
                </dl>
                <div className="grid grid-cols-[1fr_auto_auto_auto] gap-x-2 gap-y-1 border-b border-gray-200 py-4 text-right text-xs">
                  <span className="text-left text-[10px] font-bold uppercase text-gray-600">Description</span>
                  <span className="text-[10px] font-bold uppercase text-gray-600">Qty</span>
                  <span className="text-[10px] font-bold uppercase text-gray-600">Unit price</span>
                  <span className="text-[10px] font-bold uppercase text-gray-600">Amount</span>
                  <span className="text-left">Jollof Rice</span>
                  <span>2</span>
                  <span>NGN 2,500</span>
                  <span>NGN 5,000</span>
                </div>
                <p className="flex justify-between pt-4 font-bold">
                  <span>Total</span>
                  <span className="text-lg text-brand">NGN 5,000</span>
                </p>
                <p className="mt-10 border-t border-gray-200 pt-3 text-center text-xs text-gray-600">Powered by Waaiio · waaiio.com</p>
              </div>
            </figure>
          </div>
          <p className="mt-5 text-center text-xs text-gray-600">Shortened examples on Waaiio&apos;s shared number; real messages and payment page vary.</p>
        </div>
      </section>

      <section className="bg-gray-50 px-4 py-16">
        <div className="mx-auto max-w-5xl">
          <h2 className="text-center text-3xl font-extrabold text-gray-900">Start on Waaiio&apos;s number</h2>
          <div className="mt-10 grid gap-6 sm:grid-cols-2">
            {numbers(open).map((n) => (
              <div key={n.title} className="overflow-hidden rounded-2xl border border-gray-200 bg-white">
                <div className="flex flex-wrap items-center gap-2 px-5 pt-5">
                  <h3 className="text-lg font-bold text-gray-900">{n.title}</h3>
                  <span className={`rounded-full px-2.5 py-0.5 text-xs font-bold ${n.badgeClass}`}>{n.badge}</span>
                </div>
                <p className="px-5 pb-3 text-sm text-gray-600">{n.headerLabel}</p>
                <ChatHeader initials={n.initials} name={n.chatName} status="Business account" />
                <ul className="list-disc space-y-2 p-5 pl-9 leading-relaxed text-gray-600">
                  {n.points.map((point) => <li key={point}>{point}</li>)}
                </ul>
              </div>
            ))}
          </div>
        </div>
      </section>

      <section className="bg-white px-4 pt-16">
        <div className="mx-auto max-w-5xl">
          <h2 className="text-center text-3xl font-extrabold text-gray-900">What you can sell and book</h2>
          <div className="mt-10 grid gap-4 sm:grid-cols-2 lg:grid-cols-3">
            {OFFERS.map((offer) => (
              <div key={offer.title} className="rounded-2xl border border-gray-200 p-5">
                <p aria-hidden="true" className="text-3xl">{offer.icon}</p>
                <h3 className="mt-3 text-lg font-bold text-gray-900">{offer.title}</h3>
                <p className="mt-2 leading-relaxed text-gray-600">{offer.text}</p>
              </div>
            ))}
          </div>
          <p className="mt-6 text-center text-sm text-gray-600">Classes, session packages and stays need a paid plan.</p>
        </div>
      </section>

      <section className="bg-white px-4 py-16">
        <div className="mx-auto max-w-5xl">
          <h2 className="text-center text-3xl font-extrabold text-gray-900">How it works</h2>
          <ol className="mt-10 grid gap-8 sm:grid-cols-3">
            {STEPS.map((step, index) => (
              <li key={step.title}>
                <span aria-hidden="true" className="flex h-10 w-10 items-center justify-center rounded-full bg-brand font-bold text-white">
                  {index + 1}
                </span>
                <h3 className="mt-4 text-lg font-bold text-gray-900">{step.title}</h3>
                <p className="mt-2 leading-relaxed text-gray-600">{step.text}</p>
              </li>
            ))}
          </ol>
        </div>
      </section>

      <section className="bg-gray-50 px-4 py-16">
        <div className="mx-auto max-w-2xl">
          <h2 className="text-center text-3xl font-extrabold text-gray-900">Good to know</h2>
          <dl className="mt-8 space-y-6">
            {faq(open).map(({ q, a }) => (
              <div key={q}>
                <dt className="font-bold text-gray-900">{q}</dt>
                <dd className="mt-1 leading-relaxed text-gray-600">{a}</dd>
              </div>
            ))}
          </dl>
          <p className="mt-6">
            <Link href="/pricing" className="font-semibold text-brand underline">See pricing</Link>
          </p>
          <div className="mt-10 text-center">
            <SignUpButton />
          </div>
          <p className="mt-10 text-center text-xs text-gray-500">
            WhatsApp is a trademark of its owner. Waaiio works with WhatsApp and is not endorsed by it.
          </p>
        </div>
      </section>
    </>
  );
}
