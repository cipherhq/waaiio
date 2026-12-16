/**
 * M634 routes: public form file uploads into the private bucket, the business's signed link to a
 * form file, the submit check on file answers, the chat voice-note signed link, and where a customer
 * voice note is stored. Real route handlers; only the Supabase clients, auth and rate limit are faked.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest, NextResponse } from 'next/server';
import { readFileSync } from 'node:fs';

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
  removed: [] as string[],
  uploadUrls: [] as string[],
  objects: new Map<string, Buffer>(),
  types: new Map<string, string>(),
  infoCalls: [] as string[],
  downloads: [] as string[],
  uploadError: null as null | { message: string },
  moveError: null as null | { message: string },
  user: 'owner-user' as string | null,
  rateLimited: false,
  limitedKeys: [] as string[],
  perFormKeys: [] as string[],
  warnings: [] as string[],
}));

const TYPE_BY_EXT: Record<string, string> = { jpg: 'image/jpeg', png: 'image/png', webp: 'image/webp', heic: 'image/heic', pdf: 'application/pdf', ogg: 'audio/ogg' };
function typeOf(path: string) { return TYPE_BY_EXT[path.slice(path.lastIndexOf('.') + 1)] ?? 'application/octet-stream'; }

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
        move: async (from: string, to: string) => {
          if (H.moveError) return { data: null, error: H.moveError };
          H.moves.push({ bucket, from, to });
          const obj = H.objects.get(from);
          if (obj) { H.objects.delete(from); H.objects.set(to, obj); }
          const type = H.types.get(from);
          if (type) { H.types.delete(from); H.types.set(to, type); }
          return { data: {}, error: null };
        },
        createSignedUploadUrl: async (path: string) => {
          if (H.uploadError) return { data: null, error: H.uploadError };
          H.uploadUrls.push(path);
          return { data: { signedUrl: `https://storage.test/upload/sign/${bucket}/${path}?token=u`, token: 'u', path }, error: null };
        },
        info: async (path: string) => {
          H.infoCalls.push(path);
          const obj = H.objects.get(path);
          return obj ? { data: { size: obj.length, contentType: H.types.get(path) ?? typeOf(path) }, error: null } : { data: null, error: { message: 'not found' } };
        },
        download: async (path: string) => {
          H.downloads.push(path);
          const obj = H.objects.get(path);
          return obj ? { data: new Blob([new Uint8Array(obj)]), error: null } : { data: null, error: { message: 'not found' } };
        },
        remove: async (paths: string[]) => {
          for (const p of paths) { H.removed.push(p); H.objects.delete(p); }
          return { data: paths.map(name => ({ name })), error: null };
        },
        exists: async (path: string) => ({ data: H.objects.has(path), error: null }),
      }),
    },
  };
}

vi.mock('@/lib/supabase/service', () => ({ createServiceClient: () => fakeService() }));
vi.mock('@/lib/rate-limit', () => ({
  rateLimitResponseAsync: async () => (H.rateLimited ? NextResponse.json({ error: 'Too many requests' }, { status: 429 }) : null),
  checkRateLimitAsync: async (key: string) => { H.perFormKeys.push(key); return { allowed: !H.limitedKeys.includes(key), remaining: 0, resetAt: 0 }; },
  getRateLimitKey: (_r: unknown, prefix: string) => `ip-1:${prefix}`,
}));
vi.mock('@/lib/api-auth', () => ({
  authenticateRequest: async () => (H.user
    ? { user: { id: H.user }, service: fakeService() }
    : NextResponse.json({ error: 'Unauthorized' }, { status: 401 })),
}));
vi.mock('@/lib/logger', () => {
  const log = { error: vi.fn(), warn: vi.fn((m: string) => { H.warnings.push(m); }), info: vi.fn(), debug: vi.fn() };
  return { logger: { ...log, withContext: () => log } };
});

import { POST as upload } from '@/app/api/forms/upload/route';
import { GET as formFile } from '@/app/api/forms/file/route';
import { GET as chatAudio } from '@/app/api/chat/audio/route';
import { FORM_UPLOAD_WORDS, uploadAgainWords } from '@/lib/forms/upload-words';
import { chatAudioType, chatMediaForBusiness } from '@/lib/storage/private-uploads';
import { validateFileSignature } from '@/lib/security/validate-file';

const PDF = Buffer.concat([Buffer.from('%PDF-1.7\n'), Buffer.alloc(40, 0x20)]);
const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(40)]);
const VERIFIED = `${BIZ}/form-uploads/${TOKEN}/f_doc-${OBJ}.pdf`;
const PENDING = `${BIZ}/form-uploads/${TOKEN}/f_doc-${OBJ}-upload.pdf`;

const uploadApi = (body: Record<string, unknown>) =>
  upload(new NextRequest('https://app.test/api/forms/upload', { method: 'POST', body: JSON.stringify(body) }));
const askUrl = (over: Record<string, unknown> = {}) =>
  uploadApi({ action: 'url', token: TOKEN, fieldId: 'f_doc', type: 'application/pdf', size: PDF.length, ...over });
const confirm = (path: string, over: Record<string, unknown> = {}) =>
  uploadApi({ action: 'confirm', token: TOKEN, fieldId: 'f_doc', path, ...over });

beforeEach(() => {
  H.uploads = []; H.signed = []; H.moves = []; H.removed = []; H.uploadUrls = []; H.objects = new Map();
  H.uploadError = null; H.moveError = null; H.user = 'owner-user'; H.rateLimited = false;
  H.limitedKeys = []; H.perFormKeys = []; H.warnings = []; H.types = new Map(); H.infoCalls = []; H.downloads = [];
  H.objects.set(VERIFIED, PDF);
  H.rows = {
    forms: [
      { id: FORM, business_id: BIZ, token: TOKEN, is_active: true, fields: [{ id: 'f_doc', type: 'file', label: 'ID' }, { id: 'f_name', type: 'text', label: 'Name' }, { id: 'f_photo', type: 'file', label: 'Photo' }] },
      { id: 'closed-form', business_id: BIZ, token: 'closedTok', is_active: false, fields: [{ id: 'f_doc', type: 'file' }] },
    ],
    businesses: [{ id: BIZ, owner_id: 'owner-user' }, { id: OTHER_BIZ, owner_id: 'other-user' }],
    business_members: [{ business_id: BIZ, user_id: 'staff-user', status: 'active', role: 'staff' }],
    form_responses: [{ id: RESPONSE, business_id: BIZ, form_id: FORM, answers: { f_doc: VERIFIED, f_name: 'Ada' } }],
    chat_messages: [{ id: MESSAGE, business_id: BIZ, media_type: 'audio', media_url: `${BIZ}/chat-audio/${OBJ}.ogg` }],
  };
});

describe("POST /api/forms/upload { action: 'url' } (signed direct upload)", () => {
  it('signs one upload to a new private <business>/form-uploads/<token>/<field>-<uuid>-upload.<ext> object', async () => {
    const res = await askUrl();
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.path).toMatch(new RegExp(`^${BIZ}/form-uploads/${TOKEN}/f_doc-[0-9a-f-]{36}-upload\\.pdf$`));
    expect(body.signedUrl).toBe(`https://storage.test/upload/sign/private-uploads/${body.path}?token=u`);
    expect(body.maxBytes).toBe(10 * 1024 * 1024);
    expect(body.contentType).toBe('application/pdf');
    expect(H.uploadUrls).toEqual([body.path]);
    expect(H.perFormKeys).toEqual([`ip-1:form-upload-url:${FORM}`, `form-upload-url-all:${FORM}`]);
  });

  it('names the object by the declared photo type', async () => {
    for (const [type, ext, sent] of [['image/png', 'png', 'image/png'], ['image/jpeg', 'jpg', 'image/jpeg'], ['image/jpg', 'jpg', 'image/jpeg'],
      ['image/webp', 'webp', 'image/webp'], ['image/heic', 'heic', 'image/heic'], ['image/heif', 'heic', 'image/heic']]) {
      const body = await (await askUrl({ type })).json();
      expect(body.path.endsWith(`-upload.${ext}`)).toBe(true);
      expect(body.contentType).toBe(sent);
    }
  });

  it('bad token: not found, nothing signed', async () => {
    const res = await askUrl({ token: 'nope' });
    expect(res.status).toBe(404);
    expect(await res.json()).toEqual({ error: FORM_UPLOAD_WORDS.notFound });
    expect(H.uploadUrls).toEqual([]);
  });

  it('malformed token, field or action: refused before any read', async () => {
    for (const over of [{ token: '../x' }, { fieldId: 'a/b' }, { action: 'put' }]) {
      expect((await askUrl(over)).status).toBe(400);
    }
    expect(H.uploadUrls).toEqual([]);
  });

  it('inactive form: closed, nothing signed', async () => {
    const res = await askUrl({ token: 'closedTok' });
    expect(res.status).toBe(410);
    expect(await res.json()).toEqual({ error: FORM_UPLOAD_WORDS.closed });
    expect(H.uploadUrls).toEqual([]);
  });

  it('a field that is not a file question (or does not exist): refused, nothing signed', async () => {
    for (const fieldId of ['f_name', 'f_missing']) expect((await askUrl({ fieldId })).status).toBe(400);
    expect(H.uploadUrls).toEqual([]);
  });

  it('wrong declared type: refused with the type words, nothing signed', async () => {
    for (const type of ['text/csv', 'application/msword', '', undefined]) {
      const res = await askUrl({ type });
      expect(res.status).toBe(415);
      expect(await res.json()).toEqual({ error: FORM_UPLOAD_WORDS.wrongType });
    }
    expect(H.uploadUrls).toEqual([]);
  });

  it('declared size over 10 MB: refused with the size words; a missing size is refused; nothing signed', async () => {
    const res = await askUrl({ size: 10 * 1024 * 1024 + 1 });
    expect(res.status).toBe(413);
    expect(await res.json()).toEqual({ error: FORM_UPLOAD_WORDS.tooLarge });
    expect((await askUrl({ size: 0 })).status).toBe(400);
    expect((await askUrl({ size: '5' })).status).toBe(400);
    expect(H.uploadUrls).toEqual([]);
  });

  it('one visitor over its per-form hourly limit is refused before the form-wide count; nothing signed', async () => {
    H.limitedKeys = [`ip-1:form-upload-url:${FORM}`];
    expect((await askUrl()).status).toBe(429);
    expect(H.perFormKeys).toEqual([`ip-1:form-upload-url:${FORM}`]);
    expect(H.uploadUrls).toEqual([]);
  });

  it('the form-wide hourly ceiling refuses too; nothing signed', async () => {
    H.limitedKeys = [`form-upload-url-all:${FORM}`];
    expect((await askUrl()).status).toBe(429);
    expect(H.uploadUrls).toEqual([]);
  });

  it('confirm does not count against the signed-URL limits', async () => {
    H.objects.set(PENDING, PDF);
    await confirm(PENDING);
    expect(H.perFormKeys).toEqual([]);
  });

  it('is rate limited per IP like the other public form endpoints', async () => {
    H.rateLimited = true;
    expect((await askUrl()).status).toBe(429);
    expect(H.uploadUrls).toEqual([]);
  });

  it('a storage failure answers with the generic words; a non-JSON body is refused', async () => {
    H.uploadError = { message: 'boom' };
    const res = await askUrl();
    expect(res.status).toBe(500);
    expect(await res.json()).toEqual({ error: FORM_UPLOAD_WORDS.failed });
    const raw = await upload(new NextRequest('https://app.test/api/forms/upload', { method: 'POST', body: 'not json' }));
    expect(raw.status).toBe(400);
  });
});

describe("POST /api/forms/upload { action: 'confirm' } (reads the file back)", () => {
  it('checks the real size and content, then renames it to its verified name', async () => {
    H.objects.set(PENDING, PDF);
    const res = await confirm(PENDING);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ success: true, path: VERIFIED });
    expect(H.moves).toEqual([{ bucket: 'private-uploads', from: PENDING, to: VERIFIED }]);
    expect(H.removed).toEqual([]);
  });

  it('a stored file over 10 MB is removed before it is downloaded, with the size words', async () => {
    H.objects.set(PENDING, Buffer.concat([PDF, Buffer.alloc(10 * 1024 * 1024)]));
    const res = await confirm(PENDING);
    expect(res.status).toBe(413);
    expect(await res.json()).toEqual({ error: FORM_UPLOAD_WORDS.tooLarge });
    expect(H.infoCalls).toEqual([PENDING]);
    expect(H.downloads).toEqual([]);
    expect(H.removed).toEqual([PENDING]);
    expect(H.moves).toEqual([]);
  });

  it('a stored content type other than the issued one is removed before it is downloaded, with the unreadable words', async () => {
    for (const type of ['text/html', 'image/png', 'application/pdf; charset=binary', '']) {
      H.objects.set(PENDING, PDF);
      H.types.set(PENDING, type);
      const res = await confirm(PENDING);
      expect(res.status).toBe(400);
      expect(await res.json()).toEqual({ error: FORM_UPLOAD_WORDS.unreadable });
    }
    expect(H.downloads).toEqual([]);
    expect(H.removed).toEqual([PENDING, PENDING, PENDING, PENDING]);
    expect(H.moves).toEqual([]);
  });

  it('HEIC content stored as image/heic is confirmed', async () => {
    const heic = Buffer.concat([Buffer.from([0, 0, 0, 0x18]), Buffer.from('ftypheic'), Buffer.alloc(40)]);
    const path = PENDING.replace(/\.pdf$/, '.heic');
    H.objects.set(path, heic);
    const res = await confirm(path);
    expect(res.status).toBe(200);
    expect((await res.json()).path).toBe(VERIFIED.replace(/\.pdf$/, '.heic'));
  });

  it('content that does not match its name is removed and answered with the unreadable words', async () => {
    const png = PENDING.replace(/\.pdf$/, '.png');
    for (const [path, bytes] of [[PENDING, Buffer.alloc(64, 0x41)], [png, PDF], [PENDING, Buffer.alloc(0)]] as Array<[string, Buffer]>) {
      H.objects.set(path, bytes);
      const res = await confirm(path);
      expect(res.status).toBe(400);
      expect(await res.json()).toEqual({ error: FORM_UPLOAD_WORDS.unreadable });
    }
    expect(H.removed).toEqual([PENDING, png, PENDING]);
    expect(H.moves).toEqual([]);
  });

  it('only this form field\'s unconfirmed uploads can be confirmed; nothing read or moved otherwise', async () => {
    H.objects.set(PENDING, PDF);
    for (const path of [VERIFIED, `${OTHER_BIZ}/form-uploads/${TOKEN}/f_doc-${OBJ}-upload.pdf`, `${BIZ}/form-uploads/otherTok/f_doc-${OBJ}-upload.pdf`,
      `${BIZ}/form-uploads/${TOKEN}/f_photo-${OBJ}-upload.pdf`, `${BIZ}/chat-audio/${OBJ}.ogg`, `${BIZ}/form-uploads/${TOKEN}/../x-upload.pdf`, 'https://x.test/a.pdf']) {
      expect((await confirm(path)).status).toBe(400);
    }
    expect((await confirm(PENDING, { fieldId: 'f_photo' })).status).toBe(400);
    expect(H.moves).toEqual([]);
    expect(H.removed).toEqual([]);
  });

  it('a missing object or a failed rename answers with the generic words', async () => {
    const res = await confirm(PENDING);
    expect(res.status).toBe(500);
    expect(await res.json()).toEqual({ error: FORM_UPLOAD_WORDS.failed });
    H.objects.set(PENDING, PDF);
    H.moveError = { message: 'boom' };
    expect((await confirm(PENDING)).status).toBe(500);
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

  it("an answer that points at another business's, form's or field's object, or an unconfirmed upload, is never signed", async () => {
    for (const forged of [`${OTHER_BIZ}/form-uploads/${TOKEN}/f_doc-${OBJ}.pdf`, `${BIZ}/form-uploads/otherTok/f_doc-${OBJ}.pdf`,
      `${BIZ}/chat-audio/${OBJ}.ogg`, `https://evil.test/x.pdf`, `${BIZ}/form-uploads/${TOKEN}/../x.pdf`,
      PENDING, `${BIZ}/form-uploads/${TOKEN}/f_photo-${OBJ}.pdf`]) {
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

  it('saves an answer that is this form field’s own confirmed upload', async () => {
    const path = VERIFIED;
    const { res, inserts } = await submit({ f_doc: path, f_name: 'Ada' });
    expect(res.status).toBe(200);
    expect(inserts).toHaveLength(1);
    expect(inserts[0].answers).toEqual({ f_doc: path, f_name: 'Ada' });
  });

  it('refuses a URL, another form’s, business’s or field’s object, or an unconfirmed upload, and saves nothing', async () => {
    H.objects.set(PENDING, PDF);
    H.objects.set(`${BIZ}/form-uploads/${TOKEN}/f_photo-${OBJ}.pdf`, PDF);
    for (const bad of ['https://evil.test/x.pdf', `${BIZ}/form-uploads/otherTok/f_doc-${OBJ}.pdf`, `${OTHER_BIZ}/form-uploads/${TOKEN}/f_doc-${OBJ}.pdf`,
      PENDING, `${BIZ}/form-uploads/${TOKEN}/f_photo-${OBJ}.pdf`]) {
      const { res, inserts } = await submit({ f_doc: bad });
      expect(res.status).toBe(400);
      expect(await res.json()).toEqual({ error: uploadAgainWords('ID') });
      expect(inserts).toEqual([]);
    }
  });

  it('refuses a confirmed name whose object is gone (or was never stored)', async () => {
    H.objects.delete(VERIFIED);
    const { res, inserts } = await submit({ f_doc: VERIFIED });
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: uploadAgainWords('ID') });
    expect(inserts).toEqual([]);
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

  it('a failed move stores nothing and logs a warning without the path', async () => {
    H.moveError = { message: 'boom' };
    expect(await chatMediaForBusiness(svc, `shared/chat-audio/${OBJ}.ogg`, BIZ)).toBeNull();
    expect(H.warnings).toEqual(['[CHAT-MEDIA] Voice note not stored: move failed']);
    expect(H.warnings.join(' ')).not.toContain(OBJ);
  });

  it("never stores another business's object or a malformed path", async () => {
    for (const bad of [`${OTHER_BIZ}/chat-audio/${OBJ}.ogg`, `shared/chat-audio/../${OBJ}.ogg`, `shared/form-uploads/${OBJ}.pdf`, 'chat-audio/x.ogg']) {
      expect(await chatMediaForBusiness(svc, bad, BIZ)).toBeNull();
    }
    expect(H.moves).toEqual([]);
    expect(H.warnings).toHaveLength(4);
    expect(H.warnings.join(' ')).not.toContain(OBJ);
  });
});

describe('validateFileSignature: WebP and HEIC brands (shared check)', () => {
  const box = (brand: string) => Buffer.concat([Buffer.from([0, 0, 0, 0x18]), Buffer.from('ftyp'), Buffer.from(brand), Buffer.alloc(20)]);
  const riff = (form: string) => Buffer.concat([Buffer.from('RIFF'), Buffer.from([0x24, 0, 0, 0]), Buffer.from(form), Buffer.alloc(20)]);

  it('WebP needs WEBP at bytes 8-11', () => {
    expect(validateFileSignature(riff('WEBP'), 'image/webp')).toBe('image/webp');
    expect(validateFileSignature(riff('WAVE'), 'image/webp')).toBeNull();
    expect(validateFileSignature(riff('AVI '), 'image/webp')).toBeNull();
  });

  it('HEIC/HEIF needs a HEIF major brand', () => {
    for (const brand of ['heic', 'heix', 'hevc', 'hevx', 'mif1', 'msf1', 'heim', 'heis']) {
      expect(validateFileSignature(box(brand), 'image/heic')).toBe('image/heic');
      expect(validateFileSignature(box(brand), 'image/heif')).toBe('image/heic');
    }
    for (const brand of ['isom', 'mp42', 'M4A ', 'qt  ']) expect(validateFileSignature(box(brand), 'image/heic')).toBeNull();
  });

  it('MP4 audio and video are unchanged', () => {
    expect(validateFileSignature(box('isom'), 'video/mp4')).toBe('audio/mp4');
    expect(validateFileSignature(box('M4A '), 'audio/mp4')).toBe('audio/mp4');
  });
});

describe('chatAudioType: voice notes are stored with a plain type the bucket allows (M634)', () => {
  // Must stay within supabase/migrations/634_private_uploads_bucket.sql allowed_mime_types.
  const BUCKET_AUDIO = ['audio/ogg', 'audio/webm', 'audio/mp4', 'audio/mpeg', 'audio/aac', 'audio/amr'];

  it('drops parameters and case, and maps aliases', () => {
    expect(chatAudioType('audio/ogg; codecs=opus')).toEqual({ contentType: 'audio/ogg', ext: 'ogg' });
    expect(chatAudioType('Audio/OGG')).toEqual({ contentType: 'audio/ogg', ext: 'ogg' });
    expect(chatAudioType('audio/webm;codecs=opus')).toEqual({ contentType: 'audio/webm', ext: 'webm' });
    expect(chatAudioType('audio/x-m4a')).toEqual({ contentType: 'audio/mp4', ext: 'm4a' });
    expect(chatAudioType('audio/mp3')).toEqual({ contentType: 'audio/mpeg', ext: 'mp3' });
    expect(chatAudioType('audio/aac')).toEqual({ contentType: 'audio/aac', ext: 'aac' });
    expect(chatAudioType('audio/amr')).toEqual({ contentType: 'audio/amr', ext: 'amr' });
  });

  it('every stored type is one the bucket allows; anything else is not stored', () => {
    for (const t of ['audio/ogg', 'audio/opus', 'audio/webm', 'audio/mp4', 'audio/m4a', 'audio/x-m4a', 'audio/mpeg', 'audio/mp3', 'audio/aac', 'audio/amr']) {
      expect(BUCKET_AUDIO).toContain(chatAudioType(t)?.contentType);
    }
    for (const t of ['text/html', 'video/mp4', 'audio/wav', '', null, undefined]) expect(chatAudioType(t)).toBeNull();
  });

  it('the migration allows exactly the form types and these voice-note types', () => {
    const sql = readFileSync('supabase/migrations/634_private_uploads_bucket.sql', 'utf8');
    const arrays = [...sql.matchAll(/allowed_mime_types = ARRAY\[([^\]]+)\]/g)].map(m => m[1].replace(/\s+/g, ''));
    expect(arrays).toHaveLength(2);
    const expected = ['image/jpeg', 'image/png', 'image/webp', 'image/heic', 'image/heif', 'application/pdf', ...BUCKET_AUDIO].map(t => `'${t}'`).join(',');
    for (const a of arrays) expect(a).toBe(expected);
  });
});
