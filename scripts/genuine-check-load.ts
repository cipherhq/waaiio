/**
 * Waaiio Verify — genuine-check reply load test (issue #1383, S13 / ledger B1, B3, B5, B6).
 *
 * ── WHAT IT MEASURES ─────────────────────────────────────────────────────────
 * The server-side genuine-check reply path, end to end in one process, per check:
 *   1. `classifyVerifyInbound` — the real inbound classifier (lib/genuine/bot-routing.ts)
 *   2. `prepareVerifyCheck`    — the real code normalization and HMAC digests (lib/genuine/check.ts, crypto.ts)
 *   3. `svc_genuine_check_v2_649` — the real authoritative check RPC, through the real
 *      M649 rollout gate, against a real PostgreSQL 17 database with the full migration set
 *   4. `renderVerifyBotReply`  — the real reply composition (lib/genuine/bot-replies.ts)
 * Reported latency is the wall-clock time of 1–4 for one inbound message, so the
 * Q16 A target ("95 of every 100 replies within 5 seconds") can be judged against the
 * part of the reply Waaiio controls. Load is applied open-loop: each check is scheduled
 * at a fixed arrival time, so queueing behind a busy pool shows up inside the latency,
 * which is what a real arrival burst does.
 *
 * ── WHAT IT DOES NOT MEASURE ─────────────────────────────────────────────────
 *   • Meta's WhatsApp Cloud API send leg, its queueing, and the customer's own network.
 *     Q16 A is a user-visible target; this test bounds only Waaiio's share of it.
 *   • Next.js HTTP routing, webhook signature verification, the bot session read/write,
 *     channel resolution, and the billing/fair-use write that run around step 3 in
 *     `app/api/webhook/meta-cloud/route.ts`. They are not exercised here.
 *   • Serverless cold starts, Supabase connection-pool (Supavisor) behaviour, PostgREST
 *     overhead, and cross-region network latency between the function and the database.
 *     A local socket is faster than production; treat these numbers as a floor for the
 *     database and composition cost, not as a prediction of production latency.
 *   • Real code ciphertext. Seeded rows carry a fixture `encrypted_code` string, as the
 *     existing M641/M642 PostgreSQL suites do: the check path never decrypts a code
 *     (only export does), and `genuine_insert_chunk_641` does not require a real one.
 *   • Upload/export/background-worker throughput (S13's file side). Codes are seeded
 *     through the real `genuine_*_641` batch authority, but the CSV, Storage and cron
 *     legs are out of scope here.
 *
 * ── HOW TO POINT IT AT A DISPOSABLE DATABASE ─────────────────────────────────
 * It refuses anything that is not a local database whose name marks it as disposable
 * (`localhost`/`127.0.0.1`, and a database name containing `load` or `test`). It never
 * touches staging or production and makes no provider calls.
 *
 *   # 1. a throwaway PostgreSQL 17 cluster on a free port
 *   export LC_ALL=C
 *   PG=/usr/local/opt/postgresql@17/bin   # or your PG17 bin directory
 *   D=$(mktemp -d)/pg17
 *   $PG/initdb -D "$D" -U postgres -A trust --no-sync
 *   $PG/pg_ctl -D "$D" -o "-p 55461 -c fsync=off -c synchronous_commit=off -c max_connections=200" -l "$D/log" start
 *   $PG/createdb -h 127.0.0.1 -p 55461 -U postgres waaiio_genuine_load_test
 *
 *   # 2. the full migration set (the canonical bootstrap)
 *   PATH=$PG:$PATH scripts/ci-bootstrap-test-db.sh \
 *     postgresql://postgres@127.0.0.1:55461/waaiio_genuine_load_test
 *
 *   # 3. the run
 *   npx tsx scripts/genuine-check-load.ts \
 *     --database-url=postgresql://postgres@127.0.0.1:55461/waaiio_genuine_load_test \
 *     --scenario=all --json=genuine-check-load.json
 *
 * Use a fresh database for each run, or pass --reset to clear earlier load fixtures first:
 * the batch authority hands out leases platform-wide and oldest-first, so a batch left
 * behind by an aborted run blocks seeding until its lease lapses.
 *
 *   # 4. drop the cluster afterwards
 *   $PG/pg_ctl -D "$D" stop && rm -rf "$D"
 *
 * The HMAC/encryption keys are throwaway values generated per run when the environment
 * does not set them: nothing real is hashed, and only internal consistency matters.
 *
 * ── SEEDING ──────────────────────────────────────────────────────────────────
 * `--codes` is the brand's code count. The first `--authority-batch` of them (5,000,000 by
 * default, Q11 A's maximum single upload) go in through the real M641 batch authority in
 * 1,000-row chunks, across as many two-minute leases as it takes, exactly as the production
 * worker resumes. Any beyond that are inserted directly with the same derived codes and the
 * same HMAC, because the check reads the item-code table and its unique index, not the path
 * the rows arrived by. Which part of a run's codes came by which path is in the JSON report.
 *
 * ── SCENARIOS ────────────────────────────────────────────────────────────────
 * Pass `--scenario=<name>[,<name>…]`, or `--scenario=all`. New scenarios are added to
 * the SCENARIOS table at the bottom of this file; nothing about the harness, the seed
 * or the reporting is specific to one run. The #1385 enterprise addendum's ES25 needs
 * the `brand-peak` reply measurement repeated three ways (before its migrations, after
 * them with the feed off, after them with the feed on plus one dead and one slow
 * endpoint); those scenarios belong to that PR and are deliberately not defined here.
 *
 * Exit status is non-zero when any selected scenario misses a target.
 */
import pg from 'pg';
import { randomUUID, randomBytes } from 'node:crypto';
import { writeFileSync } from 'node:fs';
import { cpus, loadavg } from 'node:os';

