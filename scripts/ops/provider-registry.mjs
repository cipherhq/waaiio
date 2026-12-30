#!/usr/bin/env node
/**
 * Outside-change registry scan (issue #1664 F6, F7; slice 2).
 *
 *   node scripts/ops/provider-registry.mjs check   # CI: fail on unregistered values in non-test source
 *   node scripts/ops/provider-registry.mjs list    # print the generated file list for every registry entry
 *
 * Pure text scan of the files git tracks. No network, no dependencies.
 * - Detects Meta Graph API versions, Anthropic model IDs (quoted string literals only, so a model
 *   named in a comment is not "use") and Stripe API versions.
 * - A value found only in test files is listed but never fails the check.
 * - The registry file, this script and the test fixtures are not scanned.
 */
import { readFileSync, existsSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

export const REGISTRY_PATH = 'docs/ops/provider-registry.json';
export const SCAN_EXTENSIONS = ['.ts', '.tsx', '.js', '.jsx', '.mjs', '.cjs'];
export const EXCLUDED_PATHS = [
  REGISTRY_PATH,
  'scripts/ops/provider-registry.mjs',
];
export const EXCLUDED_PREFIXES = ['scripts/ops/__tests__/fixtures/'];

const PROVIDERS = new Set(['meta', 'anthropic', 'stripe', 'paystack']);
export const KINDS = new Set(['graph-api-version', 'anthropic-model', 'stripe-api-version', 'unversioned-api']);
// Kinds the scan can find in code. `unversioned-api` entries carry no value.
const SCANNED_KINDS = new Set(['graph-api-version', 'anthropic-model', 'stripe-api-version']);
// Kinds where two entries (different settings) may carry the same value.
const SHARED_VALUE_KINDS = new Set(['stripe-api-version']);

const STRIPE_VERSION = String.raw`\d{4}-\d{2}-\d{2}(?:\.[a-z]+)?`;
export const DETECTORS = [
  // https://graph.facebook.com/v22.0/...
  { kind: 'graph-api-version', re: /graph\.facebook\.com\/(v\d+\.\d+)/g },
  // process.env.META_GRAPH_API_VERSION || 'v22.0'
  { kind: 'graph-api-version', re: /META_GRAPH_API_VERSION\s*(?:\|\||\?\?)\s*['"`](v\d+\.\d+)['"`]/g },
  // const GRAPH_API_VERSION = 'v22.0'
  { kind: 'graph-api-version', re: /GRAPH_(?:API_)?VERSION\s*[:=]\s*['"`](v\d+\.\d+)['"`]/g },
  // window.FB.init({ ..., version: 'v22.0' })
  { kind: 'graph-api-version', re: /FB\.init\([^)]*?\bversion\s*:\s*['"`](v\d+\.\d+)['"`]/g },
  // 'claude-haiku-4-5-20251001', "claude-sonnet-5-6", `claude-3-5-haiku-20241022`
  {
    kind: 'anthropic-model',
    re: /['"`](claude-(?:(?:opus|sonnet|haiku|fable|mythos|instant)-[0-9][a-z0-9.-]*|[0-9][a-z0-9.-]*))['"`]/g,
  },
  // 'Stripe-Version': '2024-06-20'
  { kind: 'stripe-api-version', re: new RegExp(String.raw`Stripe-Version['"\`]?\s*[:,]\s*['"\`](${STRIPE_VERSION})['"\`]`, 'gi') },
  // new Stripe(key, { apiVersion: '2024-06-20' })
  { kind: 'stripe-api-version', re: new RegExp(String.raw`apiVersion\s*:\s*['"\`](${STRIPE_VERSION})['"\`]`, 'g') },
];

export function isTestPath(path) {
  return (
    /(^|\/)(__tests__|__shortest__|__mocks__|e2e|tests?)\//.test(path) ||
    /\.(test|spec)\.[cm]?[jt]sx?$/.test(path)
  );
}

export function isScannedPath(path) {
  if (!SCAN_EXTENSIONS.some((ext) => path.endsWith(ext))) return false;
  if (EXCLUDED_PATHS.includes(path)) return false;
  if (EXCLUDED_PREFIXES.some((prefix) => path.startsWith(prefix))) return false;
  return true;
}

/** Every {kind, value} found in one file's text (duplicates removed). */
export function scanText(text) {
  const found = new Map();
  for (const { kind, re } of DETECTORS) {
    re.lastIndex = 0;
    for (const match of text.matchAll(re)) {
      const value = match[1];
      found.set(`${kind}\u0000${value}`, { kind, value });
    }
  }
  return [...found.values()];
}

export function trackedFiles(root) {
  const res = spawnSync('git', ['ls-files', '-z'], { cwd: root, encoding: 'utf8', maxBuffer: 256 * 1024 * 1024 });
  if (res.status !== 0) throw new Error(`git ls-files failed in ${root}: ${res.stderr || res.error}`);
  return res.stdout.split('\0').filter(Boolean);
}

/**
 * Scan files (relative to root). Returns Map key "kind\0value" -> { kind, value, source: [], test: [] },
 * file lists sorted.
 */
export function scanFiles(root, files) {
  const results = new Map();
  for (const file of files) {
    if (!isScannedPath(file)) continue;
    const full = join(root, file);
    if (!existsSync(full)) continue;
    const text = readFileSync(full, 'utf8');
    for (const { kind, value } of scanText(text)) {
      const key = `${kind}\u0000${value}`;
      if (!results.has(key)) results.set(key, { kind, value, source: [], test: [] });
      results.get(key)[isTestPath(file) ? 'test' : 'source'].push(file);
    }
  }
  for (const r of results.values()) {
    r.source.sort();
    r.test.sort();
  }
  return results;
}

export function loadRegistry(root) {
  return JSON.parse(readFileSync(join(root, REGISTRY_PATH), 'utf8'));
}

/** Shape errors in the registry itself. */
export function validateRegistry(registry) {
  const errors = [];
  if (!registry || !Array.isArray(registry.entries)) return ['registry: "entries" must be an array'];
  const ids = new Set();
  const values = new Set();
  registry.entries.forEach((e, i) => {
    const at = `entry ${i} (${e && e.id ? e.id : 'no id'})`;
    if (!e || typeof e !== 'object') return errors.push(`${at}: must be an object`);
    if (typeof e.id !== 'string' || !e.id) errors.push(`${at}: "id" is required`);
    else if (ids.has(e.id)) errors.push(`${at}: duplicate id`);
    else ids.add(e.id);
    if (!PROVIDERS.has(e.provider)) errors.push(`${at}: "provider" must be one of ${[...PROVIDERS].join(', ')}`);
    if (!KINDS.has(e.kind)) errors.push(`${at}: "kind" must be one of ${[...KINDS].join(', ')}`);
    if (!(e.value === null || (typeof e.value === 'string' && e.value))) errors.push(`${at}: "value" must be a string or null`);
    if (e.kind === 'unversioned-api' && e.value !== null) errors.push(`${at}: an unversioned-api entry has value null`);
    // Stripe's account default and webhook endpoint are separate settings that may share one
    // API version, so only those entries may repeat a value; every other kind stays unique.
    if (typeof e.value === 'string' && !SHARED_VALUE_KINDS.has(e.kind)) {
      const key = `${e.kind}\u0000${e.value}`;
      if (values.has(key)) errors.push(`${at}: value "${e.value}" is registered twice`);
      values.add(key);
    }
    if (!Array.isArray(e.keywords) || e.keywords.length === 0 || e.keywords.some((k) => typeof k !== 'string' || !k.trim())) {
      errors.push(`${at}: "keywords" must be a non-empty list of words`);
    }
    if (typeof e.deadline !== 'string' || !(e.deadline === 'none announced' || e.deadline === 'UNVERIFIED' || /^\d{4}-\d{2}-\d{2}$/.test(e.deadline))) {
      errors.push(`${at}: "deadline" must be YYYY-MM-DD, "none announced" or "UNVERIFIED"`);
    }
    if (typeof e.checked !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(e.checked)) errors.push(`${at}: "checked" must be YYYY-MM-DD`);
    if (typeof e.source_url !== 'string' || !e.source_url.startsWith('https://')) errors.push(`${at}: "source_url" must be an https URL`);
    if (e.config !== undefined && (!Array.isArray(e.config) || e.config.some((c) => typeof c !== 'string'))) {
      errors.push(`${at}: "config" must be a list of strings`);
    }
  });
  return errors;
}

/**
 * Compare a scan with the registry.
 * errors: registry shape problems + values used in non-test source with no entry (these fail CI).
 * warnings: values only in tests with no entry; registered values the scan no longer finds.
 */
export function compare(registry, results) {
  const errors = validateRegistry(registry);
  const warnings = [];
  const registered = new Set(
    (registry.entries || []).filter((e) => typeof e.value === 'string').map((e) => `${e.kind}\u0000${e.value}`),
  );
  for (const [key, r] of results) {
    if (registered.has(key)) continue;
    if (r.source.length > 0) {
      errors.push(
        `unregistered ${r.kind} "${r.value}" in non-test source: ${r.source.join(', ')} — add an entry to ${REGISTRY_PATH} (issue #1664 F6)`,
      );
    } else {
      warnings.push(`unregistered ${r.kind} "${r.value}" in test files only (not a failure): ${r.test.join(', ')}`);
    }
  }
  for (const e of registry.entries || []) {
    if (typeof e.value !== 'string' || !SCANNED_KINDS.has(e.kind)) continue;
    if (!results.has(`${e.kind}\u0000${e.value}`)) warnings.push(`registered ${e.kind} "${e.value}" (${e.id}) is no longer found in the code`);
  }
  return { errors, warnings };
}

/** Generated file list per registry entry (F6). */
export function listEntries(registry, results) {
  return (registry.entries || []).map((e) => {
    const r = typeof e.value === 'string' ? results.get(`${e.kind}\u0000${e.value}`) : undefined;
    return { id: e.id, provider: e.provider, kind: e.kind, value: e.value, source: r ? r.source : [], test: r ? r.test : [] };
  });
}

export function run(root, argv, files) {
  const mode = argv[0] || 'check';
  if (mode !== 'check' && mode !== 'list') {
    console.error(`usage: provider-registry.mjs [check|list] (got "${mode}")`);
    return 2;
  }
  const registry = loadRegistry(root);
  const candidates = files || trackedFiles(root);
  // A scan that reads no file proves nothing (wrong folder, git failure), so `check` fails on it.
  const scannedCount = candidates.filter((f) => isScannedPath(f) && existsSync(join(root, f))).length;
  if (mode === 'check' && scannedCount === 0) {
    console.error('error: the scan found no source files to read');
    console.error('provider registry check FAILED (1 error(s))');
    return 1;
  }
  const results = scanFiles(root, candidates);
  if (mode === 'list') {
    console.log(JSON.stringify(listEntries(registry, results), null, 2));
    return 0;
  }
  const { errors, warnings } = compare(registry, results);
  for (const w of warnings) console.log(`warning: ${w}`);
  for (const entry of listEntries(registry, results)) {
    if (entry.value) console.log(`${entry.id}: ${entry.source.length} source file(s), ${entry.test.length} test file(s)`);
  }
  if (errors.length > 0) {
    for (const e of errors) console.error(`error: ${e}`);
    console.error(`provider registry check FAILED (${errors.length} error(s))`);
    return 1;
  }
  console.log('provider registry check OK');
  return 0;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const root = fileURLToPath(new URL('../..', import.meta.url));
  process.exitCode = run(root, process.argv.slice(2));
}
