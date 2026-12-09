/**
 * M564 own-number payer — real PostgreSQL tests (own-number plan r5 section 5, slice S1).
 *
 * Runs against a dedicated database with every migration applied
 * (scripts/ci-bootstrap-test-db.sh), through check_or_authorize_send as service_role, the role
 * the app uses. "Identical to before" is proved by running the M371 function and the live one on
 * the same attempt in the same transaction and comparing the answer and every money row.
 *
 * This suite FAILS, never skips, without a database.
 *
 *   TEST_DATABASE_URL=postgresql://localhost:5432/waaiio_m564_test \
 *     npx vitest run lib/__tests__/own-number-payer-564-db.test.ts
 */
import { exec, execSync } from 'child_process';
import { randomUUID } from 'crypto';
import { readFileSync } from 'fs';
import { describe, it, expect, beforeAll } from 'vitest';

const dbUrl = process.env.TEST_DATABASE_URL || '';
if (!dbUrl) throw new Error('TEST_DATABASE_URL is required for the M564 payer tests');

function psql(sql: string): string {
  return execSync(`psql "${dbUrl}" -tAXq -v ON_ERROR_STOP=1`, { input: sql, encoding: 'utf-8', timeout: 60000, stdio: 'pipe' }).trim();
}
function psqlError(sql: string): string {
  try { psql(sql); return ''; } catch (e: unknown) { return String((e as { stderr?: string }).stderr || e); }
}
const lastLine = (out: string) => out.split('\n').pop()!;
const q = (v: string | number | null | undefined) => (v === null || v === undefined ? 'NULL' : `'${String(v).replace(/'/g, "''")}'`);

const MIGRATION = readFileSync('supabase/migrations/564_message_attempt_payer.sql', 'utf8');
const M371 = readFileSync('supabase/migrations/371_runtime_financial_integration.sql', 'utf8');
const ROLLBACK = readFileSync('docs/ops/564-message-attempt-payer-rollback.sql', 'utf8');
const M598 = readFileSync('supabase/migrations/598_fair_use_replies.sql', 'utf8');
const start = M371.indexOf('CREATE OR REPLACE FUNCTION public.check_or_authorize_send');
const M371_FUNCTION = M371.slice(start, M371.indexOf('$$;', start) + 3);
// The old function under another name, for side-by-side comparison. Test database only.
const OLD_FUNCTION = M371_FUNCTION.replace('public.check_or_authorize_send', 'public.m371_check_or_authorize_send');

const OWNER = '00000000-0000-0000-0000-000000005641';
const ADMIN = '00000000-0000-0000-0000-000000005642';
const SHOP = randomUUID();
const OTHER_SHOP = randomUUID();
const EMPTY_SHOP = randomUUID();
const PHONE_ID = `pnid-${SHOP.slice(0, 8)}`;
const CH = {
  embedded: randomUUID(), shared: randomUUID(), hosted: randomUUID(), nullMethod: randomUUID(), transfer: randomUUID(),
  noKey: randomUUID(), blankKey: randomUUID(), otherShop: randomUUID(), orphan: randomUUID(), noPhoneId: randomUUID(),
  inactive: randomUUID(), emptyShop: randomUUID(),
};

type Row = Record<string, string | number | null>;
function insertSql(row: Row = {}): string {
  const full: Row = { business_id: SHOP, attempt_scope: 'business', recipient_phone: '+2348012345678',
    recipient_country_code: 'NG', message_category: 'utility', phone_number_id: PHONE_ID, channel_id: CH.embedded, ...row };
  return `INSERT INTO message_send_attempts (${Object.keys(full).join(',')}) VALUES (${Object.values(full).map(q).join(',')}) RETURNING id;`;
}
const attempt = (row: Row = {}) => lastLine(psql(`SET ROLE service_role; ${insertSql(row)}`));
const check = (id: string) => JSON.parse(lastLine(psql(`SET ROLE service_role; SELECT public.check_or_authorize_send('${id}');`)));
const state = (id: string) => psql(`SELECT concat_ws('/', coalesce(payer, 'null'), financial_disposition, coalesce(estimated_cost_minor::text, 'null')) FROM message_send_attempts WHERE id='${id}';`);
const balance = (biz: string) => Number(psql(`SELECT COALESCE(SUM(remaining_minor),0) FROM messaging_allowances WHERE business_id='${biz}';`));
const moneyRows = (id: string) => Number(psql(`SELECT (SELECT count(*) FROM messaging_allowance_events WHERE attempt_id='${id}') + (SELECT count(*) FROM message_cost_events WHERE attempt_id='${id}');`));

