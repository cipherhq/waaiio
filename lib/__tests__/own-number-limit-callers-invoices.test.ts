/**
 * Own-number S4 part C, AC7 — caller: POST /api/invoices/send (app/api/invoices/send/route.ts:133).
 *
 * Harness from invoice-send-category-1075.test.ts; the real route runs. checkConversationLimit is the REAL
 * guard on the scenario database (helpers/own-number-limit-callers.ts). Over the limit: shared is refused
 * (403, no template sent), own number sends the invoice template, own number with a failed read is refused.
 * The client the route passes is the service client instance.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';
import type { LimitState } from './helpers/own-number-limit-callers';

const m = vi.hoisted(() => ({
  template: vi.fn(), text: vi.fn(), document: vi.fn(),
  service: null as unknown as Record<string, unknown>,
  scenario: 'shared', seen: [] as unknown[], reads: [] as string[][],
}) as LimitState & { template: ReturnType<typeof vi.fn>; text: ReturnType<typeof vi.fn>; document: ReturnType<typeof vi.fn>; service: Record<string, unknown> });
const INVOICE = {
  id: 'inv-1', business_id: 'biz-1', customer_phone: '+2348012345678', customer_name: 'Ada', reference_code: 'INV-1',
  total_amount: 1000, currency: 'NGN', invoice_items: [], status: 'draft', created_at: '2026-11-16T00:00:00Z',
};
const BIZ = { id: 'biz-1', name: 'Biz', owner_id: 'owner', country_code: 'NG', logo_url: null, subscription_tier: 'growth' };

function chain(data: unknown) {
  const c: Record<string, unknown> = {};
  for (const k of ['select', 'eq', 'update', 'insert', 'order', 'limit', 'in', 'is']) c[k] = () => c;
  c.single = async () => ({ data, error: null });
  c.maybeSingle = async () => ({ data, error: null });
  c.then = (resolve: (v: unknown) => unknown) => resolve({ data, error: null });
  return c;
}
const tableData = (table: string) => (table === 'invoices' ? INVOICE : table === 'businesses' ? BIZ : null);

vi.mock('@/lib/supabase/server', () => ({ createClient: async () => ({
  auth: { getUser: async () => ({ data: { user: { id: 'owner' } } }) },
  from: (t: string) => chain(tableData(t)),
}) }));
vi.mock('@/lib/supabase/service', () => ({ createServiceClient: () => m.service }));
vi.mock('@/lib/capabilities/api-guard', () => ({ requireCapability: async () => ({ allowed: true }) }));
vi.mock('@/lib/rate-limit', () => ({ rateLimitResponseAsync: async () => null, getRateLimitKey: () => 'key' }));
vi.mock('@/lib/logger', () => ({ logger: { error: vi.fn(), warn: vi.fn(), info: vi.fn(), debug: vi.fn() } }));
vi.mock('@/lib/bot/conversation-guard', async (io) => (await import('./helpers/own-number-limit-callers')).limitGuardMock(io, m));
vi.mock('@/lib/platformSettings', () => ({
  loadPlatformSettings: async () => ({ invoice_expiry_days: 30, conversation_limits: { free: 200, growth: 1000, business: 5000 } }),
}));
vi.mock('@/lib/pdf/invoice-pdf-generator', () => ({ generateInvoicePdf: async () => Buffer.from('pdf') }));
vi.mock('@/lib/pdf/localize-pdf', () => ({ resolvePdfLabels: async () => null }));
vi.mock('@/lib/email/client', () => ({ sendEmail: vi.fn(async () => ({ success: true })) }));
vi.mock('@/lib/email/templates', () => ({ invoiceEmail: () => ({ subject: 's', html: 'h' }) }));
vi.mock('@/lib/channels/channel-resolver', () => ({ ChannelResolver: class {
  async resolveByBusinessId() { return { sender: { sendTemplate: m.template, sendText: m.text, sendDocument: m.document } }; }
  async getSharedChannelForCountry() { return null; }
} }));
import { POST } from '@/app/api/invoices/send/route';
import { checkConversationLimit } from '@/lib/bot/conversation-guard';
import { OVER_LIMIT_CASES } from './helpers/own-number-limit-callers';

const send = () => POST(new NextRequest('https://example.test/api/invoices/send', {
  method: 'POST', body: JSON.stringify({ invoice_id: 'inv-1', channel: 'whatsapp' }),
}));

beforeEach(() => {
  vi.clearAllMocks();
  m.seen = []; m.reads = [];
  m.service = {
    from: (t: string) => chain(tableData(t)),
    rpc: async () => ({ data: INVOICE, error: null }),
    storage: { from: () => ({ upload: async () => ({ error: null }), createSignedUrl: async () => ({ data: { signedUrl: 'https://files.example.test/inv.pdf' } }) }) },
  };
  m.template.mockResolvedValue({ success: true, messageId: 'wamid.template' });
  m.text.mockResolvedValue({ success: true, messageId: 'wamid.text' });
  m.document.mockResolvedValue({ success: true, messageId: 'wamid.doc' });
});

describe('own-number limit through POST /api/invoices/send (AC7)', () => {
  it.each(OVER_LIMIT_CASES)('over the limit, %s shop: sends=%s', async (scenario, sends) => {
    m.scenario = scenario;
    const res = await send();
    if (sends) {
      expect(res.status).toBe(200);
      expect(m.template).toHaveBeenCalledWith(expect.objectContaining({ to: '2348012345678', templateName: 'invoice_payment_request' }));
    } else {
      expect(res.status).toBe(403);
      expect((await res.json()).error).toBe('Monthly conversation limit reached (100000/200). Upgrade for more.');
      expect(m.template).not.toHaveBeenCalled();
      expect(m.text).not.toHaveBeenCalled();
      expect(m.document).not.toHaveBeenCalled();
    }
    expect(m.reads[0]).toContain('svc_own_number_in_use');
    expect(vi.mocked(checkConversationLimit)).toHaveBeenCalledTimes(1);
    expect(m.seen[0]).toBe(m.service);
  });
});
