import { ownNumberOpenToEveryone } from '@/lib/channels/own-number-open';
import { createServiceClient } from '@/lib/supabase/service';
import { llmsText } from './content';
import { customerFeePublicFrom } from '@/lib/payments/customerFeePublic';

// Says whether own numbers are open, so it is never cached (lib/channels/own-number-open.ts).
export const dynamic = 'force-dynamic';

/** Names of the active countries, in their order; empty when the read fails or is slow. */
async function activeCountryNames(): Promise<string[]> {
  try {
    const { data, error } = await createServiceClient().from('countries').select('name')
      .eq('is_active', true).order('sort_order', { ascending: true }).abortSignal(AbortSignal.timeout(1500));
    if (error || !data) return [];
    return data.map((row) => row.name).filter((name): name is string => typeof name === 'string' && name.length > 0);
  } catch {
    return [];
  }
}

export async function GET() {
  const [open, countries] = await Promise.all([ownNumberOpenToEveryone(), activeCountryNames()]);
  return new Response(llmsText(open, countries, customerFeePublicFrom() !== null), {
    headers: { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store' },
  });
}
