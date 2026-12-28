/**
 * The admin screen that records and re-signs a country's pass-on payment fee reading (F6, F54, S11,
 * S27). Rendered with the admin API and the step-up mocked; the server route has its own tests.
 *
 * Proves:
 *  - nothing is recorded: every country shows closed until a reading is saved.
 *  - a new reading is signed as the admin saving it, dated today (UTC); the signer is never typed.
 *  - an unchanged reading keeps its signature when only a price or a route changes; any edit to the
 *    reading, or "sign again", signs it as the current admin.
 *  - "open" cannot be ticked without an allowed verdict, and choosing another verdict closes it.
 *  - a reason is required, and a value the shared check refuses never reaches the step-up.
 *  - "Review due" shows once the review date has passed.
 *
 * Synthetic values only.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, waitFor, cleanup, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import '@testing-library/jest-dom/vitest';

const { getMock, fetchMock, executeMock, stepUpState } = vi.hoisted(() => ({
  getMock: vi.fn(),
  fetchMock: vi.fn(),
  executeMock: vi.fn(),
  stepUpState: { phase: 'idle' as string },
}));

vi.mock('@/lib/adminApi', () => ({ adminApiGet: getMock, adminApiFetch: fetchMock }));
vi.mock('@/hooks/useStepUp', () => ({
  useStepUp: () => ({
    state: { phase: stepUpState.phase, description: '', method: 'totp', error: '' },
    reset: vi.fn(),
    submitCode: vi.fn(),
    execute: executeMock,
  }),
}));

import { CustomerFeeCountriesPanel, NO_READING_TEXT, REVIEW_DUE_TEXT } from '../components/CustomerFeeCountriesPanel';
import type { CountryRow } from '@/lib/countries';

const COUNTRIES = [
  { code: 'ZZ', name: 'Zedland', currency_code: 'USD' },
  { code: 'YY', name: 'Wyeland', currency_code: 'USD' },
] as unknown as CountryRow[];

const TODAY = '2026-06-15';
const OWNER_READING = {
  verdict: 'allowed', date_read: '2026-01-01', sources: ['https://example.invalid/rules'],
  reason: 'Synthetic.', written_by: 'Writer', owner_signed_by: 'owner@example.test',
  owner_signed_at: '2026-01-02', review_by: '2026-12-01', document: 'doc.md',
  bank_transfer_sentence_allowed: false,
};
const OWNER_COUNTRY = {
  open: true,
  price: { percentage: 2, flat_minor: 5000, flat_waived_below_minor: 100000, cap_minor: 80000 },
  rounding_unit_minor: 100, example_sale_minor: 100000,
  routes: { platform: true, platform_split: false, byo: false },
  reading: OWNER_READING,
};

function loads(customerFee: unknown) {
  getMock.mockResolvedValue({
    ok: true,
    json: async () => ({ version: { id: 'version-1', config_snapshot: customerFee === undefined ? {} : { customer_fee: customerFee } } }),
  });
}

/** The value the step-up was asked to bind, and so the value that would be saved. */
const savedValue = () => executeMock.mock.calls.at(-1)![0].params.value;

async function renderPanel() {
  const view = render(<CustomerFeeCountriesPanel countries={COUNTRIES} canMutate signerEmail="Me@Example.test" />);
  // Closed on load: no request until an admin opens it.
  expect(getMock).not.toHaveBeenCalled();
  await userEvent.setup().click(screen.getByRole('button', { name: 'Show payment fee settings' }));
  return view;
}

