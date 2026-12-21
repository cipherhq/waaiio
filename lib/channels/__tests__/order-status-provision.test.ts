import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { SupabaseClient } from '@supabase/supabase-js';
import { NextRequest } from 'next/server';
import { clientOwnershipConfirmed, provisionOrderStatus, type OrderProvisionScope } from '@/lib/channels/order-status-provision';
import { REQUIRED_TEMPLATES } from '@/lib/channels/capability-template-definitions';
import { WAAIIO_TEMPLATES, provisionTemplates } from '@/lib/channels/provision-templates';
import { encryptToken } from '@/lib/encryption';
import { isWithheldTemplateName, readWithheldTemplateInventory } from '@/lib/channels/template-creation-eligibility';
import { MetaCloudService, TemplateCreateError, type CreateTemplateInput } from '@/lib/channels/meta-cloud';

const route = vi.hoisted(() => { process.env.TOKEN_ENCRYPTION_KEY = 'cd'.repeat(32);
  return { db: null as unknown, auth: null as unknown, beforeAuth: vi.fn() };
});
vi.mock('@/lib/supabase/service', () => ({ createServiceClient: () => route.db }));
vi.mock('@/lib/supabase/server', () => ({ createClient: async () => { route.beforeAuth(); return route.auth; } }));
vi.mock('@/lib/logger', () => ({ logger: { info: vi.fn(), debug: vi.fn(), warn: vi.fn(), error: vi.fn() } }));

const BUSINESS = '11111111-1111-4111-8111-111111111111';
const OWNER = 'synthetic-owner';
const CHANNEL = 'synthetic-channel';
const WABA = '1111';
const PHONE = '2222';
const PORTFOLIO = '3333';
const PLATFORM_WABA = '4444';
const OWN_KEY = 'synthetic-own-key';
const PLATFORM_KEY = 'synthetic-platform-key';
const full = REQUIRED_TEMPLATES.ordering[0];
const legacy = WAAIIO_TEMPLATES.find(t => t.name === 'order_status_update')!;
const row = (definition = full, status = 'APPROVED', id = '5001') => ({ ...definition, id, status });
const ownership = (own = 'CLIENT_OWNED') => ({ data: [{ id: WABA, ownership_type: own }, { id: PLATFORM_WABA, ownership_type: 'SELF' }] });

function fixture() {
  const business = { id: BUSINESS, owner_id: OWNER, status: 'active', messaging_suspended: false, assigned_channel_id: CHANNEL, whatsapp_channel_id: CHANNEL };
  const channel = { id: CHANNEL, business_id: BUSINESS, provider: 'meta_cloud', channel_type: 'dedicated', connection_method: 'embedded_signup',
    connection_status: 'active', is_active: true, waba_id: WABA, phone_number_id: PHONE, meta_access_token: encryptToken(OWN_KEY), meta_token_expires_at: null as string | null };
  const candidate = { id: 'synthetic-candidate', status: 'ready', business_id: BUSINESS, connection_source: 'embedded_signup', waba_id: WABA, phone_number_id: PHONE, meta_access_token: channel.meta_access_token };
  const state = { platform: [] as unknown[], platformError: null as unknown, channelError: null as unknown, channelMissing: false,
    promotionChannelId: CHANNEL, promotionOk: true, allowOwner: true, afterPromotion: null as (() => void) | null };
  const rpc = vi.fn(async (name: string) => {
    if (name === 'promote_candidate_with_merchant_auth') {
      state.afterPromotion?.();
      return { data: { ok: state.promotionOk, channel_id: state.promotionChannelId }, error: null };
    }
    return { data: {}, error: null };
  });
  const lookup = (table: string) => table === 'businesses' ? { data: state.allowOwner ? { ...business } : null, error: null }
    : table === 'whatsapp_channel_candidates' ? { data: { ...candidate }, error: null }
    : table === 'own_number_attempts' ? { data: null, error: null } : { data: state.channelMissing ? null : { ...channel }, error: state.channelError };
  const db = { rpc, auth: { getClaims: async () => ({ data: { claims: { session_id: 'synthetic-session', sub: OWNER } } }) }, from: (table: string) => {
    const query = { select: vi.fn().mockReturnThis(), eq: vi.fn().mockReturnThis(), or: vi.fn().mockReturnThis(), abortSignal: vi.fn().mockReturnThis(),
      limit: vi.fn(async () => ({ data: state.platform, error: state.platformError })),
      maybeSingle: vi.fn(async () => lookup(table)),
      single: vi.fn(async () => lookup(table)) };
    return query;
  } } as unknown as SupabaseClient;
  const scope: OrderProvisionScope = { db, businessId: BUSINESS, ownerId: OWNER, channelId: CHANNEL, wabaId: WABA, phoneId: PHONE,
    token: OWN_KEY, expectedStoredToken: channel.meta_access_token, deadline: Date.now() + 20_000 };
  route.db = db;
  route.auth = { from: db.from, auth: { getUser: async () => ({ data: { user: { id: OWNER } } }), getSession: async () => ({ data: { session: { access_token: 'synthetic-session-token' } } }) } };
  return { business, channel, candidate, state, scope, rpc };
}

