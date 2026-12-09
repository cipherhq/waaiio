/**
 * Waaiio Delivery riders admin (requirements r3.1 §10b PR-4: WD-F43 Riders page, WD-F46 desk sign-up, WD-F47
 * approval, WD-F48 documents, WD-F56 bank changes, WD-M11 earnings; M605).
 *
 * Roles (existing platform roles): sign-up, review, approval and rider status are desk work (admin + operations);
 * bank changes and earnings adjustments move where money goes (admin + finance); rider terms are admin only. Every
 * change runs inside a private.wdr_* function that checks and audits it; approving a rider, bank decisions,
 * adjustments and terms also consume a step-up bound to the exact values. The desk never enters the name or the bank
 * account of a WhatsApp sign-up, and an account it enters for a desk sign-up waits for the rider's YES on WhatsApp.
 *
 *   GET                                         overview: applications, members, bank changes, terms
 *   GET ?application=<id>                       one application: details, documents, bank account, duplicates
 *   POST { action: 'desk_start', phone }
 *   POST { action: 'desk_answer', applicationId, field, value }      ID/NIN numbers are masked + HMAC'd here
 *   POST { action: 'desk_bank', applicationId, bankCode, accountNumber }
 *   POST { action: 'document_upload_url', applicationId, contentType }  → a signed upload URL into the private bucket
 *                                                                        and an uploadToken binding the path to it
 *   POST { action: 'document_confirm', applicationId, kind, path, uploadToken }  checks the bytes, then records it
 *   POST { action: 'view_document', documentId }                       → a 60-second signed URL (audited)
 *   POST { action: 'nin_check', applicationId, result, note? }
 *   POST { action: 'decide', applicationId, decision, reason?, nameOverrideReason?, redo?, stepUpId (approve) }
 *   POST { action: 'set_status', riderId, status, reason }
 *   POST { action: 'bank_decide', accountId, decision, reason, stepUpId }
 *   POST { action: 'adjust_earning', earningId, amountMinor, reason, idempotencyKey, stepUpId }
 *   POST { action: 'publish_terms', body, ownerOkRef, stepUpId }
 *   GET  ?banks=1                               Paystack bank list (desk form)
 */
import type { NextRequest } from 'next/server';
import { randomUUID } from 'crypto';
import { requirePlatformAdmin } from '@/lib/admin-auth';
import type { PlatformAdminRole } from '@/lib/admin-auth';
import { createServiceClient } from '@/lib/supabase/service';
import { adminPreflight, adminResponder, readJsonObject, UUID_RE } from '@/lib/admin-route';
import { stepUpDbError, stepUpPresent } from '@/lib/admin-step-up-db';
import { trimSpaces } from '@/lib/waaiio-delivery/step-up-params';
import { ID_TYPES, maskedNumber, normaliseIdNumber, uploadToken, type IdType } from '@/lib/waaiio-delivery/riders/identity';
import { checkBankAccount } from '@/lib/waaiio-delivery/riders/bank-account';
import { listBanks } from '@/lib/waaiio-delivery/riders/paystack';
import { isDocumentKind, RIDER_DOCUMENT_MAX_BYTES, RIDER_DOCUMENT_URL_SECONDS, RIDER_DOCUMENTS_BUCKET, sniffImage,
  storeRecordedDocument } from '@/lib/waaiio-delivery/riders/documents';
import { notifyRider, type RiderNotice } from '@/lib/waaiio-delivery/riders/notify';
import { checkRateLimitAsync } from '@/lib/rate-limit';
import { logger } from '@/lib/logger';
import { safeLogErrorContext } from '@/lib/errors';

export const dynamic = 'force-dynamic';
const METHODS = 'GET, POST, OPTIONS';

