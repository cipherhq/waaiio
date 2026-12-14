import type { Metadata } from 'next';

/**
 * Rider information / FAQ page: waaiio.com/riders. A plain explainer for people who
 * want to ride for Waaiio Delivery. No sign-in and no server data — it only describes
 * the program. Every fact here is drawn from the standing Owner decision in
 * docs/WAAIIO_DELIVERY_PILOT.md and the live pool rider copy
 * (lib/waaiio-delivery/riders/copy.ts). It states no pay rate or tariff (a publishing
 * decision that is still open) and no landmark / per-zone pay (that display feature is on hold).
 *
 * What is live on origin/main today is pool sign-up only: RIDER JOIN → details, NIN,
 * vehicle papers, bank account, a short quiz, the rider terms, and admin approval. Going
 * on duty, Waaiio hand-assigning jobs, job details / the delivery code, and Waaiio payouts
 * are NOT built yet (docs/WAAIIO_DELIVERY_PILOT.md). So the page states sign-up in the
 * present tense and puts everything downstream under "How it will work when deliveries start".
 *
 * Kept out of search and the sitemap for now: Waaiio Delivery is a Lagos pilot that is not
 * live yet, so the page is reachable by link but does not compete in search.
 */
export const metadata: Metadata = {
  title: { absolute: 'Ride with Waaiio Delivery | Waaiio' },
  description:
    'Deliver for shops near you with Waaiio Delivery. Online-paid jobs only, so you never carry cash. Launching in Lagos first.',
  alternates: { canonical: '/riders' },
  robots: { index: false, follow: true },
};

// Live now: pool sign-up works on origin/main (RIDER JOIN). Present tense.
const JOIN_STEPS = [
  {
    title: 'Send RIDER JOIN',
    text: 'Message Waaiio and send RIDER JOIN. Share your details and the bank account we pay you into, answer a few quick questions, and agree to the rider terms.',
  },
  {
    title: 'Get approved',
    text: 'A Waaiio admin checks your details and approves you. We tell you on WhatsApp when you are approved and ready for the pilot.',
  },
];

// Not built yet. Owner-approved sentences, kept word for word with only the tense changed
// (reviewer A/B on PR #1361, Owner decision 2026-12-14): these describe how deliveries WILL work.
const FUTURE_STEPS = [
  {
    title: 'Go on duty',
    text: "When you're ready for jobs, you'll send On duty with your location on WhatsApp. You can send Off duty whenever you want to stop.",
  },
  {
    title: 'Get a delivery',
    text: "At launch, the Waaiio team will hand out deliveries by hand. You'll get the pickup and drop-off, how many items, and the parcel size.",
  },
  {
    title: 'Pick up and deliver',
    text: "You'll collect the parcel from the shop and take it to the customer — you'll see their first name and a photo of the main item. You'll enter the customer's code to confirm the delivery.",
  },
  {
    title: 'Get paid',
    text: 'Waaiio will pay you by bank transfer once the delivery is confirmed. (See how pay works in the questions below.)',
  },
];

const NEVER = [
  {
    icon: '💵',
    title: 'You never carry cash',
    text: 'Every Waaiio Delivery order is paid online, up front, before a rider is sent. There is nothing to collect at the door.',
  },
  {
    icon: '🚫',
    title: 'You can refuse banned items',
    text: 'If a parcel holds cash, weapons, drugs or other banned goods, refuse it and tell Waaiio. We handle it from there.',
  },
];

const FAQ = [
  {
    q: 'How do I join?',
    a: 'Message Waaiio on WhatsApp and send RIDER JOIN. We ask for your name, your ID (we check your NIN), the papers for your bike, keke or car, and the bank account we should pay you into. You answer a few quick questions about how deliveries work and agree to the Waaiio rider terms, then a Waaiio admin approves you.',
  },
  {
    q: 'Where does Waaiio Delivery work?',
    a: 'Lagos first, while we run the pilot. We will open more cities later.',
  },
  {
    q: 'How do I get jobs?',
    a: "Sign-up is open now, but deliveries haven't started yet. When they do, you'll go on duty: once you're approved, send On duty with your location on WhatsApp. At launch the Waaiio team will assign deliveries by hand; later, jobs near you will be offered to on-duty riders.",
  },
  {
    q: 'Do I need to handle cash?',
    a: 'No. Every Waaiio Delivery order is paid online before a rider is sent, so you never collect cash at the door.',
  },
  {
    q: 'How and when am I paid?',
    a: 'Once deliveries start, Waaiio will pay you by bank transfer when each delivery is confirmed — there is no wallet and no weekly batch. For safety, some payouts will wait for a quick Waaiio check first — for example your first jobs, a job confirmed by phone, or an unusually busy day — and after you change your payout bank account, your pay will go to the new account only after a short hold. You choose the account you are paid into when you join.',
  },
  {
    q: 'What do I need to sign up?',
    a: 'You must be 18 or older, have a valid ID, and have the right papers for what you ride. Always wear your helmet on the road.',
  },
  {
    q: 'What if the customer is not there?',
    a: "Call the customer and wait a short while. If you still can't reach them, take the goods back to the shop — never leave a parcel with someone else.",
  },
  {
    q: 'Do I agree to anything before I ride?',
    // The "independent rider" characterization is PROVISIONAL pending the legal review of held
    // PR #1323 and docs/legal-drafts/DRAFT-rider-terms.md (R3 liability / R7 governing law). If the
    // lawyer changes the independent-rider wording, this sentence changes with it. Owner decision
    // 2026-12-14: keep the visible sentence for now.
    a: 'Yes. You read and agree to the Waaiio rider terms before your first job. They explain that you ride as an independent rider, never take cash for an order, and refuse banned items.',
  },
];

