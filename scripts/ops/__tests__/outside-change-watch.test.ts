/**
 * Weekly outside-change watcher: scripts/ops/outside-change-watch.mjs (issue #1664 F8–F15, S2–S4).
 * Runs the real script against saved synthetic copies of each source page (fixtures/outside-change),
 * the real provider registry and an in-memory GitHub stubbed at the HTTP boundary (fetch).
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  LABEL,
  LOOKBACK_DAYS,
  SOURCES,
  buildFindings,
  cleanText,
  daysBetween,
  htmlToText,
  majorLags,
  md,
  overrideScore,
  parseHumanDate,
  parsePaystackChangelog,
  parseWhatsAppChangelog,
  readSource,
  runWatch,
  safeLink,
  scoreForDeadline,
  scoreForItem,
  titleText,
  // @ts-expect-error — plain .mjs module without types
} from '../outside-change-watch.mjs';
// @ts-expect-error — plain .mjs module without types
import { loadRegistry } from '../provider-registry.mjs';

type Json = any; // eslint-disable-line @typescript-eslint/no-explicit-any

const REPO = join(__dirname, '..', '..', '..');
const FIX = join(__dirname, 'fixtures', 'outside-change');
const fixture = (name: string) => readFileSync(join(FIX, name), 'utf8');
const REPO_NAME = 'cipherhq/waaiio';
const TODAY = '2026-12-30';

const PAGES: Record<string, string> = {
  'anthropic-deprecations': fixture('anthropic-deprecations.md'),
  'meta-graph-versions': fixture('meta-graph-versions.html'),
  'meta-whatsapp-changelog': fixture('whatsapp-changelog.html'),
  'stripe-changelog': fixture('stripe-changelog.md'),
  'stripe-upgrades': fixture('stripe-upgrades.md'),
  'paystack-changelog': fixture('paystack-changelog.html'),
  'paystack-status': fixture('paystack-status.rss'),
};

/** In-memory GitHub issues API (only what the watcher calls). */
function fakeGitHub() {
  const issues: Json[] = [];
  const calls: { method: string; path: string; body?: Json }[] = [];
  let labelExists = false;
  const json = (data: unknown, status = 200) => new Response(JSON.stringify(data), { status, headers: { 'content-type': 'application/json' } });
  const handle = (url: URL, init: Json) => {
    const method = (init && init.method) || 'GET';
    const path = url.pathname.replace(`/repos/${REPO_NAME}`, '');
    const body = init && init.body ? JSON.parse(init.body) : undefined;
    calls.push({ method, path: path + url.search, body });
    if (method === 'GET' && path === '/issues') {
      const page = Number(url.searchParams.get('page') || 1);
      const label = url.searchParams.get('labels');
      const list = issues.filter((i) => i.labels.some((l: Json) => l.name === label));
      return json(JSON.parse(JSON.stringify(list.slice((page - 1) * 100, page * 100))));
    }
    if (method === 'GET' && path === `/labels/${LABEL}`) return labelExists ? json({ name: LABEL }) : new Response('{}', { status: 404 });
    if (method === 'POST' && path === '/labels') {
      labelExists = true;
      return json({ name: LABEL }, 201);
    }
    if (method === 'POST' && path === '/issues') {
      const issue = {
        number: issues.length + 1, title: body.title, body: body.body, state: 'open',
        labels: body.labels.map((name: string) => ({ name })), user: { login: 'github-actions[bot]' }, comments: [] as string[],
      };
      issues.push(issue);
      return json(issue, 201);
    }
    const m = /^\/issues\/(\d+)(\/comments)?$/.exec(path);
    const issue = m && issues.find((i) => i.number === Number(m[1]));
    if (issue && m![2] && method === 'POST') {
      issue.comments.push(body.body);
      return json({}, 201);
    }
    if (issue && !m![2] && method === 'PATCH') {
      Object.assign(issue, body);
      return json(issue);
    }
    return new Response('{}', { status: 422 });
  };
  return { issues, calls, handle, writes: () => calls.filter((c) => c.method !== 'GET') };
}

function makeFetch(gh: ReturnType<typeof fakeGitHub>, overrides: Record<string, string | number> = {}) {
  return vi.fn(async (input: string, init?: Json) => {
    const url = new URL(input);
    if (url.host === 'api.github.com') return gh.handle(url, init);
    const source = SOURCES.find((s: Json) => s.url === input);
    if (!source) return new Response('not found', { status: 404 });
    const page = source.id in overrides ? overrides[source.id] : PAGES[source.id];
    if (typeof page === 'number') return new Response('blocked', { status: page });
    return new Response(page, { status: 200 });
  });
}