const DESK: PlatformAdminRole[] = ['admin', 'operations'];
const MONEY: PlatformAdminRole[] = ['admin', 'finance'];
const VIEW: PlatformAdminRole[] = ['admin', 'operations', 'finance'];
const ROLE_FOR_ACTION: Record<string, PlatformAdminRole[]> = {
  desk_start: DESK, desk_answer: DESK, desk_bank: DESK, document_upload_url: DESK, document_confirm: DESK,
  view_document: DESK, nin_check: DESK, decide: DESK, set_status: DESK,
  bank_decide: MONEY, adjust_earning: MONEY, publish_terms: ['admin'],
};
const STEP_UP_ACTIONS = ['bank_decide', 'adjust_earning', 'publish_terms'];

export async function OPTIONS(request: NextRequest) {
  return adminPreflight(request, METHODS);
}

const APP_COLUMNS = 'id, rider_id, channel, status, step, full_name, date_of_birth, city_id, vehicle_type, plate_number, id_type, '
  + 'id_number_last4, nin_last4, lasrra_held, lasdri_held, emergency_name, emergency_phone, orientation_score, orientation_passed_at, '
  + 'terms_version, terms_accepted_at, nin_check, nin_checked_by, nin_checked_at, nin_check_note, created_by_admin, submitted_at, '
  + 'decided_by, decided_at, decision_reason, name_override_reason, created_at, updated_at';
const ACCOUNT_COLUMNS = 'id, rider_id, application_id, purpose, bank_code, bank_name, account_last4, resolved_name, name_match, status, '
  + 'rider_confirmed_at, approved_by, approved_at, hold_until, decided_by, decided_at, reason, created_at';

