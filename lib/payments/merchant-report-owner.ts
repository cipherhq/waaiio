import { createClient } from '@/lib/supabase/server';
import { z } from 'zod';

export const merchantReportId = z.string().uuid();
export async function merchantReportOwner(businessId: string) {
  const client = await createClient();
  const { data: { user }, error: authError } = await client.auth.getUser();
  if (authError || !user) return null;
  const { data: business, error } = await client.from('businesses').select('id, payout_mode, country_code')
    .eq('id', businessId).eq('owner_id', user.id).maybeSingle();
  if (error) throw new Error('Merchant report authorization unavailable');
  if (!business || business.id !== businessId) return null;
  return { client, userId: user.id, business };
}
export async function currentMerchantReportOwner(context: NonNullable<Awaited<ReturnType<typeof merchantReportOwner>>>) {
  const { client, userId, business } = context;
  const { data: { user }, error: authError } = await client.auth.getUser();
  if (authError || user?.id !== userId) return false;
  const { data: current, error } = await client.from('businesses').select('id, payout_mode, country_code')
    .eq('id', business.id).eq('owner_id', userId).maybeSingle();
  return !error && current !== null && current.id === business.id && current.payout_mode === business.payout_mode && current.country_code === business.country_code;
}
