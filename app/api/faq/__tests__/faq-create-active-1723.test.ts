/**
 * #1723 F20: adding an FAQ honours the add form's Active switch. Without isActive (one-click
 * suggestions, older clients) it is saved active, as before. Ownership is still checked first.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';
import { createMemoryDb, type MemoryDb } from '@/lib/__tests__/helpers/memory-db';

const state = vi.hoisted(() => ({ db: null as unknown as MemoryDb, user: { id: 'owner-1' } as { id: string } | null }));

vi.mock('@/lib/supabase/server', () => ({
  createClient: async () => ({ auth: { getUser: async () => ({ data: { user: state.user } }) }, from: (t: string) => state.db.from(t) }),
}));
vi.mock('@/lib/supabase/service', () => ({ createServiceClient: () => ({ from: (t: string) => state.db.from(t) }) }));

import { POST } from '../route';

function post(body: Record<string, unknown>) {
  return POST(new NextRequest('http://localhost/api/faq', { method: 'POST', body: JSON.stringify(body), headers: { 'Content-Type': 'application/json' } }));
}

beforeEach(() => {
  state.user = { id: 'owner-1' };
  state.db = createMemoryDb({
    businesses: [{ id: 'biz-1', owner_id: 'owner-1' }, { id: 'biz-2', owner_id: 'someone-else' }],
    business_faq: [],
  });
});

const inserted = () => state.db.writes.filter(w => w.table === 'business_faq' && w.kind === 'insert').map(w => w.row);

describe('POST /api/faq isActive (#1723 F20)', () => {
  it('adding with the switch off saves the FAQ inactive', async () => {
    const res = await post({ businessId: 'biz-1', question: 'Q', answer: 'A', keywords: [], isActive: false });
    expect(res.status).toBe(200);
    expect(inserted()).toEqual([expect.objectContaining({ business_id: 'biz-1', question: 'Q', is_active: false })]);
  });

  it('adding with the switch on saves it active', async () => {
    await post({ businessId: 'biz-1', question: 'Q', answer: 'A', isActive: true });
    expect(inserted()[0].is_active).toBe(true);
  });

  it('a request without isActive, or with a non-boolean, still saves active (as before)', async () => {
    await post({ businessId: 'biz-1', question: 'Q1', answer: 'A1', keywords: [] });
    await post({ businessId: 'biz-1', question: 'Q2', answer: 'A2', isActive: 'false' });
    expect(inserted().map(r => r.is_active)).toEqual([true, true]);
  });

  it('still refuses another owner\'s business and saves nothing', async () => {
    const res = await post({ businessId: 'biz-2', question: 'Q', answer: 'A', isActive: false });
    expect(res.status).toBe(403);
    expect(inserted()).toEqual([]);
  });
});
