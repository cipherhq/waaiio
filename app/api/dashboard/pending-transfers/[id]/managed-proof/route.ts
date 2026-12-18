import { NextRequest, NextResponse } from 'next/server';
import { createClient } from '@/lib/supabase/server';
import { createServiceClient } from '@/lib/supabase/service';
import { bankRpc, uuidPattern } from '@/lib/shop/web-bank-service';
import { managedOffer } from '@/lib/shop/web-bank-merchant';

const reply = (body: object, status = 200) => NextResponse.json(body, { status, headers: { 'Cache-Control': 'private, no-store' } });
const denied = () => reply({ error: 'Proof unavailable' }, 404);

export async function GET(request: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const businessId = request.nextUrl.searchParams.get('business_id');
  if (!businessId || !uuidPattern.test(id) || !uuidPattern.test(businessId)) return denied();
  try {
    const auth = await createClient();
    const { data: { user } } = await auth.auth.getUser();
    if (!user) return denied();
    const { data: business } = await auth.from('businesses').select('id').eq('id', businessId).eq('owner_id', user.id).maybeSingle();
    if (!business) return denied();
    const service = createServiceClient();
    const offer = await managedOffer(service, businessId, id);
    if (!offer?.accepted_proof_id) return denied();
    const proof = await bankRpc<{ reference: string | null; path: string | null; object_id: string | null; version: string | null; mime_type: string | null; bytes: number | null } | null>(service, 'proof_view', {
      p_business: businessId, p_order: offer.order_id, p_offer: offer.id, p_proof: offer.accepted_proof_id, p_owner: user.id,
    });
    if (!proof) return denied();
    if (proof.reference && !proof.path) return reply({ reference: proof.reference });
    if (!proof.path || !proof.object_id || !proof.version || !proof.path.startsWith(`${businessId}/${offer.order_id}/${offer.id}/`)) return denied();
    const bucket = service.storage.from('web-bank-proof');
    const info = await bucket.info(proof.path);
    if (info.error || info.data?.id !== proof.object_id || info.data.version !== proof.version
      || info.data.size !== proof.bytes || info.data.contentType !== proof.mime_type) return denied();
    const signed = await bucket.createSignedUrl(proof.path, 60);
    if (signed.error || !signed.data?.signedUrl) return denied();
    return reply({ url: signed.data.signedUrl });
  } catch { return denied(); }
}
