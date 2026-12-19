import { NextResponse, type NextRequest } from 'next/server';
import { createHmac, timingSafeEqual } from 'crypto';
import * as Sentry from '@sentry/nextjs';
import { managedAttempt } from '@/lib/shop/web-bank-card';
import { createServiceClient } from '@/lib/supabase/service';
import { processPaystackChargeSuccess, processPaystackChargeFailed, type SuccessOutcome } from '@/lib/payments/webhook-handler';
import { decryptToken } from '@/lib/encryption';
import { resolvePaymentOrigin } from '@/lib/payments/provider-adapters';

// Same limit as the other payment webhooks: confirmation now uploads media and waits for delivery (#1070).
export const maxDuration = 60;

// Terminal Paystack failure statuses — only these justify marking a payment failed
const PAYSTACK_TERMINAL_FAILURES = new Set(['failed', 'reversed', 'abandoned']);
// Terminal Flutterwave failure statuses
const FLUTTERWAVE_TERMINAL_FAILURES = new Set(['failed']);
// Non-terminal statuses — transaction may still settle (→ 503)
const PAYSTACK_TRANSIENT_STATUSES = new Set(['ongoing', 'pending', 'processing', 'queued']);
const FLUTTERWAVE_TRANSIENT_STATUSES = new Set(['pending']);

