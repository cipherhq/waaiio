/**
 * Supabase Edge Function: web-order-cleanup (#1201 step 2, WS-O2)
 *
 * Releases unpaid web-shop orders after 30 minutes. WhatsApp orders are not touched (their
 * cleanup is unchanged). For each pending web order past the hold, it calls the app's cancel
 * route, which asks the payment provider first: a charge that landed takes the normal success /
 * late-payment path and the order is kept; otherwise the order is cancelled and its stock
 * restored by cancel_order_immediate, and 'auto_cancel' is logged in web_order_events.
 * A provider that cannot be read means the order is skipped and retried on the next run.
 *
 * Trigger: every 5 minutes, from the Supabase dashboard (like the other periodic functions).
 * Secrets: SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY, APP_URL (the app's https origin), CRON_SECRET
 * (the same value as the app's CRON_SECRET). Without APP_URL or CRON_SECRET it does nothing.
 */

import { createClient } from 'https://esm.sh/@supabase/supabase-js@2';
import { MAX_ORDERS_PER_RUN, cancelUrl, holdCutoffIso, isEligible, outcomeOf, type CandidateOrder } from './selection.ts';

const supabaseUrl = Deno.env.get('SUPABASE_URL')!;
const supabaseKey = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!;
const appUrl = Deno.env.get('APP_URL') || '';
const cronSecret = Deno.env.get('CRON_SECRET') || '';

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
}

Deno.serve(async () => {
  if (!appUrl || !cronSecret || !cancelUrl(appUrl, '00000000-0000-4000-8000-000000000000')) {
    console.error('[web-order-cleanup] APP_URL or CRON_SECRET missing or invalid; nothing done');
    return json({ error: 'not configured' }, 500);
  }

  const supabase = createClient(supabaseUrl, supabaseKey);
  const now = new Date();
  const { data, error } = await supabase
    .from('orders')
    .select('id, channel, status, created_at')
    .eq('channel', 'web')
    .eq('status', 'pending')
    // M727 (#1757): a Waaiio Pay table order stays pending until its bill is paid and is never
    // released here. Leave it out, or old table orders would fill every 20-order run.
    .is('table_bill_id', null)
    .lt('created_at', holdCutoffIso(now))
    .order('created_at', { ascending: true })
    .limit(MAX_ORDERS_PER_RUN);
  if (error) {
    console.error('[web-order-cleanup] order read failed', error.message);
    return json({ error: 'read failed' }, 500);
  }

  const summary = { checked: 0, cancelled: 0, kept: 0, skipped: 0 };
  for (const order of (data || []) as CandidateOrder[]) {
    if (!isEligible(order, now)) continue;
    const url = cancelUrl(appUrl, order.id);
    if (!url) continue;
    summary.checked++;
    try {
      const res = await fetch(url, {
        method: 'POST',
        headers: { Authorization: `Bearer ${cronSecret}`, 'Content-Type': 'application/json' },
        body: '{}',
      });
      let body: { cancelled?: boolean; reason?: string } | null = null;
      try { body = await res.json(); } catch { body = null; }
      summary[outcomeOf(res.status, body)]++;
    } catch (err) {
      console.error('[web-order-cleanup] cancel call failed', order.id, (err as Error).message);
      summary.skipped++;
    }
  }

  console.log('[web-order-cleanup]', JSON.stringify(summary));
  return json(summary);
});
