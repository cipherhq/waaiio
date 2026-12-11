/**
 * Two-step rollout job (#1175 S21, W12; §3.1 step 11). Server only.
 *
 * Sends W12 once, by email and WhatsApp, to every merchant (business owner,
 * not a Waaiio admin) with a verified authenticator, then stores the start
 * date. Who was notified, and for which date, is recorded as one admin audit
 * row per merchant (`two_step_notice_sent`), so running it again only reaches
 * merchants not yet told about that date. An existing start date is never
 * moved; clear it first to choose a new one.
 */
import type { SupabaseClient, User } from '@supabase/supabase-js';
import { sendEmail } from '@/lib/email/client';
import { sendPlatformTemplate } from '@/lib/auth/platform-whatsapp';
import { PLACEHOLDER_EMAIL_DOMAIN } from '@/lib/auth/signin-pause-notice';
import { isPlatformAdminRole } from '@/lib/admin-auth';
import { logAdminAudit } from '@/lib/admin-audit';
import { TWO_STEP_START_KEY, invalidateTwoStepCache } from '@/lib/platformSettings';
import { hasVerifiedTotp } from '@/lib/auth/two-step-gate';
import { NEW_W12_SUBJECT, ROLLOUT_NOTICE_TEMPLATE, w12RolloutNotice } from '@/lib/auth/two-step-messages';
import { logger } from '@/lib/logger';
import { wrap } from '@/lib/email/templates';

export const NOTICE_SENT_ACTION = 'two_step_notice_sent';
/** Q9 A: the code is asked from 7 days after the notice. */
export const ROLLOUT_NOTICE_DAYS = 7;

/**
 * The start: 12:00 UTC on the day 7 days from now. Midday UTC falls on the
 * same calendar date from UTC-11 to UTC+11, so the date named in W12 is the
 * day the code step starts for every merchant market.
 */
export function rolloutStartFrom(now: Date): Date {
  return new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() + ROLLOUT_NOTICE_DAYS, 12));
}

export const formatNoticeDate = (d: Date) =>
  d.toLocaleDateString('en-GB', { day: 'numeric', month: 'long', year: 'numeric', timeZone: 'UTC' });

/** PostgREST answers at most 1,000 rows per request: read every page. */
const PAGE = 1000;
async function allRows<T>(read: (from: number, to: number) => PromiseLike<{ data: unknown; error: unknown }>, what: string): Promise<T[]> {
  const out: T[] = [];
  for (let from = 0; ; from += PAGE) {
    const { data, error } = await read(from, from + PAGE - 1);
    if (error) throw new Error(`${what} unreadable`);
    const rows = (data ?? []) as T[];
    out.push(...rows);
    if (rows.length < PAGE) return out;
  }
}

async function noticeRows(service: SupabaseClient) {
  return allRows<{ entity_id: string; details: { start_date?: string } | null }>(
    (from, to) => service.from('admin_audit_logs').select('id, entity_id, details').eq('action', NOTICE_SENT_ACTION).order('id').range(from, to),
    'notice records',
  );
}

export async function readStartDate(service: SupabaseClient): Promise<string | null> {
  const { data, error } = await service.from('platform_settings').select('value').eq('key', TWO_STEP_START_KEY).maybeSingle();
  if (error) throw new Error('start date unreadable');
  return typeof data?.value === 'string' ? data.value : null;
}

/**
 * Each business owner's user record with its factors. The admin user list
 * does not include factors, so each owner is read on its own (getUserById
 * returns them), a few at a time. An owner that cannot be read (for example
 * a deleted account) is counted, not fatal: one bad row never blocks the run.
 */
async function ownersWithFactors(service: SupabaseClient, ownerIds: string[]): Promise<{ users: User[]; unreadable: number }> {
  const users: User[] = [];
  let unreadable = 0;
  for (let i = 0; i < ownerIds.length; i += 10) {
    const batch = await Promise.all(ownerIds.slice(i, i + 10).map(async id => {
      try {
        const { data, error } = await service.auth.admin.getUserById(id);
        return error ? null : data.user;
      } catch {
        return null;
      }
    }));
    for (const u of batch) { if (u) users.push(u); else unreadable++; }
  }
  return { users, unreadable };
}

export interface RolloutResult {
  startDate: string;
  notified: number;
  alreadyNotified: number;
  failed: number;
  /** Told, but the record of it was not written: a rerun would tell them again. */
  unrecorded: number;
  /** Business owners whose account could not be read (for example deleted). */
  unreadable: number;
}