let inventory: unknown[];
let inventoryPages: unknown[];
let ownershipResponse: unknown;
let onInventory: (() => void) | null;
let onOwnership: (() => void) | null;
let onPost: (() => Response | Promise<Response>) | null;
let calls: { url: URL; method: string; key: string | null; body: unknown; signal: AbortSignal | null | undefined }[];
const templatePosts = () => calls.filter(c => c.method === 'POST');
const accountReads = () => calls.filter(c => c.url.pathname.endsWith('/client_whatsapp_business_accounts'));
const inventoryReads = () => calls.filter(c => c.method === 'GET' && c.url.pathname.endsWith('/message_templates'));

beforeEach(() => {
  vi.stubEnv('META_PLATFORM_BUSINESS_ID', PORTFOLIO);
  vi.stubEnv('META_CLOUD_WABA_ID', PLATFORM_WABA);
  vi.stubEnv('META_CLOUD_ACCESS_TOKEN', PLATFORM_KEY);
  vi.stubEnv('META_GRAPH_API_VERSION', 'v22.0');
  vi.stubEnv('ENABLE_CHANNEL_ALLOCATION_OPERATIONS', 'true');
  vi.stubEnv('META_ORDER_STATUS_OWNERSHIP_CERTIFIED_FOR', `${PORTFOLIO}:v22.0`);
  inventory = [];
  inventoryPages = [];
  ownershipResponse = ownership();
  onInventory = onOwnership = onPost = null;
  calls = [];
  route.beforeAuth.mockReset();
  vi.stubGlobal('fetch', vi.fn(async (input: string, opts?: RequestInit) => {
    const url = new URL(input);
    const method = opts?.method || 'GET';
    calls.push({ url, method, key: new Headers(opts?.headers).get('authorization'), body: opts?.body ? JSON.parse(String(opts.body)) : null, signal: opts?.signal });
    if (url.pathname.endsWith('/client_whatsapp_business_accounts')) {
      onOwnership?.();
      return Response.json(ownershipResponse);
    }
    if (method === 'POST') {
      if (onPost) return onPost();
      if ((calls.at(-1)?.body as { name?: string } | null)?.name === 'order_status_update') inventory = [row(full, 'PENDING')];
      return Response.json({ id: '5001', status: 'PENDING', category: 'UTILITY' });
    }
    if (url.searchParams.has('name')) return Response.json({ data: [] });
    onInventory?.();
    return Response.json(inventoryPages.length ? inventoryPages.shift() : { data: inventory });
  }));
});
afterEach(() => { vi.unstubAllGlobals(); vi.unstubAllEnvs(); });

