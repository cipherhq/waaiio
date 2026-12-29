/**
 * Quiet-shop pause editor (`starter_dormancy`, F19) on Platform Settings — rendered UI test.
 *
 * Covers:
 *  - the key appears as a commercial setting in the Bot & Automation tab, with a structured editor
 *    (on/off and months per country), not a raw JSON box;
 *  - nothing is on by default: a new row starts Off and a blank months field is left out (M713 default);
 *  - Create/Save stays disabled for an incomplete or bad row (no code, duplicate, months out of range);
 *  - saving asks for the same commercial_config step-up as every other commercial setting, bound to
 *    the exact value, and posts it to the commercial route;
 *  - a stored value renders its rows and keeps any global on/off it already had.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, waitFor, within, fireEvent } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import '@testing-library/jest-dom/vitest';

const { mockSettings, mockAdminDb, mockSupabase, executeMock } = vi.hoisted(() => {
  const mockSettings: Array<Record<string, unknown>> = [];
  function buildMockChain() {
    const chain: Record<string, any> = {};
    chain.select = vi.fn().mockReturnValue(chain);
    chain.order = vi.fn().mockImplementation(() => ({ data: [...mockSettings], error: null }));
    return chain;
  }
  const mockAdminDb = { from: vi.fn(() => buildMockChain()), rpc: vi.fn() };
  const mockSupabase = {
    auth: { getSession: vi.fn().mockResolvedValue({ data: { session: { access_token: 'tok', user: { id: 'u' } } } }) },
  };
  return { mockSettings, mockAdminDb, mockSupabase, executeMock: vi.fn() };
});

vi.mock('@/lib/supabase', () => ({ supabase: mockSupabase, adminDb: mockAdminDb }));
vi.mock('@/components/AdminLayout', () => ({
  useAdminSession: vi.fn().mockReturnValue({ userId: 'test-user-id', email: 'admin@test.com', role: 'admin' }),
}));
vi.mock('@/lib/auditLog', () => ({ logAudit: vi.fn().mockResolvedValue(undefined) }));
vi.mock('@/lib/formatters', () => ({ fmtDateTime: vi.fn((d: string) => d) }));
vi.mock('@/hooks/useStepUp', () => ({
  useStepUp: () => ({
    state: { phase: 'idle', description: '', method: 'totp', error: '' },
    reset: vi.fn(),
    submitCode: vi.fn(),
    execute: executeMock,
  }),
}));

import PlatformSettings from '../pages/PlatformSettings';
import { serializeStarterDormancy, hasStarterDormancyErrors } from '../components/StarterDormancyEditor';

describe('serializeStarterDormancy + hasStarterDormancyErrors', () => {
  it('writes only by_country rows, leaving blank months out', () => {
    const json = serializeStarterDormancy({}, [
      { country: 'NG', enabled: true, months: '3' },
      { country: 'GH', enabled: false, months: '' },
    ]);
    expect(JSON.parse(json)).toEqual({ by_country: { NG: { enabled: true, months: 3 }, GH: { enabled: false } } });
    expect(hasStarterDormancyErrors(json)).toBe(false);
  });
  it('keeps a stored global on/off untouched', () => {
    expect(JSON.parse(serializeStarterDormancy({ enabled: false, months: 4 }, []))).toEqual({ enabled: false, months: 4 });
  });
  it('blocks a row with no code, a duplicate, or months out of range', () => {
    expect(hasStarterDormancyErrors(serializeStarterDormancy({}, [{ country: '', enabled: true, months: '' }]))).toBe(true);
    expect(hasStarterDormancyErrors(serializeStarterDormancy({}, [
      { country: 'NG', enabled: true, months: '' }, { country: 'NG', enabled: false, months: '' },
    ]))).toBe(true);
    expect(hasStarterDormancyErrors(serializeStarterDormancy({}, [{ country: 'NG', enabled: true, months: '0' }]))).toBe(true);
    expect(hasStarterDormancyErrors(serializeStarterDormancy({}, [{ country: 'NG', enabled: true, months: '1.5' }]))).toBe(true);
    expect(hasStarterDormancyErrors('not json')).toBe(true);
  });
});

describe('PlatformSettings — starter_dormancy editor (rendered)', () => {
  const user = userEvent.setup();

  beforeEach(() => {
    mockSettings.length = 0;
    vi.clearAllMocks();
    mockSupabase.auth.getSession.mockResolvedValue({ data: { session: { access_token: 'tok', user: { id: 'u' } } } });
  });

  async function openTab() {
    render(<PlatformSettings />);
    await waitFor(() => expect(screen.getByRole('button', { name: /Bot & Automation/i })).toBeInTheDocument());
    await user.click(screen.getByRole('button', { name: /Bot & Automation/i }));
  }

  it('shows the structured editor for an unconfigured key, off by default, and saves through step-up', async () => {
    await openTab();
    const row = screen.getByTestId('unconfigured-starter_dormancy');
    await user.click(within(row).getByRole('button', { name: /Configure/i }));
    expect(screen.getByTestId('starter-dormancy-editor')).toBeInTheDocument();
    expect(screen.getByText(/The pause is off everywhere/i)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /Create Setting/i })).toBeDisabled();

    await user.click(screen.getByTestId('starter-dormancy-add-country'));
    // A blank code is incomplete: refused.
    expect(screen.getByTestId('starter-dormancy-problem')).toHaveTextContent(/two-letter code/);
    expect(screen.getByRole('button', { name: /Create Setting/i })).toBeDisabled();

    await user.type(screen.getByLabelText('Country'), 'ng');
    const toggle = screen.getByRole('checkbox', { name: /Pause quiet shops in NG/i });
    expect(toggle).not.toBeChecked(); // a new row starts Off
    await user.click(toggle);
    await user.type(screen.getByLabelText('Quiet months'), '3');

    const create = screen.getByRole('button', { name: /Create Setting/i });
    expect(create).not.toBeDisabled();
    executeMock.mockResolvedValue(undefined);
    await user.click(create);

    await waitFor(() => expect(executeMock).toHaveBeenCalledTimes(1));
    expect(executeMock.mock.calls[0][0]).toMatchObject({
      actionType: 'commercial_config',
      targetId: 'starter_dormancy',
      params: { key: 'starter_dormancy', value: { by_country: { NG: { enabled: true, months: 3 } } } },
    });
  });

  it('posts the step-up-authorized value to the commercial route', async () => {
    const fetchMock = vi.fn().mockResolvedValue({ ok: true, json: async () => ({ versionId: 'v2' }) });
    vi.stubGlobal('fetch', fetchMock);
    executeMock.mockImplementation(async (opts: { onAuthorized: (id: string) => Promise<void> }) => opts.onAuthorized('su-9'));
    await openTab();
    await user.click(within(screen.getByTestId('unconfigured-starter_dormancy')).getByRole('button', { name: /Configure/i }));
    await user.click(screen.getByTestId('starter-dormancy-add-country'));
    await user.type(screen.getByLabelText('Country'), 'GH');
    await user.click(screen.getByRole('button', { name: /Create Setting/i }));

    await waitFor(() => expect(fetchMock).toHaveBeenCalled());
    const [url, init] = fetchMock.mock.calls[0];
    expect(String(url)).toContain('/api/admin/platform-settings/commercial');
    expect(JSON.parse(init.body)).toEqual({
      key: 'starter_dormancy', value: { by_country: { GH: { enabled: false } } }, description: null, stepUpId: 'su-9',
    });
    vi.unstubAllGlobals();
  });

  it('blocks months outside 1–120 and a duplicate country', async () => {
    await openTab();
    await user.click(within(screen.getByTestId('unconfigured-starter_dormancy')).getByRole('button', { name: /Configure/i }));
    await user.click(screen.getByTestId('starter-dormancy-add-country'));
    await user.type(screen.getByLabelText('Country'), 'NG');
    fireEvent.change(screen.getByLabelText('Quiet months'), { target: { value: '0' } });
    expect(screen.getByTestId('starter-dormancy-problem')).toHaveTextContent(/whole number from 1 to 120/);
    expect(screen.getByRole('button', { name: /Create Setting/i })).toBeDisabled();

    fireEvent.change(screen.getByLabelText('Quiet months'), { target: { value: '' } });
    await user.click(screen.getByTestId('starter-dormancy-add-country'));
    const second = screen.getByTestId('starter-dormancy-row-1');
    await user.type(within(second).getByLabelText('Country'), 'NG');
    expect(screen.getByTestId('starter-dormancy-problem')).toHaveTextContent(/NG is listed twice/);
    expect(screen.getByRole('button', { name: /Create Setting/i })).toBeDisabled();
    expect(executeMock).not.toHaveBeenCalled();
  });

  it('renders a stored value with its rows and global setting, and saves an edit through step-up', async () => {
    mockSettings.push({
      key: 'starter_dormancy',
      value: { enabled: false, by_country: { NG: { enabled: false, months: 2 } } },
      description: null, updated_by: null, updated_at: null, created_at: '2026-12-29T00:00:00Z',
    });
    await openTab();
    const editor = await screen.findByTestId('starter-dormancy-editor');
    expect(within(editor).getByTestId('starter-dormancy-global')).toHaveTextContent(/All countries: off/);
    expect(within(editor).getByLabelText('Country')).toHaveValue('NG');
    expect(within(editor).getByLabelText('Quiet months')).toHaveValue(2);

    await user.click(within(editor).getByRole('checkbox', { name: /Pause quiet shops in NG/i }));
    executeMock.mockResolvedValue(undefined);
    await user.click(screen.getByRole('button', { name: /^Save$/ }));
    await waitFor(() => expect(executeMock).toHaveBeenCalledTimes(1));
    expect(executeMock.mock.calls[0][0]).toMatchObject({
      actionType: 'commercial_config',
      params: { key: 'starter_dormancy', value: { enabled: false, by_country: { NG: { enabled: true, months: 2 } } } },
    });
  });
});
