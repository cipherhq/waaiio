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

const MISSED = ['Is it still available?', 'How much to deliver to Lekki?', 'Do you have space on the 26th?', 'Hello???'];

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

export default function DettyPage() {
  return (
    <>
      <section className="bg-gradient-to-b from-brand-50 to-white px-4 pb-16 pt-28 lg:pt-32">
        <div className="mx-auto grid max-w-5xl items-center gap-12 lg:grid-cols-2">
          <div className="text-center lg:text-left">
            <p className="text-sm font-bold text-brand">Detty December</p>
            <h1 className="mt-3 text-balance text-4xl font-extrabold leading-tight tracking-tight text-gray-900 sm:text-5xl">
              Take orders while you work
            </h1>
            <p className="mx-auto mt-5 max-w-lg text-lg leading-relaxed text-gray-600 lg:mx-0">
              Share your Waaiio link. Customers book, order and pay through WhatsApp chat, even at 11pm.
            </p>
            <div className="mt-8">
              <SignUpButton />
              <p className="mt-3 text-sm text-gray-600">No card needed.</p>
            </div>
          </div>

          <div className="mx-auto w-full max-w-sm">
            <p className="text-sm font-semibold text-gray-600">Your messages tonight</p>
            <ul className="mt-3 space-y-3">
              {MISSED.map((message) => (
                <li key={message} className="w-fit rounded-2xl rounded-bl-sm border border-gray-200 bg-white px-4 py-3 text-gray-800 shadow-sm">
                  {message}
                </li>
              ))}
            </ul>
            <p className="mt-4 text-sm text-gray-600">You&apos;re not slow. You&apos;re outnumbered.</p>
          </div>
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
