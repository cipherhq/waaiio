import { NextRequest, NextResponse } from 'next/server';
import { createClient } from '@/lib/supabase/server';
import { createServiceClient } from '@/lib/supabase/service';
import { managedRequestAllowed, bankRpc, uuidPattern } from '@/lib/shop/web-bank-service';
import { managedOffer } from '@/lib/shop/web-bank-merchant';
const reply = (body: object, status = 200) => NextResponse.json(body, { status, headers: { 'Cache-Control': 'private, no-store' } });
const refused = () => reply({ error: 'Transfer unavailable' }, 404);
async function scope(request: NextRequest, id: string) {
  const businessId = request.nextUrl.searchParams.get('business_id');
  if (!businessId || !uuidPattern.test(businessId) || !uuidPattern.test(id)) return null;
  const auth = await createClient();
  const { data: { user } } = await auth.auth.getUser();
  if (!user) return null;
  const { data: biz } = await auth.from('businesses').select('id').eq('id', businessId).eq('owner_id', user.id).maybeSingle();
  if (!biz) return null;
  const service = createServiceClient();
  const offer = await managedOffer(service, businessId, id);
  if (!offer || !['switched','cancelled','expired','rejected'].includes(offer.state)) return null;
  return { service, args: { p_business: businessId, p_order: offer.order_id, p_offer: offer.id, p_owner: user.id } };
}
export async function GET(request: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  try {
    const ctx = await scope(request, (await params).id);
    if (!ctx) return refused();
    const afterCreated = request.nextUrl.searchParams.get('afterCreated');
    const afterId = request.nextUrl.searchParams.get('afterId');
    if ((afterCreated == null) !== (afterId == null) || (afterId && !uuidPattern.test(afterId)) || (afterCreated && !Number.isFinite(Date.parse(afterCreated)))) return refused();
    const { data, error } = await ctx.service.rpc('svc_web_bank_late_funds_list_650', { ...ctx.args, p_limit: 20, p_after_created_at: afterCreated, p_after_id: afterId });
    return error || !data ? refused() : reply(data);
  } catch { return refused(); }
}
export async function POST(request: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  if (!managedRequestAllowed(request)) return reply({ error: 'Invalid request' }, 403);
  try {
    const ctx = await scope(request, (await params).id);
    if (!ctx) return refused();
    const body = await request.json().catch(() => ({}));
    const { requestId, disposition, amountMinor, reference, receivedId } = body;
    if (typeof requestId !== 'string' || !uuidPattern.test(requestId) || !['received','returned'].includes(disposition)
      || !Number.isSafeInteger(amountMinor) || amountMinor <= 0 || typeof reference !== 'string' || !reference.trim() || reference.trim().length > 128
      || (disposition === 'returned' && (typeof receivedId !== 'string' || !uuidPattern.test(receivedId)))) return reply({ error: 'Enter valid externally verified funds details' }, 400);
    const id = await bankRpc<string | null>(ctx.service, 'late_disposition', { ...ctx.args, p_request: requestId, p_disposition: disposition,
      p_amount: amountMinor, p_reference: reference.trim(), p_received: disposition === 'returned' ? receivedId : null });
    return id ? reply({ id }) : reply({ error: 'The disposition could not be recorded. Check the current records.' }, 409);
  } catch { return refused(); }
}
