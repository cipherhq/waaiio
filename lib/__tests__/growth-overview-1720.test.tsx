// @vitest-environment jsdom
/**
 * #1720: the Growth overview. Renders the real page against a small in-memory
 * database that, like PostgREST, refuses any read naming a table or column the
 * final-state schema (migration 241, 237) does not have. Owner decision
 * 2027-01-01 (option A): Eligible = latest WhatsApp-marketing consent granted and
 * unexpired, not opted out; Need Consent = every other contact not opted out;
 * Credits = getBalance().available; activity = latest imports and campaigns; a
 * failed read shows an error, never zeros.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, render, screen, within } from '@testing-library/react';

type Row = Record<string, unknown>;
const SCHEMA: Record<string, string[]> = {
  growth_contacts: ['id', 'business_id', 'first_name', 'last_name', 'phone', 'email', 'country_code', 'birthday', 'tags', 'custom_fields', 'import_id', 'source', 'status', 'created_at', 'updated_at'],
  customer_consents: ['id', 'business_id', 'phone', 'channel', 'purpose', 'status', 'source', 'evidence_reference', 'policy_version', 'granted_at', 'expires_at', 'revoked_at', 'created_by', 'created_at'],
  messaging_opt_outs: ['id', 'phone', 'business_id', 'channel', 'opt_out_type', 'opted_out_at', 'source_message_id', 'resubscribed_at', 'created_at'],
  growth_imports: ['id', 'business_id', 'filename', 'total_rows', 'valid_rows', 'duplicate_rows', 'invalid_rows', 'status', 'field_mapping', 'created_by', 'created_at', 'completed_at'],
  growth_campaigns: ['id', 'business_id', 'name', 'type', 'status', 'template_id', 'target_segment', 'total_recipients', 'credits_reserved', 'credits_consumed', 'scheduled_at', 'started_at', 'completed_at', 'created_by', 'created_at'],
  growth_credits: ['id', 'business_id', 'type', 'amount', 'remaining', 'source', 'reference', 'expires_at', 'created_at'],
};

const m = vi.hoisted(() => ({ tables: {} as Record<string, Record<string, unknown>[]>, failTable: null as string | null }));

function query(table: string) {
  const cols = SCHEMA[table];
  let bad = !cols;
  const need = (c: string) => { if (!cols || !cols.includes(c)) bad = true; };
  const preds: Array<(r: Row) => boolean> = [];
  let head = false; let count = false; let from = 0; let to: number | null = null; let limit: number | null = null;
  const orders: Array<[string, boolean]> = [];
  const cmp = (a: unknown, b: unknown) => (a == null ? -1 : b == null ? 1 : String(a) < String(b) ? -1 : String(a) > String(b) ? 1 : 0);
  const q: Record<string, unknown> = {
    select(c: string, o?: { count?: string; head?: boolean }) {
      head = !!o?.head; count = !!o?.count;
      for (const col of c.split(',').map(x => x.trim())) if (col !== '*') need(col);
      return q;
    },
    eq(c: string, v: unknown) { need(c); preds.push(r => r[c] === v); return q; },
    is(c: string, v: null) { need(c); preds.push(r => r[c] == v); return q; },
    gt(c: string, v: unknown) { need(c); preds.push(r => cmp(r[c], v) > 0); return q; },
    in(c: string, v: unknown[]) { need(c); preds.push(r => v.includes(r[c])); return q; },
    or(expr: string) {
      const terms = expr.split(',').map(t => { const [c, op, ...rest] = t.split('.'); need(c); return { c, op, v: rest.join('.') }; });
      preds.push(r => terms.some(t => (t.op === 'is' ? r[t.c] == null : t.op === 'gt' ? r[t.c] != null && cmp(r[t.c], t.v) > 0 : false)));
      return q;
    },
    order(c: string, o?: { ascending?: boolean }) { need(c); orders.push([c, o?.ascending !== false]); return q; },
    range(a: number, b: number) { from = a; to = b; return q; },
    limit(n: number) { limit = n; return q; },
    maybeSingle() { return q; },
    then(resolve: (v: unknown) => void) {
      if (bad) return resolve({ data: null, error: { code: '42703', message: `bad read on ${table}` }, count: null });
      if (m.failTable === table) return resolve({ data: null, error: { message: 'down' }, count: null });
      let out = (m.tables[table] || []).filter(r => preds.every(p => p(r)));
      for (const [c, asc] of [...orders].reverse()) out = [...out].sort((a, b) => (asc ? 1 : -1) * cmp(a[c], b[c]));
      const n = out.length;
      out = out.slice(from, to === null ? undefined : to + 1);
      if (limit !== null) out = out.slice(0, limit);
      return resolve({ data: head ? null : out, error: null, count: count ? n : null });
    },
  };
  return q;
}

vi.mock('@/components/dashboard/DashboardProvider', () => ({ useBusiness: () => ({ id: 'biz-1', name: 'TestBiz', country_code: 'NG' }) }));
vi.mock('@/components/dashboard/PageHelp', () => ({ PageHelp: () => null }));
vi.mock('@/hooks/useOwnNumberInUse', () => ({ useOwnNumberInUse: () => false }));
vi.mock('next/link', () => ({ default: ({ href, children, ...rest }: { href: string; children: React.ReactNode }) => <a href={href} {...rest}>{children}</a> }));
vi.mock('@/lib/supabase/client', () => ({ createClient: () => ({ from: (t: string) => query(t) }) }));

import GrowthOverviewPage from '@/app/dashboard/growth/page';

const B = 'biz-1';
const future = '2099-01-01T00:00:00Z';
const past = '2020-01-01T00:00:00Z';

beforeEach(() => {
  m.failTable = null;
  m.tables = {
    growth_contacts: [
      { id: 'c1', business_id: B, phone: '2348000000001' }, // granted → eligible
      { id: 'c2', business_id: B, phone: '2348000000002' }, // latest is revoked → need consent
      { id: 'c3', business_id: B, phone: '2348000000003' }, // granted but expired → need consent
      { id: 'c4', business_id: B, phone: '2348000000004' }, // no consent → need consent
      { id: 'c5', business_id: B, phone: '2348000000005' }, // granted but opted out → neither
      { id: 'c6', business_id: B, phone: '2348000000006' }, // opted out then resubscribed, granted → eligible
      { id: 'c7', business_id: B, phone: '2348000000007' }, // opted out of SMS only, granted → eligible
      { id: 'c8', business_id: B, phone: '2348000000008' }, // opted out of all channels, granted → neither
      { id: 'x1', business_id: 'other', phone: '2348000000009' },
    ],
    customer_consents: [
      { id: 'k1', business_id: B, phone: '+2348000000001', channel: 'whatsapp', purpose: 'marketing', status: 'granted', expires_at: null, created_at: '2026-12-01T00:00:00Z' },
      { id: 'k2a', business_id: B, phone: '+2348000000002', channel: 'whatsapp', purpose: 'marketing', status: 'granted', expires_at: null, created_at: '2026-11-01T00:00:00Z' },
      { id: 'k2b', business_id: B, phone: '+2348000000002', channel: 'whatsapp', purpose: 'marketing', status: 'revoked', expires_at: null, created_at: '2026-12-01T00:00:00Z' },
      { id: 'k3', business_id: B, phone: '+2348000000003', channel: 'whatsapp', purpose: 'marketing', status: 'granted', expires_at: past, created_at: '2019-12-01T00:00:00Z' },
      { id: 'k4', business_id: B, phone: '+2348000000004', channel: 'sms', purpose: 'marketing', status: 'granted', expires_at: null, created_at: '2026-12-01T00:00:00Z' },
      { id: 'k5', business_id: B, phone: '+2348000000005', channel: 'whatsapp', purpose: 'marketing', status: 'granted', expires_at: future, created_at: '2026-12-01T00:00:00Z' },
      { id: 'k6', business_id: B, phone: '+2348000000006', channel: 'whatsapp', purpose: 'marketing', status: 'granted', expires_at: null, created_at: '2026-12-01T00:00:00Z' },
      { id: 'k7', business_id: B, phone: '+2348000000007', channel: 'whatsapp', purpose: 'marketing', status: 'granted', expires_at: null, created_at: '2026-12-01T00:00:00Z' },
      { id: 'k8', business_id: B, phone: '+2348000000008', channel: 'whatsapp', purpose: 'marketing', status: 'granted', expires_at: null, created_at: '2026-12-01T00:00:00Z' },
    ],
    messaging_opt_outs: [
      { id: 'o5', business_id: B, phone: '+2348000000005', channel: 'whatsapp', resubscribed_at: null },
      { id: 'o6', business_id: B, phone: '+2348000000006', channel: 'whatsapp', resubscribed_at: '2026-12-10T00:00:00Z' },
      { id: 'o7', business_id: B, phone: '+2348000000007', channel: 'sms', resubscribed_at: null },
      { id: 'o8', business_id: B, phone: '+2348000000008', channel: 'all', resubscribed_at: null },
    ],
    growth_imports: [{ id: 'i1', business_id: B, filename: 'customers.csv', created_at: '2026-12-02T00:00:00Z' }],
    growth_campaigns: [{ id: 'g1', business_id: B, name: 'December promo', status: 'draft', credits_reserved: 30, credits_consumed: 10, created_at: '2026-12-03T00:00:00Z' }],
    growth_credits: [
      { id: 'r1', business_id: B, type: 'purchased', amount: 100, remaining: 100, expires_at: null },
      { id: 'r2', business_id: B, type: 'bonus', amount: 50, remaining: 50, expires_at: past },
    ],
  };
});
afterEach(cleanup);

async function card(label: string) {
  const el = await screen.findByText(label);
  return within(el.parentElement as HTMLElement).getByText(/^\d+$/).textContent;
}

describe('Growth overview (#1720)', () => {
  it('counts Eligible and Need Consent by the consent rule, and reads only columns that exist', async () => {
    render(<GrowthOverviewPage />);
    expect(await card('Imported Contacts')).toBe('8');
    expect(await card('WhatsApp Eligible')).toBe('3'); // c1, c6, c7 (an SMS-only opt-out does not block WhatsApp)
    expect(await card('Need Consent')).toBe('3'); // c2, c3, c4 (c5 and c8 are opted out of WhatsApp)
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('Opted Out uses the same rule: resubscribed and SMS-only opt-outs are not counted', async () => {
    render(<GrowthOverviewPage />);
    expect(await card('Opted Out')).toBe('2'); // o5 (whatsapp), o8 (all); o6 resubscribed, o7 SMS only
  });

  it('credits are getBalance().available: unexpired remaining minus campaign reservations', async () => {
    render(<GrowthOverviewPage />);
    expect(await card('Credits Available')).toBe('80'); // 100 − (30 − 10)
  });

  it('recent activity lists the latest imports and campaigns, newest first', async () => {
    render(<GrowthOverviewPage />);
    await screen.findByText('Recent Activity');
    const rows = screen.getAllByText(/customers\.csv|December promo/).map(e => e.textContent);
    expect(rows).toEqual(['December promo', 'customers.csv']);
    expect(screen.queryByText('No activity yet')).toBeNull();
  });

  it.each(['growth_contacts', 'customer_consents', 'messaging_opt_outs', 'growth_imports', 'growth_campaigns', 'growth_credits'])(
    'a failed %s read shows an error, never zeros',
    async table => {
      m.failTable = table;
      render(<GrowthOverviewPage />);
      expect((await screen.findByRole('alert')).textContent).toContain('Failed to load');
      expect(screen.queryByText('WhatsApp Eligible')).toBeNull();
    },
  );
});