const PRICING = { NGN: { default_cost_minor: 500, default_spend_cap_minor: 100000000,
  rates: { NG: { marketing: 800, utility: 300, service: 0, '*': 500, sms_cost: 698 } } } };
/** Latest config = the given gate. `gate` undefined leaves the key out. */
const configSql = (gate: unknown, pricing: unknown = PRICING) => `INSERT INTO platform_config_versions (config_snapshot, effective_from, created_by)
  VALUES ('${JSON.stringify({ ...(gate === undefined ? {} : { messaging_financial_gate: gate }), messaging_pricing: pricing })}'::jsonb, clock_timestamp(), '${OWNER}');`;

function channelSql(id: string, over: Row): string {
  const full: Row = { id, country_code: 'NG', channel_type: 'dedicated', business_id: SHOP, provider: 'meta_cloud',
    phone_number: id.replace(/\D/g, '').slice(0, 18) + String((Object.values(CH) as string[]).indexOf(id)), phone_number_id: PHONE_ID, connection_method: 'embedded_signup', meta_access_token: 'enc:own-key', ...over };
  return `INSERT INTO whatsapp_channels (${Object.keys(full).join(',')}) VALUES (${Object.values(full).map(q).join(',')});`;
}

beforeAll(() => {
  psql(`INSERT INTO auth.users (id, email, raw_app_meta_data) VALUES ('${OWNER}', 'owner-564@test.example', '{}') ON CONFLICT (id) DO NOTHING;`);
  for (const [id, slug] of [[SHOP, 'own'], [OTHER_SHOP, 'other'], [EMPTY_SHOP, 'empty']]) {
    psql(`INSERT INTO businesses (id, name, slug, owner_id, country_code, address, city, neighborhood, phone)
      VALUES ('${id}', 'm564', 'm564-${slug}-${id.slice(0, 8)}', '${OWNER}', 'NG', '1 Test', 'T', 'T', '+1');`);
  }
  for (const biz of [SHOP, OTHER_SHOP]) {
    psql(`INSERT INTO messaging_allowances (business_id, type, amount_minor, currency_code, remaining_minor, source_ref)
      VALUES ('${biz}', 'purchased', 1000000, 'NGN', 1000000, 'm564-${biz}');`);
  }
  psql([
    channelSql(CH.embedded, {}),
    channelSql(CH.shared, { channel_type: 'shared', business_id: null, connection_method: 'shared', phone_number_id: 'shared-pnid' }),
    channelSql(CH.hosted, { connection_method: 'waaiio_hosted', meta_access_token: null }),
    channelSql(CH.nullMethod, { connection_method: null }),
    channelSql(CH.transfer, { connection_method: 'transfer' }),
    channelSql(CH.noKey, { meta_access_token: null }),
    channelSql(CH.blankKey, { meta_access_token: '  ' }),
    channelSql(CH.otherShop, { business_id: OTHER_SHOP }),
    channelSql(CH.orphan, { business_id: null }),
    channelSql(CH.noPhoneId, { phone_number_id: null }),
    channelSql(CH.inactive, { is_active: 'false' }),
    channelSql(CH.emptyShop, { business_id: EMPTY_SHOP }),
  ].join('\n'));
  psql(OLD_FUNCTION);
  // Supabase provides auth.jwt(); the disposable database does not (is_admin reads it).
  psql(`CREATE OR REPLACE FUNCTION auth.jwt() RETURNS jsonb LANGUAGE sql STABLE AS $f$
    SELECT NULLIF(current_setting('request.jwt.claims', true), '')::jsonb $f$;`);
  psql(configSql(true));
});

