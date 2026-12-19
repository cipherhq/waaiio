import { logger } from '@/lib/logger';
import { isStagingTestMode } from '@/lib/staging-test-mode';

const VOICE_DIAGNOSTIC_EVENTS = [
  'provider_key_unavailable', 'budget_exhausted', 'selection_required',
  'reservation_ok', 'reservation_denied', 'reservation_invalid', 'selection_stale',
  'provider_ineligible', 'shared_dispatch_denied', 'download_ok', 'download_too_large',
  'download_unavailable', 'media_invalid', 'provider_begin_denied', 'provider_begin_ok',
  'provider_started', 'provider_http_error', 'provider_transport_error',
  'provider_timeout', 'provider_invalid_response', 'provider_text_received',
  'protected_input', 'settlement_failed', 'settlement_fallback', 'settlement_accepted',
] as const;

type VoiceDiagnosticEvent = typeof VOICE_DIAGNOSTIC_EVENTS[number];

/** Synthetic staging verification only. The root logger receives fixed enums and
 * optionally an HTTP status; no request context or customer/provider content. */
export function logVoiceDiagnostic(event: VoiceDiagnosticEvent, status?: number): void {
  if (process.env.WAAIIO_ENVIRONMENT !== 'staging' || !isStagingTestMode()
      || !VOICE_DIAGNOSTIC_EVENTS.includes(event)) return;
  if (event === 'provider_http_error' && typeof status === 'number'
      && Number.isInteger(status) && status >= 100 && status <= 599) {
    logger.info('[VOICE-DIAGNOSTIC]', event, status);
    return;
  }
  logger.info('[VOICE-DIAGNOSTIC]', event);
}