const env = (over: Record<string, string> = {}) => ({
  GITHUB_TOKEN: 'test-token',
  GITHUB_REPOSITORY: REPO_NAME,
  OUTDATED_ROOT_JSON: join(FIX, 'outdated-root.json'),
  OUTDATED_ADMIN_JSON: join(FIX, 'outdated-admin.json'),
  ...over,
});

// The committed registry no longer lists a retired model (the last one was replaced on 2026-12-30), so the
// tests add one to keep the "retired model" path covered. The saved deprecations page lists it as Retired.
const RETIRED_ENTRY = {
  id: 'anthropic-claude-sonnet-4-20250514', provider: 'anthropic', kind: 'anthropic-model', value: 'claude-sonnet-4-20250514',
  config: [], keywords: ['Sonnet 4', 'claude-sonnet-4-20250514', 'retire', 'deprecat'], deadline: '2026-06-15',
  checked: '2026-12-30', source_url: 'https://platform.claude.com/docs/en/about-claude/model-deprecations',
};
const testRegistry = () => {
  const reg = loadRegistry(REPO);
  reg.entries.push(RETIRED_ENTRY);
  return reg;
};

const watch = (gh: ReturnType<typeof fakeGitHub>, opts: { today?: string; overrides?: Record<string, string | number>; env?: Record<string, string> } = {}) =>
  runWatch({ root: REPO, env: env(opts.env), fetchImpl: makeFetch(gh, opts.overrides), today: opts.today || TODAY, files: ['lib/bot/translate.ts', 'lib/channels/meta-cloud.ts'], registry: testRegistry() });

const byTitle = (gh: ReturnType<typeof fakeGitHub>, needle: string) => gh.issues.find((i) => i.title.includes(needle));
// The default run models one unreadable source: the watcher must report it, not stay silent (F13).
// (Paystack's changelog is a check-by-hand source and is never fetched, so it cannot model this.)
const BLOCKED = { 'stripe-upgrades': 403 };

beforeEach(() => {
  vi.spyOn(console, 'log').mockImplementation(() => {});
});
afterEach(() => vi.restoreAllMocks());

describe('rules', () => {
  it('scores a deadline by days left (F10)', () => {
    expect(scoreForDeadline('2026-12-30', TODAY)).toBe(10);
    expect(scoreForDeadline('2026-06-15', TODAY)).toBe(10);
    expect(scoreForDeadline('2027-01-29', TODAY)).toBe(9); // 30 days
    expect(scoreForDeadline('2027-01-30', TODAY)).toBe(8); // 31
    expect(scoreForDeadline('2027-02-28', TODAY)).toBe(8); // 60
    expect(scoreForDeadline('2027-03-01', TODAY)).toBe(7); // 61
    expect(scoreForDeadline('2027-04-29', TODAY)).toBe(7); // 120
    expect(scoreForDeadline('2027-04-30', TODAY)).toBe(5); // 121
  });

  it('scores a changelog item 3 on a keyword match, 1 without, 7 for pricing or category', () => {
    const reg = loadRegistry(REPO);
    const hit = (text: string) => buildFindings({ registry: reg, today: TODAY, results: [
      { source: SOURCES.find((s: Json) => s.id === 'paystack-status'), items: [{ title: text, summary: '', matchText: text, date: TODAY, link: 'https://status.paystack.com/maintenance/x1' }] },
    ] });
    expect(hit('Maintenance on TRANSFER processing').findings[0].score).toBe(3);
    expect(hit('Maintenance on transfer pricing').findings[0].score).toBe(7);
    expect(hit('Maintenance on an unrelated bank').findings).toEqual([]);
    expect(hit('Maintenance on an unrelated bank').digestItems).toHaveLength(1);
    expect(scoreForItem([], 'pricing')).toBe(1);
  });

  it('a notice about a registered value joins its deadline issue and keeps the higher score', async () => {
    const reg = loadRegistry(REPO);
    const versions = await readSource(SOURCES.find((s: Json) => s.id === 'meta-graph-versions'), makeFetch(fakeGitHub()));
    const text = 'Graph API v22.0: updated pricing for message template categories';
    const { findings } = buildFindings({ registry: reg, today: TODAY, results: [versions, {
      source: SOURCES.find((s: Json) => s.id === 'meta-whatsapp-changelog'),
      items: [{ title: text, summary: '', matchText: text, date: TODAY, link: 'https://developers.facebook.com/docs/whatsapp/changelog#v22-pricing' }],
    }] });
    const v22 = findings.find((f: Json) => f.key === 'entry:meta-graph-api-v22');
    expect(v22.score).toBe(7); // the deadline alone gives 5
    expect(v22.related).toHaveLength(1);
    expect(findings.some((f: Json) => f.key === 'item:https://developers.facebook.com/docs/whatsapp/changelog#v22-pricing')).toBe(false);
  });

  it('accepts only score:1 to score:10 as an override, highest wins', () => {
    expect(overrideScore({ labels: [{ name: 'score:4' }] })).toBe(4);
    expect(overrideScore({ labels: [{ name: 'score:10' }, { name: 'score:2' }] })).toBe(10);
    expect(overrideScore({ labels: [{ name: 'score:11' }, { name: 'score:x' }, { name: 'score:0' }, { name: 'Score:5' }, { name: 'score: 5' }] })).toBeNull();
    expect(overrideScore({ labels: [] })).toBeNull();
  });

  it('parses dates in the forms the providers use', () => {
    expect(parseHumanDate('May 20,2027')).toBe('2027-05-20');
    expect(parseHumanDate('Dec 14, 2026')).toBe('2026-12-14');
    expect(parseHumanDate('Sept 3, 2026')).toBe('2026-09-03');
    expect(parseHumanDate('TBD')).toBeNull();
    expect(daysBetween('2026-12-30', '2027-01-29')).toBe(30);
  });

  it('lists only major-version lags from npm outdated, and null when the output is unreadable', () => {
    expect(majorLags(fixture('outdated-root.json'))).toEqual([{ name: 'next', current: '15.5.4', latest: '16.1.0' }]);
    expect(majorLags('{}')).toEqual([]);
    expect(majorLags('not json')).toBeNull();
    expect(majorLags('')).toBeNull();
    expect(majorLags('{"error":{"code":"E404","summary":"x"}}')).toBeNull();
    expect(majorLags(null)).toBeNull();
  });
});

