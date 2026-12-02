/**
 * Own number S2a: confirm the owner's email. The real route handler, code library and daily job on a real
 * PostgreSQL with every migration applied, called as service_role. Only the session, the email provider and
 * the client's transport are stand-ins. FAILS, never skips, without TEST_DATABASE_URL.
 * It must not share a database with another suite.
 */
import { randomUUID } from 'crypto';
import pg from 'pg';
import { NextRequest } from 'next/server';
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';

const URL = process.env.TEST_DATABASE_URL;
if (!URL) throw new Error('TEST_DATABASE_URL is required for the notice email tests');

const m = vi.hoisted(() => ({
  user: null as null | { id: string; email?: string },
  mail: [] as { to: string; subject: string; html: string }[],
  mailResult: (): Record<string, unknown> => ({ success: true, id: 'mail-1' }),
  onRpc: (_name: string, _args?: Record<string, unknown>): { message: string } | null => null,
  service: null as unknown,
}));
vi.mock('@/lib/supabase/server', () => ({
  createClient: async () => ({
    auth: { getUser: async () => ({ data: { user: m.user } }) },
    from: () => ({ select: () => ({ eq: (column: string, owner: string) => ({
      limit: async () => ({ data: (await q(`SELECT id FROM businesses WHERE ${column} = $1 LIMIT 1`, [owner])), error: null }) }) }) }),
  }),
}));
vi.mock('@/lib/supabase/service', () => ({ createServiceClient: () => m.service }));
vi.mock('@/lib/email/client', () => ({
  sendEmail: async (mail: { to: string; subject: string; html: string }) => { m.mail.push(mail); return m.mailResult(); },
}));

import { GET, POST } from '@/app/api/account/notice-email/route';
import { syncAllNoticeAddresses } from '@/lib/channels/own-number-notice';
import { generateOtpChallenge } from '@/lib/otp-challenge';

const pool = new pg.Pool({ connectionString: URL, max: 40 });
const q = async <T = Record<string, unknown>>(sql: string, args: unknown[] = []) => (await pool.query(sql, args)).rows as T[];
const one = async <T>(sql: string, args: unknown[] = []) => Object.values((await q(sql, args))[0] ?? {})[0] as T;

/** One statement as service_role, answered the way the app's client answers. */
async function asApp(sql: string, args: unknown[]) {
  const c = await pool.connect();
  try {
    await c.query('BEGIN');
    await c.query('SET LOCAL ROLE service_role');
    await c.query(`SELECT set_config('request.jwt.claims', '{"role":"service_role"}', true)`);
    const { rows } = await c.query(sql, args);
    await c.query('COMMIT');
    return { data: rows, error: null };
  } catch (e) {
    await c.query('ROLLBACK');
    return { data: null, error: { message: (e as Error).message } };
  } finally { c.release(); }
}
const TABLES = /^(phone_otp_challenges|own_number_notice_addresses)$/;
m.service = {
  rpc: async (name: string, args: Record<string, unknown> = {}) => {
    const refused = m.onRpc(name, args);
    if (refused) return { data: null, error: refused };
    const keys = Object.keys(args);
    const out = await asApp(`SELECT public.${name}(${keys.map((k, i) => `${k} => $${i + 1}`).join(',')}) AS r`, Object.values(args));
    return { data: out.data ? out.data[0].r : null, error: out.error };
  },
  from: (table: string) => {
    if (!TABLES.test(table)) throw new Error(`unexpected table ${table}`);
    const where: string[] = [], args: unknown[] = [];
    let columns = '*', limit = 1000, order = '';
    const run = () => asApp(`SELECT ${columns} FROM ${table} ${where.length ? `WHERE ${where.join(' AND ')}` : ''} ${order} LIMIT ${limit}`, args);
    const b = {
      insert: (row: Record<string, unknown>) =>
        asApp(`INSERT INTO ${table} (${Object.keys(row).join(',')}) VALUES (${Object.keys(row).map((_, i) => `$${i + 1}`).join(',')})`, Object.values(row)),
      select: (c: string) => { columns = c; return b; },
      eq: (c: string, v: unknown) => { args.push(v); where.push(`${c} = $${args.length}`); return b; },
      gt: (c: string, v: unknown) => { args.push(v); where.push(`${c} > $${args.length}`); return b; },
      lte: (c: string, v: unknown) => { args.push(v); where.push(`${c} <= $${args.length}`); return b; },
    order: (c: string) => { order = `ORDER BY ${c}`; return b; },
      limit: (n: number) => { limit = n; return run(); },
      maybeSingle: async () => { const out = await run(); return { data: out.data?.[0] ?? null, error: out.error }; },
    };
    return b;
  },
};

