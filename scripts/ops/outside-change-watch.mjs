#!/usr/bin/env node
/**
 * Weekly outside-change watcher (issue #1664 F8–F15, S2–S5; slice 3).
 *
 *   node scripts/ops/outside-change-watch.mjs            # run (GitHub Actions, weekly)
 *   DRY_RUN=true node scripts/ops/outside-change-watch.mjs  # print what would change, write nothing
 *
 * Reads the public notice pages of the providers in docs/ops/provider-registry.json, scores what it
 * finds with fixed rules (F10) and opens, comments on, re-titles or closes GitHub issues labelled
 * `outside-change`. State lives only in those issues and the registry (S1): each watcher issue
 * carries a hidden key, and score-1 items are kept in that month's digest issue (F15).
 *
 * Untrusted input (S4): fetched text is data. It is never executed, never sent to an AI model and
 * never copied into an issue as HTML. Only parsed titles, dates and links are used; every one is
 * length-capped, Markdown-escaped and has `@` neutralised, and links must stay on the source's host.
 * Env: GITHUB_TOKEN (built-in token only, S5), GITHUB_REPOSITORY, DRY_RUN, OUTDATED_ROOT_JSON,
 * OUTDATED_ADMIN_JSON, GITHUB_STEP_SUMMARY.
 */
