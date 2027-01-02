#!/usr/bin/env node
/**
 * Decides whether a CI run needs the PostgreSQL jobs (Owner decision 2027-01-01, coordinator chat).
 *
 * Prints `run_db=true|false` and a reason, and writes both to $GITHUB_OUTPUT when it is set.
 * Every event other than pull_request runs everything. On a pull request the database jobs are
 * skipped only when no changed file:
 *   1. matches the always-run list below;
 *   2. is a file that ci.yml, or a CI script it runs, names; or
 *   3. is reached, through static or dynamic imports, from a database test: every *.pg.test.* and
 *      *-db.test.* file in the repository (some jobs find them with a glob), and every test file
 *      that ci.yml or a CI script names.
 *
 * It fails open: a missing base or head, a failed diff, an empty diff, an import that cannot be
 * resolved, a file that cannot be read, or any error at all means run_db=true.
 *
 * Usage: node scripts/ci/db-scope.mjs --event <name> --base <sha> --head <sha>
 */
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, appendFileSync, statSync } from 'node:fs';
import { dirname, join, normalize } from 'node:path';
import { fileURLToPath } from 'node:url';

/** Paths that always run the database jobs. Matched against repository-relative paths. */
export const ALWAYS_RUN = [
  /^supabase\//,
  /^docs\/ops\//,
  // Data that tests and CI tools open by path rather than import (#1807 reviews A and B): no import
  // edge leads to these, so the closure alone would miss them.
  /\.sql$/,
  /^docs\/migrations\//,
  /^lib\/release-gate\//,
  /(^|\/)__tests__\/(.*\/)?fixtures\//,
  /(^|\/)__tests__\/.*\.(json|sql|txt|csv|ya?ml|snap|md|html|xml)$/,
  /-db\.test\.[cm]?[jt]sx?$/,
  /\.pg\.test\.[cm]?[jt]sx?$/,
  /^scripts\//,
  /^\.github\//,
  /^package(-lock)?\.json$/,
  /^\.nvmrc$/,
  /^(vitest|vite|next|playwright)\.config\.[cm]?[jt]s$/,
  /^tsconfig[^/]*\.json$/,
  /^lib\/payments\//,
  // Authorization surface (P0 security ACL tests), listed explicitly as well as through imports.
  /^app\/api\//,
  /^middleware[^/]*$/,
  /^lib\/supabase\//,
  /^lib\/auth\//,
  /^lib\/security\//,
  /^lib\/(.*\/)?[^/]*(auth|rls|acl|permission|tenant|authori[sz]|guard)[^/]*$/i,
];