describe('M564: a send on the shop\'s own Meta account is not charged', () => {
  it('embedded_signup + own key + same shop + same phone id: payer merchant, nothing reserved', () => {
    const before = balance(SHOP);
    const id = attempt();
    expect(check(id)).toMatchObject({ enforcement_required: false, reason: 'merchant_account' });
    expect(check(id)).not.toHaveProperty('authorized');
    expect(state(id)).toBe('merchant/pending_authorization/null');
    expect(balance(SHOP)).toBe(before);
    expect(moneyRows(id)).toBe(0);
  });

  it.each(['marketing', 'utility', 'service', 'authentication', null])('category %s is not charged', category => {
    const id = attempt({ message_category: category });
    expect(check(id)).toMatchObject({ enforcement_required: false, reason: 'merchant_account' });
    expect(moneyRows(id)).toBe(0);
  });

  it('works with no messaging credit at all', () => {
    const id = attempt({ business_id: EMPTY_SHOP, channel_id: CH.emptyShop });
    expect(check(id)).toMatchObject({ enforcement_required: false, reason: 'merchant_account' });
  });

  it('a retired (inactive) own row that still holds its key is also on the merchant\'s account', () => {
    expect(check(attempt({ channel_id: CH.inactive }))).toMatchObject({ reason: 'merchant_account' });
  });

  it('a repeated check gives the same answer even after the key is erased, and never charges', () => {
    const id = attempt();
    check(id);
    const before = balance(SHOP);
    const again = psql(`BEGIN; UPDATE whatsapp_channels SET meta_access_token = NULL WHERE id = '${CH.embedded}';
      SELECT public.check_or_authorize_send('${id}')->>'reason'; ROLLBACK;`);
    expect(again).toBe('merchant_account');
    expect(balance(SHOP)).toBe(before);
  });

  it('two checks at once: one payer, no reservation', () => {
    const id = attempt();
    const sql = `SELECT public.check_or_authorize_send('${id}')->>'reason'`;
    const out = execSync(`for i in 1 2 3 4 5 6; do psql "${dbUrl}" -tAXq -c "${sql}" & done; wait`, { encoding: 'utf-8', shell: '/bin/bash' }).trim().split('\n');
    expect(out).toEqual(Array(6).fill('merchant_account'));
    expect(state(id)).toBe('merchant/pending_authorization/null');
    expect(moneyRows(id)).toBe(0);
  });
});

describe('M564: the check locks the attempt row (two sessions)', () => {
  const session = (sql: string) => new Promise<string>((resolve, reject) => {
    const child = exec(`psql "${dbUrl}" -tAXq -v ON_ERROR_STOP=1`, (error, stdout, stderr) => (error ? reject(new Error(stderr)) : resolve(stdout.trim())));
    child.stdin!.end(sql);
  });
  async function until(condition: string) {
    for (let i = 0; i < 100; i++) {
      if (psql(`SELECT count(*) FROM pg_stat_activity WHERE datname = current_database() AND pid <> pg_backend_pid() AND ${condition};`) !== '0') return;
      await new Promise(resolve => setTimeout(resolve, 50));
    }
    throw new Error(`Never reached: ${condition}`);
  }

  it('waits for a change in progress and decides on the committed channel', async () => {
    const id = attempt();
    const writer = session(`BEGIN; UPDATE message_send_attempts SET channel_id = '${CH.hosted}' WHERE id = '${id}'; SELECT pg_sleep(2); COMMIT;`);
    await until(`state = 'active' AND query LIKE '%pg_sleep%'`);
    const checker = session(`SELECT public.check_or_authorize_send('${id}');`);
    await until(`wait_event_type = 'Lock' AND query LIKE '%check_or_authorize_send%'`);
    await writer;
    // Read without the lock, the old own-number channel would make this 'merchant'.
    expect(JSON.parse(await checker)).toMatchObject({ authorized: true, cost_minor: 300 });
    expect(state(id)).toBe('null/reserved/300');
  }, 20000);

  it('a channel change waits for an open check, then is refused', async () => {
    const id = attempt();
    const checker = session(`BEGIN; SELECT public.check_or_authorize_send('${id}')->>'reason'; SELECT pg_sleep(2); COMMIT;`);
    await until(`state = 'active' AND query LIKE '%pg_sleep%'`);
    const writer = session(`SET ROLE service_role; UPDATE message_send_attempts SET channel_id = '${CH.hosted}' WHERE id = '${id}';`).catch(e => String(e));
    await until(`wait_event_type = 'Lock' AND query LIKE '%UPDATE message_send_attempts%'`);
    expect(await checker).toBe('merchant_account');
    expect(await writer).toContain('cannot change once the payer is set');
    expect(state(id)).toBe('merchant/pending_authorization/null');
  }, 20000);
});