export async function GET(request: NextRequest) {
  const reply = adminResponder(request, METHODS);
  const admin = await requirePlatformAdmin(request, { requiredRole: VIEW });
  if (!admin) return reply({ error: 'Unauthorized' }, 403);
  const service = createServiceClient();
  const params = request.nextUrl.searchParams;

  if (params.get('banks')) {
    const banks = await listBanks();
    return banks.ok ? reply({ banks: banks.value }) : reply({ error: 'Bank list unavailable', code: banks.reason }, 503);
  }

  const appId = params.get('application');
  if (appId) {
    if (!UUID_RE.test(appId) || !DESK.includes(admin.role)) return reply({ error: 'Invalid request' }, 400);
    const [app, docs, accounts, dups] = await Promise.all([
      service.from('rider_applications').select(APP_COLUMNS).eq('id', appId).maybeSingle(),
      service.from('rider_documents').select('id, kind, content_type, size_bytes, uploaded_via, uploaded_at, superseded_at, deleted_at')
        .eq('application_id', appId).order('uploaded_at', { ascending: false }),
      service.from('rider_payout_accounts').select(ACCOUNT_COLUMNS).eq('application_id', appId).order('created_at', { ascending: false }),
      service.rpc('svc_wdr_duplicates', { p_application_id: appId }),
    ]);
    const failed = [app, docs, accounts, dups].find(r => r.error);
    if (failed) return fail(reply, 'application', failed.error);
    if (!app.data) return reply({ error: 'Not found' }, 404);
    // The column list is a joined string, so supabase-js cannot type the row: read it as a plain record.
    const application = app.data as unknown as Record<string, unknown> & { rider_id: string };
    const { data: rider } = await service.from('riders').select('phone').eq('id', application.rider_id).maybeSingle();
    return reply({ application: { ...application, phone: rider?.phone ?? null }, documents: docs.data, accounts: accounts.data, duplicates: dups.data });
  }

  const [apps, members, changes, terms, cities] = await Promise.all([
    service.from('rider_applications').select('id, rider_id, channel, status, full_name, city_id, vehicle_type, submitted_at, decided_at, updated_at')
      .in('status', ['in_progress', 'submitted', 'more_info']).order('submitted_at', { ascending: true, nullsFirst: false }).limit(300),
    service.from('rider_pool_members').select('rider_id, status, status_at, status_reason, city_id, approved_application_id')
      .neq('status', 'none').order('status_at', { ascending: false }).limit(500),
    service.from('rider_payout_accounts').select(ACCOUNT_COLUMNS).eq('purpose', 'change')
      .in('status', ['awaiting_rider', 'awaiting_admin', 'on_hold']).order('created_at').limit(200),
    service.from('rider_terms').select('version, body, owner_ok_ref, published_at').order('version', { ascending: false }).limit(1),
    service.from('delivery_cities').select('id, name, active').order('name'),
  ]);
  const failed = [apps, members, changes, terms, cities].find(r => r.error);
  if (failed) return fail(reply, 'overview', failed.error);
  type Member = { rider_id: string; approved_application_id: string | null };
  const memberRows = (members.data || []) as Member[];
  const riderIds = [...new Set([...memberRows.map(m => m.rider_id),
    ...((apps.data || []) as Array<{ rider_id: string }>).map(a => a.rider_id),
    ...((changes.data || []) as unknown as Array<{ rider_id: string }>).map(c => c.rider_id)])];
  const approvedIds = memberRows.map(m => m.approved_application_id).filter((x): x is string => !!x);
  const weekAgo = new Date(Date.now() - 7 * 86400e3).toISOString();
  const [phones, names, current, earnings] = await Promise.all([
    riderIds.length ? service.from('riders').select('id, phone').in('id', riderIds) : { data: [], error: null },
    approvedIds.length ? service.from('rider_applications').select('id, full_name').in('id', approvedIds) : { data: [], error: null },
    riderIds.length ? service.from('rider_payout_accounts').select('rider_id, bank_name, account_last4, status, hold_until')
      .in('rider_id', riderIds).in('status', ['active', 'on_hold']) : { data: [], error: null },
    riderIds.length ? service.from('rider_earnings').select('id, rider_id, job_id, amount_minor, currency, kind, corrects_earning_id, reason, created_at')
      .in('rider_id', riderIds).gte('created_at', weekAgo).order('created_at', { ascending: false }).limit(1000) : { data: [], error: null },
  ]);
  const failed2 = [phones, names, current, earnings].find(r => r.error);
  if (failed2) return fail(reply, 'overview', failed2.error);
  const phoneOf = new Map(((phones.data || []) as Array<{ id: string; phone: string }>).map(r => [r.id, r.phone]));
  const nameOf = new Map(((names.data || []) as Array<{ id: string; full_name: string }>).map(r => [r.id, r.full_name]));
  const accountOf = new Map(((current.data || []) as Array<{ rider_id: string }>).map(r => [r.rider_id, r]));
  return reply({
    role: admin.role,
    applications: (apps.data || []).map((a: any) => ({ ...a, phone: phoneOf.get(a.rider_id) ?? null })),
    members: memberRows.map((m: any) => ({ ...m, phone: phoneOf.get(m.rider_id) ?? null, name: nameOf.get(m.approved_application_id) ?? null,
      account: accountOf.get(m.rider_id) ?? null })),
    bankChanges: (changes.data || []).map((c: any) => ({ ...c, phone: phoneOf.get(c.rider_id) ?? null })),
    earnings: earnings.data,
    terms: (terms.data || [])[0] ?? null,
    cities: cities.data,
  });
}

function fail(reply: ReturnType<typeof adminResponder>, op: string, error: unknown) {
  logger.withContext({ op: `waaiio_delivery.riders.${op}`, ...safeLogErrorContext(error) }).error('[WAAIIO-DELIVERY] Riders read failed');
  return reply({ error: 'Could not load riders.' }, 500);
}

const REFUSAL = /(rider_signup|rider_decide|rider_document|rider_status|rider_bank|rider_earning|rider_terms)_refused: ([a-z_]+)/;
const text = (v: unknown) => (typeof v === 'string' ? v : null);
const uuid = (v: unknown): v is string => typeof v === 'string' && UUID_RE.test(v);

