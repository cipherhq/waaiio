/** POST /api/dashboard/switch-business sets the selected-business cookie for the server only. */
import { describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';

vi.mock('@/lib/supabase/server', () => ({
  createClient: async () => ({
    auth: { getUser: async () => ({ data: { user: { id: 'owner' } } }) },
    from: () => { const chain = { select: () => chain, eq: () => chain, in: () => chain, maybeSingle: async () => ({ data: { id: 'biz-1' } }) }; return chain; },
  }),
}));

import { POST } from '@/app/api/dashboard/switch-business/route';

describe('switch-business cookie', () => {
  it('is HttpOnly, SameSite=Lax and holds the owned business id', async () => {
    const res = await POST(new NextRequest('https://x.test/api/dashboard/switch-business', { method: 'POST', body: JSON.stringify({ businessId: 'biz-1' }) }));
    expect(res.status).toBe(200);
    const cookie = res.headers.get('set-cookie') ?? '';
    expect(cookie).toContain('waaiio_business_id=biz-1');
    expect(cookie.toLowerCase()).toContain('httponly');
    expect(cookie.toLowerCase()).toContain('samesite=lax');
  });
});
