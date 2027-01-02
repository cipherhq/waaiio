/**
 * #1719: on staging, the e-signature template's "Review & Sign" button opened the production site,
 * because the approved template fixes that address. Staging now sends a staging-only copy
 * (`document_signature_request_staging_v1`, button on the staging site), but only when the sending
 * account holds it APPROVED and unchanged. Production and every other case keep today's template.
 *
 * Covers the picker, and the three send paths (send, resend, bulk send) driven through their
 * handlers. Bulk send also now passes the template's real parameters (signer name, business,
 * title, and the token for the button), as send and resend already did.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { SHARED_APPROVED_TEMPLATE_REFERENCE } from '@/lib/channels/shared-approved-template-reference';

const h = vi.hoisted(() => ({
  staging: false,
  inventory: [] as Array<Record<string, unknown>>,
  inventoryFails: false,
  getTemplates: vi.fn(),
  sent: [] as Array<Record<string, unknown>>,
  cloud: null as null | { getTemplates: (...a: unknown[]) => unknown },
  category: vi.fn(async () => 'utility'),
}));

vi.mock('@/lib/logger', () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }));
vi.mock('@/lib/channels/staging-whatsapp-routing', () => ({ isStagingWhatsAppRouting: () => h.staging }));
vi.mock('@/lib/bot/automation/sealed-rule-actions', () => ({ resolveTemplateCategory: (...a: unknown[]) => (h.category as any)(...a) }));

const sender = {
  sendTemplate: async (m: Record<string, unknown>) => { h.sent.push({ kind: 'template', ...m }); return { success: true, messageId: 'wamid.t' }; },
  sendText: async (m: Record<string, unknown>) => { h.sent.push({ kind: 'text', ...m }); return { success: true, messageId: 'wamid.x' }; },
};
vi.mock('@/lib/channels/channel-resolver', () => ({
  ChannelResolver: class {
    async resolveByBusinessId() { return { channel: { id: 'ch-1' }, sender, cloud: h.cloud }; }
    async getSharedChannelForUnassignedBusiness() { return null; }
  },
}));

// A permissive fake database: every chain resolves to a row the routes need.
function chain(table: string) {
  const rows: Record<string, unknown> = {
    businesses: { id: 'biz-1', name: 'Acme', owner_id: 'owner-1', country_code: 'US' },
    contracts: { id: 'c-1', business_id: 'biz-1', title: 'Service Agreement', signer_phone: '+1 202 555 0101', signer_name: 'Ada', status: 'pending', signing_mode: 'single' },
  };
  const result = () => ({ data: table === 'contract_signers' ? [] : rows[table] ?? null, error: null });
  const q: any = {};
  for (const k of ['select', 'eq', 'in', 'order', 'limit', 'insert', 'update', 'upsert', 'is', 'neq', 'maybeSingle']) q[k] = () => q;
  q.single = async () => result();
  q.then = (resolve: (v: unknown) => void) => resolve(result());
  return q;
}
const db = { from: (t: string) => chain(t), auth: { getUser: async () => ({ data: { user: { id: 'owner-1' } } }) }, rpc: async () => ({ data: null, error: null }) };
vi.mock('@/lib/supabase/server', () => ({ createClient: async () => db }));
vi.mock('@/lib/supabase/service', () => ({ createServiceClient: () => db }));
vi.mock('@/lib/capabilities/api-guard', () => ({ requireCapability: async () => ({ allowed: true }) }));
vi.mock('@/lib/platformSettings', () => ({ loadPlatformSettings: async () => ({ contract_signing_hours: 72 }) }));
vi.mock('@/lib/bot/conversation-guard', () => ({ checkConversationLimit: async () => ({ allowed: true }) }));
vi.mock('@/lib/channels/send-or-email', () => ({ findCustomerEmail: async () => null, sendOrEmail: async () => ({ whatsapp: 'sent', email: 'no_address' }) }));

const { signRequestTemplateName, SIGN_STAGE_DEFINITION, SIGN_STAGE_TEMPLATE } = await import('@/lib/channels/sign-template');

const canonical = SHARED_APPROVED_TEMPLATE_REFERENCE.find(t => t.name === 'document_signature_request')!;
function approvedStageCopy(overrides: Record<string, unknown> = {}) {
  return { id: 'tpl-stage', status: 'APPROVED', ...(SIGN_STAGE_DEFINITION as object), ...overrides };
}
function newCloud() {
  h.getTemplates = vi.fn(async () => {
    if (h.inventoryFails) throw new Error('meta down');
    return { data: h.inventory, paging: {} };
  });
  h.cloud = { getTemplates: h.getTemplates };
  return h.cloud;
}

beforeEach(() => {
  h.staging = false; h.inventory = []; h.inventoryFails = false; h.sent.length = 0;
  h.category.mockClear();
  newCloud();
});

describe('#1719 the staging copy of the signing template', () => {
  it('is the canonical template with only its name and button address changed', () => {
    const stage = SIGN_STAGE_DEFINITION!;
    expect(stage.name).toBe('document_signature_request_staging_v1');
    expect(stage.language).toBe(canonical.language);
    expect(stage.category).toBe(canonical.category);
    const strip = (c: readonly any[]) => c.map(x => x.type === 'BUTTONS' ? { ...x, buttons: x.buttons.map((b: any) => ({ ...b, url: 'URL' })) } : x);
    expect(strip(stage.components)).toEqual(strip(canonical.components));
    const button = stage.components.find(c => c.type === 'BUTTONS') as any;
    expect(button.buttons).toEqual([{ type: 'URL', text: 'Review & Sign', url: 'https://staging.waaiio.com/sign/{{1}}' }]);
  });
});

describe('#1719 signRequestTemplateName', () => {
  it('production: always the usual template, and the account is not asked', async () => {
    h.inventory = [approvedStageCopy()];
    expect(await signRequestTemplateName(h.cloud as never, 'document_signature_request')).toBe('document_signature_request');
    expect(h.getTemplates).not.toHaveBeenCalled();
  });

  it('staging with the copy approved and unchanged: the staging copy', async () => {
    h.staging = true;
    h.inventory = [approvedStageCopy()];
    expect(await signRequestTemplateName(h.cloud as never, 'document_signature_request')).toBe(SIGN_STAGE_TEMPLATE);
  });

  it.each([
    ['not on the account yet', () => { h.inventory = []; }],
    ['still pending', () => { h.inventory = [approvedStageCopy({ status: 'PENDING' })]; }],
    ['approved as marketing', () => { h.inventory = [approvedStageCopy({ category: 'MARKETING' })]; }],
    ['approved with a different button address', () => {
      const c = approvedStageCopy() as any;
      h.inventory = [{ ...c, components: c.components.map((x: any) => x.type === 'BUTTONS' ? { ...x, buttons: [{ type: 'URL', text: 'Review & Sign', url: 'https://waaiio.com/sign/{{1}}' }] } : x) }];
    }],
    ['the inventory cannot be read', () => { h.inventoryFails = true; }],
  ])('staging, copy %s: the usual template (today\'s behaviour)', async (_c, setup) => {
    h.staging = true;
    setup();
    expect(await signRequestTemplateName(h.cloud as never, 'document_signature_request')).toBe('document_signature_request');
  });

  it('a configured template name (WHATSAPP_CONTRACT_TEMPLATE) is never swapped', async () => {
    h.staging = true;
    h.inventory = [approvedStageCopy()];
    expect(await signRequestTemplateName(h.cloud as never, 'my_custom_sign')).toBe('my_custom_sign');
    expect(h.getTemplates).not.toHaveBeenCalled();
  });

  it('no account to ask: the usual template', async () => {
    h.staging = true;
    expect(await signRequestTemplateName(null, 'document_signature_request')).toBe('document_signature_request');
  });

  it('asks the account once per request, however many signers', async () => {
    h.staging = true;
    h.inventory = [approvedStageCopy()];
    await signRequestTemplateName(h.cloud as never, 'document_signature_request');
    await signRequestTemplateName(h.cloud as never, 'document_signature_request');
    expect(h.getTemplates).toHaveBeenCalledTimes(1);
  });
});

const post = (body: unknown) => new Request('http://x', { method: 'POST', body: JSON.stringify(body) }) as never;
const templates = () => h.sent.filter(s => s.kind === 'template');

describe.each([
  ['send', async () => (await import('@/app/api/contracts/send/route')).POST(post({ business_id: 'biz-1', title: 'Service Agreement', signer_phone: '+1 202 555 0101', signer_name: 'Ada' }))],
  ['resend', async () => (await import('@/app/api/contracts/resend/route')).POST(post({ contract_id: 'c-1' }))],
  ['bulk send', async () => (await import('@/app/api/contracts/bulk-send/route')).POST(post({ business_id: 'biz-1', title: 'Service Agreement', recipients: [{ phone: '+1 202 555 0101', name: 'Ada' }] }))],
])('#1719 %s route', (_name, call) => {
  it('on staging with the copy approved, sends the staging copy with the signer, business, title and token', async () => {
    h.staging = true;
    h.inventory = [approvedStageCopy()];
    const res = await call();
    expect(res.status).toBe(200);
    expect(templates()).toHaveLength(1);
    const t = templates()[0];
    expect(t.templateName).toBe('document_signature_request_staging_v1');
    expect(t.templateParams).toEqual(['Ada', 'Acme', 'Service Agreement']);
    expect(t.buttonParams).toEqual([expect.stringMatching(/^[A-Za-z0-9]{24}$/)]);
  });

  it('in production, sends the usual template exactly as before', async () => {
    h.inventory = [approvedStageCopy()];
    const res = await call();
    expect(res.status).toBe(200);
    expect(templates()).toHaveLength(1);
    expect(templates()[0].templateName).toBe('document_signature_request');
    expect(templates()[0].templateParams).toEqual(['Ada', 'Acme', 'Service Agreement']);
    expect(h.getTemplates).not.toHaveBeenCalled();
  });

  it('on staging before the copy is approved, sends the usual template (today\'s behaviour)', async () => {
    h.staging = true;
    h.inventory = [];
    await call();
    expect(templates()[0].templateName).toBe('document_signature_request');
  });
});