const post = async (body: unknown) => {
  const res = await POST(new NextRequest('https://waaiio.test/api/account/notice-email', { method: 'POST', body: JSON.stringify(body) }));
  return { status: res.status, body: await res.json() as Record<string, string> };
};
const signIn = (owner: { id: string; email: string }) => { m.user = { ...owner }; };
async function makeOwner(email?: string, shop = true) {
  const id = randomUUID(), address = email ?? `${id}@test.example`;
  await q('INSERT INTO auth.users (id, email) VALUES ($1, $2)', [id, address]);
  if (shop) await q(`INSERT INTO businesses (id, name, slug, owner_id, country_code, address, city, neighborhood, phone, status)
    VALUES ($1, 'notice', $2, $3, 'NG', '1 Test', 'T', 'T', '+1', 'active')`, [randomUUID(), `notice-${id}`, id]);
  const owner = { id, email: address };
  signIn(owner);
  return owner;
}
async function changeEmail(owner: { id: string; email: string }, email: string) {
  await q('UPDATE auth.users SET email = $2 WHERE id = $1', [owner.id, email]);
  owner.email = email;
  signIn(owner);
}
const codeIn = (html: string) => /\b(\d{6})\b/.exec(html)![1];
async function send() {
  const out = await post({ action: 'send' });
  // Exactly these two: the code itself never leaves by this door.
  expect(out).toEqual({ status: 200, body: { challengeId: expect.stringMatching(/^[0-9a-f]{64}$/), email: m.user!.email!.trim().toLowerCase() } });
  return { challengeId: out.body.challengeId, code: codeIn(m.mail.at(-1)!.html) };
}
const verify = (s: { code: string; challengeId: string }) => post({ action: 'verify', ...s });
const wrong = (code: string) => (code === '111111' ? '222222' : '111111');
const stored = async (owner: { id: string }) => (await q(
  'SELECT email, pending_email, old_told_at FROM own_number_notice_addresses WHERE owner_id = $1', [owner.id]))[0];
const proofs = (owner: { id: string }) => one<number>('SELECT count(*)::int FROM own_number_notice_proofs WHERE owner_id = $1', [owner.id]);
const WRONG = { status: 400, body: { error: 'That code is wrong or has expired. Check it or ask for a new one.' } };
const age = (challengeId: string, by: string) =>
  q('UPDATE phone_otp_challenges SET expires_at = expires_at - $2::interval WHERE challenge_id = $1', [challengeId, by]);

beforeEach(async () => {
  vi.stubEnv('ENABLE_OWN_NUMBER_CONNECT', 'true');
  m.user = null; m.mail = []; m.mailResult = () => ({ success: true, id: 'mail-1' }); m.onRpc = () => null;
  await q('DELETE FROM own_number_notice_addresses');
});
afterAll(async () => { vi.unstubAllEnvs(); await pool.end(); });

