import type { Metadata } from 'next';
import TryWaaiio from '@/components/marketing/TryWaaiio';
import { ownNumberOpenToEveryone } from '@/lib/channels/own-number-open';
import { shopDomainConfig } from '@/lib/shop/shop-domain-routing.mjs';
import { serializeJsonLd } from '@/lib/utils/json-ld';
import FaqList from './FaqList';
import { faqTopics } from './questions';

// Says whether own numbers are open, so it is never cached (lib/channels/own-number-open.ts).
export const dynamic = 'force-dynamic';

const baseUrl = process.env.NEXT_PUBLIC_APP_URL || 'https://www.waaiio.com';
const description = 'Answers about payments and fees, delivery, your WhatsApp number, languages, bookings, refunds and your Waaiio account.';

export const metadata: Metadata = {
  title: { absolute: 'FAQ | Waaiio' },
  description,
  openGraph: { title: 'FAQ | Waaiio', description, url: `${baseUrl}/faq`, siteName: 'Waaiio', type: 'website' },
  alternates: { canonical: `${baseUrl}/faq` },
};

export default async function FaqPage() {
  const topics = faqTopics({ ownNumberOpen: await ownNumberOpenToEveryone(), storeOpen: shopDomainConfig() !== null });
  const jsonLd = {
    '@context': 'https://schema.org',
    '@type': 'FAQPage',
    mainEntity: topics.flatMap((t) => t.questions).map((x) => ({
      '@type': 'Question',
      name: x.q,
      acceptedAnswer: { '@type': 'Answer', text: x.a },
    })),
  };
  return (
    <>
      <script type="application/ld+json" dangerouslySetInnerHTML={{ __html: serializeJsonLd(jsonLd) }} />
      <FaqList topics={topics} title="Questions and answers" searchLabel="Search the questions" examples="For example: refund, rider, language" />
      <TryWaaiio />
    </>
  );
}
