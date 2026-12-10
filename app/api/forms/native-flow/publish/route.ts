import { NextRequest, NextResponse } from 'next/server';
import { createServiceClient } from '@/lib/supabase/service';
import { nativeFormsEnabled } from '@/lib/whatsapp-forms/release-gate';
import { ownedNativeForm, nativeError } from '@/lib/whatsapp-forms/owner-access';
import { rateLimitResponseAsync } from '@/lib/rate-limit';
import { publishNativeForm } from '@/lib/whatsapp-forms/publish-native-form';

export async function POST(request: NextRequest) {
  let body;
  try { body = await request.json(); } catch { return nativeError('Invalid request.', 400); }
  if (!body || typeof body !== 'object') return nativeError('Invalid request.', 400);
  const access = await ownedNativeForm(body.businessId, body.formId);
  if (access.response) return access.response;
  if (!nativeFormsEnabled()) return nativeError('Native WhatsApp forms are not enabled yet.', 503);
  const { form, businessId } = access;
  if (!form.is_active) return nativeError('Activate this form before publishing.');
  const limited = await rateLimitResponseAsync(`native-publish:${businessId}`, 5, 60_000);
  if (limited) return limited;
  // The body is shared with the own-number move (#1336 S10): lib/whatsapp-forms/publish-native-form.ts.
  const outcome = await publishNativeForm(createServiceClient({ noStore: true }), businessId, form);
  if (!outcome.ok) return nativeError(outcome.error, outcome.status);
  if (outcome.already) return NextResponse.json({ published: true, publicationId: outcome.publicationId });
  return NextResponse.json({ published: true, publicationId: outcome.publicationId }, { headers: { 'Cache-Control': 'no-store' } });
}