describe('confirming the email', () => {
  it('a code sent to the account email stores that email, and nothing readable is kept of the code', async () => {
    const owner = await makeOwner();
    expect(await (await GET()).json()).toEqual({ state: 'needed', email: owner.email });
    const s = await send();
    expect(m.mail).toHaveLength(1);
    expect(m.mail[0].to).toBe(owner.email);
    expect(m.mail[0].subject).not.toContain(s.code);
    const row = (await q<{ id: string }>('SELECT * FROM phone_otp_challenges WHERE challenge_id = $1', [s.challengeId]))[0];
    const text = JSON.stringify(row);
    expect(text).not.toContain(s.code);
    expect(text).not.toContain(owner.email);
    expect(text).not.toContain(owner.id);
    expect(await verify(s)).toEqual({ status: 200, body: { state: 'confirmed' } });
    expect(await stored(owner)).toEqual({ email: owner.email, pending_email: null, old_told_at: null });
    expect(await q('SELECT proof_id, method FROM own_number_notice_proofs WHERE owner_id = $1', [owner.id])).toEqual([{ proof_id: row.id, method: 'code' }]);
    expect(await (await GET()).json()).toEqual({ state: 'confirmed', email: owner.email });
    expect(await one<number>(`SELECT count(*)::int FROM own_number_counters WHERE key LIKE '%@%' OR key ~ '[+][0-9]'`)).toBe(0);
  });

  it('the email is compared and sent in one form', async () => {
    const id = randomUUID();
    const owner = await makeOwner(`  Owner-${id}@Test.Example `);
    expect(await verify(await send())).toEqual({ status: 200, body: { state: 'confirmed' } });
    expect(m.mail[0].to).toBe(`owner-${id}@test.example`);
    expect((await stored(owner)).email).toBe(`Owner-${id}@Test.Example`);
  });

  it('a code works once', async () => {
    const owner = await makeOwner();
    const s = await send();
    expect((await verify(s)).status).toBe(200);
    expect(await verify(s)).toEqual(WRONG);
    expect(await proofs(owner)).toBe(1);
  });

  it('eight tries with the right code at the same moment: one wins', async () => {
    const owner = await makeOwner();
    const s = await send();
    const statuses = (await Promise.all(Array.from({ length: 8 }, () => verify(s)))).map(r => r.status);
    expect(statuses.sort()).toEqual([200, 400, 400, 400, 400, 400, 400, 400]);
    expect(await proofs(owner)).toBe(1);
  });

  it('five wrong codes end it, also for the right one', async () => {
    const owner = await makeOwner();
    const s = await send();
    for (let i = 0; i < 5; i++) expect(await verify({ ...s, code: wrong(s.code) })).toEqual(WRONG);
    expect(await verify(s)).toEqual(WRONG);
    expect(await stored(owner)).toBeUndefined();
  });

  it('many guesses at the same moment: only ten are looked at, however they arrive', async () => {
    const owner = await makeOwner();
    const s = await send();
    const statuses = (await Promise.all(Array.from({ length: 30 }, () => verify({ ...s, code: wrong(s.code) })))).map(r => r.status);
    expect(statuses.filter(x => x === 400)).toHaveLength(10);
    expect(statuses.filter(x => x === 429)).toHaveLength(20);
    expect((await verify(s)).status).toBe(429);
    expect(await stored(owner)).toBeUndefined();
  });

  it('an expired code is refused', async () => {
    const owner = await makeOwner();
    const s = await send();
    await age(s.challengeId, '6 minutes');
    expect(await verify(s)).toEqual(WRONG);
    expect(await stored(owner)).toBeUndefined();
  });

  it.each([
    ['short code', { code: '12345' }], ['letters', { code: 'abcdef' }], ['number', { code: 123456 }], ['no code', { code: undefined }],
    ['bad id', { challengeId: 'x' }], ['old form of id', { challengeId: 'a:b:c' }], ['id list', { challengeId: ['a'] }], ['unknown id', { challengeId: 'a'.repeat(64) }],
  ])('refused: %s', async (_n, over) => {
    const owner = await makeOwner();
    const s = await send();
    expect(await post({ action: 'verify', ...s, ...over })).toEqual(WRONG);
    expect(await stored(owner)).toBeUndefined();
  });
});

