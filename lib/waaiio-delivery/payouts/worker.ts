/**
 * Waaiio Delivery PR-6 (M624): the rider payout worker, run every minute by /api/cron/waaiio-delivery-payouts.
 *
 *  1. Attempts with no answer: 'sending' for 10 minutes becomes 'unknown'; every unknown attempt is verified by its own
 *     reference with Paystack. Only a final answer from Paystack moves it (a new attempt is never opened while one is
 *     unknown: M624's unique index, WD-M11).
 *  2. Due payouts, oldest first: Check Balance, then private.wdp_evaluate (guards, platform daily cap, float ledger
 *     reservation under one lock). A reserved attempt is sent as one Paystack Transfer and Paystack's answer recorded.
 *  3. Rider messages, each claimed once in the database: W-D67 (sent), W-D67a (waiting for a check), W-D68 (failed).
 *
 * Fails closed: without PAYSTACK_RIDER_PAYOUT_SECRET_KEY, or with the platform switch off, nothing runs; without a
 * balance reading nothing is sent. Never throws.
 */
import type { SupabaseClient } from '@supabase/supabase-js';
import { sendPlatformText } from '@/lib/auth/platform-whatsapp';
import { logger } from '@/lib/logger';
import { safeLogErrorContext } from '@/lib/errors';
import { balance, initiate, riderPayoutKey, verify } from './paystack';
import { PAYOUT_COPY } from './copy';

export interface PayoutRunResult {
  skipped?: 'not_configured' | 'off';
  verified: number; evaluated: number; sent: number; parked: number; errors: number; floatLow: boolean;
}

const log = (op: string, extra: Record<string, unknown> = {}) => logger.withContext({ op: `waaiio_delivery.payouts.${op}`, ...extra });

async function switchOn(db: SupabaseClient): Promise<boolean> {
  const { data, error } = await db.from('delivery_operational_settings').select('value').eq('key', 'waaiio_delivery_enabled').maybeSingle();
  return !error && data?.value === true;
}

/** A W-D67 / W-D67a / W-D68 message, claimed once in the database first (never sent twice). */
export async function notifyRider(db: SupabaseClient, payoutId: string, kind: 'paid' | 'waiting' | 'failed'): Promise<boolean> {
  try {
    const { data, error } = await db.rpc('svc_wdp_claim_notice', { p_payout_id: payoutId, p_kind: kind });
    if (error || !data) return false;
    const n = data as { phone: string | null; amount_minor: number; order_ref: string | null; bank_name: string | null;
      account_last4: string | null; reference: string | null };
    if (!n.phone) return false;
    const amountMinor = Number(n.amount_minor);
    const orderRef = n.order_ref ?? '-';
    const text = kind === 'paid'
      ? PAYOUT_COPY.sent({ amountMinor, orderRef, bank: n.bank_name ?? 'your bank', last4: n.account_last4 ?? '----', reference: n.reference ?? '' })
      : kind === 'waiting' ? PAYOUT_COPY.waiting({ amountMinor, orderRef }) : PAYOUT_COPY.failed({ amountMinor });
    // Inside the rider's 24-hour window only; outside it MY PAY still shows the same facts.
    return await sendPlatformText(n.phone, text, `waaiio-delivery-payout-${kind}`);
  } catch (err) {
    log('notify', safeLogErrorContext(err)).warn('[WAAIIO-DELIVERY] Payout notice not sent');
    return false;
  }
}

/** Apply one provider result (webhook or verify) and tell the rider. Returns the database outcome. */
export async function applyResult(db: SupabaseClient, r: { reference: string; transferCode: string | null;
  event: 'success' | 'failed' | 'reversed'; amountMinor: number | null; eventId: string; source: 'webhook' | 'verify'; reason: string | null })
  : Promise<{ ok: boolean; outcome?: string; payoutId?: string }> {
  const { data, error } = await db.rpc('svc_wdp_apply_result', {
    p_reference: r.reference, p_transfer_code: r.transferCode, p_event: r.event, p_amount_minor: r.amountMinor,
    p_provider_event_id: r.eventId, p_source: r.source, p_reason: r.reason,
  });
  if (error) {
    log('apply', safeLogErrorContext(error)).error('[WAAIIO-DELIVERY] Payout result not saved');
    return { ok: false };
  }
  const out = data as { ok?: boolean; outcome?: string; payout_id?: string } | null;
  if (out?.outcome === 'applied' && out.payout_id) {
    if (r.event === 'success') await notifyRider(db, out.payout_id, 'paid');
    else if (r.event === 'failed') await notifyRider(db, out.payout_id, 'failed');
  }
  if (out?.outcome === 'amount_mismatch' || out?.outcome === 'conflict') {
    log('apply_anomaly', { outcome: out.outcome }).error('[WAAIIO-DELIVERY] Payout provider result needs a person');
  }
  return { ok: !!out?.ok, outcome: out?.outcome, payoutId: out?.payout_id };
}

