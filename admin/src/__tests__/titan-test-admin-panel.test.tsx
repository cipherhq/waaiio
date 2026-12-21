import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  identity: { verified: true, logicalEnvironment: 'staging', apiOrigin: 'https://staging.waaiio.com' },
  session: { current: { role: 'admin', userId: 'synthetic-admin' } as { role: string; userId: string } | null },
  fetch: vi.fn(), from: vi.fn(), getSession: vi.fn(), setSession: vi.fn(), listFactors: vi.fn(), authenticate: vi.fn(),
}));
vi.mock('@/lib/buildIdentity', () => ({ ADMIN_BUILD_IDENTITY: mocks.identity }));
vi.mock('@/components/AdminLayout', () => ({ useAdminSession: () => mocks.session.current }));
vi.mock('@/lib/supabase', () => ({
  adminDb: { from: mocks.from },
  supabase: { auth: { getSession: mocks.getSession, setSession: mocks.setSession,
    mfa: { listFactors: mocks.listFactors, webauthn: { authenticate: mocks.authenticate } } } },
}));

import Finance from '../pages/Finance';
import { TitanTestAdminPanel } from '../components/TitanTestAdminPanel';

const SHOP = '00000000-0000-4000-8000-000000000001';
const OTHER = '00000000-0000-4000-8000-000000000002';
const INTEGRATION = 1234;
const HASH = 'a'.repeat(64);
const ACCEPTANCE = 'b'.repeat(64);
const REASON = 'Approved synthetic test';
const endpoint = '/api/admin/titan-dva';
const probeEndpoint = `${endpoint}?check=provider-readiness`;
const observed = { status: 'available', configured_test_business_id: SHOP, configured_test_integration_id: INTEGRATION,
  provider_domain: 'test', identity_verified: true, provider_available: true, checked_at: '2026-12-21T12:00:00.000Z' };
const ready = {
  status: 'ok', configured_test_business_id: SHOP, configured_test_integration_id: INTEGRATION,
  test_business_id: SHOP, test_integration_id: INTEGRATION, test_provider_certified: true,
  enrolled: true, test_rollout_enabled: false, acceptance_recorded: false, refund_dispatch_certified: false,
  live_activation: 'blocked', live_blockers: ['provider_proofs', 'late_refund_authority', 'held_charge_accounting', 'live_acceptance'],
  fee_policy_ready: true, fee_config_version_id: OTHER, held_recovery: null,
  review_items: [{ reference: 'PRIVATE-TRANSFER-FIXTURE', amount_kobo: 100 }],
};
const blank = { ...ready, test_business_id: null, test_integration_id: null, test_provider_certified: false, enrolled: false };
const figures = Object.fromEntries(['currencies','payouts','months','payment_status','payout_status','gateways','categories','countries'].map(key => [key, []]));
const response = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });
let status: Record<string, unknown>;
let statusResponse: () => Response | Promise<Response>;
let providerResponse: () => Response | Promise<Response>;
let financeResponse: () => Response | Promise<Response>;
let prepareResponse: () => Response | Promise<Response>;
let verifyResponse: () => Response | Promise<Response>;
let mutationResponse: (body: Record<string, unknown>) => Response | Promise<Response>;

function requests(path: string, method?: string) {
  return mocks.fetch.mock.calls.filter(([url, init]) => String(url).includes(path) && (!method || (init?.method || 'GET') === method));
}
function requestBody(path: string, method = 'POST') {
  const [call] = requests(path, method);
  return JSON.parse(String(call[1]?.body));
}
function button(label: string) { return screen.getByRole('button', { name: label }); }
function fillInputs() {
  fireEvent.change(screen.getByLabelText('Reason', { exact: true }), { target: { value: `  ${REASON}  ` } });
  fireEvent.change(screen.getByLabelText('Provider evidence SHA-256'), { target: { value: HASH } });
  fireEvent.change(screen.getByLabelText('Approved acceptance SHA-256'), { target: { value: ACCEPTANCE } });
}
async function openPanel() {
  const view = render(<TitanTestAdminPanel />);
  await screen.findByText('Live activation');
  return view;
}
async function begin(label: string) {
  fireEvent.click(button(label));
  return screen.findByRole('dialog', { name: 'Confirm operation' });
}
async function submitTotp(dialog: HTMLElement) {
  fireEvent.change(within(dialog).getByLabelText('Enter your authenticator code'), { target: { value: '123456' } });
  fireEvent.click(within(dialog).getByRole('button', { name: 'Authorize' }));
  await waitFor(() => expect(requests(endpoint, 'POST')).toHaveLength(1));
}

