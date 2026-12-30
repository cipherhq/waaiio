/**
 * Outside-change registry scan: scripts/ops/provider-registry.mjs (issue #1664 F6, F7).
 * Runs the real script functions against the real registry, the real repository and temporary files.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, copyFileSync, rmSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import {
  REGISTRY_PATH,
  scanText,
  scanFiles,
  isTestPath,
  isScannedPath,
  loadRegistry,
  validateRegistry,
  compare,
  listEntries,
  trackedFiles,
  run,
  // @ts-expect-error — plain .mjs module without types
} from '../provider-registry.mjs';

const REPO = join(__dirname, '..', '..', '..');
const FIXTURE = join(__dirname, 'fixtures', 'unregistered-values.ts');
const CODE_GLOBS = ['*.ts', '*.tsx', '*.js', '*.jsx', '*.mjs', '*.cjs'];

let tmp: string;
const put = (rel: string, text: string) => {
  mkdirSync(dirname(join(tmp, rel)), { recursive: true });
  writeFileSync(join(tmp, rel), text);
};
const registry = () => loadRegistry(REPO);

beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), 'provider-registry-'));
  vi.spyOn(console, 'log').mockImplementation(() => {});
  vi.spyOn(console, 'error').mockImplementation(() => {});
});
afterEach(() => {
  rmSync(tmp, { recursive: true, force: true });
  vi.restoreAllMocks();
});

describe('scanText', () => {
  it('finds each Graph API version form used in the code', () => {
    const text = [
      "fetch('https://graph.facebook.com/v22.0/123/messages')",
      "const v = process.env.META_GRAPH_API_VERSION || 'v21.0';",
      "const w = process.env.META_GRAPH_API_VERSION ?? 'v20.0';",
      "const GRAPH_API_VERSION = 'v19.0';",
      "window.FB.init({ appId, cookie: true, xfbml: true, version: 'v18.0' });",
    ].join('\n');
    expect(scanText(text).filter((f: { kind: string }) => f.kind === 'graph-api-version').map((f: { value: string }) => f.value).sort())
      .toEqual(['v18.0', 'v19.0', 'v20.0', 'v21.0', 'v22.0']);
  });

  it('finds quoted Anthropic model IDs but not a model named in a comment', () => {
    const text = [
      "model: 'claude-haiku-4-5-20251001',",
      'const M = "claude-sonnet-5-6";',
      'const old = `claude-3-5-haiku-20241022`;',
      ' * claude-sonnet-4-5-20250929 was retired on 2026-11-30',
      "const label = 'claude-code';",
    ].join('\n');
    expect(scanText(text).map((f: { value: string }) => f.value).sort())
      .toEqual(['claude-3-5-haiku-20241022', 'claude-haiku-4-5-20251001', 'claude-sonnet-5-6']);
  });

  it('finds a Stripe API version in a header or an apiVersion option', () => {
    const text = "headers: { 'Stripe-Version': '2024-06-20' }\nnew Stripe(k, { apiVersion: '2025-03-31.basil' })";
    expect(scanText(text)).toEqual(expect.arrayContaining([
      { kind: 'stripe-api-version', value: '2024-06-20' },
      { kind: 'stripe-api-version', value: '2025-03-31.basil' },
    ]));
  });
});

describe('which files count', () => {
  it('classifies test paths', () => {
    expect(isTestPath('lib/__tests__/a.test.ts')).toBe(true);
    expect(isTestPath('app/x/route.spec.tsx')).toBe(true);
    expect(isTestPath('synthetic-e2e/__tests__/b.ts')).toBe(true);
    expect(isTestPath('e2e/smoke.ts')).toBe(true);
    expect(isTestPath('lib/channels/meta-cloud.ts')).toBe(false);
    expect(isTestPath('shortest.config.ts')).toBe(false);
  });

  it('never scans the registry, this script or the fixtures, and only code files', () => {
    expect(isScannedPath(REGISTRY_PATH)).toBe(false);
    expect(isScannedPath('scripts/ops/provider-registry.mjs')).toBe(false);
    expect(isScannedPath('scripts/ops/__tests__/fixtures/unregistered-values.ts')).toBe(false);
    expect(isScannedPath('docs/notes.md')).toBe(false);
    expect(isScannedPath('lib/bot/translate.ts')).toBe(true);
  });
});

describe('check (F7)', () => {
  it('fails when non-test source adds an unregistered Graph version, model ID or Stripe version', () => {
    mkdirSync(join(tmp, 'lib'), { recursive: true });
    copyFileSync(FIXTURE, join(tmp, 'lib', 'new-feature.ts'));
    const { errors } = compare(registry(), scanFiles(tmp, ['lib/new-feature.ts']));
    expect(errors).toHaveLength(3);
    expect(errors.join('\n')).toContain('"v23.0"');
    expect(errors.join('\n')).toContain('"claude-sonnet-9-9-20990101"');
    expect(errors.join('\n')).toContain('"2099-01-01.acacia"');
    expect(errors.join('\n')).toContain('lib/new-feature.ts');
  });

  it('passes for registered values', () => {
    put('lib/a.ts', "fetch('https://graph.facebook.com/v22.0/x'); const m = 'claude-haiku-4-5-20251001';");
    expect(compare(registry(), scanFiles(tmp, ['lib/a.ts'])).errors).toEqual([]);
  });

  it('does not fail on an unregistered value that is only in a test file, but lists it', () => {
    mkdirSync(join(tmp, 'lib', '__tests__'), { recursive: true });
    copyFileSync(FIXTURE, join(tmp, 'lib', '__tests__', 'x.test.ts'));
    const results = scanFiles(tmp, ['lib/__tests__/x.test.ts']);
    const { errors, warnings } = compare(registry(), results);
    expect(errors).toEqual([]);
    expect(warnings.join('\n')).toContain('"v23.0"');
    expect(warnings.join('\n')).toContain('test files only');
  });

  it('ignores the fixtures folder and the registry file even when they are passed in', () => {
    const results = scanFiles(REPO, ['scripts/ops/__tests__/fixtures/unregistered-values.ts', REGISTRY_PATH]);
    expect(results.size).toBe(0);
  });

  it('run() returns 1 on an unregistered value and 0 when it is registered', () => {
    put(REGISTRY_PATH, readFileSync(join(REPO, REGISTRY_PATH), 'utf8'));
    put('lib/x.ts', "const m = 'claude-opus-9-9';");
    expect(run(tmp, ['check'], ['lib/x.ts'])).toBe(1);
    const reg = JSON.parse(readFileSync(join(tmp, REGISTRY_PATH), 'utf8'));
    reg.entries.push({
      id: 'anthropic-claude-opus-9-9', provider: 'anthropic', kind: 'anthropic-model', value: 'claude-opus-9-9',
      keywords: ['Opus 9.9'], deadline: 'none announced', checked: '2026-12-30',
      source_url: 'https://platform.claude.com/docs/en/about-claude/model-deprecations',
    });
    put(REGISTRY_PATH, JSON.stringify(reg));
    expect(run(tmp, ['check'], ['lib/x.ts'])).toBe(0);
  });

  it('fails when the scan reads no file at all', () => {
    put(REGISTRY_PATH, readFileSync(join(REPO, REGISTRY_PATH), 'utf8'));
    expect(run(tmp, ['check'], [])).toBe(1);
    expect(run(tmp, ['check'], ['docs/notes.md', 'lib/missing.ts'])).toBe(1);
    put('lib/a.ts', 'export const a = 1;');
    expect(run(tmp, ['check'], ['lib/a.ts'])).toBe(0);
  });

  it('rejects an unknown mode', () => {
    put(REGISTRY_PATH, readFileSync(join(REPO, REGISTRY_PATH), 'utf8'));
    expect(run(tmp, ['fix'], [])).toBe(2);
  });
});

describe('the registry file (F6)', () => {
  it('is valid and holds the initial entries', () => {
    const reg = registry();
    expect(validateRegistry(reg)).toEqual([]);
    const byValue = Object.fromEntries(reg.entries.filter((e: { value: string | null }) => e.value).map((e: { value: string; kind: string }) => [e.value, e.kind]));
    expect(byValue).toMatchObject({
      'v22.0': 'graph-api-version',
      'claude-haiku-4-5-20251001': 'anthropic-model',
      'claude-sonnet-5-6': 'anthropic-model',
    });
    const providers = new Set(reg.entries.map((e: { provider: string }) => e.provider));
    expect([...providers].sort()).toEqual(['anthropic', 'meta', 'paystack', 'stripe']);
  });

  it('reports shape errors', () => {
    const bad = {
      entries: [
        { id: 'a', provider: 'meta', kind: 'graph-api-version', value: 'v1.0', keywords: ['x'], deadline: 'soon', checked: '2026-12-30', source_url: 'https://x' },
        { id: 'a', provider: 'acme', kind: 'graph-api-version', value: 'v1.0', keywords: [], deadline: 'none announced', checked: 'today', source_url: 'http://x' },
      ],
    };
    const errors = validateRegistry(bad).join('\n');
    expect(errors).toContain('"deadline"');
    expect(errors).toContain('duplicate id');
    expect(errors).toContain('"provider"');
    expect(errors).toContain('registered twice');
    expect(errors).toContain('"keywords"');
    expect(errors).toContain('"checked"');
    expect(errors).toContain('"source_url"');
  });

  it('rejects a Claude model ID listed twice', () => {
    const entry = (id: string) => ({
      id, provider: 'anthropic', kind: 'anthropic-model', value: 'claude-haiku-4-5-20251001',
      keywords: ['Haiku'], deadline: 'none announced', checked: '2026-12-30',
      source_url: 'https://platform.claude.com/docs/en/about-claude/model-deprecations',
    });
    const errors = validateRegistry({ entries: [entry('haiku-a'), entry('haiku-b')] });
    expect(errors).toHaveLength(1);
    expect(errors[0]).toContain('value "claude-haiku-4-5-20251001" is registered twice');
  });

  it('lets the Stripe account and webhook entries share one API version', () => {
    const entry = (id: string) => ({
      id, provider: 'stripe', kind: 'stripe-api-version', value: '2025-03-31.basil',
      keywords: ['stripe'], deadline: 'none announced', checked: '2026-12-30', source_url: 'https://x',
    });
    expect(validateRegistry({ entries: [entry('stripe-account'), entry('stripe-webhook')] })).toEqual([]);
  });
});

describe('the real repository', () => {
  const files = trackedFiles(REPO);
  const results = scanFiles(REPO, files);

  it('passes the check', () => {
    expect(compare(registry(), results).errors).toEqual([]);
    expect(run(REPO, ['check'], files)).toBe(0);
  });

  const gitGrep = (needle: string) => {
    const res = spawnSync('git', ['grep', '-l', '-F', needle, '--', ...CODE_GLOBS], { cwd: REPO, encoding: 'utf8' });
    return res.stdout.split('\n').filter(Boolean).filter((f: string) => isScannedPath(f));
  };

  it.each([
    ['meta-graph-api-v22', 'v22.0'],
    ['anthropic-claude-haiku-4-5-20251001', 'claude-haiku-4-5-20251001'],
    ['anthropic-claude-sonnet-5-6', 'claude-sonnet-5-6'],
  ])('the generated file list for %s matches git grep', (id, needle) => {
    const entry = listEntries(registry(), results).find((e: { id: string }) => e.id === id);
    const grep = gitGrep(needle);
    // Non-test source: exactly the files git grep finds.
    expect(entry.source).toEqual(grep.filter((f: string) => !isTestPath(f)).sort());
    expect(entry.source.length).toBeGreaterThan(0);
    // Test files: every listed one really contains the value (tests may also mention it in forms the scan skips).
    const grepTests = new Set(grep.filter((f: string) => isTestPath(f)));
    for (const f of entry.test) expect(grepTests.has(f)).toBe(true);
  });
});
