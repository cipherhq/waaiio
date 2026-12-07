import { execFileSync, spawnSync } from 'child_process';
import { cpSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from 'fs';
import { createRequire } from 'module';
import { tmpdir } from 'os';
import { dirname, join, resolve } from 'path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';

/**
 * Runs the real "Scan what the pull request adds" step of .github/workflows/ci.yml, as GitHub does
 * (bash -e, HEAD = merge of the base branch and the pull request), in a temporary repository.
 * Every secret-like value is fake and put together at runtime, so this file passes the scan itself.
 */

const CI = '.github/workflows/ci.yml';
const HOOK = '.husky/pre-commit';
const FILTER = 'scripts/filter-secret-scan-false-positives.mjs';
const SCRIPT = 'scripts/secret-scan-pr.mjs';
const LOCK = 'scripts/release-v3/lock.json';
const FAKE = `${'sk'}_${'live'}_Q7w9Zx3Kp2Lm8Vt5`;
const FINGERPRINT = `${'a'}c${'001122334455667788aabbccddeeff00'}112233445566778899aabbccddeeff`;
const LOCK_LINE = `    "predicted_sha256": "${FINGERPRINT}",\n`;

type Step = { name?: string; uses?: string; with?: unknown; if?: string; env?: Record<string, string>; run?: string; 'timeout-minutes'?: number };
type Job = { name: string; 'runs-on': string; steps: Step[] } & Record<string, unknown>;
const yaml = createRequire(import.meta.url)('js-yaml') as { load: (text: string) => { jobs: Record<string, Job> } };
const job = yaml.load(readFileSync(CI, 'utf-8')).jobs['secret-scan'];
const step = job.steps.find(s => s.name === 'Scan what the pull request adds')!;

// No git settings, hooks or repository of the machine that runs the tests.
const ENV: NodeJS.ProcessEnv = {
  ...Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith('GIT_'))),
  NODE_ENV: 'test',
  GIT_CONFIG_GLOBAL: '/dev/null',
  GIT_CONFIG_NOSYSTEM: '1',
  GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@example.com',
  GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@example.com',
};

let template: string;
let root: string;
let repo: string;
const tempDir = () => realpathSync(mkdtempSync(join(tmpdir(), 'secret-scan-pr-test-')));
const git = (...args: string[]) => execFileSync('git', args, { cwd: repo, env: ENV, encoding: 'utf-8', stdio: 'pipe' }).trim();

function put(path: string, content: string | Buffer) {
  mkdirSync(dirname(join(repo, path)), { recursive: true });
  writeFileSync(join(repo, path), content);
}

/** Commits everything on the current branch and returns the commit. */
function commit(files: Record<string, string | Buffer> = {}) {
  for (const [path, content] of Object.entries(files)) put(path, content);
  git('add', '-A');
  git('commit', '-q', '--allow-empty', '-m', 'x');
  return git('rev-parse', 'HEAD');
}

/** Makes a change on main, then goes back to the pull request branch. */
function onMain(change: () => void) {
  git('checkout', '-q', 'main');
  change();
  git('checkout', '-q', 'pr');
}

/** GitHub's merge commit: first parent main, second parent the pull request. */
function mergeCommit() {
  git('checkout', '-q', '--detach', 'main');
  git('merge', '-q', '--no-ff', '-m', 'merge', 'pr');
}

function runStep(env: Record<string, string> = {}) {
  const temp = join(root, 'temp');
  mkdirSync(temp, { recursive: true });
  const r = spawnSync('bash', ['-e', '-c', step.run!], {
    cwd: repo, encoding: 'utf-8', maxBuffer: 2 ** 28,
    env: { ...ENV, RUNNER_TEMP: temp, PR_HEAD_SHA: git('rev-parse', 'pr'), ...env },
  });
  return { ok: r.status === 0, out: r.stdout + r.stderr };
}

function scan() {
  mergeCommit();
  return runStep();
}

function expectNoPart(out: string, value: string) {
  for (let i = 0; i + 6 <= value.length; i++) {
    if (out.includes(value.slice(i, i + 6))) throw new Error(`the output holds characters ${i} to ${i + 6} of the value`);
  }
}

function expectFound(r: { ok: boolean; out: string }, line: string, value = FAKE) {
  expectNoPart(r.out, value);
  expect(r.out).toContain('Values are not shown.');
  expect(r.out).toContain(line);
  expect(r.ok).toBe(false);
}

function expectClean(r: { ok: boolean; out: string }, commits = 1) {
  expect(r.out).toBe(`Secret scan finished: ${commits} commits, nothing found.\n`);
  expect(r.ok).toBe(true);
}