beforeEach(() => {
  vi.resetAllMocks();
  Object.assign(mocks.identity, { verified: true, logicalEnvironment: 'staging', apiOrigin: 'https://staging.waaiio.com' });
  mocks.session.current = { role: 'admin', userId: 'synthetic-admin' };
  vi.stubEnv('VITE_API_URL', 'https://staging.waaiio.com');
  mocks.getSession.mockResolvedValue({ data: { session: { access_token: 'synthetic-session' } } });
  mocks.setSession.mockResolvedValue({ error: null });
  mocks.listFactors.mockResolvedValue({ data: { all: [{ id: 'synthetic-passkey', factor_type: 'webauthn', status: 'verified' }] }, error: null });
  mocks.authenticate.mockResolvedValue({ error: null });
  const query = { select: () => query, eq: () => query, then: (resolve: (value: unknown) => void) => Promise.resolve({ data: [], error: null }).then(resolve) };
  mocks.from.mockReturnValue(query);
  status = { ...ready };
  statusResponse = () => response(status);
  providerResponse = () => response(observed);
  financeResponse = () => response(figures);
  prepareResponse = () => response({ stepUpId: 'synthetic-grant', factorId: 'totp-factor', challengeId: '', method: 'totp' });
  verifyResponse = () => response({ verified: true, session: { access_token: 'synthetic-new-session', refresh_token: 'synthetic-refresh' } });
  mutationResponse = body => {
    if (body.action === 'configure_test') status = { ...ready, enrolled: false };
    if (body.action === 'set_shop') status = { ...status, enrolled: body.enabled };
    if (body.action === 'set_rollout') status = { ...status, test_rollout_enabled: body.enabled };
    return response({ status: 'configured', enabled: body.enabled ?? false });
  };
  mocks.fetch.mockImplementation(async (url: string, init?: RequestInit) => {
    if (url.endsWith('/step-up/prepare')) return prepareResponse();
    if (url.endsWith('/step-up/verify')) return verifyResponse();
    if (url.endsWith(probeEndpoint)) return providerResponse();
    if (url.endsWith(endpoint)) return init?.method === 'POST' ? mutationResponse(JSON.parse(String(init.body))) : statusResponse();
    if (url.includes('/api/admin/finance?')) return financeResponse();
    if (url.endsWith('/payouts/owed-summary')) return response({ currencies: {}, refused: [] });
    throw new Error('Unexpected fixture URL');
  });
  vi.stubGlobal('fetch', mocks.fetch);
});
afterEach(() => { cleanup(); vi.unstubAllEnvs(); vi.unstubAllGlobals(); });

