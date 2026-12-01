#!/usr/bin/env node
/**
 * Secret scan of a pull request, run by the "Secret scanning" job in .github/workflows/ci.yml.
 *
 * Usage: node secret-scan-pr.mjs <scanner commit> <pull request head commit>
 * HEAD must be the merge commit GitHub made for the pull request: its first parent is the base
 * branch, its second parent the head of the pull request.
 *
 * Reads the lines added by every commit of the pull request (a line added and removed again is
 * still public) and by the pull request as a whole. A merge commit counts with the lines that none
 * of its parents has. Patterns and filter are those of the pre-commit hook, taken from the scanner
 * commit, so a pull request is not checked by its own version of them.
 *
 * Prints file, line number, kind of secret, length and commit. Never a value or a line of a file.
 * Exit code 0 and the last line "Secret scan finished: ..." mean that all of it was read and nothing
 * was found. Everything else is a failure.
 */
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const HOOK = '.husky/pre-commit';
const FILTER = 'scripts/filter-secret-scan-false-positives.mjs';
const EMPTY_TREE = '4b825dc642cb6eb9a060e54bf8d69288fbee4904';
const DIFF = ['-c', 'core.quotePath=true', 'diff', '-U0', '--text', '--find-renames', '--diff-filter=d',
  '--no-color', '--no-ext-diff', '--no-textconv', '--src-prefix=a/', '--dst-prefix=b/'];
const SHOWN = 100;

// Names for the fixed text a pattern starts with (without a last "_" or "="). A pattern that is not
// here is named by its number.
const KINDS = {
  sk_live: 'live payment key', sk_test: 'test payment key', rk_live: 'restricted live key', rk_test: 'restricted test key',
  sk_org: 'organisation key', eyJhbGci: 'signed token (JWT)', '-----BEGIN': 'private key',
  password: 'password', passwd: 'passwd', pwd: 'pwd', secret_key: 'secret key', api_key: 'API key', auth_token: 'auth token',
  Bearer: 'bearer token', SUPABASE_SERVICE_ROLE_KEY: 'Supabase service role key', re: 'Resend key', AC: 'Twilio account ID',
  SG: 'SendGrid key', AIzaSy: 'Google key', ghp: 'GitHub token', gho: 'GitHub OAuth token',
  github_pat: 'GitHub fine-grained token', sbp: 'Supabase access token',
};

/** A failure with a fixed text of ours, safe to print. */
class Stop extends Error {}

function git(...args) {
  const r = spawnSync('git', args, { encoding: 'utf8', maxBuffer: 256 * 1024 * 1024 });
  if (r.status !== 0) throw new Stop(`git ${args[0]} failed`);
  return r.stdout;
}

function readPatterns(hook) {
  const parts = hook.split('SECRET_PATTERNS');
  const list = /^=\(\n([\s\S]*?)\n\)\n/.exec(parts[1] ?? '');
  if (!list || /^\+?=/.test(parts[2] ?? '')) throw new Stop(`The list of patterns in ${HOOK} cannot be read`);
  return list[1].split('\n').map(line => {
    const quoted = /^\s*'([^']+)'$/.exec(line);
    if (!quoted) throw new Stop(`The list of patterns in ${HOOK} cannot be read`);
    return quoted[1];
  });
}

function kind(pattern, index) {
  return KINDS[/^(-----)?\w+/.exec(pattern)?.[0].replace(/_$/, '')] ?? `pattern ${index + 1}`;
}

/** Matches in the lines that `to` has and `from` does not have, for each pair of commits. */
async function scan(pairs, filterFile, patterns) {
  const filter = spawn(process.execPath, [filterFile, '--masked', ...patterns], { stdio: ['pipe', 'pipe', 'ignore'] });
  filter.stdin.on('error', () => {}); // a filter that stops early is seen by its exit code
  const filterClosed = once(filter, 'close');
  let output = '';
  filter.stdout.setEncoding('utf8').on('data', chunk => { output += chunk; });
  let read = true;
  let diff;
  filter.on('close', () => diff?.stdout.destroy()); // git must not wait for a filter that stopped early
  for (const [from, to] of pairs) {
    diff = spawn('git', [...DIFF, from, to, '--'], { stdio: ['ignore', 'pipe', 'ignore'] });
    if (filter.exitCode !== null || filter.signalCode !== null) diff.stdout.destroy();
    diff.stdout.pipe(filter.stdin, { end: false });
    const [code] = await once(diff, 'close');
    if (code !== 0) read = false;
  }
  filter.stdin.end();
  const [filterCode] = await filterClosed;
  const lines = output.trimEnd().split('\n');
  if (!read || filterCode !== 0 || lines.pop() !== '{"done":true}') {
    throw new Stop('The changes could not be read to the end');
  }
  return lines.map(line => JSON.parse(line));
}