/** Nobody could be told: the start date is not set, so no one meets the code step without the notice. */
export class RolloutNobodyReached extends Error {
  constructor() { super('No merchant could be reached'); this.name = 'RolloutNobodyReached'; }
}

export async function runRollout(service: SupabaseClient, actorId: string, now = new Date()): Promise<RolloutResult> {
  const existing = await readStartDate(service);
  const start = existing ? new Date(existing) : rolloutStartFrom(now);
  const startIso = start.toISOString();
  const dateText = formatNoticeDate(start);

  // Business owners and each one's earliest business phone.
  const businesses = await allRows<{ owner_id: string | null; phone: string | null }>(
    (from, to) => service.from('businesses').select('id, owner_id, phone, created_at')
      .order('created_at', { ascending: true }).order('id', { ascending: true }).range(from, to),
    'businesses',
  );
  const businessPhone = new Map<string, string>();
  for (const b of businesses) {
    if (b.owner_id && !businessPhone.has(b.owner_id)) businessPhone.set(b.owner_id, b.phone || '');
  }

  // Already told about this date.
  const told = new Set((await noticeRows(service)).filter(r => r.details?.start_date === startIso).map(r => r.entity_id));

  const owners = await ownersWithFactors(service, [...businessPhone.keys()]);
  const result: RolloutResult = { startDate: startIso, notified: 0, alreadyNotified: 0, failed: 0, unrecorded: 0, unreadable: owners.unreadable };
  const text = w12RolloutNotice(dateText);
  for (const user of owners.users) {
    if (!hasVerifiedTotp(user) || isPlatformAdminRole(user.app_metadata?.role)) continue;
    if (told.has(user.id)) { result.alreadyNotified++; continue; }

    const email = (user.email || '').toLowerCase();
    const realEmail = email && !email.endsWith(PLACEHOLDER_EMAIL_DOMAIN) && user.email_confirmed_at ? email : null;
    const userPhone = user.phone && user.phone_confirmed_at ? user.phone : '';
    const phoneDigits = (userPhone || businessPhone.get(user.id) || '').replace(/\D/g, '');

    let byEmail = false;
    let byWhatsApp = false;
    if (realEmail) {
      try { byEmail = (await sendEmail({ to: realEmail, subject: NEW_W12_SUBJECT, html: wrap(`<p>${text}</p>`) })).success; } catch { byEmail = false; }
    }
    if (phoneDigits.length >= 7) {
      try { byWhatsApp = await sendPlatformTemplate(`+${phoneDigits}`, ROLLOUT_NOTICE_TEMPLATE, [dateText], 'two-step-rollout'); } catch { byWhatsApp = false; }
    }
    if (!byEmail && !byWhatsApp) { result.failed++; continue; }

    const { error } = await logAdminAudit({
      actorId, action: NOTICE_SENT_ACTION, entityType: 'user', entityId: user.id,
      details: { start_date: startIso, email: byEmail, whatsapp: byWhatsApp },
    });
    result.notified++;
    if (error) { logger.warn('[TWO-STEP-ROLLOUT] Notice record not written'); result.unrecorded++; }
  }

  // Merchants to tell, and none told now or before: do not arm the date.
  if (!existing && result.failed > 0 && result.notified === 0 && result.alreadyNotified === 0) {
    throw new RolloutNobodyReached();
  }

  // §3.1 step 11: the start date is set after the notices go out.
  if (!existing) {
    const { error } = await service.from('platform_settings').upsert({
      key: TWO_STEP_START_KEY,
      value: startIso,
      description: 'Two-step sign-in code step starts (#1175 S21). Set and cleared from the admin Sign-in help page.',
      updated_by: actorId,
      updated_at: now.toISOString(),
    }, { onConflict: 'key' });
    if (error) throw new Error('start date not saved');
    invalidateTwoStepCache();
  }
  return result;
}

export async function clearStartDate(service: SupabaseClient): Promise<void> {
  const { error } = await service.from('platform_settings').delete().eq('key', TWO_STEP_START_KEY);
  if (error) throw new Error('start date not cleared');
  invalidateTwoStepCache();
}

export async function notifiedCount(service: SupabaseClient, startIso: string | null): Promise<number> {
  if (!startIso) return 0;
  try {
    return (await noticeRows(service)).filter(r => r.details?.start_date === startIso).length;
  } catch {
    return 0;
  }
}
