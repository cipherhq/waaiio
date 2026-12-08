/**
 * Own number: the proof, before a change of number, that messages to the new number reach Waaiio (M569; plan
 * r5 section 6.3). Server only. Only the time is recorded: no sender, message id or text, no inbound receipt,
 * no bot and no reply.
 */
import type { createServiceClient } from '@/lib/supabase/service';
import { customerMessage, type InboundMessage } from '@/lib/channels/inbound-receipts';
import { OPEN_ATTEMPT } from '@/lib/channels/own-number-attempt';
import { ownChannel } from '@/lib/channels/own-number-connect';
import { logger } from '@/lib/logger';

type Db = ReturnType<typeof createServiceClient>;

const LIFE_MS = 24 * 3_600_000;

interface Delivery { wabaId?: string; phoneNumberId?: string; displayPhone?: string; messages: InboundMessage[] }

/** For the Meta webhook only, after its signature check and for a phone id that is no Waaiio channel. The
 * database decides whether it is the number of a waiting change. Never throws. */
/** True when the message was taken as a change's proof: then nothing else may happen with it (r5 6.3). */
export async function recordNumberChangeMessage(db: Db, { wabaId, phoneNumberId, displayPhone, messages }: Delivery): Promise<boolean> {
  const newest = messages.map(message => customerMessage(message, displayPhone ?? '')?.sentAt ?? '').sort().at(-1);
  if (!newest || !wabaId || !phoneNumberId) return false;
  try {
    const { data, error } = await db.rpc('number_change_message_seen', { p_phone_number_id: phoneNumberId, p_waba_id: wabaId, p_sent_at: newest });
    if (error) throw error;
    return data === true;
  } catch {
    // The sender can message again.
    logger.error('[OWN-NUMBER] message to a waiting number could not be recorded');
    return false;
  }
}

export type NumberChange =
  | { state: 'none'; /** The own number the shop has now, digits. */ connected: string | null }
  | { state: 'preparing' | 'waiting' | 'ready' | 'ended'; attemptId: string; number: string; endsAt: string;
    /** The shop left this number before, so the person who messages it is answered. */ returning: boolean };

/** The owner's open change, and where it stands. Throws when unreadable. */
export async function numberChange(db: Db, businessId: string, ownerId: string): Promise<NumberChange> {
  // One open attempt per shop (M391).
  const attempt = await db.from('whatsapp_channel_candidates').select('id, phone_number_normalized, status')
    .eq('business_id', businessId).in('status', OPEN_ATTEMPT).maybeSingle();
  if (attempt.error) throw new Error('attempt could not be read');
  const side = attempt.data && await db.from('own_number_attempts').select('kind, initiated_by, expires_at, inbound_seen_at, created_at')
    .eq('attempt_id', attempt.data.id).maybeSingle();
  if (side?.error) throw new Error('attempt could not be read');
  if (!attempt.data || side?.data?.kind !== 'change' || side.data.initiated_by !== ownerId) {
    return { state: 'none', connected: (await ownChannel(db, businessId))?.phone_number ?? null };
  }

  const ends = Math.min(Date.parse(side.data.expires_at), Date.parse(side.data.created_at) + LIFE_MS);
  const { id, phone_number_normalized: number, status } = attempt.data;
  const returns = await db.rpc('number_change_returns', { p_attempt_id: id, p_business_id: businessId, p_owner_id: ownerId });
  if (returns.error || typeof returns.data !== 'boolean') throw new Error('attempt could not be read');
  const change = { attemptId: id, number, endsAt: new Date(ends).toISOString(), returning: returns.data };
  if (ends <= Date.now()) return { state: 'ended', ...change };
  if (status === 'pending') return { state: 'preparing', ...change };
  return { state: side.data.inbound_seen_at ? 'ready' : 'waiting', ...change };
}

/** Moves a proved change on, so that its code can be asked for. The database checks it again. Throws when unreadable. */
export async function numberChangeReady(db: Db, attemptId: string, businessId: string, ownerId: string): Promise<boolean> {
  const { data, error } = await db.rpc('number_change_ready', { p_attempt_id: attemptId, p_business_id: businessId, p_owner_id: ownerId });
  if (error) throw new Error('attempt could not be updated');
  return data === true;
}
