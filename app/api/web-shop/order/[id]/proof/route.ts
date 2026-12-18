import { createHash } from 'node:crypto';
import sharp from 'sharp';
import { NextRequest, NextResponse } from 'next/server';
import { createServiceClient } from '@/lib/supabase/service';
import { getRateLimitKey, rateLimitResponseAsync } from '@/lib/rate-limit';
import { webBankSenderHash } from '@/lib/shop/web-checkout-code';
import { managedRequestAllowed, bankRpc, managedAccess, managedScope, uuidPattern } from '@/lib/shop/web-bank-service';

const BUCKET = 'web-bank-proof';
const MAX_BYTES = 10 * 1024 * 1024;
const MAX_PIXELS = 40_000_000;
const ALLOWED = new Set(['image/jpeg', 'image/png', 'image/webp', 'image/heic']);
const reply = (body: object, status = 200) => NextResponse.json(body, { status, headers: { 'Cache-Control': 'private, no-store' } });
const unavailable = () => reply({ error: 'Proof could not be submitted. Check the payment deadline and try again.' }, 409);
const isUuid = (v: unknown): v is string => typeof v === 'string' && uuidPattern.test(v);

async function decodedMime(bytes: Buffer): Promise<string | null> {
  try {
    const image = sharp(bytes, { failOn: 'error', limitInputPixels: MAX_PIXELS, animated: true });
    const info = await image.metadata();
    if (!info.width || !info.height || info.width * info.height > MAX_PIXELS) return null;
    const mime = info.format === 'heif' && info.compression === 'hevc' ? 'image/heic' : `image/${info.format}`;
    if (!ALLOWED.has(mime)) return null;
    // Decode the actual image, including all frames, under a finite pixel limit.
    await image.raw().toBuffer();
    return mime;
  } catch { return null; }
}

/** Private, purpose-bound proof intent and finalization. The browser never supplies trusted file evidence. */
export async function POST(request: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  if (!managedRequestAllowed(request)) return reply({ error: 'Invalid request' }, 403);
  const { id } = await params;
  const limited = await rateLimitResponseAsync(getRateLimitKey(request, 'web-bank-proof'), 20, 60_000);
  if (limited) return limited;
  if (!uuidPattern.test(id)) return reply({ error: 'Order not found' }, 404);
  const body = await request.json().catch(() => ({}));
  try {
    const service = createServiceClient();
    const access = await managedAccess(service, request, id);
    if (access.kind !== 'managed') return reply({ error: 'Order not found' }, 404);
    if (access.status.method !== 'bank_transfer' || !access.status.offer_id || body.revision !== access.status.revision
      || body.offerId !== access.status.offer_id || !isUuid(body.requestId)) return unavailable();
    const offerId = access.status.offer_id;
    const scope = { ...managedScope(access.tender, access.digest), p_revision: access.status.revision, p_offer: offerId };
    const bucket = service.storage.from(BUCKET);
    const prefix = `${access.tender.business_id}/${access.tender.order_id}/${offerId}/`;
    if (body.action === 'upload') {
      if (!ALLOWED.has(body.mime) || !Number.isInteger(body.bytes) || body.bytes < 1 || body.bytes > MAX_BYTES) return reply({ error: 'Choose a JPEG, PNG, WebP or HEIC image up to 10 MiB' }, 400);
      const grant = await service.rpc('svc_web_bank_upload_admit_650', {
        ...scope, p_request: body.requestId, p_sender_hash: webBankSenderHash(access.tender.verified_phone), p_mime: body.mime, p_bytes: body.bytes,
      });
      const intent = grant.error ? null : grant.data as { upload_id: string; path: string; expires_at: string; provider_grant_until: string } | null;
      if (!intent || !isUuid(intent.upload_id) || intent.path !== prefix + intent.upload_id) return unavailable();
      const signed = await bucket.createSignedUploadUrl(intent.path, { upsert: false });
      if (signed.error || !signed.data?.token || Date.parse(intent.expires_at) <= Date.now()
        || !(Date.now() + 2 * 60 * 60 * 1000 <= Date.parse(intent.provider_grant_until))) return unavailable();
      return reply({ uploadId: intent.upload_id, path: intent.path, token: signed.data.token, expiresAt: intent.expires_at });
    }
    if (body.action !== 'accept') return reply({ error: 'Choose a proof type' }, 400);
    const evidence = { p_request: body.requestId, p_reference: null as string | null, p_upload: null as string | null,
      p_lease: null as string | null, p_object: null as string | null, p_version: null as string | null,
      p_content_digest: null as string | null, p_actual_mime: null as string | null, p_actual_bytes: null as number | null };
    if (typeof body.reference === 'string' && body.reference.trim()) {
      const reference = body.reference.trim();
      if (reference.length > 128 || /[\u0000-\u001f\u007f]/.test(reference) || body.uploadId != null) return reply({ error: 'Enter a valid transfer reference' }, 400);
      evidence.p_reference = reference;
    } else {
      if (!isUuid(body.uploadId) || !isUuid(body.leaseId)) return reply({ error: 'Missing uploaded proof' }, 400);
      const path = prefix + body.uploadId;
      // Accepted immutable files may be replayed after the deadline. The DB still checks
      // the exact request, lease, file identity, version and digest against accepted evidence.
      if (!access.status.accepted_proof_id) {
        const lease = await bankRpc<{ path: string } | null>(service, 'upload_lease', { ...scope, p_upload: body.uploadId, p_lease: body.leaseId });
        if (!lease || lease.path !== path) return unavailable();
      }
      const before = await bucket.info(path);
      if (before.error || !before.data || !isUuid(before.data.id) || !before.data.version
        || typeof before.data.size !== 'number' || before.data.size < 1 || before.data.size > MAX_BYTES) return unavailable();
      const file = await bucket.download(path);
      if (file.error || !file.data || file.data.size !== before.data.size) return unavailable();
      const bytes = Buffer.from(await file.data.arrayBuffer());
      const mime = await decodedMime(bytes);
      if (!mime || before.data.contentType !== mime) return reply({ error: 'Choose a valid image of the declared type' }, 400);
      const after = await bucket.info(path);
      if (after.error || after.data?.id !== before.data.id || after.data.version !== before.data.version
        || after.data.size !== before.data.size || after.data.contentType !== mime) return unavailable();
      Object.assign(evidence, { p_upload: body.uploadId, p_lease: body.leaseId, p_object: before.data.id,
        p_version: before.data.version, p_content_digest: createHash('sha256').update(bytes).digest('hex'),
        p_actual_mime: mime, p_actual_bytes: bytes.length });
    }
    const accepted = await bankRpc<{ proof_id: string; accepted_at: string } | null>(service, 'proof_accept', { ...scope, ...evidence });
    return accepted?.proof_id ? reply({ accepted: true, proofId: accepted.proof_id }) : unavailable();
  } catch { return unavailable(); }
}
