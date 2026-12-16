import { randomUUID } from 'node:crypto';
import type { SupabaseClient } from '@supabase/supabase-js';
import { logger } from '@/lib/logger';

/**
 * Private bucket (M634) for chat voice notes and public form file uploads.
 *
 * Objects live at `<business_id>/<kind>/<name>`. The stored value (a chat
 * message's media_url, a form answer) is the object path, never a URL. Readers
 * sign on read with the service role, after their own access check, through
 * `signPrivateUpload`. The bucket has no public URL.
 */
export const PRIVATE_UPLOADS_BUCKET = 'private-uploads';

export type PrivateUploadKind = 'chat-audio' | 'form-uploads';

/** Largest object the bucket takes (M634 file_size_limit): WhatsApp voice notes are up to 16 MB. */
export const PRIVATE_UPLOADS_MAX_BYTES = 16 * 1024 * 1024;

/**
 * Voice-note content types the bucket allows (M634 allowed_mime_types), keyed by the
 * type a sender gives without parameters. The stored type never has parameters
 * (Storage compares the plain type, so `audio/ogg; codecs=opus` is stored as `audio/ogg`).
 */
const CHAT_AUDIO_TYPES: Record<string, { contentType: string; ext: string }> = {
  'audio/ogg': { contentType: 'audio/ogg', ext: 'ogg' },
  'audio/opus': { contentType: 'audio/ogg', ext: 'ogg' },
  'audio/webm': { contentType: 'audio/webm', ext: 'webm' },
  'audio/mp4': { contentType: 'audio/mp4', ext: 'm4a' },
  'audio/m4a': { contentType: 'audio/mp4', ext: 'm4a' },
  'audio/x-m4a': { contentType: 'audio/mp4', ext: 'm4a' },
  'audio/mpeg': { contentType: 'audio/mpeg', ext: 'mp3' },
  'audio/mp3': { contentType: 'audio/mpeg', ext: 'mp3' },
  'audio/aac': { contentType: 'audio/aac', ext: 'aac' },
  'audio/amr': { contentType: 'audio/amr', ext: 'amr' },
};

/** The stored content type and extension for a voice note's type, or null when the bucket does not take it. */
export function chatAudioType(mime: string | null | undefined): { contentType: string; ext: string } | null {
  const base = (mime || '').split(';')[0].trim().toLowerCase();
  return CHAT_AUDIO_TYPES[base] ?? null;
}

/** Folder for customer voice notes that arrive on a shared number before the business is known. */
export const SHARED_CHAT_AUDIO_PREFIX = 'shared/chat-audio/';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
// One path segment: letters, digits, '-', '_' and one dot before a short extension.
const NAME_RE = /^[A-Za-z0-9_-]{1,160}\.[a-z0-9]{2,5}$/;

/** A new, unguessable object name. */
export function newObjectName(ext: string): string {
  return `${randomUUID()}.${ext}`;
}

/** True when the value is an http(s) URL (older chat rows store one). */
export function isHttpUrl(value: unknown): boolean {
  return typeof value === 'string' && /^https?:\/\//i.test(value);
}

/**
 * True only when `path` is an object of `businessId` of the given kind:
 * `<businessId>/<kind>/[<sub>/]<name>`, where `sub` (form-uploads only) must equal
 * `subFolder` when one is given. Rejects '..', empty or extra segments.
 */
export function isPrivateUploadPathFor(
  path: unknown, businessId: string, kind: PrivateUploadKind, subFolder?: string,
): boolean {
  if (typeof path !== 'string' || path.length > 400 || !UUID_RE.test(businessId)) return false;
  const parts = path.split('/');
  if (parts[0] !== businessId || parts[1] !== kind) return false;
  if (kind === 'chat-audio') return parts.length === 3 && NAME_RE.test(parts[2]);
  if (parts.length !== 4 || !NAME_RE.test(parts[3])) return false;
  if (subFolder === undefined) return /^[A-Za-z0-9_-]{1,200}$/.test(parts[2]);
  return parts[2] === subFolder;
}

/** A short-lived signed URL for an object of this bucket, or null. Service role only. */
export async function signPrivateUpload(
  service: SupabaseClient, path: string, expiresInSeconds: number,
): Promise<string | null> {
  try {
    const { data, error } = await service.storage.from(PRIVATE_UPLOADS_BUCKET).createSignedUrl(path, expiresInSeconds);
    if (error || !data?.signedUrl) return null;
    return data.signedUrl;
  } catch {
    return null;
  }
}

/**
 * The chat media value to store on a business's chat message.
 * - an http(s) URL or nothing: unchanged;
 * - a voice note already in this business's folder: unchanged;
 * - a voice note in the shared folder (shared number, business not known when it
 *   arrived): moved into this business's folder, so every stored path sits in the
 *   folder of the business whose message it is;
 * - anything else (another business's folder, a malformed path): null, so it is
 *   never stored or signed for this business.
 */
export async function chatMediaForBusiness(
  service: SupabaseClient, mediaUrl: string | undefined, businessId: string,
): Promise<string | null> {
  if (!mediaUrl) return null;
  if (isHttpUrl(mediaUrl)) return mediaUrl;
  if (isPrivateUploadPathFor(mediaUrl, businessId, 'chat-audio')) return mediaUrl;
  // Counts and reasons only: never the path, a phone number or message text.
  const log = logger.withContext({ op: 'private-uploads.chat-media' });
  const name = mediaUrl.startsWith(SHARED_CHAT_AUDIO_PREFIX) ? mediaUrl.slice(SHARED_CHAT_AUDIO_PREFIX.length) : '';
  const target = `${businessId}/chat-audio/${name}`;
  if (!NAME_RE.test(name) || !isPrivateUploadPathFor(target, businessId, 'chat-audio')) {
    log.warn('[CHAT-MEDIA] Voice note not stored: not this business\'s folder');
    return null;
  }
  try {
    const { error } = await service.storage.from(PRIVATE_UPLOADS_BUCKET).move(mediaUrl, target);
    if (error) {
      log.warn('[CHAT-MEDIA] Voice note not stored: move failed');
      return null;
    }
    return target;
  } catch {
    log.warn('[CHAT-MEDIA] Voice note not stored: move failed');
    return null;
  }
}
