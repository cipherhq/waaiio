// @vitest-environment jsdom
/**
 * Shop dashboard, Pending Transfers confirm pop-up: the receipt reader's result
 * reads as an AI hint the shop should double-check (Owner wording 2026-12-15,
 * SEC-006). Rendered with the real page; the list API is faked at fetch.
 */
import React from 'react';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({ transfers: [] as Record<string, unknown>[] }));
vi.mock('@/components/dashboard/DashboardProvider', () => ({ useBusiness: () => ({ id: 'biz-1', timezone: 'Africa/Lagos' }) }));
vi.mock('@/components/dashboard/PageHelp', () => ({ PageHelp: () => null }));

import PendingTransfersPage from '@/app/dashboard/payments/pending/page';

const MATCH = 'AI check: amount and reference match';
const NO_MATCH = "AI check: couldn't match";
const HELPER = 'AI read the receipt and the amount and reference look right. Check your bank app before you confirm.';
const FOOTNOTE = 'Receipt data is for reference only. It does not confirm that funds were received.';

const row = (ocr: Record<string, unknown> | null) => ({
  id: 't-1', booking_id: 'b', order_id: null, invoice_id: null, reservation_id: null, customer_phone: '+2348012345678',
  customer_name: 'Ada', expected_amount: 500000, currency: 'NGN', reference_code: 'WA-1234', proof_type: 'screenshot',
  proof_text: null, proof_image_url: null, status: 'pending', confirmed_at: null, rejected_reason: null,
  created_at: '2026-12-01T09:00:00Z', expires_at: new Date(Date.now() + 5 * 3600_000).toISOString(), held_until: null,
  ocr_result: ocr, verified_by_ocr: !!ocr?.fields_match,
});

beforeEach(() => {
  vi.stubGlobal('fetch', vi.fn(async () => ({ ok: true, json: async () => ({ transfers: h.transfers }) })));
});
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

async function openConfirm() {
  render(<PendingTransfersPage />);
  await screen.findByText('WA-1234');
  fireEvent.click(screen.getByRole('button', { name: 'Confirm' }));
}

describe('AI receipt check in the confirm pop-up', () => {
  it('matched: badge, helper line and the reference-only footnote', async () => {
    h.transfers = [row({ amount: 5000, reference: 'WA-1234', confidence: 0.9, fields_match: true })];
    await openConfirm();
    expect(screen.getByText(MATCH)).toBeTruthy();
    expect(screen.getByText(HELPER)).toBeTruthy();
    expect(screen.getByText(FOOTNOTE)).toBeTruthy();
    expect(screen.queryByText(/Receipt fields/)).toBeNull();
  });

  it('not matched: "couldn\'t match", no helper line, footnote still shown', async () => {
    h.transfers = [row({ amount: 4000, reference: null, confidence: 0.9, fields_match: false })];
    await openConfirm();
    expect(screen.getByText(NO_MATCH)).toBeTruthy();
    expect(screen.queryByText(HELPER)).toBeNull();
    expect(screen.getByText(FOOTNOTE)).toBeTruthy();
  });

  it('no AI result: no AI check box at all', async () => {
    h.transfers = [row(null)];
    await openConfirm();
    expect(screen.queryByText(/AI check/)).toBeNull();
  });
});
