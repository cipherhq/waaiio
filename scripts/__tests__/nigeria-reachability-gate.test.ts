import { execFile } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';

/**
 * Runs the real scripts/ops/nigeria-reachability-gate.sh with a stand-in `globalping` command, so nothing goes
 * over the network. The result shapes are those of real runs (e.g. run 51194344087, where one Lagos data centre
 * could not look up any address and failed the check).
 */
const SCRIPT = resolve(__dirname, '../ops/nigeria-reachability-gate.sh');
const root = mkdtempSync(join(tmpdir(), 'nigeria-gate-'));
afterAll(() => rmSync(root, { recursive: true, force: true }));

interface Tester {
  asn: number;
  network: string;
  tags: string[];
  /** Hosts this tester cannot look up; '*' is every host. */
  cannotOpen?: string[];
  /** The tester's own resolver answers SERVFAIL for Waaiio. */
  servfail?: boolean;
  /** Hosts this tester returns nothing for. */
  missingFrom?: string[];
  /** Hosts for which this tester had disconnected: Globalping then answers "offline" with no status code. */
  offlineFor?: string[];
  /** Hosts for which this tester fails without any status code. */
  noStatusCodeFor?: string[];
}
const WORKONLINE: Tester = { asn: 37271, network: 'Workonline', tags: ['eyeball-network', 'u-a'] };
const SITEHUB: Tester = { asn: 214354, network: 'SiteHUB', tags: ['datacenter-network', 'u-b'] };
const AFRICLOUD: Tester = { asn: 209179, network: 'AfriCloud', tags: ['datacenter-network', 'u-c'] };
const DATACAMP: Tester = { asn: 60068, network: 'Datacamp', tags: ['datacenter-network', 'u-d'], cannotOpen: ['*'] };

const STUB = `#!${process.execPath}
const fs = require('fs');
const args = process.argv.slice(2);
const [type, target] = args;
const from = args[args.indexOf('from') + 1];
const host = target.replace(/^https?:\\/\\//, '').replace(/\\/.*$/, '');
fs.appendFileSync(process.env.STUB_LOG, JSON.stringify({ type, host, from, limit: args[args.indexOf('--limit') + 1] }) + '\\n');
const { testers, noTesterCheck } = JSON.parse(process.env.STUB_CASE);
if (noTesterCheck && host === 'example.com') { console.error('rate limit exceeded'); process.exit(1); }
const results = testers.filter(t => !(t.missingFrom || []).includes(host)).map(t => {
  const probe = { country: 'NG', city: 'Lagos', asn: t.asn, network: t.network, tags: t.tags };
  if ((t.offlineFor || []).includes(host)) return { probe, result: { status: 'offline', rawOutput: 'This probe is currently offline.' } };
  if ((t.noStatusCodeFor || []).includes(host) && type === 'http') return { probe, result: { status: 'failed', rawOutput: '' } };
  if (type === 'dns') {
    const bad = t.servfail && host.endsWith('waaiio.com') && !args.includes('--resolver');
    return { probe, result: { status: 'finished', statusCode: 0, rawOutput: bad ? 'status: SERVFAIL' : 'status: NOERROR' } };
  }
  const blocked = (t.cannotOpen || []).some(h => h === '*' || h === host);
  return { probe, result: blocked
    ? { status: 'failed', failureSource: 'resolver', statusCode: null, tls: null, rawOutput: 'The measurement timed out during DNS resolution.' }
    : { status: 'finished', statusCode: host === 'waaiio.com' ? 307 : 200, tls: { authorized: true }, rawOutput: 'HTTP/1.1 200' } };
});
console.log(JSON.stringify({ id: host === 'example.com' ? 'TESTERCHECKID' : 'other', type, results }));
`;

let runs = 0;
async function gate(testers: Tester[], extra: { noTesterCheck?: boolean } = {}) {
  const dir = join(root, String(++runs));
  mkdirSync(join(dir, 'bin'), { recursive: true });
  writeFileSync(join(dir, 'bin/globalping'), STUB);
  chmodSync(join(dir, 'bin/globalping'), 0o755);
  const out = join(dir, 'out');
  const log = join(dir, 'log');
  const env: NodeJS.ProcessEnv = {
    ...process.env, PATH: `${join(dir, 'bin')}:${process.env.PATH}`, GLOBALPING_OUT_DIR: out,
    STUB_LOG: log, STUB_CASE: JSON.stringify({ testers, ...extra }),
  };
  for (const key of ['GLOBALPING_LOCATION', 'GLOBALPING_PROBES']) delete env[key];
  const code = await new Promise<number>(done => {
    execFile('bash', [SCRIPT], { env, maxBuffer: 32 * 1024 * 1024 }, error => done(error ? Number(error.code) : 0));
  });
  return {
    code,
    summary: readFileSync(join(out, 'summary.md'), 'utf8'),
    calls: readFileSync(log, 'utf8').trim().split('\n').map(line => JSON.parse(line) as { type: string; host: string; from: string; limit: string }),
    raw: (name: string) => JSON.parse(readFileSync(join(out, `${name}.json`), 'utf8')) as { results: unknown[] },
  };
}

