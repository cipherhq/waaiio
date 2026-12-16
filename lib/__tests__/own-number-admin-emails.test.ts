/**
 * Own number, S4 staff words (F1 to F5, F16, F17): the emails staff send to owners, off and open, and where an
 * activated owner lands. Real routes; database, email and the open value stubbed.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';
import { readFileSync } from 'node:fs';
import { btn, h, wrap } from '@/lib/email/templates';

const H = vi.hoisted(() => ({
  open: false, email: vi.fn(), audit: vi.fn(), limit: vi.fn(), authorize: vi.fn(),
  shop: {} as Record<string, unknown>, sharedRow: null as unknown, channelFilters: {} as Record<string, unknown>,
}));
vi.mock('@/lib/channels/own-number-open', () => ({ ownNumberOpenToEveryone: async () => H.open }));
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
  auth: { admin: { generateLink: async () => ({ data: { user: { id: 'owner' }, properties: { action_link: 'https://x.test/act', hashed_token: 'hash-test-1' } }, error: null }) } },
  from: (table: string) => {
    const row = () => (table === 'businesses' ? H.shop : table === 'whatsapp_channels' ? H.sharedRow
      : { id: 'onb', target_user_id: 'owner', target_email: 'a@example.test', business_id: 'biz', status: 'customer_action_required' });
    const q: Record<string, unknown> = {};
    for (const m of ['select', 'in', 'order', 'insert', 'update', 'delete']) q[m] = () => q;
    q.eq = (c: string, v: unknown) => { if (table === 'whatsapp_channels') H.channelFilters[c] = v; return q; };
    q.single = async () => ({ data: row(), error: null });
    q.maybeSingle = async () => ({ data: table === 'admin_onboarding_invites' && !H.shop.existing ? null : row(), error: null });
    q.then = (ok: (v: unknown) => unknown) => Promise.resolve({ data: null, error: null }).then(ok);
    return q;
  },
}) }));
import { POST as invite } from '@/app/api/admin/onboarding/route';
import { POST as act } from '@/app/api/admin/onboarding/[id]/route';

beforeEach(() => {
  vi.stubEnv('ENABLE_CHANNEL_ALLOCATION_OPERATIONS', 'true'); vi.stubEnv('NEXT_PUBLIC_APP_URL', 'https://www.waaiio.com');
  H.open = false; H.sharedRow = { id: 'ch' }; H.channelFilters = {};
  H.shop = { existing: true, id: 'biz', owner_id: 'owner', status: 'active', wa_method: 'shared', assigned_channel_id: 'ch' };
  for (const f of [H.email, H.audit, H.limit, H.authorize]) f.mockReset();
  H.email.mockResolvedValue({ success: true }); H.audit.mockResolvedValue({ error: null }); H.limit.mockResolvedValue(null);
  H.authorize.mockResolvedValue({ userId: 'admin', role: 'admin' });
});
const post = (body: unknown) => new NextRequest('https://x.test/api', { method: 'POST', body: JSON.stringify(body) });
const setUp = () => act(post({ action: 'whatsapp_instructions' }), { params: Promise.resolve({ id: 'onb' }) });

describe('invite email (F1)', () => {
  it.each([
    [false, 'Paid plans still require your authorization. Connecting your own WhatsApp number is coming soon.'],
    [true, 'Paid plans, and connecting your own WhatsApp number, still need your go-ahead.'],
  ])('open=%s', async (open, line) => {
    H.open = open; H.shop.existing = false;
    expect((await invite(post({}))).status).toBe(201);
    expect(H.email.mock.calls[0][0].html).toContain(`<p>You must set your own password and accept Waaiio's terms and privacy policy. ${line}</p>`);
  });
});

describe('set-up email (F2 to F4)', () => {
  it('off: refused before anything is sent, counted or recorded', async () => {
    const res = await setUp();
    expect(res.status).toBe(503);
    expect(await res.json()).toEqual({ error: "Own number: coming soon; owners can't connect one yet." });
    expect(H.email).not.toHaveBeenCalled(); expect(H.limit).not.toHaveBeenCalled(); expect(H.audit).not.toHaveBeenCalled();
  });
  it('open: exact words', async () => {
    H.open = true;
    expect((await setUp()).status).toBe(200);
    // E2: the shared layout (heading, brand button); the approved words are unchanged.
    expect(H.email).toHaveBeenCalledWith({ to: 'a@example.test', subject: 'Connect your own WhatsApp number', html: wrap(`${h('Connect your own WhatsApp number')}
<p>Sign in to your Waaiio account first (and finish activation if you haven't). You need an email you confirm with a code from us, a new SIM with a number that has never had WhatsApp, a Facebook business account, and a card on your Meta account. Meta bills you for WhatsApp messages. Waaiio adds no WhatsApp message fee. Plan and transaction fees still apply. Never share a code or password with anyone, including Waaiio.</p>
${btn('Open my number page', 'https://www.waaiio.com/dashboard/whatsapp/connect')}
<p>Happy on Waaiio's shared number? You don't need to do anything.</p>`) });
    expect(H.channelFilters).toEqual({ id: 'ch', channel_type: 'shared', is_active: true });
  });
  it.each([
    ['no working shared number', () => { H.sharedRow = null; }],
    ['nothing assigned', () => { H.shop.assigned_channel_id = null; }],
    ['not on shared', () => { H.shop.wa_method = 'transfer'; }],
  ])('open, %s: no "you don\'t need to do anything"', async (_name, change) => {
    H.open = true; change();
    expect((await setUp()).status).toBe(200);
    expect(H.email.mock.calls[0][0].html).not.toContain('Happy on');
  });
  it('open does not skip the checks: not an admin, rate limited, not the owner', async () => {
    H.open = true;
    H.authorize.mockResolvedValueOnce(null);
    expect((await setUp()).status).toBe(401);
    H.limit.mockResolvedValueOnce(new Response(null, { status: 429 }));
    expect((await setUp()).status).toBe(429);
    H.shop.owner_id = 'someone-else';
    expect((await setUp()).status).toBe(409);
    expect(H.email).not.toHaveBeenCalled();
  });
});

describe('other staff lines (source)', () => {
  it('F5: only while open does an owner go to the connect page', () => {
    expect(readFileSync('app/activate/page.tsx', 'utf8')).toContain("result.whatsapp_authorization_required && await fetchOwnNumberOpen() ? `/dashboard/whatsapp/connect");
  });
  it('F16, F17', () => {
    const route = readFileSync('app/api/admin/onboarding/[id]/route.ts', 'utf8');
    expect(route).not.toMatch(/owner-managed dedicated|dedicated WABA|owner WABA setup|WABA candidate state/);
    expect(readFileSync('app/api/demo-request/route.ts', 'utf8')).toContain('>WhatsApp Business account?</td>');
  });
});