describe('sources', () => {
  it('asks each source for the one format its parser reads (Meta serves an older markdown copy)', async () => {
    const gh = fakeGitHub();
    const fetchImpl = makeFetch(gh);
    await Promise.all(SOURCES.map((s: Json) => readSource(s, fetchImpl)));
    const accept = (url: string) => fetchImpl.mock.calls.find((c: Json) => c[0] === url)![1].headers.Accept;
    expect(accept('https://developers.facebook.com/docs/whatsapp/business-platform/changelog')).toBe('text/html');
    expect(accept('https://developers.facebook.com/docs/graph-api/changelog/versions')).toBe('text/html');
    expect(accept('https://docs.stripe.com/changelog.md')).toBe('text/markdown');
    expect(accept('https://platform.claude.com/docs/en/about-claude/model-deprecations.md')).toBe('text/markdown');
    expect(accept('https://status.paystack.com/history.rss')).toBe('application/rss+xml');
  });

  it('watches the source page of every registry entry', () => {
    const pages = new Set(SOURCES.map((s: Json) => s.page));
    for (const e of loadRegistry(REPO).entries) expect(pages.has(e.source_url)).toBe(true);
  });

  it('reads each saved page', async () => {
    const gh = fakeGitHub();
    const fetchImpl = makeFetch(gh);
    const results = await Promise.all(SOURCES.map((s: Json) => readSource(s, fetchImpl)));
    for (const r of results) expect(r.broken).toBeUndefined();
    const by = Object.fromEntries(results.map((r: Json) => [r.source.id, r]));
    expect(by['meta-graph-versions'].versions['v22.0']).toEqual({ released: '2025-01-21', expires: '2027-05-20' });
    expect(by['meta-graph-versions'].versions['v99.0']).toBeUndefined(); // text inside <script> is ignored
    expect(by['anthropic-deprecations'].models['claude-sonnet-4-20250514']).toMatchObject({ state: 'Retired', retirement: '2026-06-15' });
    expect(by['anthropic-deprecations'].models['claude-haiku-4-5-20251001']).toMatchObject({ state: 'Active', retirement: null });
    expect(by['stripe-changelog'].items.map((i: Json) => i.title)).toEqual([
      'API release 2026-12-17.endive (2 changes, 1 breaking)',
      'API release 2026-11-18.endive (1 change, 0 breaking)',
    ]); // preview releases skipped
    expect(by['paystack-status'].items.map((i: Json) => i.link)).toEqual([
      'https://status.paystack.com/maintenance/def456',
      'https://status.paystack.com/maintenance/ghi789',
      'https://status.paystack.com/maintenance/old000',
    ]); // incidents skipped
    expect(by['meta-whatsapp-changelog'].items.map((i: Json) => i.date)).toEqual(['2026-12-28', '2026-12-20', '2026-12-18', '2026-11-02']);
    // The Paystack changelog is never fetched (check by hand); its parser still reads the saved page.
    expect(by['paystack-changelog']).toMatchObject({ manual: expect.stringContaining('HTTP 403'), items: [] });
    expect(parsePaystackChangelog(PAGES['paystack-changelog'], by['paystack-changelog'].source).items.map((i: Json) => i.summary)).toEqual([
      'Transfers: a new field on transfer recipients.',
      'Docs typo fixes on the Terminal page.',
      'An older refund change.',
    ]);
  });

  it('never fetches a check-by-hand source, and opens no "watcher broken" issue for it', async () => {
    const gh = fakeGitHub();
    const fetchImpl = makeFetch(gh);
    const src = SOURCES.find((s: Json) => s.id === 'paystack-changelog');
    expect(src.manual).toBeTruthy();
    expect(await readSource(src, fetchImpl)).toEqual({ source: src, manual: src.manual, items: [] });
    expect(fetchImpl).not.toHaveBeenCalled();
    await watch(gh);
    expect(gh.issues.some((i) => i.title.includes('Paystack API changelog'))).toBe(false);
    expect(SOURCES.filter((s: Json) => s.manual).map((s: Json) => s.id)).toEqual(['paystack-changelog']);
  });

  it('reports a page it cannot read or parse as broken, never as "nothing new"', async () => {
    const src = SOURCES.find((s: Json) => s.id === 'meta-whatsapp-changelog');
    const gh = fakeGitHub();
    expect((await readSource(src, makeFetch(gh, { 'meta-whatsapp-changelog': 403 }))).broken).toBe('HTTP 403');
    expect((await readSource(src, makeFetch(gh, { 'meta-whatsapp-changelog': '<html>new layout</html>' }))).broken).toMatch(/no dated/);
    const throwing = vi.fn(async () => { throw new Error('network down'); });
    expect((await readSource(src, throwing)).broken).toBe('could not fetch or parse');
    expect(parseWhatsAppChangelog('', src).broken).toBeTruthy();
    expect(parsePaystackChangelog('<p>nothing dated</p>', SOURCES.find((s: Json) => s.id === 'paystack-changelog')).broken).toBeTruthy();
  });
});

