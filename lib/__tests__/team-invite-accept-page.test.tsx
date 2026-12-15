// @vitest-environment jsdom
/**
 * The real /invite/[token] page shows the accept route's refusal to the person
 * (wrong email, unconfirmed email, already accepted) instead of joining them.
 */
import React from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';

vi.mock('next/navigation', () => ({
  useParams: () => ({ token: 'tok_1234567890' }),
  useRouter: () => ({ push: vi.fn(), replace: vi.fn() }),
}));
vi.mock('@/lib/supabase/client', () => ({
  createClient: () => ({ auth: { getUser: async () => ({ data: { user: { id: 'user-b' } } }) } }),
}));
vi.mock('@/lib/rider-dispatch/landing', () => ({ handoverLanding: async (p: string) => p }));

import InvitePage from '@/app/invite/[token]/page';

const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

let postReply: Response;
beforeEach(() => {
  vi.stubGlobal('fetch', vi.fn(async (_url: string, init?: RequestInit) =>
    init?.method === 'POST' ? postReply : json(200, { business_name: 'Sample Mart', role: 'staff', email: 'staff@example.com' })));
});
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

describe('invite page refusals', () => {
  it.each([
    ['different email', 'This invitation was sent to a different email address. Please sign in with that email to accept it.'],
    ['unconfirmed email', 'Please confirm your email address, then open this invitation again.'],
    ['already accepted', 'Already accepted'],
  ])('%s: shows the refusal and never the welcome', async (_case, message) => {
    postReply = json(message === 'Already accepted' ? 400 : 403, { error: message });
    render(<InvitePage />);
    fireEvent.click(await screen.findByRole('button', { name: 'Accept Invitation' }));
    await waitFor(() => expect(screen.getByText(message)).toBeTruthy());
    expect(screen.queryByText('Welcome to the team!')).toBeNull();
  });

  it('the invited person sees the welcome', async () => {
    postReply = json(200, { success: true, business_name: 'Sample Mart', role: 'staff' });
    render(<InvitePage />);
    fireEvent.click(await screen.findByRole('button', { name: 'Accept Invitation' }));
    await waitFor(() => expect(screen.getByText('Welcome to the team!')).toBeTruthy());
  });
});
