// @vitest-environment jsdom
/**
 * Feedback page, rendered (feedback-reply fix; M621). The Response cell tells the shop whether its reply reached
 * the customer: sent, not sent with the reason, or saved before replies were sent. Reply posts to
 * /api/feedback/reply and never writes customer_feedback from the browser.
 */
import React from 'react';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { WINDOW_CLOSED } from '@/lib/own-number-words';

const H = vi.hoisted(() => ({ rows: [] as Array<Record<string, unknown>>, browserWrites: 0 }));
vi.mock('@/components/dashboard/DashboardProvider', () => ({ useBusiness: () => ({ id: 'biz-1', country_code: 'NG', category: 'retail' }) }));
vi.mock('@/hooks/useCategoryConfig', () => ({ useCategoryConfig: () => ({ labels: { personLabel: 'Customer' } }) }));
vi.mock('@/lib/supabase/client', () => ({ createClient: () => ({
  from: () => {
    const chain: Record<string, unknown> = {
      then: (ok: (v: unknown) => unknown) => Promise.resolve({ data: H.rows.map(r => ({ ...r })), error: null }).then(ok),
    };
    for (const m of ['select', 'eq', 'order']) chain[m] = () => chain;
    for (const m of ['update', 'insert', 'upsert', 'delete']) chain[m] = () => { H.browserWrites++; return chain; };
    return chain;
  },
}) }));

import FeedbackPage from '@/app/dashboard/feedback/page';

const base = { business_id: 'biz-1', customer_phone: '+2348012345678', rating: 5, comment: 'Lovely', service_type: null, created_at: '2026-12-10T10:00:00Z', responded_at: null, response_failure: null };
const entry = (over: Record<string, unknown>) => ({ ...base, id: 'f1', customer_name: 'Ada', business_response: null, response_status: null, ...over });

let fetchMock: ReturnType<typeof vi.fn>;
beforeEach(() => {
  H.browserWrites = 0;
  fetchMock = vi.fn();
  vi.stubGlobal('fetch', fetchMock);
});
afterEach(() => { cleanup(); vi.unstubAllGlobals(); vi.restoreAllMocks(); });

describe('Response cell', () => {
  it('sent: shows the reply and "Sent on WhatsApp", no button', async () => {
    H.rows = [entry({ business_response: 'Thanks Ada', response_status: 'sent' })];
    render(<FeedbackPage />);
    expect(await screen.findByText('Thanks Ada')).toBeTruthy();
    expect(screen.getByText('Sent on WhatsApp')).toBeTruthy();
    expect(screen.queryByRole('button', { name: /reply|send again/i })).toBeNull();
  });

  it('refused: shows the reason and "Send again"', async () => {
    H.rows = [entry({ business_response: 'Thanks Ada', response_status: 'not_sent', response_failure: 'window_closed' })];
    render(<FeedbackPage />);
    expect(await screen.findByText(`Not sent: ${WINDOW_CLOSED}`)).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Send again' })).toBeTruthy();
  });

  it('saved before this fix (text, no status): says it was not sent', async () => {
    H.rows = [entry({ business_response: 'Old reply', response_status: null })];
    render(<FeedbackPage />);
    expect(await screen.findByText('Not sent to the customer')).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Send again' })).toBeTruthy();
  });

  it('Reply posts to the route and shows the refusal it returns; nothing is written from the browser', async () => {
    H.rows = [entry({})];
    vi.spyOn(window, 'prompt').mockReturnValue('  Thank you!  ');
    fetchMock.mockResolvedValue({ ok: false, json: async () => ({ delivered: false, code: 'window_closed', error: WINDOW_CLOSED }) });
    render(<FeedbackPage />);
    fireEvent.click(await screen.findByRole('button', { name: 'Reply' }));
    expect(await screen.findByText(`Not sent: ${WINDOW_CLOSED}`)).toBeTruthy();
    expect(fetchMock).toHaveBeenCalledWith('/api/feedback/reply', expect.objectContaining({ method: 'POST' }));
    expect(JSON.parse(fetchMock.mock.calls[0][1].body)).toEqual({ businessId: 'biz-1', feedbackId: 'f1', reply: 'Thank you!' });
    expect(H.browserWrites).toBe(0);
  });

  it('Reply that is delivered: the page reloads and shows it as sent', async () => {
    H.rows = [entry({})];
    vi.spyOn(window, 'prompt').mockReturnValue('Thank you!');
    fetchMock.mockImplementation(async () => {
      H.rows = [entry({ business_response: 'Thank you!', response_status: 'sent' })];
      return { ok: true, json: async () => ({ delivered: true }) };
    });
    render(<FeedbackPage />);
    fireEvent.click(await screen.findByRole('button', { name: 'Reply' }));
    await waitFor(() => expect(screen.getByText('Sent on WhatsApp')).toBeTruthy());
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('cancelling the prompt sends nothing', async () => {
    H.rows = [entry({})];
    vi.spyOn(window, 'prompt').mockReturnValue(null);
    render(<FeedbackPage />);
    fireEvent.click(await screen.findByRole('button', { name: 'Reply' }));
    expect(fetchMock).not.toHaveBeenCalled();
  });
});