export async function POST(
  request: NextRequest,
  { params }: { params: Promise<{ businessId: string }> },
) {
  try {
    const { businessId } = await params;
    if (!businessId) {
      return NextResponse.json({ error: 'Missing businessId' }, { status: 400 });
    }

    const rawBody = await request.text();
    const supabase = createServiceClient();

    // Look up BYO credentials — deployment safety for M443
    let creds: { secret_key: string | null; gateway: string; webhook_secret_hash: string | null } | null = null;
    {
      const { data, error } = await supabase
        .from('business_payment_credentials')
        .select('secret_key, gateway, webhook_secret_hash')
        .eq('business_id', businessId)
        .eq('is_active', true)
        .maybeSingle();

      if (error) {
        // Column may not exist (M443 not yet applied) — try without webhook_secret_hash
        const { data: fallback, error: fallbackError } = await supabase
          .from('business_payment_credentials')
          .select('secret_key, gateway')
          .eq('business_id', businessId)
          .eq('is_active', true)
          .maybeSingle();

        if (fallbackError || !fallback) {
          Sentry.captureMessage('BYO webhook: credential lookup failed', {
            level: 'error',
            extra: { businessId, errorMessage: error.message },
          });
          return NextResponse.json({ error: 'Provider temporarily unavailable' }, { status: 503 });
        }

        if (fallback.gateway === 'flutterwave') {
          Sentry.captureMessage('BYO webhook: webhook_secret_hash column unavailable', {
            level: 'error',
            extra: { businessId },
          });
          return NextResponse.json({ error: 'Provider temporarily unavailable' }, { status: 503 });
        }

        creds = { secret_key: fallback.secret_key, gateway: fallback.gateway, webhook_secret_hash: null };
      } else {
        creds = data;
      }
    }

    if (!creds) {
      return NextResponse.json({ error: 'No active BYO credentials' }, { status: 404 });
    }

    let decryptedKey: string | null = null;
    if (creds.secret_key) {
      decryptedKey = decryptToken(creds.secret_key);
      if (!decryptedKey) {
        return NextResponse.json({ error: 'Invalid BYO credentials' }, { status: 400 });
      }
    }

    // ── Signature verification ──
    if (creds.gateway === 'paystack') {
      if (!decryptedKey) {
        return NextResponse.json({ error: 'Invalid BYO credentials' }, { status: 400 });
      }
      const signature = request.headers.get('x-paystack-signature') || '';
      const hash = createHmac('sha512', decryptedKey).update(rawBody).digest('hex');
      try {
        if (!timingSafeEqual(Buffer.from(hash), Buffer.from(signature))) {
          return NextResponse.json({ error: 'Invalid signature' }, { status: 401 });
        }
      } catch {
        return NextResponse.json({ error: 'Invalid signature' }, { status: 401 });
      }
    } else if (creds.gateway === 'flutterwave') {
      if (!creds.webhook_secret_hash) {
        return NextResponse.json({ error: 'Flutterwave webhook secret not configured' }, { status: 400 });
      }
      const decryptedHash = decryptToken(creds.webhook_secret_hash);
      if (!decryptedHash) {
        return NextResponse.json({ error: 'Invalid webhook secret' }, { status: 400 });
      }
      const verifHash = request.headers.get('verif-hash') || '';
      if (!verifHash) {
        return NextResponse.json({ error: 'Missing verification hash' }, { status: 400 });
      }
      try {
        if (!timingSafeEqual(Buffer.from(verifHash), Buffer.from(decryptedHash))) {
          return NextResponse.json({ error: 'Invalid signature' }, { status: 400 });
        }
      } catch {
        return NextResponse.json({ error: 'Invalid signature' }, { status: 400 });
      }
      if (!decryptedKey) {
        return NextResponse.json({ error: 'Invalid BYO credentials' }, { status: 400 });
      }
    } else {
      return NextResponse.json({ error: 'Unsupported gateway' }, { status: 400 });
    }

    let body: Record<string, unknown>;
    try {
      body = JSON.parse(rawBody);
    } catch {
      return NextResponse.json({ error: 'Invalid JSON' }, { status: 400 });
    }

    const event = body.event as string;
    const data = body.data as Record<string, unknown>;
    const reference = creds.gateway === 'flutterwave'
      ? (data.tx_ref as string)
      : (data.reference as string);

    if (!reference) {
      return NextResponse.json({ received: true });
    }

    const { data: payment } = await supabase
      .from('payments')
      .select('id, status, amount, currency, gateway, metadata')
      .eq('gateway_reference', reference)
      .eq('business_id', businessId)
      .maybeSingle();

    if (!payment) {
      return NextResponse.json({ received: true });
    }

    // This endpoint is signed and verified with the merchant's own provider key,
    // so it may only act on payments created on the merchant's own account
    // (origin 'byo') for this business and gateway. Payments created on Waaiio's
    // account or through a connected split are confirmed by the platform webhooks.
    const paymentMeta = (payment.metadata || {}) as Record<string, unknown>;
    const byoBusinessId = paymentMeta.byo_business_id as string | undefined;
    if (
      resolvePaymentOrigin(paymentMeta) !== 'byo'
      || payment.gateway !== creds.gateway
      || (byoBusinessId && byoBusinessId !== businessId)
    ) {
      Sentry.captureMessage('BYO webhook: payment is not a BYO payment for this business', {
        level: 'warning',
        extra: { businessId, paymentId: payment.id },
      });
      return NextResponse.json({ received: true });
    }

    // Fast-path dedup read
    const eventId = `byo:${businessId}:${event}:${reference}`;
    const { data: existingEvent } = await supabase
      .from('processed_webhook_events')
      .select('event_id')
      .eq('event_id', eventId)
      .maybeSingle();

    if (existingEvent) {
      return NextResponse.json({ received: true, duplicate: true });
    }

    const managed = await managedAttempt(supabase, payment.id);
    if (managed) {
      // BYO signature proves the event origin. The managed adapter additionally
      // verifies its exact frozen account, reference, amount and currency.
      const { reconcilePayment } = await import('@/lib/payments/reconcile');
      const result = await reconcilePayment(supabase, payment.id, 'webhook');
      if (!result.acknowledgeSuccess) return NextResponse.json({ error: 'Provider verification temporarily unavailable' }, { status: 503 });
      await supabase.from('processed_webhook_events').upsert({ event_id: eventId, gateway: 'byo', event_type: `byo_${event}`, processed_at: new Date().toISOString() }, { onConflict: 'event_id', ignoreDuplicates: true });
      return NextResponse.json({ received: true });
    }

    const verifyResult = await verifyWithProviderServerSide(
      creds.gateway, data, reference, payment, decryptedKey!,
    );

    if (verifyResult.transient) {
      return NextResponse.json({ error: 'Provider verification temporarily unavailable' }, { status: 503 });
    }

    if (verifyResult.configError) {
      Sentry.captureMessage('BYO webhook: provider credential error', {
        level: 'error',
        extra: { businessId, reference, reason: verifyResult.reason, paymentId: payment.id },
      });
      return NextResponse.json({ received: true });
    }

    // P1-A: scope for all handler calls
    const scope = { paymentId: payment.id, businessId };

    if (event === 'charge.success' || event === 'charge.completed') {
      if (!verifyResult.success) {
        const ps = verifyResult.providerStatus || '';
        const isTerminalFailure = creds.gateway === 'flutterwave'
          ? FLUTTERWAVE_TERMINAL_FAILURES.has(ps)
          : PAYSTACK_TERMINAL_FAILURES.has(ps);

        if (isTerminalFailure) {
          // Provider confirms a terminal failure — mark payment failed and fall through to dedup
          const { data: failedRows, error: failUpdateErr } = await supabase
            .from('payments')
            .update({ status: 'failed', gateway_status: verifyResult.reason })
            .eq('id', payment.id)
            .eq('business_id', businessId)
            .in('status', ['pending'])
            .select('id');

          if (failUpdateErr) {
            // DB error — return retryable without dedup row so provider can redeliver
            Sentry.captureException(new Error('BYO webhook: terminal-failure update failed'), {
              extra: { businessId, paymentId: payment.id, reference, dbError: failUpdateErr.message },
            });
            return NextResponse.json({ error: 'Database error' }, { status: 503 });
          }

          if (!failedRows || failedRows.length === 0) {
            // Zero rows — conditional UPDATE did not match. Re-read to confirm terminal state
            // before writing dedup (do not assume terminal without verification).
            const TERMINAL_STATES = new Set(['success', 'failed', 'refunded']);
            const { data: reread, error: rereadErr } = await supabase
              .from('payments')
              .select('status')
              .eq('id', payment.id)
              .eq('business_id', businessId)
              .single();

            if (rereadErr || !reread) {
              Sentry.captureMessage('BYO webhook: terminal-failure zero-row update, re-read failed', {
                level: 'error',
                extra: { businessId, paymentId: payment.id, reference, rereadError: rereadErr?.message },
              });
              return NextResponse.json({ error: 'Database error' }, { status: 503 });
            }

            if (!TERMINAL_STATES.has(reread.status)) {
              // Payment is not in a terminal state — return retryable so provider can redeliver
              Sentry.captureMessage('BYO webhook: terminal-failure zero-row update, payment not terminal', {
                level: 'warning',
                extra: { businessId, paymentId: payment.id, reference, currentStatus: reread.status },
              });
              return NextResponse.json({ error: 'Payment state unresolved' }, { status: 503 });
            }
            // Payment confirmed terminal — safe to fall through to dedup
          }
          // Skip the success handler — fall through to dedup write
        } else {
          // Integrity / unverified outcome — do NOT change payment status.
          // Only update gateway_status on payments that are still pending.
          // If the payment is already finalized (status != 'pending'), record
          // a Sentry anomaly and leave both status and gateway_status untouched.
          const { data: updatedRows } = await supabase
            .from('payments')
            .update({ gateway_status: verifyResult.reason })
            .eq('id', payment.id)
            .eq('business_id', businessId)
            .in('status', ['pending'])
            .select('id');

          if (!updatedRows || updatedRows.length === 0) {
            // Payment already finalized — record anomaly but do not overwrite
            Sentry.captureMessage('BYO webhook: integrity outcome on already-finalized payment — no update applied', {
              level: 'warning',
              extra: {
                businessId,
                paymentId: payment.id,
                reference,
                reason: verifyResult.reason,
                existingStatus: payment.status,
              },
            });
          } else {
            Sentry.captureMessage('BYO webhook: integrity/unverified outcome — payment status unchanged', {
              level: 'error',
              extra: { businessId, paymentId: payment.id, reference, reason: verifyResult.reason },
            });
          }
          // NO dedup row — allow provider retry on redelivery
          return NextResponse.json({ received: true });
        }
      } else {
        const outcome = await processPaystackChargeSuccess(
          verifyResult.verifiedData!, reference, supabase, scope,
        );

        // Exhaustive outcome handling — every SuccessOutcome must be addressed
        switch (outcome) {
          case 'finalized':
          case 'already_finalized':
          case 'late_recorded': // late payment part 2 (S10): recorded once, never redelivered
            break; // fall through to dedup write below
          case 'incomplete':
          case 'retryable': // late payment part 2 (S10): not recorded, provider redelivers
            return NextResponse.json({ error: 'Finalization incomplete' }, { status: 503 });
          case 'amount_mismatch':
            return NextResponse.json({ received: true }); // NO dedup row
          default: {
            const _exhaustive: never = outcome;
            throw new Error(`Unhandled SuccessOutcome: ${_exhaustive}`);
          }
        }
      }
    } else if (event === 'charge.failed') {
      const ps = verifyResult.providerStatus || '';

      if (ps === 'success' || ps === 'successful') {
        return NextResponse.json({ received: true });
      }

      const isTerminal = creds.gateway === 'flutterwave'
        ? FLUTTERWAVE_TERMINAL_FAILURES.has(ps)
        : PAYSTACK_TERMINAL_FAILURES.has(ps);

      if (!isTerminal) {
        return NextResponse.json({ error: 'Provider verification temporarily unavailable' }, { status: 503 });
      }

      try {
        await processPaystackChargeFailed(
          { gateway_response: verifyResult.reason || ps },
          reference, supabase, scope,
        );
      } catch (failErr) {
        // DB or scoped-update error — return retryable without dedup row
        Sentry.captureException(failErr, {
          extra: { businessId, reference, event: 'charge.failed', component: 'byo-webhook' },
        });
        return NextResponse.json({ error: 'Processing failed' }, { status: 503 });
      }
    }

    // Processing succeeded — write dedup
    const { error: dedupErr } = await supabase
      .from('processed_webhook_events')
      .upsert(
        { event_id: eventId, gateway: 'byo', event_type: `byo_${event}`, processed_at: new Date().toISOString() },
        { onConflict: 'event_id', ignoreDuplicates: true },
      );
    if (dedupErr) {
      // Non-fatal: payment is already processed. Log for idempotency monitoring.
      Sentry.captureMessage('BYO webhook: dedup upsert failed — idempotency at risk', {
        level: 'error',
        extra: { businessId, eventId, errorMessage: dedupErr.message },
      });
    }

    return NextResponse.json({ received: true });
  } catch (err) {
    Sentry.captureException(err, { tags: { component: 'byo-webhook' } });
    return NextResponse.json({ error: 'Internal error' }, { status: 500 });
  }
}

