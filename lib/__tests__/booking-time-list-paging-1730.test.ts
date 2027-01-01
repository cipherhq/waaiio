/**
 * Bot time list within WhatsApp's 10-row limit (#1730).
 *
 * Before: select_time listed the first 10 open times plus "Change Date", which is
 * 11 rows. The sender dropped "Change Date", and times after the 10th were never
 * listed. Now the times page with the shared booking pager ("More Options" /
 * previous page), and "Change Date" closes every page.
 *
 * Behavioural tests on the real scheduling select_time / select_date steps with a
 * frozen clock. Page taps return the pager's choicePrompt, which the executor
 * re-displays and persists (the same path the service/staff/add-on lists use).
 */
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { FlowContext, PromptList, PromptMessage } from '@/lib/bot/flows/types';
import { LIST_MAX_ROWS, LIST_PAGE_MORE, LIST_PAGE_PREV } from '@/lib/bot/flows/shared/list-pages';

vi.mock('@sentry/nextjs', () => ({ captureMessage: vi.fn(), captureException: vi.fn() }));

function mockDb() {
  const updates: unknown[] = [];
  const from = vi.fn((table: string) => {
    const chain: Record<string, unknown> = {};
    for (const m of ['select', 'eq', 'neq', 'in', 'is', 'gte', 'lte', 'limit', 'order', 'range', 'lt', 'gt', 'or', 'not']) {
      chain[m] = vi.fn(() => chain);
    }
    chain.update = vi.fn((v: unknown) => { updates.push({ table, v }); return chain; });
    chain.maybeSingle = vi.fn(async () => ({ data: null, error: null }));
    chain.single = vi.fn(async () => ({ data: null, error: null }));
    chain.then = (resolve: (v: unknown) => unknown, reject?: (e: unknown) => unknown) =>
      Promise.resolve({ data: [], error: null, count: 0 }).then(resolve, reject);
    return chain;
  });
  return { updates, client: { from } };
}

const DATE = '2026-11-06';

/** Open times every `interval` minutes from `from` to `to` (the service's hours). */
function ctxFor(from: string, to: string, interval = 60, extra: Record<string, unknown> = {}): FlowContext {
  return {
    supabase: mockDb().client as never,
    sender: { sendText: vi.fn() } as never,
    standalone: {} as never,
    intelligence: { resetAbuse: vi.fn() } as never,
    t: async (s: string) => s,
    copyLang: 'en',
    from: '+2348000000000',
    session: {
      id: 's', user_id: 'u', business_id: 'b', current_step: 'select_time', version: 1,
      session_data: {
        date: DATE,
        _service_max_capacity: 1,
        service_duration: interval,
        _service_available_days: [],
        _service_available_from: from,
        _service_available_to: to,
        _is_appointment: true,
        ...extra,
      },
    },
    business: {
      id: 'b', name: 'Studio', slug: 'studio', category: 'salon' as never,
      flow_type: 'scheduling' as never, subscription_tier: 'free', trial_ends_at: '',
      country_code: 'NG', operating_hours: {}, metadata: { time_format: '24hr' },
    },
  } as unknown as FlowContext;
}

async function timeStep() {
  const { getFlowStep } = await import('@/lib/bot/flows/registry');
  return getFlowStep('scheduling', 'select_time')!;
}

const listOf = (msgs: PromptMessage[]) => msgs.find(m => m.type === 'list') as PromptList | undefined;
const rowIds = (msgs: PromptMessage[]) => listOf(msgs)?.items.map(i => i.postbackText) || [];
const isTime = (id: string) => /^\d{2}:\d{2}$/.test(id);
const hours = (from: number, to: number) =>
  Array.from({ length: to - from }, (_, i) => `${String(from + i).padStart(2, '0')}:00`);

/** Thursday 5 Nov 2026, midday UTC: 6 Nov is tomorrow in every server timezone. */
beforeAll(async () => { await import('@/lib/bot/flows/registry'); }, 60_000);
beforeEach(() => { vi.useFakeTimers({ toFake: ['Date'] }); vi.setSystemTime(new Date('2026-11-05T12:00:00Z')); });
afterEach(() => { vi.useRealTimers(); });

