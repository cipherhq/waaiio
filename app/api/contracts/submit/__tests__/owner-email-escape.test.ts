// @vitest-environment jsdom
/**
 * "Contract signed" emails to the shop owner show the signer's name and the document title
 * as plain text: both are escaped before they go into the email HTML. Normal text, emoji and
 * accents are unchanged.
 *
 * Runs the real POST /api/contracts/submit route and the real notifyOwnerGeneric; only the
 * email client, PDF generation, rate limiting, the WhatsApp channel and the database are stubbed.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';

const h = vi.hoisted(() => ({
  sendEmail: vi.fn(async () => ({ success: true })),
  db: null as unknown,
}));
vi.mock('@/lib/email/client', () => ({ sendEmail: h.sendEmail }));
vi.mock('@/lib/merchant-notifications/alerts', () => ({ queueMerchantAlert: vi.fn(async () => 0) }));
vi.mock('@/lib/supabase/service', () => ({ createServiceClient: () => h.db }));
vi.mock('@/lib/rate-limit', () => ({ rateLimitResponseAsync: vi.fn(async () => null), getRateLimitKey: vi.fn(() => 'k') }));
vi.mock('@/lib/channels/channel-resolver', () => ({ ChannelResolver: class { resolveByBusinessId = vi.fn(async () => null); getSharedChannelForCountry = vi.fn(async () => null); } }));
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

async function sentEmail() {
  await vi.waitFor(() => expect(h.sendEmail).toHaveBeenCalledTimes(1));
  const { to, html } = (h.sendEmail.mock.calls[0] as unknown as [{ to: string; html: string }])[0];
  const doc = new DOMParser().parseFromString(html, 'text/html');
  return { to, html, doc, text: doc.body.textContent ?? '' };
}

const TYPED_NAME = '<b>Ann</b> <img src="https://example.test/x.png"> <script>x()</script>';
const TYPED_TITLE = 'Lease <a href="https://example.test/pay">Pay here</a> & "terms"';

beforeEach(() => { h.sendEmail.mockClear(); });

describe('Contract signed email (one signer)', () => {
  it('escapes the signer name and title', async () => {
    h.db = makeDb({ single: contract(TYPED_TITLE, TYPED_NAME, 'single') });
    expect((await submit()).status).toBe(200);
    const { to, html, doc, text } = await sentEmail();
    expect(to).toBe('owner@example.test');
    expect(doc.querySelector('b')).toBeNull();
    expect(doc.querySelector('img[src="https://example.test/x.png"]')).toBeNull();
    expect(doc.querySelector('script')).toBeNull();
    expect(doc.querySelector('a[href="https://example.test/pay"]')).toBeNull();
    expect(text).toContain(`${TYPED_NAME} signed "${TYPED_TITLE}".`);
    expect(html).toContain('&lt;b&gt;Ann&lt;/b&gt;');
    expect(html).toContain('Lease &lt;a href=&quot;https://example.test/pay&quot;&gt;Pay here&lt;/a&gt; &amp; &quot;terms&quot;');
  });

  it('normal text, emoji and accents are unchanged', async () => {
    h.db = makeDb({ single: contract('Tenancy — Ìbàdàn 🏠', 'Ngozi Ọkàfọ̀r', 'single') });
    expect((await submit()).status).toBe(200);
    const { html } = await sentEmail();
    expect(html).toContain('<p>Ngozi Ọkàfọ̀r signed "Tenancy — Ìbàdàn 🏠". View it in your dashboard.</p>');
  });
});

describe('Contract signed email (all signers done)', () => {
  it('escapes the title', async () => {
    h.db = makeDb({ multi: { parent: contract(TYPED_TITLE, null, 'multi'), signerName: 'Bola' } });
    expect((await submit()).status).toBe(200);
    const { doc, text } = await sentEmail();
    expect(doc.querySelector('a[href="https://example.test/pay"]')).toBeNull();
    expect(text).toContain(`All signers have signed "${TYPED_TITLE}".`);
  });

  it('normal text, emoji and accents are unchanged', async () => {
    h.db = makeDb({ multi: { parent: contract('Partnership — Àkúré ✍️', null, 'multi'), signerName: 'Bola' } });
    expect((await submit()).status).toBe(200);
    const { html } = await sentEmail();
    expect(html).toContain('<p>All signers have signed "Partnership — Àkúré ✍️". View it in your dashboard.</p>');
  });
});
