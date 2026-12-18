import { act, cleanup, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
const f = vi.hoisted(() => ({
  fetch: vi.fn(), execute: vi.fn(), role: 'admin',
  authorized: null as null | ((id: string) => Promise<void>),
  directWrite: vi.fn(),
}));
const biz = (id: string, name: string) => ({ id, name, email: id === 'a' ? 'contact@alpha.example' : null, category: 'restaurant', city: 'Lagos', country_code: 'NG', subscription_tier: 'free', status: 'active', created_at: '2026-01-01', verification_level: 'basic' });
vi.mock('@/lib/supabase', () => {
  const from = (table: string) => {
    const run = async () => ({ data: table === 'businesses' ? [biz('a', 'Alpha'), biz('b', 'Beta')] : [], error: null });
    const q = { select: () => q, eq: () => q, in: () => q, is: () => q, order: () => q, limit: () => q, gt: () => q,
      update: (...args: unknown[]) => { f.directWrite(...args); return q; }, maybeSingle: run,
      then: (resolve: (value: Awaited<ReturnType<typeof run>>) => unknown) => run().then(resolve),
    }; return q;
  };
  return { adminDb: { from }, supabase: { from, auth: { getSession: async () => ({ data: { session: { access_token: 'synthetic' } } }) } } };
});
vi.mock('@/components/AdminLayout', () => ({ useAdminSession: () => ({ role: f.role }) }));
vi.mock('@/lib/auditLog', () => ({ logAudit: vi.fn() }));
vi.mock('@/hooks/useStepUp', () => ({ useStepUp: () => ({
  execute: f.execute, reset: vi.fn(), submitCode: vi.fn(), isActive: false, state: { phase: 'idle' },
}) }));
vi.mock('@/components/StepUpDialog', () => ({ StepUpDialog: () => null }));
import Businesses from '@/pages/Businesses';
const response = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });
let save: () => Promise<Response>;
beforeEach(() => {
  f.fetch.mockReset(); f.execute.mockReset(); f.directWrite.mockClear(); f.role = 'admin'; f.authorized = null;
  f.execute.mockImplementation(async (options: { onAuthorized: (id: string) => Promise<void> }) => { f.authorized = options.onAuthorized; });
  save = async () => response({ business: { id: 'a', name: 'Persisted name', status: 'pending' }, auditRecorded: true });
  f.fetch.mockImplementation((url: string, options?: RequestInit) => /\/(profile|status)$/.test(url) && options?.method === 'POST' ? save() : Promise.resolve(response(url.endsWith('/profile') ? { businessId: url.includes('/a/') ? 'a' : 'b', ownerEmail: url.includes('/a/') ? 'owner@alpha.example' : null } : { capabilities: [], overrides: [] })));
  vi.stubEnv('VITE_API_URL', 'https://staging.example'); vi.stubGlobal('fetch', f.fetch); vi.stubGlobal('alert', vi.fn());
});
afterEach(() => { cleanup(); vi.unstubAllGlobals(); vi.unstubAllEnvs(); });
/** Support/operations read Accounts through /api/admin/accounts (F29). */
function staffAccounts() {
  const standard = f.fetch.getMockImplementation()!;
  f.fetch.mockImplementation((url: string, options?: RequestInit) => url.includes('/api/admin/accounts')
    ? Promise.resolve(response(url.includes('?id=') ? { data: biz('a', 'Alpha'), totals: [] } : { data: [biz('a', 'Alpha'), biz('b', 'Beta')], truncated: false }))
    : standard(url, options));
}
async function open(name = 'Alpha') { await userEvent.click((await screen.findAllByText(name)).find(e => e.closest('tr'))!); }
async function edit(field = 'name', value = 'Draft') {
  await userEvent.click(screen.getByRole('button', { name: 'Edit ' + field }));
  const input = screen.getByRole('textbox', { name: 'Edit ' + field });
  await userEvent.clear(input); await userEvent.type(input, value);
  await userEvent.click(within(input.parentElement!).getByRole('button', { name: 'Save' }));
}
async function changeStatus() {
  const label = screen.getByText('Status', { selector: 'label' });
  const box = label.parentElement!;
  await userEvent.selectOptions(within(box).getByRole('combobox'), 'pending');
  await userEvent.click(within(box).getByRole('button', { name: 'Save' }));
}
function deferred() { let resolve!: (value: Response) => void; const promise = new Promise<Response>(done => { resolve = done; }); return { promise, resolve }; }
function saves() { return f.fetch.mock.calls.filter(([url, options]) => /\/(profile|status)$/.test(url) && options?.method === 'POST'); }
describe('persisted admin save truth', () => {
  it('shows Verify as an admin contract, checks readiness after identity attestation and never displays it as enabled on refusal',async()=>{
    const standard=f.fetch.getMockImplementation()!;
    f.fetch.mockImplementation((url:string,options?:RequestInit)=>url.endsWith('/capabilities')&&options?.method==='POST'
      ?Promise.resolve(response({error:'Waaiio Verify activation is not available yet.',code:'verify_activation_pending'},409)):standard(url,options));
    vi.stubGlobal('confirm',vi.fn().mockReturnValue(true));vi.stubGlobal('prompt',vi.fn().mockReturnValue('Brand rights checked'));
    render(<Businesses/>);await open();await userEvent.click(screen.getByText('Capabilities',{selector:'button'}));
    const button=await screen.findByRole('button',{name:'Check activation readiness'});await userEvent.click(button);
    expect(await screen.findByText('Waaiio Verify activation is not available yet.')).toBeInTheDocument();
    expect(screen.getByText('Off · Admin contract')).toBeInTheDocument();
    const mutation=f.fetch.mock.calls.find(([url,options])=>url.endsWith('/capabilities')&&options?.method==='POST');
    expect(JSON.parse(mutation![1]!.body as string)).toMatchObject({capability:'genuine_check',action:'grant',brandVerificationConfirmed:true,confirmedBusinessId:'a',reason:'Brand rights checked'});
    expect(f.directWrite).not.toHaveBeenCalled();
  });
  it('shows the selected business contact email without confusing it with the admin identity', async () => {
    render(<Businesses />); await open();
    expect(screen.getByText('Business contact email')).toBeInTheDocument();
    expect(screen.getByText('contact@alpha.example')).toBeInTheDocument();
    expect(await screen.findByText('owner@alpha.example')).toBeInTheDocument();
    expect(screen.getByText('Owner sign-in email')).toBeInTheDocument();
  });
  it('labels an absent business email without inventing a fallback address', async () => {
    render(<Businesses />); await open('Beta');
    expect((await screen.findAllByText('Not provided')).length).toBeGreaterThan(0);
    expect(screen.queryByText('contact@alpha.example')).not.toBeInTheDocument();
  });
  it('shows an owner lookup failure separately and retries without hiding contact email', async () => {
    const standard = f.fetch.getMockImplementation()!;
    let fail = true;
    f.fetch.mockImplementation((url: string, options?: RequestInit) => url.endsWith('/profile') && options?.method === 'GET' && fail
      ? Promise.resolve(response({ error: 'Unavailable' }, 503)) : standard(url, options));
    render(<Businesses />); await open();
    expect(await screen.findByText('Owner sign-in email unavailable.')).toBeInTheDocument();
    expect(screen.getByText('contact@alpha.example')).toBeInTheDocument();
    fail = false; await userEvent.click(screen.getByRole('button', { name: 'Retry Owner sign-in email' }));
    expect(await screen.findByText('owner@alpha.example')).toBeInTheDocument();
  });
  it('never shows a late owner email on the newly selected business', async () => {
    const standard = f.fetch.getMockImplementation()!;
    const late = deferred();
    f.fetch.mockImplementation((url: string, options?: RequestInit) => url.includes('/a/profile') && options?.method === 'GET' ? late.promise : standard(url, options));
    render(<Businesses />); await open(); await open('Beta');
    await act(async () => late.resolve(response({ businessId: 'a', ownerEmail: 'late@alpha.example' })));
    expect(screen.queryByText('late@alpha.example')).not.toBeInTheDocument();
  });
  it('does not request or display the owner sign-in email for support (F29: read-only panel)', async () => {
    f.role = 'support'; staffAccounts(); render(<Businesses />); await open();
    expect(await screen.findByText('Business contact email')).toBeInTheDocument();
    expect(screen.queryByText('Owner sign-in email')).not.toBeInTheDocument();
    expect(f.fetch.mock.calls.some(([url]) => url.endsWith('/profile'))).toBe(false);
  });
  it('renders returned profile value rather than submitted draft, and uses authenticated API', async () => {
    render(<Businesses />); await open(); await edit();
    await waitFor(() => expect(screen.getByRole('heading', { name: 'Persisted name' })).toBeInTheDocument());
    expect(screen.queryByRole('textbox', { name: 'Edit name' })).not.toBeInTheDocument();
    expect(saves()[0][1].headers.Authorization).toBe('Bearer synthetic');
    expect(JSON.parse(saves()[0][1].body)).toEqual({ field: 'name', value: 'Draft' });
    expect(f.directWrite).not.toHaveBeenCalled();
  });
  it.each([409, 500])('retains draft and persisted display on HTTP %s', async status => {
    save = async () => response({ error: 'Not saved' }, status);
    render(<Businesses />); await open(); await edit();
    await waitFor(() => expect(alert).toHaveBeenCalledWith('Not saved'));
    expect(screen.getByRole('textbox', { name: 'Edit name' })).toHaveValue('Draft');
    expect(screen.getByRole('heading', { name: 'Alpha' })).toBeInTheDocument();
  });
  it('rejects a success response without a persisted row', async () => {
    save = async () => response({}); render(<Businesses />); await open(); await edit();
    await waitFor(() => expect(alert).toHaveBeenCalled()); expect(screen.getByRole('textbox', { name: 'Edit name' })).toHaveValue('Draft');
  });
  it('shows saved value plus audit warning, without inviting a duplicate write', async () => {
    save = async () => response({ business: { id: 'a', name: 'Persisted name' }, auditRecorded: false });
    render(<Businesses />); await open(); await edit();
    await waitFor(() => expect(alert).toHaveBeenCalledWith(expect.stringContaining('Change saved')));
    expect(screen.getByRole('heading', { name: 'Persisted name' })).toBeInTheDocument(); expect(saves()).toHaveLength(1);
  });
  it('does not apply late profile response to another merchant or retain its edit draft', async () => {
    const late = deferred(); save = () => late.promise; render(<Businesses />); await open(); await edit();
    await open('Beta'); await act(async () => late.resolve(response({ business: { id: 'a', name: 'Late' } })));
    expect(screen.getByRole('heading', { name: 'Beta' })).toBeInTheDocument(); expect(screen.queryByRole('textbox', { name: 'Edit name' })).not.toBeInTheDocument();
  });
  it('requires exact status step-up before saving and renders the persisted result', async () => {
    render(<Businesses />); await open(); await changeStatus();
    expect(saves()).toHaveLength(0); expect(f.execute).toHaveBeenCalledWith(expect.objectContaining({ actionType: 'business_status', targetId: 'a', params: { business_id: 'a', previous_status: 'active', status: 'pending' } }));
    await act(async () => f.authorized!('grant'));
    expect(JSON.parse(saves()[0][1].body)).toEqual({ previous_status: 'active', status: 'pending', stepUpId: 'grant' });
    expect(screen.getAllByText('Alpha').find(e => e.closest('tr'))!.closest('tr')).toHaveTextContent('Waiting for approval');
    expect(f.directWrite).not.toHaveBeenCalled();
  });
  it('status failure keeps table and summary state unchanged', async () => {
    save = async () => response({ error: 'Conflict' }, 409); render(<Businesses />); await open(); await changeStatus();
    await act(async () => { await expect(f.authorized!('grant')).rejects.toThrow('Conflict'); });
    expect(alert).toHaveBeenCalledWith('Conflict');
    expect(screen.getAllByText('Alpha').find(e => e.closest('tr'))!.closest('tr')).toHaveTextContent('Active');
  });
  it('ignores late status result after switching merchant', async () => {
    const late = deferred(); save = () => late.promise; render(<Businesses />); await open(); await changeStatus();
    let pending!: Promise<void>; act(() => { pending = f.authorized!('grant'); }); await open('Beta');
    await act(async () => { late.resolve(response({ business: { id: 'a', status: 'pending' } })); await pending; });
    expect(screen.getByRole('heading', { name: 'Beta' })).toBeInTheDocument();
    expect(screen.getAllByText('Beta').find(e => e.closest('tr'))!.closest('tr')).toHaveTextContent('Active');
  });
  it('does not dispatch an obsolete status authorization after selection changes', async () => {
    render(<Businesses />); await open(); await changeStatus(); const authorize = f.authorized!; await open('Beta');
    await act(async () => authorize('grant')); expect(saves()).toHaveLength(0);
  });
  it('support gets no profile edit controls and sends no writes (F29: read-only panel)', async () => {
    f.role = 'support'; staffAccounts(); render(<Businesses />); await open();
    expect(await screen.findByText('Business contact email')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Edit name' })).toBeNull();
    expect(saves()).toHaveLength(0);
    expect(f.directWrite).not.toHaveBeenCalled();
  });
});
