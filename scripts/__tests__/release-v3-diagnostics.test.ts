// Read retries (docs: "Read retries") and redacted diagnostics (docs: "Diagnostics").
// Every secret below is fake.
import { describe, it, expect } from 'vitest';
import { execFileSync } from 'node:child_process';
import { getWithRetry, isNetworkError, vercelClient, githubClient } from '../release-v3/platform.mjs';
import { formatUnexpected, reportUnexpected, secretSet, redact, cleanField, stripControl, setPhase, currentPhase, FALLBACK } from '../release-v3/diagnostics.mjs';
import { GateError } from '../release-v3/common.mjs';

const ok = (body: unknown = {}) => ({ ok: true, status: 200, json: async () => body });
const fetchFailed = (code?: string) => Object.assign(new TypeError('fetch failed'), code ? { cause: Object.assign(new Error('x'), { code }) } : {});
const noSleep = { sleep: async () => {}, log: () => {} };
// Sample credential shapes are assembled at runtime so the repository's secret scan
// never sees a literal; every value is fake.
const PAT = ['github', 'pat', '11ABCDEFG0123456789_abcdefghij'].join('_');
const CLASSIC_PAT = ['ghp', 'ABCDEFGHIJKLMNOPQRSTUVWXYZ012345'].join('_');
const JWT_HEAD = ['eyJhbGci', 'OiJIUzI1NiJ9'].join('');
const JWT = [JWT_HEAD, ['eyJzdWIi', 'OiIxIn0'].join(''), 'sig_part'].join('.');
const PEM_KIND = ['PRIVATE', 'KEY'].join(' ');
const pemBlock = (body: string) => [`-----BEGIN ${PEM_KIND}-----`, body, `-----END ${PEM_KIND}-----`].join('\n');