function WhatsAppCta() {
  return (
    <a
      href="https://wa.me/2349066270361?text=RIDER%20JOIN"
      target="_blank"
      rel="noopener noreferrer"
      className="inline-flex items-center gap-2 rounded-2xl bg-brand px-8 py-4 text-base font-bold text-white shadow-xl shadow-brand/20 transition hover:bg-brand-600"
    >
      <svg aria-hidden="true" className="h-5 w-5" fill="currentColor" viewBox="0 0 24 24">
        <path d="M17.472 14.382c-.297-.149-1.758-.867-2.03-.967-.273-.099-.471-.148-.67.15-.197.297-.767.966-.94 1.164-.173.199-.347.223-.644.075-.297-.15-1.255-.463-2.39-1.475-.883-.788-1.48-1.761-1.653-2.059-.173-.297-.018-.458.13-.606.134-.133.298-.347.446-.52.149-.174.198-.298.298-.497.099-.198.05-.371-.025-.52-.075-.149-.669-1.612-.916-2.207-.242-.579-.487-.5-.669-.51-.173-.008-.371-.01-.57-.01-.198 0-.52.074-.792.372-.272.297-1.04 1.016-1.04 2.479 0 1.462 1.065 2.875 1.213 3.074.149.198 2.096 3.2 5.077 4.487.709.306 1.262.489 1.694.625.712.227 1.36.195 1.871.118.571-.085 1.758-.719 2.006-1.413.248-.694.248-1.289.173-1.413-.074-.124-.272-.198-.57-.347m-5.421 7.403h-.004a9.87 9.87 0 01-5.031-1.378l-.361-.214-3.741.982.998-3.648-.235-.374a9.86 9.86 0 01-1.51-5.26c.001-5.45 4.436-9.884 9.888-9.884 2.64 0 5.122 1.03 6.988 2.898a9.825 9.825 0 012.893 6.994c-.003 5.45-4.437 9.884-9.885 9.884m8.413-18.297A11.815 11.815 0 0012.05 0C5.495 0 .16 5.335.157 11.892c0 2.096.547 4.142 1.588 5.945L.057 24l6.305-1.654a11.882 11.882 0 005.683 1.448h.005c6.554 0 11.89-5.335 11.893-11.893a11.821 11.821 0 00-3.48-8.413z" />
      </svg>
      Join on WhatsApp
    </a>
  );
}

