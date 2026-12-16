import { randomUUID } from 'node:crypto';
import type { SupabaseClient } from '@supabase/supabase-js';
import { validateFileSignature } from '@/lib/security/validate-file';
import { FORM_UPLOAD_MAX_BYTES } from '@/lib/forms/upload-words';
import { PRIVATE_UPLOADS_BUCKET, isPrivateUploadPathFor } from '@/lib/storage/private-uploads';

/**
 * Public form file uploads (M634) go straight from the browser to the private
 * bucket through a signed upload URL, so a file never passes through a function
 * body (which is capped well below 10 MB).
 *
 * 1. The upload route checks the form and the declared type and size, then signs an
 *    upload to `<business>/form-uploads/<token>/<field>-<uuid>-upload.<ext>`.
 * 2. The browser PUTs the file to that URL.
 * 3. The confirm step reads the object back, checks its real size and content, and
 *    renames it to `<field>-<uuid>.<ext>` (removing it when a check fails).
 *
 * Only the server ever names a verified object: a signed upload URL is issued only
 * for an `-upload` name, and a verified name (UUID straight before the extension)
 * can never be an `-upload` name. Submit and the business's file link accept
 * verified names only.
 */

export const FORM_UPLOAD_EXT_BY_MIME: Record<string, string> = {
  'image/jpeg': 'jpg',
  'image/jpg': 'jpg',
  'image/png': 'png',
  'image/webp': 'webp',
  'image/heic': 'heic',
  'image/heif': 'heic',
  'application/pdf': 'pdf',
};
const MIME_BY_EXT: Record<string, string> = {
  jpg: 'image/jpeg', png: 'image/png', webp: 'image/webp', heic: 'image/heic', pdf: 'application/pdf',
};

/** Signed upload URLs one form may issue per hour, on top of the per-IP limit. */
export const FORM_UPLOAD_URLS_PER_FORM_PER_HOUR = 200;

export const FORM_TOKEN_RE = /^[A-Za-z0-9_-]{1,40}$/;
export const FORM_FIELD_ID_RE = /^[A-Za-z0-9_-]{1,60}$/;
const UUID = '[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}';
const EXT = '(jpg|png|webp|heic|pdf)';
const escapeRe = (s: string) => s.replace(/[-\\^$*+?.()|[\]{}]/g, '\\$&');

function nameOf(path: unknown, businessId: string, token: string): string | null {
  if (!isPrivateUploadPathFor(path, businessId, 'form-uploads', token)) return null;
  return (path as string).split('/')[3];
}

/** The path a new signed upload is issued for. */
export function pendingFormUploadPath(businessId: string, token: string, fieldId: string, ext: string): string {
  return `${businessId}/form-uploads/${token}/${fieldId}-${randomUUID()}-upload.${ext}`;
}

/** True only for an uploaded, not yet confirmed object of this form's field. */
export function isPendingFormUploadPath(path: unknown, businessId: string, token: string, fieldId: string): boolean {
  const name = nameOf(path, businessId, token);
  return !!name && new RegExp(`^${escapeRe(fieldId)}-${UUID}-upload\\.${EXT}$`).test(name);
}

/** True only for a confirmed (size and content checked) object of this form's field. */
export function isVerifiedFormUploadPath(path: unknown, businessId: string, token: string, fieldId: string): boolean {
  const name = nameOf(path, businessId, token);
  return !!name && new RegExp(`^${escapeRe(fieldId)}-${UUID}\\.${EXT}$`).test(name);
}

export type ConfirmResult =
  | { ok: true; path: string }
  | { ok: false; reason: 'too_large' | 'unreadable' | 'failed' };

/**
 * Read an uploaded object back, check its real size and content, and rename it to
 * its verified name. A file that fails a check is removed. The caller has already
 * checked `isPendingFormUploadPath`.
 */
export async function confirmFormUpload(service: SupabaseClient, pendingPath: string): Promise<ConfirmResult> {
  const bucket = service.storage.from(PRIVATE_UPLOADS_BUCKET);
  const ext = pendingPath.slice(pendingPath.lastIndexOf('.') + 1);
  const mime = MIME_BY_EXT[ext];
  if (!mime) return { ok: false, reason: 'failed' };

  let buffer: Buffer;
  try {
    const { data, error } = await bucket.download(pendingPath);
    if (error || !data) return { ok: false, reason: 'failed' };
    buffer = Buffer.from(await data.arrayBuffer());
  } catch {
    return { ok: false, reason: 'failed' };
  }

  const removeWith = async (reason: 'too_large' | 'unreadable'): Promise<ConfirmResult> => {
    try { await bucket.remove([pendingPath]); } catch { /* the sweep removes it later */ }
    return { ok: false, reason };
  };
  if (buffer.length > FORM_UPLOAD_MAX_BYTES) return removeWith('too_large');
  const detected = validateFileSignature(buffer, mime);
  if (!detected || FORM_UPLOAD_EXT_BY_MIME[detected] !== ext) return removeWith('unreadable');

  const verifiedPath = pendingPath.replace(/-upload\.([a-z]+)$/, '.$1');
  try {
    const { error } = await bucket.move(pendingPath, verifiedPath);
    if (error) return { ok: false, reason: 'failed' };
  } catch {
    return { ok: false, reason: 'failed' };
  }
  return { ok: true, path: verifiedPath };
}
