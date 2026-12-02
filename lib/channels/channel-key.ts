/**
 * The one place a stored WhatsApp channel key is turned into a usable one. Server only.
 *
 * Own number (a dedicated Embedded Signup row): its own encrypted key or nothing. Never Waaiio's platform
 * key, never the stored text as it is (plan r5, section 7).
 * Any other row (shared, waaiio_hosted, older methods): as before.
 */
import { decryptStoredToken, decryptToken, isEncryptedToken } from '@/lib/encryption';
import { logger } from '@/lib/logger';

export interface ChannelKeyRow {
  channel_type?: string | null;
  connection_method?: string | null;
  meta_access_token?: string | null;
}

export function isOwnNumber(row: ChannelKeyRow): boolean {
  return row.channel_type === 'dedicated' && row.connection_method === 'embedded_signup';
}

/** The row's own key, or null when it has none or it cannot be read. Never another key. */
export function channelAccessToken(row: ChannelKeyRow): string | null {
  const stored = row.meta_access_token?.trim();
  if (!stored) return null;
  if (!isOwnNumber(row) && !isEncryptedToken(stored)) return stored;
  try {
    return decryptStoredToken(stored).trim() || null;
  } catch {
    logger.error('[CHANNEL] Stored key could not be read');
    return null;
  }
}

/** For sending. Own number: as above. Other rows keep today's rule: platform key when there is no own key,
 * and the stored text when it does not decrypt. */
export function senderAccessToken(row: ChannelKeyRow): string | null {
  if (isOwnNumber(row)) return channelAccessToken(row);
  const stored = row.meta_access_token || process.env.META_CLOUD_ACCESS_TOKEN || '';
  try {
    return decryptToken(stored);
  } catch {
    logger.error('[CHANNEL] Token decryption failed, using raw value');
    return stored;
  }
}
