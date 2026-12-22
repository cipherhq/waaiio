import { beforeEach, describe, expect, it, vi } from 'vitest';
const m = vi.hoisted(() => ({ limit: 100, payouts: [] as Array<{ net_amount: number; currency: string | null }>, error: null as unknown, monthStart: null as string | null }));
vi.mock('@/lib/constants', () => ({ getVerificationTiers: () => ({ basic: { limit: m.limit } }) }));
vi.mock('@/lib/countries', () => ({ loadCountries: async () => {}, getCountry: () => ({ currency_code: 'NGN' }) }));
import { checkVerificationLimit } from '../payouts/verification-limit';
function db() {
  return { from: (table: string) => {
    const q: any = { select: () => q, eq: () => q, in: () => q, gte: (_column: string, value: string) => { m.monthStart = value; return q; }, neq: () => q,
      single: async () => ({ data: { verification_level: 'basic', country_code: 'NG' }, error: null }),
      then: (ok: (v: unknown) => unknown) => Promise.resolve({ data: m.payouts, error: m.error }).then(ok) };
    if (table !== 'businesses' && table !== 'business_payouts') throw new Error('unexpected table');
    return q;
  } } as any;
}
beforeEach(() => { m.limit = 100; m.payouts = []; m.error = null; m.monthStart = null; });
describe('finite payout tier denomination and unavailable evidence', () => {
  it('retains same-currency usage and requested amount', async () => {
    m.payouts = [{ net_amount: 95, currency: 'NGN' }];
    expect((await checkVerificationLimit(db(), 'fixture', 1000, 'payout', 'NGN')).allowed).toBe(false);
  });
  it('rejects a foreign-currency request against a local-currency finite limit', async () => {
    expect((await checkVerificationLimit(db(), 'fixture', 1000, 'payout', 'USD')).allowed).toBe(false);
  });
  it.each(['USD', null])('rejects %s historical usage instead of summing unlike units', async currency => {
    m.payouts = [{ net_amount: 1, currency }];
    expect((await checkVerificationLimit(db(), 'fixture', 1000, 'payout', 'NGN')).allowed).toBe(false);
  });
  it('rejects usage query failure rather than resetting usage to zero', async () => {
    m.error = { message: 'synthetic failure' };
    expect((await checkVerificationLimit(db(), 'fixture', 1000, 'payout', 'NGN')).allowed).toBe(false);
  });
  it('allows same-currency usage below the finite limit', async () => {
    m.payouts = [{ net_amount: 10, currency: 'NGN' }];
    expect((await checkVerificationLimit(db(), 'fixture', 1000, 'payout', 'NGN')).allowed).toBe(true);
  });
  it('denies missing authoritative request currency', async () => {
    expect((await checkVerificationLimit(db(), 'fixture', 1000, 'payout')).allowed).toBe(false);
  });
  it('denies non-finite historical amounts', async () => {
    m.payouts = [{ net_amount: NaN, currency: 'NGN' }];
    expect((await checkVerificationLimit(db(), 'fixture', 1000, 'payout', 'NGN')).allowed).toBe(false);
  });
  it.each([NaN, -1, Number.MAX_SAFE_INTEGER + 1])('denies invalid requested amount %s even with unlimited tier',async amount=>{
    m.limit=999_999_999;expect((await checkVerificationLimit(db(),'fixture',amount,'payout','NGN')).allowed).toBe(false);
  });
  it('rejects invalid configured limit and unsafe historical minor conversion',async()=>{
    m.limit=NaN;expect((await checkVerificationLimit(db(),'fixture',1000,'payout','NGN')).allowed).toBe(false);
    m.limit=100;m.payouts=[{net_amount:Number.MAX_SAFE_INTEGER,currency:'NGN'}];expect((await checkVerificationLimit(db(),'fixture',1000,'payout','NGN')).allowed).toBe(false);
  });
  it('uses the explicit UTC created-at month boundary', async()=>{
    vi.useFakeTimers();
    try{vi.setSystemTime(new Date('2026-12-01T00:15:00Z'));await checkVerificationLimit(db(),'fixture',1000,'payout','NGN');expect(m.monthStart).toBe('2026-12-01T00:00:00.000Z');}
    finally{vi.useRealTimers();}
  });
  it('preserves explicitly unlimited tiers without inventing FX conversion', async () => {
    m.limit = 999_999_999;
    expect((await checkVerificationLimit(db(), 'fixture', 1000, 'payout', 'USD')).allowed).toBe(true);
  });
});