describe('canonical order-status provisioning and current scope', () => {
  it('creates only the approved canonical contract via own key after complete ownership proof, then verifies pending', async () => {
    const { scope } = fixture();
    expect(await provisionOrderStatus(scope)).toMatchObject({ action: 'created', readiness: 'pending', status: 'PENDING' });
    expect(templatePosts()).toHaveLength(1);
    expect(templatePosts()[0]).toMatchObject({ key: `Bearer ${OWN_KEY}`, body: { ...full, allow_category_change: false } });
    expect(templatePosts()[0].url.pathname).toContain(`/${WABA}/message_templates`);
    expect(inventoryReads()).toHaveLength(2);
    expect(inventoryReads().every(c => c.key === `Bearer ${OWN_KEY}`)).toBe(true);
    expect(accountReads()).toHaveLength(2);
    expect(accountReads().every(c => c.key === `Bearer ${PLATFORM_KEY}` && c.url.pathname.endsWith(`/${PORTFOLIO}/client_whatsapp_business_accounts`))).toBe(true);
    expect(calls.every(c => c.signal instanceof AbortSignal)).toBe(true);
  });

  it('shows ready only on approved exact readback, not POST acknowledgement', async () => {
    const { scope } = fixture();
    onPost = () => { inventory = [row(full)]; return Response.json({ id: '5001', status: 'APPROVED' }); };
    expect(await provisionOrderStatus(scope)).toMatchObject({ action: 'created', readiness: 'approved_full' });
    expect(templatePosts()).toHaveLength(1);
  });

  it.each([
    [row(full), 'approved_full'], [row(legacy), 'approved_legacy'], [row(full, 'PENDING'), 'pending'],
    [row(full, 'REJECTED'), 'needs_attention'], [row({ ...full, category: 'MARKETING' }), 'needs_attention'],
    [row({ ...full, components: [{ type: 'BODY', text: 'Merchant custom' }] }), 'needs_attention'],
  ])('preserves an existing exact locale and reports its actual status', async (existing, expected) => {
    inventory = [existing];
    expect(await provisionOrderStatus(fixture().scope)).toMatchObject({ action: 'skipped', readiness: expected });
    expect(templatePosts()).toHaveLength(0);
  });

  it('other locale alone does not count as the canonical en_US template', async () => {
    inventory = [row({ ...full, language: 'pt_BR' })];
    expect(await provisionOrderStatus(fixture().scope)).toMatchObject({ action: 'created' });
    expect(templatePosts()[0].body).toMatchObject({ language: 'en_US' });
  });

  it('no deployment certification means no create even with an otherwise current own account', async () => {
    vi.stubEnv('META_ORDER_STATUS_OWNERSHIP_CERTIFIED_FOR', '');
    expect(await provisionOrderStatus(fixture().scope)).toMatchObject({ action: 'needs_attention', reason: 'ownership_unavailable' });
    expect(accountReads()).toHaveLength(0);
    expect(templatePosts()).toHaveLength(0);
  });

  it.each(['portfolio', 'graph_version'])('certificate mismatch for %s denies ownership lookup and creation', async field => {
    if (field === 'portfolio') vi.stubEnv('META_PLATFORM_BUSINESS_ID', '9999');
    else vi.stubEnv('META_GRAPH_API_VERSION', 'v23.0');
    expect(await provisionOrderStatus(fixture().scope)).toMatchObject({ reason: 'ownership_unavailable' });
    expect(accountReads()).toHaveLength(0);
    expect(templatePosts()).toHaveLength(0);
  });

  it.each(['SELF', 'OTHER', 'UNKNOWN'])('denies an exact provider ownership relation %s', async relation => {
    ownershipResponse = ownership(relation);
    expect(await provisionOrderStatus(fixture().scope)).toMatchObject({ action: 'needs_attention', reason: 'ownership_unavailable' });
    expect(templatePosts()).toHaveLength(0);
  });

  it.each(['absent', 'malformed', 'duplicate', 'conflict'])('denies %s provider ownership evidence', async issue => {
    ownershipResponse = issue === 'absent' ? { data: [{ id: PHONE, ownership_type: 'CLIENT_OWNED' }] }
      : issue === 'malformed' ? { data: [{ id: WABA, ownership_type: null }] }
      : { data: [{ id: WABA, ownership_type: 'CLIENT_OWNED' }, { id: WABA, ownership_type: issue === 'duplicate' ? 'CLIENT_OWNED' : 'SELF' }] };
    expect(await provisionOrderStatus(fixture().scope)).toMatchObject({ reason: 'ownership_unavailable' });
    expect(templatePosts()).toHaveLength(0);
  });

  it.each(['foreign_owner', 'suspended', 'messaging_suspended', 'moved', 'retired', 'hosted', 'shared', 'wrong_waba', 'malformed_phone', 'rotated_key', 'expired', 'local_platform', 'platform_db_error', 'configured_platform'])('denies %s before provider calls', async issue => {
    const f = fixture();
    if (issue === 'foreign_owner') f.business.owner_id = 'new-owner';
    if (issue === 'suspended') f.business.status = 'suspended';
    if (issue === 'messaging_suspended') f.business.messaging_suspended = true;
    if (issue === 'moved') f.business.assigned_channel_id = 'new-channel';
    if (issue === 'retired') f.channel.is_active = false;
    if (issue === 'hosted') f.channel.connection_method = 'waaiio_hosted';
    if (issue === 'shared') f.channel.channel_type = 'shared';
    if (issue === 'wrong_waba') f.channel.waba_id = '9876';
    if (issue === 'malformed_phone') f.scope.phoneId = '../foreign';
    if (issue === 'rotated_key') f.channel.meta_access_token = encryptToken('rotated-synthetic');
    if (issue === 'expired') f.channel.meta_token_expires_at = '2000-01-01T00:00:00Z';
    if (issue === 'local_platform') f.state.platform = [{ id: 'inactive-hosted' }];
    if (issue === 'platform_db_error') f.state.platformError = { message: 'fixture read error' };
    if (issue === 'configured_platform') vi.stubEnv('META_CLOUD_WABA_ID', WABA);
    expect(await provisionOrderStatus(f.scope)).toMatchObject({ reason: 'scope_unavailable' });
    expect(calls).toHaveLength(0);
  });

  it.each(['owner', 'key', 'move'])('scope %s changes during inventory before POST and denies further provider work', async field => {
    const f = fixture();
    onInventory = () => { if (field === 'owner') f.business.owner_id = 'new-owner'; if (field === 'key') f.channel.meta_access_token = encryptToken('rotated'); if (field === 'move') f.channel.waba_id = '9876'; };
    await provisionOrderStatus(f.scope);
    expect(inventoryReads()).toHaveLength(1);
    expect(accountReads()).toHaveLength(0);
    expect(templatePosts()).toHaveLength(0);
  });

  it('a moved account after the first inventory page receives no subsequent page or POST', async () => {
    const f = fixture();
    inventoryPages = [{ data: [row({ ...full, language: 'pt_BR' })], paging: { next: 'more', cursors: { after: 'next' } } }, { data: [] }];
    onInventory = () => { f.business.assigned_channel_id = 'new-channel'; };
    expect(await provisionOrderStatus(f.scope)).toMatchObject({ readiness: 'needs_attention' });
    expect(inventoryReads()).toHaveLength(1);
    expect(templatePosts()).toHaveLength(0);
  });

  it('a key rotated during post-create paginated readback gets no later page and remains unverified', async () => {
    const f = fixture();
    onPost = () => {
      inventoryPages = [{ data: [row(full)], paging: { next: 'more', cursors: { after: 'next' } } }, { data: [] }];
      onInventory = () => { f.channel.meta_access_token = encryptToken('new-key'); };
      return Response.json({ id: '5001' });
    };
    expect(await provisionOrderStatus(f.scope)).toMatchObject({ action: 'created', readiness: 'needs_attention' });
    expect(templatePosts()).toHaveLength(1);
    expect(inventoryReads()).toHaveLength(2);
  });

  it('scope changes during ownership read deny POST', async () => {
    const f = fixture();
    onOwnership = () => { f.channel.meta_access_token = encryptToken('new'); };
    expect(await provisionOrderStatus(f.scope)).toMatchObject({ reason: 'ownership_unavailable' });
    expect(templatePosts()).toHaveLength(0);
  });

  it.each(['owner', 'key', 'move'])('scope %s changes during POST: no stale readback, no replacement attempt', async field => {
    const f = fixture();
    onPost = () => { if (field === 'owner') f.business.owner_id = 'new-owner'; if (field === 'key') f.channel.meta_access_token = encryptToken('rotated'); if (field === 'move') f.channel.waba_id = '9876'; return Response.json({ id: '5001', status: 'APPROVED' }); };
    expect(await provisionOrderStatus(f.scope)).toMatchObject({ action: 'created', readiness: 'needs_attention', reason: 'readback_unavailable' });
    expect(templatePosts()).toHaveLength(1);
    expect(accountReads()).toHaveLength(1);
    expect(inventoryReads()).toHaveLength(1);
  });

  it('aborted input or elapsed absolute deadline causes zero provider calls', async () => {
    const f = fixture();
    await provisionOrderStatus({ ...f.scope, deadline: Date.now() - 1 });
    const controller = new AbortController(); controller.abort();
    await provisionOrderStatus({ ...f.scope, signal: controller.signal });
    expect(calls).toHaveLength(0);
  });

  it('absolute expiry during an earlier inventory request blocks POST even with un-aborted request', async () => {
    const f = fixture();
    onInventory = () => { f.scope.deadline = Date.now() - 1; };
    await provisionOrderStatus(f.scope);
    expect(templatePosts()).toHaveLength(0);
  });

  it.each([2388024, undefined])('single duplicate or ambiguous code-100 response (%s) rereads only, never retries', async subcode => {
    onPost = () => { inventory = [row(full)]; return Response.json({ error: { code: 100, error_subcode: subcode, message: 'raw provider details' } }, { status: 400 }); };
    expect(await provisionOrderStatus(fixture().scope)).toMatchObject({ action: 'needs_attention', readiness: 'approved_full' });
    expect(templatePosts()).toHaveLength(1);
    expect(inventoryReads()).toHaveLength(2);
  });

  it('two concurrent invocations handle the provider duplicate without a second POST per invocation', async () => {
    const a = fixture().scope;
    // Both calls have observed absence before either gets a POST response.
    let releaseFirst: ((response: Response) => void) | undefined;
    let postCount = 0;
    onPost = () => {
      postCount++;
      if (postCount === 1) return new Promise<Response>(resolve => { releaseFirst = resolve; });
      inventory = [row(full)];
      releaseFirst?.(Response.json({ id: '5001', status: 'APPROVED' }));
      return Response.json({ error: { code: 100, error_subcode: 2388024 } }, { status: 400 });
    };
    const results = await Promise.all([provisionOrderStatus(a), provisionOrderStatus(a)]);
    expect(templatePosts()).toHaveLength(2);
    expect(results.filter(r => r.action === 'created')).toHaveLength(1);
    expect(results.every(r => r.readiness === 'approved_full')).toBe(true);
  });

  it.each([[403, 200], [400, 190], [400, 10], [400, 200]])('provider permission refusal %s/%s stops after the single POST, with no further reads or writes', async (status, code) => {
    onPost = () => Response.json({ error: { code, message: 'opaque provider details' } }, { status });
    expect(await provisionOrderStatus(fixture().scope)).toMatchObject({ reason: 'create_unverified', readiness: 'needs_attention' });
    expect(templatePosts()).toHaveLength(1);
    expect(accountReads()).toHaveLength(1);
    expect(inventoryReads()).toHaveLength(1);
  });

  it('transport uncertainty gets only one POST and a fresh absent read does not report readiness', async () => {
    onPost = () => { throw new Error('opaque network error'); };
    expect(await provisionOrderStatus(fixture().scope)).toMatchObject({ action: 'needs_attention', reason: 'create_unverified' });
    expect(templatePosts()).toHaveLength(1);
    expect(inventoryReads()).toHaveLength(2);
  });

  it('acknowledged POST with no readable inventory stays created but not ready', async () => {
    onPost = () => { onInventory = () => { throw new Error('fixture read failed'); }; return Response.json({ id: '5001', status: 'APPROVED' }); };
    expect(await provisionOrderStatus(fixture().scope)).toMatchObject({ action: 'created', readiness: 'needs_attention', reason: 'readback_unavailable' });
    expect(templatePosts()).toHaveLength(1);
  });

  it('structured provider rejection is sanitized and preserves exact duplicate codes', async () => {
    onPost = () => Response.json({ error: { code: 100, error_subcode: 2388024, message: 'private raw error' } }, { status: 400 });
    const cloud = new MetaCloudService({ accessToken: OWN_KEY, wabaId: WABA, phoneNumberId: PHONE });
    await expect(cloud.createTemplate({ ...full, components: full.components as CreateTemplateInput['components'] }, { signal: new AbortController().signal, safeErrors: true })).rejects.toMatchObject({ name: TemplateCreateError.name, httpStatus: 400, code: 100, subcode: 2388024, message: 'Template creation not acknowledged' });
  });
});

