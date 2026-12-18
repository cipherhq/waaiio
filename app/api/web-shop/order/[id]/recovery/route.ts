import { randomUUID } from 'node:crypto';
import { NextRequest, NextResponse } from 'next/server';
import { createServiceClient } from '@/lib/supabase/service';
import { getRateLimitKey, rateLimitResponseAsync } from '@/lib/rate-limit';
import { newWebCode, normalisePhone, WEB_CODE_TTL_MS, webRecoveryCodeHash } from '@/lib/shop/web-checkout-code';
import { sendWhatsAppCode } from '@/lib/shop/web-checkout-otp-send';
import { managedRequestAllowed, bankRpc, managedTender, newReceiptSecret, receiptDigest, setReceiptCookie, uuidPattern } from '@/lib/shop/web-bank-service';

const neutral = (body: object, status = 200) => NextResponse.json(body, { status, headers: { 'Cache-Control': 'private, no-store' } });
const badCode = () => neutral({ error: 'Code expired or unavailable. Request a new one.' }, 400);

/** Recover a receipt using the original order's verified number. Never report whether a bare UUID or phone matched. */
export async function POST(request: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  if (!managedRequestAllowed(request)) return badCode();
  const limited = await rateLimitResponseAsync(getRateLimitKey(request, 'web-receipt-recovery'), 10, 60_000);
  if (limited) return limited;
  const { id } = await params;
  const body = await request.json().catch(() => ({}));
  const phone = normalisePhone(body?.phone);
  if (!uuidPattern.test(id) || !phone || !['send', 'check'].includes(body?.action)) return badCode();
  const service = createServiceClient();
  if (body.action === 'send') {
    // Same response shape and TTL for unavailable, wrong phone, budget exhausted, or sent.
    let tokenId: string = randomUUID();
    try {
      const tender = await managedTender(service, id);
      if (tender) {
        const code = newWebCode();
        const result = await bankRpc<{ token_id?: string } | null>(service, 'recovery_issue', {
          p_business: tender.business_id, p_order: tender.order_id, p_phone: phone,
          p_code_hash: webRecoveryCodeHash(tender.business_id, tender.order_id, phone, code),
          p_expires: new Date(Date.now() + WEB_CODE_TTL_MS).toISOString(),
        });
        if (result?.token_id && await sendWhatsAppCode(service, phone, code)) tokenId = result.token_id;
      }
    } catch { /* Neutral unavailable response, no phone or code logging. */ }
    return neutral({ tokenId, expiresIn: WEB_CODE_TTL_MS / 1000 });
  }
  const token = typeof body.tokenId === 'string' ? body.tokenId : '';
  const code = typeof body.code === 'string' ? body.code.trim() : '';
  if (!uuidPattern.test(token) || !/^\d{6}$/.test(code)) return badCode();
  try {
    const tender = await managedTender(service, id);
    if (!tender) return badCode();
    // Generate the receipt secret before the database verifies and rotates authority.
    const secret = newReceiptSecret();
    const result = await bankRpc<{ verified?: boolean } | null>(service, 'recovery_verify', {
      p_business: tender.business_id, p_order: tender.order_id, p_token: token, p_phone: phone,
      p_code_hash: webRecoveryCodeHash(tender.business_id, tender.order_id, phone, code), p_digest: receiptDigest(secret),
    });
    if (result?.verified !== true) return badCode();
    return setReceiptCookie(neutral({ verified: true }), tender.order_id, secret);
  } catch { return badCode(); }
}
