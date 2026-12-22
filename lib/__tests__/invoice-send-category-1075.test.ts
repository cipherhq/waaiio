/**
 * #1075 — real invoice route and exact approved template compatibility.
 * Supabase, the channel transport and PDF/email providers are synthetic.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';
import { MetaApiError } from '@/lib/channels/meta-api-error';
import { SHARED_APPROVED_TEMPLATE_REFERENCE } from '@/lib/channels/shared-approved-template-reference';
import { WAAIIO_TEMPLATES } from '@/lib/channels/provision-templates';
import { STAGING_APP_PROJECT_ID, STAGING_SUPABASE_URL } from '@/lib/staging-test-mode';

const m = vi.hoisted(() => ({
  template: vi.fn(), text: vi.fn(), document: vi.fn(), inventory: vi.fn(), upload: vi.fn(), signedUrl: vi.fn(), pdf: vi.fn(),
  owner: 'owner', allowed: true, window: 'open', windowCheck: vi.fn(), email: vi.fn(), beforeTokenUpdate: null as (()=>void) | null,
}));
const originalInvoice = {
  id: 'inv-1', business_id: 'biz-1', customer_phone: '+2348012345678', customer_name: 'Ada', customer_email: 'fixture@example.invalid',
  reference_code: 'INV-1', total_amount: 1000, currency: 'NGN', invoice_items: [], status: 'draft',
  token: null as string | null, token_expires_at: null as string | null,
  created_at: '2026-11-16T00:00:00Z', issue_date: '2026-11-15', tax_snapshot: null, due_date: null,
};
const originalBusiness = { id: 'biz-1', name: 'Biz', owner_id: 'owner', country_code: 'NG', logo_url: null,
  subscription_tier: 'growth', status: 'active', messaging_suspended: false, assigned_channel_id: 'channel',
  whatsapp_channel_id: null, wa_method: 'own_phone' };
const originalChannel = { id: 'channel', channel_type: 'dedicated', business_id: 'biz-1', provider: 'meta_cloud',
  is_active: true, connection_status: 'active', connection_method: 'own_phone', waba_id: '12345', phone_number_id: '67890',
  meta_access_token: 'synthetic-merchant-key', meta_token_expires_at: null, phone_number: '+2348000000000' };
let invoice = {...originalInvoice};
let business = {...originalBusiness};
let channel = {...originalChannel};

function chain(table: string) {
  const filters: [string, unknown][] = [];
  let patch: Record<string, unknown> | null = null;
  const c: Record<string, any> = {
    select: () => c, eq: (key: string, value: unknown) => { filters.push([key,value]); return c; },
    is: (key: string, value: unknown) => { filters.push([key,value]); return c; },
    update: (value: Record<string,unknown>) => { patch = value; return c; },
    insert: () => c, order: () => c, limit: () => c, in: () => c,
  };
  const execute = () => {
    const row = table === 'invoices' ? invoice : table === 'businesses' ? business : table === 'whatsapp_channels' ? channel : null;
    if (table === 'invoices' && patch && 'token' in patch) m.beforeTokenUpdate?.();
    if (row && filters.some(([key,value]) => ((row as Record<string,unknown>)[key] ?? null) !== value)) return {data:null,error:null};
    if (row && patch) Object.assign(row, patch);
    return { data: row ? {...row} : null, error: null };
  };
  c.single = async () => execute();
  c.maybeSingle = async () => execute();
  c.then = (resolve: (v:unknown)=>unknown) => resolve(execute());
  return c;
}
vi.mock('@/lib/supabase/server', () => ({ createClient: async () => ({
  auth: { getUser: async () => ({ data: { user: m.owner ? { id: m.owner } : null } }) },
  from: chain,
}) }));
vi.mock('@/lib/supabase/service', () => ({ createServiceClient: () => ({
  from: chain,
  rpc: async () => ({ data: {...invoice}, error: null }),
  storage: { from: () => ({ upload: m.upload, createSignedUrl: m.signedUrl }) },
}) }));
vi.mock('@/lib/capabilities/api-guard', () => ({ requireCapability: async () => ({ allowed: m.allowed, status: 403, denial: { reason: 'disabled' } }) }));
vi.mock('@/lib/rate-limit', () => ({ rateLimitResponseAsync: async () => null, getRateLimitKey: () => 'key' }));
vi.mock('@/lib/logger', () => ({ logger: { error: vi.fn(), warn: vi.fn(), info: vi.fn() } }));
vi.mock('@/lib/bot/conversation-guard', () => ({ checkConversationLimit: async () => ({ allowed: true }) }));
vi.mock('@/lib/platformSettings', () => ({ loadPlatformSettings: async () => ({ invoice_expiry_days: 30 }) }));
vi.mock('@/lib/pdf/invoice-pdf-generator', () => ({ generateInvoicePdf: m.pdf }));
vi.mock('@/lib/pdf/localize-pdf', () => ({ resolvePdfLabels: async () => null }));
vi.mock('@/lib/email/client', () => ({ sendEmail: m.email }));
vi.mock('@/lib/email/templates', () => ({ invoiceEmail: () => ({ subject: 's', html: 'h' }) }));
vi.mock('@/lib/forms/form-send', () => ({ businessChatWindowState: m.windowCheck }));
vi.mock('@/lib/channels/channel-resolver', () => ({ ChannelResolver: class {
  async resolveByBusinessId() {
    const snapshot = {...channel};
    return { channel: snapshot, cloud: { getTemplates: m.inventory,
      matchesCredentials: (expected: {accessToken:string; phoneNumberId:string; wabaId:string}) => expected.accessToken === snapshot.meta_access_token
        && expected.phoneNumberId === snapshot.phone_number_id && expected.wabaId === snapshot.waba_id },
    sender: { sendTemplate: m.template, sendText: m.text, sendDocument: m.document } }; }
  async getSharedChannelForUnassignedBusiness() { return null; }
} }));
import { POST } from '@/app/api/invoices/send/route';
const canonical = SHARED_APPROVED_TEMPLATE_REFERENCE.find(t => t.name === 'invoice_payment_request')!;
const legacy = WAAIIO_TEMPLATES.find(t => t.name === 'invoice_payment_request')!;
const approved = (definition: unknown, id = 'synthetic-invoice-template') => ({ ...(definition as object), id, status: 'APPROVED' });
const send = (channel = 'whatsapp') => POST(new NextRequest('https://example.test/api/invoices/send', {
  method: 'POST', body: JSON.stringify({ invoice_id: 'inv-1', channel }),
}));

beforeEach(() => {
  vi.clearAllMocks();
  invoice = {...originalInvoice};
  business = {...originalBusiness};
  channel = {...originalChannel};
  m.owner = 'owner'; m.allowed = true; m.window = 'open'; m.beforeTokenUpdate = null;
  vi.stubEnv('WAAIIO_ENVIRONMENT', 'production');
  vi.stubEnv('NEXT_PUBLIC_APP_URL', 'https://www.waaiio.com');
  m.template.mockResolvedValue({ success: true, messageId: 'wamid.template' });
  m.text.mockResolvedValue({ success: true, messageId: 'wamid.text' });
  m.document.mockResolvedValue({ success: true, messageId: 'wamid.doc' });
  m.pdf.mockResolvedValue(Buffer.from('pdf'));
  m.inventory.mockResolvedValue({ data: [approved(canonical)] });
  m.upload.mockImplementation(async (path: string) => ({ data: { path }, error: null }));
  m.signedUrl.mockResolvedValue({ data: { signedUrl: 'https://files.example.test/inv.pdf' }, error: null });
  m.email.mockResolvedValue({ success: true });
  m.windowCheck.mockReset().mockImplementation(async () => m.window);
});
afterEach(() => vi.unstubAllEnvs());

describe('#1075 invoice send categories and compatible shape', () => {
  it('template stays utility and PDF is Service, sending actual persisted token with canonical header/body/URL', async () => {
    const result = await send();
    expect(result.status).toBe(200);
    expect((await result.json()).success).toBe(true);
    expect(m.template).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      templateName: 'invoice_payment_request', languageCode: 'en_US', messageCategory: 'utility', billingPurpose: 'bill_sent',
      headerParams: ['Biz'], templateParams: ['Ada','Biz','INV-1',expect.stringContaining('1,000'),'On receipt'],
      buttonParams: [invoice.token], noRetry: true,
    }));
    expect(invoice.token).toMatch(/^[A-Za-z0-9]{48}$/);
    expect(m.text).not.toHaveBeenCalled();
    expect(m.document).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ messageCategory: 'service', billingPurpose: 'bill_sent', noRetry: true }));
    expect(m.pdf).toHaveBeenCalledWith(expect.objectContaining({ issueDate: '2026-11-15', dueDate: null }));
  });

  it('definitive provider shape rejection allows current-window free service text and PDF', async () => {
    m.template.mockRejectedValueOnce(new MetaApiError('synthetic shape rejection', 400, 132000));
    expect((await send()).status).toBe(200);
    expect(m.text).toHaveBeenCalledTimes(1);
    expect(m.text).toHaveBeenCalledWith(expect.objectContaining({ messageCategory: 'service', noRetry: true }));
    expect(m.document).toHaveBeenCalledWith(expect.objectContaining({ messageCategory: 'service' }));
  });

  it('keeps historical verified legacy template body-only and does not attempt a wrong new shape', async () => {
    m.inventory.mockResolvedValue({ data: [approved(legacy)] });
    const res = await send();
    expect((await res.json()).success).toBe(true);
    expect(m.template).toHaveBeenCalledExactlyOnceWith({
      to:'2348012345678', templateName:'invoice_payment_request', languageCode:'en_US',
      templateParams:['Biz','INV-1',expect.stringContaining('1,000')], messageCategory:'utility', billingPurpose:'bill_sent', noRetry:true,
      currentEmissionAllowed: expect.any(Function),
    });
    expect(m.text).not.toHaveBeenCalled();
  });

  it('stage selects only the actual approved staging alias and exact stage link', async () => {
    vi.stubEnv('WAAIIO_ENVIRONMENT','staging');
    vi.stubEnv('VERCEL_PROJECT_ID',STAGING_APP_PROJECT_ID);
    vi.stubEnv('NEXT_PUBLIC_SUPABASE_URL',STAGING_SUPABASE_URL);
    vi.stubEnv('NEXT_PUBLIC_APP_URL','https://staging.waaiio.com');
    const stage = {...canonical, name:'invoice_payment_request_staging_v1',
      components: canonical.components.map(c => c.type==='BUTTONS'
        ? {...c, buttons:c.buttons.map(b => ({...b,url:'https://staging.waaiio.com/invoice/{{1}}'}))} : c)};
    m.inventory.mockResolvedValue({ data:[approved(canonical,'prod'),approved(stage,'stage')] });
    const res=await send();
    expect((await res.json()).invoice_url).toBe(`https://staging.waaiio.com/invoice/${invoice.token}`);
    expect(m.template).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ templateName:'invoice_payment_request_staging_v1',buttonParams:[invoice.token] }));
  });

  it('stage cannot send production-only approved Pay Now template or closed-window fallback', async () => {
    vi.stubEnv('WAAIIO_ENVIRONMENT','staging');
    vi.stubEnv('VERCEL_PROJECT_ID',STAGING_APP_PROJECT_ID);
    vi.stubEnv('NEXT_PUBLIC_SUPABASE_URL',STAGING_SUPABASE_URL);
    vi.stubEnv('NEXT_PUBLIC_APP_URL','https://staging.waaiio.com');
    m.window='closed';
    expect((await (await send()).json()).success).toBe(false);
    expect(m.template).not.toHaveBeenCalled(); expect(m.text).not.toHaveBeenCalled(); expect(m.document).not.toHaveBeenCalled();
  });

  it.each(['closed','unknown'])('no template and %s service window emits nothing', async window => {
    m.inventory.mockResolvedValue({ data:[] }); m.window=window;
    const body=await (await send()).json();
    expect(body.success).toBe(false);
    expect(m.template).not.toHaveBeenCalled(); expect(m.text).not.toHaveBeenCalled(); expect(m.document).not.toHaveBeenCalled();
  });

  it.each(['transport','billing','missing-wamid','prefix-only','explicit-false'])('unknown or denied main send (%s) emits no fallback/PDF', async kind => {
    if (kind==='transport') m.template.mockRejectedValueOnce(new Error('synthetic ambiguity'));
    else if (kind==='billing') m.template.mockRejectedValueOnce(new MetaApiError('synthetic denial',400,131042));
    else if (kind==='missing-wamid') m.template.mockResolvedValueOnce({success:true});
    else if (kind==='prefix-only') m.template.mockResolvedValueOnce({success:true,messageId:'wamid.'});
    else m.template.mockResolvedValueOnce({success:false,messageId:'wamid.synthetic'});
    const body=await (await send()).json();
    expect(body).toMatchObject({success:false,wa_delivery_uncertain:true});
    expect(m.template).toHaveBeenCalledTimes(1); expect(m.text).not.toHaveBeenCalled(); expect(m.document).not.toHaveBeenCalled();
  });

  it.each(['token','phone','rotation','owner','suspension','amount','capability','country'])('denies changed %s between inventory and emission', async kind => {
    m.inventory.mockImplementationOnce(async () => {
      if (kind==='token') invoice.token='b'.repeat(48);
      if (kind==='phone') invoice.customer_phone='+2348012349999';
      if (kind==='rotation') channel.meta_access_token='different-synthetic-key';
      if (kind==='owner') m.owner='other';
      if (kind==='suspension') business.messaging_suspended=true;
      if (kind==='amount') invoice.total_amount=2000;
      if (kind==='capability') m.allowed=false;
      if (kind==='country') business.country_code='US';
      return {data:[approved(canonical)]};
    });
    const body=await (await send()).json();
    expect(body.success).toBe(false);
    expect(m.template).not.toHaveBeenCalled(); expect(m.text).not.toHaveBeenCalled(); expect(m.document).not.toHaveBeenCalled();
  });

  it('rejects a country change between the original shop read and the first template inventory', async () => {
    m.beforeTokenUpdate=()=>{ business.country_code='US'; };
    const body=await (await send()).json();
    expect(body.success).toBe(false);
    expect(m.inventory).not.toHaveBeenCalled();
    expect(m.template).not.toHaveBeenCalled(); expect(m.text).not.toHaveBeenCalled(); expect(m.document).not.toHaveBeenCalled();
  });

  it.each(['none','expired'])('CAS loser cannot rotate another committed live token (%s)', async kind => {
    if (kind==='expired') { invoice.token='a'.repeat(48); invoice.token_expires_at='2020-01-01T00:00:00.000Z'; }
    m.beforeTokenUpdate=()=>{ invoice.token='c'.repeat(48); invoice.token_expires_at='2030-01-01T00:00:00.000Z'; };
    const result=await send();
    expect(result.status).toBe(409); expect(invoice.token).toBe('c'.repeat(48));
    expect(m.template).not.toHaveBeenCalled(); expect(m.text).not.toHaveBeenCalled();
  });

  it.each(['whatsapp', 'email'])('extends a near-expiry live link on deliberate %s resend without rotating the token', async delivery => {
    const now = Date.now();
    const priorExpiry = new Date(now + 60_000).toISOString();
    invoice.token='d'.repeat(48); invoice.token_expires_at=priorExpiry;
    const body=await (await send(delivery)).json();
    expect(body.success).toBe(true); expect(invoice.token).toBe('d'.repeat(48));
    expect(Date.parse(invoice.token_expires_at!)).toBeGreaterThan(Date.parse(priorExpiry));
    expect(Date.parse(invoice.token_expires_at!)).toBeGreaterThanOrEqual(now + 30 * 24 * 60 * 60 * 1000);
    expect(body.expires_at).toBe(invoice.token_expires_at);
    if (delivery === 'email') {
      expect(m.email).toHaveBeenCalledTimes(1);
      expect(m.template).not.toHaveBeenCalled(); expect(m.text).not.toHaveBeenCalled(); expect(m.document).not.toHaveBeenCalled();
    } else expect(m.template).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ buttonParams: ['d'.repeat(48)] }));
  });

  it('does not emit service text when the window closes while fresh binding pins are checked', async () => {
    m.inventory.mockResolvedValue({ data: [] });
    m.windowCheck.mockImplementationOnce(async () => { m.window = 'closed'; return 'open'; });
    expect((await (await send()).json()).success).toBe(false);
    expect(m.windowCheck).toHaveBeenCalledTimes(2);
    expect(m.template).not.toHaveBeenCalled(); expect(m.text).not.toHaveBeenCalled(); expect(m.document).not.toHaveBeenCalled();
  });

  it('permits deliberate locked-draft retry after an uncertain send without changing frozen terms or the link', async () => {
    Object.assign(invoice,{tax_terms_locked_at:'2026-12-20T00:00:00.000Z'});
    m.template.mockRejectedValueOnce(new Error('synthetic unknown result'));
    const first=await (await send()).json();
    expect(first).toMatchObject({success:false,wa_delivery_uncertain:true});
    expect(invoice.status).toBe('draft');
    const token=invoice.token;
    const second=await (await send()).json();
    expect(second.success).toBe(true); expect(invoice.token).toBe(token);
    expect((invoice as typeof invoice & {tax_terms_locked_at:string}).tax_terms_locked_at).toBe('2026-12-20T00:00:00.000Z');
    expect(m.template).toHaveBeenCalledTimes(2);
  });

  it('rechecks actual recipient before PDF after storage await', async () => {
    m.upload.mockImplementationOnce(async(path:string)=>{invoice.customer_phone='+2348012349999';return {data:{path},error:null};});
    const body=await (await send()).json(); expect(body.success).toBe(true);
    expect(m.template).toHaveBeenCalledTimes(1); expect(m.document).not.toHaveBeenCalled();
  });

  it.each(['failed upload','unconfirmed object','wrong path','unsigned'])('main invoice acceptance never sends an unverified PDF (%s)', async kind => {
    if (kind==='failed upload') m.upload.mockResolvedValueOnce({data:null,error:new Error('synthetic upload failure')});
    if (kind==='unconfirmed object') m.upload.mockResolvedValueOnce({data:null,error:null});
    if (kind==='wrong path') m.upload.mockResolvedValueOnce({data:{path:'other-object'},error:null});
    if (kind==='unsigned') m.signedUrl.mockResolvedValueOnce({data:{signedUrl:'https://files.example.test/inv.pdf'},error:new Error('sign failure')});
    const body=await (await send()).json();
    expect(body.success).toBe(true);
    expect(m.document).not.toHaveBeenCalled();
    if (kind!=='unsigned') expect(m.signedUrl).not.toHaveBeenCalled();
  });

  it('each deliberate successful send uploads and signs its own immutable object', async () => {
    expect((await (await send()).json()).success).toBe(true);
    expect((await (await send()).json()).success).toBe(true);
    const paths=m.upload.mock.calls.map(call=>call[0]);
    expect(paths).toHaveLength(2); expect(paths[0]).not.toBe(paths[1]);
    expect(paths.every(path=>path.startsWith('invoices/biz-1/inv-1/'))).toBe(true);
    expect(m.upload.mock.calls.every(call=>call[2].upsert===false)).toBe(true);
    expect(m.signedUrl.mock.calls.map(call=>call[0])).toEqual(paths);
    expect(m.document).toHaveBeenCalledTimes(2);
  });

  it.each(['paid','cancelled'])('cannot send %s invoice', async status => {
    invoice.status=status;
    expect((await send()).status).toBe(409);
    expect(m.template).not.toHaveBeenCalled(); expect(m.text).not.toHaveBeenCalled(); expect(m.document).not.toHaveBeenCalled();
  });
});