describe('complete platform-relation pagination', () => {
  const signal = new AbortController().signal;
  it('validates every page, ignores supplied next URL, and finds the exact target on a later page', async () => {
    const getClientWhatsAppBusinessAccounts = vi.fn().mockResolvedValueOnce({ data: [{ id: PLATFORM_WABA, ownership_type: 'SELF' }], paging: { next: 'https://untrusted.example', cursors: { after: 'cursor-1' } } }).mockResolvedValueOnce({ data: [{ id: WABA, ownership_type: 'CLIENT_OWNED' }] });
    expect(await clientOwnershipConfirmed({ getClientWhatsAppBusinessAccounts }, PORTFOLIO, WABA, signal)).toBe(true);
    expect(getClientWhatsAppBusinessAccounts).toHaveBeenNthCalledWith(2, PORTFOLIO, { after: 'cursor-1', signal });
  });
  it.each(['duplicate', 'cursor_loop', 'missing_cursor', 'incomplete', 'unauthorized', 'over_limit'])('denies %s inventory even after observing a positive target', async kind => {
    const getter = vi.fn().mockResolvedValueOnce({ data: [{ id: WABA, ownership_type: 'CLIENT_OWNED' }], paging: { next: 'more', cursors: { after: 'first' } } });
    if (kind === 'unauthorized') getter.mockRejectedValue(new Error('permission denied'));
    else if (kind === 'over_limit') { for (let i=0;i<20;i++) getter.mockResolvedValueOnce({ data: [{ id: String(9000+i), ownership_type: 'SELF' }], paging: { next: 'more', cursors: { after: `page-${i}` } } }); }
    else getter.mockResolvedValueOnce(kind === 'duplicate' ? { data: [{ id: WABA, ownership_type: 'CLIENT_OWNED' }] }
      : kind === 'cursor_loop' ? { data: [{ id: '5555', ownership_type: 'SELF' }], paging: { next: 'more', cursors: { after: 'first' } } }
      : kind === 'missing_cursor' ? { data: [{ id: '5555', ownership_type: 'SELF' }], paging: { next: 'more' } } : { error: 'unknown' });
    expect(await clientOwnershipConfirmed({ getClientWhatsAppBusinessAccounts: getter }, PORTFOLIO, WABA, signal)).toBe(false);
  });
});

