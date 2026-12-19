import { createHash, randomUUID } from 'node:crypto';
import type { SupabaseClient } from '@supabase/supabase-js';
import { NextRequest } from 'next/server';
import { getSharedRedis } from '@/lib/rate-limit';
import { canonicalPublicOrigin } from '@/lib/url';
import { reconcilePayment } from '@/lib/payments/reconcile';
import { POST as legacyCancel } from '@/app/api/web-shop/order/[id]/cancel/route';
import { bankRpc, managedBankAdmissionEnabled, uuidPattern } from './web-bank-service';
import { managedAttempt, verifyManagedCard } from './web-bank-card';

type Expiry = { order_id: string; business_id: string; revision: number; offer_id: string | null; deadline: string };
type Candidate = Expiry & { action: 'legacy_check' | 'managed_review'; attempt_id: string | null; payment_id: string | null; attempt_state: string | null };
type Cursor = { deadline: string; order: string };
const scope = (o: Expiry) => ({ p_business: o.business_id, p_order: o.order_id, p_revision: o.revision, p_offer: o.offer_id });
const cursorValid = (c: Cursor) => typeof c.deadline === 'string' && Number.isFinite(Date.parse(c.deadline)) && uuidPattern.test(c.order);

async function reconcileCandidate(service: SupabaseClient, c: Candidate) {
  if (c.action === 'legacy_check') {
    if (!process.env.CRON_SECRET) return;
    // Same exact provider-checked legacy route including its own 30-minute and payment fences.
    await legacyCancel(new NextRequest(`${canonicalPublicOrigin()}/api/web-shop/order/${c.order_id}/cancel`, {
      method: 'POST', headers: { Authorization: `Bearer ${process.env.CRON_SECRET}` },
    }), { params: Promise.resolve({ id: c.order_id }) });
    return;
  }
  if (!c.attempt_id || !c.payment_id) return; // Inconsistent managed hold requires review; never close it blindly.
  const attempt = await managedAttempt(service, c.payment_id);
  if (!attempt || attempt.id !== c.attempt_id || attempt.business_id !== c.business_id || attempt.order_id !== c.order_id) return;
  if (c.attempt_state === 'pre_dispatch') {
    if (c.offer_id !== null) return;
    const released = await bankRpc<boolean>(service, 'card_release', { p_business: c.business_id, p_order: c.order_id, p_revision: c.revision,
      p_attempt: c.attempt_id, p_customer: null, p_digest: null, p_expiry: true });
    if (released) await bankRpc(service, 'expire', scope(c));
  } else if (c.attempt_state === 'dispatched') {
    const evidence = await verifyManagedCard(service, attempt, undefined, true);
    if (evidence.status === 'verified') await reconcilePayment(service, c.payment_id, 'cron');
    if (evidence.status === 'not_paid') await bankRpc(service, 'expire', scope(c));
  }
}

/** Shared Upstash cursor with a single atomic lease and compare-and-set per sweep.
 * No process-memory cursor fallback; safe closure remains independent of Redis. */
async function reconciliationSweep(service: SupabaseClient, stopAt: number) {
  const redis = getSharedRedis();
  const env = process.env.NEXT_PUBLIC_SUPABASE_URL;
  if (!redis || !env) return { cursorUnavailable: true, examined: 0 };
  const prefix = `web-bank-expiry:${createHash('sha256').update(env).digest('hex')}:${process.env.VERCEL_ENV || 'local'}`;
  const lock = `${prefix}:lease`, checkpoint = `${prefix}:cursor`, lease = randomUUID();
  if (await redis.set(lock, lease, { nx: true, ex: 150 }) !== 'OK') return { examined: 0 };
  try {
    const cursor = await redis.get<Cursor>(checkpoint);
    if (cursor && !cursorValid(cursor)) return { cursorUnavailable: true, examined: 0 };
    const page = await bankRpc<Candidate[]>(service, 'expiry_reconciliation_candidates', {
      p_limit: 20, p_after_deadline: cursor?.deadline ?? null, p_after_order: cursor?.order ?? null,
    });
    let examined = 0;
    let last = cursor;
    for (const row of page) {
      if (Date.now() >= stopAt) break;
      try { await reconcileCandidate(service, row); } catch { /* Uncertain candidates remain for the next sweep. */ }
      last = { deadline: row.deadline, order: row.order_id }; examined++;
    }
    // Persist only rows actually examined; wrap on an empty provider-independent page.
    if (examined || page.length === 0) {
      await redis.eval("if redis.call('GET',KEYS[1])~=ARGV[1] then return 0 end; if ARGV[2]=='' then redis.call('DEL',KEYS[2]) else redis.call('SET',KEYS[2],ARGV[2]) end; return 1", [lock,checkpoint], [lease, page.length === 0 ? '' : JSON.stringify(last)]);
    }
    return { examined };
  } finally {
    await redis.eval("if redis.call('GET',KEYS[1])==ARGV[1] then return redis.call('DEL',KEYS[1]) else return 0 end", [lock], [lease]);
  }
}

