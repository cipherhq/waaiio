// @vitest-environment jsdom
/** Check-in pages' white-label hook (Owner 2027-01-01 "hide it everywhere"; Graphify review of #1759). */
import { describe, it, expect, vi } from 'vitest';

describe('useShopWhiteLabel', () => {
  it('starts false, follows the answer, and never reuses another shop\'s answer', async () => {
    const { renderHook, waitFor } = await import('@testing-library/react');
    const { useShopWhiteLabel } = await import('@/lib/use-shop-white-label');
    const answers: Record<string, boolean> = { a: true, b: false };
    const fetchMock = vi.fn(async (url: string) => {
      const id = new URL(url, 'https://x.test').searchParams.get('businessId') as string;
      return new Response(JSON.stringify({ whiteLabel: answers[id] }));
    });
    vi.stubGlobal('fetch', fetchMock);
    const { result, rerender } = renderHook(({ id }) => useShopWhiteLabel({ businessId: id }), { initialProps: { id: 'a' } });
    expect(result.current).toBe(false);
    await waitFor(() => expect(result.current).toBe(true));
    rerender({ id: 'b' });
    expect(result.current).toBe(false);
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(2));
    expect(result.current).toBe(false);
    vi.unstubAllGlobals();
  });
});