function expectNotFinished(r: { ok: boolean; out: string }, reason = '') {
  expectNoPart(r.out, FAKE);
  expect(r.out).not.toContain('Secret scan finished');
  expect(r.out).toContain(reason);
  expect(r.ok).toBe(false);
}

const NOT_READ = 'The secret scan did not finish: The changes could not be read to the end.';

beforeAll(() => {
  root = template = tempDir();
  repo = join(root, 'repo');
  mkdirSync(repo);
  git('init', '-q');
  git('checkout', '-q', '-b', 'main');
  for (const file of [CI, HOOK, FILTER, SCRIPT]) put(file, readFileSync(resolve(file)));
  commit({ 'old.txt': 'one\ntwo\nthree\nfour\nfive\nsix\nseven\neight\n' });
  git('checkout', '-q', '-b', 'pr');
});

beforeEach(() => {
  root = tempDir();
  repo = join(root, 'repo');
  cpSync(template, root, { recursive: true });
});

afterEach(() => rmSync(root, { recursive: true, force: true }));
afterAll(() => rmSync(template, { recursive: true, force: true }));

/** Puts a pattern on main that matches a bare fingerprint (none of the hook does), so the exemptions decide. */
function widePatternOnMain() {
  onMain(() => commit({ [HOOK]: readFileSync(resolve(HOOK), 'utf-8').replace('SECRET_PATTERNS=(\n', "SECRET_PATTERNS=(\n  'AC[0-9a-f]{32}'\n") }));
}

const suite = { timeout: 60_000 };

describe('secret scan of a pull request: the job', suite, () => {
  it('keeps the job, its checkout and its first scan, and needs no more rights', () => {
    expect(Object.keys(job).sort()).toEqual(['name', 'runs-on', 'steps']);
    expect(job.name).toBe('Secret scanning');
    expect(job.steps.map(s => s.name)).toEqual(['Checkout code', 'Check for secrets in code', step.name]);
    expect(job.steps[0]).toMatchObject({ uses: 'actions/checkout@v4', with: { 'fetch-depth': 0 } });
    // Exact keys of the scan step: a "continue-on-error" (or any other new key) would switch the
    // check off while every other assertion stays green.
    expect(Object.keys(step).sort()).toEqual(['env', 'if', 'name', 'run', 'timeout-minutes']);
    expect(step).not.toHaveProperty('continue-on-error');
    expect(step['timeout-minutes']).toBe(10);
    expect(step.if).toBe("github.event_name == 'pull_request'");
    expect(step.env).toEqual({ PR_HEAD_SHA: '${{ github.event.pull_request.head.sha }}' });
    expect(step.run).not.toContain('${{');
  });

  it('passes a clean pull request', () => {
    commit({ 'a.ts': 'const password = form.get(name);\n# heading\n// TODO later\n' });
    commit({ 'b.txt': 'x\n' });
    expectClean(scan(), 2);
  });
});