describe('Nigeria reachability gate', { timeout: 60_000 }, () => {
  it.concurrent('passes when every tester opens Waaiio', async () => {
    const run = await gate([WORKONLINE, SITEHUB, AFRICLOUD]);
    expect(run.code).toBe(0);
    expect(run.summary).toContain('✅ **PASS**');
    expect(run.summary).toContain('Testers set aside: **0**');
    expect(run.summary).toContain('Working home/mobile testers: **1**');
  });

  it.concurrent('sets aside a tester that cannot open an unrelated site, says so, and keeps its raw results', async () => {
    const run = await gate([WORKONLINE, SITEHUB, DATACAMP]);
    expect(run.code).toBe(0);
    expect(run.summary).toContain('Testers set aside: **1**');
    expect(run.summary).toContain('AS60068 Datacamp, Lagos');
    expect(run.summary).toContain('| Production apex `waaiio.com` | ✅ PASS | 2/2 |');
    expect(run.raw('http_prod_apex').results).toHaveLength(3);
  });

  // #537: real Nigerian users could open other sites but not look up Waaiio's own addresses.
  it.concurrent.each([
    ['waaiio.com', 'waaiio.com'],
    ['www.waaiio.com', 'www.waaiio.com'],
  ])('fails when a working tester cannot look up %s', async (_name, host) => {
    const run = await gate([{ ...WORKONLINE, cannotOpen: [host] }, SITEHUB, AFRICLOUD]);
    expect(run.code).toBe(1);
    expect(run.summary).toContain('**FAIL — CUSTOM DOMAIN PATH**');
    expect(run.summary).toContain('Testers set aside: **0**');
  });

  it.concurrent('still fails for a working tester when a broken one is set aside', async () => {
    const run = await gate([WORKONLINE, { ...SITEHUB, cannotOpen: ['waaiio.com'] }, DATACAMP]);
    expect(run.code).toBe(1);
    expect(run.summary).toContain('**FAIL — CUSTOM DOMAIN PATH**');
  });

  // One failed load of example.com must not discard a home/mobile tester that shows the #537 fault.
  it.concurrent('fails when a tester misses only example.com, opens a Vercel control and cannot look up Waaiio', async () => {
    const run = await gate([{ ...WORKONLINE, cannotOpen: ['example.com', 'waaiio.com', 'www.waaiio.com'], servfail: true }, SITEHUB, AFRICLOUD]);
    expect(run.code).toBe(1);
    expect(run.summary).toContain('**FAIL — ');
    expect(run.summary).toContain('Testers set aside: **0**');
  });

  it.concurrent('counts a Waaiio result without a status code as a failure', async () => {
    const run = await gate([{ ...WORKONLINE, noStatusCodeFor: ['waaiio.com'] }, SITEHUB, AFRICLOUD]);
    expect(run.code).toBe(1);
    expect(run.summary).toContain('| Production apex `waaiio.com` | ❌ FAIL | 2/3 |');
  });

  it.concurrent('fails on SERVFAIL for Waaiio at a working home/mobile tester', async () => {
    const run = await gate([{ ...WORKONLINE, servfail: true }, SITEHUB]);
    expect(run.code).toBe(1);
    expect(run.summary).toContain('**FAIL — REPRESENTATIVE / MULTI-ASN NIGERIAN RESOLVER PATH**');
  });

  it.concurrent.each<[string, Tester[]]>([
    ['every tester is broken', [DATACAMP, { ...SITEHUB, cannotOpen: ['*'] }]],
    ['one working network is left', [WORKONLINE, DATACAMP]],
    ['the working testers share one network', [SITEHUB, { ...SITEHUB, tags: ['datacenter-network', 'u-e'] }]],
    ['working testers return nothing for www', [WORKONLINE, { ...SITEHUB, missingFrom: ['www.waaiio.com'] }]],
    ['a tester goes offline and one network is left for apex', [WORKONLINE, { ...SITEHUB, offlineFor: ['waaiio.com'] }]],
    ['no tester answers', []],
  ])('is inconclusive, never a pass, when %s', async (_name, testers) => {
    const run = await gate(testers);
    expect(run.code).toBe(1);
    expect(run.summary).toContain('**INCONCLUSIVE / FAIL CLOSED**');
  });

  it.concurrent('is inconclusive when the tester check itself cannot run', async () => {
    const run = await gate([WORKONLINE, SITEHUB], { noTesterCheck: true });
    expect(run.code).toBe(1);
    expect(run.summary).toContain('**INCONCLUSIVE / FAIL CLOSED**');
  });

  it.concurrent('keeps both testers when two share an identity and only one failed the check', async () => {
    const run = await gate([WORKONLINE, SITEHUB, { ...SITEHUB, cannotOpen: ['*'] }]);
    expect(run.code).toBe(1);
    expect(run.summary).toContain('Testers set aside: **0**');
  });

  it.concurrent('asks for home/mobile testers first and reuses the checked testers for every measurement', async () => {
    const run = await gate([WORKONLINE, SITEHUB]);
    expect(run.calls[0]).toEqual({ type: 'http', host: 'example.com', from: 'Nigeria+eyeball-network,Nigeria', limit: '5' });
    expect(run.calls.length).toBeGreaterThan(15);
    expect(new Set(run.calls.slice(1).map(call => call.from))).toEqual(new Set(['TESTERCHECKID']));
  });
});