export async function runRiderPayouts(db: SupabaseClient, opts: { limit?: number; budgetMs?: number } = {}): Promise<PayoutRunResult> {
  const result: PayoutRunResult = { verified: 0, evaluated: 0, sent: 0, parked: 0, errors: 0, floatLow: false };
  const started = Date.now();
  const budget = opts.budgetMs ?? 40_000;
  const limit = opts.limit ?? 20;
  if (!riderPayoutKey()) return { ...result, skipped: 'not_configured' };
  try {
    if (!(await switchOn(db))) return { ...result, skipped: 'off' };
  } catch {
    return { ...result, skipped: 'off' };
  }

  // 1. Unknown attempts: verify by reference.
  try {
    const { data: stale, error } = await db.rpc('svc_wdp_stale', { p_limit: limit });
    if (error) throw error;
    for (const s of (stale ?? []) as Array<{ attempt_id: string; reference: string }>) {
      if (Date.now() - started > budget) return result;
      const v = await verify(s.reference);
      if (!v) continue;
      const r = await applyResult(db, { reference: s.reference, transferCode: v.transferCode, event: v.event, amountMinor: v.amountMinor,
        eventId: `verify:${v.event}:${s.reference}`, source: 'verify', reason: v.reason });
      if (r.ok) result.verified++; else result.errors++;
    }
  } catch (err) {
    result.errors++;
    log('stale', safeLogErrorContext(err)).error('[WAAIIO-DELIVERY] Payout verify step failed');
  }

  // 2. Due payouts, oldest first.
  let ids: string[] = [];
  try {
    const { data, error } = await db.rpc('svc_wdp_due', { p_limit: limit });
    if (error) throw error;
    ids = (data ?? []) as string[];
  } catch (err) {
    result.errors++;
    log('due', safeLogErrorContext(err)).error('[WAAIIO-DELIVERY] Payout list failed');
    return result;
  }
  for (const id of ids) {
    if (Date.now() - started > budget) break;
    try {
      const bal = await balance();
      const { data, error } = await db.rpc('svc_wdp_evaluate', { p_payout_id: id, p_balance_minor: bal });
      if (error) throw error;
      result.evaluated++;
      const r = data as { ok?: boolean; reason?: string; parked?: string; float_low?: boolean;
        send?: { attempt_id: string; reference: string; amount_minor: number; recipient_code: string; payout_id: string } } | null;
      if (r?.parked) {
        result.parked++;
        await notifyRider(db, id, 'waiting');
        continue;
      }
      if (!r?.send) continue;
      if (r.float_low) result.floatLow = true;
      const s = r.send;
      const out = await initiate({ reference: s.reference, amountMinor: Number(s.amount_minor), recipientCode: s.recipient_code,
        reason: 'Waaiio Delivery rider pay' });
      const rec = out.outcome === 'not_configured'
        ? { p_outcome: 'rejected', p_transfer_code: null, p_reason: 'rider payout key missing' }
        : out.outcome === 'accepted' ? { p_outcome: 'accepted', p_transfer_code: out.transferCode, p_reason: null }
        : out.outcome === 'rejected' ? { p_outcome: 'rejected', p_transfer_code: null, p_reason: out.reason }
        : { p_outcome: out.outcome, p_transfer_code: out.transferCode, p_reason: out.reason };
      const { data: recorded, error: recErr } = await db.rpc('svc_wdp_record_initiate', { p_attempt_id: s.attempt_id, ...rec });
      if (recErr) {
        // The attempt stays 'sending'; after 10 minutes it is verified by reference (never re-sent blindly).
        result.errors++;
        log('record', safeLogErrorContext(recErr)).error('[WAAIIO-DELIVERY] Payout send result not saved');
        continue;
      }
      result.sent++;
      if ((recorded as { status?: string } | null)?.status === 'retry_wait' || (recorded as { status?: string } | null)?.status === 'failed_final') {
        await notifyRider(db, id, 'failed');
      }
    } catch (err) {
      result.errors++;
      log('evaluate', safeLogErrorContext(err)).error('[WAAIIO-DELIVERY] Payout step failed');
    }
  }
  if (result.floatLow) log('float_low').warn('[WAAIIO-DELIVERY] Payout float below the low-water mark: top it up');
  return result;
}