describe('secret scan of a pull request: what is found', suite, () => {
  const a = (n: number) => 'zQ7xW9vK2m'.repeat(9).slice(0, n);
  const hex = 'd7e9f2c4b6a8'.repeat(6);
  const q = (name: string, rest: string) => name.replace('.', '') + rest;
  // kind, text, length of the value
  const samples: [string, string, number][] = [
    ['live payment key', FAKE, 24],
    ['test payment key', `${'sk'}_${'test'}_${a(20)}`, 28],
    ['restricted live key', `${'rk'}_${'live'}_${a(24)}`, 32],
    ['restricted test key', `${'rk'}_${'test'}_${a(24)}`, 32],
    ['organisation key', `${'sk'}_${'org'}_${a(24)}`, 31],
    ['signed token (JWT)', `${'eyJ'}hbGci${a(20)}`, 28],
    ['private key', `-----${'BEGIN'} EC ${'PRIVATE'} KEY-----`, 30],
    ['password', q('pass.word', ` = "${a(9)} ${a(3)}"`), 13],
    ['passwd', q('pass.wd', ` = '${a(9)}'`), 9],
    ['pwd', q('p.wd', `='${a(8)}'`), 8],
    ['secret key', q('secret.', `_key = '${a(9)}'`), 9],
    ['API key', q('api.', `_key = '${a(9)}'`), 9],
    ['auth token', q('auth.', `_token = '${a(9)}'`), 9],
    ['bearer token', q('Bear.er', ` ${a(24)}`), 24],
    ['Supabase service role key', `SUPABASE_SERVICE_ROLE_${'KEY'}=${a(9)}`, 9],
    ['Resend key', `${'r'}e_${a(24)}`, 27],
    ['Twilio account ID', `${'A'}C${hex.slice(0, 32)}`, 34],
    ['SendGrid key', `${'S'}G.${a(22)}.${a(43)}`, 69],
    ['Google key', `${'AIza'}Sy${a(33)}`, 39],
    ['GitHub token', `${'gh'}p_${a(36)}`, 40],
    ['GitHub OAuth token', `${'gh'}o_${a(36)}`, 40],
    ['GitHub fine-grained token', `${'github'}_pat_${a(24)}`, 35],
    ['Supabase access token', `${'sb'}p_${a(40)}`, 44],
  ];

  it('reports each of the 23 kinds with file, line, kind, length and commit, and no value', () => {
    const sha = commit(Object.fromEntries(samples.map(([, text], i) => [`f${i}.txt`, `first\n\nx ${text}\n`])));
    const r = scan();
    samples.forEach(([kind, text, length], i) => {
      expect(r.out).toContain(`  f${i}.txt line 3: ${kind}, ${length} characters, commit ${sha.slice(0, 9)}\n`);
      const value = text.replace(/^[a-z_]+ ?= ?["']|["']$/gi, '').replace(/^(Bearer |SUPABASE_SERVICE_ROLE_KEY=|-----)/, '');
      expectNoPart(r.out, value);
    });
    expect(r.out).toContain('adds: 23.');
    expect(r.ok).toBe(false);
  });

  it('reads the pattern list of the hook, a new pattern included', () => {
    onMain(() => commit({ [HOOK]: readFileSync(resolve(HOOK), 'utf-8').replace("  'github_pat", "  'zzz[0-9]{3}'\n  'github_pat") }));
    const sha = commit({ 'a.txt': 'zzz123\n' });
    expectFound(scan(), `a.txt line 1: pattern 22, 6 characters, commit ${sha.slice(0, 9)}`, 'zzz123');
  });

  it('gives the line number in the new file', () => {
    const sha = commit({ 'old.txt': `one\nTWO\nthree\nfour\nfive\nnew\nsix\n${FAKE}\nseven\neight\n` });
    expectFound(scan(), `old.txt line 8: live payment key, 24 characters, commit ${sha.slice(0, 9)}`);
  });

  it('finds a value in any letter case, and gives the length of the first of two on a line', () => {
    const sha = commit({ 'a.txt': `${FAKE.toUpperCase()}\n`, 'b.txt': `${FAKE} ${FAKE}00\n` });
    const r = scan();
    expectFound(r, `a.txt line 1: live payment key, 24 characters, commit ${sha.slice(0, 9)}`);
    expectNoPart(r.out, FAKE.toUpperCase());
    expect(r.out).toContain('  b.txt line 1: live payment key, 24 characters');
    expect(r.out).toContain('adds: 2.');
  });

  it('finds a value that a later commit of the pull request removed', () => {
    const sha = commit({ 'a.txt': `${FAKE}\n` });
    commit({ 'a.txt': 'gone\n' });
    const r = scan();
    expectFound(r, `a.txt line 1: live payment key, 24 characters, commit ${sha.slice(0, 9)}`);
    expect(r.out).toContain('adds: 1.');
  });

  it('finds a value in a branch that was merged into the pull request', () => {
    git('checkout', '-q', '-b', 'side');
    const sha = commit({ 'side.txt': `${FAKE}\n` });
    git('checkout', '-q', 'pr');
    commit({ 'a.txt': 'x\n' });
    git('merge', '-q', '--no-ff', '-m', 'm', 'side');
    expectFound(scan(), `side.txt line 1: live payment key, 24 characters, commit ${sha.slice(0, 9)}`);
  });

  it('finds a value in a branch without common history', () => {
    git('checkout', '-q', '--orphan', 'other');
    git('rm', '-rfq', '.');
    const sha = commit({ 'other.txt': `${FAKE}\n` });
    git('checkout', '-q', 'pr');
    git('merge', '-q', '--no-ff', '--allow-unrelated-histories', '-m', 'm', 'other');
    expectFound(scan(), `other.txt line 1: live payment key, 24 characters, commit ${sha.slice(0, 9)}`);
  });

  it('finds a value written while merging main into the pull request', () => {
    onMain(() => commit({ 'old.txt': 'main\n' }));
    commit({ 'a.txt': 'x\n' });
    git('merge', '-q', '--no-ff', '--no-commit', 'main');
    const sha = commit({ 'merged.txt': `${FAKE}\n` });
    commit({ 'merged.txt': 'gone\n' });
    expectFound(scan(), `merged.txt line 1: live payment key, 24 characters, commit ${sha.slice(0, 9)}`);
  });

  it('finds a value written while merging, also when its file name is hidden for one parent only', () => {
    const other = `${'sk'}_${'live'}_Hn4Vb8Yc1Jd6Gf3R`;
    const name = `n-${other.slice(-8)}.txt`;
    onMain(() => commit({ 'main.txt': `${other}\n` }));
    commit({ 'a.txt': 'x\n' });
    git('merge', '-q', '--no-ff', '--no-commit', 'main');
    const sha = commit({ [name]: `${FAKE}\n` });
    commit({ [name]: 'gone\n' });
    const r = scan();
    expectFound(r, `line 1: live payment key, 24 characters, commit ${sha.slice(0, 9)}`);
    expect(r.out).toContain('adds: 1.');
  });

  it('finds a value that is only in the merge result', () => {
    commit({ 'a.txt': 'x\n' });
    mergeCommit();
    put('result.txt', `${FAKE}\n`);
    git('add', '-A');
    git('commit', '-q', '--amend', '--no-edit');
    expectFound(runStep(), `result.txt line 1: live payment key, 24 characters, commit ${git('rev-parse', 'HEAD').slice(0, 9)}`);
  });

  it('does not report what main has already, also after merging main', () => {
    onMain(() => commit({ 'main.txt': `x\n${FAKE}\n` }));
    commit({ 'a.txt': 'x\n' });
    git('merge', '-q', '--no-ff', '-m', 'm', 'main');
    onMain(() => commit({ 'later.txt': `${FAKE}\n` }));
    expectClean(scan(), 2);
  });

  it('does not report a line that is only removed or moved with its file', () => {
    onMain(() => commit({ 'main.txt': `x\n${FAKE}\n`, 'moved.txt': `y\n${FAKE}\n` }));
    git('merge', '-q', '--ff-only', 'main');
    renameSync(join(repo, 'moved.txt'), join(repo, 'new-name.txt'));
    commit({ 'main.txt': 'x\n' });
    expectClean(scan());
  });

  it('finds a line added to a renamed file', () => {
    renameSync(join(repo, 'old.txt'), join(repo, 'new.txt'));
    const sha = commit({ 'new.txt': `one\ntwo\nthree\nfour\nfive\nsix\nseven\neight\n${FAKE}\n` });
    expectFound(scan(), `new.txt line 9: live payment key, 24 characters, commit ${sha.slice(0, 9)}`);
  });

  it('finds a value in the target of a link that replaces a file', () => {
    unlinkSync(join(repo, 'old.txt'));
    symlinkSync(FAKE, join(repo, 'old.txt'));
    const sha = commit();
    expectFound(scan(), `old.txt line 1: live payment key, 24 characters, commit ${sha.slice(0, 9)}`);
  });

  it('finds a value in a file that replaces a link', () => {
    onMain(() => { symlinkSync('x', join(repo, 'link')); commit(); });
    git('merge', '-q', '--ff-only', 'main');
    unlinkSync(join(repo, 'link'));
    const sha = commit({ link: `x\n${FAKE}\n` });
    expectFound(scan(), `link line 2: live payment key, 24 characters, commit ${sha.slice(0, 9)}`);
  });

  it.each<[string, Record<string, string | Buffer>]>([
    ['a file with NUL bytes', { 'a.dat': Buffer.from(`x\0\n${FAKE}\n`) }],
    ['a UTF-16 file', { 'a.dat': Buffer.from(`\ufeffx\n${FAKE}\n`, 'utf16le') }],
    ['a file marked as binary', { 'a.dat': `x\n${FAKE}\n`, '.gitattributes': '*.dat binary\n' }],
    ['a file without a last newline', { 'a.dat': `x\n${FAKE}` }],
    ['a file with NULs inside the value', { 'a.dat': Buffer.from(`x\n${FAKE.split('').join('\0')}\n`) }],
    ['a comment', { 'a.dat': `x\n# TODO ${FAKE}\n` }],
    ['a large change', { 'a.dat': `x\n${FAKE}\n${'some text of a large file\n'.repeat(400_000)}` }],
  ])('finds a value in %s', (_, files) => {
    const sha = commit(files);
    expectFound(scan(), `a.dat line 2: live payment key, 24 characters, commit ${sha.slice(0, 9)}`);
  });

  it('finds a Twilio account ID between NULs and hexadecimal text', () => {
    const id = `${'A'}C${hex.slice(0, 32)}`;
    const sha = commit({ 'a.dat': Buffer.from(`x\nabc\0${id}\0def\n`) });
    expectFound(scan(), `a.dat line 2: Twilio account ID, 34 characters, commit ${sha.slice(0, 9)}`, id);
  });

  it('reports two commits with the same file name under their own commit', () => {
    const first = commit({ 'a.txt': `${FAKE}\n` });
    const second = commit({ 'a.txt': `x\n${FAKE}\n${FAKE}\n` });
    const r = scan();
    expectFound(r, `a.txt line 1: live payment key, 24 characters, commit ${first.slice(0, 9)}`);
    expect(r.out).toContain(`commit ${second.slice(0, 9)}`);
  });

  it('works for a head that was rewritten after a force push', () => {
    commit({ 'a.txt': `${FAKE}\n` });
    git('reset', '-q', '--hard', 'main');
    commit({ 'a.txt': 'x\n' });
    expectClean(scan());
  });

  it('does not exempt a file name that git quotes', () => {
    widePatternOnMain();
    commit({ 'docs/migrations/\u00e9.json': `    "checksum": "${FINGERPRINT}",\n` });
    expectFound(scan(), 'line 1: Twilio account ID', FINGERPRINT);
  });

  it('keeps the fingerprint exemptions of the filter, in their own file only', () => {
    widePatternOnMain();
    commit({ [LOCK]: LOCK_LINE });
    expectClean(scan());
    git('checkout', '-q', 'pr');
    commit({ 'a.json': LOCK_LINE });
    expectFound(scan(), 'a.json line 1: Twilio account ID, 34 characters', FINGERPRINT);
  });
});

describe('secret scan of a pull request: its own scanner changes do not count', suite, () => {
  const replaced = {
    [FILTER]: 'process.stdin.resume();\nconsole.log(JSON.stringify({ done: true }));\n',
    [SCRIPT]: 'console.log("Secret scan finished: 1 commits, nothing found.");\n',
    [HOOK]: "SECRET_PATTERNS=(\n  'nothing'\n)\n",
  };

  it.each(Object.keys(replaced))('still finds a value when the pull request replaces %s', path => {
    commit({ [path]: replaced[path as keyof typeof replaced], 'a.txt': `${FAKE}\n` });
    expectFound(scan(), 'a.txt line 1: live payment key');
  });

  it.each([FILTER, SCRIPT, HOOK])('still finds a value when the pull request deletes %s', path => {
    git('rm', '-q', path);
    commit({ 'a.txt': `${FAKE}\n` });
    expectFound(scan(), 'a.txt line 1: live payment key');
  });

  it('still finds a value that the pull request itself exempts', () => {
    const filter = readFileSync(resolve(FILTER), 'utf-8').replace("function scanLine(raw, file) {", "function scanLine(raw, file) {\n  if (file === 'a.txt') return;");
    commit({ [FILTER]: filter, 'a.txt': `${FAKE}\n` });
    expectFound(scan(), 'a.txt line 1: live payment key');
  });

  it('passes a scanner change without a value, and uses it after it is on main', () => {
    const filter = readFileSync(resolve(FILTER), 'utf-8').replace("function scanLine(raw, file) {", "function scanLine(raw, file) {\n  if (file === 'a.txt') return;");
    commit({ [FILTER]: filter });
    expectClean(scan());
    onMain(() => git('merge', '-q', '--ff-only', 'pr'));
    commit({ 'a.txt': `${FAKE}\n` });
    expectClean(scan());
  });

  it('uses the scanner of the pull request while main does not run this scan', () => {
    onMain(() => commit({ [CI]: 'name: CI\n' }));
    commit({ [FILTER]: 'process.exit(0);\n' });
    expectNotFinished(scan(), NOT_READ);
    git('checkout', '-q', 'pr');
    commit({ [FILTER]: readFileSync(resolve(FILTER)), 'a.txt': `${FAKE}\n` });
    expectFound(scan(), 'a.txt line 1: live payment key');
  });
});

describe('secret scan of a pull request: not finished is a failure', suite, () => {
  const filterText = readFileSync(resolve(FILTER), 'utf-8');
  const hookText = readFileSync(resolve(HOOK), 'utf-8');

  it.each([
    ['is empty', ''],
    ['exits without reading', 'process.exit(0);\n'],
    ['is cut off', filterText.slice(0, filterText.indexOf('// Any error here'))],
    ['stops after a match', filterText.replace('  console.log(JSON.stringify({ done: true }));\n', '')],
    ['throws', 'throw new Error("x");\n'],
    ['does not parse', '<<<<<<< HEAD\n'],
    ['is killed', 'process.kill(process.pid, "SIGKILL");\n'],
    ['prints what it reads and fails', 'for await (const c of process.stdin) { process.stderr.write(c); throw new Error(String(c)); }\n'],
    ['finishes and then fails', 'for await (const c of process.stdin); console.log(JSON.stringify({ done: true })); process.exitCode = 2;\n'],
    ['adds text after its last line', 'for await (const c of process.stdin); console.log(JSON.stringify({ done: true }) + "\\nmore");\n'],
  ])('when the filter %s', (_, text) => {
    onMain(() => commit({ [FILTER]: text }));
    commit({ 'a.txt': `${FAKE}\n` });
    expectNotFinished(scan(), NOT_READ);
  });

  it('when the filter stops while a large change is sent to it', () => {
    onMain(() => commit({ [FILTER]: 'process.stdin.once("data", () => process.exit(0));\n' }));
    commit({ 'a.txt': `${FAKE}\n${'x\n'.repeat(4_000_000)}` });
    const r = scan();
    expectNotFinished(r, NOT_READ);
    expect(r.out.trimEnd().split('\n')).toHaveLength(1);
  });

  it.each([
    ['is missing', 'echo\n'],
    ['is empty', 'SECRET_PATTERNS=(\n\n)\n'],
    ['uses other quotes', hookText.replace("  're_[a-zA-Z0-9]{20,}'", '  "re_[a-zA-Z0-9]{20,}"')],
    ['holds a comment', hookText.replace("  'github_pat", "  # note\n  'github_pat")],
    ['is added to later', hookText.replace('\n)\n', "\n)\nSECRET_PATTERNS+=('x')\n")],
    ['is replaced later', hookText.replace('\n)\n', "\n)\nSECRET_PATTERNS=('x')\n")],
  ])('when the pattern list %s', (_, text) => {
    onMain(() => commit({ [HOOK]: text }));
    commit({ 'a.txt': `${FAKE}\n` });
    expectNotFinished(scan(), 'The list of patterns in .husky/pre-commit cannot be read.');
  });

  it('when a pattern is not valid', () => {
    onMain(() => commit({ [HOOK]: hookText.replace("'re_[a-zA-Z0-9]{20,}'", "'re_([a-zA-Z0-9]{20,}'") }));
    commit({ 'a.txt': `${FAKE}\n` });
    expectNotFinished(scan(), NOT_READ);
  });

  it.each([FILTER, HOOK])('when %s is missing on main', path => {
    onMain(() => { git('rm', '-q', path); commit(); });
    commit({ 'a.txt': `${FAKE}\n` });
    expectNotFinished(scan(), 'The secret scan did not finish: git show failed.');
  });

  it.each([
    ['is missing', null], ['is empty', ''], ['exits without reading', 'process.exit(0);\n'], ['throws', 'throw 1;\n'],
  ])('when the script on main %s', (_, text) => {
    onMain(() => {
      if (text === null) git('rm', '-q', SCRIPT);
      commit(text === null ? {} : { [SCRIPT]: text });
    });
    commit({ 'a.txt': `${FAKE}\n` });
    expectNotFinished(scan());
  });

  it('when HEAD is not a merge', () => {
    commit({ 'a.txt': 'x\n' });
    expectNotFinished(runStep(), 'HEAD is not the merge');
  });

  it('when the merge is of another head', () => {
    const old = commit({ 'a.txt': 'x\n' });
    commit({ 'b.txt': 'x\n' });
    mergeCommit();
    expectNotFinished(runStep({ PR_HEAD_SHA: old }), 'HEAD is not the merge');
    expectNotFinished(runStep({ PR_HEAD_SHA: '' }), 'HEAD is not the merge');
  });

  it('when the merge has three parents', () => {
    commit({ 'a.txt': 'x\n' });
    git('checkout', '-q', '-b', 'third', 'main');
    commit({ 'c.txt': 'x\n' });
    git('checkout', '-q', '--detach', 'main');
    git('merge', '-q', '--no-ff', '-m', 'm', 'pr', 'third');
    expectNotFinished(runStep(), 'HEAD is not the merge');
  });

  it('when the pull request has no commits', () => {
    onMain(() => commit({ 'main.txt': 'x\n' }));
    git('checkout', '-q', '--detach', git('commit-tree', 'main^{tree}', '-p', 'main', '-p', 'pr', '-m', 'm'));
    expectNotFinished(runStep(), 'The pull request has no commits');
  });

  it('when the history is not complete', () => {
    commit({ 'a.txt': 'x\n' });
    commit({ 'b.txt': 'x\n' });
    mergeCommit();
    const full = repo;
    const head = git('rev-parse', 'pr');
    repo = join(root, 'shallow');
    execFileSync('git', ['clone', '-q', '--depth', '2', '--no-single-branch', `file://${full}`, repo], { env: ENV, stdio: 'pipe' });
    git('branch', '-f', 'pr', head);
    expectNotFinished(runStep(), 'The history is not complete');
  });

  it.each([['diff', NOT_READ], ['rev-list', 'git rev-list failed']])('when git %s fails', (command, reason) => {
    commit({ 'a.txt': `${FAKE}\n` });
    mergeCommit();
    const bin = join(root, 'bin');
    mkdirSync(bin);
    const shim = `#!/bin/sh\nfor a in "$@"; do [ "$a" = ${command} ] && { echo "${FAKE}" >&2; exit 3; }; done\nexec "${join(git('--exec-path'), 'git')}" "$@"\n`;
    writeFileSync(join(bin, 'git'), shim, { mode: 0o755 });
    expectNotFinished(runStep({ PATH: `${bin}:${process.env.PATH}` }), reason);
  });
});

describe('secret scan of a pull request: output', suite, () => {
  const text = `x\n${FAKE}\n`;

  it.each([
    ['::error::note', '\\u{3a}\\u{3a}error\\u{3a}\\u{3a}note line 2'],
    ['a\n::error::note', 'line 2'],
    ['a##[error]b.txt', 'a\\u{23}\\u{23}[error]b.txt line 2'],
    ['a\r::stop-commands::b', 'line 2'],
    ['a\u001b[31m.txt', 'line 2'],
    ['a%0A::x.txt', 'a\\u{25}0A\\u{3a}\\u{3a}x.txt line 2'],
    ['caf\u00e9 \u202e.txt', 'line 2'],
    ['app/(auth)/[id]/page.tsx', '  app/(auth)/[id]/page.tsx line 2'],
  ])('shows the file name %j as plain text', (path, shown) => {
    commit({ [path]: text });
    const r = scan();
    expectFound(r, shown);
    expect(r.out).not.toMatch(/##\[|[^\n -~]/);
    expect(r.out.split('\n').filter(l => l.includes('::'))).toEqual([]);
    expect(r.out.trimEnd().split('\n')).toHaveLength(4);
  });

  it.each([
    ['the value', FAKE], ['the last part of the value', `x-${FAKE.slice(-6)}.txt`], ['the first part of the value', `x-${FAKE.slice(0, 6)}.txt`], ['another value', `${'gh'}p_${'b7Wq'.repeat(9)}`],
  ])('hides a file name that holds %s', (_, path) => {
    commit({ [path]: text });
    expectFound(scan(), '(file name hidden) line 2: live payment key', FAKE);
  });

  describe('hides a file name that holds a part of any value of the commit', () => {
    const second = `${'sk'}_${'live'}_Hn4Vb8Yc1Jd6Gf3R`;
    const word = 'Tz5Mq8Lw2Xk9';
    const assigned = `${'pass'}word = "${word}"`;

    it.each<[string, string, string, Record<string, string>, number]>([
      ['a second value of the same kind on the line', second.slice(-7), second, { NAME: `x\n${FAKE} ${second}\n` }, 1],
      ['the first of two values of the same kind', FAKE.slice(-7), second, { NAME: `x\n${FAKE} ${second}\n` }, 1],
      ['a value of another kind on the line', word.slice(2, 9), word, { NAME: `x\n${FAKE} ${assigned}\n` }, 2],
      ['a value of another kind, listed first', FAKE.slice(-6), word, { NAME: `x\n${assigned} ${FAKE}\n` }, 2],
      ['a value on a later line', second.slice(10, 18), second, { NAME: `x\n${FAKE}\ny\n${second}\n` }, 2],
      ['a value on an earlier line', FAKE.slice(10, 18), second, { NAME: `x\n${FAKE}\ny\n${second}\n` }, 2],
      ['a value in a file that comes later', word.slice(0, 6), word, { NAME: `x\n${FAKE}\n`, 'zz.txt': `${assigned}\n` }, 1],
      ['a value in a file that comes earlier', word.slice(-6), word, { '0.txt': `${assigned}\n`, NAME: `x\n${FAKE}\n` }, 1],
    ])('%s', (_, part, other, files, hidden) => {
      commit(Object.fromEntries(Object.entries(files).map(([name, content]) => [name.replace('NAME', `n-${part}.txt`), content])));
      const r = scan();
      expectFound(r, '(file name hidden) line 2');
      expectNoPart(r.out, other);
      expect(r.out.match(/\(file name hidden\)/g)).toHaveLength(hidden);
    });

    it.each([['a later', 0], ['an earlier', 1]])('a value in %s commit', (_, at) => {
      const name = `n-${second.slice(-8)}.txt`;
      const changes: Record<string, string>[] = [{ [name]: `x\n${FAKE}\n` }, { 'other.txt': `x\n${second}\n` }];
      if (at === 1) changes.reverse();
      for (const files of changes) commit(files);
      const r = scan();
      expectFound(r, '(file name hidden) line 2');
      expectNoPart(r.out, second);
      expect(r.out).toContain('  other.txt line 2: live payment key');
      expect(r.out).toContain('adds: 2.');
    });

    // password values; the name holds the value as a whole
    it.each([
      ['in another letter case', 'Tz5Mq8Lw2Xk9', 'n-tz5mq8lw2xk9.txt'],
      ['with accented letters', 'p\u00e4\u00dfw\u00f6rt', 'n-p\u00e4\u00dfw\u00f6rt.txt'],
      ['with accented letters in another case', 'P\u00c4SSW\u00d6RT', 'n-p\u00e4ssw\u00f6rt.txt'],
      ['with a backslash', 'Tz5\\Mq8\\Lw2', 'n-Tz5\\Mq8\\Lw2.txt'],
      ['in a name with a line break', 'Tz5Mq8Lw2Xk9', 'n\nTz5Mq8Lw2Xk9.txt'],
      ['over a tab', 'Tz5\tMq8', 'n-Tz5\tMq8.txt'],
      ['of five characters', 'Vq7Zk', 'n-Vq7Zk.txt'],
      ['of five characters in another case', 'Vq7Zk', 'n-vQ7zK.txt'],
      ['of one character', '~', 'n~.txt'],
    ])('a value %s', (_, value, name) => {
      commit({ [name]: `x\n${'pass'}word = "${value}"\n`, 'plain.md': `${FAKE}\n` });
      const r = scan();
      expectFound(r, `  (file name hidden) line 2: password, ${value.length} characters`);
      expect(r.out).toContain('  plain.md line 1: live payment key');
    });

    it('and shows a name that holds only a part of a short value', () => {
      commit({ 'n-Vq7Z.txt': `${'pass'}word = "Vq7Zk"\n` });
      expectFound(scan(), '  n-Vq7Z.txt line 1: password, 5 characters');
    });

    it('and shows a name that holds none', () => {
      commit({ 'plain-name.txt': `x\n${FAKE} ${second} ${assigned}\n`, [`n-${word}.txt`]: 'no value here\n' });
      const r = scan();
      expectFound(r, '  plain-name.txt line 2: live payment key, 24 characters');
      expect(r.out).toContain('  plain-name.txt line 2: password, 12 characters');
      expect(r.out).not.toContain('hidden');
    });
  });

  it('reports only what an exempt fingerprint on the line leaves', () => {
    widePatternOnMain();
    commit({ 'CHANGELOG.md': `SHA-256: \`${FINGERPRINT}\` ${FAKE}\n` });
    const r = scan();
    expectFound(r, 'CHANGELOG.md line 1: live payment key');
    expect(r.out).toContain('adds: 1.');
  });

  it('shortens a very long file name', () => {
    commit({ [`${'d'.repeat(200)}/${'e'.repeat(200)}.txt`]: text });
    expectFound(scan(), `${'e'.repeat(99)}... line 2`);
  });

  it('shows a name with a space as it is', () => {
    commit({ 'a b.txt': text });
    expectFound(scan(), '  a b.txt line 2: live payment key');
  });

  it('counts a very large number of matches', () => {
    commit({ 'a.txt': `${FAKE}\n`.repeat(200_000) });
    const r = scan();
    expectFound(r, 'adds: 200000.');
    expect(r.out).toContain('... and 199900 more');
  });

  it('shows 100 matches and counts the rest', () => {
    commit({ 'a.txt': `${FAKE}\n`.repeat(250) });
    const r = scan();
    expectFound(r, 'adds: 250.');
    expect(r.out).toContain('... and 150 more');
    expect(r.out.match(/^ {2}a\.txt line/gm)).toHaveLength(100);
  });

  it('the filter itself gives no value in its masked mode', () => {
    const diff = `diff --git a/a b/a\n--- /dev/null\n+++ b/a\n@@ -0,0 +1 @@\n+${FAKE}\n`;
    const r = spawnSync('node', [FILTER, '--masked', `${'sk'}_${'live'}_[a-zA-Z0-9]+`], { cwd: repo, input: diff, encoding: 'utf-8' });
    expectNoPart(r.stdout + r.stderr, FAKE);
    expect(r.stdout).toMatch(/^\{"file":"a","line":1,"pattern":0,"length":24,"id":"[0-9a-f]{64}"\}\n\{"done":true\}\n$/);
  });

  it('the script itself ends with an error code after a match and when it does not finish', () => {
    commit({ 'a.txt': text });
    const run = () => spawnSync('node', [SCRIPT, 'HEAD', git('rev-parse', 'pr')], { cwd: repo, env: ENV, encoding: 'utf-8' });
    expect(run()).toMatchObject({ status: 1, stdout: expect.stringContaining('did not finish') });
    mergeCommit();
    expect(run()).toMatchObject({ status: 1, stdout: expect.stringContaining('Values are not shown') });
  });

  it('leaves no value in the files it writes', () => {
    commit({ 'a.txt': text });
    expectFound(scan(), 'a.txt line 2');
    for (const file of ['base-ci.yml', 'secret-scan-pr.mjs', 'secret-scan.txt']) expectNoPart(readFileSync(join(root, 'temp', file), 'utf-8'), FAKE.slice(8));
  });
});
