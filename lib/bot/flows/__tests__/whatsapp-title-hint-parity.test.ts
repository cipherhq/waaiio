/**
 * The dashboard's WhatsApp title hint previews the name the bot really shows.
 * Runs the real bot list steps with a long merchant name and checks each list
 * row title equals previewTitle() with the cut the hint uses for that field.
 */
import { describe, expect, it, vi } from 'vitest';
import type { FlowContext } from '../types';
import { paymentFlow } from '../payment.flow';
import { schedulingFlow } from '../scheduling.flow';
import { tableReservationFlow } from '../table-reservation.flow';
import { ticketingFlow } from '../ticketing.flow';
import { orderingFlow } from '../ordering.flow';
import { previewTitle } from '@/components/dashboard/WhatsAppTitleHint';

const LONG = 'Sunday Special: Jollof Rice & Chicken';

function queryResult(data: unknown) {
  const chain: Record<string, unknown> = {};
  for (const m of ['select', 'eq', 'neq', 'is', 'order', 'limit', 'in', 'or', 'gte', 'lte', 'not', 'gt']) chain[m] = vi.fn(() => chain);
  chain.maybeSingle = vi.fn(async () => ({ data: null, error: null }));
  chain.then = (resolve: (v: unknown) => unknown, reject: (r: unknown) => unknown) =>
    Promise.resolve({ data, error: null, count: 0 }).then(resolve, reject);
  return chain;
}

function ctxWith(tables: Record<string, unknown>, sessionData: Record<string, unknown> = {}): FlowContext {
  return {
    supabase: { from: vi.fn((t: string) => queryResult(tables[t] ?? [])) } as never,
    sender: {} as never,
    standalone: {} as never,
    intelligence: {} as never,
    from: '+2348000000000',
    session: { id: 's', user_id: 'u', business_id: 'b', current_step: 'x', session_data: sessionData, version: 1 },
    business: {
      id: 'b', name: 'Mama Put', slug: 'mama-put', category: 'restaurant', flow_type: 'scheduling',
      subscription_tier: 'free', trial_ends_at: '2026-12-31T00:00:00.000Z', metadata: {}, country_code: 'NG',
    },
    t: async (text: string) => text,
  } as unknown as FlowContext;
}

type Msgs = Array<{ type: string; items?: Array<{ title: string; postbackText: string }> }>;
const firstRowTitle = (msgs: unknown) => (msgs as Msgs).find(m => m.type === 'list')!.items![0].title;

describe('WhatsApp title hint preview matches the bot list row', () => {
  it('the two cuts really differ for this name, so each check below is meaningful', () => {
    expect(previewTitle(LONG, 24, 'word')).toBe('Sunday Special: Jollof…');
    expect(previewTitle(LONG, 24, 'hard')).toBe('Sunday Special: Jollof …');
  });

  it('booking service list (services page, cut="hard")', async () => {
    const step = schedulingFlow.steps.find(s => s.id === 'select_service')!;
    const svc = { id: 'svc1', name: LONG, price: 2500, duration_minutes: 30, metadata: {}, is_class: false };
    const title = firstRowTitle(await step.prompt(ctxWith({ services: [svc, { ...svc, id: 'svc2', name: 'Rice' }] })));
    expect(title).toBe(previewTitle(LONG, 24, 'hard'));
  });

  it('table list (seating page, cut="hard")', async () => {
    const step = tableReservationFlow.steps.find(s => s.id === 'select_table')!;
    const table = { id: 't1', name: LONG, capacity: 4, min_party_size: 2, deposit_amount: 0, section: null };
    const title = firstRowTitle(await step.prompt(ctxWith({ seating_resources: [table] })));
    expect(title).toBe(previewTitle(LONG, 24, 'hard'));
  });

  it('giving category list (giving page, cut="word")', async () => {
    const step = paymentFlow.steps.find(s => s.id === 'select_category')!;
    const cat = { id: 'g1', name: LONG, price: 0, billing_type: 'one_time' };
    const title = firstRowTitle(await step.prompt(ctxWith({ services: [cat] }, { active_capability: 'giving' })));
    expect(title).toBe(previewTitle(LONG, 24, 'word'));
  });

  it('event list (events page, cut="word")', async () => {
    const step = ticketingFlow.steps.find(s => s.id === 'select_event')!;
    const event = { id: 'e1', name: LONG, date: '2099-01-01', time: null, total_tickets: 10, tickets_sold: 0, price: 1000, is_active: true };
    const title = firstRowTitle(await step.prompt(ctxWith({ events: [event] })));
    expect(title).toBe(previewTitle(LONG, 24, 'word'));
  });

  it('ticket type list (events page add and edit, cut="word")', async () => {
    const step = ticketingFlow.steps.find(s => s.id === 'select_ticket_type')!;
    const types = [{ id: 'tt1', name: LONG, price: 1000, total_tickets: 10, tickets_sold: 0, sort_order: 0, is_active: true },
      { id: 'tt2', name: 'Regular', price: 500, total_tickets: 10, tickets_sold: 0, sort_order: 1, is_active: true }];
    const title = firstRowTitle(await step.prompt(ctxWith({}, { event_id: 'e1', _ticket_types: types })));
    expect(title).toBe(previewTitle(LONG, 24, 'word'));
  });

  it('product list (product form and weekly menu dish, cut="word")', async () => {
    const step = orderingFlow.steps.find(s => s.id === 'browse_catalog')!;
    const product = { id: 'p1', name: LONG, price: 2500, is_available: true, has_variants: false, track_inventory: false, category: null };
    const title = firstRowTitle(await step.prompt(ctxWith({ products: [product, { ...product, id: 'p2', name: 'Rice' }] })));
    expect(title).toBe(previewTitle(LONG, 24, 'word'));
  });

  it('product category list (category field, cut="word")', async () => {
    const step = orderingFlow.steps.find(s => s.id === 'browse_catalog')!;
    const rows = Array.from({ length: 12 }, (_, i) => ({ id: `p${i}`, name: `Dish ${i}`, price: 100, is_available: true, has_variants: false,
      track_inventory: false, category: i < 6 ? LONG : 'Drinks' }));
    const items = (await step.prompt(ctxWith({ products: rows })) as Msgs).find(m => m.type === 'list')!.items!;
    expect(items.map(r => r.title)).toContain(previewTitle(LONG, 24, 'word'));
    expect(items.find(r => r.postbackText === `cat:${LONG}`)!.title).toBe(previewTitle(LONG, 24, 'word'));
  });

  it('a name that fits is shown whole', () => {
    expect(previewTitle('Sun Special: Jollof Rice', 24, 'word')).toBe('Sun Special: Jollof Rice');
    expect(previewTitle('Sun Special: Jollof Rice', 24, 'hard')).toBe('Sun Special: Jollof Rice');
  });
});
