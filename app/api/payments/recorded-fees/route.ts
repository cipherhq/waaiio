import { NextResponse, type NextRequest } from 'next/server';
import { createServiceClient } from '@/lib/supabase/service';
import { merchantReportId, merchantReportOwner, currentMerchantReportOwner } from '@/lib/payments/merchant-report-owner';
import { readMerchantRecordedFees } from '@/lib/payments/merchant-recorded-report';
import { getCurrencyCode, type CountryCode } from '@/lib/constants';
import { loadCountries } from '@/lib/countries';

const respond = (body: unknown, status = 200) => NextResponse.json(body, { status, headers: { 'Cache-Control': 'private, no-store' } });

export async function GET(request: NextRequest) {
  try {
    const id = merchantReportId.safeParse(request.nextUrl.searchParams.get('businessId'));
    if (!id.success) return respond({ error: 'Invalid business ID' }, 400);
    const owner = await merchantReportOwner(id.data.toLowerCase());
    if (!owner) return respond({ error: 'Unable to access payment report' }, 403);
    await loadCountries();
    const currency = getCurrencyCode(owner.business.country_code as CountryCode);
    const summary = await readMerchantRecordedFees(createServiceClient(), owner.business.id, currency, owner.business.payout_mode === 'direct_split');
    if (!await currentMerchantReportOwner(owner)) return respond({ error: 'Payment report access changed' }, 403);
    return respond({ summary });
  } catch {
    return respond({ error: 'Unable to verify recorded fees' }, 503);
  }
}
