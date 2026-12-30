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
 * It does nothing, not even the claim, unless both the Owner number and the live robot's token are
 * set: a robot whose alerts are switched off is never reported as stopped. Failures go to Sentry.
 */
import type { SupabaseClient } from '@supabase/supabase-js';
import { sendPlatformTemplate } from '@/lib/auth/platform-whatsapp';
import { logger } from '@/lib/logger';
import { reportFailure } from '@/lib/observability/report-failure';
import { STOPPED_TEMPLATE, stoppedTemplateParams } from './contract';

export type StoppedCheckOutcome = 'off' | 'none' | 'sent' | 'send_failed' | 'error' | 'timeout';

/** The longest the cron waits for the check before carrying on with its own work. */
export const STOPPED_CHECK_TIMEOUT_MS = 10_000;

function report(op: string, error: unknown) {
  reportFailure(error, { area: 'cron', op, job: 'business-health' });
}

export async function runRobotStoppedCheck(supabase: SupabaseClient): Promise<StoppedCheckOutcome> {
  try {
    const to = process.env.ROBOT_ALERT_WHATSAPP_TO;
    if (!to || !process.env.ROBOT_ALERT_TOKEN_LIVE_ROBOT?.trim()) return 'off';

    const { data, error } = await supabase.rpc('claim_robot_stopped_warning', { p_robot: 'live-robot' });
    if (error) {
      logger.error('[ROBOT-STOPPED] check failed', { code: error.code });
      report('robot_stopped.claim', error);
      return 'error';
    }
    if (!data) return 'none';

    const last = new Date(data as string);
    if (Number.isNaN(last.getTime())) {
      logger.error('[ROBOT-STOPPED] unreadable heartbeat time');
      report('robot_stopped.claim', new Error('unreadable heartbeat time'));
      return 'error';
    }
    const sent = await sendPlatformTemplate(to, STOPPED_TEMPLATE, stoppedTemplateParams(last), 'robot-alert');
    if (!sent) {
      logger.error('[ROBOT-STOPPED] WhatsApp warning not accepted');
      report('robot_stopped.send', new Error('WhatsApp warning not accepted'));
    }
    return sent ? 'sent' : 'send_failed';
  } catch (error) {
    logger.error('[ROBOT-STOPPED] check failed', error instanceof Error ? error.message : 'unknown');
    report('robot_stopped.run', error);
    return 'error';
  }
}

/**
 * The check with a time limit, for the cron: after `ms` the cron carries on and the outcome is
 * 'timeout' (reported to Sentry). Never throws.
 */
export async function runRobotStoppedCheckWithin(
  supabase: SupabaseClient, ms = STOPPED_CHECK_TIMEOUT_MS,
): Promise<StoppedCheckOutcome> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<'timeout'>(resolve => { timer = setTimeout(() => resolve('timeout'), ms); });
  try {
    const outcome = await Promise.race([runRobotStoppedCheck(supabase), timeout]);
    if (outcome === 'timeout') {
      logger.error('[ROBOT-STOPPED] check timed out');
      report('robot_stopped.timeout', new Error('robot stopped check timed out'));
    }
    return outcome;
  } catch {
    return 'error';
  } finally {
    clearTimeout(timer);
  }
}
