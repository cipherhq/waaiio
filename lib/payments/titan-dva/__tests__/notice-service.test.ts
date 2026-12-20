import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { SupabaseClient } from '@supabase/supabase-js';
const config = vi.hoisted(() => ({ enabled: false }));
vi.mock('../config', () => ({
  titanDvaEntryEnabled: () => config.enabled,
  titanDvaStagingConfig: () => config.enabled ? { provider: { domain: 'test', integrationId: 123 } } : null,
}));
import { processTitanDvaNotice, sweepTitanDvaNotices } from '../notice-service';

const recordId = '11111111-1111-4111-8111-111111111111';
const verified = {
  status: 'authorized', email: 'synthetic@example.com', shop: 'Test Shop',
  order_ref: 'ORDER-1', amount_kobo: 1234567,
};

function setup(overrides: Record<string, unknown> = {}) {
  const defaultResponses: Record<string, unknown> = {
    svc_dva_notice_dashboard: { status: 'told_dashboard', whatsapp: 'unavailable' },
    'svc_dva_notice_claim:w11a': { status: 'claimed', token: 'token-a' },
    'svc_dva_notice_claim:w11b': { status: 'claimed', token: 'token-b' },
    'svc_dva_notice_dispatch:w11a': verified, 'svc_dva_notice_dispatch:w11b': verified,
    'svc_dva_notice_stamp:w11a': true, 'svc_dva_notice_stamp:w11b': true,
    svc_dva_notice_candidates: [{ late_payment_id: recordId }],
  };
  const data = { ...defaultResponses, ...overrides };
  const rpc = vi.fn(async (name: string, args: Record<string, unknown>) => {
    const key = args.p_which ? `${name}:${args.p_which}` : name;
    return { data: data[key], error: null };
  });
  const from = vi.fn(() => {
    const chain = { select: vi.fn(), eq: vi.fn(), maybeSingle: vi.fn(async () => ({ data: { w30_created_at: '2026-12-19T00:00:00Z' }, error: null })) };
    chain.select.mockReturnValue(chain); chain.eq.mockReturnValue(chain);
    return chain;
  });
  const db = { rpc, from } as unknown as SupabaseClient;
  const sendEmail = vi.fn(async (_mail: { to: string; subject: string; text: string; key: string }) => true);
  return { db, rpc, from, sendEmail };
}

beforeEach(() => {
  config.enabled = true;
  vi.stubEnv('TITAN_DVA_NOTICES_ENABLED', 'true');
  vi.stubEnv('RESEND_API_KEY', 'synthetic-fixture');
});
afterEach(() => vi.unstubAllEnvs());

