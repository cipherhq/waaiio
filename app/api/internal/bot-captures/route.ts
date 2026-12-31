import { NextResponse, type NextRequest } from 'next/server';
import { hasBearerSecret } from '@/lib/cron-auth';
import { isStagingServer } from '@/lib/bot-capture/capture-switch';
import { inSubRange, normalisePhone, type ReservedSubRange } from '@/lib/bot-capture/reserved-range';
import { createServiceClient } from '@/lib/supabase/service';
import { logger } from '@/lib/logger';

/**
 * POST /api/internal/bot-captures (#1665 r7 S5): the staging chat robots read back the WhatsApp
 * replies the staging capture switch stored instead of sending (M720). Ships in every build; answers
 * only on staging. Checks, in this order:
 *
 * 1. Not the staging server (the same hard-coded Supabase-ref check as the capture switch, S2;
 *    no env flag can open it) → 404, before any token is looked at, so a production probe cannot
 *    tell whether a token is valid.
 * 2. The two read tokens are not both set, or are equal → 503: the endpoint refuses to serve at all.
 * 3. One bearer token per robot, compared in constant time (`hasBearerSecret`). The matched token
 *    decides the robot; no match → 401.
 * 4. Body `{ phone, since?, after_id? }` (JSON, at most 1 KB). The phone is normalised once
 *    (`normalisePhone`); that same value is checked against the robot's own sub-range (convo-tester
 *    0100–0189, live-robot 0190–0199; anything else → 403) and used for the exact-match lookup.
 *    No list, pattern or wildcard parameter exists. A malformed body → 400.
 * 5. Returns `{ captures }` for that one number: rows after `after_id` and, when given, captured at
 *    or after `since`, oldest first, at most 200 per call (page with the last row's id).
 * POST keeps the number out of URLs and access logs. Other methods get 405 from Next.js.
 */
export const dynamic = 'force-dynamic';

const READ_TOKEN_ENV: Record<ReservedSubRange, string> = {
  'convo-tester': 'BOT_CAPTURE_READ_TOKEN_CONVO_TESTER',
  'live-robot': 'BOT_CAPTURE_READ_TOKEN_LIVE_ROBOT',
};

const MAX_BODY_BYTES = 1024;

const refuse = (status: 400 | 401 | 403 | 404 | 503) =>
  NextResponse.json({ error: status === 404 ? 'Not found' : status === 401 ? 'Unauthorized' : 'Request refused' },
    { status, headers: { 'Cache-Control': 'no-store' } });

const blank = (v: string | undefined) => !v || !v.trim();

function robotFor(request: NextRequest, tokens: Record<ReservedSubRange, string>): ReservedSubRange | null {
  if (hasBearerSecret(request, tokens['convo-tester'])) return 'convo-tester';
  if (hasBearerSecret(request, tokens['live-robot'])) return 'live-robot';
  return null;
}

interface ReadRequest { phone: string; since: string | null; afterId: number }

function parseBody(raw: unknown): ReadRequest | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const { phone, since, after_id: afterId, ...rest } = raw as Record<string, unknown>;
  if (Object.keys(rest).length > 0 || typeof phone !== 'string') return null;
  if (since !== undefined && (typeof since !== 'string' || !Number.isFinite(Date.parse(since)))) return null;
  if (afterId !== undefined && !(Number.isSafeInteger(afterId) && (afterId as number) >= 0)) return null;
  return { phone, since: since === undefined ? null : new Date(since as string).toISOString(), afterId: (afterId as number | undefined) ?? 0 };
}

export async function POST(request: NextRequest) {
  if (!isStagingServer()) return refuse(404);

  const tokens = {
    'convo-tester': process.env[READ_TOKEN_ENV['convo-tester']] ?? '',
    'live-robot': process.env[READ_TOKEN_ENV['live-robot']] ?? '',
  };
  if (blank(tokens['convo-tester']) || blank(tokens['live-robot']) || tokens['convo-tester'] === tokens['live-robot']) {
    logger.error('[BOT-CAPTURE] read-back refused: the two read tokens must both be set and differ');
    return refuse(503);
  }

  const robot = robotFor(request, tokens);
  if (!robot) return refuse(401);

  const text = await request.text().catch(() => '');
  if (!text || Buffer.byteLength(text) > MAX_BODY_BYTES) return refuse(400);
  let raw: unknown;
  try { raw = JSON.parse(text); } catch { return refuse(400); }
  const body = parseBody(raw);
  if (!body) return refuse(400);

  const phone = normalisePhone(body.phone);
  if (phone === null) return refuse(400);
  if (!inSubRange(phone, robot)) return refuse(403);

  const { data, error } = await createServiceClient().rpc('read_bot_captures', {
    p_recipient: phone,
    p_after_id: body.afterId,
    p_since: body.since,
  });
  if (error) {
    logger.error('[BOT-CAPTURE] read-back failed', { robot, code: error.code });
    return refuse(503);
  }
  return NextResponse.json({ captures: data ?? [] }, { headers: { 'Cache-Control': 'no-store' } });
}