describe('generic provisioning keeps legacy admin and quarantines incidental order creation', () => {
  it('explicit platform legacy setup retains the short exact definition', async () => {
    await provisionTemplates(PLATFORM_WABA, PLATFORM_KEY, { kind: 'platform_legacy' });
    expect(templatePosts().find(c => (c.body as { name?: string }).name === 'order_status_update')?.body).toEqual(legacy);
    expect(accountReads()).toHaveLength(0);
  });
  it('legacy platform setup cannot select a different WABA or credential', async () => {
    await provisionTemplates(WABA, OWN_KEY, { kind: 'platform_legacy' });
    expect(templatePosts().some(c => (c.body as { name?: string }).name === 'order_status_update')).toBe(false);
    expect(accountReads()).toHaveLength(0);
  });
  it('earlier unrelated template work consuming the absolute budget never starts a new order POST', async () => {
    const f = fixture();
    onPost = () => { f.scope.deadline = Date.now() - 1; return Response.json({ id: '5001', status: 'PENDING' }); };
    const result = await provisionTemplates(WABA, OWN_KEY, { kind: 'dedicated', scope: f.scope });
    expect(templatePosts().some(c => (c.body as { name?: string }).name === 'order_status_update')).toBe(false);
    expect(templatePosts().length).toBeGreaterThan(0);
    expect(result.orderStatusReadiness).toMatchObject({ reason: 'scope_unavailable' });
  });
  it('unscoped generic invocation does not create order template while preserving other definitions', async () => {
    const result = await provisionTemplates(PLATFORM_WABA, PLATFORM_KEY);
    expect(templatePosts().some(c => (c.body as { name?: string }).name === 'order_status_update')).toBe(false);
    expect(templatePosts().length).toBeGreaterThan(0);
    expect(result.orderStatusReadiness).toMatchObject({ reason: 'scope_unavailable' });
  });
});


describe('actual capability ordering POST entry point', () => {
  const request = () => new NextRequest('https://test.example/api/whatsapp/templates/provision', {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ business_id: BUSINESS, capability: 'ordering' }),
  });
  it('authorized merchant uses the exact current account and acknowledges only one canonical creation', async () => {
    fixture();
    const { POST } = await import('@/app/api/whatsapp/templates/provision/route');
    const response = await POST(request());
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ provisioned: true, results: [{ action: 'created', readiness: 'pending' }] });
    expect(templatePosts()).toHaveLength(1);
    expect(templatePosts()[0].key).toBe(`Bearer ${OWN_KEY}`);
  });
  it.each(['REJECTED', 'DISABLED', 'PAUSED', 'UNKNOWN'])('preserves the existing capability needs_attention response for %s', async status => {
    fixture();
    inventory = [row(full, status)];
    const { POST } = await import('@/app/api/whatsapp/templates/provision/route');
    const response = await POST(request());
    expect(await response.json()).toMatchObject({ provisioned: false, results: [{ status, action: 'needs_attention', readiness: 'needs_attention' }] });
    expect(templatePosts()).toHaveLength(0);
  });
  it.each([[row(legacy), 'approved_legacy'], [row(full), 'approved_full'], [row(full, 'PENDING'), 'pending']])('keeps approved or pending compatible records as skipped in the capability response', async (existing, readiness) => {
    fixture();
    inventory = [existing];
    const { POST } = await import('@/app/api/whatsapp/templates/provision/route');
    const response = await POST(request());
    expect(await response.json()).toMatchObject({ provisioned: false, results: [{ action: 'skipped', readiness }] });
    expect(templatePosts()).toHaveLength(0);
  });
  it('hosted merchant never creates a canonical template on its platform account', async () => {
    const f = fixture();
    f.channel.connection_method = 'waaiio_hosted';
    const { POST } = await import('@/app/api/whatsapp/templates/provision/route');
    const response = await POST(request());
    expect(await response.json()).toMatchObject({ provisioned: false, results: [{ action: 'needs_attention' }] });
    expect(templatePosts()).toHaveLength(0);
  });
  it('the deadline starts before authentication, not after an early slow await', async () => {
    fixture();
    const start = Date.now();
    const now = vi.spyOn(Date, 'now').mockReturnValue(start);
    route.beforeAuth.mockImplementation(() => { now.mockReturnValue(start + 21_000); });
    try {
      const { POST } = await import('@/app/api/whatsapp/templates/provision/route');
      const response = await POST(request());
      expect(await response.json()).toMatchObject({ provisioned: false, results: [{ reason: 'scope_unavailable' }] });
      expect(calls).toHaveLength(0);
    } finally { now.mockRestore(); }
  });
});


