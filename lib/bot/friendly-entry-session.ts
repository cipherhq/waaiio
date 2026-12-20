import type { BotSession } from '@/lib/bot/bot-types';
import { isVerifyReportDraft, readVerifyState, verifyProtectedStep } from '@/lib/genuine/bot-routing';
import { isPayingSession } from '@/lib/messaging/customer-message-guard';
import { hasDvaEntryDraft } from '@/lib/bot/titan-dva/account-entry';

/** A public link may navigate a chat only when it does not own active work. */
export function friendlyEntrySessionIdle(session: BotSession | null | undefined): boolean {
  if (!session) return true;
  const data = session.session_data || {};
  if (data._pending_stop || data._pending_stop_choice || data._pending_language || data._pending_first_message
      || data._pending_language_switch || data._restart_pending || verifyProtectedStep(session)
      || isVerifyReportDraft(readVerifyState(session)) || hasDvaEntryDraft(session)
      || isPayingSession(session.current_step, data)) return false;
  if (!session.business_id) return true;
  return ['select_capability', 'greeting'].includes(session.current_step) && !data.active_capability
    && !data.booking_id && !data.order_id && !data.reservation_id && !data.invoice_id;
}