describe('M564: delivery never settles a merchant-paid send', () => {
  it('sent, accepted, delivered: webhook settle, buffered drain, expiry and admin resolve charge nothing', () => {
    const id = attempt();
    const wamid = `wamid.${id}`;
    const before = balance(SHOP);
    check(id);
    psql(`SET ROLE service_role;
      UPDATE message_send_attempts SET status='sending', sent_at=now() WHERE id='${id}';
      UPDATE message_send_attempts SET status='accepted', meta_message_id='${wamid}', meta_accepted_at=now() WHERE id='${id}';
      INSERT INTO unmatched_attempt_delivery_statuses (meta_message_id, status) VALUES ('${wamid}', 'delivered');`);
    // What the delivery webhook reads before it settles anything (it settles only 'reserved').
    expect(psql(`SELECT financial_disposition FROM message_send_attempts WHERE meta_message_id='${wamid}';`)).toBe('pending_authorization');
    expect(JSON.parse(lastLine(psql(`SET ROLE service_role; SELECT public.drain_unmatched_attempt_statuses('${id}', '${wamid}');`)))).toMatchObject({ drained: 1 });
    for (const outcome of ['charged', 'released']) {
      expect(JSON.parse(lastLine(psql(`SET ROLE service_role; SELECT public.settle_message_cost('${id}', '${outcome}');`)))).toMatchObject({ settled: false });
    }
    expect(JSON.parse(lastLine(psql(`SET ROLE service_role; SELECT public.safe_release_expired_reservation('${id}');`)))).toMatchObject({ released: false });
    expect(state(id)).toBe('merchant/pending_authorization/null');
    expect(balance(SHOP)).toBe(before);
    expect(moneyRows(id)).toBe(0);
  });

  it('a direct authorize_message_send cannot reserve a merchant-paid attempt', () => {
    const id = attempt();
    check(id);
    const before = balance(SHOP);
    expect(psqlError(`SET ROLE service_role; SELECT public.authorize_message_send('${id}');`)).toContain('message_send_attempts_payer_check');
    expect(balance(SHOP)).toBe(before);
    expect(moneyRows(id)).toBe(0);
  });

  it('an admin reconciliation "charge" cannot charge it', () => {
    const id = attempt();
    check(id);
    psql(`UPDATE message_send_attempts SET needs_reconciliation = true WHERE id='${id}';
      INSERT INTO auth.users (id, email, raw_app_meta_data) VALUES ('${ADMIN}', 'admin-564@test.example', '{"role":"admin"}') ON CONFLICT (id) DO NOTHING;`);
    const before = balance(SHOP);
    const result = psql(`SELECT set_config('request.jwt.claims', '{"sub":"${ADMIN}","aal":"aal2"}', false);
      SET ROLE authenticated; SELECT public.resolve_message_cost_reconciliation('${id}', 'charge', 'test', 'm564-${id}');`);
    expect(JSON.parse(lastLine(result))).toEqual({ resolved: false, reason: 'no_reserve_event' });
    expect(state(id)).toBe('merchant/pending_authorization/null');
    expect(balance(SHOP)).toBe(before);
    expect(moneyRows(id)).toBe(0);
  });
});

