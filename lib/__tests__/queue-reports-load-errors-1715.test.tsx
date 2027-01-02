// @vitest-environment jsdom
/**
 * #1715: the Queue and Document Share pages read their tables as the signed-in
 * merchant. On staging those reads were refused and both pages showed an empty
 * list ("No queue entries today", "No documents found"). A failed read now shows
 * "Failed to load" with Try again and keeps rows already shown; a failed walk-in
 * add shows the Owner's wording (option A) and keeps what was typed. Renders the
 * real pages; only the database client and dashboard context are stubbed.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';

type Result = { data: unknown; error: unknown; count?: number | null };
const m = vi.hoisted(() => ({
  rows: {} as Record<string, unknown[]>,
  failRead: new Set<string>(),
  failInsert: false,
  failRpc: false,
  inserts: [] as unknown[],
  onChange: null as null | (() => void),
  businessId: 'biz-1',
  holdRead: null as null | Promise<void>,
}));

const denied = { code: '42501', message: 'permission denied' };

vi.mock('@/components/dashboard/DashboardProvider', () => ({
  useBusiness: () => ({ id: m.businessId, name: 'TestBiz', country_code: 'NG', subscription_tier: 'pro', metadata: {} }),
  useRequireCapability: () => true,
}));
vi.mock('@/components/dashboard/PageHelp', () => ({ PageHelp: () => null }));
vi.mock('@/components/dashboard/ConsentedCustomerPicker', () => ({ ConsentedCustomerPicker: () => null }));
vi.mock('next/link', () => ({ default: ({ href, children }: { href: string; children: React.ReactNode }) => <a href={href}>{children}</a> }));
vi.mock('@/lib/supabase/client', () => ({
  createClient: () => ({
    from: (table: string) => {
      const q: Record<string, unknown> = {};
      let head = false;
      for (const k of ['eq', 'in', 'order', 'limit']) q[k] = () => q;
      q.select = (_c: string, o?: { head?: boolean }) => { head = !!o?.head; return q; };
      q.insert = (row: unknown) => ({
        then: (resolve: (v: Result) => void) => {
          if (m.failInsert) return resolve({ data: null, error: denied });
          m.inserts.push(row);
          return resolve({ data: null, error: null });
        },
      });
      q.then = async (resolve: (v: Result) => void) => {
        if (m.holdRead) await m.holdRead;
        if (m.failRead.has(table)) return resolve({ data: null, error: denied, count: null });
        const rows = m.rows[table] || [];
        return resolve({ data: head ? null : rows, error: null, count: rows.length });
      };
      return q;
    },
    rpc: async () => { if (m.holdRead) await m.holdRead; return m.failRpc ? { data: null, error: denied } : { data: 2, error: null }; },
    channel: () => {
      const c = { on: (_e: string, _f: unknown, cb: () => void) => { m.onChange = cb; return c; }, subscribe: () => c };
      return c;
    },
    removeChannel: () => undefined,
  }),
}));

import QueuePage from '@/app/dashboard/queue/page';
import DocumentSharePage from '@/app/dashboard/reports/page';

const today = new Date().toISOString();
beforeEach(() => {
  // jsdom has no browser Notification; the queue page uses it for staff alerts.
  vi.stubGlobal('Notification', Object.assign(function Notification() {}, { permission: 'denied', requestPermission: vi.fn() }));
  m.failRead = new Set();
  m.failInsert = false;
  m.failRpc = false;
  m.inserts = [];
  m.onChange = null;
  m.businessId = 'biz-1';
  m.holdRead = null;
  m.rows = {
    queue_entries: [{
      id: 'q1', business_id: 'biz-1', customer_phone: '2348000000001', customer_name: 'Ada', queue_number: 1,
      queue_date: today.slice(0, 10), status: 'waiting', channel: 'whatsapp', priority_level: 'normal', checked_in_at: today,
      called_at: null, completed_at: null, estimated_wait_minutes: 0, created_at: today,
    }],
    customer_reports: [{
      id: 'r1', business_id: 'biz-1', customer_phone: '2348000000001', customer_name: 'Ada', title: 'Blood test result',
      file_path: 'biz-1/r1.pdf', status: 'pending', file_size: 1024, access_count: 0, created_at: today,
    }],
  };
});
afterEach(() => { cleanup(); vi.unstubAllGlobals(); vi.restoreAllMocks(); });

describe('Queue page (#1715)', () => {
  it('shows today\'s queue when the read works', async () => {
    render(<QueuePage />);
    expect(await screen.findByText('Ada')).toBeTruthy();
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('a failed read shows an error with Try again, not "No queue entries today"', async () => {
    m.failRead.add('queue_entries');
    render(<QueuePage />);
    const alert = await screen.findByRole('alert');
    expect(alert.textContent).toContain('Failed to load');
    expect(screen.getByRole('button', { name: 'Try again' })).toBeTruthy();
    expect(screen.queryByText('No queue entries today.')).toBeNull();
  });

  it('Try again reloads and shows the queue once the read works', async () => {
    m.failRead.add('queue_entries');
    render(<QueuePage />);
    await screen.findByRole('alert');
    m.failRead.delete('queue_entries');
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Try again' })); });
    expect(await screen.findByText('Ada')).toBeTruthy();
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('a failed refresh keeps the queue on screen, with the error above it', async () => {
    render(<QueuePage />);
    expect(await screen.findByText('Ada')).toBeTruthy();
    m.failRead.add('queue_entries');
    await act(async () => { m.onChange?.(); });
    expect((await screen.findByRole('alert')).textContent).toContain('Failed to load');
    expect(screen.getByText('Ada')).toBeTruthy();
  });

  it('an empty queue still says "No queue entries today"', async () => {
    m.rows.queue_entries = [];
    render(<QueuePage />);
    expect(await screen.findByText('No queue entries today.')).toBeTruthy();
    expect(screen.queryByRole('alert')).toBeNull();
  });

  async function openWalkInAndAdd() {
    render(<QueuePage />);
    await screen.findByText('Ada');
    fireEvent.click(screen.getByRole('button', { name: '+ Walk-in' }));
    fireEvent.change(screen.getByPlaceholderText('Name'), { target: { value: 'Bola' } });
    const phone = screen.getAllByRole('textbox')[1];
    fireEvent.change(phone, { target: { value: '2348000000002' } });
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Add' })); });
  }

  it.each([
    ['the insert is refused', () => { m.failInsert = true; }],
    ['the queue number cannot be read', () => { m.failRpc = true; }],
  ])('a failed walk-in add (%s) shows the Owner\'s wording and keeps the form', async (_case, fail) => {
    fail();
    await openWalkInAndAdd();
    expect((await screen.findByRole('alert')).textContent).toBe('Failed to add walk-in. Please try again.');
    expect(screen.getByText('Add Walk-in Customer')).toBeTruthy();
    expect((screen.getByPlaceholderText('Name') as HTMLInputElement).value).toBe('Bola');
    expect(m.inserts).toHaveLength(0);
  });

  it('a successful walk-in add closes the form with no error', async () => {
    await openWalkInAndAdd();
    expect(m.inserts).toHaveLength(1);
    expect(screen.queryByText('Add Walk-in Customer')).toBeNull();
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('after switching business, a failed read does not leave the previous business\'s queue', async () => {
    const { rerender } = render(<QueuePage />);
    expect(await screen.findByText('Ada')).toBeTruthy();
    m.businessId = 'biz-2';
    m.failRead.add('queue_entries');
    await act(async () => { rerender(<QueuePage />); });
    expect((await screen.findByRole('alert')).textContent).toContain('Failed to load');
    expect(screen.queryByText('Ada')).toBeNull();
  });

  it('Try again with nothing shown says Loading while it retries', async () => {
    m.failRead.add('queue_entries');
    render(<QueuePage />);
    await screen.findByRole('alert');
    let release!: () => void;
    m.holdRead = new Promise<void>(r => { release = r; });
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Try again' })); });
    expect(screen.getByText('Loading...')).toBeTruthy();
    expect(screen.queryByRole('alert')).toBeNull();
    await act(async () => { release(); });
  });

  it('yesterday\'s queue does not stay on screen after midnight when the new read fails', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2027-03-01T10:00:00Z'));
    m.rows.queue_entries = [{ ...(m.rows.queue_entries[0] as object), queue_date: '2027-03-01' }];
    const { rerender } = render(<QueuePage />);
    expect(await screen.findByText('Ada')).toBeTruthy();
    vi.setSystemTime(new Date('2027-03-02T10:00:00Z'));
    m.failRead.add('queue_entries');
    await act(async () => { rerender(<QueuePage />); });
    expect((await screen.findByRole('alert')).textContent).toContain('Failed to load');
    expect(screen.queryByText('Ada')).toBeNull();
    vi.useRealTimers();
  });

  it('while another business\'s queue loads, the previous queue is cleared and Loading shows', async () => {
    const { rerender } = render(<QueuePage />);
    expect(await screen.findByText('Ada')).toBeTruthy();
    let release!: () => void;
    m.holdRead = new Promise<void>(r => { release = r; });
    m.businessId = 'biz-2';
    await act(async () => { rerender(<QueuePage />); });
    expect(screen.queryByText('Ada')).toBeNull();
    expect(screen.getByText('Loading...')).toBeTruthy();
    await act(async () => { release(); });
  });

  it('after a failed first load, switching business drops the old error and shows Loading', async () => {
    m.failRead.add('queue_entries');
    const { rerender } = render(<QueuePage />);
    await screen.findByRole('alert');
    let release!: () => void;
    m.holdRead = new Promise<void>(r => { release = r; });
    m.failRead.delete('queue_entries');
    m.businessId = 'biz-2';
    await act(async () => { rerender(<QueuePage />); });
    expect(screen.queryByRole('alert')).toBeNull();
    expect(screen.getByText('Loading...')).toBeTruthy();
    await act(async () => { release(); });
  });

  it('a walk-in error for one business does not carry over to another', async () => {
    m.failInsert = true;
    const { rerender } = render(<QueuePage />);
    await screen.findByText('Ada');
    fireEvent.click(screen.getByRole('button', { name: '+ Walk-in' }));
    fireEvent.change(screen.getAllByRole('textbox')[1], { target: { value: '2348000000002' } });
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Add' })); });
    await screen.findByRole('alert');
    m.businessId = 'biz-2';
    await act(async () => { rerender(<QueuePage />); });
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('a walk-in that fails after the form was closed still shows its error', async () => {
    render(<QueuePage />);
    await screen.findByText('Ada');
    fireEvent.click(screen.getByRole('button', { name: '+ Walk-in' }));
    fireEvent.change(screen.getAllByRole('textbox')[1], { target: { value: '2348000000002' } });
    let release!: () => void;
    m.holdRead = new Promise<void>(r => { release = r; });
    m.failRpc = true;
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Add' })); });
    fireEvent.click(screen.getByRole('button', { name: '+ Walk-in' })); // close while saving
    m.holdRead = null;
    await act(async () => { release(); });
    expect((await screen.findByRole('alert')).textContent).toBe('Failed to add walk-in. Please try again.');
    fireEvent.click(screen.getByRole('button', { name: '+ Walk-in' })); // reopen
    expect(screen.getByRole('alert').textContent).toBe('Failed to add walk-in. Please try again.');
  });

  it('closing and reopening the walk-in form clears an old error', async () => {
    m.failInsert = true;
    await openWalkInAndAdd();
    await screen.findByRole('alert');
    fireEvent.click(screen.getByRole('button', { name: '+ Walk-in' }));
    fireEvent.click(screen.getByRole('button', { name: '+ Walk-in' }));
    expect(screen.getByText('Add Walk-in Customer')).toBeTruthy();
    expect(screen.queryByRole('alert')).toBeNull();
  });
});

describe('Document Share page (#1715)', () => {
  it('shows the documents when the read works', async () => {
    render(<DocumentSharePage />);
    expect(await screen.findByText('Blood test result')).toBeTruthy();
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('a failed read shows an error with Try again, not "No documents found"', async () => {
    m.failRead.add('customer_reports');
    render(<DocumentSharePage />);
    const alert = await screen.findByRole('alert');
    expect(alert.textContent).toContain('Failed to load');
    expect(screen.getByRole('button', { name: 'Try again' })).toBeTruthy();
    expect(screen.queryByText('No documents found.')).toBeNull();
  });

  it('a failed reload (after a delete) keeps the documents on screen, with the error above them', async () => {
    vi.spyOn(window, 'confirm').mockReturnValue(true);
    vi.stubGlobal('fetch', vi.fn(() => Promise.resolve(new Response('{}', { status: 500 }))));
    render(<DocumentSharePage />);
    expect(await screen.findByText('Blood test result')).toBeTruthy();
    m.failRead.add('customer_reports');
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Delete' })); });
    expect((await screen.findByRole('alert')).textContent).toContain('Failed to load');
    expect(screen.getByText('Blood test result')).toBeTruthy();
  });

  it('after switching business, a failed read does not leave the previous business\'s documents', async () => {
    const { rerender } = render(<DocumentSharePage />);
    expect(await screen.findByText('Blood test result')).toBeTruthy();
    m.businessId = 'biz-2';
    m.failRead.add('customer_reports');
    await act(async () => { rerender(<DocumentSharePage />); });
    expect((await screen.findByRole('alert')).textContent).toContain('Failed to load');
    expect(screen.queryByText('Blood test result')).toBeNull();
    expect(screen.queryByText('No documents found.')).toBeNull();
  });

  it('while another business\'s documents load, the previous documents are cleared and Loading shows', async () => {
    const { rerender } = render(<DocumentSharePage />);
    expect(await screen.findByText('Blood test result')).toBeTruthy();
    let release!: () => void;
    m.holdRead = new Promise<void>(r => { release = r; });
    m.businessId = 'biz-2';
    await act(async () => { rerender(<DocumentSharePage />); });
    expect(screen.queryByText('Blood test result')).toBeNull();
    expect(screen.getByText('Loading...')).toBeTruthy();
    await act(async () => { release(); });
  });

  it('after a failed first load, switching business drops the old error and shows Loading (documents)', async () => {
    m.failRead.add('customer_reports');
    const { rerender } = render(<DocumentSharePage />);
    await screen.findByRole('alert');
    let release!: () => void;
    m.holdRead = new Promise<void>(r => { release = r; });
    m.failRead.delete('customer_reports');
    m.businessId = 'biz-2';
    await act(async () => { rerender(<DocumentSharePage />); });
    expect(screen.queryByRole('alert')).toBeNull();
    expect(screen.getByText('Loading...')).toBeTruthy();
    await act(async () => { release(); });
  });

  it('no documents still says "No documents found"', async () => {
    m.rows.customer_reports = [];
    render(<DocumentSharePage />);
    expect(await screen.findByText('No documents found.')).toBeTruthy();
    expect(screen.queryByRole('alert')).toBeNull();
  });
});
