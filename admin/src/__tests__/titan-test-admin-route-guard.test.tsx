import { cleanup, render, screen } from '@testing-library/react';
import { MemoryRouter, Route, Routes } from 'react-router';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({ getSession: vi.fn(), getAal: vi.fn(), fetch: vi.fn(), unsubscribe: vi.fn() }));
vi.mock('@/lib/supabase', () => ({ supabase: { auth: {
  getSession: mocks.getSession,
  mfa: { getAuthenticatorAssuranceLevel: mocks.getAal },
  onAuthStateChange: () => ({ data: { subscription: { unsubscribe: mocks.unsubscribe } } }),
} } }));
vi.mock('@/lib/buildIdentity', () => ({ ADMIN_BUILD_IDENTITY: { verified: true, logicalEnvironment: 'staging', apiOrigin: 'https://staging.waaiio.com' } }));
vi.mock('@/lib/countries', () => ({ loadCountries: vi.fn() }));
vi.mock('@/components/AdminSidebar', () => ({ AdminSidebar: () => null }));
vi.mock('@/components/IdleTimeout', () => ({ IdleTimeout: () => null }));
vi.mock('@/components/EnvironmentIdentityBar', () => ({ EnvironmentIdentityBar: () => null }));
vi.mock('@/components/AuditFailureNotice', () => ({ AuditFailureNotice: () => null }));
vi.mock('@/components/QuickSearch', () => ({ QuickSearch: () => null }));

import { AdminLayout } from '../components/AdminLayout';
import { TitanTestAdminPanel } from '../components/TitanTestAdminPanel';

function view() {
  return render(<MemoryRouter initialEntries={['/finance']}>
    <Routes>
      <Route path="/" element={<AdminLayout />}>
        <Route path="finance" element={<TitanTestAdminPanel />} />
      </Route>
      <Route path="/login" element={<h1>Sign in</h1>} />
    </Routes>
  </MemoryRouter>);
}

beforeEach(() => {
  vi.resetAllMocks();
  vi.stubEnv('VITE_API_URL', 'https://staging.waaiio.com');
  vi.stubGlobal('fetch', mocks.fetch);
  vi.stubGlobal('matchMedia', () => ({ matches: false }));
  mocks.getSession.mockResolvedValue({ data: { session: { access_token: 'synthetic-session', user: { id: 'synthetic-admin', app_metadata: { role: 'admin' } } } } });
  mocks.getAal.mockResolvedValue({ data: { currentLevel: 'aal2' } });
  mocks.fetch.mockResolvedValue(new Response(JSON.stringify({ error: 'unavailable' }), { status: 503 }));
});
afterEach(() => { cleanup(); vi.unstubAllEnvs(); vi.unstubAllGlobals(); });

describe('Titan panel uses the real AdminLayout assurance guard', () => {
  it.each(['admin', 'finance'])('AAL1 %s is redirected before any Titan fetch', async role => {
    mocks.getSession.mockResolvedValue({ data: { session: { access_token: 'synthetic-session', user: { id: 'synthetic-user', app_metadata: { role } } } } });
    mocks.getAal.mockResolvedValue({ data: { currentLevel: 'aal1' } });
    view();
    expect(await screen.findByRole('heading', { name: 'Sign in' })).toBeInTheDocument();
    expect(mocks.getAal).toHaveBeenCalled();
    expect(screen.queryByText('Titan test pilot')).toBeNull();
    expect(mocks.fetch).not.toHaveBeenCalled();
  });
  it.each(['admin', 'finance'])('AAL2 %s may load authenticated Titan status only', async role => {
    mocks.getSession.mockResolvedValue({ data: { session: { access_token: 'synthetic-session', user: { id: 'synthetic-user', app_metadata: { role } } } } });
    view();
    expect(await screen.findByText('Titan status unavailable. Refresh before making changes.')).toBeInTheDocument();
    expect(mocks.getAal).toHaveBeenCalled();
    expect(mocks.fetch).toHaveBeenCalledTimes(1);
    expect(mocks.fetch).toHaveBeenCalledWith('https://staging.waaiio.com/api/admin/titan-dva', { method: 'GET', headers: { Authorization: 'Bearer synthetic-session' } });
  });
});
