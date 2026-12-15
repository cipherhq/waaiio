/**
 * Supabase Edge Function: process-sequences — RETIRED (#1396).
 *
 * Sequence steps are now sent by the app's cron, app/api/cron/process-sequences,
 * which sends from the shop's own number when it has one (ChannelResolver),
 * honours STOP and the 24-hour window, and claims each row so a step is never
 * sent twice. This function always sent from Waaiio's shared number and did none
 * of that, so it now sends nothing: if it is ever deployed or scheduled again it
 * cannot race the app cron or message a customer.
 *
 * Release (hard, ordered): unschedule/undeploy this function on staging and
 * production BEFORE the app deploy that schedules the new cron.
 */

Deno.serve(() => new Response(
  JSON.stringify({ disabled: true, moved_to: '/api/cron/process-sequences' }),
  { status: 200, headers: { 'Content-Type': 'application/json' } },
));