describe('weekly run (F8–F13)', () => {
  it('first run opens one issue per finding with the scored title, source, entry and files', async () => {
    const gh = fakeGitHub();
    const { findings, digestItems } = await watch(gh, { overrides: BLOCKED });
    const titles = gh.issues.map((i) => i.title).sort();
    expect(titles).toEqual([
      '[outside-change] Anthropic: Deprecation: Claude Example 1 model — score 3/10',
      '[outside-change] Anthropic: claude-sonnet-4-20250514 is retired — score 10/10',
      '[outside-change] Meta: Graph API v22.0 expires 2027-05-20 — score 5/10',
      '[outside-change] Meta: Graph API v26.0 released — score 3/10',
      '[outside-change] Meta: WhatsApp changelog 2026-12-18: Webhooks Added the (at)waaiio-team field img src=x onerror=alert(1) [click](jav… — score 3/10',
      '[outside-change] Meta: WhatsApp changelog 2026-12-28: Cloud API Updated pricing for message template categories in two markets. — score 7/10',
      '[outside-change] Paystack: Planned maintenance: Maintenance: Bank Transfers in Kenya — score 3/10',
      '[outside-change] Stripe: API release 2026-12-17.endive (2 changes, 1 breaking) — score 3/10',
      '[outside-change] Stripe: watcher broken: Stripe API upgrades — score 6/10',
      '[outside-change] monthly digest 2026-12',
    ]);
    expect(findings).toHaveLength(9);
    expect(digestItems.map((d: Json) => d.item).sort()).toEqual([
      'Planned maintenance: South Africa: Example Bank Scheduled Maintenance',
      'WhatsApp changelog 2026-12-20: Groups Added an invite expiry field to group invites.',
    ]);
    for (const i of gh.issues) expect(i.labels).toEqual([{ name: LABEL }]);
    expect(gh.calls.find((c) => c.method === 'POST' && c.path === '/labels')).toBeTruthy();

    const meta = byTitle(gh, 'Graph API v22.0');
    expect(meta.body).toContain('<!-- outside-change-key: entry:meta-graph-api-v22 -->');
    expect(meta.body).toContain('<!-- outside-change-deadline: 2027-05-20 -->');
    expect(meta.body).toContain('**Deadline:** 2027-05-20');
    expect(meta.body).toContain('Registry deadline: UNVERIFIED');
    expect(meta.body).toContain('(https://developers.facebook.com/docs/graph-api/changelog/versions)');
    expect(meta.body).toMatch(/`meta\\-graph\\-api\\-v22` .*: 1 non-test file\(s\), 0 test file\(s\)/);
    expect(meta.body).toContain('lib/channels/meta\\-cloud.ts');

    const stripe = byTitle(gh, 'API release 2026-12-17');
    expect(stripe.body).toContain('matched: breaking, refund');
    expect(stripe.body).toContain('(https://docs.stripe.com/changelog#2026-12-17.endive)');
  });

  it('a second run comments on the open issues and opens no duplicate (F9)', async () => {
    const gh = fakeGitHub();
    await watch(gh, { overrides: BLOCKED });
    const count = gh.issues.length;
    await watch(gh, { overrides: BLOCKED });
    expect(gh.issues).toHaveLength(count);
    const tracked = gh.issues.filter((i) => !i.title.includes('monthly digest'));
    for (const i of tracked) {
      expect(i.comments).toHaveLength(1);
      expect(i.comments[0]).toMatch(/^Checked 2026-12-30: score \d+\/10\. Score unchanged\./);
    }
    expect(byTitle(gh, 'Graph API v22.0').comments[0]).toContain('Deadline 2027-05-20 (141 days).');
  });

  it('re-scores as the deadline nears: comments that the score rose and re-titles (F11)', async () => {
    const gh = fakeGitHub();
    await watch(gh, { overrides: BLOCKED });
    await watch(gh, { overrides: BLOCKED, today: '2027-02-10' });
    const meta = byTitle(gh, 'Graph API v22.0');
    expect(meta.title).toBe('[outside-change] Meta: Graph API v22.0 expires 2027-05-20 — score 7/10');
    expect(meta.comments.at(-1)).toBe('Checked 2027-02-10: score 7/10. Score rose from 5/10. Deadline 2027-05-20 (99 days).');
  });

  it('counts down from the stored deadline even when the source cannot be read that week (F11, F13)', async () => {
    const gh = fakeGitHub();
    await watch(gh, { overrides: BLOCKED });
    await watch(gh, { overrides: { ...BLOCKED, 'meta-graph-versions': 500 }, today: '2027-04-10' });
    const meta = byTitle(gh, 'Graph API v22.0 expires');
    expect(meta.title).toMatch(/score 8\/10$/); // 40 days left
    expect(meta.comments.at(-1)).toBe('Checked 2027-04-10: score 8/10. Score rose from 5/10. Deadline 2027-05-20 (40 days).');
    expect(byTitle(gh, 'watcher broken: Meta Graph API versions').title).toMatch(/score 6\/10$/);
  });

  it('keeps an Owner override and records it; invalid score labels are ignored (F10)', async () => {
    const gh = fakeGitHub();
    await watch(gh, { overrides: BLOCKED });
    byTitle(gh, 'Graph API v22.0').labels.push({ name: 'score:4' });
    byTitle(gh, 'claude-sonnet-4-20250514').labels.push({ name: 'score:11' }, { name: 'score:x' });
    await watch(gh, { overrides: BLOCKED, today: '2027-02-10' });
    const meta = byTitle(gh, 'Graph API v22.0');
    expect(meta.title).toMatch(/score 4\/10$/);
    expect(meta.comments.at(-1)).toContain('Owner override `score:4` kept (the rules give 7/10).');
    await watch(gh, { overrides: BLOCKED, today: '2027-04-25' });
    expect(meta.title).toMatch(/score 4\/10$/);
    const retired = byTitle(gh, 'claude-sonnet-4-20250514');
    expect(retired.title).toMatch(/score 10\/10$/);
    expect(retired.comments.at(-1)).toContain('Score unchanged.');
  });

  it('never reopens or duplicates a closed issue', async () => {
    const gh = fakeGitHub();
    await watch(gh, { overrides: BLOCKED });
    const meta = byTitle(gh, 'Graph API v22.0');
    meta.state = 'closed';
    const count = gh.issues.length;
    await watch(gh, { overrides: BLOCKED });
    expect(gh.issues).toHaveLength(count);
    expect(meta.comments).toEqual([]);
  });

  it('closes the "watcher broken" issue once the source reads again', async () => {
    const gh = fakeGitHub();
    await watch(gh, { overrides: BLOCKED });
    const broken = byTitle(gh, 'watcher broken: Stripe API upgrades');
    await watch(gh);
    expect(broken.state).toBe('closed');
    expect(broken.comments.at(-1)).toBe('Checked 2026-12-30: the source is readable again. Closing.');
  });

  it('reports a source that fails again after it recovered (F13)', async () => {
    const gh = fakeGitHub();
    await watch(gh, { overrides: BLOCKED });
    await watch(gh);
    await watch(gh, { overrides: BLOCKED, today: '2027-01-06' });
    const broken = gh.issues.filter((i) => i.title.includes('watcher broken: Stripe API upgrades'));
    expect(broken.map((i) => i.state)).toEqual(['closed', 'open']);
    await watch(gh, { overrides: BLOCKED, today: '2027-01-13' });
    expect(gh.issues.filter((i) => i.title.includes('watcher broken: Stripe API upgrades'))).toHaveLength(2);
    expect(broken[1].comments.at(-1)).toContain('Checked 2027-01-13: score 6/10.');
    // An issue the Owner closed while the source is still broken stays closed.
    broken[1].state = 'closed';
    await watch(gh, { overrides: BLOCKED, today: '2027-01-20' });
    expect(gh.issues.filter((i) => i.title.includes('watcher broken: Stripe API upgrades'))).toHaveLength(2);
  });

  it('re-scores open issues with no deadline every week, so a later override applies (F10, F11)', async () => {
    const gh = fakeGitHub();
    await watch(gh, { overrides: BLOCKED });
    const item = byTitle(gh, 'Updated pricing for message template categories');
    item.labels.push({ name: 'score:9' });
    await watch(gh, { overrides: BLOCKED, today: '2027-02-10' }); // past the look-back window
    expect(item.title).toMatch(/score 9\/10$/);
    expect(item.comments.at(-1)).toBe('Checked 2027-02-10: score 9/10. Owner override `score:9` kept (the rules give 7/10).');
  });

  it('stores a revised deadline so the countdown uses it (F11)', async () => {
    const gh = fakeGitHub();
    await watch(gh, { overrides: BLOCKED });
    const moved = PAGES['meta-graph-versions'].replace('May 20,2027', 'March 1, 2027');
    await watch(gh, { overrides: { ...BLOCKED, 'meta-graph-versions': moved }, today: '2027-01-06' });
    const meta = byTitle(gh, 'Graph API v22.0');
    expect(meta.body).toContain('<!-- outside-change-deadline: 2027-03-01 -->');
    expect(meta.comments.at(-1)).toContain('Deadline changed from 2027-05-20 to 2027-03-01.');
    await watch(gh, { overrides: { ...BLOCKED, 'meta-graph-versions': 500 }, today: '2027-02-10' });
    expect(meta.comments.at(-1)).toContain('Deadline 2027-03-01 (19 days).');
  });

  it('writes nothing in a dry run, and lists what it would do', async () => {
    const gh = fakeGitHub();
    const { summary } = await watch(gh, { overrides: BLOCKED, env: { DRY_RUN: 'true' } });
    expect(gh.writes()).toEqual([]);
    expect(gh.issues).toEqual([]);
    expect(summary).toContain('(dry run: nothing written)');
    expect(summary).toContain('| Stripe API upgrades | BROKEN: HTTP 403 |');
    expect(summary).toContain('| Paystack API changelog | CHECK BY HAND (listed in the monthly digest) |');
    expect(summary).toContain('opened "[outside-change] Meta: Graph API v22.0 expires 2027-05-20 — score 5/10" (planned)');
  });

  it('fails the run when GitHub refuses a write', async () => {
    const gh = fakeGitHub();
    const fetchImpl = makeFetch(gh, BLOCKED);
    const refusing = vi.fn(async (input: string, init?: Json) =>
      init && init.method === 'POST' && input.endsWith('/issues') ? new Response('{}', { status: 403 }) : fetchImpl(input, init));
    await expect(runWatch({ root: REPO, env: env(), fetchImpl: refusing, today: TODAY, files: [], registry: testRegistry() })).rejects.toThrow('GitHub POST /issues failed (403)');
  });
});

