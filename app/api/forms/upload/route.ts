import { NextResponse, type NextRequest } from 'next/server';
import { createServiceClient } from '@/lib/supabase/service';
import { rateLimitResponseAsync, checkRateLimitAsync, getRateLimitKey } from '@/lib/rate-limit';
import { logger } from '@/lib/logger';
import { FORM_UPLOAD_MAX_BYTES, FORM_UPLOAD_WORDS } from '@/lib/forms/upload-words';
import { PRIVATE_UPLOADS_BUCKET } from '@/lib/storage/private-uploads';
import {
  FORM_FIELD_ID_RE, FORM_TOKEN_RE, FORM_UPLOAD_EXT_BY_MIME, FORM_UPLOAD_MIME_BY_EXT,
  FORM_UPLOAD_URLS_PER_FORM_PER_HOUR, FORM_UPLOAD_URLS_PER_IP_PER_FORM_PER_HOUR,
  confirmFormUpload, isPendingFormUploadPath, pendingFormUploadPath,
} from '@/lib/forms/form-uploads';

/**
 * Public form file upload (no sign-in), in two steps (see lib/forms/form-uploads.ts):
 *
 * - `{ action: 'url', token, fieldId, type, size }`: checks the form token, that the
 *   form is active, that the field is a file question, and the declared type and
 *   size; then returns a signed upload URL for one new private object. The browser
 *   uploads the file straight to storage, never through this function.
 * - `{ action: 'confirm', token, fieldId, path }`: reads the object back, checks its
 *   real size and content, and returns the verified path the page puts in the answer.
 *
 * Nothing public is returned. The business opens the file from its responses view
 * through a signed link.
 */

const fail = (error: string, status: number) => NextResponse.json({ error }, { status });

export async function POST(request: NextRequest) {
  const limit = await rateLimitResponseAsync(getRateLimitKey(request, 'form-upload'), 20, 60_000);
  if (limit) return limit;

  let body: Record<string, unknown>;
  try {
    const parsed = await request.json();
    if (!parsed || typeof parsed !== 'object') return fail(FORM_UPLOAD_WORDS.failed, 400);
    body = parsed as Record<string, unknown>;
  } catch {
    return fail(FORM_UPLOAD_WORDS.failed, 400);
  }
  const { action, token, fieldId } = body;
  if ((action !== 'url' && action !== 'confirm')
    || typeof token !== 'string' || !FORM_TOKEN_RE.test(token)
    || typeof fieldId !== 'string' || !FORM_FIELD_ID_RE.test(fieldId)) {
    return fail(FORM_UPLOAD_WORDS.failed, 400);
  }

  const service = createServiceClient();
  const { data: form } = await service
    .from('forms')
    .select('id, business_id, fields, is_active')
    .eq('token', token)
    .maybeSingle();
  if (!form) return fail(FORM_UPLOAD_WORDS.notFound, 404);
  if (!form.is_active) return fail(FORM_UPLOAD_WORDS.closed, 410);

  const fields = Array.isArray(form.fields) ? form.fields as Array<{ id?: unknown; type?: unknown }> : [];
  if (!fields.some(f => f.id === fieldId && f.type === 'file')) return fail(FORM_UPLOAD_WORDS.failed, 400);

  if (action === 'confirm') {
    const { path } = body;
    if (!isPendingFormUploadPath(path, form.business_id, token, fieldId)) return fail(FORM_UPLOAD_WORDS.failed, 400);
    const result = await confirmFormUpload(service, path as string);
    if (result.ok) return NextResponse.json({ success: true, path: result.path });
    if (result.reason === 'too_large') return fail(FORM_UPLOAD_WORDS.tooLarge, 413);
    if (result.reason === 'unreadable') return fail(FORM_UPLOAD_WORDS.unreadable, 400);
    logger.withContext({ op: 'form-upload.confirm' }).error('[FORM-UPLOAD] Confirm failed');
    return fail(FORM_UPLOAD_WORDS.failed, 500);
  }

  // action === 'url': the declared type and size (the real ones are checked on confirm).
  const { type, size } = body;
  if (typeof size !== 'number' || !Number.isFinite(size) || size <= 0) return fail(FORM_UPLOAD_WORDS.failed, 400);
  if (size > FORM_UPLOAD_MAX_BYTES) return fail(FORM_UPLOAD_WORDS.tooLarge, 413);
  const ext = typeof type === 'string' ? FORM_UPLOAD_EXT_BY_MIME[type] : undefined;
  if (!ext) return fail(FORM_UPLOAD_WORDS.wrongType, 415);

  // Only issuing a signed upload URL counts: per visitor (IP) per form, then a much
  // higher form-wide ceiling as a safety net. A visitor over its own limit is refused
  // before the form-wide count, so one visitor cannot use up the form's ceiling.
  const perVisitor = await checkRateLimitAsync(getRateLimitKey(request, `form-upload-url:${form.id}`), FORM_UPLOAD_URLS_PER_IP_PER_FORM_PER_HOUR, 3_600_000);
  if (!perVisitor.allowed) return fail('Too many requests. Please try again later.', 429);
  const perForm = await checkRateLimitAsync(`form-upload-url-all:${form.id}`, FORM_UPLOAD_URLS_PER_FORM_PER_HOUR, 3_600_000);
  if (!perForm.allowed) return fail('Too many requests. Please try again later.', 429);

  const path = pendingFormUploadPath(form.business_id, token, fieldId, ext);
  const { data, error } = await service.storage.from(PRIVATE_UPLOADS_BUCKET).createSignedUploadUrl(path);
  if (error || !data?.signedUrl) {
    logger.withContext({ op: 'form-upload.sign' }).error('[FORM-UPLOAD] Could not sign upload');
    return fail(FORM_UPLOAD_WORDS.failed, 500);
  }
  // The page sends the file with exactly this content type; confirm requires it.
  return NextResponse.json({ success: true, path, signedUrl: data.signedUrl, contentType: FORM_UPLOAD_MIME_BY_EXT[ext], maxBytes: FORM_UPLOAD_MAX_BYTES });
}