describe('Titan staging test administration', () => {
  it.each(['production', 'development', 'unverified'])('hides panel and never accesses Titan outside staging (%s)', logicalEnvironment => {
    mocks.identity.logicalEnvironment = logicalEnvironment;
    render(<TitanTestAdminPanel />);
    expect(screen.queryByText('Titan test pilot')).toBeNull();
    expect(mocks.fetch).not.toHaveBeenCalled();
  });
  it.each(['support', 'operations', 'unauthenticated'])('denies %s session without any Titan request', role => {
    mocks.session.current = role === 'unauthenticated' ? null : { role, userId: 'synthetic-admin' };
    render(<TitanTestAdminPanel />);
    expect(screen.queryByText('Titan test pilot')).toBeNull();
    expect(mocks.fetch).not.toHaveBeenCalled();
  });
  it('denies mismatched build origin, runtime API origin, and unverified build', () => {
    mocks.identity.apiOrigin = 'https://www.waaiio.com';
    const view = render(<TitanTestAdminPanel />);
    expect(screen.queryByText('Titan test pilot')).toBeNull();
    mocks.identity.apiOrigin = 'https://staging.waaiio.com';
    vi.stubEnv('VITE_API_URL', 'https://www.waaiio.com');
    view.rerender(<TitanTestAdminPanel />);
    expect(screen.queryByText('Titan test pilot')).toBeNull();
    vi.stubEnv('VITE_API_URL', 'https://staging.waaiio.com');
    mocks.identity.verified = false;
    view.rerender(<TitanTestAdminPanel />);
    expect(screen.queryByText('Titan test pilot')).toBeNull();
    expect(mocks.fetch).not.toHaveBeenCalled();
  });
  it.each(['admin','finance'])('renders only bounded authenticated read-only status for %s', async role => {
    mocks.session.current!.role = role;
    await openPanel();
    expect(screen.getByText('Staging only · Test funds')).toBeInTheDocument();
    expect(screen.getByText('Blocked')).toBeInTheDocument();
    expect(screen.getByText('Provider proofs, Late refund authority, Held charge accounting, Live acceptance')).toBeInTheDocument();
    expect(screen.queryByText('PRIVATE-TRANSFER-FIXTURE')).toBeNull();
    expect(screen.queryByRole('button', { name: /refund/i })).toBeNull();
    const [[url, init]] = requests(endpoint, 'GET');
    expect(url).toBe(`https://staging.waaiio.com${endpoint}`);
    expect(init.headers.Authorization).toBe('Bearer synthetic-session');
    expect(requests(endpoint, 'POST')).toHaveLength(0);
  });
  it.each([403, 503, 200])('blocks actions on unauthorized, unavailable or malformed status (%s)', async code => {
    statusResponse = () => response({ status: 'invalid', raw: 'PRIVATE-STATUS-FIXTURE' }, code);
    render(<TitanTestAdminPanel />);
    expect(await screen.findByRole('alert')).toHaveTextContent('Titan status unavailable');
    expect(screen.queryByText('PRIVATE-STATUS-FIXTURE')).toBeNull();
    expect(screen.queryByRole('button', { name: 'Enable test rollout' })).toBeNull();
    expect(requests(endpoint, 'POST')).toHaveLength(0);
  });
  it('requires valid reason and exact evidence, and leaves mismatched/uncertified enrollment and activation disabled', async () => {
    status = { ...ready, test_business_id: OTHER, test_provider_certified: false, enrolled: false };
    await openPanel(); fillInputs();
    expect(screen.getByText(/Configured and recorded test identities differ/)).toBeInTheDocument();
    expect(button('Enable test rollout')).toBeDisabled();
    expect(button('Enroll test shop')).toBeDisabled();
    fireEvent.change(screen.getByLabelText('Provider evidence SHA-256'), { target: { value: 'bad' } });
    expect(button('Record provider test certification')).toBeDisabled();
    fireEvent.change(screen.getByLabelText('Provider evidence SHA-256'), { target: { value: HASH } });
    fireEvent.change(screen.getByLabelText('Reason', { exact: true }), { target: { value: 'no' } });
    expect(button('Record provider test certification')).toBeDisabled();
    expect(requests('/step-up/prepare')).toHaveLength(0);
  });
  it.each([
    { label: 'Record provider test certification', initial: blank, target: SHOP, action: 'titan_dva_test_configure',
      params: { business_id: SHOP, integration_id: INTEGRATION, evidence_sha256: HASH, reason: REASON },
      body: { action: 'configure_test', businessId: SHOP, integrationId: INTEGRATION, evidenceSha256: HASH, reason: REASON } },
    { label: 'Enroll test shop', initial: { ...ready, enrolled: false }, target: SHOP, action: 'titan_dva_shop_enrollment',
      params: { business_id: SHOP, enabled: true, reason: REASON }, body: { action: 'set_shop', businessId: SHOP, enabled: true, reason: REASON } },
    { label: 'Remove test shop', initial: ready, target: SHOP, action: 'titan_dva_shop_enrollment',
      params: { business_id: SHOP, enabled: false, reason: REASON }, body: { action: 'set_shop', businessId: SHOP, enabled: false, reason: REASON } },
    { label: 'Enable test rollout', initial: ready, target: 'titan-dva', action: 'titan_dva_test_rollout',
      params: { enabled: true, integration_id: INTEGRATION, acceptance_sha256: ACCEPTANCE, reason: REASON },
      body: { action: 'set_rollout', enabled: true, integrationId: INTEGRATION, acceptanceSha256: ACCEPTANCE, reason: REASON } },
    { label: 'Pause test rollout', initial: { ...ready, test_rollout_enabled: true, configured_test_business_id: null, configured_test_integration_id: null }, target: 'titan-dva', action: 'titan_dva_test_rollout',
      params: { enabled: false, integration_id: null, acceptance_sha256: null, reason: REASON },
      body: { action: 'set_rollout', enabled: false, integrationId: null, acceptanceSha256: null, reason: REASON } },
  ])('uses an exact immutable MFA grant and only one POST for $label', async ({label, initial, target, action, params, body}) => {
    status = { ...initial };
    await openPanel(); fillInputs();
    const dialog = await begin(label);
    expect(requestBody('/step-up/prepare')).toEqual({ actionType: action, targetId: target, params });
    expect(requests(endpoint, 'POST')).toHaveLength(0);
    expect(screen.getByLabelText('Reason', { exact: true })).toBeDisabled();
    await submitTotp(dialog);
    expect(requestBody('/step-up/verify')).toEqual({ stepUpId: 'synthetic-grant', code: '123456' });
    expect(requestBody(endpoint)).toEqual({ ...body, stepUpId: 'synthetic-grant' });
    expect(await screen.findByText('Operation acknowledged. Review the refreshed status.')).toBeInTheDocument();
    expect(requests(endpoint, 'GET')).toHaveLength(2);
  });
  it('cancel discards partial TOTP, restores focus, permits a fresh grant, and sends no mutation', async () => {
    await openPanel(); fillInputs();
    const trigger = button('Enable test rollout'); trigger.focus();
    const dialog = await begin('Enable test rollout');
    expect(dialog).toHaveAttribute('aria-modal', 'true');
    const input = within(dialog).getByLabelText('Enter your authenticator code');
    expect(input).toHaveFocus();
    fireEvent.change(input, { target: { value: '123' } });
    const cancel = within(dialog).getByRole('button', { name: 'Cancel' });
    fireEvent.keyDown(input, { key: 'Tab', shiftKey: true });
    expect(cancel).toHaveFocus();
    fireEvent.keyDown(cancel, { key: 'Tab' });
    expect(input).toHaveFocus();
    fireEvent.keyDown(input, { key: 'Escape' });
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(trigger).toHaveFocus();
    const reopened = await begin('Enable test rollout');
    expect(within(reopened).getByLabelText('Enter your authenticator code')).toHaveValue('');
    expect(requests('/step-up/prepare')).toHaveLength(2);
    expect(requests(endpoint, 'POST')).toHaveLength(0);
  });
  it('performs fresh passkey verification with the exact operation then refreshes', async () => {
    await openPanel(); fillInputs();
    prepareResponse = () => response({ stepUpId: 'synthetic-grant', method: 'passkey' });
    verifyResponse = () => response({ verified: true });
    const dialog = await begin('Enable test rollout');
    expect(within(dialog).queryByLabelText('Enter your authenticator code')).toBeNull();
    const confirm = within(dialog).getByRole('button', { name: 'Use passkey' });
    expect(confirm).toHaveFocus();
    fireEvent.click(confirm);
    await waitFor(() => expect(requests(endpoint, 'POST')).toHaveLength(1));
    expect(mocks.authenticate).toHaveBeenCalledWith({ factorId: 'synthetic-passkey' });
    expect(requestBody('/step-up/verify')).toEqual({ stepUpId: 'synthetic-grant', method: 'passkey' });
    expect(await screen.findByText('Operation acknowledged. Review the refreshed status.')).toBeInTheDocument();
  });
  it('rejects server-waived or missing grants, duplicate clicks and failed MFA without sending a mutation', async () => {
    await openPanel(); fillInputs();
    prepareResponse = () => response({ stepUpId: '', method: 'passkey', notRequired: true });
    fireEvent.click(button('Enable test rollout'));
    expect(await screen.findByText('Fresh authorization is required. No action was sent.')).toBeInTheDocument();
    expect(requests(endpoint, 'POST')).toHaveLength(0);
    prepareResponse = () => response({ stepUpId: 'fresh-grant', method: 'totp' });
    verifyResponse = () => response({ error: 'PRIVATE-VERIFY-ERROR' }, 403);
    fireEvent.click(button('Enable test rollout')); fireEvent.click(button('Enable test rollout'));
    const dialog = await screen.findByRole('dialog');
    fireEvent.change(within(dialog).getByLabelText('Enter your authenticator code'), { target: { value: '123456' } });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Authorize' }));
    expect(await screen.findByText('Authorization failed. Please try again or cancel.')).toBeInTheDocument();
    expect(screen.queryByText('PRIVATE-VERIFY-ERROR')).toBeNull();
    expect(requests('/step-up/prepare')).toHaveLength(2);
    expect(requests(endpoint, 'POST')).toHaveLength(0);
  });
  it('refreshes an uncertain or refused mutation outcome without retry or revealing errors', async () => {
    await openPanel(); fillInputs();
    mutationResponse = () => { throw new Error('PRIVATE-REQUEST-FIXTURE'); };
    const dialog = await begin('Enable test rollout');
    await submitTotp(dialog);
    expect(await screen.findByText('Operation could not be confirmed. Review the current status before taking another action.')).toBeInTheDocument();
    expect(requests(endpoint, 'POST')).toHaveLength(1);
    expect(requests(endpoint, 'GET')).toHaveLength(2);
    expect(screen.queryByText('PRIVATE-REQUEST-FIXTURE')).toBeNull();
    expect(button('Enable test rollout')).toBeDisabled();
    statusResponse = () => response({}, 503);
    fireEvent.click(button('Refresh Titan status'));
    expect(await screen.findByRole('alert')).toHaveTextContent('Titan status unavailable');
    expect(screen.queryByRole('button', { name: 'Enable test rollout' })).toBeNull();
  });
  it('shows a safe refusal, refreshes, and preserves the existing manual test setup requirement', async () => {
    await openPanel(); fillInputs();
    mutationResponse = () => response({ status: 'ineligible_or_active', error: 'PRIVATE-SETUP-ERROR' }, 409);
    const dialog = await begin('Record provider test certification');
    fireEvent.change(within(dialog).getByLabelText('Enter your authenticator code'), { target: { value: '123456' } });
    fireEvent.submit(dialog.querySelector('form')!);
    expect(await screen.findByText(/The test operation was refused/)).toBeInTheDocument();
    expect(screen.queryByText('PRIVATE-SETUP-ERROR')).toBeNull();
    expect(requests(endpoint, 'POST')).toHaveLength(1);
    expect(requests(endpoint, 'GET')).toHaveLength(2);
  });
  it('session change during verification prevents the stale authorized callback', async () => {
    const view = await openPanel(); fillInputs();
    let resolveVerification!: (value: Response) => void;
    verifyResponse = () => new Promise(resolve => { resolveVerification = resolve; });
    const dialog = await begin('Enable test rollout');
    fireEvent.change(within(dialog).getByLabelText('Enter your authenticator code'), { target: { value: '123456' } });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Authorize' }));
    await waitFor(() => expect(requests('/step-up/verify')).toHaveLength(1));
    mocks.session.current = { role: 'finance', userId: 'other-synthetic-admin' };
    view.rerender(<TitanTestAdminPanel />);
    await act(async () => resolveVerification(response({ verified: true, session: { access_token: 'synthetic-new-session', refresh_token: 'synthetic-refresh' } })));
    expect(mocks.setSession).not.toHaveBeenCalled();
    expect(requests(endpoint, 'POST')).toHaveLength(0);
  });
  it('an actual auth-token switch before the layout rerenders cannot install the old MFA session', async () => {
    await openPanel(); fillInputs();
    let resolveVerification!: (value: Response) => void;
    verifyResponse = () => new Promise(resolve => { resolveVerification = resolve; });
    const dialog = await begin('Enable test rollout');
    fireEvent.change(within(dialog).getByLabelText('Enter your authenticator code'), { target: { value: '123456' } });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Authorize' }));
    await waitFor(() => expect(requests('/step-up/verify')).toHaveLength(1));
    mocks.getSession.mockResolvedValue({ data: { session: { access_token: 'other-synthetic-session' } } });
    await act(async () => resolveVerification(response({ verified: true, session: { access_token: 'synthetic-old-mfa-session', refresh_token: 'synthetic-refresh' } })));
    expect(await screen.findByText('Authorization could not be completed. Start the operation again.')).toBeInTheDocument();
    expect(mocks.setSession).not.toHaveBeenCalled();
    expect(requests(endpoint, 'POST')).toHaveLength(0);
  });
  it('traps focus in the modal during verification and restores input focus after a failed code', async () => {
    await openPanel(); fillInputs();
    let resolveVerification!: (value: Response) => void;
    verifyResponse = () => new Promise(resolve => { resolveVerification = resolve; });
    const dialog = await begin('Enable test rollout');
    const input = within(dialog).getByLabelText('Enter your authenticator code');
    fireEvent.change(input, { target: { value: '123456' } });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Authorize' }));
    await waitFor(() => expect(dialog).toHaveFocus());
    expect(input).toBeDisabled();
    expect(within(dialog).getByRole('button', { name: 'Cancel' })).toBeDisabled();
    fireEvent.keyDown(dialog, { key: 'Tab' });
    expect(dialog).toHaveFocus();
    fireEvent.keyDown(dialog, { key: 'Tab', shiftKey: true });
    expect(dialog).toHaveFocus();
    fireEvent.keyDown(dialog, { key: 'Escape' });
    expect(dialog).toBeInTheDocument();
    await act(async () => resolveVerification(response({ error: 'invalid code' }, 403)));
    await waitFor(() => expect(input).toHaveFocus());
    expect(input).toBeEnabled();
    expect(requests(endpoint, 'POST')).toHaveLength(0);
  });
  it('pause stays available while Finance figures load, fail or have invalid date filters', async () => {
    status = { ...ready, test_rollout_enabled: true };
    let finishFinance!: (value: Response) => void;
    financeResponse = () => new Promise(resolve => { finishFinance = resolve; });
    render(<Finance />);
    await screen.findByText('Live activation'); fillInputs();
    expect(button('Pause test rollout')).toBeEnabled();
    await act(async () => finishFinance(response({}, 503)));
    expect(await screen.findByText('Finance data unavailable — source queries failed')).toBeInTheDocument();
    expect(button('Pause test rollout')).toBeEnabled();
    fireEvent.change(screen.getByLabelText('From date'), { target: { value: '2026-12-20' } });
    fireEvent.change(screen.getByLabelText('To date'), { target: { value: '2026-01-01' } });
    expect(await screen.findByText(/The start date is after the end date/)).toBeInTheDocument();
    expect(button('Pause test rollout')).toBeEnabled();
    expect(requests(endpoint, 'GET')).toHaveLength(1);
  });
});