/** Printable text that cannot start a workflow command or a new line. */
function safe(name) {
  if (name === null) return '(file name hidden)';
  const text = name.replace(/[^A-Za-z0-9 ._/@+()[\]-]/gu, c => `\\u{${c.codePointAt(0).toString(16)}}`);
  return text.length > 300 ? `${text.slice(0, 300)}...` : text;
}

async function main(dir) {
  const [scanner, prHead] = process.argv.slice(2);
  const [head, base, second, ...more] = git('rev-list', '--parents', '-n', '1', 'HEAD').trim().split(' ');
  if (second !== prHead || more.length > 0) throw new Stop('HEAD is not the merge of the base branch and the pull request head');
  if (git('rev-parse', '--is-shallow-repository').trim() !== 'false') throw new Stop('The history is not complete');

  const patterns = readPatterns(git('show', `${scanner}:${HOOK}`));
  const filterFile = join(dir, 'filter.mjs');
  writeFileSync(filterFile, git('show', `${scanner}:${FILTER}`));

  const commits = git('rev-list', '--parents', '--reverse', prHead, `^${base}`).trim().split('\n').filter(Boolean);
  if (commits.length === 0) throw new Stop('The pull request has no commits');

  const key = f => `${f.id}\0${f.line}\0${f.pattern}\0${f.length}`;
  const found = [];
  for (const line of commits) {
    const [commit, ...parents] = line.split(' ');
    const pair = [parents[0] ?? EMPTY_TREE, commit];
    let matches = await scan([pair], filterFile, patterns);
    for (const parent of parents.slice(1)) {
      if (matches.length === 0) break;
      const others = new Set((await scan([[parent, commit]], filterFile, patterns)).map(key));
      matches = matches.filter(f => others.has(key(f)));
    }
    for (const f of matches) found.push({ ...f, pair });
  }
  // The pull request as a whole; a match that is listed with its own commit is not listed again
  const same = f => `${f.id}\0${f.pattern}\0${f.length}`;
  const listed = new Set(found.map(same));
  const pair = [base, head];
  for (const f of await scan([pair], filterFile, patterns)) if (!listed.has(same(f))) found.push({ ...f, pair });

  if (found.length > 0) {
    // All these changes together, so a name that holds part of a value of another commit is hidden too
    const names = new Map((await scan([...new Set(found.map(f => f.pair))], filterFile, patterns)).map(f => [f.id, f.file]));
    console.log(`Possible secrets in the lines this pull request adds: ${found.length}. Values are not shown.`);
    for (const f of found.slice(0, SHOWN)) {
      console.log(`  ${safe(names.get(f.id) ?? null)} line ${f.line}: ${kind(patterns[f.pattern], f.pattern)}, ${f.length} characters, commit ${f.pair[1].slice(0, 9)}`);
    }
    if (found.length > SHOWN) console.log(`  ... and ${found.length - SHOWN} more`);
    console.log('A real secret: replace it at its provider first, it is public. Then remove it from the branch.');
    console.log(`Not a secret: reword the line in that commit (tests: build the value at runtime), or propose a narrow exemption in ${FILTER}.`);
    process.exitCode = 1;
    return;
  }
  console.log(`Secret scan finished: ${commits.length} commits, nothing found.`);
}

const dir = mkdtempSync(join(tmpdir(), 'secret-scan-pr-'));
try {
  await main(dir);
} catch (error) {
  console.log(`The secret scan did not finish: ${error instanceof Stop ? error.message : 'unexpected error'}.`);
  process.exitCode = 1;
} finally {
  rmSync(dir, { recursive: true, force: true });
}
