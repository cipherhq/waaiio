import type { Metadata } from 'next';
import HomeClient from './HomeClient';
import { serializeJsonLd } from '@/lib/utils/json-ld';
import { ownNumberOpenToEveryone } from '@/lib/channels/own-number-open';
import { BRAND_NAME, WORDMARK_PATH, WORDMARK_WIDTH, WORDMARK_HEIGHT, WORDMARK_ALT } from '@/lib/brand';

// Says whether own numbers are open, so it is never cached (lib/channels/own-number-open.ts).
export const dynamic = 'force-dynamic';

const baseUrl = process.env.NEXT_PUBLIC_APP_URL || 'https://www.waaiio.com';

export const metadata: Metadata = {
  title: { absolute: 'Your Business, Running on WhatsApp | Waaiio' },
  description:
    'Customers book, order, pay, and get confirmations — just by messaging on WhatsApp. Waaiio automates bookings, payments, orders, and tickets for businesses.',
  openGraph: {
    title: 'Waaiio — Your Business, Running on WhatsApp',
    description: 'Customers book, order, pay, and get confirmations — just by messaging on WhatsApp.',
    url: baseUrl,
    siteName: 'Waaiio',
    type: 'website',
    images: [{ url: `${baseUrl}${WORDMARK_PATH}`, width: WORDMARK_WIDTH, height: WORDMARK_HEIGHT, alt: WORDMARK_ALT }],
  },
  twitter: {
    card: 'summary_large_image',
    title: 'Waaiio — Your Business, Running on WhatsApp',
    description: 'Automate bookings, payments, orders & more on WhatsApp.',
    images: [`${baseUrl}${WORDMARK_PATH}`],
  },
  alternates: {
    canonical: baseUrl,
  },
};

const faqData = (open: boolean) => [
  {
    question: 'What is Waaiio?',
    answer: 'Waaiio automates your business on WhatsApp. Customers message you to book appointments, place orders, buy tickets, and make payments — the AI handles it all, 24/7.',
  },
  {
    question: 'How do payments work?',
    answer: 'When a customer needs to pay, they receive a secure payment link in the chat. We support Paystack (Nigeria; Ghana coming soon), Stripe (US, UK, Canada), Square (US), Flutterwave, and PayPal. Connected merchants receive payments through their provider with the supported fee split. Payments collected through Waaiio are settled afterward by Waaiio, with payment confirmation and an audit record.',
  },
  {
    question: 'Do I need a developer?',
    answer: 'No. Add your services, share your link, and your bot is live. Everything is managed from a simple dashboard.',
  },
  {
    question: 'Can I use my own WhatsApp number?',
    answer: open
      ? "Yes, on every plan. You need an email you confirm with a code from us, a new SIM with a number that has never had WhatsApp, a Facebook business account, and a card on your Meta account. Meta bills you for WhatsApp messages. Waaiio adds no WhatsApp message fee. Your Waaiio plan and transaction fees still apply. Or stay on Waaiio's shared number, with nothing to set up."
      : "Not yet. Your own number is coming soon. You can't connect one yet, so there's no need to buy a new SIM. For now, customers reach you on Waaiio's shared number.",
  },
];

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

const jsonLdFaq = (faq: ReturnType<typeof faqData>) => ({
  '@context': 'https://schema.org',
  '@type': 'FAQPage',
  mainEntity: faq.map((item) => ({
    '@type': 'Question',
    name: item.question,
    acceptedAnswer: { '@type': 'Answer', text: item.answer },
  })),
});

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

export default async function HomePage() {
  const open = await ownNumberOpenToEveryone();
  const faq = faqData(open);
  return (
    <>
      <script type="application/ld+json" dangerouslySetInnerHTML={{ __html: serializeJsonLd(JSON_LD_ORG) }} />
      <script type="application/ld+json" dangerouslySetInnerHTML={{ __html: serializeJsonLd(JSON_LD_APP) }} />
      <script type="application/ld+json" dangerouslySetInnerHTML={{ __html: serializeJsonLd(jsonLdFaq(faq)) }} />
      <script type="application/ld+json" dangerouslySetInnerHTML={{ __html: serializeJsonLd(JSON_LD_WEBSITE) }} />
      <HomeClient faqData={faq} ownNumberOpen={open} />
    </>
  );
}