interface VerifyResult {
  success: boolean;
  transient?: boolean;
  configError?: boolean;
  reason?: string;
  providerStatus?: string;
  verifiedData?: Record<string, unknown>;
}

async function verifyWithProviderServerSide(
  gateway: string,
  webhookData: Record<string, unknown>,
  reference: string,
  payment: { id: string; amount: number; currency: string },
  decryptedKey: string,
): Promise<VerifyResult> {
  try {
    if (gateway === 'paystack') {
      const response = await fetch(
        `https://api.paystack.co/transaction/verify/${encodeURIComponent(reference)}`,
        { headers: { Authorization: `Bearer ${decryptedKey}` }, signal: AbortSignal.timeout(15000) },
      );

      if (!response.ok) {
        if (response.status === 429 || response.status >= 500) return { success: false, transient: true, reason: `paystack_verify_http_${response.status}` };
        if (response.status === 401 || response.status === 403) return { success: false, configError: true, reason: `paystack_verify_http_${response.status}` };
        return { success: false, reason: `paystack_verify_http_${response.status}` };
      }

      const result = await response.json();
      const providerStatus = (result.data?.status as string) || 'unknown';

      if (PAYSTACK_TRANSIENT_STATUSES.has(providerStatus)) return { success: false, transient: true, reason: `paystack_verify_status_${providerStatus}`, providerStatus };
      if (providerStatus !== 'success') return { success: false, reason: `paystack_verify_status_${providerStatus}`, providerStatus };

      const verifiedKobo = result.data.amount as number;
      const expectedKobo = Math.round(payment.amount * 100);
      if (verifiedKobo !== expectedKobo) return { success: false, reason: 'amount_mismatch' };

      const verifiedCurrency = ((result.data.currency as string) || '').toUpperCase();
      if (verifiedCurrency !== (payment.currency || '').toUpperCase()) return { success: false, reason: 'currency_mismatch' };
      if (result.data.reference !== reference) return { success: false, reason: 'reference_mismatch' };

      const psAuth = result.data.authorization as Record<string, unknown> | undefined;
      // authorization_code/reusable let a reusable card be saved on the merchant's own
      // account (#1065); persistence goes through the allowlisted M544 RPC only.
      const sanitizedAuth = psAuth ? {
        last4: psAuth.last4, brand: psAuth.brand, country_code: psAuth.country_code,
        bin: psAuth.bin, exp_month: psAuth.exp_month, exp_year: psAuth.exp_year,
        card_type: psAuth.card_type, bank: psAuth.bank,
        authorization_code: psAuth.authorization_code, reusable: psAuth.reusable,
      } : undefined;

      return {
        success: true, providerStatus: 'success',
        verifiedData: {
          reference: result.data.reference, id: result.data.id,
          amount: result.data.amount, currency: verifiedCurrency,
          status: 'success', channel: result.data.channel,
          fees: result.data.fees, authorization: sanitizedAuth,
          customer: result.data.customer,
        },
      };
    }

    if (gateway === 'flutterwave') {
      const txId = webhookData.id as number;
      if (!txId) return { success: false, reason: 'missing_transaction_id' };

      const response = await fetch(
        `https://api.flutterwave.com/v3/transactions/${txId}/verify`,
        { headers: { Authorization: `Bearer ${decryptedKey}` }, signal: AbortSignal.timeout(15000) },
      );

      if (!response.ok) {
        if (response.status === 429 || response.status >= 500) return { success: false, transient: true, reason: `flutterwave_verify_http_${response.status}` };
        if (response.status === 401 || response.status === 403) return { success: false, configError: true, reason: `flutterwave_verify_http_${response.status}` };
        return { success: false, reason: `flutterwave_verify_http_${response.status}` };
      }

      const result = await response.json();
      const providerStatus = (result.data?.status as string) || 'unknown';

      if (FLUTTERWAVE_TRANSIENT_STATUSES.has(providerStatus)) return { success: false, transient: true, reason: `flutterwave_verify_status_${providerStatus}`, providerStatus };
      if (providerStatus !== 'successful') return { success: false, reason: `flutterwave_verify_status_${providerStatus}`, providerStatus };

      const verifiedMinor = Math.round((result.data.amount as number) * 100);
      const expectedMinor = Math.round(payment.amount * 100);
      if (verifiedMinor !== expectedMinor) return { success: false, reason: 'amount_mismatch' };

      const verifiedCurrency = ((result.data.currency as string) || '').toUpperCase();
      if (verifiedCurrency !== (payment.currency || '').toUpperCase()) return { success: false, reason: 'currency_mismatch' };
      if (result.data.tx_ref !== reference) return { success: false, reason: 'reference_mismatch' };

      const fwData = result.data as Record<string, unknown>;
      const fwCard = fwData.card as Record<string, unknown> | undefined;
      const fwCustomer = fwData.customer as Record<string, unknown> | undefined;

      return {
        success: true, providerStatus: 'successful',
        verifiedData: {
          reference: fwData.tx_ref, id: fwData.id,
          amount: Math.round((fwData.amount as number) * 100),
          currency: verifiedCurrency, status: 'success',
          channel: fwData.payment_type,
          fees: Math.round(((fwData.app_fee as number) || 0) * 100),
          authorization: fwCard ? {
            last4: fwCard.last_4digits, brand: fwCard.type, country_code: fwCard.country,
          } : undefined,
          customer: fwCustomer ? {
            email: fwCustomer.email, phone: fwCustomer.phone_number,
          } : undefined,
        },
      };
    }

    return { success: false, reason: 'unsupported_gateway' };
  } catch {
    return { success: false, transient: true, reason: 'verify_network_error' };
  }
}
