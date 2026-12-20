import { describe, expect, it, vi } from 'vitest';
import { merchantObjectEntryPrefill, merchantEntryPrefill } from '@/lib/whatsapp/prefill-messages';
import { parseVerifyPrefill } from '@/lib/genuine/links';
import { resolveVerifyPrefill } from '@/lib/genuine/prefill-routing';

const CODE = 'K7PM4XQ9N2WF';
const BRAND_A = '550e8400-e29b-41d4-a716-446655440000';
const BRAND_B = '550e8400-e29b-41d4-a716-446655440001';
function service(data: { id: string } | null = { id: BRAND_A }, error: unknown = null) {
  const query = { select: vi.fn(), ilike: vi.fn(), maybeSingle: vi.fn().mockResolvedValue({ data, error }) };
  query.select.mockReturnValue(query); query.ilike.mockReturnValue(query);
  const from = vi.fn().mockReturnValue(query);
  return { db: { from } as never, from, query };
}

describe('exact Verify catch-first prefill decision', () => {
  it('shared lookup is exact and does not filter inactive businesses or look up the item', async () => {
    const { db, from, query } = service();
    await expect(resolveVerifyPrefill(db, `a-brand:verify:${CODE}`, { channel: 'shared', isTypedText: true })).resolves.toEqual({ kind: 'bound', businessId: BRAND_A, code: CODE });
    expect(from).toHaveBeenCalledExactlyOnceWith('businesses');
    expect(query.select).toHaveBeenCalledExactlyOnceWith('id');
    expect(query.ilike).toHaveBeenCalledExactlyOnceWith('bot_code', 'A-BRAND');
  });

  it('uses the fixed dedicated tenant, and a mismatched prefill cannot trigger a foreign lookup', async () => {
    const { db, from } = service();
    const context = { channel: 'dedicated' as const, fixedBusiness: { id: BRAND_B, botCode: 'B-BRAND' }, isTypedText: true };
    await expect(resolveVerifyPrefill(db, `A-BRAND:verify:${CODE}`, context)).resolves.toEqual({ kind: 'wrong_chat' });
    await expect(resolveVerifyPrefill(db, `B-BRAND:verify:${CODE}`, context)).resolves.toEqual({ kind: 'bound', businessId: BRAND_B, code: CODE });
    expect(from).not.toHaveBeenCalled();
  });

  it('protects live staff chat and saved card PIN before any brand lookup', async () => {
    const { db, from } = service();
    await expect(resolveVerifyPrefill(db, `A-BRAND:verify:${CODE}`, { channel: 'shared', protectedStep: 'staff_chat', isTypedText: true })).resolves.toEqual({ kind: 'switch_hint' });
    await expect(resolveVerifyPrefill(db, `A-BRAND:verify:${CODE}`, { channel: 'shared', protectedStep: 'card_pin', isTypedText: true })).resolves.toEqual({ kind: 'switch_hint_pin' });
    expect(from).not.toHaveBeenCalled();
  });

  it('does not route a transcribed prefill, button payload, or ordinary input as a business switch', async () => {
    const { db, from } = service();
    await expect(resolveVerifyPrefill(db, `A-BRAND:verify:${CODE}`, { channel: 'shared', isTypedText: false })).resolves.toEqual({ kind: 'not_prefill' });
    await expect(resolveVerifyPrefill(db, 'Book a service', { channel: 'shared', isTypedText: true })).resolves.toEqual({ kind: 'not_prefill' });
    expect(from).not.toHaveBeenCalled();
  });

  it('classifies malformed reserved input and distinguishes unknown from lookup failure', async () => {
    const unknown = service(null);
    await expect(resolveVerifyPrefill(unknown.db, `MISSING:verify:${CODE}`, { channel: 'shared', isTypedText: true })).resolves.toEqual({ kind: 'unknown_business' });
    const invalid = service();
    await expect(resolveVerifyPrefill(invalid.db, `bad brand:verify:${CODE}`, { channel: 'shared', isTypedText: true })).resolves.toEqual({ kind: 'unknown_business' });
    expect(invalid.from).not.toHaveBeenCalled();
    await expect(resolveVerifyPrefill(invalid.db, 'A-BRAND:verify:bad', { channel: 'shared', isTypedText: true })).resolves.toEqual({ kind: 'bound', businessId: BRAND_A, code: null });
    const unavailable = service(null, { message: 'lookup failed' });
    await expect(resolveVerifyPrefill(unavailable.db, `A-BRAND:verify:${CODE}`, { channel: 'shared', isTypedText: true })).resolves.toEqual({ kind: 'unavailable' });
  });
});

describe('friendly Verify prefill precedence', () => {
  it('uses the real terminal item reference and refuses a forged one in the name', async () => {
    const { db, query } = service();
    const friendly = merchantObjectEntryPrefill('Name X:verify:FAKECODE (Ref: OTHER) Tap Send…', `A-BRAND:verify:${CODE}`, 'verify');
    await expect(resolveVerifyPrefill(db, friendly, { channel: 'shared', isTypedText: true })).resolves.toEqual({ kind: 'bound', businessId: BRAND_A, code: CODE });
    expect(query.ilike).toHaveBeenCalledExactlyOnceWith('bot_code','A-BRAND');
    const order = merchantEntryPrefill({ id: BRAND_A, name: 'Name X:verify:FAKECODE', bot_code: 'A-BRAND' }, false, 'ordering')!;
    expect(parseVerifyPrefill(order)).toBeNull();
    expect(parseVerifyPrefill(friendly + ' thanks')).toBeNull();
  });
});