// Throwaway cryptography before anything imports lib/genuine/crypto.
function throwawayKeys(): void {
  process.env.TOKEN_ENCRYPTION_KEY ||= randomBytes(32).toString('hex');
  process.env.GENUINE_CODE_HMAC_KEY ||= 'load-item-' + randomBytes(24).toString('hex');
  process.env.GENUINE_PHONE_HMAC_KEY ||= 'load-phone-' + randomBytes(24).toString('hex');
  process.env.PROMO_HMAC_KEY ||= 'load-promo-' + randomBytes(24).toString('hex');
}
throwawayKeys();

// The Verify modules read their keys lazily, per hash, so importing them here is safe.
import { classifyVerifyInbound } from '@/lib/genuine/bot-routing';
import { prepareVerifyCheck, type VerifyCheckResult } from '@/lib/genuine/check';
import { renderVerifyBotReply } from '@/lib/genuine/bot-replies';
import { hashGenuineCode, hashGenuinePhone } from '@/lib/genuine/crypto';
import { hashPromoCode } from '@/lib/promotions/crypto';
import type { BotSession } from '@/lib/bot/bot-types';

// ── Arguments ────────────────────────────────────────────────────────────────
const args = new Map<string, string>();
for (const raw of process.argv.slice(2)) {
  const match = /^--([a-z0-9-]+)(?:=([\s\S]*))?$/.exec(raw);
  if (!match) throw new Error(`Unrecognized argument: ${raw}`);
  args.set(match[1], match[2] ?? 'true');
}
const num = (name: string, fallback: number): number => {
  const value = args.get(name);
  if (value === undefined) return fallback;
  const parsed = Number(value);
  if (!Number.isFinite(parsed) || parsed <= 0) throw new Error(`--${name} must be a positive number`);
  return parsed;
};

const DATABASE_URL = args.get('database-url') ?? process.env.GENUINE_LOAD_TEST_DATABASE_URL ?? '';
const SCENARIO_ARG = args.get('scenario') ?? 'brand-peak';
/** Codes per brand. The first 5,000,000 go in through the real batch authority; any
 * beyond that (Q11 A's 50-million brand total) are bulk-seeded — see bulkSeedCodes. */
const CODES_PER_BRAND = Math.floor(num('codes', 250_000));
const DURATION_S = num('duration', 60);
const BRAND_RATE = num('brand-rate', 1_000);          // #1383 Q16 A peak, one brand, checks a minute
const PLATFORM_RATE = num('platform-rate', 5_000);    // #1383 Q16 A peak across the platform
const PLATFORM_BRANDS = Math.floor(num('platform-brands', 5));
const CONCURRENCY = Math.floor(num('concurrency', 32));
const P95_TARGET_MS = num('p95-ms', 5_000);           // #1383 Q16 A: 95% of replies within 5 s
const JSON_PATH = args.get('json') ?? '';
const FLAG_THRESHOLD = Math.floor(num('flag-threshold', 3));
/** The hard limit on one batch: M627 genuine_upload_batches_total and lib/genuine/limits.ts. */
const MAX_BATCH_ROWS = 5_000_000;
/** How many of a brand's codes go in through the real 1,000-row batch authority. The rest
 * are bulk-seeded (see bulkSeedCodes). The default is #1383 Q11 A's maximum single upload
 * (lib/genuine/limits.ts MAX_BATCH_ROWS), which takes roughly 25 minutes on an idle machine;
 * lower it when the brand total, not the upload, is what the run needs to reach. */
const MAX_AUTHORITY_BATCH = Math.floor(num('authority-batch', 5_000_000));
const NOT_FOUND_CEILING = 2_000;                      // #1383 Q18 A default, M628
const PHONE_HOUR_LIMIT = 100;                         // #1383 Q18 A, M628 c_phone_limit
const PHONE_NOT_FOUND_LIMIT = 20;                     // #1383 Q18 A, M628

