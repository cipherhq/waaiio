import { NextResponse, type NextRequest } from 'next/server';
import { requirePlatformAdmin } from '@/lib/admin-auth';
import { createServiceClient } from '@/lib/supabase/service';
import { rateLimitResponseAsync } from '@/lib/rate-limit';
import { logAdminAudit } from '@/lib/admin-audit';
import { ChannelResolver } from '@/lib/channels/channel-resolver';
import { nativeFormsEnabled } from '@/lib/whatsapp-forms/release-gate';
import { finishKnownNativeForm, publishNativeForm, type PublishOutcome } from '@/lib/whatsapp-forms/publish-native-form';
import { IN_FLIGHT_MS, missingForms, type MissingForm } from '@/lib/channels/own-number-forms';

export const dynamic = 'force-dynamic';
// One form: up to five Meta calls with 15 s timeouts each.
export const maxDuration = 120;
const NO_STORE = { 'Cache-Control': 'no-store' };
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const META_ID = /^[0-9]{1,64}$/;
const IN_PROGRESS = 'in progress; try again in a few minutes';
const CASE_2_CHECK = 'I checked Facebook: no form with this name exists on this account';
const ALREADY_BOUND = 'That form id is already used by another form.';
type Db = ReturnType<typeof createServiceClient>;

const reply = (body: Record<string, unknown>, status = 200) => NextResponse.json(body, { status, headers: NO_STORE });

/**
 * #1336 S13: support's "Finish forms" tool for one shop. Admin with server-verified aal2 (SEC-005); no step-up
 * (CTO decision 2026-12-10): it never touches money and every change claims its row first.
 *
 * GET ?businessId=: every WhatsApp form of the shop still missing after a Reconnect moved its own number (S10a).
 * POST { businessId, formId, action, metaFlowId?, checked? }:
 * - finish (case 1): finish the known Meta form; never creates one.
 * - bind (case 2): an id support found in Facebook, read at Meta first and on the shop's current account only.
 * - restart (case 2): support confirms the manual check; the stuck row is deleted and the form published fresh.
 * - publish (case 3, or anything not attempted): publish fresh.
 * Only rows of that shop, on its current own number and account, that are not published. No call on an old account.
 */
export async function GET(request: NextRequest) {
  const admin = await requirePlatformAdmin(request, { requiredRole: 'admin' });
  if (!admin) return reply({ error: 'Admin access required' }, 403);
  const businessId = request.nextUrl.searchParams.get('businessId') ?? '';
  if (!UUID.test(businessId)) return reply({ error: 'A valid business ID is required.' }, 400);
  try {
    const { channel, forms } = await missingForms(createServiceClient({ noStore: true }), businessId);
    return reply({
      account: channel?.waba_id ?? null,
      forms: forms.map(item => ({
        form_id: item.form.id, title: item.form.title, meta_name: item.metaName, case: item.case,
        retry_used: item.retryUsed, in_progress: item.inFlight, status: item.current?.status ?? null,
        meta_flow_id: item.current?.meta_flow_id ?? null,
      })),
      case_2_check: CASE_2_CHECK,
    });
  } catch {
    return reply({ error: 'Forms could not be read.' }, 503);
  }
}

