/**
 * usePaidSummaries refresh rounds (admin redesign step 2, Codex review):
 * a refresh makes every stored answer from an earlier round out of date, so a
 * row that comes back on screen after a refresh is read again; an older
 * round's late answer never replaces a newer one; rows stuck on "Loading…"
 * never happen after the screen changes mid-request.
 */
import { act, renderHook, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({ post: vi.fn() }));
vi.mock('@/lib/adminApi', () => ({ adminApiFetch: h.post }));
import { usePaidSummaries } from '@/hooks/usePaidSummaries';

const A = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const B = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const paid = (n: number) => ({ net_paid: { GBP: n }, unknown_currency_paid: 0, refunded: {}, has_refunded_payment: false, has_unknown_currency: false, payments: [] });
const reply = (ids: string[], n: number) => new Response(JSON.stringify({ data: { bookings: Object.fromEntries(ids.map(id => [id, paid(n)])), reservations: {}, orders: {} } }), { status: 200 });
const paidOf = (state: ReturnType<ReturnType<typeof usePaidSummaries>>) => (state.state === 'ready' ? state.summary.net_paid.GBP : state.state);

let amount = 2;
beforeEach(() => {
  amount = 2;
  h.post.mockReset();
  h.post.mockImplementation(async (_url: string, body: { bookingIds: string[] }) => reply(body.bookingIds, amount));
});

describe('usePaidSummaries refresh rounds', () => {
  it('a row off screen during a refresh is read again when it comes back', async () => {
    const { result, rerender } = renderHook(({ ids, round }) => usePaidSummaries({ bookings: ids }, round), { initialProps: { ids: [A], round: 0 } });
    await waitFor(() => expect(paidOf(result.current('bookings', A))).toBe(2));
    rerender({ ids: [B], round: 0 });            // staff go to another page
    await waitFor(() => expect(paidOf(result.current('bookings', B))).toBe(2));
    amount = 5;                                   // a payment lands meanwhile
    rerender({ ids: [B], round: 1 });            // the 60-second list refresh
    await waitFor(() => expect(paidOf(result.current('bookings', B))).toBe(5));
    rerender({ ids: [A], round: 1 });            // back to the first page
    // Earlier answer shown meanwhile, never "Loading…" or 0; then the fresh one.
    expect(paidOf(result.current('bookings', A))).toBe(2);
    await waitFor(() => expect(paidOf(result.current('bookings', A))).toBe(5));
  });

  it("an older round's late answer never replaces a newer one", async () => {
    let releaseOld!: () => void;
    const old = new Promise<void>(r => { releaseOld = r; });
    h.post.mockImplementationOnce(async (_url: string, body: { bookingIds: string[] }) => { await old; return reply(body.bookingIds, 1); });
    const { result, rerender } = renderHook(({ round }) => usePaidSummaries({ bookings: [A] }, round), { initialProps: { round: 0 } });
    amount = 7;
    rerender({ round: 1 });
    await waitFor(() => expect(paidOf(result.current('bookings', A))).toBe(7));
    await act(async () => { releaseOld(); await old; });
    expect(paidOf(result.current('bookings', A))).toBe(7);
  });

  it("within one round, an earlier request's late answer never replaces the newer one", async () => {
    const { result, rerender } = renderHook(({ ids, round }) => usePaidSummaries({ bookings: ids }, round), { initialProps: { ids: [A], round: 0 } });
    await waitFor(() => expect(paidOf(result.current('bookings', A))).toBe(2));
    // Round 1 starts for A but its answer is held; staff leave and come back, so A is asked again.
    let releaseFirst!: () => void;
    const first = new Promise<void>(r => { releaseFirst = r; });
    h.post.mockImplementationOnce(async (_url: string, body: { bookingIds: string[] }) => { await first; return reply(body.bookingIds, 2); });
    rerender({ ids: [A], round: 1 });
    rerender({ ids: [B], round: 1 });
    amount = 7;
    rerender({ ids: [A], round: 1 });
    await waitFor(() => expect(paidOf(result.current('bookings', A))).toBe(7));
    await act(async () => { releaseFirst(); await first; });
    expect(paidOf(result.current('bookings', A))).toBe(7);
  });

  it("an older round's later batch never outranks a newer round (more than 100 rows)", async () => {
    const ids = Array.from({ length: 101 }, (_, i) => `00000000-0000-4000-8000-${String(i).padStart(12, '0')}`);
    let releaseOld!: () => void;
    const oldFirst = new Promise<void>(r => { releaseOld = r; });
    // Round 0's first batch is held, so its second batch is still waiting to be sent.
    h.post.mockImplementationOnce(async (_url: string, body: { bookingIds: string[] }) => { await oldFirst; return reply(body.bookingIds, 2); });
    const { result, rerender } = renderHook(({ round }) => usePaidSummaries({ bookings: ids }, round), { initialProps: { round: 0 } });
    amount = 7;
    rerender({ round: 1 });                                   // the history reloads: a newer round
    await waitFor(() => expect(paidOf(result.current('bookings', ids[100]))).toBe(7));
    const sent = h.post.mock.calls.length;
    await act(async () => { releaseOld(); await oldFirst; });
    await act(async () => { await new Promise(r => setTimeout(r, 0)); });
    for (const id of [ids[0], ids[100]]) expect(paidOf(result.current('bookings', id))).toBe(7);
    // The old round's second batch, now fully claimed by the newer round, is never sent.
    expect(h.post.mock.calls.length).toBe(sent);
  });

  it('a row never stays on Loading… after the screen changes mid-request', async () => {
    let release!: () => void;
    const held = new Promise<void>(r => { release = r; });
    h.post.mockImplementationOnce(async (_url: string, body: { bookingIds: string[] }) => { await held; return reply(body.bookingIds, 3); });
    const { result, rerender } = renderHook(({ ids }) => usePaidSummaries({ bookings: ids }, 0), { initialProps: { ids: [A] } });
    rerender({ ids: [B] });
    await act(async () => { release(); await held; });
    rerender({ ids: [A] });
    await waitFor(() => expect(paidOf(result.current('bookings', A))).toBe(3));
  });

  it('asks nothing when the same ids come back in the same round', async () => {
    const { result, rerender } = renderHook(({ ids }) => usePaidSummaries({ bookings: ids }, 0), { initialProps: { ids: [A] } });
    await waitFor(() => expect(paidOf(result.current('bookings', A))).toBe(2));
    rerender({ ids: [B] });
    await waitFor(() => expect(paidOf(result.current('bookings', B))).toBe(2));
    const calls = h.post.mock.calls.length;
    rerender({ ids: [A] });
    expect(h.post.mock.calls.length).toBe(calls);
  });
});