describe('M564: everything else is charged as today', () => {
  it.each([
    ['waaiio_hosted own row', { channel_id: CH.hosted }],
    ['null method', { channel_id: CH.nullMethod }],
    ['transfer method', { channel_id: CH.transfer }],
    ['embedded without a key', { channel_id: CH.noKey }],
    ['embedded with a blank key', { channel_id: CH.blankKey }],
    ['embedded, attempt without phone id', { phone_number_id: null }],
    ['shared number', { channel_id: CH.shared, phone_number_id: 'shared-pnid' }],
    ['shared number, phone id from an old cached copy', { channel_id: CH.shared, phone_number_id: 'stale' }],
    ['no channel id (old app, chat-timeout)', { channel_id: null }],
    ['no channel and no phone id (old app)', { channel_id: null, phone_number_id: null }],
    ['channel id that no longer exists', { channel_id: randomUUID() }],
  ] as Array<[string, Row]>)('%s: utility 300 charged on delivery', (_name, row) => {
    const before = balance(SHOP);
    const id = attempt(row);
    expect(check(id)).toMatchObject({ authorized: true, cost_minor: 300 });
    expect(state(id)).toBe('null/reserved/300');
    psql(`SELECT public.settle_message_cost('${id}', 'charged');`);
    expect(state(id)).toBe('null/charged/300');
    expect(balance(SHOP)).toBe(before - 300);
  });

  it('SMS is charged even if it carries the own channel', () => {
    const before = balance(SHOP);
    expect(check(attempt({ message_category: 'sms' }))).toMatchObject({ authorized: true, cost_minor: 838 });
    expect(balance(SHOP)).toBe(before - 838);
  });

  it('SMS with another shop\'s dedicated channel is not touched by the mismatch rule', () => {
    expect(check(attempt({ message_category: 'sms', channel_id: CH.otherShop }))).toMatchObject({ authorized: true, cost_minor: 838 });
  });

  it('a merchant alert for a shop with its own number goes out on shared and is charged', () => {
    const before = balance(SHOP);
    const id = attempt({ channel_id: CH.shared, phone_number_id: 'shared-pnid', template_name: 'merchant_notification' });
    expect(check(id)).toMatchObject({ authorized: true, cost_minor: 300 });
    expect(balance(SHOP)).toBe(before - 300);
  });

  it('a reservation made before the shop connects settles as today, and a repeat check stays "already_reserved"', () => {
    const before = balance(SHOP);
    const id = attempt({ channel_id: CH.hosted });
    check(id);
    psql(`UPDATE message_send_attempts SET channel_id = '${CH.embedded}' WHERE id = '${id}';`);
    expect(check(id)).toMatchObject({ authorized: true, reason: 'already_reserved', idempotent: true });
    psql(`SELECT public.settle_message_cost('${id}', 'charged');`);
    expect(check(id)).toMatchObject({ authorized: false, reason: 'attempt_terminally_settled' });
    expect(state(id)).toBe('null/charged/300');
    expect(balance(SHOP)).toBe(before - 300);
  });
});

describe('M564: mismatch is denied, dedicated rows only', () => {
  it.each([
    ['another shop\'s own number', { channel_id: CH.otherShop }],
    ['dedicated row with no shop', { channel_id: CH.orphan }],
    ['own row, wrong phone id', { phone_number_id: 'someone-else' }],
    ['waaiio_hosted row, wrong phone id', { channel_id: CH.hosted, phone_number_id: 'someone-else' }],
    ['own row that has no phone id', { channel_id: CH.noPhoneId }],
  ] as Array<[string, Row]>)('%s', (_name, row) => {
    const before = balance(SHOP);
    const id = attempt(row);
    expect(check(id)).toMatchObject({ authorized: false, reason: 'channel_mismatch' });
    expect(state(id)).toBe('null/pending_authorization/null');
    expect(balance(SHOP)).toBe(before);
    expect(moneyRows(id)).toBe(0);
  });
});