describe('actual authenticated number-promotion route uses committed account identity', () => {
  const request = () => new NextRequest('https://test.example/api/whatsapp/add-number/finish', {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ business_id: BUSINESS, candidate_id: 'synthetic-candidate', step_up_id: 'synthetic-step-up' }),
  });
  const orderPosts = () => templatePosts().filter(c => (c.body as { name?: string }).name === 'order_status_update');

  it('successful commitment sends one canonical order POST only with the candidate WABA, phone, owner and key', async () => {
    const f = fixture();
    // Before the authorized promotion the previous assignment is different; the committed result changes it.
    f.business.assigned_channel_id = 'old-channel';
    f.state.afterPromotion = () => { f.business.assigned_channel_id = CHANNEL; };
    const { POST } = await import('@/app/api/whatsapp/add-number/finish/route');
    const response = await POST(request());
    expect(await response.json()).toEqual({ success: true, channel_id: CHANNEL });
    expect(f.rpc).toHaveBeenCalledWith('promote_candidate_with_merchant_auth', expect.objectContaining({ p_business_id: BUSINESS, p_owner_user_id: OWNER, p_session_id: 'synthetic-session' }));
    expect(orderPosts()).toHaveLength(1);
    expect(orderPosts()[0]).toMatchObject({ key: `Bearer ${OWN_KEY}`, body: { ...full, allow_category_change: false } });
    expect(orderPosts()[0].url.pathname).toContain(`/${WABA}/message_templates`);
  });

  it.each(['channel', 'waba', 'phone', 'key', 'owner', 'hosted', 'no_owner', 'denied'])('promotion %s mismatch or denial makes no new order POST', async field => {
    const f = fixture();
    if (field === 'channel') f.state.promotionChannelId = 'wrong-channel';
    if (field === 'waba') f.state.afterPromotion = () => { f.channel.waba_id = '9999'; };
    if (field === 'phone') f.state.afterPromotion = () => { f.channel.phone_number_id = '9999'; };
    if (field === 'key') f.state.afterPromotion = () => { f.channel.meta_access_token = encryptToken('different'); };
    if (field === 'owner') f.state.afterPromotion = () => { f.business.owner_id = 'new-owner'; };
    if (field === 'hosted') { f.candidate.connection_source = 'waaiio_hosted'; f.channel.connection_method = 'waaiio_hosted'; }
    if (field === 'no_owner') f.state.allowOwner = false;
    if (field === 'denied') f.state.promotionOk = false;
    const { POST } = await import('@/app/api/whatsapp/add-number/finish/route');
    const response = await POST(request());
    expect(response.status).toBe(field === 'no_owner' ? 404 : field === 'denied' ? 409 : 200);
    expect(orderPosts()).toHaveLength(0);
  });

  it('promotion cannot start order provisioning after an early authentication wait consumes the entry deadline', async () => {
    fixture();
    const start = Date.now();
    const now = vi.spyOn(Date, 'now').mockReturnValue(start);
    route.beforeAuth.mockImplementation(() => { now.mockReturnValue(start + 21_000); });
    try {
      const { POST } = await import('@/app/api/whatsapp/add-number/finish/route');
      expect((await POST(request())).status).toBe(200);
      expect(orderPosts()).toHaveLength(0);
      expect(accountReads()).toHaveLength(0);
    } finally { now.mockRestore(); }
  });
});

