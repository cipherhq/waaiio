/**
 * Tell a pool rider about a desk decision (WD-F47 approve / reject / ask for more, WD-F56 bank change), from
 * Waaiio's platform number. Best effort: a plain message reaches the rider only inside WhatsApp's 24-hour window,
 * so the result is returned to the desk, which calls the rider when it is false. The decision itself is already
 * saved; a failed message never undoes it.
 */
import type { SupabaseClient } from '@supabase/supabase-js';
import { sendPlatformText } from '@/lib/auth/platform-whatsapp';
import { RIDER_COPY as C } from './copy';

export type RiderNotice =
  | { kind: 'approved' }
  | { kind: 'rejected'; reason: string }
  | { kind: 'more_info'; reason: string }
  | { kind: 'bank_approved'; bank: string; last4: string; hours: number }
  | { kind: 'bank_rejected' };

export function noticeText(n: RiderNotice): string {
  switch (n.kind) {
    case 'approved': return C.approved;
    case 'rejected': return C.rejected(n.reason);
    case 'more_info': return C.moreInfoNotice(n.reason);
    case 'bank_approved': return C.bankChangeApproved(n.bank, n.last4, n.hours);
    case 'bank_rejected': return C.bankChangeRejected;
  }
}

export async function notifyRider(db: SupabaseClient, riderId: string, notice: RiderNotice): Promise<boolean> {
  try {
    const { data } = await db.from('riders').select('phone').eq('id', riderId).maybeSingle();
    if (!data?.phone) return false;
    return await sendPlatformText(data.phone, noticeText(notice), `waaiio-delivery-rider-${notice.kind.replace('_', '-')}`);
  } catch {
    return false;
  }
}