describe('Explicit Titan test provider observation', () => {
  const label = 'Check test provider availability';
  it('never auto-probes on mount or refresh, and a positive result is only an observed readiness result', async () => {
    status = { ...blank };
    await openPanel();
    expect(requests(probeEndpoint)).toHaveLength(0);
    fireEvent.click(button('Refresh Titan status'));
    await screen.findByText('Live activation');
    expect(requests(probeEndpoint)).toHaveLength(0);
    fireEvent.click(button(label));
    expect(await screen.findByText('Test provider availability observed')).toBeInTheDocument();
    expect(screen.getByText(/Checked at 2026-12-21T12:00:00.000Z/)).toBeInTheDocument();
    expect(screen.getByText(`Test shop ${SHOP} · Integration ${INTEGRATION} · Domain test`)).toBeInTheDocument();
    expect(screen.getByText('Live activation').closest('div')).toHaveTextContent('Blocked');
    expect(screen.getByText('Provider test certification recorded').closest('div')).toHaveTextContent('No');
    expect(screen.getByText('Test rollout enabled').closest('div')).toHaveTextContent('No');
    expect(button('Record provider test certification')).toBeDisabled();
    const [[url, init]] = requests(probeEndpoint, 'GET');
    expect(url).toBe(`https://staging.waaiio.com${probeEndpoint}`);
    expect(init.headers.Authorization).toBe('Bearer synthetic-session');
    expect(requests('/step-up/prepare')).toHaveLength(0);
    expect(requests(endpoint, 'POST')).toHaveLength(0);
    fireEvent.click(button('Refresh Titan status'));
    await screen.findByText('Live activation');
    expect(screen.queryByText('Test provider availability observed')).toBeNull();
    expect(requests(probeEndpoint)).toHaveLength(1);
  });

  it.each([
    { status: 'not_available', identity_verified: true, provider_available: false, code: 200, label: 'Test identity verified. Provider unavailable' },
    { status: 'unverified', identity_verified: false, provider_available: null, code: 503, label: 'Test provider identity or availability could not be verified' },
  ])('truthfully shows safe $status without recording certification', async result => {
    status = { ...blank };
    providerResponse = () => response({ ...observed, status: result.status, identity_verified: result.identity_verified, provider_available: result.provider_available }, result.code);
    await openPanel();
    fireEvent.click(button(label));
    expect(await screen.findByText(result.label)).toBeInTheDocument();
    expect(screen.queryByText('Test provider availability observed')).toBeNull();
    expect(screen.getByText('Provider test certification recorded').closest('div')).toHaveTextContent('No');
    expect(requests(endpoint, 'POST')).toHaveLength(0);
    expect(requests(probeEndpoint)).toHaveLength(1);
  });

  it.each([429, 200])('rejects unsafe or malformed provider result and does not retry (HTTP %s)', async code => {
    providerResponse = () => response({ ...observed, identity_verified: false, error: 'PRIVATE-PROVIDER-FIXTURE' }, code);
    await openPanel();
    fireEvent.click(button(label));
    expect(await screen.findByText(/Test provider availability could not be verified/)).toBeInTheDocument();
    expect(screen.queryByText('PRIVATE-PROVIDER-FIXTURE')).toBeNull();
    expect(screen.queryByText('Test provider availability observed')).toBeNull();
    expect(requests(probeEndpoint)).toHaveLength(1);
  });

  it('rejects a mismatched configured identity and refreshes ordinary status without another probe', async () => {
    providerResponse = () => response({ ...observed, configured_test_integration_id: INTEGRATION + 1 });
    await openPanel();
    fireEvent.click(button(label));
    expect(await screen.findByText(/Test provider identity changed/)).toBeInTheDocument();
    expect(screen.queryByText('Test provider availability observed')).toBeNull();
    expect(requests(probeEndpoint)).toHaveLength(1);
    expect(requests(endpoint, 'GET').filter(([url]) => String(url).endsWith(endpoint))).toHaveLength(2);
    expect(requests(endpoint, 'POST')).toHaveLength(0);
  });

  it('prevents repeat clicks and other mutations while an explicit check is in flight', async () => {
    await openPanel(); fillInputs();
    let finish!: (result: Response) => void;
    providerResponse = () => new Promise(resolve => { finish = resolve; });
    fireEvent.click(button(label)); fireEvent.click(button(label));
    await screen.findByText('Checking the isolated test provider…');
    expect(button(label)).toBeDisabled();
    expect(button('Enable test rollout')).toBeDisabled();
    expect(button('Refresh Titan status')).toBeDisabled();
    await act(async () => finish(response(observed)));
    expect(await screen.findByText('Test provider availability observed')).toBeInTheDocument();
    expect(button(label)).toBeEnabled();
    expect(requests(probeEndpoint)).toHaveLength(1);
    expect(requests(endpoint, 'POST')).toHaveLength(0);
  });

  it('ignores a late observation after the current admin account changes', async () => {
    const view = await openPanel();
    let finish!: (result: Response) => void;
    providerResponse = () => new Promise(resolve => { finish = resolve; });
    fireEvent.click(button(label));
    await waitFor(() => expect(requests(probeEndpoint)).toHaveLength(1));
    mocks.session.current = { role: 'finance', userId: 'other-synthetic-admin' };
    view.rerender(<TitanTestAdminPanel />);
    await screen.findByText('Live activation');
    await act(async () => finish(response(observed)));
    expect(screen.queryByText('Test provider availability observed')).toBeNull();
    expect(requests(probeEndpoint)).toHaveLength(1);
    expect(requests(endpoint, 'POST')).toHaveLength(0);
  });

  it('disables readiness checking when exact configured test identity is unavailable', async () => {
    status = { ...blank, configured_test_integration_id: null };
    await openPanel();
    expect(button(label)).toBeDisabled();
    fireEvent.click(button(label));
    expect(requests(probeEndpoint)).toHaveLength(0);
  });
});

