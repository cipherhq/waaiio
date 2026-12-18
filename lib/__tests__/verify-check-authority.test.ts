import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { parseTypedVerify, prepareVerifyCheck, runVerifyCheck, VerifyCheckUnavailable } from '@/lib/genuine/check';
import { hashPromoCode } from '@/lib/promotions/crypto';
import { hashGenuineCode, hashGenuinePhone } from '@/lib/genuine/crypto';

const BIZ = '550e8400-e29b-41d4-a716-446655440000';
const CODE = 'K7PM4XQ9N2WF';
const FROM = '12025551234';
const MESSAGE = 'wamid.example';

beforeEach(() => {
  vi.stubEnv('GENUINE_CODE_HMAC_KEY', '1'.repeat(64));
  vi.stubEnv('GENUINE_PHONE_HMAC_KEY', '2'.repeat(64));
  vi.stubEnv('TOKEN_ENCRYPTION_KEY', '3'.repeat(64));
  vi.stubEnv('PROMO_HMAC_KEY', '4'.repeat(64));
});
afterEach(() => vi.unstubAllEnvs());

describe('Verify customer input classification', () => {
  it('detects an explicit typed command without confusing ordinary text or other capabilities', () => {
    expect(parseTypedVerify(' verify ')).toEqual({ kind: 'ask' });
    expect(parseTypedVerify('VERIFY k7pm-4xq9 n2wf')).toEqual({ kind: 'code', code: CODE });
    expect(parseTypedVerify('VERIFY <bad>')).toEqual({ kind: 'invalid' });
    expect(parseTypedVerify('verifyfoo')).toBeNull();
    expect(parseTypedVerify('please verify my account')).toBeNull();
  });

  it('retains the existing routable bare-promo grammar and counts bounded explicit misses', () => {
    expect(prepareVerifyCheck('hello', 'bare')).toBeNull();
    expect(prepareVerifyCheck('A12345', 'bare')).toEqual({ mode: 'bare', genuineHash: hashGenuineCode('A12345'), promoHash: hashPromoCode('A12345') });
    expect(prepareVerifyCheck('abc', 'explicit')).toEqual({ mode: 'explicit', genuineHash: hashGenuineCode('ABC'), promoHash: null });
    expect(prepareVerifyCheck('abc', 'ask_code')?.promoHash).toBe(hashPromoCode('ABC'));
    expect(prepareVerifyCheck('x'.repeat(65), 'explicit')).toBeNull();
  });
});

describe('Verify only calls the scoped M649 check authority', () => {
  it('uses separate code, promo and canonical phone digests, with no raw item code', async () => {
    const rpc = vi.fn().mockResolvedValue({ data: { result: 'promo_hit', replay: false, campaign_id: 'known-campaign' }, error: null });
    const digests = prepareVerifyCheck(CODE, 'ask_code')!;
    await expect(runVerifyCheck({ rpc } as never, { businessId: BIZ, from: FROM, inboundMessageId: MESSAGE, digests })).resolves.toMatchObject({ result: 'promo_hit' });
    expect(rpc).toHaveBeenCalledExactlyOnceWith('svc_genuine_check_v2_649', {
      p_business_id: BIZ, p_genuine_hash: hashGenuineCode(CODE), p_promo_hash: hashPromoCode(CODE),
      p_phone_key: hashGenuinePhone(`+${FROM}`), p_promo_phone: FROM, p_inbound_message_id: MESSAGE, p_mode: 'ask_code', p_age_answer: null,
    });
    expect(new Set([digests.genuineHash, digests.promoHash, hashGenuinePhone(`+${FROM}`)]).size).toBe(3);
    expect(JSON.stringify(digests)).not.toContain(CODE);
  });

  it('resumes an age answer using only the stored digests and a new trusted message id', async () => {
    const rpc = vi.fn().mockResolvedValue({ data: { result: 'first', replay: false }, error: null });
    const digests = prepareVerifyCheck(CODE, 'explicit')!;
    await runVerifyCheck({ rpc } as never, { businessId: BIZ, from: `+${FROM}`, inboundMessageId: 'wamid.age', digests, ageAnswer: 'yes' });
    expect(rpc.mock.calls[0][1]).toMatchObject({ p_promo_hash: null, p_promo_phone: null, p_phone_key: hashGenuinePhone(`+${FROM}`), p_inbound_message_id: 'wamid.age', p_age_answer: 'yes' });
  });

  it('preserves authoritative pass-through and rollout-off responses without a fallback RPC', async () => {
    const rpc = vi.fn().mockResolvedValueOnce({ data: { result: 'pass_through', replay: false, silent_miss: true }, error: null })
      .mockResolvedValueOnce({ data: { result: 'rollout_off', replay: false }, error: null });
    const input = { businessId: BIZ, from: FROM, inboundMessageId: MESSAGE, digests: prepareVerifyCheck(CODE, 'bare')! };
    await expect(runVerifyCheck({ rpc } as never, input)).resolves.toMatchObject({ result: 'pass_through' });
    await expect(runVerifyCheck({ rpc } as never, input)).resolves.toMatchObject({ result: 'rollout_off' });
    expect(rpc.mock.calls.map(([name]) => name)).toEqual(['svc_genuine_check_v2_649', 'svc_genuine_check_v2_649']);
  });

  it('fails closed for invalid input, key state, or an unacknowledged database result', async () => {
    const rpc = vi.fn().mockResolvedValue({ data: null, error: { message: CODE } });
    const input = { businessId: BIZ, from: FROM, inboundMessageId: MESSAGE, digests: prepareVerifyCheck(CODE, 'explicit')! };
    await expect(runVerifyCheck({ rpc } as never, { ...input, inboundMessageId: '' })).rejects.toBeInstanceOf(VerifyCheckUnavailable);
    await expect(runVerifyCheck({ rpc } as never, { ...input, from: 'not-a-number' })).rejects.toBeInstanceOf(VerifyCheckUnavailable);
    expect(rpc).not.toHaveBeenCalled();
    await expect(runVerifyCheck({ rpc } as never, input)).rejects.toThrow('Product check unavailable');
    expect(rpc).toHaveBeenCalledTimes(1);
  });
});