if (!DATABASE_URL) {
  throw new Error('A database URL is required: --database-url=… or GENUINE_LOAD_TEST_DATABASE_URL.');
}
{
  const url = new URL(DATABASE_URL);
  const database = url.pathname.replace(/^\//, '');
  if (!['localhost', '127.0.0.1', '::1'].includes(url.hostname) || !/(load|test)/.test(database)) {
    throw new Error(
      'Refusing to run: this test writes millions of rows and must only ever reach a local disposable ' +
      'database whose name contains "load" or "test". Never staging, never production.',
    );
  }
}

// ── Latency recording ────────────────────────────────────────────────────────
class Samples {
  private readonly values: number[] = [];
  readonly kinds = new Map<string, number>();
  errors = 0;
  add(ms: number, kind: string): void {
    this.values.push(ms);
    this.kinds.set(kind, (this.kinds.get(kind) ?? 0) + 1);
  }
  get count(): number { return this.values.length; }
  quantile(q: number): number {
    if (!this.values.length) return 0;
    const sorted = [...this.values].sort((a, b) => a - b);
    const index = Math.min(sorted.length - 1, Math.max(0, Math.ceil(q * sorted.length) - 1));
    return sorted[index];
  }
  // Reduce, not Math.max(...values): a long run holds more samples than the stack takes.
  get max(): number { return this.values.reduce((a, b) => (b > a ? b : a), 0); }
  get mean(): number { return this.values.length ? this.values.reduce((a, b) => a + b, 0) / this.values.length : 0; }
  summary(): Record<string, number> {
    return {
      checks: this.count, errors: this.errors,
      mean_ms: round(this.mean), p50_ms: round(this.quantile(0.5)), p95_ms: round(this.quantile(0.95)),
      p99_ms: round(this.quantile(0.99)), max_ms: round(this.max),
    };
  }
}
const round = (value: number): number => Math.round(value * 1000) / 1000;

// ── Database ─────────────────────────────────────────────────────────────────
const pool = new pg.Pool({ connectionString: DATABASE_URL, max: Math.max(CONCURRENCY + 4, 12) });
const seedPool = new pg.Pool({ connectionString: DATABASE_URL, max: 4 });

type Row = Record<string, unknown>;
async function q<T = Row>(sql: string, params: unknown[] = [], on: pg.Pool = seedPool): Promise<T[]> {
  return (await on.query(sql, params)).rows as T[];
}
async function one<T>(sql: string, params: unknown[] = [], on: pg.Pool = seedPool): Promise<T> {
  return Object.values((await q<Row>(sql, params, on))[0])[0] as T;
}
/** One committed transaction as service_role, the role the webhook's service client uses. */
async function svc<T = Row>(sql: string, params: unknown[] = [], on: pg.Pool = pool): Promise<T[]> {
  const client = await on.connect();
  try {
    await client.query('BEGIN');
    await client.query('SET LOCAL ROLE service_role');
    const result = await client.query(sql, params);
    await client.query('COMMIT');
    return result.rows as T[];
  } catch (error) {
    await client.query('ROLLBACK').catch(() => undefined);
    throw error;
  } finally {
    client.release();
  }
}

// ── Deterministic fixtures ───────────────────────────────────────────────────
/** Codes are derived from (brand, row) so the driver can rebuild any code without
 * holding millions of strings, and so the bulk seeder can rebuild the same code in SQL:
 * 16 chars, A–Z/0–9, always a digit (M641 import rule). */
function codeFor(brand: number, row: number): string {
  return 'LT' + String(brand).padStart(2, '0') + String(row).padStart(12, '0');
}
const CODE_SQL = `'LT' || lpad($BRAND::text, 2, '0') || lpad(g::text, 12, '0')`;
const phoneFor = (index: number): string => '+234' + String(8_000_000_000 + index);
/** Spreads checks across the whole code space, so the real index depth is exercised
 * rather than a hot leaf page. 7919 is prime, so it visits every row before repeating. */
const spreadRow = (sequence: number, codes: number): number => ((sequence * 7919) % codes) + 1;
const messageId = (): string => 'wamid.' + randomUUID();
const menuSession = (businessId: string): BotSession => ({
  id: randomUUID(), business_id: businessId, current_step: 'greeting', session_data: {},
} as unknown as BotSession);

interface Brand {
  index: number;
  businessId: string;
  ownerId: string;
  lineId: string;
  name: string;
  timezone: string;
  codes: number;
}

async function seedAdmin(): Promise<string> {
  const id = randomUUID();
  await q(`INSERT INTO auth.users (id, email, raw_app_meta_data) VALUES ($1, $2, '{"role":"admin"}'::jsonb)`,
    [id, `load-admin-${id}@verify.load`]);
  return id;
}

async function seedBrand(index: number, codes: number, options: { threshold?: number } = {}): Promise<Brand> {
  const ownerId = randomUUID();
  await q('INSERT INTO auth.users (id, email) VALUES ($1, $2)', [ownerId, `load-owner-${ownerId}@verify.load`]);
  const businessId = randomUUID();
  const name = `Load Brand ${index}`;
  await q(
    `INSERT INTO public.businesses (id, name, slug, owner_id, country_code, address, city, phone, status,
       subscription_tier, timezone, bot_code)
     VALUES ($1, $2, $3, $4, 'NG', '1 Load Road', 'Yaba', '+2348011111111', 'active', 'growth', 'Africa/Lagos', $5)`,
    [businessId, name, `load-${businessId}`, ownerId, 'L' + businessId.replace(/-/g, '').slice(0, 18).toUpperCase()],
  );
  const grant = await one<Row>(`SELECT public.admin_grant_capability($1,'genuine_check',$2,'load test contract')`,
    [businessId, ownerId]);
  if (!(grant as { success?: boolean }).success) throw new Error('Capability grant refused: ' + JSON.stringify(grant));
  const lineId = await one<string>(
    `SELECT private.genuine_create_line_641($1,$2,'Load Lager 60cl','B-0042',NULL,NULL,DATE '2027-06-30','day',NULL,'hidden',$3,false)`,
    [businessId, ownerId, options.threshold ?? FLAG_THRESHOLD],
  );
  const brand: Brand = { index, businessId, ownerId, lineId, name, timezone: 'Africa/Lagos', codes };
  await seedCodes(brand, Math.min(codes, MAX_AUTHORITY_BATCH));
  if (codes > MAX_AUTHORITY_BATCH) await bulkSeedCodes(brand, MAX_AUTHORITY_BATCH, codes - MAX_AUTHORITY_BATCH);
  return brand;
}

/** A batch lease lasts two minutes and is not renewable: the production worker stops
 * five seconds short of it and a later cron tick re-claims the batch from its saved
 * cursor. Seeding millions of codes does the same, so this exercises the real resume
 * path instead of inventing a long-lived lease. */
interface Lease { token: string; until: number }
async function claimBatch(batchId: string): Promise<Lease> {
  for (let attempt = 0; attempt < 120; attempt += 1) {
    const job = await one<Row>('SELECT private.genuine_claim_batch_641()');
    const claimed = job as { batch_id?: string; lease_token?: string; lease_until?: string } | null;
    if (claimed?.batch_id === batchId && claimed.lease_token && claimed.lease_until) {
      return { token: claimed.lease_token, until: Date.parse(claimed.lease_until) };
    }
    await new Promise((resolve) => setTimeout(resolve, 2_000));
  }
  throw new Error('Batch lease not claimed: another batch job is being leased on this database. '
    + 'Use a fresh disposable database, or pass --reset to clear earlier load fixtures.');
}
/** Waits for the current lease to lapse, then takes a fresh one, as a later cron tick would. */
async function renewLease(batchId: string, lease: Lease): Promise<Lease> {
  const wait = lease.until + 500 - Date.now();
  if (wait > 0) await new Promise((resolve) => setTimeout(resolve, wait));
  return claimBatch(batchId);
}
const leaseExhausted = (lease: Lease): boolean => Date.now() > lease.until - 5_000;

/** Codes go in through the real M641 batch authority, in the 1,000-row chunks the
 * production worker uses, and the batch is completed so its codes become checkable (F3). */
async function seedCodes(brand: Brand, total: number): Promise<void> {
  const started = Date.now();
  const admitted = await one<Row>(
    `SELECT private.genuine_admit_batch_641($1,$2,$3,$4,'generated',$5)`,
    [brand.businessId, brand.lineId, brand.ownerId, randomUUID(), total],
  );
  const batchId = (admitted as { batch_id?: string }).batch_id;
  if (!batchId) throw new Error('Batch admission refused: ' + JSON.stringify(admitted));
  let lease = await claimBatch(batchId);

  const CHUNK = 1_000; // M641 genuine_insert_chunk_641 refuses more than 1,000 rows
  let cursor = 0;
  while (cursor < total) {
    if (leaseExhausted(lease)) {
      lease = await renewLease(batchId, lease);
      cursor = await one<number>('SELECT insertion_cursor FROM public.genuine_batch_jobs WHERE batch_id=$1', [batchId]);
    }
    const size = Math.min(CHUNK, total - cursor);
    const rows = Array.from({ length: size }, (_, offset) => {
      const row = cursor + offset + 1;
      const code = codeFor(brand.index, row);
      return {
        row_number: row,
        item_hash: hashGenuineCode(code),
        promo_hash: hashPromoCode(code),
        encrypted_code: 'load-fixture-ciphertext',
        display_suffix: code.slice(-4),
      };
    });
    const ok = await one<boolean>('SELECT private.genuine_insert_chunk_641($1,$2,$3,0,0,$4)',
      [batchId, lease.token, cursor, JSON.stringify(rows)]);
    if (!ok) throw new Error(`Chunk insert refused at cursor ${cursor}`);
    cursor += size;
    if (cursor % 250_000 === 0) {
      process.stderr.write(`  …brand ${brand.index}: ${cursor.toLocaleString()} / ${total.toLocaleString()} codes `
        + `(${((Date.now() - started) / 1000).toFixed(0)} s)\n`);
    }
  }
  if (leaseExhausted(lease)) lease = await renewLease(batchId, lease);
  if (!await one<boolean>('SELECT private.genuine_complete_batch_641($1,$2,NULL)', [batchId, lease.token])) {
    throw new Error('Batch completion refused');
  }
  // Cleanup removes the batch's scratch rows 1,000 at a time, under the same lease fence.
  for (;;) {
    if (leaseExhausted(lease)) lease = await renewLease(batchId, lease);
    const cleaned = await one<Row>('SELECT private.genuine_cleanup_batch_641($1,$2,false)', [batchId, lease.token]);
    const step = cleaned as { done?: boolean; error?: string };
    if (step?.error) throw new Error('Batch cleanup refused: ' + step.error);
    if (step?.done) break;
  }
  process.stderr.write(`  brand ${brand.index}: ${total.toLocaleString()} codes checkable in `
    + `${((Date.now() - started) / 1000).toFixed(1)} s\n`);
}

/** Brand totals beyond one upload (Q11 A: 5 million an upload, 50 million a brand) are
 * seeded by inserting item-code rows directly, in one extra completed batch, with the
 * same derived codes and the same real HMAC (pgcrypto computes the identical digest).
 * This is deliberately NOT the 1,000-row batch authority: it exists only so the check
 * runs against a table of the real size, which is what the latency measurement needs.
 * Everything the check reads — the unique (business_id, normalized_code_hash) index, the
 * completed batch and its admission generation — is exactly as the authority leaves it. */
async function bulkSeedCodes(brand: Brand, startRow: number, count: number): Promise<void> {
  // A batch holds at most 5,000,000 rows (M627 genuine_upload_batches_total), so a brand
  // total above that is several completed batches, as a real 50-million brand would be.
  const started = Date.now();
  for (let done = 0; done < count; done += MAX_BATCH_ROWS) {
    await bulkSeedBatch(brand, startRow + done, Math.min(MAX_BATCH_ROWS, count - done), started, startRow + count);
  }
  // The bulk path must agree with the real one, or the measurement is against the wrong rows.
  const sample = codeFor(brand.index, startRow + 1);
  const stored = await one<number>(
    'SELECT count(*)::int FROM public.genuine_item_codes WHERE business_id=$1 AND normalized_code_hash=$2',
    [brand.businessId, hashGenuineCode(sample)]);
  if (stored !== 1) throw new Error('Bulk-seeded digests do not match the application HMAC');
  process.stderr.write(`  brand ${brand.index}: ${(startRow + count).toLocaleString()} codes checkable in total `
    + `(${((Date.now() - started) / 1000).toFixed(1)} s for the bulk ${count.toLocaleString()})\n`);
}

async function bulkSeedBatch(brand: Brand, startRow: number, count: number, started: number, grandTotal: number): Promise<void> {
  const batchId = randomUUID();
  await q(
    `INSERT INTO public.genuine_upload_batches (id, business_id, product_line_id, source, status, total_rows,
       inserted_rows, cursor_row, completed_at, admitted_generation, completion_sequence)
     SELECT $1, $2, $3, 'generated', 'completed', $4, $4, $4, now(), l.admission_generation,
       coalesce((SELECT max(completion_sequence) FROM public.genuine_upload_batches WHERE business_id = $2), 0) + 1
       FROM public.genuine_product_lines l WHERE l.id = $3`,
    [batchId, brand.businessId, brand.lineId, count],
  );
  const WINDOW = 250_000;
  for (let offset = 0; offset < count; offset += WINDOW) {
    const from = startRow + offset + 1;
    const to = startRow + Math.min(offset + WINDOW, count);
    await q(
      `INSERT INTO public.genuine_item_codes (business_id, product_line_id, batch_id, normalized_code_hash,
         encrypted_code, display_suffix)
       SELECT $1, $2, $3,
         encode(extensions.hmac(${CODE_SQL.replace('$BRAND', '$4')}, $5, 'sha256'), 'hex'),
         'load-fixture-ciphertext', right(lpad(g::text, 12, '0'), 4)
         FROM generate_series($6::bigint, $7::bigint) g`,
      [brand.businessId, brand.lineId, batchId, brand.index, process.env.GENUINE_CODE_HMAC_KEY, from, to],
    );
    process.stderr.write(`  …brand ${brand.index}: bulk ${to.toLocaleString()} / `
      + `${grandTotal.toLocaleString()} codes (${((Date.now() - started) / 1000).toFixed(0)} s)\n`);
  }
}

// ── One inbound check, measured ──────────────────────────────────────────────
interface CheckOutcome { ms: number; kind: string; result?: VerifyCheckResult }

async function measuredCheck(brand: Brand, code: string, phoneIndex: number,
  options: { mode?: 'explicit' | 'bare'; render?: boolean } = {}): Promise<CheckOutcome> {
  const mode = options.mode ?? 'explicit';
  const text = mode === 'explicit' ? `VERIFY ${code}` : code;
  const session = menuSession(brand.businessId);
  const phone = phoneFor(phoneIndex);
  const inbound = messageId();
  const started = performance.now();
  try {
    const intent = classifyVerifyInbound(text, 'text', false, session);
    if (intent.kind !== 'check') return { ms: performance.now() - started, kind: 'misrouted:' + intent.kind };
    const digests = prepareVerifyCheck(intent.code, intent.mode);
    if (!digests) return { ms: performance.now() - started, kind: 'unprepared' };
    const [answer] = await svc<{ r: VerifyCheckResult }>(
      'SELECT public.svc_genuine_check_v2_649($1,$2,$3,$4,$5,$6,$7,NULL) AS r',
      [brand.businessId, digests.genuineHash, digests.promoHash, hashGenuinePhone(phone),
        mode === 'explicit' ? null : phone.replace('+', ''), inbound, digests.mode],
    );
    const result = answer.r;
    if (options.render !== false) {
      renderVerifyBotReply({
        kind: result.result, businessName: brand.name, language: 'en', timezone: brand.timezone,
        result, subscriptionTier: 'growth', isWhitelabel: false,
      });
    }
    return { ms: performance.now() - started, kind: result.result, result };
  } catch (error) {
    return { ms: performance.now() - started, kind: 'error:' + ((error as { code?: string }).code ?? 'unknown') };
  }
}

/** Open-loop driver: checks are scheduled at a fixed arrival rate, regardless of how
 * fast earlier ones finish, so a slow database shows up as growing latency. */
async function drive(total: number, ratePerMinute: number, work: (index: number) => Promise<CheckOutcome>,
  samples: Samples): Promise<{ seconds: number; achievedPerMinute: number }> {
  const intervalMs = 60_000 / ratePerMinute;
  const startedAt = performance.now();
  let next = 0;
  let inFlight = 0;
  await new Promise<void>((resolve, reject) => {
    let settled = false;
    const finish = (error?: unknown): void => {
      if (settled) return;
      settled = true;
      error ? reject(error) : resolve();
    };
    const pump = (): void => {
      while (next < total && inFlight < CONCURRENCY) {
        const due = startedAt + next * intervalMs;
        const now = performance.now();
        if (due > now) { setTimeout(pump, Math.max(1, due - now)); return; }
        const index = next;
        next += 1;
        inFlight += 1;
        work(index).then((outcome) => {
          samples.add(outcome.ms, outcome.kind);
          if (outcome.kind.startsWith('error:') || outcome.kind.startsWith('misrouted:')) samples.errors += 1;
          inFlight -= 1;
          if (next >= total && inFlight === 0) finish();
          else pump();
        }, finish);
      }
      if (next >= total && inFlight === 0) finish();
    };
    pump();
  });
  const seconds = (performance.now() - startedAt) / 1000;
  return { seconds: round(seconds), achievedPerMinute: round((total / seconds) * 60) };
}

// ── Scenarios ────────────────────────────────────────────────────────────────
interface ScenarioResult {
  scenario: string;
  description: string;
  targets: string[];
  failures: string[];
  metrics: Record<string, unknown>;
}
interface ScenarioContext {
  brand(index: number, codes?: number, options?: { threshold?: number }): Promise<Brand>;
  adminId: string;
}
interface Scenario {
  description: string;
  run(context: ScenarioContext): Promise<ScenarioResult>;
}

function verdict(scenario: string, description: string, samples: Samples, pacing: { seconds: number; achievedPerMinute: number },
  targetRate: number, extra: Record<string, unknown> = {}, extraFailures: string[] = []): ScenarioResult {
  const failures = [...extraFailures];
  const p95 = samples.quantile(0.95);
  if (p95 > P95_TARGET_MS) failures.push(`p95 ${round(p95)} ms exceeds the ${P95_TARGET_MS} ms target (Q16 A)`);
  if (samples.errors) failures.push(`${samples.errors} check(s) failed or were misrouted`);
  if (pacing.achievedPerMinute < targetRate * 0.95) {
    failures.push(`achieved ${pacing.achievedPerMinute}/min against a ${targetRate}/min target`);
  }
  return {
    scenario, description,
    targets: [`p95 ≤ ${P95_TARGET_MS} ms (#1383 Q16 A)`, `≥ ${targetRate} checks/min sustained`, 'no failed or misrouted check'],
    failures,
    metrics: {
      ...samples.summary(), target_per_minute: targetRate, achieved_per_minute: pacing.achievedPerMinute,
      seconds: pacing.seconds, results: Object.fromEntries(samples.kinds),
      // A measurement taken while the machine is loaded by other work is not evidence.
      load_average_1m: round(loadavg()[0]), cpu_count: cpus().length, ...extra,
    },
  };
}

const SCENARIOS: Record<string, Scenario> = {
  /** B1/B3/B5/B6: one brand at the agreed per-brand peak, genuine codes, happy path. */
  'brand-peak': {
    description: 'One brand at the per-brand peak: genuine codes, first and repeat checks',
    async run(context) {
      const brand = await context.brand(1);
      const total = Math.round((BRAND_RATE / 60) * DURATION_S);
      const samples = new Samples();
      // A phone may answer 100 checks an hour (Q18 A), so one phone per 50 checks keeps
      // every check inside the limit and still exercises repeat checkers.
      const phones = Math.max(2, Math.ceil(total / 50));
      // Half the checks are a code's first check, spread across the whole code space; the
      // other half re-check the previous code from a different phone, so the repeat-checker
      // and distinct-checker writes are under load too, not only the lookup.
      const pacing = await drive(total, BRAND_RATE, (index) => {
        const sequence = Math.floor(index / 2);
        // Two disjoint phone pools, so a repeat really is a second distinct checker.
        const phoneIndex = (index % 2 === 0 ? 0 : phones) + (sequence % phones);
        return measuredCheck(brand, codeFor(brand.index, spreadRow(sequence, brand.codes)), phoneIndex);
      }, samples);
      const answered = (samples.kinds.get('first') ?? 0) + (samples.kinds.get('repeat_first_checker') ?? 0)
        + (samples.kinds.get('repeat_below') ?? 0) + (samples.kinds.get('repeat_warning') ?? 0);
      const failures = answered === total ? []
        : [`${total - answered} check(s) were not answered as a genuine-check result`];
      return verdict('brand-peak', this.description, samples, pacing, BRAND_RATE,
        { codes_seeded: brand.codes, codes_via_batch_authority: Math.min(brand.codes, MAX_AUTHORITY_BATCH),
          codes_bulk_seeded: Math.max(0, brand.codes - MAX_AUTHORITY_BATCH), distinct_phones: phones }, failures);
    },
  },

  /** B1/B3/B5/B6: the platform peak spread across brands, which is where cross-brand
   * isolation and shared counters are under pressure at the same time. */
  'platform-peak': {
    description: 'The platform peak spread across several brands at once',
    async run(context) {
      const perBrand = Math.max(1, Math.floor(CODES_PER_BRAND / PLATFORM_BRANDS));
      const brands: Brand[] = [];
      for (let index = 0; index < PLATFORM_BRANDS; index += 1) brands.push(await context.brand(10 + index, perBrand));
      const total = Math.round((PLATFORM_RATE / 60) * DURATION_S);
      const samples = new Samples();
      const phonesPerBrand = Math.max(1, Math.ceil(total / PLATFORM_BRANDS / 50));
      const pacing = await drive(total, PLATFORM_RATE, (index) => {
        const brand = brands[index % brands.length];
        const sequence = Math.floor(index / brands.length);
        return measuredCheck(brand, codeFor(brand.index, spreadRow(Math.floor(sequence / 2), brand.codes)),
          brand.index * 1_000_000 + (sequence % phonesPerBrand));
      }, samples);
      // Cross-brand isolation: no brand may answer for another brand's code.
      const crossBrand = await one<number>(
        `SELECT count(*)::int FROM public.genuine_check_events e
           JOIN public.genuine_item_codes c ON c.id = e.item_code_id
          WHERE c.business_id IS DISTINCT FROM e.business_id`);
      const failures = crossBrand ? [`${crossBrand} check event(s) answered across brands`] : [];
      return verdict('platform-peak', this.description, samples, pacing, PLATFORM_RATE,
        { brands: brands.length, codes_per_brand: perBrand, cross_brand_events: crossBrand }, failures);
    },
  },

  /** F7/F9: the flagging threshold path — distinct checkers on one code until it flags. */
  flagging: {
    description: 'The flagging threshold path: distinct checkers on the same codes until each flags',
    async run(context) {
      const brand = await context.brand(2, Math.min(CODES_PER_BRAND, 20_000), { threshold: FLAG_THRESHOLD });
      // Every code is checked by `threshold + 1` distinct phones, so each one crosses its
      // threshold and then answers a further warning after the flag.
      const perCode = FLAG_THRESHOLD + 1;
      const total = Math.round((BRAND_RATE / 60) * DURATION_S);
      const codesUnderTest = Math.max(1, Math.min(brand.codes, Math.floor(total / perCode)));
      const samples = new Samples();
      const pacing = await drive(codesUnderTest * perCode, BRAND_RATE, (index) => {
        const codeRow = (index % codesUnderTest) + 1;
        const checker = Math.floor(index / codesUnderTest);
        return measuredCheck(brand, codeFor(brand.index, codeRow), 2_000_000 + checker * 100_000 + codeRow);
      }, samples);
      const flagged = await one<number>(
        'SELECT count(*)::int FROM public.genuine_item_codes WHERE business_id=$1 AND flagged_at IS NOT NULL',
        [brand.businessId]);
      const warnings = samples.kinds.get('repeat_warning') ?? 0;
      const failures: string[] = [];
      if (flagged !== codesUnderTest) failures.push(`${flagged} of ${codesUnderTest} codes flagged`);
      if (!warnings) failures.push('no warning reply was produced');
      return verdict('flagging', this.description, samples, pacing, BRAND_RATE,
        { threshold: FLAG_THRESHOLD, codes_under_test: codesUnderTest, flagged_codes: flagged, warnings }, failures);
    },
  },

  /** F5: unknown codes answered as not-found, inside the brand's hourly ceiling. */
  'not-found': {
    description: 'Unknown codes answered as not-found, inside the brand ceiling',
    async run(context) {
      const brand = await context.brand(3, Math.min(CODES_PER_BRAND, 20_000));
      // A phone may make 20 not-found attempts an hour and the brand 2,000 (Q18 A), so the
      // run stays below the ceiling and uses a fresh phone every 15 attempts.
      const total = Math.min(Math.round((BRAND_RATE / 60) * DURATION_S), NOT_FOUND_CEILING - 100);
      const samples = new Samples();
      const pacing = await drive(total, BRAND_RATE, (index) =>
        measuredCheck(brand, codeFor(99, 500_000 + index), 3_000_000 + Math.floor(index / 15)), samples);
      const notFound = samples.kinds.get('not_found') ?? 0;
      const failures = notFound === total ? [] : [`${total - notFound} attempt(s) were not answered as not-found`];
      return verdict('not-found', this.description, samples, pacing, BRAND_RATE,
        { not_found: notFound, phone_not_found_limit: PHONE_NOT_FOUND_LIMIT }, failures);
    },
  },

  /** F25/Q18 A: the not-found ceiling itself — the brand must start refusing with 'busy',
   * and the refusal must stay fast, because that is the path a flood actually takes. */
  'ceiling': {
    description: 'The brand not-found ceiling: refusals past it stay fast and stop answering',
    async run(context) {
      const brand = await context.brand(4, Math.min(CODES_PER_BRAND, 20_000));
      const total = NOT_FOUND_CEILING + 500;
      const samples = new Samples();
      const pacing = await drive(total, BRAND_RATE, (index) =>
        measuredCheck(brand, codeFor(98, 700_000 + index), 4_000_000 + Math.floor(index / 15)), samples);
      const busy = samples.kinds.get('busy') ?? 0;
      const notFound = samples.kinds.get('not_found') ?? 0;
      const tooMany = samples.kinds.get('too_many') ?? 0;
      const overCeiling = await one<number>(
        'SELECT coalesce(sum(over_ceiling),0)::int FROM public.genuine_business_hours WHERE business_id=$1',
        [brand.businessId]);
      const failures: string[] = [];
      if (!busy) failures.push('the ceiling never refused an attempt with busy');
      if (notFound > NOT_FOUND_CEILING) failures.push(`${notFound} not-found answers exceed the ${NOT_FOUND_CEILING} ceiling`);
      if (overCeiling !== busy) failures.push(`over-ceiling counter ${overCeiling} disagrees with ${busy} busy replies`);
      return verdict('ceiling', this.description, samples, pacing, BRAND_RATE,
        { ceiling: NOT_FOUND_CEILING, not_found: notFound, busy, too_many: tooMany, over_ceiling: overCeiling }, failures);
    },
  },

  /** F12/F13: the report path — a warning check, then the report status read and write. */
  report: {
    description: 'The report path: status read and report write after a warning reply',
    async run(context) {
      const brand = await context.brand(5, Math.min(CODES_PER_BRAND, 20_000), { threshold: 2 });
      const reports = Math.max(1, Math.round((BRAND_RATE / 60) * Math.min(DURATION_S, 30)));
      const codesUnderTest = Math.max(1, Math.min(brand.codes, reports));
      const reportSamples = new Samples();
      // Each code is checked twice by distinct phones so the second reply is a warning,
      // which is the only result that offers a report.
      const warningEvents: Array<{ eventId: string; phone: string }> = [];
      const prime = new Samples();
      await drive(codesUnderTest * 2, BRAND_RATE, async (index) => {
        const codeRow = (index % codesUnderTest) + 1;
        const checker = Math.floor(index / codesUnderTest);
        const phoneIndex = 5_000_000 + checker * 100_000 + codeRow;
        const outcome = await measuredCheck(brand, codeFor(brand.index, codeRow), phoneIndex);
        if (outcome.kind === 'repeat_warning' && outcome.result?.check_event_id) {
          warningEvents.push({ eventId: outcome.result.check_event_id, phone: phoneFor(phoneIndex) });
        }
        return outcome;
      }, prime);
      const pacing = await drive(Math.min(reports, warningEvents.length), BRAND_RATE, async (index) => {
        const { eventId, phone } = warningEvents[index];
        const phoneKey = hashGenuinePhone(phone);
        const started = performance.now();
        try {
          const status = await one<string>('SELECT public.svc_genuine_report_status_654($1,$2,$3)',
            [brand.businessId, eventId, phoneKey], pool);
          if (status !== 'eligible') return { ms: performance.now() - started, kind: 'status:' + status };
          const created = await one<string>(
            'SELECT public.svc_genuine_submit_report_654($1,$2,$3,$4,$5,NULL,NULL)',
            [brand.businessId, eventId, phoneKey, phone, 'Load Market, Stall 14'], pool);
          return { ms: performance.now() - started, kind: 'report:' + created };
        } catch (error) {
          return { ms: performance.now() - started, kind: 'error:' + ((error as { code?: string }).code ?? 'unknown') };
        }
      }, reportSamples);
      const created = reportSamples.kinds.get('report:created') ?? 0;
      const stored = await one<number>(
        `SELECT count(*)::int FROM public.genuine_reports r JOIN public.genuine_check_events e ON e.id = r.check_event_id
          WHERE e.business_id = $1`, [brand.businessId]);
      const failures: string[] = [];
      if (!warningEvents.length) failures.push('no warning reply offered a report');
      if (created !== stored) failures.push(`${created} reports created but ${stored} stored`);
      return verdict('report', this.description, reportSamples, pacing, BRAND_RATE,
        { warning_events: warningEvents.length, reports_created: created, reports_stored: stored,
          priming_checks: prime.count, priming_p95_ms: round(prime.quantile(0.95)) }, failures);
    },
  },
};

// ── Run ──────────────────────────────────────────────────────────────────────
async function main(): Promise<number> {
  const selected = SCENARIO_ARG === 'all' ? Object.keys(SCENARIOS) : SCENARIO_ARG.split(',').map((name) => name.trim());
  for (const name of selected) if (!SCENARIOS[name]) throw new Error(`Unknown scenario: ${name}`);

  const meta = {
    started_at: new Date().toISOString(),
    postgres: await one<string>('SELECT version()'),
    git_sha: (process.env.GIT_SHA ?? '').trim() || null,
    database: new URL(DATABASE_URL).pathname.replace(/^\//, ''),
    arguments: Object.fromEntries(args),
    settings: {
      codes_per_brand: CODES_PER_BRAND, duration_s: DURATION_S, brand_rate_per_minute: BRAND_RATE,
      platform_rate_per_minute: PLATFORM_RATE, platform_brands: PLATFORM_BRANDS, concurrency: CONCURRENCY,
      p95_target_ms: P95_TARGET_MS, flag_threshold: FLAG_THRESHOLD,
      codes_via_batch_authority_per_brand: Math.min(CODES_PER_BRAND, MAX_AUTHORITY_BATCH),
      codes_bulk_seeded_per_brand: Math.max(0, CODES_PER_BRAND - MAX_AUTHORITY_BATCH),
      phone_hour_limit: PHONE_HOUR_LIMIT, phone_not_found_limit: PHONE_NOT_FOUND_LIMIT,
      not_found_ceiling: NOT_FOUND_CEILING,
    },
  };

  if (args.get('reset') === 'true') {
    process.stderr.write('Clearing earlier load fixtures (--reset)…\n');
    // Businesses cascade to every Verify row. Fixture auth users stay: their audit rows
    // are referenced by admin_audit_logs, and a stale user costs nothing.
    await q(`DELETE FROM public.businesses WHERE slug LIKE 'load-%'`);
  }
  const busy = loadavg()[0] / Math.max(1, cpus().length);
  if (busy > 2) {
    process.stderr.write(`\n⚠️  Host load average is ${round(loadavg()[0])} across ${cpus().length} CPUs. `
      + 'Latency measured now says more about the machine than about the check path; '
      + 'run this on an otherwise idle machine.\n');
  }

  const adminId = await seedAdmin();
  const rollout = await one<Row>('SELECT private.genuine_set_rollout_649(true,$1,$2)',
    [adminId, 'Waaiio Verify load test on a disposable database']);
  if (!(rollout as { enabled?: boolean }).enabled) throw new Error('Rollout not enabled: ' + JSON.stringify(rollout));
  process.env.WAAIIO_VERIFY_ENABLED = 'true';
  process.env.WAAIIO_VERIFY_MAINTENANCE_ENABLED = 'true';

  const context: ScenarioContext = {
    adminId,
    brand: (index, codes, options) => seedBrand(index, codes ?? CODES_PER_BRAND, options ?? {}),
  };

  const results: ScenarioResult[] = [];
  for (const name of selected) {
    process.stderr.write(`\n── ${name}: ${SCENARIOS[name].description}\n`);
    results.push(await SCENARIOS[name].run(context));
  }

  const failed = results.filter((result) => result.failures.length);
  const report = {
    ...meta,
    finished_at: new Date().toISOString(),
    verdict: failed.length ? 'TARGET MISSED' : 'TARGETS MET',
    scenarios: results,
  };
  if (JSON_PATH) writeFileSync(JSON_PATH, JSON.stringify(report, null, 2) + '\n');
  process.stdout.write(JSON.stringify(report, null, 2) + '\n');

  process.stderr.write('\n═══ Waaiio Verify genuine-check load test ═══\n');
  for (const result of results) {
    const m = result.metrics as Record<string, number>;
    process.stderr.write(
      `${result.failures.length ? '✗' : '✓'} ${result.scenario}: ${m.checks} checks at ${m.achieved_per_minute}/min `
      + `(target ${m.target_per_minute}) — p50 ${m.p50_ms} ms, p95 ${m.p95_ms} ms, p99 ${m.p99_ms} ms, max ${m.max_ms} ms\n`
      + `   results: ${JSON.stringify(result.metrics.results)}\n`);
    for (const failure of result.failures) process.stderr.write(`   ✗ ${failure}\n`);
  }
  process.stderr.write(`\n${report.verdict}: Q16 A target is 95% of replies within ${P95_TARGET_MS} ms.\n`);
  return failed.length ? 1 : 0;
}

main()
  .catch((error: Error) => {
    process.stderr.write(`\nLoad test failed: ${error.message}\n`);
    return 1;
  })
  .then(async (code) => {
    await pool.end().catch(() => undefined);
    await seedPool.end().catch(() => undefined);
    process.exit(code);
  });
