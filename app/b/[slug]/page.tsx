import type { Metadata } from 'next';
import { createClient } from '@/lib/supabase/server';
import { queryBusinessesPublic } from '@/lib/supabase/safe-view-query';
import { createServiceClient } from '@/lib/supabase/service';
import { lookupBusinessWhiteLabel } from '@/lib/whitelabel-lookup';
import { publicPreBookingQuestions, type PublicPreBookingQuestion } from '@/lib/bookings/pre-booking-answers';
import BookingForm from './BookingForm';
import { serializeJsonLd } from '@/lib/utils/json-ld';
import { loadPublicShop, SHOP_LINK_TEXT } from '@/lib/shop/public-shop';
import { isWebShopOff } from '@/lib/shop/shop-eligibility';
import { WhatsappOnlyNotice } from '@/components/storefront/WhatsappOnlyNotice';
import { buildShortMerchantLink } from '@/lib/url';
import { loadPublicFaqs } from '@/lib/shop/public-faqs';
import ShopQuestions from '@/components/storefront/ShopQuestions';

/** The storefront OFF landing copy for /b/ (Owner-approved wording, #1557 F4). */
const BOOKING_OFF_MESSAGE = 'This shop is currently accepting bookings on WhatsApp only.';
const BOOKING_OFF_BUTTON = 'Book on WhatsApp';

/**
 * #1557 F4: has this active business turned its web storefront off? Service-role read of the
 * single flag (businesses.metadata->web_shop_enabled; missing = on), decoupled from the ordering
 * capability via isWebShopOff so a scheduling-only merchant with the switch on is never caught.
 * Any read failure returns off: false (booking page shows as normal); the server submission gate
 * (/api/bookings/public/*) is the enforcement layer that fails closed.
 *
 * #1723 F17: the same row decides whether FAQs may show. That fails closed: only a row read
 * without error, for an active business whose messaging is not suspended, allows them.
 */
async function storefrontState(businessId: string): Promise<{ off: boolean; faqsAllowed: boolean }> {
  try {
    const { data, error } = await createServiceClient()
      .from('businesses')
      .select('status, messaging_suspended, web_shop_enabled:metadata->web_shop_enabled')
      .eq('id', businessId)
      .maybeSingle();
    if (error || !data) return { off: false, faqsAllowed: false };
    const row = data as { status: string; messaging_suspended: boolean | null; web_shop_enabled?: unknown };
    return { off: isWebShopOff(row), faqsAllowed: row.status === 'active' && row.messaging_suspended !== true };
  } catch {
    return { off: false, faqsAllowed: false };
  }
}

export const revalidate = 30; // ISR: regenerate every 30 seconds

interface PageProps {
  params: Promise<{ slug: string }>;
}

export async function generateMetadata({ params }: PageProps): Promise<Metadata> {
  const { slug } = await params;
  const supabase = await createClient();

  const { data: business } = await queryBusinessesPublic(
    supabase,
    'name, description',
    (q) => q.eq('slug', slug).single(),
  );

  if (!business) {
    return { title: 'Business Not Found | Waaiio' };
  }

  const baseUrl = process.env.NEXT_PUBLIC_APP_URL || 'https://www.waaiio.com';
  const desc = business.description || `Book services online with ${business.name} on Waaiio.`;
  return {
    title: `Book with ${business.name} | Waaiio`,
    description: desc,
    alternates: { canonical: `${baseUrl}/b/${slug}` },
    openGraph: {
      title: `Book with ${business.name}`,
      description: desc,
      url: `${baseUrl}/b/${slug}`,
      images: [{ url: `${baseUrl}/opengraph-image` }],
    },
  };
}

/**
 * #1180 S11: the business's pre-booking questions for the booking page. Reads only
 * the questions key of businesses.metadata on the server and passes on only
 * id, question, required and applies_to. Any failure means no questions.
 */
async function loadPublicPreBookingQuestions(businessId: string): Promise<PublicPreBookingQuestion[]> {
  try {
    const { data, error } = await createServiceClient()
      .from('businesses')
      .select('pre_booking_questions:metadata->pre_booking_questions')
      .eq('id', businessId)
      .maybeSingle();
    if (error || !data) return [];
    return publicPreBookingQuestions((data as { pre_booking_questions?: unknown }).pre_booking_questions);
  } catch {
    return [];
  }
}

/**
 * #1201 step 1: whether this business has a web shop page (same rule as /s/<slug>).
 * Any failure means no link; the booking page never breaks because of it.
 */
async function hasShopPage(business: Parameters<typeof loadPublicShop>[1]): Promise<boolean> {
  try {
    return (await loadPublicShop(createServiceClient(), business)).kind === 'ok';
  } catch {
    return false;
  }
}

