/**
 * #1710: the WhatsApp messages the contract submit route sends (the signer's "Document Signed"
 * confirmation and the CC notice) were refused by the send guard because they carried no
 * message category (missing_message_category).
 *
 * Runs the real POST /api/contracts/submit route; the WhatsApp sender is a stub that behaves
 * like the guard and refuses a free-form send with no category.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';

const h = vi.hoisted(() => ({
  sendEmail: vi.fn(async () => ({ success: true })),
  sendText: vi.fn(),
  db: null as unknown,
}));
vi.mock('@/lib/email/client', () => ({ sendEmail: h.sendEmail }));
vi.mock('@/lib/merchant-notifications/alerts', () => ({ queueMerchantAlert: vi.fn(async () => 0) }));
vi.mock('@/lib/supabase/service', () => ({ createServiceClient: () => h.db }));
vi.mock('@/lib/rate-limit', () => ({ rateLimitResponseAsync: vi.fn(async () => null), getRateLimitKey: vi.fn(() => 'k') }));
vi.mock('@/lib/channels/channel-resolver', () => ({ ChannelResolver: class {
  resolveByBusinessId = vi.fn(async () => ({ sender: { sendText: h.sendText } }));
  getSharedChannelForCountry = vi.fn(async () => null);
} }));
vi.mock('@/lib/pdf/contract-pdf-generator', () => ({ generateSignedContractPdf: vi.fn(async () => Buffer.from('%PDF')) }));
vi.mock('@/lib/pdf/append-signature', () => ({ appendSignatureToUploadedPdf: vi.fn(async () => Buffer.from('%PDF')) }));

import { POST } from '@/app/api/contracts/submit/route';

const FUTURE = new Date(Date.now() + 86_400_000).toISOString();
const OWNER_BUSINESS = { phone: null, owner_id: 'owner-1', wa_method: 'shared', whatsapp_channel_id: null, subscription_tier: 'starter', metadata: null, profiles: { email: 'owner@example.test', phone: null } };

function contract(title: string, signerName: string | null, signingMode: 'single' | 'multi') {
  return {
    id: 'contract-1', status: 'pending', token: 'tok', token_expires_at: FUTURE, business_id: 'biz-1', title,
    template_url: null, document_content: signingMode === 'multi' ? 'Terms' : null,
    signer_name: signerName, signer_phone: null, signer_email: null, require_otp: false, otp_verified: false,
    signing_mode: signingMode, cc_recipients: null, reference_code: null,
  };
}

/**
 * Database stub. Single signer: the token finds the contract. Multi signer: the token finds a
 * contract_signers row, and every signer is already signed after this one signs.
 */
function makeDb(opts: { single?: ReturnType<typeof contract>; multi?: { parent: ReturnType<typeof contract>; signerName: string } }) {
  return {
    rpc: vi.fn(async () => ({ data: null, error: null })),
    storage: { from: () => ({ upload: vi.fn(async () => ({ error: null })), download: vi.fn(async () => ({ data: null })) }) },
    from: (table: string) => {
      let cols = '';
      const filters: Record<string, unknown> = {};
      const one = () => {
        if (table === 'contracts') {
          if (opts.single) return opts.single;
          return filters.id ? opts.multi!.parent : null; // token lookup misses: it is a signer token
        }
        if (table === 'contract_signers') {
          return { id: 'signer-1', contract_id: 'contract-1', signer_name: opts.multi!.signerName, signer_phone: null, signer_email: null, status: 'pending', token_expires_at: FUTURE, signing_order: 1, otp_verified: false, signature_reference: null };
        }
        if (table === 'businesses') return /profiles:owner_id/.test(cols) ? OWNER_BUSINESS : { name: 'Shop', country_code: 'NG', phone: null, owner_id: 'owner-1', logo_url: null };
        return null;
      };
      const many = () => table === 'contract_signers'
        ? [{ id: 'signer-1', status: 'signed', signing_order: 1, signer_phone: null, signer_email: null, signer_name: opts.multi?.signerName, token: 'tok', signature_data: 'data:image/png;base64,AA==', signed_at: FUTURE, signature_reference: 'SIG-AAAAAA' }]
        : null;
      const q: Record<string, unknown> = {};
      for (const m of ['neq', 'in', 'is', 'or', 'order', 'limit', 'update', 'insert']) q[m] = () => q;
      q.select = (c: string) => { cols = c; return q; };
      q.eq = (k: string, v: unknown) => { filters[k] = v; return q; };
      q.single = async () => ({ data: one(), error: one() ? null : { message: 'not found' } });
      q.maybeSingle = async () => ({ data: one(), error: null });
      q.then = (resolve: (v: unknown) => unknown) => Promise.resolve({ data: many(), error: null }).then(resolve);
      return q;
    },
  };
}

async function submit() {
  const req = new NextRequest('http://localhost/api/contracts/submit', {
    method: 'POST', body: JSON.stringify({ token: 'tok', signature_data: 'data:image/png;base64,AA==' }),
  });
  return POST(req);
}

/** Like the send guard: a free-form WhatsApp text with no message category is refused. */
function guardedSendText(msg: { messageCategory?: string }) {
  if (!msg.messageCategory) return Promise.reject(new Error('Financial authorization denied: missing_message_category'));
  return Promise.resolve({ success: true, messageId: 'wamid.1' });
}

beforeEach(() => {
  h.sendEmail.mockClear();
  h.sendText.mockReset().mockImplementation(guardedSendText);
});

describe('#1710 contract submit WhatsApp messages carry a category', () => {
  it('the signer confirmation and the CC notice are each sent once and accepted', async () => {
    h.db = makeDb({ single: { ...contract('Lease', 'Ann', 'single'), signer_phone: '+2348000000002',
      cc_recipients: [{ phone: '+2348000000003' }] } as unknown as ReturnType<typeof contract> });
    expect((await submit()).status).toBe(200);

    const to = (phone: string) => h.sendText.mock.calls.filter(c => c[0].to === phone);
    expect(to('2348000000002')).toHaveLength(1);
    expect(to('2348000000002')[0][0].text).toContain('Document Signed Successfully');
    expect(to('2348000000003')).toHaveLength(1);
    for (const [i, call] of h.sendText.mock.calls.entries()) {
      expect(call[0].messageCategory).toBe('service');
      await expect(h.sendText.mock.results[i].value).resolves.toMatchObject({ success: true });
    }
  });
});
