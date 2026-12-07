/** Own number S4 part C, interpretation I13: admin Conversation Usage labels an own-number shop "Own number" and flags no over-limit. */
import { cleanup, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const H = vi.hoisted(() => ({ rows: {} as Record<string, unknown[]>, selects: [] as Array<[string, string]> }));
vi.mock('@/lib/supabase', () => ({ adminDb: { from: (t: string) => {
  const q: any = { then: (ok: (v: unknown) => unknown) => Promise.resolve({ data: H.rows[t] || [], error: null }).then(ok) };
  q.select = (cols: string) => { H.selects.push([t, cols]); return q; };
  for (const m of ['order', 'in', 'eq']) q[m] = () => q;
  return q;
} }, supabase: {} }));
import ConversationUsage from '@/pages/ConversationUsage';

const usage = (id: string, total: number, own = 0) => ({ id: `u-${id}`, business_id: id, month_key: '2026-12', conversation_count: total,
  own_number_conversation_count: own, inbound_count: total, outbound_count: 0, template_count: 0 });
const own = { channel_type: 'dedicated', connection_method: 'embedded_signup', is_active: true, phone_number_id: 'pn' };

beforeEach(() => {
  H.selects = [];
  H.rows = {
    conversation_usage: [usage('own', 900, 850), usage('shared', 190), usage('left', 260, 100), usage('hosted', 400), usage('other', 400)],
    businesses: [
      { id: 'own', name: 'Own Shop', subscription_tier: 'free', assigned_channel_id: 'c-own' },
      { id: 'shared', name: 'Shared Shop', subscription_tier: 'free', assigned_channel_id: 'c-shared' },
      { id: 'left', name: 'Left Shop', subscription_tier: 'free', assigned_channel_id: 'c-shared' },
      { id: 'hosted', name: 'Hosted Shop', subscription_tier: 'free', assigned_channel_id: 'c-hosted' },
      { id: 'other', name: 'Other Row Shop', subscription_tier: 'free', assigned_channel_id: 'c-own' },
    ],
    whatsapp_channels: [
      { id: 'c-own', business_id: 'own', ...own },
      { id: 'c-shared', business_id: null, channel_type: 'shared', connection_method: 'shared', is_active: true, phone_number_id: 'ps' },
      { id: 'c-hosted', business_id: 'hosted', ...own, connection_method: 'waaiio_hosted' },
    ],
  };
});
afterEach(cleanup);

const rowOf = (name: string) => screen.getByText(name).closest('tr') as HTMLElement;

describe('Conversation Usage, own-number shops (I13)', () => {
  it('own-number shop: "Own number", no percent and no over-limit bar', async () => {
    render(<ConversationUsage />);
    await waitFor(() => expect(screen.getByText('Own Shop')).toBeInTheDocument());
    const row = rowOf('Own Shop');
    expect(within(row).getByText('Own number')).toBeInTheDocument();
    expect(row.textContent).not.toMatch(/%/);
    expect(row.querySelector('.bg-red-500')).toBeNull();
  });

  it('shared shop: percent of the plan limit, as today', async () => {
    render(<ConversationUsage />);
    await waitFor(() => expect(screen.getByText('Shared Shop')).toBeInTheDocument());
    expect(within(rowOf('Shared Shop')).getByText('95%')).toBeInTheDocument();
    expect(within(rowOf('Shared Shop')).queryByText('Own number')).toBeNull();
  });

  it('a shop that left: own-number conversations are left out of the percent (260 - 100 = 160 of 200)', async () => {
    render(<ConversationUsage />);
    await waitFor(() => expect(screen.getByText('Left Shop')).toBeInTheDocument());
    expect(within(rowOf('Left Shop')).getByText('80%')).toBeInTheDocument();
  });

  it('a waaiio_hosted row and another shop\'s own row are not "Own number" and keep the over-limit flag', async () => {
    render(<ConversationUsage />);
    await waitFor(() => expect(screen.getByText('Hosted Shop')).toBeInTheDocument());
    for (const name of ['Hosted Shop', 'Other Row Shop']) {
      const row = rowOf(name);
      expect(within(row).queryByText('Own number')).toBeNull();
      expect(within(row).getByText('200%')).toBeInTheDocument();
      expect(row.querySelector('.bg-red-500')).not.toBeNull();
    }
  });

  it('reads no key column', async () => {
    render(<ConversationUsage />);
    await waitFor(() => expect(screen.getByText('Own Shop')).toBeInTheDocument());
    expect(H.selects.find(([t]) => t === 'whatsapp_channels')?.[1]).not.toMatch(/token/);
  });
});