describe('who and which email', () => {
  it("another signed-in owner cannot use an owner's code", async () => {
    const a = await makeOwner();
    const s = await send();
    const b = await makeOwner();
    expect(await verify(s)).toEqual(WRONG);
    expect(await stored(a)).toBeUndefined();
    expect(await stored(b)).toBeUndefined();
  });

  it('nor when the email has moved to that owner since', async () => {
    const a = await makeOwner(), email = a.email;
    const s = await send();
    await changeEmail(a, `left-${a.id}@test.example`);
    const b = await makeOwner();
    await changeEmail(b, email);
    expect(await verify(s)).toEqual(WRONG);
    expect(await stored(b)).toBeUndefined();
  });

  it('the request cannot name an email or an owner', async () => {
    const victim = await makeOwner();
    const owner = await makeOwner();
    await post({ action: 'send', email: victim.email, owner_id: victim.id });
    expect(m.mail.map(x => x.to)).toEqual([owner.email]);
  });

  it('a code sent to the email before a change is refused after it', async () => {
    const owner = await makeOwner();
    const s = await send();
    await changeEmail(owner, `new-${owner.id}@test.example`);
    expect(await verify(s)).toEqual(WRONG);
    expect(await stored(owner)).toBeUndefined();
  });

  it('an email changed after the session was read is refused by the database, and the code is used up', async () => {
    const owner = await makeOwner();
    const s = await send();
    await q('UPDATE auth.users SET email = $2 WHERE id = $1', [owner.id, `moved-${owner.id}@test.example`]);
    expect(await verify(s)).toEqual({ status: 409, body: { error: "We couldn't confirm your email. Please ask for a new code." } });
    expect(await stored(owner)).toBeUndefined();
    expect(await proofs(owner)).toBe(0);
    expect(await verify(s)).toEqual(WRONG);
  });

  it('a checkout code never confirms an owner email', async () => {
    const owner = await makeOwner();
    for (const identifier of [owner.email, `${owner.id}:${owner.email}`]) {
      const { code, challengeId } = await generateOtpChallenge('email', identifier);
      expect(await verify({ code, challengeId })).toEqual(WRONG);
    }
    expect(await stored(owner)).toBeUndefined();
  });

  it.each([['the phone placeholder', '2348@phone.waaiio.com'], ['the placeholder in capitals', '2348@PHONE.WAAIIO.COM ']])('%s gets no code', async (_n, email) => {
    const owner = await makeOwner(`${randomUUID()}${email}`);
    expect(await (await GET()).json()).toEqual({ state: 'no_email', email: null });
    for (const body of [{ action: 'send' }, { action: 'verify', code: '123456', challengeId: 'a'.repeat(64) }]) expect((await post(body)).status).toBe(409);
    expect(m.mail).toEqual([]);
    expect(await stored(owner)).toBeUndefined();
  });

  it('signed out, not a shop owner, and switch off are refused with nothing sent', async () => {
    expect((await post({ action: 'send' })).status).toBe(401);
    expect((await GET()).status).toBe(401);
    await makeOwner(undefined, false);
    expect((await post({ action: 'send' })).status).toBe(403);
    await makeOwner();
    for (const off of [undefined, '', 'false', 'TRUE', '1']) {
      vi.stubEnv('ENABLE_OWN_NUMBER_CONNECT', off);
      vi.stubEnv('ENABLE_CHANNEL_ALLOCATION_OPERATIONS', 'true');
      expect((await post({ action: 'send' })).status).toBe(503);
      expect((await GET()).status).toBe(503);
    }
    expect(m.mail).toEqual([]);
  });

  it.each([[{}], [{ action: 'link' }], [null], [[]], ['send']])('unknown request %j', async body => {
    await makeOwner();
    expect((await post(body)).status).toBe(400);
    expect(m.mail).toEqual([]);
  });
});

