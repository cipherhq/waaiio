/**
 * Admin onboarding activation link (staging, 2026-12-15): the owner clicked "Activate my account" and
 * landed on /login with "Invalid confirmation link".
 *
 * Root cause: the email carried `generateLink().properties.action_link`, a Supabase /auth/v1/verify
 * link. For a server-generated link Supabase redirects with the session in the URL fragment, which
 * the server-side /auth/callback never receives. The email now links to our own callback with the
 * hashed token, which the callback verifies with verifyOtp.
 *
 * Real create, retry and resend routes; database, email and audit stubbed.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';

const H = vi.hoisted(() => ({
  email: vi.fn(), audit: vi.fn(), limit: vi.fn(), authorize: vi.fn(), generateLink: vi.fn(),
  status: 'customer_action_required',
}));
vi.mock('@/lib/channels/own-number-open', () => ({ ownNumberOpenToEveryone: async () => false }));
vi.mock('@/lib/admin-auth', () => ({ requirePlatformAdmin: H.authorize }));
vi.mock('@/lib/admin-step-up', () => ({ consumeStepUp: vi.fn(), StepUpError: class extends Error {} }));
vi.mock('@/lib/rate-limit', () => ({ rateLimitResponseAsync: H.limit }));
vi.mock('@/lib/email/client', () => ({ sendEmail: H.email }));
vi.mock('@/lib/admin-audit', () => ({ logAdminAudit: H.audit }));
vi.mock('@/lib/onboarding/auth-user', () => ({ authUserExists: async () => false }));
vi.mock('@/lib/onboarding/admin-assisted', () => ({
  validateAdminOnboardingInput: async () => ({ request_key: 'k', owner_email: 'a@example.test', owner_first_name: 'A', owner_last_name: 'B', business_name: 'Shop', intended_plan: 'free', whatsapp_method: 'shared', bot_code: 'SHOP' }),
  provisionAdminBusiness: async () => ({ id: 'biz' }), assertWhatsAppNameAvailable: async () => undefined,
}));
vi.mock('@/lib/supabase/service', () => ({ createServiceClient: () => ({
  auth: { admin: { generateLink: H.generateLink, deleteUser: vi.fn(async () => ({ error: null })) } },
  from: (table: string) => {
    const row = () => ({ id: 'onb', target_user_id: 'owner', target_email: 'a@example.test', business_id: 'biz', status: H.status, metadata: { input: {} } });
    const q: Record<string, unknown> = {};
    for (const m of ['select', 'in', 'order', 'insert', 'update', 'delete', 'eq']) q[m] = () => q;
    q.single = async () => ({ data: row(), error: null });
    q.maybeSingle = async () => ({ data: table === 'admin_onboarding_invites' && H.status === 'new' ? null : row(), error: null });
    q.then = (ok: (v: unknown) => unknown) => Promise.resolve({ data: null, error: null }).then(ok);
    return q;
  },
}) }));
import { POST as create } from '@/app/api/admin/onboarding/route';
import { POST as act } from '@/app/api/admin/onboarding/[id]/route';

const HASH = 'a1b2c3d4e5f6';
beforeEach(() => {
  vi.stubEnv('ENABLE_CHANNEL_ALLOCATION_OPERATIONS', 'true'); vi.stubEnv('NEXT_PUBLIC_APP_URL', 'https://staging.waaiio.com');
  for (const f of [H.email, H.audit, H.limit, H.authorize, H.generateLink]) f.mockReset();
  H.email.mockResolvedValue({ success: true }); H.audit.mockResolvedValue({ error: null }); H.limit.mockResolvedValue(null);
  H.authorize.mockResolvedValue({ userId: 'admin', role: 'admin' });
  H.generateLink.mockResolvedValue({ data: { user: { id: 'owner' }, properties: {
    action_link: 'https://project.supabase.co/auth/v1/verify?token=x&type=invite&redirect_to=https://staging.waaiio.com/auth/callback', hashed_token: HASH,
  } }, error: null });
});
const post = (body: unknown) => new NextRequest('https://staging.waaiio.com/api', { method: 'POST', body: JSON.stringify(body) });
const emailedHtml = () => String(H.email.mock.calls[0][0].html);
const emailedHref = () => emailedHtml().match(/href="([^"]+)"[^>]*>Activate my account</)![1];

describe('admin onboarding emails link to our callback with the hashed token', () => {
  it('create: invite link', async () => {
    H.status = 'new';
    expect((await create(post({}))).status).toBe(201);
    expect(emailedHtml()).toContain(`https://staging.waaiio.com/auth/callback?token_hash=${HASH}&type=invite&next=%2Factivate`);
    expect(emailedHtml()).not.toContain('/auth/v1/verify');
    const href = new URL(emailedHref());
    expect([href.pathname, href.searchParams.get('token_hash'), href.searchParams.get('type'), href.searchParams.get('next')]).toEqual(['/auth/callback', HASH, 'invite', '/activate']);
  });

  it('retry: invite link', async () => {
    H.status = 'failed';
    expect((await act(post({ action: 'retry' }), { params: Promise.resolve({ id: 'onb' }) })).status).toBe(200);
    expect(emailedHtml()).toContain(`https://staging.waaiio.com/auth/callback?token_hash=${HASH}&type=invite&next=%2Factivate`);
    expect(emailedHtml()).not.toContain('/auth/v1/verify');
  });

  it('resend: recovery link', async () => {
    H.status = 'customer_action_required';
    expect((await act(post({ action: 'resend' }), { params: Promise.resolve({ id: 'onb' }) })).status).toBe(200);
    expect(H.generateLink).toHaveBeenCalledWith(expect.objectContaining({ type: 'recovery', email: 'a@example.test' }));
    expect(emailedHtml()).toContain(`https://staging.waaiio.com/auth/callback?token_hash=${HASH}&type=recovery&next=%2Factivate`);
    expect(emailedHtml()).not.toContain('/auth/v1/verify');
  });

  it('refuses to send when Supabase returns no hashed token', async () => {
    H.status = 'customer_action_required';
    H.generateLink.mockResolvedValue({ data: { user: { id: 'owner' }, properties: { action_link: 'https://project.supabase.co/auth/v1/verify?token=x' } }, error: null });
    expect((await act(post({ action: 'resend' }), { params: Promise.resolve({ id: 'onb' }) })).status).toBe(500);
    expect(H.email).not.toHaveBeenCalled();
  });
});
