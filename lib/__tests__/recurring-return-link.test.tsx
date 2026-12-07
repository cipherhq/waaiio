// @vitest-environment jsdom
/**
 * "Return to WhatsApp" on the repeat-payment page (Owner Q1 B, 2026-12-02; interpretation I4). A small public read
 * gives only the shop's waaiio.com/m/CODE link, for a shop that takes repeat payments; the page shows the button
 * once set-up worked, for every active shop, and none for a paused, inactive or codeless shop.
 * Real route on an in-memory database; real page with the network stubbed.
 */
import React from 'react';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';
import { createMemoryDb, type MemoryDb } from './helpers/memory-db';

const H = vi.hoisted(() => ({ db: null as unknown, limited: null as Response | null, selects: [] as string[], link: null as unknown, calls: [] as string[] }));
vi.mock('@/lib/supabase/service', () => ({ createServiceClient: () => H.db }));
vi.mock('@/lib/rate-limit', () => ({ rateLimitResponseAsync: async () => H.limited, getRateLimitKey: (_r: Request, p: string) => p }));
vi.mock('next/navigation', () => ({ useParams: () => ({ slug: 'kings-cuts' }), useSearchParams: () => new URLSearchParams('service=s1&amount=5000') }));
vi.mock('@/lib/supabase/safe-view-query', () => ({
  queryBusinessesPublic: async () => ({ data: { id: 'shop', name: 'Kings', slug: 'kings-cuts', category: 'salon', country_code: 'NG', recurring_enabled: true }, error: null }),
}));
vi.mock('@/lib/supabase/client', () => ({ createClient: () => ({ from: () => {
  const q: any = { then: (ok: (v: unknown) => unknown) => Promise.resolve({ data: [{ id: 's1', name: 'Membership' }], error: null }).then(ok) };
  for (const m of ['select', 'eq', 'order']) q[m] = () => q;
  return q;
} }) }));
vi.mock('@/components/auth/PhoneInput', () => ({
  PhoneInput: ({ value, onChange }: { value: string; onChange: (v: string) => void }) => <input aria-label="phone" value={value} onChange={(e) => onChange(e.target.value)} />,
}));

import { GET, dynamic } from '@/app/api/recurring/return-link/route';
import RecurringSetupPage from '@/app/recurring/[slug]/page';

const LINK = 'https://www.waaiio.com/m/KINGS-CUTS';
const SHOP = { id: 'shop', slug: 'kings-cuts', recurring_enabled: true, bot_code: 'KINGS-CUTS', status: 'active', messaging_suspended: false, owner_id: 'owner', phone: '2348099999999', assigned_channel_id: 'ch' };

function seed(shop: Record<string, unknown> = SHOP, failReads = false) {
  const db = createMemoryDb({ businesses: [shop] }) as MemoryDb;
  if (failReads) db.failReads.add('businesses');
  const from = db.from.bind(db);
  db.from = (table: string) => { const q = from(table); const select = q.select.bind(q); q.select = (c: string, ...rest: unknown[]) => { H.selects.push(`${table}: ${c}`); return select(c, ...rest); }; return q; };
  H.db = db;
}
beforeEach(() => { vi.stubEnv('NEXT_PUBLIC_APP_URL', 'https://waaiio.com'); H.limited = null; H.selects = []; H.calls = []; seed(); });
afterEach(() => { cleanup(); vi.unstubAllEnvs(); vi.unstubAllGlobals(); });

const ask = (slug: string | null = 'kings-cuts') => GET(new NextRequest(`https://www.waaiio.com/api/recurring/return-link${slug === null ? '' : `?slug=${encodeURIComponent(slug)}`}`));

describe('GET /api/recurring/return-link', () => {
  it('a shop that takes repeat payments: only its link, never stored', async () => {
    const res = await ask();
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ link: LINK });
    expect(res.headers.get('cache-control')).toBe('no-store');
    expect(dynamic).toBe('force-dynamic');
    expect(H.selects).toEqual(['businesses: recurring_enabled, bot_code, status, messaging_suspended']);
  });
  it.each<[string, Record<string, unknown>]>([
    ['repeat payments off', { ...SHOP, recurring_enabled: false }],
    ['repeat payments unset', { ...SHOP, recurring_enabled: null }],
    ['messaging paused', { ...SHOP, messaging_suspended: true }],
    ['not active', { ...SHOP, status: 'suspended' }],
    ['deleted', { ...SHOP, status: 'deleted' }],
    ['no code', { ...SHOP, bot_code: null }],
  ])('%s: no link', async (_name, shop) => {
    seed(shop);
    expect(await (await ask()).json()).toEqual({ link: null });
  });
  it.each([['unknown shop', 'nobody'], ['no slug', null], ['empty slug', ''], ['too long', 'a'.repeat(201)]])('%s: no link', async (_name, slug) => {
    expect(await (await ask(slug)).json()).toEqual({ link: null });
  });
  it('a failed read: no link', async () => {
    seed(SHOP, true);
    const res = await ask();
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ link: null });
  });
  it('rate limited: refused before any read', async () => {
    H.limited = new Response('{}', { status: 429 });
    expect((await ask()).status).toBe(429);
    expect(H.selects).toEqual([]);
  });
  it('nothing else of the shop is sent', async () => {
    const body = await (await ask()).text();
    for (const word of ['shop', 'owner', '2348099999999', 'bot_code', 'status', 'recurring_enabled', 'ch"']) expect(body.replace(LINK, '')).not.toContain(word);
  });
});

describe('the repeat-payment page', () => {
  const button = () => screen.queryByRole('link', { name: 'Return to WhatsApp' });
  function stub(link: unknown, setup: unknown = { success: true }) {
    vi.stubGlobal('fetch', vi.fn(async (url: string) => {
      H.calls.push(String(url));
      if (url === '/api/recurring/setup') return new Response(JSON.stringify(setup));
      if (String(url).startsWith('/api/recurring/return-link')) return new Response(JSON.stringify({ link }));
      return new Response('{}', { status: 404 });
    }));
  }
  async function setUp() {
    render(<RecurringSetupPage />);
    await screen.findByText('Kings');
    fireEvent.change(screen.getByPlaceholderText('John Doe'), { target: { value: 'Ada' } });
    fireEvent.change(screen.getByPlaceholderText('john@example.com'), { target: { value: 'ada@example.test' } });
    fireEvent.change(screen.getByLabelText('phone'), { target: { value: '+2348012345678' } });
    fireEvent.submit(document.querySelector('form')!);
    await screen.findByText('Recurring Payment Set Up!');
  }
  it('after set-up: the shop link, asked for by slug only', async () => {
    stub(LINK);
    await setUp();
    await waitFor(() => expect(button()!.getAttribute('href')).toBe(LINK));
    expect(H.calls).toContain('/api/recurring/return-link?slug=kings-cuts');
    expect(document.body.innerHTML).not.toMatch(/wa\.me|12029226251/);
  });
  it('no link: no button and no number', async () => {
    stub(null);
    await setUp();
    await waitFor(() => expect(H.calls.some((c) => c.startsWith('/api/recurring/return-link'))).toBe(true));
    expect(button()).toBeNull();
    expect(document.body.innerHTML).not.toMatch(/wa\.me|12029226251/);
  });
  it('the link is not read before set-up worked', async () => {
    stub(LINK, { success: false, error: 'Nope' });
    render(<RecurringSetupPage />);
    await screen.findByText('Kings');
    expect(H.calls.some((c) => c.startsWith('/api/recurring/return-link'))).toBe(false);
  });
});
