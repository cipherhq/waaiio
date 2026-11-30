import type { Metadata } from 'next';
import Link from 'next/link';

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
  },
  twitter: {
    card: 'summary_large_image',
    title: TITLE,
    description: DESCRIPTION,
  },
  robots: { index: false, follow: true },
};

// Made-up people and a made-up business. The request-to-buy card is only on the
// "without" phone: Waaiio's own order chat uses menu choices, not catalog carts.
// No WhatsApp logo, and no Instagram inbox (Waaiio does not answer those).
const CART = [
  { item: 'Jollof Rice', detail: '2 × ₦2,500' },
  { item: 'Fried Rice', detail: '1 × ₦2,800' },
];

const CHAT = [
  { from: 'customer', text: 'Hi' },
  { from: 'waaiio', text: 'Welcome to Example Kitchen! Choose something from our menu.', option: 'Jollof Rice' },
  { from: 'customer', text: 'Jollof Rice' },
  { from: 'waaiio', text: 'Your cart: 2 × Jollof Rice. Total: ₦5,000', option: 'Checkout' },
  { from: 'customer', text: 'Checkout' },
  { from: 'waaiio', text: 'Pay with your secure link.' },
  { from: 'waaiio', text: '✓ Payment received. Order confirmed.', confirmed: true },
];

const STEPS = [
  { title: 'Sign up', text: 'Create your account with your email. No card needed.' },
  { title: 'Add what you sell', text: 'Add your services or products, and your bank details so you can be paid.' },
  { title: 'Share your link', text: 'Put it in your Instagram bio, your WhatsApp Status, or print the QR code.' },
];

const FAQ = [
  {
    q: 'Does my own WhatsApp change?',
    a: 'No. You start on a shared Waaiio number, so your own WhatsApp stays as it is.',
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
    a: 'Starter has no monthly fee. You pay a Waaiio fee on each paid transaction, plus payment gateway fees.',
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
    <div className="mx-auto flex w-full max-w-[300px] flex-col">
      <p className="mb-3 text-center font-bold text-gray-900">{label}</p>
      <div className="flex flex-1 flex-col overflow-hidden rounded-[2.25rem] border-8 border-gray-900 bg-white shadow-xl">
        {children}
      </div>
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

export default function DettyPage() {
  return (
    <>
      <section className="bg-gradient-to-b from-brand-50 to-white px-4 pb-16 pt-28 lg:pt-32">
        <div className="mx-auto max-w-5xl">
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

          <div className="mx-auto mt-12 grid max-w-2xl gap-10 sm:grid-cols-2 sm:gap-6">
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
                    {m.text} <span className="ml-1 text-xs text-gray-600">{m.time}</span>
                  </p>
                ))}
                <p className="mx-auto mt-2 rounded-full bg-red-700 px-3 py-1 text-xs font-bold text-white">
                  4 unread messages
                </p>
                <p className="m-auto py-3 text-center font-semibold text-gray-900">You&apos;re not slow. You&apos;re outnumbered.</p>
              </div>
            </Phone>

            <Phone label="With your Waaiio link">
              <ChatHeader initials="EK" name="Example Kitchen" status="Replies by Waaiio" />
              <ol className="flex flex-1 flex-col gap-2 bg-[#EFEAE2] p-3 pb-6 text-sm leading-snug">
                {CHAT.map((c) => (
                  <li
                    key={c.text}
                    className={`w-fit max-w-[88%] rounded-2xl px-3 py-2 ${
                      c.from === 'customer'
                        ? 'self-end rounded-tr-sm bg-[#D9FDD3] text-gray-900 shadow-sm'
                        : c.confirmed
                          ? 'rounded-tl-sm bg-white font-semibold text-green-800 shadow-sm'
                          : 'rounded-tl-sm bg-white text-gray-900 shadow-sm'
                    }`}
                  >
                    <span className="sr-only">{c.from === 'customer' ? 'Customer: ' : 'Waaiio: '}</span>
                    {c.text}
                    {c.option && (
                      <span className="mt-2 block border-t border-gray-200 pt-1.5 text-center font-semibold text-brand">
                        {c.option}
                      </span>
                    )}
                  </li>
                ))}
              </ol>
            </Phone>
          </div>
          <p className="mt-5 text-center text-xs text-gray-600">Example conversations</p>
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
            {FAQ.map(({ q, a }) => (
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
