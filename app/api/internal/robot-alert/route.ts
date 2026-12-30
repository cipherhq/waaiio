import { NextResponse, type NextRequest } from 'next/server';
import { hasBearerSecret } from '@/lib/cron-auth';
import { createServiceClient } from '@/lib/supabase/service';
import { sendPlatformTemplate } from '@/lib/auth/platform-whatsapp';
import { logger } from '@/lib/logger';
import { FAILED_TEMPLATE, failedTemplateParams, parseAlertBody, type Robot } from '@/lib/robot-alert/contract';

/**
 * POST /api/internal/robot-alert (#1666 r5 S11): the live app robot and the conversation tester
 * (#1665) report here from GitHub Actions; a failed run becomes one WhatsApp to the Owner from
 * Waaiio's platform number.
 *
 * - (a) One bearer token per robot, compared in constant time. The matched token decides the robot;
 *   an unset or empty token variable never matches (that robot is off). No token → 401, no detail.
 * - (b) The body is a fixed allowlist (lib/robot-alert/contract.ts); anything else → 400.
 * - (c) `failed` → at most one platform template send, flow type `robot-alert`, platform scope (no
 *   business is ever charged). The live robot's `failed` and `heartbeat` both record a heartbeat.
 * - (d) At most 3 sends per robot per rolling 24 hours, admitted in the database (M719) so the cap
 *   holds across serverless calls. A capped call is logged and answered like a sent one.
 * - (f) Answers only `{ ok: true }` or an error status; never the number or send details. Staging
 *   and preview have none of these variables, so there the route always refuses.
 * POST only: other methods get 405 from Next.js.
 */
export const dynamic = 'force-dynamic';

const MAX_BODY_BYTES = 2048;

function robotFor(request: NextRequest): Robot | null {
  if (hasBearerSecret(request, process.env.ROBOT_ALERT_TOKEN_LIVE_ROBOT)) return 'live-robot';
  if (hasBearerSecret(request, process.env.ROBOT_ALERT_TOKEN_CONVO_TESTER)) return 'convo-tester';
  return null;
}

const fail = (status: number) => NextResponse.json({ error: status === 401 ? 'Unauthorized' : 'Request refused' }, { status });

export async function POST(request: NextRequest) {
  const robot = robotFor(request);
  if (!robot) return fail(401);

  const to = process.env.ROBOT_ALERT_WHATSAPP_TO;
  if (!to) return fail(503);

  const text = await request.text().catch(() => '');
  if (!text || Buffer.byteLength(text) > MAX_BODY_BYTES) return fail(400);
  let raw: unknown;
  try { raw = JSON.parse(text); } catch { return fail(400); }
  const body = parseAlertBody(robot, raw);
  if (!body) return fail(400);

  const supabase = createServiceClient();

  if (robot === 'live-robot') {
    const { error } = await supabase.rpc('record_robot_heartbeat', { p_robot: robot });
    if (error) {
      logger.error('[ROBOT-ALERT] heartbeat not recorded', { robot, code: error.code });
      return fail(503);
    }
  }
  if (body.status === 'heartbeat') return NextResponse.json({ ok: true });

  const { data: admitted, error } = await supabase.rpc('admit_robot_alert', { p_robot: robot, p_kind: 'failed' });
  if (error) {
    logger.error('[ROBOT-ALERT] admission failed', { robot, code: error.code });
    return fail(503);
  }
  if (admitted !== true) {
    logger.warn('[ROBOT-ALERT] send cap reached, alert not sent', { robot, failed: body.failed, total: body.total });
    return NextResponse.json({ ok: true });
  }

  let sent = false;
  try {
    sent = await sendPlatformTemplate(to, FAILED_TEMPLATE, failedTemplateParams(robot, body), 'robot-alert');
  } catch {
    sent = false;
  }
  if (!sent) {
    logger.error('[ROBOT-ALERT] WhatsApp alert not accepted', { robot });
    return fail(502);
  }
  return NextResponse.json({ ok: true });
}