import { readFileSync, existsSync, appendFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { loadRegistry, validateRegistry, scanFiles, trackedFiles, listEntries } from './provider-registry.mjs';

export const LABEL = 'outside-change';
export const WATCHER_LOGIN = 'github-actions[bot]';
/** Changelog items dated in the last LOOKBACK_DAYS (or later) count as new; keys stop repeats. */
export const LOOKBACK_DAYS = 14;
const MAX_TITLE = 110;
const MAX_SUMMARY = 300;
const MAX_BYTES = 8 * 1024 * 1024;
const FETCH_TIMEOUT_MS = 30_000;
const USER_AGENT = 'waaiio-outside-change-watch/1.0 (+https://github.com/cipherhq/waaiio/issues/1664)';
const PROVIDER_NAMES = { meta: 'Meta', anthropic: 'Anthropic', stripe: 'Stripe', paystack: 'Paystack' };
const PRICING_OR_CATEGORY = /\bpric(?:e|es|ing)\b|\bcategor(?:y|ies)\b/i;
export const SCORE_RULES =
  '10 = something we use already stopped · 9 = deadline within 30 days · 8 = within 60 · ' +
  '7 = within 120, or a pricing/category change · 6 = the watcher cannot read a source · ' +
  '5 = deadline more than 120 days away · 3 = changelog item matching a registry keyword · ' +
  '1 = no keyword match (listed in the monthly digest only)';

// ── dates ──────────────────────────────────────────────────────────────────────────────────
const MONTHS = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'];
const iso = (y, m, d) => `${y}-${String(m).padStart(2, '0')}-${String(d).padStart(2, '0')}`;

/** "May 20, 2027", "Dec 14, 2026", "Sept 3,2026" -> "2027-05-20"; otherwise null. */
export function parseHumanDate(text) {
  const m = /([A-Za-z]{3,9})\.?\s+(\d{1,2}),\s*(\d{4})/.exec(String(text || ''));
  if (!m) return null;
  const month = MONTHS.indexOf(m[1].slice(0, 3).toLowerCase());
  if (month < 0) return null;
  return iso(m[3], month + 1, m[2]);
}

/** Whole days from a to b (YYYY-MM-DD strings). */
export function daysBetween(a, b) {
  const t = (s) => Date.UTC(+s.slice(0, 4), +s.slice(5, 7) - 1, +s.slice(8, 10));
  return Math.round((t(b) - t(a)) / 86_400_000);
}

// ── scoring (F10) ──────────────────────────────────────────────────────────────────────────
export function scoreForDeadline(deadline, today) {
  const days = daysBetween(today, deadline);
  if (days <= 0) return 10;
  if (days <= 30) return 9;
  if (days <= 60) return 8;
  if (days <= 120) return 7;
  return 5;
}

/** Case-insensitive keyword match of a changelog item against its provider's registry entries. */
export function matchKeywords(registry, provider, text) {
  const hay = String(text || '').toLowerCase();
  const matches = [];
  for (const e of registry.entries) {
    if (e.provider !== provider) continue;
    const words = e.keywords.filter((k) => hay.includes(k.toLowerCase()));
    if (words.length) matches.push({ entry: e, words });
  }
  return matches;
}

export function scoreForItem(matches, text) {
  if (matches.length === 0) return 1;
  return PRICING_OR_CATEGORY.test(text) ? 7 : 3;
}

/** Owner override (F10): only labels score:1 … score:10 count; the highest wins if several. */
export function overrideScore(issue) {
  const scores = (issue.labels || [])
    .map((l) => (typeof l === 'string' ? l : l && l.name))
    .map((n) => /^score:(10|[1-9])$/.exec(n || ''))
    .filter(Boolean)
    .map((m) => Number(m[1]));
  return scores.length ? Math.max(...scores) : null;
}

// ── untrusted text (S4) ────────────────────────────────────────────────────────────────────
/** Plain text: no control/bidi characters, one line, capped. */
export function cleanText(value, max) {
  let t = String(value ?? '')
    .replace(/[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u202a-\u202e\u2060-\u2069\ufeff]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (t.length > max) t = `${t.slice(0, max - 1).trimEnd()}…`;
  return t;
}

/** Text for an issue body: capped, Markdown/HTML escaped, `@` neutralised so nobody is mentioned. */
export function md(value, max = MAX_SUMMARY) {
  return cleanText(value, max)
    .replace(/[\\`*_{}[\]()<>#+!|~&=-]/g, '\\$&')
    .replace(/@/g, '(at)');
}

/** Text for an issue title (titles are plain text, but mentions and #refs are still neutralised). */
export function titleText(value, max = MAX_TITLE) {
  return cleanText(value, max).replace(/@/g, '(at)').replace(/[`<>]/g, '').replace(/#(?=\d)/g, '# ');
}

/** A link from a page is used only if it is https on the source's own host, with no odd characters. */
export function safeLink(link, host) {
  const s = String(link || '');
  if (!/^https:\/\/[A-Za-z0-9.-]+(?:\/[A-Za-z0-9\-._~%/?=&#:+,;]*)?$/.test(s)) return null;
  try {
    return new URL(s).host === host ? s : null;
  } catch {
    return null;
  }
}

/** HTML -> text lines (scripts and styles removed, tags become line breaks, entities decoded). */
export function htmlToText(html) {
  return String(html || '')
    .replace(/<script\b[\s\S]*?<\/script\b[^>]*>/gi, ' ')
    .replace(/<style\b[\s\S]*?<\/style\b[^>]*>/gi, ' ')
    .replace(/<!--[\s\S]*?--!?>/g, ' ')
    .replace(/<[^>]*>/g, '\n')
    .replace(/&nbsp;/g, ' ')
    .replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(Math.min(+n, 0x10ffff)))
    .replace(/&#x([0-9a-f]+);/gi, (_, n) => String.fromCodePoint(Math.min(parseInt(n, 16), 0x10ffff)))
    .replace(/&quot;/g, '"')
    .replace(/&apos;|&#039;/g, "'")
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&amp;/g, '&');
}

const slug = (s) => String(s).toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');

// ── source parsers ─────────────────────────────────────────────────────────────────────────
// Each returns { items: [{ title, summary, matchText, date, link }], versions?, models?, live? }.
// A source that yields nothing it should (no items, no table rows) is "broken" (F13).

/** Anthropic model deprecations page (markdown form): model status table + deprecation history. */
export function parseAnthropicDeprecations(text, source) {
  const models = {};
  const row = /^\|\s*(claude-[a-z0-9.-]+)\s*\|\s*(Active|Legacy|Deprecated|Retired)\s*\|\s*([^|\n]*)\|\s*([^|\n]*)\|/gim;
  for (const m of text.matchAll(row)) {
    const retirementText = m[4].trim();
    models[m[1]] = {
      state: m[2][0].toUpperCase() + m[2].slice(1).toLowerCase(),
      retirement: /not sooner than/i.test(retirementText) ? null : parseHumanDate(retirementText),
      retirementText,
    };
  }
  const items = [];
  const headings = [...text.matchAll(/^###\s+(\d{4}-\d{2}-\d{2}):\s*(.+)$/gm)];
  headings.forEach((h, i) => {
    const end = i + 1 < headings.length ? headings[i + 1].index : text.length;
    const section = text.slice(h.index, end);
    const ids = [...new Set([...section.matchAll(/`(claude-[a-z0-9.-]+)`/g)].map((x) => x[1]))];
    items.push({
      title: `Deprecation: ${h[2]}`,
      summary: ids.length ? `Models: ${ids.join(', ')}` : '',
      matchText: section,
      date: h[1],
      link: `${source.page}#${slug(`${h[1]} ${h[2]}`)}`,
    });
  });
  if (Object.keys(models).length === 0) return { broken: 'model status table not found' };
  return { items, models };
}

/** Meta Graph API versions page: version table (release and expiration dates). */
export function parseMetaVersions(html, source) {
  const text = htmlToText(html).replace(/\s*\n\s*/g, ' | ');
  const versions = {};
  const re = /(v\d+\.\d+)\s*\|\s*([A-Z][a-z]+\.? \d{1,2},\s*\d{4})\s*\|\s*([A-Z][a-z]+\.? \d{1,2},\s*\d{4}|TBD)/g;
  for (const m of text.matchAll(re)) {
    if (versions[m[1]]) continue; // first table on the page is Graph API
    versions[m[1]] = { released: parseHumanDate(m[2]), expires: m[3] === 'TBD' ? null : parseHumanDate(m[3]) };
  }
  if (Object.keys(versions).length === 0) return { broken: 'version table not found' };
  const items = Object.entries(versions).map(([v, d]) => ({
    title: `Graph API ${v} released`,
    summary: d.expires ? `Expires ${d.expires}` : 'Expiration date TBD',
    matchText: `Graph API ${v}`,
    date: d.released,
    link: `${source.url}#${v.replace('.', '-')}`,
  }));
  return { items, versions };
}

/** WhatsApp Business Platform changelog: one item per dated section (anchor id like dec-14-2026). */
export function parseWhatsAppChangelog(html, source) {
  const anchors = [...String(html || '').matchAll(/\bid="([a-z]{3,4})-(\d{1,2})-(\d{4})"/g)];
  const items = [];
  const seen = new Set();
  anchors.forEach((a, i) => {
    const id = `${a[1]}-${a[2]}-${a[3]}`;
    if (seen.has(id)) return;
    seen.add(id);
    const month = MONTHS.indexOf(a[1].slice(0, 3));
    if (month < 0) return;
    const start = html.indexOf('>', a.index) + 1; // section content starts after the anchor's tag
    const end = i + 1 < anchors.length ? anchors[i + 1].index : Math.min(html.length, start + 200_000);
    const lines = htmlToText(html.slice(start, html.lastIndexOf('<', end))).split('\n').map((l) => l.trim()).filter(Boolean);
    const body = lines.filter((l) => !/^[A-Z][a-z]{2,8}\.? \d{1,2}, \d{4}$/.test(l)).join(' ');
    if (!body) return;
    items.push({
      title: `WhatsApp changelog ${iso(a[3], month + 1, a[2])}: ${body}`,
      summary: body,
      matchText: body,
      date: iso(a[3], month + 1, a[2]),
      link: `${source.url}#${id}`,
    });
  });
  if (items.length === 0) return { broken: 'no dated changelog sections found' };
  return { items };
}

/** Stripe API changelog (markdown form): one item per GA release; preview releases are skipped. */
export function parseStripeChangelog(text, source) {
  const items = [];
  const releases = [...text.matchAll(/^##\s+(\d{4}-\d{2}-\d{2})\.([a-z]+)\s*$/gm)];
  releases.forEach((r, i) => {
    const end = i + 1 < releases.length ? releases[i + 1].index : text.length;
    const section = text.slice(r.index, end);
    if (r[2] === 'preview') return;
    const rows = [...section.matchAll(/^\|\s*\[([^\]]+)\]\([^)]*\)\s*\|\s*([^|]*)\|\s*([^|]*)\|/gm)];
    const breaking = rows.filter((x) => /^\s*breaking/i.test(x[3])).length;
    const version = `${r[1]}.${r[2]}`;
    items.push({
      title: `API release ${version} (${rows.length} change${rows.length === 1 ? '' : 's'}, ${breaking} breaking)`,
      summary: rows.slice(0, 5).map((x) => x[1]).join('; '),
      matchText: rows.map((x) => `${x[1]} ${x[2]}`).join('\n') + (breaking ? `\n${breaking} breaking change(s)` : ''),
      date: r[1],
      link: `${source.page}#${version}`,
    });
  });
  if (releases.length === 0) return { broken: 'no API releases found' };
  return { items };
}

/** Stripe upgrades page: liveness only (it has no dated entries); a layout change is still reported. */
export function parseStripeUpgrades(text) {
  return /API version/i.test(text) ? { items: [], live: true } : { broken: 'page no longer mentions API versions' };
}

/** Paystack API changelog: dated headings (layout not machine-verified at build; see PR). */
export function parsePaystackChangelog(html, source) {
  const items = [];
  const seen = new Set();
  const lines = htmlToText(html).split('\n').map((l) => l.trim()).filter(Boolean);
  const dateOf = (line) => (/^\d{4}-\d{2}-\d{2}$/.test(line) ? line : /^[A-Z][a-z]+\.? \d{1,2},\s*\d{4}$/.test(line) ? parseHumanDate(line) : null);
  lines.forEach((line, i) => {
    const date = dateOf(line);
    if (!date) return;
    const after = lines.slice(i + 1, i + 6);
    const stop = after.findIndex((l) => dateOf(l));
    const rest = (stop < 0 ? after : after.slice(0, stop)).join(' ');
    if (!rest) return;
    const link = `${source.url}#${date}-${slug(rest).slice(0, 40)}`;
    if (seen.has(link)) return;
    seen.add(link);
    items.push({ title: rest, summary: rest, matchText: rest, date, link });
  });
  if (items.length === 0) return { broken: 'no dated changelog entries found' };
  return { items };
}

/** Paystack status RSS: planned-maintenance items only (outages are out of scope, #1664 §5). */
export function parsePaystackStatus(xml) {
  const entries = [...String(xml || '').matchAll(/<item>([\s\S]*?)<\/item>/g)];
  if (entries.length === 0) return { broken: 'no feed items found' };
  const items = [];
  for (const [, item] of entries) {
    const tag = (name) => {
      const m = new RegExp(`<${name}>([\\s\\S]*?)</${name}>`).exec(item);
      return m ? htmlToText(m[1].replace(/^<!\[CDATA\[|\]\]>$/g, '')).trim() : '';
    };
    const link = tag('link');
    if (!/^https:\/\/status\.paystack\.com\/maintenance\//.test(link)) continue;
    const pub = /(\d{1,2}) ([A-Za-z]{3}) (\d{4})/.exec(tag('pubDate'));
    const month = pub ? MONTHS.indexOf(pub[2].toLowerCase()) : -1;
    const title = tag('title');
    items.push({
      title: `Planned maintenance: ${title}`,
      summary: tag('description').split(/\s{2,}|\n/).filter(Boolean).slice(0, 3).join(' '),
      matchText: `${title}\n${tag('description')}`,
      date: month >= 0 ? iso(pub[3], month + 1, pub[1]) : null,
      link,
    });
  }
  return { items };
}

export const SOURCES = [
  {
    id: 'anthropic-deprecations', provider: 'anthropic', name: 'Anthropic model deprecations',
    url: 'https://platform.claude.com/docs/en/about-claude/model-deprecations.md',
    page: 'https://platform.claude.com/docs/en/about-claude/model-deprecations', accept: 'text/markdown', parse: parseAnthropicDeprecations,
  },
  {
    id: 'meta-graph-versions', provider: 'meta', name: 'Meta Graph API versions',
    url: 'https://developers.facebook.com/docs/graph-api/changelog/versions', accept: 'text/html', parse: parseMetaVersions,
  },
  {
    id: 'meta-whatsapp-changelog', provider: 'meta', name: 'WhatsApp Business Platform changelog',
    url: 'https://developers.facebook.com/docs/whatsapp/business-platform/changelog', accept: 'text/html', parse: parseWhatsAppChangelog,
  },
  {
    id: 'stripe-changelog', provider: 'stripe', name: 'Stripe API changelog',
    url: 'https://docs.stripe.com/changelog.md', page: 'https://docs.stripe.com/changelog', accept: 'text/markdown', parse: parseStripeChangelog,
  },
  {
    id: 'stripe-upgrades', provider: 'stripe', name: 'Stripe API upgrades',
    url: 'https://docs.stripe.com/upgrades.md', page: 'https://docs.stripe.com/upgrades', accept: 'text/markdown', parse: parseStripeUpgrades,
  },
  {
    id: 'paystack-changelog', provider: 'paystack', name: 'Paystack API changelog',
    url: 'https://paystack.com/docs/changelog/api/', accept: 'text/html', parse: parsePaystackChangelog,
    // paystack.com refuses automated requests (HTTP 403 on every docs page, checked 2026-12-30), and
    // the watcher does not try to get around that. The page is listed in the monthly digest to check
    // by hand instead of raising a "watcher broken" issue every week. Remove this line if it opens up.
    manual: 'Paystack refuses automated requests (HTTP 403)',
  },
  {
    id: 'paystack-status', provider: 'paystack', name: 'Paystack status (planned maintenance)',
    url: 'https://status.paystack.com/history.rss', page: 'https://status.paystack.com/history', accept: 'application/rss+xml', parse: parsePaystackStatus,
  },
];
for (const s of SOURCES) {
  s.page = s.page || s.url;
  s.host = new URL(s.url).host;
}

/** Fetch and parse one source. Never throws: a failure is a "broken" result (F13). */
export async function readSource(source, fetchImpl) {
  // A source marked manual is never fetched: it is listed in the digest to check by hand.
  if (source.manual) return { source, manual: source.manual, items: [] };
  try {
    const res = await fetchImpl(source.url, {
      // Ask for the one format the parser reads: Meta serves an older markdown copy of its pages
      // when markdown is acceptable, and the current page only as HTML.
      headers: { 'User-Agent': USER_AGENT, Accept: source.accept },
      redirect: 'follow',
      signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
    });
    if (!res.ok) return { source, broken: `HTTP ${Number(res.status) || 'error'}` };
    if (res.url && new URL(res.url).host !== source.host) return { source, broken: 'redirected to another site' };
    const text = await res.text();
    if (text.length > MAX_BYTES) return { source, broken: 'response too large' };
    const parsed = source.parse(text, source);
    if (parsed.broken) return { source, broken: parsed.broken };
    return { source, ...parsed };
  } catch (err) {
    return { source, broken: err && err.name === 'TimeoutError' ? 'timed out' : 'could not fetch or parse' };
  }
}

// ── findings ───────────────────────────────────────────────────────────────────────────────
/**
 * Findings for one run. Each: { key, provider, item, score, deadline, link, summary, entries, broken? }.
 * Score-1 items go to `digestItems` instead (F10, F15).
 */
export function buildFindings({ registry, results, today }) {
  const findings = [];
  const digestItems = [];
  const bySource = Object.fromEntries(results.map((r) => [r.source.id, r]));
  const coveredValues = new Map(); // value -> finding, so an item naming it is folded in, not filed twice

  for (const r of results) {
    if (!r.broken) continue;
    findings.push({
      key: `broken:${r.source.id}`, provider: r.source.provider, broken: true, score: 6,
      item: `watcher broken: ${r.source.name}`, deadline: null, link: r.source.page,
      summary: `The weekly watcher could not read this source (${r.broken}). Until it is fixed, silence from this source does not mean "no changes".`,
      entries: [],
    });
  }

  for (const e of registry.entries) {
    if (typeof e.value !== 'string') continue;
    let src;
    let state;
    if (e.kind === 'graph-api-version') {
      src = bySource['meta-graph-versions'];
      if (!src || src.broken) continue;
      const v = src.versions[e.value];
      if (!v) state = { notListed: true };
      else if (v.expires) state = { deadline: v.expires, item: `Graph API ${e.value} expires ${v.expires}` };
    } else if (e.kind === 'anthropic-model') {
      src = bySource['anthropic-deprecations'];
      if (!src || src.broken) continue;
      const m = src.models[e.value];
      if (!m) state = { notListed: true };
      else if (m.state === 'Retired') state = { score: 10, deadline: m.retirement, item: `${e.value} is retired` };
      else if (m.retirement) state = { deadline: m.retirement, item: `${e.value} retires ${m.retirement}` };
    }
    if (!state) continue;
    const f = {
      key: `entry:${e.id}`, provider: e.provider, link: src.source.page, entries: [{ entry: e, words: [] }],
      deadline: state.deadline || null,
    };
    if (state.notListed) {
      Object.assign(f, { score: 6, item: `${e.value} is not listed on ${src.source.name}`,
        summary: 'The registered value no longer appears on the provider page. The page layout may have changed, or the value was removed.' });
    } else {
      f.score = state.score || scoreForDeadline(state.deadline, today);
      f.item = state.item;
      f.summary = `Registry deadline: ${e.deadline}. Provider page now says: ${state.deadline || 'no date'}.`;
    }
    findings.push(f);
    coveredValues.set(e.value, f);
  }

  for (const r of results) {
    if (r.broken) continue;
    for (const it of r.items || []) {
      if (!it.date || daysBetween(today, it.date) < -LOOKBACK_DAYS) continue;
      const link = safeLink(it.link, r.source.host);
      if (!link) continue;
      // Only the page's own words count, never the labels this script adds to titles.
      const text = it.matchText;
      const matches = matchKeywords(registry, r.source.provider, text);
      const score = scoreForItem(matches, text);
      const folded = [...coveredValues.entries()].find(([v, f]) => f.provider === r.source.provider && text.includes(v));
      if (folded) {
        // A notice about a registered value joins that value's issue and keeps the higher score.
        folded[1].related = [...(folded[1].related || []), { title: it.title, link }];
        folded[1].score = Math.max(folded[1].score, score);
        continue;
      }
      const base = { key: `item:${link}`, provider: r.source.provider, item: it.title, summary: it.summary, date: it.date, link };
      if (score === 1) digestItems.push(base);
      else findings.push({ ...base, score, deadline: null, entries: matches });
    }
  }
  return { findings, digestItems };
}

// ── issue text ─────────────────────────────────────────────────────────────────────────────
const KEY_RE = /<!-- outside-change-key: ([A-Za-z0-9:._/#?=&%+,;~-]+) -->/;
const DEADLINE_RE = /<!-- outside-change-deadline: (\d{4}-\d{2}-\d{2}) -->/;
const STORE_RE = /<!-- outside-change-digest-store: ([A-Za-z0-9+/=]*) -->/;
// Set by the watcher when it closes a "watcher broken" issue because the source reads again (F13).
const RECOVERED_MARK = '<!-- outside-change-recovered -->';
export const issueKey = (issue) => (KEY_RE.exec(issue.body || '') || [])[1] || null;
export const titleScore = (title) => {
  const m = / — score (\d+)\/10$/.exec(title || '');
  return m ? Number(m[1]) : null;
};

export function issueTitle(f, score) {
  return `[outside-change] ${PROVIDER_NAMES[f.provider] || f.provider}: ${titleText(f.item)} — score ${score}/10`;
}

export function issueBody(f, fileLists) {
  const lines = [`<!-- outside-change-key: ${f.key} -->`];
  if (f.deadline) lines.push(`<!-- outside-change-deadline: ${f.deadline} -->`);
  lines.push(
    `**Provider:** ${PROVIDER_NAMES[f.provider] || md(f.provider)}`,
    `**Item:** ${md(f.item)}`,
    `**Score:** ${f.score}/10`,
    `**Deadline:** ${f.deadline || 'none announced'}`,
    `**Source:** [${md(f.link, 200)}](${f.link})`,
  );
  if (f.summary) lines.push('', md(f.summary));
  if (f.related && f.related.length) {
    lines.push('', '**Related notices:**', ...f.related.map((r) => `- [${md(r.title, 160)}](${r.link})`));
  }
  if (f.entries && f.entries.length) {
    lines.push('', '**Registry entries affected** (`docs/ops/provider-registry.json`):');
    for (const { entry, words } of f.entries) {
      const files = fileLists[entry.id] || { source: [], test: [] };
      const matched = words.length ? `, matched: ${words.map((w) => md(w, 40)).join(', ')}` : '';
      lines.push(`- \`${md(entry.id, 80)}\` (${md(entry.kind, 40)}, value ${entry.value ? `\`${md(entry.value, 80)}\`` : 'not pinned'}${matched}): ${files.source.length} non-test file(s), ${files.test.length} test file(s)`);
      if (files.source.length) {
        lines.push('  <details><summary>Non-test files</summary>', '', ...files.source.map((p) => `  - ${md(p, 200)}`), '', '  </details>');
      }
    }
  }
  lines.push(
    '',
    `_Opened by the weekly outside-change watcher (#1664). Score rules: ${SCORE_RULES}. ` +
      'To override, add one label `score:1` … `score:10`; the watcher then keeps that score. ' +
      'Close the issue once handled; a closed issue is not reopened._',
  );
  return lines.join('\n');
}

// ── digest (F15) ───────────────────────────────────────────────────────────────────────────
export const digestTitle = (month) => `[outside-change] monthly digest ${month}`;

export function readStore(issue) {
  const m = STORE_RE.exec(issue.body || '');
  if (!m) return [];
  try {
    const data = JSON.parse(Buffer.from(m[1], 'base64').toString('utf8'));
    return Array.isArray(data)
      ? data.filter((x) => x && typeof x.link === 'string' && typeof x.item === 'string').map((x) => ({
          provider: String(x.provider || ''), item: x.item, link: x.link, date: typeof x.date === 'string' ? x.date : '',
        }))
      : [];
  } catch {
    return [];
  }
}

/** Major-version lags from `npm outdated --json` (F15a). Returns null if the output is unreadable. */
export function majorLags(outdatedJson) {
  if (outdatedJson == null) return null;
  if (typeof outdatedJson === 'string' && !outdatedJson.trim()) return null;
  let data;
  try {
    data = typeof outdatedJson === 'string' ? JSON.parse(outdatedJson) : outdatedJson;
  } catch {
    return null;
  }
  if (!data || typeof data !== 'object' || Array.isArray(data) || 'error' in data) return null;
  const major = (v) => {
    const m = /^(\d+)\./.exec(String(v || ''));
    return m ? Number(m[1]) : null;
  };
  const lags = [];
  for (const [name, info] of Object.entries(data)) {
    const list = Array.isArray(info) ? info : [info];
    for (const i of list) {
      const cur = major(i && i.current);
      const lat = major(i && i.latest);
      if (cur !== null && lat !== null && lat > cur) lags.push({ name, current: String(i.current), latest: String(i.latest) });
    }
  }
  return lags.sort((a, b) => a.name.localeCompare(b.name));
}

export function digestBody({ month, store, lags, openIssues }) {
  const lines = [`<!-- outside-change-key: digest:${month} -->`];
  lines.push(`<!-- outside-change-digest-store: ${Buffer.from(JSON.stringify(store)).toString('base64')} -->`);
  lines.push(`Monthly outside-change digest for ${month} (#1664 F15). Updated by each weekly run.`, '');
  lines.push('### Major-version lags (Dependabot does not open these)');
  for (const [dir, list] of lags) {
    lines.push('', `**${dir}**`);
    if (list === null) lines.push('- Could not read `npm outdated` output this run. This is not "no lags".');
    else if (list.length === 0) lines.push('- none');
    else {
      lines.push('', '| Package | Current | Latest |', '| --- | --- | --- |');
      for (const l of list) lines.push(`| ${md(l.name, 100)} | ${md(l.current, 40)} | ${md(l.latest, 40)} |`);
    }
  }
  lines.push('', '### Changelog items with no keyword match (score 1)');
  if (store.length === 0) lines.push('- none this month');
  for (const s of store) lines.push(`- ${md(s.date, 10)} · ${PROVIDER_NAMES[s.provider] || md(s.provider, 20)} · [${md(s.item, 160)}](${s.link})`);
  lines.push('', '### Check by hand (the watcher cannot read these)');
  const manual = SOURCES.filter((s) => s.manual);
  if (manual.length === 0) lines.push('- none');
  for (const s of manual) lines.push(`- [${md(s.name, 100)}](${s.page}): ${md(s.manual, 200)}. Look for changes since last month.`);
  lines.push('', '### Open outside-change issues');
  if (openIssues.length === 0) lines.push('- none');
  for (const i of openIssues) {
    const deadline = (DEADLINE_RE.exec(i.body || '') || [])[1];
    lines.push(`- ${i.number ? `#${i.number}` : '(new this run)'} ${md(i.title, 200)}${deadline ? ` · deadline ${deadline}` : ''}`);
  }
  return lines.join('\n');
}

// ── GitHub ─────────────────────────────────────────────────────────────────────────────────
export function githubWriter({ token, repo, fetchImpl, dryRun }) {
  if (!/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(repo || '')) throw new Error('GITHUB_REPOSITORY must be owner/name');
  const call = async (method, path, body) => {
    const headers = { Accept: 'application/vnd.github+json', 'X-GitHub-Api-Version': '2022-11-28', 'User-Agent': USER_AGENT };
    if (token) headers.Authorization = `Bearer ${token}`;
    if (body) headers['Content-Type'] = 'application/json';
    const res = await fetchImpl(`https://api.github.com/repos/${repo}${path}`, { method, headers, body: body ? JSON.stringify(body) : undefined });
    if (!res.ok) {
      const err = new Error(`GitHub ${method} ${path.split('?')[0]} failed (${res.status})`);
      err.status = res.status;
      throw err;
    }
    return res.status === 204 ? null : res.json();
  };
  const write = async (method, path, body) => (dryRun ? { number: null, dryRun: true } : call(method, path, body));
  return {
    async listIssues() {
      const all = [];
      for (let page = 1; page <= 50; page += 1) {
        const batch = await call('GET', `/issues?labels=${LABEL}&state=all&per_page=100&page=${page}`);
        all.push(...batch.filter((i) => !i.pull_request));
        if (batch.length < 100) break;
      }
      return all;
    },
    async ensureLabel() {
      try {
        await call('GET', `/labels/${LABEL}`);
      } catch (err) {
        if (err.status !== 404) throw err;
        await write('POST', '/labels', { name: LABEL, color: 'd93f0b', description: 'Outside service change that may affect Waaiio (#1664)' });
      }
    },
    create: (title, body) => write('POST', '/issues', { title, body, labels: [LABEL] }),
    comment: (n, body) => write('POST', `/issues/${n}/comments`, { body }),
    update: (n, fields) => write('PATCH', `/issues/${n}`, fields),
  };
}

// ── reconcile ──────────────────────────────────────────────────────────────────────────────
export async function reconcile({ findings, digestItems, issues, gh, today, fileLists, lags }) {
  const log = [];
  const mine = issues.filter((i) => i.user && i.user.login === WATCHER_LOGIN && issueKey(i));
  const month = today.slice(0, 7);
  const digests = mine.filter((i) => issueKey(i).startsWith('digest:'));
  const tracked = mine.filter((i) => !issueKey(i).startsWith('digest:'));
  const byKey = new Map();
  for (const i of tracked) {
    const prev = byKey.get(issueKey(i));
    const newer = (i.number || 0) > (prev?.number || 0);
    if (!prev || (prev.state !== 'open' && (i.state === 'open' || newer))) byKey.set(issueKey(i), i);
  }
  const touched = new Set();

  const rescore = async (issue, ruleScore, f) => {
    const override = overrideScore(issue);
    const score = override ?? ruleScore;
    const prev = titleScore(issue.title);
    let note;
    if (override !== null) note = `Owner override \`score:${override}\` kept (the rules give ${ruleScore}/10).`;
    else if (prev !== null && score > prev) note = `Score rose from ${prev}/10.`;
    else if (prev !== null && score < prev) note = `Score fell from ${prev}/10.`;
    else note = 'Score unchanged.';
    const stored = (DEADLINE_RE.exec(issue.body || '') || [])[1];
    if (f && f.deadline && f.deadline !== stored) {
      // A revised deadline is written back so later weeks count down from it (F11).
      const body = issueBody({ ...f, score }, fileLists);
      await gh.update(issue.number, { body });
      issue.body = body;
      note += ` Deadline changed from ${stored || 'none'} to ${f.deadline}.`;
      log.push(`#${issue.number}: deadline now ${f.deadline}`);
    }
    if (prev !== score) {
      const title = f ? issueTitle(f, score) : issue.title.replace(/ — score \d+\/10$/, ` — score ${score}/10`);
      await gh.update(issue.number, { title });
      issue.title = title;
      log.push(`#${issue.number}: re-titled to score ${score}/10`);
    }
    const deadline = (f && f.deadline) || stored;
    await gh.comment(issue.number, `Checked ${today}: score ${score}/10. ${note}${deadline ? ` Deadline ${deadline} (${daysBetween(today, deadline)} days).` : ''}`);
    log.push(`#${issue.number}: weekly comment (score ${score}/10)`);
  };

  for (const f of findings) {
    const existing = byKey.get(f.key);
    if (existing) {
      const recovered = f.key.startsWith('broken:') && existing.state !== 'open' && (existing.body || '').includes(RECOVERED_MARK);
      if (!recovered) {
        touched.add(existing);
        if (existing.state !== 'open') {
          log.push(`#${existing.number}: closed, not reopened (${f.key})`);
          continue;
        }
        await rescore(existing, f.score, f);
        continue;
      }
      // The watcher closed the earlier issue when the source read again; it broke again, so open a new one (F13).
    }
    const created = await gh.create(issueTitle(f, f.score), issueBody(f, fileLists));
    const issue = { number: created && created.number, title: issueTitle(f, f.score), body: issueBody(f, fileLists), state: 'open', labels: [], user: { login: WATCHER_LOGIN } };
    tracked.push(issue);
    byKey.set(f.key, issue);
    touched.add(issue);
    log.push(`${issue.number ? `#${issue.number}` : 'new'}: opened "${issue.title}"`);
  }

  // F11: open issues not found again this run still count down from their stored deadline.
  // F13: a source that reads again closes its "watcher broken" issue.
  const brokenNow = new Set(findings.filter((f) => f.broken).map((f) => f.key));
  for (const issue of tracked) {
    if (issue.state !== 'open' || touched.has(issue)) continue;
    const key = issueKey(issue) || '';
    if (key.startsWith('broken:') && !brokenNow.has(key)) {
      await gh.comment(issue.number, `Checked ${today}: the source is readable again. Closing.`);
      const body = `${issue.body || ''}\n${RECOVERED_MARK}`;
      await gh.update(issue.number, { state: 'closed', state_reason: 'completed', body });
      issue.state = 'closed';
      issue.body = body;
      log.push(`#${issue.number}: source readable again, closed`);
      continue;
    }
    const deadline = (DEADLINE_RE.exec(issue.body || '') || [])[1];
    // With no deadline the rules keep the score it was opened with; an Owner override still applies (F10, F11).
    const ruleScore = deadline ? scoreForDeadline(deadline, today) : titleScore(issue.title);
    if (ruleScore !== null) await rescore(issue, ruleScore, null);
  }

  // F15 monthly digest; the digests are also the store of score-1 items between runs.
  const seenLinks = new Set([...digests.flatMap(readStore).map((s) => s.link), ...tracked.map(issueKey).filter(Boolean).map((k) => k.replace(/^item:/, ''))]);
  const current = digests.find((d) => issueKey(d) === `digest:${month}`);
  const store = current ? readStore(current) : [];
  for (const d of digestItems) {
    if (seenLinks.has(d.link)) continue;
    seenLinks.add(d.link);
    store.push({ provider: d.provider, item: cleanText(d.item, 200), link: d.link, date: d.date || '' });
  }
  const openIssues = tracked.filter((i) => i.state === 'open');
  const body = digestBody({ month, store, lags, openIssues });
  let digestNumber;
  if (current) {
    await gh.update(current.number, { body });
    digestNumber = current.number;
    log.push(`#${current.number}: digest ${month} updated (${store.length} score-1 item(s))`);
  } else {
    const created = await gh.create(digestTitle(month), body);
    digestNumber = created && created.number;
    log.push(`${digestNumber ? `#${digestNumber}` : 'new'}: digest ${month} opened (${store.length} score-1 item(s))`);
  }
  for (const d of digests) {
    if (d === current || d.state !== 'open') continue;
    await gh.comment(d.number, `Closed: the digest for ${month} is ${digestNumber ? `#${digestNumber}` : 'open'}.`);
    await gh.update(d.number, { state: 'closed', state_reason: 'completed' });
    log.push(`#${d.number}: previous digest closed`);
  }
  return log;
}

// ── run ────────────────────────────────────────────────────────────────────────────────────
export function generatedFileLists(root, registry, files) {
  const results = scanFiles(root, files || trackedFiles(root));
  return Object.fromEntries(listEntries(registry, results).map((e) => [e.id, { source: e.source, test: e.test }]));
}

export async function runWatch({ root, env = process.env, fetchImpl = fetch, today = new Date().toISOString().slice(0, 10), files, registry: given } = {}) {
  const dryRun = env.DRY_RUN === 'true';
  // `registry` is for tests only; the scheduled run always reads the committed registry.
  const registry = given || loadRegistry(root);
  const errors = validateRegistry(registry);
  if (errors.length) throw new Error(`registry invalid: ${errors.join('; ')}`);
  const results = await Promise.all(SOURCES.map((s) => readSource(s, fetchImpl)));
  const { findings, digestItems } = buildFindings({ registry, results, today });
  const readJson = (p) => (p && existsSync(p) ? readFileSync(p, 'utf8') : null);
  const lags = [
    ['/', majorLags(readJson(env.OUTDATED_ROOT_JSON))],
    ['/admin', majorLags(readJson(env.OUTDATED_ADMIN_JSON))],
  ];
  const gh = githubWriter({ token: env.GITHUB_TOKEN, repo: env.GITHUB_REPOSITORY, fetchImpl, dryRun });
  if (!dryRun) await gh.ensureLabel();
  const issues = await gh.listIssues();
  const log = await reconcile({ findings, digestItems, issues, gh, today, fileLists: generatedFileLists(root, registry, files), lags });

  const summary = [
    `## Outside-change watcher ${today}${dryRun ? ' (dry run: nothing written)' : ''}`,
    '',
    '| Source | Result |',
    '| --- | --- |',
    ...results.map((r) => `| ${r.source.name} | ${r.broken ? `BROKEN: ${r.broken}` : r.manual ? 'CHECK BY HAND (listed in the monthly digest)' : `${(r.items || []).length} item(s) read`} |`),
    '',
    `Findings filed or rechecked: ${findings.length}. Score-1 items for the digest: ${digestItems.length}.`,
    '',
    ...findings.map((f) => `- ${titleText(f.item, 120)}: score ${f.score}/10`),
    '',
    '### Actions',
    ...log.map((l) => `- ${l}${dryRun ? ' (planned)' : ''}`),
  ].join('\n');
  return { findings, digestItems, log, summary, results };
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const root = fileURLToPath(new URL('../..', import.meta.url));
  runWatch({ root })
    .then(({ summary }) => {
      console.log(summary);
      if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, `${summary}\n`);
    })
    .catch((err) => {
      console.error(`outside-change watcher FAILED: ${err.message}`);
      process.exitCode = 1;
    });
}
