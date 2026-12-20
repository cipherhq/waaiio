import { createHmac, timingSafeEqual } from 'node:crypto';
import { NextResponse } from 'next/server';
import { createServiceClient } from '@/lib/supabase/service';
import { titanDvaStagingConfig, titanDvaWebhookSigningSecret } from '@/lib/payments/titan-dva/config';
import { TitanDvaPaystack } from '@/lib/payments/titan-dva/paystack';
import { captureAuthenticatedTitanDvaCharge } from '@/lib/payments/titan-dva/receipt-service';
import { applyTitanDvaReceipt } from '@/lib/payments/titan-dva/apply-service';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
export const maxDuration = 60;
const MAX_BODY_BYTES = 256 * 1024;

async function readBody(request: Request): Promise<Buffer | null> {
  const reader = request.body?.getReader();
  if (!reader) return Buffer.alloc(0);
  const chunks: Uint8Array[] = [];
  let length = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) return Buffer.concat(chunks, length);
      length += value.byteLength;
      if (length > MAX_BODY_BYTES) {
        await reader.cancel();
        return null;
      }
      chunks.push(value);
    }
  } finally { reader.releaseLock(); }
}

/** Paystack signs the exact raw bytes prefixed by its Unix timestamp. A rotated
 * signing key can produce several v1 signatures; any valid match is sufficient. */
function validSignature(raw: Buffer, header: string, secret: string): boolean {
  const fields = header.split(',').map(field => field.trim());
  const timestamps = fields.filter(field => field.startsWith('t='));
  if (timestamps.length !== 1) return false;
  const timestamp = timestamps[0].slice(2);
  if (!/^\d+$/.test(timestamp)) return false;
  const seconds = Number(timestamp);
  if (!Number.isSafeInteger(seconds) || Math.abs(Math.floor(Date.now() / 1000) - seconds) > 300) return false;
  const expected = createHmac('sha512', secret).update(timestamp).update('.').update(raw).digest();
  return fields.some(field => {
    const match = /^v1=whk_[A-Za-z0-9_-]+:([0-9a-f]{128})$/.exec(field);
    return match !== null && timingSafeEqual(expected, Buffer.from(match[1], 'hex'));
  });
}

/** Receives only the isolated Rackparty-style test integration. */
export async function POST(request: Request) {
  const config = titanDvaStagingConfig();
  const secret = titanDvaWebhookSigningSecret();
  if (!config || !secret) return NextResponse.json({ error: 'unavailable' }, { status: 404 });
  const signature = request.headers.get('paystack-signature');
  if (!signature) return NextResponse.json({ error: 'unauthorized' }, { status: 401 });
  if (Number(request.headers.get('content-length') ?? 0) > MAX_BODY_BYTES) return NextResponse.json({ error: 'too_large' }, { status: 413 });
  try {
    const raw = await readBody(request);
    if (!raw) return NextResponse.json({ error: 'too_large' }, { status: 413 });
    if (!validSignature(raw, signature, secret)) return NextResponse.json({ error: 'unauthorized' }, { status: 401 });
    let payload;
    try { payload = JSON.parse(raw.toString('utf8')); }
    catch { return NextResponse.json({ error: 'invalid_event' }, { status: 400 }); }
    if (payload?.event !== 'charge.success') return NextResponse.json({ received: true, ignored: true });
    if (typeof payload.data?.reference !== 'string' || !/^[A-Za-z0-9.=_-]{1,100}$/.test(payload.data.reference)) return NextResponse.json({ error: 'invalid_reference' }, { status: 400 });
    const db = createServiceClient({ requestTimeoutMs: 8000 });
    const { data, error } = await db.from('payments').select('id').eq('gateway','paystack')
      .eq('gateway_reference',payload.data.reference).limit(1);
    if (error || !Array.isArray(data)) return NextResponse.json({ error: 'retry' }, { status: 503 });
    // This isolated integration is reserved for certification. Never redirect
    // an ordinary reference to another provider credential or acknowledge it here.
    const result = await captureAuthenticatedTitanDvaCharge(db, new TitanDvaPaystack(config.provider), payload, data.length !== 0);
    if (result.status === 'complete') return NextResponse.json({ received: true });
    if (result.status === 'ordinary') return NextResponse.json({ error: 'ordinary_payment_route' }, { status: 409 });
    if (result.status !== 'receipt') return NextResponse.json({ error: 'retry' }, { status: 503 });
    if (!await applyTitanDvaReceipt(db, result)) return NextResponse.json({ error: 'retry' }, { status: 503 });
    return NextResponse.json({ received: true });
  } catch {
    return NextResponse.json({ error: 'retry' }, { status: 503 });
  }
}
