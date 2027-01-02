// @vitest-environment jsdom
/**
 * #1776: the Growth Contacts and Campaigns pages read columns growth_contacts and growth_campaigns
 * don't have (has_consent, opted_out, recipient_count, sent/delivered/converted_count), so both
 * lists failed. Renders the real pages against the #1720 schema-strict in-memory database, which
 * refuses any read naming a missing table or column.
 * - Contacts: consent badges and filters follow the shared rule (lib/growth/contact-consent-state,
 *   the Growth overview's, Owner decision #1720 option A); a failed read shows "Failed to load"
 *   with Try again, never an empty list.
 * - Campaigns: Recipients = total_recipients; Sent/Delivered/Converted counted from
 *   growth_campaign_recipients; a failed list or credits read shows an error, never zeros.
 *   Owner decision 2027-01-02: Create Campaign and Send are hidden until real sending is built.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';

type Row = Record<string, unknown>;
const SCHEMA: Record<string, string[]> = {
  growth_contacts: ['id', 'business_id', 'first_name', 'last_name', 'phone', 'email', 'country_code', 'birthday', 'tags', 'custom_fields', 'import_id', 'source', 'status', 'created_at', 'updated_at'],
  customer_consents: ['id', 'business_id', 'phone', 'channel', 'purpose', 'status', 'source', 'evidence_reference', 'policy_version', 'granted_at', 'expires_at', 'revoked_at', 'created_by', 'created_at'],
  messaging_opt_outs: ['id', 'phone', 'business_id', 'channel', 'opt_out_type', 'opted_out_at', 'source_message_id', 'resubscribed_at', 'created_at'],
  growth_imports: ['id', 'business_id', 'filename', 'total_rows', 'valid_rows', 'duplicate_rows', 'invalid_rows', 'status', 'field_mapping', 'created_by', 'created_at', 'completed_at'],
  growth_campaigns: ['id', 'business_id', 'name', 'type', 'status', 'template_id', 'target_segment', 'total_recipients', 'credits_reserved', 'credits_consumed', 'scheduled_at', 'started_at', 'completed_at', 'created_by', 'created_at'],
  growth_credits: ['id', 'business_id', 'type', 'amount', 'remaining', 'source', 'reference', 'expires_at', 'created_at'],
  growth_campaign_recipients: ['id', 'campaign_id', 'contact_id', 'phone', 'channel', 'status', 'credits_used', 'sent_at', 'delivered_at', 'clicked_at', 'converted_at', 'error_message', 'created_at'],
};

const m = vi.hoisted(() => ({ tables: {} as Record<string, Record<string, unknown>[]>, failTable: null as string | null, failOnce: false, reads: [] as string[] }));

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
      if (m.failTable === table) { if (m.failOnce) m.failTable = null; return resolve({ data: null, error: { message: 'down' }, count: null }); }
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
vi.mock('@/hooks/useOwnNumberInUse', () => ({ useOwnNumberInUse: () => false, useOwnNumberInUseState: () => false }));
vi.mock('next/navigation', () => ({ useRouter: () => ({ replace: vi.fn(), push: vi.fn() }) }));
vi.mock('next/link', () => ({ default: ({ href, children, ...rest }: { href: string; children: React.ReactNode }) => <a href={href} {...rest}>{children}</a> }));
vi.mock('@/lib/supabase/client', () => ({ createClient: () => ({ from: (t: string) => { m.reads.push(t); return query(t); } }) }));

import GrowthContactsPage from '@/app/dashboard/growth/contacts/page';
import GrowthCampaignsPage from '@/app/dashboard/growth/campaigns/page';

const B = 'biz-1';
const past = '2020-01-01T00:00:00Z';
const contact = (id: string, first_name: string, phone: string, created_at: string) => ({ id, business_id: B, first_name, last_name: null, phone, email: null, tags: null, created_at });
const consent = (id: string, phone: string, status: string, expires_at: string | null, created_at = '2026-12-01T00:00:00Z') =>
  ({ id, business_id: B, phone, channel: 'whatsapp', purpose: 'marketing', status, expires_at, created_at });

beforeEach(() => {
  m.failTable = null; m.failOnce = false; m.reads = [];
  m.tables = {
    growth_contacts: [
      contact('c1', 'Ada', '2348000000001', '2026-12-08T00:00:00Z'), // granted → Has Consent
      contact('c2', 'Bola', '2348000000002', '2026-12-07T00:00:00Z'), // latest revoked → Needs Consent
      contact('c3', 'Chidi', '2348000000003', '2026-12-06T00:00:00Z'), // expired → Needs Consent
      contact('c4', 'Dayo', '2348000000004', '2026-12-05T00:00:00Z'), // none → Needs Consent
      contact('c5', 'Efe', '2348000000005', '2026-12-04T00:00:00Z'), // granted, opted out → Opted Out
      contact('c6', 'Femi', '2348000000006', '2026-12-03T00:00:00Z'), // resubscribed, granted → Has Consent
      { ...contact('x1', 'Other', '2348000000009', '2026-12-09T00:00:00Z'), business_id: 'other' },
    ],
    customer_consents: [
      consent('k1', '+2348000000001', 'granted', null),
      consent('k2a', '+2348000000002', 'granted', null, '2026-11-01T00:00:00Z'),
      consent('k2b', '+2348000000002', 'revoked', null, '2026-12-01T00:00:00Z'),
      consent('k3', '+2348000000003', 'granted', past, '2019-12-01T00:00:00Z'),
      consent('k5', '+2348000000005', 'granted', null),
      consent('k6', '+2348000000006', 'granted', null),
    ],
    messaging_opt_outs: [
      { id: 'o5', business_id: B, phone: '+2348000000005', channel: 'all', resubscribed_at: null },
      { id: 'o6', business_id: B, phone: '+2348000000006', channel: 'whatsapp', resubscribed_at: '2026-12-10T00:00:00Z' },
    ],
    growth_campaigns: [
      { id: 'g1', business_id: B, name: 'December promo', type: 'whatsapp_template', status: 'draft', total_recipients: 12, credits_reserved: 0, credits_consumed: 0, created_at: '2026-12-03T00:00:00Z' },
      { id: 'g2', business_id: B, name: 'Launch', type: 'whatsapp_template', status: 'completed', total_recipients: 3, credits_reserved: 3, credits_consumed: 3, created_at: '2026-12-01T00:00:00Z' },
      { id: 'gx', business_id: 'other', name: 'Not mine', type: 'whatsapp_template', status: 'draft', total_recipients: 99, created_at: '2026-12-02T00:00:00Z' },
    ],
    growth_campaign_recipients: [
      { id: 'r1', campaign_id: 'g2', sent_at: '2026-12-01T01:00:00Z', delivered_at: '2026-12-01T01:01:00Z', converted_at: '2026-12-02T00:00:00Z' },
      { id: 'r2', campaign_id: 'g2', sent_at: '2026-12-01T01:00:00Z', delivered_at: '2026-12-01T01:01:00Z', converted_at: null },
      { id: 'r3', campaign_id: 'g2', sent_at: '2026-12-01T01:00:00Z', delivered_at: null, converted_at: null },
    ],
    growth_credits: [{ id: 'cr1', business_id: B, type: 'purchased', amount: 100, remaining: 100, expires_at: null }],
  };
});
afterEach(cleanup);

// The desktop table (jsdom renders both layouts); badge per contact name.
async function badges() {
  const table = await screen.findByRole('table');
  return Object.fromEntries(within(table).getAllByRole('row').slice(1).map(r => {
    const cells = within(r).getAllByRole('cell');
    return [cells[0].textContent, cells[4].textContent];
  }));
}

describe('#1776 Growth Contacts', () => {
  it('loads, reading only columns that exist, with badges from the consent rule', async () => {
    render(<GrowthContactsPage />);
    expect(await badges()).toEqual({
      Ada: 'Has Consent', Bola: 'Needs Consent', Chidi: 'Needs Consent', Dayo: 'Needs Consent', Efe: 'Opted Out', Femi: 'Has Consent',
    });
    expect(screen.getByText('6 contacts')).toBeTruthy();
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it.each([
    ['Has Consent', ['Ada', 'Femi']],
    ['Needs Consent', ['Bola', 'Chidi', 'Dayo']],
    ['Opted Out', ['Efe']],
  ])('the %s filter follows the same rule', async (label, names) => {
    render(<GrowthContactsPage />);
    await badges();
    fireEvent.click(screen.getByRole('button', { name: label }));
    expect(Object.keys(await badges())).toEqual(names);
    expect(screen.getByText(`${names.length} contact${names.length === 1 ? '' : 's'}`)).toBeTruthy();
  });

  it.each(['growth_contacts', 'customer_consents', 'messaging_opt_outs'])('a failed %s read shows Failed to load, not an empty list', async table => {
    m.failTable = table;
    render(<GrowthContactsPage />);
    expect((await screen.findByRole('alert')).textContent).toContain('Failed to load');
    expect(screen.queryByText('No contacts found')).toBeNull();
  });

  it('typing a search reads contacts once when typing pauses, and does not re-read consents (Graphify P2)', async () => {
    render(<GrowthContactsPage />);
    await badges();
    m.reads = [];
    const box = screen.getByPlaceholderText('Search by name or phone...');
    for (const v of ['A', 'Ad', 'Ada']) fireEvent.change(box, { target: { value: v } });
    await waitFor(() => expect(m.reads).toContain('growth_contacts'), { timeout: 2000 });
    await new Promise(r => setTimeout(r, 400));
    expect(m.reads.filter(t => t === 'growth_contacts')).toHaveLength(1);
    expect(m.reads.filter(t => t === 'customer_consents' || t === 'messaging_opt_outs')).toHaveLength(0);
  });

  it('Try again reloads after a failed read', async () => {
    m.failTable = 'customer_consents'; m.failOnce = true;
    render(<GrowthContactsPage />);
    fireEvent.click(within(await screen.findByRole('alert')).getByRole('button', { name: 'Try again' }));
    expect((await badges()).Ada).toBe('Has Consent');
    expect(screen.queryByRole('alert')).toBeNull();
  });
});

describe('#1776 Growth Campaigns', () => {
  it('lists campaigns from real columns: Recipients is total_recipients, the rest counted from recipients', async () => {
    render(<GrowthCampaignsPage />);
    const table = await screen.findByRole('table');
    const rows = within(table).getAllByRole('row').slice(1).map(r => within(r).getAllByRole('cell').slice(0, 7).map(c => c.textContent));
    expect(rows).toEqual([
      ['December promo', 'WhatsApp Template', 'draft', '12', '0', '0', '0'],
      ['Launch', 'WhatsApp Template', 'completed', '3', '3', '2', '1'],
    ]);
    expect(screen.queryByRole('alert')).toBeNull();
    expect(screen.getByText('100')).toBeTruthy(); // credits available
  });

  it('Create Campaign and Send are hidden (Owner decision 2027-01-02), even with a draft and credits', async () => {
    render(<GrowthCampaignsPage />);
    await screen.findByRole('table');
    expect(screen.queryByRole('button', { name: /Create Campaign/ })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Send' })).toBeNull();
    expect(screen.queryByText('New Campaign')).toBeNull();
  });

  it('with no campaigns, the empty state has no create prompt or button', async () => {
    m.tables.growth_campaigns = [];
    render(<GrowthCampaignsPage />);
    expect(await screen.findByText('No campaigns yet')).toBeTruthy();
    expect(screen.queryByRole('button', { name: /Create Campaign/ })).toBeNull();
    expect(screen.queryByText(/Create your first campaign/)).toBeNull();
  });

  it.each(['growth_campaigns', 'growth_campaign_recipients'])('a failed %s read shows Failed to load, not an empty list', async table => {
    m.failTable = table;
    render(<GrowthCampaignsPage />);
    expect((await screen.findAllByRole('alert')).some(a => a.textContent?.includes('Failed to load'))).toBe(true);
    expect(screen.queryByText('No campaigns yet')).toBeNull();
    expect(screen.queryByRole('table')).toBeNull();
  });

  it('a failed credits read shows an error in place of the figure, never zero; the list still shows', async () => {
    m.failTable = 'growth_credits';
    render(<GrowthCampaignsPage />);
    await screen.findByRole('table');
    const credits = screen.getByText('Credits Available:').parentElement as HTMLElement;
    expect(within(credits).getByRole('alert').textContent).toBe('Failed to load');
    expect(within(credits).queryByText('0')).toBeNull();
  });
});