describe('monthly digest (F15)', () => {
  it('first run of a month opens one digest with major lags, score-1 items and open issues', async () => {
    const gh = fakeGitHub();
    await watch(gh, { overrides: BLOCKED });
    const digest = byTitle(gh, 'monthly digest 2026-12');
    expect(digest.body).toContain('<!-- outside-change-key: digest:2026-12 -->');
    expect(digest.body).toContain('| next | 15.5.4 | 16.1.0 |');
    expect(digest.body).toContain('| vite | 6.3.5 | 7.0.0 |');
    expect(digest.body).not.toContain('| zod |');
    expect(digest.body).toContain('(https://status.paystack.com/maintenance/ghi789)');
    expect(digest.body).toContain('### Check by hand (the watcher cannot read these)');
    expect(digest.body).toContain('- [Paystack API changelog](https://paystack.com/docs/changelog/api/): Paystack refuses automated requests \\(HTTP 403\\). Look for changes since last month.');
    expect(digest.body).toContain('(https://developers.facebook.com/docs/whatsapp/business-platform/changelog#dec-20-2026)');
    expect(digest.body).toMatch(/#\d+ \\\[outside\\-change\\\] Meta: Graph API v22\.0 expires 2027\\-05\\-20 — score 5\/10 · deadline 2027-05-20/);
  });

  it('a second run in the same month updates that digest, without repeating items', async () => {
    const gh = fakeGitHub();
    await watch(gh, { overrides: BLOCKED });
    await watch(gh, { overrides: BLOCKED });
    const digests = gh.issues.filter((i) => i.title.includes('monthly digest'));
    expect(digests).toHaveLength(1);
    expect(digests[0].body.match(/maintenance\/ghi789/g)).toHaveLength(1);
    expect(gh.calls.filter((c) => c.method === 'PATCH' && c.path === `/issues/${digests[0].number}` && c.body.body)).toHaveLength(1);
  });

  it('a new month opens a new digest, closes the old one and does not carry items over', async () => {
    const gh = fakeGitHub();
    await watch(gh, { overrides: BLOCKED });
    await watch(gh, { overrides: BLOCKED, today: '2027-01-05' });
    const old = byTitle(gh, 'monthly digest 2026-12');
    const next = byTitle(gh, 'monthly digest 2027-01');
    expect(old.state).toBe('closed');
    expect(old.comments.at(-1)).toBe(`Closed: the digest for 2027-01 is #${next.number}.`);
    expect(next.state).toBe('open');
    expect(next.body).not.toContain('ghi789'); // already listed in December's digest
    expect(next.body).toContain('- none this month');
  });

  it('says it could not read npm outdated rather than "no lags"', async () => {
    const gh = fakeGitHub();
    await watch(gh, { overrides: BLOCKED, env: { OUTDATED_ROOT_JSON: '/no/such/file.json' } });
    expect(byTitle(gh, 'monthly digest').body).toContain('Could not read `npm outdated` output this run. This is not "no lags".');
  });
});

describe('untrusted page text (S4)', () => {
  it('escapes Markdown/HTML, neutralises @ and caps length in titles and bodies', async () => {
    const gh = fakeGitHub();
    await watch(gh, { overrides: BLOCKED });
    const issue = byTitle(gh, 'WhatsApp changelog 2026-12-18');
    expect(issue.title).not.toContain('@');
    expect(issue.title).not.toMatch(/[<>`]/);
    expect(issue.title).not.toMatch(/#\d/);
    expect(issue.title.length).toBeLessThanOrEqual(160);
    expect(issue.title).toMatch(/…/);
    expect(issue.body).not.toContain('@');
    expect(issue.body).not.toMatch(/(^|[^\\])<img/); // only the escaped form \<img, which renders as text
    expect(issue.body).toContain('\\<img src\\=x onerror\\=alert\\(1\\)\\>');
    expect(issue.body).toContain('\\[click\\]\\(javascript:alert\\(1\\)\\)');
    expect(issue.body).toContain('\\*\\*bold\\*\\* \\#12');
    expect(issue.body).not.toContain('](javascript');
  });

  it('keeps only https links on the source host', () => {
    expect(safeLink('https://status.paystack.com/maintenance/x', 'status.paystack.com')).toBe('https://status.paystack.com/maintenance/x');
    expect(safeLink('https://evil.example/maintenance/x', 'status.paystack.com')).toBeNull();
    expect(safeLink('javascript:alert(1)', 'status.paystack.com')).toBeNull();
    expect(safeLink('http://status.paystack.com/x', 'status.paystack.com')).toBeNull();
    expect(safeLink('https://status.paystack.com/x)(y', 'status.paystack.com')).toBeNull();
    expect(safeLink('https://status.paystack.com/a b', 'status.paystack.com')).toBeNull();
  });

  it('drops control and direction characters and escapes text helpers', () => {
    expect(cleanText('a\u202eb\u0000c\n d', 100)).toBe('a b c d');
    expect(cleanText('x'.repeat(50), 10)).toHaveLength(10);
    expect(md('@all [x](y) <b>')).toBe('(at)all \\[x\\]\\(y\\) \\<b\\>');
    expect(titleText('ping @org/team about #42 `code`')).toBe('ping (at)org/team about # 42 code');
  });

  it('drops script, style and comment blocks whatever form their closing tag takes', () => {
    const html = '<p>keep</p><script>a()</script ><script>b()</script foo="1"><style>x{}</STYLE ><!-- c --!><p>also</p>';
    const text = htmlToText(html).split('\n').map((l: string) => l.trim()).filter(Boolean);
    expect(text).toEqual(['keep', 'also']);
  });

  it('ignores issues the watcher did not open, even with the label and a key', async () => {
    const gh = fakeGitHub();
    gh.issues.push({
      number: 1, state: 'open', title: 'planted', labels: [{ name: LABEL }], user: { login: 'someone' }, comments: [],
      body: '<!-- outside-change-key: entry:meta-graph-api-v22 -->',
    });
    await watch(gh, { overrides: BLOCKED });
    expect(gh.issues[0].comments).toEqual([]);
    expect(byTitle(gh, 'Graph API v22.0 expires')).toBeTruthy();
  });

  it('only items in the look-back window count as new', () => {
    expect(LOOKBACK_DAYS).toBe(14);
    const reg = loadRegistry(REPO);
    const src = SOURCES.find((s: Json) => s.id === 'paystack-status');
    const item = (date: string) => ({ title: 'transfer change', summary: '', matchText: 'transfer', date, link: `https://status.paystack.com/maintenance/${date}` });
    const { findings } = buildFindings({ registry: reg, today: TODAY, results: [{ source: src, items: [item('2026-12-16'), item('2026-12-15'), item('2027-01-04')] }] });
    expect(findings.map((f: Json) => f.date)).toEqual(['2026-12-16', '2027-01-04']);
  });
});

describe('workflow file (S2, S4)', () => {
  const yml = readFileSync(join(REPO, '.github', 'workflows', 'outside-change-watch.yml'), 'utf8');
  const lines = yml.split('\n');

  it('runs only on a schedule or by hand', () => {
    const on = yml.slice(yml.indexOf('\non:'), yml.indexOf('\npermissions:'));
    const triggers = on.split('\n').filter((l) => /^ {2}[a-z_]+:/.test(l)).map((l) => l.trim().replace(':', ''));
    expect(triggers).toEqual(['schedule', 'workflow_dispatch']);
    expect(yml).not.toMatch(/^\s*(pull_request|pull_request_target|issue_comment|workflow_run)\s*:/m);
  });

  it('asks only for contents: read and issues: write', () => {
    const block = yml.slice(yml.indexOf('\npermissions:') + 1, yml.indexOf('\nconcurrency:')).split('\n').filter((l) => /^ {2}\S/.test(l));
    expect(block.map((l) => l.trim())).toEqual(['contents: read', 'issues: write']);
    expect(yml.match(/permissions:/g)).toHaveLength(1);
  });

  it('pins every action to a full commit SHA and installs without scripts', () => {
    const uses = lines.filter((l) => /\buses:/.test(l));
    expect(uses.length).toBeGreaterThan(0);
    for (const l of uses) expect(l).toMatch(/uses: [\w-]+\/[\w-]+@[0-9a-f]{40}\b/);
    const installs = lines.filter((l) => /npm (ci|install|i)\b/.test(l) && !l.trim().startsWith('#') && !/- name:/.test(l));
    expect(installs.length).toBe(2);
    for (const l of installs) expect(l).toMatch(/npm ci --ignore-scripts$/);
  });

  it('never puts an expression inside a run: script', () => {
    let runIndent = -1;
    for (const line of lines) {
      const indent = line.length - line.trimStart().length;
      if (runIndent >= 0 && line.trim() && indent <= runIndent) runIndent = -1;
      const m = /^(\s*)(?:- )?run:\s*(.*)$/.exec(line);
      if (m) {
        expect(m[2]).not.toContain('${{');
        if (m[2].startsWith('|') || m[2].startsWith('>')) runIndent = m[1].length;
        continue;
      }
      if (runIndent >= 0) expect(line).not.toContain('${{');
    }
    expect(yml).not.toContain('secrets.');
  });
});