describe('Titan DVA notice dispatch', () => {
  it('does not send any external notice while explicit staging notice enablement is off', async () => {
    const f = setup({
      'svc_dva_notice_claim:w11a': { status: 'unavailable' },
      'svc_dva_notice_claim:w11b': { status: 'in_progress' },
    });
    config.enabled = false;
    await expect(processTitanDvaNotice(f.db, recordId, { sendEmail: f.sendEmail })).resolves.toEqual({
      shop: 'sent', admin: 'sent', customer: 'skipped', customerReturn: 'skipped', whatsapp: 'unavailable',
    });
    expect(f.sendEmail).not.toHaveBeenCalled();
    expect(f.rpc).toHaveBeenCalledWith('svc_dva_notice_claim', {
      p_record_id: recordId, p_which: 'w11a', p_provider_domain: null,
      p_provider_integration_id: null, p_email_enabled: false,
    });
  });

  it('claims and fences W11a before W11b, with approved copy and stable independent idempotency keys', async () => {
    const f = setup();
    await expect(processTitanDvaNotice(f.db, recordId, { sendEmail: f.sendEmail })).resolves.toMatchObject({
      shop: 'sent', admin: 'sent', customer: 'sent', customerReturn: 'sent', whatsapp: 'unavailable',
    });
    expect(f.rpc.mock.calls.map(([name,args]) => args?.p_which ? `${name}:${args.p_which}` : name)).toEqual([
      'svc_dva_notice_dashboard', 'svc_dva_notice_claim:w11a', 'svc_dva_notice_dispatch:w11a', 'svc_dva_notice_stamp:w11a',
      'svc_dva_notice_claim:w11b', 'svc_dva_notice_dispatch:w11b', 'svc_dva_notice_stamp:w11b',
    ]);
    expect(f.sendEmail.mock.calls[0][0]).toEqual({
      to: verified.email, subject: 'About your payment for order ORDER-1',
      text: "⚠️ We received ₦12,345.67, but order ORDER-1 was already closed.\n\nTest Shop and Waaiio have been told. Please don't send it again. Someone will contact you about it.",
      key: `dva-late-w11a/${recordId}`,
    });
    expect(f.sendEmail.mock.calls[1][0]).toEqual({
      to: verified.email, subject: 'About your payment for order ORDER-1',
      text: "↩️ We've returned ₦12,345.67 to the account it was sent from.\n\nIt may take up to 24 hours to show.",
      key: `dva-late-w11b/${recordId}`,
    });
    expect(f.rpc).toHaveBeenCalledWith('svc_dva_notice_dispatch', { p_record_id: recordId, p_which: 'w11b', p_token: 'token-b' });
  });

  it('does not stamp an unsuccessful email and honors the W11b pending gate', async () => {
    const f = setup({ 'svc_dva_notice_claim:w11b': { status: 'in_progress' } });
    f.sendEmail.mockResolvedValueOnce(false);
    const result = await processTitanDvaNotice(f.db, recordId, { sendEmail: f.sendEmail });
    expect(result.customer).toBe('failed');
    expect(result.customerReturn).toBe('skipped');
    expect(f.sendEmail).toHaveBeenCalledTimes(1);
    expect(f.rpc.mock.calls.map(([name]) => name)).not.toContain('svc_dva_notice_stamp');
  });

  it('does not repeat a sent email on worker retries', async () => {
    const f = setup({
      'svc_dva_notice_claim:w11a': { status: 'already_sent' },
      'svc_dva_notice_claim:w11b': { status: 'already_sent' },
    });
    expect(await processTitanDvaNotice(f.db, recordId, { sendEmail: f.sendEmail })).toMatchObject({ customer: 'sent', customerReturn: 'sent' });
    expect(f.sendEmail).not.toHaveBeenCalled();
  });

  it('does not send for rejected dispatch or invalid contact authority', async () => {
    const f = setup({
      'svc_dva_notice_dispatch:w11a': { status: 'unavailable' },
      'svc_dva_notice_dispatch:w11b': { ...verified, email: 'alias@whatsapp.waaiio.com' },
    });
    expect(await processTitanDvaNotice(f.db, recordId, { sendEmail: f.sendEmail })).toMatchObject({ customer: 'failed', customerReturn: 'failed' });
    expect(f.sendEmail).not.toHaveBeenCalled();
  });

  it('fails closed on a missing explicit notice flag even in configured staging', async () => {
    const f = setup();
    vi.stubEnv('TITAN_DVA_NOTICES_ENABLED', 'false');
    await processTitanDvaNotice(f.db, recordId, { sendEmail: f.sendEmail });
    expect(f.sendEmail).not.toHaveBeenCalled();
    expect(f.rpc).toHaveBeenCalledWith('svc_dva_notice_claim', {
      p_record_id: recordId, p_which: 'w11a', p_provider_domain: 'test', p_provider_integration_id: 123, p_email_enabled: false,
    });
  });

  it('sweeps bounded candidates and keeps the external channel unavailable', async () => {
    config.enabled = false;
    const f = setup({
      'svc_dva_notice_claim:w11a': { status: 'resolved_first' },
      'svc_dva_notice_claim:w11b': { status: 'unavailable' },
    });
    await expect(sweepTitanDvaNotices(f.db)).resolves.toEqual({ processed: 1, failed: 0 });
    expect(f.rpc).toHaveBeenCalledWith('svc_dva_notice_candidates', { p_limit: 20, p_email_enabled: false });
  });
});
