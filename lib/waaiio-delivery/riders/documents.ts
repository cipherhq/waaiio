/**
 * WD-F48 / AT-27f: rider photos (ID, NIN, selfie, licence, vehicle papers, LASRRA/LASDRI) go only to the private
 * bucket `rider-documents` — never chat storage, never a public URL. JPEG or PNG by their first bytes (the type
 * WhatsApp or the browser claims is not trusted), at most 5 MB. The database row is written by
 * private.wdr_add_document; if it refuses, a file this call uploaded is removed again.
 */
import { createHash, randomUUID, timingSafeEqual } from 'crypto';
import { uploadToken } from './identity';
import type { SupabaseClient } from '@supabase/supabase-js';

export const RIDER_DOCUMENTS_BUCKET = 'rider-documents';
export const RIDER_DOCUMENT_MAX_BYTES = 5 * 1024 * 1024;
/** How long an admin's link to one document works (WD-F47: short-lived). */
export const RIDER_DOCUMENT_URL_SECONDS = 60;

export const DOCUMENT_KINDS = ['id_photo', 'nin_photo', 'selfie', 'licence', 'vehicle_licence', 'proof_of_ownership',
  'roadworthiness', 'insurance', 'lasrra', 'lasdri'] as const;
export type DocumentKind = typeof DOCUMENT_KINDS[number];
export const isDocumentKind = (v: unknown): v is DocumentKind => typeof v === 'string' && (DOCUMENT_KINDS as readonly string[]).includes(v);

/** JPEG (FF D8 FF) or PNG (89 50 4E 47 0D 0A 1A 0A) by the file's first bytes; null for anything else. */
export function sniffImage(buf: Uint8Array): 'image/jpeg' | 'image/png' | null {
  if (buf.length >= 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return 'image/jpeg';
  const png = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
  if (buf.length >= 8 && png.every((b, i) => buf[i] === b)) return 'image/png';
  return null;
}

export type StoreResult =
  | { ok: true; documentId: string; application: any; replayed?: boolean }
  | { ok: false; reason: 'too_large' | 'not_image' | 'storage_failed' | 'refused'; refusal?: string };

export async function storeRiderDocument(db: SupabaseClient, a: {
  applicationId: string; riderId: string; kind: DocumentKind; buffer: Buffer;
  /** The rider's WhatsApp number (WhatsApp path) or the desk admin (desk path); exactly one. */
  phone: string | null; adminId: string | null;
}): Promise<StoreResult> {
  if (a.buffer.length < 1 || a.buffer.length > RIDER_DOCUMENT_MAX_BYTES) return { ok: false, reason: 'too_large' };
  const type = sniffImage(a.buffer);
  if (!type) return { ok: false, reason: 'not_image' };
  const path = `${a.riderId}/${randomUUID()}.${type === 'image/png' ? 'png' : 'jpg'}`;
  const sha256 = createHash('sha256').update(a.buffer).digest('hex');
  const up = await db.storage.from(RIDER_DOCUMENTS_BUCKET).upload(path, a.buffer, { contentType: type, upsert: false });
  if (up.error) return { ok: false, reason: 'storage_failed' };
  const { data, error } = await db.rpc('svc_wdr_add_document', {
    p_application_id: a.applicationId, p_phone: a.phone, p_admin_id: a.adminId, p_kind: a.kind, p_storage_path: path,
    p_content_type: type, p_size: a.buffer.length, p_sha256: sha256,
  });
  if (error || !data || data.refused) {
    await db.storage.from(RIDER_DOCUMENTS_BUCKET).remove([path]);
    return { ok: false, reason: 'refused', refusal: data?.refused ?? error?.message };
  }
  return { ok: true, documentId: data.id, application: data.application };
}

/**
 * Desk path: the admin's browser uploaded the photo straight into the private bucket with a one-time signed upload
 * URL (Vercel limits a request body to 4.5 MB). Here the server reads the file back, checks its bytes, size and
 * extension, and records it.
 *
 * A file is removed only when it is certainly this upload's own and unrecorded (PR #1318 review): the path must
 * carry the token issued for this application (else nothing in storage is touched), and a path that any
 * rider_documents row points at is never removed. Confirming the same photo twice is a replay, not an error.
 */
export async function storeRecordedDocument(db: SupabaseClient, a: {
  applicationId: string; kind: DocumentKind; path: string; adminId: string; uploadToken: unknown;
}): Promise<StoreResult> {
  const expected = uploadToken(a.applicationId, a.path);
  if (typeof a.uploadToken !== 'string' || a.uploadToken.length !== expected.length
      || !timingSafeEqual(Buffer.from(a.uploadToken), Buffer.from(expected))) {
    return { ok: false, reason: 'refused', refusal: 'upload_not_issued' };
  }
  const bucket = db.storage.from(RIDER_DOCUMENTS_BUCKET);
  const removeIfUnrecorded = async (r: StoreResult) => {
    const { data: recorded, error } = await db.from('rider_documents').select('id').eq('storage_path', a.path).maybeSingle();
    if (!error && !recorded) await bucket.remove([a.path]);
    return r;
  };
  const { data: blob, error } = await bucket.download(a.path);
  if (error || !blob) return { ok: false, reason: 'storage_failed' };
  const buffer = Buffer.from(await blob.arrayBuffer());
  if (buffer.length < 1 || buffer.length > RIDER_DOCUMENT_MAX_BYTES) return removeIfUnrecorded({ ok: false, reason: 'too_large' });
  const type = sniffImage(buffer);
  if (!type || (type === 'image/png') !== a.path.endsWith('.png')) return removeIfUnrecorded({ ok: false, reason: 'not_image' });
  const sha256 = createHash('sha256').update(buffer).digest('hex');
  const { data, error: rpcError } = await db.rpc('svc_wdr_add_document', {
    p_application_id: a.applicationId, p_phone: null, p_admin_id: a.adminId, p_kind: a.kind, p_storage_path: a.path,
    p_content_type: type, p_size: buffer.length, p_sha256: sha256,
  });
  if (rpcError || !data || data.refused) {
    return removeIfUnrecorded({ ok: false, reason: 'refused', refusal: data?.refused ?? 'refused' });
  }
  return { ok: true, documentId: data.id, application: data.application, replayed: data.replayed === true };
}