describe('unresolved template creation eligibility', () => {
  const withheld = WAAIIO_TEMPLATES.filter(t => isWithheldTemplateName(t.name));
  const withheldPosts = () => templatePosts().filter(c => isWithheldTemplateName((c.body as { name: string }).name));
  const fullInventoryReads = () => inventoryReads().filter(c => !c.url.searchParams.has('name'));
  const promoRequest = () => new NextRequest('https://test.example/api/whatsapp/templates/provision', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ business_id: BUSINESS, capability: 'promo_verification' }),
  });

  it('withholds exactly the five unresolved names, including platform bootstrap, without damaging any eligible creation', async () => {
    expect(withheld.map(t => t.name)).toEqual([
      'rider_invite', 'delivery_on_the_way', 'promo_pickup_verification_v2', 'promo_winner_status_v1', 'promo_fulfillment_status_v1',
    ]);
    const result = await provisionTemplates(PLATFORM_WABA, PLATFORM_KEY, { kind: 'platform_legacy' });
    expect(withheldPosts()).toHaveLength(0);
    expect(fullInventoryReads()).toHaveLength(1);
    expect(templatePosts()).toHaveLength(WAAIIO_TEMPLATES.length - withheld.length);
    expect(result).toMatchObject({ created: WAAIIO_TEMPLATES.length - withheld.length, skipped: 0, failed: withheld.length });
  });

  it('one complete inventory preserves existing records of every provider status without any withheld create', async () => {
    inventory = withheld.map((t, i) => row(t, ['APPROVED', 'PENDING', 'REJECTED', 'DISABLED', 'UNKNOWN'][i], String(9000+i)));
    const result = await provisionTemplates(PLATFORM_WABA, PLATFORM_KEY, { kind: 'platform_legacy' });
    expect(withheldPosts()).toHaveLength(0);
    expect(fullInventoryReads()).toHaveLength(1);
    expect(result).toMatchObject({ created: WAAIIO_TEMPLATES.length - withheld.length, skipped: withheld.length, failed: 0 });
  });

  it('wrong locale and absent exact scope cannot trigger creation', async () => {
    inventory = withheld.map((t, i) => row({...t, language: 'pt_BR'}, 'APPROVED', String(9000+i)));
    const result = await provisionTemplates(PLATFORM_WABA, PLATFORM_KEY, { kind: 'platform_legacy' });
    expect(withheldPosts()).toHaveLength(0);
    expect(result.failed).toBe(withheld.length);
    calls = [];
    await provisionTemplates(WABA, OWN_KEY);
    expect(withheldPosts()).toHaveLength(0);
    expect(fullInventoryReads()).toHaveLength(0);
  });

  it('normal promo capability POST reads current bound account once and reports missing as attention with no create', async () => {
    fixture();
    const { POST } = await import('@/app/api/whatsapp/templates/provision/route');
    const response = await POST(promoRequest());
    expect(response.status).toBe(200);
    const body = await response.json();
    expect(body).toMatchObject({ provisioned: false, results: [
      { name: 'promo_pickup_verification_v2', status: 'MISSING', action: 'needs_attention', readiness: 'needs_attention' },
      { name: 'promo_winner_status_v1', status: 'MISSING', action: 'needs_attention', readiness: 'needs_attention' },
      { name: 'promo_fulfillment_status_v1', status: 'MISSING', action: 'needs_attention', readiness: 'needs_attention' },
    ] });
    expect(templatePosts()).toHaveLength(0);
    expect(fullInventoryReads()).toHaveLength(1);
    expect(fullInventoryReads()[0].key).toBe(`Bearer ${OWN_KEY}`);
  });

  it('preserves observed APPROVED/PENDING and rejected statuses but reports incompatible shape/category separately', async () => {
    fixture();
    const definitions = REQUIRED_TEMPLATES.promo_verification;
    inventory = [
      row(definitions[0], 'PENDING', '9001'),
      row({...definitions[1], category: 'MARKETING'}, 'APPROVED', '9002'),
      row(definitions[2], 'REJECTED', '9003'),
    ];
    const { POST } = await import('@/app/api/whatsapp/templates/provision/route');
    const body = await (await POST(promoRequest())).json();
    expect(body.results).toMatchObject([
      { status: 'PENDING', action: 'skipped', readiness: 'pending' },
      { status: 'APPROVED', action: 'skipped', readiness: 'needs_attention' },
      { status: 'REJECTED', action: 'needs_attention', readiness: 'needs_attention' },
    ]);
    expect(templatePosts()).toHaveLength(0);
  });

  it.each(['malformed', 'duplicate', 'cursor_loop', 'rotated', 'moved', 'owner_changed', 'suspended', 'cancelled'])(
    'fails closed on %s without a withheld POST or false readiness', async kind => {
      const f = fixture();
      const first = row(REQUIRED_TEMPLATES.promo_verification[0], 'APPROVED', '9001');
      const next = { next: 'opaque', cursors: { after: 'first' } };
      inventoryPages = [
        { data: [first], paging: next },
        kind === 'malformed' ? { data: null }
          : kind === 'duplicate' ? { data: [first] }
          : kind === 'cursor_loop' ? { data: [row(REQUIRED_TEMPLATES.promo_verification[1], 'APPROVED', '9002')], paging: next }
          : { data: [] },
      ];
      const controller = new AbortController();
      f.scope.signal = controller.signal;
      onInventory = () => {
        if (kind === 'rotated') f.channel.meta_access_token = encryptToken('another-synthetic-key');
        if (kind === 'moved') f.business.assigned_channel_id = 'other-channel';
        if (kind === 'owner_changed') f.business.owner_id = 'different-owner';
        if (kind === 'suspended') f.business.messaging_suspended = true;
        if (kind === 'cancelled') controller.abort();
      };
      expect(await readWithheldTemplateInventory(WABA, OWN_KEY, { kind: 'dedicated', scope: f.scope })).toBeNull();
      expect(templatePosts()).toHaveLength(0);
      if (['rotated', 'moved', 'owner_changed', 'suspended', 'cancelled'].includes(kind)) expect(fullInventoryReads()).toHaveLength(1);
    },
  );

  it('rejects expired deadlines and wrong platform credentials before any read', async () => {
    const f = fixture();
    f.scope.deadline = Date.now() - 1;
    expect(await readWithheldTemplateInventory(WABA, OWN_KEY, { kind: 'dedicated', scope: f.scope })).toBeNull();
    expect(await readWithheldTemplateInventory(WABA, OWN_KEY, { kind: 'platform_legacy' })).toBeNull();
    expect(calls).toHaveLength(0);
  });
  it('hosted dedicated readiness is current platform-account read only, not a platform creation', async () => {
    const f = fixture();
    f.channel.connection_method = 'waaiio_hosted';
    f.channel.waba_id = PLATFORM_WABA;
    f.channel.meta_access_token = '';
    const { POST } = await import('@/app/api/whatsapp/templates/provision/route');
    const response = await POST(promoRequest());
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ provisioned: false, results: [
      { status: 'MISSING', action: 'needs_attention' },
      { status: 'MISSING', action: 'needs_attention' },
      { status: 'MISSING', action: 'needs_attention' },
    ] });
    expect(fullInventoryReads()).toHaveLength(1);
    expect(fullInventoryReads()[0].key).toBe(`Bearer ${PLATFORM_KEY}`);
    expect(templatePosts()).toHaveLength(0);
    calls = [];
    f.channel.waba_id = WABA;
    const wrong = await (await POST(promoRequest())).json();
    expect(wrong.results.every((result: { status: string }) => result.status === 'UNKNOWN')).toBe(true);
    expect(calls).toHaveLength(0);
  });

  it('promo owner denied or provider error cannot create any withheld name', async () => {
    const f = fixture();
    const { POST } = await import('@/app/api/whatsapp/templates/provision/route');
    f.state.allowOwner = false;
    expect((await POST(promoRequest())).status).toBe(403);
    expect(calls).toHaveLength(0);
    f.state.allowOwner = true;
    inventoryPages = [{ error: 'provider inventory unavailable' }];
    const body = await (await POST(promoRequest())).json();
    expect(body.results.every((result: { status: string; action: string }) =>
      result.status === 'UNKNOWN' && result.action === 'needs_attention')).toBe(true);
    expect(templatePosts()).toHaveLength(0);
    expect(fullInventoryReads()).toHaveLength(1);
  });

  it('actual aborted admin bootstrap never begins the withheld inventory read', async () => {
    // Exercise the existing authenticated admin-session branch without any bearer credential fixture.
    // Header authorization is independently covered by template-routes-header-auth.test.ts.
    vi.stubEnv('INTERNAL_API_TOKEN', undefined);
    vi.stubEnv('CRON_SECRET', undefined);
    vi.stubEnv('VERCEL', '1');
    const requireAdmin = vi.fn().mockResolvedValue({ userId: OWNER });
    vi.doMock('@/lib/admin-auth', () => ({ requirePlatformAdmin: requireAdmin }));
    try {
      const controller = new AbortController();
      controller.abort();
      const { GET } = await import('@/app/api/admin/provision-templates/route');
      const request = new NextRequest('https://test.example/api/admin/provision-templates', { signal: controller.signal });
      expect((await GET(request)).status).toBe(200);
      expect(requireAdmin).toHaveBeenCalledWith(request, { requiredRole: 'admin' });
      expect(fullInventoryReads()).toHaveLength(0);
      expect(withheldPosts()).toHaveLength(0);
      expect(templatePosts().length).toBeGreaterThan(0); // unrelated historical provisioning is untouched
    } finally {
      vi.doUnmock('@/lib/admin-auth');
    }
  });

  it('does not start a second page when the absolute inventory deadline crossed during the prior GET', async () => {
    const now = Date.now();
    const clock = vi.spyOn(Date, 'now').mockReturnValue(now);
    inventoryPages = [{ data: [row(REQUIRED_TEMPLATES.promo_verification[0], 'APPROVED', '9001')],
      paging: { next: 'opaque', cursors: { after: 'first' } } }, { data: [] }];
    onInventory = () => { clock.mockReturnValue(now + 9_000); };
    try {
      expect(await readWithheldTemplateInventory(PLATFORM_WABA, PLATFORM_KEY,
        { kind: 'platform_legacy', deadline: now + 8_000 })).toBeNull();
      expect(fullInventoryReads()).toHaveLength(1);
      expect(templatePosts()).toHaveLength(0);
    } finally { clock.mockRestore(); }
  });

  it.each(['missing', 'ambiguous', 'stale'])('withheld capability without a current exact channel (%s) reports UNKNOWN rather than shared', async kind => {
    const f = fixture();
    if (kind === 'missing') f.state.channelMissing = true;
    if (kind === 'ambiguous') f.state.channelError = { code: 'PGRST116' };
    if (kind === 'stale') f.business.assigned_channel_id = 'other-channel';
    const { POST } = await import('@/app/api/whatsapp/templates/provision/route');
    const body = await (await POST(promoRequest())).json();
    expect(body.shared).toBeUndefined();
    expect(body.provisioned).toBe(false);
    expect(body.results).toHaveLength(3);
    expect(body.results.every((result: { status: string; action: string }) =>
      result.status === 'UNKNOWN' && result.action === 'needs_attention')).toBe(true);
    expect(calls).toHaveLength(0);
  });

});
