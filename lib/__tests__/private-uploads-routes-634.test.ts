/**
 * M634 routes: public form file uploads into the private bucket, the business's signed link to a
 * form file, the submit check on file answers, the chat voice-note signed link, and where a customer
 * voice note is stored. Real route handlers; only the Supabase clients, auth and rate limit are faked.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest, NextResponse } from 'next/server';

const BIZ = '11111111-1111-4111-8111-111111111634';
const OTHER_BIZ = '22222222-2222-4222-8222-222222222634';
const FORM = '33333333-3333-4333-8333-333333333634';
const RESPONSE = '44444444-4444-4444-8444-444444444634';
const MESSAGE = '55555555-5555-4555-8555-555555555634';
const TOKEN = 'tokA_bc-12345678901';
const OBJ = '0b5e8c1e-0000-4000-8000-000000000634';

type Row = Record<string, unknown>;
const H = vi.hoisted(() => ({
  rows: {} as Record<string, Row[]>,
  uploads: [] as Array<{ bucket: string; path: string; contentType?: string }>,
  signed: [] as Array<{ bucket: string; path: string; ttl: number }>,
  moves: [] as Array<{ bucket: string; from: string; to: string }>,
  uploadError: null as null | { message: string },
  user: 'owner-user' as string | null,
  rateLimited: false,
}));

function fakeService() {
  return {
    from: (table: string) => {
      const filters: Array<[string, unknown]> = [];
      const pick = () => (H.rows[table] || []).filter(r => filters.every(([k, v]) => r[k] === v));
      const chain: Record<string, unknown> = {};
      chain.select = () => chain;
      chain.eq = (k: string, v: unknown) => { filters.push([k, v]); return chain; };
      chain.maybeSingle = async () => ({ data: pick()[0] ?? null, error: null });
      chain.single = async () => ({ data: pick()[0] ?? null, error: pick()[0] ? null : { message: 'none' } });
      return chain;
    },
    storage: {
      from: (bucket: string) => ({
        upload: async (path: string, _body: unknown, opts?: { contentType?: string }) => {
          if (H.uploadError) return { data: null, error: H.uploadError };
          H.uploads.push({ bucket, path, contentType: opts?.contentType });
          return { data: { path }, error: null };
        },
        createSignedUrl: async (path: string, ttl: number) => {
          H.signed.push({ bucket, path, ttl });
          return { data: { signedUrl: `https://storage.test/sign/${bucket}/${path}?token=t` }, error: null };
        },
        move: async (from: string, to: string) => { H.moves.push({ bucket, from, to }); return { data: {}, error: null }; },
      }),
    },
  };
}

vi.mock('@/lib/supabase/service', () => ({ createServiceClient: () => fakeService() }));
vi.mock('@/lib/rate-limit', () => ({
  rateLimitResponseAsync: async () => (H.rateLimited ? NextResponse.json({ error: 'Too many requests' }, { status: 429 }) : null),
  getRateLimitKey: () => 'k',
}));
vi.mock('@/lib/api-auth', () => ({
  authenticateRequest: async () => (H.user
    ? { user: { id: H.user }, service: fakeService() }
    : NextResponse.json({ error: 'Unauthorized' }, { status: 401 })),
}));
vi.mock('@/lib/logger', () => {
  const log = { error: vi.fn(), warn: vi.fn(), info: vi.fn(), debug: vi.fn() };
  return { logger: { ...log, withContext: () => log } };
});

import { POST as upload } from '@/app/api/forms/upload/route';
import { GET as formFile } from '@/app/api/forms/file/route';
import { GET as chatAudio } from '@/app/api/chat/audio/route';
import { FORM_UPLOAD_WORDS, uploadAgainWords } from '@/lib/forms/upload-words';
import { chatMediaForBusiness, isPrivateUploadPathFor } from '@/lib/storage/private-uploads';

const PDF = Buffer.concat([Buffer.from('%PDF-1.7\n'), Buffer.alloc(40, 0x20)]);
const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(40)]);

function uploadRequest(fields: Record<string, string | File>) {
  const body = new FormData();
  for (const [k, v] of Object.entries(fields)) body.append(k, v);
  return new NextRequest('https://app.test/api/forms/upload', { method: 'POST', body });
}
const file = (bytes: Buffer, name: string, type: string) => new File([new Uint8Array(bytes)], name, { type });

beforeEach(() => {
  H.uploads = []; H.signed = []; H.moves = []; H.uploadError = null; H.user = 'owner-user'; H.rateLimited = false;
  H.rows = {
    forms: [
      { id: FORM, business_id: BIZ, token: TOKEN, is_active: true, fields: [{ id: 'f_doc', type: 'file', label: 'ID' }, { id: 'f_name', type: 'text', label: 'Name' }] },
      { id: 'closed-form', business_id: BIZ, token: 'closedTok', is_active: false, fields: [{ id: 'f_doc', type: 'file' }] },
    ],
    businesses: [{ id: BIZ, owner_id: 'owner-user' }, { id: OTHER_BIZ, owner_id: 'other-user' }],
    business_members: [{ business_id: BIZ, user_id: 'staff-user', status: 'active', role: 'staff' }],
    form_responses: [{ id: RESPONSE, business_id: BIZ, form_id: FORM, answers: { f_doc: `${BIZ}/form-uploads/${TOKEN}/f_doc-${OBJ}.pdf`, f_name: 'Ada' } }],
    chat_messages: [{ id: MESSAGE, business_id: BIZ, media_type: 'audio', media_url: `${BIZ}/chat-audio/${OBJ}.ogg` }],
  };
});

describe('POST /api/forms/upload (public form file upload)', () => {
  it('stores a PDF privately under <business>/form-uploads/<token>/ and returns only the path', async () => {
    const res = await upload(uploadRequest({ token: TOKEN, fieldId: 'f_doc', file: file(PDF, 'id.pdf', 'application/pdf') }));
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body).toEqual({ success: true, path: expect.any(String) });
    expect(body.path).toMatch(new RegExp(`^${BIZ}/form-uploads/${TOKEN}/f_doc-[0-9a-f-]{36}\\.pdf$`));
    expect(H.uploads).toEqual([{ bucket: 'private-uploads', path: body.path, contentType: 'application/pdf' }]);
    expect(isPrivateUploadPathFor(body.path, BIZ, 'form-uploads', TOKEN)).toBe(true);
    expect(JSON.stringify(body)).not.toMatch(/https?:/);
  });

  it('accepts a photo and names it by its real type', async () => {
    const res = await upload(uploadRequest({ token: TOKEN, fieldId: 'f_doc', file: file(PNG, 'me.png', 'image/png') }));
    expect(res.status).toBe(200);
    expect((await res.json()).path).toMatch(/\.png$/);
  });

  it('bad token: not found, nothing stored', async () => {
    const res = await upload(uploadRequest({ token: 'nope', fieldId: 'f_doc', file: file(PDF, 'a.pdf', 'application/pdf') }));
    expect(res.status).toBe(404);
    expect(await res.json()).toEqual({ error: FORM_UPLOAD_WORDS.notFound });
    expect(H.uploads).toEqual([]);
  });

  it('malformed token: refused before any read', async () => {
    const res = await upload(uploadRequest({ token: '../x', fieldId: 'f_doc', file: file(PDF, 'a.pdf', 'application/pdf') }));
    expect(res.status).toBe(400);
    expect(H.uploads).toEqual([]);
  });

  it('inactive form: closed, nothing stored', async () => {
    const res = await upload(uploadRequest({ token: 'closedTok', fieldId: 'f_doc', file: file(PDF, 'a.pdf', 'application/pdf') }));
    expect(res.status).toBe(410);
    expect(await res.json()).toEqual({ error: FORM_UPLOAD_WORDS.closed });
    expect(H.uploads).toEqual([]);
  });

  it('a field that is not a file question (or does not exist): refused, nothing stored', async () => {
    for (const fieldId of ['f_name', 'f_missing']) {
      const res = await upload(uploadRequest({ token: TOKEN, fieldId, file: file(PDF, 'a.pdf', 'application/pdf') }));
      expect(res.status).toBe(400);
    }
    expect(H.uploads).toEqual([]);
  });

  it('wrong type: refused with the type words, nothing stored', async () => {
    const res = await upload(uploadRequest({ token: TOKEN, fieldId: 'f_doc', file: file(Buffer.from('a,b,c\n1,2,3\n4,5,6'), 'x.csv', 'text/csv') }));
    expect(res.status).toBe(415);
    expect(await res.json()).toEqual({ error: FORM_UPLOAD_WORDS.wrongType });
    expect(H.uploads).toEqual([]);
  });

  it('content that does not match its type: refused, nothing stored', async () => {
    const res = await upload(uploadRequest({ token: TOKEN, fieldId: 'f_doc', file: file(Buffer.alloc(64, 0x41), 'fake.pdf', 'application/pdf') }));
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: FORM_UPLOAD_WORDS.unreadable });
    expect(H.uploads).toEqual([]);
  });

  it('too large: refused with the size words, nothing stored', async () => {
    const big = Buffer.concat([PDF, Buffer.alloc(10 * 1024 * 1024)]);
    const res = await upload(uploadRequest({ token: TOKEN, fieldId: 'f_doc', file: file(big, 'big.pdf', 'application/pdf') }));
    expect(res.status).toBe(413);
    expect(await res.json()).toEqual({ error: FORM_UPLOAD_WORDS.tooLarge });
    expect(H.uploads).toEqual([]);
  });

  it('a storage failure answers with the generic words', async () => {
    H.uploadError = { message: 'boom' };
    const res = await upload(uploadRequest({ token: TOKEN, fieldId: 'f_doc', file: file(PDF, 'a.pdf', 'application/pdf') }));
    expect(res.status).toBe(500);
    expect(await res.json()).toEqual({ error: FORM_UPLOAD_WORDS.failed });
  });

  it('is rate limited like the other public form endpoints', async () => {
    H.rateLimited = true;
    const res = await upload(uploadRequest({ token: TOKEN, fieldId: 'f_doc', file: file(PDF, 'a.pdf', 'application/pdf') }));
    expect(res.status).toBe(429);
    expect(H.uploads).toEqual([]);
  });
});

describe('GET /api/forms/file (business opens a form file; signs on read)', () => {
  const get = (responseId = RESPONSE, fieldId = 'f_doc') =>
    formFile(new NextRequest(`https://app.test/api/forms/file?responseId=${responseId}&fieldId=${fieldId}`));

  it('the owner is redirected to a 5-minute signed link of the private object', async () => {
    const res = await get();
    expect(res.status).toBe(302);
    expect(res.headers.get('location')).toBe(`https://storage.test/sign/private-uploads/${BIZ}/form-uploads/${TOKEN}/f_doc-${OBJ}.pdf?token=t`);
    expect(res.headers.get('cache-control')).toBe('no-store');
    expect(H.signed).toEqual([{ bucket: 'private-uploads', path: `${BIZ}/form-uploads/${TOKEN}/f_doc-${OBJ}.pdf`, ttl: 300 }]);
  });

  it('signed out: 401, nothing signed', async () => {
    H.user = null;
    expect((await get()).status).toBe(401);
    expect(H.signed).toEqual([]);
  });

  it('another business owner, or a team member (the responses view is owner-only): not found, nothing signed', async () => {
    for (const user of ['other-user', 'staff-user']) {
      H.user = user;
      expect((await get()).status).toBe(404);
    }
    expect(H.signed).toEqual([]);
  });

  it("an answer that points at another business's or another form's object is never signed", async () => {
    for (const forged of [`${OTHER_BIZ}/form-uploads/${TOKEN}/f_doc-${OBJ}.pdf`, `${BIZ}/form-uploads/otherTok/f_doc-${OBJ}.pdf`,
      `${BIZ}/chat-audio/${OBJ}.ogg`, `https://evil.test/x.pdf`, `${BIZ}/form-uploads/${TOKEN}/../x.pdf`]) {
      H.rows.form_responses[0].answers = { f_doc: forged };
      expect((await get()).status).toBe(404);
    }
    expect(H.signed).toEqual([]);
  });

  it('a field that is not a file question is not signed; malformed ids are refused', async () => {
    expect((await get(RESPONSE, 'f_name')).status).toBe(404);
    expect((await get('not-a-uuid')).status).toBe(404);
    expect(H.signed).toEqual([]);
  });
});

describe('POST /api/forms/submit: file answers', () => {
  beforeEach(() => { vi.resetModules(); });

  async function submit(answers: Record<string, unknown>) {
    vi.doMock('@/lib/security/turnstile', () => ({ verifyTurnstileToken: async () => ({ ok: true }) }));
    vi.doMock('@/lib/customer-block', () => ({ webCheckoutBlocked: async () => false, customerBlockedResponse: () => null, businessCountryForBlock: async () => 'NG' }));
    const inserts: Row[] = [];
    vi.doMock('@/lib/supabase/service', () => ({
      createServiceClient: () => {
        const base = fakeService();
        return {
          ...base,
          rpc: async () => ({ data: null, error: null }),
          from: (table: string) => {
            const chain = base.from(table) as Record<string, unknown>;
            chain.insert = async (row: Row) => { inserts.push(row); return { error: null }; };
            return chain;
          },
        };
      },
    }));
    const { POST } = await import('@/app/api/forms/submit/route');
    const res = await POST(new NextRequest('https://app.test/api/forms/submit', { method: 'POST',
      body: JSON.stringify({ token: TOKEN, answers, turnstileToken: 't' }) }));
    return { res, inserts };
  }

  it('saves an answer that is this form’s own stored upload', async () => {
    const path = `${BIZ}/form-uploads/${TOKEN}/f_doc-${OBJ}.pdf`;
    const { res, inserts } = await submit({ f_doc: path, f_name: 'Ada' });
    expect(res.status).toBe(200);
    expect(inserts).toHaveLength(1);
    expect(inserts[0].answers).toEqual({ f_doc: path, f_name: 'Ada' });
  });

  it('refuses a URL, another form’s or another business’s object, and saves nothing', async () => {
    for (const bad of ['https://evil.test/x.pdf', `${BIZ}/form-uploads/otherTok/f_doc-${OBJ}.pdf`, `${OTHER_BIZ}/form-uploads/${TOKEN}/f_doc-${OBJ}.pdf`]) {
      const { res, inserts } = await submit({ f_doc: bad });
      expect(res.status).toBe(400);
      expect(await res.json()).toEqual({ error: uploadAgainWords('ID') });
      expect(inserts).toEqual([]);
    }
  });

  it('an empty optional file answer is fine', async () => {
    const { res } = await submit({ f_name: 'Ada' });
    expect(res.status).toBe(200);
  });
});

describe('GET /api/chat/audio (dashboard voice note; signs on read)', () => {
  const get = (businessId = BIZ, messageId = MESSAGE) =>
    chatAudio(new NextRequest(`https://app.test/api/chat/audio?businessId=${businessId}&messageId=${messageId}`));

  it('the owner and an active team member get a 10-minute signed link', async () => {
    for (const user of ['owner-user', 'staff-user']) {
      H.user = user;
      const res = await get();
      expect(res.status).toBe(302);
      expect(res.headers.get('location')).toBe(`https://storage.test/sign/private-uploads/${BIZ}/chat-audio/${OBJ}.ogg?token=t`);
    }
    expect(H.signed.map(s => s.ttl)).toEqual([600, 600]);
  });

  it('signed out, or not of this business: nothing signed', async () => {
    H.user = null;
    expect((await get()).status).toBe(401);
    H.user = 'other-user';
    expect((await get()).status).toBe(404);
    expect(H.signed).toEqual([]);
  });

  it("a message of another business, or a stored path outside this business's folder, is never signed", async () => {
    H.user = 'other-user';
    expect((await get(OTHER_BIZ)).status).toBe(404);
    H.user = 'owner-user';
    for (const forged of [`${OTHER_BIZ}/chat-audio/${OBJ}.ogg`, `shared/chat-audio/${OBJ}.ogg`, `${BIZ}/form-uploads/${TOKEN}/f-${OBJ}.pdf`, 'https://x.test/a.ogg']) {
      H.rows.chat_messages[0].media_url = forged;
      expect((await get()).status).toBe(404);
    }
    expect(H.signed).toEqual([]);
  });
});

describe('chatMediaForBusiness (what a customer voice note stores on the chat message)', () => {
  const svc = fakeService() as never;

  it("keeps a voice note already in this business's folder, and an older URL, unchanged", async () => {
    expect(await chatMediaForBusiness(svc, `${BIZ}/chat-audio/${OBJ}.ogg`, BIZ)).toBe(`${BIZ}/chat-audio/${OBJ}.ogg`);
    expect(await chatMediaForBusiness(svc, 'https://cdn.test/a.ogg', BIZ)).toBe('https://cdn.test/a.ogg');
    expect(await chatMediaForBusiness(svc, undefined, BIZ)).toBeNull();
    expect(H.moves).toEqual([]);
  });

  it("moves a shared-number voice note into this business's folder", async () => {
    expect(await chatMediaForBusiness(svc, `shared/chat-audio/${OBJ}.ogg`, BIZ)).toBe(`${BIZ}/chat-audio/${OBJ}.ogg`);
    expect(H.moves).toEqual([{ bucket: 'private-uploads', from: `shared/chat-audio/${OBJ}.ogg`, to: `${BIZ}/chat-audio/${OBJ}.ogg` }]);
  });

  it("never stores another business's object or a malformed path", async () => {
    for (const bad of [`${OTHER_BIZ}/chat-audio/${OBJ}.ogg`, `shared/chat-audio/../${OBJ}.ogg`, `shared/form-uploads/${OBJ}.pdf`, 'chat-audio/x.ogg']) {
      expect(await chatMediaForBusiness(svc, bad, BIZ)).toBeNull();
    }
    expect(H.moves).toEqual([]);
  });
});
