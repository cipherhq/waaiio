/**
 * reply_fair_use admin editor — validator + rendered-UI test (#1546, follow-on to M683/#1544)
 *
 * Covers:
 *  - replyFairUseProblem mirrors private.reply_fair_use_problem (M598): allowed keys,
 *    whole-number range, tier set, timestamp/country/category rules.
 *  - replyFairUseTimestampOk is strict UTC-ISO with a real calendar date.
 *  - serializeReplyFairUse + hasReplyFairUseErrors: empty → blocked; valid → allowed;
 *    orphan/duplicate rate rows → blocked (never silently dropped/collapsed).
 *  - Rendered: the Messaging tab exposes a structured editor; Create Setting is
 *    disabled until the required fields are whole numbers.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';

import {
  replyFairUseProblem,
  replyFairUseTimestampOk,
  serializeReplyFairUse,
  parseReplyFairUse,
  hasReplyFairUseErrors,
} from '../pages/PlatformSettings';

// A minimal valid setting object the server contract accepts.
const VALID = {
  monthly_free_replies_by_tier: { free: 60, growth: 700, business: 2000 },
  trial_free_replies: 2000,
  reply_grace_per_month: 20,
  payment_step_exempt_daily_cap: 30,
  soft_until: null,
  counting_starts_at: null,
};

describe('replyFairUseProblem — mirror of M598 private.reply_fair_use_problem', () => {
  it('accepts a complete valid object (nulls for the two timestamps)', () => {
    expect(replyFairUseProblem(VALID)).toBeNull();
  });

  it('accepts optional meta_cost_usd_rates with valid country + categories', () => {
    expect(replyFairUseProblem({ ...VALID, meta_cost_usd_rates: { NG: { service: 0.03, marketing: 0.05 } } })).toBeNull();
  });

  it('rejects a non-object', () => {
    expect(replyFairUseProblem(null)).toBeTruthy();
    expect(replyFairUseProblem([])).toBeTruthy();
  });

  it('rejects an unknown key', () => {
    expect(replyFairUseProblem({ ...VALID, surprise: 1 })).toBeTruthy();
  });

  it('requires monthly_free_replies_by_tier with exactly free/growth/business', () => {
    expect(replyFairUseProblem({ ...VALID, monthly_free_replies_by_tier: { free: 60, growth: 700 } })).toBeTruthy();
    expect(replyFairUseProblem({ ...VALID, monthly_free_replies_by_tier: { free: 60, growth: 700, business: 2000, extra: 1 } })).toBeTruthy();
  });

  it('rejects a non-integer or out-of-range tier value', () => {
    expect(replyFairUseProblem({ ...VALID, monthly_free_replies_by_tier: { free: 60.5, growth: 700, business: 2000 } })).toBeTruthy();
    expect(replyFairUseProblem({ ...VALID, monthly_free_replies_by_tier: { free: -1, growth: 700, business: 2000 } })).toBeTruthy();
    expect(replyFairUseProblem({ ...VALID, monthly_free_replies_by_tier: { free: 60, growth: 700, business: 1_000_001 } })).toBeTruthy();
  });

  it('rejects a missing required scalar', () => {
    const { trial_free_replies, ...rest } = VALID;
    void trial_free_replies;
    expect(replyFairUseProblem(rest)).toBeTruthy();
  });

  it('rejects a bad country code or category or negative rate', () => {
    expect(replyFairUseProblem({ ...VALID, meta_cost_usd_rates: { NGA: { service: 0.03 } } })).toBeTruthy();
    expect(replyFairUseProblem({ ...VALID, meta_cost_usd_rates: { NG: { chat: 0.03 } } })).toBeTruthy();
    expect(replyFairUseProblem({ ...VALID, meta_cost_usd_rates: { NG: { service: -0.01 } } })).toBeTruthy();
  });

  it('rejects a malformed timestamp but accepts a valid UTC one', () => {
    expect(replyFairUseProblem({ ...VALID, counting_starts_at: '2026-02-30T00:00:00Z' })).toBeTruthy();
    expect(replyFairUseProblem({ ...VALID, counting_starts_at: '2027-02-01T00:00:00Z' })).toBeNull();
  });
});

describe('replyFairUseTimestampOk — strict UTC ISO with a real calendar date', () => {
  it('accepts null/undefined (optional)', () => {
    expect(replyFairUseTimestampOk(null)).toBe(true);
    expect(replyFairUseTimestampOk(undefined)).toBe(true);
  });
  it('accepts UTC ISO with or without milliseconds', () => {
    expect(replyFairUseTimestampOk('2027-02-01T00:00:00Z')).toBe(true);
    expect(replyFairUseTimestampOk('2027-02-01T00:00:00.000Z')).toBe(true);
  });
  it('rejects a rolled-over calendar date', () => {
    expect(replyFairUseTimestampOk('2026-02-30T00:00:00Z')).toBe(false);
  });
  it('rejects a zone-less or offset time (ambiguous month boundary)', () => {
    expect(replyFairUseTimestampOk('2027-02-01T00:00:00')).toBe(false);
    expect(replyFairUseTimestampOk('2027-02-01T00:00:00+01:00')).toBe(false);
    expect(replyFairUseTimestampOk('2027-02-01')).toBe(false);
  });
  it('rejects a non-string', () => {
    expect(replyFairUseTimestampOk(5 as unknown)).toBe(false);
  });
});

describe('serializeReplyFairUse + hasReplyFairUseErrors', () => {
  const EMPTY_DRAFT = {
    tiers: { free: '', growth: '', business: '' },
    trial_free_replies: '', reply_grace_per_month: '', payment_step_exempt_daily_cap: '',
    soft_until: '', counting_starts_at: '', rates: [],
  };
  const FULL_DRAFT = {
    tiers: { free: '60', growth: '700', business: '2000' },
    trial_free_replies: '2000', reply_grace_per_month: '20', payment_step_exempt_daily_cap: '30',
    soft_until: '', counting_starts_at: '', rates: [],
  };

  it('blocks an empty draft (required numbers missing, not silently 0)', () => {
    expect(hasReplyFairUseErrors(serializeReplyFairUse(EMPTY_DRAFT))).toBe(true);
  });

  it('allows a fully-filled draft', () => {
    expect(hasReplyFairUseErrors(serializeReplyFairUse(FULL_DRAFT))).toBe(false);
  });

  it('omits meta_cost_usd_rates entirely when there are no rate rows', () => {
    expect(JSON.parse(serializeReplyFairUse(FULL_DRAFT))).not.toHaveProperty('meta_cost_usd_rates');
  });

  it('blocks a rate row that has values but no country (not silently dropped)', () => {
    const draft = { ...FULL_DRAFT, rates: [{ country: '', marketing: '0.05', utility: '', authentication: '', service: '' }] };
    expect(hasReplyFairUseErrors(serializeReplyFairUse(draft))).toBe(true);
  });

  it('blocks two rows for the same country (not silently collapsed)', () => {
    const draft = { ...FULL_DRAFT, rates: [
      { country: 'NG', marketing: '0.05', utility: '', authentication: '', service: '' },
      { country: 'ng', marketing: '0.06', utility: '', authentication: '', service: '' },
    ] };
    expect(hasReplyFairUseErrors(serializeReplyFairUse(draft))).toBe(true);
  });

  it('allows distinct valid country rows', () => {
    const draft = { ...FULL_DRAFT, rates: [
      { country: 'NG', marketing: '0.05', utility: '', authentication: '', service: '' },
      { country: 'GH', marketing: '0.06', utility: '', authentication: '', service: '' },
    ] };
    expect(hasReplyFairUseErrors(serializeReplyFairUse(draft))).toBe(false);
  });

  // Remount = parseReplyFairUse(value). An in-progress/invalid row must survive the
  // round-trip, not be dropped (which would later let a save silently delete rates).
  it('preserves an orphan row through serialize → parse (remount), still blocking', () => {
    const draft = { ...FULL_DRAFT, rates: [{ country: '', marketing: '0.05', utility: '', authentication: '', service: '' }] };
    const back = parseReplyFairUse(serializeReplyFairUse(draft));
    expect(back.rates).toHaveLength(1);
    expect(back.rates[0].marketing).toBe('0.05');
    expect(hasReplyFairUseErrors(serializeReplyFairUse(back))).toBe(true);
  });

  it('preserves a one-letter in-progress country through remount', () => {
    const draft = { ...FULL_DRAFT, rates: [{ country: 'N', marketing: '', utility: '', authentication: '', service: '' }] };
    const back = parseReplyFairUse(serializeReplyFairUse(draft));
    expect(back.rates).toHaveLength(1);
    expect(back.rates[0].country).toBe('N');
  });

  it('preserves both duplicate-country rows through remount (no collapse)', () => {
    const draft = { ...FULL_DRAFT, rates: [
      { country: 'NG', marketing: '0.05', utility: '', authentication: '', service: '' },
      { country: 'NG', marketing: '0.06', utility: '', authentication: '', service: '' },
    ] };
    const back = parseReplyFairUse(serializeReplyFairUse(draft));
    expect(back.rates).toHaveLength(2);
    expect(hasReplyFairUseErrors(serializeReplyFairUse(back))).toBe(true);
  });

  it('a clean save carries no sentinel or __rfu_rows__ and round-trips losslessly', () => {
    const draft = { ...FULL_DRAFT, rates: [{ country: 'NG', marketing: '0.05', utility: '', authentication: '', service: '' }] };
    const s = serializeReplyFairUse(draft);
    expect(JSON.parse(s)).not.toHaveProperty('__rfu_rows__');
    expect(JSON.parse(s)).not.toHaveProperty('__rfu_rows_invalid__');
    const back = parseReplyFairUse(s);
    expect(back.rates).toEqual([{ country: 'NG', marketing: '0.05', utility: '', authentication: '', service: '' }]);
    expect(hasReplyFairUseErrors(serializeReplyFairUse(back))).toBe(false);
  });
});

// ── Rendered editor ──────────────────────────────────────────────────────────

const { mockSettings, mockAdminDb, mockSupabase } = vi.hoisted(() => {
  const mockSettings: Array<Record<string, unknown>> = [];
  function buildMockChain() {
    const chain: Record<string, any> = {};
    chain.select = vi.fn().mockReturnValue(chain);
    chain.order = vi.fn().mockImplementation(() => ({ data: [...mockSettings], error: null }));
    chain.insert = vi.fn().mockReturnValue({ error: null });
    chain.update = vi.fn().mockReturnValue(chain);
    chain.delete = vi.fn().mockReturnValue(chain);
    chain.eq = vi.fn().mockReturnValue({ error: null });
    return chain;
  }
  const mockAdminDb = { from: vi.fn(() => buildMockChain()), rpc: vi.fn().mockReturnValue({ error: null }) };
  const mockSupabase = {
    auth: { getSession: vi.fn().mockResolvedValue({ data: { session: { user: { id: 'test-user-id' } } } }) },
  };
  return { mockSettings, mockAdminDb, mockSupabase };
});

vi.mock('@/lib/supabase', () => ({ supabase: mockSupabase, adminDb: mockAdminDb }));
vi.mock('@/components/AdminLayout', () => ({
  useAdminSession: vi.fn().mockReturnValue({ userId: 'test-user-id', email: 'admin@test.com', role: 'admin' }),
}));
vi.mock('@/lib/auditLog', () => ({ logAudit: vi.fn().mockResolvedValue(undefined) }));
vi.mock('@/lib/formatters', () => ({ fmtDateTime: vi.fn((d: string) => d) }));

import PlatformSettings from '../pages/PlatformSettings';

describe('PlatformSettings — reply_fair_use structured editor (rendered)', () => {
  const user = userEvent.setup();

  beforeEach(() => {
    mockSettings.length = 0;
    vi.clearAllMocks();
    mockSupabase.auth.getSession.mockResolvedValue({ data: { session: { user: { id: 'test-user-id' } } } });
  });

  async function openEditor() {
    render(<PlatformSettings />);
    await waitFor(() => expect(screen.getByRole('button', { name: /Messaging/i })).toBeInTheDocument());
    await user.click(screen.getByRole('button', { name: /Messaging/i }));
    const row = screen.getByTestId('unconfigured-reply_fair_use');
    await user.click(within(row).getByRole('button', { name: /Configure/i }));
    return row;
  }

  it('exposes the structured editor (not a raw JSON box) in the Messaging tab', async () => {
    await openEditor();
    expect(screen.getByTestId('reply-fair-use-editor')).toBeInTheDocument();
    expect(screen.getByTestId('rfu-tier-free')).toBeInTheDocument();
    expect(screen.getByTestId('rfu-tier-growth')).toBeInTheDocument();
    expect(screen.getByTestId('rfu-tier-business')).toBeInTheDocument();
    // The first save needs a counting anchor; the warning is shown by default.
    expect(screen.getByTestId('reply-fair-use-counting-warning')).toBeInTheDocument();
  });

  it('keeps Create Setting disabled until the required numbers are filled', async () => {
    await openEditor();
    const createBtn = screen.getByRole('button', { name: /Create Setting/i });
    expect(createBtn).toBeDisabled();

    await user.type(screen.getByTestId('rfu-tier-free'), '60');
    await user.type(screen.getByTestId('rfu-tier-growth'), '700');
    await user.type(screen.getByTestId('rfu-tier-business'), '2000');
    await user.type(screen.getByTestId('rfu-trial_free_replies'), '2000');
    await user.type(screen.getByTestId('rfu-reply_grace_per_month'), '20');
    await user.type(screen.getByTestId('rfu-payment_step_exempt_daily_cap'), '30');

    expect(screen.getByRole('button', { name: /Create Setting/i })).not.toBeDisabled();
  });

  it('keeps a rate row while the country is being typed (no round-trip wipe)', async () => {
    await openEditor();
    await user.click(screen.getByTestId('rfu-add-rate'));
    const row = screen.getByTestId('rfu-rate-0');
    const countryInput = within(row).getByRole('textbox');
    await user.type(countryInput, 'NG');
    // The row must survive each keystroke (a one-letter country is briefly invalid).
    expect(screen.getByTestId('rfu-rate-0')).toBeInTheDocument();
    expect(within(screen.getByTestId('rfu-rate-0')).getByRole('textbox')).toHaveValue('NG');
  });

  it('keeps a rate row entered value-first and blocks Save until a country is given', async () => {
    await openEditor();
    await user.type(screen.getByTestId('rfu-tier-free'), '60');
    await user.type(screen.getByTestId('rfu-tier-growth'), '700');
    await user.type(screen.getByTestId('rfu-tier-business'), '2000');
    await user.type(screen.getByTestId('rfu-trial_free_replies'), '2000');
    await user.type(screen.getByTestId('rfu-reply_grace_per_month'), '20');
    await user.type(screen.getByTestId('rfu-payment_step_exempt_daily_cap'), '30');
    // Base object is valid → Create enabled.
    expect(screen.getByRole('button', { name: /Create Setting/i })).not.toBeDisabled();

    await user.click(screen.getByTestId('rfu-add-rate'));
    const row = screen.getByTestId('rfu-rate-0');
    await user.type(within(row).getAllByRole('spinbutton')[0], '0.05'); // a rate before any country
    // Row persists, a reason is shown, and Save is blocked (not a silent drop).
    expect(screen.getByTestId('rfu-rate-0')).toBeInTheDocument();
    expect(screen.getByTestId('reply-fair-use-error')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /Create Setting/i })).toBeDisabled();
  });
});