const EXTENSIONS = ['', '.ts', '.tsx', '.js', '.mjs', '.cjs', '.json', '/index.ts', '/index.tsx', '/index.js', '/index.mjs'];
const IMPORT_PATTERNS = [
  /\bfrom\s+['"]([^'"]+)['"]/g,
  /\bimport\s+['"]([^'"]+)['"]/g,
  /\bimport\(\s*['"]([^'"]+)['"]\s*\)/g,
  /\brequire\(\s*['"]([^'"]+)['"]\s*\)/g,
];
/** A mocked module brings in no code unless it exists (importOriginal), so an unresolvable one is ignored. */
const MOCK_PATTERN = /\bvi\.(?:mock|doMock|importActual)\(\s*['"]([^'"]+)['"]/g;
/** A dynamic import whose target is computed cannot be followed, so it fails open. */
const COMPUTED_IMPORT = /\bimport\(\s*(?=\S)[^'"\s]/g;

/** Repository paths that ci.yml names (any token that looks like a file path with an extension). */
export function namedInCi(ciText) {
  const out = new Set();
  for (const m of ciText.matchAll(/(?<![\w@$./-])(\.?\/?[A-Za-z0-9_@[\]().-]+(?:\/[A-Za-z0-9_@[\]().-]+)+\.(?:[cm]?[jt]sx?|sql|json|sh|ya?ml|md))\b/g)) {
    out.add(normalize(m[1].replace(/^\.\//, '')));
  }
  return out;
}

/**
 * True when the match at `index` sits inside a string literal or a comment on its line, as in a
 * source-text test: expect(src).not.toContain("from '@/lib/old'"). Such text is not an import.
 */
export function insideStringOrComment(text, index) {
  const lineStart = text.lastIndexOf('\n', index - 1) + 1;
  const prefix = text.slice(lineStart, index);
  if (/^\s*(\/\/|\*|\/\*)/.test(prefix) || prefix.includes('//')) return true;
  const unescaped = (q) => (prefix.match(new RegExp(`(?<!\\\\)${q}`, 'g')) || []).length;
  return unescaped('"') % 2 === 1 || unescaped("'") % 2 === 1 || unescaped('`') % 2 === 1;
}

const isTestFile = (p) => /\.(test|spec)\.[cm]?[jt]sx?$/.test(p);
const isDbTestFile = (p) => /(\.pg|-db)\.test\.[cm]?[jt]sx?$/.test(p);
const isCiScript = (p) => /^scripts\/(ci[-/.]|.*\.(sh|mjs|cjs|js)$)/.test(p);

/**
 * Every path named by ci.yml or by a CI script it reaches: scripts named in ci.yml, every
 * scripts/ci* file, and the scripts those name, to a fixed point. Returns null if one cannot be read.
 */
export function namedPaths(ciText, repoFiles, fs) {
  const named = namedInCi(ciText);
  const queue = [...named, ...repoFiles.filter((p) => /^scripts\/ci[-/]/.test(p))].filter(isCiScript);
  const read = new Set();
  while (queue.length) {
    const script = queue.pop();
    if (read.has(script) || !fs.exists(script)) continue;
    read.add(script);
    let text;
    try { text = fs.read(script); } catch { return null; }
    for (const p of namedInCi(text)) {
      if (!named.has(p)) { named.add(p); if (isCiScript(p)) queue.push(p); }
    }
  }
  return named;
}

/**
 * Every repository file reachable from the seeds. Returns { files } or { unresolved: <reason> }.
 * `fs` is injectable for tests: { exists(path) -> bool, read(path) -> string }.
 */
export function importClosure(seeds, fs) {
  const seen = new Set();
  const queue = [...seeds];
  while (queue.length) {
    const file = queue.pop();
    if (seen.has(file)) continue;
    seen.add(file);
    if (!/\.[cm]?[jt]sx?$/.test(file)) continue; // json and other assets have no imports
    let text;
    try { text = fs.read(file); } catch { return { unresolved: `cannot read ${file}` }; }
    for (const m of text.matchAll(COMPUTED_IMPORT)) {
      if (!insideStringOrComment(text, m.index)) return { unresolved: `computed dynamic import in ${file}` };
    }
    for (const pattern of [...IMPORT_PATTERNS, MOCK_PATTERN]) {
      for (const m of text.matchAll(pattern)) {
        const spec = m[1];
        let base;
        // The admin app (admin/tsconfig.json) maps @/ to admin/src/; the main app maps it to the root.
        if (spec.startsWith('@/')) base = (file.startsWith('admin/') ? 'admin/src/' : '') + spec.slice(2);
        else if (spec.startsWith('.')) base = normalize(join(dirname(file), spec));
        else continue; // a package, not a repository file
        const hit = EXTENSIONS.map((ext) => base + ext).find((p) => fs.exists(p));
        if (!hit) {
          if (pattern === MOCK_PATTERN || insideStringOrComment(text, m.index)) continue;
          return { unresolved: `cannot resolve '${spec}' from ${file}` };
        }
        if (!seen.has(hit)) queue.push(hit);
      }
    }
  }
  return { files: seen };
}

/** Every repository-style path (a/b.ext) written in the closure's code files, or null if one cannot be read. */
export function literalPaths(files, fs) {
  const out = new Set();
  for (const file of files) {
    if (!/\.[cm]?[jt]sx?$/.test(file)) continue;
    let text;
    try { text = fs.read(file); } catch { return null; }
    for (const p of namedInCi(text)) out.add(p);
  }
  return out;
}

/**
 * The decision. `changedFiles` is null when the diff could not be read.
 * Returns { runDb: boolean, reason: string }.
 */
export function decide({ event, changedFiles, ciText, fs }) {
  let repoFiles;
  if (event !== 'pull_request') return { runDb: true, reason: `event ${event || '(none)'} always runs everything` };
  if (!Array.isArray(changedFiles)) return { runDb: true, reason: 'changed files unavailable' };
  if (changedFiles.length === 0) return { runDb: true, reason: 'empty diff' };
  if (typeof ciText !== 'string' || ciText.length === 0) return { runDb: true, reason: 'ci.yml unreadable' };
  const changed = changedFiles.map((p) => normalize(p));

  const always = changed.find((p) => ALWAYS_RUN.some((re) => re.test(p)));
  if (always) return { runDb: true, reason: `always-run path: ${always}` };

  try { repoFiles = fs.list(); } catch { repoFiles = null; }
  if (!Array.isArray(repoFiles) || repoFiles.length === 0) return { runDb: true, reason: 'repository file list unavailable' };

  const named = namedPaths(ciText, repoFiles, fs);
  if (!named) return { runDb: true, reason: 'a CI script could not be read' };
  const direct = changed.find((p) => named.has(p));
  if (direct) return { runDb: true, reason: `named in ci.yml or a CI script: ${direct}` };

  const seeds = [...new Set([
    ...[...named].filter((p) => isTestFile(p) && fs.exists(p)),
    ...repoFiles.filter(isDbTestFile),
  ])];
  if (seeds.length === 0) return { runDb: true, reason: 'no database test files found' };
  const closure = importClosure(seeds, fs);
  if (!closure.files) return { runDb: true, reason: closure.unresolved };
  const reached = changed.find((p) => closure.files.has(p));
  if (reached) return { runDb: true, reason: `imported by a CI test: ${reached}` };

  // A CI test or the code it loads may also read a repository file by path (readFileSync of
  // 'lib/bot/flows/scheduling.flow.ts'), which is not an import. Any repository path it names counts.
  const literal = literalPaths(closure.files, fs);
  if (!literal) return { runDb: true, reason: 'a CI test could not be read for file paths' };
  const read = changed.find((p) => literal.has(p));
  if (read) return { runDb: true, reason: `named by path in a CI test: ${read}` };

  return { runDb: false, reason: `no database-relevant change in ${changed.length} file(s)` };
}

function arg(name) {
  const i = process.argv.indexOf(`--${name}`);
  return i > 0 ? process.argv[i + 1] : undefined;
}

// Git quotes a path with unusual characters ("\303\251.sql") unless core.quotePath is off, and a quoted path
// would match no rule (Graphify 5120388830). NUL-separated, unquoted output gives each path exactly as stored.
const GIT_PLAIN = ['-c', 'core.quotePath=false'];
const splitNul = (out) => out.split('\0').filter(Boolean);

export function changedFilesFromGit(base, head, cwd = process.cwd()) {
  if (!base || !head || /^0+$/.test(base)) return null;
  try {
    return splitNul(execFileSync('git', [...GIT_PLAIN, 'diff', '--name-only', '--no-renames', '-z', `${base}...${head}`], { cwd, encoding: 'utf8' }));
  } catch {
    return null;
  }
}

export function listFilesFromGit(cwd = process.cwd()) {
  return splitNul(execFileSync('git', [...GIT_PLAIN, 'ls-files', '-z'], { cwd, encoding: 'utf8' }));
}

export function main() {
  let result;
  try {
    const root = process.cwd();
    const fs = {
      exists: (p) => { try { return statSync(join(root, p)).isFile(); } catch { return false; } },
      read: (p) => readFileSync(join(root, p), 'utf8'),
      list: () => listFilesFromGit(root),
    };
    const ciPath = join(root, '.github/workflows/ci.yml');
    result = decide({
      event: arg('event'),
      changedFiles: arg('event') === 'pull_request' ? changedFilesFromGit(arg('base'), arg('head')) : [],
      ciText: existsSync(ciPath) ? readFileSync(ciPath, 'utf8') : '',
      fs,
    });
  } catch (error) {
    result = { runDb: true, reason: `error: ${error && error.message ? error.message : String(error)}` };
  }
  const line = `run_db=${result.runDb}`;
  console.log(line);
  console.log(`reason=${result.reason}`);
  if (process.env.GITHUB_OUTPUT) appendFileSync(process.env.GITHUB_OUTPUT, `${line}\nreason=${result.reason.replace(/\n/g, ' ')}\n`);
  return result;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === normalize(process.argv[1])) main();