describe('limits and failures', () => {
  it('the fourth code in ten minutes is refused, and another owner is not affected', async () => {
    await makeOwner();
    for (let i = 0; i < 3; i++) await send();
    const before = await one<number>('SELECT count(*)::int FROM phone_otp_challenges');
    expect((await post({ action: 'send' })).status).toBe(429);
    expect(m.mail).toHaveLength(3);
    expect(await one<number>('SELECT count(*)::int FROM phone_otp_challenges')).toBe(before);
    await makeOwner();
    await send();
  });

  it('ten codes a day', async () => {
    const owner = await makeOwner();
    for (let i = 0; i < 10; i++) {
      await q(`DELETE FROM own_number_counters WHERE key = $1`, [`notice_email:send:10m:${owner.id}`]);
      await send();
    }
    await q(`DELETE FROM own_number_counters WHERE key = $1`, [`notice_email:send:10m:${owner.id}`]);
    expect((await post({ action: 'send' })).status).toBe(429);
  });

  it('thirty tries a day, also over several codes', async () => {
    const owner = await makeOwner();
    const reset = () => q('DELETE FROM own_number_counters WHERE key = $1', [`notice_email:verify:10m:${owner.id}`]);
    for (let i = 0; i < 30; i++) {
      if (i % 10 === 0) await reset();
      expect((await verify({ code: '111111', challengeId: 'a'.repeat(64) })).status).toBe(400);
    }
    await reset();
    const s = await send();
    expect((await verify(s)).status).toBe(429);
    expect(await stored(owner)).toBeUndefined();
  });

  it.each([
    ['provider refuses', { success: false, error: 'provider secret' }], ['nothing was really sent', { success: true, dev: true }], ['no id', { success: true, id: undefined }],
  ])('%s: the owner is told it was not sent', async (_n, result) => {
    await makeOwner();
    m.mailResult = () => result;
    expect(await post({ action: 'send' })).toEqual({ status: 503, body: { error: "We couldn't send the code. Please try again." } });
  });

  it.each(['own_number_take', 'own_number_notice_sync', 'otp_consume_challenge', 'own_number_notice_prove'])('database text of a failing %s never reaches the browser', async name => {
    const owner = await makeOwner();
    const s = await send();
    m.onRpc = n => (n === name ? { message: 'relation secret_table' } : null);
    const out = [await verify(s), await post({ action: 'send' }), { body: await (await GET()).json() }];
    expect(JSON.stringify(out)).not.toMatch(/secret_table|relation/);
    if (name !== 'own_number_notice_sync') expect(await stored(owner)).toBeUndefined();
  });

  it('a lost answer while storing is tried once more and counts once', async () => {
    const owner = await makeOwner();
    const s = await send();
    let calls = 0;
    m.onRpc = n => (n === 'own_number_notice_prove' && ++calls === 1 ? { message: 'fetch failed' } : null);
    expect(await verify(s)).toEqual({ status: 200, body: { state: 'confirmed' } });
    expect(calls).toBe(2);
    expect(await proofs(owner)).toBe(1);
  });

  it('a refusal by the database is not tried again', async () => {
    await makeOwner();
    const s = await send();
    let calls = 0;
    m.onRpc = n => { if (n !== 'own_number_notice_prove') return null; calls++; return { message: 'own_number:proof_used' }; };
    expect((await verify(s)).status).toBe(409);
    expect(calls).toBe(1);
  });
});