describe('CustomerFeeCountriesPanel', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    stepUpState.phase = 'idle';
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date(`${TODAY}T12:00:00Z`));
    fetchMock.mockResolvedValue({ ok: true, json: async () => ({ versionId: 'version-2' }) });
    executeMock.mockImplementation(async (opts: { onAuthorized: (id: string) => Promise<void> }) => {
      await opts.onAuthorized('su-1');
    });
  });
  afterEach(() => { cleanup(); vi.useRealTimers(); });

  it('with nothing recorded, every country is closed and nothing has been written', async () => {
    loads(undefined);
    await renderPanel();
    await waitFor(() => expect(screen.getByText('No country has a reading. Every country is closed.')).toBeInTheDocument());
    expect(executeMock).not.toHaveBeenCalled();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('records a new reading signed as the saving admin today, closed, with every route closed', async () => {
    loads({});
    const user = userEvent.setup();
    await renderPanel();
    await waitFor(() => expect(screen.getByLabelText('Add a reading for')).toBeInTheDocument());
    await user.selectOptions(screen.getByLabelText('Add a reading for'), 'ZZ');

    await user.selectOptions(screen.getByLabelText('Verdict'), 'not_allowed');
    expect(screen.getByLabelText('Open this country')).toBeDisabled();
    expect(screen.getByText(NO_READING_TEXT)).toBeInTheDocument();
    await user.type(screen.getByLabelText('Date read'), '2026-06-01');
    await user.type(screen.getByLabelText('Written by'), 'Writer');
    await user.type(screen.getByLabelText('Review by'), '2027-05-01');
    await user.type(screen.getByLabelText('Rules read'), 'https://example.invalid/rules');
    await user.type(screen.getByLabelText('Short reason'), 'Synthetic.');
    await user.type(screen.getByLabelText('Document name'), 'doc.md');
    for (const [label, v] of [['Percentage', '2'], ['Flat part', '5000'], ['No flat part below', '100000'],
      ['Round the fee up to steps of', '100'], ['Example sale shown to shops', '100000']] as const) {
      await user.type(screen.getByLabelText(label), v);
    }
    expect(screen.getByTestId('customer-fee-signature')).toHaveTextContent(`Saving signs this reading as me@example.test on ${TODAY}.`);
    await user.type(screen.getByLabelText('Why are you making this change?'), 'Record the reading');
    await user.click(screen.getByRole('button', { name: 'Save' }));

    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
    const value = savedValue();
    expect(value.by_country.ZZ.open).toBe(false);
    expect(value.by_country.ZZ.routes).toEqual({ platform: false, platform_split: false, byo: false });
    expect(value.by_country.ZZ.price.cap_minor).toBeNull();
    expect(value.by_country.ZZ.reading).toMatchObject({
      verdict: 'not_allowed', owner_signed_by: 'me@example.test', owner_signed_at: TODAY,
    });
    const [path, body] = fetchMock.mock.calls[0];
    expect(path).toBe('/api/admin/platform-settings/commercial');
    expect(body).toMatchObject({ key: 'customer_fee', value, description: 'Record the reading', expectedVersionId: 'version-1', stepUpId: 'su-1' });
    // The step-up is bound to exactly what the route checks.
    expect(executeMock.mock.calls[0][0]).toMatchObject({
      actionType: 'commercial_config', targetId: 'customer_fee',
      params: { key: 'customer_fee', value, description: 'Record the reading', expected_version_id: 'version-1' },
    });
  });

  it('changing only a route keeps the Owner\'s signature; editing the reading signs it as me', async () => {
    loads({ by_country: { ZZ: OWNER_COUNTRY } });
    const user = userEvent.setup();
    await renderPanel();
    await waitFor(() => expect(screen.getByTestId('customer-fee-row-ZZ')).toBeInTheDocument());
    expect(within(screen.getByTestId('customer-fee-row-ZZ')).getByText('Open')).toBeInTheDocument();
    await user.click(within(screen.getByTestId('customer-fee-row-ZZ')).getByRole('button', { name: 'Edit Zedland' }));

    await user.click(screen.getByLabelText("Waaiio's account"));
    expect(screen.getByTestId('customer-fee-signature')).toHaveTextContent('Signed by owner@example.test on 2026-01-02. Unchanged');
    await user.type(screen.getByLabelText('Why are you making this change?'), 'Close the route');
    await user.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(executeMock).toHaveBeenCalledTimes(1));
    expect(savedValue().by_country.ZZ.routes.platform).toBe(false);
    expect(savedValue().by_country.ZZ.reading).toEqual(OWNER_READING);

    await user.click(within(screen.getByTestId('customer-fee-row-ZZ')).getByRole('button', { name: 'Edit Zedland' }));
    await user.type(screen.getByLabelText('Short reason'), ' Updated.');
    expect(screen.getByTestId('customer-fee-signature')).toHaveTextContent('Saving signs this reading as me@example.test');
    await user.type(screen.getByLabelText('Why are you making this change?'), 'Update reading');
    await user.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(executeMock).toHaveBeenCalledTimes(2));
    expect(savedValue().by_country.ZZ.reading).toMatchObject({
      reason: 'Synthetic. Updated.', owner_signed_by: 'me@example.test', owner_signed_at: TODAY,
    });
  });

  it('"sign again" re-signs an unchanged reading as me, today', async () => {
    loads({ by_country: { ZZ: OWNER_COUNTRY } });
    const user = userEvent.setup();
    await renderPanel();
    await waitFor(() => expect(screen.getByTestId('customer-fee-row-ZZ')).toBeInTheDocument());
    await user.click(within(screen.getByTestId('customer-fee-row-ZZ')).getByRole('button', { name: 'Edit Zedland' }));
    await user.click(screen.getByLabelText('Sign this reading again as me, today'));
    await user.type(screen.getByLabelText('Why are you making this change?'), 'Re-sign');
    await user.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(executeMock).toHaveBeenCalledTimes(1));
    expect(savedValue().by_country.ZZ.reading).toEqual({ ...OWNER_READING, owner_signed_by: 'me@example.test', owner_signed_at: TODAY });
  });

  it('choosing a verdict other than allowed un-ticks "open" (it closes the country in the same save)', async () => {
    loads({ by_country: { ZZ: OWNER_COUNTRY } });
    const user = userEvent.setup();
    await renderPanel();
    await waitFor(() => expect(screen.getByTestId('customer-fee-row-ZZ')).toBeInTheDocument());
    await user.click(within(screen.getByTestId('customer-fee-row-ZZ')).getByRole('button', { name: 'Edit Zedland' }));
    expect(screen.getByLabelText('Open this country')).toBeChecked();
    await user.selectOptions(screen.getByLabelText('Verdict'), 'unclear');
    expect(screen.getByLabelText('Open this country')).not.toBeChecked();
    expect(screen.getByLabelText('Open this country')).toBeDisabled();
  });

  it('says so on the panel when the security check cannot start, and saves nothing', async () => {
    loads({ by_country: { ZZ: OWNER_COUNTRY } });
    executeMock.mockRejectedValue(new Error('Failed to prepare step-up'));
    const user = userEvent.setup();
    await renderPanel();
    await waitFor(() => expect(screen.getByTestId('customer-fee-row-ZZ')).toBeInTheDocument());
    await user.click(within(screen.getByTestId('customer-fee-row-ZZ')).getByRole('button', { name: 'Edit Zedland' }));
    await user.click(screen.getByLabelText('Sign this reading again as me, today'));
    await user.type(screen.getByLabelText('Why are you making this change?'), 'Re-sign');
    await user.click(screen.getByRole('button', { name: 'Save' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('Failed to prepare step-up');
    expect(fetchMock).not.toHaveBeenCalled();
    // Nothing typed is lost: the editor stays open with what the admin entered.
    expect(screen.getByTestId('customer-fee-editor')).toBeInTheDocument();
    expect(screen.getByLabelText('Why are you making this change?')).toHaveValue('Re-sign');
    expect(screen.getByLabelText('Sign this reading again as me, today')).toBeChecked();
    expect(screen.getByLabelText('Percentage')).toHaveValue('2');
  });

  it('Save and the stop button are disabled while the security check is starting', async () => {
    loads({ by_country: { ZZ: OWNER_COUNTRY } });
    stepUpState.phase = 'preparing';
    const user = userEvent.setup();
    await renderPanel();
    expect(await screen.findByRole('button', { name: 'Turn it off everywhere' })).toBeDisabled();
    await user.click(within(screen.getByTestId('customer-fee-row-ZZ')).getByRole('button', { name: 'Edit Zedland' }));
    expect(screen.getByRole('button', { name: 'Save' })).toBeDisabled();
  });

  it('focus goes back to the Edit button after Cancel and after a save', async () => {
    loads({ by_country: { ZZ: OWNER_COUNTRY } });
    const user = userEvent.setup();
    await renderPanel();
    await waitFor(() => expect(screen.getByTestId('customer-fee-row-ZZ')).toBeInTheDocument());
    await user.click(screen.getByRole('button', { name: 'Edit Zedland' }));
    await user.click(screen.getByRole('button', { name: 'Cancel' }));
    await waitFor(() => expect(screen.getByRole('button', { name: 'Edit Zedland' })).toHaveFocus());

    await user.click(screen.getByRole('button', { name: 'Edit Zedland' }));
    await user.click(screen.getByLabelText('Sign this reading again as me, today'));
    await user.type(screen.getByLabelText('Why are you making this change?'), 'Re-sign');
    await user.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(screen.getByRole('button', { name: 'Edit Zedland' })).toHaveFocus());
  });

  it('a missing reason or an incomplete reading never asks for a code', async () => {
    loads({});
    const user = userEvent.setup();
    await renderPanel();
    await waitFor(() => expect(screen.getByLabelText('Add a reading for')).toBeInTheDocument());
    await user.selectOptions(screen.getByLabelText('Add a reading for'), 'ZZ');
    await user.click(screen.getByRole('button', { name: 'Save' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('Cannot save: by_country[ZZ]');
    expect(executeMock).not.toHaveBeenCalled();
  });

  it('shows "Review due" once the review date has passed, without closing anything', async () => {
    loads({ by_country: { ZZ: { ...OWNER_COUNTRY, reading: { ...OWNER_READING, review_by: '2026-06-01' } } } });
    await renderPanel();
    await waitFor(() => expect(screen.getByText(REVIEW_DUE_TEXT)).toBeInTheDocument());
    expect(within(screen.getByTestId('customer-fee-row-ZZ')).getByText('Open')).toBeInTheDocument();
  });

  it('shows the server\'s refusal and keeps the editor open', async () => {
    loads({ by_country: { ZZ: OWNER_COUNTRY } });
    fetchMock.mockResolvedValue({ ok: false, json: async () => ({ error: 'customer_fee: by_country[ZZ]: the reading must name you (me@example.test) as its signer.' }) });
    const user = userEvent.setup();
    await renderPanel();
    await waitFor(() => expect(screen.getByTestId('customer-fee-row-ZZ')).toBeInTheDocument());
    await user.click(within(screen.getByTestId('customer-fee-row-ZZ')).getByRole('button', { name: 'Edit Zedland' }));
    await user.click(screen.getByLabelText('Sign this reading again as me, today'));
    await user.type(screen.getByLabelText('Why are you making this change?'), 'Re-sign');
    await user.click(screen.getByRole('button', { name: 'Save' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('must name you');
    expect(screen.getByTestId('customer-fee-editor')).toBeInTheDocument();
  });

  it('says a full admin signs, in their own name, and never that only the Owner does (Owner, 2026-12-28)', async () => {
    loads({ by_country: { ZZ: OWNER_COUNTRY } });
    const user = userEvent.setup();
    await renderPanel();
    await waitFor(() => expect(screen.getByTestId('customer-fee-row-ZZ')).toBeInTheDocument());
    await user.click(within(screen.getByTestId('customer-fee-row-ZZ')).getByRole('button', { name: 'Edit Zedland' }));
    expect(NO_READING_TEXT).toBe("You can't open this country yet. Add a reading that says it is allowed, signed by a full admin in their own name.");
    expect(document.body.textContent).toContain('A full admin signs a reading, in their own name, and this screen records who and when.');
    expect(document.body.textContent).toContain('a full admin has signed it in their own name');
    expect(document.body.textContent).not.toMatch(/Only the Owner signs|signed off by the Owner|the Owner has signed/);
  });

  it('is usable without a mouse: named Edit buttons, a named actions column, focus moves into the editor', async () => {
    loads({ by_country: { ZZ: OWNER_COUNTRY, YY: OWNER_COUNTRY } });
    const user = userEvent.setup();
    await renderPanel();
    await waitFor(() => expect(screen.getByTestId('customer-fee-row-YY')).toBeInTheDocument());
    expect(screen.getByRole('button', { name: 'Edit Zedland' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Edit Wyeland' })).toBeInTheDocument();
    expect(screen.getByRole('columnheader', { name: 'Actions' })).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Edit Wyeland' }));
    expect(screen.getByRole('heading', { name: 'Wyeland (YY)' })).toHaveFocus();
    // The percentage is not under a "minor units" heading.
    expect(screen.getByText("Gateway's standard local-card price").tagName).toBe('LEGEND');
    expect(screen.getByText('Percentage as a number (for example 1.5). Every amount below it is in minor units.')).toBeInTheDocument();
  });

  it('asks for the emergency stop reason in the panel, and saves only with one', async () => {
    const prompt = vi.spyOn(window, 'prompt');
    loads({ by_country: { ZZ: OWNER_COUNTRY } });
    const user = userEvent.setup();
    await renderPanel();
    await user.click(await screen.findByRole('button', { name: 'Turn it off everywhere' }));
    const reason = screen.getByLabelText('Why are you turning the payment fee off everywhere?');
    expect(reason).toHaveFocus();
    expect(reason).toHaveAttribute('aria-required', 'true');
    const confirm = screen.getByRole('button', { name: 'Turn it off everywhere' });
    expect(confirm).toBeDisabled();
    // Cancel asks nothing and saves nothing.
    await user.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(screen.queryByLabelText('Why are you turning the payment fee off everywhere?')).not.toBeInTheDocument();
    expect(executeMock).not.toHaveBeenCalled();

    await user.click(screen.getByRole('button', { name: 'Turn it off everywhere' }));
    await user.type(screen.getByLabelText('Why are you turning the payment fee off everywhere?'), 'Provider outage');
    await user.click(screen.getByRole('button', { name: 'Turn it off everywhere' }));
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
    expect(savedValue().stop).toBe(true);
    expect(fetchMock.mock.calls[0][1]).toMatchObject({ description: 'Provider outage' });
    await waitFor(() => expect(screen.getByRole('button', { name: 'Turn it off everywhere' })).toHaveFocus());
    expect(prompt).not.toHaveBeenCalled();
    prompt.mockRestore();
  });

  it('a cancelled or failed security check keeps the typed stop reason', async () => {
    loads({ by_country: { ZZ: OWNER_COUNTRY } });
    const user = userEvent.setup();
    await renderPanel();
    await user.click(await screen.findByRole('button', { name: 'Turn it off everywhere' }));
    await user.type(screen.getByLabelText('Why are you turning the payment fee off everywhere?'), 'Provider outage');
    // The code dialog is cancelled: onAuthorized never runs.
    executeMock.mockImplementationOnce(async () => {});
    await user.click(screen.getByRole('button', { name: 'Turn it off everywhere' }));
    expect(screen.getByLabelText('Why are you turning the payment fee off everywhere?')).toHaveValue('Provider outage');
    // The check cannot start.
    executeMock.mockRejectedValueOnce(new Error('Failed to prepare step-up'));
    await user.click(screen.getByRole('button', { name: 'Turn it off everywhere' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('Failed to prepare step-up');
    expect(screen.getByLabelText('Why are you turning the payment fee off everywhere?')).toHaveValue('Provider outage');
    // The save itself is refused after the code.
    fetchMock.mockResolvedValueOnce({ ok: false, json: async () => ({ error: 'Refused' }) });
    await user.click(screen.getByRole('button', { name: 'Turn it off everywhere' }));
    await waitFor(() => expect(screen.getByRole('alert')).toHaveTextContent('Refused'));
    expect(screen.getByLabelText('Why are you turning the payment fee off everywhere?')).toHaveValue('Provider outage');
  });

  it('a failed load allows no save', async () => {
    getMock.mockResolvedValue({ ok: false, json: async () => ({}) });
    await renderPanel();
    expect(await screen.findByRole('alert')).toHaveTextContent('Could not load the payment fee settings');
    expect(screen.queryByLabelText('Add a reading for')).not.toBeInTheDocument();
  });
});