export default async function PublicBookingPage({ params }: PageProps) {
  const { slug } = await params;
  const supabase = await createClient();

  const { data: business } = await queryBusinessesPublic(
    supabase,
    'id, name, slug, logo_url, description, address, operating_hours, country_code, bot_code',
    (q) => q.eq('slug', slug).single(),
  );

  if (!business) {
    return (
      <div className="flex min-h-screen items-center justify-center bg-gray-50">
        <div className="text-center">
          <h1 className="text-xl font-bold text-gray-900">Not Found</h1>
          <p className="mt-2 text-gray-500">
            This business does not exist or is unavailable.
          </p>
        </div>
      </div>
    );
  }

  // #1557 F4: storefront switched off → WhatsApp-only landing (no booking form, no slot picker).
  const storefront = await storefrontState(business.id);
  if (storefront.off) {
    return (
      <WhatsappOnlyNotice
        businessName={business.name}
        logoUrl={business.logo_url}
        message={BOOKING_OFF_MESSAGE}
        buttonLabel={BOOKING_OFF_BUTTON}
        whatsappUrl={buildShortMerchantLink(business.bot_code, business.id)}
      />
    );
  }

  const [{ data: services }, { data: appointments }, preBookingQuestions, showShopLink, whiteLabel, faqs] = await Promise.all([
    supabase
      .from('services')
      .select(
        'id, name, description, price, deposit_amount, duration_minutes, buffer_minutes, max_capacity, image_url, metadata, intake_form_id, is_class',
      )
      .eq('business_id', business.id)
      .eq('is_active', true)
      .order('sort_order'),
    // Use public-safe RPC — does NOT expose staff_ids, auto_approve, metadata, etc.
    supabase.rpc('get_active_appointments_public', { p_business_id: business.id }),
    loadPublicPreBookingQuestions(business.id),
    hasShopPage(business),
    lookupBusinessWhiteLabel(createServiceClient, { businessId: business.id }),
    storefront.faqsAllowed ? loadPublicFaqs(createServiceClient(), business.id) : Promise.resolve([]),
  ]);

  const serializedServices = (services || []).map((s) => ({
    id: s.id,
    name: s.name,
    description: s.description,
    price: s.price,
    deposit_amount: s.deposit_amount,
    duration_minutes: s.duration_minutes,
    image_url: s.image_url,
    is_dropoff: (s.metadata as Record<string, unknown>)?.is_dropoff === true,
    is_appointment: false,
    // #1180 S14: class services get class questions, decided by the shared helper.
    is_class: (s as { is_class?: boolean | null }).is_class === true,
    // #963: a linked client intake form makes the phone number required.
    has_form: !!s.intake_form_id,
  }));

  const serializedAppointments = (appointments || []).map((a: Record<string, unknown>) => ({
    id: a.id as string,
    name: a.name as string,
    description: a.description as string | null,
    price: (a.price as number) || 0,
    deposit_amount: (a.deposit_amount as number) || 0,
    duration_minutes: (a.duration_minutes as number) || 30,
    image_url: a.image_url as string | null,
    is_dropoff: false,
    is_appointment: true,
  }));

  const allBookableItems = [...serializedServices, ...serializedAppointments];

  const jsonLd = {
    '@context': 'https://schema.org',
    '@type': 'LocalBusiness',
    name: business.name,
    ...(business.description ? { description: business.description } : {}),
    ...(business.address ? { address: { '@type': 'PostalAddress', streetAddress: business.address } } : {}),
    url: `${process.env.NEXT_PUBLIC_APP_URL || 'https://www.waaiio.com'}/b/${slug}`,
  };

  return (
    <>
      <script
        type="application/ld+json"
        dangerouslySetInnerHTML={{ __html: serializeJsonLd(jsonLd) }}
      />
      {showShopLink && (
        <div className="border-b border-gray-100 bg-white px-4 py-2">
          <div className="mx-auto max-w-lg">
            <a
              href={`/s/${business.slug}`}
              className="inline-flex min-h-[44px] items-center text-base font-semibold text-brand hover:underline"
            >
              {SHOP_LINK_TEXT}
            </a>
          </div>
        </div>
      )}
      <BookingForm
        business={{
        id: business.id,
        name: business.name,
        slug: business.slug,
        logo_url: business.logo_url,
        description: business.description,
        address: business.address,
        operating_hours: business.operating_hours as Record<
          string,
          { open?: string; close?: string; closed?: boolean }
        > | null,
        country_code: business.country_code,
        whiteLabel,
      }}
      services={allBookableItems}
      preBookingQuestions={preBookingQuestions}
      questions={faqs.length > 0 ? <ShopQuestions faqs={faqs} className="mt-8 text-gray-900" /> : undefined}
    />
    </>
  );
}
