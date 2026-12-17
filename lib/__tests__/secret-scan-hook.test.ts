import { execFileSync, spawnSync } from 'child_process';
import { copyFileSync, cpSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { dirname, join, resolve } from 'path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';

/**
 * Runs the real pre-commit hook and filter script on real `git commit`s in a temporary repository.
 * Every secret-like value is fake and put together at runtime, so this file passes the scan itself.
 */

const HOOK = '.husky/pre-commit';
const FILTER = 'scripts/filter-secret-scan-false-positives.mjs';
const GUARD = 'scripts/agent-guard-rails.mjs';
const LOCK = 'scripts/release-v3/lock.json';
const FAKE = `${'sk'}_${'live'}_abcdef1234567890`;
const FINGERPRINT = `${'a'}c${'001122334455667788aabbccddeeff00'}112233445566778899aabbccddeeff`;
const LOCK_LINE = `    "predicted_sha256": "${FINGERPRINT}",\n`;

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
let repo: string;
const git = (...args: string[]) => execFileSync('git', args, { cwd: repo, env: ENV, encoding: 'utf-8', stdio: 'pipe' });

function put(path: string, content: string | Buffer) {
  mkdirSync(dirname(join(repo, path)), { recursive: true });
  writeFileSync(join(repo, path), content);
}

/** Stages everything and commits with the hook on. */
function commit(files: Record<string, string | Buffer> = {}) {
  for (const [path, content] of Object.entries(files)) put(path, content);
  git('add', '-A');
  const r = spawnSync('git', ['commit', '-q', '--allow-empty', '-m', 'x'], { cwd: repo, env: ENV, encoding: 'utf-8' });
  return { ok: r.status === 0, out: r.stdout + r.stderr };
}

function expectFound(r: { ok: boolean; out: string }, where: string) {
  expect(r.out).toContain('Potential secrets detected');
  expect(r.out).toContain(where);
  expect(r.ok).toBe(false);
}

function expectClean(r: { ok: boolean; out: string }) {
  expect(r.out).toBe('');
  expect(r.ok).toBe(true);
}

const tempDir = () => realpathSync(mkdtempSync(join(tmpdir(), 'secret-scan-')));

beforeAll(() => {
  repo = template = tempDir();
  git('init', '-q');
  for (const file of [HOOK, FILTER, GUARD]) {
    mkdirSync(dirname(join(repo, file)), { recursive: true });
    copyFileSync(resolve(file), join(repo, file));
  }
  put('.gitignore', '.hooks/\n');
  put('old.txt', 'one\ntwo\nthree\nfour\nfive\nsix\nseven\neight\n');
  git('add', '-A');
  git('commit', '-q', '-m', 'base');
  // the way husky starts the hook
  mkdirSync(join(repo, '.hooks'));
  writeFileSync(join(repo, '.hooks/pre-commit'), '#!/usr/bin/env sh\nsh -e .husky/pre-commit "$@"\n', { mode: 0o755 });
  git('config', 'core.hooksPath', '.hooks');
});

beforeEach(() => {
  repo = tempDir();
  cpSync(template, repo, { recursive: true });
});

afterAll(() => rmSync(template, { recursive: true, force: true }));
afterEach(() => rmSync(repo, { recursive: true, force: true }));

describe('pre-commit hook: patterns', { timeout: 60_000 }, () => {
  const a = (n: number) => 'a1B2c3D4e5'.repeat(9).slice(0, n);
  const hex = 'a1b2c3d4e5f6'.repeat(6);
  const key = (kind: string, end = '') => `-----${'BEGIN'} ${kind}${'PRIVATE'} KEY${end}-----`;
  const q = (name: string, rest: string) => name.replace('.', '') + rest;
  const samples: [string, string][] = [
    ['live payment key', FAKE],
    ['test payment key', `${'sk'}_${'test'}_${a(20)}`],
    ['restricted live key', `${'rk'}_${'live'}_${a(20)}`],
    ['restricted test key', `${'rk'}_${'test'}_${a(20)}`],
    ['organisation key', `${'sk'}_${'org'}_live_${a(20)}`],
    ['signed token', `${'eyJ'}hbGci${a(20)}`],
    ['private key', key('')],
    ['RSA private key', key('RSA ')],
    ['EC private key', key('EC ')],
    ['DSA private key', key('DSA ')],
    ['OpenSSH private key', key('OPENSSH ')],
    ['PGP private key block', key('PGP ', ' BLOCK')],
    ['password, double quotes', q('pass.word', ` = "${a(9)}"`)],
    ['password, single quotes, no spaces', q('PASS.WORD', `='${a(9)}'`)],
    ['password, tab', q('pass.word', `\t=\t'${a(9)}'`)],
    ['passwd', q('pass.wd', ` = '${a(9)}'`)],
    ['pwd', q('p.wd', ` = '${a(9)}'`)],
    ['secret_key', q('secret.', `_key = '${a(9)}'`)],
    ['api_key', q('api.', `_key = '${a(9)}'`)],
    ['auth_token', q('auth.', `_token = '${a(9)}'`)],
    ['Bearer', q('Bear.er', ` ${a(24)}`)],
    ['service role key', `SUPABASE_SERVICE_ROLE_${'KEY'}=${a(9)}`],
    ['Resend', `${'r'}e_${a(24)}`],
    ['Twilio', `${'A'}C${hex.slice(0, 32)}`],
    ['SendGrid', `${'S'}G.${a(22)}.${a(43)}`],
    ['Google', `${'AIza'}Sy${a(33)}`],
    ['GitHub ghp', `${'gh'}p_${a(36)}`],
    ['GitHub gho', `${'gh'}o_${a(36)}`],
    ['GitHub fine-grained', `${'github'}_pat_${a(24)}`],
    ['Supabase', `${'sb'}p_${a(40)}`],
  ];

  it.each([samples.slice(0, 14), samples.slice(14)])('blocks every sample, each in its own file', (...chunk) => {
    const r = commit(Object.fromEntries(chunk.map(([name, text]) => [`${name}.txt`, `first\nx ${text}\n`])));
    expect(chunk.filter(([name]) => !r.out.includes(`${name}.txt`)).map(([name]) => name)).toEqual([]);
    expectFound(r, 'Potential');
  });

  it('has a sample for each pattern', () => {
    const list = readFileSync(HOOK, 'utf-8').split('SECRET_PATTERNS=(')[1].split('\n)')[0];
    const patterns = [...list.matchAll(/^\s*'(.*)'$/gm)].map(m => new RegExp(m[1], 'i'));
    expect(patterns).toHaveLength(23);
    for (const p of patterns) expect(samples.filter(([, text]) => p.test(text)).length, p.source).toBeGreaterThan(0);
    expect(list).not.toContain('[[:');
  });

  it('lets ordinary code and the hook\'s own pattern list through', () => {
    expectClean(commit({
      'a.ts': [
        'const password = form.get(name);', `const pass${'word'} = '';`, 'if (pwd === other) return;', 'api_key: string;',
        'headers: { Authorization: `Bearer ${token}` }', 'msg.body.slice(0, 1024)', '# heading', '// TODO later', '++count;', '',
      ].join('\n'),
      'copy-of-hook.txt': readFileSync(HOOK),
    }));
  });

  it('lets a commit through that only removes a matching line', () => {
    put('old.txt', `${FAKE}\n`);
    git('add', '-A');
    git('-c', 'core.hooksPath=/dev/null', 'commit', '-q', '-m', 'x');
    expectClean(commit({ 'old.txt': 'gone\n' }));
  });
});

describe('pre-commit hook: Twilio account ID', { timeout: 30_000 }, () => {
  const hex = '0123456789abcdef'.repeat(2);
  const id = `${'A'}C${hex}`;
  const places: [string, string][] = [
    ['alone', id], ['single quotes', `'${id}'`], ['double quotes', `"${id}"`], ['back quotes', `\`${id}\``],
    ['after =', `SID=${id}`], ['after = with spaces', `sid = ${id};`], ['after :', `sid: ${id}`], ['after : without space', `sid:${id},`],
    ['JSON', `{"accountSid":"${id}","x":1}`], ['YAML list', `  - ${id} # note`], ['shell', `export SID=${id} && run`],
    ['URL path', `https://api.example.com/2010-04-01/Accounts/${id}/Messages.json`], ['URL query', `?AccountSid=${id}&x=1`],
    ['URL end', `https://example.com/${id}`], ['user part of a URL', `https://${id}:x@example.com`],
    ['URL-encoded =', `AccountSid%3D${id}%26x`], ['URL-encoded /', `Accounts%2F${id}%2FMessages`], ['URL-encoded quote', `%22${id}%22`],
    ['JSON-escaped =', `"a\\u003d${id}\\u0026b"`], ['after \\n', `"line\\n${id}\\n"`], ['after \\t', `"\\t${id}"`], ['after \\b', `/\\b${id}\\b/`],
    ['after \\x3d', `'\\x3d${id}'`], ['after \\0', `'\\0${id}\\0'`],
    ['after \\a', `'\\a${id}'`], ['after \\c', `'\\c${id}'`], ['after \\d', `/\\d${id}/`], ['after \\e', `'\\e${id}'`], ['after \\f', `'\\f${id}'`],
    ['after \\33', `'\\33${id}'`], ['after \\075', `'\\075${id}'`],
    ['brackets', `(${id})[${id}]{${id}}<${id}>`], ['full stop', `The account is ${id}.`], ['comma and semicolon', `x,${id};y`],
    ['underscores', `sid_${id}_old`], ['hyphens', `sid-${id}-old`], ['after another letter', `x${id}`], ['before another letter', `${id}x`],
    ['tab', `a\t${id}\tb`], ['carriage return', `a\r${id}\r`], ['non-breaking space', `a\u00a0${id}\u00a0b`], ['accented letters', `\u00e9${id}\u00e9`],
    ['lower case', `"ac${hex}"`], ['upper case', `"AC${hex.toUpperCase()}"`], ['mixed case', `"Ac${hex.slice(0, 16)}${hex.slice(16).toUpperCase()}"`],
    ['next to a fingerprint', `${FINGERPRINT} ${id}`], ['two on a line, the first longer', `${id}0 ${id}`],
  ];

  it.each([places.slice(0, 14), places.slice(14, 30), places.slice(30)])('blocks an ID that stands alone, each place in its own file', (...chunk) => {
    const r = commit(Object.fromEntries(chunk.map(([, text], i) => [`f${i}.txt`, `first\n${text}\n`])));
    expect(chunk.filter((_, i) => !r.out.includes(`f${i}.txt: +`)).map(([name]) => name)).toEqual([]);
    expectFound(r, 'f0.txt');
  });

  it.each([
    ['no newline at the end', Buffer.from(`x\n${id}`)], ['NULs inside', Buffer.from(`x ${id.split('').join('\0')} y\n`)],
    ['a NUL before it and hexadecimal text on both sides', Buffer.from(`abc\0${id}\0def\n`)], ['a NUL after it', Buffer.from(`SID=${id}\0AUTH=x\n`)],
    ['two of them with a NUL between', Buffer.from(`${id}\0${id}\n`)],
    ['UTF-16 LE', Buffer.from(`\ufeffx "${id}"\n`, 'utf16le')], ['UTF-16 BE', Buffer.from(`\ufeffx "${id}"\n`, 'utf16le').swap16()],
    ['Windows line ends', Buffer.from(`x\r\n${id}\r\n`)],
  ])('blocks it in a file with %s', (_, content) => {
    expectFound(commit({ 'a.txt': content }), 'a.txt');
  });

  it('lets a longer or shorter hexadecimal text through', () => {
    expectClean(commit({
      'a.txt': [
        FINGERPRINT, `"${FINGERPRINT}",`, FINGERPRINT.toUpperCase(), FINGERPRINT.slice(0, 40), `${FINGERPRINT.slice(30)}${FINGERPRINT}`,
        `${id}0`, `${id}f`, `${id}F`, `0${id}`, `9${id}`, `a${id}`, `F${id}`, `f${id}f`, id.slice(0, -1), `${id.slice(0, -1)}g`, `sha256:${FINGERPRINT}`,
        `%3D${FINGERPRINT}`, `\\x3d${FINGERPRINT}`, `\\n${FINGERPRINT}`, '',
      ].join('\n'),
    }));
  });
});

describe('pre-commit hook: payment test keys', { timeout: 30_000 }, () => {
  const a = (n: number) => 'q7W2z9K4x1'.repeat(30).slice(0, n);
  const key = (kind: string, rest: string) => `const k = '${kind}_${'test'}_${rest}';`;

  it('blocks every real form', () => {
    const forms: [string, string][] = [
      ['20 characters', key('sk', a(20))], ['21 characters', key('sk', a(21))],
      ['Stripe, 24 characters', key('sk', a(24))], ['Stripe, 99 characters', key('sk', `51${a(97)}`)], ['Stripe, 247 characters', key('sk', a(247))],
      ['Paystack, 40 hexadecimal characters', key('sk', '0123456789abcdef0123'.repeat(2))],
      ['Stripe restricted', key('rk', `51${a(97)}`)], ['restricted, 20 characters', key('rk', a(20))],
      ['underscores inside', key('sk', `51Ab_${a(8)}_${a(12)}`)], ['underscores inside, restricted', key('rk', `51Ab_${a(8)}_${a(12)}`)],
      ['upper case', key('SK', a(24)).toUpperCase()], ['after a letter', key('xsk', a(24))], ['end of line', `K=${'sk'}_${'test'}_${a(24)}`],
    ];
    const r = commit(Object.fromEntries(forms.map(([, text], i) => [`f${i}.txt`, `${text}\n`])));
    expect(forms.filter((_, i) => !r.out.includes(`f${i}.txt: +`)).map(([name]) => name)).toEqual([]);
    expectFound(r, 'f0.txt');
  });

  it('lets a shorter sample through', () => {
    expectClean(commit({
      'a.txt': [key('sk', a(19)), key('sk', 'a'), key('sk', ''), key('sk', 'abc_def'), key('sk', `${a(19)}-${a(19)}`), key('rk', a(19)), ''].join('\n'),
    }));
  });

  // Live keys have no minimum length; an organisation key has 20 characters after sk_org, its type
  // (if it shows one) included.
  it.each([['sk', 'live', 1], ['rk', 'live', 1], ['sk', 'org', 20], ['sk', 'org_live', 15], ['sk', 'org_test', 15]])('blocks a %s %s key in every place and from its shortest length', (prefix, type, shortest) => {
    const k = (n: number) => `${prefix}_${type}_${a(n)}`;
    const places = [
      k(shortest), k(24), k(99), k(247), `'${k(24)}'`, `"${k(24)}"`, `KEY=${k(24)}`, `key: ${k(24)}`, `{"key":"${k(24)}","x":1}`,
      `curl https://api.example.com -u ${k(24)}:`, `?key=${k(24)}&x=1`, `key%3D${k(24)}`, `(${k(24)}).`, `x${k(24)}`,
      k(24).toUpperCase(), `a\r${k(24)}`, Buffer.from(k(24).split('').join('\0')), Buffer.from(`\ufeff${k(24)}\n`, 'utf16le'),
    ];
    const r = commit(Object.fromEntries(places.map((text, i) => [`f${i}.txt`, text])));
    expect(places.map((_, i) => i).filter(i => !r.out.includes(`f${i}.txt: +`))).toEqual([]);
    expectFound(r, 'f0.txt');
  });

  it('lets a prefix without a key, and names that only look alike, through', () => {
    const join = (...parts: string[]) => parts.join('_');
    expectClean(commit({
      'a.txt': [
        join('rk', 'live', ''), join('sk', 'org', ''), join('sk', 'org', a(19)), join('sk', 'org', 'live', a(14)), join('sk', 'org', 'test', a(14)),
        join('sk', 'org', `${a(19)}-${a(19)}`), join('sk', 'org', 'id', 'abc'),
        join('rk', 'prod', a(24)), join('rk', 'liv', a(24)), join('pk', 'live', a(24)), 'const rk = 1;', '',
      ].join('\n'),
    }));
  });
});

describe('pre-commit hook: every added line is read', { timeout: 60_000 }, () => {
  it.each([
    ['starts with ++', `++ ${FAKE}\n`],
    ['starts with ++ and a path', `++ b/${FAKE}\n`],
    ['starts with --', `-- ${FAKE}\n`],
    ['starts with #', `# ${FAKE}\n`],
    ['is a TODO comment', `// TODO ${FAKE}\n`],
    ['is a FIXME comment', `// FIXME ${FAKE}\n`],
    ['starts with @@', `@@ -1 +1 @@ ${FAKE}\n`],
    ['follows a line like a hunk header', `@@ -0,0 +1,0 @@\n${FAKE}\n`],
    ['follows a line like a file start', `diff --git a/x b/x\n${FAKE}\n`],
    ['starts with a backslash', `\\ No newline at end of file ${FAKE}\n`],
    ['has a carriage return before it', `x\r${FAKE}\n`],
    ['ends with CRLF', `x\r\n${FAKE}\r\n`],
    ['has U+2028 before it', `x\u2028${FAKE}\n`],
    ['has U+2029 before it', `x\u2029${FAKE}\n`],
    ['has U+0085 before it', `x\u0085${FAKE}\n`],
    ['has the text \\c before it', `x \\c ${FAKE}\n`],
    ['has the text \\n before it', `x \\n${FAKE}\n`],
    ['comes after a line with the text \\c', `x \\c\n${FAKE}\n`],
    ['has no newline at the end', `x\n${FAKE}`],
    ['comes after an empty line', `\n\n${FAKE}\n`],
    ['comes after many lines', `${'x\n'.repeat(20_000)}${FAKE}\n`],
    ['has a NUL in the file', Buffer.from(`x\0\n${FAKE}\n`)],
    ['has a NUL where the pattern has a space', Buffer.from(`${'Bear'}er\0${'q7W2z9K4x1'.repeat(3)}\n`)],
    ['has NULs inside', Buffer.from(`${FAKE.split('').join('\0')}\n`)],
    ['is UTF-16 LE', Buffer.from(`\ufeffx\n${FAKE}\n`, 'utf16le')],
    ['is UTF-16 BE', Buffer.from(`\ufeffx\n${FAKE}\n`, 'utf16le').swap16()],
    ['has bytes that are not UTF-8', Buffer.concat([Buffer.from([0xff, 0xfe, 0x80]), Buffer.from(`${FAKE}\n`)])],
  ])('blocks a line that %s', (_, content) => {
    expectFound(commit({ 'a.txt': content }), 'a.txt');
  });

  it('shows the whole line, also after a carriage return', () => {
    const r = commit({ 'a.txt': `x\r${FAKE}\n` });
    expect(r.out).toContain(`a.txt: +x?${FAKE}`);
  });

  it('blocks a line added to a renamed file', () => {
    renameSync(join(repo, 'old.txt'), join(repo, 'new.txt'));
    expectFound(commit({ 'new.txt': `one\ntwo\nthree\nfour\nfive\nsix\nseven\neight\n${FAKE}\n` }), 'new.txt');
  });

  it('blocks a line in a file that replaces a link', () => {
    git('rm', '-q', 'old.txt');
    symlinkSync('x', join(repo, 'old.txt'));
    expectClean(commit());
    unlinkSync(join(repo, 'old.txt'));
    expectFound(commit({ 'old.txt': `${FAKE}\n` }), 'old.txt');
  });

  it('lets a rename without new lines through', () => {
    put('old.txt', `one\n${FAKE}\n`);
    git('add', '-A');
    git('-c', 'core.hooksPath=/dev/null', 'commit', '-q', '-m', 'x');
    renameSync(join(repo, 'old.txt'), join(repo, 'new.txt'));
    expectClean(commit());
  });

  it.each(['-diff', 'binary', '-text', 'diff=hide'])('blocks a line in a file marked "%s"', mark => {
    git('config', 'diff.hide.textconv', 'true');
    git('config', 'diff.hide.binary', 'true');
    git('config', 'diff.hide.command', 'true');
    expectFound(commit({ '.gitattributes': `*.dat ${mark}\n`, 'a.dat': `${FAKE}\n` }), 'a.dat');
  });

  it.each([
    ['color.ui', 'always'], ['diff.noprefix', 'true'], ['diff.mnemonicPrefix', 'true'], ['diff.external', 'true'],
    ['diff.renames', 'copies'], ['diff.renames', 'false'], ['diff.interHunkContext', '9'], ['diff.relative', 'true'],
    ['diff.suppressBlankEmpty', 'true'], ['core.quotePath', 'false'], ['diff.dstPrefix', '+++ '],
  ])('blocks a line with the git setting %s=%s', (name, value) => {
    put('old.txt', `one\n\n${FAKE}\ntwo\n\nthree\nfour\nfive\nsix\n\nseven\neight ${FAKE}\n`);
    git('config', name, value);
    expectFound(commit({ [LOCK]: LOCK_LINE }), 'old.txt');
  });

  it('reads a diff with blank unchanged lines between changes', () => {
    expectClean(commit({ 'b.txt': 'a\n\nb\n' }));
    git('config', 'diff.interHunkContext', '9');
    git('config', 'diff.suppressBlankEmpty', 'true');
    expectClean(commit({ 'b.txt': 'c\n\nd\n' }));
    expectFound(commit({ 'b.txt': `e\n\n${FAKE}\n` }), 'b.txt');
  });

  it.each(['.husky/other', 'x.husky/a.txt'])('blocks a line in %s alone', path => {
    expectFound(commit({ [path]: `${FAKE}\n` }), path);
  });

  it('counts every match and shows twenty', () => {
    const r = commit({ 'a.txt': `${FAKE}\n`.repeat(3000) });
    expectFound(r, 'a.txt');
    expect(r.out).toContain('... and 2980 more matches');
    expect(r.out.split(FAKE)).toHaveLength(21);
  });
});

describe('pre-commit hook: a fingerprint exemption belongs to its own file', { timeout: 60_000 }, () => {
  const prose = `SHA-256: \`${FINGERPRINT}\`\n`;

  // No pattern of the hook matches a bare fingerprint; a wide one here shows what the exemptions do.
  beforeEach(() => {
    put(HOOK, readFileSync(HOOK, 'utf-8').replace('SECRET_PATTERNS=(\n', "SECRET_PATTERNS=(\n  'AC[0-9a-f]{32}'\n"));
    git('add', '-A');
    git('-c', 'core.hooksPath=/dev/null', 'commit', '-q', '-m', 'wide pattern');
  });

  it('still exempts the release lock, migration evidence and labelled fingerprints', () => {
    expectClean(commit({
      [LOCK]: `{\n${LOCK_LINE}}\n`,
      'docs/migrations/manifest.json': `    "checksum": "${FINGERPRINT}",\n`,
      'docs/migrations/evidence/batch-01.json': `    "154": "${FINGERPRINT}"\r\n`,
      'changelog/unreleased/2026-12-01-x.md': prose,
      'CHANGELOG.md': `\n${prose}`,
    }));
  });

  it('still exempts it with another change in the same file', () => {
    commit({ [LOCK]: '{\n  "a": 1,\n  "b": 2,\n  "c": 3\n}\n' });
    expectClean(commit({ [LOCK]: `{\n${LOCK_LINE}  "a": 1,\n  "b": 4,\n${LOCK_LINE}  "c": 3\n}\n` }));
  });

  it.each([
    ['file header', `++ b/${LOCK}`], ['file start', `diff --git a/${LOCK} b/${LOCK}`], ['hunk header', '@@ -0,0 +1,0 @@'],
  ])('does not read a line like a %s as one', (_, line) => {
    expectFound(commit({ 'a.txt': `${line}\n++ b/${LOCK}\n${LOCK_LINE}` }), 'a.txt: +');
  });

  it.each(['\r', '\u2028'])('does not read text after %j as a file header', mark => {
    expectFound(commit({ 'a.txt': `x${mark}+++ b/${LOCK}${mark}\n${LOCK_LINE}` }), 'a.txt: +');
  });

  it.each(['scripts/release-v3/lock\u00e9.json', 'scripts/release-v3/lock"x.json', 'scripts/release-v3/lock\t.json', 'z.txt', 'z z.txt'])(
    'does not carry over to the next file %j', path => {
      expectFound(commit({ [LOCK]: LOCK_LINE, [path]: LOCK_LINE }), 'Potential');
    });

  it.each([
    ['docs/migrations/a b.json', 'checksum'], ['docs/migrations/\u00e9.json', 'checksum'], [`${LOCK}\n`, 'predicted_sha256'],
  ])('does not cover the file name %j', (path, key) => {
    expectFound(commit({ [path]: `    "${key}": "${FINGERPRINT}",\n` }), 'Potential');
  });

  it.each(['diff.noprefix', 'diff.mnemonicPrefix'])('with the git setting %s, covers only its own file', name => {
    git('config', name, 'true');
    expectClean(commit({ [LOCK]: LOCK_LINE }));
    expectFound(commit({ [`b/${LOCK}`]: LOCK_LINE }), `b/${LOCK}`);
  });

  it('does not follow a file renamed away from an exempt name', () => {
    expectClean(commit({ [LOCK]: `{\n  "a": 1,\n  "b": 2,\n  "c": 3\n}\n` }));
    renameSync(join(repo, LOCK), join(repo, 'scripts/release-v3/other.json'));
    expectFound(commit({ 'scripts/release-v3/other.json': `{\n${LOCK_LINE}  "a": 1,\n  "b": 2,\n  "c": 3\n}\n` }), 'other.json');
  });

  it.each([
    ['a carriage return', `    "predicted_sha256": "${FINGERPRINT}",\r${FAKE}\n`],
    ['U+2028', `    "predicted_sha256": "${FINGERPRINT}",\u2028${FAKE}\n`],
    ['a NUL', Buffer.from(`    "predicted_sha256": "${FINGERPRINT}"\0,\n`)],
  ])('does not cover a line with %s', (_, content) => {
    expectFound(commit({ [LOCK]: content }), LOCK);
  });
});

describe('pre-commit hook: .env files', { timeout: 60_000 }, () => {
  it.each(['.env', 'admin/.env.local', '\u00e9/.env', 'a"b/.env'])('blocks %s', path => {
    const r = commit({ [path]: 'A=1\n' });
    expect(r.out).toContain('Attempted to commit .env file(s)');
    expect(r.ok).toBe(false);
  });

  it('blocks a file renamed to .env', () => {
    renameSync(join(repo, 'old.txt'), join(repo, '.env'));
    const r = commit();
    expect(r.out).toContain('Attempted to commit .env file(s)');
    expect(r.ok).toBe(false);
  });

  it('blocks a .env file that replaces a link', () => {
    symlinkSync('x', join(repo, '.env'));
    git('add', '-A');
    git('-c', 'core.hooksPath=/dev/null', 'commit', '-q', '-m', 'x');
    unlinkSync(join(repo, '.env'));
    const r = commit({ '.env': 'A=1\n' });
    expect(r.out).toContain('Attempted to commit .env file(s)');
    expect(r.ok).toBe(false);
  });

  it('allows .env.example, and deleting a .env file', () => {
    expectClean(commit({ '.env.example': 'A=\n' }));
    put('.env', 'A=1\n');
    git('add', '-A');
    git('-c', 'core.hooksPath=/dev/null', 'commit', '-q', '-m', 'x');
    rmSync(join(repo, '.env'));
    expectClean(commit());
  });
});

describe('pre-commit hook: machine-only paths', { timeout: 60_000 }, () => {
  it.each(['.serena/project.yml', 'artifacts/run/RESULTS.md', '.claude/settings.local.json', '.claude/worktrees/x/a.ts',
    'scripts/__tests__/.reduced-integration/a.json', '.playwright-mcp/a.png', '.agents/skills/source-command-review/SKILL.md'])('blocks %s', path => {
    // Forced, so an ignore list on the machine (or in the repository) cannot keep the file out.
    put(path, 'x\n');
    git('add', '-f', '--', path);
    const r = commit();
    expect(r.out).toContain('machine-only paths are staged');
    expect(r.out).toContain(path);
    expect(r.ok).toBe(false);
  });

  it('lets an edit to a file main already tracks under a machine-only path through, as CI does', () => {
    put('artifacts/old.md', 'x\n');
    git('add', '-f', '--', 'artifacts/old.md');
    git('-c', 'core.hooksPath=/dev/null', 'commit', '-q', '-m', 'x');
    put('artifacts/old.md', 'y\n');
    git('add', '--', 'artifacts/old.md');
    const r = commit();
    expect(r.out).not.toContain('machine-only');
    expect(r.ok).toBe(true);
  });

  it('lets shared agent files through', () => {
    expectClean(commit({ '.claude/settings.json': '{}\n', '.agents/skills/requirements/SKILL.md': 'x\n', 'docs/agents/REFERENCE.md': 'x\n' }));
  });
});

describe('pre-commit hook: a scan that does not finish blocks the commit', { timeout: 60_000 }, () => {
  it.each([
    ['is missing', null], ['throws', 'throw new Error("x")\n'], ['does not parse', '<<<<<<< HEAD\n'],
    ['stops with an error code', 'process.exit(3)\n'], ['is killed', 'process.kill(process.pid, "SIGKILL")\n'],
  ])('when the filter %s', (_, script) => {
    if (script === null) rmSync(join(repo, FILTER));
    else put(FILTER, script);
    const r = commit({ 'a.txt': 'x\n' });
    expect(r.out).toContain('secret scan did not finish');
    expect(r.ok).toBe(false);
  });

  it('when git cannot show the changes', () => {
    const realGit = join(git('--exec-path').trim(), 'git');
    const shim = `#!/bin/sh\ncase "$*" in *--text*) exit 1;; esac\nexec "${realGit}" "$@"\n`;
    writeFileSync(join(repo, '.hooks/git'), shim, { mode: 0o755 });
    writeFileSync(join(repo, '.hooks/pre-commit'), '#!/bin/sh\nPATH="$PWD/.hooks:$PATH" sh -e .husky/pre-commit\n');
    const r = commit({ 'a.txt': 'x\n' });
    expect(r.out).toContain('secret scan did not finish');
    expect(r.ok).toBe(false);
  });

  it('when a pattern is not valid', () => {
    put(HOOK, readFileSync(HOOK, 'utf-8').replace("'re_[a-zA-Z0-9]{20,}'", "'re_([a-zA-Z0-9]{20,}'"));
    const r = commit({ 'a.txt': 'x\n' });
    expect(r.out).toContain('secret scan did not finish');
    expect(r.ok).toBe(false);
  });

  it.each([
    ['ends inside a hunk', '+++ b/a\n@@ -0,0 +1,2 @@\n+x\n'],
    ['has an unknown line inside a hunk', '+++ b/a\n@@ -0,0 +1 @@\nx\n+x\n'],
    ['has more removed lines than its header says', '+++ b/a\n@@ -0,0 +1,2 @@\n-x\n+x\n+x\n'],
    ['is a combined diff', '+++ b/a\n@@@ -1 -1 +1 @@@\n++x\n'],
    ['shows a file as binary', 'diff --git a/a b/a\nBinary files a/a and b/a differ\n'],
  ])('filter: error code when the diff %s', (_, diff) => {
    expect(spawnSync('node', [FILTER, 'zzz'], { input: diff }).status).not.toBe(0);
  });

  it('gives no advice to skip the hook', () => {
    expect(commit({ 'a.txt': FAKE }).out).not.toContain('verify');
    expect(readFileSync(HOOK, 'utf-8')).not.toContain('no-verify');
  });
});

describe('pre-commit hook: a merge commit made after resolving a conflict', { timeout: 60_000 }, () => {
  /** Two branches change the same line of old.txt; stops with the conflict open (the way `git merge` leaves it). */
  function conflict() {
    git('checkout', '-q', '-b', 'side');
    put('old.txt', 'one\nSIDE\nthree\nfour\nfive\nsix\nseven\neight\n');
    put('side.txt', 'only on the side\n');
    git('add', '-A');
    git('commit', '-q', '-m', 'side', '--no-verify');
    git('checkout', '-q', '-');
    put('old.txt', 'one\nMAIN\nthree\nfour\nfive\nsix\nseven\neight\n');
    git('add', '-A');
    git('commit', '-q', '-m', 'main', '--no-verify');
    expect(() => git('merge', '-q', '--no-verify', 'side')).toThrow();
  }
  const mergeCommit = () => {
    git('add', '-A');
    const r = spawnSync('git', ['commit', '-q', '--no-edit'], { cwd: repo, env: ENV, encoding: 'utf-8' });
    return { ok: r.status === 0, out: r.stdout + r.stderr };
  };

  it('is read and let through without a match', () => {
    conflict();
    put('old.txt', 'one\nBOTH\nthree\nfour\nfive\nsix\nseven\neight\n');
    expectClean(mergeCommit());
    expect(git('rev-list', '--parents', '-n', '1', 'HEAD').trim().split(' ')).toHaveLength(3);
  });

  it('is blocked when the resolution adds a match', () => {
    conflict();
    put('old.txt', `one\n${FAKE}\nthree\nfour\nfive\nsix\nseven\neight\n`);
    const r = mergeCommit();
    expectFound(r, 'old.txt');
    expect(git('rev-list', '--parents', '-n', '1', 'HEAD').trim().split(' ')).toHaveLength(2);
  });

  it('is blocked when the scan does not finish', () => {
    conflict();
    put(FILTER, 'throw new Error("x")\n');
    put('old.txt', 'one\nBOTH\nthree\nfour\nfive\nsix\nseven\neight\n');
    const r = mergeCommit();
    expect(r.out).toContain('secret scan did not finish');
    expect(r.ok).toBe(false);
    expect(git('rev-list', '--parents', '-n', '1', 'HEAD').trim().split(' ')).toHaveLength(2);
  });

  it('is read through a backslash in the text, as `sh` echo would break it', () => {
    conflict();
    put('old.txt', 'one\nconst s = "a\\nb\\\\c\\t";\nthree\nfour\nfive\nsix\nseven\neight\n');
    expectClean(mergeCommit());
  });
});