export async function POST(request: NextRequest) {
  const reply = adminResponder(request, METHODS);
  const body = await readJsonObject(request);
  if (!body) return reply({ error: 'Invalid JSON' }, 400);
  const action = typeof body.action === 'string' ? body.action : '';
  const roles = ROLE_FOR_ACTION[action];
  if (!roles) return reply({ error: 'Unknown action' }, 400);
  const admin = await requirePlatformAdmin(request, { requiredRole: roles });
  if (!admin) return reply({ error: 'Unauthorized' }, 403);
  const service = createServiceClient();
  const needsStepUp = STEP_UP_ACTIONS.includes(action) || (action === 'decide' && body.decision === 'approve');
  if (needsStepUp) {
    const missing = stepUpPresent(body.stepUpId, admin.sessionId);
    if (missing) return missing;
  }
  const base = { p_admin_id: admin.userId };
  const withStepUp = { ...base, p_session_id: admin.sessionId, p_step_up_id: body.stepUpId };
  let call: { fn: string; args: Record<string, unknown> };

  switch (action) {
    case 'desk_start': {
      const phone = typeof body.phone === 'string' ? body.phone.replace(/[\s()+-]/g, '') : '';
      if (!/^[1-9][0-9]{6,14}$/.test(phone)) return reply({ error: 'Invalid phone number' }, 400);
      call = { fn: 'svc_wdr_start', args: { p_phone: phone, p_channel: 'desk', p_admin_id: admin.userId } };
      break;
    }
    case 'desk_answer': {
      if (!uuid(body.applicationId) || typeof body.field !== 'string') return reply({ error: 'Invalid request' }, 400);
      let value: unknown = body.value;
      if (body.field === 'id_number' || body.field === 'nin_number') {
        const { data: app } = await service.from('rider_applications').select('id_type').eq('id', body.applicationId).maybeSingle();
        const type = (body.field === 'nin_number' ? 'nin' : app?.id_type) as IdType | null;
        if (!type || !ID_TYPES.includes(type)) return reply({ error: 'Choose the ID type first' }, 400);
        const n = normaliseIdNumber(type, body.value);
        if (!n) return reply({ error: 'That ID number is not valid', code: 'invalid_value' }, 409);
        value = maskedNumber(type, n);
      }
      if (['orientation', 'terms', 'bank_confirm'].includes(body.field)) return reply({ error: 'Only the rider can do this', code: 'rider_only' }, 409);
      call = { fn: 'svc_wdr_answer', args: { p_application_id: body.applicationId, p_phone: null, p_admin_id: admin.userId,
        p_field: body.field, p_value: value, p_step: null, p_step_data: {} } };
      break;
    }
    case 'desk_bank': {
      if (!uuid(body.applicationId) || typeof body.bankCode !== 'string') return reply({ error: 'Invalid request' }, 400);
      if (!(await checkRateLimitAsync(`wd-rider-bank:${admin.userId}`, 30, 60 * 60 * 1000)).allowed) {
        return reply({ error: 'Too many requests. Try again later.' }, 429);
      }
      const { data: app } = await service.from('rider_applications').select('full_name, channel').eq('id', body.applicationId).maybeSingle();
      // Checked again inside wdr_signup_bank; refused here before any Paystack call.
      if (app?.channel === 'whatsapp') return reply({ error: 'Only the rider can do this', code: 'rider_only' }, 409);
      if (!app?.full_name) return reply({ error: 'Enter the name on the ID first', code: 'name_missing' }, 409);
      const banks = await listBanks();
      if (!banks.ok) return reply({ error: 'Bank check unavailable', code: banks.reason }, 503);
      const bank = banks.value.find(b => b.code === body.bankCode);
      if (!bank) return reply({ error: 'Unknown bank' }, 400);
      const checked = await checkBankAccount(app.full_name, bank.code, body.accountNumber);
      if (!checked.ok) {
        return reply({ error: checked.reason === 'not_found' ? 'Account not found' : 'Could not check the account', code: checked.reason },
          checked.reason === 'invalid_number' || checked.reason === 'not_found' ? 409 : 503);
      }
      const a = checked.account;
      call = { fn: 'svc_wdr_signup_bank', args: { p_application_id: body.applicationId, p_phone: null, p_admin_id: admin.userId,
        p_bank_code: a.bank_code, p_bank_name: bank.name.slice(0, 80), p_last4: a.last4, p_hmac: a.hmac, p_resolved_name: a.resolved_name,
        p_name_match: a.name_match, p_recipient_code: a.recipient_code } };
      break;
    }
    case 'document_upload_url': {
      if (!uuid(body.applicationId) || (body.contentType !== 'image/jpeg' && body.contentType !== 'image/png')) {
        return reply({ error: 'Invalid request' }, 400);
      }
      const { data: app } = await service.from('rider_applications').select('rider_id, status').eq('id', body.applicationId).maybeSingle();
      if (!app || !['in_progress', 'more_info'].includes(app.status)) return reply({ error: 'This sign-up is not open', code: 'not_open' }, 409);
      const path = `${app.rider_id}/${randomUUID()}.${body.contentType === 'image/png' ? 'png' : 'jpg'}`;
      const { data, error } = await service.storage.from(RIDER_DOCUMENTS_BUCKET).createSignedUploadUrl(path);
      if (error || !data) return fail(reply, 'upload_url', error);
      return reply({ path, signedUrl: data.signedUrl, token: data.token, uploadToken: uploadToken(body.applicationId, path),
        maxBytes: RIDER_DOCUMENT_MAX_BYTES });
    }
    case 'document_confirm': {
      if (!uuid(body.applicationId) || !isDocumentKind(body.kind) || typeof body.path !== 'string'
        || !/^[0-9a-f-]{36}\/[0-9a-f-]{36}\.(jpg|png)$/.test(body.path)) return reply({ error: 'Invalid request' }, 400);
      const result = await storeRecordedDocument(service, { applicationId: body.applicationId, kind: body.kind, path: body.path,
        adminId: admin.userId, uploadToken: body.uploadToken });
      if (!result.ok) {
        const status = result.reason === 'refused' ? 409 : result.reason === 'storage_failed' ? 503 : 400;
        return reply({ error: result.reason === 'not_image' ? 'Not a JPEG or PNG photo' : result.reason === 'too_large' ? 'The photo is over 5 MB'
          : 'The photo was not saved', code: result.refusal ?? result.reason }, status);
      }
      return reply({ success: true, result: { id: result.documentId, application: result.application, replayed: result.replayed === true } });
    }
    case 'view_document': {
      if (!uuid(body.documentId)) return reply({ error: 'Invalid request' }, 400);
      const { data, error } = await service.rpc('svc_wdr_document_for_view', { p_admin_id: admin.userId, p_document_id: body.documentId });
      if (error) return refusedOrFail(reply, action, error, false);
      const signed = await service.storage.from(RIDER_DOCUMENTS_BUCKET).createSignedUrl(data.storage_path, RIDER_DOCUMENT_URL_SECONDS);
      if (signed.error || !signed.data) return fail(reply, 'view_document', signed.error);
      return reply({ url: signed.data.signedUrl, expiresIn: RIDER_DOCUMENT_URL_SECONDS, kind: data.kind, contentType: data.content_type });
    }
    case 'nin_check':
      if (!uuid(body.applicationId)) return reply({ error: 'Invalid request' }, 400);
      call = { fn: 'svc_wdr_nin_check', args: { ...base, p_application_id: body.applicationId, p_result: text(body.result), p_note: text(body.note) } };
      break;
    case 'decide': {
      if (!uuid(body.applicationId)) return reply({ error: 'Invalid request' }, 400);
      const redo = Array.isArray(body.redo) && body.redo.every(r => typeof r === 'string') ? body.redo as string[] : null;
      call = { fn: 'svc_wdr_decide', args: { ...base, p_session_id: admin.sessionId, p_application_id: body.applicationId,
        p_decision: text(body.decision), p_reason: text(body.reason), p_name_override_reason: text(body.nameOverrideReason),
        p_redo: redo, p_step_up_id: needsStepUp ? body.stepUpId : null } };
      break;
    }
    case 'set_status':
      if (!uuid(body.riderId)) return reply({ error: 'Invalid request' }, 400);
      call = { fn: 'svc_wdr_set_status', args: { ...base, p_rider_id: body.riderId, p_status: text(body.status), p_reason: text(body.reason) } };
      break;
    case 'bank_decide':
      if (!uuid(body.accountId) || (body.decision !== 'approve' && body.decision !== 'reject')) return reply({ error: 'Invalid request' }, 400);
      call = { fn: 'svc_wdr_bank_change_decide', args: { ...withStepUp, p_account_id: body.accountId, p_decision: body.decision,
        p_reason: trimSpaces(text(body.reason) ?? '') } };
      break;
    case 'adjust_earning':
      if (!uuid(body.earningId) || !Number.isSafeInteger(body.amountMinor) || typeof body.idempotencyKey !== 'string') {
        return reply({ error: 'Invalid request' }, 400);
      }
      call = { fn: 'svc_wdr_adjust_earning', args: { ...withStepUp, p_earning_id: body.earningId, p_amount_minor: body.amountMinor,
        p_reason: trimSpaces(text(body.reason) ?? ''), p_idempotency_key: body.idempotencyKey } };
      break;
    case 'publish_terms':
      if (typeof body.body !== 'string' || typeof body.ownerOkRef !== 'string') return reply({ error: 'Invalid request' }, 400);
      call = { fn: 'svc_wdr_publish_terms', args: { ...withStepUp, p_body: trimSpaces(body.body), p_owner_ok_ref: trimSpaces(body.ownerOkRef) } };
      break;
    default:
      return reply({ error: 'Unknown action' }, 400);
  }

  const { data, error } = await service.rpc(call.fn, call.args);
  if (error) return refusedOrFail(reply, action, error, needsStepUp);
  if (data && typeof data === 'object' && 'refused' in data) return reply({ error: String(data.refused), code: data.refused, result: data }, 409);
  const notice = await noticeFor(service, action, body, data);
  if (!notice) return reply({ success: true, result: data });
  // The decision is saved; the message is best effort (24-hour window). The desk calls the rider when it is false.
  const riderNotified = await notifyRider(service, notice.riderId, notice.notice);
  return reply({ success: true, result: data, riderNotified });
}