describe('M564: payer cannot be chosen or changed by the app', () => {
  it('a preset payer is dropped at insert', () => {
    const id = attempt({ payer: 'merchant', channel_id: CH.hosted });
    expect(state(id)).toBe('null/pending_authorization/null');
    expect(check(id)).toMatchObject({ authorized: true, cost_minor: 300 });
  });

  it('service_role cannot set it', () => {
    const id = attempt({ channel_id: CH.hosted });
    expect(psqlError(`SET ROLE service_role; UPDATE message_send_attempts SET payer='merchant' WHERE id='${id}';`)).toContain('set by the billing check only');
    expect(state(id)).toBe('null/pending_authorization/null');
  });

  it.each([
    ["payer = NULL"], ["payer = 'waaiio'"], ["channel_id = gen_random_uuid()"], ["channel_id = NULL"], ["phone_number_id = 'x'"],
  ])('once set, nobody can change it: %s', change => {
    const id = attempt();
    check(id);
    for (const role of ['SET ROLE service_role;', '']) {
      expect(psqlError(`${role} UPDATE message_send_attempts SET ${change} WHERE id='${id}';`)).toContain('cannot change once the payer is set');
    }
    expect(state(id)).toBe('merchant/pending_authorization/null');
  });

  it('normal lifecycle updates still work on a merchant-paid row', () => {
    const id = attempt();
    check(id);
    psql(`SET ROLE service_role;
      UPDATE message_send_attempts SET recipient_country_code='NG', message_category='utility' WHERE id='${id}';
      UPDATE message_send_attempts SET status='sending', sent_at=now() WHERE id='${id}';
      UPDATE message_send_attempts SET status='ambiguous', needs_reconciliation=true WHERE id='${id}';`);
    expect(psql(`SELECT status FROM message_send_attempts WHERE id='${id}';`)).toBe('ambiguous');
  });

  it('only NULL or merchant are valid, and anon/authenticated cannot write it', () => {
    const id = attempt({ channel_id: CH.hosted });
    expect(psqlError(`UPDATE message_send_attempts SET payer='waaiio' WHERE id='${id}';`)).toContain('message_send_attempts_payer_check');
    for (const role of ['anon', 'authenticated']) {
      expect(psqlError(`SET ROLE ${role}; UPDATE message_send_attempts SET payer='merchant' WHERE id='${id}';`)).toContain('permission denied');
    }
  });
});

