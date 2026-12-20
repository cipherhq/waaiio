// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { BotMenuOrder } from '@/components/dashboard/BotMenuOrder';

const firstOption = {
  id: 'cap_ordering', kind: 'capability', capability: 'ordering',
  title: 'Shop', defaultLabel: 'Place an Order', customLabel: 'Shop',
};
const menu = {
  items: [firstOption, ...Array.from({ length: 16 }, (_, index) => ({
    id: `flow_start_${index + 1}`, kind: 'custom_flow', title: `Published flow ${index + 1}`,
  }))],
  unavailable: [{ id: 'cap_giving', title: 'Give' }],
  revision: 'rev-1',
};
const response = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });

function setup() {
  const fetchMock = vi.fn(async (_url: string, init?: RequestInit) => {
    if (init?.method === 'POST') {
      const { order } = JSON.parse(String(init.body));
      return response({ ...menu, revision: 'rev-2', items: order.map((id: string) => menu.items.find(item => item.id === id)) });
    }
    return response(menu);
  });
  vi.stubGlobal('fetch', fetchMock);
  render(<BotMenuOrder businessId="biz-1" />);
  return fetchMock;
}

afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

describe('Bot Menu Order', () => {
  it('paginates actual options, keeps absolute numbering, and separately reports unavailable and automatic options', async () => {
    const fetchMock = setup();
    await screen.findByDisplayValue('Shop');
    expect(fetchMock.mock.calls[0][0]).toBe('/api/capabilities/menu-order?businessId=biz-1');
    expect(screen.getByText('Published flow 7')).toBeTruthy();
    expect(screen.queryByText('Published flow 8')).toBeNull();
    expect(screen.getAllByRole('textbox')).toHaveLength(1);
    expect(screen.getByText('Give')).toBeTruthy();
    expect(screen.getByText('Automatic options')).toBeTruthy();
    expect((screen.getByRole('button', { name: 'Previous' }) as HTMLButtonElement).disabled).toBe(true);
    fireEvent.click(screen.getByRole('button', { name: 'Next' }));
    expect(screen.getByText('Page 2 of 3 · 9–16 of 17')).toBeTruthy();
    expect(within(screen.getByText('Published flow 8').closest('li')!).getByText('9.')).toBeTruthy();
    expect(screen.queryByRole('textbox')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Next' }));
    expect(screen.getByText('Published flow 16')).toBeTruthy();
    expect((screen.getByRole('button', { name: 'Next' }) as HTMLButtonElement).disabled).toBe(true);
    fireEvent.click(screen.getByRole('button', { name: 'Previous' }));
    fireEvent.click(screen.getByRole('button', { name: 'Previous' }));
    expect(screen.getByDisplayValue('Shop')).toBeTruthy();
  });

  it('moves an item across page boundaries and saves the complete mixed order', async () => {
    const fetchMock = setup();
    await screen.findByText('Published flow 7');
    fireEvent.click(screen.getByRole('button', { name: 'Move Published flow 7 down' }));
    await waitFor(() => expect(screen.getByRole('status').textContent).toBe('Menu order saved.'));
    const expected = menu.items.map(item => item.id);
    [expected[7], expected[8]] = [expected[8], expected[7]];
    expect(JSON.parse(String(fetchMock.mock.calls[1][1]?.body))).toEqual({ businessId: 'biz-1', order: expected, revision: 'rev-1' });
    expect(screen.getByText('Page 2 of 3 · 9–16 of 17')).toBeTruthy();
    expect(within(screen.getByText('Published flow 7').closest('li')!).getByText('9.')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Move Published flow 7 up' }));
    await waitFor(() => expect(screen.getByRole('status').textContent).toBe('Menu order saved.'));
    expect(JSON.parse(String(fetchMock.mock.calls[2][1]?.body))).toEqual({ businessId: 'biz-1', order: menu.items.map(item => item.id), revision: 'rev-2' });
    expect(screen.getByText('Page 1 of 3 · 1–8 of 17')).toBeTruthy();
  });

  it('uses absolute positions when dragging on the second page', async () => {
    const fetchMock = setup();
    await screen.findByText('Published flow 7');
    fireEvent.click(screen.getByRole('button', { name: 'Next' }));
    const from = screen.getByText('Published flow 8').closest('li')!;
    const to = screen.getByText('Published flow 10').closest('li')!;
    const dataTransfer = { effectAllowed: '', dropEffect: '', setData: vi.fn() };
    fireEvent.dragStart(from, { dataTransfer });
    fireEvent.dragOver(to, { dataTransfer });
    fireEvent.drop(to, { dataTransfer });
    await waitFor(() => expect(screen.getByRole('status').textContent).toBe('Menu order saved.'));
    const expected = menu.items.map(item => item.id);
    const [moved] = expected.splice(8, 1);
    expected.splice(10, 0, moved);
    expect(JSON.parse(String(fetchMock.mock.calls[1][1]?.body)).order).toEqual(expected);
    expect(within(screen.getByText('Published flow 8').closest('li')!).getByText('11.')).toBeTruthy();
  });

  it('reloads authoritative data after a stale revision and allows another move', async () => {
    const fetchMock = setup();
    await screen.findByDisplayValue('Shop');
    const latest = { ...menu, revision: 'latest', items: [...menu.items].reverse() };
    fetchMock.mockResolvedValueOnce(response({}, 409)).mockResolvedValueOnce(response(latest));
    fireEvent.click(screen.getByRole('button', { name: 'Move Shop down' }));
    await waitFor(() => expect(screen.getByRole('alert').textContent).toContain('The menu changed'));
    expect(screen.getByText('Published flow 16')).toBeTruthy();
    expect(screen.queryByDisplayValue('Shop')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Move Published flow 16 down' }));
    await waitFor(() => expect(screen.getByRole('status').textContent).toBe('Menu order saved.'));
    expect(JSON.parse(String(fetchMock.mock.calls[3][1]?.body)).revision).toBe('latest');
  });

  it('rolls back failed saves and requires reload before another change', async () => {
    const fetchMock = setup();
    await screen.findByText('Published flow 1');
    fetchMock.mockRejectedValueOnce(new Error('Network error'));
    fireEvent.click(screen.getByRole('button', { name: 'Move Shop down' }));
    await screen.findByRole('alert');
    expect(within(screen.getByDisplayValue('Shop').closest('li')!).getByText('1.')).toBeTruthy();
    expect((screen.getByRole('button', { name: 'Move Shop down' }) as HTMLButtonElement).disabled).toBe(true);
    fireEvent.click(screen.getByRole('button', { name: 'Reload menu' }));
    await waitFor(() => expect((screen.getByRole('button', { name: 'Move Shop down' }) as HTMLButtonElement).disabled).toBe(false));
  });

  it('saves native labels through the existing endpoint and refreshes the menu revision', async () => {
    const fetchMock = setup();
    const input = await screen.findByRole('textbox', { name: 'Menu label for Place an Order' });
    fetchMock.mockResolvedValueOnce(response({ success: true })).mockResolvedValueOnce(response({
      ...menu, revision: 'label-rev', items: [{ ...firstOption, title: 'Church shop', customLabel: 'Church shop' }, ...menu.items.slice(1)],
    }));
    fireEvent.change(input, { target: { value: 'Church shop' } });
    fireEvent.blur(input);
    await screen.findByDisplayValue('Church shop');
    await waitFor(() => expect(screen.getByRole('status').textContent).toBe('Menu label saved.'));
    expect(fetchMock.mock.calls[1][0]).toBe('/api/capabilities/toggle');
    expect(JSON.parse(String(fetchMock.mock.calls[1][1]?.body))).toEqual({ businessId: 'biz-1', capability: 'ordering', custom_label: 'Church shop' });
    fireEvent.click(screen.getByRole('button', { name: 'Move Church shop down' }));
    await waitFor(() => expect(screen.getByRole('status').textContent).toBe('Menu order saved.'));
    expect(JSON.parse(String(fetchMock.mock.calls[3][1]?.body)).revision).toBe('label-rev');
  });
  it.each(['order', 'label'])('cancels a pending %s request when another business is selected', async (operation) => {
    let finishSave!: (result: Response) => void;
    const pendingSave = new Promise<Response>(resolve => { finishSave = resolve; });
    const otherMenu = { ...menu, revision: 'other-revision', items: [{ ...firstOption, title: 'Other shop', customLabel: 'Other shop' }] };
    const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
      if (init?.method === 'POST') return pendingSave;
      return response(url.includes('biz-2') ? otherMenu : menu);
    });
    vi.stubGlobal('fetch', fetchMock);
    const { rerender } = render(<BotMenuOrder key="biz-1" businessId="biz-1" />);
    const input = await screen.findByDisplayValue('Shop');
    if (operation === 'order') {
      fireEvent.click(screen.getByRole('button', { name: 'Move Shop down' }));
    } else {
      fireEvent.change(input, { target: { value: 'Old shop updated' } });
      fireEvent.blur(input);
    }
    expect(JSON.parse(String(fetchMock.mock.calls[1][1]?.body)).businessId).toBe('biz-1');
    const saveSignal = fetchMock.mock.calls[1][1]?.signal;
    rerender(<BotMenuOrder key="biz-2" businessId="biz-2" />);
    expect(saveSignal?.aborted).toBe(true);
    await screen.findByDisplayValue('Other shop');
    await act(async () => { finishSave(response(menu)); });
    expect(screen.getByDisplayValue('Other shop')).toBeTruthy();
    expect(screen.queryByDisplayValue('Shop')).toBeNull();
    expect(screen.queryByRole('status')).toBeNull();
    // Resolving a stale label save cannot trigger another GET for the old merchant.
    expect(fetchMock.mock.calls).toHaveLength(3);
  });

});
