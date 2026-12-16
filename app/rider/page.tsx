/**
 * Rider dispatch slice D (F53–F57, F68): waaiio.com/rider, the rider web page. Public (no Supabase sign-in);
 * the rider signs in with a reverse code confirmed on WhatsApp. Not found while rider dispatch is off.
 */
import type { Metadata } from 'next';
import { notFound } from 'next/navigation';
import { createServiceClient } from '@/lib/supabase/service';
import { riderDispatchOn } from '@/lib/rider-dispatch/server';
import { RIDER_WEB } from '@/lib/rider-dispatch/web-copy';
import { RiderWeb } from '@/components/rider/RiderWeb';

export const dynamic = 'force-dynamic';
export const metadata: Metadata = { title: `${RIDER_WEB.title} · Waaiio`, robots: { index: false, follow: false } };

export default async function RiderPage() {
  if (!(await riderDispatchOn(createServiceClient()))) notFound();
  return <RiderWeb />;
}
