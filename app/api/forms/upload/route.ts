import { NextResponse, type NextRequest } from 'next/server';
import { createServiceClient } from '@/lib/supabase/service';
import { rateLimitResponseAsync, getRateLimitKey } from '@/lib/rate-limit';
import { validateFileSignature } from '@/lib/security/validate-file';
import { logger } from '@/lib/logger';
import { FORM_UPLOAD_MAX_BYTES, FORM_UPLOAD_WORDS } from '@/lib/forms/upload-words';
import { PRIVATE_UPLOADS_BUCKET, isPrivateUploadPathFor, newObjectName } from '@/lib/storage/private-uploads';

/**
 * Public form file upload (no sign-in). The browser never writes to storage:
 * this route checks the form token, that the form is active and that the field
 * is a file question, then checks size, type and the file's real content, and
 * uploads with the service role into the private bucket (M634) at
 * `<business_id>/form-uploads/<token>/<field>-<uuid>.<ext>`. It returns that
 * object path, which the page puts in the answer; nothing public is returned.
 * The business opens the file from its responses view through a signed link.
 */

const EXT_BY_MIME: Record<string, string> = {
  'image/jpeg': 'jpg',
  'image/png': 'png',
  'image/webp': 'webp',
  'image/heic': 'heic',
  'application/pdf': 'pdf',
};
const ACCEPTED_MIMES = ['image/jpeg', 'image/jpg', 'image/png', 'image/webp', 'image/heic', 'image/heif', 'application/pdf'];

const fail = (error: string, status: number) => NextResponse.json({ error }, { status });

export async function POST(request: NextRequest) {
  const limit = await rateLimitResponseAsync(getRateLimitKey(request, 'form-upload'), 10, 60_000);
  if (limit) return limit;

  // Refuse an oversized body before reading it, where the client says its size.
  const declared = Number(request.headers.get('content-length') || 0);
  if (declared > FORM_UPLOAD_MAX_BYTES + 64 * 1024) return fail(FORM_UPLOAD_WORDS.tooLarge, 413);

  let formData: FormData;
  try {
    formData = await request.formData();
  } catch {
    return fail(FORM_UPLOAD_WORDS.failed, 400);
  }
  const token = formData.get('token');
  const fieldId = formData.get('fieldId');
  const file = formData.get('file');
  if (typeof token !== 'string' || !/^[A-Za-z0-9_-]{1,40}$/.test(token)
    || typeof fieldId !== 'string' || !/^[A-Za-z0-9_-]{1,60}$/.test(fieldId)
    || !(file instanceof File)) {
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

  if (file.size > FORM_UPLOAD_MAX_BYTES) return fail(FORM_UPLOAD_WORDS.tooLarge, 413);
  if (!ACCEPTED_MIMES.includes(file.type)) return fail(FORM_UPLOAD_WORDS.wrongType, 415);

  const buffer = Buffer.from(await file.arrayBuffer());
  if (buffer.length > FORM_UPLOAD_MAX_BYTES) return fail(FORM_UPLOAD_WORDS.tooLarge, 413);
  const detected = validateFileSignature(buffer, file.type);
  const ext = detected ? EXT_BY_MIME[detected] : undefined;
  if (!detected || !ext) return fail(FORM_UPLOAD_WORDS.unreadable, 400);

  const path = `${form.business_id}/form-uploads/${token}/${fieldId}-${newObjectName(ext)}`;
  if (!isPrivateUploadPathFor(path, form.business_id, 'form-uploads', token)) return fail(FORM_UPLOAD_WORDS.failed, 400);

  const { error } = await service.storage.from(PRIVATE_UPLOADS_BUCKET).upload(path, buffer, {
    contentType: detected,
    upsert: false,
  });
  if (error) {
    logger.withContext({ op: 'form-upload.storage' }).error('[FORM-UPLOAD] Storage error');
    return fail(FORM_UPLOAD_WORDS.failed, 500);
  }

  return NextResponse.json({ success: true, path });
}