describe('Scoped held test recovery administration',()=>{
  const transfer='10000000-0000-4000-8000-000000000001';
  const order='10000000-0000-4000-8000-000000000002';
  const held={transfer_id:transfer,order_id:order,proof_sha256:HASH,config_version_id:OTHER,amount_kobo:100000,
    grant_state:null,request_id:null};
  it('requires two separate native authorizations and uses the stored exact request for reconciliation',async()=>{
    status={...ready,test_rollout_enabled:true,held_recovery:held};
    mutationResponse=body=>{
      if (body.action==='authorize_held_recovery') {
        status={...ready,test_rollout_enabled:true,held_recovery:{...held,grant_state:'authorized',request_id:body.requestId}};
        return response({status:'authorized',request_id:body.requestId});
      }
      if (body.action==='reconcile_held_recovery') {
        status={...ready,test_rollout_enabled:true,held_recovery:{...held,grant_state:'applied',request_id:body.requestId}};
        return response({status:'applied',transfer_id:transfer,order_id:order});
      }
      throw new Error('Unexpected recovery operation');
    };
    await openPanel();
    fillInputs();
    expect(button('Reconcile original test transfer')).toBeDisabled();
    await submitTotp(await begin('Authorize held test recovery'));
    await waitFor(()=>expect(button('Authorize held test recovery')).toBeDisabled());
    const first=requestBody(endpoint);
    expect(first).toMatchObject({action:'authorize_held_recovery',businessId:SHOP,integrationId:INTEGRATION,
      transferId:transfer,orderId:order,proofSha256:HASH,configVersionId:OTHER,requestId:expect.any(String),stepUpId:'synthetic-grant'});
    expect(requestBody('/step-up/prepare')).toMatchObject({
      actionType:'titan_dva_test_authorize_held_recovery',targetId:transfer,
      params:{business_id:SHOP,integration_id:INTEGRATION,transfer_id:transfer,order_id:order,
        proof_sha256:HASH,config_version_id:OTHER,request_id:first.requestId,reason:REASON},
    });
    fillInputs();
    await waitFor(()=>expect(button('Reconcile original test transfer')).toBeEnabled());
    const dialog=await begin('Reconcile original test transfer');
    expect(requests(endpoint,'POST')).toHaveLength(1);
    fireEvent.change(within(dialog).getByLabelText('Enter your authenticator code'),{target:{value:'123456'}});
    fireEvent.click(within(dialog).getByRole('button',{name:'Authorize'}));
    await waitFor(()=>expect(requests(endpoint,'POST')).toHaveLength(2));
    const second=JSON.parse(String(requests(endpoint,'POST')[1][1]?.body));
    expect(second).toMatchObject({action:'reconcile_held_recovery',requestId:first.requestId});
    const prepared=JSON.parse(String(requests('/step-up/prepare','POST')[1][1]?.body));
    expect(prepared).toMatchObject({actionType:'titan_dva_test_reconcile_held',targetId:transfer,params:{request_id:first.requestId}});
    await waitFor(()=>expect(screen.getByText('applied')).toBeInTheDocument());
    expect(button('Reconcile original test transfer')).toBeDisabled();
    expect(button('Authorize held test recovery')).toBeDisabled();
  });
  it('retains pause and removal while blocking positive fee-dependent operations',async()=>{
    status={...ready,fee_policy_ready:false,fee_config_version_id:null,held_recovery:held};
    await openPanel();
    fillInputs();
    expect(button('Record provider test certification')).toBeDisabled();
    expect(button('Enable test rollout')).toBeDisabled();
    expect(button('Authorize held test recovery')).toBeDisabled();
    expect(button('Remove test shop')).toBeEnabled();
    status={...status,test_rollout_enabled:true};
    fireEvent.click(button('Refresh Titan status'));
    await waitFor(()=>expect(button('Pause test rollout')).toBeEnabled());
  });
  it.each(['denied', 'expired'])('requires a fresh authorization after a %s recovery grant',async(grantState)=>{
    const previousRequest='10000000-0000-4000-8000-000000000003';
    status={...ready,test_rollout_enabled:true,held_recovery:{...held,grant_state:grantState,request_id:previousRequest}};
    mutationResponse=body=>{
      expect(body.action).toBe('authorize_held_recovery');
      expect(body.requestId).not.toBe(previousRequest);
      status={...ready,test_rollout_enabled:true,held_recovery:{...held,grant_state:'authorized',request_id:body.requestId}};
      return response({status:'authorized',request_id:body.requestId});
    };
    await openPanel();
    fillInputs();
    expect(button('Reconcile original test transfer')).toBeDisabled();
    expect(requests(endpoint,'POST')).toHaveLength(0);
    await submitTotp(await begin('Authorize held test recovery'));
    await waitFor(()=>expect(button('Authorize held test recovery')).toBeDisabled());
    const fresh=requestBody(endpoint);
    expect(fresh).toMatchObject({action:'authorize_held_recovery',requestId:expect.any(String),configVersionId:OTHER});
    expect(fresh.requestId).not.toBe(previousRequest);
    expect(requests(endpoint,'POST')).toHaveLength(1);
  });
  it('blocks actions for an active grant bound to a stale fee configuration',async()=>{
    const staleConfig='10000000-0000-4000-8000-000000000004';
    status={...ready,test_rollout_enabled:true,held_recovery:{...held,config_version_id:staleConfig,
      grant_state:'authorized',request_id:'10000000-0000-4000-8000-000000000003'}};
    await openPanel();
    fillInputs();
    expect(button('Authorize held test recovery')).toBeDisabled();
    expect(button('Reconcile original test transfer')).toBeDisabled();
    expect(requests(endpoint,'POST')).toHaveLength(0);
  });
});