/** The rider message for a saved desk decision, or null when the action tells the rider nothing. */
async function noticeFor(service: ReturnType<typeof createServiceClient>, action: string, body: Record<string, unknown>,
  data: any): Promise<{ riderId: string; notice: RiderNotice } | null> {
  const riderId = typeof data?.rider_id === 'string' ? data.rider_id : null;
  if (!riderId) return null;
  const reason = trimSpaces(text(body.reason) ?? '');
  if (action === 'decide') {
    if (data.status === 'approved') return { riderId, notice: { kind: 'approved' } };
    if (data.status === 'rejected') return { riderId, notice: { kind: 'rejected', reason } };
    if (data.status === 'more_info') return { riderId, notice: { kind: 'more_info', reason } };
  }
  if (action === 'bank_decide') {
    if (data.status === 'rejected') return { riderId, notice: { kind: 'bank_rejected' } };
    const { data: account } = await service.from('rider_payout_accounts').select('bank_name, account_last4')
      .eq('id', body.accountId as string).maybeSingle();
    if (!account || !data.hold_until) return null;
    const hours = Math.max(1, Math.round((new Date(data.hold_until).getTime() - Date.now()) / 3600e3));
    return { riderId, notice: { kind: 'bank_approved', bank: account.bank_name, last4: account.account_last4, hours } };
  }
  return null;
}

function refusedOrFail(reply: ReturnType<typeof adminResponder>, action: string, error: { message?: string }, stepUp: boolean) {
  const s = stepUp ? stepUpDbError(error.message ?? '') : null;
  if (s) return s;
  const refused = REFUSAL.exec(error.message || '');
  if (refused) return reply({ error: refused[2], code: `${refused[1]}_${refused[2]}`, detail: /\(([a-z_,]+)\)/.exec(error.message || '')?.[1] },
    refused[2] === 'not_found' ? 404 : 409);
  logger.withContext({ op: `waaiio_delivery.riders.${action}`, ...safeLogErrorContext(error) }).error('[WAAIIO-DELIVERY] Rider change failed');
  return reply({ error: 'The change was not saved. Please try again.' }, 500);
}