async function proofAlerts(service: SupabaseClient) {
  const lease = randomUUID();
  const rows = await bankRpc<{ proof_id: string; business_id: string; order_id: string; offer_id: string }[]>(service, 'notification_claim', { p_lease: lease, p_limit: 20 });
  let notified = 0;
  for (const row of rows) {
    // Dashboard alert ID is the immutable proof identity. A retried lease cannot duplicate it.
    const inserted = await service.from('alerts').upsert({ id: row.proof_id, business_id: row.business_id,
      type: 'web_bank_proof', severity: 'info', title: 'Bank payment proof received', message: 'Review the payment proof in Pending Transfers.',
      metadata: { order_id: row.order_id, offer_id: row.offer_id } }, { onConflict: 'id', ignoreDuplicates: true });
    if (!inserted.error && await bankRpc<boolean>(service, 'notification_complete', { p_proof: row.proof_id, p_lease: lease })) notified++;
  }
  return notified;
}

const absent = (result: { error: any; data: any }) => !result.data && (String(result.error?.statusCode) === '404' || Number(result.error?.status) === 404);
async function cleanupTemporaryProof(service: SupabaseClient) {
  const lease = randomUUID();
  const { data, error } = await service.rpc('svc_web_bank_proof_cleanup_claim_650', { p_lease: lease, p_limit: 20 });
  if (error) throw new Error('Proof cleanup authority unavailable');
  const rows = data as { upload_id: string; path: string; object_id: string | null; version: string | null; lease_until: string }[];
  const bucket = service.storage.from('web-bank-proof');
  let cleaned = 0;
  for (const row of rows || []) {
    if (Date.parse(row.lease_until) <= Date.now()) continue;
    const before = await bucket.info(row.path);
    if (row.object_id && row.version) {
      if (before.data && before.data.id === row.object_id && before.data.version === row.version) await bucket.remove([row.path]);
      else if (!absent(before)) continue;
    } else if (!absent(before)) continue;
    const after = await bucket.info(row.path);
    if (!absent(after)) continue;
    const complete = await service.rpc('svc_web_bank_proof_cleanup_complete_650', {
      p_upload: row.upload_id, p_lease: lease, p_object: row.object_id, p_version: row.version, p_provider_absent: true,
    });
    if (!complete.error && complete.data === true) cleaned++;
  }
  return cleaned;
}

export async function runWebBankMaintenance(service: SupabaseClient) {
  // No extra legacy cron activity before first approved admission. Once a durable
  // managed order exists, cleanup continues independently of the environment flag.
  const existing = await service.from('web_order_tenders').select('order_id').limit(1);
  if (existing.error) throw new Error('Managed maintenance unavailable');
  if (!managedBankAdmissionEnabled() && !existing.data?.length) return { idle: true };
  let expired = 0;
  for (const name of ['cleanup_candidates', 'bank_expiry_candidates']) {
    const rows = await bankRpc<Expiry[]>(service, name, { p_limit: 20 });
    for (const row of rows) {
      try { if ((await bankRpc<{ cancelled?: boolean } | null>(service, 'expire', scope(row)))?.cancelled) expired++; } catch { /* Locked close rechecks. */ }
    }
  }
  const reconciliation = await reconciliationSweep(service, Date.now()+75_000).catch(() => ({ cursorUnavailable: true, examined: 0 }));
  const notified = await proofAlerts(service);
  const cleaned = await cleanupTemporaryProof(service);
  return { expired, reconciliation, notified, cleaned };
}