describe('#1730 select_time — time list stays within 10 rows', () => {
  it('9 open times: unchanged — 9 times then "Change Date" last, no paging rows', async () => {
    const step = await timeStep();
    const ids = rowIds(await step.prompt(ctxFor('09:00', '18:00')));
    expect(ids).toEqual([...hours(9, 18), 'change_date']);
  });

  it('12 open times (the staging case): page 1 has 8 times, "More" and "Change Date" — 10 rows', async () => {
    const step = await timeStep();
    const ctx = ctxFor('08:00', '20:00');
    const ids = rowIds(await step.prompt(ctx));
    expect(ids).toHaveLength(LIST_MAX_ROWS);
    expect(ids).toEqual([...hours(8, 16), LIST_PAGE_MORE, 'change_date']);
  });

  it('"More" shows the later times with "Previous" and "Change Date"; every time is reachable once', async () => {
    const step = await timeStep();
    const ctx = ctxFor('08:00', '20:00');
    await step.prompt(ctx);
    const more = await step.validate(LIST_PAGE_MORE, ctx);
    expect(more.valid).toBe(false);
    const page2 = (more.choicePrompt as PromptList).items.map(i => i.postbackText);
    expect(page2).toEqual([LIST_PAGE_PREV, ...hours(16, 20), 'change_date']);
    expect(ctx.session.session_data._time_list_page).toBe(1);

    const back = await step.validate(LIST_PAGE_PREV, ctx);
    expect((back.choicePrompt as PromptList).items.map(i => i.postbackText)).toEqual([...hours(8, 16), LIST_PAGE_MORE, 'change_date']);
    expect(ctx.session.session_data._time_list_page).toBeUndefined();
  });

  it('many times (30-minute slots, 08:00–22:00): every page ≤10 rows with "Change Date" last; all times, no duplicates', async () => {
    const step = await timeStep();
    const ctx = ctxFor('08:00', '22:00', 30);
    const seen: string[] = [];
    let ids = rowIds(await step.prompt(ctx));
    for (let guard = 0; guard < 10; guard++) {
      expect(ids.length).toBeLessThanOrEqual(LIST_MAX_ROWS);
      expect(ids[ids.length - 1]).toBe('change_date');
      expect(ids.filter(id => id === 'change_date')).toHaveLength(1);
      seen.push(...ids.filter(isTime));
      if (!ids.includes(LIST_PAGE_MORE)) break;
      const r = await step.validate(LIST_PAGE_MORE, ctx);
      ids = (r.choicePrompt as PromptList).items.map(i => i.postbackText);
    }
    const all = Array.from({ length: 28 }, (_, i) => `${String(8 + Math.floor(i / 2)).padStart(2, '0')}:${i % 2 ? '30' : '00'}`);
    expect(seen).toEqual(all);
  });

  it('a time tapped on page 2 is accepted, and the page is cleared for the next step', async () => {
    const step = await timeStep();
    const ctx = ctxFor('08:00', '20:00');
    await step.validate(LIST_PAGE_MORE, ctx);
    const r = await step.validate('18:00', ctx);
    expect(r).toMatchObject({ valid: true, data: { time: '18:00' } });
    Object.assign(ctx.session.session_data, r.data);
    expect(await step.next(ctx)).toBe('select_addons');
    expect(ctx.session.session_data._time_list_page).toBeUndefined();
  });

  it('"Change Date" from page 2 goes back to the date list and clears the page', async () => {
    const step = await timeStep();
    const ctx = ctxFor('08:00', '20:00');
    await step.validate(LIST_PAGE_MORE, ctx);
    const r = await step.validate('change_date', ctx);
    expect(r.valid).toBe(true);
    Object.assign(ctx.session.session_data, r.data);
    expect(await step.next(ctx)).toBe('select_date');
    expect(ctx.session.session_data._time_list_page).toBeUndefined();
    expect(ctx.session.session_data.date).toBeUndefined();
  });

  it('a page left over from another date starts the new date on its first page', async () => {
    const { getFlowStep } = await import('@/lib/bot/flows/registry');
    const dateStep = getFlowStep('scheduling', 'select_date')!;
    const ctx = ctxFor('08:00', '20:00', 60, { _time_list_page: 1 });
    delete ctx.session.session_data.date;
    const r = await dateStep.validate(DATE, ctx);
    expect(r.valid).toBe(true);
    expect(ctx.session.session_data._time_list_page).toBeUndefined();
  });

  it('a stale page past the end shows the last page, still with "Change Date"', async () => {
    const step = await timeStep();
    const ids = rowIds(await step.prompt(ctxFor('08:00', '20:00', 60, { _time_list_page: 7 })));
    expect(ids).toEqual([LIST_PAGE_PREV, ...hours(16, 20), 'change_date']);
  });
});
