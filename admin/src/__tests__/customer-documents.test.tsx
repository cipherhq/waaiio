/**
 * Rename "Reports" → "Customer documents" (dashboard/menu requirements r5
 * F31–F36; Owner OD4 and Q9 A, 2026-12-07). Rendered page with the API
 * reply stubbed; the menu and Permissions labels; address and roles unchanged.
 */
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({ reply: (): Response => new Response('{}') }));
vi.mock('@/lib/supabase', () => ({ supabase: { auth: { getSession: async () => ({ data: { session: { access_token: 't' } } }) } }, adminDb: {} }));
vi.mock('@/lib/adminApi', async importOriginal => ({
  ...(await importOriginal<typeof import('@/lib/adminApi')>()),
  adminApiGet: vi.fn(async () => h.reply()),
}));

import Reports from '@/pages/Reports';
import { NAV_AREAS } from '@/lib/navMap';
import { ADMIN_PERMISSIONS } from '@/lib/permissions';

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
const row = (status: string) => ({ id: `id-${status}`, business_id: 'b', business_name: 'Clinic', customer_phone: '234', customer_name: 'Ada', title: `Doc ${status}`, status, sent_at: null, created_at: '2026-11-01T00:00:00Z' });

afterEach(() => cleanup());

describe('F31: title and line', () => {
  it('shows "Customer documents" and the approved line (Q9 A)', async () => {
    h.reply = () => json({ reports: [row('sent')] });
    render(<Reports />);
    expect(screen.getByRole('heading', { level: 1, name: 'Customer documents' })).toBeTruthy();
    expect(screen.getByText('Files shops have sent, or tried to send, to their customers.')).toBeTruthy();
    expect(await screen.findByText('Doc sent')).toBeTruthy();
    expect(screen.queryByText('Reports')).toBeNull();
  });
});

describe('F32: empty states', () => {
  it('nothing at all, All Statuses: "No shop has sent a document yet"', async () => {
    h.reply = () => json({ reports: [] });
    render(<Reports />);
    expect(await screen.findByText('No shop has sent a document yet')).toBeTruthy();
  });

  it('a status filter with no rows: "No documents with this status.", not the "none yet" message', async () => {
    h.reply = () => json({ reports: [row('sent')] });
    render(<Reports />);
    await screen.findByText('Doc sent');
    fireEvent.change(screen.getByRole('combobox'), { target: { value: 'failed' } });
    expect(screen.getByText('No documents with this status.')).toBeTruthy();
    expect(screen.queryByText('No shop has sent a document yet')).toBeNull();
  });
});

describe('F35: a failed read is an error, never an empty state', () => {
  it('shows "Could not load customer documents: …"', async () => {
    h.reply = () => json({ error: 'Could not load reports' }, 500);
    render(<Reports />);
    expect(await screen.findByRole('alert')).toHaveTextContent('Could not load customer documents: Could not load reports');
    expect(screen.queryByText('No shop has sent a document yet')).toBeNull();
    expect(screen.queryByText('No documents with this status.')).toBeNull();
  });
});

describe('F33/F36: labels renamed; address, key, roles and the merchant capability label unchanged', () => {
  it('menu label is "Customer documents" at /reports with key "reports" (admin, operations)', () => {
    const tab = NAV_AREAS.flatMap(a => a.tabs).find(t => t.path === '/reports')!;
    expect(tab).toMatchObject({ label: 'Customer documents', permissionKey: 'reports' });
    expect(ADMIN_PERMISSIONS.reports).toEqual(['admin', 'operations']);
  });

  it('the Permissions page names it "Customer documents"', () => {
    const src = readFileSync(join(__dirname, '..', 'pages', 'AdminPermissions.tsx'), 'utf8');
    expect(src).toContain("reports: 'Customer documents',");
  });

  it('the merchant capability label in Subscriptions stays "Reports"', () => {
    const src = readFileSync(join(__dirname, '..', 'pages', 'Subscriptions.tsx'), 'utf8');
    expect(src).toContain("{ id: 'reports', label: 'Reports'");
  });
});