describe('read retries: GET only, network-level exceptions only, at most 3 attempts', () => {
  it('#32 a single network failure is retried once and succeeds, after a 1 s pause', async () => {
    const waits: number[] = [], lines: string[] = [];
    let calls = 0;
    const fetchImpl = async () => { calls++; if (calls === 1) throw fetchFailed(); return ok({ v: 1 }); };
    const read = vercelClient('vt', fetchImpl as never, { sleep: async (ms: number) => { waits.push(ms); }, log: (l: string) => lines.push(l) });
    expect(await read('/v9/projects/x')).toEqual({ v: 1 });
    expect(calls).toBe(2); expect(waits).toEqual([1000]); expect(lines).toEqual(['GET retry 1/3 (fetch failed)']);
  });
  it('#33 three network failures: exactly 3 attempts with 1 s then 2 s, then the last error is rethrown unchanged', async () => {
    const waits: number[] = []; let calls = 0; const last = fetchFailed('ECONNRESET');
    const fetchImpl = async () => { calls++; throw calls === 3 ? last : fetchFailed('ECONNRESET'); };
    const read = githubClient('gh', fetchImpl as never, { sleep: async (ms: number) => { waits.push(ms); }, log: () => {} });
    await expect(read('/actions/runs/1')).rejects.toBe(last);
    expect(calls).toBe(3); expect(waits).toEqual([1000, 2000]);
  });
  it('#34 an HTTP status (5xx, 4xx, 401, 403) is never retried: one attempt, an immediate GateError', async () => {
    for (const status of [500, 502, 404, 401, 403]) {
      let calls = 0;
      const read = vercelClient('vt', (async () => { calls++; return { ok: false, status, json: async () => ({}) }; }) as never, noSleep);
      await expect(read('/v9/projects/x')).rejects.toBeInstanceOf(GateError);
      expect(calls).toBe(1);
    }
  });
  it('#35 listed network codes are retried; a GateError, a parse error or another exception is not', () => {
    for (const code of ['ECONNRESET', 'ECONNREFUSED', 'ETIMEDOUT', 'EAI_AGAIN', 'EPIPE', 'UND_ERR_SOCKET', 'UND_ERR_CONNECT_TIMEOUT', 'UND_ERR_HEADERS_TIMEOUT', 'UND_ERR_BODY_TIMEOUT', 'UND_ERR_CLOSED'])
      expect(isNetworkError(Object.assign(new Error('x'), { cause: { code } }))).toBe(true);
    expect(isNetworkError(new GateError('x'))).toBe(false);
    expect(isNetworkError(new SyntaxError('Unexpected token'))).toBe(false);
    expect(isNetworkError(Object.assign(new Error('x'), { cause: { code: 'UND_ERR_OTHER' } }))).toBe(false);
  });
  it('#35b a TypeError that is not "fetch failed" (for example an invalid header) is not retried', async () => {
    let calls = 0;
    const read = vercelClient('vt', (async () => { calls++; throw new TypeError('Invalid header value'); }) as never, noSleep);
    await expect(read('/x')).rejects.toThrow('Invalid header value');
    expect(calls).toBe(1);
  });
  it('#35c a body that fails to parse after an OK response is not retried (only the fetch is wrapped)', async () => {
    let calls = 0;
    const read = githubClient('gh', (async () => { calls++; return { ok: true, status: 200, json: async () => { throw fetchFailed('UND_ERR_SOCKET'); } }; }) as never, noSleep);
    await expect(read('/x')).rejects.toThrow('fetch failed');
    expect(calls).toBe(1);
  });
  it('#35d/#36 only GETs: a POST through the retry path is refused, and the admin alias POST is never retried', async () => {
    let calls = 0;
    const fetchImpl = async () => { calls++; throw fetchFailed(); };
    await expect(getWithRetry(fetchImpl as never, 'https://api.vercel.com/v2/deployments/x/aliases', { method: 'POST' }, noSleep)).rejects.toThrow('GET requests only');
    expect(calls).toBe(0);
    // The gate's alias assignment is a direct fetchImpl call outside both clients (one attempt, no retry).
    const gate = (await import('node:fs')).readFileSync('scripts/release-gate-v3.mjs', 'utf8');
    expect(gate).toMatch(/const assigned = await fetchImpl\(`https:\/\/api\.vercel\.com\/v2\/deployments\/\$\{deployment\.id\}\/aliases/);
  });
  it('#39 a retry prints one line with no path, URL or token', async () => {
    const lines: string[] = []; let calls = 0;
    const read = vercelClient('SECRET_TOKEN_VALUE_123456', (async () => { calls++; if (calls < 3) throw fetchFailed('ETIMEDOUT'); return ok(); }) as never, { sleep: async () => {}, log: (l: string) => lines.push(l) });
    await read('/v13/deployments/dpl_abc?x=1');
    expect(lines).toEqual(['GET retry 1/3 (ETIMEDOUT)', 'GET retry 2/3 (ETIMEDOUT)']);
    expect(lines.join(' ')).not.toMatch(/http|\/v13|SECRET/);
  });
  it('#40 a retried page is fetched again in place: pagination never skips or double-counts', async () => {
    const pages: Record<number, number[]> = { 1: [1, 2, 3], 2: [4, 5] };
    const asked: number[] = []; let failedOnce = false;
    const fetchImpl = async (url: string) => {
      const page = Number(new URL(url).searchParams.get('page'));
      asked.push(page);
      if (page === 2 && !failedOnce) { failedOnce = true; throw fetchFailed('ECONNRESET'); }
      return ok({ total_count: 5, workflow_runs: pages[page].map(id => ({ id })) });
    };
    const gh = githubClient('gh', fetchImpl as never, noSleep);
    const runs: number[] = [];
    for (let page = 1; page <= 2; page++) runs.push(...(await gh(`/actions/workflows/release-deploy.yml/runs?per_page=3&page=${page}`) as { workflow_runs: { id: number }[] }).workflow_runs.map(r => r.id));
    expect(runs).toEqual([1, 2, 3, 4, 5]);
    expect(asked).toEqual([1, 2, 2]);
  });
});

describe('diagnostics: redaction pipeline', () => {
  const TOKEN = 'vrcl_FAKEtoken0123456789ABCDEFabcdef9876';
  const GH = 'ghs_FAKEgithubToken1234567890abcdefXYZ';
  const DBURL = 'postgresql://release_observer.abcdef:p%40ss%2Fword-123456@db.example.com:5432/postgres';
  const env = { VERCEL_TOKEN: TOKEN, GITHUB_TOKEN: GH, RELEASE_OBSERVER_PRODUCTION_URL: DBURL, VERCEL_ADMIN_STAGING_BYPASS: '', GITHUB_SERVER_URL: 'https://github.com', OTHER_API_KEY: 'k3y-Value-Of-Enough-Length-1' };
  const secrets = secretSet(env);
  const clean = (text: string) => redact(stripControl(text), secrets);

  it('exact values and derived forms are redacted: base64, URL-encoded, JSON-escaped, decoded DB password, x-access-token', () => {
    for (const leak of [TOKEN, Buffer.from(TOKEN).toString('base64'), encodeURIComponent(DBURL), JSON.stringify(DBURL).slice(1, -1), 'p@ss/word-123456',
      Buffer.from(`x-access-token:${GH}`).toString('base64'), 'k3y-Value-Of-Enough-Length-1'])
      expect(clean(`x ${leak} y`)).not.toContain(leak);
  });
  it('R2-2: empty, whitespace and short values never become a replacement needle; duplicates are removed', () => {
    const set = secretSet({ VERCEL_ADMIN_STAGING_BYPASS: '', VERCEL_TOKEN: '   ', GITHUB_TOKEN: 'short', A_SECRET: 'dup-dup-dup-dup', B_SECRET: 'dup-dup-dup-dup' });
    expect(set.every(s => s.trim().length >= 8)).toBe(true);
    expect(set.filter(s => s === 'dup-dup-dup-dup')).toHaveLength(1);
    expect(redact('plain text', set)).toBe('plain text');
    const oneCharUser = secretSet({ RELEASE_OBSERVER_STAGING_URL: 'postgresql://u:pw@h/db' });
    expect(oneCharUser).not.toContain('u');
  });
  it('R2-2: a 10 MB stderr completes quickly with bounded output and no fallback', () => {
    const big = Buffer.from(`${'line of output without secrets\n'.repeat(350_000)}final ${TOKEN}\n`);
    const started = Date.now();
    const text = formatUnexpected(Object.assign(new Error('Command failed'), { status: 1, stderr: big }), env, 'merchant: deploying');
    expect(Date.now() - started).toBeLessThan(2000);
    expect(text.length).toBeLessThanOrEqual(8192);
    expect(text).not.toContain(TOKEN);
    expect(text).not.toBe(FALLBACK);
  });
  it('patterns: Bearer, Authorization, --token, URL credentials with / and @, ghs_/github_pat_, JWT, PEM, bypass, query tokens, deployment URLs', () => {
    const cases: Array<[string, string]> = [
      ['Authorization: Bearer abc.def', 'abc.def'], ['bearer zzzzzzzz', 'zzzzzzzz'], ['--token=XYZtok999', 'XYZtok999'], ['--token XYZtok999', 'XYZtok999'],
      ['git clone https://user:pa/ss@wo@rd@github.com/x', 'pa/ss@wo@rd'], [CLASSIC_PAT, CLASSIC_PAT],
      [PAT, PAT], [JWT, JWT_HEAD],
      ['?x-vercel-protection-bypass=SeCrEt1&a=1', 'SeCrEt1'], ['x-vercel-protection-bypass: SeCrEt2', 'SeCrEt2'], ['https://h/p?access_token=SeCrEt3', 'SeCrEt3'],
      ['Inspect: https://vercel.com/team/proj/abc', 'vercel.com/team'], ['Production: https://waaiio-abc123.vercel.app', 'waaiio-abc123'],
    ];
    for (const [input, leak] of cases) expect(clean(input)).not.toContain(leak);
    const pem = pemBlock('MIIBVgIBADANBgkqhkiG9w0BAQEFAASCAUAwggE8');
    expect(clean(`a\n${pem}\nb`)).not.toContain('MIIBVg');
  });
  it('the pipeline strips control characters before redacting, so an ANSI-split token is caught', () => {
    const split = `${TOKEN.slice(0, 10)}\x1b[0m${TOKEN.slice(10)}`;
    expect(clean(`x ${split} y`)).not.toContain(TOKEN.slice(10));
  });
  it('truncation cannot leak a suffix: a token straddling the 4 KB and 500-character cuts is still redacted', () => {
    const stderr = `${'a'.repeat(5000)}\nprefix ${TOKEN} suffix\n${'b'.repeat(4070)}`;
    expect(cleanField(stderr, secrets, 'stderr')).not.toMatch(/FAKEtoken|9876/);
    const message = `${'m '.repeat(240)}${TOKEN}`;
    expect(cleanField(message, secrets, 'message')).not.toMatch(/FAKE|0123456789ABC/);
  });
  it('a PEM block whose BEGIN line was cut off, and a JSON-escaped PEM, are redacted', () => {
    const orphan = ['MIIBVgIBADANBgkqhkiG9w0BAQEFAASCAUAwggE8', 'AgEAAkEAq7BFUpkGp3+LQmlQ', `-----END ${PEM_KIND}-----`, 'after'].join('\n');
    const out = clean(orphan);
    expect(out).not.toContain('MIIBVg'); expect(out).not.toContain('AgEAAkE'); expect(out).toContain('after');
    expect(clean('{"pem":"-----BEGIN CERTIFICATE-----\\nMIIBVgIBADANBgkqhkiG9w0B\\n-----END CERTIFICATE-----"}')).not.toContain('MIIBVg');
  });
  it('token backstop: identifiers survive, unknown mixed tokens are redacted', () => {
    const sha = '6f5f37d2ba7383a0f9d71c03ee708a48d5e3e9ca';
    const keep = [`githubCommitSha=${sha}`, `VERCEL_GIT_COMMIT_SHA=${sha}`, '/v13/deployments/dpl_4FxExQnf2oXfqLzuR6Q2mtwgD6Yo', 'prj_QkvBTiDA905GHTwX5DQCJVyZzd9d',
      'team_AEcg69CktrGEptXDznpae8Rp', '/home/runner/work/waaiio/waaiio/merchant-source/node_modules', 'e'.repeat(64)];
    for (const k of keep) expect(clean(k)).toBe(k);
    for (const leak of ['Ab3dEf9hIjKlMn0pQrStUv1xYz2aBcDeFgHiJkLm', 'QWxhZGRpbjpvcGVuIHNlc2FtZQ2xYz3AbCdEfGh+IjK/LmN==', 'aB3_cD4-eF5gH6iJ7kL8mN9oP0qR1sT2'])
      expect(clean(`v ${leak} v`)).not.toContain(leak);
    expect(clean('/home/runner/Ab3dEf9hIjKlMn0pQrStUv1xYz2aBcDeFgHiJkLm')).not.toContain('Ab3dEf9hIjKl');
  });
});

describe('diagnostics: the unexpected-error block', () => {
  const env = { VERCEL_TOKEN: 'FAKEtokenForRealChildProcess123456' };
  it('a real child-process error: the token in argv and stderr is never printed, nor cmd or spawnargs', () => {
    let error: unknown;
    try {
      execFileSync(process.execPath, ['-e', "process.stderr.write('Error: deploy failed --token ' + process.argv[2] + '\\n::stop-commands::x\\n');process.exit(3)", env.VERCEL_TOKEN, '--token', env.VERCEL_TOKEN], { stdio: ['ignore', 'pipe', 'pipe'] });
    } catch (e) { error = e; }
    const text = formatUnexpected(error, env, 'merchant: deploying');
    expect(text).not.toContain(env.VERCEL_TOKEN);
    expect(text).toContain('during merchant: deploying');
    expect(text).toContain('status=3');
    expect(text).not.toMatch(/spawnargs|execPath|"cmd"/);
    expect(text.split('\n').some(l => l.startsWith('::'))).toBe(false);
    expect(text.endsWith('No automatic rollback.')).toBe(true);
  });
  it('fetch failed with a cause code prints the cause name and code only', () => {
    const e = new TypeError('fetch failed', { cause: Object.assign(new Error('connect ECONNRESET 1.2.3.4:443 secret-host'), { code: 'ECONNRESET' }) });
    const text = formatUnexpected(e, {}, 'admin: recheck');
    expect(text).toContain('cause: Error code=ECONNRESET');
    expect(text).not.toContain('secret-host');
  });
  it('odd thrown values: undefined, a string, Buffer stderr; a throwing formatter falls back to the historic line', () => {
    expect(reportUnexpected(undefined, {})).toContain('during');
    expect(reportUnexpected('boom', {})).toContain('| boom');
    expect(reportUnexpected(Object.assign(new Error('x'), { stderr: Buffer.from('line1\nline2') }), {})).toContain('| line2');
    const hostile = { get name() { throw new Error('getter'); } };
    expect(reportUnexpected(hostile, {})).toBe(FALLBACK);
  });
  it('phase markers default to "startup" and track the latest phase', () => {
    const lines: string[] = [];
    setPhase('final recheck', l => lines.push(l));
    expect(currentPhase()).toBe('final recheck');
    expect(lines).toEqual(['phase: final recheck']);
  });
});

describe('diagnostics: the input cap never leaves a secret fragment (review P2-A)', () => {
  const TOKEN = ['Xk9fQ2LmP7', 'rTz4WvB8nY1cDs'].join('');
  const env = { VERCEL_TOKEN: TOKEN };
  const pieces = (s: string) => Array.from({ length: s.length - 5 }, (_, i) => s.slice(i, i + 6));
  const assertNoPiece = (out: string) => { for (const p of pieces(TOKEN)) expect(out).not.toContain(p); };
  it('stderr: the 256 KB tail cap starting inside the token drops the cut line', () => {
    const lead = `x ${TOKEN} `;
    const fill = 'Aa1'.repeat(Math.ceil((256 * 1024 - lead.length + 10) / 3));
    const stderr = lead + fill;
    expect(stderr.length - 256 * 1024).toBeGreaterThan(2);
    expect(stderr.length - 256 * 1024).toBeLessThan(2 + TOKEN.length);
    assertNoPiece(cleanField(stderr, secretSet(env), 'stderr'));
    assertNoPiece(cleanField(Buffer.from(stderr), secretSet(env), 'stderr'));
    assertNoPiece(formatUnexpected(Object.assign(new Error('x'), { stderr }), env, 'p'));
  });
  it('message: the 64 KB head cap ending inside the token drops the cut word', () => {
    const fill = 'Bb2'.repeat(21842);
    const message = `${fill} ${TOKEN}`;
    expect(64 * 1024 - (fill.length + 1)).toBeGreaterThan(0);
    expect(64 * 1024 - (fill.length + 1)).toBeLessThan(TOKEN.length);
    assertNoPiece(cleanField(message, secretSet(env), 'message'));
    assertNoPiece(formatUnexpected(new Error(message), env, 'p'));
  });
  it('a secret containing CR or a tab is matched after the same normalisation as the text (review P3-2)', () => {
    const crSecret = 'line-one-SECRET\r\nline-two-SECRET';
    const set = secretSet({ RELEASE_OBSERVER_CA_PEM: crSecret });
    expect(cleanField(`a ${crSecret} b`, set, 'stderr')).not.toContain('line-one-SECRET');
  });
});