describe('M564: identical to M371 for every other attempt', () => {
  const rows: Array<[string, Row]> = [
    ['no channel, no phone', { channel_id: null, phone_number_id: null }],
    ['phone id only', { channel_id: null }],
    ['shared', { channel_id: CH.shared, phone_number_id: 'shared-pnid' }],
    ['shared, stale phone', { channel_id: CH.shared, phone_number_id: 'stale' }],
    ['shared, no phone', { channel_id: CH.shared, phone_number_id: null }],
    ['hosted', { channel_id: CH.hosted }],
    ['null method', { channel_id: CH.nullMethod }],
    ['transfer', { channel_id: CH.transfer }],
    ['no key', { channel_id: CH.noKey }],
    ['blank key', { channel_id: CH.blankKey }],
    ['embedded, no phone', { phone_number_id: null }],
    ['unknown channel', { channel_id: randomUUID() }],
    ['sms', { message_category: 'sms' }],
    ['sms 3 pages', { message_category: 'sms', units: 3 }],
    ['sms to another country', { message_category: 'sms', recipient_country_code: 'GH' }],
    ['platform scope on a shared number', { attempt_scope: 'platform', business_id: null, channel_id: CH.shared, phone_number_id: 'shared-pnid' }],
    ['platform scope on an own number', { attempt_scope: 'platform', business_id: null }],
    ['platform scope with a shop on an own number', { attempt_scope: 'platform' }],
    ['marketing', { channel_id: null, message_category: 'marketing' }],
    ['service (free)', { channel_id: CH.shared, phone_number_id: 'shared-pnid', message_category: 'service' }],
    ['no category', { channel_id: null, message_category: null }],
    ['no country', { channel_id: null, recipient_country_code: null }],
    ['pinned price that matches', { channel_id: CH.shared, phone_number_id: 'shared-pnid', estimated_cost_minor: 300, currency_code: 'NGN' }],
    ['pinned price that differs', { channel_id: CH.shared, phone_number_id: 'shared-pnid', estimated_cost_minor: 1, currency_code: 'NGN' }],
    ['no credit', { business_id: EMPTY_SHOP, channel_id: CH.shared, phone_number_id: 'shared-pnid' }],
    ['units 2 on WhatsApp', { channel_id: null, units: 2 }],
  ];
  const gates: Array<[string, string]> = [
    ['gate on', configSql(true)],
    ['gate off', configSql(false)],
    ['gate key absent', configSql(undefined)],
    ['gate malformed', configSql('yes')],
    ['gate on, no pricing', configSql(true, null)],
    ['no config version', `SET LOCAL session_replication_role = replica; UPDATE platform_config_versions SET effective_from = effective_from + interval '100 years'; SET LOCAL session_replication_role = origin;`],
  ];
  // Everything a check can write, for one attempt; generated ids and clock values left out.
  const snapshot = `SELECT jsonb_build_object(
    'attempt', (SELECT to_jsonb(a) - 'reserved_at' - 'reservation_expires_at' FROM message_send_attempts a WHERE id = :'aid'),
    'events', (SELECT jsonb_agg(to_jsonb(e) - 'id' - 'created_at' ORDER BY e.amount_minor) FROM messaging_allowance_events e WHERE attempt_id = :'aid'),
    'costs', (SELECT jsonb_agg(to_jsonb(c) - 'id' - 'created_at' ORDER BY c.event_type) FROM message_cost_events c WHERE attempt_id = :'aid'),
    'remaining', (SELECT jsonb_agg(remaining_minor ORDER BY id) FROM messaging_allowances WHERE business_id IN ('${SHOP}', '${EMPTY_SHOP}')))`;
  const withoutFairUseStamp = (out: string) => out
    // M602 adds a warning hint to the result (no money); proved in fair-use-warnings-602-db.
    .replace(/"warn_due": (true|false), /g, '')
    .replace(/"fair_use_soft": (true|false), /g, '')
    .replace(/"reply_allowance": "[a-z_]+", "config_version_id"/g, '"config_version_id"')
    .replace(/"price_class": "included"/g, '"price_class": null')
    .replace(/"reply_trial": (true|false)/g, '"reply_trial": null')
    .replace(/"reply_allowance": "[a-z_]+"/g, '"reply_allowance": null');
  const strip = (line: string) => line.replace(/"(decision_time|reservation_expires_at)": "[^"]*"/g, '"$1": "-"');

  function compare(row: Row, setup: string): { before: string; after: string } {
    const run = (fn: string) => `SAVEPOINT s; SELECT public.${fn}(:'aid'); ${snapshot}; ROLLBACK TO s;`;
    const out = psql(`BEGIN; ${setup}\n${insertSql(row).replace(';', ' \\gset\n\\set aid :id')}\n\\echo ==
      ${run('m371_check_or_authorize_send')}\n\\echo ==\n${run('check_or_authorize_send')}\nROLLBACK;`);
    const [, before, after] = out.split('==\n');
    return { before: strip(before.trim()), after: strip(after.trim()) };
  }

  for (const [gateName, setup] of gates) {
    it(`${gateName}: ${rows.length} kinds of attempt`, () => {
      for (const [name, row] of rows) {
        const { before, after } = compare(row, setup);
        expect(before, name).toContain('{');
        if (row.message_category === 'service') {
          // M598 (fair-use replies) later stamps a service reply on a Waaiio-paid number that authorize accepts.
          // The money is unchanged; only the stamp differs. The stamp itself is proved in fair-use-replies-598-db.
          if (gateName === 'gate on') expect(after, name).toContain('"reply_allowance": "included"');
          expect(withoutFairUseStamp(after), name).toBe(before);
        } else {
          expect(after, name).toBe(before);
        }
      }
    });
  }

  it.each(gates.filter(([name]) => !name.startsWith('gate on')))('%s: an own-number attempt is also unchanged, payer stays NULL', (_name, setup) => {
    const { before, after } = compare({}, setup);
    expect(after).toBe(before);
    expect(after).toContain('"payer": null');
  });

  it('the comparison is real: gate on, an own-number attempt differs from M371', () => {
    const { before, after } = compare({}, configSql(true));
    expect(before).toContain('"authorized": true');
    expect(after).toContain('merchant_account');
  });

  it('an attempt id that does not exist', () => {
    const id = randomUUID();
    const oldResult = JSON.parse(psql(`SELECT public.m371_check_or_authorize_send('${id}');`));
    expect(check(id)).toMatchObject({ authorized: false, reason: oldResult.reason });
  });

  it('the live body is the M371 body plus only the marked block and two variables', () => {
    const src = psql(`SELECT prosrc FROM pg_proc WHERE oid = 'public.check_or_authorize_send(uuid)'::regprocedure;`);
    const old = psql(`SELECT prosrc FROM pg_proc WHERE oid = 'public.m371_check_or_authorize_send(uuid)'::regprocedure;`);
    // M598 (fair-use replies) later adds its own marked block after this one; it is proved in fair-use-replies-598-db.
    const withoutLater = src.replace(/ {2}-- M598 begin[\s\S]*-- M598 end\n\n/, '');
    expect(withoutLater.replace(/ {2}-- M564 begin[\s\S]*-- M564 end\n\n/, '').replace('  v_attempt RECORD;\n  v_channel RECORD;\n', '')).toBe(old);
  });
});