describe('Exact finalized test confirmation repair',()=>{
  const transfer='10000000-0000-4000-8000-000000000001';
  const payment='10000000-0000-4000-8000-000000000003';
  const evidence='c'.repeat(64);
  const repair={transfer_id:transfer,payment_id:payment,proof_sha256:HASH,evidence_sha256:evidence,state:'ready'};
  it('requires a fresh bound step-up while paused, then disables after acknowledged repair',async()=>{
    status={...ready,test_rollout_enabled:false,confirmation_repair:repair};
    mutationResponse=body=>{
      expect(body.action).toBe('repair_confirmation');
      status={...ready,test_rollout_enabled:false,confirmation_repair:{...repair,state:'applied'}};
      return response({status:'applied',payment_id:payment,transfer_id:transfer});
    };
    await openPanel();
    fillInputs();
    const dialog=await begin('Repair original test confirmation');
    expect(requests(endpoint,'POST')).toHaveLength(0);
    await submitTotp(dialog);
    await waitFor(()=>expect(button('Repair original test confirmation')).toBeDisabled());
    const sent=requestBody(endpoint);
    expect(sent).toMatchObject({action:'repair_confirmation',businessId:SHOP,integrationId:INTEGRATION,
      transferId:transfer,paymentId:payment,proofSha256:HASH,evidenceSha256:evidence,
      requestId:expect.any(String),stepUpId:'synthetic-grant'});
    expect(requestBody('/step-up/prepare')).toMatchObject({
      actionType:'titan_dva_test_repair_confirmation',targetId:transfer,
      params:{business_id:SHOP,integration_id:INTEGRATION,transfer_id:transfer,payment_id:payment,
        proof_sha256:HASH,evidence_sha256:evidence,request_id:sent.requestId,reason:REASON},
    });
  });
  it('does not offer repair when the exact test pilot is not paused',async()=>{
    status={...ready,test_rollout_enabled:true,confirmation_repair:repair};
    await openPanel();
    fillInputs();
    expect(button('Repair original test confirmation')).toBeDisabled();
    expect(requests(endpoint,'POST')).toHaveLength(0);
  });
});
