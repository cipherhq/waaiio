import { NextResponse, type NextRequest } from 'next/server';
import { authenticateRequest } from '@/lib/api-auth';
import { rateLimitResponseAsync, getRateLimitKey } from '@/lib/rate-limit';
import { signPrivateUpload } from '@/lib/storage/private-uploads';
import { isVerifiedFormUploadPath } from '@/lib/forms/form-uploads';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const SIGNED_SECONDS = 300;

/**
 * Opens a file a customer uploaded to a public form (M634): signs on read.
 * Same access as the responses view it is linked from (form_responses RLS:
 * the business owner only). The answer must be an object of this response's
 * own form and field, confirmed by the upload route (<business>/form-uploads/<token>/<field>-<uuid>.<ext>), so a typed path can never open
 * another form's or another business's file. Redirects to a 5-minute signed URL.
 */
export async function GET(request: NextRequest) {
  const limit = await rateLimitResponseAsync(getRateLimitKey(request, 'form-file'), 60, 60_000);
  if (limit) return limit;

  const responseId = request.nextUrl.searchParams.get('responseId') || '';
  const fieldId = request.nextUrl.searchParams.get('fieldId') || '';
  if (!UUID_RE.test(responseId) || !/^[A-Za-z0-9_-]{1,60}$/.test(fieldId)) {
    return NextResponse.json({ error: 'Not found' }, { status: 404 });
  }

  const auth = await authenticateRequest(request);
  if (auth instanceof NextResponse) return auth;
  const { user, service } = auth;

  const { data: response } = await service
    .from('form_responses')
    .select('id, business_id, form_id, answers')
    .eq('id', responseId)
    .maybeSingle();
  if (!response) return NextResponse.json({ error: 'Not found' }, { status: 404 });

  const { data: owned } = await service
    .from('businesses')
    .select('id')
    .eq('id', response.business_id)
    .eq('owner_id', user.id)
    .maybeSingle();
  if (!owned) return NextResponse.json({ error: 'Not found' }, { status: 404 });

  const { data: form } = await service
    .from('forms')
    .select('token, fields, business_id')
    .eq('id', response.form_id)
    .maybeSingle();
  const fields = Array.isArray(form?.fields) ? form.fields as Array<{ id?: unknown; type?: unknown }> : [];
  const value = (response.answers as Record<string, unknown> | null)?.[fieldId];
  if (!form || form.business_id !== response.business_id || typeof form.token !== 'string'
    || !fields.some(f => f.id === fieldId && f.type === 'file')
    || !isVerifiedFormUploadPath(value, response.business_id, form.token, fieldId)) {
    return NextResponse.json({ error: 'Not found' }, { status: 404 });
  }

  const url = await signPrivateUpload(service, value as string, SIGNED_SECONDS);
  if (!url) return NextResponse.json({ error: 'Not found' }, { status: 404 });
  const res = NextResponse.redirect(url, 302);
  res.headers.set('Cache-Control', 'no-store');
  res.headers.set('Referrer-Policy', 'no-referrer');
  return res;
}