export async function POST(request: NextRequest) {
  const admin = await requirePlatformAdmin(request, { requiredRole: 'admin' });
  if (!admin) return reply({ error: 'Admin access required' }, 403);
  const body = await request.json().catch(() => null) as Record<string, unknown> | null;
  const businessId = typeof body?.businessId === 'string' ? body.businessId : '';
  const formId = typeof body?.formId === 'string' ? body.formId : '';
  const action = body?.action;
  const checked = body?.checked === true;
  const metaFlowId = typeof body?.metaFlowId === 'string' ? body.metaFlowId.trim() : '';
  if (!UUID.test(businessId) || !UUID.test(formId) || !['finish', 'bind', 'restart', 'publish'].includes(String(action))) {
    return reply({ error: 'Invalid request.' }, 400);
  }
  const limited = await rateLimitResponseAsync(`finish-forms:${businessId}`, 10, 60_000);
  if (limited) { limited.headers.set('Cache-Control', 'no-store'); return limited; }
  if (!nativeFormsEnabled()) return reply({ error: 'Native WhatsApp forms are not enabled yet.' }, 503);

  const db = createServiceClient({ noStore: true });
  let item: MissingForm | undefined;
  try { item = (await missingForms(db, businessId)).forms.find(f => f.form.id === formId); } catch { return reply({ error: 'Forms could not be read.' }, 503); }

  const audit = (outcome: string, extra: Record<string, unknown> = {}) => logAdminAudit({
    actorId: admin.userId, action: 'own_number_finish_form', entityType: 'form', entityId: formId,
    details: { business_id: businessId, form_id: formId, case: item?.case ?? null, action, outcome, manual_check: checked,
      publication_id: item?.current?.id ?? null, meta_flow_id: item?.current?.meta_flow_id ?? (metaFlowId || null), ...extra },
    ipAddress: request.headers.get('x-forwarded-for')?.split(',')[0]?.trim() || null,
  });
  const refuse = async (error: string, status: number, outcome: string) => { await audit(outcome); return reply({ error }, status); };

  if (!item) return refuse('This form is not missing on the shop\'s current account.', 409, 'not_missing');
  if (item.inFlight) return refuse(IN_PROGRESS, 409, 'in_progress');
  const row = item.current;
  const settled = new Date(Date.now() - IN_FLIGHT_MS).toISOString();
  let done: PublishOutcome;

  if (action === 'finish') {
    if (item.case !== 1 || !row?.meta_flow_id) return refuse('Only a form whose Meta form id is known can be finished.', 409, 'wrong_case');
    const { data, error } = await db.from('native_form_publications').update({ status: 'draft', claimed_at: new Date().toISOString() })
      .eq('id', row.id).eq('meta_flow_id', row.meta_flow_id).in('status', ['needs_review', 'draft']).lt('claimed_at', settled).select('id');
    if (error || data?.length !== 1) return refuse(IN_PROGRESS, 409, 'claim_lost');
    done = await finishKnownNativeForm(db, businessId, row.id);
  } else if (action === 'bind') {
    if (item.case !== 2 || !row || row.meta_flow_id) return refuse('Only a form whose Meta form id is unknown can be bound.', 409, 'wrong_case');
    if (!META_ID.test(metaFlowId)) return refuse('Enter the form id from Facebook.', 400, 'invalid_id');
    const bound = await boundElsewhere(db, metaFlowId, row.id);
    if (bound !== false) return bound === null ? refuse('Forms could not be read.', 503, 'read_failed') : refuse(ALREADY_BOUND, 409, 'already_bound');
    const found = await onCurrentAccount(db, businessId, row.waba_id, metaFlowId);
    if (found === 'not_on_account') return refuse('That form is not on the shop\'s current WhatsApp account.', 409, 'not_on_account');
    // Only the form this attempt created: Meta's name for it must be the one shown to support (S13).
    if (found !== item.metaName) return refuse(`That form's name in Facebook is not "${item.metaName}".`, 409, 'wrong_name');
    const { data, error } = await db.from('native_form_publications').update({ meta_flow_id: metaFlowId, status: 'draft', claimed_at: new Date().toISOString() })
      .eq('id', row.id).is('meta_flow_id', null).neq('status', 'published').lt('claimed_at', settled).select('id');
    if (error || data?.length !== 1) return refuse(IN_PROGRESS, 409, 'claim_lost');
    // Two binds of one id racing on different rows both pass the read above: each looks again after its own
    // write and, if another row holds the id too, takes its bind back, so neither row keeps it.
    if (await boundElsewhere(db, metaFlowId, row.id) !== false) {
      await db.from('native_form_publications').update({ meta_flow_id: null, status: 'needs_review' })
        .eq('id', row.id).eq('meta_flow_id', metaFlowId).eq('status', 'draft');
      return refuse(ALREADY_BOUND, 409, 'already_bound');
    }
    done = await finishKnownNativeForm(db, businessId, row.id);
  } else if (action === 'restart') {
    if (item.case !== 2 || !row || row.meta_flow_id) return refuse('Only a form whose Meta form id is unknown can be restarted.', 409, 'wrong_case');
    if (!checked) return refuse(`Confirm first: ${CASE_2_CHECK}.`, 400, 'not_checked');
    const { data, error } = await db.from('native_form_publications').delete()
      .eq('id', row.id).neq('status', 'published').is('meta_flow_id', null).lt('claimed_at', settled).eq('claimed_at', row.claimed_at).select('id');
    if (error || data?.length !== 1) return refuse(IN_PROGRESS, 409, 'claim_lost');
    // The fresh row counts as the form's one automatic retry, so the retry job never tries it a second time.
    done = await publishNativeForm(db, businessId, item.form, { autoRetry: true });
  } else {
    if (item.case !== 3) return refuse('This form already has an attempt on the shop\'s current account.', 409, 'wrong_case');
    done = await publishNativeForm(db, businessId, item.form);
  }
  await audit(done.ok ? 'published' : (done.reason ?? 'failed'), done.ok ? { publication_id: done.publicationId } : {});
  return done.ok ? reply({ published: true }) : reply({ error: done.error }, done.status);
}

/** S13 bind: the form's name in Meta when it is on the shop's current account (and is a draft or published). */
async function onCurrentAccount(db: Db, businessId: string, wabaId: string, flowId: string): Promise<string | 'not_on_account'> {
  try {
    const resolved = await new ChannelResolver(db).resolveByBusinessId(businessId);
    if (!resolved?.cloud || resolved.channel.waba_id !== wabaId) return 'not_on_account';
    const status = await resolved.cloud.nativeFlowAssets(wabaId).status(flowId);
    return status.wabaId === wabaId && ['DRAFT', 'PUBLISHED'].includes(status.status) ? status.name : 'not_on_account';
  } catch {
    return 'not_on_account';
  }
}

/** S13 bind: whether another publication row (of any shop) already holds this Meta form id; null when unreadable. */
async function boundElsewhere(db: Db, flowId: string, rowId: string): Promise<boolean | null> {
  const { data, error } = await db.from('native_form_publications').select('id').eq('meta_flow_id', flowId).neq('id', rowId).limit(1);
  if (error) return null;
  return (data?.length ?? 0) > 0;
}