export default function RidersPage() {
  return (
    <>
      {/* ── Hero ─────────────────────────────────────────────── */}
      <section className="relative overflow-hidden bg-gradient-to-br from-brand-900 via-brand to-brand-700 px-4 pb-20 pt-28 lg:pt-32">
        <div className="pointer-events-none absolute -left-40 -top-40 h-[500px] w-[500px] rounded-full bg-brand-400/15 blur-3xl" />
        <div className="pointer-events-none absolute -bottom-32 right-0 h-[400px] w-[400px] rounded-full bg-accent/10 blur-3xl" />
        <div className="relative mx-auto max-w-3xl text-center">
          <span className="inline-flex items-center gap-2 rounded-full bg-white/10 px-4 py-1.5 text-sm font-semibold text-brand-100 ring-1 ring-inset ring-white/20">
            <span aria-hidden="true">🛵</span> Starting in Lagos
          </span>
          <h1 className="mt-5 text-balance text-4xl font-extrabold leading-tight tracking-tight text-white sm:text-5xl">
            Ride with Waaiio Delivery
          </h1>
          <p className="mx-auto mt-5 max-w-xl text-lg leading-relaxed text-brand-100">
            Deliver for shops near you. Every job is paid online before you are sent, so you never carry cash.
          </p>
          <div className="mt-8">
            <WhatsAppCta />
          </div>
          <p className="mt-4 text-sm text-brand-100/80">Sign-up is open now. Deliveries start soon.</p>
        </div>
      </section>

      {/* ── What it is ───────────────────────────────────────── */}
      <section className="bg-white px-4 py-16">
        <div className="mx-auto max-w-3xl text-center">
          <h2 className="text-3xl font-extrabold text-gray-900">What is Waaiio Delivery?</h2>
          <p className="mt-5 text-lg leading-relaxed text-gray-600">
            Waaiio connects shops and their customers with riders. When a shop does not have its own rider,
            the customer can choose a Waaiio rider at checkout and pay for the delivery online, up front.
            You pick the parcel up from the shop and take it to the customer — that is the whole job.
          </p>
          <p className="mt-4 leading-relaxed text-gray-500">
            Sign-up is open now. When deliveries start in Lagos, a Waaiio team will assign jobs by hand and
            keep an eye on every delivery.
          </p>
        </div>
      </section>

      {/* ── How to join (LIVE) ───────────────────────────────── */}
      <section className="bg-gray-50 px-4 py-16">
        <div className="mx-auto max-w-4xl">
          <h2 className="text-center text-3xl font-extrabold text-gray-900">How to join</h2>
          <p className="mx-auto mt-3 max-w-xl text-center leading-relaxed text-gray-600">
            This part is live now. You sign up on WhatsApp in a few minutes.
          </p>
          <ol className="mt-10 grid gap-8 sm:grid-cols-2">
            {JOIN_STEPS.map((step, index) => (
              <li key={step.title} className="rounded-2xl border border-gray-200 bg-white p-6">
                <span
                  aria-hidden="true"
                  className="flex h-10 w-10 items-center justify-center rounded-full bg-brand font-bold text-white"
                >
                  {index + 1}
                </span>
                <h3 className="mt-4 text-lg font-bold text-gray-900">{step.title}</h3>
                <p className="mt-2 leading-relaxed text-gray-600">{step.text}</p>
              </li>
            ))}
          </ol>
          <div className="mt-10 text-center">
            <WhatsAppCta />
          </div>
        </div>
      </section>

      {/* ── How it will work when deliveries start (NOT BUILT YET) ─ */}
      <section className="bg-white px-4 py-16">
        <div className="mx-auto max-w-5xl">
          <div className="text-center">
            <span className="inline-flex items-center gap-2 rounded-full bg-accent/10 px-4 py-1.5 text-sm font-semibold text-accent ring-1 ring-inset ring-accent/20">
              Coming soon
            </span>
            <h2 className="mt-4 text-3xl font-extrabold text-gray-900">
              How it will work when deliveries start
            </h2>
            <p className="mx-auto mt-3 max-w-xl leading-relaxed text-gray-600">
              These steps are not live yet. Here is what will happen once Waaiio Delivery starts in Lagos.
            </p>
          </div>
          <ol className="mt-10 grid gap-8 sm:grid-cols-2 lg:grid-cols-4">
            {FUTURE_STEPS.map((step, index) => (
              <li key={step.title} className="rounded-2xl border border-gray-200 bg-gray-50 p-6">
                <span
                  aria-hidden="true"
                  className="flex h-10 w-10 items-center justify-center rounded-full bg-gray-300 font-bold text-gray-700"
                >
                  {index + 1}
                </span>
                <h3 className="mt-4 text-lg font-bold text-gray-900">{step.title}</h3>
                <p className="mt-2 leading-relaxed text-gray-600">{step.text}</p>
              </li>
            ))}
          </ol>
        </div>
      </section>

      {/* ── What stays true on every job ─────────────────────── */}
      <section className="bg-gray-50 px-4 py-16">
        <div className="mx-auto max-w-4xl">
          <h2 className="text-center text-3xl font-extrabold text-gray-900">What stays true on every job</h2>
          <div className="mt-10 grid gap-6 sm:grid-cols-2">
            {NEVER.map((item) => (
              <div key={item.title} className="rounded-2xl border border-gray-200 p-6">
                <p aria-hidden="true" className="text-3xl">{item.icon}</p>
                <h3 className="mt-3 text-lg font-bold text-gray-900">{item.title}</h3>
                <p className="mt-2 leading-relaxed text-gray-600">{item.text}</p>
              </div>
            ))}
          </div>
        </div>
      </section>

      {/* ── FAQ ──────────────────────────────────────────────── */}
      <section className="bg-white px-4 py-16">
        <div className="mx-auto max-w-2xl">
          <h2 className="text-center text-3xl font-extrabold text-gray-900">Rider questions</h2>
          <dl className="mt-10 space-y-6">
            {FAQ.map(({ q, a }) => (
              <div key={q} className="rounded-2xl border border-gray-200 bg-gray-50 p-6">
                <dt className="font-bold text-gray-900">{q}</dt>
                <dd className="mt-2 leading-relaxed text-gray-600">{a}</dd>
              </div>
            ))}
          </dl>
          <div className="mt-12 text-center">
            <WhatsAppCta />
            <p className="mt-10 text-center text-xs text-gray-500">
              WhatsApp is a trademark of its owner. Waaiio works with WhatsApp and is not endorsed by it.
            </p>
          </div>
        </div>
      </section>
    </>
  );
}