describe('changing a confirmed email', () => {
  async function confirmed() { const owner = await makeOwner(); await verify(await send()); m.mail = []; return owner; }

  it('needs its own code, tells the old address, and waits 7 days', async () => {
    const owner = await confirmed(), old = owner.email;
    await changeEmail(owner, `new-${owner.id}@test.example`);
    expect(await (await GET()).json()).toEqual({ state: 'confirm_new', email: owner.email });
    expect(await syncAllNoticeAddresses()).toEqual({ checked: 1, failed: 0, complete: true });
    expect(m.mail).toEqual([]);
    expect(await stored(owner)).toEqual({ email: old, pending_email: null, old_told_at: null });

    expect(await verify(await send())).toEqual({ status: 200, body: { state: 'waiting' } });
    expect(m.mail.map(x => x.to)).toEqual([owner.email, old]);
    expect(m.mail[1].html).not.toContain(owner.email);
    expect(await stored(owner)).toMatchObject({ email: old, pending_email: owner.email, old_told_at: expect.any(Date) });

    await q(`UPDATE own_number_notice_addresses SET old_told_at = old_told_at - interval '6 days 23 hours' WHERE owner_id = $1`, [owner.id]);
    await syncAllNoticeAddresses();
    expect((await stored(owner)).email).toBe(old);
    await q(`UPDATE own_number_notice_addresses SET old_told_at = old_told_at - interval '2 hours' WHERE owner_id = $1`, [owner.id]);
    await syncAllNoticeAddresses();
    expect(await stored(owner)).toEqual({ email: owner.email, pending_email: null, old_told_at: null });
    expect(m.mail).toHaveLength(2);
  });

  it.each([['provider refuses', { success: false }], ['nothing was really sent', { success: true, dev: true }]])(
    'the 7 days do not start when the old address was not told (%s); the daily run tries again', async (_n, result) => {
      const owner = await confirmed(), old = owner.email;
      await changeEmail(owner, `new-${owner.id}@test.example`);
      const s = await send();
      m.mailResult = () => result;
      expect(await verify(s)).toEqual({ status: 200, body: { state: 'waiting' } });
      expect((await stored(owner)).old_told_at).toBeNull();
      expect(await syncAllNoticeAddresses()).toEqual({ checked: 1, failed: 1, complete: true });
      expect((await stored(owner)).old_told_at).toBeNull();
      m.mailResult = () => ({ success: true, id: 'mail-2' });
      expect(await syncAllNoticeAddresses()).toEqual({ checked: 1, failed: 0, complete: true });
      expect(await stored(owner)).toMatchObject({ email: old, old_told_at: expect.any(Date) });
      const sent = m.mail.length;
      await syncAllNoticeAddresses();
      expect(m.mail).toHaveLength(sent);
    });

  it('when the account email goes back, the waiting change is dropped and a later one starts over', async () => {
    const owner = await confirmed(), old = owner.email, other = `new-${owner.id}@test.example`;
    await changeEmail(owner, other);
    await verify(await send());
    await changeEmail(owner, old);
    await syncAllNoticeAddresses();
    expect(await stored(owner)).toEqual({ email: old, pending_email: null, old_told_at: null });
    await changeEmail(owner, other);
    expect(await (await GET()).json()).toEqual({ state: 'confirm_new', email: other });
  });

  it('reading the state sends nothing', async () => {
    const owner = await confirmed();
    await changeEmail(owner, `new-${owner.id}@test.example`);
    const s = await send();
    m.mailResult = () => ({ success: false });
    await verify(s);
    m.mail = [];
    expect(await (await GET()).json()).toEqual({ state: 'waiting', email: owner.email });
    expect(m.mail).toEqual([]);
  });

  it('the daily run goes past one page and one bad row does not stop the rest', async () => {
    const proof = randomUUID();
    await q(`INSERT INTO own_number_notice_proofs (proof_id, owner_id, method) VALUES ($1, gen_random_uuid(), 'code')`, [proof]);
    await q(`WITH u AS (INSERT INTO auth.users (id, email) SELECT i, i || '@test.example' FROM (SELECT gen_random_uuid() i FROM generate_series(1, 505)) g RETURNING id, email)
      INSERT INTO own_number_notice_addresses (owner_id, email, proof_id) SELECT id, email, $1 FROM u`, [proof]);
    let calls = 0;
    m.onRpc = n => (n === 'own_number_notice_sync' && ++calls === 3 ? { message: 'x' } : null);
    expect(await syncAllNoticeAddresses()).toEqual({ checked: 505, failed: 1, complete: true });
  });

  it('the daily run starts at a random owner, wraps around, and looks at everyone once', async () => {
    const proof = randomUUID();
    await q(`INSERT INTO own_number_notice_proofs (proof_id, owner_id, method) VALUES ($1, gen_random_uuid(), 'code')`, [proof]);
    const ids = ['1', '5', '9', 'd'].map(c => `${c.repeat(8)}${randomUUID().slice(8)}`);
    for (const id of [ids[3], ids[0], ids[2], ids[1]]) {
      await q(`INSERT INTO auth.users (id, email) VALUES ($1, $2)`, [id, `${id}@test.example`]);
      await q('INSERT INTO own_number_notice_addresses (owner_id, email, proof_id) VALUES ($1, $2, $3)', [id, `${id}@test.example`, proof]);
    }
    const order = async (start: string) => {
      const spy = vi.spyOn(globalThis.crypto, 'randomUUID').mockReturnValueOnce(start as ReturnType<typeof randomUUID>);
      const seen: unknown[] = [];
      m.onRpc = (n, args) => { if (n === 'own_number_notice_sync') seen.push(args!.p_owner_id); return null; };
      expect(await syncAllNoticeAddresses()).toEqual({ checked: 4, failed: 0, complete: true });
      spy.mockRestore();
      return seen.map(id => ids.indexOf(id as string));
    };
    expect(await order('77777777-0000-4000-8000-000000000000')).toEqual([2, 3, 0, 1]);
    expect(await order('ffffffff-ffff-4fff-8fff-ffffffffffff')).toEqual([0, 1, 2, 3]);
    expect(await order('00000000-0000-4000-8000-000000000000')).toEqual([0, 1, 2, 3]);
    expect(await order(ids[1])).toEqual([2, 3, 0, 1]); // the starting owner itself is the last, once
  });

  it('expired codes are removed an hour later, and others stay', async () => {
    await makeOwner();
    const gone = await send(), kept = await send();
    await age(gone.challengeId, '2 hours');
    await (m.service as { rpc: (n: string) => Promise<unknown> }).rpc('cleanup_expired_otp_challenges');
    expect(await q('SELECT challenge_id FROM phone_otp_challenges WHERE challenge_id = ANY($1)', [[gone.challengeId, kept.challengeId]])).toEqual([{ challenge_id: kept.challengeId }]);
  });
});