describe('M564: catalog, re-run and rollback', () => {
  it('function attributes and grants (DB-002)', () => {
    expect(psql(`SELECT prosecdef, proconfig::text, proacl::text FROM pg_proc WHERE oid='public.check_or_authorize_send(uuid)'::regprocedure;`))
      .toBe('t|{"search_path=\\"\\""}|{postgres=X/postgres,service_role=X/postgres}');
    expect(psql(`SELECT prosecdef, proconfig::text, proacl::text FROM pg_proc WHERE oid='private.message_attempt_payer_guard()'::regprocedure;`))
      .toBe('f|{"search_path=\\"\\""}|{postgres=X/postgres}');
    for (const role of ['anon', 'authenticated']) {
      expect(psqlError(`SET ROLE ${role}; SELECT public.check_or_authorize_send(gen_random_uuid());`)).toContain('permission denied');
    }
    expect(psql(`SELECT relrowsecurity FROM pg_class WHERE oid='public.message_send_attempts'::regclass;`)).toBe('t');
  });

  it('running the migration again changes nothing', () => {
    const id = attempt();
    check(id);
    const digest = `SELECT md5(string_agg(pg_get_functiondef(oid), '' ORDER BY oid)) FROM pg_proc WHERE proname IN ('check_or_authorize_send', 'message_attempt_payer_guard');`;
    const before = psql(digest);
    psql(MIGRATION);
    // M598 replaces check_or_authorize_send after M564; re-running the chain from M564 on changes nothing.
    psql(M598);
    expect(psql(digest)).toBe(before);
    expect(state(id)).toBe('merchant/pending_authorization/null');
  });

  it('the rollback file restores the M371 body and drops the triggers; a merchant-paid row still cannot be charged', () => {
    const id = attempt();
    check(id);
    const body = ROLLBACK.replace(/^BEGIN;$/m, '').replace(/^COMMIT;$/m, '');
    const out = psql(`BEGIN; ${body}
      SELECT (SELECT prosrc FROM pg_proc WHERE oid='public.check_or_authorize_send(uuid)'::regprocedure)
           = (SELECT prosrc FROM pg_proc WHERE oid='public.m371_check_or_authorize_send(uuid)'::regprocedure),
        (SELECT proacl::text FROM pg_proc WHERE oid='public.check_or_authorize_send(uuid)'::regprocedure),
        (SELECT count(*) FROM pg_trigger WHERE tgname LIKE 'trg_message_attempt_payer%');
      ROLLBACK;`);
    expect(out).toBe('t|{postgres=X/postgres,service_role=X/postgres}|0');
    expect(psqlError(`BEGIN; ${body} SELECT public.check_or_authorize_send('${id}'); ROLLBACK;`)).toContain('message_send_attempts_payer_check');
  });
});
