/**
 * Daily "robot stopped" check (#1666 r5 F7, S11 e; CTO C1 answer): run from the existing
 * /api/cron/business-health job. Live robot only: the conversation tester runs after releases
 * and is never checked for silence.
 *
 * M719's claim_robot_stopped_warning decides, in one locked step, whether a warning is due (a
 * heartbeat older than 30 hours that was not already warned for, within the send cap) and records
 * it, so the same gap is never warned twice. This module then sends the "stopped" template once.
 *
 * Never throws and returns only an outcome word, so it can never change the cron's own result.
 * Without ROBOT_ALERT_WHATSAPP_TO (staging and preview) it does nothing, not even the claim.
 */
import type { SupabaseClient } from '@supabase/supabase-js';
import { sendPlatformTemplate } from '@/lib/auth/platform-whatsapp';
import { logger } from '@/lib/logger';
import { STOPPED_TEMPLATE, stoppedTemplateParams } from './contract';

export type StoppedCheckOutcome = 'off' | 'none' | 'sent' | 'send_failed' | 'error';

export async function runRobotStoppedCheck(supabase: SupabaseClient): Promise<StoppedCheckOutcome> {
  try {
    const to = process.env.ROBOT_ALERT_WHATSAPP_TO;
    if (!to) return 'off';

    const { data, error } = await supabase.rpc('claim_robot_stopped_warning', { p_robot: 'live-robot' });
    if (error) {
      logger.error('[ROBOT-STOPPED] check failed', { code: error.code });
      return 'error';
    }
    if (!data) return 'none';

    const last = new Date(data as string);
    if (Number.isNaN(last.getTime())) {
      logger.error('[ROBOT-STOPPED] unreadable heartbeat time');
      return 'error';
    }
    const sent = await sendPlatformTemplate(to, STOPPED_TEMPLATE, stoppedTemplateParams(last), 'robot-alert');
    if (!sent) logger.error('[ROBOT-STOPPED] WhatsApp warning not accepted');
    return sent ? 'sent' : 'send_failed';
  } catch (error) {
    logger.error('[ROBOT-STOPPED] check failed', error instanceof Error ? error.message : 'unknown');
    return 'error';
  }
}
